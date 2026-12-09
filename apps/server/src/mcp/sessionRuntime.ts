// @effect-diagnostics nodeBuiltinImport:off
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ProviderDaemonClientConfig, ProviderInstanceId, ThreadId } from "@cafecode/contracts";
import { requestProviderDaemonJson } from "@cafecode/shared/providerDaemonHttp";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  ManagementLaunchContext,
  makeManagementLaunchContext,
} from "../auth/managementLaunchContext.ts";
import { ServerConfig } from "../config.ts";

export const MANAGEMENT_SESSION_DAEMON_PATH = "/management/session/authorize";
export const MANAGEMENT_SESSION_TOKEN_PREFIX = "cafe-mgmt-session:";
export const MANAGEMENT_SESSION_TOKEN_PATTERN = /^cafe-mgmt-session:[a-f0-9]{64}$/;
const RECEIPT_RETENTION_TTL = Duration.days(30);

export class ManagementSessionError extends Data.TaggedError("ManagementSessionError")<{
  readonly message: string;
}> {}

const denied = () =>
  new ManagementSessionError({
    message: "Cafe management tools are unavailable.",
  });

const digest = (token: string) =>
  createHash("sha256").update("cafe-management-session-v1\0").update(token).digest("hex");

export const isManagementSessionToken = (token: string): boolean =>
  MANAGEMENT_SESSION_TOKEN_PATTERN.test(token);

export const ManagementSessionAuthorizationRequest = Schema.Struct({
  token: Schema.String.check(Schema.isPattern(MANAGEMENT_SESSION_TOKEN_PATTERN)),
});

/** Only these verified session claims cross the internal daemon boundary.
 * Ephemeral management grants never persist to SQLite `auth_sessions` and
 * vanish automatically when their owning provider session or daemon exits. */
export const ManagementSessionAuthority = Schema.Struct({
  sessionId: Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/)),
  expiresAt: Schema.String,
  managementLaunchContext: Schema.optional(ManagementLaunchContext),
});
export type ManagementSessionAuthority = typeof ManagementSessionAuthority.Type;

export interface ManagementSessionIssueInput {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
}

export interface ManagementSessionGrant {
  readonly sessionId: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly managementLaunchContext?: ManagementLaunchContext | undefined;
  readonly revoke: () => void;
}

export interface ManagementSessionBroker {
  readonly issue: (
    input: ManagementSessionIssueInput,
  ) => Effect.Effect<ManagementSessionGrant, ManagementSessionError>;
}

export interface ManagementSessionRuntime extends ManagementSessionBroker {
  readonly authorize: (token: string) => Promise<ManagementSessionAuthority>;
  readonly close: () => void;
}

interface StoredGrant {
  readonly tokenDigest: string;
  readonly authority: ManagementSessionAuthority;
  revoked: boolean;
}

export function makeManagementSessionRuntime(): ManagementSessionRuntime {
  const grants = new Map<string, StoredGrant>();
  let closed = false;

  const issue: ManagementSessionBroker["issue"] = (input) =>
    Effect.gen(function* () {
      if (closed) return yield* denied();
      const now = yield* DateTime.now;
      if (closed) return yield* denied();
      const sessionId = randomUUID();
      const token = `${MANAGEMENT_SESSION_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
      const expiresAt = DateTime.formatIso(
        DateTime.add(now, { milliseconds: Duration.toMillis(RECEIPT_RETENTION_TTL) }),
      );
      const managementLaunchContext = makeManagementLaunchContext({
        threadId: input.threadId,
        providerInstanceId: input.providerInstanceId,
        launchNonce: randomUUID(),
      });
      const tokenDigest = digest(token);
      const authority: ManagementSessionAuthority = {
        sessionId,
        expiresAt,
        ...(managementLaunchContext ? { managementLaunchContext } : {}),
      };
      const stored: StoredGrant = {
        tokenDigest,
        authority,
        revoked: false,
      };
      grants.set(tokenDigest, stored);
      const revoke = () => {
        stored.revoked = true;
        grants.delete(tokenDigest);
      };
      return {
        sessionId,
        token,
        expiresAt,
        ...(managementLaunchContext ? { managementLaunchContext } : {}),
        revoke,
      } satisfies ManagementSessionGrant;
    });

  const authorize = async (token: string): Promise<ManagementSessionAuthority> => {
    if (closed || !isManagementSessionToken(token)) throw denied();
    const stored = grants.get(digest(token));
    if (!stored || stored.revoked) throw denied();
    return { ...stored.authority };
  };

  const close = () => {
    closed = true;
    for (const stored of grants.values()) {
      stored.revoked = true;
    }
    grants.clear();
  };

  return { issue, authorize, close };
}

let activeBroker: ManagementSessionBroker | undefined;
let authorizeInProviderRuntime:
  | ((token: string) => Promise<ManagementSessionAuthority>)
  | undefined;

export function readManagementSessionBroker(): ManagementSessionBroker | undefined {
  return activeBroker;
}

/** Register both acquisition and verification in the owning process. The
 * identity-checked release makes old-layer finalization safe after replacement. */
export function installManagementSessionRuntime(runtime: ManagementSessionRuntime): () => void {
  activeBroker = runtime;
  authorizeInProviderRuntime = runtime.authorize;
  return () => {
    if (activeBroker === runtime) activeBroker = undefined;
    if (authorizeInProviderRuntime === runtime.authorize) {
      authorizeInProviderRuntime = undefined;
    }
  };
}

export async function dispatchManagementSessionAuthorization(
  token: string,
): Promise<ManagementSessionAuthority> {
  if (!isManagementSessionToken(token) || !authorizeInProviderRuntime) throw denied();
  return authorizeInProviderRuntime(token);
}

function isSocketNotFoundError(cause: unknown): boolean {
  return cause !== null && typeof cause === "object" && "code" in cause && cause.code === "ENOENT";
}

const decodeAuthority = Schema.decodeUnknownSync(ManagementSessionAuthority);

async function remoteAuthorize(
  endpoint: ProviderDaemonClientConfig,
  token: string,
  signal?: AbortSignal,
): Promise<ManagementSessionAuthority> {
  if (!isManagementSessionToken(token)) throw denied();
  const response = await requestProviderDaemonJson(endpoint, MANAGEMENT_SESSION_DAEMON_PATH, {
    method: "POST",
    body: JSON.stringify({ token }),
    timeoutMs: 10_000,
    maxResponseBytes: 16 * 1024,
    ...(signal ? { signal } : {}),
  });
  if (response.statusCode !== 200) throw denied();
  return decodeAuthority(JSON.parse(response.body));
}

async function remoteAuthorizeFromEndpoints(
  endpoints: ReadonlyArray<ProviderDaemonClientConfig>,
  token: string,
  signal?: AbortSignal,
): Promise<ManagementSessionAuthority> {
  if (!isManagementSessionToken(token)) throw denied();
  for (const endpoint of endpoints) {
    if (signal?.aborted) throw denied();
    let response;
    try {
      response = await requestProviderDaemonJson(endpoint, MANAGEMENT_SESSION_DAEMON_PATH, {
        method: "POST",
        body: JSON.stringify({ token }),
        timeoutMs: 10_000,
        maxResponseBytes: 16 * 1024,
        ...(signal ? { signal } : {}),
      });
    } catch (cause) {
      if (endpoint.transport === "ipc" && isSocketNotFoundError(cause)) {
        continue;
      }
      throw denied();
    }
    if (response.statusCode === 200) {
      return decodeAuthority(JSON.parse(response.body));
    }
    if (response.statusCode === 403) {
      continue;
    }
    throw denied();
  }
  throw denied();
}

/** Dedicated authenticated daemon authorization for internal Cafe chat
 * management tokens, outside SQLite `auth_sessions` and the command ledger. */
export const makeManagementSessionService = Effect.gen(function* () {
  const configOption = yield* Effect.serviceOption(ServerConfig);
  const config = Option.getOrUndefined(configOption);
  const endpoints = config?.providerDaemon
    ? [config.providerDaemon, ...(config.drainingProviderDaemons ?? [])]
    : config?.providerSupervisor
      ? [config.providerSupervisor]
      : undefined;
  return {
    authorize: (token: string) =>
      Effect.tryPromise({
        try: (signal) =>
          endpoints
            ? remoteAuthorizeFromEndpoints(endpoints, token, signal)
            : dispatchManagementSessionAuthorization(token),
        catch: () => denied(),
      }),
  };
});

export const ManagementSessionRuntimeLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    // The UI/backend must not invalidate the detached provider's grants when a
    // window/backend restarts. A supervising daemon proxies to its actual owner.
    if (config.providerDaemon) return;
    if (config.providerSupervisor) {
      const endpoint = config.providerSupervisor;
      const forward = (token: string) => remoteAuthorize(endpoint, token);
      authorizeInProviderRuntime = forward;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (authorizeInProviderRuntime === forward) {
            authorizeInProviderRuntime = undefined;
          }
        }),
      );
      return;
    }
    const runtime = makeManagementSessionRuntime();
    const uninstall = installManagementSessionRuntime(runtime);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        uninstall();
        runtime.close();
      }),
    );
  }),
);
