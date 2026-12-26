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
  type DrainingProviderDaemonClientConfig,
  type ProviderDaemonStartupFailureCategory,
  type ThreadId,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderSession,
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
import { observeProviderDaemonProcess } from "@cafecode/shared/providerDaemonProcess";
import { PROVIDER_PIPELINE_POLICY } from "@cafecode/shared/providerPipelinePolicy";
import { readProviderStartupFailureCategory } from "@cafecode/shared/providerStartupFailure";
import {
  addProviderBackendBridgeDiagnostics,
  setProviderBackendBridgeDiagnostics,
} from "@cafecode/shared/providerPipelineDiagnostics";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import { types as utilTypes } from "node:util";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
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
import { ProviderSessionRuntimeRepository } from "../persistence/Services/ProviderSessionRuntime.ts";
import { ProviderSessionRuntimeRepositoryLive } from "../persistence/Layers/ProviderSessionRuntime.ts";
import { ProjectionStateRepository } from "../persistence/Services/ProjectionState.ts";
import { ProjectionStateRepositoryLive } from "../persistence/Layers/ProjectionState.ts";
import {
  attachProviderDaemonRuntimeEventCursor,
  PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
  PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR,
  providerDaemonCursorProjector,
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
  "reapIdleCodexSession",
  "reapIdleMuseSession",
  "reapIdleGeminiSession",
  "reapIdleClaudeSession",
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
  readonly startupFailureCategory?: ProviderDaemonStartupFailureCategory;

  constructor(
    remoteErrorTag: string,
    message: string,
    sessionReconfigurationRefusal?: ProviderDaemonSessionReconfigurationRefusal,
    failedRootRetirementRefusal?: ProviderDaemonFailedRootRetirementRefusal,
    startupFailureCategory?: ProviderDaemonStartupFailureCategory,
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
    if (startupFailureCategory !== undefined) {
      this.startupFailureCategory = startupFailureCategory;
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
  const startupCategoryDescriptor =
    cause instanceof ProviderDaemonRpcResponseError
      ? Object.getOwnPropertyDescriptor(cause, "startupFailureCategory")
      : undefined;
  const startupFailureCategory =
    (method === "startSession" || method === "sendTurn") &&
    cause instanceof ProviderDaemonRpcResponseError &&
    (remoteErrorTag === "ProviderAdapterProcessError" ||
      remoteErrorTag === "ProviderAdapterRequestError" ||
      remoteErrorTag === "ProviderAdapterValidationError") &&
    startupCategoryDescriptor !== undefined &&
    "value" in startupCategoryDescriptor
      ? readProviderStartupFailureCategory(startupCategoryDescriptor.value)
      : undefined;
  return new ProviderAdapterRequestError({
    provider: "provider-daemon",
    method,
    detail: cause instanceof Error ? cause.message : String(cause),
    ...(cause instanceof ProviderDaemonRpcResponseError
      ? { remoteErrorTag: sessionReconfigurationRefusal ?? genericRemoteErrorTag }
      : {}),
    ...(failedRootRetirementRefusal === undefined ? {} : { failedRootRetirementRefusal }),
    ...(startupFailureCategory === undefined ? {} : { startupFailureCategory }),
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
) {
  const requestWithCommandId = attachCommandIdToMutatingProviderDaemonRequest(request);
  const body = encodeRpcRequestJson(requestWithCommandId);
  const attempt = async () => {
    const response = await requestJson(daemonConfig, PROVIDER_DAEMON_RPC_PATH, {
      method: "POST",
      body,
    });
    requireAuthorizedDaemonResponse(response.statusCode);
    return response;
  };

  try {
    return await attempt();
  } catch (cause) {
    // These actions have no durable replay receipt. A lost acknowledgement is
    // inconclusive; it must never repeat native sign-in or security consent.
    if (
      request.method === "loginProvider" ||
      request.method === "refreshSecurity" ||
      request.method === "manageMcp" ||
      request.method === "computerUse" ||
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
) =>
  Effect.tryPromise({
    try: async () => {
      if (isConversationRollbackRequest(request)) {
        await requestProviderDaemonConversationRollback(daemonConfig, request);
        return undefined as (typeof ProviderDaemonRpcResultByMethod)[M]["Type"];
      }
      const response = await requestProviderDaemonRpcJsonWithStableRetry(daemonConfig, request);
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
          envelope.error.startupFailureCategory,
        );
      }
      if (isVoidProviderDaemonRpcMethod(request.method)) {
        return undefined as (typeof ProviderDaemonRpcResultByMethod)[M]["Type"];
      }
      const resultSchema = ProviderDaemonRpcResultByMethod[request.method];
      return Schema.decodeUnknownSync(resultSchema)(
        envelope.value,
      ) as (typeof ProviderDaemonRpcResultByMethod)[M]["Type"];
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

function hasEnoentCode(cause: unknown, depth = 0): boolean {
  if (depth > 4 || cause === null || typeof cause !== "object" || utilTypes.isProxy(cause)) {
    return false;
  }
  const descriptor = Object.getOwnPropertyDescriptor(cause, "code");
  if (descriptor !== undefined && "value" in descriptor && descriptor.value === "ENOENT") {
    return true;
  }
  const causeDescriptor = Object.getOwnPropertyDescriptor(cause, "cause");
  return causeDescriptor !== undefined && "value" in causeDescriptor
    ? hasEnoentCode(causeDescriptor.value, depth + 1)
    : false;
}

async function isIpcSocketMissing(config: ProviderDaemonClientConfig): Promise<boolean> {
  if (config.transport !== "ipc" || config.socketPath === undefined) {
    return false;
  }
  try {
    await fs.lstat(config.socketPath);
    return false;
  } catch (error) {
    return hasEnoentCode(error);
  }
}

export function remoteProviderCursorProjectorForConfig(config: {
  readonly providerDaemon?: { readonly daemonId?: string | undefined } | undefined;
  readonly providerSupervisor?: unknown;
}): string {
  return config.providerDaemon !== undefined
    ? providerDaemonCursorProjector(config.providerDaemon.daemonId)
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
  const sessionRuntimes = yield* ProviderSessionRuntimeRepository;
  const daemonConfig = config.providerDaemon ?? config.providerSupervisor;
  if (daemonConfig === undefined) {
    return yield* toProviderRuntimeEndpointUnavailable();
  }
  const remoteCursorProjector = remoteProviderCursorProjectorForConfig(config);

  const drainingConfigs =
    config.providerDaemon === undefined
      ? []
      : (config.drainingProviderDaemons ?? []).filter((candidate) => {
          if (
            candidate.daemonId !== undefined &&
            daemonConfig.daemonId !== undefined &&
            candidate.daemonId === daemonConfig.daemonId
          ) {
            return false;
          }
          if (
            candidate.transport === "ipc" &&
            daemonConfig.transport === "ipc" &&
            candidate.socketPath !== undefined &&
            candidate.socketPath === daemonConfig.socketPath
          ) {
            return false;
          }
          if (
            candidate.transport !== "ipc" &&
            daemonConfig.transport !== "ipc" &&
            candidate.httpBaseUrl === daemonConfig.httpBaseUrl
          ) {
            return false;
          }
          return true;
        });

  interface DrainingDaemonHandle {
    readonly config: DrainingProviderDaemonClientConfig;
    readonly projector: string;
    eventCursor: number;
    readonly ownedThreadIds: Set<string>;
    // Draining daemons cannot open new sessions. Late inventory and replayed
    // start events must not reclaim a chat after an acknowledged Stop.
    readonly switchedThreadIds: Set<string>;
    retired: boolean;
  }

  const drainingHandles: Array<DrainingDaemonHandle> = drainingConfigs.map((entry, index) => ({
    config: entry,
    projector:
      entry.daemonId !== undefined
        ? providerDaemonCursorProjector(entry.daemonId)
        : `${PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR}:draining-${index}`,
    eventCursor: 0,
    ownedThreadIds: new Set<string>(),
    switchedThreadIds: new Set<string>(),
    retired: false,
  }));
  const drainingThreadOwner = new Map<string, DrainingDaemonHandle>();

  // An idle reap can close the native event source before session.exited is
  // delivered. A cached thread then outlives its daemon. Only the desktop's
  // authenticated drain identity plus native absence can overrule that cache.
  // Keep the old empty-cache rule for bootstraps without process evidence.
  const retireMissingDrain = (
    handle: DrainingDaemonHandle,
    disconnect: { readonly failure: unknown } | "stream-ended",
  ) =>
    Effect.gen(function* () {
      if (disconnect !== "stream-ended" && !hasEnoentCode(disconnect.failure)) return false;
      if (!(yield* Effect.promise(() => isIpcSocketMissing(handle.config)))) return false;
      const { daemonId, drainingPid } = handle.config;
      if (drainingPid === undefined) {
        if (handle.ownedThreadIds.size > 0) return false;
      } else if (
        process.platform === "win32" ||
        daemonId === undefined ||
        observeProviderDaemonProcess(drainingPid) !== "exited"
      ) {
        return false;
      }
      handle.retired = true;
      for (const threadId of handle.ownedThreadIds) {
        if (drainingThreadOwner.get(threadId) === handle) {
          drainingThreadOwner.delete(threadId);
        }
      }
      handle.ownedThreadIds.clear();
      return true;
    });

  const replaceDrainingHandleSessions = (
    handle: DrainingDaemonHandle,
    sessions: ReadonlyArray<ProviderSession>,
  ): void => {
    if (handle.retired) return;
    const nextOwned = new Set<string>();
    for (const session of sessions) {
      const tid = String(session.threadId);
      if (handle.switchedThreadIds.has(tid)) continue;
      nextOwned.add(tid);
      drainingThreadOwner.set(tid, handle);
    }
    for (const previous of handle.ownedThreadIds) {
      if (!nextOwned.has(previous) && drainingThreadOwner.get(previous) === handle) {
        drainingThreadOwner.delete(previous);
      }
    }
    handle.ownedThreadIds.clear();
    for (const tid of nextOwned) {
      handle.ownedThreadIds.add(tid);
    }
  };

  const clearDrainingThreadOwnership = (
    threadId: ThreadId,
    handle?: DrainingDaemonHandle,
  ): void => {
    const tid = String(threadId);
    const owner = handle ?? drainingThreadOwner.get(tid);
    if (owner !== undefined) {
      owner.ownedThreadIds.delete(tid);
    }
    if (handle === undefined || drainingThreadOwner.get(tid) === handle) {
      drainingThreadOwner.delete(tid);
    }
  };

  const targetHandleForThread = (threadId: ThreadId): DrainingDaemonHandle | undefined => {
    const handle = drainingThreadOwner.get(String(threadId));
    return handle !== undefined && !handle.retired ? handle : undefined;
  };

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
  // Publishing with nobody subscribed "succeeds" and drops the event, and an
  // auxiliary subscriber (usage, notifications) makes that indistinguishable
  // from real delivery. The daemon journal is the only other copy, so no event
  // stream is opened until the durable consumer has subscribed.
  const eventDeliveryStarted = yield* Deferred.make<void>();
  // The daemon owns provider processes, but this bridge owns delivery into the
  // backend ingestion worker. Fence locally before sending the daemon RPC so
  // a journal record already in flight cannot arrive after the backend has
  // drained ingestion and committed permanent deletion.
  const hardDeleteRetiredThreadIds = new Set<string>();
  const guardedRpcOn = <M extends ProviderDaemonRpcRequest["method"]>(
    targetConfig: ProviderDaemonClientConfig,
    request: Extract<ProviderDaemonRpcRequest, { readonly method: M }>,
  ) =>
    guardRemoteProviderThreadOperation({
      retiredThreadIds: hardDeleteRetiredThreadIds,
      operation: `ProviderDaemonRemoteProviderService.${request.method}`,
      threadIds: providerDaemonRequestThreadIds(request),
      effect: rpc(targetConfig, request),
    });
  const guardedRpc = <M extends ProviderDaemonRpcRequest["method"]>(
    request: Extract<ProviderDaemonRpcRequest, { readonly method: M }>,
  ) => guardedRpcOn(daemonConfig, request);
  const publishContext = yield* Effect.context<never>();
  const publishRuntimeEvent = Effect.runPromiseWith(publishContext);

  for (const handle of drainingHandles) {
    const hydrated = yield* rpc(handle.config, { method: "listSessions", payload: {} }).pipe(
      Effect.timeout(Duration.seconds(5)),
      Effect.result,
    );
    if (hydrated._tag === "Success") {
      replaceDrainingHandleSessions(handle, hydrated.success);
    } else {
      yield* retireMissingDrain(handle, hydrated);
    }
  }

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

  const readPrimaryEvents = retryRemoteProviderEventStream({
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
              attachProviderDaemonRuntimeEventCursor(
                record.event,
                record.cursor,
                remoteCursorProjector,
              ),
            ),
          );
          addProviderBackendBridgeDiagnostics({ acceptedRecordCount: 1 });
          // A cursor is durable progress only after downstream acceptance.
          // Advancing first can permanently skip a record after a crash.
          eventCursor = Math.max(eventCursor, record.cursor);
        }),
      catch: (cause) => toRemoteRequestError("streamEvents", cause),
    }),
  });
  yield* Deferred.await(eventDeliveryStarted).pipe(
    Effect.andThen(readPrimaryEvents),
    Effect.forkScoped,
  );

  for (const handle of drainingHandles) {
    if (handle.retired) {
      continue;
    }
    const drainingState = yield* projectionStateRepository
      .getByProjector({ projector: handle.projector })
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(drainingState)) {
      const persistedCursor = drainingState.value.lastAppliedSequence;
      handle.eventCursor = yield* resolveProviderDaemonReplayCursor({
        persistedCursor,
        projector: handle.projector,
        health: Effect.tryPromise({
          try: () => readRemoteHealth(handle.config),
          catch: (cause) => toRemoteRequestError("health", cause),
        }),
      });
    }
    yield* Effect.gen(function* () {
      yield* Deferred.await(eventDeliveryStarted);
      while (!handle.retired) {
        const result = yield* Effect.tryPromise({
          try: () =>
            readEventStream(handle.config, handle.eventCursor, async (record) => {
              if (isProviderDaemonQuarantineGap(record.event)) {
                await publishRuntimeEvent(
                  rpc(handle.config, { method: "listSessions", payload: {} }).pipe(
                    Effect.tap((sessions) =>
                      Effect.sync(() => {
                        replaceDrainingHandleSessions(handle, sessions);
                      }),
                    ),
                    Effect.catch(() => Effect.void),
                  ),
                );
                handle.eventCursor = Math.max(handle.eventCursor, record.cursor);
                return;
              }
              const tid = String(record.event.threadId);
              if (
                record.event.type === "session.started" &&
                !handle.retired &&
                !handle.switchedThreadIds.has(tid)
              ) {
                handle.ownedThreadIds.add(tid);
                drainingThreadOwner.set(tid, handle);
              } else if (record.event.type === "session.exited") {
                clearDrainingThreadOwnership(record.event.threadId, handle);
              }
              if (hardDeleteRetiredThreadIds.has(tid)) {
                handle.eventCursor = Math.max(handle.eventCursor, record.cursor);
                return;
              }
              await publishRuntimeEvent(
                PubSub.publish(
                  runtimeEventPubSub,
                  attachProviderDaemonRuntimeEventCursor(
                    record.event,
                    record.cursor,
                    handle.projector,
                  ),
                ),
              );
              handle.eventCursor = Math.max(handle.eventCursor, record.cursor);
            }),
          catch: (cause) => toRemoteRequestError("streamEvents", cause),
        }).pipe(Effect.result);

        if (handle.retired) return;
        if (result._tag === "Success") {
          // Allow the native close to finish unlinking its IPC socket.
          yield* Effect.sleep(Duration.millis(PROVIDER_DAEMON_STREAM_RETRY_MS));
        }
        if (
          yield* retireMissingDrain(handle, result._tag === "Failure" ? result : "stream-ended")
        ) {
          yield* Effect.logInfo("draining provider daemon event stream completed", {
            projector: handle.projector,
          });
          return;
        }
        if (result._tag === "Failure") {
          const retryDelayMs =
            remoteAuthenticationStatus(result.failure) !== undefined
              ? PROVIDER_DAEMON_AUTHENTICATION_RETRY_MS
              : PROVIDER_DAEMON_STREAM_RETRY_MS;
          yield* Effect.logWarning("draining provider daemon event stream disconnected", {
            projector: handle.projector,
            cursor: handle.eventCursor,
          });
          yield* Effect.sleep(Duration.millis(retryDelayMs));
        }
      }
    }).pipe(Effect.forkScoped);
  }

  const retireDrainingSessionForStart = (
    handle: DrainingDaemonHandle,
    threadId: ThreadId,
    input: ProviderSessionStartInput,
    explicitSwitchFrom?: ProviderSession,
  ): Effect.Effect<void, ProviderServiceError> =>
    Effect.gen(function* () {
      const sessionsResult = yield* rpc(handle.config, {
        method: "listSessions",
        payload: {},
      }).pipe(Effect.result);
      if (sessionsResult._tag === "Failure") {
        if (yield* retireMissingDrain(handle, sessionsResult)) return;
        return yield* sessionsResult.failure;
      }
      if (handle.retired) return;
      const changed = () =>
        new ProviderValidationError({
          operation: "ProviderDaemonRemoteProviderService.startSession",
          issue:
            "The previous session changed during the account switch. Review the account and try again.",
        });
      if (explicitSwitchFrom && targetHandleForThread(threadId) !== handle) return yield* changed();
      replaceDrainingHandleSessions(handle, sessionsResult.success);
      const existing = sessionsResult.success.find((session) => session.threadId === threadId);
      if (existing === undefined) {
        clearDrainingThreadOwnership(threadId, handle);
        return;
      }
      if (explicitSwitchFrom) {
        // A direct account change is a Stop of this chat, including child work.
        // Never infer intent from an idle-reap refusal or a changed setting.
        // Require live, captured and durable ownership to agree before invoking
        // the old daemon's ordinary chat-scoped Stop.
        const runtimeId = existing.subagentRuntimeId;
        if (
          input.threadId !== threadId ||
          explicitSwitchFrom.threadId !== threadId ||
          explicitSwitchFrom.provider !== existing.provider ||
          !existing.providerInstanceId ||
          explicitSwitchFrom.providerInstanceId !== existing.providerInstanceId ||
          explicitSwitchFrom.subagentRuntimeId !== runtimeId ||
          (!runtimeId &&
            (existing.provider === "codex" ||
              existing.provider === "claudeAgent" ||
              existing.provider === "gemini" ||
              existing.provider === "muse" ||
              explicitSwitchFrom.createdAt !== existing.createdAt)) ||
          !input.providerInstanceId ||
          input.providerInstanceId === existing.providerInstanceId ||
          input.modelSelection?.instanceId !== input.providerInstanceId ||
          input.requireIdleForCodexContextWindowChange ||
          input.requireIdleForSubagentLimitChange
        )
          return yield* changed();

        const binding = Option.getOrUndefined(
          yield* sessionRuntimes.getByThreadId({ threadId }).pipe(Effect.mapError(changed)),
        );
        if (
          !binding ||
          binding.providerName !== existing.provider ||
          binding.providerInstanceId !== existing.providerInstanceId ||
          (binding.status !== "running" && binding.status !== "error") ||
          !binding.runtimePayload ||
          typeof binding.runtimePayload !== "object" ||
          (Object.getOwnPropertyDescriptor(binding.runtimePayload, "subagentRuntimeId")?.value ??
            undefined) !== runtimeId ||
          targetHandleForThread(threadId) !== handle
        )
          return yield* changed();

        // Join Stop before opening the destination. Unknown acknowledgement
        // propagates as an error without retrying Stop or submitting a prompt.
        yield* guardedRpcOn(handle.config, { method: "stopSession", payload: { threadId } });
        handle.switchedThreadIds.add(String(threadId));
        const owner = targetHandleForThread(threadId);
        clearDrainingThreadOwnership(threadId, handle);
        if (owner !== undefined && owner !== handle) return yield* changed();
        return;
      }
      if (existing.status === "running" || existing.activeTurnId !== undefined) {
        if (input.requireIdleForCodexContextWindowChange === true) {
          return yield* Effect.fail(
            toRemoteRequestError(
              "startSession",
              new ProviderDaemonRpcResponseError(
                "ProviderAdapterRequestError",
                "Codex context window cannot change while a turn is active on the draining runtime.",
                "codex-context-window-active",
              ),
              { method: "startSession", payload: input },
            ),
          );
        }
        if (input.requireIdleForSubagentLimitChange === true) {
          return yield* Effect.fail(
            toRemoteRequestError(
              "startSession",
              new ProviderDaemonRpcResponseError(
                "ProviderAdapterRequestError",
                "Subagent concurrency cannot change while a turn is active on the draining runtime.",
                "subagent-concurrency-active",
              ),
              { method: "startSession", payload: input },
            ),
          );
        }
        return yield* Effect.fail(
          new ProviderValidationError({
            operation: "ProviderDaemonRemoteProviderService.startSession",
            issue: `Thread '${threadId}' still has an active session on a draining provider daemon.`,
          }),
        );
      }
      if (existing.provider === "codex") {
        // A quiet root can still have a live child. Bind this handoff to the
        // old account and generation, even if the requested start switches
        // accounts. Legacy inventory cannot authorize an unconditional Stop.
        const unconfirmed = () =>
          new ProviderValidationError({
            operation: "ProviderDaemonRemoteProviderService.startSession",
            issue:
              "The previous Codex session could not confirm it was idle. No replacement was started.",
          });
        const { providerInstanceId, subagentRuntimeId } = existing;
        if (!providerInstanceId || !subagentRuntimeId || existing.status !== "ready") {
          return yield* unconfirmed();
        }

        // The daemon and backend share this row. The native session's updatedAt
        // is a different clock. The exact owner rechecks the persisted activity
        // stamp under its lifecycle lock before reserving whole-tree retirement.
        const binding = Option.getOrUndefined(
          yield* sessionRuntimes.getByThreadId({ threadId }).pipe(Effect.mapError(unconfirmed)),
        );
        if (
          !binding ||
          binding.providerName !== "codex" ||
          (binding.status !== "running" && binding.status !== "error") ||
          binding.providerInstanceId !== providerInstanceId ||
          !binding.runtimePayload ||
          typeof binding.runtimePayload !== "object" ||
          Object.getOwnPropertyDescriptor(binding.runtimePayload, "subagentRuntimeId")?.value !==
            subagentRuntimeId ||
          targetHandleForThread(threadId) !== handle
        ) {
          return yield* unconfirmed();
        }
        const reaped = yield* guardedRpcOn(handle.config, {
          method: "reapIdleCodexSession",
          payload: {
            threadId,
            providerInstanceId,
            runtimeId: subagentRuntimeId,
            observedLastSeenAt: binding.lastSeenAt,
          },
        });
        // A false reply also covers a changed owner or missing native support.
        // It is neither a permission to retry nor proof of retained policy.
        const currentOwner = targetHandleForThread(threadId);
        if (!reaped || (currentOwner !== undefined && currentOwner !== handle)) {
          return yield* unconfirmed();
        }
      } else if (
        existing.provider === "claudeAgent" &&
        existing.providerInstanceId !== undefined &&
        existing.subagentRuntimeId !== undefined
      ) {
        const reaped = yield* rpc(handle.config, {
          method: "reapIdleClaudeSession",
          payload: {
            threadId,
            providerInstanceId: existing.providerInstanceId,
            runtimeId: existing.subagentRuntimeId,
          },
        });
        if (!reaped) {
          if (input.requireIdleForSubagentLimitChange === true) {
            return yield* Effect.fail(
              toRemoteRequestError(
                "startSession",
                new ProviderDaemonRpcResponseError(
                  "ProviderAdapterRequestError",
                  "Subagent concurrency cannot change while provider work is pending on the draining runtime.",
                  "subagent-concurrency-active",
                ),
                { method: "startSession", payload: input },
              ),
            );
          }
          return yield* Effect.fail(
            new ProviderValidationError({
              operation: "ProviderDaemonRemoteProviderService.startSession",
              issue: `Thread '${threadId}' has pending work on a draining provider daemon.`,
            }),
          );
        }
      } else if (
        existing.provider === "muse" ||
        (existing.provider === "gemini" &&
          existing.providerInstanceId !== undefined &&
          existing.subagentRuntimeId !== undefined)
      ) {
        if (!existing.providerInstanceId || !existing.subagentRuntimeId)
          return yield* new ProviderValidationError({
            operation: "ProviderDaemonRemoteProviderService.startSession",
            issue: "The draining provider has no current owner identity.",
          });
        const reaped = yield* rpc(handle.config, {
          method: existing.provider === "muse" ? "reapIdleMuseSession" : "reapIdleGeminiSession",
          payload: {
            threadId,
            providerInstanceId: existing.providerInstanceId,
            runtimeId: existing.subagentRuntimeId,
          },
        });
        if (!reaped) {
          return yield* Effect.fail(
            new ProviderValidationError({
              operation: "ProviderDaemonRemoteProviderService.startSession",
              issue: `Thread '${threadId}' has pending work on a draining provider daemon.`,
            }),
          );
        }
      } else {
        yield* rpc(handle.config, {
          method: "stopSession",
          payload: { threadId },
        });
      }
      clearDrainingThreadOwnership(threadId, handle);
    });

  const getSessionSupport = new WeakMap<ProviderDaemonClientConfig, "confirmed" | "unsupported">();
  const listAllLiveSessionsSupport = new WeakMap<
    ProviderDaemonClientConfig,
    "confirmed" | "unsupported"
  >();

  const queryAllLiveSessionsOnConfig = (config: ProviderDaemonClientConfig) => {
    const fallbackOnConfig = () => guardedRpcOn(config, { method: "listSessions", payload: {} });
    if (listAllLiveSessionsSupport.get(config) === "unsupported") {
      return fallbackOnConfig();
    }
    return guardedRpcOn(config, { method: "listAllLiveSessions", payload: {} }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          listAllLiveSessionsSupport.set(config, "confirmed");
        }),
      ),
      Effect.catch((error) => {
        if (
          listAllLiveSessionsSupport.get(config) !== "confirmed" &&
          isUnsupportedRemoteMethodError(error)
        ) {
          listAllLiveSessionsSupport.set(config, "unsupported");
          return fallbackOnConfig();
        }
        return Effect.fail(error);
      }),
    );
  };

  const listAllLiveSessions: NonNullable<ProviderServiceShape["listAllLiveSessions"]> = () =>
    Effect.gen(function* () {
      const allSessions: ProviderSession[] = [];
      for (const handle of drainingHandles) {
        if (handle.retired) continue;
        const result = yield* queryAllLiveSessionsOnConfig(handle.config).pipe(Effect.result);
        if (result._tag === "Failure") {
          if (yield* retireMissingDrain(handle, result)) continue;
          return yield* result.failure;
        }
        if (handle.retired) continue;
        allSessions.push(...result.success);
      }
      const primarySessions = yield* queryAllLiveSessionsOnConfig(daemonConfig);
      allSessions.push(...primarySessions);
      return allSessions;
    }).pipe(recoverRemoteSessionInventory);

  const listSessions: ProviderServiceShape["listSessions"] = () =>
    Effect.gen(function* () {
      const mergedByThreadId = new Map<string, ProviderSession>();
      for (const handle of drainingHandles) {
        if (handle.retired) continue;
        const result = yield* guardedRpcOn(handle.config, {
          method: "listSessions",
          payload: {},
        }).pipe(Effect.result);
        if (result._tag === "Failure") {
          if (yield* retireMissingDrain(handle, result)) continue;
          return yield* result.failure;
        }
        if (handle.retired) continue;
        replaceDrainingHandleSessions(handle, result.success);
        for (const session of result.success) {
          if (handle.switchedThreadIds.has(String(session.threadId))) continue;
          mergedByThreadId.set(String(session.threadId), session);
        }
      }
      const primarySessions = yield* guardedRpc({ method: "listSessions", payload: {} });
      for (const session of primarySessions) {
        mergedByThreadId.set(String(session.threadId), session);
      }
      return Array.from(mergedByThreadId.values()).filter(
        (session) => !hardDeleteRetiredThreadIds.has(String(session.threadId)),
      );
    }).pipe(recoverRemoteSessionInventory);

  const service: ProviderServiceShape = {
    startSession: (threadId, input, explicitSwitchFrom) =>
      guardRemoteProviderThreadOperation({
        retiredThreadIds: hardDeleteRetiredThreadIds,
        operation: "ProviderDaemonRemoteProviderService.startSession",
        threadIds: [threadId],
        // Qualify destination settings before retiring the previous session.
        effect: guardRemoteCodexContextWindowStart({
          request: input,
          readCapabilities: (instanceId) =>
            requestProviderDaemonCapabilities(daemonConfig, instanceId),
          effect: Effect.gen(function* () {
            const drainingOwner = targetHandleForThread(threadId);
            if (drainingOwner !== undefined) {
              yield* retireDrainingSessionForStart(
                drainingOwner,
                threadId,
                input,
                explicitSwitchFrom,
              );
            }
            return yield* guardedRpc({ method: "startSession", payload: { ...input, threadId } });
          }),
        }),
      }),
    forkSession: (input) => guardedRpc({ method: "forkSession", payload: input }),
    discardSessionFork: (input) =>
      guardedRpcOn(targetHandleForThread(input.fork.targetThreadId)?.config ?? daemonConfig, {
        method: "discardSessionFork",
        payload: input,
      }),
    sendTurn: (input) => {
      const targetConfig = targetHandleForThread(input.threadId)?.config ?? daemonConfig;
      return input.preparedFailedRootRecovery !== undefined
        ? guardRemoteCodexPhasedRecovery({
            request: input,
            readCapabilities: (instanceId) =>
              requestProviderDaemonCapabilities(targetConfig, instanceId),
            effect: guardedRpcOn(targetConfig, { method: "sendTurn", payload: input }),
          })
        : guardRemoteCodexFailedRootRestart({
            request: input,
            readCapabilities: (instanceId) =>
              requestProviderDaemonCapabilities(targetConfig, instanceId),
            effect: guardedRpcOn(targetConfig, { method: "sendTurn", payload: input }),
          });
    },
    prepareFailedRootRecovery: (input) => {
      const targetConfig = targetHandleForThread(input.request.threadId)?.config ?? daemonConfig;
      return guardRemoteCodexPhasedRecovery({
        request: input.request,
        readCapabilities: (instanceId) =>
          requestProviderDaemonCapabilities(targetConfig, instanceId),
        effect: guardedRpcOn(targetConfig, {
          method: "prepareFailedRootRecovery",
          payload: input,
        }),
      });
    },
    readFailedRootRecovery: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "readFailedRootRecovery",
        payload: input,
      }),
    cancelFailedRootRecovery: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "cancelFailedRootRecovery",
        payload: input,
      }),
    steerTurn: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "steerTurn",
        payload: input,
      }),
    loginProvider: (input) => guardedRpc({ method: "loginProvider", payload: input }),
    computerUse: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "computerUse",
        payload: input,
      }),
    manageMcp: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "manageMcp",
        payload: input,
      }),
    readSecurity: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "readSecurity",
        payload: input,
      }),
    refreshSecurity: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "refreshSecurity",
        payload: input,
      }),
    controlTask: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "controlTask",
        payload: input,
      }),
    interruptTurn: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "interruptTurn",
        payload: input,
      }),
    respondToRequest: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "respondToRequest",
        payload: input,
      }),
    respondToUserInput: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "respondToUserInput",
        payload: input,
      }),
    respondToInteraction: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "respondToInteraction",
        payload: input,
      }),
    resolveInteractionUrl: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "resolveInteractionUrl",
        payload: input,
      }),
    snoozeUserInput: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "snoozeUserInput",
        payload: input,
      }),
    stopSession: (input) => {
      const owner = targetHandleForThread(input.threadId);
      const targetConfig = owner?.config ?? daemonConfig;
      return guardedRpcOn(targetConfig, { method: "stopSession", payload: input }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (owner !== undefined) {
              clearDrainingThreadOwnership(input.threadId, owner);
            }
          }),
        ),
      );
    },
    reapIdleCodexSession: (input) => {
      // This independent method cannot degrade to Stop on an older daemon.
      // A refusal or lost acknowledgement leaves the draining route intact.
      const owner = targetHandleForThread(input.threadId);
      return guardedRpcOn(owner?.config ?? daemonConfig, {
        method: "reapIdleCodexSession",
        payload: input,
      }).pipe(
        Effect.tap((reaped) =>
          Effect.sync(() => {
            if (reaped && owner !== undefined) clearDrainingThreadOwnership(input.threadId, owner);
          }),
        ),
      );
    },
    reapIdleMuseSession: (input) => {
      const owner = targetHandleForThread(input.threadId);
      return guardedRpcOn(owner?.config ?? daemonConfig, {
        method: "reapIdleMuseSession",
        payload: input,
      }).pipe(
        Effect.tap((reaped) =>
          Effect.sync(() => {
            if (reaped && owner !== undefined) clearDrainingThreadOwnership(input.threadId, owner);
          }),
        ),
      );
    },
    reapIdleGeminiSession: (input) => {
      const owner = targetHandleForThread(input.threadId);
      const targetConfig = owner?.config ?? daemonConfig;
      return guardedRpcOn(targetConfig, {
        method: "reapIdleGeminiSession",
        payload: input,
      }).pipe(
        Effect.tap((reaped) =>
          Effect.sync(() => {
            if (reaped && owner !== undefined) {
              clearDrainingThreadOwnership(input.threadId, owner);
            }
          }),
        ),
      );
    },
    reapIdleClaudeSession: (input) => {
      const owner = targetHandleForThread(input.threadId);
      const targetConfig = owner?.config ?? daemonConfig;
      return guardedRpcOn(targetConfig, {
        method: "reapIdleClaudeSession",
        payload: input,
      }).pipe(
        Effect.tap((reaped) =>
          Effect.sync(() => {
            if (reaped && owner !== undefined) {
              clearDrainingThreadOwnership(input.threadId, owner);
            }
          }),
        ),
      );
    },
    quiesceThreadForHardDelete: (input) =>
      Effect.sync(() => {
        hardDeleteRetiredThreadIds.add(String(input.threadId));
      }).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            yield* rpc(daemonConfig, { method: "quiesceThreadForHardDelete", payload: input });
            for (const handle of drainingHandles) {
              if (handle.retired) continue;
              const result = yield* rpc(handle.config, {
                method: "quiesceThreadForHardDelete",
                payload: input,
              }).pipe(Effect.result);
              if (result._tag === "Failure") {
                if (yield* retireMissingDrain(handle, result)) continue;
                return yield* result.failure;
              }
              clearDrainingThreadOwnership(input.threadId, handle);
            }
          }),
        ),
      ),
    restartProviderRuntime: (input) =>
      Effect.gen(function* () {
        const primaryResult = yield* guardedRpc({
          method: "restartProviderRuntime",
          payload: input,
        });
        let stoppedSessionCount = primaryResult.stoppedSessionCount;
        for (const handle of drainingHandles) {
          if (handle.retired) continue;
          const result = yield* guardedRpcOn(handle.config, {
            method: "restartProviderRuntime",
            payload: input,
          }).pipe(Effect.result);
          if (result._tag === "Failure") {
            if (yield* retireMissingDrain(handle, result)) continue;
            return yield* result.failure;
          }
          stoppedSessionCount += result.success.stoppedSessionCount;
          const refreshedResult = yield* rpc(handle.config, {
            method: "listSessions",
            payload: {},
          }).pipe(Effect.result);
          if (refreshedResult._tag === "Success") {
            replaceDrainingHandleSessions(handle, refreshedResult.success);
          } else {
            yield* retireMissingDrain(handle, refreshedResult);
          }
        }
        return {
          ...primaryResult,
          stoppedSessionCount,
        };
      }),
    listSessions,
    listAllLiveSessions,
    isSessionDraining: (threadId) => targetHandleForThread(threadId) !== undefined,
    getSession: (threadId) => {
      if (hardDeleteRetiredThreadIds.has(String(threadId))) {
        return Effect.succeed(Option.none());
      }
      const querySessionOnConfig = (config: ProviderDaemonClientConfig) => {
        const fallbackOnConfig = () =>
          guardedRpcOn(config, { method: "listSessions", payload: {} }).pipe(
            Effect.map((sessions) =>
              Option.fromNullishOr(
                sessions.find(
                  (session) =>
                    session.threadId === threadId &&
                    !hardDeleteRetiredThreadIds.has(String(session.threadId)),
                ),
              ),
            ),
          );
        if (getSessionSupport.get(config) === "unsupported") {
          return fallbackOnConfig();
        }
        return guardedRpcOn(config, { method: "getSession", payload: { threadId } }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              getSessionSupport.set(config, "confirmed");
            }),
          ),
          Effect.map((session) =>
            session === null || hardDeleteRetiredThreadIds.has(String(session.threadId))
              ? Option.none()
              : Option.some(session),
          ),
          Effect.catch((error) => {
            if (
              getSessionSupport.get(config) !== "confirmed" &&
              isUnsupportedRemoteMethodError(error)
            ) {
              getSessionSupport.set(config, "unsupported");
              return fallbackOnConfig();
            }
            return Effect.fail(error);
          }),
        );
      };

      const queryDrainingSession = (handle: DrainingDaemonHandle) =>
        Effect.gen(function* () {
          const result = yield* querySessionOnConfig(handle.config).pipe(Effect.result);
          if (result._tag === "Failure") {
            if (yield* retireMissingDrain(handle, result)) return Option.none<ProviderSession>();
            return yield* result.failure;
          }
          return result.success;
        });

      return Effect.gen(function* () {
        const ownedHandle = targetHandleForThread(threadId);
        if (ownedHandle !== undefined) {
          const session = yield* queryDrainingSession(ownedHandle);
          if (!ownedHandle.retired && !ownedHandle.switchedThreadIds.has(String(threadId)))
            return session;
          // Exit invalidates this route only. A replacement may already own
          // the chat, so require the ordinary inventory reads before opening.
        }
        const primarySession = yield* querySessionOnConfig(daemonConfig);
        if (Option.isSome(primarySession)) {
          return primarySession;
        }
        for (const handle of drainingHandles) {
          if (handle.retired || handle.switchedThreadIds.has(String(threadId))) continue;
          const session = yield* queryDrainingSession(handle);
          if (
            !handle.retired &&
            !handle.switchedThreadIds.has(String(threadId)) &&
            Option.isSome(session)
          ) {
            handle.ownedThreadIds.add(String(threadId));
            drainingThreadOwner.set(String(threadId), handle);
            return session;
          }
        }
        return Option.none();
      }).pipe(recoverRemoteSessionInventoryValue);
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
    compactThread: (input) =>
      guardedRpcOn(
        targetHandleForThread(input.threadId)?.config ?? daemonConfig,
        providerDaemonCompactionRequest(input),
      ),
    getGoal: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "getGoal",
        payload: input,
      }),
    setGoal: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "setGoal",
        payload: input,
      }),
    clearGoal: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "clearGoal",
        payload: input,
      }),
    rollbackConversation: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "rollbackConversation",
        payload: input,
      }),
    prepareConversationRollback: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "prepareConversationRollback",
        payload: input,
      }),
    commitConversationRollback: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "commitConversationRollback",
        payload: input,
      }),
    finishConversationRollback: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "finishConversationRollback",
        payload: input,
      }),
    readSubagentDetail: (input) =>
      guardedRpcOn(targetHandleForThread(input.threadId)?.config ?? daemonConfig, {
        method: "readSubagentDetail",
        payload: input,
      }),
    get streamEvents(): ProviderServiceShape["streamEvents"] {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
    startEventDelivery: Deferred.succeed(eventDeliveryStarted, undefined).pipe(Effect.asVoid),
  };

  return service;
});

export const RemoteProviderServiceLive = Layer.effect(
  ProviderService,
  makeRemoteProviderService,
).pipe(
  Layer.provide(ProjectionStateRepositoryLive),
  Layer.provide(ProviderSessionRuntimeRepositoryLive),
);
