// @effect-diagnostics nodeBuiltinImport:off
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ProviderInstanceId, ThreadId } from "@cafecode/contracts";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { readProviderMcpCredentialIssuer } from "../auth/ProviderMcpCredentialBroker.ts";
import type { SessionCredentialServiceShape } from "../auth/Services/SessionCredentialService.ts";
import { makeManagementLaunchContext } from "../auth/managementLaunchContext.ts";
import { ServerConfig } from "../config.ts";
import { prepareNativeMcpBridgeLaunch, resolveNativeMcpBridgeBinary } from "./nativeBridge.ts";
import type { McpInProcessHttpTarget } from "./sdkRelay.ts";
import { makeSessionMcpFiles } from "./sessionFiles.ts";

export class McpSessionError extends Data.TaggedError("McpSessionError")<{
  readonly message: string;
}> {}
const unavailable = () =>
  new McpSessionError({ message: "Cafe management tools are unavailable." });

export interface ManagementMcpBinding {
  readonly name: string;
  readonly launch: {
    readonly command: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
  };
  readonly dispose: Effect.Effect<void>;
}

export interface ManagementMcpInProcessBinding {
  readonly name: string;
  readonly http: McpInProcessHttpTarget;
  readonly dispose: Effect.Effect<void>;
}

interface ManagementMcpSessionInput {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly credentials?: Pick<SessionCredentialServiceShape, "issue" | "revoke" | "verify">;
  readonly port?: number;
}

const makeManagedCredentialLoop = (
  input: ManagementMcpSessionInput,
  onRotated: (nextToken: string) => Effect.Effect<void, McpSessionError>,
) =>
  Effect.gen(function* () {
    const credentials = input.credentials ?? readProviderMcpCredentialIssuer();
    // Registry-only/metadata runtimes do not install the owner auth broker.
    if (!credentials) return undefined;
    const config = yield* ServerConfig;
    const port = input.port ?? config.cafeMcpPort ?? config.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return yield* unavailable();
    const scope = yield* Scope.make();
    const subject = `provider:cafe-management:${randomUUID()}`;
    // Snapshot one immutable context for this binding and every rotated SID.
    // A new provider opening mints a new nonce; no renderer/account defaults
    // participate in deciding which chat an omitted management argument means.
    const managementLaunchContext = makeManagementLaunchContext({
      threadId: input.threadId,
      providerInstanceId: input.providerInstanceId,
      launchNonce: randomUUID(),
    });
    const issuedIds = new Set<Parameters<typeof credentials.revoke>[0]>();
    const issue = credentials
      .issue({
        subject,
        role: "owner",
        method: "bearer-session-token",
        ...(managementLaunchContext ? { managementLaunchContext } : {}),
        ttl: Duration.days(30),
        client: {
          label: "Cafe management tools",
          deviceType: "bot",
          userAgent: "cafe-code-session-mcp",
        },
      })
      .pipe(
        Effect.tap((session) =>
          Effect.sync(() => {
            issuedIds.add(session.sessionId);
          }),
        ),
      );
    yield* Scope.addFinalizer(
      scope,
      Effect.suspend(() =>
        Effect.forEach([...issuedIds], (id) => credentials.revoke(id).pipe(Effect.ignore), {
          discard: true,
        }),
      ),
    );
    let credential = yield* issue.pipe(
      Effect.onError(() => Scope.close(scope, Exit.void)),
      Effect.mapError(unavailable),
    );
    let disposed = false;
    // Revocation is authoritative: an invalid credential is never repaired by
    // this background task.
    const refresh = Effect.gen(function* () {
      if (disposed) return;
      const verified = yield* credentials.verify(credential.token);
      const verifiedContext = verified.managementLaunchContext;
      const sameLaunchContext =
        managementLaunchContext === undefined
          ? verifiedContext === undefined
          : verifiedContext !== undefined &&
            verifiedContext.threadId === managementLaunchContext.threadId &&
            verifiedContext.providerInstanceId === managementLaunchContext.providerInstanceId &&
            verifiedContext.launchNonce === managementLaunchContext.launchNonce;
      if (
        verified.subject !== subject ||
        verified.role !== "owner" ||
        verified.method !== "bearer-session-token" ||
        !sameLaunchContext
      )
        return yield* unavailable();
      const now = yield* DateTime.now;
      if (
        DateTime.toEpochMillis(credential.expiresAt) - DateTime.toEpochMillis(now) >
        7 * 86400_000
      )
        return;
      const next = yield* issue;
      yield* onRotated(next.token).pipe(
        Effect.onError(() => credentials.revoke(next.sessionId).pipe(Effect.ignore)),
      );
      credential = next;
    }).pipe(
      Effect.catch(() => Effect.logWarning("Management MCP credential refresh is unavailable.")),
    );
    const startRefreshLoop = Effect.forever(
      Effect.sleep("1 day").pipe(Effect.andThen(refresh)),
    ).pipe(Effect.forkIn(scope));
    return {
      // Random names prevent config-table merging with a user/project server.
      name: `cafe-code-${randomUUID().replaceAll("-", "").slice(0, 16)}`,
      port,
      scope,
      getToken: () => {
        if (disposed) throw unavailable();
        return credential.token;
      },
      startRefreshLoop,
      // Revoke before touching files; a changed namespace cannot retain authority.
      dispose: Effect.gen(function* () {
        disposed = true;
        yield* Effect.forEach([...issuedIds], (id) => credentials.revoke(id).pipe(Effect.ignore), {
          discard: true,
        });
        yield* Scope.close(scope, Exit.void);
      }),
    };
  });

/** In-process owner management capability for providers whose SDK tunnels MCP
 * directly inside the provider daemon (zero temp files, zero child processes).
 * Preserves live token rotation and immediate synchronous disposal fencing. */
export const makeInProcessManagementMcpSession = (input: ManagementMcpSessionInput) =>
  Effect.gen(function* () {
    const core = yield* makeManagedCredentialLoop(input, () => Effect.void);
    if (!core) return undefined;
    yield* core.startRefreshLoop.pipe(
      Effect.onError(() => core.dispose),
      Effect.mapError(unavailable),
    );
    return {
      name: core.name,
      http: {
        target: "cafe-code",
        url: `http://127.0.0.1:${core.port}/mcp`,
        getToken: core.getToken,
      },
      dispose: core.dispose,
    } satisfies ManagementMcpInProcessBinding;
  }).pipe(Effect.uninterruptible);

/** The same owner authority as Grok's existing launch-time management MCP.
 * This is separate from the narrower scheduling and visualization capabilities.
 * A private session connection never edits a provider home or approval policy. */
export const makeManagementMcpSession = (
  input: ManagementMcpSessionInput & {
    readonly bridgeSource?: string;
    readonly executable?: string;
    readonly nativeBridgeBinary?: string | null;
  },
) =>
  Effect.gen(function* () {
    let replaceTokenFile: ((token: string) => Promise<void>) | undefined;
    const core = yield* makeManagedCredentialLoop(input, (nextToken) =>
      Effect.tryPromise({
        try: () => (replaceTokenFile ? replaceTokenFile(nextToken) : Promise.reject(unavailable())),
        catch: unavailable,
      }),
    );
    if (!core) return undefined;
    const candidateNativeBinary =
      input.nativeBridgeBinary === null
        ? undefined
        : input.nativeBridgeBinary !== undefined
          ? input.nativeBridgeBinary
          : input.bridgeSource === undefined && input.executable === undefined
            ? resolveNativeMcpBridgeBinary({ moduleUrl: import.meta.url })
            : undefined;
    return yield* Effect.gen(function* () {
      const nativePrepared = yield* Effect.tryPromise({
        try: () =>
          prepareNativeMcpBridgeLaunch({
            nativeBridgeBinary: candidateNativeBinary,
            audience: "cafe-code",
            port: core.port,
            token: core.getToken(),
          }),
        catch: unavailable,
      });
      if (nativePrepared) {
        replaceTokenFile = nativePrepared.files.replaceToken;
        yield* Scope.addFinalizer(
          core.scope,
          Effect.tryPromise({ try: nativePrepared.files.remove, catch: unavailable }).pipe(
            Effect.catch(() =>
              Effect.logWarning("Private management MCP cleanup remains incomplete."),
            ),
          ),
        );
        yield* core.startRefreshLoop;
        return {
          name: core.name,
          launch: nativePrepared.launch,
          dispose: core.dispose,
        } satisfies ManagementMcpBinding;
      }
      const files = yield* Effect.tryPromise({
        try: () =>
          makeSessionMcpFiles({
            bridgeSource:
              input.bridgeSource ??
              fileURLToPath(
                new URL(
                  import.meta.url.endsWith(".ts")
                    ? "../../dist/mcp-bridge.mjs"
                    : "./mcp-bridge.mjs",
                  import.meta.url,
                ),
              ),
            port: core.port,
            token: core.getToken(),
            audience: "cafe-code",
          }),
        catch: unavailable,
      });
      replaceTokenFile = files.replaceToken;
      yield* Scope.addFinalizer(
        core.scope,
        Effect.tryPromise({ try: files.remove, catch: unavailable }).pipe(
          Effect.catch(() =>
            Effect.logWarning("Private management MCP cleanup remains incomplete."),
          ),
        ),
      );
      yield* core.startRefreshLoop;
      return {
        name: core.name,
        launch: {
          command:
            input.executable ??
            (process.platform === "linux" && process.env.APPIMAGE
              ? process.env.APPIMAGE
              : process.execPath),
          args: [files.bridgePath, files.connectionPath],
          env: { ELECTRON_RUN_AS_NODE: "1" },
        },
        dispose: core.dispose,
      } satisfies ManagementMcpBinding;
    }).pipe(
      Effect.onError(() => core.dispose),
      Effect.mapError(unavailable),
    );
  }).pipe(Effect.uninterruptible);
