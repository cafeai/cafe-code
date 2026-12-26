// @effect-diagnostics nodeBuiltinImport:off
import * as Crypto from "node:crypto";

import {
  ApprovalRequestId,
  type AssistantDeliveryMode,
  CommandId,
  EventId,
  MessageId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationMessage,
  type OrchestrationProposedPlanId,
  type OrchestrationSession,
  isToolLifecycleItemType,
  ThreadId,
  type ThreadTokenUsageSnapshot,
  TurnId,
  type OrchestrationProposedPlan,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
  type ProviderThreadGoal,
  type ProviderRuntimeEvent,
  ProviderInstanceId,
  SubagentRuntimeId,
} from "@cafecode/contracts";
import { readCafeCodeEnv } from "@cafecode/shared/compatEnv";
import {
  isPublicReasoningSummaryProvider,
  PUBLIC_REASONING_SUMMARY_CHARS,
  PUBLIC_REASONING_SUMMARY_STREAM_KIND,
  PUBLIC_REASONING_SUMMARY_VERSION,
  publicReasoningSummaryDisplayText,
} from "../../provider/publicReasoningSummary.ts";
import { normalizeCodexAsyncQuestions } from "@cafecode/shared/codexAsyncQuestions";
import { PROVIDER_PIPELINE_POLICY } from "@cafecode/shared/providerPipelinePolicy";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeConversationRewindStore } from "../../persistence/Layers/ConversationRewinds.ts";
import { makeProviderActivityDiagnosticStore } from "../../persistence/Layers/ProviderActivityDiagnostics.ts";
import {
  deriveProviderDiagnosticCategory,
  makeProviderDiagnostic,
  readClaudeRefusalKey,
  readProviderDiagnosticErrorBody,
  redactProviderDiagnosticText,
} from "@cafecode/shared/providerDiagnostic";
import { makeDrainableWorker } from "@cafecode/shared/DrainableWorker";

import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { PROVIDER_RUNTIME_OWNERSHIP_LOST_REASON } from "../../provider/providerRuntimeOwnerEvidence.ts";
import { UsageStatsService } from "../../usageStats/Services/UsageStatsService.ts";
import {
  buildCodexSteerClientCorrelationId,
  parseCodexSteerClientCorrelationId,
} from "../../provider/codexSteerCorrelation.ts";
import { ProjectionStateRepository } from "../../persistence/Services/ProjectionState.ts";
import { ProjectionStateRepositoryLive } from "../../persistence/Layers/ProjectionState.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { ServerConfig } from "../../config.ts";
import {
  PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
  providerDaemonCursorProjector,
  readProviderDaemonRuntimeEventCursorEntry,
} from "../../providerDaemon/ProviderDaemonRuntimeCursor.ts";
import { recordProviderRuntimeIngestionCursor } from "../../providerDaemon/ProviderRuntimeIngestionProgress.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  ProviderRuntimeIngestionService,
  type ProviderRuntimeIngestionShape,
} from "../Services/ProviderRuntimeIngestion.ts";
import { RuntimeReceiptBus } from "../Services/RuntimeReceiptBus.ts";
import {
  assistantCompletionTextFromRuntimeEvent,
  completedAssistantTextDelta,
  hasRenderableAssistantText,
} from "../providerAssistantCompletionText.ts";
import { AssistantStreamTextCommitment } from "../providerAssistantStreamCommitment.ts";
import { makeProviderTurnRecoveryEvidenceReader } from "../providerTurnRecoveryEvidence.ts";
import {
  buildTerminalCodexSteerRecoveryCommands,
  codexSteerAcceptanceEvidenceFromProjection,
} from "../codexSteerRecovery.ts";
import {
  pruneAcceptedCodexSteerCandidateAfterDurableProcessing,
  pruneCodexSteerIntentAfterDurableProcessing,
  readAcceptedCodexSteerRecoveryBarriers,
  type PersistedAcceptedCodexSteerBarrier,
  type PersistedCodexSteerProcessingSource,
  type PersistedUnsettledCodexSteerIntent,
} from "../codexSteerIntentLedger.ts";
import { sanitizeProviderToolData } from "@cafecode/shared/activityPayloadSanitizer";
import { readProviderTaskOwnerPayload } from "@cafecode/shared/providerTaskOwnership";
import {
  GEMINI_STEER_SETTLEMENT_ACTIVITY_KIND,
  GEMINI_STEER_SUBMISSION_ACTIVITY_KIND,
  MUSE_STEER_RECEIPT_ACTIVITY_KIND,
  readWorkLogOperationId,
} from "@cafecode/shared/providerWorkLog";
import { readMatchingCodexCompactionObservationField } from "@cafecode/shared/codexCompactionDiagnostics";
import { ServerSettingsService } from "../../serverSettings.ts";
import { isSupersededSessionLifecycle, sessionLifecycleSnapshot } from "../sessionLifecycle.ts";
import { buildCodexTransientFailureMarkerPayload } from "../providerRuntimeRecovery.ts";

const encodeJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const providerTurnKey = (threadId: ThreadId, turnId: TurnId) => `${threadId}:${turnId}`;
const providerRuntimeEventKey = (event: ProviderRuntimeEvent) =>
  `${event.provider}:${event.threadId}:${event.eventId}`;
const museSteerSummary = {
  submitted: "Submitted to Muse Code",
  cancelled: "Muse Code steer cancelled",
  unconfirmed: "Muse Code delivery unconfirmed",
} as const;

const providerCommandId = (
  event: ProviderRuntimeEvent,
  tag: string,
  discriminator?: string,
): CommandId =>
  // Provider daemon reconnects and session resume backfills may replay the
  // same canonical ProviderRuntimeEvent. Keep command IDs deterministic so
  // orchestration command receipts collapse replays instead of appending the
  // same assistant delta, terminal marker, or activity a second time. Some
  // provider events intentionally fan out to multiple orchestration commands,
  // so callers pass a stable discriminator such as messageId or activityId.
  CommandId.make(
    `provider:${providerRuntimeEventKey(event)}:${tag}${discriminator ? `:${discriminator}` : ""}`,
  );

interface AssistantSegmentState {
  baseKey: string;
  nextSegmentIndex: number;
  activeMessageId: MessageId | null;
}

interface AssistantTurnSegmentState {
  readonly channels: ReadonlyMap<string, AssistantSegmentState>;
}

const TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY = 10_000;
const TURN_MESSAGE_IDS_BY_TURN_TTL = Duration.minutes(120);
const BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_CACHE_CAPACITY = 20_000;
const BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_TTL = Duration.minutes(120);
const BUFFERED_PROPOSED_PLAN_BY_ID_CACHE_CAPACITY = 10_000;
const BUFFERED_PROPOSED_PLAN_BY_ID_TTL = Duration.minutes(120);
const PROCESSED_RUNTIME_EVENT_IDS_CACHE_CAPACITY = 100_000;
const PROCESSED_RUNTIME_EVENT_IDS_TTL = Duration.minutes(120);
const HARD_DELETED_THREAD_CACHE_CAPACITY = 10_000;
const HARD_DELETED_THREAD_CACHE_TTL = Duration.minutes(30);
const PROVIDER_DAEMON_RUNTIME_CURSOR_PERSIST_INTERVAL = 1_000;
const PROVIDER_RUNTIME_INGESTION_FAIRNESS_DELAY_MS = 1;
const MAX_BUFFERED_ASSISTANT_CHARS = 24_000;
const STREAMED_MESSAGE_IDS_CACHE_CAPACITY = 20_000;
const STREAMED_MESSAGE_IDS_TTL = Duration.minutes(120);
const ASSISTANT_STREAM_COMMITMENT_CACHE_CAPACITY = 20_000;
const ASSISTANT_STREAM_COMMITMENT_TTL = Duration.minutes(120);
// When the user enables assistant streaming, keep the durable projection close
// to the provider's live stream. We still coalesce a small amount to avoid
// rewriting SQLite rows for every tiny token, but this threshold must stay low
// enough that Codex output does not appear as "first token, then whole
// paragraph" when upstream emits many fine-grained deltas.
const STREAMING_ASSISTANT_DELTA_FLUSH_CHARS = 48;
const STREAMING_ASSISTANT_PUNCTUATION_FLUSH_REGEX = /[.!?。！？]\s*$/u;
const STRICT_PROVIDER_LIFECYCLE_GUARD =
  readCafeCodeEnv(process.env, "CAFE_CODE_STRICT_PROVIDER_LIFECYCLE_GUARD") !== "0";

/**
 * Yield a real Node timer turn rather than only yielding to Effect's scheduler.
 *
 * Node's SQLite driver is synchronous. During bounded daemon catch-up, a long
 * sequence of otherwise asynchronous Effects can therefore remain entirely in
 * one JavaScript turn. A recursively scheduled `setImmediate` still lets the
 * ingestion Promise continuation regain the Effect executor before HTTP work
 * waiting behind the shared SQLite client receives a fair turn. A minimal
 * timer delay crosses both the poll and timer phases, which lets readiness,
 * WebSocket handshakes, and renderer queries enter that queue without changing
 * the ingestion worker's strict one-event-at-a-time ordering.
 */
function yieldProviderRuntimeIngestionEventLoop(): Effect.Effect<void> {
  return Effect.promise(
    () =>
      new Promise<void>((resolve) =>
        // This deliberately yields Node's actual poll/timer phases around
        // synchronous SQLite work; an Effect scheduler turn is not equivalent.
        // @effect-diagnostics-next-line globalTimers:off
        setTimeout(resolve, PROVIDER_RUNTIME_INGESTION_FAIRNESS_DELAY_MS),
      ),
  );
}

type RuntimeIngestionDomainEvent = Extract<
  OrchestrationEvent,
  {
    type: "thread.turn-start-requested" | "thread.goal-set-requested" | "thread.goal-synced";
  }
>;

type RuntimeIngestionInput =
  | {
      source: "runtime";
      event: ProviderRuntimeEvent;
    }
  | {
      source: "domain";
      event: RuntimeIngestionDomainEvent;
    };

function runtimeIngestionInputThreadId(input: RuntimeIngestionInput): ThreadId {
  return input.source === "runtime" ? input.event.threadId : input.event.payload.threadId;
}

function toTurnId(value: TurnId | string | undefined): TurnId | undefined {
  return value === undefined ? undefined : TurnId.make(String(value));
}

function toApprovalRequestId(value: string | undefined): ApprovalRequestId | undefined {
  return value === undefined ? undefined : ApprovalRequestId.make(value);
}

function sameId(left: string | null | undefined, right: string | null | undefined): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return false;
  }
  return left === right;
}

function hasAssistantMessageForTurn(
  messages: ReadonlyArray<OrchestrationMessage>,
  turnId: TurnId,
  options?: { readonly streamingOnly?: boolean },
): boolean {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) {
      continue;
    }
    if (message.role !== "assistant" || message.turnId !== turnId) {
      continue;
    }
    if (options?.streamingOnly === true && !message.streaming) {
      continue;
    }
    return true;
  }
  return false;
}

function findMessageById(
  messages: ReadonlyArray<OrchestrationMessage>,
  messageId: MessageId,
): OrchestrationMessage | undefined {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.id === messageId) {
      return message;
    }
  }
  return undefined;
}

function findProposedPlanById(
  proposedPlans: ReadonlyArray<
    Pick<OrchestrationProposedPlan, "id" | "createdAt" | "implementedAt" | "implementationThreadId">
  >,
  planId: string,
):
  | Pick<OrchestrationProposedPlan, "id" | "createdAt" | "implementedAt" | "implementationThreadId">
  | undefined {
  for (let index = 0; index < proposedPlans.length; index += 1) {
    const proposedPlan = proposedPlans[index];
    if (proposedPlan?.id === planId) {
      return proposedPlan;
    }
  }
  return undefined;
}

function truncateDetail(value: string, limit = 180): string {
  return value.length > limit ? `${value.slice(0, limit - 3)}...` : value;
}

function normalizeProposedPlanMarkdown(planMarkdown: string | undefined): string | undefined {
  const trimmed = planMarkdown?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed;
}

function normalizedAssistantDedupText(text: string | undefined): string | undefined {
  const trimmed = text?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function isCodexSnapshotBackfillEvent(event: ProviderRuntimeEvent): boolean {
  return String(event.eventId).startsWith("codex-snapshot:");
}

function hasSameTurnAssistantTextMessage(
  messages: ReadonlyArray<OrchestrationMessage>,
  input: {
    readonly turnId: TurnId;
    readonly text: string | undefined;
    readonly excludeMessageId: MessageId;
  },
): boolean {
  const normalizedText = normalizedAssistantDedupText(input.text);
  if (!normalizedText) {
    return false;
  }

  for (const message of messages) {
    if (message.id === input.excludeMessageId) {
      continue;
    }
    if (message.role !== "assistant" || message.turnId !== input.turnId || message.streaming) {
      continue;
    }
    if ((message.attachments?.length ?? 0) > 0) {
      continue;
    }
    if (normalizedAssistantDedupText(message.text) === normalizedText) {
      return true;
    }
  }
  return false;
}

function proposedPlanIdForTurn(threadId: ThreadId, turnId: TurnId): string {
  return `plan:${threadId}:turn:${turnId}`;
}

function proposedPlanIdFromEvent(event: ProviderRuntimeEvent, threadId: ThreadId): string {
  const turnId = toTurnId(event.turnId);
  if (turnId) {
    return proposedPlanIdForTurn(threadId, turnId);
  }
  if (event.itemId) {
    return `plan:${threadId}:item:${event.itemId}`;
  }
  return `plan:${threadId}:event:${event.eventId}`;
}

function assistantSegmentBaseKeyFromEvent(event: ProviderRuntimeEvent): string {
  return String(event.itemId ?? event.turnId ?? event.eventId);
}

function assistantSegmentHasStableItemKey(event: ProviderRuntimeEvent): boolean {
  return event.itemId !== undefined;
}

function assistantSegmentChannelKeyFromEvent(event: ProviderRuntimeEvent): string {
  const rawPayload = event.raw?.payload;
  if (typeof rawPayload === "object" && rawPayload !== null && !Array.isArray(rawPayload)) {
    const providerThreadId = Reflect.get(rawPayload, "threadId");
    // Native provider conversation ids are small opaque identifiers. Bound the
    // value before using it as a cache key so a malformed or adversarial
    // provider event cannot retain an unbounded string in hot ingestion state.
    if (
      typeof providerThreadId === "string" &&
      providerThreadId.length > 0 &&
      providerThreadId.length <= 256
    ) {
      return `${event.provider}:${providerThreadId}`;
    }
  }
  return `${event.provider}:primary`;
}

function assistantSegmentMessageId(baseKey: string, segmentIndex: number): MessageId {
  return MessageId.make(
    segmentIndex === 0 ? `assistant:${baseKey}` : `assistant:${baseKey}:segment:${segmentIndex}`,
  );
}
function buildContextWindowActivityPayload(
  event: ProviderRuntimeEvent,
): ThreadTokenUsageSnapshot | undefined {
  if (event.type !== "thread.token-usage.updated" || event.payload.usage.usedTokens <= 0) {
    return undefined;
  }
  return event.payload.usage;
}

function itemLifecycleActivitySummary(
  payload: ProviderRuntimeEvent["payload"],
  lifecycle: "started" | "completed",
): string {
  if (typeof payload === "object" && payload !== null && "itemType" in payload) {
    if (payload.itemType === "sleep") return lifecycle === "started" ? "Resting" : "Rest finished";
    if (payload.itemType === "context_compaction") {
      if (lifecycle === "started") return "Context compaction started";
      if ("status" in payload && payload.status === "failed") return "Context compaction failed";
      if ("status" in payload && payload.status === "declined")
        return "Context compaction interrupted";
      return "Context compacted";
    }
  }

  if (
    typeof payload === "object" &&
    payload !== null &&
    "title" in payload &&
    typeof payload.title === "string" &&
    payload.title.trim().length > 0
  ) {
    const title = payload.title.trim();
    return lifecycle === "started" ? `${title} started` : title;
  }

  return lifecycle === "started" ? "Tool started" : "Tool";
}

function normalizeRuntimeTurnState(
  value: string | undefined,
): "completed" | "failed" | "interrupted" | "cancelled" {
  switch (value) {
    case "failed":
    case "interrupted":
    case "cancelled":
    case "completed":
      return value;
    default:
      return "completed";
  }
}

function orchestrationSessionStatusFromRuntimeState(
  state: "starting" | "running" | "waiting" | "ready" | "interrupted" | "stopped" | "error",
): "starting" | "running" | "ready" | "interrupted" | "stopped" | "error" {
  switch (state) {
    case "starting":
      return "starting";
    case "running":
    case "waiting":
      return "running";
    case "ready":
      return "ready";
    case "interrupted":
      return "interrupted";
    case "stopped":
      return "stopped";
    case "error":
      return "error";
  }
}

function orchestrationSessionStatusFromRuntimeThreadState(
  state: "active" | "idle" | "closed" | "error",
): "running" | "ready" | "stopped" | "error" {
  switch (state) {
    case "active":
      return "running";
    case "idle":
      return "ready";
    case "closed":
      return "stopped";
    case "error":
      return "error";
  }
}

function runtimeThreadStateAffectsSession(
  state: string,
): state is "active" | "idle" | "closed" | "error" {
  return state === "active" || state === "idle" || state === "closed" || state === "error";
}

function runtimeEventCarriesActiveTurnWork(event: ProviderRuntimeEvent): boolean {
  if (
    (event.type === "task.started" || event.type === "task.progress") &&
    event.payload.subagent !== undefined &&
    (event.provider === "gemini" || !runtimeSubagentHasCurrentContextProof(event))
  ) {
    // Gemini team workers can change state independently of their root prompt.
    // Loading or renaming a saved child is metadata, even when the transport
    // itself belongs to the current native context. Only the adapter's exact
    // child observation may turn that metadata into proof of live work.
    return false;
  }
  switch (event.type) {
    case "content.delta":
    case "turn.proposed.delta":
    case "item.started":
    case "item.updated":
    case "hook.started":
    case "hook.progress":
    case "tool.progress":
      return true;
    case "task.started":
      // Codex credential recovery belongs to the model-provider control plane,
      // not the assistant turn. The adapter intentionally projects a bounded,
      // visible task row so the user can understand a temporary credential
      // refresh, but that row must never repair an orphaned turn, replace a
      // conflicting active turn, or refresh a settled session to `running`.
      // The corresponding task.completed edge is already non-liveness data.
      // Keep this discriminator canonical instead of parsing provider-authored
      // descriptions or opaque task ids.
      if (event.payload.taskType === "provider-auth-recovery") {
        return false;
      }
      return event.payload.visibility !== "ambient";
    case "task.progress":
      // Ambient provider work is intentionally absent from the root task
      // surface and is not proof that the root turn is still live. Treating a
      // visibility-only snapshot as active work could resurrect a completed
      // turn or keep a stale session running indefinitely.
      return event.payload.visibility !== "ambient";
    default:
      return false;
  }
}

function runtimeSubagentHasCurrentContextProof(event: ProviderRuntimeEvent): boolean {
  return (
    (event.type === "task.started" || event.type === "task.progress") &&
    event.subagentRuntimeId !== undefined &&
    event.payload.subagent?.runtimeId === event.subagentRuntimeId
  );
}

function requestKindFromCanonicalRequestType(
  requestType: string | undefined,
): "command" | "terminal-input" | "file-read" | "file-change" | undefined {
  switch (requestType) {
    case "command_execution_approval":
    case "exec_command_approval":
      return "command";
    case "terminal_input_approval":
      return "terminal-input";
    case "file_read_approval":
      return "file-read";
    case "file_change_approval":
    case "apply_patch_approval":
      return "file-change";
    default:
      return undefined;
  }
}

function runtimeToolPresentationData(
  event: Extract<
    ProviderRuntimeEvent,
    { type: "item.started" | "item.updated" | "item.completed" }
  >,
) {
  const sanitized = sanitizeProviderToolData(event.payload.data, {
    itemType: event.payload.itemType,
  });
  const source = readUnknownRecord(sanitized);
  if (!source) return sanitized;
  const data = { ...source };
  // Provider-controlled raw data from other adapters cannot counterfeit this
  // newly reserved inspector contract. Only trusted canonical Claude identity
  // plus its primary-adapter versioned marker mints presentation provenance.
  delete data.commandInspectionVersion;
  delete data.inspectionProvider;
  if (
    event.provider === "claudeAgent" &&
    event.payload.itemType === "command_execution" &&
    source.toolName === "Bash" &&
    source.commandInspectionVersion === 1
  ) {
    data.commandInspectionVersion = 1;
    data.inspectionProvider = "claudeAgent";
  }
  return data;
}

function geminiDetachedToolPresentation(
  event: Extract<
    ProviderRuntimeEvent,
    { type: "item.started" | "item.updated" | "item.completed" }
  >,
) {
  // This marker is minted only by the adapter after a live same-session tool
  // observation. Provider raw input/output never becomes liveness evidence.
  return event.provider === "gemini" &&
    event.raw?.source === "acp.jsonrpc" &&
    event.raw.method === "session/update" &&
    Schema.is(SubagentRuntimeId)(event.subagentRuntimeId) &&
    event.itemId !== undefined &&
    event.turnId !== undefined &&
    readUnknownRecord(event.payload.data)?.geminiDetachedToolVersion === 1
    ? { geminiDetachedToolVersion: 1 }
    : {};
}

function runtimeEventToActivities(
  event: ProviderRuntimeEvent,
): ReadonlyArray<OrchestrationThreadActivity> {
  // Decorative ownership is already stamped at the admitted native source.
  // Reconstruct only its finite fields; never promote raw tool receivers,
  // labels, private extra data or a control target into source ownership.
  const taskOwner = readProviderTaskOwnerPayload(event.payload);
  // Claude's exact task/tool association is display identity only. Keep the
  // native task lifecycle and its independent control/ownership unchanged.
  const workLogToolCallId =
    event.provider === "claudeAgent"
      ? readWorkLogOperationId(event.providerRefs?.providerItemId)
      : undefined;
  // The adapter already compared native turn coordinates (a routed child has
  // a different Cafe parent turn). Rebind the finite evidence to this exact
  // activity phase/item/source; never promote a tool's nested diagnostic copy.
  const codexCompactionObservation =
    event.provider === "codex" &&
    Schema.is(ProviderInstanceId)(event.providerInstanceId) &&
    Schema.is(SubagentRuntimeId)(event.subagentRuntimeId) &&
    (event.type === "item.started" || event.type === "item.completed") &&
    event.payload.itemType === "context_compaction" &&
    event.itemId &&
    taskOwner
      ? readMatchingCodexCompactionObservationField(event.payload, {
          phase: event.type === "item.started" ? "started" : "completed",
          nativeItemId: event.itemId,
          sourceOwner: taskOwner,
        })
      : null;
  const compactionMetadata = codexCompactionObservation
    ? {
        codexCompactionObservation,
        ...(event.providerInstanceId
          ? { nativeWorkProviderInstanceId: event.providerInstanceId }
          : {}),
      }
    : {};
  // Workflow rows cannot borrow another account/query's presentation. The
  // compact retention id is content-free and host-minted from the full exact
  // tuple; it is never a task control target or a provider transcript id.
  const workflow =
    (event.type === "task.started" ||
      event.type === "task.progress" ||
      event.type === "task.completed") &&
    ((event.provider === "claudeAgent" && event.payload.workflow?.source === undefined) ||
      (event.provider === "gemini" &&
        event.payload.workflow?.source === "gemini-workflow-record")) &&
    event.payload.workflow?.runtimeId === event.subagentRuntimeId &&
    event.payload.workflow?.providerInstanceId === event.providerInstanceId
      ? event.payload.workflow
      : undefined;
  const workflowRetentionId = workflow
    ? `sha256:workflow:${Crypto.createHash("sha256")
        .update(
          encodeJsonString([
            event.turnId ?? null,
            event.type === "task.started" ||
            event.type === "task.progress" ||
            event.type === "task.completed"
              ? event.payload.taskId
              : null,
            workflow.providerInstanceId,
            workflow.runtimeId,
          ]),
          "utf8",
        )
        .digest("hex")}`
    : undefined;
  const maybeSequence = (() => {
    const eventWithSequence = event as ProviderRuntimeEvent & { sessionSequence?: number };
    return eventWithSequence.sessionSequence !== undefined
      ? { sequence: eventWithSequence.sessionSequence }
      : {};
  })();
  if (
    (event.type === "item.updated" || event.type === "item.completed") &&
    isPublicReasoningSummaryProvider(event.provider) &&
    event.payload.itemType === "reasoning" &&
    event.itemId !== undefined &&
    event.turnId !== undefined
  ) {
    const provider = event.provider;
    const data = readUnknownRecord(event.payload.data);
    const status = event.payload.status ?? "inProgress";
    // Only an admitted adapter's bounded disclosed-summary contract is
    // promoted. Generic reasoning/content deltas and other providers stay
    // unpromoted, so a raw provider structure cannot become a summary by shape.
    if (
      data?.summaryVersion !== PUBLIC_REASONING_SUMMARY_VERSION ||
      data.streamKind !== PUBLIC_REASONING_SUMMARY_STREAM_KIND ||
      typeof data.truncated !== "boolean" ||
      typeof event.payload.detail !== "string" ||
      event.payload.detail.trim().length === 0 ||
      event.payload.detail.length > PUBLIC_REASONING_SUMMARY_CHARS ||
      publicReasoningSummaryDisplayText(event.payload.detail) !== event.payload.detail ||
      (status !== "inProgress" && status !== "completed" && status !== "failed")
    )
      return [];
    // Each (turn, item) maps to one replace-in-place activity. Claude keeps its
    // original id prefix so already persisted summaries continue to update.
    const activityIdPrefix = provider === "claudeAgent" ? "claude-summary" : `${provider}-summary`;
    return [
      {
        id: EventId.make(
          `${activityIdPrefix}:${Crypto.createHash("sha256")
            .update(encodeJsonString([event.turnId, event.itemId]), "utf8")
            .digest("hex")}`,
        ),
        createdAt: event.createdAt,
        tone: "info",
        kind: "reasoning.summary",
        summary:
          provider === "claudeAgent"
            ? "Claude summary"
            : provider === "gemini"
              ? "Gemini thinking"
              : provider === "grok"
                ? "Grok thinking"
                : "OpenCode thinking",
        payload: {
          summaryVersion: PUBLIC_REASONING_SUMMARY_VERSION,
          provider,
          itemId: event.itemId,
          streamKind: PUBLIC_REASONING_SUMMARY_STREAM_KIND,
          detail: event.payload.detail,
          status,
          truncated: data.truncated,
        },
        turnId: toTurnId(event.turnId) ?? null,
        ...maybeSequence,
      },
    ];
  }
  switch (event.type) {
    case "request.opened": {
      if (event.payload.requestType === "tool_user_input") {
        return [];
      }
      const requestKind = requestKindFromCanonicalRequestType(event.payload.requestType);
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "approval",
          kind: "approval.requested",
          summary:
            requestKind === "command"
              ? "Command approval requested"
              : requestKind === "terminal-input"
                ? "Terminal input approval requested"
                : requestKind === "file-read"
                  ? "File-read approval requested"
                  : requestKind === "file-change"
                    ? "File-change approval requested"
                    : "Approval requested",
          payload: {
            requestId: toApprovalRequestId(event.requestId),
            ...(requestKind ? { requestKind } : {}),
            requestType: event.payload.requestType,
            ...(event.payload.defaultToNo === true ? { defaultToNo: true } : {}),
            ...(event.payload.suppressAlwaysAllowRule === true
              ? { suppressAlwaysAllowRule: true }
              : {}),
            ...(event.payload.networkApproval
              ? { networkApproval: event.payload.networkApproval }
              : {}),
            ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "request.resolved": {
      if (event.payload.requestType === "tool_user_input") {
        return [];
      }
      const requestKind = requestKindFromCanonicalRequestType(event.payload.requestType);
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "approval",
          kind: "approval.resolved",
          summary: "Approval resolved",
          payload: {
            requestId: toApprovalRequestId(event.requestId),
            ...(requestKind ? { requestKind } : {}),
            requestType: event.payload.requestType,
            ...(event.payload.decision ? { decision: event.payload.decision } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "runtime.error": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "error",
          kind: "runtime.error",
          summary: "Runtime error",
          payload: {
            message: truncateDetail(event.payload.message),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "runtime.warning": {
      const detail = event.payload.detail;
      // Ordinary Codex notifications carry the complete warning as prose.
      // Their routing envelope adds no display detail, so keep the bounded
      // text even when the adapter no longer attaches that envelope.
      const messageLimit =
        event.provider === "codex" && event.raw?.method === "warning" ? 1_024 : 180;
      const isRetrying =
        detail !== null &&
        typeof detail === "object" &&
        !Array.isArray(detail) &&
        "willRetry" in detail &&
        detail.willRetry === true;
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "runtime.warning",
          summary: isRetrying ? "Provider transport retrying" : "Runtime warning",
          payload: {
            message: truncateDetail(event.payload.message, messageLimit),
            ...(event.payload.detail !== undefined ? { detail: event.payload.detail } : {}),
            ...(isRetrying ? { retrying: true } : {}),
            ...(event.payload.nativeRetry !== undefined
              ? { nativeRetry: event.payload.nativeRetry }
              : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "turn.plan.updated": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "turn.plan.updated",
          summary: "Plan updated",
          payload: {
            plan: event.payload.plan,
            ...(event.payload.explanation !== undefined
              ? { explanation: event.payload.explanation }
              : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "user-input.requested": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "user-input.requested",
          summary: "User input requested",
          payload: {
            ...(event.requestId ? { requestId: event.requestId } : {}),
            questions: event.payload.questions,
            ...(event.payload.supportsUnanswered === true ? { supportsUnanswered: true } : {}),
            isBlocking: event.payload.isBlocking,
            ...(event.payload.interaction ? { interaction: event.payload.interaction } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "user-input.resolved": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "user-input.resolved",
          summary: event.payload.cancelled
            ? "User input cancelled"
            : event.payload.autoResolved
              ? "User input continued automatically"
              : "User input submitted",
          payload: {
            ...(event.requestId ? { requestId: event.requestId } : {}),
            answers: event.payload.answers,
            ...(event.payload.cancelled ? { cancelled: true } : {}),
            ...(event.payload.unanswered !== undefined
              ? { unanswered: event.payload.unanswered }
              : {}),
            ...(event.payload.autoResolved ? { autoResolved: true } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "task.started": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "task.started",
          summary: event.payload.subagent
            ? "Subagent started"
            : event.payload.taskType === "plan"
              ? "Plan task started"
              : event.payload.taskType === "approval-review"
                ? "Approval review started"
                : event.payload.taskType
                  ? `${event.payload.taskType} task started`
                  : "Task started",
          payload: {
            ...(taskOwner ? { taskOwner } : {}),
            ...(event.subagentRuntimeId ? { nativeWorkRuntimeId: event.subagentRuntimeId } : {}),
            ...(event.payload.individualTaskControl
              ? { individualTaskControl: event.payload.individualTaskControl }
              : {}),
            taskId: event.payload.taskId,
            ...(workLogToolCallId ? { workLogToolCallId } : {}),
            ...(event.payload.taskType ? { taskType: event.payload.taskType } : {}),
            ...(event.payload.visibility ? { visibility: event.payload.visibility } : {}),
            ...(event.payload.subagent ? { subagent: event.payload.subagent } : {}),
            ...(workflow ? { workflow, workflowRetentionId } : {}),
            ...(event.payload.description
              ? { detail: truncateDetail(event.payload.description) }
              : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "task.progress": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "task.progress",
          summary: event.payload.subagent ? "Subagent update" : "Reasoning update",
          payload: {
            ...(taskOwner ? { taskOwner } : {}),
            ...(event.subagentRuntimeId ? { nativeWorkRuntimeId: event.subagentRuntimeId } : {}),
            ...(event.payload.individualTaskControl
              ? { individualTaskControl: event.payload.individualTaskControl }
              : {}),
            taskId: event.payload.taskId,
            ...(workLogToolCallId ? { workLogToolCallId } : {}),
            detail: truncateDetail(event.payload.summary ?? event.payload.description),
            ...(event.payload.visibility ? { visibility: event.payload.visibility } : {}),
            ...(event.payload.subagent ? { subagent: event.payload.subagent } : {}),
            ...(workflow ? { workflow, workflowRetentionId } : {}),
            ...(event.payload.summary ? { summary: truncateDetail(event.payload.summary) } : {}),
            ...(event.payload.lastToolName ? { lastToolName: event.payload.lastToolName } : {}),
            ...(event.payload.usage !== undefined ? { usage: event.payload.usage } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "task.completed": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: event.payload.status === "failed" ? "error" : "info",
          kind: "task.completed",
          summary:
            event.payload.status === "failed"
              ? event.payload.subagent
                ? "Subagent failed"
                : "Task failed"
              : event.payload.status === "stopped"
                ? event.payload.subagent
                  ? "Subagent stopped"
                  : "Task stopped"
                : event.payload.subagent
                  ? "Subagent completed"
                  : "Task completed",
          payload: {
            ...(taskOwner ? { taskOwner } : {}),
            ...(event.subagentRuntimeId ? { nativeWorkRuntimeId: event.subagentRuntimeId } : {}),
            taskId: event.payload.taskId,
            ...(workLogToolCallId ? { workLogToolCallId } : {}),
            status: event.payload.status,
            ...(event.payload.visibility ? { visibility: event.payload.visibility } : {}),
            ...(event.payload.subagent ? { subagent: event.payload.subagent } : {}),
            ...(workflow ? { workflow, workflowRetentionId } : {}),
            ...(event.payload.summary ? { detail: truncateDetail(event.payload.summary) } : {}),
            ...(event.payload.usage !== undefined ? { usage: event.payload.usage } : {}),
            ...(event.payload.resourceLinks ? { resourceLinks: event.payload.resourceLinks } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "hook.started": {
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "tool",
          kind: "hook.started",
          summary: `${event.payload.hookName} started`,
          payload: {
            hookId: event.payload.hookId,
            hookName: event.payload.hookName,
            hookEvent: event.payload.hookEvent,
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "hook.progress": {
      const output = event.payload.output ?? event.payload.stdout ?? event.payload.stderr;
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "tool",
          kind: "hook.progress",
          summary: "Hook progress",
          payload: {
            hookId: event.payload.hookId,
            ...(output ? { detail: truncateDetail(output) } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "hook.completed": {
      const output = event.payload.output ?? event.payload.stdout ?? event.payload.stderr;
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: event.payload.outcome === "error" ? "error" : "tool",
          kind: "hook.completed",
          summary:
            event.payload.outcome === "error"
              ? "Hook failed"
              : event.payload.outcome === "cancelled"
                ? "Hook stopped"
                : "Hook completed",
          payload: {
            hookId: event.payload.hookId,
            outcome: event.payload.outcome,
            ...(output ? { detail: truncateDetail(output) } : {}),
            ...(event.payload.exitCode !== undefined ? { exitCode: event.payload.exitCode } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "thread.state.changed": {
      if (event.payload.state !== "compacted") {
        return [];
      }

      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "context-compaction",
          summary: "Context compacted",
          payload: {
            state: event.payload.state,
            ...(event.payload.detail !== undefined ? { detail: event.payload.detail } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "thread.token-usage.updated": {
      const payload = buildContextWindowActivityPayload(event);
      if (!payload) {
        return [];
      }

      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "info",
          kind: "context-window.updated",
          summary: "Context window updated",
          payload,
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "tool.progress": {
      // Keep a single, replaceable status alongside the original MCP start.
      // A status is neither a tool invocation nor evidence of completion.
      // The renderer joins the two only while the exact call is still live.
      const itemId = readWorkLogOperationId(event.itemId);
      if (
        event.provider !== "codex" ||
        !event.turnId ||
        !event.subagentRuntimeId ||
        !itemId ||
        itemId !== event.itemId ||
        !event.payload.summary
      )
        return [];
      // Older journals can still contain the original, unsanitized text.
      const detail = redactProviderDiagnosticText(event.payload.summary.slice(0, 1024))
        .replace(/\s+/gu, " ")
        .trim()
        .slice(0, 240);
      if (!detail) return [];
      return [
        {
          id: EventId.make(
            "codex-mcp-progress:" +
              Crypto.createHash("sha256")
                .update(
                  encodeJsonString([event.threadId, event.subagentRuntimeId, event.turnId, itemId]),
                )
                .digest("hex"),
          ),
          createdAt: event.createdAt,
          tone: "tool",
          kind: "mcp.progress",
          summary: "MCP tool call",
          payload: { itemId, nativeWorkRuntimeId: event.subagentRuntimeId, detail },
          turnId: event.turnId,
          ...maybeSequence,
        },
      ];
    }

    case "item.updated": {
      if (!isToolLifecycleItemType(event.payload.itemType)) {
        return [];
      }
      const sanitizedData = runtimeToolPresentationData(event);
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "tool",
          kind: "tool.updated",
          summary: event.payload.title?.trim() || "Tool updated",
          payload: {
            ...geminiDetachedToolPresentation(event),
            ...(taskOwner ? { taskOwner } : {}),
            ...(event.subagentRuntimeId ? { nativeWorkRuntimeId: event.subagentRuntimeId } : {}),
            ...(event.payload.individualTaskControl
              ? { individualTaskControl: event.payload.individualTaskControl }
              : {}),
            ...(event.itemId !== undefined ? { itemId: event.itemId } : {}),
            itemType: event.payload.itemType,
            ...(event.payload.status ? { status: event.payload.status } : {}),
            ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
            ...(sanitizedData !== undefined ? { data: sanitizedData } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "item.completed": {
      if (event.provider === "codex" && event.payload.itemType === "review_exited") {
        // The native exit item is a review lifecycle boundary, not a terminal
        // turn or a second assistant message. Codex emits the rendered findings
        // separately as an ordinary assistant item; preserve only bounded work
        // log presentation here so reconnect replay cannot duplicate output.
        return [
          {
            id: event.eventId,
            createdAt: event.createdAt,
            tone: "info",
            kind: "review.exited",
            summary: "Native review exited",
            payload: {
              itemType: "review_exited",
              ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
            },
            turnId: toTurnId(event.turnId) ?? null,
            ...maybeSequence,
          },
        ];
      }
      const asyncQuestionsActivity = codexAsyncQuestionsActivity(event);
      if (asyncQuestionsActivity !== null) {
        return [{ ...asyncQuestionsActivity, ...maybeSequence }];
      }
      if (!isToolLifecycleItemType(event.payload.itemType)) {
        return [];
      }
      const sanitizedData = runtimeToolPresentationData(event);
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "tool",
          kind: "tool.completed",
          summary: itemLifecycleActivitySummary(event.payload, "completed"),
          payload: {
            ...compactionMetadata,
            ...geminiDetachedToolPresentation(event),
            ...(taskOwner ? { taskOwner } : {}),
            ...(event.subagentRuntimeId ? { nativeWorkRuntimeId: event.subagentRuntimeId } : {}),
            itemType: event.payload.itemType,
            ...(event.payload.status ? { status: event.payload.status } : {}),
            ...(event.itemId !== undefined ? { itemId: event.itemId } : {}),
            ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
            ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
            ...(sanitizedData !== undefined ? { data: sanitizedData } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    case "item.started": {
      if (event.provider === "codex" && event.payload.itemType === "review_entered") {
        return [
          {
            id: event.eventId,
            createdAt: event.createdAt,
            tone: "info",
            kind: "review.started",
            summary: "Native review started",
            payload: {
              itemType: "review_entered",
              ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
            },
            turnId: toTurnId(event.turnId) ?? null,
            ...maybeSequence,
          },
        ];
      }
      if (!isToolLifecycleItemType(event.payload.itemType)) {
        return [];
      }
      const sanitizedData = runtimeToolPresentationData(event);
      return [
        {
          id: event.eventId,
          createdAt: event.createdAt,
          tone: "tool",
          kind: "tool.started",
          summary: itemLifecycleActivitySummary(event.payload, "started"),
          payload: {
            ...compactionMetadata,
            ...geminiDetachedToolPresentation(event),
            ...(taskOwner ? { taskOwner } : {}),
            ...(event.subagentRuntimeId ? { nativeWorkRuntimeId: event.subagentRuntimeId } : {}),
            ...(event.payload.individualTaskControl
              ? { individualTaskControl: event.payload.individualTaskControl }
              : {}),
            itemType: event.payload.itemType,
            ...(event.itemId !== undefined ? { itemId: event.itemId } : {}),
            ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
            ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
            ...(sanitizedData !== undefined ? { data: sanitizedData } : {}),
          },
          turnId: toTurnId(event.turnId) ?? null,
          ...maybeSequence,
        },
      ];
    }

    default:
      break;
  }

  return [];
}

function readUnknownRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Readonly<Record<string, unknown>>;
}

/**
 * Codex 0.154's request_user_input_async handler emits a completed final-answer
 * agentMessage with delivery=async and structured question metadata. This is
 * ordinary assistant content: persist a bounded presentation hint, never a
 * pending approval, callback, or user-input lifecycle transition.
 */
function codexAsyncQuestionsActivity(
  event: Extract<ProviderRuntimeEvent, { readonly type: "item.completed" }>,
): OrchestrationThreadActivity | null {
  if (
    event.provider !== "codex" ||
    event.payload.itemType !== "assistant_message" ||
    event.payload.status !== "completed" ||
    event.raw?.source !== "codex.app-server.notification" ||
    event.raw.method !== "item/completed" ||
    event.compaction !== undefined
  ) {
    // Journal compaction can shorten strings or replace nested arrays. Even
    // otherwise valid-looking suggestions must not turn a truncated provider
    // label into a user action; the existing assistant text remains visible.
    return null;
  }

  const data = readUnknownRecord(event.payload.data);
  const item = readUnknownRecord(data?.item);
  const providerThreadId = data?.threadId;
  const providerTurnId = data?.turnId;
  const itemId = item?.id;
  if (
    typeof providerThreadId !== "string" ||
    providerThreadId.length === 0 ||
    providerThreadId.length > 512 ||
    typeof providerTurnId !== "string" ||
    providerTurnId.length === 0 ||
    providerTurnId.length > 512 ||
    providerTurnId !== event.turnId ||
    typeof itemId !== "string" ||
    itemId.length === 0 ||
    itemId.length > 512 ||
    itemId !== event.itemId ||
    item?.type !== "agentMessage" ||
    item.delivery !== "async" ||
    item.phase !== "final_answer" ||
    typeof item.text !== "string" ||
    !hasRenderableAssistantText(item.text)
  ) {
    // CodexSessionRuntime routes a child's outer turn to its parent while
    // retaining the original native turn inside data. Requiring exact native
    // turn identity excludes child questions from the parent's suggestions
    // without consulting a mutable current session during historical replay.
    return null;
  }

  const questions = normalizeCodexAsyncQuestions(item.questions);
  if (questions.length === 0) return null;

  // Native item identity survives completion replay and snapshot backfill
  // even when a new daemon event id or timestamp is minted. Length-delimited
  // tuple encoding and domain separation bind the presentation to its exact
  // provider instance, Cafe thread, and native thread/turn/item. Do not hash
  // question text: a changed duplicate must never reopen the same item.
  const digest = Crypto.createHash("sha256")
    .update(
      encodeJsonString([
        "cafecode.codex-async-questions.v1",
        event.providerInstanceId ?? event.provider,
        event.threadId,
        providerThreadId,
        providerTurnId,
        itemId,
      ]),
      "utf8",
    )
    .digest("hex");
  return {
    id: EventId.make(`codex-async-questions:${digest}`),
    createdAt: event.createdAt,
    tone: "info",
    kind: "provider.async-questions",
    summary: "Follow-up questions",
    payload: { itemId, questions },
    turnId: event.turnId ?? null,
  };
}

/**
 * Read Cafe's opaque Codex steer token only from the dedicated processing
 * activity shape. A provider-controlled `usage` object can contain arbitrary
 * fields, so knowing a valid token is not enough: the bounded task id must be
 * derived from that same token before durable Cafe identities are restored.
 */
function readCodexSteerProcessingToken(event: ProviderRuntimeEvent): string | undefined {
  if (event.provider !== "codex" || event.type !== "task.progress") {
    return undefined;
  }

  const usage = readUnknownRecord(event.payload.usage);
  if (usage === null) {
    return undefined;
  }

  // Provider-owned diagnostics are never allowed to carry Cafe's raw,
  // open-string MessageId. Reject legacy or forged mixed-identity payloads;
  // the trusted orchestration reads below are the only reverse-map authority.
  if (typeof usage.messageId === "string" && usage.messageId.length > 0) {
    return undefined;
  }

  const token = parseCodexSteerClientCorrelationId(
    typeof usage.clientCorrelationId === "string" ? usage.clientCorrelationId : undefined,
  );
  if (token === undefined || event.payload.taskId !== `codex-turn-steer-processing:${token}`) {
    return undefined;
  }
  return token;
}

interface EnrichedCodexSteerProcessingActivities {
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
  /**
   * Exact compact-ledger rows that may be retired only after every enriched
   * canonical activity below has been durably dispatched. Keeping the rows,
   * rather than only a provider-supplied correlation string, makes the delete
   * resistant to reconnect reordering and stale ingestion fibers.
   */
  readonly settlement: {
    readonly acceptedCandidates: ReadonlyArray<PersistedAcceptedCodexSteerBarrier>;
    readonly unsettledIntents: ReadonlyArray<PersistedUnsettledCodexSteerIntent>;
    readonly source: PersistedCodexSteerProcessingSource;
  } | null;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const conversationRewinds = makeConversationRewindStore(sql);
  const diagnosticStore = makeProviderActivityDiagnosticStore(sql);
  const orchestrationEngine = yield* OrchestrationEngineService;
  const dispatchObservedSession = (
    command: Extract<OrchestrationCommand, { readonly type: "thread.session.set" }>,
    observedSession: OrchestrationSession | null,
  ) =>
    orchestrationEngine
      .dispatch({
        ...command,
        expectedSessionLifecycle: sessionLifecycleSnapshot(observedSession),
      })
      .pipe(
        // An old observation losing its compare-and-set is expected, including
        // replay of that rejected command. Continue projecting its scoped
        // content and terminal receipt; never retry a provider operation or
        // discard the remainder of the event just because newer work won.
        Effect.catch((error) =>
          isSupersededSessionLifecycle(error) ? Effect.succeed(undefined) : Effect.fail(error),
        ),
      );
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const providerService = yield* ProviderService;
  // Availability is a fresh native-owner fact, never inferred from projected
  // status or a received error string. Share the exact identity check between
  // definitive failure publication and late thread-diagnostic suppression.
  const readCurrentCodexFailedRootProof = (event: ProviderRuntimeEvent, turnId: TurnId) =>
    providerService.listSessions().pipe(
      Effect.map(
        (sessions) =>
          sessions.find(
            (session) =>
              session.threadId === event.threadId &&
              session.provider === "codex" &&
              session.providerInstanceId === event.providerInstanceId &&
              session.subagentRuntimeId === event.subagentRuntimeId &&
              session.status === "ready" &&
              session.activeTurnId === undefined &&
              session.codexRootTurnFailure?.turnId === turnId,
          )?.codexRootTurnFailure,
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(undefined),
      ),
    );
  const usageStats = yield* UsageStatsService;
  const receiptBus = yield* RuntimeReceiptBus;
  const projectionStateRepository = yield* ProjectionStateRepository;
  const projectionTurnRepository = yield* ProjectionTurnRepository;
  const serverSettingsService = yield* ServerSettingsService;
  const readProviderTurnRecoveryEvidence = yield* makeProviderTurnRecoveryEvidenceReader;

  const enrichCodexSteerProcessingActivities = (
    event: ProviderRuntimeEvent,
    activities: ReadonlyArray<OrchestrationThreadActivity>,
  ): Effect.Effect<EnrichedCodexSteerProcessingActivities> => {
    const unchanged = {
      activities,
      settlement: null,
    } satisfies EnrichedCodexSteerProcessingActivities;
    const clientCorrelationId = readCodexSteerProcessingToken(event);
    if (clientCorrelationId === undefined) {
      return Effect.succeed(unchanged);
    }

    return Effect.gen(function* () {
      const eventTurnId = toTurnId(event.turnId);
      const [unsettledIntents, pendingAcceptedCandidates] = yield* Effect.all([
        projectionSnapshotQuery.getUnsettledCodexSteerIntentEvents({
          threadId: event.threadId,
          // The current provider notification is itself the candidate
          // processing evidence. Do not synchronously rescan historical
          // activity projections here: after enrichment the canonical event
          // is dispatched first, then the exact sequence/time-bound ledger
          // prune below validates that durable event. Startup recovery keeps
          // the default reconciliation path for crash fallback.
          reconcileDurableProcessing: false,
        }),
        readAcceptedCodexSteerRecoveryBarriers(sql, [event.threadId]),
      ]);

      // Keep candidates keyed by the exact Cafe entity id. The same original
      // intent can appear in both reads during projection convergence, which
      // is one identity rather than an ambiguity. Two different identities
      // matching one token must fail closed, even though SHA-256 makes that
      // condition computationally infeasible under honest persisted data.
      const candidatesById = new Map<string, MessageId>();
      for (const candidate of pendingAcceptedCandidates) {
        if (
          eventTurnId === undefined ||
          candidate.threadId !== event.threadId ||
          candidate.acceptedTurnId !== eventTurnId ||
          candidate.clientCorrelationId !== clientCorrelationId ||
          buildCodexSteerClientCorrelationId(candidate.messageId) !== clientCorrelationId
        ) {
          continue;
        }
        candidatesById.set(candidate.messageId, candidate.messageId);
      }
      for (const intent of unsettledIntents) {
        if (
          intent.threadId !== event.threadId ||
          eventTurnId === undefined ||
          intent.expectedTurnId !== eventTurnId ||
          buildCodexSteerClientCorrelationId(intent.messageId) !== clientCorrelationId
        ) {
          continue;
        }
        candidatesById.set(intent.messageId, intent.messageId);
      }

      if (candidatesById.size !== 1) {
        return unchanged;
      }
      const messageId = candidatesById.values().next().value;
      if (messageId === undefined) {
        return unchanged;
      }

      let processingSource: PersistedCodexSteerProcessingSource | undefined;
      const enrichedActivities = activities.map((activity): OrchestrationThreadActivity => {
        if (activity.kind !== "task.progress") {
          return activity;
        }
        const payload = readUnknownRecord(activity.payload);
        const usage = readUnknownRecord(payload?.usage);
        if (
          payload === null ||
          usage === null ||
          payload.taskId !== `codex-turn-steer-processing:${clientCorrelationId}`
        ) {
          return activity;
        }

        // The raw MessageId is restored only in Cafe's canonical activity.
        // Codex-owned runtime state, task ids, diagnostics, and logs retain the
        // fixed-size opaque token across process restarts.
        processingSource = {
          threadId: event.threadId,
          activityId: activity.id,
          turnId: activity.turnId,
          createdAt: activity.createdAt,
          messageId,
          clientCorrelationId,
          taskId: payload.taskId,
        };
        return {
          ...activity,
          payload: {
            ...payload,
            messageId,
            usage: {
              ...usage,
              messageId,
            },
          },
        };
      });

      if (processingSource === undefined) {
        return unchanged;
      }

      // A non-null correlation is mandatory here. Legacy null-correlation
      // acceptances cannot be converted into delete authority from a provider
      // progress event, even when the provider guesses Cafe's MessageId. The
      // hash binding was already checked while selecting `messageId`; repeat
      // it at the destructive boundary so future refactors fail closed.
      if (buildCodexSteerClientCorrelationId(messageId) !== clientCorrelationId) {
        return unchanged;
      }

      return {
        activities: enrichedActivities,
        settlement: {
          source: processingSource,
          acceptedCandidates: pendingAcceptedCandidates.filter(
            (candidate) =>
              eventTurnId !== undefined &&
              candidate.threadId === event.threadId &&
              candidate.messageId === messageId &&
              candidate.acceptedTurnId === eventTurnId &&
              candidate.clientCorrelationId === clientCorrelationId &&
              buildCodexSteerClientCorrelationId(candidate.messageId) ===
                candidate.clientCorrelationId,
          ),
          unsettledIntents: unsettledIntents.filter(
            (candidate) =>
              eventTurnId !== undefined &&
              candidate.threadId === event.threadId &&
              candidate.messageId === messageId &&
              candidate.expectedTurnId === eventTurnId,
          ),
        },
      } satisfies EnrichedCodexSteerProcessingActivities;
    }).pipe(
      Effect.catchCause(() =>
        Effect.logWarning("Codex restart steer correlation enrichment failed closed", {
          threadId: event.threadId,
          eventId: event.eventId,
          turnId: event.turnId,
        }).pipe(Effect.as(unchanged)),
      ),
    );
  };
  const serverConfigOption = yield* Effect.serviceOption(ServerConfig);
  const serverConfig = Option.getOrUndefined(serverConfigOption);
  const primaryDaemonCursorProjector =
    serverConfig?.providerDaemon !== undefined
      ? providerDaemonCursorProjector(serverConfig.providerDaemon.daemonId)
      : PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR;
  const cursorStates = new Map<string, { lastPersisted: number; pending: number }>();
  const getCursorState = (projector: string): { lastPersisted: number; pending: number } => {
    let entry = cursorStates.get(projector);
    if (entry === undefined) {
      entry = { lastPersisted: 0, pending: 0 };
      cursorStates.set(projector, entry);
    }
    return entry;
  };
  for (const projector of new Set([
    PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
    primaryDaemonCursorProjector,
    ...(serverConfig?.drainingProviderDaemons ?? []).map((daemon) =>
      providerDaemonCursorProjector(daemon.daemonId),
    ),
  ])) {
    const initialState = yield* projectionStateRepository.getByProjector({ projector }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider runtime ingestion cursor hydration failed", {
          projector,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(Option.none())),
      ),
    );
    const initialSequence = Option.match(initialState, {
      onNone: () => 0,
      onSome: (state) => Math.max(0, Math.trunc(state.lastAppliedSequence)),
    });
    cursorStates.set(projector, {
      lastPersisted: initialSequence,
      pending: initialSequence,
    });
  }
  // Codex app-server owns goal continuation and emits the next turn itself.
  // This bounded set bridges the intentional gap between one turn completing
  // and the next goal turn starting, without manufacturing a Cafe prompt.
  const activeGoalThreadIds = new Set<string>();
  const goalLifecycleByThreadId = new Map<
    string,
    { readonly goal: ProviderThreadGoal | null; readonly observedAt: string }
  >();
  const observeGoalLifecycle = (input: {
    readonly threadId: ThreadId;
    readonly goal: ProviderThreadGoal | null;
    readonly observedAt: string;
  }): ProviderThreadGoal | null => {
    const current = goalLifecycleByThreadId.get(input.threadId);
    const effective =
      current !== undefined && current.observedAt > input.observedAt ? current : input;
    goalLifecycleByThreadId.set(input.threadId, effective);
    if (effective.goal?.status === "active") {
      activeGoalThreadIds.add(input.threadId);
    } else {
      activeGoalThreadIds.delete(input.threadId);
    }
    return effective.goal;
  };
  // A user interrupt is a cancellation barrier, even if an in-flight Codex
  // goal-accounting notification still reports the goal as active. Upstream
  // Codex pauses active goals on interrupt and does not reinterpret the
  // terminal interrupted turn as provider continuation. Keep this index
  // separate from activeGoalThreadIds so delayed provider notifications cannot
  // reopen a turn the user explicitly stopped.
  const interruptedGoalThreadIds = new Set<string>();

  const persistProviderDaemonCursorEntry = (
    projector: string,
    cursor: number,
    options?: { readonly force?: boolean },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const state = getCursorState(projector);
      const normalizedCursor = Number.isFinite(cursor) ? Math.max(0, Math.trunc(cursor)) : 0;
      if (normalizedCursor <= state.lastPersisted) {
        return;
      }

      state.pending = Math.max(state.pending, normalizedCursor);
      const shouldPersist =
        options?.force === true ||
        state.pending - state.lastPersisted >= PROVIDER_DAEMON_RUNTIME_CURSOR_PERSIST_INTERVAL;
      if (!shouldPersist) {
        return;
      }

      yield* Effect.gen(function* () {
        const cursorToPersist = state.pending;
        const updatedAt = DateTime.formatIso(yield* DateTime.now);
        // A read-then-upsert fence is not sufficient here: a short-lived old
        // backend can race a replacement between those two statements and
        // overwrite the replacement's newer checkpoint. Keep the maximum in
        // one SQLite statement so the durable cursor is monotonic across every
        // desktop restart/adoption overlap. Preserve the timestamp when the
        // candidate loses that race so diagnostics describe real progress.
        const [persisted] = yield* sql<{ readonly lastAppliedSequence: number }>`
          INSERT INTO projection_state (
            projector,
            last_applied_sequence,
            updated_at
          )
          VALUES (
            ${projector},
            ${cursorToPersist},
            ${updatedAt}
          )
          ON CONFLICT (projector)
          DO UPDATE SET
            last_applied_sequence = MAX(
              projection_state.last_applied_sequence,
              excluded.last_applied_sequence
            ),
            updated_at = CASE
              WHEN excluded.last_applied_sequence > projection_state.last_applied_sequence
                THEN excluded.updated_at
              ELSE projection_state.updated_at
            END
          RETURNING last_applied_sequence AS "lastAppliedSequence"
        `;
        if (
          persisted === undefined ||
          !Number.isSafeInteger(persisted.lastAppliedSequence) ||
          persisted.lastAppliedSequence < 0
        ) {
          return yield* Effect.die(
            "Provider runtime ingestion cursor UPSERT returned an invalid sequence.",
          );
        }
        state.lastPersisted = persisted.lastAppliedSequence;
        state.pending = Math.max(state.pending, persisted.lastAppliedSequence);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider runtime ingestion cursor persist failed", {
            projector,
            cursor: state.pending,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    });

  const persistAllDirtyProviderDaemonCursors = (options?: {
    readonly force?: boolean;
  }): Effect.Effect<void> =>
    Effect.forEach(
      Array.from(cursorStates.entries()),
      ([projector, state]) =>
        state.pending > state.lastPersisted
          ? persistProviderDaemonCursorEntry(projector, state.pending, options)
          : Effect.void,
      { concurrency: 1, discard: true },
    );

  const observeProcessedDaemonCursor = (
    entry: { readonly projector: string; readonly cursor: number } | undefined,
  ): Effect.Effect<void> => {
    if (entry === undefined) return Effect.void;
    if (entry.projector === primaryDaemonCursorProjector) {
      recordProviderRuntimeIngestionCursor(entry.cursor);
    }
    return persistProviderDaemonCursorEntry(entry.projector, entry.cursor);
  };

  yield* Effect.addFinalizer(() => persistAllDirtyProviderDaemonCursors({ force: true }));

  const turnMessageIdsByTurnKey = yield* Cache.make<string, Set<MessageId>>({
    capacity: TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY,
    timeToLive: TURN_MESSAGE_IDS_BY_TURN_TTL,
    lookup: () => Effect.succeed(new Set<MessageId>()),
  });

  const bufferedAssistantTextByMessageId = yield* Cache.make<MessageId, string>({
    capacity: BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_CACHE_CAPACITY,
    timeToLive: BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_TTL,
    lookup: () => Effect.succeed(""),
  });
  const streamedAssistantMessageIds = yield* Cache.make<MessageId, true>({
    capacity: STREAMED_MESSAGE_IDS_CACHE_CAPACITY,
    timeToLive: STREAMED_MESSAGE_IDS_TTL,
    lookup: () => Effect.succeed(true),
  });
  const assistantStreamCommitmentsByMessageId = yield* Cache.make<
    MessageId,
    AssistantStreamTextCommitment
  >({
    capacity: ASSISTANT_STREAM_COMMITMENT_CACHE_CAPACITY,
    timeToLive: ASSISTANT_STREAM_COMMITMENT_TTL,
    lookup: () => Effect.succeed(new AssistantStreamTextCommitment()),
  });

  const assistantSegmentStateByTurnKey = yield* Cache.make<string, AssistantTurnSegmentState>({
    capacity: TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY,
    timeToLive: TURN_MESSAGE_IDS_BY_TURN_TTL,
    lookup: () =>
      Effect.die(
        new Error("assistant segment state should be read through getOption before initialization"),
      ),
  });

  const bufferedProposedPlanById = yield* Cache.make<string, { text: string; createdAt: string }>({
    capacity: BUFFERED_PROPOSED_PLAN_BY_ID_CACHE_CAPACITY,
    timeToLive: BUFFERED_PROPOSED_PLAN_BY_ID_TTL,
    lookup: () => Effect.succeed({ text: "", createdAt: "" }),
  });
  const processedRuntimeEventIds = yield* Cache.make<string, true>({
    capacity: PROCESSED_RUNTIME_EVENT_IDS_CACHE_CAPACITY,
    timeToLive: PROCESSED_RUNTIME_EVENT_IDS_TTL,
    lookup: () => Effect.succeed(true),
  });
  const hardDeletedThreadCache = yield* Cache.make<ThreadId, boolean>({
    capacity: HARD_DELETED_THREAD_CACHE_CAPACITY,
    timeToLive: HARD_DELETED_THREAD_CACHE_TTL,
    lookup: (threadId) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{ readonly retired: number }>`
          SELECT EXISTS (
            SELECT 1
            FROM hard_deleted_threads
            WHERE thread_id = ${threadId}
          ) AS retired
        `;
        // Fail closed if SQLite returns an unexpected row shape. A false
        // negative here could let a replay mutate in-memory buffers before the
        // database trigger rejects its eventual command.
        return row?.retired === 1;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("hard-delete tombstone lookup failed closed", {
            threadId,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(true)),
        ),
      ),
  });
  // This set contains only deletions currently executing in this process and
  // is removed after the engine's durable tombstone/purge succeeds. It closes
  // the narrow race where an already-running cache lookup could otherwise
  // publish `false` after retirement called Cache.set(true).
  const hardDeleteRetiringThreadIds = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());

  const resolveThreadDetail = Effect.fn("resolveThreadDetail")(function* (threadId: ThreadId) {
    return yield* projectionSnapshotQuery
      .getThreadDetailById(threadId)
      .pipe(Effect.map(Option.getOrUndefined));
  });

  const resolveThreadShell = Effect.fn("resolveThreadShell")(function* (threadId: ThreadId) {
    const read =
      projectionSnapshotQuery.getThreadRuntimeShellById ??
      projectionSnapshotQuery.getThreadShellById;
    return yield* read(threadId).pipe(Effect.map(Option.getOrUndefined));
  });

  const rememberAssistantMessageId = (threadId: ThreadId, turnId: TurnId, messageId: MessageId) =>
    Cache.getOption(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId)).pipe(
      Effect.flatMap((existingIds) =>
        Cache.set(
          turnMessageIdsByTurnKey,
          providerTurnKey(threadId, turnId),
          Option.match(existingIds, {
            onNone: () => new Set([messageId]),
            onSome: (ids) => {
              const nextIds = new Set(ids);
              nextIds.add(messageId);
              return nextIds;
            },
          }),
        ),
      ),
    );

  const forgetAssistantMessageId = (threadId: ThreadId, turnId: TurnId, messageId: MessageId) =>
    Cache.getOption(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId)).pipe(
      Effect.flatMap((existingIds) =>
        Option.match(existingIds, {
          onNone: () => Effect.void,
          onSome: (ids) => {
            const nextIds = new Set(ids);
            nextIds.delete(messageId);
            if (nextIds.size === 0) {
              return Cache.invalidate(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId));
            }
            return Cache.set(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId), nextIds);
          },
        }),
      ),
    );

  const getAssistantMessageIdsForTurn = (threadId: ThreadId, turnId: TurnId) =>
    Cache.getOption(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId)).pipe(
      Effect.map((existingIds) =>
        Option.getOrElse(existingIds, (): Set<MessageId> => new Set<MessageId>()),
      ),
    );

  const clearAssistantMessageIdsForTurn = (threadId: ThreadId, turnId: TurnId) =>
    Cache.invalidate(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId));

  const getAssistantTurnSegmentState = (threadId: ThreadId, turnId: TurnId) =>
    Cache.getOption(assistantSegmentStateByTurnKey, providerTurnKey(threadId, turnId));

  const getAssistantSegmentStateForEvent = (
    threadId: ThreadId,
    turnId: TurnId,
    event: ProviderRuntimeEvent,
  ) =>
    getAssistantTurnSegmentState(threadId, turnId).pipe(
      Effect.map((turnState) =>
        Option.flatMap(turnState, (entry) => {
          const state = entry.channels.get(assistantSegmentChannelKeyFromEvent(event));
          return state === undefined ? Option.none<AssistantSegmentState>() : Option.some(state);
        }),
      ),
    );

  const getActiveAssistantSegmentsForTurn = (threadId: ThreadId, turnId: TurnId) =>
    getAssistantTurnSegmentState(threadId, turnId).pipe(
      Effect.map((turnState) =>
        Option.match(turnState, {
          onNone: () => [] as ReadonlyArray<readonly [string, AssistantSegmentState]>,
          onSome: (entry) =>
            Array.from(entry.channels.entries()).filter(
              (candidate): candidate is [string, AssistantSegmentState] =>
                candidate[1].activeMessageId !== null,
            ),
        }),
      ),
    );

  const setAssistantSegmentStateForEvent = (
    threadId: ThreadId,
    turnId: TurnId,
    event: ProviderRuntimeEvent,
    state: AssistantSegmentState,
  ) =>
    getAssistantTurnSegmentState(threadId, turnId).pipe(
      Effect.flatMap((existingState) => {
        const channels = new Map(
          Option.match(existingState, {
            onNone: () => [] as ReadonlyArray<readonly [string, AssistantSegmentState]>,
            onSome: (entry) => entry.channels,
          }),
        );
        channels.set(assistantSegmentChannelKeyFromEvent(event), state);
        return Cache.set(assistantSegmentStateByTurnKey, providerTurnKey(threadId, turnId), {
          channels,
        });
      }),
    );

  const setAssistantSegmentStateForChannel = (
    threadId: ThreadId,
    turnId: TurnId,
    channelKey: string,
    state: AssistantSegmentState,
  ) =>
    getAssistantTurnSegmentState(threadId, turnId).pipe(
      Effect.flatMap((existingState) => {
        const channels = new Map(
          Option.match(existingState, {
            onNone: () => [] as ReadonlyArray<readonly [string, AssistantSegmentState]>,
            onSome: (entry) => entry.channels,
          }),
        );
        channels.set(channelKey, state);
        return Cache.set(assistantSegmentStateByTurnKey, providerTurnKey(threadId, turnId), {
          channels,
        });
      }),
    );

  const clearAssistantSegmentStateForTurn = (threadId: ThreadId, turnId: TurnId) =>
    Cache.invalidate(assistantSegmentStateByTurnKey, providerTurnKey(threadId, turnId));

  const getActiveAssistantMessageIdForEvent = (
    threadId: ThreadId,
    turnId: TurnId,
    event: ProviderRuntimeEvent,
  ) =>
    getAssistantSegmentStateForEvent(threadId, turnId, event).pipe(
      Effect.map((state) =>
        Option.flatMap(state, (entry) =>
          entry.activeMessageId ? Option.some(entry.activeMessageId) : Option.none(),
        ),
      ),
    );

  const getMatchingActiveAssistantMessageIdForEvent = (
    threadId: ThreadId,
    turnId: TurnId,
    event: ProviderRuntimeEvent,
  ) =>
    getAssistantSegmentStateForEvent(threadId, turnId, event).pipe(
      Effect.map((state) =>
        Option.flatMap(state, (entry) => {
          if (!entry.activeMessageId) {
            return Option.none<MessageId>();
          }

          if (!assistantSegmentHasStableItemKey(event)) {
            return Option.some(entry.activeMessageId);
          }

          return entry.baseKey === assistantSegmentBaseKeyFromEvent(event)
            ? Option.some(entry.activeMessageId)
            : Option.none<MessageId>();
        }),
      ),
    );

  const startAssistantSegmentForTurn = (input: {
    threadId: ThreadId;
    turnId: TurnId;
    baseKey: string;
    event: ProviderRuntimeEvent;
  }) =>
    getAssistantSegmentStateForEvent(input.threadId, input.turnId, input.event).pipe(
      Effect.flatMap((existingState) =>
        Effect.gen(function* () {
          const nextState = Option.match(existingState, {
            onNone: () => ({
              baseKey: input.baseKey,
              nextSegmentIndex: 1,
              activeMessageId: assistantSegmentMessageId(input.baseKey, 0),
            }),
            onSome: (state) => {
              const segmentIndex = state.baseKey === input.baseKey ? state.nextSegmentIndex : 0;
              const messageId = assistantSegmentMessageId(input.baseKey, segmentIndex);
              return {
                baseKey: input.baseKey,
                nextSegmentIndex: state.baseKey === input.baseKey ? state.nextSegmentIndex + 1 : 1,
                activeMessageId: messageId,
              } satisfies AssistantSegmentState;
            },
          });
          yield* setAssistantSegmentStateForEvent(
            input.threadId,
            input.turnId,
            input.event,
            nextState,
          );
          return nextState.activeMessageId!;
        }),
      ),
    );

  const getOrCreateAssistantMessageId = (input: {
    threadId: ThreadId;
    event: ProviderRuntimeEvent;
    turnId?: TurnId;
  }) =>
    Effect.gen(function* () {
      if (!input.turnId) {
        return assistantSegmentMessageId(assistantSegmentBaseKeyFromEvent(input.event), 0);
      }

      const activeMessageId = yield* getActiveAssistantMessageIdForEvent(
        input.threadId,
        input.turnId,
        input.event,
      );
      if (Option.isSome(activeMessageId)) {
        const state = yield* getAssistantSegmentStateForEvent(
          input.threadId,
          input.turnId,
          input.event,
        );
        const incomingBaseKey = assistantSegmentBaseKeyFromEvent(input.event);
        if (
          Option.isSome(state) &&
          (!assistantSegmentHasStableItemKey(input.event) ||
            state.value.baseKey === incomingBaseKey)
        ) {
          return activeMessageId.value;
        }
      }

      return yield* startAssistantSegmentForTurn({
        threadId: input.threadId,
        turnId: input.turnId,
        baseKey: assistantSegmentBaseKeyFromEvent(input.event),
        event: input.event,
      });
    });

  const appendBufferedAssistantText = (messageId: MessageId, delta: string) =>
    Cache.getOption(bufferedAssistantTextByMessageId, messageId).pipe(
      Effect.flatMap((existingText) =>
        Effect.gen(function* () {
          const nextText = Option.match(existingText, {
            onNone: () => delta,
            onSome: (text) => `${text}${delta}`,
          });
          if (nextText.length <= MAX_BUFFERED_ASSISTANT_CHARS) {
            yield* Cache.set(bufferedAssistantTextByMessageId, messageId, nextText);
            return "";
          }

          // Safety valve: flush full buffered text as an assistant delta to cap memory.
          yield* Cache.invalidate(bufferedAssistantTextByMessageId, messageId);
          return nextText;
        }),
      ),
    );

  const appendStreamingAssistantText = (messageId: MessageId, delta: string) =>
    Effect.gen(function* () {
      const alreadyStreamed = yield* Cache.getOption(streamedAssistantMessageIds, messageId);
      if (Option.isNone(alreadyStreamed)) {
        // Match the Codex CLI's perceived responsiveness by projecting the
        // first assistant bytes immediately, then coalesce following deltas
        // before they cross Cafe's durable event/projection boundary. The
        // app-server emits fine-grained token deltas intended for a live
        // terminal stream; persisting each one rewrites the accumulated
        // message row repeatedly and turns long answers into quadratic I/O.
        yield* Cache.set(streamedAssistantMessageIds, messageId, true);
        return delta;
      }

      const existingText = yield* Cache.getOption(bufferedAssistantTextByMessageId, messageId);
      const nextText = Option.match(existingText, {
        onNone: () => delta,
        onSome: (text) => `${text}${delta}`,
      });
      if (
        nextText.length >= STREAMING_ASSISTANT_DELTA_FLUSH_CHARS ||
        nextText.length > MAX_BUFFERED_ASSISTANT_CHARS ||
        delta.includes("\n") ||
        STREAMING_ASSISTANT_PUNCTUATION_FLUSH_REGEX.test(delta)
      ) {
        yield* Cache.invalidate(bufferedAssistantTextByMessageId, messageId);
        return nextText;
      }

      yield* Cache.set(bufferedAssistantTextByMessageId, messageId, nextText);
      return "";
    });

  const takeBufferedAssistantText = (messageId: MessageId) =>
    Cache.getOption(bufferedAssistantTextByMessageId, messageId).pipe(
      Effect.flatMap((existingText) =>
        Cache.invalidate(bufferedAssistantTextByMessageId, messageId).pipe(
          Effect.as(Option.getOrElse(existingText, () => "")),
        ),
      ),
    );

  const clearBufferedAssistantText = (messageId: MessageId) =>
    Cache.invalidate(bufferedAssistantTextByMessageId, messageId);

  const recordAssistantStreamText = (messageId: MessageId, delta: string) =>
    Cache.getOption(assistantStreamCommitmentsByMessageId, messageId).pipe(
      Effect.flatMap((existingCommitment) =>
        Effect.sync(() => {
          const commitment = Option.getOrElse(
            existingCommitment,
            () => new AssistantStreamTextCommitment(),
          );
          // ProviderRuntimeIngestion's drainable worker processes canonical
          // events serially, so this mutable hash update preserves native delta
          // order without retaining another full copy of long assistant text.
          commitment.append(delta);
          return commitment;
        }),
      ),
      Effect.flatMap((commitment) =>
        Cache.set(assistantStreamCommitmentsByMessageId, messageId, commitment),
      ),
    );

  const appendBufferedProposedPlan = (planId: string, delta: string, createdAt: string) =>
    Cache.getOption(bufferedProposedPlanById, planId).pipe(
      Effect.flatMap((existingEntry) => {
        const existing = Option.getOrUndefined(existingEntry);
        return Cache.set(bufferedProposedPlanById, planId, {
          text: `${existing?.text ?? ""}${delta}`,
          createdAt:
            existing?.createdAt && existing.createdAt.length > 0 ? existing.createdAt : createdAt,
        });
      }),
    );

  const takeBufferedProposedPlan = (planId: string) =>
    Cache.getOption(bufferedProposedPlanById, planId).pipe(
      Effect.flatMap((existingEntry) =>
        Cache.invalidate(bufferedProposedPlanById, planId).pipe(
          Effect.as(Option.getOrUndefined(existingEntry)),
        ),
      ),
    );

  const clearBufferedProposedPlan = (planId: string) =>
    Cache.invalidate(bufferedProposedPlanById, planId);

  const clearAssistantMessageState = (messageId: MessageId) =>
    Effect.all(
      [
        clearBufferedAssistantText(messageId),
        Cache.invalidate(streamedAssistantMessageIds, messageId),
        Cache.invalidate(assistantStreamCommitmentsByMessageId, messageId),
      ],
      { discard: true },
    );

  const flushBufferedAssistantMessage = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    messageId: MessageId;
    turnId?: TurnId;
    createdAt: string;
    commandTag: string;
  }) =>
    Effect.gen(function* () {
      const bufferedText = yield* takeBufferedAssistantText(input.messageId);
      if (!hasRenderableAssistantText(bufferedText)) {
        return false;
      }

      yield* orchestrationEngine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: providerCommandId(input.event, input.commandTag, input.messageId),
        threadId: input.threadId,
        messageId: input.messageId,
        delta: bufferedText,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        createdAt: input.createdAt,
      });
      return true;
    });

  const flushBufferedAssistantMessagesForTurn = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    turnId: TurnId;
    createdAt: string;
    commandTag: string;
  }) =>
    Effect.gen(function* () {
      const assistantMessageIds = yield* getAssistantMessageIdsForTurn(
        input.threadId,
        input.turnId,
      );
      const flushedMessageIds = new Set<MessageId>();
      yield* Effect.forEach(
        assistantMessageIds,
        (messageId) =>
          flushBufferedAssistantMessage({
            event: input.event,
            threadId: input.threadId,
            messageId,
            turnId: input.turnId,
            createdAt: input.createdAt,
            commandTag: input.commandTag,
          }).pipe(
            Effect.tap((flushed) =>
              flushed ? Effect.sync(() => flushedMessageIds.add(messageId)) : Effect.void,
            ),
          ),
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
      return flushedMessageIds;
    });

  const finalizeAssistantMessage = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    messageId: MessageId;
    turnId?: TurnId;
    createdAt: string;
    commandTag: string;
    finalDeltaCommandTag: string;
    fallbackText?: string;
    projectedText?: string;
    hasProjectedMessage?: boolean;
  }) =>
    Effect.gen(function* () {
      const bufferedText = yield* takeBufferedAssistantText(input.messageId);
      const streamCommitment = yield* Cache.getOption(
        assistantStreamCommitmentsByMessageId,
        input.messageId,
      );
      const streamObserved = Option.isSome(streamCommitment);
      const canonicalFinalText = streamObserved
        ? hasRenderableAssistantText(input.fallbackText) &&
          streamCommitment.value.matchesPrefixOf(input.fallbackText!)
          ? input.fallbackText
          : undefined
        : input.fallbackText;
      if (
        streamObserved &&
        hasRenderableAssistantText(input.fallbackText) &&
        canonicalFinalText === undefined
      ) {
        // A lossy provider mapping (even trimming a final newline) can make an
        // otherwise authoritative completion fail this exact-text boundary.
        // Keep the strict commitment check and make the refusal observable
        // without retaining provider text, digests or conversation identities.
        // This is completion-only, not per-token work; consuming the commitment
        // below and canonical-event deduplication bound repeated observations.
        yield* Effect.logWarning("provider.assistantCompletion/textMismatch", {
          provider: input.event.provider,
          reason:
            input.fallbackText!.length < streamCommitment.value.codeUnitLength
              ? "completion-shorter-than-stream"
              : "completion-prefix-mismatch",
          streamedCodeUnits: streamCommitment.value.codeUnitLength,
          completionCodeUnits: input.fallbackText!.length,
        });
      }
      const text = completedAssistantTextDelta({
        bufferedText,
        fallbackText: input.fallbackText,
        projectedText: input.projectedText,
        streamObserved,
      });
      const hasRenderableText = hasRenderableAssistantText(text);
      const hasCanonicalFinalText = hasRenderableAssistantText(canonicalFinalText);

      if (hasRenderableText) {
        yield* orchestrationEngine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: providerCommandId(input.event, input.finalDeltaCommandTag, input.messageId),
          threadId: input.threadId,
          messageId: input.messageId,
          delta: text,
          ...(input.turnId ? { turnId: input.turnId } : {}),
          createdAt: input.createdAt,
        });
      }

      if (input.hasProjectedMessage || hasRenderableText || hasCanonicalFinalText) {
        yield* orchestrationEngine.dispatch({
          type: "thread.message.assistant.complete",
          commandId: providerCommandId(input.event, input.commandTag, input.messageId),
          threadId: input.threadId,
          messageId: input.messageId,
          ...(canonicalFinalText !== undefined ? { finalText: canonicalFinalText } : {}),
          ...(input.turnId ? { turnId: input.turnId } : {}),
          createdAt: input.createdAt,
        });
      }
      yield* clearAssistantMessageState(input.messageId);
    });

  const finalizeActiveAssistantSegmentForTurn = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    turnId: TurnId;
    createdAt: string;
    commandTag: string;
    finalDeltaCommandTag: string;
    hasProjectedMessage: boolean;
    flushedMessageIds?: ReadonlySet<MessageId>;
  }) =>
    Effect.gen(function* () {
      const activeSegments = yield* getActiveAssistantSegmentsForTurn(input.threadId, input.turnId);
      yield* Effect.forEach(
        activeSegments,
        ([channelKey, state]) => {
          const activeMessageId = state.activeMessageId;
          if (!activeMessageId) {
            return Effect.void;
          }
          return Effect.gen(function* () {
            yield* finalizeAssistantMessage({
              event: input.event,
              threadId: input.threadId,
              messageId: activeMessageId,
              turnId: input.turnId,
              createdAt: input.createdAt,
              commandTag: input.commandTag,
              finalDeltaCommandTag: input.finalDeltaCommandTag,
              hasProjectedMessage:
                input.hasProjectedMessage ||
                (input.flushedMessageIds?.has(activeMessageId) ?? false),
            });
            yield* forgetAssistantMessageId(input.threadId, input.turnId, activeMessageId);
            yield* setAssistantSegmentStateForChannel(input.threadId, input.turnId, channelKey, {
              ...state,
              activeMessageId: null,
            });
          });
        },
        { concurrency: 1, discard: true },
      );
    });

  const finalizeActiveAssistantSegmentBeforeItemSwitch = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    turnId: TurnId;
    createdAt: string;
  }) =>
    Effect.gen(function* () {
      if (!assistantSegmentHasStableItemKey(input.event)) {
        return;
      }

      const state = yield* getAssistantSegmentStateForEvent(
        input.threadId,
        input.turnId,
        input.event,
      );
      if (
        Option.isNone(state) ||
        !state.value.activeMessageId ||
        state.value.baseKey === assistantSegmentBaseKeyFromEvent(input.event)
      ) {
        return;
      }

      const detailedThread = yield* resolveThreadDetail(input.threadId);
      const activeMessageId = state.value.activeMessageId;
      yield* finalizeAssistantMessage({
        event: input.event,
        threadId: input.threadId,
        messageId: activeMessageId,
        turnId: input.turnId,
        createdAt: input.createdAt,
        commandTag: "assistant-complete-on-item-switch",
        finalDeltaCommandTag: "assistant-delta-finalize-on-item-switch",
        hasProjectedMessage:
          detailedThread?.messages.some((message) => message.id === activeMessageId) ?? false,
      });
      yield* forgetAssistantMessageId(input.threadId, input.turnId, activeMessageId);
    });

  const upsertProposedPlan = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    threadProposedPlans: ReadonlyArray<{
      id: string;
      createdAt: string;
      implementedAt: string | null;
      implementationThreadId: ThreadId | null;
    }>;
    planId: string;
    turnId?: TurnId;
    planMarkdown: string | undefined;
    createdAt: string;
    updatedAt: string;
  }) =>
    Effect.gen(function* () {
      const planMarkdown = normalizeProposedPlanMarkdown(input.planMarkdown);
      if (!planMarkdown) {
        return;
      }

      const existingPlan = findProposedPlanById(input.threadProposedPlans, input.planId);
      yield* orchestrationEngine.dispatch({
        type: "thread.proposed-plan.upsert",
        commandId: providerCommandId(input.event, "proposed-plan-upsert", input.planId),
        threadId: input.threadId,
        proposedPlan: {
          id: input.planId,
          turnId: input.turnId ?? null,
          planMarkdown,
          implementedAt: existingPlan?.implementedAt ?? null,
          implementationThreadId: existingPlan?.implementationThreadId ?? null,
          createdAt: existingPlan?.createdAt ?? input.createdAt,
          updatedAt: input.updatedAt,
        },
        createdAt: input.updatedAt,
      });
    });

  const finalizeBufferedProposedPlan = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    threadProposedPlans: ReadonlyArray<{
      id: string;
      createdAt: string;
      implementedAt: string | null;
      implementationThreadId: ThreadId | null;
    }>;
    planId: string;
    turnId?: TurnId;
    fallbackMarkdown?: string;
    updatedAt: string;
  }) =>
    Effect.gen(function* () {
      const bufferedPlan = yield* takeBufferedProposedPlan(input.planId);
      const bufferedMarkdown = normalizeProposedPlanMarkdown(bufferedPlan?.text);
      const fallbackMarkdown = normalizeProposedPlanMarkdown(input.fallbackMarkdown);
      const planMarkdown = bufferedMarkdown ?? fallbackMarkdown;
      if (!planMarkdown) {
        return;
      }

      yield* upsertProposedPlan({
        event: input.event,
        threadId: input.threadId,
        threadProposedPlans: input.threadProposedPlans,
        planId: input.planId,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        planMarkdown,
        createdAt:
          bufferedPlan?.createdAt && bufferedPlan.createdAt.length > 0
            ? bufferedPlan.createdAt
            : input.updatedAt,
        updatedAt: input.updatedAt,
      });
      yield* clearBufferedProposedPlan(input.planId);
    });

  const clearTurnStateForSession = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const prefix = `${threadId}:`;
      const proposedPlanPrefix = `plan:${threadId}:`;
      const turnKeys = Array.from(yield* Cache.keys(turnMessageIdsByTurnKey));
      const assistantSegmentKeys = Array.from(yield* Cache.keys(assistantSegmentStateByTurnKey));
      const proposedPlanKeys = Array.from(yield* Cache.keys(bufferedProposedPlanById));
      yield* Effect.forEach(
        turnKeys,
        (key) =>
          Effect.gen(function* () {
            if (!key.startsWith(prefix)) {
              return;
            }

            const messageIds = yield* Cache.getOption(turnMessageIdsByTurnKey, key);
            if (Option.isSome(messageIds)) {
              yield* Effect.forEach(messageIds.value, clearAssistantMessageState, {
                concurrency: 1,
              }).pipe(Effect.asVoid);
            }

            yield* Cache.invalidate(turnMessageIdsByTurnKey, key);
          }),
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
      yield* Effect.forEach(
        assistantSegmentKeys,
        (key) =>
          key.startsWith(prefix)
            ? Cache.invalidate(assistantSegmentStateByTurnKey, key)
            : Effect.void,
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
      yield* Effect.forEach(
        proposedPlanKeys,
        (key) =>
          key.startsWith(proposedPlanPrefix)
            ? Cache.invalidate(bufferedProposedPlanById, key)
            : Effect.void,
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
    });

  const getSourceProposedPlanReferenceForPendingTurnStart = Effect.fn(
    "getSourceProposedPlanReferenceForPendingTurnStart",
  )(function* (threadId: ThreadId) {
    const pendingTurnStart = yield* projectionTurnRepository.getPendingTurnStartByThreadId({
      threadId,
    });
    if (Option.isNone(pendingTurnStart)) {
      return null;
    }

    const sourceThreadId = pendingTurnStart.value.sourceProposedPlanThreadId;
    const sourcePlanId = pendingTurnStart.value.sourceProposedPlanId;
    if (sourceThreadId === null || sourcePlanId === null) {
      return null;
    }

    return {
      sourceThreadId,
      sourcePlanId,
    } as const;
  });

  const getProviderSessionForThread = (threadId: ThreadId) =>
    providerService.getSession
      ? providerService.getSession(threadId)
      : providerService
          .listSessions()
          .pipe(
            Effect.map((sessions) =>
              Option.fromNullishOr(sessions.find((entry) => entry.threadId === threadId)),
            ),
          );

  const getExpectedProviderTurnIdForThread = Effect.fn("getExpectedProviderTurnIdForThread")(
    function* (threadId: ThreadId) {
      const session = Option.getOrUndefined(yield* getProviderSessionForThread(threadId));
      return session?.activeTurnId;
    },
  );

  const getRunningProviderTurnIdForThread = Effect.fn("getRunningProviderTurnIdForThread")(
    function* (threadId: ThreadId) {
      const session = Option.getOrUndefined(yield* getProviderSessionForThread(threadId));
      return session?.status === "running" ? session.activeTurnId : undefined;
    },
  );

  /**
   * A provider process may emit startup/readiness notifications before its
   * resume request fails. Even `session.started` and `thread.started` only
   * describe provider initialization, not acceptance of the pending user turn.
   * Those events remain in the daemon journal after the failed adapter scope
   * is gone. They are not proof that a usable session exists, so a previous
   * start failure may be cleared only when the current ProviderService can
   * name a matching registered session newer than the failure (or fresh user
   * intent is pending). An already-ready process can reject turn admission,
   * such as when another conversation still owns its selected desktop.
   */
  const hasRegisteredSessionForFailureRecovery = Effect.fn(
    "hasRegisteredSessionForFailureRecovery",
  )(function* (event: ProviderRuntimeEvent, failedAt: string) {
    if (!(Date.parse(event.createdAt) > Date.parse(failedAt))) return false;
    const sessionOption = yield* getProviderSessionForThread(event.threadId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider runtime ingestion could not verify failed-session recovery", {
          threadId: event.threadId,
          provider: event.provider,
          providerInstanceId: event.providerInstanceId,
          eventId: event.eventId,
          eventType: event.type,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(sessionOption)) {
      return false;
    }
    const session = sessionOption.value;
    return (
      session.threadId === event.threadId &&
      session.provider === event.provider &&
      (event.providerInstanceId === undefined ||
        session.providerInstanceId === event.providerInstanceId) &&
      Date.parse(session.updatedAt) > Date.parse(failedAt) &&
      (session.status === "ready" || session.status === "running")
    );
  });

  const getSourceProposedPlanReferenceForAcceptedTurnStart = Effect.fn(
    "getSourceProposedPlanReferenceForAcceptedTurnStart",
  )(function* (threadId: ThreadId, eventTurnId: TurnId | undefined) {
    if (eventTurnId === undefined) {
      return null;
    }

    const expectedTurnId = yield* getExpectedProviderTurnIdForThread(threadId);
    if (!sameId(expectedTurnId, eventTurnId)) {
      return null;
    }

    return yield* getSourceProposedPlanReferenceForPendingTurnStart(threadId);
  });

  const markSourceProposedPlanImplemented = Effect.fn("markSourceProposedPlanImplemented")(
    function* (
      sourceThreadId: ThreadId,
      sourcePlanId: OrchestrationProposedPlanId,
      implementationThreadId: ThreadId,
      implementedAt: string,
    ) {
      const sourceThread = yield* resolveThreadDetail(sourceThreadId);
      const sourcePlan = sourceThread?.proposedPlans.find((entry) => entry.id === sourcePlanId);
      if (!sourceThread || !sourcePlan || sourcePlan.implementedAt !== null) {
        return;
      }

      yield* orchestrationEngine.dispatch({
        type: "thread.proposed-plan.upsert",
        commandId: CommandId.make(
          `provider:source-proposed-plan-implemented:${implementationThreadId}:${crypto.randomUUID()}`,
        ),
        threadId: sourceThread.id,
        proposedPlan: {
          ...sourcePlan,
          implementedAt,
          implementationThreadId,
          updatedAt: implementedAt,
        },
        createdAt: implementedAt,
      });
    },
  );

  const processRuntimeEvent = (event: ProviderRuntimeEvent) =>
    Effect.gen(function* () {
      const thread = yield* resolveThreadShell(event.threadId);
      if (!thread) return;

      let loadedThreadDetail: OrchestrationThread | null | undefined;
      const getLoadedThreadDetail = () =>
        Effect.gen(function* () {
          if (loadedThreadDetail !== undefined) {
            return loadedThreadDetail;
          }
          loadedThreadDetail = (yield* resolveThreadDetail(thread.id)) ?? null;
          return loadedThreadDetail;
        });

      const now = event.createdAt;
      const eventTurnId = toTurnId(event.turnId);
      const activeTurnId = thread.session?.activeTurnId ?? null;

      // Durable activity is history, not a lease. Only exact same-context
      // observations or a current authenticated adapter inventory may establish
      // parent liveness. Ordinary tokens never poll that inventory; stale child
      // progress retains its original context in history without reopening the
      // current session. A failed read is uncertainty, not an empty runtime.
      const sameRuntimeBinding =
        thread.session?.providerName === event.provider &&
        thread.session.providerInstanceId === event.providerInstanceId;
      const incomingRuntimeId = event.subagentRuntimeId;
      const currentRuntimeId = thread.session?.subagentRuntimeId;
      const isRuntimeAdmissionEvent =
        event.type === "session.started" ||
        event.type === "thread.started" ||
        event.type === "turn.started" ||
        (currentRuntimeId == null && runtimeSubagentHasCurrentContextProof(event)) ||
        (event.type === "session.state.changed" &&
          (event.payload.state === "starting" || event.payload.state === "ready"));
      const runtimeGenerationVerified =
        incomingRuntimeId === undefined
          ? currentRuntimeId == null
          : sameRuntimeBinding && incomingRuntimeId === currentRuntimeId
            ? true
            : isRuntimeAdmissionEvent &&
              (yield* getProviderSessionForThread(event.threadId).pipe(
                Effect.map((sessionOption) => {
                  if (Option.isNone(sessionOption)) {
                    return false;
                  }
                  const session = sessionOption.value;
                  return (
                    session.threadId === event.threadId &&
                    session.provider === event.provider &&
                    session.providerInstanceId === event.providerInstanceId &&
                    session.subagentRuntimeId === incomingRuntimeId &&
                    session.status !== "closed"
                  );
                }),
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(false),
                ),
              ));

      // Only item-scoped MCP status messages are advisory. Other tool
      // heartbeats can still trigger the existing native inventory repair.
      if (
        event.type === "tool.progress" &&
        event.provider === "codex" &&
        event.itemId &&
        event.payload.summary &&
        (!runtimeGenerationVerified ||
          !sameRuntimeBinding ||
          !incomingRuntimeId ||
          incomingRuntimeId !== currentRuntimeId ||
          !activeTurnId ||
          eventTurnId !== activeTurnId)
      )
        return;

      if (event.type === "thread.token-usage.updated" && event.provider === "gemini") {
        const { usedTokens, maxTokens } = event.payload.usage;
        if (
          sameRuntimeBinding &&
          runtimeGenerationVerified &&
          incomingRuntimeId !== undefined &&
          (thread.session?.status === "starting" ||
            thread.session?.status === "running" ||
            thread.session?.status === "ready" ||
            thread.session?.status === "idle") &&
          Number.isSafeInteger(usedTokens) &&
          usedTokens >= 0 &&
          maxTokens !== undefined &&
          Number.isSafeInteger(maxTokens) &&
          maxTokens > 0
        ) {
          // Context occupancy is an observation, even at zero or between
          // turns. Exact-owner admission prevents a retired process replacing
          // the meter; a context update never advances work or usage totals.
          yield* orchestrationEngine
            .dispatch({
              type: "thread.activity.append",
              commandId: providerCommandId(event, "gemini-context-window"),
              threadId: thread.id,
              expectedSubagentRuntimeId: incomingRuntimeId,
              activity: {
                id: event.eventId,
                createdAt: now,
                tone: "info",
                kind: "context-window.updated",
                summary: "Context window updated",
                payload: { usedTokens, maxTokens, geminiContextWindowVersion: 1 },
                turnId: eventTurnId ?? null,
              },
              createdAt: now,
            })
            .pipe(Effect.catchIf(isSupersededSessionLifecycle, () => Effect.void));
        }
        return;
      }

      if (
        event.type === "turn.steer.muse-receipt" ||
        event.type === "turn.steer.gemini-submitted" ||
        event.type === "turn.steer.gemini-settled"
      ) {
        // These receipts observe one exact adapter request independently of
        // the turn's lifecycle. Neither can trigger delivery or owner recovery.
        if (sameRuntimeBinding && runtimeGenerationVerified) {
          const muse = event.type === "turn.steer.muse-receipt";
          const submitted = event.type === "turn.steer.gemini-submitted";
          const outcome = submitted ? undefined : event.payload.outcome;
          const stopReason =
            event.type === "turn.steer.gemini-settled" ? event.payload.stopReason : undefined;
          yield* orchestrationEngine
            .dispatch({
              type: "thread.activity.append",
              expectedSubagentRuntimeId: event.subagentRuntimeId,
              commandId: providerCommandId(
                event,
                muse
                  ? "muse-steer-receipt"
                  : submitted
                    ? "gemini-steer-submitted"
                    : "gemini-steer-settled",
              ),
              threadId: thread.id,
              activity: {
                id: event.eventId,
                createdAt: now,
                tone: outcome === "unconfirmed" ? "error" : "info",
                kind: muse
                  ? MUSE_STEER_RECEIPT_ACTIVITY_KIND
                  : submitted
                    ? GEMINI_STEER_SUBMISSION_ACTIVITY_KIND
                    : GEMINI_STEER_SETTLEMENT_ACTIVITY_KIND,
                summary: muse
                  ? museSteerSummary[event.payload.outcome]
                  : submitted
                    ? "Steer accepted"
                    : outcome === "unconfirmed"
                      ? "Gemini steer outcome unconfirmed"
                      : outcome === "cancelled"
                        ? "Gemini steer request cancelled"
                        : stopReason === "refusal"
                          ? "Gemini declined the steer request"
                          : "Gemini steer request ended",
                payload: {
                  provider: event.provider,
                  providerInstanceId: event.providerInstanceId,
                  subagentRuntimeId: event.subagentRuntimeId,
                  ...event.payload,
                },
                turnId: event.turnId,
              },
              createdAt: now,
            })
            .pipe(Effect.catchIf(isSupersededSessionLifecycle, () => Effect.void));
        }
        return;
      }

      if (
        event.type === "item.updated" &&
        event.provider === "gemini" &&
        event.payload.itemType === "assistant_message" &&
        readUnknownRecord(event.payload.data)?.geminiBackgroundReplyVersion === 1
      ) {
        const text = event.payload.detail;
        if (
          sameRuntimeBinding &&
          runtimeGenerationVerified &&
          incomingRuntimeId !== undefined &&
          eventTurnId !== undefined &&
          event.itemId?.startsWith("gemini-background:") &&
          (thread.session?.status === "starting" ||
            thread.session?.status === "ready" ||
            thread.session?.status === "running") &&
          typeof text === "string" &&
          text.length <= PUBLIC_REASONING_SUMMARY_CHARS &&
          text.trim().length > 0 &&
          publicReasoningSummaryDisplayText(text) === text
        ) {
          // Detached replies can arrive after a newer foreground turn starts.
          // The native binding above qualifies the text; a standalone message
          // keeps the arrival time and leaves both turns' lifecycle and primary
          // assistant pointers alone. Each snapshot replaces the same reply.
          yield* orchestrationEngine
            .dispatch({
              type: "thread.message.assistant.complete",
              expectedSubagentRuntimeId: incomingRuntimeId,
              commandId: providerCommandId(event, "gemini-background-reply"),
              threadId: thread.id,
              messageId: MessageId.make(
                `gemini-background-reply:${Crypto.createHash("sha256")
                  .update(encodeJsonString([incomingRuntimeId, event.itemId]), "utf8")
                  .digest("hex")}`,
              ),
              finalText: text,
              createdAt: now,
            })
            .pipe(Effect.catchIf(isSupersededSessionLifecycle, () => Effect.void));
        }
        return;
      }

      if (event.type === "thread.goal.updated" || event.type === "thread.goal.cleared") {
        yield* orchestrationEngine.dispatch({
          type: "thread.goal.sync",
          commandId: providerCommandId(event, "thread-goal-sync"),
          threadId: thread.id,
          goal: event.type === "thread.goal.updated" ? event.payload.goal : null,
          createdAt: now,
        });

        // Runtime journal delivery is at-least-once, and one provider event
        // fans out to more than one orchestration command. A backend restart
        // can therefore occur after the idempotent goal sync commits but before
        // its session-state command commits. The goal lifecycle index is
        // hydrated from projection state and advanced by ordered domain/runtime
        // events, so a replayed payload cannot supersede a newer blocked or
        // completed goal and leave the UI indefinitely on "Starting provider"
        // with no live provider process.
        const incomingGoal = event.type === "thread.goal.updated" ? event.payload.goal : null;
        const effectiveGoal = observeGoalLifecycle({
          threadId: thread.id,
          goal: incomingGoal,
          observedAt: now,
        });
        const goalIsActive = effectiveGoal?.status === "active";
        const currentSession = thread.session;
        if (
          runtimeGenerationVerified &&
          currentSession !== null &&
          currentSession.activeTurnId === null
        ) {
          const nextStatus =
            goalIsActive &&
            (currentSession.status === "ready" ||
              (currentSession.status === "interrupted" && !interruptedGoalThreadIds.has(thread.id)))
              ? ("starting" as const)
              : !goalIsActive && currentSession.status === "starting"
                ? ("ready" as const)
                : null;
          if (nextStatus !== null) {
            yield* dispatchObservedSession(
              {
                type: "thread.session.set",
                commandId: providerCommandId(event, "thread-goal-session-state"),
                threadId: thread.id,
                session: {
                  ...currentSession,
                  status: nextStatus,
                  activeTurnId: null,
                  lastError: null,
                  // Session clocks are monotonic even when an older daemon event
                  // resumes midway through its fanout after a restart.
                  updatedAt: currentSession.updatedAt > now ? currentSession.updatedAt : now,
                },
                createdAt: now,
              },
              currentSession,
            );
          }
        }
      }

      const completedTurnState =
        event.type === "turn.completed" ? normalizeRuntimeTurnState(event.payload.state) : null;
      const interruptsGoalContinuation =
        event.type === "turn.aborted" ||
        completedTurnState === "interrupted" ||
        completedTurnState === "cancelled";

      const activeGoalContinuationExpected =
        activeGoalThreadIds.has(thread.id) && !interruptedGoalThreadIds.has(thread.id);

      let pendingTurnStartForThread: boolean | undefined;
      const hasPendingTurnStartForThread = () =>
        Effect.gen(function* () {
          if (pendingTurnStartForThread !== undefined) {
            return pendingTurnStartForThread;
          }
          const pendingTurnStart = yield* projectionTurnRepository.getPendingTurnStartByThreadId({
            threadId: thread.id,
          });
          pendingTurnStartForThread = Option.isSome(pendingTurnStart);
          return pendingTurnStartForThread;
        });
      const isCodexAggregateReopenEvent =
        event.type === "turn.started" &&
        event.provider === "codex" &&
        event.raw?.source === "codex.app-server.notification" &&
        event.raw.method === "codex.aggregateTurn/reopened";
      // Aggregate continuation is Cafe's provider-runtime marker for a
      // successfully completed root whose descendants still own work. Older
      // runtimes also emitted it after failed/interrupted roots, and those
      // events can survive in the daemon replay journal after an upgrade.
      // Grant the terminal override only to this exact successful latest turn;
      // a marker is not permission to erase capacity failures, undo Stop, or
      // replace newer work. The shell excludes pending turns, so the latest
      // concrete turn can still be this completed root after newer user intent
      // has been accepted. A bounded pending-start read protects that intent's
      // message/plan binding from being consumed by this old root's marker.
      const explicitTerminalTurnRecovery =
        isCodexAggregateReopenEvent &&
        thread.latestTurn?.state === "completed" &&
        sameId(thread.latestTurn.turnId, eventTurnId) &&
        thread.session?.status !== "error" &&
        thread.session?.status !== "interrupted" &&
        thread.session?.status !== "stopped" &&
        !(yield* hasPendingTurnStartForThread())
          ? ("live-provider-continuation" as const)
          : undefined;

      const failedSessionHeartbeatState = (() => {
        if (event.type === "session.started" || event.type === "thread.started") {
          // The resume operation can still fail after these notifications have
          // entered the daemon journal. Apply the same live-registration guard
          // as ready/idle rather than erasing the later command failure when
          // that journal delivery reaches orchestration out of order.
          return "started";
        }
        if (
          event.type === "session.state.changed" &&
          (event.payload.state === "starting" || event.payload.state === "ready")
        ) {
          return event.payload.state;
        }
        if (event.type === "thread.state.changed" && event.payload.state === "idle") {
          return event.payload.state;
        }
        return undefined;
      })();
      const isNonConclusiveFailedSessionHeartbeat =
        thread.session?.activeTurnId === null &&
        thread.session.lastError !== null &&
        failedSessionHeartbeatState !== undefined;
      const shouldSuppressFailedSessionHeartbeat = isNonConclusiveFailedSessionHeartbeat
        ? !(
            (yield* hasPendingTurnStartForThread()) ||
            (yield* hasRegisteredSessionForFailureRecovery(event, thread.session!.updatedAt))
          )
        : false;
      if (shouldSuppressFailedSessionHeartbeat) {
        // Keep this diagnostic finite. The recorded session error already has
        // the sanitized failure detail; duplicating it here would expose
        // provider-controlled process output and add no reconciliation value.
        yield* Effect.logWarning("provider runtime ingestion ignored stale startup heartbeat", {
          threadId: thread.id,
          provider: event.provider,
          providerInstanceId: event.providerInstanceId,
          eventId: event.eventId,
          eventType: event.type,
          runtimeState: failedSessionHeartbeatState,
        });
      }

      const conflictsWithActiveTurn =
        activeTurnId !== null && eventTurnId !== undefined && !sameId(activeTurnId, eventTurnId);
      const missingTurnForActiveTurn = activeTurnId !== null && eventTurnId === undefined;
      const conflictingEventCanRepairActiveTurn =
        conflictsWithActiveTurn &&
        eventTurnId !== undefined &&
        (event.type === "turn.started" || runtimeEventCarriesActiveTurnWork(event));
      const providerRuntimeActiveTurnIdForConflict = conflictingEventCanRepairActiveTurn
        ? yield* getExpectedProviderTurnIdForThread(thread.id).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "provider runtime ingestion could not read runtime active turn for conflicting provider event",
                {
                  eventId: event.eventId,
                  eventType: event.type,
                  threadId: thread.id,
                  projectedActiveTurnId: activeTurnId,
                  eventTurnId,
                  cause: Cause.pretty(cause),
                },
              ).pipe(Effect.as(undefined)),
            ),
          )
        : undefined;
      const providerRuntimeOwnsConflictingTurn = sameId(
        providerRuntimeActiveTurnIdForConflict,
        eventTurnId,
      );
      const falseOrphanTerminalRecoveryCandidate =
        activeTurnId === null &&
        eventTurnId !== undefined &&
        runtimeEventCarriesActiveTurnWork(event) &&
        thread.latestTurn?.state === "interrupted" &&
        sameId(thread.latestTurn.turnId, eventTurnId);
      const providerRuntimeActiveTurnIdForTerminalRecovery = falseOrphanTerminalRecoveryCandidate
        ? yield* getRunningProviderTurnIdForThread(thread.id).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "provider runtime ingestion could not verify live ownership for terminal recovery",
                {
                  eventId: event.eventId,
                  eventType: event.type,
                  threadId: thread.id,
                  eventTurnId,
                  cause: Cause.pretty(cause),
                },
              ).pipe(Effect.as(undefined)),
            ),
          )
        : undefined;
      const providerRuntimeOwnsTerminalRecoveryTurn = sameId(
        providerRuntimeActiveTurnIdForTerminalRecovery,
        eventTurnId,
      );
      const terminalRecoveryEvidence =
        providerRuntimeOwnsTerminalRecoveryTurn && eventTurnId !== undefined
          ? yield* readProviderTurnRecoveryEvidence({
              threadId: thread.id,
              turnId: eventTurnId,
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "provider runtime ingestion could not read terminal recovery evidence",
                  {
                    eventId: event.eventId,
                    eventType: event.type,
                    threadId: thread.id,
                    eventTurnId,
                    cause: Cause.pretty(cause),
                  },
                ).pipe(Effect.as("none" as const)),
              ),
            )
          : "none";
      const restoresFalseOrphanTerminal =
        providerRuntimeOwnsTerminalRecoveryTurn &&
        terminalRecoveryEvidence === "orphaned-active-turn";
      const terminalTurnRecovery =
        explicitTerminalTurnRecovery ??
        (restoresFalseOrphanTerminal ? ("live-provider-continuation" as const) : undefined);
      const observedLifecycleTurn =
        terminalTurnRecovery === undefined &&
        eventTurnId !== undefined &&
        (event.type === "turn.started" ||
          event.type === "turn.completed" ||
          (event.type === "runtime.error" && event.provider === "codex"))
          ? yield* projectionTurnRepository.getByTurnId({
              threadId: thread.id,
              turnId: eventTurnId,
            })
          : Option.none();
      const observesAlreadyTerminalTurn =
        Option.isSome(observedLifecycleTurn) &&
        (observedLifecycleTurn.value.state === "completed" ||
          observedLifecycleTurn.value.state === "interrupted" ||
          observedLifecycleTurn.value.state === "error");

      // A continuation may fail before its start notification or RPC ACK.
      // Without a bound native turn, that terminal/error notification cannot
      // consume the pending input or erase the previous failed-root tuple.
      // The exact server ACK receipt plus fresh native failed-root proof binds
      // the new terminal turn separately; no synthetic running turn is needed.
      const isUnboundCodexTerminalDuringRecoveryCandidate =
        event.provider === "codex" &&
        ((event.type === "turn.completed" && completedTurnState === "failed") ||
          event.type === "runtime.error") &&
        activeTurnId === null &&
        eventTurnId !== undefined &&
        thread.session?.status === "ready" &&
        (yield* hasPendingTurnStartForThread());
      const isUnboundCodexTerminalDuringRecovery =
        isUnboundCodexTerminalDuringRecoveryCandidate &&
        (yield* sql<{ readonly present: number }>`
          WITH latest_intent AS (
            SELECT sequence, thread_id FROM orchestration_codex_transient_recovery_intents
              INDEXED BY idx_codex_transient_recovery_intents_thread_kind_sequence
            WHERE thread_id = ${thread.id} AND source_kind = 'intent'
            ORDER BY sequence DESC LIMIT 1
          )
          SELECT 1 AS present FROM latest_intent AS recovery
          JOIN orchestration_events AS intent ON intent.sequence = recovery.sequence
          JOIN projection_turns AS pending ON pending.thread_id = recovery.thread_id
            AND pending.turn_id IS NULL
            AND pending.pending_message_id = json_extract(intent.payload_json, '$.messageId')
          WHERE intent.aggregate_kind = 'thread' AND intent.stream_id = ${thread.id}
            AND intent.actor_kind = 'server' AND intent.event_type = 'thread.turn-start-requested'
          LIMIT 1
        `)[0]?.present === 1;

      // Only the runtime owner's positively reconciled loss can authorize
      // automatic continuation. A delayed loss from an older turn must never
      // terminate replacement work, and an ordinary exit (including Stop) is
      // deliberately not a recovery trigger.
      const isRuntimeOwnershipLoss =
        event.type === "session.exited" &&
        event.payload.reason === PROVIDER_RUNTIME_OWNERSHIP_LOST_REASON;
      const mayRecoverRuntimeOwnershipLoss =
        runtimeGenerationVerified &&
        isRuntimeOwnershipLoss &&
        eventTurnId !== undefined &&
        thread.session?.providerInstanceId === event.providerInstanceId &&
        ((activeTurnId !== null &&
          sameId(activeTurnId, eventTurnId) &&
          thread.session?.status === "running") ||
          // Replaying after a crash between the terminal write and marker
          // append must finish that exact write, not lose recovery authority.
          (thread.session?.status === "stopped" &&
            thread.session.lastError === PROVIDER_RUNTIME_OWNERSHIP_LOST_REASON &&
            thread.session.updatedAt === now &&
            thread.latestTurn?.turnId === eventTurnId));
      const passesStrictProviderLifecycleGuard = (() => {
        if (isRuntimeOwnershipLoss) {
          return mayRecoverRuntimeOwnershipLoss;
        }
        if (!STRICT_PROVIDER_LIFECYCLE_GUARD) {
          return true;
        }
        switch (event.type) {
          case "session.exited":
            return true;
          case "session.started":
          case "thread.started":
            return true;
          case "thread.state.changed":
            return eventTurnId === undefined || !conflictsWithActiveTurn;
          case "turn.started":
            // Codex `turn/start` returns a submission ACK before the app-server
            // event stream has established the concrete active turn. On resume
            // or restart, that ACK turn id can differ from the later
            // `turn/started` notification that Codex itself reports as active.
            // When the provider runtime directory agrees with the conflicting
            // notification, treat the notification as authoritative and repair
            // the projected active turn instead of keeping Cafe pinned to the
            // provisional ACK. This follows the CLI/TUI model: local request
            // ACKs are not provider lifecycle truth.
            return !conflictsWithActiveTurn || providerRuntimeOwnsConflictingTurn;
          case "turn.aborted":
            if (conflictsWithActiveTurn) {
              return false;
            }
            if (activeTurnId !== null && eventTurnId !== undefined) {
              return sameId(activeTurnId, eventTurnId);
            }
            return true;
          case "turn.completed":
            if (conflictsWithActiveTurn || missingTurnForActiveTurn) {
              return false;
            }
            // Only the active turn may close the lifecycle state.
            if (activeTurnId !== null && eventTurnId !== undefined) {
              return sameId(activeTurnId, eventTurnId);
            }
            // If no active turn is tracked, accept completion scoped to this thread.
            return true;
          default:
            return true;
        }
      })();
      const shouldApplyThreadLifecycle =
        !isUnboundCodexTerminalDuringRecovery &&
        !shouldSuppressFailedSessionHeartbeat &&
        passesStrictProviderLifecycleGuard &&
        // Resume backfills include turn.started for historical terminal turns.
        // They remain useful transcript history, but must not consume a newer
        // pending start or let the SQL terminal guard settle its session. Only
        // explicit, independently verified recovery may reopen that exact turn.
        !(
          observesAlreadyTerminalTurn &&
          (event.type === "turn.started" ||
            (event.type === "turn.completed" && activeTurnId === null))
        ) &&
        // Reject the marker's lifecycle mutation entirely, not only its
        // terminal override: an unmatched marker must not introduce an unknown
        // turn or release the goal cancellation barrier below. Independently
        // authenticated false-orphan recovery retains its existing authority.
        (!isCodexAggregateReopenEvent ||
          explicitTerminalTurnRecovery !== undefined ||
          restoresFalseOrphanTerminal);
      // Codex may publish its unscoped systemError immediately before the
      // definitive failed turn (official app-server error/turn lifecycle).
      // The thread diagnostic must not discard the concrete root identity:
      // doing so closes SQL truth early and makes the exact terminal-time
      // availability guard reject the following authoritative completion.
      // Nor may a delayed diagnostic demote an already verified failed-root
      // context. Only that exact current owner/root/time proof permits ignoring
      // it; unknown, replaced, stopped and legacy contexts stay conservative.
      const isCodexThreadError =
        event.provider === "codex" &&
        event.type === "thread.state.changed" &&
        event.payload.state === "error";
      const preservesTrackedCodexRoot = isCodexThreadError && activeTurnId !== null;
      const suppressesVerifiedFailedRootThreadError =
        isCodexThreadError &&
        runtimeGenerationVerified &&
        sameRuntimeBinding &&
        incomingRuntimeId !== undefined &&
        incomingRuntimeId === currentRuntimeId &&
        activeTurnId === null &&
        thread.session?.status === "ready" &&
        thread.session.lastError !== null &&
        thread.latestTurn?.state === "error" &&
        (eventTurnId === undefined || sameId(eventTurnId, thread.latestTurn.turnId)) &&
        (yield* readCurrentCodexFailedRootProof(event, thread.latestTurn.turnId))?.observedAt ===
          thread.session.updatedAt;
      // A watch diagnostic has no turn id and cannot consume newer input.
      // Manual starts project starting/null, while fenced recovery admission
      // deliberately retains ready/null and its failed-root tuple. Protect both
      // without publishing readiness or changing any session/root timestamp.
      // Read the pending row freshly after the inventory await above: the
      // memoized pre-await pending observation may already be superseded.
      const isCurrentUnscopedCodexThreadWatchError =
        isCodexThreadError &&
        eventTurnId === undefined &&
        event.raw?.source === "codex.app-server.notification" &&
        event.raw.method === "thread/status/changed" &&
        runtimeGenerationVerified &&
        sameRuntimeBinding &&
        incomingRuntimeId !== undefined &&
        incomingRuntimeId === currentRuntimeId;
      const suppressesPendingInputThreadWatchError =
        isCurrentUnscopedCodexThreadWatchError &&
        Option.isSome(
          yield* projectionTurnRepository.getPendingTurnStartByThreadId({ threadId: thread.id }),
        );
      const acceptedTurnStartedSourcePlan =
        event.type === "turn.started" && shouldApplyThreadLifecycle
          ? yield* getSourceProposedPlanReferenceForAcceptedTurnStart(thread.id, eventTurnId)
          : null;
      const sessionRelevantThreadState =
        event.type === "thread.state.changed" &&
        runtimeThreadStateAffectsSession(event.payload.state)
          ? event.payload.state
          : undefined;
      const eventMatchesTrackedActiveTurn =
        activeTurnId !== null && eventTurnId !== undefined && sameId(activeTurnId, eventTurnId);
      // Replay/backfill streams can legitimately contain content/tool events
      // for a turn that projections have already closed. Preserve the content
      // later in this function, but do not reopen session lifecycle state from
      // those ambiguous events. Codex aggregate child continuation is the one
      // provider-native exception. Cafe's own orphan repair is also reversible,
      // but only when the durable event ledger identifies that exact repair and
      // the current ProviderService still owns the same active turn. A later
      // explicit Stop wins in sequence order and therefore remains terminal.
      const eventCarriesActiveTurnWork =
        eventTurnId !== undefined &&
        runtimeEventCarriesActiveTurnWork(event) &&
        (eventMatchesTrackedActiveTurn ||
          providerRuntimeOwnsConflictingTurn ||
          restoresFalseOrphanTerminal);
      // Once turn.started has made the provider turn active, token/tool
      // notifications are runtime progress facts, not session heartbeats that
      // need another durable thread.session-set. Writing a session-set for
      // every Codex token made long streams dominate SQLite and renderer
      // projection work, unlike the upstream CLI which consumes those deltas
      // directly without persisting per-token lifecycle state.
      const shouldRefreshSessionForActiveTurnWork =
        eventCarriesActiveTurnWork &&
        (thread.session?.status !== "running" ||
          (thread.session?.lastError ?? null) !== null ||
          (incomingRuntimeId !== undefined && incomingRuntimeId !== currentRuntimeId) ||
          providerRuntimeOwnsConflictingTurn);

      if (
        (event.type === "turn.completed" || mayRecoverRuntimeOwnershipLoss) &&
        eventTurnId !== undefined
      ) {
        // A terminal session projection closes every streaming message for the
        // turn. Flush the ingestion coalescer first so a short final token
        // (commonly a Markdown fence or URL suffix) cannot arrive afterward as
        // stale replay and be discarded by the terminal projection guard.
        yield* flushBufferedAssistantMessagesForTurn({
          event,
          threadId: thread.id,
          turnId: eventTurnId,
          createdAt: now,
          commandTag: "assistant-delta-flush-before-turn-completed",
        });
      }

      let appliedSessionLifecycle = false;
      if (
        runtimeGenerationVerified &&
        (event.type === "session.started" ||
          event.type === "session.state.changed" ||
          event.type === "session.exited" ||
          event.type === "thread.started" ||
          sessionRelevantThreadState !== undefined ||
          shouldRefreshSessionForActiveTurnWork ||
          event.type === "turn.started" ||
          event.type === "turn.aborted" ||
          event.type === "turn.completed")
      ) {
        const mayResolveSessionReadyBeforeTurnStart =
          (event.type === "session.state.changed" && event.payload.state === "ready") ||
          event.type === "session.started" ||
          event.type === "thread.started" ||
          (event.type === "thread.state.changed" && sessionRelevantThreadState === "idle");
        const hasPendingTurnStart =
          mayResolveSessionReadyBeforeTurnStart && activeTurnId === null
            ? yield* hasPendingTurnStartForThread()
            : false;
        const nextActiveTurnId =
          event.type === "turn.started"
            ? (eventTurnId ?? null)
            : shouldRefreshSessionForActiveTurnWork
              ? (eventTurnId ?? null)
              : event.type === "thread.state.changed"
                ? sessionRelevantThreadState === "active"
                  ? (eventTurnId ??
                    activeTurnId ??
                    (thread.latestTurn?.state === "running" ? thread.latestTurn.turnId : null))
                  : sessionRelevantThreadState === "idle" || preservesTrackedCodexRoot
                    ? activeTurnId
                    : null
                : event.type === "turn.aborted" ||
                    event.type === "turn.completed" ||
                    event.type === "session.exited"
                  ? null
                  : activeTurnId;
        const status = (() => {
          switch (event.type) {
            case "session.state.changed": {
              const runtimeStatus = orchestrationSessionStatusFromRuntimeState(event.payload.state);
              // Session readiness is initialization metadata, not completion
              // of a provider-owned turn already established by turn.started.
              if (runtimeStatus === "ready" && activeTurnId !== null) return "running";
              return runtimeStatus === "ready" && hasPendingTurnStart ? "starting" : runtimeStatus;
            }
            case "thread.state.changed":
              if (preservesTrackedCodexRoot) {
                // Preserve the observed lifecycle, not a manufactured running
                // state. The subsequent root-scoped error/completion supplies
                // the real failure detail and terminal boundary.
                return thread.session!.status;
              }
              if (
                sessionRelevantThreadState === "idle" &&
                interruptedGoalThreadIds.has(thread.id)
              ) {
                return "interrupted";
              }
              if (sessionRelevantThreadState === "idle" && nextActiveTurnId !== null) {
                return "running";
              }
              if (
                sessionRelevantThreadState === "idle" &&
                activeGoalContinuationExpected &&
                event.provider === "codex"
              ) {
                return "starting";
              }
              if (sessionRelevantThreadState === "idle" && hasPendingTurnStart) {
                return "starting";
              }
              return orchestrationSessionStatusFromRuntimeThreadState(sessionRelevantThreadState!);
            case "content.delta":
            case "turn.proposed.delta":
            case "item.started":
            case "item.updated":
            case "hook.started":
            case "hook.progress":
            case "tool.progress":
              return "running";
            case "task.started":
            case "task.progress":
              return event.payload.visibility === "ambient"
                ? (thread.session?.status ?? "ready")
                : "running";
            case "turn.started":
              return "running";
            case "session.exited":
              return "stopped";
            case "turn.aborted":
              return "interrupted";
            case "turn.completed": {
              const turnState = normalizeRuntimeTurnState(event.payload.state);
              if (turnState === "failed") {
                return "error";
              }
              if (turnState === "interrupted" || turnState === "cancelled") {
                return "interrupted";
              }
              return activeGoalContinuationExpected && event.provider === "codex"
                ? "starting"
                : "ready";
            }
            case "session.started":
            case "thread.started":
              // Provider thread/session start notifications can arrive during an
              // active turn; preserve turn-running state in that case.
              if (hasPendingTurnStart) {
                return "starting";
              }
              return activeTurnId !== null ? "running" : "ready";
          }
          return thread.session?.status ?? "ready";
        })();
        const lastError = mayRecoverRuntimeOwnershipLoss
          ? PROVIDER_RUNTIME_OWNERSHIP_LOST_REASON
          : preservesTrackedCodexRoot
            ? (thread.session?.lastError ?? null)
            : event.type === "session.state.changed" && event.payload.state === "error"
              ? (event.payload.reason ?? thread.session?.lastError ?? "Provider session error")
              : event.type === "thread.state.changed" && sessionRelevantThreadState === "error"
                ? (thread.session?.lastError ?? "Provider thread error")
                : event.type === "turn.aborted"
                  ? event.payload.reason
                  : event.type === "turn.completed" &&
                      normalizeRuntimeTurnState(event.payload.state) === "failed"
                    ? (event.payload.errorMessage ?? thread.session?.lastError ?? "Turn failed")
                    : restoresFalseOrphanTerminal
                      ? null
                      : status === "ready" || status === "starting"
                        ? null
                        : (thread.session?.lastError ?? null);

        if (
          shouldApplyThreadLifecycle &&
          !suppressesVerifiedFailedRootThreadError &&
          !suppressesPendingInputThreadWatchError
        ) {
          if (event.type === "turn.started" && acceptedTurnStartedSourcePlan !== null) {
            yield* markSourceProposedPlanImplemented(
              acceptedTurnStartedSourcePlan.sourceThreadId,
              acceptedTurnStartedSourcePlan.sourcePlanId,
              thread.id,
              now,
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "provider runtime ingestion failed to mark source proposed plan",
                  {
                    eventId: event.eventId,
                    eventType: event.type,
                    cause: Cause.pretty(cause),
                  },
                ),
              ),
            );
          }

          const sessionCommand = {
            type: "thread.session.set",
            commandId: providerCommandId(event, "thread-session-set"),
            threadId: thread.id,
            expectedSubagentRuntimeId: currentRuntimeId ?? null,
            // Repeat the pending-input refusal inside serialized admission.
            // An automatic continuation can commit after the fresh read above
            // without changing the captured ready/null lifecycle tuple.
            ...(isCurrentUnscopedCodexThreadWatchError
              ? { requiresNoPendingTurnStart: true as const }
              : {}),
            session: {
              threadId: thread.id,
              status,
              providerName: event.provider,
              ...(event.providerInstanceId !== undefined
                ? { providerInstanceId: event.providerInstanceId }
                : {}),
              runtimeMode: thread.session?.runtimeMode ?? "full-access",
              ...(incomingRuntimeId !== undefined ? { subagentRuntimeId: incomingRuntimeId } : {}),
              // Lifecycle notifications do not independently report process
              // configuration. Preserve exact same-account materialization
              // evidence, never borrow a different account's old limit.
              ...(thread.session?.maxConcurrentSubagents !== undefined &&
              thread.session.providerInstanceId === event.providerInstanceId
                ? { maxConcurrentSubagents: thread.session.maxConcurrentSubagents }
                : {}),
              // An account identifier may be reused after changing drivers.
              // Codex-only materialization also requires exact driver and
              // generation binding; account equality alone is insufficient.
              ...(thread.session?.codexContextWindowOverride !== undefined &&
              thread.session.providerName === "codex" &&
              event.provider === "codex" &&
              thread.session.providerInstanceId === event.providerInstanceId &&
              (incomingRuntimeId === undefined ||
                incomingRuntimeId === thread.session.subagentRuntimeId)
                ? { codexContextWindowOverride: thread.session.codexContextWindowOverride }
                : {}),
              ...(thread.session?.codexAutoCompactTokenLimit !== undefined &&
              typeof thread.session.subagentRuntimeId === "string" &&
              thread.session.subagentRuntimeId.length > 0 &&
              thread.session.providerName === "codex" &&
              event.provider === "codex" &&
              thread.session.providerInstanceId === event.providerInstanceId &&
              (incomingRuntimeId === undefined ||
                incomingRuntimeId === thread.session.subagentRuntimeId)
                ? { codexAutoCompactTokenLimit: thread.session.codexAutoCompactTokenLimit }
                : {}),
              activeTurnId: nextActiveTurnId,
              lastError,
              updatedAt: now,
            },
            ...(terminalTurnRecovery ? { terminalTurnRecovery } : {}),
            createdAt: now,
          } satisfies Extract<OrchestrationCommand, { readonly type: "thread.session.set" }>;
          if (event.type === "turn.started" || shouldRefreshSessionForActiveTurnWork) {
            // Positive native liveness retains the existing exact provider
            // ownership repair path. A concurrent provisional ACK must not
            // suppress the later concrete turn.started identity.
            appliedSessionLifecycle = yield* orchestrationEngine.dispatch(sessionCommand).pipe(
              Effect.map(() => true),
              Effect.catchIf(isSupersededSessionLifecycle, () => Effect.succeed(false)),
            );
          } else {
            appliedSessionLifecycle =
              (yield* dispatchObservedSession(sessionCommand, thread.session)) !== undefined;
            // A concurrent `sendTurn` ACK or `turn.started` for the exact same
            // turn can advance the session tuple from `starting` (or update
            // `subagentRuntimeId`) right before `turn.completed` commits. Retry
            // once only if the fresh projection still owns this exact active
            // turn under the same provider/account/generation; never override a
            // newer turn or Stop.
            if (
              !appliedSessionLifecycle &&
              event.type === "turn.completed" &&
              eventTurnId !== undefined &&
              incomingRuntimeId !== undefined
            ) {
              const refreshedSession = (yield* resolveThreadShell(thread.id))?.session ?? null;
              if (
                refreshedSession !== null &&
                refreshedSession.status === "running" &&
                refreshedSession.activeTurnId !== null &&
                sameId(refreshedSession.activeTurnId, eventTurnId) &&
                refreshedSession.providerName === event.provider &&
                refreshedSession.providerInstanceId === event.providerInstanceId &&
                refreshedSession.subagentRuntimeId === incomingRuntimeId
              ) {
                appliedSessionLifecycle =
                  (yield* dispatchObservedSession(
                    {
                      ...sessionCommand,
                      expectedSubagentRuntimeId: incomingRuntimeId,
                    },
                    refreshedSession,
                  )) !== undefined;
              }
            }
          }
          if (appliedSessionLifecycle) {
            // Goal barriers and recovery markers belong to the same accepted
            // lifecycle transition. A rejected old completion must not alter
            // a newer turn's continuation policy after its session CAS fails.
            if (interruptsGoalContinuation) interruptedGoalThreadIds.add(thread.id);
            if (event.type === "turn.started") interruptedGoalThreadIds.delete(thread.id);
          }

          if (mayRecoverRuntimeOwnershipLoss && appliedSessionLifecycle) {
            // This durable, content-free marker is the only automatic recovery
            // authority. The reactor verifies its exact event sequence and
            // later Stop/newer-input barriers before resuming anything. It is
            // appended after terminal state so live and startup handling agree.
            yield* orchestrationEngine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(
                `server:runtime-ownership-loss:${thread.id}:${eventTurnId}:${now}`,
              ),
              threadId: thread.id,
              activity: {
                id: EventId.make(`runtime-ownership-loss:${thread.id}:${eventTurnId}:${now}`),
                kind: "runtime.warning",
                tone: "info",
                summary: "Reconnecting interrupted provider work",
                turnId: eventTurnId!,
                payload: {
                  recovery: "provider-runtime-ownership-lost",
                  sessionUpdatedAt: now,
                },
                createdAt: now,
              },
              createdAt: now,
            });
          }
        }
      }

      // A terminal root and its native context have independent lifetimes.
      // First let the ordinary error transition above close the root as failed;
      // setting ready in that transition would incorrectly complete it in the
      // projection. Only then can exact fresh native inventory establish that
      // the same context still owns children and may accept a continuation.
      // The second phase also completes a partially committed journal fanout
      // after restart, but only for this exact failed turn/time/generation. It
      // never reopens the turn or borrows liveness from a replacement process.
      if (
        event.type === "turn.completed" &&
        event.provider === "codex" &&
        completedTurnState === "failed" &&
        event.payload.nativeContextAvailable === true &&
        event.providerInstanceId !== undefined &&
        incomingRuntimeId !== undefined &&
        sameRuntimeBinding &&
        incomingRuntimeId === currentRuntimeId &&
        eventTurnId !== undefined
      ) {
        const failedThread = yield* resolveThreadShell(thread.id);
        const failedSession = failedThread?.session;
        if (
          failedThread?.latestTurn?.state === "error" &&
          sameId(failedThread.latestTurn.turnId, eventTurnId) &&
          failedSession !== undefined &&
          failedSession !== null &&
          (failedSession.status === "error" || failedSession.status === "ready") &&
          failedSession.providerName === "codex" &&
          failedSession.providerInstanceId === event.providerInstanceId &&
          failedSession.subagentRuntimeId === incomingRuntimeId &&
          failedSession.activeTurnId === null &&
          failedSession.lastError !== null &&
          failedSession.updatedAt === now &&
          Option.isNone(
            yield* projectionTurnRepository.getPendingTurnStartByThreadId({ threadId: thread.id }),
          )
        ) {
          // Read-only inventory: no process start, credential probe or provider
          // request. The proof is freshly minted by the current native owner;
          // missing/closed/uncertain inventory preserves the conservative error
          // state. Do not log provider-controlled failure text on this path.
          const nativeFailure = yield* readCurrentCodexFailedRootProof(event, eventTurnId);
          if (nativeFailure !== undefined && nativeFailure.observedAt === now) {
            // A ready replay has already committed this availability phase.
            // Repeating ready/null would clear a recovery start admitted while
            // inventory was awaited (such an intent deliberately leaves the
            // session tuple unchanged). Append its idempotent marker without
            // another lifecycle write. From error, the serialized CAS is safe:
            // transient intent admission itself requires ready, while manual
            // starts/Stop change the captured lifecycle and make this CAS fail.
            const acceptedAvailability =
              failedSession.status === "ready" ||
              (yield* dispatchObservedSession(
                {
                  type: "thread.session.set",
                  commandId: providerCommandId(event, "failed-root-context-available"),
                  threadId: thread.id,
                  expectedSubagentRuntimeId: incomingRuntimeId,
                  session: { ...failedSession, status: "ready", activeTurnId: null },
                  createdAt: now,
                },
                failedSession,
              )) !== undefined;
            if (
              acceptedAvailability &&
              event.payload.codexTransientFailure !== undefined &&
              nativeFailure.category === event.payload.codexTransientFailure
            ) {
              // Content-free, deterministic and replay-idempotent. Durable
              // recovery rechecks Stop/newer-input/account/runtime barriers;
              // a marker is not permission to replay the original request.
              // This is Cafe's decision after fresh private proof, not an
              // ordinary provider-authored activity. Its server actor is
              // required by the append-time authority index and barrier.
              const markerIdentity = Crypto.createHash("sha256")
                .update(
                  encodeJsonString([
                    "cafe-codex-transient-failure-v1",
                    thread.id,
                    event.providerInstanceId,
                    incomingRuntimeId,
                    eventTurnId,
                    now,
                    event.eventId,
                  ]),
                )
                .digest("hex");
              yield* orchestrationEngine.dispatch({
                type: "thread.activity.append",
                commandId: CommandId.make(`server:codex-transient-root-failed:${markerIdentity}`),
                threadId: thread.id,
                activity: {
                  id: EventId.make(`codex-transient-root-failed:${markerIdentity}`),
                  kind: "runtime.warning",
                  tone: "info",
                  summary: "Reconnecting after a transient provider failure",
                  turnId: eventTurnId,
                  payload: buildCodexTransientFailureMarkerPayload({
                    providerInstanceId: event.providerInstanceId,
                    subagentRuntimeId: incomingRuntimeId,
                    sessionUpdatedAt: now,
                  }),
                  createdAt: now,
                },
                createdAt: now,
              });
            }
          }
        }
      }

      if (
        !appliedSessionLifecycle &&
        runtimeGenerationVerified &&
        incomingRuntimeId !== undefined &&
        incomingRuntimeId !== currentRuntimeId &&
        thread.session !== null
      ) {
        // Reconnecting child progress may prove its native context while the
        // parent's historical turn is deliberately terminal. Adopt only the
        // generation; do not reopen that parent or invent a new running turn.
        // A generation witness is not a configuration observation. Explicitly
        // spreading the old context setting would bypass the projection's
        // omitted-field generation fence and bind it to a different runtime.
        const {
          codexContextWindowOverride: _formerContext,
          codexAutoCompactTokenLimit: _formerAutoCompact,
          ...retainedSession
        } = thread.session;
        yield* dispatchObservedSession(
          {
            type: "thread.session.set",
            commandId: providerCommandId(event, "subagent-runtime-observation"),
            threadId: thread.id,
            expectedSubagentRuntimeId: currentRuntimeId ?? null,
            session: { ...retainedSession, subagentRuntimeId: incomingRuntimeId },
            createdAt: now,
          },
          thread.session,
        );
      }

      const assistantDelta =
        event.type === "content.delta" && event.payload.streamKind === "assistant_text"
          ? event.payload.delta
          : undefined;
      const proposedPlanDelta =
        event.type === "turn.proposed.delta" ? event.payload.delta : undefined;

      if (assistantDelta && assistantDelta.length > 0) {
        const turnId = toTurnId(event.turnId);
        if (turnId) {
          yield* finalizeActiveAssistantSegmentBeforeItemSwitch({
            event,
            threadId: thread.id,
            turnId,
            createdAt: now,
          });
        }
        const assistantMessageId = yield* getOrCreateAssistantMessageId({
          threadId: thread.id,
          event,
          ...(turnId ? { turnId } : {}),
        });
        if (turnId) {
          yield* rememberAssistantMessageId(thread.id, turnId, assistantMessageId);
        }

        const assistantDeliveryMode: AssistantDeliveryMode = yield* Effect.map(
          serverSettingsService.getSettings,
          (settings) => (settings.enableAssistantStreaming ? "streaming" : "buffered"),
        );
        if (assistantDeliveryMode === "buffered") {
          const spillChunk = yield* appendBufferedAssistantText(assistantMessageId, assistantDelta);
          if (spillChunk.length > 0) {
            yield* orchestrationEngine.dispatch({
              type: "thread.message.assistant.delta",
              commandId: providerCommandId(
                event,
                "assistant-delta-buffer-spill",
                assistantMessageId,
              ),
              threadId: thread.id,
              messageId: assistantMessageId,
              delta: spillChunk,
              ...(turnId ? { turnId } : {}),
              createdAt: now,
            });
          }
        } else {
          const streamingChunk = yield* appendStreamingAssistantText(
            assistantMessageId,
            assistantDelta,
          );
          if (streamingChunk.length > 0) {
            yield* orchestrationEngine.dispatch({
              type: "thread.message.assistant.delta",
              commandId: providerCommandId(event, "assistant-delta", assistantMessageId),
              threadId: thread.id,
              messageId: assistantMessageId,
              delta: streamingChunk,
              ...(turnId ? { turnId } : {}),
              createdAt: now,
            });
          }
        }
        // Record the provider stream only after its buffer/update dispatch has
        // succeeded. Completion can then consolidate against what this worker
        // actually accepted, independent of SQL projection lag.
        yield* recordAssistantStreamText(assistantMessageId, assistantDelta);
      }

      const pauseForUserTurnId =
        event.type === "request.opened" || event.type === "user-input.requested"
          ? toTurnId(event.turnId)
          : undefined;
      if (pauseForUserTurnId) {
        const detailedThread = yield* getLoadedThreadDetail();
        const flushedMessageIds = yield* flushBufferedAssistantMessagesForTurn({
          event,
          threadId: thread.id,
          turnId: pauseForUserTurnId,
          createdAt: now,
          commandTag:
            event.type === "request.opened"
              ? "assistant-delta-flush-on-request-opened"
              : "assistant-delta-flush-on-user-input-requested",
        });
        yield* finalizeActiveAssistantSegmentForTurn({
          event,
          threadId: thread.id,
          turnId: pauseForUserTurnId,
          createdAt: now,
          commandTag:
            event.type === "request.opened"
              ? "assistant-complete-on-request-opened"
              : "assistant-complete-on-user-input-requested",
          finalDeltaCommandTag:
            event.type === "request.opened"
              ? "assistant-delta-finalize-on-request-opened"
              : "assistant-delta-finalize-on-user-input-requested",
          hasProjectedMessage:
            detailedThread !== null &&
            hasAssistantMessageForTurn(detailedThread.messages, pauseForUserTurnId, {
              streamingOnly: true,
            }),
          flushedMessageIds,
        });
      }

      if (proposedPlanDelta && proposedPlanDelta.length > 0) {
        const planId = proposedPlanIdFromEvent(event, thread.id);
        yield* appendBufferedProposedPlan(planId, proposedPlanDelta, now);
      }

      const assistantCompletion =
        event.type === "item.completed" && event.payload.itemType === "assistant_message"
          ? {
              messageId: MessageId.make(
                `assistant:${event.itemId ?? event.turnId ?? event.eventId}`,
              ),
              fallbackText: assistantCompletionTextFromRuntimeEvent(event),
            }
          : undefined;
      const proposedPlanCompletion =
        event.type === "turn.proposed.completed"
          ? {
              planId: proposedPlanIdFromEvent(event, thread.id),
              turnId: toTurnId(event.turnId),
              planMarkdown: event.payload.planMarkdown,
            }
          : undefined;

      if (assistantCompletion) {
        const detailedThread = yield* getLoadedThreadDetail();
        const messages = detailedThread?.messages ?? [];
        const turnId = toTurnId(event.turnId);
        const activeAssistantMessageId = turnId
          ? yield* getMatchingActiveAssistantMessageIdForEvent(thread.id, turnId, event)
          : Option.none<MessageId>();
        const assistantMessageId = Option.getOrElse(
          activeAssistantMessageId,
          () => assistantCompletion.messageId,
        );
        const existingAssistantMessage = findMessageById(messages, assistantMessageId);
        const shouldSkipDuplicateSnapshotCompletion =
          Option.isNone(activeAssistantMessageId) &&
          turnId !== undefined &&
          existingAssistantMessage === undefined &&
          isCodexSnapshotBackfillEvent(event) &&
          hasSameTurnAssistantTextMessage(messages, {
            turnId,
            text: assistantCompletion.fallbackText,
            excludeMessageId: assistantMessageId,
          });
        const shouldSkipRedundantCompletion =
          Option.isNone(activeAssistantMessageId) &&
          turnId !== undefined &&
          existingAssistantMessage !== undefined &&
          (assistantCompletion.fallbackText?.trim().length ?? 0) === 0;

        if (!shouldSkipRedundantCompletion && !shouldSkipDuplicateSnapshotCompletion) {
          if (turnId && Option.isNone(activeAssistantMessageId)) {
            yield* rememberAssistantMessageId(thread.id, turnId, assistantMessageId);
          }

          yield* finalizeAssistantMessage({
            event,
            threadId: thread.id,
            messageId: assistantMessageId,
            ...(turnId ? { turnId } : {}),
            createdAt: now,
            commandTag: "assistant-complete",
            finalDeltaCommandTag: "assistant-delta-finalize",
            hasProjectedMessage: existingAssistantMessage !== undefined,
            ...(existingAssistantMessage !== undefined
              ? { projectedText: existingAssistantMessage.text }
              : {}),
            ...(assistantCompletion.fallbackText !== undefined
              ? { fallbackText: assistantCompletion.fallbackText }
              : {}),
          });

          if (turnId) {
            yield* forgetAssistantMessageId(thread.id, turnId, assistantMessageId);
          }
        }

        if (turnId) {
          const state = yield* getAssistantSegmentStateForEvent(thread.id, turnId, event);
          if (
            Option.isSome(state) &&
            state.value.baseKey === assistantSegmentBaseKeyFromEvent(event)
          ) {
            yield* setAssistantSegmentStateForEvent(thread.id, turnId, event, {
              ...state.value,
              activeMessageId: null,
            });
          }
        }
      }

      if (proposedPlanCompletion) {
        const detailedThread = yield* getLoadedThreadDetail();
        yield* finalizeBufferedProposedPlan({
          event,
          threadId: thread.id,
          threadProposedPlans: detailedThread?.proposedPlans ?? [],
          planId: proposedPlanCompletion.planId,
          ...(proposedPlanCompletion.turnId ? { turnId: proposedPlanCompletion.turnId } : {}),
          fallbackMarkdown: proposedPlanCompletion.planMarkdown,
          updatedAt: now,
        });
      }

      if (event.type === "turn.completed") {
        const detailedThread = yield* getLoadedThreadDetail();
        const messages = detailedThread?.messages ?? [];
        const proposedPlans = detailedThread?.proposedPlans ?? [];
        const turnId = toTurnId(event.turnId);
        if (turnId) {
          const assistantMessageIds = yield* getAssistantMessageIdsForTurn(thread.id, turnId);
          yield* Effect.forEach(
            assistantMessageIds,
            (assistantMessageId) =>
              finalizeAssistantMessage({
                event,
                threadId: thread.id,
                messageId: assistantMessageId,
                turnId,
                createdAt: now,
                commandTag: "assistant-complete-finalize",
                finalDeltaCommandTag: "assistant-delta-finalize-fallback",
                hasProjectedMessage: findMessageById(messages, assistantMessageId) !== undefined,
              }),
            { concurrency: 1 },
          ).pipe(Effect.asVoid);
          yield* clearAssistantMessageIdsForTurn(thread.id, turnId);
          yield* clearAssistantSegmentStateForTurn(thread.id, turnId);

          yield* finalizeBufferedProposedPlan({
            event,
            threadId: thread.id,
            threadProposedPlans: proposedPlans,
            planId: proposedPlanIdForTurn(thread.id, turnId),
            turnId,
            updatedAt: now,
          });
        }
      }

      if (
        appliedSessionLifecycle &&
        (event.type === "turn.aborted" ||
          (event.type === "session.exited" &&
            (!isRuntimeOwnershipLoss || mayRecoverRuntimeOwnershipLoss)))
      ) {
        yield* clearTurnStateForSession(thread.id);
      }

      if (event.type === "runtime.error") {
        const runtimeErrorMessage = event.payload.message;

        // The native error notification precedes turn/completed and is not a
        // separate process-loss boundary. Keep an exact tracked root until its
        // terminal frame: publishing error with a concrete active id yields
        // different shell/read-model normalization and can make the following
        // terminal lifecycle CAS fail. Received diagnostic activity still
        // records the error below; unscoped/process/transport failures retain
        // their existing authority and no provider call is retried here.
        const isPreliminaryTrackedCodexRootError =
          event.provider === "codex" &&
          event.raw?.source === "codex.app-server.notification" &&
          event.raw.method === "error" &&
          eventMatchesTrackedActiveTurn;

        // A delayed root-scoped diagnostic is not process-death evidence. The
        // exact indexed terminal outcome remains immutable when no native root
        // is active; otherwise this old error could erase ready-context proof
        // and hide surviving children again. Unscoped runtime failures and an
        // actually active matching root retain their ordinary error authority.
        const isLateTerminalCodexError =
          event.provider === "codex" && activeTurnId === null && observesAlreadyTerminalTurn;
        const shouldApplyRuntimeError =
          !isPreliminaryTrackedCodexRootError &&
          !isLateTerminalCodexError &&
          !isUnboundCodexTerminalDuringRecovery &&
          (!STRICT_PROVIDER_LIFECYCLE_GUARD ||
            activeTurnId === null ||
            eventTurnId === undefined ||
            sameId(activeTurnId, eventTurnId));

        if (runtimeGenerationVerified && shouldApplyRuntimeError) {
          yield* dispatchObservedSession(
            {
              type: "thread.session.set",
              commandId: providerCommandId(event, "runtime-error-session-set"),
              threadId: thread.id,
              expectedSubagentRuntimeId: currentRuntimeId ?? null,
              session: {
                threadId: thread.id,
                status: "error",
                providerName: event.provider,
                ...(event.providerInstanceId !== undefined
                  ? { providerInstanceId: event.providerInstanceId }
                  : {}),
                runtimeMode: thread.session?.runtimeMode ?? "full-access",
                activeTurnId: eventTurnId ?? null,
                lastError: runtimeErrorMessage,
                updatedAt: now,
              },
              createdAt: now,
            },
            thread.session,
          );
        }
      }

      if (event.type === "thread.metadata.updated" && event.payload.name) {
        yield* orchestrationEngine.dispatch({
          type: "thread.meta.update",
          commandId: providerCommandId(event, "thread-meta-update"),
          threadId: thread.id,
          title: event.payload.name,
        });
      }

      const isSubagentLifecycle =
        (event.type === "task.started" ||
          event.type === "task.progress" ||
          event.type === "task.completed") &&
        event.payload.subagent !== undefined;
      // Compact retention keeps one latest edge per child/kind, not a copy for
      // every historical native process. An obsolete edge must never displace
      // a confirmed current-context edge, even if replay appends it later. The
      // bounded provider daemon journal remains the original event evidence.
      const obsoleteSubagentLifecycle =
        isSubagentLifecycle &&
        currentRuntimeId != null &&
        (!runtimeGenerationVerified || incomingRuntimeId !== currentRuntimeId);
      const capturedDiagnostic =
        event.provider === "axiom"
          ? undefined
          : (event.diagnostic ??
            (event.type === "runtime.error"
              ? makeProviderDiagnostic({
                  status: "error",
                  subject: { kind: "unknown" },
                  observedAt: event.createdAt,
                  source: event.provider,
                  ...(event.raw?.method ? { method: event.raw.method } : {}),
                  native: {
                    eventId: event.eventId,
                    turnId: event.turnId,
                    subagentRuntimeId: event.subagentRuntimeId,
                  },
                  // An absent detail is absent, not an "omitted" field: keep the
                  // copy complete so an exact terminal echo can still fold.
                  payload: {
                    error: {
                      message: event.payload.message,
                      ...(event.payload.detail !== undefined
                        ? { detail: event.payload.detail }
                        : {}),
                    },
                  },
                  message: event.payload.message,
                })
              : event.type === "turn.completed" &&
                  normalizeRuntimeTurnState(event.payload.state) === "failed" &&
                  typeof event.payload.errorMessage === "string"
                ? makeProviderDiagnostic({
                    status: "error",
                    subject: { kind: "unknown" },
                    observedAt: event.createdAt,
                    source: event.provider,
                    ...(event.raw?.method ? { method: event.raw.method } : {}),
                    native: {
                      eventId: event.eventId,
                      turnId: event.turnId,
                      subagentRuntimeId: event.subagentRuntimeId,
                    },
                    payload: { error: { message: event.payload.errorMessage } },
                    message: event.payload.errorMessage,
                  })
                : undefined));
      const diagnosticTurnId = toTurnId(event.turnId) ?? null;
      const diagnosticIdentity = {
        threadId: thread.id,
        turnId: diagnosticTurnId,
        activityId: event.eventId,
      };
      const terminalDiagnostic =
        capturedDiagnostic?.summary.status === "error" &&
        (event.type === "turn.completed" || event.type === "task.completed");
      // Terminal-only errors need an ordinary historical work-log occurrence,
      // not a child roster edge. Exact fully captured native echoes may reuse
      // the preceding durable runtime.error; uncertain bodies stay distinct.
      const terminalEcho =
        terminalDiagnostic && capturedDiagnostic
          ? yield* diagnosticStore.hasTerminalEcho(diagnosticIdentity, capturedDiagnostic).pipe(
              // Optional inspection failure is not a reason to lose canonical
              // failure/lifecycle projection or advance past an unrecorded
              // event. Uncertainty keeps a distinct unrecorded occurrence.
              Effect.catch(() =>
                Effect.logWarning("provider diagnostic echo lookup unavailable").pipe(
                  Effect.as(false),
                ),
              ),
            )
          : false;
      const diagnosticActivity: OrchestrationThreadActivity | undefined =
        terminalDiagnostic && !terminalEcho
          ? {
              id: event.eventId,
              createdAt: event.createdAt,
              tone: "error",
              kind: "runtime.error",
              summary: "Provider error",
              payload: {},
              turnId: diagnosticTurnId,
            }
          : undefined;
      const activities = obsoleteSubagentLifecycle ? [] : runtimeEventToActivities(event);
      // A terminal child roster event already uses its own activity id. Give
      // its separate inspection row a deterministic canonical id, never a
      // provider control target, so neither projection overwrites the other.
      const inspectionActivity =
        diagnosticActivity && event.type === "task.completed"
          ? { ...diagnosticActivity, id: EventId.make(`${event.eventId}:diagnostic`) }
          : diagnosticActivity;
      const enrichedActivities = yield* enrichCodexSteerProcessingActivities(event, [
        ...activities,
        ...(inspectionActivity && !obsoleteSubagentLifecycle ? [inspectionActivity] : []),
      ]);
      yield* Effect.forEach(enrichedActivities.activities, (originalActivity) =>
        Effect.gen(function* () {
          let activity = originalActivity;
          // Failed private capture never falls back to copying provider prose
          // into eager activity summaries. Canonical error/recovery controls
          // remain intact, and an unrecorded row truthfully says unavailable.
          if (activity.kind === "runtime.error") activity = { ...activity, payload: {} };
          if (
            capturedDiagnostic &&
            (activity.kind === "runtime.error" || activity.kind === "runtime.warning") &&
            !terminalEcho
          ) {
            const durable = yield* diagnosticStore
              .persist({ ...diagnosticIdentity, activityId: activity.id }, capturedDiagnostic)
              .pipe(
                // Preserve the canonical error and an honest unrecorded row
                // when only optional private storage fails. Never publish its
                // durable marker, log private SQL causes or retry provider I/O.
                Effect.catch(() =>
                  Effect.logWarning("provider diagnostic capture unavailable").pipe(
                    Effect.as(false),
                  ),
                ),
              );
            if (durable) {
              const payload =
                activity.kind === "runtime.warning" &&
                typeof activity.payload === "object" &&
                activity.payload !== null
                  ? (activity.payload as Record<string, unknown>)
                  : {};
              const message =
                event.type === "runtime.error"
                  ? event.payload.message
                  : event.type === "turn.completed"
                    ? event.payload.errorMessage
                    : undefined;
              // Closed Cafe category from structured fields of the private
              // copy only. Kept beside the strict v1 summary so older
              // renderers still read it; it selects copy, never authority.
              const category = deriveProviderDiagnosticCategory(capturedDiagnostic.snapshot);
              const claudeRefusalKey =
                category === "usage-policy" &&
                event.provider === "claudeAgent" &&
                event.type === "turn.completed" &&
                event.payload.stopReason === "refusal" &&
                capturedDiagnostic.summary.status === "error" &&
                capturedDiagnostic.summary.subject.kind === "root" &&
                capturedDiagnostic.snapshot.method === "claude/result/error"
                  ? readClaudeRefusalKey(
                      readProviderDiagnosticErrorBody(capturedDiagnostic.snapshot.json)?.refusalKey,
                    )
                  : undefined;
              activity = {
                ...activity,
                payload: {
                  ...payload,
                  providerDiagnostic: capturedDiagnostic.summary,
                  ...(category !== undefined ? { providerDiagnosticCategory: category } : {}),
                  ...(claudeRefusalKey !== undefined ? { claudeRefusalKey } : {}),
                  ...(capturedDiagnostic.summary.status === "error" &&
                  capturedDiagnostic.summary.subject.kind === "root" &&
                  typeof message === "string" &&
                  runtimeGenerationVerified &&
                  incomingRuntimeId !== undefined &&
                  event.providerInstanceId !== undefined
                    ? {
                        providerErrorHash: Crypto.createHash("sha256")
                          .update(message, "utf8")
                          .digest("hex"),
                        // Content-free occurrence witness, not native IDs/private
                        // diagnostics or any permission/retry/lifecycle authority.
                        providerErrorOwnerHash: Crypto.createHash("sha256")
                          .update(
                            encodeJsonString([
                              thread.id,
                              diagnosticTurnId,
                              event.providerInstanceId,
                              incomingRuntimeId,
                            ]),
                            "utf8",
                          )
                          .digest("hex"),
                      }
                    : {}),
                },
              };
            }
          }
          yield* orchestrationEngine
            .dispatch({
              type: "thread.activity.append",
              commandId:
                activity.kind === "provider.async-questions"
                  ? CommandId.make(`provider-async-questions:${activity.id}`)
                  : providerCommandId(event, "thread-activity-append", activity.id),
              threadId: thread.id,
              ...(isSubagentLifecycle
                ? {
                    expectedSubagentRuntimeId:
                      runtimeGenerationVerified && incomingRuntimeId !== undefined
                        ? incomingRuntimeId
                        : (currentRuntimeId ?? null),
                  }
                : {}),
              activity,
              createdAt: activity.createdAt,
            })
            .pipe(Effect.catchIf(isSupersededSessionLifecycle, () => Effect.void));
        }),
      ).pipe(Effect.asVoid);

      const settlement = enrichedActivities.settlement;
      if (settlement !== null) {
        // Never prune before the canonical provider activity is durable. If
        // Cafe crashes between dispatch and these exact deletes, command
        // idempotency makes the replay harmless and startup's strict evidence
        // fallback performs the same cleanup. A failed delete also prevents
        // the provider cursor from advancing, so reconnect retries it.
        yield* Effect.forEach(
          settlement.acceptedCandidates,
          (candidate) =>
            pruneAcceptedCodexSteerCandidateAfterDurableProcessing(
              sql,
              candidate,
              settlement.source,
            ),
          { discard: true },
        );
        yield* Effect.forEach(
          settlement.unsettledIntents,
          (candidate) =>
            pruneCodexSteerIntentAfterDurableProcessing(sql, candidate, settlement.source),
          { discard: true },
        );
      }

      if (event.provider === "codex" && event.type === "turn.completed") {
        const terminalTurnId = toTurnId(event.turnId);
        if (terminalTurnId !== undefined) {
          // Discover only authenticated, still-pending acceptance identities
          // from the compact ledger. A broad thread/turn acceptance query can
          // synchronously scan millions of activities/events during daemon
          // replay and starve desktop readiness. Each candidate below is then
          // revalidated through its immutable event/activity primary keys.
          const acceptedCandidates = yield* readAcceptedCodexSteerRecoveryBarriers(sql, [
            thread.id,
          ]);
          const terminalAcceptedCandidates = acceptedCandidates.filter(
            (candidate) =>
              candidate.threadId === thread.id && candidate.acceptedTurnId === terminalTurnId,
          );
          if (terminalAcceptedCandidates.length === 0) {
            return;
          }
          const [projectionEvidenceNested, providerSessionResultOption] = yield* Effect.all([
            Effect.forEach(
              terminalAcceptedCandidates,
              (candidate) =>
                projectionSnapshotQuery.getCodexSteerAcceptanceEvidence({
                  exactAcceptedBarrier: {
                    _tag: "accepted",
                    threadId: candidate.threadId,
                    eventSequence: candidate.sequence,
                    intentSequence: candidate.intentSequence,
                    intentCreatedAt: candidate.intentCreatedAt,
                    activityId: candidate.activityId,
                    acceptedTurnId: candidate.acceptedTurnId,
                    clientCorrelationId: candidate.clientCorrelationId,
                    messageId: candidate.messageId,
                    acceptedAt: candidate.acceptedAt,
                  },
                }),
              // The compact ledger is normally empty or contains one row for
              // this turn. Serialize exact primary-key reads so corrupted
              // local state cannot amplify SQLite work during startup replay.
              { concurrency: 1 },
            ),
            getProviderSessionForThread(thread.id).pipe(Effect.option),
          ]);
          const projectionEvidence = projectionEvidenceNested.flat();
          if (Option.isNone(providerSessionResultOption)) {
            yield* Effect.logWarning(
              "Codex terminal steer recovery skipped without provider session evidence",
              {
                threadId: thread.id,
                terminalTurnId,
              },
            );
            return;
          }
          const providerSession = Option.getOrUndefined(providerSessionResultOption.value);
          const providerActiveTurnId =
            providerSession?.status === "running" && providerSession.activeTurnId !== undefined
              ? providerSession.activeTurnId
              : null;
          const recoveryCommands = buildTerminalCodexSteerRecoveryCommands({
            evidence: projectionEvidence.map(codexSteerAcceptanceEvidenceFromProjection),
            providerActiveTurnId,
            createdAt: event.createdAt,
          });
          yield* Effect.forEach(recoveryCommands, orchestrationEngine.dispatch, {
            concurrency: 1,
            discard: true,
          });
        }
      }
    });

  const processDomainEvent = (event: RuntimeIngestionDomainEvent) =>
    Effect.sync(() => {
      if (event.type === "thread.turn-start-requested") {
        // A new user turn is an explicit release of the prior Stop barrier.
        interruptedGoalThreadIds.delete(event.payload.threadId);
        return;
      }
      if (event.type === "thread.goal-set-requested") {
        // Resuming an existing goal is the other explicit operation that may
        // restart provider-owned goal continuation after a user interrupt.
        if (event.payload.status === "active") {
          interruptedGoalThreadIds.delete(event.payload.threadId);
        }
        return;
      }
      if (event.type !== "thread.goal-synced") {
        return;
      }
      observeGoalLifecycle({
        threadId: event.payload.threadId,
        goal: event.payload.goal ?? null,
        observedAt: event.occurredAt,
      });
    });

  const publishTurnIngestionQuiesced = (event: ProviderRuntimeEvent) => {
    const turnId = toTurnId(event.turnId);
    if (event.type !== "turn.completed" || !turnId) {
      return Effect.void;
    }

    // This is the synchronization boundary for independent provider-event
    // consumers. By publishing only after processRuntimeEvent, replay dedupe,
    // and daemon cursor persistence have completed, checkpoint terminalization
    // can wait for text/proposed-plan buffers to flush without relying on
    // arbitrary quiet-time delays.
    return receiptBus.publish({
      type: "provider.turn.ingestion-quiesced",
      threadId: event.threadId,
      turnId,
      provider: event.provider,
      ...(event.providerInstanceId ? { providerInstanceId: event.providerInstanceId } : {}),
      sourceEventId: event.eventId,
      createdAt: event.createdAt,
    });
  };

  const processRuntimeEventOnce = (event: ProviderRuntimeEvent) =>
    Effect.gen(function* () {
      // This second fence covers records already published into the daemon
      // journal or this worker before provider admission was reserved. The
      // checkpoint reactor drains in-flight ingestion before changing files.
      const rewindAdmission = yield* conversationRewinds.classifyEvent(event);
      if (rewindAdmission !== "accepted") {
        // Only a definitive retired generation advances authenticated replay
        // progress. Unknown pending identities have no projection authority.
        // Exact original-generation frames during preparation are accepted
        // above because an early refusal leaves that source valid. Neither
        // rejected branch marks the cache or publishes a terminal receipt.
        if (rewindAdmission === "retired") {
          yield* observeProcessedDaemonCursor(readProviderDaemonRuntimeEventCursorEntry(event));
        }
        return;
      }
      const eventKey = providerRuntimeEventKey(event);
      const providerDaemonCursorEntry = readProviderDaemonRuntimeEventCursorEntry(event);
      const alreadyProcessed = yield* Cache.getOption(processedRuntimeEventIds, eventKey);
      if (Option.isSome(alreadyProcessed)) {
        // A reconnect can replay an event that this process already applied.
        // It is still valid cursor progress: advancing it prevents the overlap
        // window from looking like backend ingestion lag indefinitely.
        yield* observeProcessedDaemonCursor(providerDaemonCursorEntry);
        yield* Effect.logDebug("skipping replayed provider runtime event").pipe(
          Effect.annotateLogs({
            eventId: event.eventId,
            eventType: event.type,
            threadId: event.threadId,
          }),
        );
        yield* publishTurnIngestionQuiesced(event);
        return;
      }

      if (event.type === "thread.usage-accounting.updated") {
        // The accounting ledger has its own atomic revision fence. Await it
        // before either the in-process dedup mark or daemon cursor can advance;
        // a crash between these writes merely replays an idempotent settlement.
        // Attribute delayed replay to the original host observation day.
        yield* usageStats.recordAccounting(
          event.provider,
          event.payload,
          Date.parse(event.createdAt),
        );
      }
      yield* processRuntimeEvent(event);
      // Deterministic command IDs protect durable projections. This process-local
      // mark also protects buffered assistant/proposed-plan state that can be
      // mutated before an orchestration command is dispatched.
      yield* Cache.set(processedRuntimeEventIds, eventKey, true);
      // Record only after the canonical event has been fully processed. The
      // diagnostics cursor therefore never outruns chat/orchestration state,
      // while the durable checkpoint can remain intentionally batched.
      yield* observeProcessedDaemonCursor(providerDaemonCursorEntry);
      yield* publishTurnIngestionQuiesced(event);
    });

  const processInput = (input: RuntimeIngestionInput) =>
    Ref.get(hardDeleteRetiringThreadIds).pipe(
      Effect.flatMap((retiringThreadIds) =>
        retiringThreadIds.has(runtimeIngestionInputThreadId(input))
          ? Effect.succeed(true)
          : Cache.get(hardDeletedThreadCache, runtimeIngestionInputThreadId(input)),
      ),
      Effect.flatMap((retired) => {
        if (retired) {
          return Effect.logDebug("skipping provider ingestion for hard-deleted thread", {
            source: input.source,
            threadId: runtimeIngestionInputThreadId(input),
            eventType: input.event.type,
          });
        }
        return input.source === "runtime"
          ? processRuntimeEventOnce(input.event)
          : processDomainEvent(input.event);
      }),
    );

  let workTurnRecords = 0;
  let workTurnElapsedMs = 0;
  const accountIngestionWork = (itemElapsedMs: number): Effect.Effect<void> =>
    Effect.suspend(() => {
      workTurnRecords += 1;
      workTurnElapsedMs += Math.max(0, itemElapsedMs);
      if (
        workTurnRecords < PROVIDER_PIPELINE_POLICY.workTurnMaxRecords &&
        workTurnElapsedMs < PROVIDER_PIPELINE_POLICY.workTurnMaxElapsedMs
      ) {
        return Effect.void;
      }
      workTurnRecords = 0;
      workTurnElapsedMs = 0;
      // Persist at the same bounded work-turn boundary that yields HTTP a
      // macrotask. A count-only 1,000-event checkpoint loses all useful
      // progress when a replay contains fewer records and a later pathological
      // synchronous SQLite read wedges the backend. This write occurs only
      // after each event has been fully projected, remains monotonic across
      // overlapping backend processes, and caps crash replay to one work turn
      // (32 records or roughly 8ms of admitted work) without putting a write on
      // every token event.
      return persistAllDirtyProviderDaemonCursors({ force: true }).pipe(
        Effect.andThen(yieldProviderRuntimeIngestionEventLoop()),
      );
    });

  const processInputSafely = (input: RuntimeIngestionInput) =>
    Effect.suspend(() => {
      const itemStartedAt = performance.now();
      return processInput(input).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.failCause(cause);
          }
          return Effect.logWarning("provider runtime ingestion failed to process event", {
            source: input.source,
            eventId: input.event.eventId,
            eventType: input.event.type,
            cause: Cause.pretty(cause),
          });
        }),
        Effect.flatMap(() => accountIngestionWork(performance.now() - itemStartedAt)),
      );
    });

  const worker = yield* makeDrainableWorker(processInputSafely);

  const retireThreadForHardDelete: ProviderRuntimeIngestionShape["retireThreadForHardDelete"] = (
    input,
  ) =>
    Effect.gen(function* () {
      // Cache.set is the ingress linearization point. The worker independently
      // checks this cache, so an event that raced past the stream subscriber
      // before this call is still dropped when dequeued. drain then waits for
      // an event whose processing began before the fence.
      yield* Ref.update(hardDeleteRetiringThreadIds, (current) => {
        const next = new Set(current);
        next.add(input.threadId);
        return next;
      });
      yield* Cache.set(hardDeletedThreadCache, input.threadId, true);
      activeGoalThreadIds.delete(input.threadId);
      interruptedGoalThreadIds.delete(input.threadId);
      goalLifecycleByThreadId.delete(input.threadId);
      yield* worker.drain;
    });

  const completeThreadHardDelete: ProviderRuntimeIngestionShape["completeThreadHardDelete"] = (
    input,
  ) =>
    Effect.gen(function* () {
      // Cache remains the bounded steady-state index. The migration-65
      // tombstone backs it after eviction and across process restarts.
      yield* Cache.set(hardDeletedThreadCache, input.threadId, true);
      yield* Ref.update(hardDeleteRetiringThreadIds, (current) => {
        const next = new Set(current);
        next.delete(input.threadId);
        return next;
      });
    });

  const start: ProviderRuntimeIngestionShape["start"] = () =>
    Effect.gen(function* () {
      // Rehydrate the bounded process-local continuation index from the
      // message-free command read model. Loading thread detail on every token
      // event would put a SQLite query on the provider streaming hot path.
      yield* Effect.gen(function* () {
        const readModel = yield* projectionSnapshotQuery.getCommandReadModel();
        for (const thread of readModel.threads) {
          if (thread.goal !== undefined) {
            observeGoalLifecycle({
              threadId: thread.id,
              goal: thread.goal,
              observedAt: thread.goal?.updatedAt ?? thread.updatedAt,
            });
          }
          if (thread.goal?.status === "active") {
            if (thread.session?.status === "interrupted") {
              interruptedGoalThreadIds.add(thread.id);
            }
          }
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider goal continuation index hydration failed", {
            cause: Cause.pretty(cause),
          }),
        ),
      );
      yield* Effect.forkScoped(
        Stream.runForEach(providerService.streamEvents, (event) =>
          worker.enqueue({ source: "runtime", event }),
        ),
        { startImmediately: true },
      );
      yield* Effect.forkScoped(
        Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) => {
          if (
            event.type !== "thread.turn-start-requested" &&
            event.type !== "thread.goal-set-requested" &&
            event.type !== "thread.goal-synced"
          ) {
            return Effect.void;
          }
          return worker.enqueue({ source: "domain", event });
        }),
        { startImmediately: true },
      );
      // Both subscriptions above are live. Only now may a provider daemon's
      // unread journal be read: anything delivered earlier would be skipped by
      // the bridge cursor without ever reaching a projection.
      yield* providerService.startEventDelivery ?? Effect.void;
    });

  return {
    start,
    drain: worker.drain,
    retireThreadForHardDelete,
    completeThreadHardDelete,
  } satisfies ProviderRuntimeIngestionShape;
});

export const ProviderRuntimeIngestionLive = Layer.effect(
  ProviderRuntimeIngestionService,
  make,
).pipe(Layer.provide(ProjectionTurnRepositoryLive), Layer.provide(ProjectionStateRepositoryLive));
