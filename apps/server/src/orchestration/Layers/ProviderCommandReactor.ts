import { createHash } from "node:crypto";
import {
  type ChatAttachment,
  CommandId,
  DEFAULT_RUNTIME_MODE,
  EventId,
  MessageId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  ProviderDriverKind,
  MaxConcurrentSubagents,
  type ProjectId,
  type OrchestrationSession,
  type OrchestrationThread,
  type ProviderInteractionMode,
  type ProviderSendTurnInput,
  type ProviderSteerTurnInput,
  type ProviderTurnStartResult,
  type ProviderTurnConfiguration,
  ProviderInstanceId,
  SubagentRuntimeId,
  ThreadId,
  type ProviderSession,
  type ProviderSubagentPolicySession,
  type ProviderPolicyContinuationSession,
  type RuntimeMode,
  TurnId,
  type ThreadTurnRuntimeRecovery,
  DEFAULT_PROVIDER_INTERACTION_MODE,
} from "@cafecode/contracts";
import {
  providerStartupFailureDetail,
  readProviderStartupFailureCategory,
  type ProviderStartupFailureCategory,
} from "@cafecode/shared/providerStartupFailure";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { readAstreaOwner, isAstreaSelection } from "../../provider/astreaPrivacy.ts";
import { makeDrainableWorker, type DrainableWorker } from "@cafecode/shared/DrainableWorker";

import { resolveThreadWorkspaceCwd, resolveThreadWorkspaceDirectories } from "../workspaceCwd.ts";
import { increment, orchestrationEventsProcessedTotal } from "../../observability/Metrics.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterValidationError,
  ProviderValidationError,
} from "../../provider/Errors.ts";
import type { ProviderServiceError } from "../../provider/Errors.ts";
import { hasLiveProviderRuntimeOwner } from "../../provider/providerRuntimeOwnerEvidence.ts";
import { sessionLifecycleSnapshot, isSupersededSessionLifecycle } from "../sessionLifecycle.ts";
import { getCodexRootTurnCompletion } from "../../provider/codexRootTurnCompletion.ts";
import * as Exit from "effect/Exit";
import { codexFailedRootPreparationCommitment } from "../../provider/codexFailedRootPreparation.ts";
import { matchesSubagentPolicySession } from "../../provider/subagentPolicyContinuation.ts";
import { makeProviderSessionTitle } from "../../provider/providerSessionTitle.ts";
import {
  resolveSubagentConcurrencyPolicy,
  hasSubagentConcurrencyChange,
  hasActiveSubagentSessionWork,
} from "../../provider/subagentConcurrencyPolicy.ts";
import {
  resolveCodexContextWindowPolicy,
  hasCodexContextWindowChange,
  hasCodexPostTurnChange,
  readCodexAutoCompactTokenLimit,
} from "../../provider/codexContextWindowPolicy.ts";
import { selectedCodexCompactionConfig } from "@cafecode/shared/codexCompaction";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { ProviderAdapterRegistry } from "../../provider/Services/ProviderAdapterRegistry.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBinding,
} from "../../provider/Services/ProviderSessionDirectory.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  makeMcpQuestionResolutionActivity,
  makeNativeMcpQuestionResolutionItems,
} from "../mcpQuestionNotice.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  ProviderCommandReactor,
  type ProviderCommandReactorShape,
} from "../Services/ProviderCommandReactor.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ServerConfig } from "../../config.ts";
import { isSqliteLockTimeoutError } from "../../persistence/sqliteLockRetry.ts";
import { makeStandaloneWorkspaceStore } from "../standaloneWorkspace.ts";
import {
  composeSystemPromptProviderInput,
  readSystemPromptFileForInjection,
} from "../../systemPromptFile.ts";
import { makeProviderTurnRecoveryEvidenceReader } from "../providerTurnRecoveryEvidence.ts";
import {
  runtimeRecoveryPreparationDelayMs,
  makeRuntimeRecoveryBarrierReader,
  makeCodexTransientRecoveryChainReader,
  buildCodexTransientFailureMarkerPayload,
  codexTransientAcceptanceCommandId,
  codexRecoveryConversationCommitment,
  codexTransientRecoveryDelayMs,
  saturateRuntimeRecoveryAttempt,
} from "../providerRuntimeRecovery.ts";
import {
  codexFailedRootRetryClaimCommandId,
  codexFailedRootRetryRequestCommitment,
  makeCodexFailedRootRetryReader,
} from "../codexFailedRootRetry.ts";
import {
  composeProviderContinuationBootstrapInput,
  ProviderContinuationInputTooLargeError,
} from "../providerContinuationBootstrap.ts";
import { isPersistedBindingContinuationMismatch } from "../../provider/providerContinuation.ts";
import {
  isScheduledFollowUpAuthorized,
  verifyScheduledFollowUpDispatch,
} from "../../scheduledFollowups/authorization.ts";
import { canSteerScheduledTurn } from "../../scheduledFollowups/steering.ts";
import {
  buildCodexSteerAcceptedActivityCommand,
  buildCodexSteerDeliveredActivityCommand,
  buildCodexSteerDeliveryAttemptedActivityCommand,
  buildCodexSteerNextTurnQueuedCommand,
  buildCodexSteerRecoveredActivityCommand,
  buildCodexSteerRecoveryQueuedCommand,
  buildTerminalCodexSteerRecoveryCommands,
  codexSteerAcceptanceEvidenceFromProjection,
  type CodexSteerAcceptanceEvidence,
  type CodexSteerNextTurnReason,
  decideCodexSteerRecovery,
} from "../codexSteerRecovery.ts";
import {
  providerTurnConfigurationCommand,
  snapshotProviderTurnConfiguration,
  withResolvedGeminiConfiguration,
} from "../providerTurnConfiguration.ts";
const encodeJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
class ManualCompactionUnavailableError extends Data.TaggedError(
  "ManualCompactionUnavailableError",
)<{
  readonly message: string;
}> {}

const isProviderAdapterRequestError = Schema.is(ProviderAdapterRequestError);
const isProviderAdapterProcessError = Schema.is(ProviderAdapterProcessError);
const isProviderAdapterValidationError = Schema.is(ProviderAdapterValidationError);
const isProviderValidationError = Schema.is(ProviderValidationError);
const isProviderDriverKind = Schema.is(ProviderDriverKind);

/**
 * Providers whose native resume cursor is strictly bound to one workspace
 * directory. When a thread moves to another project or worktree, these drivers
 * cannot reuse the old-workspace cursor and must open a fresh native session
 * seeded with Cafe's visible prior conversation transcript.
 */
function isWorkspaceBoundResumeDriver(driver: ProviderDriverKind): boolean {
  return driver === "gemini" || driver === "opencode" || driver === "axiom" || driver === "muse";
}

function readPersistedBindingCwd(binding: ProviderRuntimeBinding): string | undefined {
  const payload = readRecord(binding.runtimePayload);
  const payloadCwd = payload?.cwd;
  if (typeof payloadCwd === "string" && payloadCwd.trim().length > 0) {
    return payloadCwd.trim();
  }
  const cursor = readRecord(binding.resumeCursor);
  if (binding.provider === "gemini" || binding.provider === "muse") {
    const cursorCwd = cursor?.cwd;
    if (typeof cursorCwd === "string" && cursorCwd.trim().length > 0) {
      return cursorCwd.trim();
    }
  }
  if (binding.provider === "opencode") {
    const cursorDirectory = cursor?.directory;
    if (typeof cursorDirectory === "string" && cursorDirectory.trim().length > 0) {
      return cursorDirectory.trim();
    }
  }
  return undefined;
}
const RAW_PROVIDER_PROCESS_FAILURE_PATTERN =
  /\b(?:ProviderAdapterProcessError|Provider adapter process error|process exited with code|Claude Code process exited|Codex CLI .*failed to run)\b/i;

type ProviderIntentEvent = Extract<
  OrchestrationEvent,
  {
    type:
      | "thread.runtime-mode-set"
      | "thread.turn-start-requested"
      | "thread.turn-interrupt-requested"
      | "thread.turn-steer-requested"
      | "thread.approval-response-requested"
      | "thread.user-input-response-requested"
      | "thread.user-input-snooze-requested"
      | "thread.session-stop-requested"
      | "thread.goal-set-requested"
      | "thread.compaction-requested"
      | "thread.goal-clear-requested";
  }
>;

type RuntimeLossEvent = Extract<OrchestrationEvent, { type: "thread.activity-appended" }>;
type RuntimeRecoveryRetry = {
  readonly _tag: "runtime-recovery-retry";
  readonly event: Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>;
  readonly attempt: number;
  readonly delayElapsed?: boolean;
};
type CodexTransientMarkerRetry = {
  readonly _tag: "codex-transient-marker-retry";
  readonly event: RuntimeLossEvent;
  readonly attempt: number;
};
type ReactorWork =
  | ProviderIntentEvent
  | RuntimeLossEvent
  | RuntimeRecoveryRetry
  | CodexTransientMarkerRetry
  | { readonly _tag: "codex-prepared-submission"; readonly run: Effect.Effect<void> }
  | {
      readonly _tag: "codex-startup-steer-recovery";
      readonly event: Extract<ProviderIntentEvent, { type: "thread.turn-steer-requested" }>;
      readonly complete: Deferred.Deferred<void>;
    };
interface PreparedProviderTurn {
  readonly request: ProviderSendTurnInput;
  readonly configuration: ProviderTurnConfiguration | undefined;
  readonly activeTurnId: TurnId | undefined;
  /** This exact ordinary request carried a duplicate's visible context. */
  readonly copiedContextBootstrap?: boolean;
  /** Saved intent was retained, but this submission did not apply its override. */
  readonly subagentLimitNotApplied?: number;
}
const isRuntimeLossEvent = (event: OrchestrationEvent): event is RuntimeLossEvent =>
  event.type === "thread.activity-appended" &&
  event.payload.activity.kind === "runtime.warning" &&
  (readRecord(event.payload.activity.payload)?.recovery === "provider-runtime-ownership-lost" ||
    readRecord(event.payload.activity.payload)?.recovery === "codex-transient-root-failed");

function toNonEmptyProviderInput(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : undefined;
}

function mapProviderSessionStatusToOrchestrationStatus(
  status: "connecting" | "ready" | "running" | "error" | "closed",
): OrchestrationSession["status"] {
  switch (status) {
    case "connecting":
      return "starting";
    case "running":
      return "running";
    case "error":
      return "error";
    case "closed":
      return "stopped";
    case "ready":
    default:
      return "ready";
  }
}

function activeTurnIdFromDurableBinding(
  binding: Pick<ProviderRuntimeBinding, "runtimePayload">,
  observedAtMs: number,
): TurnId | undefined {
  const payload = binding.runtimePayload;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return undefined;
  }
  if (!hasLiveProviderRuntimeOwner(payload, observedAtMs)) {
    return undefined;
  }
  const activeTurnId = (payload as Readonly<Record<string, unknown>>).activeTurnId;
  return typeof activeTurnId === "string" && activeTurnId.trim().length > 0
    ? TurnId.make(activeTurnId)
    : undefined;
}

type CodexSteerRecoveryLiveness =
  | {
      readonly _tag: "active";
      readonly activeTurnId: TurnId;
      readonly localSession: ProviderSession | undefined;
      readonly durableBinding: ProviderRuntimeBinding | undefined;
    }
  | {
      readonly _tag: "inactive";
      readonly localSession: ProviderSession | undefined;
      readonly durableBinding: ProviderRuntimeBinding | undefined;
    }
  | {
      readonly _tag: "unknown";
      readonly reason:
        | "local-session-read-failed"
        | "durable-binding-read-failed"
        | "durable-owner-unverified"
        | "provider-ownership-conflict"
        | "active-turn-unresolved"
        | "active-turn-conflict";
    };

function areStringArraysEqual(
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined,
): boolean {
  const normalizedLeft = left ?? [];
  const normalizedRight = right ?? [];
  return (
    normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((entry, index) => entry === normalizedRight[index])
  );
}

function providerDriverDisplayName(value: string | undefined): string {
  switch (value) {
    case "claudeAgent":
      return "Claude";
    case "codex":
      return "Codex";
    case "grok":
      return "Grok Build";
    case "opencode":
      return "OpenCode";
    default:
      return providerErrorLabel(value);
  }
}

const turnStartKeyForEvent = (event: ProviderIntentEvent): string =>
  event.commandId !== null ? `command:${event.commandId}` : `event:${event.eventId}`;

const serverCommandId = (tag: string): CommandId =>
  CommandId.make(`server:${tag}:${crypto.randomUUID()}`);

const HANDLED_TURN_START_KEY_MAX = 10_000;
const HANDLED_TURN_START_KEY_TTL = Duration.minutes(30);
function nativeChatInteractionMode(provider: ProviderDriverKind): ProviderInteractionMode {
  // Gemini's session configuration reports Default. Its process still needs
  // the explicit bypass launch flag for the exact configured Gemini account.
  return provider === "gemini" ? "gemini-bypass" : DEFAULT_PROVIDER_INTERACTION_MODE;
}
/**
 * Placeholder titles that automatic title generation may replace. "New chat"
 * is the current default seed; "New thread" is the legacy seed that existing
 * chats may still carry, so it must stay replaceable.
 */
const DEFAULT_THREAD_TITLES: ReadonlySet<string> = new Set(["New chat", "New thread"]);
const ORPHANED_TURN_START_RESTART_DETAIL =
  "Turn start was interrupted by application restart before a provider turn started. The prompt was not resent automatically to avoid duplicate provider work; resend the message to continue.";
const ORPHANED_ACTIVE_TURN_RESTART_DETAIL =
  "The provider process ended during an active turn. Cafe Code closed the stale running state after restart; send a follow-up to continue from the retained transcript.";
// Stop can fail while retiring any of the provider's private tools. Neither
// a cleanup stack nor its file paths belong in persisted chat activity.
const INTERRUPT_FAILURE_DETAIL =
  "Cafe couldn't confirm that the provider stopped. Check the chat before retrying.";
const INTERRUPT_RETRY_RESTART_DETAIL =
  "Cafe Code restored a pending Stop after backend restart and cancelled the same provider-owned turn.";

export function providerErrorLabel(value: string | undefined): string {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : "unknown";
}

export function providerErrorLabelFromInstanceHint(input: {
  readonly instanceId?: string | undefined;
  readonly modelSelectionInstanceId?: string | undefined;
  readonly sessionProvider?: string | undefined;
}): string {
  return providerErrorLabel(
    input.instanceId ?? input.modelSelectionInstanceId ?? input.sessionProvider,
  );
}

function canReplaceThreadTitle(currentTitle: string, titleSeed?: string): boolean {
  const trimmedCurrentTitle = currentTitle.trim();
  if (DEFAULT_THREAD_TITLES.has(trimmedCurrentTitle)) {
    return true;
  }

  const trimmedTitleSeed = titleSeed?.trim();
  return trimmedTitleSeed !== undefined && trimmedTitleSeed.length > 0
    ? trimmedCurrentTitle === trimmedTitleSeed
    : false;
}

function findProviderAdapterRequestError(
  cause: Cause.Cause<unknown>,
): ProviderAdapterRequestError | undefined {
  const failReason = cause.reasons.find(Cause.isFailReason);
  return isProviderAdapterRequestError(failReason?.error) ? failReason.error : undefined;
}

/**
 * A provider instance is absent only when the local registry or remote daemon
 * says so explicitly. Transport errors such as `ECONNREFUSED` are operational
 * outages and must remain retryable failures instead of being rewritten as a
 * configuration problem.
 */
export function isProviderInstanceMissingError(error: ProviderServiceError): boolean {
  if (error._tag === "ProviderUnsupportedError" || error._tag === "ProviderInstanceNotFoundError") {
    return true;
  }
  return (
    error._tag === "ProviderAdapterRequestError" &&
    (error.remoteErrorTag === "ProviderUnsupportedError" ||
      error.remoteErrorTag === "ProviderInstanceNotFoundError")
  );
}

type CodexNonSteerableTurnKind = "review" | "compact";

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readCodexNonSteerableTurnKindFromData(
  value: unknown,
): CodexNonSteerableTurnKind | undefined {
  const data = readRecord(value);
  const codexErrorInfo = readRecord(data?.codexErrorInfo ?? data?.codex_error_info);
  const activeTurnNotSteerable = readRecord(
    codexErrorInfo?.activeTurnNotSteerable ?? codexErrorInfo?.active_turn_not_steerable,
  );
  const turnKind = activeTurnNotSteerable?.turnKind ?? activeTurnNotSteerable?.turn_kind;
  return turnKind === "review" || turnKind === "compact" ? turnKind : undefined;
}

function readNestedCodexNonSteerableTurnKind(
  value: unknown,
  seen = new WeakSet<object>(),
): CodexNonSteerableTurnKind | undefined {
  const structured = readCodexNonSteerableTurnKindFromData(value);
  if (structured !== undefined) {
    return structured;
  }

  const record = readRecord(value);
  if (record === undefined) {
    return undefined;
  }
  if (seen.has(record)) {
    return undefined;
  }
  seen.add(record);

  return (
    readNestedCodexNonSteerableTurnKind(record.data, seen) ??
    readNestedCodexNonSteerableTurnKind(record.cause, seen)
  );
}

function detectCodexNonSteerableTurnKind(
  cause: Cause.Cause<unknown>,
): CodexNonSteerableTurnKind | undefined {
  const providerError = findProviderAdapterRequestError(cause);
  const structured = readNestedCodexNonSteerableTurnKind(providerError?.cause);
  if (structured !== undefined) {
    return structured;
  }

  const detail = `${providerError?.detail ?? ""}\n${Cause.pretty(cause)}`.toLowerCase();
  if (detail.includes("cannot steer a review turn")) {
    return "review";
  }
  if (detail.includes("cannot steer a compact turn")) {
    return "compact";
  }
  return undefined;
}

function findProviderAdapterProcessError(
  cause: Cause.Cause<unknown>,
): ProviderAdapterProcessError | undefined {
  for (const reason of cause.reasons) {
    if (!Cause.isFailReason(reason)) continue;
    const error = reason.error;
    if (isProviderAdapterProcessError(error)) {
      return error;
    }
  }
  return undefined;
}

function findProviderAdapterValidationError(
  cause: Cause.Cause<unknown>,
): ProviderAdapterValidationError | undefined {
  const failReason = cause.reasons.find(Cause.isFailReason);
  return isProviderAdapterValidationError(failReason?.error) ? failReason.error : undefined;
}

function formatDrainingStartProviderValidationDetail(
  cause: Cause.Cause<unknown>,
): string | undefined {
  const failReason = cause.reasons.find(Cause.isFailReason);
  const error = failReason?.error;
  if (
    !isProviderValidationError(error) ||
    error.operation !== "ProviderDaemonRemoteProviderService.startSession"
  ) {
    return undefined;
  }
  if (
    error.issue ===
    "The previous Codex session could not confirm it was idle. No replacement was started."
  ) {
    return error.issue;
  }
  if (error.issue.endsWith(" still has an active session on a draining provider daemon.")) {
    return "This chat still has an active session on a restarting provider runtime. Wait for it to finish or stop it before switching providers.";
  }
  if (error.issue.endsWith(" has pending work on a draining provider daemon.")) {
    return "This chat still has pending work on a restarting provider runtime. Wait for it to finish or stop it before switching providers.";
  }
  return undefined;
}

function sanitizeProviderFailureDetail(detail: string, processFailure = false): string {
  return processFailure || RAW_PROVIDER_PROCESS_FAILURE_PATTERN.test(detail)
    ? "Provider runtime request failed. Check the selected provider account, model access, and local CLI install."
    : detail;
}

function isUnsupportedLiveSteerFailure(cause: Cause.Cause<unknown>): boolean {
  const providerError = findProviderAdapterRequestError(cause);
  if (
    providerError?.remoteErrorTag === "gemini-follow-up-not-admitted" ||
    providerError?.remoteErrorTag === "muse-follow-up-not-admitted"
  ) {
    return (
      ((providerError.provider === "gemini" || providerError.provider === "muse") &&
        providerError.remoteErrorTag === providerError.provider + "-follow-up-not-admitted" &&
        providerError.method === "steerTurn") ||
      (providerError.provider === "provider-daemon" &&
        (providerError.method === "steerTurn" || providerError.method === "sendTurn"))
    );
  }
  const detail = `${providerError?.detail ?? ""}\n${Cause.pretty(cause)}`.toLowerCase();
  return detail.includes("does not support live steering");
}

function isRejectedGrokInterjectFailure(cause: Cause.Cause<unknown>): boolean {
  const providerError = findProviderAdapterRequestError(cause);
  const detail = `${providerError?.detail ?? ""}\n${Cause.pretty(cause)}`.toLowerCase();
  return (
    (String(providerError?.provider ?? "") === "grok" &&
      providerError?.method === "x.ai/interject") ||
    (detail.includes("(grok)") && detail.includes("x.ai/interject"))
  );
}

function isChangedAxiomSteerSettingsFailure(cause: Cause.Cause<unknown>): boolean {
  const error = findProviderAdapterRequestError(cause);
  const details = [
    "AstreaAI web consent changed. Deliver as a new turn.",
    "AstreaAI MCP settings changed. Deliver as a new turn.",
    // A long-running daemon from before the rename can still own this turn.
    "Axiom web consent changed; deliver as a new turn.",
    "Axiom MCP settings changed; deliver as a new turn.",
  ];
  return details.some((detail) => matches(detail));
  function matches(detail: string) {
    return (
      (error?.provider === "axiom" &&
        error.method === "_axiom/turn/steer" &&
        error.detail === detail) ||
      (error?.provider === "provider-daemon" &&
        error.method === "steerTurn" &&
        error.detail.includes(
          `Provider adapter request failed (axiom) for _axiom/turn/steer: ${detail}`,
        ))
    );
  }
}

function isCodexNoActiveTurnToSteerFailure(
  cause: Cause.Cause<unknown>,
  admittedProvider: string | null | undefined,
): boolean {
  // The already admitted session, not error prose or an account-name prefix,
  // determines which provider may use this resubmission recovery.
  if (admittedProvider !== "codex") return false;
  const error = findProviderAdapterRequestError(cause);
  if (!error) return false;
  const codexRequest =
    (error.provider === "codex" && error.method === "turn/steer") ||
    (error.provider === "provider-daemon" &&
      error.method === "steerTurn" &&
      error.remoteErrorTag === "ProviderAdapterRequestError" &&
      // The authenticated RPC decoder prepends the structured error tag;
      // preserve that exact canonical wrapper, including its method/driver.
      error.detail.startsWith(
        "ProviderAdapterRequestError: Provider adapter request failed (codex) for turn/steer:",
      ));
  return codexRequest && error.detail.toLowerCase().includes("no active turn to steer");
}

function detectCodexActiveTurnRunningStartFailure(cause: Cause.Cause<unknown>): TurnId | undefined {
  const providerError = findProviderAdapterRequestError(cause);
  const detail = `${providerError?.detail ?? ""}\n${Cause.pretty(cause)}`;
  if (!detail.toLowerCase().includes("cannot start a new codex turn while active turn")) {
    return undefined;
  }
  const match = /active turn '([^']+)' is running/.exec(detail);
  return match?.[1] ? TurnId.make(match[1]) : undefined;
}

function codexNonSteerableDetail(turnKind: CodexNonSteerableTurnKind): string {
  return `Codex reported a ${turnKind} active turn. Cafe Code preserved this follow-up for automatic delivery after the active turn is ready.`;
}

function retryableFollowUpDetail(): string {
  return "Cafe Code preserved this follow-up for automatic delivery after the active turn is ready.";
}

function isUnknownPendingApprovalRequestError(cause: Cause.Cause<ProviderServiceError>): boolean {
  const error = findProviderAdapterRequestError(cause);
  if (error) {
    const detail = error.detail.toLowerCase();
    return (
      detail.includes("unknown pending approval request") ||
      detail.includes("unknown pending permission request")
    );
  }
  const message = Cause.pretty(cause);
  return (
    message.includes("unknown pending approval request") ||
    message.includes("unknown pending permission request")
  );
}

function isUnknownPendingUserInputRequestError(cause: Cause.Cause<ProviderServiceError>): boolean {
  const error = findProviderAdapterRequestError(cause);
  if (error) {
    return error.detail.toLowerCase().includes("unknown pending user-input request");
  }
  return Cause.pretty(cause).toLowerCase().includes("unknown pending user-input request");
}

function stalePendingRequestDetail(
  requestKind: "approval" | "user-input",
  requestId: string,
): string {
  return `Stale pending ${requestKind} request: ${requestId}. Provider callback state does not survive app restarts or recovered sessions. Restart the turn to continue.`;
}

const make = Effect.gen(function* () {
  const reactorScope = yield* Effect.scope;
  const orchestrationEngine = yield* OrchestrationEngineService;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const providerService = yield* ProviderService;
  // A successful response call only claims the native callback; Claude can
  // still cancel before publishing its canonical settlement. Keep these two
  // independent witnesses joined to the exact immutable MCP intent. The live
  // observer is registered before native I/O, so either arrival order works.
  // This bounded, scope-owned join never retries a mutation after an unknown
  // result, nor guesses attribution from matching answers after a restart.
  type McpNativeResponse = Extract<
    ProviderIntentEvent,
    { type: "thread.user-input-response-requested" }
  >;
  type McpSettlement = {
    readonly event: McpNativeResponse;
    readonly owner: Pick<
      OrchestrationSession,
      "providerName" | "providerInstanceId" | "subagentRuntimeId"
    >;
    accepted: boolean;
    resolved: boolean;
  };
  const mcpSettlements = new Map<string, McpSettlement>();
  const mcpSettlementKey = (threadId: ThreadId, requestId: string) =>
    JSON.stringify([threadId, requestId]);
  yield* Effect.addFinalizer(() => Effect.sync(() => mcpSettlements.clear()));
  // Inventory presentation is optional in synthetic/older service graphs.
  // Read only an already-cached catalog; never refresh/probe to decorate a turn.
  const providerAdapterRegistry = yield* Effect.serviceOption(ProviderAdapterRegistry);
  const providerSessionDirectory = yield* ProviderSessionDirectory;
  const readProviderTurnRecoveryEvidence = yield* makeProviderTurnRecoveryEvidenceReader;
  const readRuntimeRecoveryBarrier = yield* makeRuntimeRecoveryBarrierReader;
  const readCodexTransientRecoveryChain = yield* makeCodexTransientRecoveryChainReader;
  const readCodexFailedRootRetry = yield* makeCodexFailedRootRetryReader;
  // One scoped wait per immutable intent/marker. Timers never occupy the
  // global serial worker; explicit controls cancel them immediately, and
  // durable barriers still deny already-enqueued wakeups after cancellation.
  const transientRecoveryWaits = new Map<
    number,
    {
      readonly threadId: ThreadId;
      cancel: Effect.Effect<void>;
    }
  >();
  const transientRecoveryContexts = new Map<
    ThreadId,
    {
      readonly turnId: TurnId;
      readonly providerInstanceId: ProviderInstanceId;
      readonly subagentRuntimeId: SubagentRuntimeId;
      readonly sessionUpdatedAt: string;
    }
  >();
  const transientRecoverySubmissions = new Map<
    ThreadId,
    {
      readonly intentSequence: number;
      readonly pendingControls: Array<ProviderIntentEvent | RuntimeRecoveryRetry>;
      cancel: Effect.Effect<void>;
    }
  >();
  // A stopped preparation may still be joining an uninterruptible native
  // acquire. Only its own thread's later controls wait for that exact owner;
  // unrelated threads continue through the shared event subscriber and worker.
  const transientRecoveryControlBarriers = new Map<
    ThreadId,
    { readonly pendingControls: Array<ProviderIntentEvent | RuntimeRecoveryRetry> }
  >();
  const sql = yield* SqlClient.SqlClient;
  const serverConfig = yield* ServerConfig;
  const standaloneWorkspaces = yield* makeStandaloneWorkspaceStore;
  // Workspace admission is local preparation, not model execution. Bound it
  // before any provider I/O so a stalled filesystem cannot leave an intent in
  // Starting forever. Cancellation never authorizes a second submission, and
  // neither this deadline nor its error applies to accepted provider work.
  const resolveStandaloneTurnWorkspace = (threadId: ThreadId) =>
    standaloneWorkspaces.resolve(threadId).pipe(
      Effect.timeout("15 seconds"),
      Effect.mapError(
        (error) =>
          new ProviderAdapterRequestError({
            provider: "provider",
            method: "thread.turn.start",
            ...("_tag" in error && error._tag === "TimeoutError"
              ? {
                  startupFailureCategory: "standalone-workspace-timeout" as const,
                  detail: providerStartupFailureDetail("standalone-workspace-timeout"),
                }
              : {
                  detail:
                    "Standalone chat directory is unavailable. No message was sent to the provider.",
                }),
          }),
      ),
    );
  const textGeneration = yield* TextGeneration;
  const serverSettingsService = yield* ServerSettingsService;
  const handledTurnStartKeys = yield* Cache.make<string, true>({
    capacity: HANDLED_TURN_START_KEY_MAX,
    timeToLive: HANDLED_TURN_START_KEY_TTL,
    lookup: () => Effect.succeed(true),
  });
  const handledStaleSteerRecoveryKeys = yield* Cache.make<string, true>({
    capacity: HANDLED_TURN_START_KEY_MAX,
    timeToLive: HANDLED_TURN_START_KEY_TTL,
    lookup: () => Effect.succeed(true),
  });
  const enqueuedProviderIntentEventIds = yield* Cache.make<string, true>({
    capacity: HANDLED_TURN_START_KEY_MAX,
    timeToLive: HANDLED_TURN_START_KEY_TTL,
    lookup: () => Effect.succeed(true),
  });
  const providerIntentAdmissionSemaphore = yield* Semaphore.make(1);

  const hasHandledTurnStartRecently = (key: string) =>
    Cache.getOption(handledTurnStartKeys, key).pipe(
      Effect.flatMap((cached) =>
        Cache.set(handledTurnStartKeys, key, true).pipe(Effect.as(Option.isSome(cached))),
      ),
    );

  const hasHandledStaleSteerRecoveryRecently = (key: string) =>
    Cache.getOption(handledStaleSteerRecoveryKeys, key).pipe(
      Effect.flatMap((cached) =>
        Cache.set(handledStaleSteerRecoveryKeys, key, true).pipe(Effect.as(Option.isSome(cached))),
      ),
    );

  const claimProviderIntentEvent = (eventId: EventId) =>
    providerIntentAdmissionSemaphore.withPermit(
      Cache.getOption(enqueuedProviderIntentEventIds, eventId).pipe(
        Effect.flatMap((cached) =>
          Cache.set(enqueuedProviderIntentEventIds, eventId, true).pipe(
            Effect.as(Option.isNone(cached)),
          ),
        ),
      ),
    );

  const threadModelSelections = new Map<string, ModelSelection>();
  // Retains visible-context bootstrap intent after opening a fresh session for
  // a moved workspace-bound chat or a same-instance native-home change until an
  // accepted non-steer turn consumes it, so a transient sendTurn failure or
  // control-only materialization never drops prior conversation context on retry.
  const pendingSessionContextBootstraps = new Map<
    ThreadId,
    {
      readonly providerInstanceId: ProviderInstanceId;
      readonly continuationKey: string;
      readonly cwd: string | undefined;
    }
  >();

  const getProviderSessionForThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* providerService.listSessions().pipe(
      Effect.map((sessions) => sessions.find((session) => session.threadId === threadId)),
      Effect.catchCause((cause) =>
        Effect.logWarning("provider command reactor could not list provider sessions", {
          threadId,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(undefined)),
      ),
    );
  });

  /**
   * Recovery needs a stronger answer than the ordinary best-effort local
   * session lookup. A detached provider daemon may be the only process that
   * owns the live Codex turn, while a persistence failure means absence cannot
   * be proven at all. Resolve both sources on every recovery boundary and keep
   * `unknown` distinct from a verified lack of active work.
   */
  const resolveCodexSteerRecoveryLiveness: (
    threadId: ThreadId,
  ) => Effect.Effect<CodexSteerRecoveryLiveness> = Effect.fn("resolveCodexSteerRecoveryLiveness")(
    function* (threadId: ThreadId) {
      const [localRead, durableRead] = yield* Effect.all([
        providerService.listSessions().pipe(
          Effect.map((sessions) => ({ _tag: "success" as const, sessions })),
          Effect.catchCause((cause) => Effect.succeed({ _tag: "failure" as const, cause })),
        ),
        providerSessionDirectory.getBinding(threadId).pipe(
          Effect.map((binding) => ({ _tag: "success" as const, binding })),
          Effect.catchCause((cause) => Effect.succeed({ _tag: "failure" as const, cause })),
        ),
      ]);

      if (localRead._tag === "failure") {
        yield* Effect.logWarning(
          "provider command reactor could not prove Codex recovery liveness from local sessions",
          { threadId, cause: Cause.pretty(localRead.cause) },
        );
        return { _tag: "unknown", reason: "local-session-read-failed" };
      }
      if (durableRead._tag === "failure") {
        yield* Effect.logWarning(
          "provider command reactor could not prove Codex recovery liveness from durable ownership",
          { threadId, cause: Cause.pretty(durableRead.cause) },
        );
        return { _tag: "unknown", reason: "durable-binding-read-failed" };
      }

      const localSession = localRead.sessions.find((session) => session.threadId === threadId);
      const durableBinding = Option.getOrUndefined(durableRead.binding);
      if (
        (localSession !== undefined && String(localSession.provider) !== "codex") ||
        (durableBinding !== undefined && String(durableBinding.provider) !== "codex") ||
        (localSession?.providerInstanceId !== undefined &&
          durableBinding?.providerInstanceId !== undefined &&
          localSession.providerInstanceId !== durableBinding.providerInstanceId)
      ) {
        yield* Effect.logWarning(
          "provider command reactor found conflicting Codex recovery ownership",
          { threadId },
        );
        return { _tag: "unknown", reason: "provider-ownership-conflict" };
      }

      const localActiveTurnId =
        localSession?.status === "running" &&
        typeof localSession.activeTurnId === "string" &&
        localSession.activeTurnId.trim().length > 0
          ? TurnId.make(localSession.activeTurnId)
          : undefined;
      const durableActiveTurnId =
        durableBinding === undefined
          ? undefined
          : activeTurnIdFromDurableBinding(
              durableBinding,
              DateTime.toEpochMillis(DateTime.nowUnsafe()),
            );
      const durablePayload =
        typeof durableBinding?.runtimePayload === "object" &&
        durableBinding.runtimePayload !== null &&
        !Array.isArray(durableBinding.runtimePayload)
          ? (durableBinding.runtimePayload as Readonly<Record<string, unknown>>)
          : undefined;
      const durableClaimedTurnId = durablePayload?.activeTurnId;

      // A freshly listed local runtime in `running` state is affirmative
      // liveness evidence even when a partially materialized session has not
      // exposed its turn id yet. Likewise, a live durable owner can persist a
      // running lifecycle event before the following `turn.started` event adds
      // `activeTurnId`. Neither state proves inactivity: starting recovery in
      // that window could create a second provider turn. An explicit durable
      // `activeTurnId: null` is different; terminal lifecycle persistence uses
      // that value to state that the live session owns no active turn.
      const localRunningTurnUnresolved =
        localSession?.status === "running" && localActiveTurnId === undefined;
      const durableOwnerIsLive =
        durablePayload !== undefined &&
        hasLiveProviderRuntimeOwner(durablePayload, DateTime.toEpochMillis(DateTime.nowUnsafe()));
      const durableHasExplicitActiveTurn =
        durablePayload !== undefined &&
        Object.prototype.hasOwnProperty.call(durablePayload, "activeTurnId");
      const durableRunningTurnUnresolved =
        durableBinding?.status === "running" &&
        durableOwnerIsLive &&
        (!durableHasExplicitActiveTurn ||
          (durableClaimedTurnId !== null && durableActiveTurnId === undefined));
      if (localRunningTurnUnresolved || durableRunningTurnUnresolved) {
        yield* Effect.logWarning(
          "provider command reactor found live Codex ownership without an exact active turn",
          { threadId },
        );
        return { _tag: "unknown", reason: "active-turn-unresolved" };
      }
      if (
        localActiveTurnId === undefined &&
        typeof durableClaimedTurnId === "string" &&
        durableClaimedTurnId.trim().length > 0 &&
        durableActiveTurnId === undefined
      ) {
        yield* Effect.logWarning(
          "provider command reactor could not authenticate the durable Codex runtime owner",
          { threadId },
        );
        return { _tag: "unknown", reason: "durable-owner-unverified" };
      }
      if (
        localActiveTurnId !== undefined &&
        durableActiveTurnId !== undefined &&
        localActiveTurnId !== durableActiveTurnId
      ) {
        yield* Effect.logWarning(
          "provider command reactor found conflicting live Codex turns during recovery",
          { threadId },
        );
        return { _tag: "unknown", reason: "active-turn-conflict" };
      }

      const activeTurnId = localActiveTurnId ?? durableActiveTurnId;
      return activeTurnId === undefined
        ? { _tag: "inactive", localSession, durableBinding }
        : { _tag: "active", activeTurnId, localSession, durableBinding };
    },
  );

  const appendProviderFailureActivity = (input: {
    readonly threadId: ThreadId;
    readonly kind:
      | "provider.turn.start.failed"
      | "provider.turn.steer.failed"
      | "provider.turn.interrupt.failed"
      | "provider.approval.respond.failed"
      | "provider.user-input.respond.failed"
      | "provider.session.stop.failed"
      | "provider.goal.set.failed"
      | "provider.goal.clear.failed"
      | "provider.compaction.failed"
      | "provider.goal.replace.failed";
    readonly summary: string;
    readonly detail: string;
    readonly turnId: TurnId | null;
    readonly createdAt: string;
    readonly requestId?: string;
    readonly messageId?: MessageId;
    readonly intentSequence?: number;
    readonly retryableFollowUp?: boolean;
    readonly retryAfter?: "active-turn";
    readonly axiomMcpSelection?: {
      readonly instanceId: ProviderInstanceId;
      readonly revision: number;
    };
    readonly axiomCommandSelection?: {
      readonly instanceId: ProviderInstanceId;
      readonly command: NonNullable<ProviderSendTurnInput["axiomCommand"]>;
    };
    readonly axiomWebConsent?: {
      readonly instanceId: ProviderInstanceId;
      readonly enabled: boolean;
    };
    readonly codexNonSteerableTurnKind?: CodexNonSteerableTurnKind;
    readonly recoveryBarrier?: string;
    readonly startupFailureCategory?: ProviderStartupFailureCategory;
  }) => {
    return orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: serverCommandId("provider-failure-activity"),
      threadId: input.threadId,
      activity: {
        id: EventId.make(crypto.randomUUID()),
        tone: "error",
        kind: input.kind,
        summary: input.summary,
        payload: {
          detail: input.detail,
          ...(input.requestId ? { requestId: input.requestId } : {}),
          ...(input.messageId ? { messageId: input.messageId } : {}),
          ...(input.intentSequence !== undefined ? { intentSequence: input.intentSequence } : {}),
          ...(input.retryableFollowUp !== undefined
            ? { retryableFollowUp: input.retryableFollowUp }
            : {}),
          ...(input.retryAfter ? { retryAfter: input.retryAfter } : {}),
          ...(input.axiomMcpSelection ? { axiomMcpSelection: input.axiomMcpSelection } : {}),
          ...(input.axiomCommandSelection
            ? { axiomCommandSelection: input.axiomCommandSelection }
            : {}),
          ...(input.axiomWebConsent ? { axiomWebConsent: input.axiomWebConsent } : {}),
          ...(input.codexNonSteerableTurnKind
            ? { codexNonSteerableTurnKind: input.codexNonSteerableTurnKind }
            : {}),
          ...(input.recoveryBarrier !== undefined
            ? { recoveryBarrier: input.recoveryBarrier }
            : {}),
          ...(input.startupFailureCategory !== undefined
            ? { startupFailureCategory: input.startupFailureCategory }
            : {}),
        },
        turnId: input.turnId,
        createdAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });
  };

  const appendProviderDiagnosticActivity = (input: {
    readonly threadId: ThreadId;
    readonly kind: string;
    readonly summary: string;
    readonly detail: string;
    readonly turnId: TurnId | null;
    readonly createdAt: string;
    readonly tone?: "info" | "tool" | "approval" | "error";
    readonly payload?: Record<string, unknown>;
  }) =>
    orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: serverCommandId("provider-diagnostic-activity"),
      threadId: input.threadId,
      activity: {
        id: EventId.make(crypto.randomUUID()),
        tone: input.tone ?? "info",
        kind: input.kind,
        summary: input.summary,
        payload: {
          message: input.summary,
          detail: input.detail,
          ...input.payload,
        },
        turnId: input.turnId,
        createdAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });

  const recordSubagentLimitNotApplied = Effect.fn("recordSubagentLimitNotApplied")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId | undefined;
      readonly intentSequence: number | undefined;
      readonly requestedLimit: number | undefined;
    }) {
      if (
        input.messageId === undefined ||
        input.intentSequence === undefined ||
        !Number.isSafeInteger(input.intentSequence) ||
        input.intentSequence <= 0 ||
        !Schema.is(MaxConcurrentSubagents)(input.requestedLimit)
      )
        return;
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const identity = createHash("sha256")
        .update(
          encodeJsonString([
            "provider.subagent-limit.not-applied",
            1,
            input.threadId,
            input.messageId,
            input.intentSequence,
          ]),
        )
        .digest("hex");
      // This is an intent-bound presentation fact after native acceptance, not
      // input-consumption, permission, retry, or numeric-policy adoption proof.
      // Keep it independent of later turn-id assignment and idempotent across
      // accepted bookkeeping paths. Never let its persistence replay inference.
      yield* orchestrationEngine
        .dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`subagent-limit-not-applied:${identity}`),
          threadId: input.threadId,
          activity: {
            id: EventId.make(`subagent-limit-not-applied:${identity}`),
            kind: "provider.subagent-limit.not-applied",
            tone: "info",
            summary: "Subagent limit not applied",
            payload: {
              version: 1,
              reason: "support-unconfirmed",
              fallback: "current-provider-policy",
              requestedLimit: input.requestedLimit,
              messageId: input.messageId,
              intentSequence: input.intentSequence,
            },
            turnId: null,
            createdAt,
          },
          createdAt,
        })
        .pipe(
          Effect.catchCause(() =>
            Effect.logWarning("subagent limit fallback notice could not be recorded"),
          ),
          // Callers reach this only after their critical accepted-send/steer
          // receipts. The server scope owns the remaining presentation write.
          Effect.forkIn(reactorScope),
        );
    },
  );

  const queueGuardedTerminalSteerRecovery = (input: {
    readonly threadId: ThreadId;
    readonly staleTurnId: TurnId;
    readonly messageId: MessageId;
    readonly intentSequence: number;
    readonly createdAt: string;
  }) =>
    orchestrationEngine.dispatch(
      buildCodexSteerRecoveryQueuedCommand({
        threadId: input.threadId,
        acceptedTurnId: input.staleTurnId,
        messageId: input.messageId,
        intentSequence: input.intentSequence,
        createdAt: input.createdAt,
        reason: "newer-turn-active",
      }),
    );

  const queueCodexSteerIntentRecovery = (input: {
    readonly threadId: ThreadId;
    readonly expectedTurnId: TurnId | null;
    readonly messageId: MessageId;
    readonly intentSequence: number;
    readonly createdAt: string;
    readonly reason:
      | "intent-tuple-unverified"
      | "unbound-expected-turn"
      | "newer-turn-requested"
      | "turn-interrupt-requested"
      | "session-stop-requested"
      | "provider-liveness-unknown"
      | "active-turn-not-idle"
      | "newer-turn-active";
  }) =>
    appendProviderFailureActivity({
      threadId: input.threadId,
      kind: "provider.turn.steer.failed",
      summary: "Provider steer queued",
      detail:
        "Cafe Code kept this saved steer queued because its original provider-turn target could not be revalidated safely.",
      turnId: input.expectedTurnId,
      createdAt: input.createdAt,
      messageId: input.messageId,
      intentSequence: input.intentSequence,
      retryableFollowUp: true,
      retryAfter: "active-turn",
      recoveryBarrier: input.reason,
    });

  const formatFailureDetail = (cause: Cause.Cause<unknown>): string => {
    const failReason = cause.reasons.find(Cause.isFailReason);
    const providerError = isProviderAdapterRequestError(failReason?.error)
      ? failReason.error
      : undefined;
    if (providerError) {
      return sanitizeProviderFailureDetail(
        providerError.detail,
        providerError.remoteErrorTag === "ProviderAdapterProcessError",
      );
    }
    const processError = findProviderAdapterProcessError(cause);
    if (processError) {
      return sanitizeProviderFailureDetail(processError.detail, true);
    }
    return sanitizeProviderFailureDetail(Cause.pretty(cause));
  };

  const setThreadSession = (input: {
    readonly threadId: ThreadId;
    readonly session: OrchestrationSession;
    readonly expectedSubagentRuntimeId?: string | null;
    readonly expectedSessionLifecycle?: Extract<
      OrchestrationCommand,
      { type: "thread.session.set" }
    >["expectedSessionLifecycle"];
    readonly expectedTurnStartIntentSequence?: number;
    readonly terminalTurnRecovery?: "live-provider-continuation";
    readonly codexRootReplacement?: Extract<
      OrchestrationCommand,
      { type: "thread.session.set" }
    >["codexRootReplacement"];
    readonly pendingMessageId?: MessageId;
    readonly createdAt: string;
  }) =>
    orchestrationEngine.dispatch({
      type: "thread.session.set",
      commandId: serverCommandId("provider-session-set"),
      threadId: input.threadId,
      session: input.session,
      ...(input.expectedSubagentRuntimeId !== undefined
        ? { expectedSubagentRuntimeId: input.expectedSubagentRuntimeId }
        : {}),
      ...(input.expectedSessionLifecycle !== undefined
        ? { expectedSessionLifecycle: input.expectedSessionLifecycle }
        : {}),
      ...(input.expectedTurnStartIntentSequence !== undefined
        ? { expectedTurnStartIntentSequence: input.expectedTurnStartIntentSequence }
        : {}),
      ...(input.terminalTurnRecovery !== undefined
        ? { terminalTurnRecovery: input.terminalTurnRecovery }
        : {}),
      ...(input.codexRootReplacement !== undefined
        ? { codexRootReplacement: input.codexRootReplacement }
        : {}),
      ...(input.pendingMessageId !== undefined ? { pendingMessageId: input.pendingMessageId } : {}),
      createdAt: input.createdAt,
    });

  const setThreadSessionErrorOnTurnStartFailure = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly detail: string;
    readonly intentSequence: number;
  }) {
    const thread = yield* resolveThread(input.threadId);
    const session = thread?.session;
    if (
      !session ||
      thread?.archivedAt !== null ||
      thread.deletedAt !== null ||
      session.status === "stopped" ||
      session.status === "interrupted"
    ) {
      return false;
    }
    const controls = yield* sql<{ readonly sequence: number }>`
      SELECT sequence FROM orchestration_runtime_recovery_controls
      WHERE thread_id = ${input.threadId}
      ORDER BY sequence DESC LIMIT 1
    `;
    if (controls[0]?.sequence !== input.intentSequence) return false;
    // A same-intent live steer can fail while its original turn keeps working.
    // Report that submission error without clearing the provider-owned turn.
    if (session.activeTurnId !== null) return true;
    // A rejection can arrive after provider initialization. Dating it with
    // the original intent makes queued ready/start notifications look newer
    // than the failure and lets ingestion erase it before it is displayed.
    const failedAt = DateTime.formatIso(yield* DateTime.now);
    return yield* setThreadSession({
      threadId: input.threadId,
      expectedSessionLifecycle: sessionLifecycleSnapshot(session),
      expectedTurnStartIntentSequence: input.intentSequence,
      session: {
        ...session,
        status: "ready",
        activeTurnId: null,
        lastError: input.detail,
        updatedAt: failedAt,
      },
      createdAt: failedAt,
    }).pipe(
      Effect.map(() => true),
      Effect.catchIf(isSupersededSessionLifecycle, () => Effect.succeed(false)),
    );
  });

  const resolveProject = Effect.fnUntraced(function* (projectId: ProjectId | null) {
    if (projectId === null) return undefined;
    return yield* projectionSnapshotQuery
      .getProjectShellById(projectId)
      .pipe(Effect.map(Option.getOrUndefined));
  });

  const resolveThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projectionSnapshotQuery
      .getThreadDetailById(threadId)
      .pipe(Effect.map(Option.getOrUndefined));
  });

  /**
   * Record acceptance at the trusted command boundary, then reconcile the
   * ACK-after-terminal ordering immediately from durable projection state.
   * The same stable recovery commands are also built when terminal ingestion
   * or startup reconciliation wins the race, so receipts collapse every path.
   */
  const recordAcceptedCodexSteer = Effect.fn("recordAcceptedCodexSteer")(function* (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly messageId: MessageId;
    readonly intentSequence: number;
    readonly clientCorrelationId?: string;
    /** Immutable timestamp carried by the original turn-start/steer intent. */
    readonly intentCreatedAt: string;
    /** Local observation time after the provider accepted the request. */
    readonly acceptedAt: string;
  }) {
    const acceptedCommand = buildCodexSteerAcceptedActivityCommand({
      ...input,
      createdAt: input.acceptedAt,
    });
    const acceptedReceipt = yield* orchestrationEngine.dispatch(acceptedCommand);
    const [projectionEvidence, recoveryLiveness] = yield* Effect.all([
      projectionSnapshotQuery.getCodexSteerAcceptanceEvidence({
        exactAcceptedBarrier: {
          _tag: "accepted",
          threadId: input.threadId,
          eventSequence: acceptedReceipt.sequence,
          intentSequence: input.intentSequence,
          intentCreatedAt: input.intentCreatedAt,
          activityId: acceptedCommand.activity.id,
          acceptedTurnId: input.turnId,
          clientCorrelationId: input.clientCorrelationId ?? null,
          messageId: input.messageId,
          acceptedAt: input.acceptedAt,
        },
      }),
      resolveCodexSteerRecoveryLiveness(input.threadId),
    ]);
    const providerActiveTurnId =
      recoveryLiveness._tag === "active" ? recoveryLiveness.activeTurnId : null;
    const durableEvidence = projectionEvidence.map(codexSteerAcceptanceEvidenceFromProjection);
    const recoveryCommands =
      recoveryLiveness._tag === "unknown"
        ? []
        : buildTerminalCodexSteerRecoveryCommands({
            evidence: durableEvidence,
            providerActiveTurnId,
            createdAt: input.acceptedAt,
          });
    yield* Effect.forEach(recoveryCommands, orchestrationEngine.dispatch, {
      concurrency: 1,
      discard: true,
    });
    const acceptedEvidence = durableEvidence.find(
      (evidence) =>
        evidence.intentSequence === input.intentSequence &&
        evidence.acceptedTurnId === input.turnId &&
        evidence.message.id === input.messageId,
    );
    const acceptedTurnIsTerminal =
      acceptedEvidence !== undefined &&
      (acceptedEvidence.turnCompletedAt !== null || acceptedEvidence.turnState !== "running");
    return {
      mayMarkAcceptedTurnRunning:
        !acceptedTurnIsTerminal &&
        recoveryLiveness._tag === "active" &&
        recoveryLiveness.activeTurnId === input.turnId,
      recoveryDispatched: recoveryCommands.length > 0,
    } as const;
  });

  /**
   * Re-read every durable boundary immediately before an automatic terminal
   * recovery can touch the provider. The recovery command may have waited in
   * the worker while Codex emitted the original user item, the user pressed
   * Stop, or another turn started. Those facts must win over the earlier
   * decision; a stale command is never permission to duplicate or redirect
   * the saved prompt.
   */
  const revalidateTerminalCodexSteerRecovery = Effect.fn("revalidateTerminalCodexSteerRecovery")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly staleTurnId: TurnId;
      readonly messageId: MessageId;
      readonly intentSequence: number;
      readonly createdAt: string;
    }) {
      const [projectionEvidence, recoveryLiveness, currentThread] = yield* Effect.all([
        projectionSnapshotQuery.getCodexSteerAcceptanceEvidence({
          threadId: input.threadId,
          acceptedTurnId: input.staleTurnId,
          messageId: input.messageId,
        }),
        resolveCodexSteerRecoveryLiveness(input.threadId),
        resolveThread(input.threadId),
      ]);
      const evidence = projectionEvidence
        .map(codexSteerAcceptanceEvidenceFromProjection)
        .find(
          (candidate) =>
            candidate.acceptedTurnId === input.staleTurnId &&
            candidate.intentSequence === input.intentSequence &&
            candidate.message.id === input.messageId,
        );
      if (evidence === undefined) {
        yield* Effect.logWarning(
          "provider command reactor rejected terminal steer recovery without trusted evidence",
          {
            threadId: input.threadId,
            staleTurnId: input.staleTurnId,
            messageId: input.messageId,
          },
        );
        return { shouldDeliver: false } as const;
      }

      if (recoveryLiveness._tag === "unknown") {
        return { shouldDeliver: false } as const;
      }

      const projectedNewerTurnId = [
        currentThread?.session?.activeTurnId ?? null,
        currentThread?.latestTurn?.turnId ?? null,
      ].find((turnId): turnId is TurnId => turnId !== null && turnId !== input.staleTurnId);
      const providerActiveTurnId =
        projectedNewerTurnId ??
        (recoveryLiveness._tag === "active" ? recoveryLiveness.activeTurnId : null);
      const decision = decideCodexSteerRecovery({
        evidence,
        providerActiveTurnId,
        createdAt: input.createdAt,
      });
      if (decision.disposition === "recover-as-next-turn") {
        return { shouldDeliver: true, evidence } as const;
      }
      yield* Effect.forEach(decision.commands, orchestrationEngine.dispatch, {
        concurrency: 1,
        discard: true,
      });
      return { shouldDeliver: false } as const;
    },
  );

  const recordTerminalCodexSteerRecoveryDelivered = Effect.fn(
    "recordTerminalCodexSteerRecoveryDelivered",
  )(function* (input: {
    readonly evidence: CodexSteerAcceptanceEvidence;
    readonly recoveredTurnId: TurnId;
    readonly createdAt: string;
  }) {
    yield* orchestrationEngine.dispatch(
      buildCodexSteerRecoveredActivityCommand({
        threadId: input.evidence.threadId,
        acceptedTurnId: input.evidence.acceptedTurnId,
        messageId: input.evidence.message.id,
        intentSequence: input.evidence.intentSequence,
        recoveredTurnId: input.recoveredTurnId,
        ...(input.evidence.clientCorrelationId !== undefined
          ? { clientCorrelationId: input.evidence.clientCorrelationId }
          : {}),
        createdAt: input.createdAt,
      }),
    );
  });

  const recoverInterruptedProviderWorkOnStartup = Effect.fn(
    "recoverInterruptedProviderWorkOnStartup",
  )(function* () {
    // This startup repair only needs thread shell/session state. Do not use
    // the full orchestration snapshot here: large long-running workspaces can
    // contain millions of persisted message/activity rows, and hydrating all
    // of them during backend boot can push Electron's Node runtime into OOM.
    let shellSnapshot = yield* projectionSnapshotQuery.getShellSnapshot();
    const observedProviderSessions = yield* providerService.listSessions().pipe(
      Effect.map((sessions) => ({ available: true as const, sessions })),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("provider startup native inventory unavailable").pipe(
              Effect.as({
                available: false as const,
                sessions: [] as ReadonlyArray<ProviderSession>,
              }),
            ),
      ),
    );
    const activeProviderSessions = observedProviderSessions.sessions;
    const durableProviderBindings = yield* providerSessionDirectory.listBindings();
    const observedRuntimeAt = DateTime.toEpochMillis(DateTime.nowUnsafe());
    const generationThreads = new Map(shellSnapshot.threads.map((thread) => [thread.id, thread]));
    const bindingsByThread = new Map(
      durableProviderBindings.map((binding) => [binding.threadId, binding]),
    );
    const sessionsByThread = new Map<ThreadId, ProviderSession[]>();
    for (const session of activeProviderSessions) {
      const siblings = sessionsByThread.get(session.threadId);
      if (siblings === undefined) sessionsByThread.set(session.threadId, [session]);
      else siblings.push(session);
    }
    let generationWrites = 0;
    const yieldGenerationWrites = Effect.callback<void>((resume) => {
      const handle = setImmediate(() => resume(Effect.void));
      return Effect.sync(() => clearImmediate(handle));
    });
    // A parent may have become idle before a provider crash while its saved
    // children still claim Working. Parent-turn orphan recovery intentionally
    // ignores that shape, so separately retire only the unproven observation
    // generation. This neither completes children nor stops native work.
    for (const thread of shellSnapshot.threads) {
      const session = thread.session;
      if (session?.subagentRuntimeId == null) continue;
      const sameAccountSessions =
        sessionsByThread
          .get(thread.id)
          ?.filter(
            (candidate) =>
              candidate.provider === session.providerName &&
              candidate.providerInstanceId === session.providerInstanceId,
          ) ?? [];
      const liveSession = sameAccountSessions.some(
        (candidate) =>
          candidate.subagentRuntimeId === session.subagentRuntimeId &&
          candidate.status !== "closed",
      );
      const binding = bindingsByThread.get(thread.id);
      const payload = readRecord(binding?.runtimePayload);
      const detachedOwner =
        sameAccountSessions.length === 0 &&
        binding?.provider === session.providerName &&
        binding.providerInstanceId === session.providerInstanceId &&
        (binding.status === "running" || binding.status === "starting") &&
        payload?.subagentRuntimeId === session.subagentRuntimeId &&
        hasLiveProviderRuntimeOwner(payload, observedRuntimeAt);
      if (liveSession || detachedOwner) continue;
      const {
        codexContextWindowOverride: _retiredContext,
        codexAutoCompactTokenLimit: _retiredCompaction,
        ...retiredFields
      } = session;
      const retiredSession = { ...retiredFields, subagentRuntimeId: null };
      const cleared = yield* setThreadSession({
        threadId: thread.id,
        expectedSessionLifecycle: sessionLifecycleSnapshot(session),
        expectedSubagentRuntimeId: session.subagentRuntimeId,
        session: retiredSession,
        createdAt: session.updatedAt,
      }).pipe(
        Effect.map(() => true),
        Effect.catchIf(isSupersededSessionLifecycle, () => Effect.succeed(false)),
      );
      if (cleared)
        generationThreads.set(thread.id, {
          ...thread,
          session: retiredSession,
        });
      if (++generationWrites % 32 === 0) yield* yieldGenerationWrites;
    }
    // Backend reconnection may adopt the same detached native context. Carry
    // its exact generation into legacy projections without recreating provider
    // work or pretending a stale durable runtime row proves current ownership.
    for (const session of activeProviderSessions) {
      if (session.subagentRuntimeId === undefined || session.status === "closed") continue;
      const thread = generationThreads.get(session.threadId);
      if (
        thread?.session == null ||
        thread.session.providerName !== session.provider ||
        thread.session.providerInstanceId !== session.providerInstanceId ||
        (thread.session.subagentRuntimeId === session.subagentRuntimeId &&
          thread.session.codexAutoCompactTokenLimit === session.codexAutoCompactTokenLimit)
      )
        continue;
      // Generation adoption is not permission to attach the former process's
      // numeric configuration. Only this exact inventory observation can
      // establish the current runtime's configured context; absence is unknown.
      // A complete same-generation inventory can also revoke old compaction
      // proof. Equality of generations does not make a previously projected
      // number stronger than this fresh exact-owner observation. This metadata
      // reconciliation never opens, restarts or interrupts the native process.
      const {
        codexContextWindowOverride: _formerContext,
        codexAutoCompactTokenLimit: _formerCompaction,
        ...priorSessionFields
      } = thread.session;
      const adoptedSession = {
        ...priorSessionFields,
        subagentRuntimeId: session.subagentRuntimeId,
        ...(session.codexContextWindowOverride !== undefined
          ? { codexContextWindowOverride: session.codexContextWindowOverride }
          : {}),
        ...(session.codexAutoCompactTokenLimit !== undefined
          ? { codexAutoCompactTokenLimit: session.codexAutoCompactTokenLimit }
          : {}),
      };
      const adopted = yield* setThreadSession({
        threadId: thread.id,
        expectedSubagentRuntimeId: thread.session.subagentRuntimeId ?? null,
        expectedSessionLifecycle: sessionLifecycleSnapshot(thread.session),
        session: adoptedSession,
        createdAt: session.updatedAt,
      }).pipe(
        Effect.map(() => true),
        Effect.catchIf(isSupersededSessionLifecycle, () => Effect.succeed(false)),
      );
      if (adopted)
        generationThreads.set(thread.id, {
          ...thread,
          session: adoptedSession,
        });
      if (++generationWrites % 32 === 0) yield* yieldGenerationWrites;
    }
    shellSnapshot = { ...shellSnapshot, threads: Array.from(generationThreads.values()) };
    // Failure is not an authoritative empty inventory. The generation-only
    // pass above may make old observations unknown, but must never interrupt
    // parent work, retry input or authorize replacement from that uncertainty.
    if (!observedProviderSessions.available) return;
    // ProviderService can be process-local (for example, a web/dev backend),
    // while a detached desktop daemon owns the real turn. Upstream Codex treats
    // an active buffered turn as positive liveness evidence; merge the durable
    // directory with local sessions so an auxiliary backend cannot terminate
    // another runtime's turn merely because its own session map is empty. A
    // durable `running` flag is not sufficient by itself: the owner lease must
    // also have a fresh heartbeat and a live PID, otherwise a crashed daemon
    // could preserve a phantom turn forever.
    const liveProviderTurnByThreadId = new Map<string, TurnId>();
    const recoveryObservedAtMs = DateTime.toEpochMillis(DateTime.nowUnsafe());
    for (const binding of durableProviderBindings) {
      const activeTurnId = activeTurnIdFromDurableBinding(binding, recoveryObservedAtMs);
      if (activeTurnId !== undefined) {
        liveProviderTurnByThreadId.set(String(binding.threadId), activeTurnId);
      }
    }
    for (const session of activeProviderSessions) {
      if (session.status === "running" && session.activeTurnId !== undefined) {
        liveProviderTurnByThreadId.set(String(session.threadId), session.activeTurnId);
      }
    }
    const runningProviderThreadIds = new Set(liveProviderTurnByThreadId.keys());
    const interruptedThreads = shellSnapshot.threads.filter(
      (thread) =>
        thread.session?.status === "starting" &&
        thread.session.activeTurnId === null &&
        !runningProviderThreadIds.has(thread.id),
    );
    const orphanedActiveThreads = shellSnapshot.threads.filter((thread) => {
      const projectedTurnId = thread.session?.activeTurnId;
      if (
        thread.session?.status !== "running" ||
        projectedTurnId === null ||
        projectedTurnId === undefined
      ) {
        return false;
      }
      const liveTurnId = liveProviderTurnByThreadId.get(thread.id);
      return liveTurnId === undefined || String(liveTurnId) !== String(projectedTurnId);
    });
    const terminalThreadsWithLiveTurns = shellSnapshot.threads.flatMap((thread) => {
      const runtimeTurnId = liveProviderTurnByThreadId.get(thread.id);
      return thread.session?.status === "interrupted" &&
        thread.latestTurn?.state === "interrupted" &&
        runtimeTurnId !== undefined &&
        String(thread.latestTurn.turnId) === String(runtimeTurnId)
        ? [{ thread, runtimeTurnId }]
        : [];
    });
    const classifiedTerminalTurns = yield* Effect.forEach(
      terminalThreadsWithLiveTurns,
      ({ thread, runtimeTurnId }) =>
        readProviderTurnRecoveryEvidence({ threadId: thread.id, turnId: runtimeTurnId }).pipe(
          Effect.map((evidence) => ({ thread, runtimeTurnId, evidence })),
          // On an unreadable event ledger, preserve provider work. Retrying an
          // interrupt without durable proof is destructive and diverges from
          // upstream's positive-liveness rule.
          Effect.catchCause((cause) =>
            Effect.logWarning("provider turn recovery evidence lookup failed", {
              threadId: thread.id,
              turnId: runtimeTurnId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as({ thread, runtimeTurnId, evidence: "none" as const })),
          ),
        ),
      { concurrency: 4 },
    );
    const falselyInterruptedProviderTurns = classifiedTerminalTurns.filter(
      (entry) => entry.evidence === "orphaned-active-turn",
    );
    const interruptedProviderTurns = classifiedTerminalTurns.filter(
      (entry) => entry.evidence === "interrupt-requested",
    );
    if (
      interruptedThreads.length === 0 &&
      orphanedActiveThreads.length === 0 &&
      falselyInterruptedProviderTurns.length === 0 &&
      interruptedProviderTurns.length === 0
    ) {
      return;
    }
    const recoveredAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
    yield* Effect.forEach(
      interruptedThreads,
      (thread) =>
        Effect.gen(function* () {
          const session = thread.session;
          if (session === null) {
            return;
          }
          yield* setThreadSession({
            threadId: thread.id,
            session: {
              ...session,
              status: "ready",
              activeTurnId: null,
              lastError: ORPHANED_TURN_START_RESTART_DETAIL,
              updatedAt: recoveredAt,
            },
            createdAt: recoveredAt,
          });
          yield* appendProviderFailureActivity({
            threadId: thread.id,
            kind: "provider.turn.start.failed",
            summary: "Provider turn start interrupted",
            detail: ORPHANED_TURN_START_RESTART_DETAIL,
            turnId: null,
            createdAt: recoveredAt,
          });
        }),
      { concurrency: 1 },
    );
    yield* Effect.forEach(
      orphanedActiveThreads,
      (thread) =>
        Effect.gen(function* () {
          const session = thread.session;
          if (session === null) {
            return;
          }
          const activeTurnId = session.activeTurnId;
          yield* setThreadSession({
            threadId: thread.id,
            session: {
              ...session,
              status: "interrupted",
              activeTurnId: null,
              lastError: ORPHANED_ACTIVE_TURN_RESTART_DETAIL,
              updatedAt: recoveredAt,
            },
            createdAt: recoveredAt,
          });
          yield* appendProviderDiagnosticActivity({
            threadId: thread.id,
            kind: "runtime.warning",
            summary: "Provider turn interrupted by restart",
            detail: ORPHANED_ACTIVE_TURN_RESTART_DETAIL,
            turnId: activeTurnId,
            createdAt: recoveredAt,
            tone: "error",
            payload: { recovery: "orphaned-active-turn" },
          });
        }),
      { concurrency: 1 },
    );
    yield* Effect.forEach(
      falselyInterruptedProviderTurns,
      ({ thread, runtimeTurnId }) =>
        Effect.gen(function* () {
          const session = thread.session;
          if (session === null) {
            return;
          }
          yield* setThreadSession({
            threadId: thread.id,
            session: {
              ...session,
              status: "running",
              activeTurnId: runtimeTurnId,
              lastError: null,
              updatedAt: recoveredAt,
            },
            terminalTurnRecovery: "live-provider-continuation",
            createdAt: recoveredAt,
          });
          yield* appendProviderDiagnosticActivity({
            threadId: thread.id,
            kind: "runtime.warning",
            summary: "Live provider turn restored after restart reconciliation",
            detail:
              "Cafe Code found durable provider ownership for a turn that another backend had incorrectly closed. The live turn was restored without resending input.",
            turnId: runtimeTurnId,
            createdAt: recoveredAt,
            tone: "info",
            payload: { recovery: "false-orphan-terminal-restored" },
          });
        }),
      { concurrency: 1 },
    );
    yield* Effect.forEach(
      interruptedProviderTurns,
      ({ thread, runtimeTurnId }) =>
        providerService.interruptTurn({ threadId: thread.id, turnId: runtimeTurnId }).pipe(
          Effect.flatMap(() =>
            appendProviderDiagnosticActivity({
              threadId: thread.id,
              kind: "provider.turn.interrupt.completed",
              summary: "Provider turn interrupt restored after restart",
              detail: INTERRUPT_RETRY_RESTART_DETAIL,
              turnId: runtimeTurnId,
              createdAt: recoveredAt,
              payload: { recovery: "pending-interrupt" },
            }),
          ),
          Effect.catchCause(() =>
            appendProviderFailureActivity({
              threadId: thread.id,
              kind: "provider.turn.interrupt.failed",
              summary: "Provider turn interrupt recovery failed",
              detail: INTERRUPT_FAILURE_DETAIL,
              turnId: runtimeTurnId,
              createdAt: recoveredAt,
            }),
          ),
        ),
      { concurrency: 1 },
    );
    yield* Effect.logWarning(
      "provider command reactor reconciled interrupted provider work after restart",
      {
        interruptedStartCount: interruptedThreads.length,
        orphanedActiveTurnCount: orphanedActiveThreads.length,
        restoredFalseTerminalCount: falselyInterruptedProviderTurns.length,
        retriedInterruptCount: interruptedProviderTurns.length,
      },
    );
  });

  const resumeActiveCodexGoalsOnStartup = Effect.fn("resumeActiveCodexGoalsOnStartup")(
    function* () {
      const readModel = yield* projectionSnapshotQuery.getCommandReadModel();
      const activeGoalThreads = readModel.threads.filter(
        (thread) =>
          thread.deletedAt === null &&
          thread.archivedAt === null &&
          thread.goal?.status === "active" &&
          (thread.session === null || thread.session.runtimeMode === thread.runtimeMode),
      );
      yield* Effect.forEach(
        activeGoalThreads,
        (thread) =>
          Effect.gen(function* () {
            const instanceId =
              thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
            const capabilities = yield* providerService.getCapabilities(instanceId);
            if (capabilities.threadGoals !== "supported") {
              return;
            }
            // Codex app-server owns automatic continuation. Materializing or
            // adopting the session is sufficient; Cafe must never manufacture
            // a hidden continuation prompt from the goal objective.
            yield* ensureSessionForThread(thread.id, thread.goal!.updatedAt, { thread });
          }).pipe(
            Effect.catchCause(() =>
              Effect.logWarning("provider goal resume failed during startup", {
                threadId: thread.id,
                providerInstanceId:
                  thread.session?.providerInstanceId ?? thread.modelSelection.instanceId,
                // Goal objectives are user content and are deliberately absent.
              }),
            ),
          ),
        { concurrency: 2, discard: true },
      );
    },
  );

  const ensureSessionForThread = Effect.fn("ensureSessionForThread")(function* (
    threadId: ThreadId,
    createdAt: string,
    options?: {
      readonly modelSelection?: ModelSelection;
      readonly thread?: OrchestrationThread;
      readonly project?: OrchestrationProjectShell;
      readonly activeSession?: ProviderSession | undefined;
      readonly activeSessionResolved?: boolean;
      /** Only an actual turn request may reconcile pending numeric execution policy. */
      readonly applySubagentPolicyForTurn?: boolean;
      readonly explicitSwitchFrom?: ProviderSession;
      /** Ordinary follow-up only, never a copied-history bootstrap. */
      readonly allowSubagentPolicyContinuation?: boolean;
      /** Block fresh workspace replacement before native I/O when an explicit command cannot deliver visible context. */
      readonly forbidWorkspaceContextBootstrap?: boolean;
      /** Whether the thread already has visible messages prior to the current request. */
      readonly hasPriorVisibleMessages?: boolean;
      /** Only a new human message may use an already-adopted context policy. */
      readonly allowCodexContextPolicyContinuation?: boolean;
    },
  ) {
    const thread = options?.thread ?? (yield* resolveThread(threadId));
    if (!thread) {
      return yield* Effect.die(new Error(`Thread '${threadId}' was not found in read model.`));
    }

    const desiredRuntimeMode = thread.runtimeMode;
    const requestedModelSelection = options?.modelSelection;
    const resolveActiveSession = (threadId: ThreadId) =>
      providerService
        .listSessions()
        .pipe(Effect.map((sessions) => sessions.find((session) => session.threadId === threadId)));

    const activeSession =
      options?.activeSessionResolved === true
        ? options.activeSession
        : yield* resolveActiveSession(threadId);
    const activeThreadSession =
      thread.session !== null && thread.session.status !== "stopped" && activeSession
        ? thread.session
        : null;
    if (
      activeThreadSession !== null &&
      activeSession !== undefined &&
      (activeThreadSession.providerInstanceId === undefined ||
        activeSession.providerInstanceId === undefined)
    ) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(activeThreadSession.providerName ?? undefined),
        method: "thread.turn.start",
        detail: `Thread '${threadId}' has an active provider session without a provider instance id.`,
      });
    }
    const currentInstanceId =
      activeThreadSession !== null &&
      activeSession !== undefined &&
      activeSession.providerInstanceId !== undefined
        ? activeSession.providerInstanceId
        : thread.session?.providerInstanceId !== undefined
          ? thread.session.providerInstanceId
          : thread.modelSelection.instanceId;
    const desiredModelSelection = requestedModelSelection ?? thread.modelSelection;
    const desiredInstanceId = desiredModelSelection.instanceId;
    const desiredInfo = yield* providerService.getInstanceInfo(desiredInstanceId).pipe(
      Effect.mapError((error) =>
        isProviderInstanceMissingError(error)
          ? new ProviderAdapterRequestError({
              provider: providerErrorLabelFromInstanceHint({
                instanceId: String(desiredModelSelection.instanceId),
              }),
              method: "thread.turn.start",
              detail: `Requested provider instance '${desiredInstanceId}' is not configured in this build.`,
              remoteErrorTag:
                error._tag === "ProviderAdapterRequestError" ? error.remoteErrorTag : error._tag,
              cause: error,
            })
          : error,
      ),
    );
    const desiredDriverKind = desiredInfo.driverKind;
    if (!isProviderDriverKind(desiredDriverKind)) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(String(desiredDriverKind)),
        method: "thread.turn.start",
        detail: `Requested provider instance '${desiredInstanceId}' uses unknown provider driver '${desiredDriverKind}'. The driver is not installed in this build.`,
      });
    }
    const preferredProvider: ProviderDriverKind = desiredDriverKind;
    const desiredInteractionMode = nativeChatInteractionMode(preferredProvider);
    const applySubagentPolicyForTurn = options?.applySubagentPolicyForTurn === true;
    const settingsForConcurrency = applySubagentPolicyForTurn
      ? yield* serverSettingsService.getSettings
      : undefined;
    const concurrencyInstance = settingsForConcurrency?.providerInstances[desiredInstanceId];
    const concurrencyPolicy = applySubagentPolicyForTurn
      ? resolveSubagentConcurrencyPolicy({
          driver: desiredDriverKind,
          ...(thread.subagentLimits !== undefined ? { limits: thread.subagentLimits } : {}),
          // Read the selected account's latest preference for every turn's
          // materialization attempt. Saving it never retires the runtime; the
          // whole-tree idle boundary below remains replacement authority.
          // Registry/settings transitions cannot borrow another driver's default.
          instanceDefaultMaxConcurrentSubagents:
            concurrencyInstance?.driver === desiredDriverKind
              ? concurrencyInstance.defaultMaxConcurrentSubagents
              : undefined,
          instanceConfig:
            concurrencyInstance?.driver === desiredDriverKind
              ? concurrencyInstance.config
              : undefined,
        })
      : { requested: undefined, configured: null };
    const codexCompactionConfig =
      desiredDriverKind === "codex"
        ? selectedCodexCompactionConfig(settingsForConcurrency, desiredInstanceId)
        : undefined;
    const contextWindowPolicy = applySubagentPolicyForTurn
      ? resolveCodexContextWindowPolicy({
          driver: desiredDriverKind,
          chatOverride: thread.codexContextWindowOverride,
          accountDefault:
            concurrencyInstance?.driver === "codex" && concurrencyInstance.enabled !== false
              ? concurrencyInstance.defaultCodexContextWindowOverride
              : undefined,
          // Use the same selected account and turn options as the adapter.
          // A change in effort can change compaction even at a fixed window.
          modelOptions: desiredModelSelection.options,
          model: desiredModelSelection.model,
          chatPercent: thread.codexPostTurnPercent,
          accountPercent:
            concurrencyInstance?.driver === "codex" && concurrencyInstance.enabled !== false
              ? concurrencyInstance.defaultCodexPostTurnPercent
              : undefined,
          accountAutoCompactTokenLimit: readCodexAutoCompactTokenLimit(codexCompactionConfig),
        })
      : { requested: undefined, configured: null, configuredAutoCompactTokenLimit: null };
    const desiredCapabilities = yield* providerService.getCapabilities(desiredInstanceId);
    const assertRequestedContextWindowSupport = Effect.suspend(() =>
      (contextWindowPolicy.requested !== undefined ||
        (contextWindowChanged && !sessionPolicyPending)) &&
      desiredCapabilities.codexContextWindow !== true
        ? Effect.fail(
            new ProviderAdapterRequestError({
              provider: providerErrorLabel(desiredDriverKind),
              method: "thread.turn.start",
              startupFailureCategory: "codex-context-unverified",
              detail: providerStartupFailureDetail("codex-context-unverified"),
            }),
          )
        : Effect.void,
    );
    // A numeric preference is optional execution intent, never permission to
    // replace a working owner or to block an otherwise valid submission. An
    // unqualified runtime keeps its current policy; a legitimate new opening
    // receives explicit native inheritance below. Keep the saved chat/account
    // value intact so a later qualified opening can still apply it.
    const subagentLimitNotApplied =
      applySubagentPolicyForTurn && desiredCapabilities.subagentConcurrency !== true
        ? (concurrencyPolicy.requested ?? concurrencyPolicy.configured ?? undefined)
        : undefined;
    // Older authenticated owners may support only the context key, not its
    // companion compaction request. That old capability is not permission to
    // reopen repeatedly and claim the pairing was applied. Require both exact
    // owner qualifications only at materialization; busy retained steering
    // still preserves its current process and never gains replacement authority.
    const assertCompactionMaterializationSupport = Effect.suspend(() =>
      (contextWindowPolicy.requested !== undefined ||
        (codexContextWindowOverride !== undefined && codexContextWindowOverride !== null) ||
        contextWindowChanged) &&
      (desiredCapabilities.codexContextWindow !== true ||
        desiredCapabilities.codexContextCompaction !== true)
        ? Effect.fail(
            new ProviderAdapterRequestError({
              provider: providerErrorLabel(desiredDriverKind),
              method: "thread.turn.start",
              startupFailureCategory: "codex-context-unverified",
              detail: providerStartupFailureDetail("codex-context-unverified"),
            }),
          )
        : Effect.void,
    );
    // A materialized policy belongs to its exact native instance. Never carry
    // a former Codex process limit across an account/driver switch.
    const concurrencyChanged =
      applySubagentPolicyForTurn &&
      desiredCapabilities.subagentConcurrency === true &&
      activeSession !== undefined &&
      activeSession.providerInstanceId === desiredInstanceId &&
      activeSession.provider === desiredDriverKind &&
      (desiredDriverKind === "codex" || desiredDriverKind === "claudeAgent") &&
      hasSubagentConcurrencyChange(activeSession, concurrencyPolicy);
    const concurrencyPending =
      activeSession !== undefined &&
      concurrencyChanged &&
      hasActiveSubagentSessionWork(activeSession);
    const contextWindowChanged =
      applySubagentPolicyForTurn &&
      desiredDriverKind === "codex" &&
      activeSession !== undefined &&
      activeSession.providerInstanceId === desiredInstanceId &&
      activeSession.provider === "codex" &&
      (hasCodexContextWindowChange(activeSession, contextWindowPolicy) ||
        // Capabilities belong to the primary daemon. Never force an older
        // draining owner through a handoff just to install this optional
        // trigger. An ordinary subsequent opening will resolve it afresh.
        (desiredCapabilities.codexPostTurnCompaction === true &&
          providerService.isSessionDraining?.(threadId) !== true &&
          hasCodexPostTurnChange(activeSession, contextWindowPolicy)));
    // This snapshot is advisory only. The same final native locked admission
    // used by subagent-policy replacement checks root, children and ingress.
    const contextWindowPending =
      activeSession !== undefined &&
      contextWindowChanged &&
      hasActiveSubagentSessionWork(activeSession);
    const sessionPolicyChanged = concurrencyChanged || contextWindowChanged;
    const sessionPolicyPending = concurrencyPending || contextWindowPending;
    const requestedInstanceChange = desiredInstanceId !== currentInstanceId;
    const currentInfo = requestedInstanceChange
      ? activeSession === undefined
        ? Option.none()
        : yield* providerService.getInstanceInfo(currentInstanceId).pipe(
            Effect.tapError(() =>
              Effect.logWarning(
                "provider command reactor could not resolve current provider instance while switching sessions",
                {
                  threadId,
                  currentInstanceId,
                  desiredInstanceId,
                  currentProvider: thread.session?.providerName ?? null,
                },
              ),
            ),
            Effect.option,
          )
      : Option.some(desiredInfo);
    const providerResumeIdentityChanged =
      requestedInstanceChange &&
      (Option.isNone(currentInfo) ||
        currentInfo.value.driverKind !== desiredInfo.driverKind ||
        currentInfo.value.continuationIdentity.continuationKey !==
          desiredInfo.continuationIdentity.continuationKey);
    const project = options?.project ?? (yield* resolveProject(thread.projectId));
    const workspaceDirectories = resolveThreadWorkspaceDirectories({
      thread,
      projects: project ? [project] : [],
    });
    const effectiveCwd =
      thread.projectId === null
        ? yield* resolveStandaloneTurnWorkspace(thread.id)
        : workspaceDirectories.cwd;
    const effectiveAdditionalDirectories = workspaceDirectories.additionalDirectories;
    const persistedBindingForFreshSessionCheck =
      !providerResumeIdentityChanged &&
      (activeSession === undefined ||
        activeSession.providerInstanceId !== desiredInstanceId ||
        (isWorkspaceBoundResumeDriver(desiredDriverKind) && activeSession.cwd === undefined))
        ? Option.getOrUndefined(yield* providerSessionDirectory.getBinding(threadId))
        : undefined;
    const sameInstancePersistedBinding =
      persistedBindingForFreshSessionCheck !== undefined &&
      persistedBindingForFreshSessionCheck.providerInstanceId === desiredInstanceId
        ? persistedBindingForFreshSessionCheck
        : undefined;
    const sameInstanceContinuationChanged =
      sameInstancePersistedBinding !== undefined &&
      isPersistedBindingContinuationMismatch({
        binding: sameInstancePersistedBinding,
        desiredContinuationKey: desiredInfo.continuationIdentity.continuationKey,
      });
    const priorSameInstanceCwd =
      activeSession !== undefined &&
      activeSession.providerInstanceId === desiredInstanceId &&
      activeSession.cwd !== undefined
        ? activeSession.cwd
        : sameInstancePersistedBinding !== undefined
          ? readPersistedBindingCwd(sameInstancePersistedBinding)
          : undefined;
    const workspaceChangeRequiresFreshSession =
      isWorkspaceBoundResumeDriver(desiredDriverKind) &&
      !providerResumeIdentityChanged &&
      !sameInstanceContinuationChanged &&
      effectiveCwd !== undefined &&
      priorSameInstanceCwd !== undefined &&
      effectiveCwd !== priorSameInstanceCwd;
    const freshSessionRequiredForSameInstance =
      sameInstanceContinuationChanged || workspaceChangeRequiresFreshSession;
    const existingPendingSessionBootstrap = pendingSessionContextBootstraps.get(threadId);
    const hasMatchingPendingSessionBootstrap =
      existingPendingSessionBootstrap !== undefined &&
      existingPendingSessionBootstrap.providerInstanceId === desiredInstanceId &&
      existingPendingSessionBootstrap.continuationKey ===
        desiredInfo.continuationIdentity.continuationKey &&
      existingPendingSessionBootstrap.cwd === effectiveCwd;
    const hasPriorVisibleMessagesForSession =
      options?.hasPriorVisibleMessages ??
      thread.messages.some(
        (entry) =>
          !(entry.role === "assistant" && entry.streaming) &&
          (entry.text.trim().length > 0 || (entry.attachments?.length ?? 0) > 0),
      );
    const workspaceContextBootstrap =
      (freshSessionRequiredForSameInstance || hasMatchingPendingSessionBootstrap) &&
      hasPriorVisibleMessagesForSession;
    if (options?.forbidWorkspaceContextBootstrap === true && workspaceContextBootstrap) {
      return yield* new ProviderAdapterRequestError({
        provider: "axiom",
        method: "_axiom/session/command",
        detail:
          "Send an ordinary message before running a native command in this copied or continued chat.",
      });
    }
    const recordPendingWorkspaceContextBootstrap = () => {
      if (freshSessionRequiredForSameInstance) {
        if (hasPriorVisibleMessagesForSession) {
          pendingSessionContextBootstraps.set(threadId, {
            providerInstanceId: desiredInstanceId,
            continuationKey: desiredInfo.continuationIdentity.continuationKey,
            cwd: effectiveCwd,
          });
        } else {
          pendingSessionContextBootstraps.delete(threadId);
        }
      } else if (providerResumeIdentityChanged) {
        pendingSessionContextBootstraps.delete(threadId);
      }
    };
    // Goal controls, startup adoption and runtime-mode changes are not new
    // numeric-policy turn requests. If another legitimate session change needs
    // materialization, retain only this exact selected owner's recorded policy.
    // Omitted legacy evidence stays omitted (ProviderService may recover its
    // authenticated durable binding); known native inheritance stays null. A
    // different account must explicitly clear the former owner's numeric value.
    const retainedControlSubagentPolicy =
      activeSession !== undefined
        ? activeSession.providerInstanceId === desiredInstanceId &&
          activeSession.provider === desiredDriverKind
          ? activeSession.maxConcurrentSubagents
          : null
        : thread.session?.providerInstanceId === desiredInstanceId &&
            thread.session.providerName === desiredDriverKind
          ? thread.session.maxConcurrentSubagents
          : null;
    const maxConcurrentSubagents = applySubagentPolicyForTurn
      ? subagentLimitNotApplied !== undefined
        ? null
        : sessionPolicyPending
          ? (activeSession?.maxConcurrentSubagents ?? null)
          : concurrencyPolicy.configured
      : retainedControlSubagentPolicy;
    const retainedControlContextWindowPolicy =
      preferredProvider === "codex"
        ? activeSession !== undefined
          ? activeSession.providerInstanceId === desiredInstanceId &&
            activeSession.provider === "codex"
            ? activeSession.codexContextWindowOverride
            : null
          : thread.session?.providerInstanceId === desiredInstanceId &&
              thread.session.providerName === "codex"
            ? thread.session.codexContextWindowOverride
            : null
        : undefined;
    const codexContextWindowOverride =
      preferredProvider === "codex"
        ? applySubagentPolicyForTurn
          ? sessionPolicyPending
            ? activeSession?.codexContextWindowOverride
            : contextWindowPolicy.configured
          : retainedControlContextWindowPolicy
        : undefined;

    // Use the existing whole-tree idle guard for this optional setting.
    // A control operation may only retain the same owner's opening. A
    // legacy daemon cannot apply this key and must not repeatedly reopen.
    const codexPostTurnPercent =
      preferredProvider === "codex" && desiredCapabilities.codexPostTurnCompaction === true
        ? applySubagentPolicyForTurn && !sessionPolicyPending
          ? contextWindowPolicy.postTurnPercent
          : activeSession?.provider === "codex" &&
              activeSession.providerInstanceId === desiredInstanceId
            ? (activeSession.codexPostTurnCompactThresholdPercent ?? undefined)
            : undefined
        : undefined;

    const withSubagentLimitFallback = (
      session: ProviderSession,
      expectedSubagentPolicySession?: ProviderPolicyContinuationSession,
    ) => ({
      session,
      expectedSubagentPolicySession,
      workspaceContextBootstrap,
      // Exact native evidence can already establish that an unchanged request
      // is in force. Do not falsely warn that this existing policy was lost.
      subagentLimitNotApplied:
        expectedSubagentPolicySession !== undefined &&
        session.maxConcurrentSubagents === subagentLimitNotApplied
          ? undefined
          : subagentLimitNotApplied,
    });

    // Only a direct send selecting a different configured account can retire
    // work in a draining session. Bind the switch to the original live owner,
    // never a projection or a replacement observed during preparation.
    const explicitSwitchFrom = options?.explicitSwitchFrom;
    if (
      explicitSwitchFrom &&
      (!desiredInfo.enabled ||
        desiredInfo.instanceId !== desiredInstanceId ||
        requestedModelSelection?.instanceId !== desiredInstanceId ||
        explicitSwitchFrom.threadId !== threadId ||
        explicitSwitchFrom.providerInstanceId === desiredInstanceId ||
        (activeSession !== undefined &&
          (activeSession.providerInstanceId !== explicitSwitchFrom.providerInstanceId ||
            activeSession.provider !== explicitSwitchFrom.provider ||
            activeSession.subagentRuntimeId !== explicitSwitchFrom.subagentRuntimeId)))
    ) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(desiredDriverKind),
        method: "thread.turn.start",
        detail:
          "The selected account is unavailable or the previous session changed. Review the account and try again.",
      });
    }

    const startProviderSession = (input?: { readonly resumeCursor?: unknown }) =>
      assertRequestedContextWindowSupport.pipe(
        Effect.andThen(assertCompactionMaterializationSupport),
        Effect.andThen(
          Effect.suspend(() => {
            const opening: Parameters<typeof providerService.startSession>[1] = {
              threadId,
              ...(preferredProvider ? { provider: preferredProvider } : {}),
              providerInstanceId: desiredInstanceId,
              ...(preferredProvider === "claudeAgent"
                ? { title: makeProviderSessionTitle(thread.title) }
                : {}),
              ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
              // Empty is an explicit revocation, not omission: ProviderService may
              // otherwise restore persisted former-project roots after a move.
              additionalDirectories: effectiveAdditionalDirectories,
              modelSelection: desiredModelSelection,
              // Explicit null revokes a previous chat override without letting the
              // service recover its old durable numeric value. Active work keeps its
              // current configuration; only a later idle materialization may apply
              // a pending request. Native final admission checks children as well.
              ...(maxConcurrentSubagents !== undefined ? { maxConcurrentSubagents } : {}),
              ...(codexContextWindowOverride !== undefined ? { codexContextWindowOverride } : {}),
              ...(codexPostTurnPercent !== undefined ? { codexPostTurnPercent } : {}),
              ...(concurrencyChanged && !sessionPolicyPending
                ? { requireIdleForSubagentLimitChange: true }
                : {}),
              ...(contextWindowChanged && !sessionPolicyPending
                ? { requireIdleForCodexContextWindowChange: true }
                : {}),
              ...(input?.resumeCursor !== undefined ? { resumeCursor: input.resumeCursor } : {}),
              interactionMode: desiredInteractionMode,
              runtimeMode: desiredRuntimeMode,
            };
            return explicitSwitchFrom
              ? providerService.startSession(threadId, opening, explicitSwitchFrom)
              : providerService.startSession(threadId, opening);
          }),
        ),
      );

    const syncGoalAfterSessionMaterialization = (session: ProviderSession) =>
      Effect.gen(function* () {
        if (session.providerInstanceId === undefined || providerService.getGoal === undefined) {
          return;
        }
        const capabilities = yield* providerService.getCapabilities(session.providerInstanceId);
        if (capabilities.threadGoals !== "supported") {
          return;
        }

        // Keep the startup read and any immediately following goal mutation on
        // the reactor's serial command path. Sending a synthetic snapshot
        // through the independent provider-event bridge can let a delayed
        // pre-mutation "no goal" observation erase a newer RPC response.
        const goal = yield* providerService.getGoal({ threadId });
        const observedAt = DateTime.formatIso(yield* DateTime.now);
        yield* orchestrationEngine.dispatch({
          type: "thread.goal.sync",
          commandId: CommandId.make(`provider-goal-session-sync:${crypto.randomUUID()}`),
          threadId,
          goal,
          createdAt: observedAt,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider goal session materialization sync failed", {
            threadId,
            provider: session.provider,
            providerInstanceId: session.providerInstanceId,
            cause: Cause.pretty(cause),
          }),
        ),
      );

    const bindSessionToThread = (session: ProviderSession) =>
      Effect.gen(function* () {
        if (session.providerInstanceId === undefined) {
          return yield* new ProviderAdapterRequestError({
            provider: providerErrorLabel(session.provider),
            method: "thread.turn.start",
            detail: `Provider session '${session.threadId}' started without a provider instance id.`,
          });
        }
        if (
          session.runtimeMode !== desiredRuntimeMode ||
          ((session.provider === "gemini" || session.provider === "grok") &&
            (session.interactionMode ?? "default") !== desiredInteractionMode)
        ) {
          return yield* new ProviderAdapterRequestError({
            provider: providerErrorLabel(session.provider),
            method: "thread.turn.start",
            detail: "The provider session did not adopt this chat's execution policy.",
          });
        }
        yield* setThreadSession({
          threadId,
          session: {
            threadId,
            status:
              thread.session?.status === "starting" && thread.session.activeTurnId === null
                ? "starting"
                : mapProviderSessionStatusToOrchestrationStatus(session.status),
            providerName: session.provider,
            providerInstanceId: session.providerInstanceId,
            runtimeMode: session.runtimeMode,
            subagentRuntimeId: session.subagentRuntimeId ?? null,
            ...(session.maxConcurrentSubagents !== undefined
              ? { maxConcurrentSubagents: session.maxConcurrentSubagents }
              : {}),
            ...(session.codexContextWindowOverride !== undefined
              ? { codexContextWindowOverride: session.codexContextWindowOverride }
              : {}),
            ...(session.codexAutoCompactTokenLimit !== undefined
              ? { codexAutoCompactTokenLimit: session.codexAutoCompactTokenLimit }
              : {}),
            // Provider turn ids are not orchestration turn ids.
            activeTurnId: null,
            lastError: session.lastError ?? null,
            updatedAt: session.updatedAt,
          },
          createdAt,
        });
        yield* syncGoalAfterSessionMaterialization(session);
      });

    const existingSessionThreadId =
      thread.session && thread.session.status !== "stopped" && activeSession ? thread.id : null;
    if (existingSessionThreadId && activeSession !== undefined) {
      // A turn-start intent updates both projected modes before this reactor
      // opens or reconfigures the native owner. Projection equality therefore
      // cannot attest adoption: the still-live provider can retain its former
      // access policy after an earlier mode-replacement refusal. Keep the
      // existing projected reconciliation guard and
      // additionally require the exact selected native session to agree.
      const runtimeModeChanged =
        desiredRuntimeMode !== thread.session?.runtimeMode ||
        desiredRuntimeMode !== activeSession.runtimeMode;
      const processInteractionModeChanged =
        (activeSession.provider === "grok" || activeSession.provider === "gemini") &&
        (activeSession.interactionMode ?? "default") !== desiredInteractionMode;
      const cwdChanged = effectiveCwd !== activeSession?.cwd;
      const additionalDirectoriesChanged = !areStringArraysEqual(
        effectiveAdditionalDirectories,
        activeSession?.additionalDirectories,
      );
      const sessionModelSwitch = desiredCapabilities.sessionModelSwitch;
      const modelChanged =
        requestedModelSelection !== undefined &&
        requestedModelSelection.model !== activeSession?.model;
      const instanceChanged =
        requestedModelSelection !== undefined &&
        activeSession?.providerInstanceId !== requestedModelSelection.instanceId;
      const shouldRestartForModelChange = modelChanged && sessionModelSwitch === "unsupported";
      // The command cache starts empty on backend reattachment and deliberately
      // ignores scheduled overrides. Claude records the selection on its live
      // query, so prefer that exact owner's settings when comparing launch
      // options (including fast mode). This never establishes permission mode
      // or changes any of the independent session replacement checks below.
      // Older or inconsistent inventories retain the previous comparison.
      const previousModelSelection =
        preferredProvider === "claudeAgent" &&
        activeSession.provider === preferredProvider &&
        activeSession.providerInstanceId === desiredInstanceId &&
        activeThreadSession?.providerInstanceId === desiredInstanceId &&
        activeSession.subagentRuntimeId !== undefined &&
        activeSession.subagentRuntimeId === activeThreadSession.subagentRuntimeId &&
        activeSession.modelSelection?.instanceId === desiredInstanceId &&
        activeSession.modelSelection.model === activeSession.model
          ? activeSession.modelSelection
          : threadModelSelections.get(threadId);
      const restartResumeModelSelectionChanged =
        sessionModelSwitch === "restart-resume" &&
        requestedModelSelection !== undefined &&
        !Equal.equals(activeSession.modelSelection, requestedModelSelection);
      const shouldRestartForModelSelectionChange =
        restartResumeModelSelectionChanged ||
        (preferredProvider === "claudeAgent" &&
          requestedModelSelection !== undefined &&
          !Equal.equals(previousModelSelection, requestedModelSelection));

      const concurrencyOnlyReplacement =
        sessionPolicyChanged &&
        !runtimeModeChanged &&
        !processInteractionModeChanged &&
        !cwdChanged &&
        !additionalDirectoriesChanged &&
        !instanceChanged &&
        !providerResumeIdentityChanged &&
        !shouldRestartForModelChange &&
        !shouldRestartForModelSelectionChange;

      if (
        !runtimeModeChanged &&
        !processInteractionModeChanged &&
        !cwdChanged &&
        !additionalDirectoriesChanged &&
        !instanceChanged &&
        !providerResumeIdentityChanged &&
        !freshSessionRequiredForSameInstance &&
        !shouldRestartForModelChange &&
        !shouldRestartForModelSelectionChange &&
        (!sessionPolicyChanged || sessionPolicyPending)
      ) {
        const requestedContext = contextWindowPolicy.requested;
        const requestedCompaction = contextWindowPolicy.configuredAutoCompactTokenLimit;
        if (
          options?.allowCodexContextPolicyContinuation === true &&
          desiredCapabilities.subagentPolicyContinuation === true &&
          (desiredCapabilities.codexContextWindow !== true ||
            desiredCapabilities.codexContextCompaction !== true) &&
          requestedContext !== undefined &&
          requestedCompaction !== null &&
          desiredDriverKind === "codex" &&
          !contextWindowChanged &&
          activeSession.subagentRuntimeId !== undefined &&
          activeThreadSession?.providerInstanceId === desiredInstanceId &&
          activeThreadSession.subagentRuntimeId === activeSession.subagentRuntimeId
        ) {
          const expected = {
            threadId,
            providerInstanceId: desiredInstanceId,
            subagentRuntimeId: activeSession.subagentRuntimeId,
            codexContextWindowOverride: requestedContext,
            codexAutoCompactTokenLimit: requestedCompaction,
          };
          if (matchesSubagentPolicySession(activeSession, expected)) {
            // The exact process already adopted the pair. A version probe is
            // necessary for applying settings, not for sending to this owner.
            // Preserve the fence through the native send; if the owner goes
            // away, there is no authority to open a replacement or replay.
            return withSubagentLimitFallback(activeSession, expected);
          }
        }
        yield* assertRequestedContextWindowSupport;
        if (subagentLimitNotApplied !== undefined) {
          const expected: ProviderSubagentPolicySession | undefined =
            options?.allowSubagentPolicyContinuation === true &&
            desiredCapabilities.subagentPolicyContinuation === true &&
            desiredDriverKind === "codex" &&
            !concurrencyChanged &&
            // A just-admitted intent can update the projected mode before
            // native reconciliation. Only fresh native evidence may qualify
            // this no-replacement exception; projection equality is not proof.
            activeSession.runtimeMode === desiredRuntimeMode &&
            activeSession.subagentRuntimeId !== undefined &&
            activeThreadSession?.providerInstanceId === desiredInstanceId &&
            activeThreadSession.subagentRuntimeId === activeSession.subagentRuntimeId &&
            typeof activeSession.maxConcurrentSubagents === "number"
              ? {
                  threadId,
                  providerInstanceId: desiredInstanceId,
                  subagentRuntimeId: activeSession.subagentRuntimeId,
                  maxConcurrentSubagents: activeSession.maxConcurrentSubagents,
                }
              : undefined;
          if (expected !== undefined && matchesSubagentPolicySession(activeSession, expected)) {
            // This does not qualify an unknown binary. No startup/replacement
            // occurs here, and delivery must retain this exact tuple through
            // the authenticated owner and native lifecycle admission. Missing
            // inventory refuses rather than resuming a replacement process.
            return withSubagentLimitFallback(activeSession, expected);
          }
        }
        return withSubagentLimitFallback(activeSession);
      }

      // Provider resume state is only meaningful inside the same provider
      // continuation identity, and for workspace-bound drivers only inside the
      // same working directory. A cross-driver switch such as Claude -> Codex,
      // a custom instance switch with a different continuation key, or moving a
      // workspace-bound chat keeps Cafe's durable thread history and starts a
      // fresh provider session. Explicit null prevents ProviderService from
      // re-injecting the same instance's stale persisted cursor on a move.
      const resumeCursor = freshSessionRequiredForSameInstance
        ? null
        : shouldRestartForModelChange || providerResumeIdentityChanged
          ? undefined
          : (activeSession?.resumeCursor ?? undefined);
      yield* Effect.logInfo("provider command reactor restarting provider session", {
        threadId,
        existingSessionThreadId,
        currentProvider: activeSession?.provider,
        currentInstanceId,
        desiredInstanceId,
        desiredProvider: desiredModelSelection.instanceId,
        currentRuntimeMode: thread.session?.runtimeMode,
        currentNativeRuntimeMode: activeSession.runtimeMode,
        desiredRuntimeMode: thread.runtimeMode,
        runtimeModeChanged,
        processInteractionModeChanged,
        currentInteractionMode: activeSession.interactionMode ?? "default",
        desiredInteractionMode,
        previousCwd: activeSession?.cwd,
        desiredCwd: effectiveCwd,
        cwdChanged,
        workspaceChangeRequiresFreshSession,
        sameInstanceContinuationChanged,
        previousAdditionalDirectories: activeSession?.additionalDirectories ?? [],
        desiredAdditionalDirectories: effectiveAdditionalDirectories,
        additionalDirectoriesChanged,
        modelChanged,
        instanceChanged,
        providerResumeIdentityChanged,
        shouldRestartForModelChange,
        shouldRestartForModelSelectionChange,
        restartResumeModelSelectionChanged,
        concurrencyChanged,
        hasResumeCursor: resumeCursor !== undefined && resumeCursor !== null,
      });
      const restartedSession = yield* startProviderSession(
        resumeCursor !== undefined ? { resumeCursor } : undefined,
      ).pipe(
        // A child can wake between the advisory snapshot and native locked
        // admission. That exact rejection leaves the process intact: continue
        // with its old policy and retain the desired change as pending. Never
        // convert arbitrary startup failures into success or replay a prompt.
        Effect.catch((error) =>
          isProviderAdapterRequestError(error) &&
          (error.remoteErrorTag === "subagent-concurrency-active" ||
            error.remoteErrorTag === "codex-context-window-active") &&
          concurrencyOnlyReplacement
            ? Effect.succeed(activeSession)
            : Effect.fail(error),
        ),
      );
      if (restartedSession === activeSession) {
        // The native whole-tree guard retained the original process. Do not
        // publish a replacement binding or claim a restart in diagnostics;
        // desired metadata remains pending without altering native ownership.
        yield* Effect.logInfo(
          contextWindowChanged
            ? "provider command reactor deferred native session configuration change"
            : "provider command reactor deferred subagent limit change",
          {
            threadId,
            provider: activeSession.provider,
          },
        );
        return withSubagentLimitFallback(activeSession);
      }
      yield* Effect.logInfo("provider command reactor restarted provider session", {
        threadId,
        previousSessionId: existingSessionThreadId,
        restartedSessionThreadId: restartedSession.threadId,
        provider: restartedSession.provider,
        runtimeMode: restartedSession.runtimeMode,
        cwd: restartedSession.cwd,
        additionalDirectories: restartedSession.additionalDirectories,
      });
      recordPendingWorkspaceContextBootstrap();
      yield* bindSessionToThread(restartedSession);
      return withSubagentLimitFallback(restartedSession);
    }

    const startedSession = yield* startProviderSession(
      freshSessionRequiredForSameInstance ? { resumeCursor: null } : undefined,
    );
    recordPendingWorkspaceContextBootstrap();
    yield* bindSessionToThread(startedSession);
    return withSubagentLimitFallback(startedSession);
  });

  const shouldBootstrapProviderContinuationContext = Effect.fn(
    "shouldBootstrapProviderContinuationContext",
  )(function* (input: {
    readonly thread: OrchestrationThread;
    readonly desiredModelSelection: ModelSelection;
    readonly activeSession?: ProviderSession | undefined;
  }) {
    const currentInstanceId =
      input.activeSession?.providerInstanceId ?? input.thread.session?.providerInstanceId;
    if (
      currentInstanceId === undefined ||
      currentInstanceId === input.desiredModelSelection.instanceId
    ) {
      return false;
    }

    const desiredInfo = yield* providerService
      .getInstanceInfo(input.desiredModelSelection.instanceId)
      .pipe(Effect.option);
    if (Option.isNone(desiredInfo)) {
      return false;
    }
    const currentInfo = yield* providerService.getInstanceInfo(currentInstanceId).pipe(
      Effect.tapError(() =>
        Effect.logWarning(
          "provider command reactor could not resolve current provider instance for context bootstrap",
          {
            threadId: input.thread.id,
            currentInstanceId,
            desiredInstanceId: input.desiredModelSelection.instanceId,
          },
        ),
      ),
      Effect.option,
    );
    if (Option.isNone(currentInfo)) {
      return true;
    }
    return (
      currentInfo.value.driverKind !== desiredInfo.value.driverKind ||
      currentInfo.value.continuationIdentity.continuationKey !==
        desiredInfo.value.continuationIdentity.continuationKey
    );
  });

  const buildSendTurnRequestForThread = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly axiomCommand?: ProviderSendTurnInput["axiomCommand"];
    readonly axiomWebEnabled?: boolean;
    readonly axiomMcpRevision?: number;
    readonly deliveryPriority?: ProviderSendTurnInput["deliveryPriority"];
    readonly inputOrigin?: ProviderSendTurnInput["inputOrigin"];
    readonly ordinaryDirectStart?: boolean;
    readonly explicitSwitchFrom?: ProviderSession;
    readonly allowCodexContextPolicyContinuation?: boolean;
    readonly messageId?: MessageId;
    readonly intentSequence?: ProviderSendTurnInput["intentSequence"];
    readonly allowActiveTurnSteerFallback?: boolean;
    /** A one-run schedule override must not become the next interactive default. */
    readonly rememberModelSelection?: boolean;
    readonly messageText: string;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
    readonly modelSelection?: ModelSelection;
    readonly createdAt: string;
    readonly thread?: OrchestrationThread;
    readonly project?: OrchestrationProjectShell;
  }) {
    const thread = input.thread ?? (yield* resolveThread(input.threadId));
    if (!thread) {
      return yield* Effect.die(
        new Error(`Thread '${input.threadId}' was not found in read model.`),
      );
    }
    const activeSession = yield* providerService
      .listSessions()
      .pipe(
        Effect.map((sessions) => sessions.find((session) => session.threadId === input.threadId)),
      );
    const requestedModelSelection =
      input.modelSelection ?? threadModelSelections.get(input.threadId) ?? thread.modelSelection;
    // An explicit Cafe duplicate copies visible history but deliberately has
    // no native history. Admission comes from its projected domain event,
    // survives restart/failed materialization, and uses a constant-size lookup.
    const copiedContext = yield* sql<{ readonly pending: number }>`
      SELECT pending FROM projection_thread_context_bootstraps WHERE thread_id = ${input.threadId}
    `;
    const preEnsureBootstrapProviderContext =
      copiedContext[0]?.pending === 1 ||
      (input.modelSelection !== undefined
        ? yield* shouldBootstrapProviderContinuationContext({
            thread,
            desiredModelSelection: input.modelSelection,
            activeSession,
          })
        : false);
    if (input.axiomCommand !== undefined && preEnsureBootstrapProviderContext) {
      // A local command cannot deliver copied model context or consume its
      // pending marker. Keep the bootstrap for the next ordinary prompt.
      return yield* new ProviderAdapterRequestError({
        provider: "axiom",
        method: "_axiom/session/command",
        detail:
          "Send an ordinary message before running a native command in this copied or continued chat.",
      });
    }
    const hasPriorVisibleMessages = thread.messages.some(
      (entry) =>
        entry.id !== input.messageId &&
        !(entry.role === "assistant" && entry.streaming) &&
        (entry.text.trim().length > 0 || (entry.attachments?.length ?? 0) > 0),
    );
    const {
      session: ensuredSession,
      expectedSubagentPolicySession,
      subagentLimitNotApplied,
      workspaceContextBootstrap,
    } = yield* ensureSessionForThread(input.threadId, input.createdAt, {
      ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
      thread,
      ...(input.project !== undefined ? { project: input.project } : {}),
      activeSession,
      activeSessionResolved: true,
      ...(input.explicitSwitchFrom ? { explicitSwitchFrom: input.explicitSwitchFrom } : {}),
      applySubagentPolicyForTurn: true,
      allowSubagentPolicyContinuation: !preEnsureBootstrapProviderContext,
      allowCodexContextPolicyContinuation:
        input.allowCodexContextPolicyContinuation === true && !preEnsureBootstrapProviderContext,
      forbidWorkspaceContextBootstrap: input.axiomCommand !== undefined,
      hasPriorVisibleMessages,
    });
    const shouldBootstrapProviderContext =
      preEnsureBootstrapProviderContext || workspaceContextBootstrap;
    if (input.modelSelection !== undefined && input.rememberModelSelection !== false) {
      threadModelSelections.set(input.threadId, input.modelSelection);
    }
    const normalizedInput = toNonEmptyProviderInput(input.messageText);
    const previousUserMessages = thread.messages.filter(
      (entry) => entry.role === "user" && entry.id !== input.messageId,
    );
    let isFirstUserMessageTurn = input.messageId !== undefined && previousUserMessages.length === 0;
    if (
      input.axiomCommand === undefined &&
      ensuredSession.provider === "axiom" &&
      previousUserMessages.length > 0 &&
      previousUserMessages.every((entry) => /^\s*\//u.test(entry.text))
    ) {
      // Commands create visible Cafe rows but no model input. Before the first
      // ordinary prompt, distinguish their exact durable descriptors from
      // literal slash messages so command use cannot consume custom instructions.
      // Ordinary conversations avoid this read as soon as a non-slash user
      // message exists. Restrict the stream and IDs and bound returned metadata.
      const commandRows = yield* sql<{ readonly messageId: string }>`
        SELECT DISTINCT json_extract(payload_json, '$.messageId') AS messageId
        FROM orchestration_events INDEXED BY idx_orch_events_stream_sequence
        WHERE aggregate_kind = 'thread' AND stream_id = ${input.threadId}
          AND event_type = 'thread.turn-start-requested'
          AND json_type(payload_json, '$.axiomCommand') = 'object'
          AND json_extract(payload_json, '$.messageId') IN ${sql.in(previousUserMessages.map((entry) => entry.id))}
        LIMIT ${previousUserMessages.length}
      `;
      const commandMessageIds = new Set(commandRows.map((entry) => entry.messageId));
      isFirstUserMessageTurn = previousUserMessages.every((entry) =>
        commandMessageIds.has(entry.id),
      );
    }
    // Codex and Claude receive custom instructions through native session
    // options. Retain the legacy first-turn behavior for remaining providers,
    // including fresh native sessions opened for a visible-context continuation.
    const systemPrompt =
      input.axiomCommand === undefined &&
      (isFirstUserMessageTurn || shouldBootstrapProviderContext) &&
      ensuredSession.provider !== "codex" &&
      ensuredSession.provider !== "claudeAgent"
        ? yield* readSystemPromptFileForInjection(serverConfig.systemPromptPath)
        : undefined;
    const providerInput = shouldBootstrapProviderContext
      ? yield* resolveThread(input.threadId).pipe(
          Effect.flatMap((latestThread) =>
            Effect.try({
              try: () =>
                composeProviderContinuationBootstrapInput({
                  messages: (latestThread ?? thread).messages,
                  currentMessageId: input.messageId,
                  currentUserInput: normalizedInput,
                  systemPrompt,
                }),
              catch: (error) =>
                new ProviderAdapterRequestError({
                  provider: providerErrorLabel(ensuredSession.provider),
                  method: "thread.turn.start",
                  detail:
                    error instanceof ProviderContinuationInputTooLargeError
                      ? error.message
                      : "Could not prepare the visible conversation context.",
                }),
            }),
          ),
        )
      : systemPrompt !== undefined
        ? composeSystemPromptProviderInput({ systemPrompt, userMessage: normalizedInput })
        : normalizedInput;
    const normalizedAttachments = input.attachments ?? [];
    const instanceId = ensuredSession.providerInstanceId;
    if (instanceId === undefined) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(ensuredSession.provider),
        method: "thread.turn.start",
        detail: `Active provider session '${ensuredSession.threadId}' is missing a provider instance id.`,
      });
    }
    const sessionModelSwitch = (yield* providerService.getCapabilities(instanceId))
      .sessionModelSwitch;
    // Restart-and-resume and async answers can have no explicit picker
    // selection. Match the selection used by ensureSessionForThread above.
    // The command cache may still contain an earlier effort or tier. Keep
    // this after bootstrap so it cannot authorize a context transfer, and
    // leave native policy continuations, queues and recovery untouched.
    const inheritedCodexSelection =
      input.ordinaryDirectStart === true &&
      input.modelSelection === undefined &&
      expectedSubagentPolicySession === undefined &&
      ensuredSession.provider === "codex" &&
      sessionModelSwitch === "in-session" &&
      thread.modelSelection.instanceId === instanceId
        ? thread.modelSelection
        : undefined;
    const modelForTurn =
      sessionModelSwitch === "unsupported" && input.modelSelection === undefined
        ? ensuredSession.model !== undefined
          ? {
              ...requestedModelSelection,
              model: ensuredSession.model,
            }
          : requestedModelSelection
        : (input.modelSelection ?? inheritedCodexSelection);

    const request: ProviderSendTurnInput = {
      threadId: input.threadId,
      ...(input.axiomCommand !== undefined ? { axiomCommand: input.axiomCommand } : {}),
      ...(input.axiomWebEnabled !== undefined ? { axiomWebEnabled: input.axiomWebEnabled } : {}),
      ...(input.axiomMcpRevision !== undefined ? { axiomMcpRevision: input.axiomMcpRevision } : {}),
      ...(expectedSubagentPolicySession !== undefined ? { expectedSubagentPolicySession } : {}),
      ...(input.deliveryPriority !== undefined ? { deliveryPriority: input.deliveryPriority } : {}),
      ...(input.inputOrigin !== undefined ? { inputOrigin: input.inputOrigin } : {}),
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      ...(input.intentSequence !== undefined ? { intentSequence: input.intentSequence } : {}),
      ...(input.allowActiveTurnSteerFallback !== undefined
        ? { allowActiveTurnSteerFallback: input.allowActiveTurnSteerFallback }
        : {}),
      ...(providerInput ? { input: providerInput } : {}),
      ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
      ...(modelForTurn !== undefined ? { modelSelection: modelForTurn } : {}),
      interactionMode: nativeChatInteractionMode(ensuredSession.provider),
    };
    // This cached routing read supplies only the user's configured account
    // label. It cannot launch a CLI probe, discover auth metadata or incur a
    // model request. Capture it before the send: a late ACK must not use a
    // renamed account/model from the renderer's current state.
    const info = yield* providerService.getInstanceInfo(instanceId).pipe(Effect.option);
    const providerDisplayName = Option.isSome(info) ? info.value.displayName : undefined;
    const models = Option.isSome(providerAdapterRegistry)
      ? yield* providerAdapterRegistry.value
          .getModels(instanceId)
          .pipe(Effect.catchCause(() => Effect.succeed([])))
      : undefined;
    return {
      request,
      copiedContextBootstrap: copiedContext[0]?.pending === 1,
      configuration: snapshotProviderTurnConfiguration({
        session: ensuredSession,
        request,
        instanceId,
        providerDisplayName,
        models,
        settingsSource: "submitted",
      }),
      activeTurnId: ensuredSession.status === "running" ? ensuredSession.activeTurnId : undefined,
      ...(subagentLimitNotApplied !== undefined ? { subagentLimitNotApplied } : {}),
    } satisfies PreparedProviderTurn;
  });

  const fencedContinuationFailure = () =>
    new ProviderAdapterRequestError({
      provider: "Codex",
      method: "turn/continue",
      remoteErrorTag: "subagent-policy-continuation-refused",
      detail:
        "The unchanged-policy Codex continuation could not be confirmed. The saved message was retained.",
    });
  const sendPreparedProviderTurn = (prepared: PreparedProviderTurn) => {
    const effect = providerService.sendTurn(prepared.request);
    return prepared.request.expectedSubagentPolicySession === undefined
      ? effect
      : effect.pipe(Effect.mapError(fencedContinuationFailure));
  };

  /**
   * Native steering targets an active turn and carries no context/compaction
   * configuration. Saved intent stays pending for the qualified opening path.
   * A follow-up admitted under a retained subagent policy still needs its
   * exact process fence, including on direct or failed-start steers.
   */
  const steerProviderTurn = Effect.fn("steerProviderTurn")(function* (
    input: ProviderSteerTurnInput,
    retainedFallbackLimit?: number,
  ) {
    let request = input;
    let subagentLimitNotApplied = retainedFallbackLimit;
    if (request.expectedSubagentPolicySession === undefined) {
      const thread = yield* resolveThread(input.threadId);
      if (
        thread?.session?.providerName === "codex" ||
        thread?.session?.providerName === "claudeAgent"
      ) {
        const driver = thread.session.providerName;
        const instanceId = thread.session.providerInstanceId ?? thread.modelSelection.instanceId;
        const settings = yield* serverSettingsService.getSettings;
        const instance = settings.providerInstances[instanceId];
        const policy = resolveSubagentConcurrencyPolicy({
          driver,
          ...(thread.subagentLimits !== undefined ? { limits: thread.subagentLimits } : {}),
          instanceDefaultMaxConcurrentSubagents:
            instance?.driver === driver ? instance.defaultMaxConcurrentSubagents : undefined,
          instanceConfig: instance?.driver === driver ? instance.config : undefined,
        });
        if (policy.requested !== undefined || policy.configured !== null) {
          const capabilities = yield* providerService.getCapabilities(instanceId);
          if (capabilities.subagentConcurrency !== true) {
            subagentLimitNotApplied = policy.requested ?? policy.configured ?? undefined;
            const live = yield* getProviderSessionForThread(input.threadId);
            const expected =
              driver !== "codex" ||
              capabilities.subagentPolicyContinuation !== true ||
              live?.subagentRuntimeId === undefined ||
              typeof live.maxConcurrentSubagents !== "number"
                ? undefined
                : {
                    threadId: input.threadId,
                    providerInstanceId: instanceId,
                    subagentRuntimeId: live.subagentRuntimeId,
                    maxConcurrentSubagents: live.maxConcurrentSubagents,
                  };
            // Retain an available exact-current-process fence using its real
            // adopted count. A different optional preference does not authorize
            // changing that count, retiring the owner, or inventing adoption.
            if (
              expected !== undefined &&
              matchesSubagentPolicySession(live, expected) &&
              thread.session.providerInstanceId === instanceId &&
              thread.session.subagentRuntimeId === expected.subagentRuntimeId &&
              thread.modelSelection.instanceId === instanceId &&
              thread.modelSelection.model === live?.model &&
              thread.runtimeMode === live.runtimeMode
            ) {
              request = { ...request, expectedSubagentPolicySession: expected };
              if (expected.maxConcurrentSubagents === subagentLimitNotApplied)
                subagentLimitNotApplied = undefined;
            }
          }
        }
      }
    }
    // A guarded failure may be ambiguous. Do not allow a no-active-turn or
    // session-loss classifier to replay it through fresh-start recovery. The
    // immutable message/receipt path retains it; no owner is replaced here.
    const effect = providerService.steerTurn(request);
    const turn = yield* request.expectedSubagentPolicySession === undefined
      ? effect
      : effect.pipe(Effect.mapError(fencedContinuationFailure));
    return { ...turn, subagentLimitNotApplied };
  });

  const recordAcceptedTurnConfiguration = Effect.fn("recordAcceptedTurnConfiguration")(function* (
    prepared: PreparedProviderTurn,
    turn: ProviderTurnStartResult,
  ) {
    const steeredExistingTurn =
      turn.deliveryKind === "steer" ||
      turn.clientCorrelationId !== undefined ||
      turn.turnId === prepared.activeTurnId;
    if (!steeredExistingTurn) {
      pendingSessionContextBootstraps.delete(prepared.request.threadId);
    }
    if (prepared.copiedContextBootstrap && !steeredExistingTurn) {
      const acceptedAt = DateTime.formatIso(yield* DateTime.now);
      const identity = createHash("sha256")
        .update(encodeJsonString([prepared.request.threadId, turn.turnId]))
        .digest("hex");
      // Completion can precede the start ACK, so a running projection alone
      // cannot prove this delivery. Record a replayable, content-free fact
      // without reopening terminal work or treating metadata failure as a
      // rejected send. The pending marker stays conservative on SQL failure.
      yield* orchestrationEngine
        .dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`context-bootstrap:${identity}`),
          threadId: prepared.request.threadId,
          activity: {
            id: EventId.make(`context-bootstrap:${identity}`),
            kind: "provider.context.bootstrap.accepted",
            tone: "info",
            summary: "Copied conversation context delivered",
            payload: { version: 1 },
            turnId: turn.turnId,
            createdAt: acceptedAt,
          },
          createdAt: acceptedAt,
        })
        .pipe(
          Effect.catchCause(() =>
            Effect.logWarning("copied context acceptance could not be recorded"),
          ),
        );
    }
    // The original accepted start owns this turn's immutable snapshot. A
    // routed steer must not race its pending write, rewrite a renamed account,
    // or backfill pre-upgrade history with the current composer's settings.
    const configuration = steeredExistingTurn
      ? undefined
      : prepared.configuration === undefined
        ? undefined
        : {
            ...withResolvedGeminiConfiguration(
              prepared.configuration,
              turn.resolvedGeminiConfiguration,
            ),
            ...(prepared.configuration.provider === "codex" &&
            turn.resolvedServiceTier !== undefined
              ? { resolvedServiceTier: turn.resolvedServiceTier }
              : {}),
          };
    if (configuration !== undefined) {
      const acceptedAt = DateTime.formatIso(yield* DateTime.now);
      yield* orchestrationEngine
        .dispatch(
          providerTurnConfigurationCommand({
            threadId: prepared.request.threadId,
            turnId: turn.turnId,
            configuration,
            createdAt: acceptedAt,
          }),
        )
        .pipe(
          // Acceptance has already crossed the provider boundary. A failed
          // presentation write cannot convert it into a submission failure,
          // refresh a session, or authorize a second inference request.
          Effect.catchCause(() =>
            Effect.logWarning("accepted provider turn settings could not be recorded"),
          ),
          // Callers enqueue this only AFTER their existing accepted-turn
          // running/receipt writes. A fork by itself is not enough: the engine
          // uses one FIFO, so enqueueing metadata before those critical writes
          // could still hold their bookkeeping behind a busy SQLite writer.
          // The detached presentation write does not consume provider timeouts
          // or turn an accepted submission into a reason to retry inference.
          // The reactor scope survives the short delivery fiber but retires
          // this work when the server itself closes.
          Effect.forkIn(reactorScope),
        );
    }
    yield* recordSubagentLimitNotApplied({
      threadId: prepared.request.threadId,
      messageId: prepared.request.messageId,
      intentSequence: prepared.request.intentSequence,
      requestedLimit: prepared.subagentLimitNotApplied,
    });
  });

  const markThreadRunningFromSendTurnResult = Effect.fn("markThreadRunningFromSendTurnResult")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly createdAt?: string;
      readonly supersededCompletedRootTurnId?: TurnId;
      readonly steerIntent?: { readonly messageId: MessageId; readonly intentSequence: number };
      readonly expectedTurnStartIntentSequence?: number;
      readonly pendingMessageId?: MessageId;
    }) {
      const providerSessions = yield* providerService
        .listSessions()
        .pipe(Effect.catchCause(() => Effect.succeed<ReadonlyArray<ProviderSession>>([])));
      const activeProviderSession = providerSessions.find(
        (session) => session.threadId === input.threadId,
      );
      // Inventory can involve daemon I/O. Do not compare its result against a
      // projection captured before that await: Stop/newer work may have landed.
      // The command below repeats the exact comparison atomically at admission.
      const thread = yield* resolveThread(input.threadId);
      const currentSession = thread?.session ?? null;

      if (
        activeProviderSession?.status === "running" &&
        activeProviderSession.activeTurnId !== undefined &&
        activeProviderSession.activeTurnId !== input.turnId
      ) {
        // Provider state is fresher than the projection during reconnect and
        // late-ACK races. Never let an older send/steer acknowledgement
        // overwrite a different turn the provider already owns, even when the
        // projection has not caught up to that newer runtime turn yet.
        yield* Effect.logWarning(
          "provider command reactor skipped stale sendTurn marker behind provider state",
          {
            threadId: input.threadId,
            providerActiveTurnId: activeProviderSession.activeTurnId,
            sendTurnActiveTurnId: input.turnId,
          },
        );
        return;
      }

      // Keep the aggregate root projected as running until native admission
      // succeeds: publishing ready while children still run would let another
      // queued message overtake this one. Only this exact recovery ACK, backed
      // by a fresh same-instance native inventory, may replace that old root.
      // A missing inventory or any different projected/provider turn retains
      // the ordinary late-ACK fence below.
      const replacesCompletedAggregateRoot =
        input.supersededCompletedRootTurnId !== undefined &&
        input.steerIntent !== undefined &&
        currentSession?.providerName === "codex" &&
        currentSession.status === "running" &&
        currentSession.activeTurnId === input.supersededCompletedRootTurnId &&
        activeProviderSession?.provider === "codex" &&
        activeProviderSession.status === "running" &&
        activeProviderSession.activeTurnId === input.turnId &&
        activeProviderSession.providerInstanceId !== undefined &&
        activeProviderSession.providerInstanceId === currentSession.providerInstanceId;

      if (input.supersededCompletedRootTurnId !== undefined && !replacesCompletedAggregateRoot) {
        // This guarded ACK is not a generic permission to restore running
        // state. If native events already installed its root, no marker is
        // needed; if Stop/newer work won, preserve that state and still record
        // the external delivery receipt so recovery cannot resend the input.
        return;
      }

      const geminiAlreadySettled =
        activeProviderSession?.provider === "gemini" &&
        (activeProviderSession.status !== "running" ||
          activeProviderSession.activeTurnId !== input.turnId);
      const latestTurnAlreadyTerminal =
        thread?.latestTurn?.turnId === input.turnId &&
        thread.latestTurn.state !== "running" &&
        !replacesCompletedAggregateRoot;

      if (geminiAlreadySettled || latestTurnAlreadyTerminal) {
        const settledProviderName = activeProviderSession?.provider ?? currentSession?.providerName;
        const settledProviderInstanceId =
          activeProviderSession?.providerInstanceId ?? currentSession?.providerInstanceId;
        if (
          settledProviderName !== undefined &&
          settledProviderName !== null &&
          settledProviderInstanceId !== undefined &&
          (currentSession?.providerName == null || currentSession.providerInstanceId === undefined)
        ) {
          const settledStatus =
            currentSession?.status === "error" ||
            currentSession?.status === "interrupted" ||
            currentSession?.status === "stopped"
              ? currentSession.status
              : "ready";
          const settledAt =
            currentSession?.updatedAt ??
            thread?.latestTurn?.completedAt ??
            input.createdAt ??
            DateTime.formatIso(yield* DateTime.now);
          yield* setThreadSession({
            threadId: input.threadId,
            session: {
              threadId: input.threadId,
              status: settledStatus,
              providerName: settledProviderName,
              providerInstanceId: settledProviderInstanceId,
              runtimeMode:
                activeProviderSession?.runtimeMode ??
                currentSession?.runtimeMode ??
                thread?.runtimeMode ??
                DEFAULT_RUNTIME_MODE,
              activeTurnId: null,
              lastError: currentSession?.lastError ?? null,
              updatedAt: settledAt,
            },
            createdAt: settledAt,
          });
        }
        yield* Effect.logWarning(
          geminiAlreadySettled
            ? "provider command reactor skipped stale Gemini sendTurn marker behind settled provider state"
            : "provider command reactor skipped stale sendTurn marker for already terminal turn",
          {
            threadId: input.threadId,
            turnId: input.turnId,
            ...(geminiAlreadySettled
              ? {
                  providerStatus: activeProviderSession.status,
                  providerActiveTurnId: activeProviderSession.activeTurnId ?? null,
                }
              : { latestTurnState: thread?.latestTurn?.state ?? null }),
          },
        );
        return;
      }

      if (
        currentSession?.status === "running" &&
        currentSession.activeTurnId !== null &&
        currentSession.activeTurnId !== input.turnId &&
        !replacesCompletedAggregateRoot
      ) {
        yield* Effect.logWarning("provider command reactor skipped stale sendTurn running marker", {
          threadId: input.threadId,
          currentActiveTurnId: currentSession.activeTurnId,
          sendTurnActiveTurnId: input.turnId,
        });
        return;
      }

      const providerName = activeProviderSession?.provider ?? currentSession?.providerName;
      if (providerName === undefined) {
        yield* Effect.logWarning(
          "provider command reactor could not mark sendTurn result running",
          {
            threadId: input.threadId,
            turnId: input.turnId,
            reason: "missing-provider-session",
          },
        );
        return;
      }

      const providerInstanceId =
        activeProviderSession?.providerInstanceId ?? currentSession?.providerInstanceId;
      if (
        !replacesCompletedAggregateRoot &&
        input.pendingMessageId === undefined &&
        currentSession?.status === "running" &&
        currentSession.activeTurnId === input.turnId &&
        currentSession.providerName === providerName &&
        currentSession.providerInstanceId === providerInstanceId
      ) {
        return;
      }
      const runtimeMode =
        activeProviderSession?.runtimeMode ??
        currentSession?.runtimeMode ??
        thread?.runtimeMode ??
        DEFAULT_RUNTIME_MODE;
      // `sendTurn` returns an ACK from the provider boundary. For Codex this
      // can be a provisional turn id, while the later runtime notification is
      // the authoritative provider-owned turn. Retain the original intent time
      // as metadata, not a universal provider ordering clock. Exact turn guards
      // and serialized replacement admission, rather than timestamp ordering,
      // prevent this recovery ACK from overwriting Stop or newer work.
      const updatedAt = input.createdAt ?? DateTime.formatIso(yield* DateTime.now);

      const codexRootReplacement =
        replacesCompletedAggregateRoot &&
        input.supersededCompletedRootTurnId !== undefined &&
        input.steerIntent !== undefined &&
        providerInstanceId !== undefined
          ? {
              expectedTurnId: input.supersededCompletedRootTurnId,
              providerInstanceId,
              messageId: input.steerIntent.messageId,
              intentSequence: input.steerIntent.intentSequence,
            }
          : undefined;
      const commitSession = setThreadSession({
        threadId: input.threadId,
        session: {
          threadId: input.threadId,
          status: "running",
          providerName,
          ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
          runtimeMode,
          activeTurnId: input.turnId,
          lastError: null,
          updatedAt,
        },
        createdAt: updatedAt,
        ...(input.expectedTurnStartIntentSequence !== undefined
          ? { expectedTurnStartIntentSequence: input.expectedTurnStartIntentSequence }
          : {}),
        ...(codexRootReplacement !== undefined ? { codexRootReplacement } : {}),
        ...(input.pendingMessageId !== undefined
          ? { pendingMessageId: input.pendingMessageId }
          : {}),
      });
      yield* codexRootReplacement === undefined
        ? commitSession.pipe(
            Effect.catchIf(isSupersededSessionLifecycle, () =>
              Effect.logInfo("provider command reactor preserved newer state after sendTurn ACK", {
                threadId: input.threadId,
                turnId: input.turnId,
                outcome: "superseded-send-turn-marker",
              }),
            ),
          )
        : commitSession.pipe(
            Effect.catchTag("OrchestrationCommandInvariantError", () =>
              // Admission rechecks the original durable steer intent and the
              // exact projected root after all earlier commands. A rejected
              // marker is safe; a native ACK must still settle its receipt.
              Effect.logInfo("provider command reactor preserved newer state after root ACK", {
                threadId: input.threadId,
                outcome: "superseded-root-marker",
              }),
            ),
          );
    },
  );

  /**
   * ProviderService may reconcile an apparently idle send through an active
   * Codex steer when provider state is fresher than the projection. Preserve
   * the returned opaque correlation before marking the turn running so that
   * this race has the same durable acceptance evidence as an explicit steer.
   */
  const reconcileAcceptedSendTurnResult = Effect.fn("reconcileAcceptedSendTurnResult")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly intentSequence: number;
      readonly turn: ProviderTurnStartResult;
      readonly intentCreatedAt: string;
      readonly supersededCompletedRootTurnId?: TurnId;
      readonly expectedTurnStartIntentSequence?: number;
      readonly pendingMessageId?: MessageId;
    }) {
      if (input.turn.clientCorrelationId !== undefined) {
        const acceptedAt = DateTime.formatIso(yield* DateTime.now);
        const acceptance = yield* recordAcceptedCodexSteer({
          threadId: input.threadId,
          turnId: input.turn.turnId,
          messageId: input.messageId,
          intentSequence: input.intentSequence,
          clientCorrelationId: input.turn.clientCorrelationId,
          intentCreatedAt: input.intentCreatedAt,
          acceptedAt,
        });
        if (!acceptance.mayMarkAcceptedTurnRunning) {
          return false;
        }
      }
      yield* markThreadRunningFromSendTurnResult({
        threadId: input.threadId,
        turnId: input.turn.turnId,
        createdAt: input.intentCreatedAt,
        ...(input.expectedTurnStartIntentSequence !== undefined
          ? { expectedTurnStartIntentSequence: input.expectedTurnStartIntentSequence }
          : {}),
        ...(input.pendingMessageId !== undefined
          ? { pendingMessageId: input.pendingMessageId }
          : {}),
        ...(input.supersededCompletedRootTurnId !== undefined
          ? {
              supersededCompletedRootTurnId: input.supersededCompletedRootTurnId,
              steerIntent: { messageId: input.messageId, intentSequence: input.intentSequence },
            }
          : {}),
      });
      return true;
    },
  );

  const recoverPostTerminalStaleSteerMessagesOnStartup = Effect.fn(
    "recoverPostTerminalStaleSteerMessagesOnStartup",
  )(function* () {
    // Match Codex CLI/TUI stale-steer recovery without bootstrapping every
    // historical message and work-log row. A terminal Codex thread is not by
    // itself a recovery candidate: mature workspaces can have dozens of those,
    // including multi-gigabyte transcripts. The shell snapshot first proves a
    // newest user message exists after the latest terminal turn; only those
    // exact thread ids may cross the bounded thread-detail boundary below.
    const shellSnapshot = yield* projectionSnapshotQuery.getShellSnapshot();
    const terminalStates = new Set(["completed", "error", "interrupted"]);
    const activeCodexThreads = shellSnapshot.threads.filter(
      (thread) => thread.session?.providerName === "codex",
    );
    const activeCodexThreadIds = activeCodexThreads.map((thread) => thread.id);
    // The shell projection already maintains the timestamp of the newest user
    // message. Use that O(thread-count) fact to admit the legacy repair path;
    // the bounded detail read below remains the exact validator. This avoids a
    // synchronous SQLite history scan for every mature Codex thread at boot.
    const legacyCandidateThreadIds = activeCodexThreads.flatMap((thread) => {
      const latestTurn = thread.latestTurn;
      return latestTurn !== null &&
        latestTurn.completedAt !== null &&
        terminalStates.has(latestTurn.state) &&
        thread.latestUserMessageAt !== null &&
        thread.latestUserMessageAt > latestTurn.completedAt
        ? [thread.id]
        : [];
    });
    const staleSteerCandidates = yield* projectionSnapshotQuery.getPostTerminalStaleSteerCandidates(
      activeCodexThreadIds,
      legacyCandidateThreadIds,
    );
    const staleSteerCandidateThreadIds = new Set(
      staleSteerCandidates.map((candidate) => candidate.threadId),
    );
    if (staleSteerCandidateThreadIds.size === 0) {
      return;
    }
    const recoveredAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
    let recoveredCount = 0;

    const candidateThreads = shellSnapshot.threads.filter(
      (thread) =>
        staleSteerCandidateThreadIds.has(thread.id) && thread.session?.providerName === "codex",
    );

    yield* Effect.forEach(
      candidateThreads,
      (threadShell) =>
        Effect.gen(function* () {
          const recoveryLiveness = yield* resolveCodexSteerRecoveryLiveness(threadShell.id);
          if (recoveryLiveness._tag === "unknown") {
            return;
          }
          const providerActiveTurnId =
            recoveryLiveness._tag === "active" ? recoveryLiveness.activeTurnId : null;
          const acceptedCandidates = staleSteerCandidates.flatMap((candidate) =>
            candidate._tag === "accepted" && candidate.threadId === threadShell.id
              ? [candidate]
              : [],
          );
          const projectionEvidence = (yield* Effect.forEach(
            acceptedCandidates,
            (candidate) =>
              projectionSnapshotQuery.getCodexSteerAcceptanceEvidence({
                exactAcceptedBarrier: candidate,
              }),
            // Compact pending acceptances are normally zero or one per
            // thread. Keep the exact primary-key reads serialized so a
            // manually corrupted ledger cannot amplify SQLite contention.
            { concurrency: 1 },
          )).flat();
          if (projectionEvidence.length > 0) {
            const trustedAcceptedSteerRecoveryCommands = buildTerminalCodexSteerRecoveryCommands({
              evidence: projectionEvidence.map(codexSteerAcceptanceEvidenceFromProjection),
              providerActiveTurnId,
              createdAt: recoveredAt,
            });
            yield* Effect.forEach(
              trustedAcceptedSteerRecoveryCommands,
              dispatchStartupRecoveryCommand,
              { concurrency: 1, discard: true },
            );
            recoveredCount += trustedAcceptedSteerRecoveryCommands.filter(
              (command) => command.type === "thread.turn.steer",
            ).length;
            return;
          }

          if (
            !staleSteerCandidates.some(
              (candidate) => candidate._tag === "legacy" && candidate.threadId === threadShell.id,
            )
          ) {
            return;
          }

          // Legacy pre-acceptance repair remains bounded to the latest
          // terminal turn and never runs while provider-owned work is live.
          if (providerActiveTurnId !== null) {
            return;
          }
          const thread = yield* projectionSnapshotQuery
            .getThreadDetailById(threadShell.id)
            .pipe(Effect.map(Option.getOrUndefined));
          if (thread === undefined) {
            return;
          }

          const latestTurn = thread.latestTurn;
          if (
            latestTurn === null ||
            latestTurn.completedAt === null ||
            !terminalStates.has(latestTurn.state) ||
            thread.session?.providerName !== "codex"
          ) {
            return;
          }

          const staleSteerMessage = thread.messages
            .filter(
              (message) =>
                message.role === "user" &&
                message.turnId === latestTurn.turnId &&
                message.createdAt > latestTurn.completedAt!,
            )
            .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
          if (staleSteerMessage === undefined) {
            return;
          }

          const hasStaleSteerRecoveryDiagnostic = thread.activities.some(
            (activity) =>
              activity.kind === "runtime.warning" &&
              activity.summary === "Steer submitted as next turn" &&
              readRecord(activity.payload)?.messageId === staleSteerMessage.id,
          );
          if (!hasStaleSteerRecoveryDiagnostic) {
            return;
          }

          const recoveryKey = [
            "startup-post-terminal-stale-steer",
            thread.id,
            staleSteerMessage.id,
            latestTurn.turnId,
          ].join(":");
          if (yield* hasHandledStaleSteerRecoveryRecently(recoveryKey)) {
            return;
          }

          yield* appendProviderDiagnosticActivity({
            threadId: thread.id,
            kind: "runtime.warning",
            summary: "Stranded steer recovered as next turn",
            detail:
              "Cafe Code found a user steer that was recorded after the previous provider turn had already become terminal. It is submitting that message as the next turn on startup, matching upstream Codex CLI/TUI stale-active-turn recovery.",
            turnId: latestTurn.turnId,
            createdAt: recoveredAt,
            payload: {
              method: "startup/reconcile-stale-steer",
              recovery: "turn-start-after-post-terminal-steer",
              messageId: staleSteerMessage.id,
              staleTurnId: latestTurn.turnId,
              previousTurnState: latestTurn.state,
              previousTurnCompletedAt: latestTurn.completedAt,
            },
          });

          yield* setThreadSession({
            threadId: thread.id,
            session: {
              threadId: thread.id,
              status: "ready",
              providerName: thread.session?.providerName ?? null,
              ...(thread.session?.providerInstanceId !== undefined
                ? { providerInstanceId: thread.session.providerInstanceId }
                : {}),
              runtimeMode: thread.session?.runtimeMode ?? thread.runtimeMode,
              activeTurnId: null,
              lastError: null,
              updatedAt: recoveredAt,
            },
            createdAt: recoveredAt,
          });

          yield* dispatchStartupRecoveryCommand({
            type: "thread.turn.start",
            commandId: CommandId.make(
              [
                "server:startup-post-terminal-stale-steer",
                thread.id,
                staleSteerMessage.id,
                latestTurn.turnId,
              ].join(":"),
            ),
            threadId: thread.id,
            message: {
              messageId: staleSteerMessage.id,
              role: "user",
              text: staleSteerMessage.text,
              attachments: staleSteerMessage.attachments ?? [],
            },
            modelSelection: thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            createdAt: recoveredAt,
          });
          recoveredCount += 1;
        }).pipe(
          Effect.catchCause((cause) =>
            appendProviderFailureActivity({
              threadId: threadShell.id,
              kind: "provider.turn.start.failed",
              summary: "Provider turn start failed",
              detail: `Automatic post-terminal steer recovery failed: ${Cause.pretty(cause)}`,
              turnId: threadShell.latestTurn?.turnId ?? null,
              createdAt: recoveredAt,
            }),
          ),
        ),
      { concurrency: 1 },
    );

    if (recoveredCount > 0) {
      yield* Effect.logWarning("provider command reactor recovered post-terminal stale steers", {
        threadCount: recoveredCount,
      });
    }
  });

  const maybeGenerateThreadTitleForFirstTurn = Effect.fn("maybeGenerateThreadTitleForFirstTurn")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly messageText: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly titleSeed?: string;
    }) {
      const attachments = input.attachments ?? [];
      yield* Effect.gen(function* () {
        const { textGenerationModelSelection: modelSelection } =
          yield* serverSettingsService.getSettings;
        const generated = yield* textGeneration.generateThreadTitle({
          cwd: input.cwd,
          message: input.messageText,
          ...(attachments.length > 0 ? { attachments } : {}),
          modelSelection,
        });

        const thread = yield* resolveThread(input.threadId);
        if (!thread) return;
        if (!canReplaceThreadTitle(thread.title, input.titleSeed)) {
          return;
        }

        yield* orchestrationEngine.dispatch({
          type: "thread.meta.update",
          commandId: serverCommandId("thread-title-rename"),
          threadId: input.threadId,
          title: generated.title,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider command reactor failed to generate or rename thread title", {
            threadId: input.threadId,
            cwd: input.cwd,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    },
  );

  const processTurnStartRequested = Effect.fn("processTurnStartRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>,
  ) {
    // Retain older review intents for history and existing owner reconciliation.
    // Their description was never an ordinary prompt authorized for delivery.
    if (event.payload.codexReview !== undefined) return;
    if (event.payload.scheduledFollowUp !== undefined) {
      yield* processScheduledFollowUpStart(event);
      return;
    }
    if (event.payload.runtimeRecovery !== undefined) {
      yield* processRuntimeRecoveryStart(event, 0);
      return;
    }
    const key = turnStartKeyForEvent(event);
    if (yield* hasHandledTurnStartRecently(key)) {
      return;
    }

    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) {
      return;
    }
    // Everything below prepares or schedules this exact durable intent. The
    // send/steer effects own their existing acknowledgement handling; this
    // outer boundary catches preparation errors that previously escaped to a
    // logger and left the projected Starting state permanently unsettled.
    yield* Effect.gen(function* () {
      const project = yield* resolveProject(thread.projectId);

      const message = thread.messages.find((entry) => entry.id === event.payload.messageId);
      if (!message || message.role !== "user") {
        yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.turn.start.failed",
          summary: "Provider turn start failed",
          detail: `User message '${event.payload.messageId}' was not found for turn start request.`,
          turnId: null,
          createdAt: event.payload.createdAt,
        });
        return;
      }

      const isFirstUserMessageTurn =
        thread.messages.filter((entry) => entry.role === "user").length === 1;
      if (
        isFirstUserMessageTurn &&
        !isAstreaSelection(sql, thread.modelSelection.instanceId) &&
        !(yield* readAstreaOwner(sql, thread.id).pipe(Effect.orElseSucceed(() => true)))
      ) {
        // Title labels are optional presentation. Even resolving their
        // working directory belongs inside the best-effort fiber; it must never
        // block the required session preparation or prevent its failure report.
        yield* Effect.gen(function* () {
          if (!canReplaceThreadTitle(thread.title, event.payload.titleSeed)) return;
          const generationCwd =
            thread.projectId === null
              ? yield* resolveStandaloneTurnWorkspace(thread.id)
              : (resolveThreadWorkspaceCwd({
                  thread,
                  projects: project ? [project] : [],
                }) ?? process.cwd());
          yield* maybeGenerateThreadTitleForFirstTurn({
            threadId: event.payload.threadId,
            cwd: generationCwd,
            messageText: message.text,
            ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
            ...(event.payload.titleSeed !== undefined
              ? { titleSeed: event.payload.titleSeed }
              : {}),
          }).pipe(Effect.forkScoped);
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logWarning(
                  "provider command reactor could not prepare first-turn metadata",
                  {
                    threadId: event.payload.threadId,
                  },
                ),
          ),
          Effect.forkScoped,
        );
      }

      const handleTurnStartFailure = (cause: Cause.Cause<unknown>) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        // Unexpected local/persistence defects are not provider-authored
        // diagnostics and can embed private paths or prompt material. Keep
        // the existing sanitized typed-provider errors, but never serialize
        // an arbitrary defect into the persisted work log or session banner.
        const requestError = findProviderAdapterRequestError(cause);
        const processError = findProviderAdapterProcessError(cause);
        const validationError = findProviderAdapterValidationError(cause);
        const startupFailureCategory = readProviderStartupFailureCategory(
          processError?.startupFailureCategory ??
            requestError?.startupFailureCategory ??
            validationError?.startupFailureCategory,
        );
        const drainingValidationDetail = formatDrainingStartProviderValidationDetail(cause);
        const detail =
          startupFailureCategory !== undefined
            ? providerStartupFailureDetail(startupFailureCategory)
            : requestError || processError || validationError
              ? formatFailureDetail(cause)
              : (drainingValidationDetail ??
                "Cafe Code could not start this turn. Check the provider connection before trying again.");
        return setThreadSessionErrorOnTurnStartFailure({
          threadId: event.payload.threadId,
          detail,
          intentSequence: event.sequence,
        }).pipe(
          Effect.flatMap((shouldReport) =>
            shouldReport
              ? appendProviderFailureActivity({
                  threadId: event.payload.threadId,
                  kind: "provider.turn.start.failed",
                  summary: "Provider turn start failed",
                  detail,
                  ...(startupFailureCategory !== undefined ? { startupFailureCategory } : {}),
                  messageId: event.payload.messageId,
                  intentSequence: event.sequence,
                  turnId: null,
                  createdAt: event.payload.createdAt,
                }).pipe(Effect.asVoid)
              : Effect.void,
          ),
          Effect.asVoid,
        );
      };

      const recoverTurnStartFailure = (cause: Cause.Cause<unknown>) =>
        handleTurnStartFailure(cause).pipe(
          Effect.catchCause((recoveryCause) =>
            Effect.logWarning("provider command reactor failed to recover turn start failure", {
              eventType: event.type,
              threadId: event.payload.threadId,
              cause: Cause.pretty(recoveryCause),
              originalCause: Cause.pretty(cause),
            }),
          ),
        );

      const terminalSteerRecovery = event.payload.terminalSteerRecovery;
      let terminalRecoveryValidation =
        terminalSteerRecovery !== undefined
          ? yield* revalidateTerminalCodexSteerRecovery({
              threadId: event.payload.threadId,
              staleTurnId: terminalSteerRecovery.staleTurnId,
              messageId: event.payload.messageId,
              intentSequence: terminalSteerRecovery.intentSequence,
              createdAt: event.payload.createdAt,
            })
          : undefined;
      if (
        terminalSteerRecovery !== undefined &&
        terminalRecoveryValidation?.shouldDeliver !== true
      ) {
        return;
      }

      let runtimeActiveSession: ProviderSession | undefined;
      if (terminalSteerRecovery === undefined) {
        runtimeActiveSession = yield* getProviderSessionForThread(event.payload.threadId);
      } else {
        const freshLiveness = yield* resolveCodexSteerRecoveryLiveness(event.payload.threadId);
        if (freshLiveness._tag === "unknown") {
          return;
        }
        if (freshLiveness._tag === "active") {
          // This command was authorized only to continue after one exact
          // terminal turn. Any live owner observed immediately before
          // `sendTurn` is a transaction boundary, not a recovery target.
          yield* queueGuardedTerminalSteerRecovery({
            threadId: event.payload.threadId,
            staleTurnId: terminalSteerRecovery.staleTurnId,
            messageId: event.payload.messageId,
            intentSequence: event.sequence,
            createdAt: event.payload.createdAt,
          });
          return;
        }
        runtimeActiveSession = freshLiveness.localSession;
      }
      const desiredModelSelection = event.payload.modelSelection ?? thread.modelSelection;
      const previousProviderInstanceId =
        runtimeActiveSession?.providerInstanceId ?? thread.session?.providerInstanceId;
      const providerSwitch =
        previousProviderInstanceId !== undefined &&
        previousProviderInstanceId !== desiredModelSelection.instanceId
          ? yield* Effect.gen(function* () {
              const [previousInfo, desiredInfo] = yield* Effect.all([
                providerService.getInstanceInfo(previousProviderInstanceId).pipe(Effect.option),
                providerService
                  .getInstanceInfo(desiredModelSelection.instanceId)
                  .pipe(Effect.option),
              ]);
              const previousProvider = Option.isSome(previousInfo)
                ? previousInfo.value.driverKind
                : (runtimeActiveSession?.provider ?? thread.session?.providerName ?? undefined);
              const desiredProvider = Option.isSome(desiredInfo)
                ? desiredInfo.value.driverKind
                : String(desiredModelSelection.instanceId);
              const previousLabel =
                Option.isSome(previousInfo) && previousInfo.value.displayName
                  ? previousInfo.value.displayName
                  : providerDriverDisplayName(previousProvider);
              const desiredLabel =
                Option.isSome(desiredInfo) && desiredInfo.value.displayName
                  ? desiredInfo.value.displayName
                  : providerDriverDisplayName(desiredProvider);
              const modelSuffix = desiredModelSelection.model
                ? ` · ${desiredModelSelection.model}`
                : "";
              return {
                summary:
                  previousLabel === desiredLabel
                    ? `Switched ${desiredLabel} provider${modelSuffix}`
                    : `Switched from ${previousLabel} to ${desiredLabel}${modelSuffix}`,
                detail: `Cafe Code started this turn with ${desiredLabel}${
                  desiredModelSelection.model ? ` using ${desiredModelSelection.model}` : ""
                }.`,
                payload: {
                  // Display provenance only: the renderer can translate our
                  // fixed wrapper without parsing custom account names out of
                  // the canonical summary. Driver/account/model ownership
                  // below remains the sole operational metadata; older rows
                  // without these optional names stay opaque and unchanged.
                  fromDisplayName: previousLabel,
                  toDisplayName: desiredLabel,
                  fromProvider: previousProvider,
                  fromProviderInstanceId: previousProviderInstanceId,
                  ...(runtimeActiveSession?.model !== undefined
                    ? { fromModel: runtimeActiveSession.model }
                    : {}),
                  toProvider: desiredProvider,
                  toProviderInstanceId: desiredModelSelection.instanceId,
                  ...(desiredModelSelection.model !== undefined
                    ? { toModel: desiredModelSelection.model }
                    : {}),
                },
              };
            })
          : null;
      const appendProviderSwitchActivity = (turnId: TurnId) =>
        providerSwitch === null
          ? Effect.void
          : Effect.gen(function* () {
              const switchedAt = DateTime.formatIso(yield* DateTime.now);
              yield* appendProviderDiagnosticActivity({
                threadId: event.payload.threadId,
                kind: "provider.switched",
                summary: providerSwitch.summary,
                detail: providerSwitch.detail,
                turnId,
                createdAt: switchedAt,
                payload: providerSwitch.payload,
              });
            }).pipe(
              // The provider turn is already accepted at this point. A work-log
              // write failure must not turn that successful send into a second
              // provider submission or a false turn-start error.
              Effect.catchCause((cause) =>
                Effect.logWarning("provider switch activity append failed", {
                  threadId: event.payload.threadId,
                  fromProviderInstanceId: previousProviderInstanceId,
                  toProviderInstanceId: desiredModelSelection.instanceId,
                  cause: Cause.pretty(cause),
                }),
              ),
            );
      if (
        event.payload.queuedFollowUp === undefined &&
        runtimeActiveSession?.status === "running" &&
        runtimeActiveSession.activeTurnId !== undefined &&
        runtimeActiveSession.providerInstanceId === desiredModelSelection.instanceId
      ) {
        const activeTurnId = runtimeActiveSession.activeTurnId;
        const normalizedInput = toNonEmptyProviderInput(message.text);
        const normalizedAttachments = message.attachments ?? [];

        if (!normalizedInput && normalizedAttachments.length === 0) {
          yield* appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.turn.start.failed",
            summary: "Provider turn start failed",
            detail: "Either input text or at least one attachment is required.",
            turnId: activeTurnId,
            createdAt: event.payload.createdAt,
          });
          return;
        }

        if (runtimeActiveSession.providerInstanceId === undefined) {
          yield* appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.turn.start.failed",
            summary: "Provider turn start failed",
            detail: `Active provider session '${runtimeActiveSession.threadId}' is missing a provider instance id.`,
            turnId: activeTurnId,
            createdAt: event.payload.createdAt,
          });
          return;
        }

        const capabilities = yield* providerService
          .getCapabilities(runtimeActiveSession.providerInstanceId)
          .pipe(
            Effect.map(Option.some),
            Effect.catchCause((cause) =>
              handleTurnStartFailure(cause).pipe(Effect.as(Option.none())),
            ),
          );
        if (Option.isNone(capabilities)) {
          return;
        }

        if (
          capabilities.value.liveSteer !== "supported" ||
          runtimeActiveSession.runtimeMode !== thread.runtimeMode ||
          runtimeActiveSession.interactionMode === "auto" ||
          runtimeActiveSession.interactionMode === "plan" ||
          (runtimeActiveSession.provider === "muse" &&
            (!Equal.equals(runtimeActiveSession.modelSelection, desiredModelSelection) ||
              runtimeActiveSession.interactionMode !== "default")) ||
          (runtimeActiveSession.provider === "gemini" &&
            ((runtimeActiveSession.interactionMode ?? "default") !==
              nativeChatInteractionMode(runtimeActiveSession.provider) ||
              runtimeActiveSession.model !== desiredModelSelection.model))
        ) {
          yield* appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.turn.steer.failed",
            summary: "Provider steer queued",
            detail: retryableFollowUpDetail(),
            turnId: activeTurnId,
            createdAt: event.payload.createdAt,
            messageId: event.payload.messageId,
            intentSequence: event.sequence,
            retryableFollowUp: true,
            retryAfter: "active-turn",
          });
          return;
        }

        const recoverNoActiveTurnSteerAsStart = (cause: Cause.Cause<unknown>) =>
          Effect.gen(function* () {
            const observedAt = DateTime.formatIso(yield* DateTime.now);

            yield* appendProviderDiagnosticActivity({
              threadId: event.payload.threadId,
              kind: "runtime.warning",
              summary: "Active steer retried as next turn",
              detail:
                "Codex reported that the runtime active turn had already ended. Cafe Code cleared the active-turn pointer and submitted this message as the next turn, matching upstream Codex CLI/TUI active-turn race handling.",
              turnId: activeTurnId,
              createdAt: observedAt,
              payload: {
                provider: runtimeActiveSession.provider,
                method: "turn/steer",
                recovery: "turn-start-after-no-active-turn",
                messageId: event.payload.messageId,
                staleTurnId: activeTurnId,
              },
            });

            yield* setThreadSession({
              threadId: event.payload.threadId,
              session: {
                threadId: event.payload.threadId,
                status: "ready",
                providerName: runtimeActiveSession.provider,
                providerInstanceId: runtimeActiveSession.providerInstanceId,
                ...(runtimeActiveSession.subagentRuntimeId !== undefined
                  ? { subagentRuntimeId: runtimeActiveSession.subagentRuntimeId }
                  : {}),
                runtimeMode: runtimeActiveSession.runtimeMode ?? thread.runtimeMode,
                activeTurnId: null,
                lastError: null,
                updatedAt: observedAt,
              },
              createdAt: observedAt,
            });

            const sendTurnRequest = yield* buildSendTurnRequestForThread({
              ...(event.payload.axiomCommand !== undefined
                ? { axiomCommand: event.payload.axiomCommand }
                : {}),
              ...(event.payload.axiomWebEnabled !== undefined
                ? { axiomWebEnabled: event.payload.axiomWebEnabled }
                : {}),
              ...(event.payload.axiomMcpRevision !== undefined
                ? { axiomMcpRevision: event.payload.axiomMcpRevision }
                : {}),
              threadId: event.payload.threadId,
              messageId: event.payload.messageId,
              intentSequence: event.sequence,
              messageText: message.text,
              ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
              ...(event.payload.modelSelection !== undefined
                ? { modelSelection: event.payload.modelSelection }
                : {}),
              createdAt: observedAt,
              ...(project !== undefined ? { project } : {}),
            });

            yield* sendPreparedProviderTurn(sendTurnRequest).pipe(
              Effect.tap((turn) =>
                Effect.gen(function* () {
                  yield* reconcileAcceptedSendTurnResult({
                    threadId: event.payload.threadId,
                    messageId: event.payload.messageId,
                    intentSequence: event.sequence,
                    turn,
                    intentCreatedAt: event.payload.createdAt,
                  });
                  yield* recordAcceptedTurnConfiguration(sendTurnRequest, turn);
                }),
              ),
            );
          }).pipe(
            Effect.catchCause((recoveryCause) =>
              Effect.logWarning(
                "provider command reactor failed to recover no-active Codex steer",
                {
                  threadId: event.payload.threadId,
                  cause: Cause.pretty(recoveryCause),
                  originalCause: Cause.pretty(cause),
                },
              ).pipe(Effect.andThen(handleTurnStartFailure(cause))),
            ),
          );

        yield* appendProviderDiagnosticActivity({
          threadId: event.payload.threadId,
          kind: "runtime.warning",
          summary: "Turn start routed to active steer",
          detail:
            "Provider runtime still had an active turn while the projection accepted a new turn start. Cafe Code routed this message through the active turn's steering path instead of starting a second Codex turn, matching upstream Codex CLI/TUI pending-input behavior.",
          turnId: activeTurnId,
          createdAt: event.payload.createdAt,
          payload: {
            provider: runtimeActiveSession.provider,
            providerInstanceId: runtimeActiveSession.providerInstanceId,
            recovery: "turn-start-routed-to-active-steer",
            messageId: event.payload.messageId,
            activeTurnId,
          },
        });

        yield* steerProviderTurn({
          ...(event.payload.axiomCommand !== undefined
            ? { axiomCommand: event.payload.axiomCommand }
            : {}),
          ...(event.payload.axiomWebEnabled !== undefined
            ? { axiomWebEnabled: event.payload.axiomWebEnabled }
            : {}),
          ...(event.payload.axiomMcpRevision !== undefined
            ? { axiomMcpRevision: event.payload.axiomMcpRevision }
            : {}),
          threadId: event.payload.threadId,
          expectedTurnId: activeTurnId,
          messageId: event.payload.messageId,
          intentSequence: event.sequence,
          ...(event.payload.deliveryPriority !== undefined
            ? {
                deliveryPriority: event.payload.deliveryPriority,
                expectedPrioritySession: {
                  providerInstanceId: runtimeActiveSession.providerInstanceId,
                  subagentRuntimeId: runtimeActiveSession.subagentRuntimeId ?? null,
                  activeTurnId,
                },
              }
            : {}),
          ...(normalizedInput ? { input: normalizedInput } : {}),
          ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
        }).pipe(
          Effect.matchCauseEffect({
            onFailure: (cause) => {
              if (isCodexNoActiveTurnToSteerFailure(cause, runtimeActiveSession.provider)) {
                return recoverNoActiveTurnSteerAsStart(cause);
              }
              const codexNonSteerableTurnKind = detectCodexNonSteerableTurnKind(cause);
              const unsupportedLiveSteer = isUnsupportedLiveSteerFailure(cause);
              const rejectedNativeSteer =
                isRejectedGrokInterjectFailure(cause) || isChangedAxiomSteerSettingsFailure(cause);
              const retryableFollowUp =
                codexNonSteerableTurnKind !== undefined ||
                unsupportedLiveSteer ||
                rejectedNativeSteer;
              if (retryableFollowUp) {
                return appendProviderFailureActivity({
                  threadId: event.payload.threadId,
                  kind: "provider.turn.steer.failed",
                  summary: "Provider steer queued",
                  detail:
                    codexNonSteerableTurnKind !== undefined
                      ? codexNonSteerableDetail(codexNonSteerableTurnKind)
                      : retryableFollowUpDetail(),
                  turnId: activeTurnId,
                  createdAt: event.payload.createdAt,
                  messageId: event.payload.messageId,
                  intentSequence: event.sequence,
                  retryableFollowUp: true,
                  ...(event.payload.axiomMcpRevision !== undefined
                    ? {
                        axiomMcpSelection: {
                          instanceId: thread.modelSelection.instanceId,
                          revision: event.payload.axiomMcpRevision,
                        },
                      }
                    : {}),
                  ...(event.payload.axiomCommand !== undefined
                    ? {
                        axiomCommandSelection: {
                          instanceId: thread.modelSelection.instanceId,
                          command: event.payload.axiomCommand,
                        },
                      }
                    : {}),
                  ...(event.payload.axiomWebEnabled !== undefined
                    ? {
                        axiomWebConsent: {
                          instanceId: thread.modelSelection.instanceId,
                          enabled: event.payload.axiomWebEnabled,
                        },
                      }
                    : {}),
                  retryAfter: "active-turn",
                  ...(codexNonSteerableTurnKind !== undefined ? { codexNonSteerableTurnKind } : {}),
                });
              }
              return recoverTurnStartFailure(cause);
            },
            onSuccess: (turn) =>
              Effect.gen(function* () {
                const updatedAt = DateTime.formatIso(yield* DateTime.now);
                const steerAcceptance =
                  runtimeActiveSession.provider === "codex"
                    ? yield* recordAcceptedCodexSteer({
                        threadId: event.payload.threadId,
                        turnId: turn.turnId,
                        messageId: event.payload.messageId,
                        intentSequence: event.sequence,
                        ...(turn.clientCorrelationId !== undefined
                          ? { clientCorrelationId: turn.clientCorrelationId }
                          : {}),
                        intentCreatedAt: event.payload.createdAt,
                        acceptedAt: updatedAt,
                      })
                    : ({ mayMarkAcceptedTurnRunning: true } as const);
                if (steerAcceptance.mayMarkAcceptedTurnRunning) {
                  yield* markThreadRunningFromSendTurnResult({
                    threadId: event.payload.threadId,
                    turnId: turn.turnId,
                    createdAt: event.payload.createdAt,
                  });
                }
                yield* recordSubagentLimitNotApplied({
                  threadId: event.payload.threadId,
                  messageId: event.payload.messageId,
                  intentSequence: event.sequence,
                  requestedLimit: turn.subagentLimitNotApplied,
                });
              }),
          }),
          Effect.forkScoped,
        );
        return;
      }

      const ordinaryDirectStart =
        terminalSteerRecovery === undefined &&
        event.payload.scheduledFollowUp === undefined &&
        event.payload.queuedFollowUp === undefined;
      const sendTurnRequest = yield* buildSendTurnRequestForThread({
        ordinaryDirectStart,
        ...(ordinaryDirectStart &&
        event.payload.explicitModelSelection === true &&
        runtimeActiveSession?.providerInstanceId !== undefined &&
        runtimeActiveSession.providerInstanceId !== event.payload.modelSelection?.instanceId
          ? { explicitSwitchFrom: runtimeActiveSession }
          : {}),
        ...(event.payload.axiomCommand !== undefined
          ? { axiomCommand: event.payload.axiomCommand }
          : {}),
        ...(event.payload.axiomWebEnabled !== undefined
          ? { axiomWebEnabled: event.payload.axiomWebEnabled }
          : {}),
        ...(event.payload.axiomMcpRevision !== undefined
          ? { axiomMcpRevision: event.payload.axiomMcpRevision }
          : {}),
        threadId: event.payload.threadId,
        messageId: event.payload.messageId,
        intentSequence: event.sequence,
        ...(event.payload.deliveryPriority !== undefined
          ? { deliveryPriority: event.payload.deliveryPriority }
          : {}),
        ...(event.payload.scheduledFollowUp !== undefined
          ? { inputOrigin: "scheduled" as const }
          : {}),
        ...(terminalSteerRecovery !== undefined ? { allowActiveTurnSteerFallback: false } : {}),
        // The persisted follow-up queue has its own delivery authority. Only a
        // direct new message can use this existing-session context exception.
        allowCodexContextPolicyContinuation: ordinaryDirectStart,
        messageText: message.text,
        ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
        ...(event.payload.modelSelection !== undefined
          ? { modelSelection: event.payload.modelSelection }
          : {}),
        createdAt: event.payload.createdAt,
        thread,
        ...(project !== undefined ? { project } : {}),
      }).pipe(
        Effect.map(Option.some),
        Effect.catchCause((cause) => handleTurnStartFailure(cause).pipe(Effect.as(Option.none()))),
      );

      if (Option.isNone(sendTurnRequest)) {
        return;
      }

      const recoverActiveCodexStartAsSteer = (
        activeTurnId: TurnId,
        cause: Cause.Cause<unknown>,
      ) => {
        // Claude priority cannot authorize Codex-specific active-turn recovery.
        // Preserve the failed input rather than creating an unbound fallback.
        if (event.payload.deliveryPriority !== undefined) return recoverTurnStartFailure(cause);
        if (event.payload.terminalSteerRecovery !== undefined) {
          return queueGuardedTerminalSteerRecovery({
            threadId: event.payload.threadId,
            staleTurnId: event.payload.terminalSteerRecovery.staleTurnId,
            messageId: event.payload.messageId,
            intentSequence: event.sequence,
            createdAt: event.payload.createdAt,
          }).pipe(Effect.asVoid);
        }
        const normalizedInput = toNonEmptyProviderInput(message.text);
        const normalizedAttachments = message.attachments ?? [];
        if (!normalizedInput && normalizedAttachments.length === 0) {
          return recoverTurnStartFailure(cause);
        }

        return steerProviderTurn(
          {
            ...(event.payload.axiomCommand !== undefined
              ? { axiomCommand: event.payload.axiomCommand }
              : {}),
            ...(event.payload.axiomWebEnabled !== undefined
              ? { axiomWebEnabled: event.payload.axiomWebEnabled }
              : {}),
            ...(event.payload.axiomMcpRevision !== undefined
              ? { axiomMcpRevision: event.payload.axiomMcpRevision }
              : {}),
            threadId: event.payload.threadId,
            ...(sendTurnRequest.value.request.expectedSubagentPolicySession !== undefined
              ? {
                  expectedSubagentPolicySession:
                    sendTurnRequest.value.request.expectedSubagentPolicySession,
                }
              : {}),
            expectedTurnId: activeTurnId,
            messageId: event.payload.messageId,
            intentSequence: event.sequence,
            ...(event.payload.deliveryPriority !== undefined
              ? { deliveryPriority: event.payload.deliveryPriority }
              : {}),
            ...(normalizedInput ? { input: normalizedInput } : {}),
            ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
          },
          sendTurnRequest.value.subagentLimitNotApplied,
        ).pipe(
          Effect.matchCauseEffect({
            onFailure: (steerCause) => {
              if (
                isCodexNoActiveTurnToSteerFailure(
                  steerCause,
                  sendTurnRequest.value.configuration?.provider,
                )
              ) {
                return recoverTurnStartFailure(cause);
              }
              const codexNonSteerableTurnKind = detectCodexNonSteerableTurnKind(steerCause);
              const unsupportedLiveSteer = isUnsupportedLiveSteerFailure(steerCause);
              const rejectedNativeSteer =
                isRejectedGrokInterjectFailure(steerCause) ||
                isChangedAxiomSteerSettingsFailure(steerCause);
              const retryableFollowUp =
                codexNonSteerableTurnKind !== undefined ||
                unsupportedLiveSteer ||
                rejectedNativeSteer;
              if (retryableFollowUp) {
                return appendProviderFailureActivity({
                  threadId: event.payload.threadId,
                  kind: "provider.turn.steer.failed",
                  summary: "Provider steer queued",
                  detail:
                    codexNonSteerableTurnKind !== undefined
                      ? codexNonSteerableDetail(codexNonSteerableTurnKind)
                      : retryableFollowUpDetail(),
                  turnId: activeTurnId,
                  createdAt: event.payload.createdAt,
                  messageId: event.payload.messageId,
                  intentSequence: event.sequence,
                  retryableFollowUp: true,
                  ...(event.payload.axiomMcpRevision !== undefined
                    ? {
                        axiomMcpSelection: {
                          instanceId: thread.modelSelection.instanceId,
                          revision: event.payload.axiomMcpRevision,
                        },
                      }
                    : {}),
                  ...(event.payload.axiomCommand !== undefined
                    ? {
                        axiomCommandSelection: {
                          instanceId: thread.modelSelection.instanceId,
                          command: event.payload.axiomCommand,
                        },
                      }
                    : {}),
                  ...(event.payload.axiomWebEnabled !== undefined
                    ? {
                        axiomWebConsent: {
                          instanceId: thread.modelSelection.instanceId,
                          enabled: event.payload.axiomWebEnabled,
                        },
                      }
                    : {}),
                  retryAfter: "active-turn",
                  ...(codexNonSteerableTurnKind !== undefined ? { codexNonSteerableTurnKind } : {}),
                }).pipe(Effect.asVoid);
              }
              return recoverTurnStartFailure(steerCause);
            },
            onSuccess: (turn) =>
              Effect.gen(function* () {
                const observedAt = DateTime.formatIso(yield* DateTime.now);
                const steerAcceptance = yield* recordAcceptedCodexSteer({
                  threadId: event.payload.threadId,
                  turnId: turn.turnId,
                  messageId: event.payload.messageId,
                  intentSequence: event.sequence,
                  ...(turn.clientCorrelationId !== undefined
                    ? { clientCorrelationId: turn.clientCorrelationId }
                    : {}),
                  intentCreatedAt: event.payload.createdAt,
                  acceptedAt: observedAt,
                });
                if (steerAcceptance.mayMarkAcceptedTurnRunning) {
                  yield* markThreadRunningFromSendTurnResult({
                    threadId: event.payload.threadId,
                    turnId: turn.turnId,
                    createdAt: event.payload.createdAt,
                  });
                }
                yield* recordSubagentLimitNotApplied({
                  threadId: event.payload.threadId,
                  messageId: event.payload.messageId,
                  intentSequence: event.sequence,
                  requestedLimit: turn.subagentLimitNotApplied,
                });

                yield* appendProviderDiagnosticActivity({
                  threadId: event.payload.threadId,
                  kind: "runtime.warning",
                  summary: "Turn start retried as active steer",
                  detail:
                    "Codex rejected a new turn because the provider daemon still had an active turn. Cafe Code retried the same message through the active turn's steering path, matching upstream Codex CLI/TUI pending-input behavior.",
                  turnId: turn.turnId,
                  createdAt: observedAt,
                  payload: {
                    provider: "codex",
                    method: "turn/start",
                    recovery: "turn-start-validation-routed-to-active-steer",
                    messageId: event.payload.messageId,
                    activeTurnId,
                  },
                }).pipe(
                  Effect.catchCause((diagnosticCause) =>
                    Effect.logWarning(
                      "provider command reactor could not append active-steer recovery",
                      {
                        threadId: event.payload.threadId,
                        activeTurnId,
                        cause: Cause.pretty(diagnosticCause),
                      },
                    ),
                  ),
                );
              }),
          }),
        );
      };

      if (terminalSteerRecovery !== undefined) {
        // Session preparation can take long enough for a newer turn to appear.
        // Revalidate at the final provider-I/O boundary, then commit the stable
        // ambiguity marker before the guarded turn/start call.
        terminalRecoveryValidation = yield* revalidateTerminalCodexSteerRecovery({
          threadId: event.payload.threadId,
          staleTurnId: terminalSteerRecovery.staleTurnId,
          messageId: event.payload.messageId,
          intentSequence: terminalSteerRecovery.intentSequence,
          createdAt: event.payload.createdAt,
        });
        if (terminalRecoveryValidation.shouldDeliver !== true) {
          return;
        }
        const finalLiveness = yield* resolveCodexSteerRecoveryLiveness(event.payload.threadId);
        if (finalLiveness._tag === "unknown") {
          return;
        }
        if (finalLiveness._tag === "active") {
          return yield* queueGuardedTerminalSteerRecovery({
            threadId: event.payload.threadId,
            staleTurnId: terminalSteerRecovery.staleTurnId,
            messageId: event.payload.messageId,
            intentSequence: event.sequence,
            createdAt: event.payload.createdAt,
          });
        }
        yield* orchestrationEngine
          .dispatch(
            buildCodexSteerDeliveryAttemptedActivityCommand({
              threadId: event.payload.threadId,
              messageId: event.payload.messageId,
              intentSequence: event.sequence,
              delivery: "next-turn",
              reason: "turn-start-after-terminal-unprocessed-steer",
              staleTurnId: terminalSteerRecovery.staleTurnId,
              createdAt: event.payload.createdAt,
            }),
          )
          .pipe(Effect.retry({ times: 2 }));

        // A Stop or newer-turn intent can commit while SQLite persists the
        // outbox marker. Fence the provider side effect with one final durable
        // re-read; anything observed here is newer than this delivery attempt
        // and therefore wins without risking a silently redirected prompt.
        terminalRecoveryValidation = yield* revalidateTerminalCodexSteerRecovery({
          threadId: event.payload.threadId,
          staleTurnId: terminalSteerRecovery.staleTurnId,
          messageId: event.payload.messageId,
          intentSequence: terminalSteerRecovery.intentSequence,
          createdAt: event.payload.createdAt,
        });
        if (terminalRecoveryValidation.shouldDeliver !== true) {
          return;
        }
        const postAttemptLiveness = yield* resolveCodexSteerRecoveryLiveness(
          event.payload.threadId,
        );
        if (postAttemptLiveness._tag !== "inactive") {
          if (postAttemptLiveness._tag === "active") {
            return yield* queueGuardedTerminalSteerRecovery({
              threadId: event.payload.threadId,
              staleTurnId: terminalSteerRecovery.staleTurnId,
              messageId: event.payload.messageId,
              intentSequence: event.sequence,
              createdAt: event.payload.createdAt,
            });
          }
          return;
        }
      }

      yield* sendPreparedProviderTurn(sendTurnRequest.value).pipe(
        Effect.matchCauseEffect({
          onFailure: (cause) => {
            const activeTurnId = detectCodexActiveTurnRunningStartFailure(cause);
            if (activeTurnId !== undefined && event.payload.queuedFollowUp === undefined) {
              return recoverActiveCodexStartAsSteer(activeTurnId, cause);
            }
            if (terminalSteerRecovery !== undefined) {
              return orchestrationEngine
                .dispatch(
                  buildCodexSteerNextTurnQueuedCommand({
                    threadId: event.payload.threadId,
                    messageId: event.payload.messageId,
                    intentSequence: event.sequence,
                    staleTurnId: terminalSteerRecovery.staleTurnId,
                    reason: "turn-start-after-terminal-unprocessed-steer",
                    createdAt: event.payload.createdAt,
                  }),
                )
                .pipe(Effect.retry({ times: 2 }));
            }
            return recoverTurnStartFailure(cause);
          },
          onSuccess: (turn) =>
            Effect.gen(function* () {
              const deliveredAt = DateTime.formatIso(yield* DateTime.now);
              const mayContinue = yield* reconcileAcceptedSendTurnResult({
                threadId: event.payload.threadId,
                messageId: event.payload.messageId,
                intentSequence: event.sequence,
                turn,
                intentCreatedAt: event.payload.createdAt,
              });
              if (!mayContinue) {
                yield* recordAcceptedTurnConfiguration(sendTurnRequest.value, turn);
                return;
              }
              if (
                terminalRecoveryValidation?.shouldDeliver === true &&
                terminalRecoveryValidation.evidence !== undefined
              ) {
                yield* recordTerminalCodexSteerRecoveryDelivered({
                  evidence: terminalRecoveryValidation.evidence,
                  recoveredTurnId: turn.turnId,
                  createdAt: deliveredAt,
                });
              }
              yield* appendProviderSwitchActivity(turn.turnId);
              yield* recordAcceptedTurnConfiguration(sendTurnRequest.value, turn);
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logError(
                  "provider command reactor could not persist accepted turn bookkeeping",
                  {
                    threadId: event.payload.threadId,
                    turnId: turn.turnId,
                    terminalRecovery: terminalSteerRecovery !== undefined,
                    outcome: Cause.hasInterruptsOnly(cause) ? "interrupted" : "failed",
                  },
                ),
              ),
            ),
        }),
        Effect.forkScoped,
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (Cause.hasInterruptsOnly(cause)) return;
          // An unexpected preparation exception is not safe display text:
          // filesystem and persistence errors can contain private paths/data.
          // Known provider request failures already carry sanitized details.
          const detail = findProviderAdapterRequestError(cause)
            ? formatFailureDetail(cause)
            : "Cafe Code could not prepare this turn. No message was sent to the provider.";
          const current = yield* resolveThread(event.payload.threadId);
          if (!current || current.archivedAt !== null || current.deletedAt !== null) return;
          const session = current.session;
          if (session?.status !== "starting" || session.activeTurnId !== null) return;
          // Inventory failure is not evidence of absence: do not manufacture
          // an idle session over a detached native turn we could not observe.
          const inventory = yield* providerService.listSessions().pipe(Effect.option);
          if (Option.isNone(inventory)) return;
          const live = inventory.value.find(
            (candidate) => candidate.threadId === event.payload.threadId,
          );
          if (live?.activeTurnId !== undefined || live?.status === "running") return;
          // Stop may already be durable while its native side effect is still
          // waiting behind this preparation worker. Check the small indexed
          // control ledger as well as the session CAS; timestamps alone cannot
          // make an older intent authoritative over a later user action.
          const controls = yield* sql<{ readonly sequence: number }>`
            SELECT sequence FROM orchestration_runtime_recovery_controls
            WHERE thread_id = ${event.payload.threadId}
            ORDER BY sequence DESC LIMIT 1
          `;
          if (controls[0]?.sequence !== event.sequence) return;
          const failedAt = DateTime.formatIso(yield* DateTime.now);
          const settled = yield* setThreadSession({
            threadId: event.payload.threadId,
            expectedSessionLifecycle: sessionLifecycleSnapshot(thread.session),
            expectedTurnStartIntentSequence: event.sequence,
            session: { ...session, status: "ready", lastError: detail, updatedAt: failedAt },
            createdAt: failedAt,
          }).pipe(
            Effect.map(() => true),
            Effect.catchIf(isSupersededSessionLifecycle, () => Effect.succeed(false)),
          );
          if (!settled) return;
          yield* appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.turn.start.failed",
            summary: "Provider turn start failed",
            detail,
            messageId: event.payload.messageId,
            intentSequence: event.sequence,
            turnId: null,
            createdAt: failedAt,
          });
        }),
      ),
    );
  });

  const processTurnInterruptRequested = Effect.fn("processTurnInterruptRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-interrupt-requested" }>,
  ) {
    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) {
      return;
    }
    const runtimeSession = yield* getProviderSessionForThread(event.payload.threadId);
    const hasSession =
      (thread.session && thread.session.status !== "stopped") ||
      (runtimeSession !== undefined && runtimeSession.status !== "closed");
    if (!hasSession) {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.interrupt.failed",
        summary: "Provider turn interrupt failed",
        detail: "No active provider session is bound to this thread.",
        turnId: event.payload.turnId ?? null,
        createdAt: event.payload.createdAt,
      });
    }

    // Cafe persists the provider runtime turn id on the thread session once the
    // provider accepts a turn. Keep passing it through the interrupt boundary:
    // upstream Codex requires `turn/interrupt` to name the exact active turn id
    // and rejects session-only interrupts.
    const projectedTurnId = event.payload.turnId ?? thread.session?.activeTurnId ?? undefined;
    const runtimeActiveTurnId =
      runtimeSession?.status === "running" ? runtimeSession.activeTurnId : undefined;
    const activeTurnId = runtimeActiveTurnId ?? projectedTurnId;
    if (
      runtimeActiveTurnId !== undefined &&
      projectedTurnId !== undefined &&
      runtimeActiveTurnId !== projectedTurnId
    ) {
      const observedAt = DateTime.formatIso(yield* DateTime.now);
      yield* appendProviderDiagnosticActivity({
        threadId: event.payload.threadId,
        kind: "runtime.warning",
        summary: "Interrupt retargeted to provider active turn",
        detail:
          "Provider runtime reported a different active turn than the projection. Cafe Code used the provider-runtime turn id for the interrupt so Codex app-server receives the same target the upstream CLI/TUI would interrupt.",
        turnId: runtimeActiveTurnId,
        createdAt: observedAt,
        payload: {
          provider: runtimeSession?.provider,
          projectedTurnId,
          runtimeActiveTurnId,
          requestedAt: event.payload.createdAt,
        },
      });
    }

    const pauseAndSynchronizeProviderGoal = Effect.gen(function* () {
      const instanceId =
        runtimeSession?.providerInstanceId ??
        thread.session?.providerInstanceId ??
        thread.modelSelection.instanceId;
      const capabilities = yield* providerService.getCapabilities(instanceId);
      if (
        capabilities.threadGoals !== "supported" ||
        providerService.getGoal === undefined ||
        providerService.setGoal === undefined
      ) {
        return;
      }

      // Goal-capable providers pause an active goal when the user interrupts.
      // A provider's final accounting notification can race the pause event and
      // leave Cafe's durable projection showing the older active state. Read
      // the authoritative goal after the interrupt, retry the pause once when
      // necessary, and bind the result back to the Cafe thread aggregate.
      const observedGoal = yield* providerService.getGoal({
        threadId: event.payload.threadId,
      });
      const synchronizedGoal =
        observedGoal?.status === "active"
          ? yield* providerService.setGoal({
              threadId: event.payload.threadId,
              status: "paused",
            })
          : observedGoal;
      const synchronizedAt = synchronizedGoal?.updatedAt ?? DateTime.formatIso(yield* DateTime.now);
      yield* orchestrationEngine.dispatch({
        type: "thread.goal.sync",
        commandId: CommandId.make(`provider-goal-interrupt-sync:${crypto.randomUUID()}`),
        threadId: event.payload.threadId,
        goal: synchronizedGoal,
        createdAt: synchronizedAt,
      });
    }).pipe(
      // Goal reconciliation must never turn an already-successful Stop into a
      // failed interrupt. Keep the terminal interruption barrier in force,
      // report only metadata in the work log, and retry from provider state on
      // the next session materialization.
      Effect.timeout("5 seconds"),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const observedAt = DateTime.formatIso(yield* DateTime.now);
          yield* Effect.logWarning("provider goal pause synchronization after interrupt failed", {
            threadId: event.payload.threadId,
            providerInstanceId:
              runtimeSession?.providerInstanceId ?? thread.session?.providerInstanceId ?? null,
            cause: Cause.pretty(cause),
          });
          yield* appendProviderDiagnosticActivity({
            threadId: event.payload.threadId,
            kind: "runtime.warning",
            summary: "Goal pause synchronization deferred",
            detail:
              "Codex accepted the turn interrupt, but Cafe Code could not immediately confirm the provider goal pause. The interrupted lifecycle barrier remains active, and provider goal state will be synchronized again when the session materializes.",
            turnId: activeTurnId ?? null,
            createdAt: observedAt,
            payload: {
              operation: "pause-goal-after-user-interrupt",
              retryOnSessionMaterialization: true,
            },
          });
        }),
      ),
    );

    yield* providerService
      .interruptTurn({
        threadId: event.payload.threadId,
        ...(activeTurnId !== undefined ? { turnId: activeTurnId } : {}),
      })
      .pipe(
        Effect.flatMap(() =>
          Effect.gen(function* () {
            const interruptedAt = DateTime.formatIso(yield* DateTime.now);
            yield* pauseAndSynchronizeProviderGoal;
            yield* appendProviderDiagnosticActivity({
              threadId: event.payload.threadId,
              kind: "provider.turn.interrupt.completed",
              summary: "Provider turn interrupt completed",
              detail:
                "Provider accepted the active turn interrupt. Cafe Code retained any uncommitted input without starting another turn; only an explicit send or interrupt-and-send action may release it.",
              turnId: activeTurnId ?? null,
              createdAt: interruptedAt,
              payload: {
                requestedAt: event.payload.createdAt,
                // Completion can arrive after a newer send. Preserve the
                // durable ordering of the Stop request itself.
                interruptIntentSequence: event.sequence,
              },
            });
          }),
        ),
        Effect.catchCause(() =>
          Effect.gen(function* () {
            const failedAt = DateTime.formatIso(yield* DateTime.now);
            yield* appendProviderFailureActivity({
              threadId: event.payload.threadId,
              kind: "provider.turn.interrupt.failed",
              summary: "Provider turn interrupt failed",
              detail: INTERRUPT_FAILURE_DETAIL,
              turnId: activeTurnId ?? null,
              createdAt: failedAt,
            });
          }),
        ),
      );
  });

  const processTurnSteerRequested = Effect.fn("processTurnSteerRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-steer-requested" }>,
  ) {
    // Timer input must cross the schedule's durable pre-I/O boundary. In
    // particular, it has no manual retry or start-on-missing-turn authority.
    if (event.payload.scheduledFollowUp) {
      yield* processScheduledFollowUpStart(event);
      return;
    }
    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) {
      return;
    }
    const project = yield* resolveProject(thread.projectId);
    const message = thread.messages.find((entry) => entry.id === event.payload.messageId);
    if (!message || message.role !== "user") {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.steer.failed",
        summary: "Provider steer failed",
        detail: `User message '${event.payload.messageId}' was not found for steer request.`,
        turnId: thread.session?.activeTurnId ?? null,
        createdAt: event.payload.createdAt,
        messageId: event.payload.messageId,
        intentSequence: event.sequence,
      });
    }
    const normalizedInput = toNonEmptyProviderInput(message.text);
    const normalizedAttachments = message.attachments ?? [];
    if (!normalizedInput && normalizedAttachments.length === 0) {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.steer.failed",
        summary: "Provider steer failed",
        detail: "Either input text or at least one attachment is required.",
        turnId: thread.session?.activeTurnId ?? null,
        createdAt: event.payload.createdAt,
        messageId: event.payload.messageId,
        intentSequence: event.sequence,
      });
    }

    const expectedTurnId = event.payload.expectedTurnId;
    const isCodexSteerIntent =
      event.payload.terminalSteerRecovery !== undefined ||
      thread.session?.providerName === "codex" ||
      String(thread.modelSelection.instanceId).startsWith("codex");

    /**
     * Re-read the exact event tuple and cancellation barriers immediately
     * before recovery I/O. `undefined` means the message was durably queued;
     * callers must not substitute whatever provider turn is current now.
     */
    const revalidateSteerIntentForProviderIo = Effect.fnUntraced(function* (input?: {
      readonly requireInactiveTurn?: boolean;
    }) {
      const barriers = yield* projectionSnapshotQuery.getCodexSteerIntentRecoveryBarriers({
        sequence: event.sequence,
        threadId: event.payload.threadId,
        messageId: event.payload.messageId,
        expectedTurnId,
      });
      const queue = (reason: Parameters<typeof queueCodexSteerIntentRecovery>[0]["reason"]) =>
        (event.payload.deliveryPriority !== undefined
          ? appendProviderFailureActivity({
              threadId: event.payload.threadId,
              kind: "provider.turn.steer.failed",
              summary: "Explicit-priority message was not delivered",
              detail:
                "The observed Claude session changed. Review the saved message before sending again.",
              turnId: expectedTurnId,
              messageId: event.payload.messageId,
              intentSequence: event.sequence,
              createdAt: event.payload.createdAt,
            })
          : queueCodexSteerIntentRecovery({
              threadId: event.payload.threadId,
              expectedTurnId,
              messageId: event.payload.messageId,
              intentSequence: event.sequence,
              createdAt: event.payload.createdAt,
              reason,
            })
        ).pipe(Effect.as(undefined));

      if (!barriers.intentVerified) {
        return yield* queue("intent-tuple-unverified");
      }
      if (barriers.sessionStopRequested) {
        return yield* queue("session-stop-requested");
      }
      if (barriers.interruptRequested) {
        return yield* queue("turn-interrupt-requested");
      }
      if (barriers.newerTurnRequested) {
        return yield* queue("newer-turn-requested");
      }

      const currentThread = yield* resolveThread(event.payload.threadId);
      if (currentThread === undefined) {
        return yield* queue("intent-tuple-unverified");
      }
      // New priority intents retain the recipient from durable admission.
      // Missing legacy evidence remains readable but cannot authorize replay
      // into whichever account/runtime happens to own this thread now.
      const priorityBinding = event.payload.expectedPrioritySession;
      if (
        event.payload.deliveryPriority !== undefined &&
        (priorityBinding === undefined ||
          expectedTurnId !== priorityBinding.activeTurnId ||
          currentThread.session?.providerName !== "claudeAgent" ||
          currentThread.session.providerInstanceId !== priorityBinding.providerInstanceId ||
          currentThread.session.status !== "running" ||
          currentThread.session.activeTurnId !== priorityBinding.activeTurnId ||
          (currentThread.session.subagentRuntimeId ?? null) !== priorityBinding.subagentRuntimeId)
      ) {
        return yield* queue("intent-tuple-unverified");
      }
      const projectedNewerTurnId = [
        currentThread.session?.activeTurnId ?? null,
        // An unbound user intent may have been admitted while reconnecting
        // had a provisional `starting` session. A historical terminal turn is
        // not its target and must not prevent a proven-inactive next turn.
        // Concrete running work still fences that path, even without a
        // projected session pointer.
        expectedTurnId === null && currentThread.latestTurn?.state !== "running"
          ? null
          : (currentThread.latestTurn?.turnId ?? null),
      ].find((turnId): turnId is TurnId => turnId !== null && turnId !== expectedTurnId);
      if (projectedNewerTurnId !== undefined) {
        return yield* queue("newer-turn-active");
      }

      if (!isCodexSteerIntent) {
        // Other providers retain their existing unbound-intent behavior until
        // they have an equally strong provider-specific liveness boundary.
        if (expectedTurnId === null) return yield* queue("unbound-expected-turn");
        return { currentThread, recoveryLiveness: undefined } as const;
      }
      const recoveryLiveness = yield* resolveCodexSteerRecoveryLiveness(event.payload.threadId);
      if (recoveryLiveness._tag === "unknown") {
        return yield* queue("provider-liveness-unknown");
      }
      if (recoveryLiveness._tag === "active") {
        if (recoveryLiveness.activeTurnId !== expectedTurnId) {
          return yield* queue("newer-turn-active");
        }
        if (input?.requireInactiveTurn === true) {
          const rootCompletion = getCodexRootTurnCompletion(recoveryLiveness.localSession);
          const binding = recoveryLiveness.durableBinding;
          const payload = readRecord(binding?.runtimePayload);
          const durableCursor = readRecord(binding?.resumeCursor);
          // Completion is positive evidence from the currently queried native
          // owner, not an inference from a quiet aggregate or persisted UI row.
          // A live same-turn durable aggregate may lag its root completion;
          // only a matching native thread and live owner can be superseded. General
          // lifecycle/reaper callers still see the aggregate as active.
          const matchingDurableOwner =
            binding === undefined ||
            (binding.status === "running" &&
              binding.providerInstanceId === recoveryLiveness.localSession?.providerInstanceId &&
              durableCursor?.threadId === rootCompletion?.providerThreadId &&
              payload?.activeTurnId === expectedTurnId &&
              hasLiveProviderRuntimeOwner(payload, DateTime.toEpochMillis(DateTime.nowUnsafe())));
          if (rootCompletion?.turnId !== expectedTurnId || !matchingDurableOwner) {
            // Do not call the SAME active root a newer turn. This distinct
            // barrier also prevents a legacy false-conflict queue retry from
            // repeatedly using its historical completion hint after rejection.
            return yield* queue("active-turn-not-idle");
          }
        }
      }
      if (expectedTurnId === null && recoveryLiveness._tag === "inactive") {
        const binding = recoveryLiveness.durableBinding;
        const payload = readRecord(binding?.runtimePayload);
        // A freshly read inventory and binding must both prove inactivity.
        // Session preparation can have no active id yet, and an old running
        // row without an explicit null is not an idle acknowledgement. Do
        // not turn either uncertainty into permission to submit paid work.
        if (
          recoveryLiveness.localSession?.status === "connecting" ||
          binding?.status === "starting" ||
          (binding?.status === "running" && payload?.activeTurnId !== null)
        ) {
          return yield* queue("provider-liveness-unknown");
        }
      }
      return { currentThread, recoveryLiveness } as const;
    });

    const initialIntentValidation = yield* revalidateSteerIntentForProviderIo();
    if (initialIntentValidation === undefined) {
      return;
    }

    /**
     * Complete a persisted steer through an ordinary turn start without
     * leaving startup recovery ambiguous. A successful Codex turn/start gets
     * a post-I/O, server-authored delivery receipt after the accepted turn is
     * materialized; the pre-I/O attempt marker protects that narrow ordering
     * gap. Recovery is bound to the original target, so a newly active root
     * must fail/queue rather than silently becoming a different steer target.
     */
    const deliverPersistedSteerAsNextTurn = Effect.fn("deliverPersistedSteerAsNextTurn")(
      function* (input: {
        readonly request: PreparedProviderTurn;
        readonly staleTurnId: TurnId | null;
        readonly reason: CodexSteerNextTurnReason;
        readonly providerHint?: string;
        readonly createdAt: string;
      }) {
        let validation = yield* revalidateSteerIntentForProviderIo({
          requireInactiveTurn: true,
        });
        if (validation === undefined) {
          return;
        }
        const preparedSession =
          validation.recoveryLiveness?.localSession ??
          (!isCodexSteerIntent
            ? yield* getProviderSessionForThread(event.payload.threadId)
            : undefined);
        const providerName =
          preparedSession?.provider ?? input.providerHint ?? thread.session?.providerName;
        const isCodex = providerName === "codex";

        if (isCodex) {
          // This content-free outbox marker closes the provider-success / SQLite-
          // receipt crash window. Startup recovery treats an unresolved attempt
          // as ambiguous and keeps it queued rather than risking a duplicate
          // delivery of the same immutable message id.
          yield* orchestrationEngine
            .dispatch(
              buildCodexSteerDeliveryAttemptedActivityCommand({
                threadId: event.payload.threadId,
                messageId: event.payload.messageId,
                intentSequence: event.sequence,
                delivery: "next-turn",
                reason: input.reason,
                staleTurnId: input.staleTurnId,
                createdAt: input.createdAt,
              }),
            )
            .pipe(Effect.retry({ times: 2 }));

          // The marker write is intentionally not treated as a lock. Re-read
          // Stop/newer-turn barriers after it commits and before provider I/O.
          validation = yield* revalidateSteerIntentForProviderIo({ requireInactiveTurn: true });
          if (validation === undefined) {
            return;
          }
        }

        const completedRoot =
          validation.recoveryLiveness?._tag === "active"
            ? getCodexRootTurnCompletion(validation.recoveryLiveness.localSession)
            : undefined;
        yield* sendPreparedProviderTurn({
          ...input.request,
          request: {
            ...input.request.request,
            ...(isCodex ? { allowActiveTurnSteerFallback: false } : {}),
            ...(completedRoot !== undefined && expectedTurnId !== null
              ? {
                  expectedCompletedRootTurnId: expectedTurnId,
                }
              : {}),
          },
        }).pipe(
          Effect.matchCauseEffect({
            onFailure: (cause) =>
              isCodex
                ? orchestrationEngine
                    .dispatch(
                      buildCodexSteerNextTurnQueuedCommand({
                        threadId: event.payload.threadId,
                        messageId: event.payload.messageId,
                        intentSequence: event.sequence,
                        staleTurnId: input.staleTurnId,
                        reason: input.reason,
                        createdAt: input.createdAt,
                      }),
                    )
                    .pipe(Effect.retry({ times: 2 }))
                : appendProviderFailureActivity({
                    threadId: event.payload.threadId,
                    kind: "provider.turn.steer.failed",
                    summary: "Provider steer queued",
                    detail: `Automatic steer delivery failed: ${formatFailureDetail(cause)}`,
                    turnId: input.staleTurnId,
                    createdAt: input.createdAt,
                    messageId: event.payload.messageId,
                    intentSequence: event.sequence,
                    retryableFollowUp: true,
                  }),
            onSuccess: (turn) =>
              Effect.gen(function* () {
                // Materialize the provider-accepted turn before attaching the
                // receipt to it. The pre-I/O attempt marker already closes the
                // crash window, so this ordering avoids an invalid activity
                // reference without permitting startup redelivery.
                yield* reconcileAcceptedSendTurnResult({
                  threadId: event.payload.threadId,
                  messageId: event.payload.messageId,
                  intentSequence: event.sequence,
                  turn,
                  intentCreatedAt: event.payload.createdAt,
                  pendingMessageId: event.payload.messageId,
                  ...(completedRoot !== undefined && expectedTurnId !== null
                    ? { supersededCompletedRootTurnId: expectedTurnId }
                    : {}),
                });
                if (isCodex && turn.clientCorrelationId === undefined) {
                  // This activity is the durable commit point for the external
                  // provider side effect. Retry the stable command locally so a
                  // transient SQLite contention does not reopen the intent on
                  // the next backend start.
                  yield* orchestrationEngine
                    .dispatch(
                      buildCodexSteerDeliveredActivityCommand({
                        threadId: event.payload.threadId,
                        messageId: event.payload.messageId,
                        intentSequence: event.sequence,
                        deliveredTurnId: turn.turnId,
                        reason: input.reason,
                        createdAt: input.createdAt,
                      }),
                    )
                    .pipe(Effect.retry({ times: 2 }));
                }
                yield* recordAcceptedTurnConfiguration(input.request, turn);
              }),
          }),
        );
      },
    );

    const retrySteerAsNextTurn = (input: {
      readonly summary: string;
      readonly detail: string;
      readonly staleTurnId: TurnId | null;
      readonly recovery: CodexSteerNextTurnReason;
      readonly provider?: string | undefined;
      readonly providerInstanceId?: OrchestrationSession["providerInstanceId"] | undefined;
      readonly runtimeMode?: RuntimeMode | undefined;
    }) =>
      Effect.gen(function* () {
        if (
          (yield* revalidateSteerIntentForProviderIo({ requireInactiveTurn: true })) === undefined
        ) {
          return;
        }
        const observedAt = DateTime.formatIso(yield* DateTime.now);
        const recoveryKey = [
          "stale-steer",
          event.payload.threadId,
          event.payload.messageId,
          event.sequence,
          input.recovery,
        ].join(":");
        if (yield* hasHandledStaleSteerRecoveryRecently(recoveryKey)) {
          return;
        }
        const recoveredProviderInstanceId =
          input.providerInstanceId ?? thread.session?.providerInstanceId;

        // `thread.turn-steer-requested` can be emitted while the projection
        // still believes a Codex turn is running, then restart/reconciliation
        // can clear that active turn before this reactor handles the command.
        // Upstream Codex TUI treats that as local active-turn reconciliation:
        // the typed input is still accepted and falls through to `turn/start`.
        // Keep that recovery here so a race between the renderer, projection,
        // and provider runtime never becomes a user-visible failed send.
        yield* appendProviderDiagnosticActivity({
          threadId: event.payload.threadId,
          kind: "runtime.warning",
          summary: input.summary,
          detail: input.detail,
          turnId: input.staleTurnId,
          createdAt: observedAt,
          payload: {
            ...(input.provider !== undefined ? { provider: input.provider } : {}),
            ...(input.providerInstanceId !== undefined
              ? { providerInstanceId: input.providerInstanceId }
              : {}),
            method: "turn/steer",
            recovery: input.recovery,
            messageId: event.payload.messageId,
            ...(input.staleTurnId !== null ? { staleTurnId: input.staleTurnId } : {}),
          },
        });

        yield* setThreadSession({
          threadId: event.payload.threadId,
          session: {
            threadId: event.payload.threadId,
            status: "ready",
            providerName: input.provider ?? thread.session?.providerName ?? null,
            ...(recoveredProviderInstanceId !== undefined
              ? { providerInstanceId: recoveredProviderInstanceId }
              : {}),
            runtimeMode: input.runtimeMode ?? thread.session?.runtimeMode ?? thread.runtimeMode,
            activeTurnId: null,
            lastError: null,
            updatedAt: observedAt,
          },
          createdAt: observedAt,
        });

        const sendTurnRequest = yield* buildSendTurnRequestForThread({
          ...(event.payload.axiomCommand !== undefined
            ? { axiomCommand: event.payload.axiomCommand }
            : {}),
          ...(event.payload.axiomWebEnabled !== undefined
            ? { axiomWebEnabled: event.payload.axiomWebEnabled }
            : {}),
          ...(event.payload.axiomMcpRevision !== undefined
            ? { axiomMcpRevision: event.payload.axiomMcpRevision }
            : {}),
          threadId: event.payload.threadId,
          messageId: event.payload.messageId,
          intentSequence: event.sequence,
          // Unbound input has never named an active provider turn. If one
          // appears after the final inventory check, fail closed rather than
          // silently converting this next-turn send into an unrelated steer.
          ...(expectedTurnId === null ? { allowActiveTurnSteerFallback: false } : {}),
          messageText: message.text,
          attachments: normalizedAttachments,
          ...(thread.modelSelection !== undefined ? { modelSelection: thread.modelSelection } : {}),
          createdAt: observedAt,
          thread,
          ...(project !== undefined ? { project } : {}),
        });

        yield* deliverPersistedSteerAsNextTurn({
          request: sendTurnRequest,
          staleTurnId: input.staleTurnId,
          reason: input.recovery,
          ...(input.provider !== undefined ? { providerHint: input.provider } : {}),
          createdAt: observedAt,
        });
      }).pipe(
        Effect.catchCause((recoveryCause) =>
          appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.turn.steer.failed",
            summary: "Provider steer queued",
            detail: `Automatic steer recovery failed: ${Cause.pretty(recoveryCause)}`,
            turnId: input.staleTurnId,
            createdAt: event.payload.createdAt,
            messageId: event.payload.messageId,
            intentSequence: event.sequence,
            retryableFollowUp: true,
          }),
        ),
      );

    if (expectedTurnId === null) {
      // The exact user message is durable, the later-control barrier is clear,
      // and the validation above proved no live turn owns it. Reuse the normal
      // next-turn outbox/receipt path; never borrow a historical latest turn id.
      const currentSession = initialIntentValidation.currentThread.session;
      return yield* retrySteerAsNextTurn({
        summary: "Saved input submitted as next turn",
        detail:
          "Provider reconnection completed without an active turn. Cafe Code submitted the saved user message as the next turn.",
        staleTurnId: null,
        recovery: "turn-start-after-missing-active-turn-id",
        provider: currentSession?.providerName ?? undefined,
        providerInstanceId: currentSession?.providerInstanceId,
        runtimeMode: currentSession?.runtimeMode,
      });
    }

    const terminalSteerRecovery = event.payload.terminalSteerRecovery;
    const terminalRecoveryValidation =
      terminalSteerRecovery !== undefined
        ? yield* revalidateTerminalCodexSteerRecovery({
            threadId: event.payload.threadId,
            staleTurnId: terminalSteerRecovery.staleTurnId,
            messageId: event.payload.messageId,
            intentSequence: terminalSteerRecovery.intentSequence,
            createdAt: event.payload.createdAt,
          })
        : undefined;
    if (terminalSteerRecovery !== undefined && terminalRecoveryValidation?.shouldDeliver !== true) {
      return;
    }

    let runtimeActiveSession: ProviderSession | undefined;
    const projectedSession = thread.session;
    if (terminalSteerRecovery !== undefined) {
      const freshIntentValidation = yield* revalidateSteerIntentForProviderIo({
        requireInactiveTurn: true,
      });
      if (freshIntentValidation === undefined) {
        return;
      }
      runtimeActiveSession = freshIntentValidation.recoveryLiveness?.localSession;
      const projectionHasActiveTurn =
        freshIntentValidation.currentThread.session?.status === "running" &&
        freshIntentValidation.currentThread.session.activeTurnId !== null;
      if (projectionHasActiveTurn) {
        return yield* queueGuardedTerminalSteerRecovery({
          threadId: event.payload.threadId,
          staleTurnId: terminalSteerRecovery.staleTurnId,
          messageId: event.payload.messageId,
          intentSequence: event.sequence,
          createdAt: event.payload.createdAt,
        });
      }
      return yield* Effect.gen(function* () {
        const sendTurnRequest = yield* buildSendTurnRequestForThread({
          ...(event.payload.axiomCommand !== undefined
            ? { axiomCommand: event.payload.axiomCommand }
            : {}),
          ...(event.payload.axiomWebEnabled !== undefined
            ? { axiomWebEnabled: event.payload.axiomWebEnabled }
            : {}),
          ...(event.payload.axiomMcpRevision !== undefined
            ? { axiomMcpRevision: event.payload.axiomMcpRevision }
            : {}),
          threadId: event.payload.threadId,
          messageId: event.payload.messageId,
          intentSequence: event.sequence,
          allowActiveTurnSteerFallback: false,
          messageText: message.text,
          attachments: normalizedAttachments,
          ...(thread.modelSelection !== undefined ? { modelSelection: thread.modelSelection } : {}),
          createdAt: event.payload.createdAt,
          thread,
          ...(project !== undefined ? { project } : {}),
        });
        yield* orchestrationEngine
          .dispatch(
            buildCodexSteerDeliveryAttemptedActivityCommand({
              threadId: event.payload.threadId,
              messageId: event.payload.messageId,
              intentSequence: event.sequence,
              delivery: "next-turn",
              reason: "turn-start-after-terminal-unprocessed-steer",
              staleTurnId: terminalSteerRecovery.staleTurnId,
              createdAt: event.payload.createdAt,
            }),
          )
          .pipe(Effect.retry({ times: 2 }));

        // Close the read/marker race before the terminal recovery provider
        // call. A Stop committed while the marker was being written must win.
        const postAttemptValidation = yield* revalidateSteerIntentForProviderIo({
          requireInactiveTurn: true,
        });
        if (postAttemptValidation === undefined) {
          return;
        }
        yield* sendPreparedProviderTurn(sendTurnRequest).pipe(
          Effect.matchCauseEffect({
            onFailure: (cause) => {
              const newerTurnId = detectCodexActiveTurnRunningStartFailure(cause);
              if (newerTurnId !== undefined) {
                return queueGuardedTerminalSteerRecovery({
                  threadId: event.payload.threadId,
                  staleTurnId: terminalSteerRecovery.staleTurnId,
                  messageId: event.payload.messageId,
                  intentSequence: event.sequence,
                  createdAt: event.payload.createdAt,
                });
              }
              return orchestrationEngine
                .dispatch(
                  buildCodexSteerNextTurnQueuedCommand({
                    threadId: event.payload.threadId,
                    messageId: event.payload.messageId,
                    intentSequence: event.sequence,
                    staleTurnId: terminalSteerRecovery.staleTurnId,
                    reason: "turn-start-after-terminal-unprocessed-steer",
                    createdAt: event.payload.createdAt,
                  }),
                )
                .pipe(Effect.retry({ times: 2 }));
            },
            onSuccess: (turn) =>
              Effect.gen(function* () {
                const deliveredAt = DateTime.formatIso(yield* DateTime.now);
                yield* markThreadRunningFromSendTurnResult({
                  threadId: event.payload.threadId,
                  turnId: turn.turnId,
                  createdAt: event.payload.createdAt,
                  pendingMessageId: event.payload.messageId,
                });
                if (terminalRecoveryValidation?.evidence !== undefined) {
                  yield* recordTerminalCodexSteerRecoveryDelivered({
                    evidence: terminalRecoveryValidation.evidence,
                    recoveredTurnId: turn.turnId,
                    createdAt: deliveredAt,
                  });
                }
                yield* recordAcceptedTurnConfiguration(sendTurnRequest, turn);
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logError(
                    "provider command reactor could not persist terminal steer recovery",
                    {
                      threadId: event.payload.threadId,
                      recoveredTurnId: turn.turnId,
                      outcome: Cause.hasInterruptsOnly(cause) ? "interrupted" : "failed",
                    },
                  ),
                ),
              ),
          }),
        );
      });
    }
    runtimeActiveSession =
      initialIntentValidation.recoveryLiveness?.localSession ??
      (isCodexSteerIntent ? undefined : yield* getProviderSessionForThread(event.payload.threadId));
    const activeSession =
      initialIntentValidation.recoveryLiveness?._tag === "active"
        ? ({
            threadId: event.payload.threadId,
            status: "running" as const,
            providerName:
              initialIntentValidation.recoveryLiveness.localSession?.provider ??
              initialIntentValidation.recoveryLiveness.durableBinding?.provider ??
              projectedSession?.providerName ??
              null,
            ...((initialIntentValidation.recoveryLiveness.localSession?.providerInstanceId ??
            initialIntentValidation.recoveryLiveness.durableBinding?.providerInstanceId ??
            projectedSession?.providerInstanceId)
              ? {
                  providerInstanceId:
                    initialIntentValidation.recoveryLiveness.localSession?.providerInstanceId ??
                    initialIntentValidation.recoveryLiveness.durableBinding?.providerInstanceId ??
                    projectedSession?.providerInstanceId,
                }
              : {}),
            runtimeMode:
              initialIntentValidation.recoveryLiveness.localSession?.runtimeMode ??
              initialIntentValidation.recoveryLiveness.durableBinding?.runtimeMode ??
              projectedSession?.runtimeMode ??
              thread.runtimeMode,
            activeTurnId: initialIntentValidation.recoveryLiveness.activeTurnId,
            lastError: null,
            updatedAt: event.payload.createdAt,
          } satisfies OrchestrationSession)
        : runtimeActiveSession?.status === "running" &&
            runtimeActiveSession.activeTurnId !== undefined
          ? ({
              threadId: event.payload.threadId,
              status: "running" as const,
              providerName: runtimeActiveSession.provider,
              providerInstanceId: runtimeActiveSession.providerInstanceId,
              ...(runtimeActiveSession.subagentRuntimeId !== undefined
                ? { subagentRuntimeId: runtimeActiveSession.subagentRuntimeId }
                : {}),
              runtimeMode: runtimeActiveSession.runtimeMode ?? thread.runtimeMode,
              activeTurnId: runtimeActiveSession.activeTurnId,
              lastError: null,
              updatedAt: event.payload.createdAt,
            } satisfies OrchestrationSession)
          : projectedSession?.status === "running"
            ? projectedSession
            : undefined;

    // A Muse steer must reach the same still-active owner with the same
    // model and effort. Before an RPC exists a stale intent can safely
    // use the ordinary queue. After a write only an exact receipt settles it.
    if (
      (projectedSession?.providerName === "muse" || activeSession?.providerName === "muse") &&
      (runtimeActiveSession?.provider !== "muse" ||
        runtimeActiveSession.status !== "running" ||
        runtimeActiveSession.interactionMode !== "default" ||
        runtimeActiveSession.activeTurnId !== expectedTurnId ||
        runtimeActiveSession.providerInstanceId !== thread.modelSelection.instanceId ||
        runtimeActiveSession.providerInstanceId !== projectedSession?.providerInstanceId ||
        runtimeActiveSession.subagentRuntimeId === undefined ||
        runtimeActiveSession.subagentRuntimeId !== projectedSession?.subagentRuntimeId ||
        !Equal.equals(runtimeActiveSession.modelSelection, thread.modelSelection))
    ) {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.steer.failed",
        summary: "Provider steer queued",
        detail: retryableFollowUpDetail(),
        turnId: expectedTurnId,
        createdAt: event.payload.createdAt,
        messageId: event.payload.messageId,
        intentSequence: event.sequence,
        retryableFollowUp: true,
        retryAfter: "active-turn",
      });
    }

    if (activeSession === undefined) {
      return yield* retrySteerAsNextTurn({
        summary: "Steer submitted as next turn",
        detail:
          "No active provider turn remained by the time Cafe Code processed this steer. Cafe Code submitted the same message as the next turn, matching upstream Codex CLI/TUI active-turn reconciliation.",
        staleTurnId: projectedSession?.activeTurnId ?? null,
        recovery: "turn-start-after-no-local-active-turn",
        provider: projectedSession?.providerName ?? undefined,
        providerInstanceId: projectedSession?.providerInstanceId ?? undefined,
        runtimeMode: projectedSession?.runtimeMode ?? undefined,
      });
    }

    if (!activeSession.activeTurnId) {
      return yield* retrySteerAsNextTurn({
        summary: "Steer submitted as next turn",
        detail:
          "The active provider session no longer had an active turn id. Cafe Code submitted the same message as the next turn, matching upstream Codex CLI/TUI active-turn reconciliation.",
        staleTurnId: null,
        recovery: "turn-start-after-missing-active-turn-id",
        provider: activeSession.providerName ?? undefined,
        providerInstanceId: activeSession.providerInstanceId ?? undefined,
        runtimeMode: activeSession.runtimeMode,
      });
    }
    const providerInstanceId = activeSession.providerInstanceId;
    if (providerInstanceId === undefined) {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.steer.failed",
        summary: "Provider steer failed",
        detail: "The active provider session is missing a provider instance id.",
        turnId: activeSession.activeTurnId,
        createdAt: event.payload.createdAt,
        messageId: event.payload.messageId,
        intentSequence: event.sequence,
      });
    }
    const capabilities = yield* providerService.getCapabilities(providerInstanceId);
    if (
      capabilities.liveSteer !== "supported" ||
      activeSession.runtimeMode !== thread.runtimeMode ||
      (runtimeActiveSession !== undefined &&
        runtimeActiveSession.runtimeMode !== thread.runtimeMode) ||
      runtimeActiveSession?.interactionMode === "auto" ||
      runtimeActiveSession?.interactionMode === "plan" ||
      (activeSession.providerName === "gemini" &&
        (runtimeActiveSession?.provider !== "gemini" ||
          runtimeActiveSession.activeTurnId !== activeSession.activeTurnId ||
          runtimeActiveSession.providerInstanceId !== thread.modelSelection.instanceId ||
          (runtimeActiveSession.interactionMode ?? "default") !==
            nativeChatInteractionMode(runtimeActiveSession.provider) ||
          runtimeActiveSession.model !== thread.modelSelection.model))
    ) {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.steer.failed",
        summary: "Provider steer failed",
        detail: retryableFollowUpDetail(),
        turnId: activeSession.activeTurnId,
        createdAt: event.payload.createdAt,
        messageId: event.payload.messageId,
        intentSequence: event.sequence,
        retryableFollowUp: true,
        retryAfter: "active-turn",
      });
    }

    const recoverStaleCodexSteerAsTurnStart = () =>
      Effect.gen(function* () {
        const validation = yield* revalidateSteerIntentForProviderIo({ requireInactiveTurn: true });
        if (validation === undefined) {
          return;
        }
        const observedAt = DateTime.formatIso(yield* DateTime.now);
        const staleTurnId = activeSession.activeTurnId;
        const recoveryKey = [
          "codex-no-active-turn",
          event.payload.threadId,
          event.payload.messageId,
          staleTurnId,
          event.sequence,
        ].join(":");
        if (yield* hasHandledStaleSteerRecoveryRecently(recoveryKey)) {
          return;
        }

        // Upstream Codex TUI handles this exact app-server race in
        // `active_turn_steer_race`: if `turn/steer` says there is no active
        // turn, it clears the cached active turn and immediately falls through
        // to `turn/start` with the same user input. Cafe must do the same at the
        // server boundary so the renderer never has to surface a recoverable
        // provider race as a failed send.
        yield* appendProviderDiagnosticActivity({
          threadId: event.payload.threadId,
          kind: "runtime.warning",
          summary: "Steer retried as next turn",
          detail:
            "Codex's native root turn has ended. Cafe Code is delivering this saved message as the next native turn while preserving any remaining subagent work.",
          turnId: staleTurnId,
          createdAt: observedAt,
          payload: {
            provider: "codex",
            method: "turn/steer",
            recovery: "turn-start-after-no-active-turn",
            messageId: event.payload.messageId,
            staleTurnId,
          },
        });

        if (validation.recoveryLiveness?._tag !== "active") {
          // Only repair a genuinely stale aggregate pointer. Publishing idle
          // while children remain active would release the renderer queue and
          // let its next input overtake this already-admitted saved message.
          yield* setThreadSession({
            threadId: event.payload.threadId,
            session: {
              ...activeSession,
              status: "ready",
              activeTurnId: null,
              lastError: null,
              updatedAt: observedAt,
            },
            createdAt: observedAt,
          });
        }

        const sendTurnRequest = yield* buildSendTurnRequestForThread({
          ...(event.payload.axiomCommand !== undefined
            ? { axiomCommand: event.payload.axiomCommand }
            : {}),
          ...(event.payload.axiomWebEnabled !== undefined
            ? { axiomWebEnabled: event.payload.axiomWebEnabled }
            : {}),
          ...(event.payload.axiomMcpRevision !== undefined
            ? { axiomMcpRevision: event.payload.axiomMcpRevision }
            : {}),
          threadId: event.payload.threadId,
          messageId: event.payload.messageId,
          intentSequence: event.sequence,
          messageText: message.text,
          attachments: normalizedAttachments,
          ...(thread.modelSelection !== undefined ? { modelSelection: thread.modelSelection } : {}),
          createdAt: observedAt,
          thread,
          ...(project !== undefined ? { project } : {}),
        });

        yield* deliverPersistedSteerAsNextTurn({
          request: sendTurnRequest,
          staleTurnId,
          reason: "turn-start-after-provider-no-active-turn",
          providerHint: "codex",
          createdAt: observedAt,
        });
      }).pipe(
        Effect.catchCause((recoveryCause) =>
          Effect.logWarning("provider command reactor could not queue stale steer recovery", {
            threadId: event.payload.threadId,
            staleTurnId: activeSession.activeTurnId,
            outcome: Cause.hasInterruptsOnly(recoveryCause) ? "interrupted" : "failed",
          }).pipe(
            Effect.andThen(
              orchestrationEngine.dispatch(
                buildCodexSteerNextTurnQueuedCommand({
                  threadId: event.payload.threadId,
                  messageId: event.payload.messageId,
                  intentSequence: event.sequence,
                  staleTurnId: activeSession.activeTurnId,
                  reason: "turn-start-after-provider-no-active-turn",
                  createdAt: event.payload.createdAt,
                }),
              ),
            ),
          ),
        ),
      );

    // Avoid a knowingly doomed RPC when the fresh runtime has already observed
    // the native root completion. The helper rechecks owner/Stop/newer-intent
    // fences and pins this exact root through the final provider admission.
    // Aggregate children continue streaming; they are not the input target.
    if (
      isCodexSteerIntent &&
      initialIntentValidation.recoveryLiveness?._tag === "active" &&
      getCodexRootTurnCompletion(initialIntentValidation.recoveryLiveness.localSession)?.turnId ===
        expectedTurnId
    ) {
      return yield* recoverStaleCodexSteerAsTurnStart();
    }

    // Codex app-server's `turn/steer` is intentionally not a second
    // `turn/start`: upstream requires the expected active turn id, rejects
    // mismatches, does not accept turn-level overrides, and does not emit a new
    // `turn/started` notification. Keep this operation separate so a follow-up
    // typed during an active turn cannot violate Codex's one-active-turn
    // invariant by starting another turn.
    if ((yield* revalidateSteerIntentForProviderIo()) === undefined) {
      return;
    }
    if (isCodexSteerIntent) {
      yield* orchestrationEngine
        .dispatch(
          buildCodexSteerDeliveryAttemptedActivityCommand({
            threadId: event.payload.threadId,
            messageId: event.payload.messageId,
            intentSequence: event.sequence,
            delivery: "live-steer",
            reason: "live-steer",
            expectedTurnId,
            createdAt: event.payload.createdAt,
          }),
        )
        .pipe(Effect.retry({ times: 2 }));

      // The durable attempt append can yield long enough for Stop or another
      // turn intent to commit. Revalidate after the append so that later user
      // control state wins before the provider mutation begins.
      if ((yield* revalidateSteerIntentForProviderIo()) === undefined) {
        return;
      }
    }
    yield* steerProviderTurn({
      ...(event.payload.axiomCommand !== undefined
        ? { axiomCommand: event.payload.axiomCommand }
        : {}),
      ...(event.payload.axiomWebEnabled !== undefined
        ? { axiomWebEnabled: event.payload.axiomWebEnabled }
        : {}),
      ...(event.payload.axiomMcpRevision !== undefined
        ? { axiomMcpRevision: event.payload.axiomMcpRevision }
        : {}),
      threadId: event.payload.threadId,
      ...(event.payload.deliveryPriority !== undefined
        ? {
            deliveryPriority: event.payload.deliveryPriority,
            ...(event.payload.expectedPrioritySession !== undefined
              ? { expectedPrioritySession: event.payload.expectedPrioritySession }
              : {}),
          }
        : {}),
      expectedTurnId,
      messageId: event.payload.messageId,
      intentSequence: event.sequence,
      ...(normalizedInput ? { input: normalizedInput } : {}),
      ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
    }).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) => {
          if (isCodexNoActiveTurnToSteerFailure(cause, activeSession.providerName)) {
            return recoverStaleCodexSteerAsTurnStart();
          }
          const codexNonSteerableTurnKind = detectCodexNonSteerableTurnKind(cause);
          const unsupportedLiveSteer = isUnsupportedLiveSteerFailure(cause);
          // Preserve native interjections that need a later turn, including
          // Grok rejections and Axiom web-consent changes, in the existing
          // follow-up queue with the original message and consent.
          const rejectedNativeSteer =
            isRejectedGrokInterjectFailure(cause) || isChangedAxiomSteerSettingsFailure(cause);
          const retryableFollowUp =
            codexNonSteerableTurnKind !== undefined || unsupportedLiveSteer || rejectedNativeSteer;
          return appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.turn.steer.failed",
            summary: retryableFollowUp ? "Provider steer queued" : "Provider steer failed",
            detail:
              codexNonSteerableTurnKind !== undefined
                ? codexNonSteerableDetail(codexNonSteerableTurnKind)
                : unsupportedLiveSteer || rejectedNativeSteer
                  ? retryableFollowUpDetail()
                  : formatFailureDetail(cause),
            turnId: thread.session?.activeTurnId ?? null,
            createdAt: event.payload.createdAt,
            messageId: event.payload.messageId,
            intentSequence: event.sequence,
            ...(retryableFollowUp
              ? {
                  retryableFollowUp: true,
                  ...(event.payload.axiomMcpRevision !== undefined
                    ? {
                        axiomMcpSelection: {
                          instanceId: thread.modelSelection.instanceId,
                          revision: event.payload.axiomMcpRevision,
                        },
                      }
                    : {}),
                  ...(event.payload.axiomCommand !== undefined
                    ? {
                        axiomCommandSelection: {
                          instanceId: thread.modelSelection.instanceId,
                          command: event.payload.axiomCommand,
                        },
                      }
                    : {}),
                  ...(event.payload.axiomWebEnabled !== undefined
                    ? {
                        axiomWebConsent: {
                          instanceId: thread.modelSelection.instanceId,
                          enabled: event.payload.axiomWebEnabled,
                        },
                      }
                    : {}),
                  retryAfter: "active-turn" as const,
                  ...(codexNonSteerableTurnKind !== undefined ? { codexNonSteerableTurnKind } : {}),
                }
              : {}),
          });
        },
        onSuccess: (turn) => {
          return Effect.gen(function* () {
            if (activeSession.providerName === "codex") {
              const acceptedAt = DateTime.formatIso(yield* DateTime.now);
              yield* recordAcceptedCodexSteer({
                threadId: event.payload.threadId,
                turnId: turn.turnId,
                messageId: event.payload.messageId,
                intentSequence: event.sequence,
                ...(turn.clientCorrelationId !== undefined
                  ? { clientCorrelationId: turn.clientCorrelationId }
                  : {}),
                intentCreatedAt: event.payload.createdAt,
                acceptedAt,
              });
            }
            yield* recordSubagentLimitNotApplied({
              threadId: event.payload.threadId,
              messageId: event.payload.messageId,
              intentSequence: event.sequence,
              requestedLimit: turn.subagentLimitNotApplied,
            });
          });
        },
      }),
      Effect.forkScoped,
    );
  });

  const processApprovalResponseRequested = Effect.fn("processApprovalResponseRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.approval-response-requested" }>,
  ) {
    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) {
      return;
    }
    const hasSession = thread.session && thread.session.status !== "stopped";
    if (!hasSession) {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.approval.respond.failed",
        summary: "Provider approval response failed",
        detail: "No active provider session is bound to this thread.",
        turnId: null,
        createdAt: event.payload.createdAt,
        requestId: event.payload.requestId,
      });
    }

    yield* providerService
      .respondToRequest({
        threadId: event.payload.threadId,
        requestId: event.payload.requestId,
        decision: event.payload.decision,
      })
      .pipe(
        Effect.catchCause((cause) =>
          appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.approval.respond.failed",
            summary: "Provider approval response failed",
            detail: isUnknownPendingApprovalRequestError(cause)
              ? stalePendingRequestDetail("approval", event.payload.requestId)
              : Cause.pretty(cause),
            turnId: null,
            createdAt: event.payload.createdAt,
            requestId: event.payload.requestId,
          }),
        ),
      );
  });

  const publishMcpSettlement = Effect.fnUntraced(function* (key: string, state: McpSettlement) {
    if (mcpSettlements.get(key) !== state || !state.accepted || !state.resolved) return;
    // Reserve synchronously before any write. Stable command/activity IDs
    // additionally make a completed publication idempotent in durable storage.
    mcpSettlements.delete(key);
    const source = state.event.payload.mcpResponse;
    if (source === undefined) return;
    for (const action of ["answered", "skipped", "cleared"] as const) {
      const items = makeNativeMcpQuestionResolutionItems({
        questions: source.questions,
        answers: state.event.payload.answers,
        ...(state.event.payload.unanswered !== undefined
          ? { unanswered: state.event.payload.unanswered }
          : {}),
        action,
      });
      if (items.length === 0) continue;
      const createdAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
      yield* orchestrationEngine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(
          `server:mcp-question-resolution:${source.noticeMessageId}:${action}`,
        ),
        threadId: state.event.payload.threadId,
        activity: makeMcpQuestionResolutionActivity({
          noticeMessageId: source.noticeMessageId,
          action,
          items,
          createdAt,
        }),
        createdAt,
      });
    }
  });

  /** Native Codex canonicalizes a singleton selection to a scalar. Compare
   * only that documented equivalence, preserving exact keys, text and order. */
  const sameQuestionMap = (expected: unknown, observed: unknown, answers: boolean): boolean => {
    const left = readRecord(expected ?? {});
    const right = readRecord(observed ?? {});
    if (left === undefined || right === undefined) return false;
    const keys = Object.keys(left);
    if (keys.length !== Object.keys(right).length) return false;
    return keys.every((key) => {
      if (!Object.hasOwn(right, key)) return false;
      const a = left[key];
      const b = right[key];
      if (!answers) return a === b;
      const valuesA = typeof a === "string" ? [a] : a;
      const valuesB = typeof b === "string" ? [b] : b;
      return (
        Array.isArray(valuesA) &&
        Array.isArray(valuesB) &&
        valuesA.length === valuesB.length &&
        valuesA.every((value, index) => typeof value === "string" && value === valuesB[index])
      );
    });
  };

  const observeMcpSettlement = Effect.fnUntraced(function* (
    event: Extract<OrchestrationEvent, { type: "thread.activity-appended" }>,
  ) {
    const activity = event.payload.activity;
    if (activity.kind !== "user-input.resolved" && activity.kind !== "user-input.requested") return;
    const payload = readRecord(activity.payload);
    if (typeof payload?.requestId !== "string") return;
    const key = mcpSettlementKey(event.payload.threadId, payload.requestId);
    const state = mcpSettlements.get(key);
    if (state === undefined) return;
    if (activity.kind === "user-input.requested") {
      if (
        event.sequence > state.event.sequence ||
        activity.createdAt !== state.event.payload.mcpResponse?.requestCreatedAt
      )
        mcpSettlements.delete(key);
      return;
    }
    // Earlier callbacks, cancellation, automatic continuation and a different
    // winning response are terminal observations, never MCP success evidence.
    if (
      event.sequence <= state.event.sequence ||
      payload.cancelled === true ||
      payload.autoResolved === true ||
      !sameQuestionMap(state.event.payload.answers, payload.answers, true) ||
      !sameQuestionMap(state.event.payload.unanswered, payload.unanswered, false)
    ) {
      mcpSettlements.delete(key);
      return;
    }
    state.resolved = true;
    yield* publishMcpSettlement(key, state);
  });

  const processUserInputResponseRequested = Effect.fn("processUserInputResponseRequested")(
    function* (
      event: Extract<ProviderIntentEvent, { type: "thread.user-input-response-requested" }>,
    ) {
      const thread = yield* resolveThread(event.payload.threadId);
      if (!thread) {
        return;
      }
      const hasSession = thread.session && thread.session.status !== "stopped";
      if (!hasSession) {
        return yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.user-input.respond.failed",
          summary: "Provider user input response failed",
          detail: "No active provider session is bound to this thread.",
          turnId: null,
          createdAt: event.payload.createdAt,
          requestId: event.payload.requestId,
        });
      }

      const key = mcpSettlementKey(event.payload.threadId, event.payload.requestId);
      const state: McpSettlement | undefined =
        event.payload.mcpResponse === undefined
          ? undefined
          : { event, owner: thread.session!, accepted: false, resolved: false };
      if (state !== undefined) {
        // Refuse before native I/O rather than evict an uncertain live owner.
        // Ordinary renderer responses retain their existing path and budgets.
        if (mcpSettlements.size >= 64 || mcpSettlements.has(key)) {
          return yield* appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.user-input.respond.failed",
            summary: "Provider user input response failed",
            detail:
              "An MCP question response is still awaiting confirmation. Review the pending question before retrying.",
            turnId: null,
            createdAt: event.payload.createdAt,
            requestId: event.payload.requestId,
          });
        }
        mcpSettlements.set(key, state);
      }
      const accepted = yield* providerService
        .respondToUserInput({
          threadId: event.payload.threadId,
          requestId: event.payload.requestId,
          // Native implementations receive their own data; they cannot mutate
          // the immutable submitted-answer evidence retained for the receipt.
          answers: structuredClone(event.payload.answers),
          ...(event.payload.unanswered !== undefined
            ? { unanswered: structuredClone(event.payload.unanswered) }
            : {}),
        })
        .pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              // Retire before failure persistence: a failed/interruptible log
              // write must not retain an uncertain owner or exhaust capacity.
              if (state !== undefined && mcpSettlements.get(key) === state)
                mcpSettlements.delete(key);
            }).pipe(
              Effect.andThen(
                appendProviderFailureActivity({
                  threadId: event.payload.threadId,
                  kind: "provider.user-input.respond.failed",
                  summary: "Provider user input response failed",
                  detail: isUnknownPendingUserInputRequestError(cause)
                    ? stalePendingRequestDetail("user-input", event.payload.requestId)
                    : event.payload.mcpResponse !== undefined
                      ? "The MCP question response was not confirmed. Review the pending question before retrying."
                      : Cause.pretty(cause),
                  turnId: null,
                  createdAt: event.payload.createdAt,
                  requestId: event.payload.requestId,
                }),
              ),
              Effect.as(false),
            ),
          ),
        );
      if (state !== undefined && mcpSettlements.get(key) === state) {
        if (!accepted) mcpSettlements.delete(key);
        else {
          state.accepted = true;
          yield* publishMcpSettlement(key, state);
        }
      }
    },
  );

  const processUserInputSnoozeRequested = Effect.fn("processUserInputSnoozeRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.user-input-snooze-requested" }>,
  ) {
    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread?.session || thread.session.status === "stopped") {
      return;
    }

    yield* providerService
      .snoozeUserInput({
        threadId: event.payload.threadId,
        requestId: event.payload.requestId,
      })
      .pipe(
        Effect.catchCause((cause) =>
          // A request may auto-resolve in the narrow interval between the
          // renderer's first interaction and this command. That race is
          // harmless and should not become a toast or stale pending card.
          Effect.logWarning("provider user-input auto-resolution snooze was not applied", {
            threadId: event.payload.threadId,
            requestId: event.payload.requestId,
            cause: Cause.pretty(cause),
          }),
        ),
      );
  });

  const processSessionStopRequested = Effect.fn("processSessionStopRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.session-stop-requested" }>,
  ) {
    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) {
      return;
    }

    const now = event.payload.createdAt;
    if (thread.session && thread.session.status !== "stopped") {
      yield* providerService.stopSession({ threadId: thread.id });
    }

    yield* setThreadSession({
      threadId: thread.id,
      session: {
        threadId: thread.id,
        status: "stopped",
        providerName: thread.session?.providerName ?? null,
        ...(thread.session?.providerInstanceId !== undefined
          ? { providerInstanceId: thread.session.providerInstanceId }
          : {}),
        runtimeMode: thread.session?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        activeTurnId: null,
        lastError: thread.session?.lastError ?? null,
        updatedAt: now,
      },
      createdAt: now,
    });
  });

  const appendGoalOperationFailure = (input: {
    readonly threadId: ThreadId;
    readonly operation: "set" | "clear" | "replace";
    readonly createdAt: string;
    readonly unsupported?: boolean;
  }) =>
    appendProviderFailureActivity({
      threadId: input.threadId,
      kind: `provider.goal.${input.operation}.failed`,
      summary:
        input.operation === "clear"
          ? "Goal was not cleared"
          : input.operation === "replace"
            ? "Goal replacement was not completed"
            : "Goal update was not applied",
      detail:
        input.unsupported === true
          ? "This provider does not expose Codex-compatible durable goal controls."
          : input.operation === "replace"
            ? "The provider did not complete the ordered clear-and-create replacement. The synchronized goal state will follow the provider's authoritative notifications."
            : "The provider did not apply the goal operation. The previously synchronized goal state was left unchanged.",
      turnId: null,
      createdAt: input.createdAt,
    });

  const requireGoalServiceForThread = Effect.fn("requireGoalServiceForThread")(function* (
    thread: OrchestrationThread,
    createdAt: string,
  ) {
    const instanceId = thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
    const capabilities = yield* providerService.getCapabilities(instanceId);
    if (
      capabilities.threadGoals !== "supported" ||
      providerService.getGoal === undefined ||
      providerService.setGoal === undefined ||
      providerService.clearGoal === undefined
    ) {
      return null;
    }
    yield* ensureSessionForThread(thread.id, createdAt, { thread });
    return {
      getGoal: providerService.getGoal,
      setGoal: providerService.setGoal,
      clearGoal: providerService.clearGoal,
    };
  });

  const processCompactionRequested = Effect.fn("processCompactionRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.compaction-requested" }>,
  ) {
    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) return;
    const pendingCopy = yield* sql<{ readonly pending: number }>`
      SELECT pending FROM projection_thread_context_bootstraps WHERE thread_id = ${thread.id}
    `;
    if (pendingCopy[0]?.pending === 1) {
      yield* appendProviderFailureActivity({
        threadId: thread.id,
        kind: "provider.compaction.failed",
        summary: "Send a message before compacting this copied chat",
        detail:
          "Cafe needs to transfer the visible conversation on your next message before native compaction can start.",
        turnId: null,
        createdAt: event.payload.createdAt,
      });
      return;
    }
    // Record submission before native I/O so an immediate completion cannot
    // race a later "requested" activity and leave the UI looking pending.
    const requestedAt = DateTime.formatIso(yield* DateTime.now);
    yield* orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make(`compaction-requested:${event.eventId}`),
      threadId: thread.id,
      activity: {
        id: EventId.make(`compaction-requested:${event.eventId}`),
        tone: "info",
        kind: "provider.compaction.requested",
        summary: "Compaction requested",
        payload: { operationId: event.commandId ?? event.eventId },
        turnId: null,
        createdAt: requestedAt,
      },
      createdAt: requestedAt,
    });
    // Recheck after the durable intent is consumed: provider selection or live
    // turn admission may have changed since the renderer dispatched it.
    yield* Effect.gen(function* () {
      const capabilities = yield* providerService.getCapabilities(event.payload.providerInstanceId);
      if (
        capabilities.manualCompaction !== "supported" ||
        !providerService.compactThread ||
        thread.session?.providerInstanceId !== event.payload.providerInstanceId
      ) {
        return yield* Effect.fail(
          new ManualCompactionUnavailableError({
            message: "Manual compaction is unavailable for this conversation.",
          }),
        );
      }
      yield* providerService.compactThread({
        threadId: thread.id,
        providerInstanceId: event.payload.providerInstanceId,
        operationId: event.commandId ?? CommandId.make(event.eventId),
      });
    }).pipe(
      Effect.catchCause(() =>
        Effect.gen(function* () {
          yield* appendProviderFailureActivity({
            threadId: thread.id,
            kind: "provider.compaction.failed",
            summary: "Compaction could not start",
            detail:
              "Manual compaction requires an idle supported conversation and a provider version that supports it. Wait for any active turn to finish, then try again.",
            turnId: null,
            createdAt: DateTime.formatIso(yield* DateTime.now),
          });
        }),
      ),
    );
  });

  const processGoalSetRequested = Effect.fn("processGoalSetRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.goal-set-requested" }>,
  ) {
    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) {
      return;
    }
    const pendingCopy = yield* sql<{ readonly pending: number }>`
      SELECT pending FROM projection_thread_context_bootstraps WHERE thread_id = ${thread.id}
    `;
    if (pendingCopy[0]?.pending === 1) {
      // Creating/activating a native goal can start an automatic turn with no
      // user-input transcript. Require one explicit context-bearing message
      // first; never auto-submit that message on the owner's behalf.
      yield* appendProviderFailureActivity({
        threadId: thread.id,
        kind: "provider.goal.set.failed",
        summary: "Send a message before setting a goal in this copied chat",
        detail:
          "Cafe needs to transfer the visible conversation on your next message before a native goal can start.",
        turnId: null,
        createdAt: event.payload.createdAt,
      });
      return;
    }
    const goalService = yield* requireGoalServiceForThread(thread, event.payload.createdAt);
    if (goalService === null) {
      yield* appendGoalOperationFailure({
        threadId: thread.id,
        operation: "set",
        createdAt: event.payload.createdAt,
        unsupported: true,
      });
      return;
    }
    const replaceExisting = event.payload.replaceExisting === true;
    const applyGoalUpdate = Effect.gen(function* () {
      const goalSetInput = replaceExisting
        ? yield* goalService.clearGoal({ threadId: thread.id }).pipe(
            Effect.as({
              threadId: thread.id,
              objective: event.payload.objective!,
              status: "active" as const,
              tokenBudget: null,
            }),
          )
        : {
            threadId: thread.id,
            ...(event.payload.objective !== undefined
              ? { objective: event.payload.objective }
              : {}),
            ...(event.payload.status !== undefined ? { status: event.payload.status } : {}),
            ...(event.payload.tokenBudget !== undefined
              ? { tokenBudget: event.payload.tokenBudget }
              : {}),
          };
      return yield* goalService.setGoal(goalSetInput);
    });
    yield* applyGoalUpdate.pipe(
      Effect.flatMap((goal) =>
        orchestrationEngine.dispatch({
          type: "thread.goal.sync",
          commandId: CommandId.make(`provider-goal-set:${event.eventId}`),
          threadId: thread.id,
          goal,
          createdAt: goal.updatedAt,
        }),
      ),
      Effect.catchCause(() =>
        appendGoalOperationFailure({
          threadId: thread.id,
          operation: replaceExisting ? "replace" : "set",
          createdAt: event.payload.createdAt,
        }),
      ),
    );
  });

  const processGoalClearRequested = Effect.fn("processGoalClearRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.goal-clear-requested" }>,
  ) {
    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) {
      return;
    }
    const goalService = yield* requireGoalServiceForThread(thread, event.payload.createdAt);
    if (goalService === null) {
      yield* appendGoalOperationFailure({
        threadId: thread.id,
        operation: "clear",
        createdAt: event.payload.createdAt,
        unsupported: true,
      });
      return;
    }
    yield* goalService.clearGoal({ threadId: thread.id }).pipe(
      Effect.flatMap(() =>
        orchestrationEngine.dispatch({
          type: "thread.goal.sync",
          commandId: CommandId.make(`provider-goal-clear:${event.eventId}`),
          threadId: thread.id,
          goal: null,
          createdAt: event.payload.createdAt,
        }),
      ),
      Effect.catchCause(() =>
        appendGoalOperationFailure({
          threadId: thread.id,
          operation: "clear",
          createdAt: event.payload.createdAt,
        }),
      ),
    );
  });

  const processDomainEvent = Effect.fn("processDomainEvent")(function* (
    event: ProviderIntentEvent,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration.event_type": event.type,
      "orchestration.thread_id": event.payload.threadId,
      ...(event.commandId ? { "orchestration.command_id": event.commandId } : {}),
    });
    yield* increment(orchestrationEventsProcessedTotal, {
      eventType: event.type,
    });
    switch (event.type) {
      case "thread.runtime-mode-set": {
        const thread = yield* resolveThread(event.payload.threadId);
        if (!thread?.session || thread.session.status === "stopped") {
          return;
        }
        const project = yield* resolveProject(thread.projectId);
        const cachedModelSelection = threadModelSelections.get(event.payload.threadId);
        yield* ensureSessionForThread(event.payload.threadId, event.occurredAt, {
          ...(cachedModelSelection !== undefined ? { modelSelection: cachedModelSelection } : {}),
          thread,
          ...(project !== undefined ? { project } : {}),
        });
        return;
      }
      case "thread.turn-start-requested":
        yield* processTurnStartRequested(event);
        return;
      case "thread.turn-interrupt-requested":
        yield* processTurnInterruptRequested(event);
        return;
      case "thread.turn-steer-requested":
        yield* processTurnSteerRequested(event);
        return;
      case "thread.approval-response-requested":
        yield* processApprovalResponseRequested(event);
        return;
      case "thread.user-input-response-requested":
        yield* processUserInputResponseRequested(event);
        return;
      case "thread.user-input-snooze-requested":
        yield* processUserInputSnoozeRequested(event);
        return;
      case "thread.session-stop-requested":
        yield* processSessionStopRequested(event);
        return;
      case "thread.compaction-requested":
        yield* processCompactionRequested(event);
        return;
      case "thread.goal-set-requested":
        yield* processGoalSetRequested(event);
        return;
      case "thread.goal-clear-requested":
        yield* processGoalClearRequested(event);
        return;
    }
  });

  /**
   * Reconnect only from a durable owner-authenticated loss. Quiet reasoning,
   * UI watchdogs, failed inventory reads and ordinary process exits cannot
   * mint this authority. A saved, definitely unattempted steer takes priority
   * over the short continuation; the already-accepted original prompt is
   * never replayed wholesale (nor are its attachment tokens paid for again).
   */
  const scheduleTransientRecoveryWait = Effect.fn("scheduleTransientRecoveryWait")(function* (
    event: RuntimeLossEvent | RuntimeRecoveryRetry["event"],
    attempt: number,
    nextPreparationAttempt = saturateRuntimeRecoveryAttempt(attempt + 1),
  ) {
    if (transientRecoveryWaits.has(event.sequence)) return;
    const context = transientRecoveryContexts.get(event.payload.threadId);
    if (context === undefined) return;
    const waitRecovery: ThreadTurnRuntimeRecovery | undefined =
      event.type === "thread.turn-start-requested"
        ? event.payload.runtimeRecovery
        : {
            sourceEventSequence: event.sequence,
            turnId: context.turnId,
            sessionUpdatedAt: context.sessionUpdatedAt,
            codexTransientFailure: {
              providerInstanceId: context.providerInstanceId,
              subagentRuntimeId: context.subagentRuntimeId,
              chainSourceEventSequence: event.sequence,
              retryAttempt: 0,
            },
          };
    if (
      waitRecovery === undefined ||
      !(yield* readRuntimeRecoveryBarrier({
        ...waitRecovery,
        threadId: event.payload.threadId,
        ...(event.type === "thread.turn-start-requested"
          ? { recoveryIntentSequence: event.sequence }
          : {}),
      }))
    )
      return;
    const entry = { threadId: event.payload.threadId, cancel: Effect.void };
    transientRecoveryWaits.set(event.sequence, entry);
    const delayMs = codexTransientRecoveryDelayMs(attempt, yield* Random.next);
    const now = DateTime.formatIso(yield* DateTime.now);
    const retryAt = DateTime.formatIso(DateTime.makeUnsafe(Date.parse(now) + delayMs));
    const statusId = `server:codex-transient-wait:${event.sequence}:${crypto.randomUUID()}`;
    // Operational progress is not authority: neither this timestamp nor its
    // displayed countdown can admit provider work. All wakeups reauthenticate
    // the original marker/intent and controls, including after backend restart.
    yield* orchestrationEngine
      .dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(statusId),
        threadId: event.payload.threadId,
        activity: {
          id: EventId.make(statusId),
          kind: "runtime.warning",
          tone: "info",
          summary: "Codex recovery is waiting",
          turnId: context.turnId,
          payload: {
            recovery: "codex-transient-recovery-waiting",
            providerInstanceId: context.providerInstanceId,
            subagentRuntimeId: context.subagentRuntimeId,
            sessionUpdatedAt: context.sessionUpdatedAt,
            retryAt,
            retryAttempt: saturateRuntimeRecoveryAttempt(attempt),
            ...(waitRecovery.codexTransientFailure?.continuationOrdinal !== undefined
              ? {
                  continuationOrdinal: waitRecovery.codexTransientFailure.continuationOrdinal,
                  ...(waitRecovery.codexTransientFailure.continuationOrdinalLowerBound === true
                    ? { continuationOrdinalLowerBound: true }
                    : {}),
                }
              : {}),
            stage: event.type === "thread.activity-appended" ? "reconciling" : "backoff",
          },
          createdAt: now,
        },
        createdAt: now,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("Codex recovery progress could not be recorded"),
        ),
      );
    if (
      !(yield* readRuntimeRecoveryBarrier({
        ...waitRecovery,
        threadId: event.payload.threadId,
        ...(event.type === "thread.turn-start-requested"
          ? { recoveryIntentSequence: event.sequence }
          : {}),
      }))
    ) {
      transientRecoveryWaits.delete(event.sequence);
      // A control admitted during the progress append can publish its own
      // cancellation first. End this exact stale progress generation again
      // after the append, so its later activity cannot revive a countdown.
      const cancelledAt = DateTime.formatIso(yield* DateTime.now);
      yield* orchestrationEngine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(`${statusId}:cancelled`),
        threadId: event.payload.threadId,
        activity: {
          id: EventId.make(`${statusId}:cancelled`),
          kind: "runtime.warning",
          tone: "info",
          summary: "Codex recovery cancelled",
          turnId: context.turnId,
          payload: {
            recovery: "codex-transient-recovery-cancelled",
            providerInstanceId: context.providerInstanceId,
            subagentRuntimeId: context.subagentRuntimeId,
            sessionUpdatedAt: context.sessionUpdatedAt,
          },
          createdAt: cancelledAt,
        },
        createdAt: cancelledAt,
      });
      return;
    }
    const fiber = yield* Effect.sleep(delayMs).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          if (transientRecoveryWaits.get(event.sequence) !== entry) return;
          transientRecoveryWaits.delete(event.sequence);
          yield* worker.enqueue(
            event.type === "thread.activity-appended"
              ? { _tag: "codex-transient-marker-retry", event, attempt: nextPreparationAttempt }
              : {
                  _tag: "runtime-recovery-retry",
                  event,
                  attempt: nextPreparationAttempt,
                  delayElapsed: true,
                },
          );
        }),
      ),
      Effect.forkScoped,
    );
    entry.cancel = Fiber.interrupt(fiber).pipe(Effect.asVoid);
    // A control can cancel while the operational marker append is awaiting
    // its transaction. Do not retain an orphan sleep after that cancellation.
    if (transientRecoveryWaits.get(event.sequence) !== entry) yield* entry.cancel;
  });

  const processCodexTransientFailure = Effect.fn("processCodexTransientFailure")(function* (
    event: RuntimeLossEvent,
    preparationAttempt = 0,
  ) {
    const activity = event.payload.activity;
    const payload = readRecord(activity.payload);
    const turnId = activity.turnId;
    const sessionUpdatedAt = payload?.sessionUpdatedAt;
    const providerInstanceId = payload?.providerInstanceId;
    const subagentRuntimeId = payload?.subagentRuntimeId;
    if (
      turnId === null ||
      typeof sessionUpdatedAt !== "string" ||
      !Schema.is(ProviderInstanceId)(providerInstanceId) ||
      !Schema.is(SubagentRuntimeId)(subagentRuntimeId)
    )
      return;
    const threadId = event.payload.threadId;
    const chain = yield* readCodexTransientRecoveryChain({
      threadId,
      turnId,
      sourceEventSequence: event.sequence,
      providerInstanceId,
      subagentRuntimeId,
    });
    const runtimeRecovery = {
      sourceEventSequence: event.sequence,
      turnId,
      sessionUpdatedAt,
      codexTransientFailure: {
        providerInstanceId,
        subagentRuntimeId,
        chainSourceEventSequence:
          chain.status === "pending" ? event.sequence : chain.chainSourceEventSequence,
        retryAttempt: chain.status === "pending" ? 0 : chain.retryAttempt,
        ...(chain.status !== "pending" && chain.continuationOrdinal !== undefined
          ? {
              continuationOrdinal: chain.continuationOrdinal,
              ...(chain.status === "accepted" && chain.continuationOrdinalLowerBound === true
                ? { continuationOrdinalLowerBound: true as const }
                : {}),
            }
          : {}),
      },
    };
    if (!(yield* readRuntimeRecoveryBarrier({ ...runtimeRecovery, threadId }))) return;
    const thread = yield* resolveThread(threadId);
    if (
      thread === undefined ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.session?.status !== "ready" ||
      thread.session.runtimeMode !== thread.runtimeMode ||
      thread.session.activeTurnId !== null ||
      thread.session.updatedAt !== sessionUpdatedAt ||
      thread.session.providerName !== "codex" ||
      thread.session.providerInstanceId !== providerInstanceId ||
      thread.session.subagentRuntimeId !== subagentRuntimeId ||
      thread.modelSelection.instanceId !== providerInstanceId ||
      thread.latestTurn?.turnId !== turnId ||
      thread.latestTurn.state !== "error"
    )
      return;
    transientRecoveryContexts.set(threadId, {
      turnId,
      providerInstanceId,
      subagentRuntimeId,
      sessionUpdatedAt,
    });
    if (chain.status === "pending") {
      // A terminal event can precede its ACK. Await authenticated acceptance,
      // but never invent a fresh chain from the new terminal root's existence.
      yield* scheduleTransientRecoveryWait(event, preparationAttempt);
      return;
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* orchestrationEngine.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(`server:runtime-recovery:${threadId}:${event.sequence}`),
      threadId,
      message: {
        messageId: MessageId.make(`runtime-recovery:${threadId}:${event.sequence}`),
        role: "user",
        // Native history remains authoritative. Never replay the original
        // prompt, attachments, tool calls or saved transcript into a new root.
        text: "The last request was interrupted by a temporary provider failure. Continue the unfinished work from the preserved conversation history in a reopened session. Check existing work before repeating any action.",
        attachments: [],
      },
      modelSelection: thread.modelSelection,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      runtimeRecovery,
      createdAt: now,
    });
  });

  const processCodexTransientRecoveryStart = Effect.fn("processCodexTransientRecoveryStart")(
    function* (
      event: RuntimeRecoveryRetry["event"],
      preparationAttempt: number,
      delayElapsed: boolean,
    ) {
      const recovery = event.payload.runtimeRecovery;
      const transient = recovery?.codexTransientFailure;
      if (recovery === undefined || transient === undefined) return;
      const threadId = event.payload.threadId;
      const existingOwner =
        transientRecoveryControlBarriers.get(threadId) ??
        transientRecoverySubmissions.get(threadId);
      if (existingOwner !== undefined) {
        // A prior exact owner can still be running or closing after a later
        // root event was queued. Both states share one FIFO and transition
        // synchronously, with no gap that could admit an overlapping claim.
        existingOwner.pendingControls.push({
          _tag: "runtime-recovery-retry",
          event,
          attempt: preparationAttempt,
          delayElapsed,
        });
        return;
      }
      const permitted = () =>
        readRuntimeRecoveryBarrier({
          ...recovery,
          threadId,
          recoveryIntentSequence: event.sequence,
        });
      if (!(yield* permitted())) return;
      // A consumed send remains one-use unless its exact authenticated result
      // durably proves that retirement and submission never began. The indexed
      // reader authenticates that receipt and refuses an already consumed next
      // claim; neither a warning, a timer nor an unknown ACK grants a resend.
      const retryState = yield* readCodexFailedRootRetry({
        intentSequence: event.sequence,
        sourceEventSequence: recovery.sourceEventSequence,
        threadId,
        turnId: recovery.turnId,
        providerInstanceId: transient.providerInstanceId,
        subagentRuntimeId: transient.subagentRuntimeId,
        sessionUpdatedAt: recovery.sessionUpdatedAt,
      });
      if (retryState.status === "consumed") return;
      transientRecoveryContexts.set(threadId, {
        turnId: recovery.turnId,
        providerInstanceId: transient.providerInstanceId,
        subagentRuntimeId: transient.subagentRuntimeId,
        sessionUpdatedAt: recovery.sessionUpdatedAt,
      });
      if (!delayElapsed) {
        const nextAttempt = retryState.status === "refused" ? retryState.nextPreparationAttempt : 1;
        yield* scheduleTransientRecoveryWait(
          event,
          saturateRuntimeRecoveryAttempt(transient.retryAttempt + nextAttempt - 1),
          nextAttempt,
        );
        return;
      }
      const threadMatches = (thread: OrchestrationThread | undefined) =>
        thread !== undefined &&
        thread.archivedAt === null &&
        thread.deletedAt === null &&
        thread.session?.status === "ready" &&
        thread.session.runtimeMode === event.payload.runtimeMode &&
        thread.runtimeMode === event.payload.runtimeMode &&
        thread.interactionMode === event.payload.interactionMode &&
        thread.session.activeTurnId === null &&
        thread.session.updatedAt === recovery.sessionUpdatedAt &&
        thread.session.providerName === "codex" &&
        thread.session.providerInstanceId === transient.providerInstanceId &&
        thread.session.subagentRuntimeId === transient.subagentRuntimeId &&
        thread.modelSelection.instanceId === transient.providerInstanceId &&
        thread.latestTurn?.turnId === recovery.turnId &&
        thread.latestTurn.state === "error";
      const thread = yield* resolveThread(threadId);
      if (!threadMatches(thread)) return;
      if (
        (yield* providerService.getCapabilities(transient.providerInstanceId))
          .codexPhasedFailedRootRecovery !== true ||
        providerService.prepareFailedRootRecovery === undefined ||
        providerService.readFailedRootRecovery === undefined ||
        providerService.cancelFailedRootRecovery === undefined
      ) {
        // An older authenticated owner must not silently use retained-session
        // recovery. No provider call or immutable paid attempt is made here.
        const stoppedAt = DateTime.formatIso(yield* DateTime.now);
        const id = `server:codex-transient-restart-unsupported:${event.sequence}`;
        yield* orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(id),
          threadId,
          activity: {
            id: EventId.make(id),
            kind: "runtime.warning",
            tone: "info",
            summary: "Codex recovery requires an updated runtime",
            turnId: recovery.turnId,
            payload: {
              recovery: "codex-transient-recovery-cancelled",
              providerInstanceId: transient.providerInstanceId,
              subagentRuntimeId: transient.subagentRuntimeId,
              sessionUpdatedAt: recovery.sessionUpdatedAt,
            },
            createdAt: stoppedAt,
          },
          createdAt: stoppedAt,
        });
        transientRecoveryContexts.delete(threadId);
        return;
      }
      const message = thread?.messages.find((entry) => entry.id === event.payload.messageId);
      if (message?.role !== "user" || (message.attachments?.length ?? 0) !== 0) return;
      const prepared = yield* Effect.gen(function* () {
        const live = (yield* providerService.listSessions()).find(
          (entry) => entry.threadId === threadId,
        );
        const proof = live?.codexRootTurnFailure;
        if (
          live === undefined ||
          live.provider !== "codex" ||
          live.status !== "ready" ||
          live.activeTurnId !== undefined ||
          live.providerInstanceId !== transient.providerInstanceId ||
          live.subagentRuntimeId !== transient.subagentRuntimeId ||
          live.runtimeMode !== thread?.runtimeMode ||
          proof?.turnId !== recovery.turnId ||
          proof.category === undefined
        )
          return undefined;
        const request: ProviderSendTurnInput = {
          threadId,
          messageId: message.id,
          input: message.text,
          allowActiveTurnSteerFallback: false,
          expectedFailedRoot: {
            turnId: recovery.turnId,
            providerThreadId: proof.providerThreadId,
            subagentRuntimeId: transient.subagentRuntimeId,
            providerInstanceId: transient.providerInstanceId,
            observedAt: recovery.sessionUpdatedAt,
            restartSession: true,
          },
        };
        // Preparation only reads proof. The adapter retires exactly this old
        // tree inside the claimed send, then reopens its original history and
        // recorded launch policy. No generic bootstrap or saved-default adoption.
        return {
          request,
          activeTurnId: undefined,
          configuration: snapshotProviderTurnConfiguration({
            session: live,
            request,
            instanceId: transient.providerInstanceId,
            settingsSource: "session",
          }),
        } satisfies PreparedProviderTurn;
      }).pipe(
        Effect.timeout("30 seconds"),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(undefined),
        ),
      );
      if (prepared === undefined) {
        if (yield* permitted())
          yield* scheduleTransientRecoveryWait(
            event,
            saturateRuntimeRecoveryAttempt(transient.retryAttempt + preparationAttempt),
            saturateRuntimeRecoveryAttempt(preparationAttempt + 1),
          );
        return;
      }
      if (!(yield* permitted()) || !threadMatches(yield* resolveThread(threadId))) return;
      const now = DateTime.formatIso(yield* DateTime.now);
      const requestCommitment = codexFailedRootRetryRequestCommitment(prepared.request);
      if (retryState.status === "refused" && retryState.requestCommitment !== requestCommitment)
        return;
      // Acceptance-chain ownership is stable across definite refusals. Each
      // individual send nevertheless consumes a distinct immutable winning
      // claim, so concurrent/restarted backends cannot both submit the retry.
      const attemptOwnerId =
        retryState.status === "refused" ? retryState.attemptOwnerId : crypto.randomUUID();
      const claimOwnerId = retryState.status === "fresh" ? attemptOwnerId : crypto.randomUUID();
      const attemptCommandId = CommandId.make(
        codexFailedRootRetryClaimCommandId(
          event.sequence,
          retryState.status === "refused" ? retryState.refusalSequence : undefined,
        ),
      );
      const claimKind =
        retryState.status === "fresh"
          ? "codex-transient-continuation-attempted"
          : "codex-transient-continuation-resubmit-attempted";
      yield* orchestrationEngine.dispatch({
        type: "thread.activity.append",
        commandId: attemptCommandId,
        threadId,
        activity: {
          id: EventId.make(attemptCommandId),
          kind: "runtime.warning",
          tone: "info",
          summary: "Continuing after a temporary Codex failure",
          turnId: recovery.turnId,
          payload: {
            recovery: claimKind,
            recoveryIntentSequence: event.sequence,
            sourceEventSequence: recovery.sourceEventSequence,
            attemptOwnerId,
            claimOwnerId,
            requestCommitment,
            ...(retryState.status === "refused"
              ? { previousRefusalSequence: retryState.refusalSequence }
              : {}),
            providerInstanceId: transient.providerInstanceId,
            subagentRuntimeId: transient.subagentRuntimeId,
            sessionUpdatedAt: recovery.sessionUpdatedAt,
            nativeConversationCommitment: codexRecoveryConversationCommitment({
              threadId,
              providerInstanceId: transient.providerInstanceId,
              providerThreadId: prepared.request.expectedFailedRoot!.providerThreadId,
            }),
            ...(transient.continuationOrdinal !== undefined
              ? {
                  continuationOrdinal: transient.continuationOrdinal,
                  ...(transient.continuationOrdinalLowerBound === true
                    ? { continuationOrdinalLowerBound: true }
                    : {}),
                }
              : {}),
          },
          createdAt: now,
        },
        createdAt: now,
      });
      const winner = yield* sql<{ readonly sequence: number; readonly ownerId: string | null }>`
      SELECT sequence, json_extract(payload_json, '$.activity.payload.claimOwnerId') AS ownerId
      FROM orchestration_events WHERE command_id = ${attemptCommandId}
        AND aggregate_kind = 'thread' AND stream_id = ${threadId}
        AND actor_kind = 'server' AND event_type = 'thread.activity-appended'
        AND json_extract(payload_json, '$.activity.kind') = 'runtime.warning'
        AND json_extract(payload_json, '$.activity.turnId') = ${recovery.turnId}
        AND json_extract(payload_json, '$.activity.payload.sourceEventSequence') = ${recovery.sourceEventSequence}
        AND json_extract(payload_json, '$.activity.payload.recoveryIntentSequence') = ${event.sequence}
        AND json_extract(payload_json, '$.activity.payload.attemptOwnerId') = ${attemptOwnerId}
        AND json_extract(payload_json, '$.activity.payload.requestCommitment') = ${requestCommitment}
        AND json_extract(payload_json, '$.activity.payload.providerInstanceId') = ${transient.providerInstanceId}
        AND json_extract(payload_json, '$.activity.payload.subagentRuntimeId') = ${transient.subagentRuntimeId}
        AND json_extract(payload_json, '$.activity.payload.sessionUpdatedAt') = ${recovery.sessionUpdatedAt}
        AND json_extract(payload_json, '$.activity.payload.recovery') = ${claimKind} LIMIT 1
    `;
      if (
        winner[0]?.ownerId !== claimOwnerId ||
        !Number.isSafeInteger(winner[0]?.sequence) ||
        !(yield* permitted()) ||
        !threadMatches(yield* resolveThread(threadId))
      )
        return;
      const paidDone = yield* Deferred.make<void>();
      const paidSetupDone = yield* Deferred.make<void>();
      const paidExit = yield* Deferred.make<Exit.Exit<unknown, unknown>>();
      let signalCoordinator = () => {};
      let signalPaid = () => {};
      let paidStarting = false;
      let paidStarted = false;
      let paidOutcomeUncertain = false;
      let cancelPreparedOnExit = false;
      const inFlight = {
        intentSequence: event.sequence,
        pendingControls: [] as Array<ProviderIntentEvent | RuntimeRecoveryRetry>,
        cancel: Effect.sync(() => {
          signalCoordinator();
          signalPaid();
        }),
      };
      const prepareAndSend = Effect.gen(function* () {
        const prepare = providerService.prepareFailedRootRecovery!;
        const read = providerService.readFailedRootRecovery!;
        const requestCommitment = codexFailedRootPreparationCommitment(
          claimOwnerId,
          prepared.request,
        );
        const lookup = { threadId, attemptId: claimOwnerId, requestCommitment };
        const currentIntent = (current: OrchestrationThread | undefined) =>
          current !== undefined &&
          current.archivedAt === null &&
          current.deletedAt === null &&
          current.modelSelection.instanceId === transient.providerInstanceId &&
          current.runtimeMode === thread?.runtimeMode &&
          current.latestTurn?.turnId === recovery.turnId &&
          current.latestTurn.state === "error";
        let sequence = 0;
        let phase: import("@cafecode/contracts").ProviderFailedRootRecoveryPreparation | undefined;
        let observedPhase = "";
        let pollAttempt = 0;
        const report = (next: string, count: number) =>
          Effect.gen(function* () {
            if (observedPhase === next) return;
            observedPhase = next;
            const now = DateTime.formatIso(yield* DateTime.now);
            const id = `server:codex-preparation:${event.sequence}:${sequence}:${next}`;
            yield* orchestrationEngine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(id),
              threadId,
              activity: {
                id: EventId.make(id),
                kind: "runtime.warning",
                tone: "info",
                summary:
                  next === "retryable"
                    ? "Codex recovery will retry its session preparation"
                    : next === "retired"
                      ? "Codex recovery preparation is no longer pending"
                      : "Codex recovery is preparing its session",
                turnId: recovery.turnId,
                // Bounded fixed phases/counters are observational. Never copy
                // the private commitment, capability, input or native identity.
                payload: {
                  recovery: "codex-transient-preparation",
                  phase: next,
                  recoveryIntentSequence: event.sequence,
                  sourceEventSequence: recovery.sourceEventSequence,
                  preparationSequence: sequence,
                  observedWaits: Math.min(30, count),
                },
                createdAt: now,
              },
              createdAt: now,
            });
          });
        return yield* Effect.gen(function* () {
          yield* report("preparing", pollAttempt);
          if (!(yield* permitted()) || !currentIntent(yield* resolveThread(threadId)))
            return undefined;
          const first = yield* Effect.exit(
            prepare({
              attemptId: claimOwnerId,
              preparationSequence: sequence,
              request: prepared.request,
            }),
          );
          if (Exit.isSuccess(first)) phase = first.value;
          // Any missing preparation ACK is reconciled through an inert exact
          // lookup. Preparation cannot pay by construction, but absence is not
          // proof that it failed or permission to invoke another mutation.
          while (true) {
            if (!(yield* permitted()) || !currentIntent(yield* resolveThread(threadId)))
              return undefined;
            if (phase && phase.preparationSequence < sequence) phase = undefined;
            if (
              phase &&
              (phase.threadId !== threadId ||
                phase.attemptId !== claimOwnerId ||
                phase.requestCommitment !== requestCommitment ||
                phase.preparationSequence !== sequence)
            )
              return yield* new ProviderAdapterRequestError({
                provider: "Codex",
                method: "session/prepare",
                detail: "The private Codex recovery observation did not match its attempt.",
              });
            if (phase?.state === "prepared") {
              const owner = phase;
              const live = (yield* providerService.listSessions()).find(
                (entry) => entry.threadId === threadId,
              );
              if (
                live?.provider !== "codex" ||
                live.providerInstanceId !== transient.providerInstanceId ||
                live.subagentRuntimeId !== owner.recoverySession.subagentRuntimeId ||
                owner.providerInstanceId !== transient.providerInstanceId ||
                owner.recoverySession.previousSubagentRuntimeId !== transient.subagentRuntimeId ||
                owner.recoverySession.providerThreadId !==
                  prepared.request.expectedFailedRoot?.providerThreadId ||
                live.status !== "ready" ||
                live.activeTurnId !== undefined ||
                !(yield* permitted()) ||
                !currentIntent(yield* resolveThread(threadId))
              ) {
                // Never abandon a prepared permit silently. An owner mismatch
                // is not authority to send or retry; retire only the exact
                // private reservation and retain an honest uncertain marker.
                // A concurrent explicit control is handled by the existing
                // finalizer, which records retirement instead.
                if ((yield* permitted()) && currentIntent(yield* resolveThread(threadId))) {
                  yield* report("uncertain", pollAttempt);
                }
                return undefined;
              }
              // The permit stays private in this closure. Queue publication
              // is uninterruptible, so cancellation cannot leave an ambiguous
              // half-admitted handoff.
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  yield* worker.enqueue({
                    _tag: "codex-prepared-submission",
                    run: Effect.gen(function* () {
                      if (transientRecoverySubmissions.get(threadId) !== inFlight) return;
                      const current = (yield* providerService.listSessions()).find(
                        (entry) => entry.threadId === threadId,
                      );
                      if (
                        current?.provider !== "codex" ||
                        current.providerInstanceId !== transient.providerInstanceId ||
                        current.subagentRuntimeId !== owner.recoverySession.subagentRuntimeId ||
                        current.status !== "ready" ||
                        current.activeTurnId !== undefined ||
                        !(yield* permitted()) ||
                        !currentIntent(yield* resolveThread(threadId)) ||
                        transientRecoverySubmissions.get(threadId) !== inFlight
                      ) {
                        if ((yield* permitted()) && currentIntent(yield* resolveThread(threadId))) {
                          paidOutcomeUncertain = true;
                          cancelPreparedOnExit = true;
                          signalCoordinator();
                        }
                        return;
                      }
                      // Mark setup synchronously, then install the stable Exit
                      // observer and signal handle as one uninterruptible lease.
                      // Stop/shutdown can then join exact setup and actual Exit;
                      // it cannot mistake an in-progress fork for no paid owner.
                      paidStarting = true;
                      yield* Effect.uninterruptible(
                        Effect.gen(function* () {
                          const sending = yield* Effect.withFiber((self) => {
                            self.addObserver((exit) =>
                              Deferred.doneUnsafe(paidExit, Effect.succeed(exit)),
                            );
                            return Effect.interruptible(submission(owner));
                          }).pipe(
                            Effect.forkIn(reactorScope, {
                              startImmediately: true,
                              uninterruptible: true,
                            }),
                          );
                          signalPaid = () => sending.interruptUnsafe();
                          paidStarted = true;
                          if (transientRecoverySubmissions.get(threadId) !== inFlight) signalPaid();
                        }).pipe(
                          Effect.ensuring(
                            Deferred.succeed(paidSetupDone, undefined).pipe(Effect.asVoid),
                          ),
                        ),
                      );
                      const outcome = yield* Deferred.await(paidExit);
                      if (Exit.isFailure(outcome)) {
                        if (Cause.hasInterruptsOnly(outcome.cause)) {
                          if (transientRecoverySubmissions.get(threadId) !== inFlight) return;
                          return yield* Effect.failCause(
                            Cause.fromReasons<never>(
                              outcome.cause.reasons.filter(Cause.isInterruptReason),
                            ),
                          );
                        }
                        // The exact child Exit stays in the private completion
                        // value. An unexpected cause is never forwarded to a
                        // wider error channel or a raw diagnostic.
                        paidOutcomeUncertain = true;
                        if (transientRecoverySubmissions.get(threadId) === inFlight) {
                          cancelPreparedOnExit = true;
                          signalCoordinator();
                        }
                      }
                    }).pipe(
                      Effect.catchCause((cause) =>
                        Cause.hasInterruptsOnly(cause)
                          ? Effect.failCause(
                              Cause.fromReasons<never>(
                                cause.reasons.filter(Cause.isInterruptReason),
                              ),
                            )
                          : Effect.gen(function* () {
                              // Provider errors can contain private data. Publish only
                              // fixed reconciliation state, and retire solely the exact
                              // reservation; never forward an arbitrary raw cause.
                              paidOutcomeUncertain = true;
                              if (transientRecoverySubmissions.get(threadId) === inFlight) {
                                cancelPreparedOnExit = true;
                                signalCoordinator();
                              }
                            }),
                      ),
                      Effect.ensuring(Deferred.succeed(paidDone, undefined).pipe(Effect.asVoid)),
                    ),
                  });
                }),
              );
              // Remain the owner until the worker has either consumed the
              // one-use permit or rejected a stale handoff.
              yield* Deferred.await(paidDone);
              yield* report(paidOutcomeUncertain ? "uncertain" : "retired", pollAttempt);
              return undefined;
            }
            if (phase?.state === "consumed") {
              yield* report("uncertain", pollAttempt);
              return undefined;
            }
            if (phase?.state === "retired") {
              yield* report("retired", pollAttempt);
              return undefined;
            }
            yield* report(
              phase?.state === "unavailable" ? "uncertain" : (phase?.state ?? "uncertain"),
              pollAttempt,
            );
            const delay = codexTransientRecoveryDelayMs(
              Math.min(30, pollAttempt),
              yield* Random.next,
            );
            pollAttempt = Math.min(30, pollAttempt + 1);
            yield* Effect.sleep(delay);
            if (!(yield* permitted()) || !currentIntent(yield* resolveThread(threadId)))
              return undefined;
            if (phase?.state === "retryable") {
              if (!Number.isSafeInteger(sequence + 1)) return undefined;
              sequence += 1;
              yield* report("preparing", pollAttempt);
              if (!(yield* permitted()) || !currentIntent(yield* resolveThread(threadId)))
                return undefined;
              const retry = yield* Effect.exit(
                prepare({
                  attemptId: claimOwnerId,
                  preparationSequence: sequence,
                  request: prepared.request,
                  continuationToken: phase.continuationToken,
                }),
              );
              phase = Exit.isSuccess(retry) ? retry.value : undefined;
            } else {
              const observed = yield* Effect.exit(read(lookup));
              phase = Exit.isSuccess(observed) ? observed.value : undefined;
            }
          }
        }).pipe(
          Effect.onExit((outcome) =>
            Effect.gen(function* () {
              // Fence queued handoffs synchronously on every coordinator exit,
              // including scope shutdown, before any cleanup can suspend. A
              // matching control barrier retains its own exact entry reference.
              if (transientRecoverySubmissions.get(threadId) === inFlight) {
                // Every exit owns cleanup, even without a human control. Keep
                // later same-thread commands behind this exact cleanup, but
                // never displace a barrier already owned by another attempt.
                if (!transientRecoveryControlBarriers.has(threadId))
                  transientRecoveryControlBarriers.set(threadId, inFlight);
                transientRecoverySubmissions.delete(threadId);
              }
              // Signal the exact paid child before private cancellation can
              // join it. Fork setup is a short uninterruptible lease, not a
              // provider operation or a projection/database read.
              if (paidStarting) {
                yield* Deferred.await(paidSetupDone);
                if (paidStarted) signalPaid();
              }
              // Revoke exact private authority before any database read or
              // diagnostic dispatch: shutdown and a failing projection must
              // not strand an unused permit. The private CAS cannot close a
              // paid root or a later, unrelated owner.
              const cancellation = yield* Effect.exit(
                providerService.cancelFailedRootRecovery!(lookup),
              );
              const current = yield* Effect.exit(
                Effect.gen(function* () {
                  return (yield* permitted()) && currentIntent(yield* resolveThread(threadId));
                }),
              );
              // This is an intent marker, never proof of native closure. A
              // failed classification/cleanup remains honestly uncertain.
              if (Exit.isFailure(current) || Exit.isFailure(cancellation))
                yield* report("uncertain", pollAttempt);
              else if (!current.value) yield* report("retired", pollAttempt);
              else if (cancelPreparedOnExit || Exit.isFailure(outcome))
                yield* report("uncertain", pollAttempt);
            }),
          ),
        );
      });
      // The immutable claim is consumed even on timeout/unknown ACK. Native's
      // final semaphore checks exact failed root/generation again before I/O.
      const submission = (
        owner: Extract<
          import("@cafecode/contracts").ProviderFailedRootRecoveryPreparation,
          { state: "prepared" }
        >,
      ) =>
        Effect.gen(function* () {
          if (transientRecoverySubmissions.get(threadId) !== inFlight || !(yield* permitted()))
            return;
          return yield* sendPreparedProviderTurn({
            ...prepared,
            request: {
              ...prepared.request,
              preparedFailedRootRecovery: {
                attemptId: claimOwnerId,
                preparationSequence: owner.preparationSequence,
                requestCommitment: owner.requestCommitment,
                permit: owner.permit,
              },
            },
          })
            .pipe(Effect.timeout("30 seconds"))
            .pipe(
              Effect.flatMap((turn) =>
                Effect.gen(function* () {
                  if (turn === undefined) return;
                  const replacement = turn.recoverySession;
                  if (
                    turn.threadId !== threadId ||
                    turn.deliveryKind === "steer" ||
                    turn.clientCorrelationId !== undefined ||
                    turn.turnId === recovery.turnId ||
                    replacement === undefined ||
                    replacement.previousSubagentRuntimeId !== transient.subagentRuntimeId ||
                    replacement.subagentRuntimeId === transient.subagentRuntimeId ||
                    replacement.providerThreadId !==
                      prepared.request.expectedFailedRoot?.providerThreadId
                  ) {
                    return yield* new ProviderAdapterRequestError({
                      provider: "Codex",
                      method: "thread.turn.start",
                      detail:
                        "Codex continuation acceptance did not match the owned recovery request.",
                    });
                  }
                  const acceptedAt = DateTime.formatIso(yield* DateTime.now);
                  const receiptId = codexTransientAcceptanceCommandId(threadId, turn.turnId);
                  // Persist ACK truth before projection reconciliation. A root that has
                  // already failed must remain terminal while its next marker can now
                  // derive the authenticated, non-resetting chain from this receipt.
                  yield* orchestrationEngine.dispatch({
                    type: "thread.activity.append",
                    commandId: CommandId.make(receiptId),
                    threadId,
                    activity: {
                      id: EventId.make(receiptId),
                      kind: "runtime.warning",
                      tone: "info",
                      summary: "Codex continuation accepted",
                      turnId: turn.turnId,
                      payload: {
                        recovery: "codex-transient-continuation-accepted",
                        recoveryIntentSequence: event.sequence,
                        attemptOwnerId,
                        providerInstanceId: transient.providerInstanceId,
                        subagentRuntimeId: replacement.subagentRuntimeId,
                        previousSubagentRuntimeId: transient.subagentRuntimeId,
                        nativeConversationCommitment: codexRecoveryConversationCommitment({
                          threadId,
                          providerInstanceId: transient.providerInstanceId,
                          providerThreadId: replacement.providerThreadId,
                        }),
                      },
                      createdAt: acceptedAt,
                    },
                    createdAt: acceptedAt,
                  });
                  // ACK is acceptance, not a liveness signal. The native root may have
                  // failed/completed before the RPC reply, and owner confirmation must
                  // retain that terminal observation/timestamp for ingestion's CAS.
                  const acknowledgedLive = yield* providerService.listSessions().pipe(
                    Effect.map((sessions) => sessions.find((entry) => entry.threadId === threadId)),
                    Effect.catchCause((cause) =>
                      Cause.hasInterruptsOnly(cause)
                        ? Effect.failCause(cause)
                        : Effect.succeed(undefined),
                    ),
                  );
                  // Retire old materialization evidence even when the old projection
                  // survives until this ACK. Missing new proof remains unknown;
                  // null is preserved only when the new owner actually reported it.
                  const observedSession =
                    acknowledgedLive === undefined
                      ? undefined
                      : {
                          threadId,
                          providerName: acknowledgedLive.provider,
                          providerInstanceId: acknowledgedLive.providerInstanceId,
                          runtimeMode: acknowledgedLive.runtimeMode,
                          subagentRuntimeId: acknowledgedLive.subagentRuntimeId,
                          ...(acknowledgedLive.maxConcurrentSubagents !== undefined
                            ? { maxConcurrentSubagents: acknowledgedLive.maxConcurrentSubagents }
                            : {}),
                          ...(acknowledgedLive.codexContextWindowOverride !== undefined
                            ? {
                                codexContextWindowOverride:
                                  acknowledgedLive.codexContextWindowOverride,
                              }
                            : {}),
                          ...(acknowledgedLive.codexAutoCompactTokenLimit !== undefined
                            ? {
                                codexAutoCompactTokenLimit:
                                  acknowledgedLive.codexAutoCompactTokenLimit,
                              }
                            : {}),
                        };
                  if (
                    (yield* permitted()) &&
                    acknowledgedLive?.provider === "codex" &&
                    acknowledgedLive.providerInstanceId === transient.providerInstanceId &&
                    acknowledgedLive.subagentRuntimeId === replacement.subagentRuntimeId &&
                    acknowledgedLive.status === "running" &&
                    acknowledgedLive.activeTurnId === turn.turnId &&
                    acknowledgedLive.codexRootTurnFailure?.turnId !== turn.turnId
                  ) {
                    const current = yield* resolveThread(threadId);
                    if (current?.session == null || observedSession === undefined) return;
                    // Receipt authentication and control ordering are repeated by
                    // the engine in the same admission worker as Stop/new input.
                    // An earlier permitted() or inventory read is not a lock.
                    yield* orchestrationEngine.dispatch({
                      type: "thread.session.set",
                      commandId: CommandId.make(`${receiptId}:associate-running-root`),
                      threadId,
                      expectedSessionLifecycle: sessionLifecycleSnapshot(current.session),
                      expectedSubagentRuntimeId: current.session.subagentRuntimeId ?? null,
                      codexRecoveryAccepted: {
                        turnId: turn.turnId,
                        previousTurnId: recovery.turnId,
                        messageId: message.id,
                        intentSequence: event.sequence,
                        requestedAt: event.payload.createdAt,
                      },
                      session: {
                        ...observedSession,
                        status: "running",
                        activeTurnId: turn.turnId,
                        lastError: null,
                        updatedAt: acceptedAt,
                      },
                      createdAt: acceptedAt,
                    });
                  } else if (
                    acknowledgedLive?.provider === "codex" &&
                    acknowledgedLive.providerInstanceId === transient.providerInstanceId &&
                    acknowledgedLive.subagentRuntimeId === replacement.subagentRuntimeId &&
                    acknowledgedLive.status === "ready" &&
                    acknowledgedLive.activeTurnId === undefined &&
                    acknowledgedLive.codexRootTurnFailure?.turnId === turn.turnId &&
                    acknowledgedLive.codexRootTurnFailure.providerThreadId ===
                      prepared.request.expectedFailedRoot?.providerThreadId &&
                    (yield* permitted())
                  ) {
                    const proof = acknowledgedLive.codexRootTurnFailure;
                    const current = yield* resolveThread(threadId);
                    if (
                      current?.latestTurn?.turnId !== turn.turnId ||
                      current.latestTurn.state !== "error" ||
                      current.session?.status !== "ready" ||
                      current.session.activeTurnId !== null ||
                      current.session.updatedAt !== proof.observedAt
                    ) {
                      if (current?.session == null) return;
                      // Some roots fail before any turn.started notification. A
                      // positive exact ACK plus fresh private failure proof binds
                      // only this admitted request directly to its error outcome.
                      // The engine reauthenticates the receipt, saved-message
                      // binding and controls atomically with this lifecycle CAS.
                      yield* orchestrationEngine.dispatch({
                        type: "thread.session.set",
                        commandId: CommandId.make(`${receiptId}:associate-failed-root`),
                        threadId,
                        expectedSessionLifecycle: sessionLifecycleSnapshot(current.session),
                        expectedSubagentRuntimeId: current.session.subagentRuntimeId ?? null,
                        codexFailedRoot: {
                          turnId: turn.turnId,
                          previousTurnId: recovery.turnId,
                          messageId: message.id,
                          intentSequence: event.sequence,
                          requestedAt: event.payload.createdAt,
                          completedAt: proof.observedAt,
                        },
                        session: {
                          ...observedSession!,
                          status: "ready",
                          activeTurnId: null,
                          lastError: "Codex continuation failed.",
                          updatedAt: proof.observedAt,
                        },
                        createdAt: proof.observedAt,
                      });
                    }
                    const associated = yield* resolveThread(threadId);
                    if (
                      (yield* permitted()) &&
                      proof.category !== undefined &&
                      associated?.latestTurn?.turnId === turn.turnId &&
                      associated.latestTurn.state === "error" &&
                      associated.session?.status === "ready" &&
                      associated.session.updatedAt === proof.observedAt &&
                      associated.session.providerInstanceId === transient.providerInstanceId &&
                      associated.session.subagentRuntimeId === replacement.subagentRuntimeId
                    ) {
                      yield* orchestrationEngine.dispatch({
                        type: "thread.activity.append",
                        commandId: CommandId.make(`${receiptId}:failed-root`),
                        threadId,
                        activity: {
                          id: EventId.make(`${receiptId}:failed-root`),
                          kind: "runtime.warning",
                          tone: "info",
                          summary: "Reconnecting after a transient provider failure",
                          turnId: turn.turnId,
                          payload: buildCodexTransientFailureMarkerPayload({
                            providerInstanceId: transient.providerInstanceId,
                            subagentRuntimeId: replacement.subagentRuntimeId,
                            sessionUpdatedAt: proof.observedAt,
                          }),
                          createdAt: proof.observedAt,
                        },
                        createdAt: proof.observedAt,
                      });
                    }
                  } else {
                    // ACK truth is durable, but an unavailable/different owner
                    // cannot certify the current native lifecycle. Stop the old
                    // countdown without claiming a new running/failed turn; a
                    // later exact owner event may still reconcile this receipt.
                    return yield* new ProviderAdapterRequestError({
                      provider: "Codex",
                      method: "thread.turn.start",
                      detail: "Codex continuation lifecycle needs reconciliation.",
                    });
                  }
                  yield* recordAcceptedTurnConfiguration(prepared, turn);
                  transientRecoveryContexts.delete(threadId);
                }),
              ),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.gen(function* () {
                      paidOutcomeUncertain = true;
                      // This is an operational reconciliation notice, not execution on
                      // the already-terminal root. The immutable claim remains consumed
                      // and an unknown/contradictory ACK can never authorize a resend.
                      yield* orchestrationEngine.dispatch({
                        type: "thread.activity.append",
                        commandId: CommandId.make(
                          `server:codex-transient-uncertain:${event.sequence}`,
                        ),
                        threadId,
                        activity: {
                          id: EventId.make(`codex-transient-uncertain:${event.sequence}`),
                          kind: "runtime.warning",
                          tone: "info",
                          summary: "Codex recovery needs reconciliation",
                          turnId: recovery.turnId,
                          payload: {
                            recovery: "codex-transient-recovery-uncertain",
                            providerInstanceId: transient.providerInstanceId,
                            subagentRuntimeId: transient.subagentRuntimeId,
                            sessionUpdatedAt: recovery.sessionUpdatedAt,
                          },
                          createdAt: now,
                        },
                        createdAt: now,
                      });
                    }),
              ),
            );
        });
      // Preparation owns no paid I/O and is scoped independently of the
      // global worker. Its exact cancellation/cleanup is retained per thread.
      transientRecoverySubmissions.set(threadId, inFlight);
      const coordinator = yield* Effect.forkScoped(
        prepareAndSend.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logWarning("Codex private preparation failed"),
          ),
          Effect.ensuring(
            Effect.gen(function* () {
              // A queued but unstarted handoff is already ahead of deferred
              // controls and will reject the revoked owner. Only a started paid
              // child must join; its worker-owned finalizer settles this gate,
              // including on shutdown. Never await an unstarted queue item during
              // scope shutdown, when no worker may remain to dequeue it.
              if (paidStarting) {
                yield* Deferred.await(paidSetupDone);
                if (paidStarted) {
                  // Scope finalizers may run in LIFO order. Signal the exact paid
                  // child and join its actual Exit before the worker settlement.
                  signalPaid();
                  yield* Deferred.await(paidExit);
                  yield* Deferred.await(paidDone);
                }
              }
              if (transientRecoverySubmissions.get(threadId) === inFlight)
                transientRecoverySubmissions.delete(threadId);
              const barrier = transientRecoveryControlBarriers.get(threadId);
              if (barrier !== inFlight) return;
              // Keep the barrier installed while human controls are admitted.
              // A retry must not be re-enqueued under this same barrier: the
              // worker would immediately defer it into this FIFO again. Retain
              // retries privately until the exact barrier is cleared, so no
              // new coordinator can overtake held human controls or cleanup.
              const deferredRetries: RuntimeRecoveryRetry[] = [];
              while (true) {
                const next = inFlight.pendingControls.shift();
                if (next === undefined) {
                  if (transientRecoveryControlBarriers.get(threadId) !== inFlight) return;
                  transientRecoveryControlBarriers.delete(threadId);
                  for (const retry of deferredRetries) yield* worker.enqueue(retry);
                  return;
                }
                if ("_tag" in next) deferredRetries.push(next);
                else yield* enqueueProviderIntentEvent(next);
              }
            }),
          ),
        ),
      );
      signalCoordinator = () => coordinator.interruptUnsafe();
      if (transientRecoverySubmissions.get(threadId) !== inFlight) yield* inFlight.cancel;
    },
  );

  const processRuntimeLoss = Effect.fn("processRuntimeLoss")(function* (event: RuntimeLossEvent) {
    if (readRecord(event.payload.activity.payload)?.recovery === "codex-transient-root-failed") {
      yield* processCodexTransientFailure(event);
      return;
    }
    const activity = event.payload.activity;
    const payload = readRecord(activity.payload);
    const turnId = activity.turnId;
    const sessionUpdatedAt = payload?.sessionUpdatedAt;
    if (turnId === null || typeof sessionUpdatedAt !== "string") return;
    const runtimeRecovery = { sourceEventSequence: event.sequence, turnId, sessionUpdatedAt };
    const threadId = event.payload.threadId;
    if (!(yield* readRuntimeRecoveryBarrier({ ...runtimeRecovery, threadId }))) return;
    const thread = yield* resolveThread(threadId);
    if (
      thread === undefined ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.session?.status !== "stopped" ||
      thread.session.runtimeMode !== thread.runtimeMode ||
      thread.session.updatedAt !== sessionUpdatedAt ||
      thread.latestTurn?.turnId !== turnId
    )
      return;

    const savedInputs = thread.activities
      .filter((entry) => entry.kind === "provider.turn.steer.failed" && entry.turnId === turnId)
      .map((entry) => readRecord(entry.payload))
      .filter(
        (entry) =>
          entry?.retryableFollowUp === true &&
          entry.recoveryBarrier === "provider-liveness-unknown" &&
          typeof entry.messageId === "string" &&
          typeof entry.intentSequence === "number",
      );
    let savedInput: (typeof savedInputs)[number] | undefined;
    for (const candidate of savedInputs.slice(-16).toReversed()) {
      if (candidate === undefined) continue;
      const intentSequence = candidate.intentSequence as number;
      const messageId = MessageId.make(candidate.messageId as string);
      const barriers = yield* projectionSnapshotQuery.getCodexSteerIntentRecoveryBarriers({
        sequence: intentSequence,
        threadId,
        messageId,
        expectedTurnId: turnId,
      });
      if (
        !barriers.intentVerified ||
        barriers.interruptRequested ||
        barriers.sessionStopRequested ||
        barriers.newerTurnRequested
      )
        continue;
      const settlement = yield* sql<{ readonly settled: number }>`
        WITH suffix AS MATERIALIZED (
          SELECT event_type, actor_kind, payload_json FROM orchestration_events
          WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
            AND sequence > ${intentSequence}
          ORDER BY sequence ASC LIMIT 257
        )
        SELECT ((SELECT COUNT(*) FROM suffix) > 256 OR EXISTS (
          SELECT 1 FROM suffix WHERE (
              (event_type = 'thread.message-sent' AND json_extract(payload_json, '$.messageId') = ${messageId})
              OR (event_type = 'thread.activity-appended' AND actor_kind = 'server'
                AND json_extract(payload_json, '$.activity.payload.messageId') = ${messageId}
                AND json_extract(payload_json, '$.activity.kind') IN (
                  'provider.turn.steer.accepted', 'provider.turn.steer.recovered', 'provider.turn.steer.delivered'
                ))
            ) LIMIT 1
        )) AS settled
      `;
      if (settlement[0]?.settled === 1) continue;
      savedInput = candidate;
      break;
    }
    const savedMessage =
      savedInput === undefined
        ? undefined
        : thread.messages.find(
            (entry) => entry.role === "user" && entry.id === savedInput.messageId,
          );
    // This stable ID is bound to a server event sequence, not provider text.
    // Command receipts collapse event replay and a reconnecting renderer's
    // competing saved-message retry is fenced by ordinary message admission.
    yield* orchestrationEngine.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(`server:runtime-recovery:${threadId}:${event.sequence}`),
      threadId,
      message: {
        messageId:
          savedMessage?.id ?? MessageId.make(`runtime-recovery:${threadId}:${event.sequence}`),
        role: "user",
        text:
          savedMessage?.text ??
          "The provider connection was interrupted. Continue the unfinished request from the saved session state. Check existing work before repeating any actions.",
        attachments: savedMessage?.attachments ?? [],
      },
      modelSelection: thread.modelSelection,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      runtimeRecovery,
      createdAt: DateTime.formatIso(yield* DateTime.now),
    });
  });

  const processScheduledFollowUpStart = Effect.fn("processScheduledFollowUpStart")(function* (
    event: Extract<
      ProviderIntentEvent,
      { type: "thread.turn-start-requested" | "thread.turn-steer-requested" }
    >,
  ) {
    const scheduled = event.payload.scheduledFollowUp;
    if (scheduled === undefined) return;
    const threadId = event.payload.threadId;

    const settle = (state: "skipped" | "failed" | "unknown", errorCode: string, detail: string) =>
      Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql.withTransaction(
          Effect.gen(function* () {
            // A late preparation/ACK failure must never overwrite a terminal
            // result already reconciled from its exact native provider turn.
            const updated = yield* sql<{ readonly id: string }>`
              UPDATE scheduled_followup_runs
              SET state = ${state}, completed_at = ${now}, error_code = ${errorCode}
              WHERE id = ${scheduled.runId} AND thread_id = ${threadId}
                AND schedule_id = ${scheduled.scheduleId} AND revision = ${scheduled.revision}
                AND intent_sequence = ${event.sequence} AND state = 'dispatching'
                AND (${state} = 'unknown' OR attempt_at IS NULL)
              RETURNING id
            `;
            if (updated.length > 0 && state !== "skipped") {
              yield* sql`
                UPDATE scheduled_followups
                SET state = 'needs_attention', next_run_at = NULL, updated_at = ${now}
                WHERE id = ${scheduled.scheduleId} AND thread_id = ${threadId}
                  AND revision = ${scheduled.revision} AND state = 'active'
              `;
            }
          }),
        );
        // A reminder doesn't own the foreground turn. Never interrupt it or
        // mark its session failed if delivery of the reminder is uncertain.
        if (event.type === "thread.turn-steer-requested") {
          yield* appendProviderDiagnosticActivity({
            threadId,
            kind: "provider.schedule.steer.unconfirmed",
            summary:
              state === "unknown" ? "Scheduled delivery unconfirmed" : "Scheduled steer skipped",
            detail,
            turnId: event.payload.expectedTurnId,
            createdAt: now,
            tone: state === "skipped" ? "info" : "error",
          }).pipe(Effect.ignore);
          return;
        }
        // Reuse the exact-intent/lifecycle compare-and-set used by ordinary
        // startup failures. Stop or newer user input always wins over cleanup.
        yield* setThreadSessionErrorOnTurnStartFailure({
          threadId,
          intentSequence: event.sequence,
          detail,
        });
      });

    // A replayed event can encounter the immutable attempt boundary after a
    // crash but before its ACK was persisted. That is not revocation proof:
    // never turn it into a skipped/reusable occurrence or enable the next tick.
    const [priorRun] = yield* sql<{ state: string; attempt_at: string | null }>`
      SELECT state, attempt_at FROM scheduled_followup_runs
      WHERE id = ${scheduled.runId} AND schedule_id = ${scheduled.scheduleId}
        AND thread_id = ${threadId} AND revision = ${scheduled.revision}
        AND intent_sequence = ${event.sequence}
    `;
    if (priorRun?.state !== "dispatching") return;
    if (priorRun.attempt_at !== null) {
      yield* settle(
        "unknown",
        "acceptance-unknown",
        "Scheduled follow-up acceptance could not be confirmed. It was not resent.",
      );
      return;
    }
    if (
      !(yield* isScheduledFollowUpAuthorized(event).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      ))
    ) {
      yield* settle(
        "skipped",
        "admission-revoked",
        "Scheduled follow-up was cancelled before starting.",
      );
      return;
    }
    const thread = yield* resolveThread(threadId);
    const message = thread?.messages.find((entry) => entry.id === event.payload.messageId);
    if (thread === undefined || message?.role !== "user") {
      yield* settle(
        "failed",
        "preparation-failed",
        "Scheduled follow-up could not prepare its saved input.",
      );
      return;
    }

    if (event.type === "thread.turn-steer-requested") {
      const target = scheduled.steerTarget;
      if (
        !target ||
        target.turnId !== event.payload.expectedTurnId ||
        !(yield* canSteerScheduledTurn(providerService, threadId, target)) ||
        !(yield* verifyScheduledFollowUpDispatch(event).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        ))
      ) {
        yield* settle(
          "skipped",
          "admission-revoked",
          "The active turn or schedule changed before delivery.",
        );
        return;
      }
      // Only the single winner may call the provider. Keep Stop responsive
      // while the adapter waits for its ACK. On shutdown the attempt remains
      // spent and recovery will mark it unconfirmed without resending.
      yield* Effect.gen(function* () {
        const accepted = yield* providerService
          .steerTurn({
            threadId,
            expectedTurnId: target.turnId,
            input: message.text,
            messageId: message.id,
            intentSequence: event.sequence,
            inputOrigin: "scheduled",
            scheduledTarget: target,
          })
          .pipe(Effect.matchCause({ onFailure: () => undefined, onSuccess: (value) => value }));
        if (accepted?.threadId !== threadId || accepted.turnId !== target.turnId) {
          yield* settle(
            "unknown",
            "acceptance-unknown",
            "Scheduled steer acceptance could not be confirmed. It was not resent.",
          );
          return;
        }
        // A steer completes at acceptance. The root reply and notifications
        // belong to the original turn. Never parse it as the schedule's report.
        const now = DateTime.formatIso(yield* DateTime.now);
        const updated = yield* sql<{ id: string }>`
          UPDATE scheduled_followup_runs
          SET state = 'completed', turn_id = ${target.turnId}, started_at = attempt_at,
            completed_at = ${now}, error_code = NULL
          WHERE id = ${scheduled.runId} AND thread_id = ${threadId}
            AND schedule_id = ${scheduled.scheduleId} AND revision = ${scheduled.revision}
            AND intent_sequence = ${event.sequence} AND message_id = ${message.id}
            AND command_id = ${event.commandId} AND delivery_kind = 'steer'
            AND attempt_at IS NOT NULL AND state IN ('dispatching', 'unknown') RETURNING id`;
        if (updated.length !== 1) return;
        // A presentation receipt also wakes the ordinary follow-up queue if
        // the root completed while the acknowledgement was in flight.
        yield* appendProviderDiagnosticActivity({
          threadId,
          kind: "provider.schedule.steer.accepted",
          summary: "Scheduled steer accepted",
          detail: "The provider accepted this follow-up for the active turn.",
          turnId: target.turnId,
          createdAt: now,
        });
      }).pipe(
        Effect.catchCause(() =>
          Effect.logWarning("Scheduled steer settlement could not be recorded."),
        ),
        Effect.forkIn(reactorScope),
      );
      return;
    }

    const prepared = yield* Effect.gen(function* () {
      const before = (yield* providerService.listSessions()).find(
        (session) => session.threadId === threadId,
      );
      if (before !== undefined && hasActiveSubagentSessionWork(before)) {
        return undefined;
      }
      const request = yield* buildSendTurnRequestForThread({
        threadId,
        messageId: message.id,
        intentSequence: event.sequence,
        messageText: message.text,
        attachments: message.attachments ?? [],
        modelSelection: event.payload.modelSelection ?? thread.modelSelection,
        allowActiveTurnSteerFallback: false,
        rememberModelSelection: false,
        inputOrigin: "scheduled",
        createdAt: event.payload.createdAt,
        thread,
      });
      // Native resume may itself restore live work. It has precedence over a
      // clock tick, even if the earlier projection legitimately looked idle.
      const after = (yield* providerService.listSessions()).find(
        (session) => session.threadId === threadId,
      );
      return after !== undefined && hasActiveSubagentSessionWork(after) ? undefined : request;
    }).pipe(
      Effect.matchCause({
        onFailure: () => ({ failed: true }) as const,
        onSuccess: (value) => value,
      }),
    );

    if (prepared === undefined) {
      yield* settle(
        "skipped",
        "runtime-busy",
        "Scheduled follow-up skipped because this chat is already working.",
      );
      return;
    }
    if ("failed" in prepared) {
      yield* settle(
        "failed",
        "preparation-failed",
        "Scheduled follow-up could not prepare the provider. Review it before resuming.",
      );
      return;
    }
    // This durable CAS binds the exact occurrence, revision, admitted intent,
    // current user controls and one pre-I/O attempt. A crash or lost ACK after
    // this boundary is deliberately not a fresh scheduled prompt on restart.
    if (
      !(yield* verifyScheduledFollowUpDispatch(event).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      ))
    ) {
      const [competingRun] = yield* sql<{ attempt_at: string | null }>`
        SELECT attempt_at FROM scheduled_followup_runs
        WHERE id = ${scheduled.runId} AND schedule_id = ${scheduled.scheduleId}
          AND thread_id = ${threadId} AND revision = ${scheduled.revision}
          AND intent_sequence = ${event.sequence} AND state = 'dispatching'
      `;
      if (competingRun?.attempt_at !== null && competingRun?.attempt_at !== undefined) {
        yield* settle(
          "unknown",
          "acceptance-unknown",
          "Scheduled follow-up acceptance could not be confirmed. It was not resent.",
        );
      } else {
        yield* settle(
          "skipped",
          "admission-revoked",
          "Scheduled follow-up was cancelled before starting.",
        );
      }
      return;
    }
    // Stay on the existing serial provider worker. In particular, do not use
    // ordinary turn-start's active-turn recovery, fallback steering, inferred
    // completion, retry timers or runtime-loss continuation for this request.
    const accepted = yield* sendPreparedProviderTurn(prepared).pipe(
      Effect.matchCause({ onFailure: () => undefined, onSuccess: (turn) => turn }),
    );
    if (
      accepted === undefined ||
      accepted.deliveryKind === "steer" ||
      accepted.clientCorrelationId !== undefined
    ) {
      yield* settle(
        "unknown",
        "acceptance-unknown",
        "Scheduled follow-up acceptance could not be confirmed. It was not resent.",
      );
      return;
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    // Only the winner of the pre-I/O CAS reaches this ACK. Another observer
    // may have conservatively marked its in-flight receipt unknown; exact
    // positive acceptance can still bind the native turn without resuming a
    // paused/needs-attention schedule or changing any terminal run outcome.
    yield* sql`
      UPDATE scheduled_followup_runs
      SET turn_id = ${accepted.turnId}, state = 'running', started_at = ${now},
        completed_at = NULL, error_code = NULL
      WHERE id = ${scheduled.runId} AND thread_id = ${threadId}
        AND schedule_id = ${scheduled.scheduleId} AND revision = ${scheduled.revision}
        AND intent_sequence = ${event.sequence} AND state IN ('dispatching', 'unknown')
        AND message_id = ${event.payload.messageId} AND command_id = ${event.commandId}
        AND (turn_id IS NULL OR turn_id = ${accepted.turnId})
        AND attempt_at IS NOT NULL
    `;
    yield* markThreadRunningFromSendTurnResult({
      threadId,
      turnId: accepted.turnId,
      createdAt: event.payload.createdAt,
      expectedTurnStartIntentSequence: event.sequence,
      // Startup reconciliation may have retired the provisional NULL-turn
      // row. Bind the actual ACK to the original immutable occurrence even
      // when a native running event already materialized this same turn.
      pendingMessageId: event.payload.messageId,
    }).pipe(Effect.catchIf(isSupersededSessionLifecycle, () => Effect.void));
    yield* recordAcceptedTurnConfiguration(prepared, accepted);
  });

  const processRuntimeRecoveryStart = Effect.fn("processRuntimeRecoveryStart")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>,
    attempt: number,
    delayElapsed = false,
  ) {
    const recovery = event.payload.runtimeRecovery;
    if (recovery === undefined) return;
    if (recovery.codexTransientFailure !== undefined) {
      yield* processCodexTransientRecoveryStart(event, attempt, delayElapsed);
      return;
    }
    const threadId = event.payload.threadId;
    const permitted = () =>
      readRuntimeRecoveryBarrier({
        ...recovery,
        threadId,
        recoveryIntentSequence: event.sequence,
      });
    if (!(yield* permitted())) return;
    const thread = yield* resolveThread(threadId);
    if (
      thread === undefined ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.runtimeMode !== event.payload.runtimeMode ||
      thread.interactionMode !== event.payload.interactionMode
    )
      return;
    const message = thread.messages.find((entry) => entry.id === event.payload.messageId);
    if (message?.role !== "user") return;

    // This immutable pre-I/O outbox boundary survives a crash after the
    // provider accepts but before Cafe can persist its ACK. Never retry that
    // ambiguity as fresh work. Ordinary transport retries retain their own
    // idempotency; this policy only retries session preparation, not paid sends.
    const attemptCommandId = CommandId.make(`server:runtime-recovery-attempt:${event.sequence}`);
    const attempted = yield* sql<{ readonly present: number }>`
      SELECT 1 AS present FROM orchestration_events
      WHERE command_id = ${attemptCommandId} LIMIT 1
    `;
    if (attempted.length > 0) return;

    const prepared = yield* Effect.gen(function* () {
      const before = (yield* providerService.listSessions()).find(
        (entry) => entry.threadId === threadId,
      );
      if (before?.status === "running" && before.activeTurnId !== undefined) {
        return { request: undefined, live: before };
      }
      const request = yield* buildSendTurnRequestForThread({
        threadId,
        messageId: message.id,
        intentSequence: event.sequence,
        messageText: message.text,
        attachments: message.attachments ?? [],
        modelSelection: event.payload.modelSelection ?? thread.modelSelection,
        allowActiveTurnSteerFallback: false,
        createdAt: event.payload.createdAt,
        thread,
      });
      // A failed second read is just as inconclusive as a failed first read.
      // Keep both within the pre-send retry boundary.
      const live = (yield* providerService.listSessions()).find(
        (entry) => entry.threadId === threadId,
      );
      return { request, live };
    }).pipe(Effect.matchCause({ onFailure: () => undefined, onSuccess: (result) => result }));
    if (prepared === undefined) {
      // Backoff is outside the global serial worker so Stop and unrelated
      // tasks never wait for a reconnect timer. Each wakeup rechecks durable
      // user intent and the same immutable attempt marker before doing I/O.
      if (yield* permitted()) {
        const delayMs = runtimeRecoveryPreparationDelayMs(attempt);
        yield* Effect.logWarning("provider runtime recovery awaiting reconnect", {
          attempt,
          delayMs,
        });
        yield* Effect.sleep(delayMs).pipe(
          Effect.andThen(
            worker.enqueue({ _tag: "runtime-recovery-retry", event, attempt: attempt + 1 }),
          ),
          Effect.forkScoped,
        );
      }
      return;
    }
    if (!(yield* permitted())) return;
    // Native resume can itself restore a live turn (notably provider goals).
    // Its work wins; never inject a continuation into that already-live turn.
    const live = prepared.live;
    if (live?.status === "running" && live.activeTurnId !== undefined) {
      yield* markThreadRunningFromSendTurnResult({ threadId, turnId: live.activeTurnId });
      return;
    }
    if (prepared.request === undefined) return;
    const now = DateTime.formatIso(yield* DateTime.now);
    // Different backends can briefly share the same durable intent. A stable
    // receipt alone deduplicates the marker, not the subsequent external I/O.
    // Bind this attempt to a fresh owner nonce, then read back the winner.
    const attemptOwnerId = crypto.randomUUID();
    yield* orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: attemptCommandId,
      threadId,
      activity: {
        id: EventId.make(`runtime-recovery-attempt:${event.sequence}`),
        kind: "runtime.warning",
        tone: "info",
        summary: "Continuing interrupted provider work",
        turnId: recovery.turnId,
        payload: {
          recovery: "provider-runtime-continuation-attempted",
          sourceEventSequence: recovery.sourceEventSequence,
          attemptOwnerId,
        },
        createdAt: now,
      },
      createdAt: now,
    });
    const winningAttempt = yield* sql<{ readonly ownerId: string | null }>`
      SELECT json_extract(payload_json, '$.activity.payload.attemptOwnerId') AS ownerId
      FROM orchestration_events WHERE command_id = ${attemptCommandId}
        AND aggregate_kind = 'thread' AND stream_id = ${threadId}
        AND actor_kind = 'server' AND event_type = 'thread.activity-appended'
      LIMIT 1
    `;
    if (winningAttempt[0]?.ownerId !== attemptOwnerId) return;
    if (!(yield* permitted())) return;
    // Keep this bounded submission on the serial worker, rather than forking
    // it behind Stop. A Stop admitted while the ACK is pending is persisted
    // immediately, blocks the late running projection below, and its queued
    // interrupt executes after this submission settles. The daemon's own
    // lifecycle lock retains ordering if the network outcome is uncertain.
    yield* sendPreparedProviderTurn(prepared.request).pipe(
      Effect.timeout("30 seconds"),
      Effect.flatMap((turn) =>
        Effect.gen(function* () {
          if (!(yield* permitted())) {
            yield* recordAcceptedTurnConfiguration(prepared.request, turn);
            return;
          }
          yield* reconcileAcceptedSendTurnResult({
            threadId,
            messageId: message.id,
            intentSequence: event.sequence,
            turn,
            intentCreatedAt: event.payload.createdAt,
          });
          yield* recordAcceptedTurnConfiguration(prepared.request, turn);
        }),
      ),
      Effect.catchCause(() =>
        appendProviderFailureActivity({
          threadId,
          kind: "provider.turn.start.failed",
          summary: "Provider continuation needs reconciliation",
          detail:
            "Cafe reconnected, but could not confirm continuation acceptance. The saved input was not resent to avoid duplicate work.",
          turnId: recovery.turnId,
          createdAt: now,
        }),
      ),
    );
  });

  const processDomainEventSafely = (event: ReactorWork) =>
    ("_tag" in event
      ? event._tag === "codex-prepared-submission"
        ? event.run
        : event._tag === "codex-startup-steer-recovery"
          ? processDomainEvent(event.event).pipe(
              Effect.ensuring(Deferred.succeed(event.complete, undefined)),
            )
          : event._tag === "codex-transient-marker-retry"
            ? processCodexTransientFailure(event.event, event.attempt)
            : processRuntimeRecoveryStart(event.event, event.attempt, event.delayElapsed)
      : isRuntimeLossEvent(event)
        ? processRuntimeLoss(event)
        : processDomainEvent(event as ProviderIntentEvent)
    ).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        return Effect.logWarning("provider command reactor failed to process event", {
          eventType: "_tag" in event ? event._tag : event.type,
          cause: Cause.pretty(cause),
        });
      }),
    );

  const worker: DrainableWorker<ReactorWork> = yield* makeDrainableWorker(processDomainEventSafely);

  const enqueueProviderIntentEvent = Effect.fn("enqueueProviderIntentEvent")(function* (
    event: ProviderIntentEvent,
  ) {
    if (!(yield* claimProviderIntentEvent(event.eventId))) {
      return;
    }
    yield* worker.enqueue(event);
  });

  const dispatchStartupRecoveryCommand = Effect.fn("dispatchStartupRecoveryCommand")(function* (
    command: Parameters<typeof orchestrationEngine.dispatch>[0],
  ) {
    const before = yield* orchestrationEngine.diagnosticsSnapshot;
    const receipt = yield* orchestrationEngine.dispatch(command);
    if (
      (command.type !== "thread.turn.start" && command.type !== "thread.turn.steer") ||
      receipt.sequence > before.commandReadModelSequence
    ) {
      return;
    }

    // A command receipt can survive a crash that happened before the old
    // reactor performed the provider side effect. Redispatch correctly
    // returns the original sequence without republishing on the hot stream;
    // replay that one persisted intent into this process-local worker.
    const persistedIntent = yield* orchestrationEngine
      .readEvents(Math.max(0, receipt.sequence - 1), 1)
      .pipe(Stream.runHead);
    if (
      Option.isSome(persistedIntent) &&
      persistedIntent.value.sequence === receipt.sequence &&
      persistedIntent.value.commandId === command.commandId &&
      (persistedIntent.value.type === "thread.turn-start-requested" ||
        persistedIntent.value.type === "thread.turn-steer-requested")
    ) {
      yield* enqueueProviderIntentEvent(persistedIntent.value);
    }
  });

  const recoverUnsettledCodexSteerIntentsOnStartup = Effect.fn(
    "recoverUnsettledCodexSteerIntentsOnStartup",
  )(function* (upperSequence: number) {
    const candidates = yield* projectionSnapshotQuery.getUnsettledCodexSteerIntentEvents();
    let replayedCount = 0;
    for (const candidate of candidates) {
      // Events committed after the startup boundary already have a live
      // subscriber. A snapshot taken later does not grant replay authority.
      if (candidate.sequence > upperSequence) continue;
      yield* Effect.sleep(1);
      // Stream truncation alone would read and decode a whole SQLite page.
      const persistedIntent = yield* orchestrationEngine
        .readEvents(Math.max(0, candidate.sequence - 1), 1)
        .pipe(Stream.runHead);
      if (
        Option.isNone(persistedIntent) ||
        persistedIntent.value.sequence !== candidate.sequence ||
        persistedIntent.value.type !== "thread.turn-steer-requested" ||
        persistedIntent.value.payload.scheduledFollowUp !== undefined ||
        persistedIntent.value.payload.threadId !== candidate.threadId ||
        persistedIntent.value.payload.messageId !== candidate.messageId ||
        persistedIntent.value.payload.expectedTurnId !== candidate.expectedTurnId ||
        !(yield* claimProviderIntentEvent(persistedIntent.value.eventId))
      )
        continue;
      const complete = yield* Deferred.make<void>();
      // Keep only one recovered intent in the regular ordered worker. Live
      // commands can enter between historical items, while the worker still
      // applies every existing attempt, Stop, and ownership guard.
      yield* worker.enqueue({
        _tag: "codex-startup-steer-recovery",
        event: persistedIntent.value,
        complete,
      });
      yield* Deferred.await(complete);
      replayedCount += 1;
    }
    if (replayedCount > 0) {
      yield* Effect.logWarning("provider command reactor replayed unsettled Codex steer intents", {
        intentCount: replayedCount,
      });
    }
  });

  const recoverUnattemptedScheduledFollowUpsOnStartup = Effect.fn(
    "recoverUnattemptedScheduledFollowUpsOnStartup",
  )(function* () {
    // Receipt deduplication does not republish an already committed intent on
    // the hot stream. Recover only the original pre-I/O occurrence from its
    // indexed ledger: an attempt marker is never permission for another send.
    // A fixed high-water mark excludes new live events, and bounded keyset
    // pages avoid loading the transcript or every schedule into memory.
    const upperSequence = (yield* orchestrationEngine.diagnosticsSnapshot).commandReadModelSequence;
    let afterSequence = 0;
    while (afterSequence < upperSequence) {
      const rows = yield* sql<{
        id: string;
        schedule_id: string;
        revision: number;
        thread_id: string;
        message_id: string;
        intent_sequence: number;
      }>`SELECT id, schedule_id, revision, thread_id, message_id, intent_sequence
        FROM scheduled_followup_runs
        WHERE state = 'dispatching' AND attempt_at IS NULL
          AND intent_sequence > ${afterSequence} AND intent_sequence <= ${upperSequence}
        ORDER BY intent_sequence LIMIT 100`;
      if (rows.length === 0) return;
      for (const row of rows) {
        afterSequence = row.intent_sequence;
        const persisted = yield* orchestrationEngine
          .readEvents(row.intent_sequence - 1, 1)
          .pipe(Stream.runHead);
        if (
          Option.isNone(persisted) ||
          persisted.value.sequence !== row.intent_sequence ||
          (persisted.value.type !== "thread.turn-start-requested" &&
            persisted.value.type !== "thread.turn-steer-requested") ||
          persisted.value.payload.threadId !== row.thread_id ||
          persisted.value.payload.messageId !== row.message_id ||
          persisted.value.payload.scheduledFollowUp?.runId !== row.id ||
          persisted.value.payload.scheduledFollowUp.scheduleId !== row.schedule_id ||
          persisted.value.payload.scheduledFollowUp.revision !== row.revision
        ) {
          continue;
        }
        // The worker rechecks active revision, user controls, provider liveness
        // and the one-shot attempt CAS. Pause during startup still wins.
        yield* enqueueProviderIntentEvent(persisted.value);
      }
      yield* Effect.yieldNow;
    }
  });

  const processEvent = Effect.fn("processEvent")(function* (event: OrchestrationEvent) {
    if (event.type === "thread.activity-appended")
      yield* observeMcpSettlement(event).pipe(
        Effect.catchCause(() =>
          // Receipt storage is presentation, never authority to replay native
          // input or terminate the shared domain-event subscription.
          Effect.logWarning("MCP question resolution notice could not be recorded."),
        ),
      );
    if (
      event.type === "thread.session-stop-requested" ||
      event.type === "thread.deleted" ||
      event.type === "thread.archived" ||
      event.type === "thread.session-set"
    ) {
      for (const [key, state] of mcpSettlements) {
        if (state.event.payload.threadId !== event.payload.threadId) continue;
        if (event.type === "thread.session-set") {
          const session = event.payload.session;
          if (
            session !== null &&
            session.status !== "stopped" &&
            typeof state.owner.subagentRuntimeId === "string" &&
            session.providerName === state.owner.providerName &&
            session.providerInstanceId === state.owner.providerInstanceId &&
            session.subagentRuntimeId === state.owner.subagentRuntimeId
          )
            continue;
        }
        mcpSettlements.delete(key);
      }
    }
    const isExplicitControl =
      (event.type === "thread.turn-start-requested" &&
        event.payload.runtimeRecovery === undefined) ||
      event.type === "thread.turn-steer-requested" ||
      event.type === "thread.turn-interrupt-requested" ||
      event.type === "thread.session-stop-requested" ||
      event.type === "thread.archived" ||
      event.type === "thread.deleted" ||
      event.type === "thread.runtime-mode-set" ||
      event.type === "thread.interaction-mode-set" ||
      event.type === "thread.checkpoint-revert-requested" ||
      event.type === "thread.reverted" ||
      (event.type === "thread.meta-updated" &&
        (event.payload.modelSelection !== undefined ||
          event.payload.codexContextWindowOverride !== undefined ||
          event.payload.codexPostTurnPercent !== undefined ||
          event.payload.projectId !== undefined ||
          event.payload.branch !== undefined ||
          event.payload.worktreePath !== undefined));
    if (event.type === "thread.archived" || event.type === "thread.deleted") {
      pendingSessionContextBootstraps.delete(event.payload.threadId);
    }
    if (isExplicitControl && "threadId" in event.payload) {
      const submission = transientRecoverySubmissions.get(event.payload.threadId);
      if (submission !== undefined) {
        transientRecoverySubmissions.delete(event.payload.threadId);
        transientRecoveryControlBarriers.set(event.payload.threadId, submission);
        yield* submission.cancel;
      }
      for (const [sequence, wait] of transientRecoveryWaits) {
        if (wait.threadId !== event.payload.threadId) continue;
        transientRecoveryWaits.delete(sequence);
        yield* wait.cancel;
      }
      const context = transientRecoveryContexts.get(event.payload.threadId);
      if (context !== undefined) {
        transientRecoveryContexts.delete(event.payload.threadId);
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`server:codex-transient-cancelled:${event.sequence}`),
          threadId: event.payload.threadId,
          activity: {
            id: EventId.make(`codex-transient-cancelled:${event.sequence}`),
            kind: "runtime.warning",
            tone: "info",
            summary: "Codex recovery cancelled",
            turnId: context.turnId,
            payload: {
              recovery: "codex-transient-recovery-cancelled",
              providerInstanceId: context.providerInstanceId,
              subagentRuntimeId: context.subagentRuntimeId,
              sessionUpdatedAt: context.sessionUpdatedAt,
            },
            createdAt: now,
          },
          createdAt: now,
        });
      }
    }
    if (isRuntimeLossEvent(event)) {
      yield* worker.enqueue(event);
      return;
    }
    if (
      event.type === "thread.runtime-mode-set" ||
      event.type === "thread.turn-start-requested" ||
      event.type === "thread.turn-interrupt-requested" ||
      event.type === "thread.turn-steer-requested" ||
      event.type === "thread.approval-response-requested" ||
      event.type === "thread.user-input-response-requested" ||
      event.type === "thread.user-input-snooze-requested" ||
      event.type === "thread.session-stop-requested" ||
      event.type === "thread.goal-set-requested" ||
      event.type === "thread.compaction-requested" ||
      event.type === "thread.goal-clear-requested"
    ) {
      const barrier =
        "threadId" in event.payload
          ? transientRecoveryControlBarriers.get(event.payload.threadId)
          : undefined;
      if (barrier !== undefined) {
        barrier.pendingControls.push(event);
        return;
      }
      return yield* enqueueProviderIntentEvent(event);
    }
  });

  const start: ProviderCommandReactorShape["start"] = Effect.fn("start")(function* () {
    // Start the live subscription before startup reconciliation can dispatch
    // provider commands. The cooperative yield lets Stream.fromPubSub acquire
    // its scoped subscription before the first recovery write without adding
    // wall-clock latency. Persisted command-receipt recovery below separately
    // replays an intent when a prior process already committed its event.
    yield* Effect.forkScoped(
      Stream.runForEach(orchestrationEngine.streamDomainEvents, processEvent),
    );
    yield* Effect.yieldNow;
    const startupSteerSequence = (yield* orchestrationEngine.diagnosticsSnapshot)
      .commandReadModelSequence;

    // Recover only our recent, explicitly marked losses, not every historical
    // interrupted turn. The bounded per-thread suffix avoids scanning large
    // transcripts and includes admitted-but-not-attempted continuations after
    // a backend restart. Exact marker/Stop barriers are rechecked by the worker.
    yield* Effect.gen(function* () {
      const recoveryShell = yield* projectionSnapshotQuery.getShellSnapshot();
      for (const thread of recoveryShell.threads) {
        if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
        if (thread.session?.status === "running") continue;
        const rows = yield* sql<{ readonly sequence: number }>`
        WITH latest_transient AS MATERIALIZED (
          SELECT sequence FROM orchestration_codex_transient_recovery_intents
            INDEXED BY idx_codex_transient_recovery_intents_thread_sequence
          WHERE thread_id = ${thread.id} ORDER BY sequence DESC LIMIT 1
        ), recent AS MATERIALIZED (
          SELECT sequence, event_type, actor_kind, payload_json
          FROM orchestration_events INDEXED BY idx_orch_events_stream_sequence
          WHERE aggregate_kind = 'thread' AND stream_id = ${thread.id}
          ORDER BY sequence DESC LIMIT 64
        ), candidates AS (
        SELECT sequence FROM recent WHERE actor_kind = 'server' AND (
          (event_type = 'thread.activity-appended' AND
            json_extract(payload_json, '$.activity.payload.recovery') IN (
              'provider-runtime-ownership-lost', 'codex-transient-root-failed'))
          OR (event_type = 'thread.turn-start-requested' AND
            json_type(payload_json, '$.runtimeRecovery') = 'object')
        ) UNION ALL SELECT sequence FROM latest_transient
        ) SELECT sequence FROM candidates ORDER BY sequence DESC LIMIT 1
      `;
        const row = rows[0];
        if (row === undefined) continue;
        const persisted = yield* orchestrationEngine
          .readEvents(row.sequence - 1, 1)
          .pipe(Stream.runHead);
        if (Option.isNone(persisted) || persisted.value.sequence !== row.sequence) continue;
        if (isRuntimeLossEvent(persisted.value)) yield* worker.enqueue(persisted.value);
        else if (
          persisted.value.type === "thread.turn-start-requested" &&
          persisted.value.payload.runtimeRecovery !== undefined
        )
          yield* worker.enqueue({
            _tag: "runtime-recovery-retry",
            event: persisted.value,
            attempt: 0,
          });
        // SQLite is synchronous. Even a bounded per-thread query must yield the
        // actual event loop between candidates in a mature workspace.
        yield* Effect.sleep(1);
      }
    }).pipe(
      Effect.catchCause(() => Effect.logWarning("provider runtime recovery startup read deferred")),
    );

    yield* recoverInterruptedProviderWorkOnStartup().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "provider command reactor failed to reconcile interrupted provider work after restart",
          { cause: Cause.pretty(cause) },
        ),
      ),
    );
    yield* recoverUnattemptedScheduledFollowUpsOnStartup().pipe(
      // Retry only a typed transient SQLite lock while rereading the original
      // durable intents. Already queued events are process-deduplicated, and
      // paid submission still requires the immutable attempt CAS. Decode,
      // integrity and provider errors never enter this local read retry.
      Effect.retry({
        times: 2,
        schedule: Schedule.spaced("100 millis"),
        while: (error) =>
          isSqliteLockTimeoutError(error) ||
          (error._tag === "PersistenceSqlError" && isSqliteLockTimeoutError(error.cause)),
      }),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(
              "scheduled follow-up startup replay deferred; durable state retained",
            ),
      ),
    );
    yield* recoverPostTerminalStaleSteerMessagesOnStartup().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "provider command reactor failed to recover post-terminal stale steers after restart",
          { cause: Cause.pretty(cause) },
        ),
      ),
    );
    yield* resumeActiveCodexGoalsOnStartup().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider command reactor failed to resume active goals", {
          cause: Cause.pretty(cause),
        }),
      ),
    );
    // Startup must accept new threads while the durable Codex backlog is
    // reconciled. This producer retires with the same scope as the live queue.
    yield* recoverUnsettledCodexSteerIntentsOnStartup(startupSteerSequence).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(
              "provider command reactor failed to replay unsettled Codex steers after restart",
            ),
      ),
      Effect.forkScoped,
    );
  });

  return {
    start,
    drain: worker.drain,
  } satisfies ProviderCommandReactorShape;
});

export const ProviderCommandReactorLive = Layer.effect(ProviderCommandReactor, make);
