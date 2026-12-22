import {
  GlobalMcpError,
  type GlobalMcpCompleteOAuthInput,
  type GlobalMcpDeleteInput,
  type GlobalMcpDeleteResult,
  type GlobalMcpDisconnectOAuthInput,
  type GlobalMcpListResult,
  type GlobalMcpProbeInput,
  type GlobalMcpProbeResult,
  type GlobalMcpSaveInput,
  type GlobalMcpServerSummary,
  type GlobalMcpSetEnabledInput,
  type GlobalMcpStartOAuthInput,
  type GlobalMcpStartOAuthResult,
  type GlobalMcpTestInput,
  type GlobalMcpTestResult,
} from "@cafecode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ServerConfig } from "../config.ts";
import {
  GlobalMcpOAuthCoordinator,
  probeRemoteMcpUrl,
  testGlobalMcpServer,
} from "./globalMcpOAuth.ts";
import { GlobalMcpStore } from "./globalMcpStore.ts";
import { readGlobalMcpProxyRuntime } from "./remoteMcpProxy.ts";

export interface GlobalMcpAccess {
  readonly canManage: boolean;
}

export interface GlobalMcpServiceShape {
  readonly list: (access: GlobalMcpAccess) => Effect.Effect<GlobalMcpListResult, GlobalMcpError>;
  readonly save: (
    access: GlobalMcpAccess,
    input: GlobalMcpSaveInput,
  ) => Effect.Effect<GlobalMcpServerSummary, GlobalMcpError>;
  readonly delete: (
    access: GlobalMcpAccess,
    input: GlobalMcpDeleteInput,
  ) => Effect.Effect<GlobalMcpDeleteResult, GlobalMcpError>;
  readonly setEnabled: (
    access: GlobalMcpAccess,
    input: GlobalMcpSetEnabledInput,
  ) => Effect.Effect<GlobalMcpServerSummary, GlobalMcpError>;
  readonly test: (
    access: GlobalMcpAccess,
    input: GlobalMcpTestInput,
  ) => Effect.Effect<GlobalMcpTestResult, GlobalMcpError>;
  readonly probe: (
    access: GlobalMcpAccess,
    input: GlobalMcpProbeInput,
  ) => Effect.Effect<GlobalMcpProbeResult, GlobalMcpError>;
  readonly startOAuth: (
    access: GlobalMcpAccess,
    input: GlobalMcpStartOAuthInput,
  ) => Effect.Effect<GlobalMcpStartOAuthResult, GlobalMcpError>;
  readonly completeOAuth: (
    access: GlobalMcpAccess,
    input: GlobalMcpCompleteOAuthInput,
  ) => Effect.Effect<GlobalMcpServerSummary, GlobalMcpError>;
  readonly disconnectOAuth: (
    access: GlobalMcpAccess,
    input: GlobalMcpDisconnectOAuthInput,
  ) => Effect.Effect<GlobalMcpServerSummary, GlobalMcpError>;
  readonly handleHttpOAuthCallback: (input: {
    readonly state: string;
    readonly code?: string | undefined;
    readonly iss?: string | undefined;
    readonly error?: string | undefined;
  }) => Effect.Effect<{ readonly serverName: string }, GlobalMcpError>;
}

export class GlobalMcpService extends Context.Service<GlobalMcpService, GlobalMcpServiceShape>()(
  "cafecode/GlobalMcpService",
) {}

const isGlobalMcpError = Schema.is(GlobalMcpError);

function mapToGlobalMcpError(cause: unknown, fallback: string): GlobalMcpError {
  if (isGlobalMcpError(cause)) return cause;
  return new GlobalMcpError({ code: "storage_unavailable", message: fallback });
}

function requireOwner(access: GlobalMcpAccess): Effect.Effect<void, GlobalMcpError> {
  return access.canManage
    ? Effect.void
    : Effect.fail(
        new GlobalMcpError({
          code: "not_authorized",
          message: "Only an owner connection can manage global MCP servers.",
        }),
      );
}

export const makeGlobalMcpService = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const store = new GlobalMcpStore({
    stateDir: config.stateDir,
    secretsDir: config.secretsDir,
  });
  const oauth = new GlobalMcpOAuthCoordinator(store);
  const defaultOrigin = `http://127.0.0.1:${config.cafeMcpPort ?? config.port}`;

  return GlobalMcpService.of({
    list: (access) =>
      access.canManage
        ? Effect.tryPromise({
            try: async () => ({
              canManage: true,
              servers: await store.listSummaries(oauth.pendingServerIds()),
            }),
            catch: (cause) => mapToGlobalMcpError(cause, "Global MCP servers could not be loaded."),
          })
        : Effect.succeed({ canManage: false, servers: [] }),

    save: (access, input) =>
      requireOwner(access).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: async () => {
              const saved = await store.save(input, oauth.pendingServerIds());
              const proxy = readGlobalMcpProxyRuntime()?.proxy;
              if (proxy) {
                if (!saved.enabled || saved.transport !== "http") {
                  proxy.revokeServer(saved.id);
                } else {
                  for (const provider of saved.disabledProviders) {
                    proxy.revokeServer(saved.id, provider);
                  }
                }
              }
              return saved;
            },
            catch: (cause) => mapToGlobalMcpError(cause, "Could not save this MCP server."),
          }),
        ),
      ),

    delete: (access, input) =>
      requireOwner(access).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: async () => {
              oauth.clearPendingForServer(input.id);
              readGlobalMcpProxyRuntime()?.proxy.revokeServer(input.id);
              const deleted = await store.delete(input.id);
              return { deleted };
            },
            catch: (cause) => mapToGlobalMcpError(cause, "Could not delete this MCP server."),
          }),
        ),
      ),

    setEnabled: (access, input) =>
      requireOwner(access).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: async () => {
              const updated = await store.setEnabled(
                input.id,
                input.enabled,
                oauth.pendingServerIds(),
              );
              if (!input.enabled) {
                readGlobalMcpProxyRuntime()?.proxy.revokeServer(input.id);
              }
              return updated;
            },
            catch: (cause) => mapToGlobalMcpError(cause, "Could not update this MCP server."),
          }),
        ),
      ),

    test: (access, input) =>
      requireOwner(access).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: () =>
              testGlobalMcpServer({
                store,
                id: input.id,
                pendingIds: oauth.pendingServerIds(),
              }),
            catch: (cause) =>
              mapToGlobalMcpError(cause, "Could not test this MCP server connection."),
          }),
        ),
      ),

    probe: (access, input) =>
      requireOwner(access).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: () => probeRemoteMcpUrl({ url: input.url }),
            catch: (cause) =>
              mapToGlobalMcpError(cause, "Could not inspect this remote MCP server."),
          }),
        ),
      ),

    startOAuth: (access, input) =>
      requireOwner(access).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: () =>
              oauth.startOAuth({
                id: input.id,
                defaultOrigin,
                ...(input.callbackOrigin ? { callbackOrigin: input.callbackOrigin } : {}),
              }),
            catch: (cause) =>
              isGlobalMcpError(cause)
                ? cause
                : new GlobalMcpError({
                    code: "oauth_failed",
                    message: "Could not start OAuth sign-in for this MCP server.",
                  }),
          }),
        ),
      ),

    completeOAuth: (access, input) =>
      requireOwner(access).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: () =>
              oauth.completeFromManualInput({
                id: input.id,
                callbackInput: input.callbackInput,
              }),
            catch: (cause) =>
              isGlobalMcpError(cause)
                ? cause
                : new GlobalMcpError({
                    code: "oauth_failed",
                    message: "Could not complete OAuth sign-in for this MCP server.",
                  }),
          }),
        ),
      ),

    disconnectOAuth: (access, input) =>
      requireOwner(access).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: async () => {
              oauth.clearPendingForServer(input.id);
              readGlobalMcpProxyRuntime()?.proxy.revokeServer(input.id);
              return await store.clearOAuth(input.id, oauth.pendingServerIds());
            },
            catch: (cause) =>
              mapToGlobalMcpError(cause, "Could not disconnect OAuth for this MCP server."),
          }),
        ),
      ),

    handleHttpOAuthCallback: (input) =>
      Effect.tryPromise({
        try: async () => {
          const result = await oauth.handleCallback(input);
          return { serverName: result.serverName };
        },
        catch: (cause) =>
          isGlobalMcpError(cause)
            ? cause
            : new GlobalMcpError({
                code: "oauth_failed",
                message: "Could not complete OAuth sign-in.",
              }),
      }),
  });
});

export const GlobalMcpServiceLive = Layer.effect(GlobalMcpService, makeGlobalMcpService);
