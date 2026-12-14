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

    const webResponse = yield* Effect.tryPromise({
      try: async () => {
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
            requestSignal: webRequest.signal,
          },
        );
        try {
          await mcpServer.connect(transport);
          return await transport.handleRequest(webRequest);
        } finally {
          await mcpServer.close().catch(() => undefined);
          await transport.close().catch(() => undefined);
        }
      },
      catch: () =>
        new AuthError({
          message: "Cafe Code MCP request failed.",
          status: 500,
        }),
    });
    return HttpServerResponse.fromWeb(webResponse);
  }).pipe(
    Effect.catchTag("AuthError", respondToAuthError),
    Effect.catchTag("HttpBodyError", respondToHttpBodyError),
  ),
);
