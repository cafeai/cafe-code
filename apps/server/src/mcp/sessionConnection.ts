// @effect-diagnostics nodeBuiltinImport:off
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ProviderInstanceId, ThreadId } from "@cafecode/contracts";
import type { ProviderStartupFailureCategory } from "@cafecode/shared/providerStartupFailure";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { ServerConfig } from "../config.ts";
import { ProviderAdapterProcessError } from "../provider/Errors.ts";
import { prepareNativeMcpBridgeLaunch, resolveNativeMcpBridgeBinary } from "./nativeBridge.ts";
import { isSessionMcpTempStorageFullError, makeSessionMcpFiles } from "./sessionFiles.ts";
import { readManagementSessionBroker, type ManagementSessionBroker } from "./sessionRuntime.ts";

export class McpSessionError extends Data.TaggedError("McpSessionError")<{
  readonly message: string;
  readonly startupFailureCategory?: ProviderStartupFailureCategory;
}> {}
const unavailable = (cause?: unknown) =>
  isSessionMcpTempStorageFullError(cause)
    ? new McpSessionError({
        message: "The server temporary directory is full or over its disk quota.",
        startupFailureCategory: "temp-storage-full",
      })
    : new McpSessionError({
        message: "Cafe management tools are unavailable.",
        startupFailureCategory: "management-tools-attach",
      });

const preserveMcpSessionError = (error: unknown): McpSessionError =>
  error instanceof McpSessionError ? error : unavailable(error);

export function toMcpAttachmentProcessError(input: {
  readonly provider: string;
  readonly threadId: ThreadId;
  readonly cause: unknown;
  readonly fallbackDetail: string;
  readonly fallbackCategory?: ProviderStartupFailureCategory;
}): ProviderAdapterProcessError {
  const category =
    input.cause instanceof McpSessionError && input.cause.startupFailureCategory !== undefined
      ? input.cause.startupFailureCategory
      : isSessionMcpTempStorageFullError(input.cause)
        ? ("temp-storage-full" as const)
        : input.fallbackCategory;
  if (category === "temp-storage-full") {
    return new ProviderAdapterProcessError({
      provider: input.provider,
      threadId: input.threadId,
      detail: "The server temporary directory is full or over its disk quota.",
      startupFailureCategory: "temp-storage-full",
    });
  }
  return new ProviderAdapterProcessError({
    provider: input.provider,
    threadId: input.threadId,
    detail: input.fallbackDetail,
    ...(category !== undefined ? { startupFailureCategory: category } : {}),
  });
}

export interface ManagementMcpBinding {
  readonly name: string;
  readonly launch: {
    readonly command: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
  };
  readonly dispose: Effect.Effect<void>;
}

interface ManagementMcpSessionInput {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly sessionBroker?: ManagementSessionBroker;
  readonly port?: number;
}

/** The same owner authority as Grok's existing launch-time management MCP.
 * This is separate from the narrower scheduling and visualization capabilities.
 * A private session connection never edits a provider home, approval policy, or
 * persisted SQLite `auth_sessions`. */
export const makeManagementMcpSession = (
  input: ManagementMcpSessionInput & {
    readonly bridgeSource?: string;
    readonly executable?: string;
    readonly nativeBridgeBinary?: string | null;
  },
) =>
  Effect.gen(function* () {
    const broker = input.sessionBroker ?? readManagementSessionBroker();
    // Registry-only/metadata runtimes do not install the management session runtime.
    if (!broker) return undefined;
    const config = yield* ServerConfig;
    const port = input.port ?? config.cafeMcpPort ?? config.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return yield* unavailable();
    const scope = yield* Scope.make();
    const grant = yield* broker
      .issue({
        threadId: input.threadId,
        providerInstanceId: input.providerInstanceId,
      })
      .pipe(Effect.mapError(unavailable));
    yield* Scope.addFinalizer(scope, Effect.sync(grant.revoke));
    // Random names prevent config-table merging with a user/project server.
    const name = `cafe-code-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    // Revoke synchronously before touching files; a changed namespace cannot retain authority.
    const dispose = Effect.gen(function* () {
      grant.revoke();
      yield* Scope.close(scope, Exit.void);
    });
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
            stateDir: config.stateDir,
            nativeBridgeBinary: candidateNativeBinary,
            audience: "cafe-code",
            port,
            token: grant.token,
          }),
        catch: (cause) => unavailable(cause),
      });
      if (nativePrepared) {
        yield* Scope.addFinalizer(
          scope,
          Effect.tryPromise({ try: nativePrepared.files.remove, catch: unavailable }).pipe(
            Effect.catch(() =>
              Effect.logWarning("Private management MCP cleanup remains incomplete."),
            ),
          ),
        );
        return {
          name,
          launch: nativePrepared.launch,
          dispose,
        } satisfies ManagementMcpBinding;
      }
      const files = yield* Effect.tryPromise({
        try: () =>
          makeSessionMcpFiles({
            stateDir: config.stateDir,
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
            port,
            token: grant.token,
            audience: "cafe-code",
          }),
        catch: (cause) => unavailable(cause),
      });
      yield* Scope.addFinalizer(
        scope,
        Effect.tryPromise({ try: files.remove, catch: unavailable }).pipe(
          Effect.catch(() =>
            Effect.logWarning("Private management MCP cleanup remains incomplete."),
          ),
        ),
      );
      return {
        name,
        launch: {
          command:
            input.executable ??
            (process.platform === "linux" && process.env.APPIMAGE
              ? process.env.APPIMAGE
              : process.execPath),
          args: [files.bridgePath, files.connectionPath],
          env: { ELECTRON_RUN_AS_NODE: "1" },
        },
        dispose,
      } satisfies ManagementMcpBinding;
    }).pipe(
      Effect.onError(() => dispose),
      Effect.mapError(preserveMcpSessionError),
    );
  }).pipe(Effect.uninterruptible);
