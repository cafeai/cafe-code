import {
  makeManagementMcpSession,
  toMcpAttachmentProcessError,
  type ManagementMcpBinding,
} from "../../mcp/sessionConnection.ts";
import { makeGlobalMcpSessionBindings } from "../../mcp/remoteMcpProxy.ts";
import { redactCodexDesktopToolPayload } from "../archivedToolPrivacy.ts";
import { redactCodexImageGenerationMetadata } from "../codexImageGenerationPrivacy.ts";
import { persistentPostTurnThreshold } from "@cafecode/shared/codexCompaction";
import { readCodexAutoCompactTokenLimit } from "../codexContextWindowPolicy.ts";

import {
  disposeVisualizationSession,
  readVisualizationSessionBroker,
  type VisualizationSessionBinding,
} from "../../visualizations/sessionRuntime.ts";
import {
  claimVisualizationNativeItem,
  redactVisualizationReceiptProofs,
} from "../../visualizations/nativePrivacy.ts";
import { registerMcpAppOwner } from "../../mcpApps/owner.ts";
import {
  readSchedulingSessionBroker,
  type SchedulingSessionBinding,
} from "../../scheduledFollowups/sessionRuntime.ts";
// @effect-diagnostics nodeBuiltinImport:off
/**
 * CodexAdapterLive - Scoped live implementation for the Codex provider adapter.
 *
 * Wraps the typed Codex session runtime behind the `CodexAdapter` service
 * contract and maps runtime failures into the shared `ProviderAdapterError`
 * algebra.
 *
 * @module CodexAdapterLive
 */
import * as Crypto from "node:crypto";
import * as NodeFs from "node:fs";
import { types as NodeUtilTypes } from "node:util";

import {
  type CanonicalItemType,
  validCodexContextWindowOverride,
  type CanonicalRequestType,
  type CodexSettings,
  type ModelSelection,
  EventId,
  MessageId,
  ProviderDriverKind,
  ProviderDaemonFailedRootRetirementRefusal,
  type ProviderEvent,
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderNativeRetryProgress,
  type ProviderRequestKind,
  ProviderThreadGoal,
  ProviderTaskOwner,
  type ProviderThreadGoalSetInput,
  type ThreadTokenUsageSnapshot,
  type ProviderUserInputAnswers,
  RuntimeItemId,
  RuntimeRequestId,
  ProviderApprovalDecision,
  ProviderInteraction,
  ProviderNetworkApproval,
  ThreadId,
  TurnId,
  ProviderSendTurnInput,
  type ProviderReadFailedRootRecoveryInput,
  type ProviderFailedRootRecoveryPreparation,
  type ProviderFailedRootRecoverySession,
  type ProviderSteerTurnInput,
  type ProviderSession,
  type ProviderSessionForkResult,
  RuntimeTaskId,
  type RuntimeSubagentPresentation,
  UsageAccountingSnapshot,
  TurnCompletedPayload,
} from "@cafecode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { matchesSubagentPolicySession } from "../subagentPolicyContinuation.ts";
import {
  codexFailedRootPreparationCommitment,
  copyCodexFailedRootPreparationRequest,
  mayPruneCodexFailedRootPreparation,
  newCodexFailedRootPreparationSecret,
  sameCodexFailedRootPreparationSecret,
} from "../codexFailedRootPreparation.ts";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ChildProcessSpawner } from "effect/unstable/process";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as EffectCodexSchema from "effect-codex-app-server/schema";

import { getModelSelectionStringOptionValue } from "@cafecode/shared/model";
import { readMatchingCodexCompactionObservationField } from "@cafecode/shared/codexCompactionDiagnostics";
import {
  computerUseCaption,
  readCodexWebActivity,
  summarizeToolArguments,
} from "@cafecode/shared/toolActivity";
import {
  makeProviderDiagnostic,
  readProviderDiagnosticSummary,
  redactProviderDiagnosticText,
} from "@cafecode/shared/providerDiagnostic";
import { readCodexServiceTier, resolveCodexServiceTier } from "../codexServiceTier.ts";
import { resolveCodexDaybreak } from "../codexDaybreak.ts";
import { codexAuthenticationObservation } from "../codexAuthentication.ts";
import { makeResponseGenerationSample } from "../responseGenerationClock.ts";
import {
  classifyCodexTransientFailure,
  redactCodexFailureDiagnosticPayload,
} from "../codexTransientFailure.ts";
import { isCodexHistoryRecoveryRequiredError } from "@cafecode/shared/codexHistorySafety";
import { makeCodexHistorySafetyStore } from "../../persistence/CodexHistorySafety.ts";

import {
  ProviderAdapterRequestError,
  ProviderAdapterProcessError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
  makeProviderSubagentDetailReadError,
  type ProviderAdapterError,
  type ProviderSubagentDetailReadFailureReason,
  type ProviderSubagentDetailReadError,
} from "../Errors.ts";
import { type CodexAdapterShape } from "../Services/CodexAdapter.ts";
import type {
  ProviderSubagentDetail,
  ProviderThreadTurnSnapshot,
} from "../Services/ProviderAdapter.ts";
import {
  canonicalizeProviderSubagentDetail,
  canonicalizeProviderSubagentActivities,
  type ProviderSubagentPublicMessageInput,
} from "../subagentDetail.ts";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { normalizeCodexAccountPlanPayload } from "effect-codex-app-server/compatibility";
import {
  appendFileAttachmentPrompt,
  prepareFileAttachmentPrompt,
} from "../fileAttachmentPrompt.ts";
import { ServerConfig } from "../../config.ts";
import { makeSecretRunnerSession } from "../../secrets/session.ts";
import { readSystemPromptFileForInjection } from "../../systemPromptFile.ts";
import { prepareComputerUse } from "../codexComputerUse.ts";
import {
  CodexResumeCursorSchema,
  CodexSessionRuntimeThreadIdMissingError,
  isCodexPrivateMetadataNotification,
  makeCodexSessionRuntime,
  readCodexSubagentThreadTransient,
  type CodexFailedRootRetirementResult,
  type CodexSessionRuntimeError,
  type CodexSessionRuntimeOptions,
  type CodexSessionRuntimeShape,
  type CodexTransientSubagentHistoryReadOptions,
  type CodexSubagentHistoryDiagnostic,
  type CodexThreadSnapshot,
  type CodexTransportPolicy,
} from "./CodexSessionRuntime.ts";
import {
  buildCodexSteerClientCorrelationId,
  parseCodexSteerClientCorrelationId,
} from "../codexSteerCorrelation.ts";
import { isCodexRootAgentPath, normalizeCodexAgentPath } from "./CodexSubagentPath.ts";
import { type EventNdjsonLogger, makeEventNdjsonLogger } from "./EventNdjsonLogger.ts";
import type { CodexShadowHomeError } from "../Drivers/CodexHomeLayout.ts";
import { resolveConfiguredSubagentLimit } from "../Drivers/SubagentConcurrency.ts";

const encodeProviderJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

class CodexVisualizationCompletionError extends Data.TaggedError(
  "CodexVisualizationCompletionError",
)<{ readonly message: string }> {
  override name = "Error";
}
const isCodexAppServerProcessExitedError = Schema.is(CodexErrors.CodexAppServerProcessExitedError);
const CODEX_SUBAGENT_HISTORY_READ_TIMEOUT_MS = 15_000;
// The native handshake consists of initialize/initialized and thread/start or
// thread/resume (https://developers.openai.com/codex/app-server). Neither the
// protocol nor the local typed transport imposes an RPC deadline. Bound that
// acquisition as one operation, including process construction and descriptor
// reads, so a live but silent child cannot retain startup ownership forever.
// This is not a model-generation deadline and never retries a native request.
const CODEX_SESSION_START_TIMEOUT_MS = 60_000;
const isCodexAppServerTransportError = Schema.is(CodexErrors.CodexAppServerTransportError);
// Retry authority requires actual constructor identity. A class schema also
// accepts its HMR brand; instanceOf's pinned declaration uses the exact native
// instanceof predicate and keeps tag/brand lookalikes untrusted.
const isTrustedRecoveryTransportError = Schema.is(
  Schema.instanceOf(CodexErrors.CodexAppServerTransportError),
);
const isTrustedRecoveryRequestError = Schema.is(
  Schema.instanceOf(CodexErrors.CodexAppServerRequestError),
);
const isTrustedRecoveryProcessError = Schema.is(Schema.instanceOf(ProviderAdapterProcessError));
const isTrustedRecoveryAdapterRequestError = Schema.is(
  Schema.instanceOf(ProviderAdapterRequestError),
);
const isTrustedRecoverySessionClosedError = Schema.is(
  Schema.instanceOf(ProviderAdapterSessionClosedError),
);
const isCodexSessionRuntimeThreadIdMissingError = Schema.is(
  CodexSessionRuntimeThreadIdMissingError,
);
const isCodexResumeCursorSchema = Schema.is(CodexResumeCursorSchema);
const isFailedRootRetirementRefusal = Schema.is(ProviderDaemonFailedRootRetirementRefusal);

/**
 * Only a finite, own-data native boundary result can witness a pre-send refusal.
 * Do not promote a legacy boolean, accessor, native error message or malformed
 * result into either retirement authority or safe-to-retry proof.
 */
const readFailedRootRetirementResult = (
  value: unknown,
): CodexFailedRootRetirementResult | undefined => {
  // Proxy descriptor/prototype traps can fabricate proof or run arbitrary code.
  // Node's native predicate is inert even for a revoked Proxy; reject it before
  // touching any descriptor or performing a prototype-based classification.
  if (value === null || typeof value !== "object" || NodeUtilTypes.isProxy(value)) return undefined;
  try {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    const retired = descriptors.retired;
    if (retired === undefined || !("value" in retired)) return undefined;
    if (retired.value === true && keys.length === 1) return { retired: true };
    const reason = descriptors.reason;
    if (
      retired.value === false &&
      keys.length === 2 &&
      reason !== undefined &&
      "value" in reason &&
      typeof reason.value === "string" &&
      isFailedRootRetirementRefusal(reason.value)
    )
      return { retired: false, reason: reason.value };
  } catch {
    // A malformed test/extension seam is uncertainty, never continuation proof.
  }
  return undefined;
};

const PROVIDER = ProviderDriverKind.make("codex");
const CODEX_TRANSPORT_POLICY_FILENAME = "codex-transport-policy.json";
const CODEX_TRANSPORT_POLICY_PERSISTENCE_ENV = "CAFE_CODE_PERSIST_CODEX_HTTP_FALLBACK";
const CODEX_WEBSOCKET_FALLBACK_REASON = "responses_websocket_stream_disconnected";
const CODEX_TOOL_NAME_MAX_CHARS = 160;
const CODEX_TURN_DIFF_PREVIEW_CHARS = 4_096;
const CODEX_HOOK_OUTPUT_PREVIEW_CHARS = 4_096;
const CODEX_PLUGIN_ATTRIBUTION_MAX_CHARS = 512;
const CODEX_SUBAGENT_THREAD_ID_MAX_CHARS = 512;
const CODEX_SUBAGENT_PATH_MAX_CHARS = 256;
const CODEX_SUBAGENT_LABEL_MAX_CHARS = 96;
const CODEX_SUBAGENT_ROLE_MAX_CHARS = 80;
const CODEX_SUBAGENT_OBJECTIVE_MAX_CHARS = 240;
const CODEX_SUBAGENT_PROGRESS_MAX_CHARS = 180;
const CODEX_SUBAGENT_PRESENTATION_LIMIT = 4_096;
const CODEX_SUBAGENT_RECEIVERS_PER_ITEM_LIMIT = 256;
const CODEX_SUBAGENT_REASONING_PART_LOOKBACK = 64;
const CODEX_AUTH_RECOVERY_TASK_ID_HASH_PREFIX = "codex-auth-recovery-sha256:";
const CODEX_AUTH_RECOVERY_TASK_ID_HASH_DOMAIN = "cafecode/codex-auth-recovery-task/v1";
const CODEX_ACTIVE_AUTH_RECOVERY_TASK_LIMIT = 4_096;
const CODEX_NATIVE_RETRY_TARGET_LIMIT = 256;
const CODEX_NATIVE_RETRY_OBSERVATION_LIMIT = 1_024;
const CODEX_NATIVE_RETRY_FINGERPRINT_LIMIT = 16_384;

function nativeRetryFingerprint(kind: "event" | "turn", identity: string): string {
  return hashTextSha256(`cafecode/codex-native-retry-${kind}/v1\u0000${identity}`);
}

/** Read only an inert own field; provider metadata must not execute accessors. */
function ownNativeRetryField(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function nativeRetryIdentity(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= CODEX_SUBAGENT_THREAD_ID_MAX_CHARS &&
    !/[\p{Cc}\p{Bidi_Control}]/u.test(value)
    ? value
    : undefined;
}

/** Bound inert validation before the typed guard can read any nested field. */
function isInertNativeRetryPayload(value: unknown): boolean {
  let remaining = 2_048;
  const ancestors = new Set<object>();
  const visit = (entry: unknown, depth: number): boolean => {
    if (--remaining < 0 || depth > 16) return false;
    if (entry === null || typeof entry === "string" || typeof entry === "boolean") return true;
    if (typeof entry === "number") return Number.isFinite(entry);
    // Optional decoded fields may be undefined, unlike an actual JSON value.
    if (entry === undefined) return true;
    if (typeof entry !== "object" || ancestors.has(entry)) return false;
    const prototype = Object.getPrototypeOf(entry);
    const array = Array.isArray(entry);
    if (
      array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
    )
      return false;
    if (array) {
      const length = Object.getOwnPropertyDescriptor(entry, "length");
      if (
        !length ||
        !("value" in length) ||
        !Number.isSafeInteger(length.value) ||
        length.value < 0 ||
        length.value > remaining
      )
        return false;
    }
    const keys = Reflect.ownKeys(entry);
    if (keys.length > remaining) return false;
    ancestors.add(entry);
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(entry, key);
      if (
        typeof key !== "string" ||
        !descriptor ||
        !("value" in descriptor) ||
        !visit(descriptor.value, depth + 1)
      )
        return false;
    }
    ancestors.delete(entry);
    return true;
  };
  return visit(value, 0);
}

interface CodexNativeRetryTarget {
  currentTurnId: string;
  readonly seenTurnIds: Set<string>;
  readonly seenEventIds: Set<string>;
  observedCount: number;
  countLimited: boolean;
  closed: boolean;
  uncertain: boolean;
}

/**
 * Count received retry notifications, not native attempts or future deadlines.
 *
 * Codex supplies `willRetry`, a thread and a turn, but no retry clock. Its prose
 * fraction restarts at each native request (including compaction); interpreting
 * that fraction as a session-wide counter or timer would be false. This private
 * bridge-local map instead records unique received envelopes. It is display-only:
 * neither its count nor a native `willRetry` grants Cafe continuation authority.
 * Runtime/account ownership and the strict failure classifier remain separate.
 *
 * Targets are never evicted to recycle a counter. At a fixed memory bound,
 * tracking becomes unavailable or an explicit lower bound; it does not claim a
 * new count of one. Domain-separated fixed-size fingerprints and a total entry
 * bound limit retained memory. Previously observed turns remain remembered so a
 * delayed known-old start cannot roll the counter back to an earlier turn. A
 * newly observed lifecycle start is not proof of upstream wall-clock ordering.
 */
export function makeCodexNativeRetryTracker(binding: {
  readonly threadId: ThreadId;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly runtimeId?: string | undefined;
}) {
  const targets = new Map<string, CodexNativeRetryTarget>();
  let retainedFingerprints = 0;
  let targetAdmissionClosed = false;
  return (
    event: ProviderEvent,
    rootProviderThreadId: string | undefined,
  ): ProviderNativeRetryProgress | undefined => {
    try {
      const method = ownNativeRetryField(event, "method");
      const child =
        method === "codex.subagent/error" ||
        method === "codex.subagent/turnStarted" ||
        method === "codex.subagent/turnCompleted" ||
        method === "codex.subagent/threadStopped";
      if (
        (!child &&
          method !== "error" &&
          method !== "turn/started" &&
          method !== "turn/completed") ||
        ownNativeRetryField(event, "kind") !== "notification" ||
        ownNativeRetryField(event, "provider") !== PROVIDER ||
        ownNativeRetryField(event, "threadId") !== binding.threadId ||
        (binding.providerInstanceId !== undefined &&
          ownNativeRetryField(event, "providerInstanceId") !== binding.providerInstanceId) ||
        (binding.runtimeId !== undefined &&
          ownNativeRetryField(event, "subagentRuntimeId") !== binding.runtimeId)
      )
        return undefined;
      if (nativeRetryIdentity(rootProviderThreadId) === undefined) return undefined;

      const payload = ownNativeRetryField(event, "payload");
      const targetId = nativeRetryIdentity(ownNativeRetryField(payload, "threadId"));
      if (
        !targetId ||
        (!child && targetId !== rootProviderThreadId) ||
        (child && targetId === rootProviderThreadId)
      )
        return undefined;
      if (method === "codex.subagent/threadStopped") {
        const target = targets.get(targetId);
        if (target) {
          target.closed = true;
          retainedFingerprints -= target.seenEventIds.size;
          target.seenEventIds.clear();
        }
        return undefined;
      }
      const retry = method === "error" || method === "codex.subagent/error";
      const started = method === "turn/started" || method === "codex.subagent/turnStarted";
      if (
        retry &&
        (!isInertNativeRetryPayload(payload) ||
          !readPayload(EffectCodexSchema.V2ErrorNotification, payload))
      )
        return undefined;
      const turn = ownNativeRetryField(payload, "turn");
      const turnId = nativeRetryIdentity(
        retry ? ownNativeRetryField(payload, "turnId") : ownNativeRetryField(turn, "id"),
      );
      // Child envelopes carry the canonical parent turn outside their payload.
      // Root envelopes must agree with their own exact native turn if stamped.
      const envelopeTurnId = ownNativeRetryField(event, "turnId");
      if (!turnId || (!child && envelopeTurnId !== undefined && envelopeTurnId !== turnId))
        return undefined;
      if (!retry) {
        // Already-decoded lifecycle envelopes can contain large history/items.
        // Inspect only exact inert lifecycle fields, never scan native history
        // just to close a display counter or let its size hide a terminal edge.
        const status = ownNativeRetryField(turn, "status");
        if (
          !Array.isArray(ownNativeRetryField(turn, "items")) ||
          (started
            ? status !== "inProgress"
            : status !== "failed" && status !== "completed" && status !== "interrupted")
        )
          return undefined;
      }
      if (
        retry &&
        (ownNativeRetryField(payload, "willRetry") !== true ||
          typeof ownNativeRetryField(ownNativeRetryField(payload, "error"), "message") !== "string")
      )
        return undefined;
      const eventId = retry ? nativeRetryIdentity(ownNativeRetryField(event, "id")) : undefined;
      if (retry && !eventId) return undefined;
      const turnFingerprint = nativeRetryFingerprint("turn", turnId);

      let target = targets.get(targetId);
      if (!target) {
        if (
          targetAdmissionClosed ||
          targets.size >= CODEX_NATIVE_RETRY_TARGET_LIMIT ||
          retainedFingerprints >= CODEX_NATIVE_RETRY_FINGERPRINT_LIMIT
        ) {
          // Once a new target was observed but could not be remembered, a
          // later memory release cannot identify whether a seemingly new id
          // was that same omitted target. Close new-target admission instead
          // of silently restarting its cumulative display count at one.
          targetAdmissionClosed = true;
          return undefined;
        }
        target = {
          currentTurnId: turnId,
          seenTurnIds: new Set([turnFingerprint]),
          seenEventIds: new Set(),
          observedCount: 0,
          countLimited: false,
          closed: !retry && !started,
          uncertain: false,
        };
        retainedFingerprints += 1;
        targets.set(targetId, target);
      } else if (started && turnId !== target.currentTurnId) {
        if (target.seenTurnIds.has(turnFingerprint) || target.uncertain) return undefined;
        if (
          target.seenTurnIds.size >= CODEX_NATIVE_RETRY_OBSERVATION_LIMIT ||
          retainedFingerprints - target.seenEventIds.size >= CODEX_NATIVE_RETRY_FINGERPRINT_LIMIT
        ) {
          target.uncertain = true;
          return undefined;
        }
        target.seenTurnIds.add(turnFingerprint);
        retainedFingerprints += 1 - target.seenEventIds.size;
        target.currentTurnId = turnId;
        target.seenEventIds.clear();
        target.observedCount = 0;
        target.countLimited = false;
        target.closed = false;
      }
      if (turnId !== target.currentTurnId || target.uncertain) return undefined;
      if (!retry) {
        // A same-turn duplicate start is not a restart, nor can it reopen an
        // already terminal turn. Only a fresh proven turn resets this state.
        if (!started) {
          target.closed = true;
          retainedFingerprints -= target.seenEventIds.size;
          target.seenEventIds.clear();
        }
        return undefined;
      }
      if (target.closed) return undefined;
      if (!eventId) return undefined;
      const eventFingerprint = nativeRetryFingerprint("event", eventId);
      if (!target.seenEventIds.has(eventFingerprint)) {
        if (
          target.seenEventIds.size >= CODEX_NATIVE_RETRY_OBSERVATION_LIMIT ||
          retainedFingerprints >= CODEX_NATIVE_RETRY_FINGERPRINT_LIMIT
        ) {
          target.countLimited = true;
        } else {
          target.seenEventIds.add(eventFingerprint);
          retainedFingerprints += 1;
          target.observedCount += 1;
        }
      }
      if (target.observedCount === 0) return undefined;
      return {
        observedCount: target.observedCount,
        timing: "unknown",
        ...(target.countLimited ? { countLimited: true } : {}),
      };
    } catch {
      // Proxy/descriptor uncertainty affects display only. It must neither
      // execute provider getters nor grant recovery or a fabricated retry count.
      return undefined;
    }
  };
}

function disposeSchedulingSession(binding: SchedulingSessionBinding | undefined) {
  if (!binding) return Effect.void;
  // dispose revokes in-memory authority synchronously before private-file/SQL
  // cleanup. A cleanup failure must still let the exact native runtime retire,
  // and it must never disclose the broker's connection path or capability.
  return Effect.tryPromise({ try: () => binding.dispose(), catch: () => null }).pipe(
    Effect.catch(() => Effect.logWarning("codex.scheduling-session.cleanup-failed")),
  );
}

class CodexTransportPolicyFileError extends Data.TaggedError("CodexTransportPolicyFileError")<{
  readonly cause: unknown;
}> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

export interface CodexAdapterLiveOptions {
  readonly nativeHistory?: import("../nativeHistory.ts").NativeHistory;
  /** Exact owning instance's cached catalogue; never runs metadata or paid probes. */
  readonly getModels?: () => Effect.Effect<
    ReadonlyArray<import("@cafecode/contracts").ServerProviderModel>
  >;
  /** Bounded model/list refresh owned by this exact instance, without starting a turn. */
  readonly refreshModels?: () => Effect.Effect<
    ReadonlyArray<import("@cafecode/contracts").ServerProviderModel>
  >;
  /** Cached owning-driver status only; this getter must never launch a probe. */
  readonly getSubagentConcurrencySupport?: () => boolean;
  /** Version qualification of this exact owning CLI; no probe or model guess. */
  readonly getCodexContextWindowSupport?: () => boolean;
  readonly getCodexPostTurnCompactionSupport?: () => boolean;
  readonly instanceId?: ProviderInstanceId;
  readonly environment?: NodeJS.ProcessEnv;
  readonly prepareRuntimeHome?: Effect.Effect<void, CodexShadowHomeError>;
  /** Private observer captured for this opening's credential revision. */
  readonly captureAuthenticationObserver?: Effect.Effect<
    (authenticated: boolean) => Effect.Effect<void>
  >;
  readonly makeRuntime?: (
    options: CodexSessionRuntimeOptions,
  ) => Effect.Effect<
    CodexSessionRuntimeShape,
    CodexSessionRuntimeError,
    ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  >;
  /** Test seam for the otherwise process-backed, scoped history reader. */
  readonly readTransientSubagentThread?: (
    options: CodexTransientSubagentHistoryReadOptions,
  ) => Effect.Effect<CodexThreadSnapshot, CodexSessionRuntimeError>;
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
}

type CodexOpeningPolicy = Pick<
  CodexSessionRuntimeOptions,
  | "cwd"
  | "runtimeMode"
  | "additionalDirectories"
  | "maxConcurrentSubagents"
  | "codexContextWindowOverride"
  | "autoCompactTokenLimit"
  | "postTurnCompactThresholdPercent"
  | "serviceTier"
> & {
  // Own undefined pins an observed native omission when this snapshot is
  // spread over an opening request, instead of inheriting its older model.
  readonly model: string | undefined;
};

interface CodexAdapterSessionContext {
  readonly startInput: Parameters<CodexAdapterShape["startSession"]>[0];
  /** Exact actual-opening scalar policy, not later account defaults or capability files. */
  openingPolicy: CodexOpeningPolicy;
  readonly schedulingBinding?: SchedulingSessionBinding | undefined;
  readonly managementBinding?: ManagementMcpBinding | undefined;
  readonly visualizationBinding?: VisualizationSessionBinding | undefined;
  readonly threadId: ThreadId;
  readonly scope: Scope.Closeable;
  readonly runtime: CodexSessionRuntimeShape;
  readonly subagentRuntimeId: ProviderSession["subagentRuntimeId"];
  readonly eventFiber: Fiber.Fiber<void, never>;
  readonly transportPolicyApplied: boolean;
  readonly activeAuthRecoveryTasksById: Map<string, TurnId | null>;
  readonly retirementCompletion: Deferred.Deferred<Exit.Exit<void, never>>;
  retirementStarted: boolean;
  retirementCleanupJoined: boolean;
  pendingTransportPolicyRetirement?: {
    readonly fallbackEventId: string;
    readonly observedAt: string;
    readonly reason: string;
  };
  stopped: boolean;
  recoveryControlEpoch: symbol;
}

interface CodexFailedRootPreparationReservation {
  readonly request: ProviderSendTurnInput;
  readonly attemptId: string;
  readonly requestCommitment: string;
  readonly retainedContext: CodexAdapterSessionContext;
  readonly retainedSession: ProviderSession;
  readonly originControlEpoch: symbol;
  preparationSequence: number;
  result: ProviderFailedRootRecoveryPreparation;
  retired: boolean;
  expired: boolean;
  oldRetired: boolean;
  oldCleanupJoined: boolean;
  workerCompletion: Deferred.Deferred<Exit.Exit<unknown, unknown>>;
  timerCompletion: Deferred.Deferred<Exit.Exit<unknown, unknown>>;
  cancellationPending: boolean;
  launchInstalled: boolean;
  workerExited: boolean;
  openingScopeOwned: boolean;
  openingScopeCleanupJoined: boolean;
  pending: boolean;
  deadlineMs: number;
  fiber?: Fiber.Fiber<void, never>;
  timer?: Fiber.Fiber<void, never>;
  preparedContext?: CodexAdapterSessionContext;
  preparedPolicy?: CodexOpeningPolicy;
}

function mapCodexRuntimeError(
  threadId: ThreadId,
  method: string,
  error: CodexSessionRuntimeError,
): ProviderAdapterError {
  // Keep the finite mutation-outcome tag intact through ProviderService and
  // the daemon envelope so checkpoint compensation can fail closed.
  if (error._tag === "ProviderAdapterRewindOutcomeUnknownError") return error;
  if (isCodexAppServerProcessExitedError(error) || isCodexAppServerTransportError(error)) {
    return new ProviderAdapterSessionClosedError({
      provider: PROVIDER,
      threadId,
      cause: error,
    });
  }

  if (isCodexSessionRuntimeThreadIdMissingError(error)) {
    return new ProviderAdapterSessionNotFoundError({
      provider: PROVIDER,
      threadId,
      cause: error,
    });
  }

  return new ProviderAdapterRequestError({
    provider: PROVIDER,
    method,
    detail: error.message,
    // The runtime has already proven exact native-thread provenance before
    // producing this finite error. Do not retain the original provider body.
    ...(isCodexHistoryRecoveryRequiredError(error.message) ? {} : { cause: error }),
  });
}

/**
 * Collapse a privacy-sensitive child read failure before it can cross the
 * adapter/service boundary. Ordinary Codex request errors retain provider
 * messages and causes for operational diagnostics, but thread/read responses
 * can echo opaque child ids, account details, response bodies, and local paths.
 * Only this finite classification is safe for daemon health and logging.
 */
function redactCodexSubagentDetailReadError(
  error: ProviderAdapterSessionNotFoundError | CodexSessionRuntimeError,
) {
  let reason: ProviderSubagentDetailReadFailureReason;
  switch (error._tag) {
    case "ProviderAdapterSessionNotFoundError":
      reason = "session-unavailable";
      break;
    case "CodexAppServerSpawnError":
      reason = "provider-unavailable";
      break;
    case "CodexAppServerProcessExitedError":
      reason = "provider-process-exited";
      break;
    case "CodexAppServerTransportError":
      reason = "provider-transport-unavailable";
      break;
    case "CodexAppServerProtocolParseError":
    case "CodexAppServerIncomingMessageTooLargeError":
    case "CodexAppServerIncomingBudgetExceededError":
      reason = "provider-response-invalid";
      break;
    case "CodexSessionRuntimeThreadIdMissingError":
      reason = "root-thread-unavailable";
      break;
    case "CodexSessionRuntimeInvalidSubagentThreadError":
      reason = error.reason;
      break;
    default:
      // Request errors can contain the provider's response body. Other runtime
      // state errors are not expected for a read, but are deliberately folded
      // into the same opaque classification instead of echoing their message.
      reason = "provider-request-failed";
      break;
  }
  return makeProviderSubagentDetailReadError(reason);
}

/**
 * The sole production boundary around isolated Codex history operations.
 * A no-op protocol logger does not suppress Effect.fn failure spans: a native
 * request/schema error can still include private output before adapter error
 * mapping runs. Disable only these internal operations, then expose a traced
 * outer exit containing the existing finite, stack-free public error algebra.
 * Other provider operations and global tracing retain their original policy.
 */
export const readCodexSubagentHistorySafely = Effect.fn("CodexAdapter.readSubagentHistorySafely")(
  function* <R>(
    read: Effect.Effect<
      CodexThreadSnapshot,
      | CodexSessionRuntimeError
      | ProviderAdapterSessionNotFoundError
      | ProviderSubagentDetailReadError,
      R
    >,
    readDiagnostic?: () => CodexSubagentHistoryDiagnostic | undefined,
  ): Effect.fn.Return<CodexThreadSnapshot, ProviderSubagentDetailReadError, R> {
    return yield* read.pipe(
      Effect.withTracerEnabled(false),
      Effect.catchCause((cause) => {
        if (Cause.hasInterrupts(cause)) {
          // When the incoming cause actually contains cancellation, retain it.
          // Rebuild only interrupt identities so annotations or companion
          // defects cannot enter the outer trace. A finalizer that replaces
          // cancellation with a defect remains a sanitized failure below.
          return Effect.failCause(
            Cause.fromReasons<never>(
              cause.reasons
                .filter(Cause.isInterruptReason)
                .map((reason) => Cause.makeInterruptReason(reason.fiberId)),
            ),
          );
        }
        const failure = Cause.findErrorOption(cause);
        return Effect.fail(
          Option.isSome(failure)
            ? failure.value._tag === "ProviderSubagentDetailReadError"
              ? makeProviderSubagentDetailReadError(failure.value.reason)
              : redactCodexSubagentDetailReadError(failure.value)
            : makeProviderSubagentDetailReadError("provider-request-failed"),
        );
      }),
      Effect.onExit(() => {
        const diagnostic = readDiagnostic?.();
        return diagnostic ? Effect.annotateCurrentSpan({ ...diagnostic }) : Effect.void;
      }),
    );
  },
);

type CodexLifecycleItem =
  | EffectCodexSchema.V2ItemStartedNotification["item"]
  | EffectCodexSchema.V2ItemCompletedNotification["item"];

type CodexToolUserInputQuestion =
  | EffectCodexSchema.ServerRequest__ToolRequestUserInputQuestion
  | EffectCodexSchema.ToolRequestUserInputParams__ToolRequestUserInputQuestion;

const ApprovalDecisionPayload = Schema.Struct({
  decision: ProviderApprovalDecision,
});

// Account notifications also enter persisted canonical events. Decode instead
// of merely testing the schema so undeclared provider metadata cannot survive
// in either the public projection or its retained rawPayload envelope.
const decodeAccountUpdated = Schema.decodeUnknownOption(
  EffectCodexSchema.V2AccountUpdatedNotification,
);
const decodeAccountRateLimitsUpdated = Schema.decodeUnknownOption(
  EffectCodexSchema.V2AccountRateLimitsUpdatedNotification,
);

function readPayload<A>(
  schema: Schema.Schema<A>,
  payload: ProviderEvent["payload"],
): A | undefined {
  const isPayload = Schema.is(schema);
  return isPayload(payload) ? payload : undefined;
}

function trimText(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Reduce a verified Codex child rollout to the only fields allowed on the
 * public detail RPC: ordered user and assistant text.
 */
export function canonicalizeCodexSubagentDetail(
  snapshot: CodexThreadSnapshot,
): ProviderSubagentDetail {
  const publicMessages: ProviderSubagentPublicMessageInput[] = [];
  // The dedicated reader already discarded every private native variant.
  // Reconstruct metadata explicitly rather than forwarding an upstream object.
  if (snapshot.publicHistory !== undefined) {
    for (const message of snapshot.publicHistory) {
      const milliseconds = message.completedAtMs ?? message.startedAtMs;
      const timestamp =
        typeof milliseconds === "number" &&
        Number.isSafeInteger(milliseconds) &&
        milliseconds >= 0 &&
        milliseconds <= 253_402_300_799_999
          ? DateTime.formatIso(DateTime.makeUnsafe(milliseconds))
          : undefined;
      publicMessages.push({
        role: message.role,
        text: message.text,
        ...(timestamp !== undefined ? { timestamp } : {}),
        ...(message.phase !== undefined ? { phase: message.phase } : {}),
      });
    }
    return {
      ...canonicalizeProviderSubagentDetail(publicMessages, {
        historyIncomplete: snapshot.historyIncomplete === true,
        preservePrefix: true,
      }),
      ...(snapshot.publicActivities !== undefined
        ? canonicalizeProviderSubagentActivities(
            snapshot.publicActivities,
            snapshot.activityHistoryIncomplete === true,
          )
        : {}),
    };
  }
  for (const turn of snapshot.turns) {
    for (const item of turn.items) {
      if (item.type === "userMessage") {
        // Images, audio, skills, and mentions can carry URLs or local paths.
        // Only explicit text input enters the provider-neutral sanitizer.
        publicMessages.push({
          role: "user",
          text: item.content.flatMap((content) => (content.type === "text" ? [content.text] : [])),
        });
      } else if (item.type === "agentMessage") {
        publicMessages.push({
          role: "assistant",
          text: item.text,
          ...(item.phase === "commentary" ||
          item.phase === "partial_answer" ||
          item.phase === "final_answer"
            ? { phase: item.phase === "partial_answer" ? "commentary" : item.phase }
            : {}),
        });
      }
    }
  }
  return canonicalizeProviderSubagentDetail(publicMessages);
}

interface CodexTransportPolicyEntry {
  readonly responsesWebsockets: CodexTransportPolicy["responsesWebsockets"];
  readonly reason?: string;
  readonly observedAt?: string;
  readonly source?: string;
  readonly lastEventId?: string;
  readonly lastThreadId?: string;
  readonly lastTurnId?: string;
  readonly failureCount?: number;
}

interface CodexTransportPolicyFile {
  readonly version: 1;
  readonly instances: Record<string, CodexTransportPolicyEntry>;
}

function readRecordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readStringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readPayloadMessage(event: ProviderEvent): string | undefined {
  const payload = readRecordValue(event.payload);
  const error = readRecordValue(payload?.error);
  return (
    readStringValue(event.message) ??
    readStringValue(payload?.message) ??
    readStringValue(error?.message)
  );
}

function readPayloadAdditionalDetails(event: ProviderEvent): string | undefined {
  const payload = readRecordValue(event.payload);
  const error = readRecordValue(payload?.error);
  return (
    readStringValue(payload?.additionalDetails) ??
    readStringValue(error?.additionalDetails) ??
    readStringValue(error?.details)
  );
}

function containsNormalized(value: string | undefined, needle: string): boolean {
  return value?.toLowerCase().includes(needle.toLowerCase()) ?? false;
}

function isCodexResponsesWebsocketFallbackEvent(event: ProviderEvent): boolean {
  const message = readPayloadMessage(event);
  const additionalDetails = readPayloadAdditionalDetails(event);
  const combined = [message, additionalDetails].filter(Boolean).join("\n");

  // Match upstream Codex exactly: retry notifications such as
  // "Reconnecting... 5/5" are not the transport decision. Codex only switches a
  // session to HTTP after its fallback branch activates and emits the
  // WebSockets-to-HTTPS/HTTP warning. Cafe observes that official decision but
  // does not persist it by default because upstream keeps it session-scoped.
  return (
    containsNormalized(combined, "falling back from websockets to https transport") ||
    containsNormalized(combined, "falling back to http")
  );
}

function isCodexResponsesWebsocketStderrDiagnostic(event: ProviderEvent): boolean {
  if (event.method !== "process/stderr") {
    return false;
  }
  const message = event.message ?? readPayloadMessage(event);
  if (!message) {
    return false;
  }

  // Upstream Codex rust-v0.143.0 reports retry/fallback state through structured
  // StreamError and Warning events. The Responses WebSocket tracing line on
  // stderr is duplicate transport noise, especially after machine sleep/wake
  // DNS loss, so Cafe keeps the structured work-log facts and drops only this
  // raw diagnostic line.
  return (
    containsNormalized(message, "codex_api::endpoint::responses_websocket") &&
    containsNormalized(message, "failed to connect to websocket") &&
    containsNormalized(message, "/backend-api/codex/responses")
  );
}

function isCodexLowValueMetadataStderrWarning(event: ProviderEvent): boolean {
  if (event.method !== "process/stderr") {
    return false;
  }
  const message = event.message ?? readPayloadMessage(event);
  if (!message) {
    return false;
  }

  // Codex can emit one stderr line for every plugin/skill metadata issue while
  // scanning homes and plugin caches. These are retained in native provider logs
  // but are not useful thread activity, and bursts can dominate WebSocket traffic
  // on slow links.
  return (
    (containsNormalized(message, "codex_core_plugins::manifest") &&
      containsNormalized(message, "ignoring interface.defaultprompt")) ||
    (containsNormalized(message, "codex_core_skills::loader") &&
      (containsNormalized(message, "ignoring interface.icon_small") ||
        containsNormalized(message, "ignoring interface.icon_large")))
  );
}

function isCodexAuthInvalidatedEvent(event: ProviderEvent): boolean {
  const message = readPayloadMessage(event);
  const additionalDetails = readPayloadAdditionalDetails(event);
  const combined = [message, additionalDetails].filter(Boolean).join("\n");
  return (
    containsNormalized(combined, "token_revoked") ||
    containsNormalized(combined, "invalidated oauth token")
  );
}

function isCodexTransportPolicyPersistenceEnabled(environment: NodeJS.ProcessEnv): boolean {
  const value = environment[CODEX_TRANSPORT_POLICY_PERSISTENCE_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

function isCodexTurnTerminalEvent(event: ProviderEvent): boolean {
  return event.method === "turn/completed" || event.method === "turn/aborted";
}

function shouldAuditCodexBridgeEvent(event: ProviderEvent): boolean {
  return (
    isCodexTurnTerminalEvent(event) ||
    event.method === "thread/status/changed" ||
    event.method === "thread/goal/updated" ||
    event.method === "thread/goal/cleared" ||
    event.method === "account/rateLimits/updated" ||
    event.method === "item/completed"
  );
}

export function bridgeEventLogContext(
  event: ProviderEvent,
  extra?: {
    readonly runtimeEvents?: ReadonlyArray<ProviderRuntimeEvent>;
    readonly stage?: string;
    readonly cause?: unknown;
  },
): Record<string, unknown> {
  const unqualifiedErrorMetadata =
    redactCodexFailureDiagnosticPayload(event.method, event.payload) !== event.payload;
  return {
    provider: event.provider,
    providerInstanceId: event.providerInstanceId,
    threadId: event.threadId,
    turnId: event.turnId,
    itemId: event.itemId,
    eventId: event.id,
    method: event.method,
    ...(extra?.stage ? { stage: extra.stage } : {}),
    ...(extra?.runtimeEvents
      ? {
          canonicalEventCount: extra.runtimeEvents.length,
          canonicalEventTypes: extra.runtimeEvents.map((entry) => entry.type),
        }
      : {}),
    ...(extra?.cause
      ? { cause: unqualifiedErrorMetadata ? "Codex error diagnostic cause redacted." : extra.cause }
      : {}),
  };
}

function codexTransportPolicyKey(input: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly homePath?: string;
}): string {
  // The key intentionally avoids user prompts and thread content. It binds the
  // decision to the exact provider instance + Codex binary + CODEX_HOME so one
  // local Codex identity cannot silently change another identity's transport.
  return JSON.stringify({
    instanceId: input.instanceId,
    binaryPath: input.binaryPath,
    homePath: input.homePath ?? "",
  });
}

function parseCodexTransportPolicyFile(value: unknown): CodexTransportPolicyFile | undefined {
  const record = readRecordValue(value);
  const instancesRecord = readRecordValue(record?.instances);
  if (record?.version !== 1 || !instancesRecord) {
    return undefined;
  }

  const instances: Record<string, CodexTransportPolicyEntry> = {};
  for (const [key, rawEntry] of Object.entries(instancesRecord)) {
    const entry = readRecordValue(rawEntry);
    if (
      !entry ||
      (entry.responsesWebsockets !== "auto" && entry.responsesWebsockets !== "disabled")
    ) {
      continue;
    }
    const reason = readStringValue(entry.reason);
    const observedAt = readStringValue(entry.observedAt);
    const source = readStringValue(entry.source);
    const lastEventId = readStringValue(entry.lastEventId);
    const lastThreadId = readStringValue(entry.lastThreadId);
    const lastTurnId = readStringValue(entry.lastTurnId);
    const failureCount =
      typeof entry.failureCount === "number" && Number.isFinite(entry.failureCount)
        ? Math.max(0, Math.floor(entry.failureCount))
        : undefined;
    const parsedEntry = {
      responsesWebsockets: entry.responsesWebsockets,
      ...(reason ? { reason } : {}),
      ...(observedAt ? { observedAt } : {}),
      ...(source ? { source } : {}),
      ...(lastEventId ? { lastEventId } : {}),
      ...(lastThreadId ? { lastThreadId } : {}),
      ...(lastTurnId ? { lastTurnId } : {}),
      ...(failureCount !== undefined ? { failureCount } : {}),
    } satisfies CodexTransportPolicyEntry;
    instances[key] = parsedEntry;
  }
  return { version: 1, instances };
}

function toRuntimeTransportPolicy(
  entry: CodexTransportPolicyEntry | undefined,
): CodexTransportPolicy | undefined {
  if (entry?.responsesWebsockets !== "disabled") {
    return undefined;
  }
  return {
    responsesWebsockets: "disabled",
    ...(entry.reason ? { reason: entry.reason } : {}),
    ...(entry.observedAt ? { observedAt: entry.observedAt } : {}),
  };
}

const loadCodexTransportPolicy = Effect.fn("loadCodexTransportPolicy")(function* (
  filePath: string,
  key: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  if (!(yield* fileSystem.exists(filePath).pipe(Effect.orElseSucceed(() => false)))) {
    return undefined;
  }
  const loaded = yield* fileSystem.readFileString(filePath).pipe(
    Effect.flatMap((contents) =>
      Effect.try({
        try: () => parseCodexTransportPolicyFile(JSON.parse(contents)),
        catch: (cause) => new CodexTransportPolicyFileError({ cause }),
      }),
    ),
    Effect.catch((cause) =>
      Effect.logWarning("codex.transportPolicy.loadFailed", {
        filePath,
        detail: cause instanceof Error ? cause.message : String(cause),
      }).pipe(Effect.as(undefined)),
    ),
  );
  return loaded?.instances[key];
});

function persistCodexTransportPolicy(
  path: Path.Path,
  filePath: string,
  key: string,
  entry: CodexTransportPolicyEntry,
): void {
  const existing = (() => {
    try {
      return parseCodexTransportPolicyFile(JSON.parse(NodeFs.readFileSync(filePath, "utf8")));
    } catch {
      return undefined;
    }
  })();
  const next: CodexTransportPolicyFile = {
    version: 1,
    instances: {
      ...existing?.instances,
      [key]: entry,
    },
  };

  const targetDirectory = path.dirname(filePath);
  const tempFileId = Crypto.randomUUID();
  const tempPath = path.join(targetDirectory, `${path.basename(filePath)}.${tempFileId}.tmp`);

  try {
    NodeFs.mkdirSync(targetDirectory, { recursive: true });
    NodeFs.writeFileSync(tempPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    // This file is not a secret, but it influences process launch behavior.
    // Keep it user-private so other local users cannot force a transport mode.
    try {
      NodeFs.chmodSync(tempPath, 0o600);
    } catch {
      // Best-effort on filesystems that do not support POSIX modes.
    }
    NodeFs.renameSync(tempPath, filePath);
    try {
      NodeFs.chmodSync(filePath, 0o600);
    } catch {
      // Best-effort on filesystems that do not support POSIX modes.
    }
  } catch (error) {
    try {
      NodeFs.rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup failures; the original write failure is more useful.
    }
    throw error;
  }
}

function normalizeCodexTokenUsage(
  usage: EffectCodexSchema.V2ThreadTokenUsageUpdatedNotification["tokenUsage"],
  autoCompactTokenLimit: number | undefined,
  responseGenerationMs?: number,
): ThreadTokenUsageSnapshot | undefined {
  const totalProcessedTokens = usage.total.totalTokens;
  const usedTokens = usage.last.totalTokens;
  if (usedTokens === undefined || usedTokens <= 0) {
    return undefined;
  }

  const maxTokens = usage.modelContextWindow ?? undefined;
  const inputTokens = usage.last.inputTokens;
  const cachedInputTokens = usage.last.cachedInputTokens;
  const cacheWriteInputTokens = usage.last.cacheWriteInputTokens;
  const totalCacheWriteInputTokens = usage.total.cacheWriteInputTokens;
  const outputTokens = usage.last.outputTokens;
  const reasoningOutputTokens = usage.last.reasoningOutputTokens;
  const totalOutputTokens = usage.total.outputTokens;
  // `usage.last` is exactly the response the runtime timed (see
  // codexResponseGeneration.ts); revalidate rather than trust the pairing.
  const responseGeneration = makeResponseGenerationSample(outputTokens, responseGenerationMs);

  return {
    usedTokens,
    ...(totalProcessedTokens !== undefined && totalProcessedTokens > usedTokens
      ? { totalProcessedTokens }
      : {}),
    ...(totalOutputTokens !== undefined ? { totalOutputTokens } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {}),
    ...(totalCacheWriteInputTokens !== undefined ? { totalCacheWriteInputTokens } : {}),
    ...(usage.total.inputTokens !== undefined ? { totalInputTokens: usage.total.inputTokens } : {}),
    ...(usage.total.cachedInputTokens !== undefined
      ? { totalCachedInputTokens: usage.total.cachedInputTokens }
      : {}),
    ...(usage.total.reasoningOutputTokens !== undefined
      ? { totalReasoningOutputTokens: usage.total.reasoningOutputTokens }
      : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    ...(usedTokens !== undefined ? { lastUsedTokens: usedTokens } : {}),
    ...(inputTokens !== undefined ? { lastInputTokens: inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { lastCachedInputTokens: cachedInputTokens } : {}),
    ...(cacheWriteInputTokens !== undefined
      ? { lastCacheWriteInputTokens: cacheWriteInputTokens }
      : {}),
    ...(outputTokens !== undefined ? { lastOutputTokens: outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined
      ? { lastReasoningOutputTokens: reasoningOutputTokens }
      : {}),
    compactsAutomatically: true,
    ...(autoCompactTokenLimit !== undefined ? { autoCompactTokenLimit } : {}),
    ...(responseGeneration ? { responseGeneration } : {}),
  };
}

function toTurnStatus(
  value: EffectCodexSchema.V2TurnCompletedNotification["turn"]["status"] | "cancelled",
): "completed" | "failed" | "cancelled" | "interrupted" {
  switch (value) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return value;
    default:
      return "completed";
  }
}

function normalizeItemType(raw: string | undefined | null): string {
  const type = trimText(raw);
  if (!type) return "item";
  return type
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._/-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function toCanonicalItemType(raw: string | undefined | null): CanonicalItemType {
  const type = normalizeItemType(raw);
  if (type.includes("user")) return "user_message";
  if (type.includes("agent message") || type.includes("assistant")) return "assistant_message";
  if (type.includes("reasoning") || type.includes("thought")) return "reasoning";
  if (type.includes("plan") || type.includes("todo")) return "plan";
  if (type.includes("command")) return "command_execution";
  if (type.includes("file change") || type.includes("patch") || type.includes("edit"))
    return "file_change";
  if (type.includes("mcp")) return "mcp_tool_call";
  if (type.includes("dynamic tool")) return "dynamic_tool_call";
  if (type.includes("collab") || type.includes("sub agent activity"))
    return "collab_agent_tool_call";
  if (type.includes("web search")) return "web_search";
  if (type.includes("image generation")) return "image_generation";
  if (type.includes("image")) return "image_view";
  if (type === "entered review mode" || type === "review entered") return "review_entered";
  if (type === "exited review mode" || type === "review exited") return "review_exited";
  if (type.includes("compact")) return "context_compaction";
  if (type.includes("error")) return "error";
  return "unknown";
}

function boundedSingleLine(value: string | undefined | null, maxChars: number): string | undefined {
  // Provider-owned strings are untrusted. Bound regex/normalization work before
  // applying Unicode classes so a malformed multi-megabyte label cannot pin the
  // provider event fiber. The final visible bound remains considerably smaller.
  const normalized = value
    ?.slice(0, Math.max(1_024, maxChars * 4))
    ?.replace(/[\p{Cc}\p{Bidi_Control}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) {
    return undefined;
  }
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars - 3)}...` : normalized;
}

function codexSubagentPathLabel(path: string | undefined): string | undefined {
  const pathSegments = path
    ?.split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== "root");
  const leaf = pathSegments?.at(-1);
  if (!leaf) {
    return undefined;
  }
  const normalized = boundedSingleLine(
    leaf.replace(/^@+/u, "").replace(/[_-]+/gu, " "),
    CODEX_SUBAGENT_LABEL_MAX_CHARS,
  )?.toLocaleLowerCase();
  return normalized
    ? `${normalized.charAt(0).toLocaleUpperCase()}${normalized.slice(1)}`
    : undefined;
}

function codexSubagentDisplayLabel(input: {
  readonly path?: string | undefined;
  readonly name?: string | undefined | null;
  readonly nickname?: string | undefined | null;
  readonly role?: string | undefined | null;
}): string | undefined {
  // A provider-authored thread title is more specific than its stable task
  // address. Paths remain useful when a fresh child has not received a title,
  // but must not hide a later native rename behind its original task slug.
  const nativeTitle = boundedSingleLine(
    input.name?.replace(/^@+/u, ""),
    CODEX_SUBAGENT_LABEL_MAX_CHARS,
  );
  if (nativeTitle) return nativeTitle;
  const pathLabel = codexSubagentPathLabel(input.path);
  if (pathLabel) {
    return pathLabel;
  }
  for (const candidate of [input.nickname, input.role]) {
    const label = boundedSingleLine(candidate?.replace(/^@+/u, ""), CODEX_SUBAGENT_LABEL_MAX_CHARS);
    if (label) {
      return label;
    }
  }
  return undefined;
}

function isoFromUnixTimestamp(
  value: unknown,
  unit: "milliseconds" | "seconds",
): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  const milliseconds = unit === "seconds" ? value * 1_000 : value;
  const date = DateTime.make(milliseconds);
  return Option.isNone(date) ? undefined : DateTime.formatIso(date.value);
}

function runtimeSubagentStatus(
  status: string | undefined,
): RuntimeSubagentPresentation["status"] | undefined {
  switch (status) {
    case "pendingInit":
      return "waiting";
    case "running":
    case "active":
    case "inProgress":
      return "active";
    case "completed":
    case "idle":
    case "notLoaded":
      return "completed";
    case "errored":
    case "failed":
    case "systemError":
      return "failed";
    case "interrupted":
    case "shutdown":
    case "notFound":
    case "stopped":
      return "stopped";
    default:
      return undefined;
  }
}

function taskCompletionStatus(
  status: RuntimeSubagentPresentation["status"] | undefined,
): "completed" | "failed" | "stopped" {
  return status === "failed" ? "failed" : status === "stopped" ? "stopped" : "completed";
}

/**
 * Canonicalize a provider-authored child identity exactly once before either
 * comparing it or placing it on the runtime contract. Performing the same
 * hostile-control/whitespace normalization on both sides is important for
 * reverse-root activity: otherwise an alias such as `" root-id\t"` could pass
 * a raw distinctness check and later collapse back onto the primary thread.
 */
function normalizeCodexSubagentThreadId(value: string | undefined): string | undefined {
  const normalized = value
    ?.replace(/[\p{Cc}\p{Bidi_Control}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) {
    return undefined;
  }
  // Provider thread ids are UUID-like in Codex today. Hash an unexpectedly
  // large value instead of truncating it, which would let two hostile ids with
  // the same prefix collide into one UI row.
  return normalized.length <= CODEX_SUBAGENT_THREAD_ID_MAX_CHARS
    ? normalized
    : `codex-subagent-${hashTextSha256(normalized)}`;
}

function makeSubagentPresentation(input: {
  readonly threadId: string;
  readonly path?: string | undefined;
  readonly name?: string | undefined | null;
  readonly nickname?: string | undefined | null;
  readonly role?: string | undefined | null;
  readonly objective?: string | undefined | null;
  readonly status?: RuntimeSubagentPresentation["status"] | undefined;
  readonly startedAt?: string | undefined;
  readonly nativeRetry?: ProviderNativeRetryProgress | undefined;
}): RuntimeSubagentPresentation | undefined {
  const threadId = normalizeCodexSubagentThreadId(input.threadId);
  if (!threadId) {
    return undefined;
  }
  const path = boundedSingleLine(input.path, CODEX_SUBAGENT_PATH_MAX_CHARS);
  const role = boundedSingleLine(input.role, CODEX_SUBAGENT_ROLE_MAX_CHARS);
  const objective = boundedSingleLine(input.objective, CODEX_SUBAGENT_OBJECTIVE_MAX_CHARS);
  const label = codexSubagentDisplayLabel({
    path,
    name: input.name,
    nickname: input.nickname,
    role,
  });
  return {
    threadId,
    ...(label ? { label } : {}),
    ...(path ? { path } : {}),
    ...(role ? { role } : {}),
    ...(objective ? { objective } : {}),
    ...(input.status ? { status: input.status } : {}),
    ...(input.startedAt ? { startedAt: input.startedAt } : {}),
    ...(input.nativeRetry ? { nativeRetry: input.nativeRetry } : {}),
  };
}

function safePluginScriptPath(value: string | undefined | null): string | undefined {
  const candidate = boundedSingleLine(value, CODEX_PLUGIN_ATTRIBUTION_MAX_CHARS);
  if (!candidate) {
    return undefined;
  }

  // Codex 0.146 documents `scriptPath` as a trusted, plugin-relative path.
  // Validate that invariant again at Cafe's display boundary so a malformed or
  // future provider cannot make an absolute or parent-traversing path look like
  // first-party plugin attribution in the work log.
  const normalized = candidate.replaceAll("\\", "/");
  if (
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.split("/").some((segment) => segment === "..")
  ) {
    return undefined;
  }
  return normalized;
}

function pluginCommandAttribution(item: CodexLifecycleItem): string | undefined {
  if (item.type !== "commandExecution") {
    return undefined;
  }

  const pluginId = boundedSingleLine(item.pluginId, CODEX_PLUGIN_ATTRIBUTION_MAX_CHARS);
  if (!pluginId) {
    return undefined;
  }
  const scriptPath = safePluginScriptPath(item.scriptPath);
  return scriptPath ? `${pluginId} (${scriptPath})` : pluginId;
}

const webActionTitles = {
  search: "Web search",
  openPage: "Open web page",
  findInPage: "Find in page",
  browse: "Web browsing",
};

function itemTitle(itemType: CanonicalItemType, item: CodexLifecycleItem): string | undefined {
  switch (itemType) {
    case "assistant_message":
      return "Assistant message";
    case "user_message":
      return "User message";
    case "reasoning":
      return "Reasoning";
    case "plan":
      return "Plan";
    case "command_execution":
      return pluginCommandAttribution(item) ? "Ran plugin command" : "Ran command";
    case "file_change":
      return "File change";
    case "mcp_tool_call":
      return "MCP tool call";
    case "dynamic_tool_call":
      return "Tool call";
    case "collab_agent_tool_call":
      return "Subagent task";
    case "image_view":
      return "Image view";
    case "image_generation":
      return "Image generation";
    case "context_compaction":
      return "Context compaction";
    case "review_entered":
      return "Native review started";
    case "review_exited":
      return "Native review findings";
    case "error":
      return "Error";
    default:
      return undefined;
  }
}

function itemDetail(item: CodexLifecycleItem): string | undefined {
  if (item.type === "enteredReviewMode" || item.type === "exitedReviewMode") {
    // Native review findings are public assistant output, not a turn terminal
    // signal. Bound retained text without trimming meaningful Markdown spacing.
    return item.review.trim().length > 0 ? item.review.slice(0, 131_072) : undefined;
  }
  if (item.type === "agentMessage") {
    // App-server's item/completed text is the accumulated assistant source,
    // not a work-log label (https://learn.chatgpt.com/docs/app-server#items).
    // Ingestion verifies its exact UTF-16 prefix against streamed deltas before
    // using it to repair an incomplete projection. Trimming here changes that
    // commitment and can strand a valid streamed prefix such as " The". Even
    // removing one trailing newline makes a fully streamed completion shorter
    // than its commitment and prevents it from repairing a lagging projection.
    // Keep source whitespace; only an entirely blank item is non-renderable.
    return trimText(item.text) === undefined ? undefined : item.text;
  }

  if (item.type === "subAgentActivity") {
    const action =
      item.kind === "started"
        ? "Started"
        : item.kind === "interacted"
          ? "Interacted with"
          : item.kind === "completed"
            ? "Completed"
            : "Interrupted";
    const agentPath = trimText(item.agentPath);
    return agentPath ? `${action} ${agentPath}` : action;
  }

  if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
    if (item.type === "mcpToolCall" && item.server === "cua_repl" && item.tool === "js")
      return computerUseCaption(readRecordValue(item.arguments)?.title);
    const namespace = item.type === "mcpToolCall" ? item.server : item.namespace;
    const toolName = boundedSingleLine(
      [namespace, item.tool]
        .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
        .join("."),
      CODEX_TOOL_NAME_MAX_CHARS,
    );
    const argumentsPreview = summarizeToolArguments(item.arguments);
    if (toolName && argumentsPreview) {
      return `${toolName}: ${argumentsPreview}`;
    }
    return toolName || argumentsPreview;
  }

  const candidates = [
    "command" in item ? item.command : undefined,
    "title" in item ? item.title : undefined,
    "summary" in item ? item.summary : undefined,
    "text" in item ? item.text : undefined,
    "path" in item ? item.path : undefined,
    "prompt" in item ? item.prompt : undefined,
    "revisedPrompt" in item ? item.revisedPrompt : undefined,
    "savedPath" in item ? item.savedPath : undefined,
  ];
  for (const candidate of candidates) {
    const trimmed = typeof candidate === "string" ? trimText(candidate) : undefined;
    if (!trimmed) continue;
    const attribution = pluginCommandAttribution(item);
    return attribution ? `${trimmed}\nPlugin: ${attribution}` : trimmed;
  }
  const attribution = pluginCommandAttribution(item);
  return attribution ? `Plugin: ${attribution}` : undefined;
}

type CodexHookRun =
  | EffectCodexSchema.V2HookStartedNotification["run"]
  | EffectCodexSchema.V2HookCompletedNotification["run"];

function codexHookName(run: CodexHookRun): string {
  return `${run.handlerType} hook`;
}

function codexHookOutput(run: CodexHookRun): string | undefined {
  // Hook output can contain arbitrary command output. Match the TUI's visible
  // lifecycle without allowing one noisy hook to inflate Cafe's durable work
  // log or renderer projection indefinitely.
  const output = [
    trimText(run.statusMessage),
    ...run.entries.map((entry) => {
      const text = trimText(entry.text);
      return text ? `${entry.kind}: ${text}` : undefined;
    }),
  ]
    .filter((entry): entry is string => entry !== undefined)
    .join("\n");
  if (!output) {
    return undefined;
  }
  return output.length > CODEX_HOOK_OUTPUT_PREVIEW_CHARS
    ? `${output.slice(0, CODEX_HOOK_OUTPUT_PREVIEW_CHARS - 3)}...`
    : output;
}

function codexHookOutcome(
  status: EffectCodexSchema.V2HookCompletedNotification["run"]["status"],
): "success" | "error" | "cancelled" {
  switch (status) {
    case "completed":
      return "success";
    case "failed":
    case "blocked":
      return "error";
    case "running":
    case "stopped":
      return "cancelled";
  }
}

function codexApprovalReviewTaskId(reviewId: string): RuntimeTaskId {
  return RuntimeTaskId.make(`codex-auto-approval-review:${reviewId}`);
}

function codexApprovalReviewCompletionStatus(
  status: EffectCodexSchema.V2ItemGuardianApprovalReviewCompletedNotification["review"]["status"],
): "completed" | "failed" | "stopped" {
  switch (status) {
    case "approved":
      return "completed";
    case "denied":
    case "timedOut":
      return "failed";
    case "aborted":
    case "inProgress":
      return "stopped";
  }
}

function codexApprovalReviewSummary(
  review: EffectCodexSchema.V2ItemGuardianApprovalReviewCompletedNotification["review"],
): string {
  const rationale = trimText(review.rationale);
  if (rationale) {
    return rationale;
  }
  const status = review.status.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return `Automatic approval review ${status}`;
}

function toRequestTypeFromMethod(method: string): CanonicalRequestType {
  switch (method) {
    case "item/commandExecution/requestApproval":
      return "command_execution_approval";
    case "item/fileRead/requestApproval":
      return "file_read_approval";
    case "item/fileChange/requestApproval":
      return "file_change_approval";
    case "applyPatchApproval":
      return "apply_patch_approval";
    case "execCommandApproval":
      return "exec_command_approval";
    case "item/tool/requestUserInput":
      return "tool_user_input";
    case "item/tool/call":
      return "dynamic_tool_call";
    case "account/chatgptAuthTokens/refresh":
      return "auth_tokens_refresh";
    default:
      return "unknown";
  }
}

function toRequestTypeFromKind(kind: ProviderRequestKind | undefined): CanonicalRequestType {
  switch (kind) {
    case "command":
      return "command_execution_approval";
    case "terminal-input":
      return "terminal_input_approval";
    case "file-read":
      return "file_read_approval";
    case "file-change":
      return "file_change_approval";
    default:
      return "unknown";
  }
}

function toCanonicalUserInputAnswers(
  answers: EffectCodexSchema.ToolRequestUserInputResponse["answers"],
): ProviderUserInputAnswers {
  return Object.fromEntries(
    Object.entries(answers).map(([questionId, value]) => {
      const normalizedAnswers = value.answers.length === 1 ? value.answers[0]! : [...value.answers];
      return [questionId, normalizedAnswers] as const;
    }),
  );
}

function toUserInputQuestions(questions: ReadonlyArray<CodexToolUserInputQuestion>) {
  const parsedQuestions = questions
    .map((question) => {
      const options =
        question.options
          ?.map((option) => {
            const label = trimText(option.label);
            const description = trimText(option.description);
            if (!label || !description) {
              return undefined;
            }
            return { label, description };
          })
          .filter((option) => option !== undefined) ?? [];

      const id = trimText(question.id);
      const header = trimText(question.header);
      const prompt = trimText(question.question);
      if (!id || !header || !prompt || options.length === 0) {
        return undefined;
      }
      return {
        id,
        header,
        question: prompt,
        options,
        multiSelect: false,
      };
    })
    .filter((question) => question !== undefined);

  return parsedQuestions.length > 0 ? parsedQuestions : undefined;
}

function toThreadState(
  status: EffectCodexSchema.V2ThreadStatusChangedNotification["status"],
): "active" | "idle" | "archived" | "closed" | "compacted" | "error" {
  switch (status.type) {
    case "idle":
      return "idle";
    case "systemError":
      return "error";
    default:
      return "active";
  }
}

function contentStreamKindFromMethod(
  method: string,
):
  | "assistant_text"
  | "reasoning_text"
  | "reasoning_summary_text"
  | "plan_text"
  | "command_output"
  | "file_change_output" {
  switch (method) {
    case "item/agentMessage/delta":
      return "assistant_text";
    case "item/reasoning/textDelta":
      return "reasoning_text";
    case "item/reasoning/summaryTextDelta":
      return "reasoning_summary_text";
    case "item/commandExecution/outputDelta":
      return "command_output";
    case "item/fileChange/outputDelta":
      return "file_change_output";
    default:
      return "assistant_text";
  }
}

function asRuntimeItemId(itemId: ProviderEvent["itemId"] & string): RuntimeItemId {
  return RuntimeItemId.make(itemId);
}

function asRuntimeRequestId(requestId: string): RuntimeRequestId {
  return RuntimeRequestId.make(requestId);
}

function eventRawSource(event: ProviderEvent): NonNullable<ProviderRuntimeEvent["raw"]>["source"] {
  return event.kind === "request" ? "codex.app-server.request" : "codex.app-server.notification";
}

function hashTextSha256(text: string): string {
  return Crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function makeCodexAuthRecoveryTaskId(
  providerThreadId: string,
  providerTurnId: string,
): RuntimeTaskId {
  // Provider thread/turn ids are opaque cursors and can encode account- or
  // implementation-specific identity. JSON's length-delimited string encoding
  // makes this tuple unambiguous even when either native id contains a control
  // or delimiter character. Domain separation prevents the digest from being
  // reusable as the hash of the same tuple in another Cafe subsystem.
  const nativeIdentity = JSON.stringify([providerThreadId, providerTurnId]);
  const digest = hashTextSha256(
    `${CODEX_AUTH_RECOVERY_TASK_ID_HASH_DOMAIN}\u0000${nativeIdentity}`,
  );
  return RuntimeTaskId.make(`${CODEX_AUTH_RECOVERY_TASK_ID_HASH_PREFIX}${digest}`);
}

function summarizeCodexTurnDiffPayload(payload: {
  readonly threadId?: unknown;
  readonly turnId?: unknown;
  readonly diff: string;
}): Record<string, unknown> {
  const diff = payload.diff;
  return {
    ...(typeof payload.threadId === "string" ? { threadId: payload.threadId } : {}),
    ...(typeof payload.turnId === "string" ? { turnId: payload.turnId } : {}),
    diffPreview: diff.slice(0, CODEX_TURN_DIFF_PREVIEW_CHARS),
    diffCharLength: diff.length,
    diffSha256: hashTextSha256(diff),
    diffTruncated: diff.length > CODEX_TURN_DIFF_PREVIEW_CHARS,
  };
}

function summarizeCodexThreadSettingsPayload(
  payload: EffectCodexSchema.V2ThreadSettingsUpdatedNotification,
): {
  readonly threadId: string;
  readonly threadSettings: Record<string, unknown>;
} {
  const settings = payload.threadSettings;
  const collaborationSettings = settings.collaborationMode.settings;
  const sandboxPolicy = settings.sandboxPolicy;
  const sandboxNetworkAccess =
    "networkAccess" in sandboxPolicy ? sandboxPolicy.networkAccess : undefined;

  return {
    threadId: payload.threadId,
    threadSettings: {
      model: settings.model,
      modelProvider: settings.modelProvider,
      effort: settings.effort ?? null,
      serviceTier: settings.serviceTier ?? null,
      personality: settings.personality ?? null,
      summary: settings.summary ?? null,
      approvalPolicy: settings.approvalPolicy,
      approvalsReviewer: settings.approvalsReviewer,
      activePermissionProfile: settings.activePermissionProfile ?? null,
      sandboxPolicy: {
        type: sandboxPolicy.type,
        ...(sandboxNetworkAccess !== undefined ? { networkAccess: sandboxNetworkAccess } : {}),
      },
      collaborationMode: {
        mode: settings.collaborationMode.mode,
        settings: {
          model: collaborationSettings.model,
          reasoningEffort: collaborationSettings.reasoning_effort ?? null,
        },
      },
    },
  };
}

function replaceSensitiveNativeEventPayload(
  event: ProviderEvent,
  payload: Record<string, unknown>,
): ProviderEvent {
  // Rebuild from identity/correlation metadata instead of spreading the raw
  // event. A malformed future notification must not smuggle sensitive content
  // through optional message or text-delta fields after payload redaction.
  return {
    id: event.id,
    kind: event.kind,
    provider: event.provider,
    ...(event.providerInstanceId ? { providerInstanceId: event.providerInstanceId } : {}),
    threadId: event.threadId,
    createdAt: event.createdAt,
    ...(event.subagentRuntimeId ? { subagentRuntimeId: event.subagentRuntimeId } : {}),
    method: event.method,
    ...(event.turnId ? { turnId: event.turnId } : {}),
    ...(event.itemId ? { itemId: event.itemId } : {}),
    ...(event.requestId ? { requestId: event.requestId } : {}),
    ...(event.requestKind ? { requestKind: event.requestKind } : {}),
    payload,
  };
}

function summarizeCodexApprovalReviewPayload(payload: unknown): Record<string, unknown> {
  const record = readRecordValue(payload);
  const action = readRecordValue(record?.action);
  const review = readRecordValue(record?.review);
  const stdin = action?.stdin;

  // Codex 0.150 adds `writeStdin` review actions whose payload contains literal
  // terminal input and cwd. Commands, paths, rationales, and terminal input are
  // provider/user content, so retain only bounded lifecycle metadata in Cafe's
  // native and canonical raw diagnostics.
  return {
    redacted: true,
    reason: "approval-review-provider-content",
    actionType: readStringValue(action?.type) ?? "unknown",
    reviewStatus: readStringValue(review?.status) ?? "unknown",
    ...(typeof record?.decisionSource === "string"
      ? { decisionSource: record.decisionSource }
      : {}),
    ...(typeof record?.startedAtMs === "number" ? { startedAtMs: record.startedAtMs } : {}),
    ...(typeof record?.completedAtMs === "number" ? { completedAtMs: record.completedAtMs } : {}),
    terminalInputPresent: typeof stdin === "string" && stdin.length > 0,
  };
}

function summarizeCodexTerminalInputApprovalPayload(payload: unknown): Record<string, unknown> {
  const record = readRecordValue(payload);
  return {
    redacted: true,
    reason: "terminal-input-approval-provider-content",
    kind: "writeStdin",
    approvalIdPresent: typeof record?.approvalId === "string" && record.approvalId.length > 0,
    commandContextPresent: typeof record?.command === "string" && record.command.length > 0,
    cwdPresent: typeof record?.cwd === "string" && record.cwd.length > 0,
    reasonPresent: typeof record?.reason === "string" && record.reason.length > 0,
  };
}

function summarizeCodexRealtimePayload(payload: unknown): Record<string, unknown> {
  const record = readRecordValue(payload);
  const item = readRecordValue(record?.item);
  const delta = record?.delta;
  return {
    redacted: true,
    reason: "experimental-realtime-provider-content",
    ...(typeof item?.type === "string" ? { itemType: item.type } : {}),
    ...(typeof delta === "string" ? { deltaChars: delta.length } : {}),
    audioPresent: record?.audio !== undefined,
  };
}

function summarizeCodexAuthRecoveryPayload(
  phase: "started" | "completed",
): Record<string, unknown> {
  // Upstream's notification also contains a provider identifier and a
  // provider-authored message. Neither value is required to reconcile Cafe's
  // progress row, and both can reveal account/provider configuration. Retain
  // only the finite lifecycle phase in native logs and canonical raw payloads.
  return {
    redacted: true,
    reason: "model-provider-auth-recovery-content",
    phase,
  };
}

function codexAuthRecoveryRuntimeEventBase(
  event: ProviderEvent,
  canonicalThreadId: ThreadId,
  diagnostic: Record<string, unknown>,
): Omit<ProviderRuntimeEvent, "type" | "payload"> {
  const { providerRefs: _providerRefs, ...base } = runtimeEventBase(event, canonicalThreadId, {
    rawPayload: diagnostic,
    // Auth-recovery lifecycle is intentionally content-free. The separately
    // mapped owning turn/error captures its own diagnostic, never this helper.
    skipDiagnostic: true,
  });
  // Provider refs are optional diagnostics. The owning canonical turn remains
  // on the event for correct task projection, but duplicating the opaque native
  // cursor under providerRefs would defeat auth recovery's redaction boundary.
  return base;
}

function readCodexAuthRecoveryTerminal(input: ProviderEvent):
  | {
      readonly taskId: RuntimeTaskId;
      readonly status: "failed" | "stopped";
      readonly reason: "turn-error" | "turn-terminal";
    }
  | undefined {
  if (input.method === "turn/completed" || input.method === "codex.subagent/turnCompleted") {
    const payload = readPayload(EffectCodexSchema.V2TurnCompletedNotification, input.payload);
    if (!payload) {
      return undefined;
    }
    return {
      taskId: makeCodexAuthRecoveryTaskId(payload.threadId, payload.turn.id),
      status: payload.turn.status === "failed" ? "failed" : "stopped",
      reason: "turn-terminal",
    };
  }

  if (input.method === "error" || input.method === "codex.subagent/error") {
    const payload = readPayload(EffectCodexSchema.V2ErrorNotification, input.payload);
    if (!payload || payload.willRetry) {
      return undefined;
    }
    return {
      taskId: makeCodexAuthRecoveryTaskId(payload.threadId, payload.turnId),
      status: "failed",
      reason: "turn-error",
    };
  }

  return undefined;
}

type CodexAuthRecoveryTerminalReason =
  | "turn-error"
  | "turn-terminal"
  | "session-exit"
  | "tracking-capacity";

function makeCodexAuthRecoveryTerminalEvent(input: {
  readonly event: ProviderEvent;
  readonly canonicalThreadId: ThreadId;
  readonly taskId: RuntimeTaskId;
  readonly ownerTurnId: TurnId | null;
  readonly status: "failed" | "stopped";
  readonly reason: CodexAuthRecoveryTerminalReason;
}): ProviderRuntimeEvent {
  const diagnostic = {
    redacted: true,
    reason: "model-provider-auth-recovery-terminalized",
    terminal: input.reason,
    status: input.status,
  };
  // This is a second canonical event derived from a provider or adapter
  // terminal edge. Give it an independent, bounded id so durable event-id
  // deduplication cannot discard either the owning terminal or task terminal.
  const eventId = EventId.make(
    `codex-auth-recovery-terminal:${hashTextSha256(
      JSON.stringify([String(input.event.id), String(input.taskId), input.reason]),
    ).slice(0, 32)}`,
  );
  const summary = (() => {
    switch (input.reason) {
      case "turn-error":
        return "Codex credential recovery stopped when its owning turn failed.";
      case "turn-terminal":
        return "Codex credential recovery stopped with its owning turn.";
      case "session-exit":
        return "Codex credential recovery stopped when the provider session ended.";
      case "tracking-capacity":
        return "Codex credential recovery was stopped to keep provider task tracking bounded.";
    }
  })();
  const { turnId: _currentEventTurnId, ...base } = codexAuthRecoveryRuntimeEventBase(
    input.event,
    input.canonicalThreadId,
    diagnostic,
  );
  return {
    ...base,
    // Session-exit and capacity edges can be associated with no turn or with a
    // different child turn than the task being retired. Preserve the original
    // canonical owner so Work Log projection can pair start and terminal rows.
    ...(input.ownerTurnId ? { turnId: input.ownerTurnId } : {}),
    eventId,
    type: "task.completed",
    payload: {
      taskId: input.taskId,
      status: input.status,
      summary,
    },
  };
}

function reconcileCodexAuthRecoveryLifecycle(
  event: ProviderEvent,
  canonicalThreadId: ThreadId,
  activeTasksById: Map<string, TurnId | null>,
): ReadonlyArray<ProviderRuntimeEvent> {
  if (
    event.method === "modelProvider/authRecoveryStarted" ||
    event.method === "modelProvider/authRecoveryCompleted"
  ) {
    const payload = readPayload(EffectCodexSchema.V2AuthRecoveryNotification, event.payload);
    if (!payload) {
      return [];
    }
    const taskId = makeCodexAuthRecoveryTaskId(payload.threadId, payload.turnId);
    if (event.method === "modelProvider/authRecoveryStarted") {
      const taskKey = String(taskId);
      // Replayed starts do not move or reassign an existing task. Its first
      // canonical owner is the one that rendered task.started and therefore
      // must also own any later synthesized terminal.
      if (!activeTasksById.has(taskKey)) {
        activeTasksById.set(taskKey, event.turnId ?? null);
      }
      if (activeTasksById.size > CODEX_ACTIVE_AUTH_RECOVERY_TASK_LIMIT) {
        const oldest = activeTasksById.entries().next().value;
        if (oldest !== undefined) {
          const [oldestTaskId, oldestOwnerTurnId] = oldest;
          activeTasksById.delete(oldestTaskId);
          return [
            makeCodexAuthRecoveryTerminalEvent({
              event,
              canonicalThreadId,
              taskId: RuntimeTaskId.make(oldestTaskId),
              ownerTurnId: oldestOwnerTurnId,
              status: "stopped",
              reason: "tracking-capacity",
            }),
          ];
        }
      }
    } else {
      activeTasksById.delete(String(taskId));
    }
    return [];
  }

  if (event.method === "session/exited" || event.method === "session/closed") {
    const terminals = Array.from(activeTasksById, ([taskId, ownerTurnId]) =>
      makeCodexAuthRecoveryTerminalEvent({
        event,
        canonicalThreadId,
        taskId: RuntimeTaskId.make(taskId),
        ownerTurnId,
        status: "stopped",
        reason: "session-exit",
      }),
    );
    activeTasksById.clear();
    return terminals;
  }

  const terminal = readCodexAuthRecoveryTerminal(event);
  if (!terminal) {
    return [];
  }
  const taskKey = String(terminal.taskId);
  if (!activeTasksById.has(taskKey)) {
    return [];
  }
  const ownerTurnId = activeTasksById.get(taskKey) ?? null;
  activeTasksById.delete(taskKey);

  return [
    makeCodexAuthRecoveryTerminalEvent({
      event,
      canonicalThreadId,
      taskId: terminal.taskId,
      ownerTurnId,
      status: terminal.status,
      reason: terminal.reason,
    }),
  ];
}

export function redactArchivedToolEvent(event: ProviderEvent): ProviderEvent {
  const publicEvent = redactVisualizationReceiptProofs(event);
  const payload = redactCodexDesktopToolPayload(publicEvent.payload);
  if (payload === publicEvent.payload) return publicEvent;
  const { message: _message, textDelta: _textDelta, ...safe } = publicEvent;
  return { ...safe, payload };
}

function projectCodexThreadTurns(
  turns: CodexThreadSnapshot["turns"],
): ReadonlyArray<ProviderThreadTurnSnapshot> {
  return turns.map((turn) => {
    // This is the public history copy, not the native snapshot used to decode,
    // resume or fork. A file-only image deliberately loses its private native
    // reference without manufacturing an inline result or filesystem right.
    const projected = redactCodexDesktopToolPayload(
      redactVisualizationReceiptProofs(redactCodexImageGenerationMetadata(turn.items)),
    );
    return {
      id: turn.id,
      items: Array.isArray(projected) ? projected : [],
    };
  });
}

function sanitizeNativeProviderEventForLog(event: ProviderEvent): ProviderEvent {
  if (event.method === "item/mcpToolCall/progress") {
    // An MCP server controls its own status text. The native log only needs
    // the lifecycle edge, never the server's arbitrary status message.
    return replaceSensitiveNativeEventPayload(event, { progress: true });
  }
  const errorDiagnosticCopy = redactCodexFailureDiagnosticPayload(event.method, event.payload);
  if (errorDiagnosticCopy !== event.payload)
    return replaceSensitiveNativeEventPayload(
      event,
      readRecordValue(errorDiagnosticCopy) ?? {
        redacted: true,
        reason: "invalid-codex-error-diagnostic",
      },
    );
  if (event.method.startsWith("cafecode/interaction/")) {
    return replaceSensitiveNativeEventPayload(event, {
      lifecycle: event.method.endsWith("/request") ? "requested" : "resolved",
    });
  }
  if (
    event.method === "modelProvider/authRecoveryStarted" ||
    event.method === "modelProvider/authRecoveryCompleted"
  ) {
    return replaceSensitiveNativeEventPayload(
      event,
      summarizeCodexAuthRecoveryPayload(
        event.method === "modelProvider/authRecoveryStarted" ? "started" : "completed",
      ),
    );
  }

  if (event.method.startsWith("codex.subagent/")) {
    const payload = readRecordValue(event.payload);
    const thread = readRecordValue(payload?.thread);
    const turn = readRecordValue(payload?.turn);
    const item = readRecordValue(payload?.item);
    const status = readRecordValue(payload?.status);
    const childThreadId = readStringValue(payload?.threadId) ?? readStringValue(thread?.id);
    const itemType = readStringValue(item?.type);
    const lifecycleStatus = readStringValue(status?.type) ?? readStringValue(turn?.status);

    // These Cafe-private events intentionally carry the provider's complete
    // typed child notification into the adapter. Native debug logs only need
    // routing/type evidence; child reasoning, task objectives, names, paths,
    // tool arguments, and error text remain user content and must not leak.
    return replaceSensitiveNativeEventPayload(event, {
      redacted: true,
      reason: "subagent-provider-content",
      ...(childThreadId ? { childThreadIdHash: hashTextSha256(childThreadId) } : {}),
      ...(itemType ? { itemType } : {}),
      ...(lifecycleStatus ? { status: lifecycleStatus } : {}),
    });
  }

  if (event.method === "thread/goal/updated") {
    const goal = readCodexCanonicalGoal(event.payload, event.threadId);
    return replaceSensitiveNativeEventPayload(event, {
      redacted: true,
      reason: "goal-objective-is-user-content",
      ...(goal
        ? {
            status: goal.status,
            tokenBudgetConfigured: goal.tokenBudget !== null,
            tokensUsed: goal.tokensUsed,
            timeUsedSeconds: goal.timeUsedSeconds,
            updatedAt: goal.updatedAt,
          }
        : {}),
    });
  }

  if (
    event.method === "item/autoApprovalReview/started" ||
    event.method === "item/autoApprovalReview/completed"
  ) {
    return replaceSensitiveNativeEventPayload(
      event,
      summarizeCodexApprovalReviewPayload(event.payload),
    );
  }

  if (
    event.method === "item/commandExecution/requestApproval" &&
    event.requestKind === "terminal-input"
  ) {
    return replaceSensitiveNativeEventPayload(
      event,
      summarizeCodexTerminalInputApprovalPayload(event.payload),
    );
  }

  if (event.method.startsWith("thread/realtime/")) {
    return replaceSensitiveNativeEventPayload(event, summarizeCodexRealtimePayload(event.payload));
  }

  if (event.method === "mcpServer/event/stream/notification") {
    return replaceSensitiveNativeEventPayload(event, {
      redacted: true,
      reason: "experimental-mcp-event-provider-content",
    });
  }

  if (event.method === "thread/settings/updated") {
    const payload = readPayload(
      EffectCodexSchema.V2ThreadSettingsUpdatedNotification,
      event.payload,
    );
    if (!payload) {
      return replaceSensitiveNativeEventPayload(event, {
        redacted: true,
        reason: "invalid-thread-settings-payload",
      });
    }

    // Upstream includes cwd, writable roots, and collaboration developer
    // instructions in this notification. Those values are operationally useful
    // to app-server, but they do not belong in Cafe's durable native/debug log.
    return replaceSensitiveNativeEventPayload(event, summarizeCodexThreadSettingsPayload(payload));
  }

  if (event.method !== "turn/diff/updated") {
    return event;
  }

  const payload = readPayload(EffectCodexSchema.V2TurnDiffUpdatedNotification, event.payload);
  if (!payload) {
    return event;
  }

  return {
    ...event,
    payload: summarizeCodexTurnDiffPayload(payload),
  };
}

function codexGoalTimestampToIso(value: number): string | undefined {
  if (!Number.isSafeInteger(value) || value < 0) {
    return undefined;
  }
  const timestamp = value * 1_000;
  const date = DateTime.make(timestamp);
  return Option.isSome(date) ? DateTime.formatIso(date.value) : undefined;
}

const isProviderThreadGoal = Schema.is(ProviderThreadGoal);

function readCodexCanonicalGoal(
  payload: ProviderEvent["payload"],
  canonicalThreadId: ThreadId,
): ProviderThreadGoal | undefined {
  const payloadRecord = readRecordValue(payload);
  const canonicalGoal = payloadRecord?.goal;
  if (isProviderThreadGoal(canonicalGoal)) {
    return canonicalGoal.threadId === canonicalThreadId ? canonicalGoal : undefined;
  }

  const notification = readPayload(EffectCodexSchema.V2ThreadGoalUpdatedNotification, payload);
  const goal = notification?.goal;
  if (!goal) {
    return undefined;
  }
  const createdAt = codexGoalTimestampToIso(goal.createdAt);
  const updatedAt = codexGoalTimestampToIso(goal.updatedAt);
  if (!createdAt || !updatedAt) {
    return undefined;
  }
  const normalized = {
    threadId: canonicalThreadId,
    objective: goal.objective,
    status: goal.status,
    tokenBudget: goal.tokenBudget ?? null,
    tokensUsed: goal.tokensUsed,
    timeUsedSeconds: goal.timeUsedSeconds,
    createdAt,
    updatedAt,
  };
  return isProviderThreadGoal(normalized) ? normalized : undefined;
}

function summarizeCodexGoalForRawPayload(goal: ProviderThreadGoal): Record<string, unknown> {
  return {
    redacted: true,
    reason: "goal-objective-is-user-content",
    status: goal.status,
    tokenBudgetConfigured: goal.tokenBudget !== null,
    tokensUsed: goal.tokensUsed,
    timeUsedSeconds: goal.timeUsedSeconds,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
  };
}

function providerRefsFromEvent(
  event: ProviderEvent,
): ProviderRuntimeEvent["providerRefs"] | undefined {
  const refs: Record<string, string> = {};
  if (event.turnId) refs.providerTurnId = event.turnId;
  if (event.itemId) refs.providerItemId = event.itemId;
  if (event.requestId) refs.providerRequestId = event.requestId;

  return Object.keys(refs).length > 0 ? (refs as ProviderRuntimeEvent["providerRefs"]) : undefined;
}

function runtimeEventBase(
  event: ProviderEvent,
  canonicalThreadId: ThreadId,
  options?: { readonly rawPayload?: unknown; readonly skipDiagnostic?: boolean },
): Omit<ProviderRuntimeEvent, "type" | "payload"> {
  const refs = providerRefsFromEvent(event);
  const diagnostic = options?.skipDiagnostic ? undefined : codexErrorDiagnostic(event);
  return {
    eventId: event.id,
    provider: event.provider,
    threadId: canonicalThreadId,
    createdAt: event.createdAt,
    ...(event.subagentRuntimeId ? { subagentRuntimeId: event.subagentRuntimeId } : {}),
    ...(event.turnId ? { turnId: event.turnId } : {}),
    ...(event.itemId ? { itemId: asRuntimeItemId(event.itemId) } : {}),
    ...(event.requestId ? { requestId: asRuntimeRequestId(event.requestId) } : {}),
    ...(refs ? { providerRefs: refs } : {}),
    ...(diagnostic ? { diagnostic } : {}),
    raw: {
      source: eventRawSource(event),
      method: event.method,
      payload: redactCodexImageGenerationMetadata(
        options?.rawPayload ??
          redactCodexFailureDiagnosticPayload(event.method, event.payload) ??
          {},
      ),
    },
  };
}

/**
 * Diagnostic capture is intentionally separate from lifecycle classification.
 * Current official app-server docs describe failed turn.error, while our
 * qualified pinned V2ErrorNotification additionally carries willRetry and the
 * exact native target/turn. Capture only those error-envelope fields: turn.items
 * may contain prompts, tool arguments and full output and must never be copied.
 * https://learn.chatgpt.com/docs/app-server#turn-events
 */
function codexErrorDiagnostic(event: ProviderEvent): ProviderRuntimeEvent["diagnostic"] {
  if (event.method === "process/exitedUnexpectedly" && event.kind === "error") {
    // The app-server process hosts this whole Codex runtime, so the loss is
    // the root's. The fixed Cafe-authored message and finite exit facts are
    // the entire envelope; no native output or environment is copied.
    const detail = readRecordValue(event.payload);
    const exitCode = detail?.exitCode;
    const protocolErrorTag = detail?.protocolErrorTag;
    return makeProviderDiagnostic({
      observedAt: event.createdAt,
      source: eventRawSource(event),
      method: event.method,
      status: "error",
      subject: { kind: "root" },
      native: {
        eventId: event.id,
        ...(event.subagentRuntimeId ? { subagentRuntimeId: event.subagentRuntimeId } : {}),
      },
      ...(event.message ? { message: event.message } : {}),
      payload: {
        error: {
          ...(event.message ? { message: event.message } : {}),
          detail: {
            exitCode: typeof exitCode === "number" ? exitCode : null,
            protocolErrorTag: typeof protocolErrorTag === "string" ? protocolErrorTag : null,
          },
        },
      },
    });
  }
  const child =
    event.method === "codex.subagent/error" || event.method === "codex.subagent/turnCompleted";
  const notification = event.method === "error" || event.method === "codex.subagent/error";
  const terminal =
    event.method === "turn/completed" || event.method === "codex.subagent/turnCompleted";
  if (!notification && !terminal) return undefined;
  const targetId = nativeRetryIdentity(ownNativeRetryField(event.payload, "threadId"));
  const turn = terminal ? ownNativeRetryField(event.payload, "turn") : undefined;
  const items = terminal ? ownNativeRetryField(turn, "items") : undefined;
  const emptyItems =
    Array.isArray(items) &&
    Object.getPrototypeOf(items) === Array.prototype &&
    Object.getOwnPropertyDescriptor(items, "length")?.value === 0;
  const error = ownNativeRetryField(terminal ? turn : event.payload, "error");
  const turnStatus = terminal ? ownNativeRetryField(turn, "status") : undefined;
  if (terminal && turnStatus !== "failed") return undefined;
  const nativeTurnId = nativeRetryIdentity(
    ownNativeRetryField(terminal ? turn : event.payload, terminal ? "id" : "turnId"),
  );
  const willRetry = notification && ownNativeRetryField(event.payload, "willRetry") === true;
  const message = ownNativeRetryField(error, "message");
  if (typeof message === "string" && isCodexHistoryRecoveryRequiredError(message)) {
    // This exact normalized history-safety sentinel already discarded native
    // tool-call material upstream. A debugging disclosure must not revive that
    // rejected body or its private target identifiers through a new channel.
    return makeProviderDiagnostic({
      observedAt: event.createdAt,
      source: eventRawSource(event),
      method: event.method,
      status: "error",
      subject: { kind: "unknown" },
      message,
      payload: { error: { message }, reason: "codex_history_tool_arguments_too_large" },
      omittedFields: true,
    });
  }
  return makeProviderDiagnostic({
    observedAt: event.createdAt,
    source: eventRawSource(event),
    method: event.method,
    status: willRetry ? "retry" : "error",
    subject: child
      ? targetId
        ? { kind: "subagent", id: targetId }
        : { kind: "unknown" }
      : { kind: "root" },
    native: {
      eventId: event.id,
      ...(targetId ? { threadId: targetId } : {}),
      ...(nativeTurnId ? { turnId: nativeTurnId } : {}),
      ...(event.subagentRuntimeId ? { subagentRuntimeId: event.subagentRuntimeId } : {}),
      ...(event.requestId ? { requestId: event.requestId } : {}),
    },
    ...(typeof message === "string" ? { message } : {}),
    payload: terminal
      ? {
          ...(targetId ? { threadId: targetId } : {}),
          turn: {
            ...(nativeTurnId ? { id: nativeTurnId } : {}),
            status: turnStatus,
            error: error ?? null,
          },
        }
      : {
          ...(targetId ? { threadId: targetId } : {}),
          ...(nativeTurnId ? { turnId: nativeTurnId } : {}),
          willRetry,
          error: error ?? null,
        },
    // A normal terminal envelope has empty items plus the known error tuple.
    // Real item content or unknown outer metadata remains deliberately absent
    // and explicitly marked. Empty structural items alone do not make the
    // received error body incomplete, allowing exact terminal-echo folding.
    omittedFields: terminal
      ? !emptyItems ||
        Object.keys(readRecordValue(turn) ?? {}).some(
          (key) => !["id", "status", "error", "items"].includes(key),
        ) ||
        Object.keys(readRecordValue(event.payload) ?? {}).some(
          (key) => !["threadId", "turn"].includes(key),
        )
      : Object.keys(readRecordValue(event.payload) ?? {}).some(
          (key) => !["threadId", "turnId", "willRetry", "error"].includes(key),
        ),
  });
}

/**
 * Keep task identities bounded even when replaying an older runtime event that
 * predates the explicit token field. Current events always carry a canonical
 * `clientCorrelationId`; the digest fallback is compatibility-only and never
 * copies an open-string Cafe or provider id into durable task identity.
 */
function codexSteerClientCorrelationIdFromEvent(event: ProviderEvent): string {
  const diagnostics = readRecordValue(event.payload);
  return (
    parseCodexSteerClientCorrelationId(readStringValue(diagnostics?.clientCorrelationId)) ??
    buildCodexSteerClientCorrelationId(
      readStringValue(diagnostics?.steerId) ?? String(event.turnId ?? event.id),
    )
  );
}

/**
 * ProviderEvent payloads are retained in both `raw` diagnostics and canonical
 * runtime usage. Keep the exact Cafe MessageId on the orchestration side of
 * the boundary: even a legacy or accidentally forged runtime event must not
 * copy an open, potentially unbounded identifier into provider diagnostics.
 * Replacing the correlation field with the validated/fallback token also
 * prevents a malformed value from becoming an unbounded task or cache key.
 */
function sanitizeCodexSteerDiagnostics(
  event: ProviderEvent,
  clientCorrelationId: string,
): Record<string, unknown> {
  const diagnostics = readRecordValue(event.payload) ?? {};
  const safe = { ...diagnostics };
  delete safe.messageId;
  safe.clientCorrelationId = clientCorrelationId;
  return safe;
}

function subagentRuntimeEventBase(
  event: ProviderEvent,
  canonicalThreadId: ThreadId,
  childThreadId: string,
  lifecycle: string,
  rawPayload: Record<string, unknown>,
): Omit<ProviderRuntimeEvent, "type" | "payload"> {
  // A single collab item can address multiple children. Derive a stable,
  // cryptographically bound event id for each child so durable replay cannot
  // collapse sibling rows or accept delimiter-shaped provider ids as aliases.
  const childDigest = hashTextSha256(`${String(event.id)}\0${childThreadId}\0${lifecycle}`).slice(
    0,
    32,
  );
  return {
    ...runtimeEventBase(event, canonicalThreadId, {
      rawPayload,
      // Retrying children already publish an exact warning row. Retain only
      // one private capture per observation; terminal child lifecycle rows
      // still carry diagnostics for ingestion's display-only error activity.
      skipDiagnostic: lifecycle === "child-error-retrying",
    }),
    eventId: EventId.make(`${String(event.id)}:subagent:${childDigest}`),
  };
}

function subagentTaskId(presentation: RuntimeSubagentPresentation): RuntimeTaskId {
  return RuntimeTaskId.make(presentation.threadId);
}

function subagentStartedEvent(input: {
  readonly event: ProviderEvent;
  readonly canonicalThreadId: ThreadId;
  readonly presentation: RuntimeSubagentPresentation;
  readonly description?: string | undefined;
  readonly lifecycle: string;
  readonly rawPayload: Record<string, unknown>;
}): ProviderRuntimeEvent {
  return {
    ...subagentRuntimeEventBase(
      input.event,
      input.canonicalThreadId,
      input.presentation.threadId,
      input.lifecycle,
      input.rawPayload,
    ),
    type: "task.started",
    payload: {
      taskId: subagentTaskId(input.presentation),
      taskType: "subagent",
      ...(input.description ? { description: input.description } : {}),
      subagent: input.presentation,
    },
  };
}

function subagentProgressEvent(input: {
  readonly event: ProviderEvent;
  readonly canonicalThreadId: ThreadId;
  readonly presentation: RuntimeSubagentPresentation;
  readonly description: string;
  readonly lifecycle: string;
  readonly rawPayload: Record<string, unknown>;
}): ProviderRuntimeEvent {
  return {
    ...subagentRuntimeEventBase(
      input.event,
      input.canonicalThreadId,
      input.presentation.threadId,
      input.lifecycle,
      input.rawPayload,
    ),
    type: "task.progress",
    payload: {
      taskId: subagentTaskId(input.presentation),
      description: input.description,
      subagent: input.presentation,
    },
  };
}

function subagentCompletedEvent(input: {
  readonly event: ProviderEvent;
  readonly canonicalThreadId: ThreadId;
  readonly presentation: RuntimeSubagentPresentation;
  readonly summary?: string | undefined;
  readonly lifecycle: string;
  readonly rawPayload: Record<string, unknown>;
}): ProviderRuntimeEvent {
  return {
    ...subagentRuntimeEventBase(
      input.event,
      input.canonicalThreadId,
      input.presentation.threadId,
      input.lifecycle,
      input.rawPayload,
    ),
    type: "task.completed",
    payload: {
      taskId: subagentTaskId(input.presentation),
      status: taskCompletionStatus(input.presentation.status),
      ...(input.summary ? { summary: input.summary } : {}),
      subagent: input.presentation,
    },
  };
}

interface CodexSubagentPresentationState {
  readonly presentation: RuntimeSubagentPresentation;
  /** Private provenance only; never spread this state into a canonical event. */
  readonly titleSource: "native" | "path" | "fallback";
  readonly titleRuntimeId: string | undefined;
  readonly fallbackLabel: string | undefined;
}

function enrichCodexSubagentPresentations(
  events: ReadonlyArray<ProviderRuntimeEvent>,
  presentationByThreadId: Map<string, CodexSubagentPresentationState>,
  sourceEvent: ProviderEvent,
  bridgeRuntimeId: string | undefined,
): ReadonlyArray<ProviderRuntimeEvent> {
  // Retain only a bounded display fallback, not the native thread snapshot.
  // This allows an explicit native name clear to reveal its original nickname
  // when no task path was provided. The snapshot never enters canonical raw data.
  const startedThread =
    sourceEvent.method === "codex.subagent/threadStarted"
      ? readPayload(EffectCodexSchema.V2ThreadStartedNotification, sourceEvent.payload)?.thread
      : undefined;
  const enriched = events.map((event) => {
    if (
      event.type !== "task.started" &&
      event.type !== "task.progress" &&
      event.type !== "task.completed"
    ) {
      return event;
    }
    const incoming = event.payload.subagent;
    if (!incoming) {
      return event;
    }

    const previousState = presentationByThreadId.get(incoming.threadId);
    const previous = previousState?.presentation;
    const previousTerminal =
      previous?.status === "completed" ||
      previous?.status === "failed" ||
      previous?.status === "stopped";
    const rawPayload = readRecordValue(event.raw?.payload);
    // Naming authority is independent of the liveness descriptor below: a
    // foreign status edge must not first replace runtimeId and then authorize
    // that foreign runtime's delayed rename. A replacement bridge owns a fresh
    // cache; this private title generation binds once within the current bridge.
    const titleRuntimeId =
      bridgeRuntimeId ?? previousState?.titleRuntimeId ?? event.subagentRuntimeId;
    const titleGenerationMatches =
      titleRuntimeId === undefined || titleRuntimeId === event.subagentRuntimeId;
    const nativeTitle =
      titleGenerationMatches &&
      incoming.label !== undefined &&
      rawPayload?.hasName === true &&
      (rawPayload.source === "codex.child.threadNameUpdated" ||
        rawPayload.source === "codex.child.threadStarted");
    const nativeTitleCleared =
      titleGenerationMatches &&
      rawPayload?.source === "codex.child.threadNameUpdated" &&
      rawPayload.nameCleared === true;
    const newAssignmentPath =
      titleGenerationMatches &&
      event.type === "task.started" &&
      rawPayload?.source === "codex.subAgentActivity" &&
      incoming.path !== undefined &&
      previous?.path !== undefined &&
      incoming.path !== previous.path;
    const acceptedPath = newAssignmentPath
      ? incoming.path
      : (previous?.path ?? (titleGenerationMatches ? incoming.path : undefined));
    const startedThreadMatches =
      startedThread !== undefined &&
      normalizeCodexSubagentThreadId(startedThread.id) === incoming.threadId;
    const threadSpawn = startedThreadMatches
      ? readRecordValue(
          readRecordValue(readRecordValue(startedThread.source)?.subAgent)?.thread_spawn,
        )
      : undefined;
    const fallbackLabel = titleGenerationMatches
      ? (codexSubagentPathLabel(acceptedPath) ??
        (startedThreadMatches
          ? codexSubagentDisplayLabel({
              nickname: startedThread.agentNickname ?? readStringValue(threadSpawn?.agent_nickname),
              role: incoming.role,
            })
          : undefined) ??
        previousState?.fallbackLabel ??
        codexSubagentDisplayLabel({ role: incoming.role }))
      : previousState?.fallbackLabel;
    // A progress event without fresh naming metadata cannot replace a retained
    // nickname with a generic role. Nor may a foreign event's publicly merged
    // role become a naming fallback after the owning runtime clears its title.
    // Every ordinary activity repeats the child address, not a fresh naming
    // instruction. Keep an established title until a native rename or an
    // explicit start with a different assignment path supplies new authority.
    // The first path after thread/started only completes fresh metadata and
    // must not erase the native title that arrived just before it.
    const keepPreviousTitle =
      !nativeTitle &&
      !nativeTitleCleared &&
      !newAssignmentPath &&
      previous?.label !== undefined &&
      (!titleGenerationMatches ||
        previousState?.titleSource === "native" ||
        previousState?.titleSource === "path");
    const titleSource = nativeTitle
      ? "native"
      : nativeTitleCleared
        ? acceptedPath !== undefined
          ? "path"
          : "fallback"
        : keepPreviousTitle && previousState !== undefined
          ? previousState.titleSource
          : incoming.path !== undefined && incoming.label !== undefined && titleGenerationMatches
            ? "path"
            : (previousState?.titleSource ?? "fallback");
    const label =
      !titleGenerationMatches || keepPreviousTitle
        ? previous?.label
        : nativeTitleCleared
          ? (fallbackLabel ?? "Subagent")
          : (incoming.label ?? previous?.label);
    const metadataOnly =
      rawPayload?.source === "codex.child.threadNameUpdated" ||
      (rawPayload?.source === "codex.child.threadStarted" &&
        (rawPayload.status === "idle" || rawPayload.status === "notLoaded")) ||
      (event.type === "task.progress" &&
        rawPayload?.source === "codex.collabAgentToolCall" &&
        rawPayload.agentStatus == null);
    // A rename or completed control RPC is not proof the child is working.
    // Preserve a previously established proof only for this exact runtime.
    const runtimeId = metadataOnly
      ? previous?.runtimeId === event.subagentRuntimeId
        ? previous?.runtimeId
        : undefined
      : event.subagentRuntimeId;
    // An exact child status read in a replacement runtime can establish new
    // work even if the old process ended that child. Within the same runtime,
    // passive status/progress still cannot reopen a completed native turn.
    const freshActiveConfirmation =
      event.type === "task.progress" &&
      incoming.status === "active" &&
      (rawPayload?.source === "codex.child.threadStatusChanged" ||
        rawPayload?.source === "codex.child.threadStarted") &&
      runtimeId !== undefined &&
      previous?.runtimeId !== runtimeId;
    const terminalIsAuthoritative = previousTerminal && !freshActiveConfirmation;
    // thread/started can be a loaded idle snapshot, not a new child turn. It
    // must not reopen an already terminal task. A concrete active start still
    // reopens it, and metadata-only progress continues updating its name.
    const passiveSnapshot =
      event.type === "task.started" && terminalIsAuthoritative && incoming.status === "waiting";
    const restarting = event.type === "task.started" && previousTerminal && !passiveSnapshot;
    const newRuntimeWork =
      runtimeId !== undefined &&
      runtimeId !== previous?.runtimeId &&
      (incoming.status === "active" || incoming.status === "waiting") &&
      (!terminalIsAuthoritative || restarting);
    const {
      runtimeId: _previousRuntimeId,
      label: _previousLabel,
      path: _previousPath,
      nativeRetry: previousNativeRetry,
      ...previousPresentation
    } = previous ?? {};
    const {
      runtimeId: _incomingRuntimeId,
      label: _incomingLabel,
      path: _incomingPath,
      nativeRetry: incomingNativeRetry,
      ...incomingPresentation
    } = incoming;
    const merged: RuntimeSubagentPresentation = {
      ...previousPresentation,
      ...incomingPresentation,
      threadId: incoming.threadId,
      ...(label !== undefined ? { label } : {}),
      // A late passive activity may still repeat the previous assignment's
      // address after reuse. It cannot roll back the display path and thereby
      // make a later start appear to be a different assignment again.
      ...(acceptedPath !== undefined ? { path: acceptedPath } : {}),
      // Native presentation fields are not generation authority. Only the
      // producing app-server's Cafe-authored envelope can attest this edge.
      // Unstamped legacy child history has no runtime evidence. Do not let
      // the presentation cache lend it a live generation from an earlier
      // event; missing evidence must remain explicitly unverified.
      ...(runtimeId ? { runtimeId } : {}),
      // A retry count describes the current operational edge, not permanent
      // child metadata. Ordinary activity/start/terminal edges clear it. Only a
      // passive same-runtime rename can retain an already observed retry state.
      ...(!terminalIsAuthoritative && incomingNativeRetry !== undefined
        ? { nativeRetry: incomingNativeRetry }
        : metadataOnly &&
            previous?.runtimeId !== undefined &&
            previous.runtimeId === event.subagentRuntimeId &&
            previousNativeRetry !== undefined &&
            !previousTerminal
          ? { nativeRetry: previousNativeRetry }
          : {}),
      ...(terminalIsAuthoritative && (event.type === "task.progress" || passiveSnapshot)
        ? { status: previous.status }
        : {}),
      // Child item/status notifications often omit display metadata. Repeat
      // the last complete descriptor on every canonical edge so bounded
      // projection snapshots remain self-describing after the spawn activity
      // ages out. A resumed terminal child receives a fresh per-turn clock.
      // Reconfirmation after replacement establishes work from this point,
      // not continuous execution since a departed process's historical start.
      ...(restarting || newRuntimeWork
        ? { startedAt: incoming.startedAt ?? event.createdAt }
        : previous?.startedAt
          ? { startedAt: previous.startedAt }
          : incoming.startedAt
            ? { startedAt: incoming.startedAt }
            : {}),
    };
    // Unverified history/passive metadata must not erase the cache's existing
    // generation fence. Otherwise a subsequent same-runtime late progress
    // could look like a fresh confirmation and reopen a terminal worker.
    if (runtimeId !== undefined || previous?.runtimeId === undefined) {
      presentationByThreadId.delete(incoming.threadId);
      presentationByThreadId.set(incoming.threadId, {
        presentation: merged,
        titleSource,
        titleRuntimeId,
        fallbackLabel,
      });
    } else if (titleGenerationMatches && previousState !== undefined) {
      // The owning bridge may rename/clear metadata immediately after a
      // foreign liveness observation. Persist only trusted naming fields in
      // that case; retain the exact prior lifecycle descriptor instead of
      // lending its runtime proof to the emitted metadata-only notification.
      const {
        label: _cachedLabel,
        path: _cachedPath,
        ...cachedLifecycle
      } = previousState.presentation;
      presentationByThreadId.set(incoming.threadId, {
        presentation: {
          ...cachedLifecycle,
          ...(label !== undefined ? { label } : {}),
          ...(acceptedPath !== undefined ? { path: acceptedPath } : {}),
        },
        titleSource,
        titleRuntimeId,
        fallbackLabel,
      });
    }
    while (presentationByThreadId.size > CODEX_SUBAGENT_PRESENTATION_LIMIT) {
      const oldest = presentationByThreadId.keys().next().value;
      if (typeof oldest !== "string") break;
      presentationByThreadId.delete(oldest);
    }
    return {
      ...event,
      ...(passiveSnapshot ? { type: "task.progress" as const } : {}),
      payload: {
        ...event.payload,
        subagent: merged,
        ...(passiveSnapshot ? { description: "Child metadata refreshed" } : {}),
        ...(metadataOnly && merged.nativeRetry !== undefined
          ? {
              description: `Provider retry · ${merged.nativeRetry.observedCount}${merged.nativeRetry.countLimited ? "+" : ""}`,
            }
          : {}),
      },
    } as ProviderRuntimeEvent;
  });
  return enriched.map((event) => {
    const diagnostic = event.diagnostic;
    if (!diagnostic || diagnostic.summary.subject.kind !== "subagent") return event;
    const subject = diagnostic.summary.subject;
    const owner = subject.id ? presentationByThreadId.get(subject.id) : undefined;
    // The public child name/avatar remains the same qualified descriptor as
    // the roster. A foreign bridge's metadata cannot rename this occurrence.
    const label = owner?.presentation.label;
    const generationMatches =
      bridgeRuntimeId !== undefined && bridgeRuntimeId === event.subagentRuntimeId;
    const summary =
      label && generationMatches
        ? readProviderDiagnosticSummary({
            ...diagnostic.summary,
            subject: { ...subject, label },
          })
        : undefined;
    return summary
      ? {
          ...event,
          diagnostic: {
            ...diagnostic,
            summary,
          },
        }
      : event;
  });
}

function mapCodexSubagentItemLifecycle(
  event: ProviderEvent,
  canonicalThreadId: ThreadId,
  lifecycle: "item.started" | "item.completed",
): ReadonlyArray<ProviderRuntimeEvent> | undefined {
  const payload =
    readPayload(EffectCodexSchema.V2ItemStartedNotification, event.payload) ??
    readPayload(EffectCodexSchema.V2ItemCompletedNotification, event.payload);
  const item = payload?.item;
  if (!item || (item.type !== "subAgentActivity" && item.type !== "collabAgentToolCall")) {
    return undefined;
  }

  const payloadRecord = readRecordValue(event.payload);
  const startedAt =
    isoFromUnixTimestamp(payloadRecord?.startedAtMs, "milliseconds") ?? event.createdAt;

  if (item.type === "subAgentActivity") {
    const targetThreadId = normalizeCodexSubagentThreadId(item.agentThreadId);
    const sourceThreadId = normalizeCodexSubagentThreadId(readStringValue(payloadRecord?.threadId));
    const reverseRootInteraction = isCodexRootAgentPath(item.agentPath);
    // In Codex multi_agents_v2, a child speaking back to its parent is encoded
    // as a subAgentActivity whose target is the primary `/root` conversation.
    // The old mapper treated that target as a new child, creating a generic
    // active row for the root thread which could never receive a child terminal
    // edge. Attribute the interaction to the distinct source child instead.
    // If the provider omits that source (or reports a self-edge), fail closed:
    // an ambiguous progress hint is less harmful than a permanent phantom task.
    const activityThreadId = reverseRootInteraction
      ? sourceThreadId && sourceThreadId !== targetThreadId
        ? sourceThreadId
        : undefined
      : targetThreadId;
    if (!activityThreadId) {
      return [];
    }
    const status =
      item.kind === "interrupted" ? "stopped" : item.kind === "completed" ? "completed" : "active";
    const presentation = makeSubagentPresentation({
      threadId: activityThreadId,
      // `/root` describes the interaction target, not the source child. Omit
      // it so the presentation enricher retains the child's known path/label.
      path: reverseRootInteraction ? undefined : normalizeCodexAgentPath(item.agentPath),
      status,
      startedAt,
    });
    if (!presentation) {
      return [];
    }
    const rawPayload = {
      source: "codex.subAgentActivity",
      kind: item.kind,
      childThreadIdHash: hashTextSha256(activityThreadId),
    };

    // The item started/completed pair is the envelope around one activity, so
    // envelope completion alone is not terminal. Codex 0.150 adds an explicit
    // `kind: completed` signal and its TUI clears child liveness from that
    // value, just as it does for `interrupted`.
    if (item.kind === "started") {
      return lifecycle === "item.started"
        ? [
            subagentStartedEvent({
              event,
              canonicalThreadId,
              presentation,
              description: presentation.objective,
              lifecycle: "activity-started",
              rawPayload,
            }),
          ]
        : [];
    }
    if (item.kind === "interrupted") {
      return lifecycle === "item.completed"
        ? [
            subagentCompletedEvent({
              event,
              canonicalThreadId,
              presentation,
              summary: "Interrupted",
              lifecycle: "activity-interrupted",
              rawPayload,
            }),
          ]
        : [];
    }
    if (item.kind === "completed") {
      return lifecycle === "item.completed"
        ? [
            subagentCompletedEvent({
              event,
              canonicalThreadId,
              presentation,
              summary: "Completed",
              lifecycle: "activity-completed",
              rawPayload,
            }),
          ]
        : [];
    }
    return lifecycle === "item.completed"
      ? [
          subagentProgressEvent({
            event,
            canonicalThreadId,
            presentation,
            description: "Working",
            lifecycle: "activity-interacted",
            rawPayload,
          }),
        ]
      : [];
  }

  if (
    item.tool === "sendMessage" ||
    item.tool === "followupTask" ||
    item.tool === "interruptAgent" ||
    item.tool === "listAgents"
  ) {
    // These multi-agent-v2 calls are analytics-only in the official 0.150 TUI.
    // Their user-visible lifecycle arrives through `subAgentActivity`; mapping
    // both shapes would create duplicate or permanently active Cafe task rows.
    return [];
  }

  const objective = boundedSingleLine(item.prompt, CODEX_SUBAGENT_OBJECTIVE_MAX_CHARS);
  const events: ProviderRuntimeEvent[] = [];
  const receiverThreadIds = item.receiverThreadIds.slice(
    0,
    CODEX_SUBAGENT_RECEIVERS_PER_ITEM_LIMIT,
  );
  const receiversTruncated = item.receiverThreadIds.length > receiverThreadIds.length;
  for (const receiverThreadId of receiverThreadIds) {
    const agentState = item.agentsStates[receiverThreadId];
    const status = runtimeSubagentStatus(
      agentState?.status ??
        (item.status === "failed"
          ? "failed"
          : item.status === "interrupted"
            ? "interrupted"
            : undefined),
    );
    const presentation = makeSubagentPresentation({
      threadId: receiverThreadId,
      objective,
      status: status ?? (item.tool === "spawnAgent" ? "waiting" : "active"),
      startedAt,
    });
    if (!presentation) {
      continue;
    }
    const stateMessage = boundedSingleLine(agentState?.message, CODEX_SUBAGENT_PROGRESS_MAX_CHARS);
    const rawPayload = {
      source: "codex.collabAgentToolCall",
      tool: item.tool,
      callStatus: item.status,
      agentStatus: agentState?.status ?? null,
      objectivePresent: objective !== undefined,
      receiverCount: item.receiverThreadIds.length,
      receiversTruncated,
      childThreadIdHash: hashTextSha256(receiverThreadId),
    };
    const isTerminal =
      presentation.status === "completed" ||
      presentation.status === "failed" ||
      presentation.status === "stopped";

    if (isTerminal) {
      if (lifecycle === "item.completed") {
        events.push(
          subagentCompletedEvent({
            event,
            canonicalThreadId,
            presentation,
            summary: stateMessage,
            lifecycle: `collab-${item.tool}-terminal`,
            rawPayload,
          }),
        );
      }
      continue;
    }

    if (
      lifecycle === "item.started" &&
      (item.tool === "spawnAgent" || item.tool === "resumeAgent")
    ) {
      events.push(
        subagentStartedEvent({
          event,
          canonicalThreadId,
          presentation,
          description: objective ?? stateMessage,
          lifecycle: `collab-${item.tool}-started`,
          rawPayload,
        }),
      );
      continue;
    }

    if (lifecycle === "item.completed" && item.tool !== "wait") {
      events.push(
        subagentProgressEvent({
          event,
          canonicalThreadId,
          presentation,
          description: stateMessage ?? objective ?? "Working",
          lifecycle: `collab-${item.tool}-progress`,
          rawPayload,
        }),
      );
    }
  }
  return events;
}

function codexSubagentReasoningSummary(
  item: Extract<CodexLifecycleItem, { readonly type: "reasoning" }>,
): string | undefined {
  const summaries = item.summary ?? [];
  const firstIndex = Math.max(0, summaries.length - CODEX_SUBAGENT_REASONING_PART_LOOKBACK);
  let latest: string | undefined;
  for (let index = summaries.length - 1; index >= firstIndex; index -= 1) {
    // Inspect only a bounded suffix and normalize a bounded prefix of each
    // candidate. Installed Codex uses the latest summary; older empty fragments
    // do not justify scanning an attacker-sized provider array.
    latest = boundedSingleLine(summaries[index], CODEX_SUBAGENT_PROGRESS_MAX_CHARS * 4);
    if (latest) break;
  }
  if (!latest) {
    return undefined;
  }
  const cleaned = latest
    .replace(/^(?:[>#*-]+|\d+[.)])\s*/u, "")
    .replace(/^(?:\*\*|__|`)+|(?:\*\*|__|`)+$/gu, "")
    .replace(/^I(?:'m| am)\s+/iu, "")
    .replace(/[.!?]+$/u, "");
  return boundedSingleLine(cleaned, CODEX_SUBAGENT_PROGRESS_MAX_CHARS);
}

function codexSubagentItemProgress(item: CodexLifecycleItem): string | undefined {
  switch (item.type) {
    case "agentMessage":
      // This redacted lifecycle edge invalidates open history details when
      // public prose arrives without a subsequent command/tool notification.
      // A final reply is not proof that the native child has stopped.
      return "Posted an update";
    case "reasoning":
      return codexSubagentReasoningSummary(item);
    case "commandExecution":
      return item.status === "failed" ? "Command failed" : "Ran command";
    case "fileChange":
      return item.status === "failed" ? "File update failed" : "Updated files";
    case "mcpToolCall": {
      const tool = boundedSingleLine(
        [item.server, item.tool].filter(Boolean).join("."),
        CODEX_TOOL_NAME_MAX_CHARS,
      );
      return tool ? `Used ${tool}` : "Used a tool";
    }
    case "dynamicToolCall": {
      const tool = boundedSingleLine(
        [item.namespace, item.tool].filter(Boolean).join("."),
        CODEX_TOOL_NAME_MAX_CHARS,
      );
      return tool ? `Used ${tool}` : "Used a tool";
    }
    case "webSearch": {
      const web = readCodexWebActivity(item);
      const detail = web?.detail;
      switch (web?.action) {
        case "search":
          return boundedSingleLine(
            detail ? `Searched for ${detail}` : "Searched the web",
            CODEX_SUBAGENT_PROGRESS_MAX_CHARS,
          );
        case "findInPage":
          return boundedSingleLine(
            detail ? `Searched the page for ${detail}` : "Searched the page",
            CODEX_SUBAGENT_PROGRESS_MAX_CHARS,
          );
        case "openPage":
          return boundedSingleLine(
            detail ? `Opened ${detail}` : "Opened web page",
            CODEX_SUBAGENT_PROGRESS_MAX_CHARS,
          );
        default:
          return "Browsed the web";
      }
    }
    default:
      return undefined;
  }
}

function mapCodexSubagentProjection(
  event: ProviderEvent,
  canonicalThreadId: ThreadId,
  nativeRetry: ProviderNativeRetryProgress | undefined,
): ReadonlyArray<ProviderRuntimeEvent> | undefined {
  if (!event.method.startsWith("codex.subagent/")) {
    return undefined;
  }

  if (event.method === "codex.subagent/error") {
    const payload = readPayload(EffectCodexSchema.V2ErrorNotification, event.payload);
    const threadId = payload?.threadId;
    const message = boundedSingleLine(
      payload?.error.message ?? event.message ?? "Subagent failed",
      CODEX_SUBAGENT_PROGRESS_MAX_CHARS,
    );
    const willRetry = payload?.willRetry === true;
    const warning: ProviderRuntimeEvent = {
      ...runtimeEventBase(event, canonicalThreadId, {
        rawPayload: {
          source: "codex.child.error",
          willRetry,
          childThreadIdHash: threadId ? hashTextSha256(threadId) : null,
        },
      }),
      type: "runtime.warning",
      payload: {
        message: willRetry ? "Provider reconnecting" : (message ?? "Subagent failed"),
        ...(willRetry ? { detail: { willRetry: true } } : {}),
        ...(willRetry && nativeRetry ? { nativeRetry } : {}),
      },
    };
    const presentation = threadId
      ? makeSubagentPresentation({
          threadId,
          status: willRetry ? "active" : "failed",
          ...(willRetry && nativeRetry ? { nativeRetry } : {}),
        })
      : undefined;
    if (!presentation) {
      return [warning];
    }
    const taskEvent = willRetry
      ? subagentProgressEvent({
          event,
          canonicalThreadId,
          presentation,
          description: nativeRetry
            ? `Provider retry · ${nativeRetry.observedCount}${nativeRetry.countLimited ? "+" : ""}`
            : "Provider retry",
          lifecycle: "child-error-retrying",
          rawPayload: {
            source: "codex.child.error",
            willRetry,
            childThreadIdHash: hashTextSha256(presentation.threadId),
          },
        })
      : subagentCompletedEvent({
          event,
          canonicalThreadId,
          presentation,
          summary: message,
          lifecycle: "child-error-terminal",
          rawPayload: {
            source: "codex.child.error",
            willRetry,
            childThreadIdHash: hashTextSha256(presentation.threadId),
          },
        });
    // A qualified terminal task already carries the failed child, parent turn
    // and bounded public error summary. Emitting a duplicate unscoped warning
    // would wrongly look like fresh parent activity after that root has failed,
    // advancing its exact completion timestamp and invalidating recovery proof.
    // Keep the diagnostic fallback above when child identity is unavailable;
    // an explicitly retrying child still publishes both warning and progress.
    return willRetry ? [warning, taskEvent] : [taskEvent];
  }

  if (event.method === "codex.subagent/threadStarted") {
    const payload = readPayload(EffectCodexSchema.V2ThreadStartedNotification, event.payload);
    if (!payload) {
      return [];
    }
    const thread = payload.thread;
    const source = readRecordValue(thread.source);
    const subAgent = readRecordValue(source?.subAgent);
    const threadSpawn = readRecordValue(subAgent?.thread_spawn);
    const path = readStringValue(threadSpawn?.agent_path);
    const role = thread.agentRole ?? readStringValue(threadSpawn?.agent_role);
    const status =
      thread.status.type === "systemError"
        ? "failed"
        : thread.status.type === "active"
          ? "active"
          : "waiting";
    const presentation = makeSubagentPresentation({
      threadId: thread.id,
      path,
      name: thread.name,
      nickname: thread.agentNickname ?? readStringValue(threadSpawn?.agent_nickname),
      role,
      status,
      // This is a loaded-thread observation, not necessarily a new turn.
      // Native history creation may be months old and cannot start a live timer.
      startedAt: event.createdAt,
    });
    if (!presentation) {
      return [];
    }
    const rawPayload = {
      source: "codex.child.threadStarted",
      childThreadIdHash: hashTextSha256(thread.id),
      status: thread.status.type,
      hasName: Boolean(
        boundedSingleLine(thread.name?.replace(/^@+/u, ""), CODEX_SUBAGENT_LABEL_MAX_CHARS),
      ),
      hasPath: Boolean(path),
    };
    return status === "failed"
      ? [
          subagentCompletedEvent({
            event,
            canonicalThreadId,
            presentation,
            summary: "Child thread failed to start",
            lifecycle: "child-thread-start-failed",
            rawPayload,
          }),
        ]
      : [
          subagentProgressEvent({
            event,
            canonicalThreadId,
            presentation,
            description: status === "active" ? "Working" : "Child metadata refreshed",
            lifecycle: "child-thread-started",
            rawPayload,
          }),
        ];
  }

  if (event.method === "codex.subagent/turnStarted") {
    const payload = readPayload(EffectCodexSchema.V2TurnStartedNotification, event.payload);
    if (!payload) {
      return [];
    }
    const presentation = makeSubagentPresentation({
      threadId: payload.threadId,
      status: "active",
      startedAt: isoFromUnixTimestamp(payload.turn.startedAt, "seconds") ?? event.createdAt,
    });
    return presentation
      ? [
          subagentStartedEvent({
            event,
            canonicalThreadId,
            presentation,
            description: "Working",
            lifecycle: "child-turn-started",
            rawPayload: {
              source: "codex.child.turnStarted",
              childThreadIdHash: hashTextSha256(payload.threadId),
            },
          }),
        ]
      : [];
  }

  if (event.method === "codex.subagent/threadNameUpdated") {
    const payload = readPayload(EffectCodexSchema.V2ThreadNameUpdatedNotification, event.payload);
    if (!payload) {
      return [];
    }
    const presentation = makeSubagentPresentation({
      threadId: payload.threadId,
      name: payload.threadName,
    });
    return presentation
      ? [
          subagentProgressEvent({
            event,
            canonicalThreadId,
            presentation,
            description: "Working",
            lifecycle: "child-thread-name-updated",
            rawPayload: {
              source: "codex.child.threadNameUpdated",
              childThreadIdHash: hashTextSha256(payload.threadId),
              hasName: Boolean(
                boundedSingleLine(
                  payload.threadName?.replace(/^@+/u, ""),
                  CODEX_SUBAGENT_LABEL_MAX_CHARS,
                ),
              ),
              nameCleared: payload.threadName === null,
            },
          }),
        ]
      : [];
  }

  if (event.method === "codex.subagent/itemCompleted") {
    const payload = readPayload(EffectCodexSchema.V2ItemCompletedNotification, event.payload);
    const description = payload ? codexSubagentItemProgress(payload.item) : undefined;
    if (!payload || !description) {
      return [];
    }
    const presentation = makeSubagentPresentation({
      threadId: payload.threadId,
      status: "active",
    });
    return presentation
      ? [
          subagentProgressEvent({
            event,
            canonicalThreadId,
            presentation,
            description,
            lifecycle: `child-item-${payload.item.type}`,
            rawPayload: {
              source: "codex.child.itemCompleted",
              itemType: payload.item.type,
              childThreadIdHash: hashTextSha256(payload.threadId),
            },
          }),
        ]
      : [];
  }

  if (event.method === "codex.subagent/threadStatusChanged") {
    const payload = readPayload(EffectCodexSchema.V2ThreadStatusChangedNotification, event.payload);
    if (!payload) {
      return [];
    }
    const status = runtimeSubagentStatus(payload.status.type);
    const presentation = makeSubagentPresentation({
      threadId: payload.threadId,
      status,
    });
    if (!presentation) {
      return [];
    }
    const rawPayload = {
      source: "codex.child.threadStatusChanged",
      status: payload.status.type,
      childThreadIdHash: hashTextSha256(payload.threadId),
    };
    return status === "active"
      ? [
          subagentProgressEvent({
            event,
            canonicalThreadId,
            presentation,
            description: "Working",
            lifecycle: "child-thread-active",
            rawPayload,
          }),
        ]
      : [
          subagentCompletedEvent({
            event,
            canonicalThreadId,
            presentation,
            summary: status === "failed" ? "Child thread failed" : undefined,
            lifecycle: `child-thread-${status ?? "completed"}`,
            rawPayload,
          }),
        ];
  }

  if (event.method === "codex.subagent/turnCompleted") {
    const payload = readPayload(EffectCodexSchema.V2TurnCompletedNotification, event.payload);
    if (!payload) {
      return [];
    }
    const status = runtimeSubagentStatus(payload.turn.status);
    const presentation = makeSubagentPresentation({
      threadId: payload.threadId,
      status,
    });
    if (!presentation) {
      return [];
    }
    const summary = boundedSingleLine(
      payload.turn.error?.message,
      CODEX_SUBAGENT_PROGRESS_MAX_CHARS,
    );
    return [
      subagentCompletedEvent({
        event,
        canonicalThreadId,
        presentation,
        summary,
        lifecycle: `child-turn-${payload.turn.status}`,
        rawPayload: {
          source: "codex.child.turnCompleted",
          status: payload.turn.status,
          errorPresent: summary !== undefined,
          childThreadIdHash: hashTextSha256(payload.threadId),
        },
      }),
    ];
  }

  if (event.method === "codex.subagent/threadStopped") {
    const payload = readRecordValue(event.payload);
    const threadId = readStringValue(payload?.threadId);
    const presentation = threadId
      ? makeSubagentPresentation({ threadId, status: "stopped" })
      : undefined;
    return presentation
      ? [
          subagentCompletedEvent({
            event,
            canonicalThreadId,
            presentation,
            summary: "Stopped",
            lifecycle: "child-thread-stopped",
            rawPayload: {
              source: "codex.child.threadStopped",
              childThreadIdHash: hashTextSha256(presentation.threadId),
            },
          }),
        ]
      : [];
  }

  return undefined;
}

const isProviderTaskOwner = Schema.is(ProviderTaskOwner);

function mapItemLifecycle(
  event: ProviderEvent,
  canonicalThreadId: ThreadId,
  lifecycle: "item.started" | "item.updated" | "item.completed",
): ProviderRuntimeEvent | undefined {
  const payload =
    readPayload(EffectCodexSchema.V2ItemStartedNotification, event.payload) ??
    readPayload(EffectCodexSchema.V2ItemCompletedNotification, event.payload);
  const item = payload?.item;
  if (!item || !payload) {
    return undefined;
  }
  if (item.type === "sleep") {
    // A native rest belongs to its exact foreground item and turn. Child
    // notifications can be routed to the same Cafe turn but cannot mark its
    // root as resting. Native start/completion own the lifetime, so retain
    // no predicted deadline or requested duration in presentation events.
    if (
      !isProviderTaskOwner(event.taskOwner) ||
      event.taskOwner.type !== "root" ||
      !event.turnId ||
      event.itemId !== item.id ||
      lifecycle === "item.updated" ||
      !(lifecycle === "item.started"
        ? readPayload(EffectCodexSchema.V2ItemStartedNotification, event.payload)
        : readPayload(EffectCodexSchema.V2ItemCompletedNotification, event.payload))
    )
      return undefined;
    return {
      ...runtimeEventBase(event, canonicalThreadId, { rawPayload: { itemType: "sleep" } }),
      type: lifecycle,
      payload: {
        itemType: "sleep",
        status: lifecycle === "item.started" ? "inProgress" : "completed",
        taskOwner: event.taskOwner,
      },
    };
  }
  const itemType = toCanonicalItemType(item.type);
  if (itemType === "unknown" && lifecycle !== "item.updated") {
    return undefined;
  }

  const web = item.type === "webSearch" ? readCodexWebActivity(item) : undefined;
  const detail = web ? web.detail : itemDetail(item);
  const title = web ? webActionTitles[web.action] : itemTitle(itemType, item);
  const status =
    lifecycle === "item.started"
      ? "inProgress"
      : lifecycle === "item.completed"
        ? "completed"
        : undefined;
  // This finite source owner was minted outside native payloads by the
  // admitted runtime route. Legacy/injected malformed evidence stays absent;
  // target threads and raw tool arguments never select a matching avatar.
  const taskOwner = isProviderTaskOwner(event.taskOwner) ? event.taskOwner : undefined;
  // This evidence must match the actual decoded native item/turn and admitted
  // source header. Raw item extras, receiver targets and parent routed turns
  // cannot mint compaction provenance. Legacy missing headers remain unknown.
  const codexCompactionObservation =
    itemType === "context_compaction" &&
    lifecycle !== "item.updated" &&
    taskOwner &&
    event.itemId === item.id
      ? readMatchingCodexCompactionObservationField(event, {
          phase: lifecycle === "item.started" ? "started" : "completed",
          nativeItemId: item.id,
          nativeTurnId: payload.turnId,
          sourceOwner: taskOwner,
        })
      : null;

  return {
    ...runtimeEventBase(
      event,
      canonicalThreadId,
      itemType === "review_entered" || itemType === "review_exited"
        ? { rawPayload: { itemType, reviewTextLength: "review" in item ? item.review.length : 0 } }
        : undefined,
    ),
    type: lifecycle,
    payload: {
      itemType,
      ...(taskOwner ? { taskOwner } : {}),
      ...(codexCompactionObservation ? { codexCompactionObservation } : {}),
      ...(status ? { status } : {}),
      ...(title ? { title } : {}),
      ...(detail ? { detail } : {}),
      ...(event.payload !== undefined &&
      itemType !== "review_entered" &&
      itemType !== "review_exited"
        ? {
            // Public partial replies share Cafe's commentary presentation.
            // Keep item completion separate from authoritative turn
            // completion, and never grant async-final question authority to
            // this new upstream phase.
            data: redactCodexImageGenerationMetadata(
              item.type === "agentMessage" && item.phase === "partial_answer"
                ? { ...payload, item: { ...item, phase: "commentary" } }
                : event.payload,
            ),
          }
        : {}),
    },
  };
}

function mapToRuntimeEvents(
  event: ProviderEvent,
  canonicalThreadId: ThreadId,
  autoCompactTokenLimit: number | undefined,
  nativeRetry: ProviderNativeRetryProgress | undefined,
): ReadonlyArray<ProviderRuntimeEvent> {
  if (event.method === "cafecode/childUsageAccounting") {
    const accounting = readPayload(UsageAccountingSnapshot, event.payload);
    if (!accounting) return [];
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId, { rawPayload: { kind: "child-usage" } }),
        type: "thread.usage-accounting.updated",
        payload: accounting,
      },
    ];
  }
  const subagentProjection = mapCodexSubagentProjection(event, canonicalThreadId, nativeRetry);
  if (subagentProjection !== undefined) {
    return subagentProjection;
  }

  if (event.kind === "error") {
    if (!event.message) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "runtime.error",
        payload: {
          message: event.message,
          class: "provider_error",
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
    ];
  }

  if (event.kind === "request") {
    if (event.method === "cafecode/interaction/request") {
      const interaction = readPayload(
        ProviderInteraction,
        readRecordValue(event.payload)?.interaction,
      );
      if (!interaction) return [];
      return [
        {
          ...runtimeEventBase(event, canonicalThreadId, { rawPayload: { lifecycle: "requested" } }),
          type: "user-input.requested",
          payload: { questions: [], isBlocking: true, interaction },
        },
      ];
    }
    if (event.method === "item/tool/requestUserInput") {
      const payload =
        readPayload(EffectCodexSchema.ServerRequest__ToolRequestUserInputParams, event.payload) ??
        readPayload(EffectCodexSchema.ToolRequestUserInputParams, event.payload);
      if (!payload) {
        return [];
      }
      const questions = toUserInputQuestions(payload.questions);
      if (!questions) {
        return [];
      }
      return [
        {
          ...runtimeEventBase(event, canonicalThreadId),
          type: "user-input.requested",
          payload: {
            questions,
            isBlocking: payload.isBlocking,
          },
        },
      ];
    }

    const terminalInputApproval = event.requestKind === "terminal-input";
    const humanCommandApproval =
      event.method === "item/commandExecution/requestApproval" &&
      readPayload(
        EffectCodexSchema.ServerRequest__CommandExecutionRequestApprovalParams,
        event.payload,
      )?.kind === "humanCommand";
    const requestType =
      event.requestKind !== undefined
        ? toRequestTypeFromKind(event.requestKind)
        : toRequestTypeFromMethod(event.method);
    const detail = (() => {
      switch (event.method) {
        case "item/commandExecution/requestApproval": {
          const payload = readPayload(
            EffectCodexSchema.ServerRequest__CommandExecutionRequestApprovalParams,
            event.payload,
          );
          if (terminalInputApproval) {
            return trimText(payload?.reason) ?? "Input to a running terminal";
          }
          return payload?.command ?? payload?.reason ?? undefined;
        }
        case "item/fileChange/requestApproval": {
          const payload = readPayload(
            EffectCodexSchema.ServerRequest__FileChangeRequestApprovalParams,
            event.payload,
          );
          return payload?.reason ?? undefined;
        }
        case "applyPatchApproval": {
          const payload = readPayload(
            EffectCodexSchema.ServerRequest__ApplyPatchApprovalParams,
            event.payload,
          );
          return payload?.reason ?? undefined;
        }
        case "execCommandApproval": {
          const payload = readPayload(
            EffectCodexSchema.ServerRequest__ExecCommandApprovalParams,
            event.payload,
          );
          return payload?.reason ?? payload?.command.join(" ");
        }
        case "item/tool/call": {
          const payload = readPayload(
            EffectCodexSchema.ServerRequest__DynamicToolCallParams,
            event.payload,
          );
          return payload?.tool ?? undefined;
        }
        default:
          return undefined;
      }
    })();

    return [
      {
        ...runtimeEventBase(
          event,
          canonicalThreadId,
          terminalInputApproval
            ? { rawPayload: summarizeCodexTerminalInputApprovalPayload(event.payload) }
            : undefined,
        ),
        type: "request.opened",
        payload: {
          requestType,
          // Codex requires a person to decide this exact action once. Existing
          // UI hints default to decline and omit any reusable-permission action;
          // the runtime independently enforces the one-time native callback.
          ...(humanCommandApproval ? { defaultToNo: true, suppressAlwaysAllowRule: true } : {}),
          ...(event.method === "item/commandExecution/requestApproval" &&
          readPayload(
            ProviderNetworkApproval,
            readRecordValue(event.payload)?.networkApprovalContext,
          )
            ? {
                networkApproval: readPayload(
                  ProviderNetworkApproval,
                  readRecordValue(event.payload)?.networkApprovalContext,
                )!,
              }
            : {}),
          ...(detail ? { detail } : {}),
          ...(!terminalInputApproval && event.payload !== undefined ? { args: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "item/requestApproval/decision" && event.requestId) {
    const payload = readPayload(ApprovalDecisionPayload, event.payload);
    const requestType =
      event.requestKind !== undefined
        ? toRequestTypeFromKind(event.requestKind)
        : toRequestTypeFromMethod(event.method);
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "request.resolved",
        payload: {
          requestType,
          ...(payload ? { decision: payload.decision } : {}),
          ...(event.payload !== undefined ? { resolution: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "cafecode/interaction/resolved" && event.requestId) {
    // Never journal credential-bearing form responses or authorization URLs.
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "user-input.resolved",
        payload: { answers: {} },
      },
    ];
  }
  if (event.method === "cafecode/interaction/unsupported") {
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "runtime.warning",
        payload: {
          message:
            "A provider interaction was declined because its form or permission request exceeds Cafe's supported safe limits.",
        },
      },
    ];
  }

  if (event.method === "session/connecting") {
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "session.state.changed",
        payload: {
          state: "starting",
          ...(event.message ? { reason: event.message } : {}),
        },
      },
    ];
  }

  if (event.method === "session/ready") {
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "session.state.changed",
        payload: {
          state: "ready",
          ...(event.message ? { reason: event.message } : {}),
        },
      },
    ];
  }

  if (event.method === "session/started") {
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "session.started",
        payload: {
          ...(event.message ? { message: event.message } : {}),
          ...(event.payload !== undefined ? { resume: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "session/exited" || event.method === "session/closed") {
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "session.exited",
        payload: {
          ...(event.message ? { reason: event.message } : {}),
          ...(event.method === "session/closed" ? { exitKind: "graceful" } : {}),
        },
      },
    ];
  }

  if (event.method === "thread/started") {
    const payload = readPayload(EffectCodexSchema.V2ThreadStartedNotification, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "thread.started",
        payload: {
          providerThreadId: payload.thread.id,
        },
      },
    ];
  }

  if (
    event.method === "thread/status/changed" ||
    event.method === "thread/archived" ||
    event.method === "thread/unarchived" ||
    event.method === "thread/closed" ||
    event.method === "thread/compacted"
  ) {
    const payload =
      event.method === "thread/status/changed"
        ? readPayload(EffectCodexSchema.V2ThreadStatusChangedNotification, event.payload)
        : undefined;
    return [
      {
        type: "thread.state.changed",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          state:
            event.method === "thread/archived"
              ? "archived"
              : event.method === "thread/closed"
                ? "closed"
                : event.method === "thread/compacted"
                  ? "compacted"
                  : payload
                    ? toThreadState(payload.status)
                    : "active",
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "thread/name/updated") {
    const payload = readPayload(EffectCodexSchema.V2ThreadNameUpdatedNotification, event.payload);
    return [
      {
        type: "thread.metadata.updated",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          ...(trimText(payload?.threadName) ? { name: trimText(payload?.threadName) } : {}),
          ...(payload
            ? {
                metadata: {
                  threadId: payload.threadId,
                  ...(payload.threadName !== undefined && payload.threadName !== null
                    ? { threadName: payload.threadName }
                    : {}),
                },
              }
            : {}),
        },
      },
    ];
  }

  if (event.method === "cafecode/computerUseChanged") {
    return [
      {
        type: "session.configured",
        ...runtimeEventBase(event, canonicalThreadId, { rawPayload: {} }),
        payload: { config: {}, computerUseChanged: true },
      },
    ];
  }
  if (event.method === "thread/settings/updated") {
    const payload = readPayload(
      EffectCodexSchema.V2ThreadSettingsUpdatedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    const sanitizedPayload = summarizeCodexThreadSettingsPayload(payload);
    const config = sanitizedPayload.threadSettings;

    return [
      {
        type: "session.configured",
        ...runtimeEventBase(event, canonicalThreadId, {
          rawPayload: sanitizedPayload,
        }),
        payload: {
          // Codex 0.144.3 makes app-server's effective thread settings the
          // resume authority. Preserve that state quietly for diagnostics,
          // without creating transcript/work-log noise like the upstream TUI.
          config,
        },
      },
    ];
  }

  if (event.method === "thread/tokenUsage/updated") {
    const payload = readPayload(
      EffectCodexSchema.V2ThreadTokenUsageUpdatedNotification,
      event.payload,
    );
    const normalizedUsage = payload
      ? normalizeCodexTokenUsage(
          payload.tokenUsage,
          autoCompactTokenLimit,
          event.responseGenerationMs,
        )
      : undefined;
    if (!normalizedUsage) {
      return [];
    }
    return [
      {
        type: "thread.token-usage.updated",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          usage: normalizedUsage,
        },
      },
    ];
  }

  if (event.method === "thread/goal/updated") {
    const goal = readCodexCanonicalGoal(event.payload, canonicalThreadId);
    if (!goal) {
      return [];
    }
    return [
      {
        type: "thread.goal.updated",
        ...runtimeEventBase(event, canonicalThreadId, {
          rawPayload: summarizeCodexGoalForRawPayload(goal),
        }),
        payload: {
          goal,
        },
      },
    ];
  }

  if (event.method === "thread/goal/cleared") {
    return [
      {
        type: "thread.goal.cleared",
        ...runtimeEventBase(event, canonicalThreadId, {
          rawPayload: {
            objectivePresent: false,
          },
        }),
        payload: {},
      },
    ];
  }

  if (event.method === "codex.aggregateTurn/completionDeferred") {
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "runtime.warning",
        payload: {
          message:
            event.message ?? "Codex root turn completed while routed subagent work remains active.",
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "codex.aggregateTurn/reopened") {
    if (!event.turnId) {
      return [];
    }
    const base = runtimeEventBase(event, canonicalThreadId);
    return [
      {
        ...base,
        turnId: event.turnId,
        type: "turn.started",
        payload: {},
      },
      {
        ...base,
        // One native provider notification intentionally fans out into a
        // lifecycle edge and a work-log warning. Provider-daemon replay is
        // idempotent by canonical eventId, so the warning needs its own stable
        // identity or the journal will correctly collapse it into the
        // preceding turn.started event.
        eventId: EventId.make(`${event.id}:aggregate-reopen-warning`),
        turnId: event.turnId,
        type: "runtime.warning",
        payload: {
          message:
            event.message ??
            "Live routed subagent output resumed after root completion; the aggregate turn is running again.",
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "codex.aggregateTurn/completed") {
    if (!event.turnId) {
      return [];
    }
    const payload = readRecordValue(event.payload);
    const stateValue = payload?.state;
    const state =
      stateValue === "failed" ||
      stateValue === "interrupted" ||
      stateValue === "cancelled" ||
      stateValue === "completed"
        ? stateValue
        : "completed";
    const errorMessage =
      typeof payload?.errorMessage === "string" ? trimText(payload.errorMessage) : undefined;
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        turnId: event.turnId,
        type: "turn.completed",
        payload: {
          state,
          ...(errorMessage ? { errorMessage } : {}),
        },
      },
    ];
  }

  if (event.method === "turn/started") {
    const turnId = event.turnId;
    if (!turnId) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        turnId,
        type: "turn.started",
        payload: {},
      },
    ];
  }

  if (event.method === "hook/started") {
    const payload = readPayload(EffectCodexSchema.V2HookStartedNotification, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "hook.started",
        payload: {
          hookId: payload.run.id,
          hookName: codexHookName(payload.run),
          hookEvent: payload.run.eventName,
        },
      },
    ];
  }

  if (event.method === "hook/completed") {
    const payload = readPayload(EffectCodexSchema.V2HookCompletedNotification, event.payload);
    if (!payload) {
      return [];
    }
    const output = codexHookOutput(payload.run);
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "hook.completed",
        payload: {
          hookId: payload.run.id,
          outcome: codexHookOutcome(payload.run.status),
          ...(output ? { output } : {}),
        },
      },
    ];
  }

  if (event.method === "item/autoApprovalReview/started") {
    const payload = readPayload(
      EffectCodexSchema.V2ItemGuardianApprovalReviewStartedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId, {
          rawPayload: summarizeCodexApprovalReviewPayload(event.payload),
        }),
        type: "task.started",
        payload: {
          taskId: codexApprovalReviewTaskId(payload.reviewId),
          taskType: "approval-review",
          description: "Automatic approval review started",
        },
      },
    ];
  }

  if (event.method === "item/autoApprovalReview/completed") {
    const payload = readPayload(
      EffectCodexSchema.V2ItemGuardianApprovalReviewCompletedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId, {
          rawPayload: summarizeCodexApprovalReviewPayload(event.payload),
        }),
        type: "task.completed",
        payload: {
          taskId: codexApprovalReviewTaskId(payload.reviewId),
          status: codexApprovalReviewCompletionStatus(payload.review.status),
          summary: codexApprovalReviewSummary(payload.review),
        },
      },
    ];
  }

  if (event.method === "autoApprovalReview/strictReviewRequired") {
    const payload = readPayload(
      EffectCodexSchema.V2StrictReviewRequiredNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "runtime.warning",
        payload: {
          // Codex TUI 0.149 keeps the active task running and displays this as
          // a safety-check status line. Cafe mirrors that lifecycle contract:
          // the notice is durable work-log context, never a turn transition.
          message:
            "Codex is running additional safety checks; some tool calls may take extra time.",
          detail: {
            startedAtMs: payload.startedAtMs,
          },
        },
      },
    ];
  }

  if (event.method === "codex.failedRoot/available") {
    // Native JSON cannot mint this outer runtime-owned marker. This narrow
    // confirmation is emitted only after the pending request's matching ACK
    // binds an early definitive terminal root to the same live context.
    if (event.nativeContextAvailable !== true) return [];
    const payload = readPayload(TurnCompletedPayload, event.payload);
    if (payload?.state !== "failed") return [];
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId, {
          rawPayload: { reason: "codex_failed_root_available" },
        }),
        type: "turn.completed",
        payload: { ...payload, nativeContextAvailable: true },
      },
    ];
  }

  if (event.method === "turn/completed") {
    const payload = readPayload(EffectCodexSchema.V2TurnCompletedNotification, event.payload);
    if (!payload) {
      return [];
    }
    const errorMessage = trimText(payload.turn.error?.message);
    const historyRecoveryRequired =
      errorMessage !== undefined && isCodexHistoryRecoveryRequiredError(errorMessage);
    // Classification includes Codex's exact remote-compaction error wrapper,
    // but a message/category cannot prove that a native context is available.
    // Only the outer runtime-owned marker below carries that separate proof.
    // Native retries and non-failed outcomes never authorize a continuation.
    const codexTransientFailure =
      payload.turn.status === "failed" && !historyRecoveryRequired
        ? classifyCodexTransientFailure(payload.turn.error)
        : undefined;
    return [
      {
        ...runtimeEventBase(
          event,
          canonicalThreadId,
          historyRecoveryRequired
            ? {
                rawPayload: { reason: "codex_history_tool_arguments_too_large" },
              }
            : undefined,
        ),
        type: "turn.completed",
        payload: {
          state: toTurnStatus(payload.turn.status),
          ...(errorMessage ? { errorMessage } : {}),
          ...(codexTransientFailure !== undefined ? { codexTransientFailure } : {}),
          ...(event.nativeContextAvailable === true
            ? { nativeContextAvailable: true as const }
            : {}),
        },
      },
    ];
  }

  if (event.method === "turn/aborted") {
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "turn.aborted",
        payload: {
          reason: event.message ?? "Turn aborted",
        },
      },
    ];
  }

  if (event.method === "turn/plan/updated") {
    const payload = readPayload(EffectCodexSchema.V2TurnPlanUpdatedNotification, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "turn.plan.updated",
        payload: {
          ...(trimText(payload.explanation) ? { explanation: trimText(payload.explanation) } : {}),
          plan: payload.plan.map((step) => ({
            step: trimText(step.step) ?? "step",
            status:
              step.status === "completed" || step.status === "inProgress" ? step.status : "pending",
          })),
        },
      },
    ];
  }

  if (event.method === "turn/diff/updated") {
    const payload = readPayload(EffectCodexSchema.V2TurnDiffUpdatedNotification, event.payload);
    if (!payload) {
      return [];
    }
    const summarizedPayload = summarizeCodexTurnDiffPayload(payload);
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId, {
          rawPayload: summarizedPayload,
        }),
        type: "turn.diff.updated",
        payload: {
          // Codex can emit very large full-worktree diffs many times during a
          // single long turn. Upstream CLI/TUI behavior treats these as
          // lightweight change/checkpoint signals; it does not force later user
          // input/progress through repeated multi-megabyte diff payloads. Keep a
          // bounded preview plus length/hash metadata in `raw` so diagnostics can
          // prove which diff Cafe saw without making provider-journal replay,
          // projection, debug snapshots, and renderer delivery pay for the full
          // body on every update.
          unifiedDiff: summarizedPayload.diffPreview as string,
        },
      },
    ];
  }

  if (event.method === "item/started") {
    const subagentEvents = mapCodexSubagentItemLifecycle(event, canonicalThreadId, "item.started");
    if (subagentEvents !== undefined) {
      return subagentEvents;
    }
    const started = mapItemLifecycle(event, canonicalThreadId, "item.started");
    return started ? [started] : [];
  }

  if (event.method === "item/completed") {
    const payload = readPayload(EffectCodexSchema.V2ItemCompletedNotification, event.payload);
    const item = payload?.item;
    if (!item) {
      return [];
    }
    const subagentEvents = mapCodexSubagentItemLifecycle(
      event,
      canonicalThreadId,
      "item.completed",
    );
    if (subagentEvents !== undefined) {
      return subagentEvents;
    }
    const itemType = toCanonicalItemType(item.type);
    if (itemType === "plan") {
      const detail = itemDetail(item);
      if (!detail) {
        return [];
      }
      return [
        {
          ...runtimeEventBase(event, canonicalThreadId),
          type: "turn.proposed.completed",
          payload: {
            planMarkdown: detail,
          },
        },
      ];
    }
    const completed = mapItemLifecycle(event, canonicalThreadId, "item.completed");
    return completed ? [completed] : [];
  }

  if (
    event.method === "item/reasoning/summaryPartAdded" ||
    event.method === "item/commandExecution/terminalInteraction"
  ) {
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "item.updated",
        payload: {
          ...(isProviderTaskOwner(event.taskOwner) ? { taskOwner: event.taskOwner } : {}),
          itemType:
            event.method === "item/reasoning/summaryPartAdded" ? "reasoning" : "command_execution",
          ...(event.payload !== undefined ? { data: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "item/plan/delta") {
    const payload = readPayload(EffectCodexSchema.V2PlanDeltaNotification, event.payload);
    const delta = event.textDelta ?? payload?.delta;
    if (!delta || delta.length === 0) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "turn.proposed.delta",
        payload: {
          delta,
        },
      },
    ];
  }

  if (event.method === "item/agentMessage/delta") {
    const payload = readPayload(EffectCodexSchema.V2AgentMessageDeltaNotification, event.payload);
    const delta = event.textDelta ?? payload?.delta;
    if (!delta || delta.length === 0) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "content.delta",
        payload: {
          streamKind: contentStreamKindFromMethod(event.method),
          delta,
        },
      },
    ];
  }

  if (event.method === "item/commandExecution/outputDelta") {
    const payload = readPayload(
      EffectCodexSchema.V2CommandExecutionOutputDeltaNotification,
      event.payload,
    );
    const delta = event.textDelta ?? payload?.delta;
    if (!delta || delta.length === 0) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "content.delta",
        payload: {
          streamKind: "command_output",
          delta,
        },
      },
    ];
  }

  if (event.method === "item/fileChange/outputDelta") {
    const payload = readPayload(
      EffectCodexSchema.V2FileChangeOutputDeltaNotification,
      event.payload,
    );
    const delta = event.textDelta ?? payload?.delta;
    if (!delta || delta.length === 0) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "content.delta",
        payload: {
          streamKind: "file_change_output",
          delta,
        },
      },
    ];
  }

  if (event.method === "item/reasoning/summaryTextDelta") {
    const payload = readPayload(
      EffectCodexSchema.V2ReasoningSummaryTextDeltaNotification,
      event.payload,
    );
    const delta = event.textDelta ?? payload?.delta;
    if (!delta || delta.length === 0) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "content.delta",
        payload: {
          streamKind: "reasoning_summary_text",
          delta,
          ...(payload ? { summaryIndex: payload.summaryIndex } : {}),
        },
      },
    ];
  }

  if (event.method === "item/reasoning/textDelta") {
    const payload = readPayload(EffectCodexSchema.V2ReasoningTextDeltaNotification, event.payload);
    const delta = event.textDelta ?? payload?.delta;
    if (!delta || delta.length === 0) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "content.delta",
        payload: {
          streamKind: "reasoning_text",
          delta,
          ...(payload ? { contentIndex: payload.contentIndex } : {}),
        },
      },
    ];
  }

  if (event.method === "item/mcpToolCall/progress") {
    const payload = readPayload(EffectCodexSchema.V2McpToolCallProgressNotification, event.payload);
    if (!payload || payload.turnId !== event.turnId || payload.itemId !== event.itemId) {
      return [];
    }
    // 0.180 can keep a single call open across many MCP task polls. Limit
    // work before redaction and never archive the original message twice.
    const summary = boundedSingleLine(
      redactProviderDiagnosticText(payload.message.slice(0, 1024)),
      240,
    );
    if (!summary) return [];
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId, { rawPayload: {} }),
        type: "tool.progress",
        payload: { summary },
      },
    ];
  }

  if (event.method === "serverRequest/resolved") {
    const payload = readPayload(
      EffectCodexSchema.V2ServerRequestResolvedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    const requestType = toRequestTypeFromKind(event.requestKind);
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "request.resolved",
        payload: {
          requestType,
          ...(event.payload !== undefined ? { resolution: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "item/tool/requestUserInput/answered") {
    const payload = readPayload(EffectCodexSchema.ToolRequestUserInputResponse, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "user-input.resolved",
        payload: {
          answers: toCanonicalUserInputAnswers(payload.answers),
          ...(readRecordValue(event.payload)?.autoResolved === true ? { autoResolved: true } : {}),
        },
      },
    ];
  }

  if (event.method === "model/rerouted") {
    const payload = readPayload(EffectCodexSchema.V2ModelReroutedNotification, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        type: "model.rerouted",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          fromModel: payload.fromModel,
          toModel: payload.toModel,
          reason: payload.reason,
        },
      },
    ];
  }

  if (event.method === "model/verification") {
    // The current protocol contains a fixed verification enum, not a trusted
    // URL. Surface the required action without persisting/opening provider
    // supplied URLs or treating this advisory as proof the turn has failed.
    const payload = readPayload(EffectCodexSchema.V2ModelVerificationNotification, event.payload);
    if (!payload?.verifications.includes("trustedAccessForCyber")) return [];
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "runtime.warning",
        payload: {
          message:
            "This model requires OpenAI Trusted Access verification. Complete verification in your OpenAI account or choose another model.",
        },
      },
    ];
  }

  if (event.method === "model/safetyBuffering/updated") {
    // Upstream Codex rust-v0.143.0 documents this as a transient notification
    // that is not persisted in rollout history. The TUI routes it to the
    // thread target and then intentionally no-ops it in the chat widget, so
    // Cafe decodes it for protocol compatibility but keeps it out of durable
    // work-log/debug activity.
    readPayload(EffectCodexSchema.V2ModelSafetyBufferingUpdatedNotification, event.payload);
    return [];
  }

  if (event.method === "turn/moderationMetadata") {
    // Codex 0.166.0 exposes this notification as experimental metadata. Cafe
    // deliberately keeps its arbitrary moderation details out of durable
    // work-log/debug activity. Native policy errors already follow Cafe's guarded
    // diagnostic path; upstream TUI recourse rendering is a separate UI choice.
    return [];
  }

  if (
    event.method === "thread/reverted" ||
    event.method === "thread/queue/changed" ||
    event.method === "project/changed" ||
    event.method === "thread/project/updated"
  ) {
    // Codex 0.149 exposes provider-native history, queue, and project metadata.
    // Cafe owns these concepts in its durable orchestration database and must
    // not let an informational app-server notification mutate that separate
    // state machine. The raw notification remains available in the bounded
    // native provider log for diagnostics.
    return [];
  }

  // Defense in depth for injected runtimes and historical daemon replay. The
  // current runtime drops this metadata before emitting a provider event.
  if (isCodexPrivateMetadataNotification(event.method ?? "")) {
    return [];
  }

  if (event.method === "deprecationNotice") {
    const payload = readPayload(EffectCodexSchema.V2DeprecationNoticeNotification, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        type: "deprecation.notice",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          summary: payload.summary,
          ...(trimText(payload.details) ? { details: trimText(payload.details) } : {}),
        },
      },
    ];
  }

  if (event.method === "configWarning") {
    const payload = readPayload(EffectCodexSchema.V2ConfigWarningNotification, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        type: "config.warning",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          summary: payload.summary,
          ...(trimText(payload.details) ? { details: trimText(payload.details) } : {}),
          ...(trimText(payload.path) ? { path: trimText(payload.path) } : {}),
          ...(payload.range !== undefined && payload.range !== null
            ? { range: payload.range }
            : {}),
        },
      },
    ];
  }

  if (event.method === "account/updated") {
    const payload = Option.getOrUndefined(
      decodeAccountUpdated(normalizeCodexAccountPlanPayload(event.method, event.payload)),
    );
    if (!payload) {
      return [];
    }
    return [
      {
        type: "account.updated",
        ...runtimeEventBase(event, canonicalThreadId, { rawPayload: payload }),
        payload: {
          account: payload,
        },
      },
    ];
  }

  if (event.method === "account/rateLimits/updated") {
    const payload = Option.getOrUndefined(
      decodeAccountRateLimitsUpdated(normalizeCodexAccountPlanPayload(event.method, event.payload)),
    );
    if (!payload) {
      return [];
    }
    return [
      {
        type: "account.rate-limits.updated",
        ...runtimeEventBase(event, canonicalThreadId, { rawPayload: payload }),
        payload: {
          rateLimits: payload,
        },
      },
    ];
  }

  if (
    event.method === "modelProvider/authRecoveryStarted" ||
    event.method === "modelProvider/authRecoveryCompleted"
  ) {
    const payload = readPayload(EffectCodexSchema.V2AuthRecoveryNotification, event.payload);
    if (!payload) {
      return [];
    }
    const phase = event.method === "modelProvider/authRecoveryStarted" ? "started" : "completed";
    const diagnostic = summarizeCodexAuthRecoveryPayload(phase);
    const taskId = makeCodexAuthRecoveryTaskId(payload.threadId, payload.turnId);
    if (phase === "started") {
      return [
        {
          type: "task.started",
          ...codexAuthRecoveryRuntimeEventBase(event, canonicalThreadId, diagnostic),
          payload: {
            // Upstream requires the native thread/turn tuple on both
            // notifications. Its domain-separated digest pairs the lifecycle
            // without retaining either cursor, the provider name, or the
            // provider-authored message in Cafe's task key.
            taskId,
            taskType: "provider-auth-recovery",
            description: "Codex is refreshing model-provider credentials.",
          },
        },
      ];
    }
    return [
      {
        type: "task.completed",
        ...codexAuthRecoveryRuntimeEventBase(event, canonicalThreadId, diagnostic),
        payload: {
          taskId,
          status: "completed",
          summary: "Codex refreshed model-provider credentials.",
        },
      },
    ];
  }

  if (event.method === "mcpServer/oauthLogin/completed") {
    const payload = readPayload(
      EffectCodexSchema.V2McpServerOauthLoginCompletedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        type: "mcp.oauth.completed",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          success: payload.success,
          name: payload.name,
          ...(payload.threadId !== undefined ? { providerThreadId: payload.threadId } : {}),
          ...(trimText(payload.error) ? { error: trimText(payload.error) } : {}),
        },
      },
    ];
  }

  if (event.method === "mcpServer/startupStatus/updated") {
    const payload = readPayload(
      EffectCodexSchema.V2McpServerStatusUpdatedNotification,
      event.payload,
    );
    // The startup row is keyed by server name. An environment registration
    // with the same name has a separate lifecycle and cannot update this row.
    if (!payload || (payload.environmentId !== undefined && payload.environmentId !== null)) {
      return [];
    }

    const serverName = trimText(payload.name) ?? "MCP server";
    const error = trimText(payload.error);
    const description =
      payload.status === "failed"
        ? `Codex MCP server '${serverName}' failed to start.`
        : payload.status === "cancelled"
          ? `Codex MCP server '${serverName}' startup was cancelled.`
          : payload.status === "ready"
            ? `Codex MCP server '${serverName}' is ready.`
            : `Codex MCP server '${serverName}' is starting.`;
    const detail = {
      name: payload.name,
      status: payload.status,
      ...(payload.threadId !== undefined ? { providerThreadId: payload.threadId } : {}),
      ...(payload.failureReason !== undefined ? { failureReason: payload.failureReason } : {}),
      ...(error ? { error } : {}),
    };
    const base = runtimeEventBase(event, canonicalThreadId);

    return [
      {
        type: "task.progress",
        ...base,
        payload: {
          taskId: RuntimeTaskId.make(`codex-mcp-startup:${payload.name}`),
          description,
          usage: detail,
        },
      },
      ...(payload.status === "failed"
        ? [
            {
              type: "runtime.warning" as const,
              ...base,
              payload: {
                message: error ?? description,
                detail,
              },
            },
          ]
        : []),
    ];
  }

  if (event.method === "mcpServer/event/stream/notification") {
    // Codex 0.150 exposes this only for an explicitly started experimental MCP
    // event subscription. Cafe does not create those subscriptions. Do not
    // persist arbitrary nested MCP notifications until Cafe owns an
    // authenticated, bounded consumer for that surface.
    return [];
  }

  if (
    event.method === "thread/realtime/item/started" ||
    event.method === "thread/realtime/item/transcript/delta" ||
    event.method === "thread/realtime/item/completed"
  ) {
    // The 0.150 realtime timeline carries transcript text and promoted item
    // metadata. Cafe intentionally does not advertise realtime yet, so decode
    // and route these notifications at the protocol boundary but keep them out
    // of durable chat/work-log state until a dedicated playback UX exists.
    return [];
  }

  if (event.method === "thread/realtime/started") {
    const payload = readPayload(
      EffectCodexSchema.V2ThreadRealtimeStartedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        type: "thread.realtime.started",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          realtimeSessionId: payload.realtimeSessionId ?? undefined,
        },
      },
    ];
  }

  if (event.method === "thread/realtime/itemAdded") {
    const payload = readPayload(
      EffectCodexSchema.V2ThreadRealtimeItemAddedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        type: "thread.realtime.item-added",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          item: payload.item,
        },
      },
    ];
  }

  if (event.method === "thread/realtime/outputAudio/delta") {
    const payload = readPayload(
      EffectCodexSchema.V2ThreadRealtimeOutputAudioDeltaNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        type: "thread.realtime.audio.delta",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          audio: payload.audio,
        },
      },
    ];
  }

  if (event.method === "thread/realtime/error") {
    const payload = readPayload(EffectCodexSchema.V2ThreadRealtimeErrorNotification, event.payload);
    const message = payload?.message ?? event.message ?? "Realtime error";
    return [
      {
        type: "thread.realtime.error",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          message,
        },
      },
    ];
  }

  if (event.method === "thread/realtime/closed") {
    const payload = readPayload(
      EffectCodexSchema.V2ThreadRealtimeClosedNotification,
      event.payload,
    );
    return [
      {
        type: "thread.realtime.closed",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          reason: payload?.reason ?? event.message,
        },
      },
    ];
  }

  if (event.method === "error" || event.method === "codex.subagent/error") {
    const payload = readPayload(EffectCodexSchema.V2ErrorNotification, event.payload);
    const message = payload?.error.message ?? event.message ?? "Provider runtime error";
    const willRetry = payload?.willRetry === true;
    const isSubagentError = event.method === "codex.subagent/error";
    // Only the runtime's proven, already-normalized root error earns this
    // finite handling. Never reinterpret raw child/stale provider text here.
    const historyRecoveryRequired =
      !isSubagentError && isCodexHistoryRecoveryRequiredError(message);
    return [
      {
        type: willRetry || isSubagentError ? "runtime.warning" : "runtime.error",
        ...runtimeEventBase(
          event,
          canonicalThreadId,
          historyRecoveryRequired
            ? {
                rawPayload: { reason: "codex_history_tool_arguments_too_large" },
              }
            : undefined,
        ),
        payload: {
          message: willRetry ? "Provider reconnecting" : message,
          ...(willRetry && nativeRetry ? { nativeRetry } : {}),
          ...(!willRetry && !isSubagentError ? { class: "provider_error" as const } : {}),
          ...(willRetry
            ? { detail: { willRetry: true } }
            : !historyRecoveryRequired && event.payload !== undefined
              ? { detail: redactCodexFailureDiagnosticPayload(event.method, event.payload) }
              : {}),
        },
      },
    ];
  }

  if (
    event.method === "codex.turnStart/noRuntimeEventYet" ||
    event.method === "codex.turnSteer/noProviderItemYet" ||
    event.method === "codex.turnProgress/stillInProgressAfterSnapshotPolling"
  ) {
    const steerClientCorrelationId =
      event.method === "codex.turnSteer/noProviderItemYet"
        ? codexSteerClientCorrelationIdFromEvent(event)
        : undefined;
    const diagnosticPayload =
      steerClientCorrelationId === undefined
        ? event.payload
        : sanitizeCodexSteerDiagnostics(event, steerClientCorrelationId);
    return [
      {
        type: "runtime.warning",
        ...runtimeEventBase(event, canonicalThreadId, {
          rawPayload: diagnosticPayload ?? {},
        }),
        payload: {
          message:
            event.message ??
            (event.method === "codex.turnStart/noRuntimeEventYet"
              ? "Codex app-server accepted turn/start but has not emitted a turn event yet."
              : event.method === "codex.turnSteer/noProviderItemYet"
                ? "Codex app-server accepted turn/steer but has not emitted the steer user message yet."
                : "Codex still reports the active turn as in progress after delayed snapshot polling."),
          ...(diagnosticPayload !== undefined ? { detail: diagnosticPayload } : {}),
        },
      },
    ];
  }

  if (event.method === "codex.turnStart/accepted") {
    return [
      {
        type: "task.progress",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          taskId: RuntimeTaskId.make(`codex-turn-start:${event.turnId ?? event.id}`),
          description: event.message ?? "Codex app-server accepted turn/start.",
          ...(event.payload !== undefined ? { usage: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "codex.turnSteer/accepted") {
    const clientCorrelationId = codexSteerClientCorrelationIdFromEvent(event);
    const diagnostics = sanitizeCodexSteerDiagnostics(event, clientCorrelationId);
    return [
      {
        type: "task.progress",
        ...runtimeEventBase(event, canonicalThreadId, { rawPayload: diagnostics }),
        payload: {
          taskId: RuntimeTaskId.make(`codex-turn-steer:${clientCorrelationId}`),
          description: event.message ?? "Codex app-server accepted turn/steer.",
          usage: diagnostics,
        },
      },
    ];
  }

  if (
    event.method === "codex.turnSteer/processingStarted" ||
    event.method === "codex.turnSteer/processingObserved"
  ) {
    const clientCorrelationId = codexSteerClientCorrelationIdFromEvent(event);
    const diagnostics = sanitizeCodexSteerDiagnostics(event, clientCorrelationId);
    return [
      {
        type: "task.progress",
        ...runtimeEventBase(event, canonicalThreadId, { rawPayload: diagnostics }),
        payload: {
          taskId: RuntimeTaskId.make(`codex-turn-steer-processing:${clientCorrelationId}`),
          description:
            event.message ??
            (event.method === "codex.turnSteer/processingObserved"
              ? "Codex app-server observed the correlated user message after recovery."
              : "Codex app-server began processing turn/steer."),
          usage: diagnostics,
        },
      },
    ];
  }

  if (event.method === "codex.turnSteer/retryAfterActiveTurnMismatch") {
    return [
      {
        type: "task.progress",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          taskId: RuntimeTaskId.make(`codex-turn-steer-retry:${event.turnId ?? event.id}`),
          description:
            event.message ??
            "Codex app-server reported a newer active turn; Cafe retried turn/steer with that turn id.",
          ...(event.payload !== undefined ? { usage: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "codex.transportPolicy/applied") {
    return [
      {
        type: "task.progress",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          taskId: RuntimeTaskId.make(`codex-transport-policy:${event.id}`),
          description:
            event.message ??
            "Codex app-server started with Responses WebSockets disabled after fallback.",
          ...(event.payload !== undefined ? { usage: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "warning" || event.method === "guardianWarning") {
    const guardianPayload =
      event.method === "guardianWarning"
        ? readPayload(EffectCodexSchema.V2GuardianWarningNotification, event.payload)
        : undefined;
    const message =
      guardianPayload?.message ?? readPayloadMessage(event) ?? "Codex runtime warning";
    return [
      {
        type: "runtime.warning",
        ...runtimeEventBase(
          event,
          canonicalThreadId,
          event.method === "warning" ? { rawPayload: {} } : undefined,
        ),
        payload: {
          message,
          ...(event.method === "guardianWarning" && event.payload !== undefined
            ? { detail: event.payload }
            : {}),
        },
      },
    ];
  }

  if (event.method === "process/stderr") {
    if (isCodexResponsesWebsocketStderrDiagnostic(event)) {
      return [];
    }
    if (isCodexLowValueMetadataStderrWarning(event)) {
      return [];
    }
    const message = event.message ?? "Codex process stderr";
    // Keep generic stderr diagnostic output as a non-fatal warning. Actual provider failure
    // still comes from Codex's structured `error` notification with `willRetry: false`,
    // process exit, or terminal turn events.
    return [
      {
        type: "runtime.warning",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          message,
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "windows/worldWritableWarning") {
    if (!readPayload(EffectCodexSchema.V2WindowsWorldWritableWarningNotification, event.payload)) {
      return [];
    }
    return [
      {
        type: "runtime.warning",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          message: event.message ?? "Windows world-writable warning",
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "windowsSandbox/setupCompleted") {
    const payload = readPayload(
      EffectCodexSchema.V2WindowsSandboxSetupCompletedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    const successMessage = event.message ?? "Windows sandbox setup completed";
    const failureMessage = event.message ?? "Windows sandbox setup failed";

    return [
      {
        type: "session.state.changed",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          state: payload.success === false ? "error" : "ready",
          reason: payload.success === false ? failureMessage : successMessage,
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
      ...(payload.success === false
        ? [
            {
              type: "runtime.warning" as const,
              ...runtimeEventBase(event, canonicalThreadId),
              payload: {
                message: failureMessage,
                ...(event.payload !== undefined ? { detail: event.payload } : {}),
              },
            },
          ]
        : []),
    ];
  }

  return [];
}

/**
 * Build a Codex provider adapter bound to a specific `CodexSettings` payload.
 *
 * The adapter is a captured closure over `codexConfig` — the `binaryPath` and
 * `homePath` are read from that payload, not from `ServerSettingsService`.
 * This is what makes multi-instance routing possible: each `ProviderInstance`
 * in the registry owns its own closure with its own config, so two Codex
 * instances with different `homePath`s cannot step on each other.
 */
export const makeCodexAdapter = Effect.fn("makeCodexAdapter")(function* (
  codexConfig: CodexSettings,
  options?: CodexAdapterLiveOptions,
) {
  const boundInstanceId = options?.instanceId ?? ProviderInstanceId.make("codex");
  const getRequestRouting = Effect.fn("CodexAdapter.getRequestRouting")(function* (
    selection: ModelSelection | undefined,
  ) {
    const models = options?.getModels ? yield* options.getModels() : undefined;
    const daybreak = resolveCodexDaybreak(selection, boundInstanceId, models);
    const tier = resolveCodexServiceTier(selection, boundInstanceId, models);
    const cached = { daybreak, tier };
    if (!daybreak.error && !tier.error) return cached;
    if (selection?.instanceId !== boundInstanceId || !options?.refreshModels) return cached;

    // The picker can discover Fast while the detached daemon still has the
    // Standard-only fallback. Both routing controls must use one catalogue
    // from this instance. Never borrow picker data or retry a submitted turn.
    // Malformed requests and an unsupported explicit Off stay inert even
    // when the other selection would otherwise trigger a metadata read.
    if (tier.error && !tier.missingFromCatalog) return cached;
    if (daybreak.error) {
      const program = getModelSelectionStringOptionValue(selection, "cyberAccessProgram");
      if (program !== "daybreakBlue" && program !== "daybreakRed") return cached;
    }

    // Share the driver's bounded, single-flight model/list request. Even
    // previously accepted controls must pass against this same result.
    const refreshed = yield* options.refreshModels();
    return {
      daybreak: resolveCodexDaybreak(selection, boundInstanceId, refreshed),
      tier: resolveCodexServiceTier(
        selection,
        boundInstanceId,
        refreshed,
        tier.missingFromCatalog ? "recheck-missing-tier" : "initial",
      ),
    };
  });
  // Capture one admitted own scalar for this immutable adapter owner. An
  // inherited setting or accessor cannot supply opening policy, and later
  // config-object mutation cannot make usage describe a different request.
  const autoCompactTokenLimit = readCodexAutoCompactTokenLimit(codexConfig);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverConfig = yield* Effect.service(ServerConfig);
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  // Production provider owners already supply their durable SQLite client.
  // A missing client (for example a deliberately isolated adapter fixture)
  // must reject safety operations rather than silently turn off the guard.
  const historySafety = Option.isSome(sql)
    ? yield* makeCodexHistorySafetyStore.pipe(Effect.provideService(SqlClient.SqlClient, sql.value))
    : undefined;
  const transportPolicyPath = path.join(serverConfig.stateDir, CODEX_TRANSPORT_POLICY_FILENAME);
  const transportPolicyKey = codexTransportPolicyKey({
    instanceId: boundInstanceId,
    binaryPath: codexConfig.binaryPath,
    ...(codexConfig.homePath ? { homePath: codexConfig.homePath } : {}),
  });
  const transportPolicyPersistenceEnabled = isCodexTransportPolicyPersistenceEnabled(
    options?.environment ?? process.env,
  );
  const initialTransportPolicy = transportPolicyPersistenceEnabled
    ? yield* loadCodexTransportPolicy(transportPolicyPath, transportPolicyKey)
    : undefined;
  const transportPolicyRef = yield* Ref.make<CodexTransportPolicyEntry | undefined>(
    initialTransportPolicy,
  );
  const nativeEventLogger =
    options?.nativeEventLogger ??
    (options?.nativeEventLogPath !== undefined
      ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
          stream: "native",
        })
      : undefined);
  const managedNativeEventLogger =
    options?.nativeEventLogger === undefined ? nativeEventLogger : undefined;
  const runtimeEventQueue = yield* Queue.unbounded<ProviderRuntimeEvent>();
  const sessions = new Map<ThreadId, CodexAdapterSessionContext>();
  const adapterScope = yield* Effect.service(Scope.Scope);
  // One finite private reservation per chat. Live/uncertain ownership is never
  // evicted to admit a competitor; an absent old capability always refuses.
  const recoveryPreparations = new Map<ThreadId, CodexFailedRootPreparationReservation>();
  const MAX_RECOVERY_PREPARATIONS = 256;
  const preparationIdentity = (reservation: CodexFailedRootPreparationReservation) => ({
    threadId: reservation.request.threadId,
    attemptId: reservation.attemptId,
    requestCommitment: reservation.requestCommitment,
    preparationSequence: reservation.preparationSequence,
  });
  const signalPreparationFiber = (fiber: Fiber.Fiber<unknown, unknown> | undefined) =>
    Effect.sync(() => fiber?.interruptUnsafe());
  const signalAndJoinPreparation = (reservation: CodexFailedRootPreparationReservation) =>
    Effect.gen(function* () {
      yield* signalPreparationFiber(reservation.timer);
      yield* signalPreparationFiber(reservation.fiber);
      yield* Deferred.await(reservation.timerCompletion);
      yield* Deferred.await(reservation.workerCompletion);
    });
  const forkPreparationFiber = (
    work: Effect.Effect<void>,
    completion: Deferred.Deferred<Exit.Exit<unknown, unknown>>,
    onCompleted?: () => void,
  ) =>
    Effect.withFiber((self) => {
      // Bootstrap is uninterruptible until this stable observer is installed;
      // actual work then regains its original interruptibility. Immediate start
      // reaches this hook before the qualified scheduler's scope-interruption
      // observer. Never unregister during delivery: the pinned runtime iterates
      // its observer array in place. Controls await only the shared Deferred.
      self.addObserver((exit) => {
        onCompleted?.();
        // Exit is itself an Effect. Store it AS A SUCCESS VALUE so an interrupt
        // cannot interrupt a waiter or change this shared completion's meaning.
        Deferred.doneUnsafe(completion, Effect.succeed(exit));
      });
      return Effect.interruptible(work);
    }).pipe(Effect.forkIn(adapterScope, { startImmediately: true, uninterruptible: true }));
  const retireRecoveryPreparation = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const current = sessions.get(threadId);
      if (current) current.recoveryControlEpoch = Symbol();
      const reservation = recoveryPreparations.get(threadId);
      if (!reservation) return;
      // Revoke synchronously, before joining a possibly uninterruptible native
      // acquisition. Its eventual completion cannot publish a usable permit.
      reservation.retired = true;
      reservation.retainedContext.recoveryControlEpoch = Symbol();
      reservation.result = {
        ...preparationIdentity(reservation),
        state: "retired",
        phase: "retired",
      };
      yield* signalAndJoinPreparation(reservation);
      const prepared = reservation.preparedContext;
      if (prepared?.retirementStarted) {
        // Removal from the session map precedes native/scope cleanup. Manual
        // start/send/Stop must join this exact existing retirement too, rather
        // than treating an absent map entry as permission for a competitor.
        // This wait neither begins retirement nor touches a newer map owner.
        const closed = yield* Deferred.await(prepared.retirementCompletion);
        if (Exit.isFailure(closed)) return yield* Effect.failCause(closed.cause);
      }
    });
  // A detail click is read-only but still spawns a short-lived app-server when
  // the root is not already live. Bound that resource amplification per
  // configured adapter; retries remain safe and deterministic.
  const transientSubagentHistoryReadSemaphore = yield* Semaphore.make(1);
  const prepareRuntimeHome = options?.prepareRuntimeHome ?? Effect.void;

  const prepareRuntimeHomeForSession = Effect.fn("CodexAdapter.prepareRuntimeHomeForSession")(
    function* (threadId: ThreadId, operation: string) {
      yield* prepareRuntimeHome.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterProcessError({
              provider: PROVIDER,
              threadId,
              detail: `Failed to refresh Codex home before ${operation}: ${
                cause instanceof Error ? cause.message : String(cause)
              }`,
              cause,
            }),
        ),
      );
    },
  );

  const prepareRuntimeHomeForRequest = Effect.fn("CodexAdapter.prepareRuntimeHomeForRequest")(
    function* (threadId: ThreadId, method: string) {
      yield* prepareRuntimeHome.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterRequestError({
              provider: PROVIDER,
              method,
              detail: `Failed to refresh Codex home before ${method}: ${
                cause instanceof Error ? cause.message : String(cause)
              }`,
              cause,
            }),
        ),
      );
    },
  );

  const disableResponsesWebsocketsFromEvent = (event: ProviderEvent): Effect.Effect<void> =>
    Effect.gen(function* () {
      const observedAt = DateTime.formatIso(yield* DateTime.now);
      if (!transportPolicyPersistenceEnabled) {
        // Upstream Codex 0.143.0 keeps Responses WebSocket fallback as
        // session-scoped runtime state: the built-in OpenAI provider still has
        // `supports_websockets = true`, and the fallback flag sticks inside the
        // live session after the official warning. Cafe used to persist this
        // across backend/app-server restarts, which meant a single historical
        // disconnect could permanently launch future Codex sessions with a
        // Cafe-scoped HTTP-only provider. That diverges from the TUI and can
        // make current-provider behavior impossible to compare with upstream.
        yield* Effect.logWarning("codex.transportPolicy.responsesWebsocketsFallbackObserved", {
          instanceId: boundInstanceId,
          reason: CODEX_WEBSOCKET_FALLBACK_REASON,
          observedAt,
          threadId: event.threadId,
          turnId: event.turnId,
          eventId: event.id,
          persistence: "disabled",
          semantics:
            "Cafe matches upstream Codex TUI by leaving fallback scoped to the live app-server session. Set CAFE_CODE_PERSIST_CODEX_HTTP_FALLBACK=1 only for local diagnostics that intentionally force future launches onto HTTPS.",
        });
        return;
      }

      const previous = yield* Ref.get(transportPolicyRef);
      const next: CodexTransportPolicyEntry = {
        responsesWebsockets: "disabled",
        reason: CODEX_WEBSOCKET_FALLBACK_REASON,
        observedAt,
        source: "codex.app-server",
        lastEventId: event.id,
        lastThreadId: event.threadId,
        ...(event.turnId ? { lastTurnId: event.turnId } : {}),
        failureCount: (previous?.failureCount ?? 0) + 1,
      };

      yield* Ref.set(transportPolicyRef, next);
      yield* Effect.try({
        try: () => persistCodexTransportPolicy(path, transportPolicyPath, transportPolicyKey, next),
        catch: (cause) => new CodexTransportPolicyFileError({ cause }),
      }).pipe(
        Effect.tap(() =>
          Effect.logWarning("codex.transportPolicy.responsesWebsocketsDisabled", {
            instanceId: boundInstanceId,
            reason: next.reason,
            observedAt,
            threadId: event.threadId,
            turnId: event.turnId,
            eventId: event.id,
          }),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("codex.transportPolicy.persistFailed", {
            instanceId: boundInstanceId,
            filePath: transportPolicyPath,
            detail: cause.message,
          }),
        ),
      );

      const session = sessions.get(event.threadId);
      if (
        session &&
        !session.stopped &&
        !session.transportPolicyApplied &&
        (session.subagentRuntimeId === undefined ||
          session.subagentRuntimeId === event.subagentRuntimeId)
      ) {
        // Codex should switch this in-flight app-server session to HTTP after
        // emitting the official fallback warning, but older already-running
        // sessions can still surface later reconnect warnings. Retiring only
        // after the terminal turn event preserves the current response while
        // making the next provider turn resume under Cafe's persisted
        // `supports_websockets = false` launch policy.
        session.pendingTransportPolicyRetirement = {
          fallbackEventId: event.id,
          observedAt,
          reason: next.reason ?? CODEX_WEBSOCKET_FALLBACK_REASON,
        };
        yield* Effect.logWarning("codex.transportPolicy.sessionRetirePending", {
          instanceId: boundInstanceId,
          threadId: event.threadId,
          turnId: event.turnId,
          eventId: event.id,
          reason: session.pendingTransportPolicyRetirement.reason,
        });
      }
    });

  const retireSessionContext = (session: CodexAdapterSessionContext) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (session.retirementStarted) {
          // A bridge joining external cleanup must remain interruptible: the
          // cleanup owner closes that bridge's scope before publishing completion.
          const exit = yield* restore(Deferred.await(session.retirementCompletion));
          if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
          return;
        }
        // Set ownership before the first await. All retirement callers share
        // this exact completion; an old bridge never deletes a replacement row.
        session.retirementStarted = true;
        session.stopped = true;
        if (sessions.get(session.threadId) === session) {
          sessions.delete(session.threadId);
        }
        const exit = yield* Effect.gen(function* () {
          // Revoke management authority before the exact native owner retires.
          yield* session.managementBinding?.dispose ?? Effect.void;
          yield* disposeSchedulingSession(session.schedulingBinding);
          yield* disposeVisualizationSession(session.visualizationBinding);
          yield* session.runtime.close;
        }).pipe(
          // Earlier exact-owner revocation/native close can fail. Always join
          // this same session scope, including its bridge and held bindings,
          // while preserving the original and finalizer causes together. Scope
          // success alone never converts uncertain native exit into proof.
          Effect.ensuring(Scope.close(session.scope, Exit.void)),
          Effect.exit,
        );
        session.retirementCleanupJoined = Exit.isSuccess(exit);
        yield* Deferred.succeed(session.retirementCompletion, exit);
        if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
      }),
    );

  const retireSession = Effect.fn("CodexAdapter.retireSession")(function* (
    threadId: ThreadId,
    reason: string,
    diagnosticName: string,
    expectedRuntimeId?: ProviderSession["subagentRuntimeId"],
    requireExactOwner = false,
  ) {
    const session = sessions.get(threadId);
    if (
      !session ||
      (expectedRuntimeId !== undefined && session.subagentRuntimeId !== expectedRuntimeId) ||
      (requireExactOwner &&
        session.subagentRuntimeId !== undefined &&
        session.subagentRuntimeId !== expectedRuntimeId)
    ) {
      return;
    }
    yield* retireSessionContext(session);
    yield* Effect.logWarning(diagnosticName, {
      threadId,
      reason,
    });

    yield* Effect.forkChild(
      Effect.yieldNow.pipe(Effect.andThen(Fiber.interrupt(session.eventFiber).pipe(Effect.ignore))),
    );
  });

  const retireExitedSession = (
    threadId: ThreadId,
    reason: string,
    expectedRuntimeId?: ProviderSession["subagentRuntimeId"],
  ): Effect.Effect<void> =>
    retireSession(
      threadId,
      reason,
      "codex.session.retired-after-runtime-exit",
      expectedRuntimeId,
      true,
    );

  const retireSessionAfterTransportFallback = (
    threadId: ThreadId,
    reason: string,
    expectedRuntimeId?: ProviderSession["subagentRuntimeId"],
  ): Effect.Effect<void> =>
    retireSession(
      threadId,
      reason,
      "codex.session.retired-after-transport-fallback",
      expectedRuntimeId,
      true,
    );

  const startSessionWithPolicy = (
    input: Parameters<CodexAdapterShape["startSession"]>[0],
    retainedPolicy?: CodexOpeningPolicy,
    requireExactResume?: true,
    recoveryPreparation?: CodexFailedRootPreparationReservation,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const assertPreparation = () =>
          Effect.gen(function* () {
            if (recoveryPreparation === undefined) return;
            const now = yield* Clock.currentTimeMillis;
            if (
              recoveryPreparations.get(input.threadId) !== recoveryPreparation ||
              recoveryPreparation.retired ||
              recoveryPreparation.retainedContext.recoveryControlEpoch !==
                recoveryPreparation.originControlEpoch
            )
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "session/start",
                detail: "The private Codex recovery opening was retired before completion.",
              });
            if (recoveryPreparation.expired || now >= recoveryPreparation.deadlineMs) {
              recoveryPreparation.expired = true;
              recoveryPreparation.result = {
                ...preparationIdentity(recoveryPreparation),
                state: "uncertain",
                phase: "retiring-opening",
              };
              return yield* Effect.interrupt;
            }
          });
        yield* assertPreparation();
        if (input.provider !== undefined && input.provider !== PROVIDER) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
          });
        }

        const { daybreak, tier } = yield* getRequestRouting(input.modelSelection);
        yield* assertPreparation();
        if (daybreak.error)
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: daybreak.error,
          });
        if (tier.error)
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: tier.error,
          });
        const existing = sessions.get(input.threadId);
        // Validate and qualify before any close/retirement. A null Reset is a
        // Cafe control value only; native start/resume receives an omitted key.
        const contextWindowOverride = input.codexContextWindowOverride ?? null;
        // Cold recovery may resume through a different installed CLI or a
        // later model. Preserve the original opening's omission as well as
        // its number, but never replay a percentage into an unqualified CLI.
        const { postTurnCompactThresholdPercent: retainedPercent, ...retainedOpening } =
          retainedPolicy ?? {};
        const percentage = retainedPolicy ? retainedPercent : input.codexPostTurnPercent;
        if (
          contextWindowOverride !== null &&
          (!validCodexContextWindowOverride(contextWindowOverride) ||
            !options?.getCodexContextWindowSupport?.())
        ) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: "This Codex runtime does not support the requested context-window override.",
          });
        }
        const maxConcurrentSubagents = yield* Effect.try({
          try: () =>
            resolveConfiguredSubagentLimit(
              input.maxConcurrentSubagents,
              codexConfig.maxConcurrentSubagents,
            ),
          catch: () =>
            new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "startSession",
              issue: "Subagent concurrency must be an integer between 1 and 64.",
            }),
        });
        const upgradesChatAccess =
          existing !== undefined &&
          existing.startInput.runtimeMode !== "full-access" &&
          input.runtimeMode === "full-access";
        if (
          input.requireIdleForSubagentLimitChange ||
          input.requireIdleForCodexContextWindowChange ||
          upgradesChatAccess
        ) {
          if (
            (input.requireIdleForSubagentLimitChange &&
              !options?.getSubagentConcurrencySupport?.()) ||
            (input.requireIdleForCodexContextWindowChange &&
              !options?.getCodexContextWindowSupport?.()) ||
            (existing &&
              !existing.stopped &&
              (!existing.runtime.closeIfIdle || !(yield* existing.runtime.closeIfIdle)))
          ) {
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "session/reconfigure",
              remoteErrorTag: input.requireIdleForCodexContextWindowChange
                ? "codex-context-window-active"
                : input.requireIdleForSubagentLimitChange
                  ? "subagent-concurrency-active"
                  : "chat-access-upgrade-active",
              detail:
                "Provider configuration cannot change while provider work is active or uncertain.",
            });
          }
        }
        if (existing && !existing.stopped) {
          yield* Effect.suspend(() => stopSessionInternal(existing));
        }

        yield* prepareRuntimeHomeForSession(input.threadId, "startSession");
        yield* assertPreparation();

        let sessionScopeTransferred = false;
        const sessionScope = yield* Effect.acquireRelease(
          Scope.make("sequential").pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (recoveryPreparation) {
                  recoveryPreparation.openingScopeOwned = true;
                  recoveryPreparation.openingScopeCleanupJoined = false;
                }
              }),
            ),
          ),
          (scope) =>
            sessionScopeTransferred
              ? Effect.void
              : Scope.close(scope, Exit.void).pipe(
                  Effect.onExit((exit) =>
                    Effect.sync(() => {
                      if (recoveryPreparation)
                        recoveryPreparation.openingScopeCleanupJoined = Exit.isSuccess(exit);
                    }),
                  ),
                ),
        );
        const managementBinding = yield* Effect.acquireRelease(
          makeManagementMcpSession({
            threadId: input.threadId,
            providerInstanceId: boundInstanceId,
          }).pipe(
            Effect.provideService(ServerConfig, serverConfig),
            Effect.mapError((cause) =>
              toMcpAttachmentProcessError({
                provider: PROVIDER,
                threadId: input.threadId,
                cause,
                fallbackDetail: "Could not attach Cafe management tools.",
                fallbackCategory: "management-tools-attach",
              }),
            ),
          ),
          (binding) => binding?.dispose ?? Effect.void,
        ).pipe(Effect.provideService(Scope.Scope, sessionScope));
        const globalMcpBindings = yield* Effect.acquireRelease(
          makeGlobalMcpSessionBindings({
            provider: "codex",
          }).pipe(Effect.provideService(ServerConfig, serverConfig)),
          (bindings) => bindings.dispose,
        ).pipe(Effect.provideService(Scope.Scope, sessionScope));
        yield* assertPreparation();
        const schedulingBroker = readSchedulingSessionBroker();
        // acquireRelease registers revocation atomically with successful bind.
        // The broker creates private files asynchronously: interrupting an
        // ordinary tryPromise between publication and finalizer registration
        // would leave that late capability live after abandoned startup.
        const schedulingBinding = schedulingBroker
          ? yield* Effect.acquireRelease(
              Effect.tryPromise({
                try: () =>
                  schedulingBroker.bind({
                    threadId: input.threadId,
                    providerInstanceId: boundInstanceId,
                    provider: "codex",
                  }),
                catch: (cause) =>
                  toMcpAttachmentProcessError({
                    provider: PROVIDER,
                    threadId: input.threadId,
                    cause,
                    fallbackDetail: "Could not attach scheduling tools to this conversation.",
                  }),
              }),
              disposeSchedulingSession,
            ).pipe(Effect.provideService(Scope.Scope, sessionScope))
          : undefined;
        yield* assertPreparation();
        const visualizationBroker =
          input.runtimeMode === "full-access" ? readVisualizationSessionBroker() : undefined;
        const visualizationBinding = visualizationBroker
          ? yield* Effect.acquireRelease(
              Effect.tryPromise({
                try: () =>
                  visualizationBroker.bind({
                    threadId: input.threadId,
                    providerInstanceId: boundInstanceId,
                    provider: "codex",
                    runtimeMode: input.runtimeMode,
                  }),
                catch: (cause) =>
                  toMcpAttachmentProcessError({
                    provider: PROVIDER,
                    threadId: input.threadId,
                    cause,
                    fallbackDetail: "Could not attach visualization tools.",
                  }),
              }),
              disposeVisualizationSession,
            ).pipe(Effect.provideService(Scope.Scope, sessionScope))
          : undefined;
        yield* assertPreparation();
        const currentTransportPolicy = toRuntimeTransportPolicy(yield* Ref.get(transportPolicyRef));
        const secretRunner = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () =>
              makeSecretRunnerSession({
                threadId: input.threadId,
                secretsDir: serverConfig.secretsDir,
              }),
            catch: () =>
              new ProviderAdapterProcessError({
                provider: PROVIDER,
                threadId: input.threadId,
                detail: "Could not prepare Cafe Secrets.",
              }),
          }),
          (binding) =>
            Effect.promise(binding.dispose).pipe(
              Effect.catchCause(() =>
                Effect.logWarning("Private Cafe Secrets runner cleanup remains incomplete."),
              ),
            ),
        ).pipe(Effect.provideService(Scope.Scope, sessionScope));
        const computerUse =
          input.runtimeMode === "full-access"
            ? yield* prepareComputerUse({
                settingsPath: serverConfig.settingsPath,
                fileSystem,
              }).pipe(Effect.provideService(Scope.Scope, sessionScope))
            : undefined;
        // Check the negotiated capability immediately before constructing
        // the runtime. In particular, a retained policy cannot override this
        // decision via a later object spread.
        const postTurnCompactThresholdPercent =
          typeof percentage === "number" &&
          options?.getCodexPostTurnCompactionSupport?.() === true &&
          input.modelSelection?.instanceId === boundInstanceId
            ? persistentPostTurnThreshold({
                chatPercent: percentage,
                context: retainedPolicy
                  ? retainedPolicy.codexContextWindowOverride
                  : contextWindowOverride,
                model: retainedPolicy ? retainedPolicy.model : input.modelSelection.model,
                options: input.modelSelection.options,
              })
            : undefined;
        const runtimeInput: CodexSessionRuntimeOptions = {
          ...(options?.nativeHistory ? { recordHistory: options.nativeHistory.record } : {}),
          ...(computerUse ? { computerUse } : {}),
          secretRunnerInstructions: secretRunner.instructions,
          customInstructions:
            ((yield* readSystemPromptFileForInjection(serverConfig.systemPromptPath).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.mapError(
                () =>
                  new ProviderAdapterProcessError({
                    provider: PROVIDER,
                    threadId: input.threadId,
                    detail: "Could not read custom instructions.",
                  }),
              ),
            )) ?? "") + secretRunner.instructions,
          historySafety: {
            isBlocked: (nativeThreadId) =>
              historySafety
                ? historySafety
                    .isBlocked({
                      threadId: input.threadId,
                      providerInstanceId: boundInstanceId,
                      nativeThreadId,
                    })
                    .pipe(
                      Effect.mapError(() =>
                        CodexErrors.CodexAppServerRequestError.invalidRequest(
                          "Could not verify Codex conversation history safety.",
                        ),
                      ),
                    )
                : Effect.fail(
                    CodexErrors.CodexAppServerRequestError.invalidRequest(
                      "Could not verify Codex conversation history safety.",
                    ),
                  ),
            markBlocked: (nativeThreadId) =>
              historySafety
                ? historySafety
                    .markBlocked({
                      threadId: input.threadId,
                      providerInstanceId: boundInstanceId,
                      nativeThreadId,
                    })
                    .pipe(
                      Effect.mapError(() =>
                        CodexErrors.CodexAppServerRequestError.invalidRequest(
                          "Could not persist Codex conversation history safety.",
                        ),
                      ),
                    )
                : Effect.fail(
                    CodexErrors.CodexAppServerRequestError.invalidRequest(
                      "Could not persist Codex conversation history safety.",
                    ),
                  ),
          },
          ...(managementBinding ? { managementMcp: managementBinding } : {}),
          ...(globalMcpBindings.servers.length > 0
            ? { globalMcpServers: globalMcpBindings.servers }
            : {}),
          ...(schedulingBinding
            ? { schedulingMcp: { name: schedulingBinding.name, launch: schedulingBinding.launch } }
            : {}),
          ...(visualizationBinding
            ? {
                visualizationMcp: {
                  name: visualizationBinding.name,
                  launch: visualizationBinding.launch,
                },
              }
            : {}),
          threadId: input.threadId,
          providerInstanceId: boundInstanceId,
          cwd: input.cwd ?? process.cwd(),
          // Keep Codex app-server's process cwd on a Cafe-owned directory.
          // The requested project cwd is sent separately through the app-server
          // protocol, so local process cwd should remain stable even if the
          // workspace is protected by macOS TCC or removed while Cafe runs.
          appServerCwd: serverConfig.stateDir,
          ...(input.additionalDirectories !== undefined
            ? { additionalDirectories: input.additionalDirectories }
            : {}),
          binaryPath: codexConfig.binaryPath,
          ...(maxConcurrentSubagents !== null ? { maxConcurrentSubagents } : {}),
          ...(contextWindowOverride !== null
            ? { codexContextWindowOverride: contextWindowOverride }
            : {}),
          ...(options?.environment ? { environment: options.environment } : {}),
          ...(codexConfig.homePath ? { homePath: codexConfig.homePath } : {}),
          ...(isCodexResumeCursorSchema(input.resumeCursor)
            ? { resumeCursor: input.resumeCursor }
            : {}),
          runtimeMode: input.runtimeMode,
          ...(autoCompactTokenLimit !== undefined ? { autoCompactTokenLimit } : {}),
          ...(postTurnCompactThresholdPercent !== undefined
            ? { postTurnCompactThresholdPercent }
            : {}),
          ...(input.modelSelection?.instanceId === boundInstanceId
            ? { model: input.modelSelection.model }
            : {}),
          ...(tier.serviceTier !== undefined ? { serviceTier: tier.serviceTier } : {}),
          ...(currentTransportPolicy !== undefined
            ? { transportPolicy: currentTransportPolicy }
            : {}),
          // Guarded cold recovery pins the prior actual-opening policy. Own
          // undefined entries preserve native omission rather than resolving
          // an account default a second time. New MCP capabilities stay new.
          ...retainedOpening,
          // This private cold-opening restriction is never accepted from a
          // public start request or copied into native protocol parameters.
          ...(requireExactResume === true ? { requireExactResume } : {}),
        };
        const createRuntime = options?.makeRuntime ?? makeCodexSessionRuntime;
        const observeAuthentication = yield* (
          options?.captureAuthenticationObserver ?? Effect.succeed(undefined)
        );
        let authenticationObserverActive = true;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            authenticationObserverActive = false;
          }),
        ).pipe(Effect.provideService(Scope.Scope, sessionScope));
        const { runtime, eventFiber, started, activeAuthRecoveryTasksById } = yield* Effect.gen(
          function* () {
            yield* assertPreparation();
            const acquireRuntime = createRuntime(runtimeInput).pipe(
              Effect.provideService(Scope.Scope, sessionScope),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapterProcessError({
                    provider: PROVIDER,
                    threadId: input.threadId,
                    detail: cause.message,
                    cause,
                  }),
              ),
            );
            const runtime = yield* recoveryPreparation === undefined
              ? acquireRuntime
              : Effect.acquireRelease(acquireRuntime, (ownedRuntime) =>
                  sessionScopeTransferred ? Effect.void : ownedRuntime.close,
                ).pipe(Effect.provideService(Scope.Scope, sessionScope));
            // Until the session is published, this caller owns its runtime. A
            // deadline or cancellation must close that exact runtime before the
            // error escapes, including when startup has not reached start() yet.
            // Scope closure also retains the native child's existing force-kill
            // grace; do not detach cleanup or leave a late request able to publish.
            // Only the private phased path owns the atomic acquisition lease.
            // Preserve ordinary manual construction's interruptibility and its
            // original caller-scope finalizer registration without widening it.
            if (recoveryPreparation === undefined)
              yield* Effect.addFinalizer(() =>
                sessionScopeTransferred ? Effect.void : runtime.close.pipe(Effect.ignore),
              );
            // Keep lifecycle authority inside the exact native runtime's bridge.
            // A replacement allocates a separate cache; delayed old-runtime events
            // must never mutate the replacement's terminal or timer evidence.
            const subagentPresentationsByThreadId = new Map<
              string,
              CodexSubagentPresentationState
            >();
            // This reads the runtime's in-memory descriptor, not native history or
            // a provider RPC. Bind naming to the bridge's own generation before
            // consuming any event, including a delayed foreign first notification.
            const bridgeDescriptor = yield* runtime.getSession;
            const appsOwner = visualizationBinding
              ? registerMcpAppOwner(
                  visualizationBinding,
                  runtime,
                  Effect.runPromiseWith(yield* Effect.context<never>()),
                )
              : undefined;
            if (appsOwner)
              yield* Effect.addFinalizer(() => Effect.sync(appsOwner.close)).pipe(
                Effect.provideService(Scope.Scope, sessionScope),
              );
            const subagentTitleRuntimeId = bridgeDescriptor.subagentRuntimeId;
            const observeNativeRetry = makeCodexNativeRetryTracker({
              threadId: input.threadId,
              providerInstanceId: input.providerInstanceId ?? bridgeDescriptor.providerInstanceId,
              runtimeId: subagentTitleRuntimeId,
            });
            // Auth recovery can fail by terminalizing its owning turn without an
            // upstream authRecoveryCompleted notification. Retain only opaque task
            // digests in session memory so that terminal envelopes can close those
            // rows without persisting native thread/turn identity.
            const activeAuthRecoveryTasksById = new Map<string, TurnId | null>();

            const eventFiber = yield* Stream.runForEach(runtime.events, (rawEvent) =>
              Effect.gen(function* () {
                if (
                  observeAuthentication &&
                  authenticationObserverActive &&
                  subagentTitleRuntimeId &&
                  rawEvent.kind === "notification" &&
                  rawEvent.provider === PROVIDER &&
                  rawEvent.providerInstanceId === boundInstanceId &&
                  rawEvent.threadId === input.threadId &&
                  rawEvent.subagentRuntimeId === subagentTitleRuntimeId
                ) {
                  const authenticated = codexAuthenticationObservation(rawEvent);
                  if (authenticated !== undefined) yield* observeAuthentication(authenticated);
                }
                // Injected runtimes and replay can bypass the current runtime's
                // metadata filter. Drop provider-owned attachment and gateway
                // login notifications before the native logger as well as before
                // canonical mapping; they can contain paths, auth URLs or errors.
                if (isCodexPrivateMetadataNotification(rawEvent.method)) {
                  return;
                }
                if (
                  visualizationBinding &&
                  subagentTitleRuntimeId &&
                  (rawEvent.method === "item/completed" ||
                    rawEvent.method === "codex.subagent/itemCompleted") &&
                  rawEvent.subagentRuntimeId === subagentTitleRuntimeId
                ) {
                  const native = readRecordValue(rawEvent.payload);
                  const item = readRecordValue(native?.item);
                  const descriptor = yield* runtime.getSession;
                  const rootId = nativeRetryIdentity(
                    ownNativeRetryField(descriptor.resumeCursor, "threadId"),
                  );
                  const nativeThreadId = readStringValue(native?.threadId);
                  const nativeTurnId = readStringValue(native?.turnId);
                  const nativeItemId = readStringValue(item?.id);
                  const child = rawEvent.method === "codex.subagent/itemCompleted";
                  // Child events here are produced only by the runtime's exact
                  // routed-child admission. Plain root envelopes cannot choose
                  // an unrelated native thread, and generations never fall back.
                  if (
                    rootId &&
                    nativeThreadId &&
                    nativeTurnId &&
                    nativeItemId &&
                    rawEvent.turnId &&
                    (child ? nativeThreadId !== rootId : nativeThreadId === rootId)
                  ) {
                    const witness = {
                      provider: "codex" as const,
                      threadId: input.threadId,
                      providerInstanceId: boundInstanceId,
                      nativeThreadId,
                      nativeTurnId,
                      nativeItemId,
                      actor: child
                        ? { type: "child" as const, id: nativeThreadId }
                        : { type: "root" as const },
                      messageId: MessageId.make(`visual-${Crypto.randomUUID()}`),
                      turnId: TurnId.make(String(rawEvent.turnId)),
                      occurredAt: rawEvent.createdAt,
                    };
                    yield* Effect.tryPromise({
                      try: async () => {
                        await claimVisualizationNativeItem(visualizationBinding, item, witness);
                        appsOwner?.observe(item, witness);
                      },
                      catch: () =>
                        new CodexVisualizationCompletionError({
                          message: "Private visualization completion could not be admitted.",
                        }),
                    }).pipe(
                      Effect.catch(() =>
                        Effect.logWarning("Private visualization completion remains unavailable."),
                      ),
                    );
                  }
                }
                const event = redactArchivedToolEvent(rawEvent);
                // This is an in-memory owner descriptor, not a native read or
                // retry request. Root-target binding follows the current exact
                // session cursor; replacement bridges own separate counters.
                const rootProviderThreadId =
                  event.method === "error" ||
                  event.method === "turn/started" ||
                  event.method === "turn/completed" ||
                  event.method.startsWith("codex.subagent/")
                    ? yield* runtime.getSession.pipe(
                        Effect.map((descriptor) =>
                          nativeRetryIdentity(
                            ownNativeRetryField(descriptor.resumeCursor, "threadId"),
                          ),
                        ),
                        Effect.catch(() => Effect.succeed(undefined)),
                      )
                    : undefined;
                yield* writeNativeEvent(event).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("codex.runtime.bridge.native-log-write-failed", {
                      ...bridgeEventLogContext(event, {
                        stage: "native-log",
                        cause: Cause.pretty(cause),
                      }),
                    }),
                  ),
                );

                const runtimeEvents = yield* Effect.sync(() => {
                  const nativeRetry = observeNativeRetry(event, rootProviderThreadId);
                  const mapped = mapToRuntimeEvents(
                    event,
                    event.threadId,
                    autoCompactTokenLimit,
                    nativeRetry,
                  );
                  const authRecoveryTerminals = reconcileCodexAuthRecoveryLifecycle(
                    event,
                    event.threadId,
                    activeAuthRecoveryTasksById,
                  );
                  return enrichCodexSubagentPresentations(
                    [...authRecoveryTerminals, ...mapped],
                    subagentPresentationsByThreadId,
                    event,
                    subagentTitleRuntimeId,
                  ).map((entry) => {
                    const diagnostic = entry.diagnostic;
                    if (!diagnostic) return entry;
                    const targetId = diagnostic.snapshot.native.threadId;
                    const exactRoot =
                      rootProviderThreadId !== undefined && targetId === rootProviderThreadId;
                    const exactGeneration =
                      subagentTitleRuntimeId === undefined ||
                      subagentTitleRuntimeId === event.subagentRuntimeId;
                    // Routing already distinguishes root from child events.
                    // Classification below is display-only and requires that
                    // same exact target/generation, never a canonical parent
                    // turn or provider-authored message as proof of origin.
                    const subject =
                      exactGeneration &&
                      (diagnostic.summary.subject.kind === "subagent" ? !exactRoot : exactRoot)
                        ? diagnostic.summary.subject
                        : { kind: "unknown" as const };
                    return {
                      ...entry,
                      diagnostic: {
                        ...diagnostic,
                        summary: {
                          ...diagnostic.summary,
                          subject,
                          ...(diagnostic.summary.status === "retry" && nativeRetry
                            ? {
                                observedRetryCount: nativeRetry.observedCount,
                                ...(nativeRetry.countLimited
                                  ? { countLimited: true as const }
                                  : {}),
                              }
                            : {}),
                        },
                      },
                    };
                  });
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("codex.runtime.bridge.map-failed", {
                      ...bridgeEventLogContext(event, {
                        stage: "map",
                        cause: Cause.pretty(cause),
                      }),
                    }).pipe(Effect.as([] as ReadonlyArray<ProviderRuntimeEvent>)),
                  ),
                );

                if (runtimeEvents.length === 0) {
                  const context = bridgeEventLogContext(event, {
                    stage: "map",
                    runtimeEvents,
                  });
                  if (shouldAuditCodexBridgeEvent(event)) {
                    yield* Effect.logWarning(
                      "codex.runtime.bridge.important-event-unmapped",
                      context,
                    );
                  } else {
                    yield* Effect.logDebug("ignoring unhandled Codex provider event", context);
                  }
                  return;
                }
                if (isCodexResponsesWebsocketFallbackEvent(event)) {
                  yield* disableResponsesWebsocketsFromEvent(event);
                }
                const enqueued = yield* Queue.offerAll(runtimeEventQueue, runtimeEvents).pipe(
                  Effect.as(true),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("codex.runtime.bridge.enqueue-failed", {
                      ...bridgeEventLogContext(event, {
                        stage: "enqueue",
                        runtimeEvents,
                        cause: Cause.pretty(cause),
                      }),
                    }).pipe(Effect.as(false)),
                  ),
                );
                if (enqueued && shouldAuditCodexBridgeEvent(event)) {
                  yield* Effect.logDebug("codex.runtime.bridge.enqueued", {
                    ...bridgeEventLogContext(event, {
                      stage: "enqueue",
                      runtimeEvents,
                    }),
                  });
                }
                if (isCodexAuthInvalidatedEvent(event)) {
                  yield* prepareRuntimeHome.pipe(
                    Effect.tapError((cause) =>
                      Effect.logWarning("codex.home.authRefreshAfterInvalidationFailed", {
                        instanceId: boundInstanceId,
                        threadId: event.threadId,
                        turnId: event.turnId,
                        detail: cause instanceof Error ? cause.message : String(cause),
                      }),
                    ),
                    Effect.ignore,
                  );
                  yield* retireSession(
                    event.threadId,
                    "Codex reported an invalidated OAuth token; refreshed the shadow auth copy and retired the app-server so the next turn starts with current login material.",
                    "codex.session.retired-after-auth-invalidation",
                    event.subagentRuntimeId,
                    true,
                  );
                  return;
                }
                // A definitive sign-in refusal (structured `unauthorized` turn
                // failure or a permanent refresh-token failure) can never succeed
                // with this process's in-memory login: the native auth manager
                // otherwise retries the dead refresh token on every request. Retire
                // only after the terminal turn has been enqueued (or while idle)
                // so no turn is cut off; the next send starts from current
                // credentials, or fails fast if the user has not signed in again.
                if (
                  codexAuthenticationObservation(event) === false &&
                  (event.method === "turn/completed" ||
                    (event.method === "process/stderr" &&
                      (yield* runtime.getSession).activeTurnId === undefined))
                ) {
                  yield* prepareRuntimeHome.pipe(Effect.ignore);
                  yield* retireSession(
                    event.threadId,
                    "Codex rejected this login; retired the app-server so it stops retrying the rejected credentials.",
                    "codex.session.retired-after-authentication-refusal",
                    event.subagentRuntimeId,
                    true,
                  );
                  return;
                }
                if (isCodexTurnTerminalEvent(event)) {
                  const session = sessions.get(event.threadId);
                  const pendingRetirement = session?.pendingTransportPolicyRetirement;
                  if (session && !session.stopped && pendingRetirement !== undefined) {
                    yield* retireSessionAfterTransportFallback(
                      event.threadId,
                      `Codex Responses WebSocket fallback was observed at ${pendingRetirement.observedAt}; restarting future turns with HTTP Responses transport. Fallback event: ${pendingRetirement.fallbackEventId}.`,
                      event.subagentRuntimeId,
                    );
                    return;
                  }
                }
                if (event.method === "session/exited" || event.method === "session/closed") {
                  yield* retireExitedSession(
                    event.threadId,
                    event.message ?? `${event.method} received from Codex runtime`,
                    event.subagentRuntimeId,
                  );
                }
              }).pipe(
                Effect.catchCause((cause) => {
                  if (Cause.hasInterruptsOnly(cause)) {
                    return Effect.failCause(cause);
                  }
                  return Effect.logWarning("codex.runtime.bridge.event-failed", {
                    ...bridgeEventLogContext(rawEvent, {
                      stage: "event",
                      cause: Cause.pretty(cause),
                    }),
                  });
                }),
              ),
            ).pipe(
              // This bridge is the only path from the Codex runtime's native
              // event queue into the provider daemon journal. It must be owned by
              // the durable session scope, not by the short-lived `startSession`
              // caller scope, otherwise a session can accept `turn/start` and then
              // silently strand every later assistant/token/tool event in the
              // runtime queue.
              Effect.forkIn(sessionScope),
            );

            const started = yield* runtime.start().pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapterProcessError({
                    provider: PROVIDER,
                    threadId: input.threadId,
                    detail: cause.message,
                    cause,
                  }),
              ),
            );
            yield* assertPreparation();

            // Initialization may discover the pending catalog, but scheduling
            // mutations remain denied until the exact native session starts.
            // Activation failure follows the same owned-runtime cleanup path;
            // neither it nor binding changes alter the native resume cursor.
            if (schedulingBinding)
              yield* Effect.tryPromise({
                try: () => schedulingBinding.activate(),
                catch: () =>
                  new ProviderAdapterProcessError({
                    provider: PROVIDER,
                    threadId: input.threadId,
                    detail: "Could not activate scheduling tools for this conversation.",
                  }),
              });

            if (visualizationBinding)
              yield* Effect.tryPromise({
                try: visualizationBinding.activate,
                catch: () =>
                  new ProviderAdapterProcessError({
                    provider: PROVIDER,
                    threadId: input.threadId,
                    detail: "Could not activate visualization tools.",
                  }),
              });

            return { runtime, eventFiber, started, activeAuthRecoveryTasksById };
          },
        ).pipe((opening) =>
          // Phased recovery already owns one absolute sixty-second lease
          // covering acquisition, opening and publication. A second relative
          // timer could win at the same instant and erase its trusted expiry
          // witness. Ordinary manual starts retain their existing budget.
          recoveryPreparation !== undefined
            ? opening
            : opening.pipe(
                Effect.timeoutOrElse({
                  duration: CODEX_SESSION_START_TIMEOUT_MS,
                  orElse: () =>
                    Effect.logWarning("codex.session.start-timeout", {
                      threadId: input.threadId,
                      providerInstanceId: boundInstanceId,
                      timeoutMs: CODEX_SESSION_START_TIMEOUT_MS,
                    }).pipe(
                      Effect.andThen(
                        Effect.fail(
                          new ProviderAdapterRequestError({
                            provider: PROVIDER,
                            method: "session/start",
                            remoteErrorTag: "startup-timeout",
                            detail:
                              "Codex did not finish starting within 60 seconds. The incomplete session was closed; try again when the provider is available.",
                          }),
                        ),
                      ),
                    ),
                }),
              ),
        );

        const retirementCompletion = yield* Deferred.make<Exit.Exit<void, never>>();
        // No suspending allocation may occur between this final lease fence
        // and publication of the exact scope/native owner.
        yield* assertPreparation();
        const publishedContext: CodexAdapterSessionContext = {
          visualizationBinding,
          startInput: input,
          openingPolicy: {
            cwd: runtimeInput.cwd,
            runtimeMode: runtimeInput.runtimeMode,
            additionalDirectories: runtimeInput.additionalDirectories,
            maxConcurrentSubagents: runtimeInput.maxConcurrentSubagents,
            codexContextWindowOverride: runtimeInput.codexContextWindowOverride,
            autoCompactTokenLimit: runtimeInput.autoCompactTokenLimit,
            postTurnCompactThresholdPercent: runtimeInput.postTurnCompactThresholdPercent,
            model: runtimeInput.model,
            serviceTier: runtimeInput.serviceTier,
          },
          schedulingBinding,
          managementBinding,
          threadId: input.threadId,
          scope: sessionScope,
          runtime,
          subagentRuntimeId: started.subagentRuntimeId,
          eventFiber,
          transportPolicyApplied: currentTransportPolicy?.responsesWebsockets === "disabled",
          activeAuthRecoveryTasksById,
          retirementCompletion,
          retirementStarted: false,
          retirementCleanupJoined: false,
          stopped: false,
          recoveryControlEpoch: Symbol(),
        };
        if (recoveryPreparation !== undefined) {
          recoveryPreparation.preparedContext = publishedContext;
          recoveryPreparation.preparedPolicy = publishedContext.openingPolicy;
        }
        sessions.set(input.threadId, publishedContext);
        sessionScopeTransferred = true;

        return started;
      }),
    );

  const startSession: CodexAdapterShape["startSession"] = (input) =>
    Effect.gen(function* () {
      yield* retireRecoveryPreparation(input.threadId);
      return yield* startSessionWithPolicy(input);
    });

  // Codex 0.153.4 has native image inputs but no arbitrary local-file input.
  // Its normal read-only/workspace-write policies permit file reads; a bounded
  // text manifest therefore needs no new writable root, and the steer request
  // remains input-only just like the upstream TUI.
  // https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/protocol/src/protocol.rs#L1200
  const prepareFileManifest = (
    input: Pick<ProviderSendTurnInput, "threadId" | "attachments">,
    method: "turn/start" | "turn/steer",
  ) =>
    Effect.tryPromise({
      try: () =>
        prepareFileAttachmentPrompt({
          attachmentsDir: serverConfig.attachmentsDir,
          threadId: input.threadId,
          attachments: input.attachments,
        }),
      catch: () =>
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method,
          detail: "Failed to prepare a validated file attachment.",
        }),
    });

  const resolveAttachment = Effect.fn("resolveAttachment")(function* (
    method: "turn/start" | "turn/steer",
    attachment: Extract<
      NonNullable<ProviderSendTurnInput["attachments"]>[number],
      { type: "image" }
    >,
  ) {
    const attachmentPath = resolveAttachmentPath({
      attachmentsDir: serverConfig.attachmentsDir,
      attachment,
    });
    if (!attachmentPath) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method,
        detail: `Invalid attachment id '${attachment.id}'.`,
      });
    }
    const bytes = yield* fileSystem.readFile(attachmentPath).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method,
            detail: `Failed to read attachment file: ${cause.message}.`,
            cause,
          }),
      ),
    );
    return {
      type: "image" as const,
      url: `data:${attachment.mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
    };
  });

  const assertExistingSubagentPolicy = (
    input: ProviderSendTurnInput | ProviderSteerTurnInput,
    session: ProviderSession,
  ) =>
    input.expectedSubagentPolicySession === undefined ||
    (input.threadId === input.expectedSubagentPolicySession.threadId &&
      boundInstanceId === input.expectedSubagentPolicySession.providerInstanceId &&
      matchesSubagentPolicySession(session, input.expectedSubagentPolicySession))
      ? Effect.void
      : Effect.fail(
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "turn/continue",
            remoteErrorTag: "subagent-policy-continuation-refused",
            detail:
              "The existing Codex process or its recorded execution policy changed. The message was not delivered.",
          }),
        );

  const unavailablePreparation = (
    input: ProviderReadFailedRootRecoveryInput,
  ): ProviderFailedRootRecoveryPreparation => ({
    ...input,
    preparationSequence: 0,
    state: "unavailable",
    phase: "retired",
  });
  const preparationFailureCategory = (cause: Cause.Cause<unknown>) => {
    // A transient first error cannot hide another failure, interrupted cleanup
    // or a finalizer defect. Only one fully observed typed failure can carry
    // new zero-paid retry authority; combined causes remain uncertain below.
    const failure = cause.reasons[0];
    if (cause.reasons.length !== 1 || failure === undefined || !Cause.isFailReason(failure))
      return undefined;
    let value: unknown = failure.error;
    // Only trusted native error classes are unwrapped. Arbitrary records,
    // strings, timeout/interrupt causes and malformed RPC data grant nothing.
    for (let depth = 0; depth < 3; depth += 1) {
      if (isTrustedRecoveryTransportError(value)) {
        // A trusted transport wrapper cannot erase a nested native permanent
        // rejection. Inspect recognized nested producers within the same finite
        // bound; ordinary opaque socket/stream defects retain transport meaning.
        const nested = value.cause;
        if (
          isTrustedRecoveryRequestError(nested) ||
          isTrustedRecoveryTransportError(nested) ||
          isTrustedRecoveryProcessError(nested) ||
          isTrustedRecoveryAdapterRequestError(nested) ||
          isTrustedRecoverySessionClosedError(nested)
        ) {
          value = nested;
          continue;
        }
        return "transport" as const;
      }
      if (isTrustedRecoveryRequestError(value)) {
        const data = value.data;
        if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
        try {
          const descriptors = Object.getOwnPropertyDescriptors(data);
          if (Object.values(descriptors).some((field) => !("value" in field))) return undefined;
          const own = Object.defineProperties(Object.create(null), descriptors) as Record<
            string,
            unknown
          >;
          if (Object.hasOwn(own, "message") && own.message !== value.errorMessage) return undefined;
          return classifyCodexTransientFailure({ ...own, message: value.errorMessage });
        } catch {
          return undefined;
        }
      }
      if (
        isTrustedRecoveryProcessError(value) ||
        isTrustedRecoveryAdapterRequestError(value) ||
        isTrustedRecoverySessionClosedError(value)
      )
        value = value.cause;
      else return undefined;
    }
    return undefined;
  };
  const copyPreparationResult = (
    result: ProviderFailedRootRecoveryPreparation,
  ): ProviderFailedRootRecoveryPreparation =>
    result.state === "prepared"
      ? { ...result, recoverySession: { ...result.recoverySession } }
      : { ...result };
  const visiblePreparationResult = (reservation: CodexFailedRootPreparationReservation) =>
    reservation.pending &&
    (reservation.result.state === "prepared" || reservation.result.state === "retryable")
      ? {
          ...preparationIdentity(reservation),
          state: "preparing" as const,
          phase: "retiring-opening" as const,
        }
      : copyPreparationResult(reservation.result);
  const readFailedRootRecovery: NonNullable<CodexAdapterShape["readFailedRootRecovery"]> = (
    input,
  ) =>
    Effect.sync(() => {
      const reservation = recoveryPreparations.get(input.threadId);
      return reservation?.attemptId === input.attemptId &&
        reservation.requestCommitment === input.requestCommitment
        ? visiblePreparationResult(reservation)
        : unavailablePreparation(input);
    });
  const cancelFailedRootRecovery: NonNullable<CodexAdapterShape["cancelFailedRootRecovery"]> = (
    input,
  ) =>
    Effect.gen(function* () {
      const reservation = recoveryPreparations.get(input.threadId);
      if (
        !reservation ||
        reservation.retired ||
        reservation.attemptId !== input.attemptId ||
        reservation.requestCommitment !== input.requestCommitment
      )
        return;
      const paidBegan = reservation.result.state === "consumed";
      const paidWasPending = paidBegan && reservation.pending;
      // This CAS revokes only the private attempt. It is not human whole-chat
      // Stop and cannot retire work started by a newer manual turn or owner.
      reservation.retired = true;
      reservation.pending = true;
      reservation.cancellationPending = true;
      reservation.retainedContext.recoveryControlEpoch = Symbol();
      reservation.result = {
        ...preparationIdentity(reservation),
        state: "retired",
        phase: "retired",
      };
      yield* signalAndJoinPreparation(reservation);
      const prepared = reservation.preparedContext;
      if (prepared?.retirementStarted) {
        // Map removal precedes async close. Join this captured exact owner even
        // when a bridge already removed it or a newer owner occupies the key.
        yield* stopSessionInternal(prepared);
      } else if (
        !paidBegan &&
        prepared &&
        sessions.get(input.threadId) === prepared &&
        prepared.openingPolicy === reservation.preparedPolicy
      ) {
        const current = yield* prepared.runtime.getSession;
        if (
          sessions.get(input.threadId) === prepared &&
          current.status === "ready" &&
          current.activeTurnId === undefined &&
          current.codexRootTurnFailure === undefined &&
          current.codexRootTurnCompletion === undefined &&
          prepared.runtime.closeIfIdle !== undefined &&
          (yield* prepared.runtime.closeIfIdle)
        )
          yield* stopSessionInternal(prepared);
      }
      if (reservation.oldRetired && !reservation.oldCleanupJoined) {
        reservation.result = {
          ...preparationIdentity(reservation),
          state: "uncertain",
          phase: "retiring-opening",
        };
        return;
      }
      reservation.cancellationPending = false;
      if (!paidWasPending) reservation.pending = false;
    });

  const runFailedRootPreparation = (reservation: CodexFailedRootPreparationReservation) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const original = reservation.retainedContext;
        const expected = reservation.request.expectedFailedRoot!;
        let preRetirementRefused = false;
        let preparedResult:
          | Extract<ProviderFailedRootRecoveryPreparation, { state: "prepared" }>
          | undefined;
        const identity = () => preparationIdentity(reservation);
        const assertOwned = () =>
          Effect.suspend(() =>
            recoveryPreparations.get(reservation.request.threadId) === reservation &&
            adapterScope.state._tag !== "Closed" &&
            !reservation.retired &&
            !reservation.expired &&
            original.recoveryControlEpoch === reservation.originControlEpoch
              ? Effect.void
              : Effect.fail(
                  new ProviderAdapterRequestError({
                    provider: PROVIDER,
                    method: "session/start",
                    detail: "The private Codex recovery preparation was retired.",
                  }),
                ),
          );
        const outcome = yield* Effect.exit(
          restore(
            Effect.gen(function* () {
              yield* assertOwned();
              if (!reservation.oldRetired) {
                // No cancellation can strand an admitted old-owner teardown. The
                // deadline revokes authority immediately, while cleanup still joins.
                yield* Effect.uninterruptible(
                  Effect.gen(function* () {
                    const retirement = readFailedRootRetirementResult(
                      yield* original.runtime.closeIfFailedRoot!(expected),
                    );
                    if (retirement?.retired !== true) {
                      preRetirementRefused = retirement?.retired === false;
                      return yield* new ProviderAdapterRequestError({
                        provider: PROVIDER,
                        method: "session/start",
                        detail: "The failed Codex root changed before retirement.",
                        ...(retirement?.retired === false
                          ? { failedRootRetirementRefusal: retirement.reason }
                          : {}),
                      });
                    }
                    reservation.oldRetired = true;
                    yield* stopSessionInternal(original);
                    // Native close proof precedes adapter/MCP/scope cleanup.
                    // Only this completed join can release retry/GC authority.
                    reservation.oldCleanupJoined = true;
                  }),
                );
              }
              yield* assertOwned();
              reservation.result = { ...identity(), state: "preparing", phase: "opening" };
              const opened = yield* startSessionWithPolicy(
                { ...original.startInput, resumeCursor: reservation.retainedSession.resumeCursor },
                {
                  ...original.openingPolicy,
                  model: reservation.retainedSession.model ?? original.openingPolicy.model,
                },
                true,
                reservation,
              );
              yield* assertOwned();
              if (
                opened.providerInstanceId !== boundInstanceId ||
                opened.subagentRuntimeId === undefined ||
                opened.subagentRuntimeId === expected.subagentRuntimeId ||
                opened.status !== "ready" ||
                opened.activeTurnId !== undefined ||
                !isCodexResumeCursorSchema(opened.resumeCursor) ||
                opened.resumeCursor.threadId !== expected.providerThreadId
              )
                return yield* new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: "session/start",
                  detail: "The private Codex recovery owner could not be confirmed.",
                });
              const recoverySession: ProviderFailedRootRecoverySession = {
                previousSubagentRuntimeId: expected.subagentRuntimeId,
                subagentRuntimeId: opened.subagentRuntimeId,
                providerThreadId: expected.providerThreadId,
              };
              // Keep the exact context captured before publication. A native
              // bridge may already remove its map entry while async retirement
              // is pending; rereading the map would erase our cleanup owner.
              const prepared = reservation.preparedContext;
              if (
                prepared === undefined ||
                sessions.get(reservation.request.threadId) !== prepared ||
                prepared.stopped ||
                prepared.retirementStarted ||
                prepared.openingPolicy !== reservation.preparedPolicy
              )
                return yield* new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: "session/start",
                  detail: "The private Codex recovery owner retired before preparation completed.",
                });
              // Opening ACK alone does not attest that the published owner is
              // still idle. Authenticate its current descriptor before minting
              // the one-use permit; paid admission repeats the native guards.
              const ready = yield* prepared.runtime.getSession;
              yield* assertOwned();
              if (
                sessions.get(reservation.request.threadId) !== prepared ||
                prepared.stopped ||
                prepared.retirementStarted ||
                prepared.openingPolicy !== reservation.preparedPolicy ||
                ready.providerInstanceId !== boundInstanceId ||
                ready.subagentRuntimeId !== opened.subagentRuntimeId ||
                ready.runtimeMode !== prepared.openingPolicy.runtimeMode ||
                ready.status !== "ready" ||
                ready.activeTurnId !== undefined ||
                ready.codexRootTurnFailure !== undefined ||
                ready.codexRootTurnCompletion !== undefined ||
                !isCodexResumeCursorSchema(ready.resumeCursor) ||
                ready.resumeCursor.threadId !== expected.providerThreadId
              )
                return yield* new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: "session/start",
                  detail: "The private Codex recovery owner is no longer ready for preparation.",
                });
              preparedResult = {
                ...identity(),
                state: "prepared",
                phase: "prepared",
                providerInstanceId: boundInstanceId,
                recoverySession,
                permit: newCodexFailedRootPreparationSecret(),
              };
            }),
          ),
        );
        // The scoped opening has finalized before this point. Any late/native
        // owner admitted just before revocation belongs to this reservation alone.
        if (Exit.isFailure(outcome) || reservation.retired || reservation.expired) {
          const late = reservation.preparedContext;
          if (reservation.oldRetired && late) {
            yield* stopSessionInternal(late);
            reservation.openingScopeCleanupJoined = late.retirementCleanupJoined;
          }
          const controlledTimeout =
            !reservation.retired &&
            reservation.expired &&
            Exit.isFailure(outcome) &&
            Cause.hasInterruptsOnly(outcome.cause);
          if (
            (reservation.oldRetired && !reservation.oldCleanupJoined) ||
            (reservation.openingScopeOwned && !reservation.openingScopeCleanupJoined) ||
            (Exit.isFailure(outcome) &&
              !Cause.hasInterruptsOnly(outcome.cause) &&
              (outcome.cause.reasons.length !== 1 ||
                !Cause.isFailReason(outcome.cause.reasons[0]!)))
          ) {
            // Scope closure returned a composite/defective outcome. Even a
            // trusted transient opening error inside that outcome cannot prove
            // successful owned cleanup. Keep the reservation pending so no
            // continuation or competing constructor can be admitted.
            reservation.result = {
              ...identity(),
              state: "uncertain",
              phase: "retiring-opening",
            };
            yield* signalPreparationFiber(reservation.timer);
            if (reservation.timer) yield* Deferred.await(reservation.timerCompletion);
            return;
          }
          const category = controlledTimeout
            ? ("transport" as const)
            : !reservation.retired && !reservation.expired && Exit.isFailure(outcome)
              ? preRetirementRefused
                ? reservation.retainedSession.codexRootTurnFailure?.category
                : preparationFailureCategory(outcome.cause)
              : undefined;
          reservation.result =
            category !== undefined && (reservation.oldRetired || preRetirementRefused)
              ? {
                  ...identity(),
                  state: "retryable",
                  phase: "retired",
                  category,
                  reason: controlledTimeout
                    ? "startup-timeout"
                    : preRetirementRefused
                      ? "pre-retirement-refusal"
                      : "native-transient",
                  continuationToken: newCodexFailedRootPreparationSecret(),
                }
              : { ...identity(), state: "retired", phase: "retired" };
        }
        if (
          Exit.isSuccess(outcome) &&
          !reservation.retired &&
          !reservation.expired &&
          preparedResult !== undefined
        )
          reservation.result = preparedResult;
        yield* signalPreparationFiber(reservation.timer);
        if (reservation.timer) yield* Deferred.await(reservation.timerCompletion);
      }),
    ).pipe(
      Effect.catchCause(() =>
        Effect.sync(() => {
          // A failed finalizer is uncertainty, not permission to create a competitor.
          reservation.result = {
            ...preparationIdentity(reservation),
            state: "uncertain",
            phase: "retiring-opening",
          };
        }),
      ),
    );

  const launchFailedRootPreparation = (reservation: CodexFailedRootPreparationReservation) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const completion = reservation.workerCompletion;
        const timerCompletion = reservation.timerCompletion;
        reservation.fiber = yield* forkPreparationFiber(
          runFailedRootPreparation(reservation),
          completion,
          () => {
            if (reservation.workerCompletion === completion) reservation.workerExited = true;
            if (
              reservation.workerCompletion === completion &&
              reservation.launchInstalled &&
              !reservation.cancellationPending &&
              reservation.result.state !== "uncertain"
            )
              reservation.pending = false;
          },
        );
        reservation.timer = yield* forkPreparationFiber(
          expireFailedRootPreparation(reservation),
          timerCompletion,
        );
        // A synchronous worker exit precedes this pair's final handle assignment.
        // Retire its timer and publish availability only after both owners exist.
        if (reservation.workerExited) {
          yield* signalPreparationFiber(reservation.timer);
          yield* Deferred.await(timerCompletion);
        }
        reservation.launchInstalled = true;
        if (
          reservation.workerExited &&
          !reservation.cancellationPending &&
          reservation.result.state !== "uncertain"
        )
          reservation.pending = false;
        if (reservation.retired) yield* signalAndJoinPreparation(reservation);
        // Return this sequence's owned snapshot before a reader can consume its
        // continuation and mutate the shared reservation for a later sequence.
        return visiblePreparationResult(reservation);
      }),
    );

  const prepareFailedRootRecovery: NonNullable<CodexAdapterShape["prepareFailedRootRecovery"]> =
    Effect.fn("prepareFailedRootRecovery")(function* (input) {
      const request = yield* Effect.try({
        try: () => copyCodexFailedRootPreparationRequest(input.request),
        catch: () =>
          new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "prepareFailedRootRecovery",
            issue: "The private Codex recovery request is invalid.",
          }),
      });
      const expected = request.expectedFailedRoot;
      if (
        request.preparedFailedRootRecovery !== undefined ||
        expected?.restartSession !== true ||
        expected.providerInstanceId !== boundInstanceId ||
        expected.observedAt === undefined ||
        request.expectedCompletedRootTurnId !== undefined ||
        request.expectedSubagentPolicySession !== undefined ||
        request.modelSelection !== undefined ||
        request.deliveryPriority !== undefined ||
        (request.attachments?.length ?? 0) !== 0 ||
        !request.input
      )
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "prepareFailedRootRecovery",
          issue: "The private Codex recovery request is not eligible.",
        });
      const commitment = codexFailedRootPreparationCommitment(input.attemptId, request);
      const workerCompletion = yield* Deferred.make<Exit.Exit<unknown, unknown>>();
      const timerCompletion = yield* Deferred.make<Exit.Exit<unknown, unknown>>();
      const previous = recoveryPreparations.get(request.threadId);
      if (previous === undefined) {
        // Admission, not polling, owns this bounded scan (at most 256 entries).
        // Forget only terminal private authority after exact old cleanup joined.
        // A consumed record may still have an ordinary live replacement; never
        // close it, and let stale expected-generation admission reject reentry.
        for (const [threadId, held] of recoveryPreparations)
          if (
            !(
              held.preparedContext?.retirementStarted === true &&
              !held.preparedContext.retirementCleanupJoined
            ) &&
            mayPruneCodexFailedRootPreparation({
              oldRetired: held.oldRetired,
              oldCleanupJoined: held.oldCleanupJoined,
              pending: held.pending,
              state: held.result.state,
            })
          )
            recoveryPreparations.delete(threadId);
      }
      if (previous?.attemptId === input.attemptId) {
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (previous.requestCommitment !== commitment)
              return yield* new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "prepareFailedRootRecovery",
                issue: "The private Codex recovery request changed.",
              });
            if (input.preparationSequence === previous.preparationSequence)
              return visiblePreparationResult(previous);
            if (
              previous.retired ||
              previous.pending ||
              previous.result.state !== "retryable" ||
              !Number.isSafeInteger(input.preparationSequence) ||
              input.preparationSequence !== previous.preparationSequence + 1 ||
              !sameCodexFailedRootPreparationSecret(
                input.continuationToken,
                previous.result.continuationToken,
              )
            )
              return yield* new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "prepareFailedRootRecovery",
                issue: "The private Codex recovery sequence is no longer available.",
              });
            // Consume the prior token before the first await. A simultaneous caller
            // can only observe this same next-sequence operation, never duplicate it.
            previous.preparationSequence = input.preparationSequence;
            previous.result = {
              ...preparationIdentity(previous),
              state: "preparing",
              phase: "opening",
            };
            previous.pending = true;
            previous.workerCompletion = workerCompletion;
            previous.timerCompletion = timerCompletion;
            delete previous.fiber;
            delete previous.timer;
            previous.cancellationPending = false;
            previous.launchInstalled = false;
            previous.workerExited = false;
            previous.openingScopeOwned = false;
            previous.openingScopeCleanupJoined = false;
            previous.expired = false;
            previous.deadlineMs = (yield* Clock.currentTimeMillis) + CODEX_SESSION_START_TIMEOUT_MS;
            return yield* launchFailedRootPreparation(previous);
          }),
        );
      }
      if (
        previous?.pending === true ||
        (previous && previous.result.state !== "retired" && previous.result.state !== "consumed") ||
        input.preparationSequence !== 0 ||
        input.continuationToken !== undefined ||
        (!previous && recoveryPreparations.size >= MAX_RECOVERY_PREPARATIONS)
      )
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "prepareFailedRootRecovery",
          issue: "Another private Codex recovery owner is still held.",
        });
      const context = yield* requireSession(request.threadId);
      const originControlEpoch = context.recoveryControlEpoch;
      const current = yield* context.runtime.getSession;
      const failure = current.codexRootTurnFailure;
      if (
        recoveryPreparations.get(request.threadId) !== previous ||
        context.stopped ||
        context.recoveryControlEpoch !== originControlEpoch ||
        sessions.get(request.threadId) !== context ||
        context.runtime.closeIfFailedRoot === undefined ||
        current.providerInstanceId !== boundInstanceId ||
        current.status !== "ready" ||
        current.activeTurnId !== undefined ||
        current.subagentRuntimeId !== expected.subagentRuntimeId ||
        failure?.category === undefined ||
        failure.turnId !== expected.turnId ||
        failure.providerThreadId !== expected.providerThreadId ||
        failure.observedAt !== expected.observedAt ||
        current.runtimeMode !== context.openingPolicy.runtimeMode ||
        !isCodexResumeCursorSchema(current.resumeCursor) ||
        current.resumeCursor.threadId !== expected.providerThreadId ||
        (request.interactionMode !== undefined &&
          request.interactionMode !== context.startInput.interactionMode)
      )
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "session/start",
          detail: "The exact failed Codex owner is no longer available for preparation.",
        });
      const deadlineMs = (yield* Clock.currentTimeMillis) + CODEX_SESSION_START_TIMEOUT_MS;
      const reservation: CodexFailedRootPreparationReservation = {
        request,
        attemptId: input.attemptId,
        requestCommitment: commitment,
        retainedContext: context,
        retainedSession: current,
        originControlEpoch,
        preparationSequence: 0,
        result: {
          threadId: request.threadId,
          attemptId: input.attemptId,
          requestCommitment: commitment,
          preparationSequence: 0,
          state: "preparing",
          phase: "retiring",
        },
        retired: false,
        expired: false,
        oldRetired: false,
        oldCleanupJoined: false,
        workerCompletion,
        timerCompletion,
        cancellationPending: false,
        launchInstalled: false,
        workerExited: false,
        openingScopeOwned: false,
        openingScopeCleanupJoined: false,
        pending: true,
        deadlineMs,
      };
      // Recheck after the last clock await before installing exclusive ownership.
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (
            recoveryPreparations.get(request.threadId) !== previous ||
            context.stopped ||
            sessions.get(request.threadId) !== context ||
            context.recoveryControlEpoch !== originControlEpoch ||
            (previous === undefined && recoveryPreparations.size >= MAX_RECOVERY_PREPARATIONS)
          )
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "session/start",
              detail: "The private Codex recovery owner changed before reservation.",
            });
          recoveryPreparations.set(request.threadId, reservation);
          return yield* launchFailedRootPreparation(reservation);
        }),
      );
    });
  const expireFailedRootPreparation = (reservation: CodexFailedRootPreparationReservation) =>
    Effect.gen(function* () {
      if (!reservation.pending || reservation.retired) return;
      const remaining = Math.max(0, reservation.deadlineMs - (yield* Clock.currentTimeMillis));
      yield* Effect.sleep(remaining);
      if (!reservation.pending || reservation.retired) return;
      reservation.expired = true;
      reservation.result = {
        ...preparationIdentity(reservation),
        state: "uncertain",
        phase: "retiring-opening",
      };
      yield* signalPreparationFiber(reservation.fiber);
    });

  const sendTurn: CodexAdapterShape["sendTurn"] = Effect.fn("sendTurn")(function* (submittedInput) {
    // The permit binds the entire literal wire request, not a caller-owned
    // object which can be mutated during catalogue/home/attachment awaits.
    // Copy before validation/consumption and use only that owned value below.
    // Schema failures intentionally discard their payload-bearing causes.
    const input = yield* Effect.try({
      try: () =>
        submittedInput.preparedFailedRootRecovery === undefined
          ? submittedInput
          : copyCodexFailedRootPreparationRequest(submittedInput),
      catch: () =>
        new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "sendTurn",
          issue: "The private Codex recovery request is invalid.",
        }),
    });
    let preparedReservation: CodexFailedRootPreparationReservation | undefined;
    let recoverySession: import("@cafecode/contracts").ProviderTurnStartResult["recoverySession"];
    const permit = input.preparedFailedRootRecovery;
    if (permit !== undefined) {
      const reservation = recoveryPreparations.get(input.threadId);
      const result = reservation?.result;
      if (
        !reservation ||
        reservation.retired ||
        reservation.expired ||
        reservation.pending ||
        result?.state !== "prepared" ||
        reservation.attemptId !== permit.attemptId ||
        reservation.preparationSequence !== permit.preparationSequence ||
        reservation.requestCommitment !== permit.requestCommitment ||
        codexFailedRootPreparationCommitment(permit.attemptId, input) !==
          reservation.requestCommitment ||
        !sameCodexFailedRootPreparationSecret(permit.permit, result.permit)
      )
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "turn/start",
          detail: "The private Codex recovery permit is no longer available.",
        });
      // This transition is synchronous and precedes every await/paid operation.
      // A transport timeout or a duplicate request can never reuse this permit.
      recoverySession = { ...result.recoverySession };
      reservation.result = {
        ...preparationIdentity(reservation),
        state: "consumed",
        phase: "consumed",
      };
      reservation.pending = true;
      preparedReservation = reservation;
    } else {
      yield* retireRecoveryPreparation(input.threadId);
    }
    return yield* Effect.gen(function* () {
      let restarting:
        | { readonly context: CodexAdapterSessionContext; readonly current: ProviderSession }
        | undefined;
      if (input.expectedFailedRoot !== undefined && preparedReservation === undefined) {
        const context = yield* requireSession(input.threadId);
        const current = yield* context.runtime.getSession;
        const failure = current.codexRootTurnFailure;
        if (
          input.expectedCompletedRootTurnId !== undefined ||
          (input.modelSelection !== undefined &&
            input.modelSelection.instanceId !== boundInstanceId) ||
          (input.attachments?.length ?? 0) > 0 ||
          failure?.category === undefined ||
          failure.turnId !== input.expectedFailedRoot.turnId ||
          failure.providerThreadId !== input.expectedFailedRoot.providerThreadId ||
          current.subagentRuntimeId !== input.expectedFailedRoot.subagentRuntimeId
        )
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "turn/start",
            detail: "The failed Codex root is no longer available in its original runtime.",
          });
        if (input.expectedFailedRoot.restartSession === true) {
          const expected = input.expectedFailedRoot;
          // Validate every compound policy before destructive retirement. A
          // cold automatic continuation cannot borrow a model edit,
          // old-process policy exception or different account/mode.
          if (
            expected.observedAt === undefined ||
            expected.providerInstanceId !== boundInstanceId ||
            failure.observedAt !== expected.observedAt ||
            current.providerInstanceId !== boundInstanceId ||
            current.status !== "ready" ||
            current.activeTurnId !== undefined ||
            current.runtimeMode !== context.openingPolicy.runtimeMode ||
            !isCodexResumeCursorSchema(current.resumeCursor) ||
            current.resumeCursor.threadId !== expected.providerThreadId ||
            context.runtime.closeIfFailedRoot === undefined ||
            input.modelSelection !== undefined ||
            input.expectedSubagentPolicySession !== undefined ||
            input.deliveryPriority !== undefined ||
            (input.interactionMode !== undefined &&
              input.interactionMode !== context.startInput.interactionMode)
          )
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "turn/start",
              detail: "The exact failed Codex session cannot be safely restarted.",
            });
          restarting = { context, current };
        }
      }
      const { daybreak, tier: requestedTier } = yield* getRequestRouting(input.modelSelection);
      if (daybreak.error)
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "sendTurn",
          issue: daybreak.error,
        });
      const tier =
        // Internal guarded continuations carry their exact existing policy, not
        // an unset composer choice. Preserve that policy (including native
        // omission). Ordinary new turns instead
        // resolve an absent selection to explicit Standard, so a preceding Fast
        // turn or native account default cannot silently enable paid routing.
        input.modelSelection === undefined &&
        (input.expectedFailedRoot !== undefined ||
          input.expectedSubagentPolicySession !== undefined)
          ? {}
          : requestedTier;
      if (tier.error)
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "sendTurn",
          issue: tier.error,
        });
      yield* prepareRuntimeHomeForRequest(input.threadId, "turn/start");

      const codexAttachments = yield* Effect.forEach(
        (input.attachments ?? []).filter((attachment) => attachment.type === "image"),
        (attachment) => resolveAttachment("turn/start", attachment),
        { concurrency: 1 },
      );

      const fileManifest = yield* prepareFileManifest(input, "turn/start");
      const prompt = appendFileAttachmentPrompt(input.input, fileManifest);

      let session = yield* requireSession(input.threadId);
      if (restarting !== undefined) {
        const { context, current } = restarting;
        const expected = input.expectedFailedRoot!;
        if (session !== context || sessions.get(input.threadId) !== context)
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "turn/start",
            detail: "The failed Codex session changed before retirement.",
          });
        // The immutable server attempt precedes this call. Reservation and exact
        // cleanup are cancellation-safe; a pending Stop is delivered before the
        // next interruptible opening, never while old teardown is unfinished.
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const retirement = readFailedRootRetirementResult(
              yield* context.runtime.closeIfFailedRoot!(expected),
            );
            if (retirement?.retired !== true)
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "turn/start",
                detail: "The failed Codex root changed before retirement.",
                ...(retirement?.retired === false
                  ? { failedRootRetirementRefusal: retirement.reason }
                  : {}),
              });
            yield* stopSessionInternal(context);
          }),
        );
        const opened = yield* startSessionWithPolicy(
          { ...context.startInput, resumeCursor: current.resumeCursor },
          {
            ...context.openingPolicy,
            // Later native model selection is recorded on the live snapshot;
            // never revert to the initial request's model during cold resume.
            model: current.model ?? context.openingPolicy.model,
          },
          true,
        );
        session = yield* requireSession(input.threadId);
        if (
          opened.providerInstanceId !== boundInstanceId ||
          opened.subagentRuntimeId === undefined ||
          opened.subagentRuntimeId === expected.subagentRuntimeId ||
          opened.status !== "ready" ||
          opened.activeTurnId !== undefined ||
          !isCodexResumeCursorSchema(opened.resumeCursor) ||
          opened.resumeCursor.threadId !== expected.providerThreadId
        ) {
          yield* stopSessionInternal(session);
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "turn/start",
            detail: "The restarted Codex conversation needs reconciliation.",
          });
        }
        recoverySession = {
          previousSubagentRuntimeId: expected.subagentRuntimeId,
          subagentRuntimeId: opened.subagentRuntimeId,
          providerThreadId: expected.providerThreadId,
        };
      }
      if (input.expectedSubagentPolicySession !== undefined)
        yield* assertExistingSubagentPolicy(input, yield* session.runtime.getSession);
      const reasoningEffort =
        input.modelSelection?.instanceId === boundInstanceId
          ? getModelSelectionStringOptionValue(input.modelSelection, "reasoningEffort")
          : undefined;
      if (
        preparedReservation !== undefined &&
        (recoveryPreparations.get(input.threadId) !== preparedReservation ||
          preparedReservation.retired ||
          preparedReservation.preparedContext !== session ||
          preparedReservation.preparedPolicy !== session.openingPolicy ||
          sessions.get(input.threadId) !== session ||
          session.stopped)
      )
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "turn/start",
          detail: "The prepared Codex owner changed before paid submission.",
        });
      const turn = yield* session.runtime
        .sendTurn({
          ...(input.expectedSubagentPolicySession !== undefined
            ? { expectedSubagentPolicySession: input.expectedSubagentPolicySession }
            : {}),
          ...(input.allowActiveTurnSteerFallback !== undefined
            ? { allowActiveTurnSteerFallback: input.allowActiveTurnSteerFallback }
            : {}),
          ...(input.expectedCompletedRootTurnId !== undefined
            ? { expectedCompletedRootTurnId: input.expectedCompletedRootTurnId }
            : {}),
          ...(input.expectedFailedRoot !== undefined && recoverySession === undefined
            ? { expectedFailedRoot: input.expectedFailedRoot, allowActiveTurnSteerFallback: false }
            : {}),
          ...(recoverySession !== undefined
            ? { expectedRecoverySession: recoverySession, allowActiveTurnSteerFallback: false }
            : {}),
          ...(prompt !== undefined ? { input: prompt } : {}),
          ...(input.modelSelection?.instanceId === boundInstanceId
            ? { model: input.modelSelection.model }
            : {}),
          ...(reasoningEffort
            ? {
                effort: reasoningEffort as EffectCodexSchema.V2TurnStartParams__ReasoningEffort,
              }
            : {}),
          ...(tier.serviceTier !== undefined ? { serviceTier: tier.serviceTier } : {}),
          ...(daybreak.cyberAccessProgram !== undefined
            ? { cyberAccessProgram: daybreak.cyberAccessProgram }
            : {}),
          ...(input.interactionMode !== undefined
            ? { interactionMode: input.interactionMode }
            : {}),
          ...(codexAttachments.length > 0 ? { attachments: codexAttachments } : {}),
        })
        .pipe(
          Effect.mapError((cause) => mapCodexRuntimeError(input.threadId, "turn/start", cause)),
        );
      // Retain only successful native model/tier evidence for this exact owner.
      // Saved account defaults do not mutate the scalar opening policy.
      session.openingPolicy = {
        ...session.openingPolicy,
        ...(input.modelSelection?.instanceId === boundInstanceId
          ? { model: input.modelSelection.model }
          : {}),
        ...(readCodexServiceTier(turn.resolvedServiceTier) !== undefined
          ? { serviceTier: readCodexServiceTier(turn.resolvedServiceTier) }
          : {}),
      };
      return { ...turn, ...(recoverySession !== undefined ? { recoverySession } : {}) };
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (preparedReservation) preparedReservation.pending = false;
        }),
      ),
    );
  });

  const forkSession: NonNullable<CodexAdapterShape["forkSession"]> = Effect.fn("forkSession")(
    function* (input) {
      yield* prepareRuntimeHomeForRequest(input.sourceThreadId, "thread/fork");
      const source = yield* requireSession(input.sourceThreadId);
      const sourceSession = yield* source.runtime.getSession;
      if (
        sourceSession.status === "connecting" ||
        sourceSession.status === "running" ||
        sourceSession.activeTurnId !== undefined
      ) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "forkSession",
          issue: "Codex source thread must be idle before it can be forked.",
        });
      }
      const resumeCursor = yield* source.runtime.forkThread.pipe(
        Effect.mapError((cause) =>
          mapCodexRuntimeError(input.sourceThreadId, "thread/fork", cause),
        ),
      );
      if (
        options?.nativeHistory &&
        sourceSession.cwd &&
        isCodexResumeCursorSchema(sourceSession.resumeCursor) &&
        resumeCursor.threadId !== sourceSession.resumeCursor.threadId
      )
        yield* options.nativeHistory.record({
          threadId: input.targetThreadId,
          nativeId: resumeCursor.threadId,
          cwd: sourceSession.cwd,
          created: true,
        });
      return {
        operationId: input.operationId,
        sourceThreadId: input.sourceThreadId,
        targetThreadId: input.targetThreadId,
        provider: PROVIDER,
        providerInstanceId: boundInstanceId,
        runtimeMode: sourceSession.runtimeMode,
        maxConcurrentSubagents: sourceSession.maxConcurrentSubagents ?? null,
        ...(sourceSession.codexContextWindowOverride !== undefined
          ? { codexContextWindowOverride: sourceSession.codexContextWindowOverride }
          : {}),
        ...(sourceSession.interactionMode !== undefined
          ? { interactionMode: sourceSession.interactionMode }
          : {}),
        ...(sourceSession.cwd !== undefined ? { cwd: sourceSession.cwd } : {}),
        ...(sourceSession.additionalDirectories !== undefined
          ? { additionalDirectories: sourceSession.additionalDirectories }
          : {}),
        ...(sourceSession.model !== undefined ? { model: sourceSession.model } : {}),
        ...(sourceSession.modelSelection !== undefined
          ? { modelSelection: sourceSession.modelSelection }
          : {}),
        resumeCursor,
      } satisfies ProviderSessionForkResult;
    },
  );

  const discardSessionFork: NonNullable<CodexAdapterShape["discardSessionFork"]> = Effect.fn(
    "discardSessionFork",
  )(function* (fork) {
    if (!isCodexResumeCursorSchema(fork.resumeCursor)) {
      return yield* new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation: "discardSessionFork",
        issue: "Codex fork resume state is invalid.",
      });
    }
    const source = yield* requireSession(fork.sourceThreadId);
    yield* source.runtime
      .discardFork(fork.resumeCursor)
      .pipe(
        Effect.mapError((cause) =>
          mapCodexRuntimeError(fork.sourceThreadId, "thread/delete", cause),
        ),
      );
  });

  const steerTurn: CodexAdapterShape["steerTurn"] = Effect.fn("steerTurn")(function* (input) {
    yield* prepareRuntimeHomeForRequest(input.threadId, "turn/steer");

    const codexAttachments = yield* Effect.forEach(
      (input.attachments ?? []).filter((attachment) => attachment.type === "image"),
      (attachment) => resolveAttachment("turn/steer", attachment),
      { concurrency: 1 },
    );

    const fileManifest = yield* prepareFileManifest(input, "turn/steer");
    const prompt = appendFileAttachmentPrompt(input.input, fileManifest);

    const session = yield* requireSession(input.threadId);
    if (input.expectedSubagentPolicySession !== undefined)
      yield* assertExistingSubagentPolicy(input, yield* session.runtime.getSession);
    // MessageId is an open Cafe entity id and may be arbitrarily large or
    // contain control code points. Bind it to a deterministic fixed-size token
    // before entering CodexSessionRuntime so provider-owned pending state,
    // app-server state, logs, and events never receive the raw identifier.
    const clientCorrelationId =
      input.messageId !== undefined
        ? buildCodexSteerClientCorrelationId(input.messageId)
        : undefined;
    return yield* session.runtime
      .steerTurn({
        expectedTurnId: input.expectedTurnId,
        ...(input.expectedSubagentPolicySession !== undefined
          ? { expectedSubagentPolicySession: input.expectedSubagentPolicySession }
          : {}),
        ...(clientCorrelationId !== undefined ? { clientCorrelationId } : {}),
        ...(prompt !== undefined ? { input: prompt } : {}),
        ...(codexAttachments.length > 0 ? { attachments: codexAttachments } : {}),
      })
      .pipe(Effect.mapError((cause) => mapCodexRuntimeError(input.threadId, "turn/steer", cause)));
  });

  const requireSession = Effect.fn("requireSession")(function* (threadId: ThreadId) {
    const session = sessions.get(threadId);
    if (!session || session.stopped) {
      return yield* new ProviderAdapterSessionNotFoundError({
        provider: PROVIDER,
        threadId,
      });
    }
    return session;
  });

  const interruptTurn: CodexAdapterShape["interruptTurn"] = (threadId, turnId) =>
    Effect.gen(function* () {
      const session = yield* requireSession(threadId);
      yield* session.runtime.interruptTurn(turnId);
      // Codex app-server can remain superficially healthy after an interrupt:
      // it may still ACK a later `turn/start` while never delivering the
      // provider-side item stream for that new turn. Upstream Codex persists
      // thread state independently of the app-server process, and
      // ProviderService keeps the durable resume cursor in its session binding,
      // so retiring the local process after a successful interrupt preserves
      // the conversation while preventing a poisoned app-server stream from
      // being reused for the user's next intent.
      yield* retireSession(
        threadId,
        "Codex turn interrupted; retiring app-server so the next turn resumes through a fresh process.",
        "codex.session.retired-after-turn-interrupt",
      );
    }).pipe(
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "turn/interrupt", cause),
      ),
    );

  const compactThread: NonNullable<CodexAdapterShape["compactThread"]> = (threadId) =>
    requireSession(threadId).pipe(
      // Compaction only summarizes native context; it does not own a desktop.
      Effect.flatMap((session) => session.runtime.compactThread),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/compact/start", cause),
      ),
    );

  const getGoal: NonNullable<CodexAdapterShape["getGoal"]> = (threadId) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.getGoal),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/goal/get", cause),
      ),
    );

  const setGoal: NonNullable<CodexAdapterShape["setGoal"]> = (input: ProviderThreadGoalSetInput) =>
    requireSession(input.threadId).pipe(
      Effect.flatMap((session) =>
        session.runtime.setGoal({
          ...(input.objective !== undefined ? { objective: input.objective } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget } : {}),
        }),
      ),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(input.threadId, "thread/goal/set", cause),
      ),
    );

  const clearGoal: NonNullable<CodexAdapterShape["clearGoal"]> = (threadId) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.clearGoal),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/goal/clear", cause),
      ),
    );

  const readThread: CodexAdapterShape["readThread"] = (threadId) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.readThread),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/read", cause),
      ),
      Effect.map((snapshot) => ({
        threadId,
        turns: projectCodexThreadTurns(snapshot.turns),
      })),
    );

  const readSubagentDetail: NonNullable<CodexAdapterShape["readSubagentDetail"]> = (
    threadId,
    subagentId,
    context,
  ) => {
    if (subagentId.trim().length === 0 || subagentId.length > CODEX_SUBAGENT_THREAD_ID_MAX_CHARS) {
      return Effect.fail(makeProviderSubagentDetailReadError("invalid-request"));
    }

    let historyDiagnostic: CodexSubagentHistoryDiagnostic | undefined;
    const onHistoryDiagnostic = (diagnostic: CodexSubagentHistoryDiagnostic) => {
      historyDiagnostic = { ...historyDiagnostic, ...diagnostic };
    };

    const readPersistedSnapshot = (resumeCursor = context?.resumeCursor) => {
      if (!isCodexResumeCursorSchema(resumeCursor)) {
        return Effect.fail(makeProviderSubagentDetailReadError("session-unavailable"));
      }

      const readTransient =
        options?.readTransientSubagentThread ??
        ((readOptions: CodexTransientSubagentHistoryReadOptions) =>
          readCodexSubagentThreadTransient(readOptions).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
          ));

      return transientSubagentHistoryReadSemaphore.withPermit(
        prepareRuntimeHome.pipe(
          // Shadow-home failures can contain private paths or credential-file
          // details. Collapse them before entering the shared daemon boundary.
          Effect.mapError(() => makeProviderSubagentDetailReadError("provider-unavailable")),
          Effect.andThen(
            Ref.get(transportPolicyRef).pipe(
              Effect.flatMap((transportPolicy) => {
                const runtimeTransportPolicy = toRuntimeTransportPolicy(transportPolicy);
                return readTransient({
                  binaryPath: codexConfig.binaryPath,
                  appServerCwd: serverConfig.stateDir,
                  ...(codexConfig.maxConcurrentSubagents !== undefined
                    ? { maxConcurrentSubagents: codexConfig.maxConcurrentSubagents }
                    : {}),
                  rootProviderThreadId: resumeCursor.threadId,
                  subagentThreadId: subagentId,
                  onHistoryDiagnostic,
                  ...(options?.environment ? { environment: options.environment } : {}),
                  ...(codexConfig.homePath ? { homePath: codexConfig.homePath } : {}),
                  ...(runtimeTransportPolicy !== undefined
                    ? { transportPolicy: runtimeTransportPolicy }
                    : {}),
                });
              }),
            ),
          ),
        ),
      );
    };

    const readSnapshot = Effect.suspend(() => {
      const liveSession = sessions.get(threadId);
      if (liveSession === undefined || liveSession.stopped) {
        return readPersistedSnapshot();
      }

      // Public item history includes native private variants before filtering.
      // Always isolate those bounded reads from the live notification channel:
      // an oversized historical item must not disconnect ongoing model work.
      // ProviderService supplies immutable history context, including explicit
      // null. Only internal calls lacking that context may use the live root
      // as provenance; they still launch the isolated read-only client.
      if (context === undefined || !("resumeCursor" in context)) {
        return liveSession.runtime.getSession.pipe(
          Effect.flatMap((liveProviderSession) =>
            readPersistedSnapshot(liveProviderSession.resumeCursor),
          ),
        );
      }
      return readPersistedSnapshot();
    });

    return readCodexSubagentHistorySafely(
      readSnapshot.pipe(
        // Provider history is a read-only convenience surface, not a model turn.
        // A wedged app-server read must release the transient-reader semaphore
        // and its scoped child instead of blocking every later detail request.
        Effect.timeoutOrElse({
          duration: CODEX_SUBAGENT_HISTORY_READ_TIMEOUT_MS,
          orElse: () => Effect.fail(makeProviderSubagentDetailReadError("provider-request-failed")),
        }),
      ),
      () => historyDiagnostic,
    ).pipe(
      Effect.map(canonicalizeCodexSubagentDetail),
      // A malformed provider client implementation can defect instead of
      // returning its declared typed error. Defects are also collapsed here so
      // their stack/cause cannot bypass the finite adapter error algebra.
      Effect.catchDefect(() =>
        Effect.fail(makeProviderSubagentDetailReadError("provider-request-failed")),
      ),
    );
  };

  const rollbackThread: CodexAdapterShape["rollbackThread"] = (threadId, numTurns) => {
    if (!Number.isSafeInteger(numTurns) || numTurns < 1) {
      return Effect.fail(
        new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "rollbackThread",
          issue: "numTurns must be a safe integer >= 1.",
        }),
      );
    }

    return requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.rollbackThread(numTurns)),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/revert", cause),
      ),
      Effect.map((snapshot) => ({
        threadId,
        turns: projectCodexThreadTurns(snapshot.turns),
      })),
    );
  };

  const respondToRequest: CodexAdapterShape["respondToRequest"] = (threadId, requestId, decision) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.respondToRequest(requestId, decision)),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "item/requestApproval/decision", cause),
      ),
    );

  const respondToUserInput: CodexAdapterShape["respondToUserInput"] = (
    threadId,
    requestId,
    answers,
  ) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.respondToUserInput(requestId, answers)),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "item/tool/requestUserInput", cause),
      ),
    );

  const snoozeUserInput: NonNullable<CodexAdapterShape["snoozeUserInput"]> = (
    threadId,
    requestId,
  ) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.snoozeUserInput(requestId)),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "item/tool/requestUserInput/snooze", cause),
      ),
    );

  const resolveInteractionUrl: NonNullable<CodexAdapterShape["resolveInteractionUrl"]> = (
    threadId,
    requestId,
  ) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) =>
        session.runtime.resolveInteractionUrl
          ? session.runtime
              .resolveInteractionUrl(requestId)
              .pipe(
                Effect.mapError((cause) =>
                  mapCodexRuntimeError(threadId, "resolveInteractionUrl", cause),
                ),
              )
          : Effect.fail(
              new ProviderAdapterRequestError({
                provider: "codex",
                method: "resolveInteractionUrl",
                detail: "Authorization request is unavailable.",
              }),
            ),
      ),
    );

  const writeNativeEvent = Effect.fn("writeNativeEvent")(function* (event: ProviderEvent) {
    if (!nativeEventLogger) {
      return;
    }
    yield* nativeEventLogger.write(
      redactCodexImageGenerationMetadata(sanitizeNativeProviderEventForLog(event)),
      event.threadId,
    );
  });

  const terminalizeAuthRecoveryForAdapterStop = Effect.fn(
    "CodexAdapter.terminalizeAuthRecoveryForAdapterStop",
  )(function* (session: CodexAdapterSessionContext) {
    if (session.activeAuthRecoveryTasksById.size === 0) {
      return;
    }
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const stopIdentity = hashTextSha256(
      encodeProviderJsonString([
        String(session.threadId),
        Array.from(session.activeAuthRecoveryTasksById.keys()).toSorted(),
      ]),
    ).slice(0, 32);
    const terminalEvents = reconcileCodexAuthRecoveryLifecycle(
      {
        id: EventId.make(`codex-auth-recovery-adapter-stop:${stopIdentity}`),
        kind: "session",
        provider: PROVIDER,
        threadId: session.threadId,
        createdAt,
        method: "session/closed",
        message: "Provider session stopped",
      },
      session.threadId,
      session.activeAuthRecoveryTasksById,
    );
    yield* Queue.offerAll(runtimeEventQueue, terminalEvents).pipe(Effect.asVoid);
  });

  const stopSessionInternal = Effect.fn("stopSessionInternal")(function* (
    session: CodexAdapterSessionContext,
  ) {
    // Stop native production first, then wait for the event bridge to retire
    // before reading its mutable recovery-task set. This ordering closes the
    // narrow race where a notification already queued by app-server could add
    // a task immediately after an earlier cleanup snapshot. The explicit
    // terminal projection below remains necessary because interrupting the
    // bridge can intentionally prevent a queued session/closed edge from being
    // projected. Its queue is adapter-owned, so closing the session scope does
    // not discard the resulting canonical task terminals.
    // A native closed event may already own cleanup. Await its exact shared
    // completion rather than treating a stopped flag as completed retirement.
    yield* retireSessionContext(session);
    yield* Fiber.interrupt(session.eventFiber).pipe(Effect.ignore);
    yield* terminalizeAuthRecoveryForAdapterStop(session);
  });

  const stopSession: CodexAdapterShape["stopSession"] = (threadId) =>
    Effect.gen(function* () {
      yield* retireRecoveryPreparation(threadId);
      const session = sessions.get(threadId);
      if (!session) {
        return;
      }
      yield* stopSessionInternal(session);
    });

  // A finished preparation tombstone stays in `recoveryPreparations` until
  // bounded pruning so stale reads and replayed permits still fail closed, but
  // only an unfinished, pending, or uncertain recovery may block idle reaping.
  const isRecoveryPreparationFinished = (
    reservation: CodexFailedRootPreparationReservation,
  ): boolean => {
    if (
      (reservation.preparedContext?.retirementStarted === true &&
        !reservation.preparedContext.retirementCleanupJoined) ||
      (reservation.preparedContext === undefined &&
        reservation.openingScopeOwned &&
        !reservation.openingScopeCleanupJoined) ||
      reservation.pending ||
      reservation.cancellationPending
    ) {
      return false;
    }
    if (reservation.result.state === "consumed") {
      return mayPruneCodexFailedRootPreparation({
        oldRetired: reservation.oldRetired,
        oldCleanupJoined: reservation.oldCleanupJoined,
        pending: reservation.pending,
        state: reservation.result.state,
      });
    }
    if (reservation.result.state === "retired") {
      return !reservation.oldRetired || reservation.oldCleanupJoined;
    }
    return false;
  };

  const reapIdleSession: NonNullable<CodexAdapterShape["reapIdleSession"]> = (
    threadId,
    expectedRuntimeId,
  ) =>
    Effect.gen(function* () {
      const blocksIdleReap = () => {
        const recovery = recoveryPreparations.get(threadId);
        return recovery !== undefined && !isRecoveryPreparationFinished(recovery);
      };
      if (blocksIdleReap()) {
        return false;
      }
      const session = sessions.get(threadId);
      if (
        !session ||
        session.stopped ||
        session.retirementStarted ||
        (session.subagentRuntimeId !== undefined &&
          session.subagentRuntimeId !== expectedRuntimeId) ||
        !session.runtime.closeIfIdle
      ) {
        return false;
      }
      const snapshot = yield* session.runtime.getSession;
      if (
        blocksIdleReap() ||
        sessions.get(threadId) !== session ||
        session.stopped ||
        session.retirementStarted ||
        snapshot.subagentRuntimeId !== expectedRuntimeId
      ) {
        return false;
      }
      if (!(yield* session.runtime.closeIfIdle)) {
        return false;
      }
      yield* stopSessionInternal(session);
      return true;
    });

  const listSessions: CodexAdapterShape["listSessions"] = () =>
    Effect.forEach(
      Array.from(sessions.values()).filter((session) => !session.stopped),
      (session) => session.runtime.getSession,
      { concurrency: 1 },
    );

  const getSession: NonNullable<CodexAdapterShape["getSession"]> = (threadId) =>
    Effect.suspend(() => {
      const session = sessions.get(threadId);
      if (!session || session.stopped) {
        return Effect.succeed(Option.none<ProviderSession>());
      }
      return session.runtime.getSession.pipe(Effect.map(Option.some));
    });

  const hasSession: CodexAdapterShape["hasSession"] = (threadId) =>
    Effect.succeed(Boolean(sessions.get(threadId) && !sessions.get(threadId)?.stopped));

  const stopAll: CodexAdapterShape["stopAll"] = () =>
    Effect.forEach(
      Array.from(new Set([...sessions.keys(), ...recoveryPreparations.keys()])),
      stopSession,
      {
        concurrency: 1,
        discard: true,
      },
    ).pipe(Effect.asVoid);

  yield* Effect.acquireRelease(Effect.void, () =>
    stopAll().pipe(
      Effect.andThen(Queue.shutdown(runtimeEventQueue)),
      Effect.andThen(managedNativeEventLogger?.close() ?? Effect.void),
      Effect.ignore,
    ),
  );

  return {
    provider: PROVIDER,
    capabilities: {
      get subagentConcurrency() {
        return options?.getSubagentConcurrencySupport?.() ?? false;
      },
      get codexContextWindow() {
        return options?.getCodexContextWindowSupport?.() ?? false;
      },
      get codexPostTurnCompaction() {
        return options?.getCodexPostTurnCompactionSupport?.() ?? false;
      },
      get codexContextCompaction() {
        return options?.getCodexContextWindowSupport?.() ?? false;
      },
      subagentPolicyContinuation: true,
      codexFailedRootRestart: true,
      codexPhasedFailedRootRecovery: true,
      sessionModelSwitch: "in-session",
      liveSteer: "supported",
      manualCompaction: "supported",
      threadGoals: "supported",
      sessionFork: "supported",
      conversationRollback: "supported",
    },
    startSession,
    forkSession,
    discardSessionFork,
    sendTurn,
    prepareFailedRootRecovery,
    readFailedRootRecovery,
    cancelFailedRootRecovery,
    steerTurn,
    interruptTurn,
    computerUse: (input) =>
      Effect.suspend(() => {
        const session = sessions.get(input.threadId);
        if (
          input.instanceId !== boundInstanceId ||
          !session ||
          session.stopped ||
          session.subagentRuntimeId !== input.runtimeId ||
          !session.runtime.computerUse
        )
          return Effect.succeed({ report: null });
        return session.runtime.computerUse(input);
      }),
    compactThread,
    getGoal,
    setGoal,
    clearGoal,
    readThread,
    readSubagentDetail,
    rollbackThread,
    respondToRequest,
    respondToUserInput,
    resolveInteractionUrl,
    snoozeUserInput,
    stopSession,
    reapIdleSession,
    listSessions,
    getSession,
    hasSession,
    stopAll,
    get streamEvents() {
      return Stream.fromQueue(runtimeEventQueue);
    },
  } satisfies CodexAdapterShape;
});

// NOTE: the old `CodexAdapterLive` / `makeCodexAdapterLive` singleton Layer
// exports have been removed as part of the per-instance-driver refactor.
// `makeCodexAdapter(codexConfig, options?)` is now invoked directly by
// `CodexDriver.create()` for each configured instance; downstream consumers
// (server bootstrap, integration harness, this module's tests) will be
// migrated to the registry in a follow-up pass.
