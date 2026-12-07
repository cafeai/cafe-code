// @effect-diagnostics nodeBuiltinImport:off
import {
  PROVIDER_DAEMON_EVENTS_PATH,
  PROVIDER_DAEMON_HEALTH_PATH,
  PROVIDER_DAEMON_RPC_PATH,
  ProviderDaemonAdapterCapabilities,
  ProviderDaemonEventRecord,
  ProviderDaemonHealth,
  ProviderDaemonInstanceRoutingInfo,
  ProviderDaemonRpcEnvelope,
  ProviderDaemonRpcRequest,
  ProviderDaemonRpcResultByMethod,
  ProviderDaemonSessionReconfigurationRefusal,
  ProviderDaemonFailedRootRetirementRefusal,
  type ThreadId,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderDaemonClientConfig,
  type ProviderCompactThreadInput,
  type ProviderSessionStartInput,
  type ProviderSendTurnInput,
} from "@cafecode/contracts";
import {
  ProviderDaemonHttpStatusError,
  requestProviderDaemonJson,
  streamProviderDaemonNdjson,
} from "@cafecode/shared/providerDaemonHttp";
import { PROVIDER_PIPELINE_POLICY } from "@cafecode/shared/providerPipelinePolicy";
import {
  addProviderBackendBridgeDiagnostics,
  setProviderBackendBridgeDiagnostics,
} from "@cafecode/shared/providerPipelineDiagnostics";
import * as crypto from "node:crypto";
import { types as utilTypes } from "node:util";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  ProviderAdapterRequestError,
  ProviderAdapterRewindOutcomeUnknownError,
  ProviderValidationError,
  type ProviderServiceError,
} from "../provider/Errors.ts";
import type { ProviderAdapterCapabilities } from "../provider/Services/ProviderAdapter.ts";
import type { ProviderInstanceRoutingInfo } from "../provider/Services/ProviderAdapterRegistry.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../provider/Services/ProviderService.ts";
import { ServerConfig } from "../config.ts";
import { ProjectionStateRepository } from "../persistence/Services/ProjectionState.ts";
import { ProjectionStateRepositoryLive } from "../persistence/Layers/ProjectionState.ts";
import {
  attachProviderDaemonRuntimeEventCursor,
  PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
  PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR,
  rewindProviderDaemonCursorForReplay,
} from "./ProviderDaemonRuntimeCursor.ts";
import { providerDaemonRequestThreadIds } from "./ProviderDaemonThreadIdentity.ts";

export { providerDaemonRequestThreadIds } from "./ProviderDaemonThreadIdentity.ts";

const decodeRpcEnvelopeJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderDaemonRpcEnvelope),
);
const decodeHealthJson = Schema.decodeUnknownSync(Schema.fromJsonString(ProviderDaemonHealth));
const decodeEventRecordJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderDaemonEventRecord),
);
const decodeAdapterCapabilities = Schema.decodeUnknownSync(ProviderDaemonAdapterCapabilities);
const decodeInstanceRoutingInfo = Schema.decodeUnknownSync(ProviderDaemonInstanceRoutingInfo);
const encodeRpcRequestJson = Schema.encodeSync(Schema.fromJsonString(ProviderDaemonRpcRequest));
const validateRpcRequest = Schema.encodeSync(ProviderDaemonRpcRequest);
const VOID_RPC_METHODS = new Set<ProviderDaemonRpcRequest["method"]>([
  "cancelFailedRootRecovery",
  "respondToInteraction",
  "discardSessionFork",
  "interruptTurn",
  "respondToRequest",
  "respondToUserInput",
  "snoozeUserInput",
  "stopSession",
  "fenceIdleCodexReap",
  "quiesceThreadForHardDelete",
  "rollbackConversation",
  "prepareConversationRollback",
  "commitConversationRollback",
  "finishConversationRollback",
  "compactThread",
]);
const MUTATING_RPC_METHODS = new Set<ProviderDaemonRpcRequest["method"]>([
  "controlTask",
  "startSession",
  "forkSession",
  "discardSessionFork",
  "sendTurn",
  "prepareFailedRootRecovery",
  "cancelFailedRootRecovery",
  "steerTurn",
  "interruptTurn",
  "respondToRequest",
  "respondToUserInput",
  "snoozeUserInput",
  "stopSession",
  "reapIdleGeminiSession",
  "reapIdleClaudeSession",
  "reapIdleCodexSession",
  "reapIdleSession",
  "fenceIdleCodexReap",
  "quiesceThreadForHardDelete",
  "restartProviderRuntime",
  "setGoal",
  "clearGoal",
  "rollbackConversation",
  "prepareConversationRollback",
  "commitConversationRollback",
  "finishConversationRollback",
  "compactThread",
]);
const PROVIDER_DAEMON_REPLAY_OVERLAP_EVENTS = 1_000;
const PROVIDER_DAEMON_REPLAY_HEALTH_TIMEOUT_MS = 5_000;
export const PROVIDER_DAEMON_REAP_FENCE_TIMEOUT_MS = 5_000;
// A bridge's capability is immutable for its lifetime. A rejected capability
// cannot heal through rapid reconnects; retain a slow, bounded retry so a
// temporarily rejecting endpoint can recover without a log/connection storm.
export const PROVIDER_DAEMON_AUTHENTICATION_RETRY_MS = 30_000;
const PROVIDER_DAEMON_STREAM_RETRY_MS = 500;

function providerDaemonUrl(config: ProviderDaemonClientConfig, path: string): URL {
  return new URL(
    path,
    config.httpBaseUrl.endsWith("/") ? config.httpBaseUrl : `${config.httpBaseUrl}/`,
  );
}

/**
 * Internal transport error retaining the daemon's structured RPC error tag.
 *
 * The public service still exposes `ProviderAdapterRequestError`, but retaining
 * this tag prevents callers from confusing a refused daemon socket with a
 * genuine `ProviderUnsupportedError` returned by the remote registry.
 */
export class ProviderDaemonRpcResponseError extends Error {
  readonly remoteErrorTag: string;
  readonly sessionReconfigurationRefusal?: ProviderDaemonSessionReconfigurationRefusal;
  readonly failedRootRetirementRefusal?: ProviderDaemonFailedRootRetirementRefusal;

  constructor(
    remoteErrorTag: string,
    message: string,
    sessionReconfigurationRefusal?: ProviderDaemonSessionReconfigurationRefusal,
    failedRootRetirementRefusal?: ProviderDaemonFailedRootRetirementRefusal,
  ) {
    super(message);
    this.name = "ProviderDaemonRpcResponseError";
    this.remoteErrorTag = remoteErrorTag;
    if (sessionReconfigurationRefusal !== undefined) {
      this.sessionReconfigurationRefusal = sessionReconfigurationRefusal;
    }
    if (failedRootRetirementRefusal !== undefined) {
      this.failedRootRetirementRefusal = failedRootRetirementRefusal;
    }
  }
}

export class ProviderDaemonAuthenticationError extends ProviderDaemonRpcResponseError {
  readonly statusCode: 401 | 403;

  constructor(statusCode: 401 | 403) {
    super(
      "ProviderDaemonAuthenticationError",
      `Cafe lost authorization to its local provider daemon (HTTP ${statusCode}); restart Cafe Code to reconnect.`,
    );
    this.name = "ProviderDaemonAuthenticationError";
    this.statusCode = statusCode;
  }
}

/** Inventory failure conveys no evidence about whether provider work is still live. */
export class ProviderDaemonSessionInventoryUnavailableError extends Error {
  readonly _tag = "ProviderDaemonSessionInventoryUnavailableError";

  constructor() {
    super("Provider daemon session inventory is unavailable; active-session ownership is unknown.");
    this.name = "ProviderDaemonSessionInventoryUnavailableError";
  }
}

function requireAuthorizedDaemonResponse(statusCode: number): void {
  // An authentication response is not an RPC envelope. In particular, never
  // decode or attach its body to a schema error that could echo response data.
  if (statusCode === 401 || statusCode === 403) {
    throw new ProviderDaemonAuthenticationError(statusCode);
  }
}

function remoteAuthenticationStatus(cause: unknown): 401 | 403 | undefined {
  if (cause instanceof ProviderDaemonAuthenticationError) return cause.statusCode;
  // Preserve nominal local error classification here; structural wire lookalikes must not acquire this control/recovery outcome.
  // @effect-diagnostics-next-line instanceOfSchema:off
  if (
    cause instanceof ProviderAdapterRequestError &&
    cause.cause instanceof ProviderDaemonAuthenticationError
  ) {
    return cause.cause.statusCode;
  }
  return undefined;
}

export function toRemoteRequestError(
  method: string,
  cause: unknown,
  request?: ProviderDaemonRpcRequest,
): ProviderAdapterRequestError {
  // Even a Proxy around a real typed error may fabricate own descriptors, and
  // a revoked one throws during instanceof. Never inspect or retain that
  // executable object as a decoded semantic receipt or diagnostic cause.
  if (typeof cause === "object" && cause !== null && utilTypes.isProxy(cause))
    cause = new Error("The provider request failed without a trusted error receipt.");
  if (
    cause instanceof ProviderDaemonHttpStatusError &&
    (cause.statusCode === 401 || cause.statusCode === 403)
  ) {
    cause = new ProviderDaemonAuthenticationError(cause.statusCode);
  }
  const authenticationStatus = remoteAuthenticationStatus(cause);
  if (authenticationStatus !== undefined) {
    addProviderBackendBridgeDiagnostics({ authenticationFailureCount: 1 });
    setProviderBackendBridgeDiagnostics({ lastAuthenticationFailureStatus: authenticationStatus });
  }
  // A retained-policy continuation is permitted only after the authenticated
  // daemon explicitly refuses this startSession reconfiguration. Keep older
  // envelopes and every unrelated method/error on their original outer tag;
  // human-readable detail and arbitrary native tags never mint this authority.
  const outerTagDescriptor =
    cause instanceof ProviderDaemonRpcResponseError
      ? Object.getOwnPropertyDescriptor(cause, "remoteErrorTag")
      : undefined;
  const remoteErrorTag =
    outerTagDescriptor !== undefined &&
    "value" in outerTagDescriptor &&
    typeof outerTagDescriptor.value === "string"
      ? outerTagDescriptor.value
      : undefined;
  const refusalDescriptor =
    cause instanceof ProviderDaemonRpcResponseError
      ? Object.getOwnPropertyDescriptor(cause, "sessionReconfigurationRefusal")
      : undefined;
  const sessionReconfigurationRefusal =
    method === "startSession" &&
    cause instanceof ProviderDaemonRpcResponseError &&
    remoteErrorTag === "ProviderAdapterRequestError" &&
    refusalDescriptor !== undefined &&
    "value" in refusalDescriptor &&
    Schema.is(ProviderDaemonSessionReconfigurationRefusal)(refusalDescriptor.value)
      ? refusalDescriptor.value
      : undefined;
  const retirementDescriptor =
    cause instanceof ProviderDaemonRpcResponseError
      ? Object.getOwnPropertyDescriptor(cause, "failedRootRetirementRefusal")
      : undefined;
  const expected = request?.method === "sendTurn" ? request.payload.expectedFailedRoot : undefined;
  // Only the decoded response to this complete cold-recovery request can prove
  // zero retirement/input. The command ledger separately binds the entire
  // schema-canonical body, including input and failure identity. A generic RPC
  // error, similarly named native tag, getter or legacy omission is unknown.
  const failedRootRetirementRefusal =
    method === "sendTurn" &&
    request?.method === "sendTurn" &&
    expected?.restartSession === true &&
    expected.providerInstanceId !== undefined &&
    expected.observedAt !== undefined &&
    cause instanceof ProviderDaemonRpcResponseError &&
    remoteErrorTag === "ProviderAdapterRequestError" &&
    retirementDescriptor !== undefined &&
    "value" in retirementDescriptor &&
    Schema.is(ProviderDaemonFailedRootRetirementRefusal)(retirementDescriptor.value)
      ? retirementDescriptor.value
      : undefined;
  // These two reserved values are facts, never outer exception classes. A
  // legacy/arbitrary envelope spelling one directly cannot bypass the additive
  // witness or borrow start-only authority for another operation.
  const genericRemoteErrorTag =
    remoteErrorTag === undefined ||
    Schema.is(ProviderDaemonSessionReconfigurationRefusal)(remoteErrorTag)
      ? "ProviderAdapterRequestError"
      : remoteErrorTag;
  return new ProviderAdapterRequestError({
    provider: "provider-daemon",
    method,
    detail: cause instanceof Error ? cause.message : String(cause),
    ...(cause instanceof ProviderDaemonRpcResponseError
      ? { remoteErrorTag: sessionReconfigurationRefusal ?? genericRemoteErrorTag }
      : {}),
    ...(failedRootRetirementRefusal === undefined ? {} : { failedRootRetirementRefusal }),
    cause,
  });
}

function toProviderRuntimeEndpointUnavailable(): ProviderValidationError {
  return new ProviderValidationError({
    operation: "ProviderDaemonRemoteProviderService",
    issue: "Provider daemon or supervisor endpoint is not configured for this server process.",
  });
}

export function providerDaemonCompactionRequest(
  input: ProviderCompactThreadInput,
): Extract<ProviderDaemonRpcRequest, { method: "compactThread" }> {
  return {
    method: "compactThread",
    payload: input,
    // Public command ids may be shorter than the daemon's 16-character
    // minimum. Namespacing preserves stable retry identity for every valid id.
    commandId: "thread.compaction:" + input.operationId,
  };
}

type ConversationRollbackRequest = Extract<
  ProviderDaemonRpcRequest,
  {
    method:
      | "prepareConversationRollback"
      | "commitConversationRollback"
      | "finishConversationRollback";
  }
>;

const isConversationRollbackRequest = (
  request: ProviderDaemonRpcRequest,
): request is ConversationRollbackRequest =>
  request.method === "prepareConversationRollback" ||
  request.method === "commitConversationRollback" ||
  request.method === "finishConversationRollback";

/**
 * Every retry of one transaction phase has the same durable identity. Finish
 * outcomes are distinct phases: an aborted release must never borrow a prior
 * committed receipt. The daemon ledger additionally binds the complete payload,
 * including thread/checkpoint/control sequence and the exact completion proof.
 */
export function providerDaemonConversationRollbackRequest<R extends ConversationRollbackRequest>(
  request: R,
): R & { readonly commandId: string } {
  const outcome =
    request.method === "finishConversationRollback" ? `:${request.payload.outcome}` : "";
  return {
    ...request,
    commandId: `thread.rewind:${request.payload.operationId}:${request.method}${outcome}`,
  };
}

export const attachCommandIdToMutatingProviderDaemonRequest = <
  M extends ProviderDaemonRpcRequest["method"],
>(
  request: Extract<ProviderDaemonRpcRequest, { readonly method: M }>,
): Extract<ProviderDaemonRpcRequest, { readonly method: M }> => {
  const commandId = "commandId" in request ? request.commandId : undefined;
  return (
    MUTATING_RPC_METHODS.has(request.method)
      ? { ...request, commandId: commandId ?? crypto.randomUUID() }
      : request
  ) as Extract<ProviderDaemonRpcRequest, { readonly method: M }>;
};

export const isVoidProviderDaemonRpcMethod = (
  method: ProviderDaemonRpcRequest["method"],
): boolean => VOID_RPC_METHODS.has(method);

type ProviderDaemonControlRequester = typeof requestProviderDaemonJson;

const RETRYABLE_PROVIDER_DAEMON_CONTROL_ERROR_CODES = new Set(["ECONNRESET", "EPIPE"]);

/**
 * Classify only transport resets that occur before Cafe has decoded a daemon
 * RPC envelope. Do not use message substring matching here: daemon-side
 * structured errors, schema failures, timeouts, and provider failures must not
 * be replayed merely because their human-readable text happens to mention a
 * connection.
 */
export function isRetryableProviderDaemonControlError(cause: unknown): boolean {
  if (cause === null || typeof cause !== "object" || !("code" in cause)) {
    return false;
  }
  const code = cause.code;
  return typeof code === "string" && RETRYABLE_PROVIDER_DAEMON_CONTROL_ERROR_CODES.has(code);
}

/**
 * Send one RPC request with a single reset-only retry.
 *
 * The mutation command id and encoded JSON are deliberately constructed once,
 * before either transport attempt. A daemon may have durably executed the
 * first request even when its response socket resets; replaying byte-identical
 * input lets the daemon CommandLedger return that existing result instead of
 * performing the mutation twice. Never move command-id attachment into the
 * attempt loop or wrap the outer `rpc` Effect in a generic retry policy.
 */
const isPrivateFailedRootRecoveryRequest = (request: ProviderDaemonRpcRequest): boolean =>
  request.method === "prepareFailedRootRecovery" ||
  request.method === "readFailedRootRecovery" ||
  request.method === "cancelFailedRootRecovery" ||
  (request.method === "sendTurn" && request.payload.preparedFailedRootRecovery !== undefined);

export async function requestProviderDaemonRpcJsonWithStableRetry<
  M extends ProviderDaemonRpcRequest["method"],
>(
  daemonConfig: ProviderDaemonClientConfig,
  request: Extract<ProviderDaemonRpcRequest, { readonly method: M }>,
  requestJson: ProviderDaemonControlRequester = requestProviderDaemonJson,
  options?: { readonly timeoutMs?: number },
) {
  const requestWithCommandId = attachCommandIdToMutatingProviderDaemonRequest(request);
  const body = encodeRpcRequestJson(requestWithCommandId);
  const attempt = async () => {
    const response = await requestJson(daemonConfig, PROVIDER_DAEMON_RPC_PATH, {
      method: "POST",
      body,
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    requireAuthorizedDaemonResponse(response.statusCode);
    return response;
  };

  try {
    return await attempt();
  } catch (cause) {
    // These actions have no durable replay receipt. A lost acknowledgement is
    // inconclusive; it must never repeat native sign-in or security consent.
    // An uncertain idle reap is settled by its separate fence; a new
    // pre-execution refusal cannot settle the original request.
    if (
      request.method === "loginProvider" ||
      request.method === "refreshSecurity" ||
      request.method === "manageMcp" ||
      request.method === "reapIdleCodexSession" ||
      request.method === "reapIdleSession" ||
      isPrivateFailedRootRecoveryRequest(request) ||
      !isRetryableProviderDaemonControlError(cause)
    ) {
      throw cause;
    }
    return attempt();
  }
}

// Only these typed refusals establish that the requested phase was rejected
// before its mutation boundary. Generic request failures, ledger failures,
// already-running receipts and mismatched identities remain inconclusive.
const DEFINITIVE_REWIND_REFUSALS = new Set([
  "ProviderValidationError",
  "ProviderAdapterValidationError",
  "ProviderUnsupportedError",
  "ProviderInstanceNotFoundError",
  "ProviderSessionNotFoundError",
  "ProviderAdapterSessionNotFoundError",
  "ProviderAdapterSessionClosedError",
  "ProviderDaemonThreadRetired",
  "ProviderDaemonMissingCommandId",
]);

/**
 * Qualify phase acknowledgements independently of the generic void RPC path.
 * A lost/invalid response can hide an applied rewind, so it must not be
 * interpreted as an ordinary refusal that authorizes filesystem compensation.
 * Neither transport bodies nor provider causes survive the fixed unknown error.
 * The only automatic replay is the existing single reset-only, byte-identical
 * command-ledger retry; there is no new mutation attempt or provider restart.
 */
export async function requestProviderDaemonConversationRollback(
  daemonConfig: ProviderDaemonClientConfig,
  request: ConversationRollbackRequest,
  requestJson: ProviderDaemonControlRequester = requestProviderDaemonJson,
): Promise<void> {
  // Fail malformed local inputs before entering the possibly-submitted region.
  // This remains ordinary validation, not a claim that an invalid request ran.
  validateRpcRequest(request);
  let definitiveRefusal: ProviderAdapterRequestError | undefined;
  try {
    const response = await requestProviderDaemonRpcJsonWithStableRetry(
      daemonConfig,
      providerDaemonConversationRollbackRequest(request),
      requestJson,
    );
    const envelope = decodeRpcEnvelopeJson(response.body);
    if (!envelope.ok) {
      if (DEFINITIVE_REWIND_REFUSALS.has(envelope.error.tag)) {
        // Tags retain recovery meaning, but arbitrary native diagnostics must
        // not leak through this security-sensitive cross-store boundary.
        definitiveRefusal = toRemoteRequestError(
          request.method,
          new ProviderDaemonRpcResponseError(
            envelope.error.tag,
            "The provider refused this rewind phase before applying it.",
          ),
        );
        throw definitiveRefusal;
      }
      throw new ProviderAdapterRewindOutcomeUnknownError({});
    }
    // The server encodes successful void values as JSON null. Missing, forged
    // or unexpected values cannot certify a destructive transaction phase.
    if (response.statusCode < 200 || response.statusCode >= 300 || envelope.value !== null)
      throw new ProviderAdapterRewindOutcomeUnknownError({});
  } catch (cause) {
    // Only the error created from the decoded server refusal above is definite;
    // a transport exception with a similar-looking tag has no such authority.
    if (definitiveRefusal !== undefined && cause === definitiveRefusal) throw definitiveRefusal;
    if (cause instanceof ProviderDaemonAuthenticationError) {
      // Preserve bounded authentication diagnostics without retaining its
      // cause: a prior reset-only attempt might already have applied the phase.
      toRemoteRequestError(request.method, cause);
    }
    throw new ProviderAdapterRewindOutcomeUnknownError({});
  }
}

/** Reject locally retired identities before evaluating the HTTP request. */
export const guardRemoteProviderThreadOperation = <A, E, R>(input: {
  readonly retiredThreadIds: ReadonlySet<string>;
  readonly operation: string;
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly effect: Effect.Effect<A, E, R>;
}): Effect.Effect<A, E | ProviderValidationError, R> =>
  Effect.suspend((): Effect.Effect<A, E | ProviderValidationError, R> => {
    const retiredThreadId = input.threadIds.find((threadId) =>
      input.retiredThreadIds.has(String(threadId)),
    );
    return retiredThreadId === undefined
      ? input.effect
      : Effect.fail(
          new ProviderValidationError({
            operation: input.operation,
            issue: `Thread '${retiredThreadId}' is permanently retired and cannot accept provider work.`,
          }),
        );
  });

// Preserve nominal local error classification here; structural wire lookalikes must not acquire this control/recovery outcome.
// @effect-diagnostics-next-line instanceOfSchema:off
const rpc = <M extends ProviderDaemonRpcRequest["method"]>(
  daemonConfig: ProviderDaemonClientConfig,
  request: Extract<ProviderDaemonRpcRequest, { readonly method: M }>,
  options?: { readonly timeoutMs?: number },
) =>
  Effect.tryPromise({
    try: async () => {
      if (isConversationRollbackRequest(request)) {
        await requestProviderDaemonConversationRollback(daemonConfig, request);
        return undefined as Schema.Schema.Type<(typeof ProviderDaemonRpcResultByMethod)[M]>;
      }
      const response = await requestProviderDaemonRpcJsonWithStableRetry(
        daemonConfig,
        request,
        requestProviderDaemonJson,
        options,
      );
      const envelope = decodeRpcEnvelopeJson(response.body);
      if (!envelope.ok) {
        const rootCause = envelope.error.diagnostics?.causeChain.find(
          (entry) => entry.message !== envelope.error.message && entry.message.length > 0,
        );
        throw new ProviderDaemonRpcResponseError(
          envelope.error.tag,
          rootCause === undefined
            ? `${envelope.error.tag}: ${envelope.error.message}`
            : `${envelope.error.tag}: ${envelope.error.message}; caused by ${rootCause.message}`,
          envelope.error.sessionReconfigurationRefusal,
          envelope.error.failedRootRetirementRefusal,
        );
      }
      if (isVoidProviderDaemonRpcMethod(request.method)) {
        return undefined as Schema.Schema.Type<(typeof ProviderDaemonRpcResultByMethod)[M]>;
      }
      const resultSchema = ProviderDaemonRpcResultByMethod[request.method];
      return Schema.decodeUnknownSync(resultSchema)(envelope.value) as Schema.Schema.Type<
        (typeof ProviderDaemonRpcResultByMethod)[M]
      >;
    },
    catch: (cause) =>
      isPrivateFailedRootRecoveryRequest(request)
        ? new ProviderAdapterRequestError({
            provider: "codex",
            method: request.method,
            detail: "Private recovery is unavailable or uncertain.",
          })
        : isConversationRollbackRequest(request) &&
            (cause instanceof ProviderAdapterRewindOutcomeUnknownError ||
              cause instanceof ProviderAdapterRequestError)
          ? cause
          : toRemoteRequestError(request.method, cause, request),
  });

/**
 * Read one exact instance's capability through the ordinary authenticated RPC
 * and both existing result decoders. Keeping this finite read separate from
 * constructing the bridge permits isolated transport qualification without
 * opening its perpetual event subscription or invoking a provider process.
 * Missing/false capability remains unsupported; malformed wire data fails the
 * normal RPC schema boundary rather than acquiring truthy execution authority.
 */
export const requestProviderDaemonCapabilities = (
  daemonConfig: ProviderDaemonClientConfig,
  instanceId: ProviderInstanceId,
) =>
  rpc(daemonConfig, { method: "getCapabilities", payload: { instanceId } }).pipe(
    Effect.map(
      (capabilities) => decodeAdapterCapabilities(capabilities) as ProviderAdapterCapabilities,
    ),
  );

/**
 * A legacy daemon can decode an unknown field by discarding it. Consequently a
 * numeric override, or an idle guard that clears a former override, must never
 * reach startSession before this exact authenticated owner advertises support.
 * Native inheritance without reconfiguration remains compatible with legacy
 * hosts and does not cause a capability request. This read grants no retirement
 * authority: the daemon must still perform the final locked native idle check.
 */
export const guardRemoteCodexContextWindowStart = <A, E, R, E2, R2>(input: {
  readonly request: ProviderSessionStartInput;
  readonly readCapabilities: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderAdapterCapabilities, E, R>;
  readonly effect: Effect.Effect<A, E2, R2>;
}): Effect.Effect<A, E | E2 | ProviderValidationError, R | R2> =>
  Effect.gen(function* () {
    const requiresSupport =
      typeof input.request.codexContextWindowOverride === "number" ||
      input.request.requireIdleForCodexContextWindowChange === true;
    if (!requiresSupport) return yield* input.effect;
    if (input.request.provider !== "codex" || input.request.providerInstanceId === undefined) {
      return yield* new ProviderValidationError({
        operation: "ProviderDaemonRemoteProviderService.startSession",
        issue: "A context-window reconfiguration requires an exact Codex provider instance.",
      });
    }
    const capabilities = yield* input.readCapabilities(input.request.providerInstanceId);
    if (capabilities.codexContextWindow !== true || capabilities.codexContextCompaction !== true) {
      return yield* new ProviderValidationError({
        operation: "ProviderDaemonRemoteProviderService.startSession",
        issue: "This Codex owner does not support paired context and compaction reconfiguration.",
      });
    }
    return yield* input.effect;
  });

/** Negotiate the exact authenticated owner's cold-recovery fence before RPC. */
export const guardRemoteCodexFailedRootRestart = <A, E, R, E2, R2>(input: {
  readonly request: ProviderSendTurnInput;
  readonly readCapabilities: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderAdapterCapabilities, E, R>;
  readonly effect: Effect.Effect<A, E2, R2>;
}): Effect.Effect<A, E | E2 | ProviderValidationError, R | R2> =>
  Effect.gen(function* () {
    const expected = input.request.expectedFailedRoot;
    if (expected?.restartSession !== true) return yield* input.effect;
    if (expected.providerInstanceId === undefined || expected.observedAt === undefined)
      return yield* new ProviderValidationError({
        operation: "ProviderDaemonRemoteProviderService.sendTurn",
        issue: "Failed-root restart requires an exact owner and failure timestamp.",
      });
    const capabilities = yield* input.readCapabilities(expected.providerInstanceId);
    if (capabilities.codexFailedRootRestart !== true)
      return yield* new ProviderValidationError({
        operation: "ProviderDaemonRemoteProviderService.sendTurn",
        issue: "This Codex owner does not support guarded failed-root session restart.",
      });
    return yield* input.effect;
  });

/** Refuse before private opening/paid RPC unless the exact account advertises
 * this separate phased capability. Legacy owners may silently drop fields. */
export const guardRemoteCodexPhasedRecovery = <A, E, R, E2, R2>(input: {
  readonly request: ProviderSendTurnInput;
  readonly readCapabilities: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderAdapterCapabilities, E, R>;
  readonly effect: Effect.Effect<A, E2, R2>;
}): Effect.Effect<A, E | E2 | ProviderValidationError, R | R2> =>
  Effect.gen(function* () {
    const expected = input.request.expectedFailedRoot;
    if (
      expected?.restartSession !== true ||
      expected.providerInstanceId === undefined ||
      expected.observedAt === undefined
    )
      return yield* new ProviderValidationError({
        operation: "ProviderDaemonRemoteProviderService.phasedRecovery",
        issue: "Private recovery is unavailable.",
      });
    const capabilities = yield* input.readCapabilities(expected.providerInstanceId);
    if (capabilities.codexPhasedFailedRootRecovery !== true)
      return yield* new ProviderValidationError({
        operation: "ProviderDaemonRemoteProviderService.phasedRecovery",
        issue: "Private recovery is unavailable.",
      });
    return yield* input.effect;
  });

async function readEventStream(
  daemonConfig: ProviderDaemonClientConfig,
  afterCursor: number,
  onRecord: (record: typeof ProviderDaemonEventRecord.Type) => Promise<void>,
): Promise<void> {
  const url = providerDaemonUrl(daemonConfig, PROVIDER_DAEMON_EVENTS_PATH);
  url.searchParams.set("after", String(Math.max(0, Math.trunc(afterCursor))));
  await streamProviderDaemonNdjson(daemonConfig, `${url.pathname}${url.search}`, {
    onOpen: () => setProviderBackendBridgeDiagnostics({ authenticationRetryDelayMs: 0 }),
    onLine: async (line) => onRecord(decodeEventRecordJson(line)),
  });
}

async function readRemoteHealth(
  daemonConfig: ProviderDaemonClientConfig,
): Promise<typeof ProviderDaemonHealth.Type> {
  const response = await requestProviderDaemonJson(daemonConfig, PROVIDER_DAEMON_HEALTH_PATH, {
    method: "GET",
    // Startup must never inherit the transport helper's much larger general
    // request budget. Health only informs replay policy; if it is inconclusive,
    // the caller safely falls back to the bounded overlap instead of delaying
    // backend readiness for an unhealthy daemon.
    timeoutMs: PROVIDER_DAEMON_REPLAY_HEALTH_TIMEOUT_MS,
  });
  requireAuthorizedDaemonResponse(response.statusCode);
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(`provider daemon health failed with HTTP ${response.statusCode}`);
  }
  return decodeHealthJson(response.body);
}

/**
 * Only a successful inventory response can prove that the remote owner has no
 * sessions. Timeouts, failed RPCs, and malformed responses are inconclusive,
 * just like rejected authentication; returning [] can make recovery duplicate
 * a still-running turn. The established service signature has no typed error
 * channel, so preserve failure as a defect for callers' cause-aware recovery.
 *
 * Ordinary transport/schema errors may contain socket paths, capabilities, or
 * provider response bodies. Replace them with one fixed content-free error,
 * without retaining their cause, before downstream diagnostics can render it.
 * Authentication already has a sanitized typed error and retains its identity.
 */
const UNSUPPORTED_RPC_DECODE_MESSAGE = "Provider request is unavailable or invalid.";
const UNSUPPORTED_RPC_DECODE_PREFIXED_MESSAGE = `ProviderValidationError: ${UNSUPPORTED_RPC_DECODE_MESSAGE}`;

export function isUnsupportedRemoteMethodError(error: unknown): boolean {
  const cause =
    // @effect-diagnostics-next-line instanceOfSchema:off
    error instanceof ProviderAdapterRequestError ? error.cause : error;
  // Older daemons reject an unknown RPC method during request schema decoding
  // with HTTP 400 or this exact fixed decode refusal (which `rpc` prefixes
  // with `ProviderValidationError: `). Never treat retirement or other
  // ProviderValidationError responses from a live daemon as missing method
  // support.
  return (
    (cause instanceof ProviderDaemonHttpStatusError && cause.statusCode === 400) ||
    (cause instanceof ProviderDaemonRpcResponseError &&
      cause.remoteErrorTag === "ProviderValidationError" &&
      (cause.message === UNSUPPORTED_RPC_DECODE_PREFIXED_MESSAGE ||
        cause.message === UNSUPPORTED_RPC_DECODE_MESSAGE))
  );
}

const recoverRemoteSessionInventoryValue = <A, E extends { readonly message: string }, R>(
  read: Effect.Effect<A, E, R>,
): Effect.Effect<A, never, R> =>
  read.pipe(
    Effect.catch((error) =>
      remoteAuthenticationStatus(error) !== undefined
        ? Effect.die(error)
        : Effect.die(new ProviderDaemonSessionInventoryUnavailableError()),
    ),
  );

export const recoverRemoteSessionInventory = <A, E extends { readonly message: string }, R>(
  read: Effect.Effect<ReadonlyArray<A>, E, R>,
): Effect.Effect<ReadonlyArray<A>, never, R> => recoverRemoteSessionInventoryValue(read);

/** Retry only the event subscription; never reload credentials or replay RPCs. */
export const retryRemoteProviderEventStream = <R>(input: {
  readonly read: Effect.Effect<void, ProviderAdapterRequestError, R>;
  readonly afterCursor: () => number;
}): Effect.Effect<never, never, R> =>
  Effect.gen(function* () {
    while (true) {
      const retryDelayMs = yield* input.read.pipe(
        Effect.as(PROVIDER_DAEMON_STREAM_RETRY_MS),
        Effect.catchCause((cause) => {
          const status = cause.reasons
            .filter(Cause.isFailReason)
            .map((reason) => remoteAuthenticationStatus(reason.error))
            .find((candidate) => candidate !== undefined);
          if (status !== undefined) {
            setProviderBackendBridgeDiagnostics({
              authenticationRetryDelayMs: PROVIDER_DAEMON_AUTHENTICATION_RETRY_MS,
            });
            return Effect.logWarning("provider daemon event stream authentication rejected", {
              phase: "authentication",
              httpStatus: status,
              retryDelayMs: PROVIDER_DAEMON_AUTHENTICATION_RETRY_MS,
            }).pipe(Effect.as(PROVIDER_DAEMON_AUTHENTICATION_RETRY_MS));
          }
          // This gauge describes the current retry policy, not historical
          // authentication state; the cumulative count and last status retain
          // that history if a subsequent attempt fails for another reason.
          setProviderBackendBridgeDiagnostics({ authenticationRetryDelayMs: 0 });
          return Effect.logWarning("provider daemon event stream disconnected", {
            cursor: input.afterCursor(),
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(PROVIDER_DAEMON_STREAM_RETRY_MS));
        }),
      );
      yield* Effect.sleep(Duration.millis(retryDelayMs));
    }
  });

function isProviderDaemonQuarantineGap(event: ProviderRuntimeEvent): boolean {
  if (event.type !== "runtime.warning") return false;
  const detail = event.payload.detail;
  return (
    detail !== null &&
    typeof detail === "object" &&
    "category" in detail &&
    detail.category === "provider-daemon-quarantine-gap"
  );
}

export function remoteProviderCursorProjectorForConfig(config: {
  readonly providerDaemon?: unknown;
  readonly providerSupervisor?: unknown;
}): string {
  return config.providerDaemon !== undefined
    ? PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR
    : PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR;
}

/**
 * Select the daemon journal cursor used by a freshly constructed bridge.
 *
 * Overlap replay exists to reconstruct process-local streaming/coalescer state
 * for sessions that survived a backend restart. An authoritative idle health
 * snapshot proves there is no such live state to recover, so replaying the same
 * 1,000 durable rows only creates startup work and can starve readiness on a
 * large journal. Any active-session count or inconclusive health read retains
 * the conservative overlap. The latter fail-closed policy favors recovering a
 * possibly live stream over the idle-startup optimization.
 */
export function providerDaemonReplayCursorForHealth(input: {
  readonly persistedCursor: number;
  readonly activeSessionCount: number | undefined;
  readonly overlapEvents?: number;
}): number {
  const normalizedPersistedCursor = rewindProviderDaemonCursorForReplay(input.persistedCursor, 0);
  if (input.activeSessionCount === 0) {
    return normalizedPersistedCursor;
  }
  return rewindProviderDaemonCursorForReplay(
    normalizedPersistedCursor,
    input.overlapEvents ?? PROVIDER_DAEMON_REPLAY_OVERLAP_EVENTS,
  );
}

/**
 * Execute the bounded health decision while preserving the conservative
 * overlap on an ordinary transport failure. Keeping this Effect boundary in a
 * directly exercised helper is intentional: Effect's public combinator names
 * vary between major versions, and a helper-only cursor test would not execute
 * a misspelled/unsupported recovery combinator during CI.
 */
export function resolveProviderDaemonReplayCursor<E, R>(input: {
  readonly persistedCursor: number;
  readonly projector: string;
  readonly health: Effect.Effect<
    Pick<typeof ProviderDaemonHealth.Type, "activeSessionCount">,
    E,
    R
  >;
}): Effect.Effect<number, never, R> {
  return input.health.pipe(
    Effect.map((health) =>
      providerDaemonReplayCursorForHealth({
        persistedCursor: input.persistedCursor,
        activeSessionCount: health.activeSessionCount,
      }),
    ),
    Effect.catch(() => {
      const fallbackCursor = providerDaemonReplayCursorForHealth({
        persistedCursor: input.persistedCursor,
        activeSessionCount: undefined,
      });
      // Do not attach the raw transport cause: Unix socket paths and other
      // local endpoint details are not appropriate for routine diagnostics.
      return Effect.logWarning("provider daemon replay health read was inconclusive", {
        projector: input.projector,
        replayPolicy: "bounded-overlap",
        afterCursor: fallbackCursor,
        replayOverlapEvents: PROVIDER_DAEMON_REPLAY_OVERLAP_EVENTS,
      }).pipe(Effect.as(fallbackCursor));
    }),
  );
}

const makeRemoteProviderService = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const projectionStateRepository = yield* ProjectionStateRepository;
  const daemonConfig = config.providerDaemon ?? config.providerSupervisor;
  if (daemonConfig === undefined) {
    return yield* toProviderRuntimeEndpointUnavailable();
  }
  const remoteCursorProjector = remoteProviderCursorProjectorForConfig(config);

  // Canonical events are bounded to 256 KiB before this bridge. Capping by the
  // stricter of count and byte-derived capacity gives the daemon HTTP reader a
  // real backpressure point without relying on average event size.
  const bridgeQueueCapacity = Math.max(
    1,
    Math.min(
      PROVIDER_PIPELINE_POLICY.bridgeQueueMaxRecords,
      Math.floor(
        PROVIDER_PIPELINE_POLICY.bridgeQueueMaxBytes /
          PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes,
      ),
    ),
  );
  const runtimeEventPubSub = yield* PubSub.bounded<ProviderRuntimeEvent>(bridgeQueueCapacity);
  // The daemon owns provider processes, but this bridge owns delivery into the
  // backend ingestion worker. Fence locally before sending the daemon RPC so
  // a journal record already in flight cannot arrive after the backend has
  // drained ingestion and committed permanent deletion.
  const hardDeleteRetiredThreadIds = new Set<string>();
  const guardedRpc = <M extends ProviderDaemonRpcRequest["method"]>(
    request: Extract<ProviderDaemonRpcRequest, { readonly method: M }>,
    options?: { readonly timeoutMs?: number },
  ) =>
    guardRemoteProviderThreadOperation({
      retiredThreadIds: hardDeleteRetiredThreadIds,
      operation: `ProviderDaemonRemoteProviderService.${request.method}`,
      threadIds: providerDaemonRequestThreadIds(request),
      effect: rpc(daemonConfig, request, options),
    });
  const publishContext = yield* Effect.context<never>();
  const publishRuntimeEvent = Effect.runPromiseWith(publishContext);
  const initialProjectionState = yield* projectionStateRepository
    .getByProjector({ projector: remoteCursorProjector })
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider daemon event cursor read failed", {
          projector: remoteCursorProjector,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(Option.none())),
      ),
    );
  let eventCursor = 0;
  if (Option.isSome(initialProjectionState)) {
    const persistedCursor = initialProjectionState.value.lastAppliedSequence;
    eventCursor = yield* resolveProviderDaemonReplayCursor({
      persistedCursor,
      projector: remoteCursorProjector,
      health: Effect.tryPromise({
        try: () => readRemoteHealth(daemonConfig),
        catch: (cause) => toRemoteRequestError("health", cause),
      }),
    });
  }

  if (
    Option.isNone(initialProjectionState) &&
    remoteCursorProjector === PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR
  ) {
    eventCursor = yield* Effect.tryPromise({
      try: async () => {
        const health = await readRemoteHealth(daemonConfig);
        // A newly-upgraded daemon has no dedicated daemon->supervisor cursor yet.
        // If the supervisor is idle, start near its live tail rather than replaying
        // every retained historical event into the daemon again. If sessions are
        // active, prefer correctness and replay from zero because events may have
        // arrived while the daemon was down.
        if (health.activeSessionCount > 0) {
          return 0;
        }
        return rewindProviderDaemonCursorForReplay(
          health.eventCursor,
          PROVIDER_DAEMON_REPLAY_OVERLAP_EVENTS,
        );
      },
      catch: (cause) => toRemoteRequestError("health", cause),
    }).pipe(
      Effect.tap((cursor) =>
        cursor > 0
          ? Effect.logInfo("provider supervisor event stream bootstrapping near idle tail", {
              projector: remoteCursorProjector,
              afterCursor: cursor,
              replayOverlapEvents: PROVIDER_DAEMON_REPLAY_OVERLAP_EVENTS,
            })
          : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("provider supervisor event cursor bootstrap failed", {
          projector: remoteCursorProjector,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(0)),
      ),
    );
  }

  if (eventCursor > 0) {
    yield* Effect.logInfo("provider daemon event stream resuming from persisted cursor", {
      projector: remoteCursorProjector,
      afterCursor: eventCursor,
      replayOverlapEvents: PROVIDER_DAEMON_REPLAY_OVERLAP_EVENTS,
    });
  }

  yield* retryRemoteProviderEventStream({
    afterCursor: () => eventCursor,
    read: Effect.tryPromise({
      try: () =>
        readEventStream(daemonConfig, eventCursor, async (record) => {
          if (isProviderDaemonQuarantineGap(record.event)) {
            // The daemon made a durable payload-free forward-progress
            // decision. Re-read live session inventory before advancing the
            // bridge cursor so the backend does not infer session truth from
            // the missing incompatible event.
            await publishRuntimeEvent(
              rpc(daemonConfig, { method: "listSessions", payload: {} }).pipe(
                Effect.tap((sessions) =>
                  Effect.logWarning("provider daemon event quarantine gap reconciled", {
                    cursor: record.cursor,
                    activeSessionCount: sessions.length,
                  }),
                ),
                Effect.catch(() => Effect.void),
              ),
            );
            eventCursor = Math.max(eventCursor, record.cursor);
            return;
          }
          if (hardDeleteRetiredThreadIds.has(String(record.event.threadId))) {
            eventCursor = Math.max(eventCursor, record.cursor);
            return;
          }
          await publishRuntimeEvent(
            PubSub.publish(
              runtimeEventPubSub,
              attachProviderDaemonRuntimeEventCursor(record.event, record.cursor),
            ),
          );
          addProviderBackendBridgeDiagnostics({ acceptedRecordCount: 1 });
          // A cursor is durable progress only after downstream acceptance.
          // Advancing first can permanently skip a record after a crash.
          eventCursor = Math.max(eventCursor, record.cursor);
        }),
      catch: (cause) => toRemoteRequestError("streamEvents", cause),
    }),
  }).pipe(Effect.forkScoped);

  let remoteSupportsGetSession = true;
  let remoteConfirmedGetSession = false;

  const listSessions: ProviderServiceShape["listSessions"] = () =>
    guardedRpc({ method: "listSessions", payload: {} }).pipe(
      Effect.map((sessions) =>
        sessions.filter((session) => !hardDeleteRetiredThreadIds.has(String(session.threadId))),
      ),
      recoverRemoteSessionInventory,
    );

  const service: ProviderServiceShape = {
    startSession: (threadId, input) =>
      guardRemoteProviderThreadOperation({
        retiredThreadIds: hardDeleteRetiredThreadIds,
        operation: "ProviderDaemonRemoteProviderService.startSession",
        threadIds: [threadId],
        effect: guardRemoteCodexContextWindowStart({
          request: input,
          readCapabilities: (instanceId) =>
            requestProviderDaemonCapabilities(daemonConfig, instanceId),
          // Recheck retirement after the asynchronous capability read as well.
          effect: guardedRpc({ method: "startSession", payload: { ...input, threadId } }),
        }),
      }),
    forkSession: (input) => guardedRpc({ method: "forkSession", payload: input }),
    discardSessionFork: (input) => guardedRpc({ method: "discardSessionFork", payload: input }),
    sendTurn: (input) =>
      input.preparedFailedRootRecovery !== undefined
        ? guardRemoteCodexPhasedRecovery({
            request: input,
            readCapabilities: (instanceId) =>
              requestProviderDaemonCapabilities(daemonConfig, instanceId),
            effect: guardedRpc({ method: "sendTurn", payload: input }),
          })
        : guardRemoteCodexFailedRootRestart({
            request: input,
            readCapabilities: (instanceId) =>
              requestProviderDaemonCapabilities(daemonConfig, instanceId),
            effect: guardedRpc({ method: "sendTurn", payload: input }),
          }),
    prepareFailedRootRecovery: (input) =>
      guardRemoteCodexPhasedRecovery({
        request: input.request,
        readCapabilities: (instanceId) =>
          requestProviderDaemonCapabilities(daemonConfig, instanceId),
        effect: guardedRpc({ method: "prepareFailedRootRecovery", payload: input }),
      }),
    readFailedRootRecovery: (input) =>
      guardedRpc({ method: "readFailedRootRecovery", payload: input }),
    cancelFailedRootRecovery: (input) =>
      guardedRpc({ method: "cancelFailedRootRecovery", payload: input }),
    steerTurn: (input) => guardedRpc({ method: "steerTurn", payload: input }),
    loginProvider: (input) => guardedRpc({ method: "loginProvider", payload: input }),
    manageMcp: (input) => guardedRpc({ method: "manageMcp", payload: input }),
    readSecurity: (input) => guardedRpc({ method: "readSecurity", payload: input }),
    refreshSecurity: (input) => guardedRpc({ method: "refreshSecurity", payload: input }),
    controlTask: (input) => guardedRpc({ method: "controlTask", payload: input }),
    interruptTurn: (input) => guardedRpc({ method: "interruptTurn", payload: input }),
    respondToRequest: (input) => guardedRpc({ method: "respondToRequest", payload: input }),
    respondToUserInput: (input) => guardedRpc({ method: "respondToUserInput", payload: input }),
    respondToInteraction: (input) => guardedRpc({ method: "respondToInteraction", payload: input }),
    resolveInteractionUrl: (input) =>
      guardedRpc({ method: "resolveInteractionUrl", payload: input }),
    snoozeUserInput: (input) => guardedRpc({ method: "snoozeUserInput", payload: input }),
    stopSession: (input) => guardedRpc({ method: "stopSession", payload: input }),
    reapIdleGeminiSession: (input) =>
      guardedRpc({ method: "reapIdleGeminiSession", payload: input }),
    reapIdleClaudeSession: (input) =>
      guardedRpc({ method: "reapIdleClaudeSession", payload: input }),
    reapIdleCodexSession: (input) =>
      guardedRpc(
        { method: "reapIdleCodexSession", payload: input },
        { timeoutMs: PROVIDER_DAEMON_REAP_FENCE_TIMEOUT_MS },
      ),
    reapIdleSession: (input) =>
      guardedRpc(
        { method: "reapIdleSession", payload: input },
        { timeoutMs: PROVIDER_DAEMON_REAP_FENCE_TIMEOUT_MS },
      ),
    fenceIdleCodexReap: (input) =>
      guardedRpc(
        { method: "fenceIdleCodexReap", payload: input },
        { timeoutMs: PROVIDER_DAEMON_REAP_FENCE_TIMEOUT_MS },
      ),
    quiesceThreadForHardDelete: (input) =>
      Effect.sync(() => {
        hardDeleteRetiredThreadIds.add(String(input.threadId));
      }).pipe(
        Effect.andThen(rpc(daemonConfig, { method: "quiesceThreadForHardDelete", payload: input })),
      ),
    restartProviderRuntime: (input) =>
      guardedRpc({ method: "restartProviderRuntime", payload: input }),
    listSessions,
    getSession: (threadId) => {
      if (hardDeleteRetiredThreadIds.has(String(threadId))) {
        return Effect.succeed(Option.none());
      }
      const fallbackToList = () =>
        listSessions().pipe(
          Effect.map((sessions) =>
            Option.fromNullishOr(sessions.find((session) => session.threadId === threadId)),
          ),
        );
      if (!remoteSupportsGetSession) {
        return fallbackToList();
      }
      return guardedRpc({ method: "getSession", payload: { threadId } }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            remoteConfirmedGetSession = true;
          }),
        ),
        Effect.map((session) =>
          session === null || hardDeleteRetiredThreadIds.has(String(session.threadId))
            ? Option.none()
            : Option.some(session),
        ),
        Effect.catch((error) => {
          if (!remoteConfirmedGetSession && isUnsupportedRemoteMethodError(error)) {
            remoteSupportsGetSession = false;
            return fallbackToList();
          }
          return Effect.fail(error);
        }),
        recoverRemoteSessionInventoryValue,
      );
    },
    getCapabilities: (instanceId) =>
      guardRemoteProviderThreadOperation({
        retiredThreadIds: hardDeleteRetiredThreadIds,
        operation: "ProviderDaemonRemoteProviderService.getCapabilities",
        threadIds: providerDaemonRequestThreadIds({
          method: "getCapabilities",
          payload: { instanceId },
        }),
        effect: requestProviderDaemonCapabilities(daemonConfig, instanceId),
      }),
    getInstanceInfo: (instanceId) =>
      guardedRpc({ method: "getInstanceInfo", payload: { instanceId } }).pipe(
        Effect.map((info) => decodeInstanceRoutingInfo(info) as ProviderInstanceRoutingInfo),
      ),
    compactThread: (input) => guardedRpc(providerDaemonCompactionRequest(input)),
    getGoal: (input) => guardedRpc({ method: "getGoal", payload: input }),
    setGoal: (input) => guardedRpc({ method: "setGoal", payload: input }),
    clearGoal: (input) => guardedRpc({ method: "clearGoal", payload: input }),
    rollbackConversation: (input) => guardedRpc({ method: "rollbackConversation", payload: input }),
    prepareConversationRollback: (input) =>
      guardedRpc({ method: "prepareConversationRollback", payload: input }),
    commitConversationRollback: (input) =>
      guardedRpc({ method: "commitConversationRollback", payload: input }),
    finishConversationRollback: (input) =>
      guardedRpc({ method: "finishConversationRollback", payload: input }),
    readSubagentDetail: (input) => guardedRpc({ method: "readSubagentDetail", payload: input }),
    get streamEvents(): ProviderServiceShape["streamEvents"] {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
  };

  return service;
});

export const RemoteProviderServiceLive = Layer.effect(
  ProviderService,
  makeRemoteProviderService,
).pipe(Layer.provide(ProjectionStateRepositoryLive));

export type RemoteProviderServiceError = ProviderServiceError;
