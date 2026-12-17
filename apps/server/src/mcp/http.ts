import { boundedWebRequest, respondToHttpBodyError } from "../httpBody.ts";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Scope from "effect/Scope";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";

import { respondToAuthError } from "../auth/http.ts";
import { AuthError, ServerAuth } from "../auth/Services/ServerAuth.ts";
import { DesktopPlugins } from "../desktopPlugins.ts";
import { DesktopRestart } from "../desktopRestart.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ServerRuntimeStartup } from "../serverRuntimeStartup.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { WorkspacePaths } from "../workspace/Services/WorkspacePaths.ts";
import { makeCafeMcpServer } from "./CafeMcpServer.ts";
import { ScheduledFollowups } from "../scheduledFollowups/service.ts";
import { makeMcpOperations, type McpOperationOwner } from "./operations.ts";
import { MANAGEMENT_SESSION_TOKEN_PREFIX, makeManagementSessionService } from "./sessionRuntime.ts";
import type { ManagementLaunchContext } from "../auth/managementLaunchContext.ts";

// Cafe management only. Desktop Control must use a separate endpoint and
// session credential, so this owner credential/toggle cannot grant desktop input.
export const CAFE_MCP_PATH = "/mcp";

export const cafeMcpRouteLayer = HttpRouter.add(
  "POST",
  CAFE_MCP_PATH,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* ServerAuth;
    const authorizationHeader = request.headers.authorization;
    if (!authorizationHeader?.startsWith("Bearer ")) {
      return yield* new AuthError({
        message: "Cafe Code MCP requires a bearer session.",
        status: 401,
      });
    }
    const bearerToken = authorizationHeader.slice("Bearer ".length).trim();
    let managementLaunchContext: ManagementLaunchContext | undefined;
    let operationOwner: McpOperationOwner | undefined;
    if (bearerToken.startsWith(MANAGEMENT_SESSION_TOKEN_PREFIX)) {
      const managementSessionService = yield* makeManagementSessionService;
      const authority = yield* managementSessionService.authorize(bearerToken).pipe(
        Effect.mapError(
          () =>
            new AuthError({
              message: "Cafe management session is unavailable.",
              status: 401,
            }),
        ),
      );
      managementLaunchContext = authority.managementLaunchContext;
      operationOwner = {
        sessionId: authority.sessionId,
        expiresAt: authority.expiresAt,
      };
    } else {
      const session = yield* serverAuth.authenticateHttpRequest(request, { bearerOnly: true });
      if (session.role !== "owner" || session.subject === "cafe-mcp-local-bridge") {
        return yield* new AuthError({
          message: "Only owner sessions can use the Cafe Code MCP server.",
          status: 403,
        });
      }
      managementLaunchContext = session.managementLaunchContext;
      operationOwner = session.expiresAt
        ? {
            sessionId: session.sessionId,
            expiresAt: DateTime.formatIso(session.expiresAt),
          }
        : undefined;
    }

    const orchestrationEngine = yield* OrchestrationEngineService;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const providerRegistry = yield* ProviderRegistry;
    const providerService = yield* ProviderService;
    const serverSettings = yield* ServerSettingsService;
    if (!(yield* serverSettings.getSettings).mcpEnabled) {
      return HttpServerResponse.jsonUnsafe({ error: "Cafe Code MCP is off." }, { status: 403 });
    }
    const startup = yield* ServerRuntimeStartup;
    const workspacePaths = yield* WorkspacePaths;
    const scheduledFollowups = yield* ScheduledFollowups;
    const operations = yield* makeMcpOperations;
    const webRequest = yield* boundedWebRequest(request);
    const { schedule } = yield* DesktopRestart;
    const { manage } = yield* DesktopPlugins;
    const requestScope = yield* Scope.Scope;

    const sourceSignal = request.source instanceof Request ? request.source.signal : undefined;
    if (sourceSignal?.aborted) {
      return yield* Effect.interrupt;
    }

    const webResponse = yield* Effect.callback<Response, AuthError>((resume, signal) => {
      const requestSignal = AbortSignal.any([
        webRequest.signal,
        signal,
        ...(sourceSignal ? [sourceSignal] : []),
      ]);
      // Stateless JSON responses are enough for Cafe's bounded control
      // tools and let each authenticated HTTP request own all MCP state.
      // No provider process or bearer token is retained after the response.
      const transport = new WebStandardStreamableHTTPServerTransport({
        enableJsonResponse: true,
      });
      const mcpServer = makeCafeMcpServer(
        {
          orchestrationEngine,
          projectionSnapshotQuery,
          providerRegistry,
          providerService,
          serverSettings,
          startup,
          workspacePaths,
          scheduledFollowups,
        },
        {
          ...(managementLaunchContext ? { managementLaunchContext } : {}),
          operations,
          ...(operationOwner ? { operationOwner } : {}),
          ...(manage ? { managePlugins: manage } : {}),
          ...(schedule
            ? { scheduleDesktopRestart: (onFailure) => schedule(requestScope, onFailure) }
            : {}),
          requestSignal,
        },
      );
      let closePromise: Promise<void> | undefined;
      const closeMcp = (): Promise<void> => {
        closePromise ??= Promise.allSettled([mcpServer.close(), transport.close()]).then(
          () => undefined,
        );
        return closePromise;
      };
      const aborted = Promise.withResolvers<undefined>();
      const onAbort = () => {
        void closeMcp();
        aborted.resolve(undefined);
      };
      if (requestSignal.aborted) {
        onAbort();
      } else {
        requestSignal.addEventListener("abort", onAbort, { once: true });
      }
      void (async () => {
        let outcome: Effect.Effect<Response, AuthError> | undefined;
        try {
          if (requestSignal.aborted) return;
          await mcpServer.connect(transport);
          if (requestSignal.aborted) return;
          const boundRequest = new Request(webRequest, { signal: requestSignal });
          const responsePromise = transport.handleRequest(boundRequest);
          void responsePromise.catch(() => undefined);
          const response = await Promise.race([responsePromise, aborted.promise]);
          if (response === undefined || requestSignal.aborted) return;
          outcome = Effect.succeed(response);
        } catch {
          if (requestSignal.aborted) return;
          outcome = Effect.fail(
            new AuthError({
              message: "Cafe Code MCP request failed.",
              status: 500,
            }),
          );
        } finally {
          requestSignal.removeEventListener("abort", onAbort);
          await closeMcp();
        }
        if (outcome !== undefined && !requestSignal.aborted) {
          resume(outcome);
        } else {
          resume(Effect.interrupt);
        }
      })();
      return Effect.promise(async () => {
        requestSignal.removeEventListener("abort", onAbort);
        aborted.resolve(undefined);
        await closeMcp();
      });
    });
    return HttpServerResponse.fromWeb(webResponse);
  }).pipe(
    Effect.catchTag("AuthError", respondToAuthError),
    Effect.catchTag("HttpBodyError", respondToHttpBodyError),
  ),
);
