import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  EventId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProviderItemId,
  PositiveInt,
  RuntimeItemId,
  RuntimeRequestId,
  RuntimeTaskId,
  SubagentRuntimeId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnId,
} from "./baseSchemas.ts";
import { ProviderThreadGoal } from "./providerGoal.ts";
import { ProviderInteraction, ProviderNetworkApproval } from "./providerInteraction.ts";
import { ProviderInstanceId, ProviderDriverKind } from "./providerInstance.ts";
import { ProviderTaskOwner } from "./providerTaskOwnership.ts";
import { CodexCompactionObservation } from "./codexCompactionDiagnostics.ts";
import { ProviderUserInputUnanswered } from "./providerUserInput.ts";
import { ProviderDiagnostic } from "./providerDiagnostic.ts";
import {
  ProviderIndividualTaskControl,
  ProviderTaskControlCapability,
} from "./providerTaskControls.ts";

const TrimmedNonEmptyStringSchema = TrimmedNonEmptyString;
const UnknownRecordSchema = Schema.Record(Schema.String, Schema.Unknown);

const RuntimeEventRawSource = Schema.Union([
  Schema.Literal("codex.app-server.notification"),
  Schema.Literal("codex.app-server.request"),
  Schema.Literal("codex.eventmsg"),
  Schema.Literal("claude.sdk.message"),
  Schema.Literal("claude.sdk.permission"),
  Schema.Literal("codex.sdk.thread-event"),
  Schema.Literal("opencode.sdk.event"),
  Schema.Literal("acp.jsonrpc"),
  Schema.TemplateLiteral(["acp.", Schema.String, ".extension"]),
]);
export type RuntimeEventRawSource = typeof RuntimeEventRawSource.Type;

export const RuntimeEventRaw = Schema.Struct({
  source: RuntimeEventRawSource,
  method: Schema.optional(TrimmedNonEmptyStringSchema),
  messageType: Schema.optional(TrimmedNonEmptyStringSchema),
  payload: Schema.Unknown,
});
export type RuntimeEventRaw = typeof RuntimeEventRaw.Type;

export const ProviderRuntimeEventCompaction = Schema.Struct({
  version: Schema.Literal(1),
  originalEncodedBytes: NonNegativeInt,
  compactedEncodedBytes: NonNegativeInt,
  sha256: TrimmedNonEmptyStringSchema,
  truncatedStrings: NonNegativeInt,
  omittedArrayItems: NonNegativeInt,
  omittedObjectKeys: NonNegativeInt,
  depthOmissions: NonNegativeInt,
});
export type ProviderRuntimeEventCompaction = typeof ProviderRuntimeEventCompaction.Type;

const ProviderRequestId = TrimmedNonEmptyStringSchema;
export type ProviderRequestId = typeof ProviderRequestId.Type;

const ProviderRefs = Schema.Struct({
  providerTurnId: Schema.optional(TrimmedNonEmptyStringSchema),
  providerItemId: Schema.optional(ProviderItemId),
  providerRequestId: Schema.optional(ProviderRequestId),
});
export type ProviderRefs = typeof ProviderRefs.Type;

const RuntimeSessionState = Schema.Literals([
  "starting",
  "ready",
  "running",
  "waiting",
  "stopped",
  "error",
]);
export type RuntimeSessionState = typeof RuntimeSessionState.Type;

const RuntimeThreadState = Schema.Literals([
  "active",
  "idle",
  "archived",
  "closed",
  "compacted",
  "error",
]);
export type RuntimeThreadState = typeof RuntimeThreadState.Type;

const RuntimeTurnState = Schema.Literals(["completed", "failed", "interrupted", "cancelled"]);
export type RuntimeTurnState = typeof RuntimeTurnState.Type;

const RuntimePlanStepStatus = Schema.Literals(["pending", "inProgress", "completed"]);
export type RuntimePlanStepStatus = typeof RuntimePlanStepStatus.Type;

const RuntimeItemStatus = Schema.Literals(["inProgress", "completed", "failed", "declined"]);
export type RuntimeItemStatus = typeof RuntimeItemStatus.Type;

const RuntimeContentStreamKind = Schema.Literals([
  "assistant_text",
  "reasoning_text",
  "reasoning_summary_text",
  "plan_text",
  "command_output",
  "file_change_output",
  "unknown",
]);
export type RuntimeContentStreamKind = typeof RuntimeContentStreamKind.Type;

const RuntimeSessionExitKind = Schema.Literals(["graceful", "error"]);
export type RuntimeSessionExitKind = typeof RuntimeSessionExitKind.Type;

const RuntimeErrorClass = Schema.Literals([
  "provider_error",
  "transport_error",
  "permission_error",
  "validation_error",
  "unknown",
]);
export type RuntimeErrorClass = typeof RuntimeErrorClass.Type;

export const TOOL_LIFECYCLE_ITEM_TYPES = [
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "dynamic_tool_call",
  "collab_agent_tool_call",
  "web_search",
  "image_view",
  "image_generation",
  "context_compaction",
  "sleep",
] as const;

export const ToolLifecycleItemType = Schema.Literals(TOOL_LIFECYCLE_ITEM_TYPES);
export type ToolLifecycleItemType = typeof ToolLifecycleItemType.Type;

export function isToolLifecycleItemType(value: string): value is ToolLifecycleItemType {
  return TOOL_LIFECYCLE_ITEM_TYPES.includes(value as ToolLifecycleItemType);
}

export const CanonicalItemType = Schema.Literals([
  "user_message",
  "assistant_message",
  "reasoning",
  "plan",
  ...TOOL_LIFECYCLE_ITEM_TYPES,
  "review_entered",
  "review_exited",
  "error",
  "unknown",
]);
export type CanonicalItemType = typeof CanonicalItemType.Type;

export const CanonicalRequestType = Schema.Literals([
  "command_execution_approval",
  "terminal_input_approval",
  "file_read_approval",
  "file_change_approval",
  "apply_patch_approval",
  "exec_command_approval",
  "tool_user_input",
  "dynamic_tool_call",
  "auth_tokens_refresh",
  "unknown",
]);
export type CanonicalRequestType = typeof CanonicalRequestType.Type;

const ProviderRuntimeEventType = Schema.Literals([
  "session.started",
  "session.configured",
  "session.state.changed",
  "session.exited",
  "thread.started",
  "thread.state.changed",
  "thread.metadata.updated",
  "vcs.state.changed",
  "thread.token-usage.updated",
  "thread.usage-accounting.updated",
  "thread.goal.updated",
  "thread.goal.cleared",
  "thread.realtime.started",
  "thread.realtime.item-added",
  "thread.realtime.audio.delta",
  "thread.realtime.error",
  "thread.realtime.closed",
  "turn.started",
  "turn.completed",
  "turn.aborted",
  "turn.steer.gemini-submitted",
  "turn.steer.gemini-settled",
  "turn.plan.updated",
  "turn.proposed.delta",
  "turn.proposed.completed",
  "turn.diff.updated",
  "item.started",
  "item.updated",
  "item.completed",
  "content.delta",
  "request.opened",
  "request.resolved",
  "user-input.requested",
  "user-input.resolved",
  "task.started",
  "task.progress",
  "task.completed",
  "hook.started",
  "hook.progress",
  "hook.completed",
  "tool.progress",
  "tool.summary",
  "auth.status",
  "account.updated",
  "account.rate-limits.updated",
  "mcp.status.updated",
  "mcp.oauth.completed",
  "model.rerouted",
  "config.warning",
  "deprecation.notice",
  "files.persisted",
  "runtime.warning",
  "runtime.error",
]);
export type ProviderRuntimeEventType = typeof ProviderRuntimeEventType.Type;

const SessionStartedType = Schema.Literal("session.started");
const SessionConfiguredType = Schema.Literal("session.configured");
const SessionStateChangedType = Schema.Literal("session.state.changed");
const SessionExitedType = Schema.Literal("session.exited");
const ThreadStartedType = Schema.Literal("thread.started");
const ThreadStateChangedType = Schema.Literal("thread.state.changed");
const ThreadMetadataUpdatedType = Schema.Literal("thread.metadata.updated");
const VcsStateChangedType = Schema.Literal("vcs.state.changed");
const ThreadTokenUsageUpdatedType = Schema.Literal("thread.token-usage.updated");
const ThreadUsageAccountingUpdatedType = Schema.Literal("thread.usage-accounting.updated");
const ThreadGoalUpdatedType = Schema.Literal("thread.goal.updated");
const ThreadGoalClearedType = Schema.Literal("thread.goal.cleared");
const ThreadRealtimeStartedType = Schema.Literal("thread.realtime.started");
const ThreadRealtimeItemAddedType = Schema.Literal("thread.realtime.item-added");
const ThreadRealtimeAudioDeltaType = Schema.Literal("thread.realtime.audio.delta");
const ThreadRealtimeErrorType = Schema.Literal("thread.realtime.error");
const ThreadRealtimeClosedType = Schema.Literal("thread.realtime.closed");
const TurnStartedType = Schema.Literal("turn.started");
const TurnCompletedType = Schema.Literal("turn.completed");
const TurnAbortedType = Schema.Literal("turn.aborted");
const GeminiSteerSubmittedType = Schema.Literal("turn.steer.gemini-submitted");
const GeminiSteerSettledType = Schema.Literal("turn.steer.gemini-settled");
const TurnPlanUpdatedType = Schema.Literal("turn.plan.updated");
const TurnProposedDeltaType = Schema.Literal("turn.proposed.delta");
const TurnProposedCompletedType = Schema.Literal("turn.proposed.completed");
const TurnDiffUpdatedType = Schema.Literal("turn.diff.updated");
const ItemStartedType = Schema.Literal("item.started");
const ItemUpdatedType = Schema.Literal("item.updated");
const ItemCompletedType = Schema.Literal("item.completed");
const ContentDeltaType = Schema.Literal("content.delta");
const RequestOpenedType = Schema.Literal("request.opened");
const RequestResolvedType = Schema.Literal("request.resolved");
const UserInputRequestedType = Schema.Literal("user-input.requested");
const UserInputResolvedType = Schema.Literal("user-input.resolved");
const TaskStartedType = Schema.Literal("task.started");
const TaskProgressType = Schema.Literal("task.progress");
const TaskCompletedType = Schema.Literal("task.completed");
const HookStartedType = Schema.Literal("hook.started");
const HookProgressType = Schema.Literal("hook.progress");
const HookCompletedType = Schema.Literal("hook.completed");
const ToolProgressType = Schema.Literal("tool.progress");
const ToolSummaryType = Schema.Literal("tool.summary");
const AuthStatusType = Schema.Literal("auth.status");
const AccountUpdatedType = Schema.Literal("account.updated");
const AccountRateLimitsUpdatedType = Schema.Literal("account.rate-limits.updated");
const McpStatusUpdatedType = Schema.Literal("mcp.status.updated");
const McpOauthCompletedType = Schema.Literal("mcp.oauth.completed");
const ModelReroutedType = Schema.Literal("model.rerouted");
const ConfigWarningType = Schema.Literal("config.warning");
const DeprecationNoticeType = Schema.Literal("deprecation.notice");
const FilesPersistedType = Schema.Literal("files.persisted");
const RuntimeWarningType = Schema.Literal("runtime.warning");
const RuntimeErrorType = Schema.Literal("runtime.error");

const ProviderRuntimeEventBase = Schema.Struct({
  eventId: EventId,
  subagentRuntimeId: Schema.optional(SubagentRuntimeId),
  provider: ProviderDriverKind,
  // Optional during the driver/instance migration. See providerInstance.ts
  // for the routing-key-vs-driver-id distinction. Once every emitter
  // populates it (post-slice-4), routing flips to instance-id-only.
  providerInstanceId: Schema.optional(ProviderInstanceId),
  threadId: ThreadId,
  createdAt: IsoDateTime,
  turnId: Schema.optional(TurnId),
  itemId: Schema.optional(RuntimeItemId),
  requestId: Schema.optional(RuntimeRequestId),
  providerRefs: Schema.optional(ProviderRefs),
  raw: Schema.optional(RuntimeEventRaw),
  compaction: Schema.optional(ProviderRuntimeEventCompaction),
  // Kept outside payload so finite retry-warning admission and terminal clocks
  // remain unchanged. Ingestion separates private snapshots before publication.
  diagnostic: Schema.optional(ProviderDiagnostic),
});
export type ProviderRuntimeEventBase = typeof ProviderRuntimeEventBase.Type;

const SessionStartedPayload = Schema.Struct({
  message: Schema.optional(TrimmedNonEmptyStringSchema),
  resume: Schema.optional(Schema.Unknown),
});
export type SessionStartedPayload = typeof SessionStartedPayload.Type;

const SessionConfiguredPayload = Schema.Struct({
  config: UnknownRecordSchema,
  // Content-free invalidation only: catalogs remain volatile session metadata.
  commandCatalogChanged: Schema.optional(Schema.Boolean),
  // Only an invalidation crosses canonical/durable event paths. Quota values
  // stay in the owner's volatile ProviderSession and the metadata subscription.
  quotaReportChanged: Schema.optional(Schema.Boolean),
  securityReportChanged: Schema.optional(Schema.Boolean),
});
export type SessionConfiguredPayload = typeof SessionConfiguredPayload.Type;

const SessionStateChangedPayload = Schema.Struct({
  state: RuntimeSessionState,
  reason: Schema.optional(TrimmedNonEmptyStringSchema),
  detail: Schema.optional(Schema.Unknown),
});
export type SessionStateChangedPayload = typeof SessionStateChangedPayload.Type;

const SessionExitedPayload = Schema.Struct({
  reason: Schema.optional(TrimmedNonEmptyStringSchema),
  recoverable: Schema.optional(Schema.Boolean),
  exitKind: Schema.optional(RuntimeSessionExitKind),
});
export type SessionExitedPayload = typeof SessionExitedPayload.Type;

const ThreadStartedPayload = Schema.Struct({
  providerThreadId: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type ThreadStartedPayload = typeof ThreadStartedPayload.Type;

const ThreadStateChangedPayload = Schema.Struct({
  state: RuntimeThreadState,
  detail: Schema.optional(Schema.Unknown),
});
export type ThreadStateChangedPayload = typeof ThreadStateChangedPayload.Type;

const ThreadMetadataUpdatedPayload = Schema.Struct({
  name: Schema.optional(TrimmedNonEmptyStringSchema),
  metadata: Schema.optional(UnknownRecordSchema),
});
export type ThreadMetadataUpdatedPayload = typeof ThreadMetadataUpdatedPayload.Type;

/**
 * Provider-reported repository invalidation hint.
 *
 * `kind` is intentionally an open string. Provider CLIs can add mutation
 * classes before Cafe updates its schemas, and every recognized or future
 * value has the same safe meaning here: re-read repository state from Cafe's
 * trusted session workspace. A provider-supplied cwd must never be copied into
 * this payload or used as a filesystem target.
 */
const VcsStateChangedPayload = Schema.Struct({
  kind: TrimmedNonEmptyStringSchema,
  branch: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type VcsStateChangedPayload = typeof VcsStateChangedPayload.Type;

/**
 * One measured model response: the provider-reported output tokens of that
 * response and the wall time Cafe observed while it streamed, from its first
 * streamed output to its last output edge. Time to first token, tool
 * execution and approval waits are excluded, so tokens / duration is decode
 * speed rather than turn throughput. Adapters attach a sample at most once per
 * response and only when the native stream bounds the interval; absence means
 * "not measured", never zero speed. Display-only: never billing or liveness.
 */
export const ResponseGenerationSample = Schema.Struct({
  outputTokens: PositiveInt,
  durationMs: PositiveInt,
});
export type ResponseGenerationSample = typeof ResponseGenerationSample.Type;

export const ThreadTokenUsageSnapshot = Schema.Struct({
  usedTokens: NonNegativeInt,
  totalProcessedTokens: Schema.optional(NonNegativeInt),
  // Session-cumulative output tokens; only adapters whose backends report a
  // running total (Codex `usage.total`) populate this. Per-message counters
  // stay in `outputTokens`.
  totalOutputTokens: Schema.optional(NonNegativeInt),
  maxTokens: Schema.optional(PositiveInt),
  inputTokens: Schema.optional(NonNegativeInt),
  cachedInputTokens: Schema.optional(NonNegativeInt),
  cacheWriteInputTokens: Schema.optional(NonNegativeInt),
  totalCacheWriteInputTokens: Schema.optional(NonNegativeInt),
  // Session-cumulative input counters, mirroring `totalOutputTokens`. Only
  // adapters whose backends report running totals populate these; usage
  // accounting needs a monotone counter because the per-request `last*` values
  // neither grow nor reset predictably and cannot be summed safely.
  totalInputTokens: Schema.optional(NonNegativeInt),
  totalCachedInputTokens: Schema.optional(NonNegativeInt),
  totalReasoningOutputTokens: Schema.optional(NonNegativeInt),
  outputTokens: Schema.optional(NonNegativeInt),
  reasoningOutputTokens: Schema.optional(NonNegativeInt),
  lastUsedTokens: Schema.optional(NonNegativeInt),
  lastInputTokens: Schema.optional(NonNegativeInt),
  lastCachedInputTokens: Schema.optional(NonNegativeInt),
  lastCacheWriteInputTokens: Schema.optional(NonNegativeInt),
  lastOutputTokens: Schema.optional(NonNegativeInt),
  lastReasoningOutputTokens: Schema.optional(NonNegativeInt),
  toolUses: Schema.optional(NonNegativeInt),
  durationMs: Schema.optional(NonNegativeInt),
  compactsAutomatically: Schema.optional(Schema.Boolean),
  autoCompactTokenLimit: Schema.optional(PositiveInt),
  // Present only on the snapshot that closes a measured response.
  responseGeneration: Schema.optional(ResponseGenerationSample),
});
export type ThreadTokenUsageSnapshot = typeof ThreadTokenUsageSnapshot.Type;

const ThreadTokenUsageUpdatedPayload = Schema.Struct({
  usage: ThreadTokenUsageSnapshot,
});
export type ThreadTokenUsageUpdatedPayload = typeof ThreadTokenUsageUpdatedPayload.Type;

/**
 * Billed-throughput observations are independent of current context occupancy.
 * The host mints a fresh opaque scope for each provider counter epoch. Repeated
 * snapshots replace that epoch's totals; consumers must never sum revisions.
 * No provider session/account identifiers or request content belongs here.
 */
const UsageAccountingCount = NonNegativeInt.check(
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);
export const UsageAccountingModel = Schema.Struct({
  model: TrimmedNonEmptyString.check(
    Schema.isMaxLength(256),
    // OpenCode reports upstream provider/model slugs, including nested model
    // namespaces. Keep these exact without admitting absolute filesystem paths.
    Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._[\]:-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._[\]:-]*)*$/),
  ),
  reportedCostMicrousd: Schema.optional(
    Schema.String.check(Schema.isPattern(/^(0|[1-9][0-9]{0,99})$/)),
  ),
  inputTokens: UsageAccountingCount,
  cachedInputTokens: UsageAccountingCount,
  cacheWriteInputTokens: UsageAccountingCount,
  // Optional known subsets; omitted historical observations remain unknown.
  cacheWrite5mInputTokens: Schema.optional(UsageAccountingCount),
  cacheWrite1hInputTokens: Schema.optional(UsageAccountingCount),
  outputTokens: UsageAccountingCount,
  reasoningOutputTokens: UsageAccountingCount,
}).check(
  Schema.makeFilter(
    (row) =>
      row.cachedInputTokens <= row.inputTokens - row.cacheWriteInputTokens &&
      (row.cacheWrite5mInputTokens ?? 0) <=
        row.cacheWriteInputTokens - (row.cacheWrite1hInputTokens ?? 0) &&
      row.reasoningOutputTokens <= row.outputTokens,
    { expected: "cache and reasoning counters contained in their input/output totals" },
  ),
);
export type UsageAccountingModel = typeof UsageAccountingModel.Type;
export const UsageAccountingSnapshot = Schema.Struct({
  scopeId: Schema.String.check(
    Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  ),
  revision: PositiveInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
  models: Schema.Array(UsageAccountingModel).check(Schema.isMaxLength(64)),
  completeness: Schema.Literals(["complete", "input-only", "partial"]),
}).check(
  Schema.makeFilter(
    (snapshot) =>
      new Set(snapshot.models.map((model) => model.model)).size === snapshot.models.length,
    { expected: "one accounting entry per distinct model" },
  ),
  Schema.makeFilter(
    (snapshot) => {
      // Validate aggregate numeric capacity before any consumer adds model rows.
      // Individually safe integers can still overflow when a fleet is aggregated.
      const totals = {
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
      };
      for (const model of snapshot.models) {
        for (const field of [
          "inputTokens",
          "cachedInputTokens",
          "cacheWriteInputTokens",
          "outputTokens",
          "reasoningOutputTokens",
        ] as const) {
          totals[field] += model[field];
          if (!Number.isSafeInteger(totals[field])) return false;
        }
      }
      // Processed tokens combine input and output. Each column can be safe while
      // their sum is not; reject that snapshot before persistence or display.
      return Number.isSafeInteger(totals.inputTokens + totals.outputTokens);
    },
    { expected: "safe integer token totals across all accounting models" },
  ),
);
export type UsageAccountingSnapshot = typeof UsageAccountingSnapshot.Type;

const ThreadGoalUpdatedPayload = Schema.Struct({
  goal: ProviderThreadGoal,
});
export type ThreadGoalUpdatedPayload = typeof ThreadGoalUpdatedPayload.Type;

const ThreadGoalClearedPayload = Schema.Struct({});
export type ThreadGoalClearedPayload = typeof ThreadGoalClearedPayload.Type;

const ThreadRealtimeStartedPayload = Schema.Struct({
  realtimeSessionId: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type ThreadRealtimeStartedPayload = typeof ThreadRealtimeStartedPayload.Type;

const ThreadRealtimeItemAddedPayload = Schema.Struct({
  item: Schema.Unknown,
});
export type ThreadRealtimeItemAddedPayload = typeof ThreadRealtimeItemAddedPayload.Type;

const ThreadRealtimeAudioDeltaPayload = Schema.Struct({
  audio: Schema.Unknown,
});
export type ThreadRealtimeAudioDeltaPayload = typeof ThreadRealtimeAudioDeltaPayload.Type;

const ThreadRealtimeErrorPayload = Schema.Struct({
  message: TrimmedNonEmptyStringSchema,
});
export type ThreadRealtimeErrorPayload = typeof ThreadRealtimeErrorPayload.Type;

const ThreadRealtimeClosedPayload = Schema.Struct({
  reason: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type ThreadRealtimeClosedPayload = typeof ThreadRealtimeClosedPayload.Type;

const TurnStartedPayload = Schema.Struct({
  model: Schema.optional(TrimmedNonEmptyStringSchema),
  effort: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type TurnStartedPayload = typeof TurnStartedPayload.Type;

// Content-free native failure evidence. These categories describe a terminal
// Codex root, not a general permission to retry an arbitrary provider action.
// `response-limit` is an incomplete output, not account quota or context
// exhaustion. Retain the historical type/field names; every category
// still requires the same exact native-owner and one-use continuation proof.
export const CodexTransientFailureCategory = Schema.Literals([
  "transport",
  "server",
  "rate-limit",
  "response-limit",
]);
export type CodexTransientFailureCategory = typeof CodexTransientFailureCategory.Type;

export const TurnCompletedPayload = Schema.Struct({
  state: RuntimeTurnState,
  // Provider-owned cursor updates become durable only at canonical lifecycle
  // admission; this contains no attestation or private account credentials.
  resumeCursor: Schema.optional(Schema.Unknown),
  stopReason: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
  usage: Schema.optional(Schema.Unknown),
  modelUsage: Schema.optional(UnknownRecordSchema),
  totalCostUsd: Schema.optional(Schema.Number),
  errorMessage: Schema.optional(TrimmedNonEmptyStringSchema),
  codexTransientFailure: Schema.optional(CodexTransientFailureCategory),
  // Only the native owner may emit this positive observation. Omission from
  // older daemons or a closed/unknown context is never equivalent to true.
  nativeContextAvailable: Schema.optional(Schema.Literal(true)),
});
export type TurnCompletedPayload = typeof TurnCompletedPayload.Type;

const TurnAbortedPayload = Schema.Struct({
  reason: TrimmedNonEmptyStringSchema,
});
export type TurnAbortedPayload = typeof TurnAbortedPayload.Type;

const RuntimePlanStep = Schema.Struct({
  step: TrimmedNonEmptyStringSchema,
  status: RuntimePlanStepStatus,
});
export type RuntimePlanStep = typeof RuntimePlanStep.Type;

const TurnPlanUpdatedPayload = Schema.Struct({
  explanation: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
  plan: Schema.Array(RuntimePlanStep),
});
export type TurnPlanUpdatedPayload = typeof TurnPlanUpdatedPayload.Type;

const TurnProposedDeltaPayload = Schema.Struct({
  delta: Schema.String,
});
export type TurnProposedDeltaPayload = typeof TurnProposedDeltaPayload.Type;

const TurnProposedCompletedPayload = Schema.Struct({
  planMarkdown: TrimmedNonEmptyStringSchema,
});
export type TurnProposedCompletedPayload = typeof TurnProposedCompletedPayload.Type;

const TurnDiffUpdatedPayload = Schema.Struct({
  unifiedDiff: Schema.String,
});
export type TurnDiffUpdatedPayload = typeof TurnDiffUpdatedPayload.Type;

export const ItemLifecyclePayload = Schema.Struct({
  individualTaskControl: Schema.optional(ProviderIndividualTaskControl),
  taskOwner: Schema.optional(ProviderTaskOwner),
  codexCompactionObservation: Schema.optional(CodexCompactionObservation),
  itemType: CanonicalItemType,
  status: Schema.optional(RuntimeItemStatus),
  title: Schema.optional(TrimmedNonEmptyStringSchema),
  // Detail carries provider source text, not a normalized display label. This
  // shared codec runs on journal publication/replay and remote event transport;
  // trimming in either direction changes the UTF-16 stream commitment and can
  // strand a valid completed message at its first projected chunk. Validate
  // nonblank content without transforming a single source code unit. The same
  // refinement also rejects blank values on encode, before durable publication.
  detail: Schema.optional(Schema.String.check(Schema.isPattern(/\S/))),
  data: Schema.optional(Schema.Unknown),
});
export type ItemLifecyclePayload = typeof ItemLifecyclePayload.Type;

const ContentDeltaPayload = Schema.Struct({
  streamKind: RuntimeContentStreamKind,
  delta: Schema.String,
  contentIndex: Schema.optional(Schema.Int),
  summaryIndex: Schema.optional(Schema.Int),
});
export type ContentDeltaPayload = typeof ContentDeltaPayload.Type;

const RequestOpenedPayload = Schema.Struct({
  requestType: CanonicalRequestType,
  networkApproval: Schema.optional(ProviderNetworkApproval),
  // Provider safety hints are explicit booleans, not arbitrary tool arguments.
  defaultToNo: Schema.optional(Schema.Boolean),
  suppressAlwaysAllowRule: Schema.optional(Schema.Boolean),
  detail: Schema.optional(TrimmedNonEmptyStringSchema),
  args: Schema.optional(Schema.Unknown),
});
export type RequestOpenedPayload = typeof RequestOpenedPayload.Type;

const RequestResolvedPayload = Schema.Struct({
  requestType: CanonicalRequestType,
  decision: Schema.optional(TrimmedNonEmptyStringSchema),
  resolution: Schema.optional(Schema.Unknown),
});
export type RequestResolvedPayload = typeof RequestResolvedPayload.Type;

const UserInputQuestionOption = Schema.Struct({
  label: TrimmedNonEmptyStringSchema,
  description: TrimmedNonEmptyStringSchema,
});
export type UserInputQuestionOption = typeof UserInputQuestionOption.Type;

export const UserInputQuestion = Schema.Struct({
  id: TrimmedNonEmptyStringSchema,
  header: TrimmedNonEmptyStringSchema,
  question: TrimmedNonEmptyStringSchema,
  options: Schema.Array(UserInputQuestionOption),
  multiSelect: Schema.optional(Schema.Boolean).pipe(
    Schema.withConstructorDefault(Effect.succeed(false)),
  ),
});
export type UserInputQuestion = typeof UserInputQuestion.Type;

const UserInputRequestedPayload = Schema.Struct({
  questions: Schema.Array(UserInputQuestion),
  // Display-only advertisement from the exact native callback owner. Missing
  // remains unsupported; the adapter rechecks authority on every response.
  supportsUnanswered: Schema.optional(Schema.Boolean),
  interaction: Schema.optional(ProviderInteraction),
  // Codex 0.147 makes this explicit. Older providers and persisted events are
  // blocking by default, preserving the pre-0.147 behavior on decode.
  isBlocking: Schema.optional(Schema.Boolean).pipe(
    Schema.withConstructorDefault(Effect.succeed(true)),
  ),
});
export type UserInputRequestedPayload = typeof UserInputRequestedPayload.Type;

const UserInputResolvedPayload = Schema.Struct({
  answers: UnknownRecordSchema,
  unanswered: Schema.optional(ProviderUserInputUnanswered),
  cancelled: Schema.optional(Schema.Boolean),
  autoResolved: Schema.optional(Schema.Boolean),
});
export type UserInputResolvedPayload = typeof UserInputResolvedPayload.Type;

/**
 * Hard safety ceiling for distinct nested-agent identities retained outside
 * the ordinary bounded activity tail for one turn. Provider adapters use the
 * same order of magnitude for their live identity maps. This limit protects
 * snapshots and renderers from an adversarial stream of unique task ids; it is
 * intentionally far above any legitimate simultaneously visible team.
 */
export const MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN = 4_096;

const RuntimeSubagentThreadId = TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(512));
const RuntimeSubagentHistoryId = TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(512));
const RuntimeSubagentLabel = TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(96));
const RuntimeSubagentPath = TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(256));
const RuntimeSubagentRole = TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(80));
const RuntimeSubagentObjective = TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(240));

/**
 * Presentation-only native reconnect observations for one exact runtime/turn.
 * The native protocol does not report its next retry deadline. Keeping timing
 * explicitly unknown prevents a renderer from borrowing Cafe's separate timer
 * or treating provider prose as a scheduling/control capability. A bounded
 * counter becomes a lower bound at the tracking ceiling, never a retry limit.
 */
export const ProviderNativeRetryProgress = Schema.Struct({
  observedCount: PositiveInt.check(Schema.isLessThanOrEqualTo(1_024)),
  timing: Schema.Literal("unknown"),
  countLimited: Schema.optional(Schema.Literal(true)),
});
export type ProviderNativeRetryProgress = typeof ProviderNativeRetryProgress.Type;

/**
 * Exact content-free canonical retry bookkeeping, not a liveness/retry grant.
 * A child warning is grouped under its root turn for history, but must not
 * extend an already failed root's immutable completion watermark. Check only
 * own inert data descriptors and finite known shapes: malformed/ordinary
 * warnings keep their existing clock semantics, and getters never execute.
 */
export function isCodexNativeRetryWarningPayload(value: unknown): boolean {
  const own = (candidate: unknown, keys: ReadonlyArray<string>) => {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate))
      return null;
    try {
      const prototype = Object.getPrototypeOf(candidate);
      if (prototype !== Object.prototype && prototype !== null) return null;
      const ownKeys = Reflect.ownKeys(candidate);
      if (ownKeys.length > keys.length) return null;
      const result = Object.create(null) as Record<string, unknown>;
      for (const key of ownKeys) {
        if (typeof key !== "string" || !keys.includes(key)) return null;
        const descriptor = Object.getOwnPropertyDescriptor(candidate, key);
        if (!descriptor || !("value" in descriptor)) return null;
        result[key] = descriptor.value;
      }
      return result;
    } catch {
      return null;
    }
  };
  const payload = own(value, [
    "message",
    "detail",
    "retrying",
    "nativeRetry",
    "providerDiagnostic",
  ]);
  if (payload?.message !== "Provider reconnecting" || payload.retrying !== true) return false;
  const detail = own(payload.detail, ["willRetry"]);
  if (detail?.willRetry !== true) return false;
  if (Object.hasOwn(payload, "providerDiagnostic")) {
    const summary = own(payload.providerDiagnostic, [
      "version",
      "status",
      "subject",
      "observedRetryCount",
      "countLimited",
    ]);
    const subject = summary ? own(summary.subject, ["kind", "id", "label"]) : null;
    const boundedText = (candidate: unknown, limit: number) =>
      typeof candidate === "string" &&
      candidate.length > 0 &&
      candidate.length <= limit &&
      !/[\u0000-\u001f\u007f]/u.test(candidate);
    if (!summary || summary.version !== 1 || summary.status !== "retry" || !subject) return false;
    if (subject.kind !== "root" && subject.kind !== "subagent" && subject.kind !== "unknown")
      return false;
    if (subject.kind === "subagent") {
      if (
        !boundedText(subject.id, 512) ||
        (Object.hasOwn(subject, "label") && !boundedText(subject.label, 160))
      )
        return false;
    } else if (Object.hasOwn(subject, "id") || Object.hasOwn(subject, "label")) return false;
    if (
      Object.hasOwn(summary, "observedRetryCount") &&
      (typeof summary.observedRetryCount !== "number" ||
        !Number.isSafeInteger(summary.observedRetryCount) ||
        summary.observedRetryCount < 1 ||
        summary.observedRetryCount > 1_024)
    )
      return false;
    if (
      Object.hasOwn(summary, "countLimited") &&
      (summary.countLimited !== true || !Object.hasOwn(summary, "observedRetryCount"))
    )
      return false;
  }
  if (!Object.hasOwn(payload, "nativeRetry")) return true;
  const native = own(payload.nativeRetry, ["observedCount", "timing", "countLimited"]);
  return (
    native !== null &&
    native.timing === "unknown" &&
    typeof native.observedCount === "number" &&
    Number.isSafeInteger(native.observedCount) &&
    native.observedCount >= 1 &&
    native.observedCount <= 1_024 &&
    (!Object.hasOwn(native, "countLimited") || native.countLimited === true)
  );
}

/**
 * Provider-owned identity and display metadata for one nested agent task.
 *
 * The opaque child thread id is the durable coalescing key. All user-visible
 * strings are normalized and bounded by the provider adapter before they enter
 * this contract; keeping them structured prevents renderers from having to
 * parse provider-specific prose such as `Started /root/audit_ui`.
 */
export const RuntimeSubagentPresentation = Schema.Struct({
  threadId: RuntimeSubagentThreadId,
  // Exact origin of this observation. A later runtime may read the same
  // history, but that cannot make old saved Working rows live again.
  runtimeId: Schema.optional(SubagentRuntimeId),
  /** Server-minted incarnation, never an arbitrary renderer-supplied native id. */
  taskControl: Schema.optional(ProviderTaskControlCapability),
  /**
   * Provider-owned history identity for the nested agent transcript.
   *
   * This is deliberately separate from `threadId`: providers such as Claude
   * expose a task id, spawning tool-use id, and transcript agent id as three
   * distinct identities. Renderers must never display or interpret this value,
   * and servers must still authorize the exact persisted thread/turn/activity
   * tuple before using it. Keeping the binding structured prevents an unsafe
   * assumption that any two of those provider identities are interchangeable.
   */
  historyId: Schema.optional(RuntimeSubagentHistoryId),
  label: Schema.optional(RuntimeSubagentLabel),
  path: Schema.optional(RuntimeSubagentPath),
  role: Schema.optional(RuntimeSubagentRole),
  objective: Schema.optional(RuntimeSubagentObjective),
  // An idle native worker can receive another assignment. An inconclusive
  // observation withdraws current liveness until its status is observed again.
  status: Schema.optional(
    Schema.Literals(["waiting", "active", "idle", "unknown", "completed", "failed", "stopped"]),
  ),
  startedAt: Schema.optional(IsoDateTime),
  /** Native role/status record. Provides neither elapsed work time nor a transcript route. */
  source: Schema.optional(Schema.Literal("gemini-subagent-record")),
  nativeRetry: Schema.optional(ProviderNativeRetryProgress),
});
export type RuntimeSubagentPresentation = typeof RuntimeSubagentPresentation.Type;

/**
 * Provider-authoritative user-surface visibility for one task lifecycle.
 *
 * Older providers omit this field and therefore remain visible. `ambient` is
 * deliberately not a terminal state: Claude may move an already-announced
 * background task out of the transcript while it continues running.
 */
export const RuntimeTaskVisibility = Schema.Literals(["visible", "ambient"]);
export type RuntimeTaskVisibility = typeof RuntimeTaskVisibility.Type;

/**
 * Inert metadata for a provider resource returned by reference.
 *
 * `referenceId` is a host-generated, domain-separated digest of the provider
 * URI. The URI itself is deliberately excluded from the runtime contract:
 * provider resource identifiers may contain signed query strings, local paths,
 * or other bearer material and Cafe does not yet have a trusted open/fetch UX.
 */
export const RuntimeResourceLink = Schema.Struct({
  referenceId: TrimmedNonEmptyStringSchema.check(
    Schema.isMaxLength(80),
    Schema.isPattern(/^sha256:[a-f0-9]{64}$/),
  ),
  name: TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(512)),
  title: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(512))),
  description: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(2_048))),
  mimeType: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(256))),
  size: Schema.optional(NonNegativeInt),
  scheme: Schema.optional(
    TrimmedNonEmptyStringSchema.check(
      Schema.isMaxLength(32),
      Schema.isPattern(/^[a-z][a-z0-9+.-]{0,31}$/),
    ),
  ),
});
export type RuntimeResourceLink = typeof RuntimeResourceLink.Type;

export const RuntimeResourceLinks = Schema.Array(RuntimeResourceLink).check(Schema.isMaxLength(50));
export type RuntimeResourceLinks = typeof RuntimeResourceLinks.Type;

const WorkflowIndex = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }));
// This is already canonical display metadata, not source text. Reject unsafe
// boundary characters before any trim transform could make them disappear.
const WorkflowLabel = Schema.String.check(
  Schema.isMaxLength(240),
  Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u),
  Schema.makeFilter((value) => value.length > 0 && value.trim() === value),
  Schema.makeFilter(
    (value) =>
      !/(?:https?:\/\/|file:\/\/|(?:\/[^\s/]+){2,}|[A-Za-z]:[\\/]|(?:api[_ -]?key|token|secret|password)\s*[:=]|Bearer\s+|sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{16,}\.)/i.test(
        value,
      ),
  ),
);
const WorkflowModel = WorkflowLabel.check(Schema.isMaxLength(120));
const WorkflowCounter = NonNegativeInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

/**
 * Received-only workflow display metadata. The host stamps query/account
 * provenance; numeric phase/agent indexes are inert local rows, never native
 * task controls or transcript identities. Counters describe the latest native
 * snapshot, not deltas to add to billed usage or the main context window.
 * Absent arrays retain the previous snapshot; supplied arrays replace it.
 */
export const RuntimeWorkflowPresentation = Schema.Struct({
  runtimeId: SubagentRuntimeId,
  providerInstanceId: ProviderInstanceId,
  source: Schema.optional(Schema.Literal("gemini-workflow-record")),
  name: Schema.optional(WorkflowLabel),
  phases: Schema.optional(
    Schema.Array(
      Schema.Struct({
        index: WorkflowIndex,
        title: Schema.optional(WorkflowLabel),
        kind: Schema.optional(WorkflowModel),
      }),
    ).check(Schema.isMaxLength(128)),
  ),
  agents: Schema.optional(
    Schema.Array(
      Schema.Struct({
        index: WorkflowIndex,
        phaseIndex: Schema.optional(WorkflowIndex),
        label: Schema.optional(WorkflowLabel),
        model: Schema.optional(WorkflowModel),
        fallbackModel: Schema.optional(WorkflowModel),
        status: Schema.optional(Schema.Literals(["pending", "running", "completed", "failed"])),
        totalTokens: Schema.optional(WorkflowCounter),
        durationMs: Schema.optional(WorkflowCounter),
      }),
    ).check(Schema.isMaxLength(128)),
  ),
  truncated: Schema.optional(Schema.Boolean),
}).check(
  Schema.makeFilter((value) => {
    if ((value.phases === undefined) !== (value.agents === undefined)) return false;
    if ((value.phases?.length ?? 0) + (value.agents?.length ?? 0) > 128) return false;
    return (
      new Set(value.phases?.map((row) => row.index)).size === (value.phases?.length ?? 0) &&
      new Set(value.agents?.map((row) => row.index)).size === (value.agents?.length ?? 0)
    );
  }),
);
export type RuntimeWorkflowPresentation = typeof RuntimeWorkflowPresentation.Type;

const TaskStartedPayload = Schema.Struct({
  individualTaskControl: Schema.optional(ProviderIndividualTaskControl),
  taskOwner: Schema.optional(ProviderTaskOwner),
  taskId: RuntimeTaskId,
  description: Schema.optional(TrimmedNonEmptyStringSchema),
  taskType: Schema.optional(TrimmedNonEmptyStringSchema),
  visibility: Schema.optional(RuntimeTaskVisibility),
  subagent: Schema.optional(RuntimeSubagentPresentation),
  workflow: Schema.optional(RuntimeWorkflowPresentation),
});
export type TaskStartedPayload = typeof TaskStartedPayload.Type;

const TaskProgressPayload = Schema.Struct({
  individualTaskControl: Schema.optional(ProviderIndividualTaskControl),
  taskOwner: Schema.optional(ProviderTaskOwner),
  taskId: RuntimeTaskId,
  description: TrimmedNonEmptyStringSchema,
  summary: Schema.optional(TrimmedNonEmptyStringSchema),
  usage: Schema.optional(Schema.Unknown),
  lastToolName: Schema.optional(TrimmedNonEmptyStringSchema),
  visibility: Schema.optional(RuntimeTaskVisibility),
  subagent: Schema.optional(RuntimeSubagentPresentation),
  workflow: Schema.optional(RuntimeWorkflowPresentation),
});
export type TaskProgressPayload = typeof TaskProgressPayload.Type;

const TaskCompletedPayload = Schema.Struct({
  individualTaskControl: Schema.optional(ProviderIndividualTaskControl),
  taskOwner: Schema.optional(ProviderTaskOwner),
  taskId: RuntimeTaskId,
  status: Schema.Literals(["completed", "failed", "stopped"]),
  summary: Schema.optional(TrimmedNonEmptyStringSchema),
  usage: Schema.optional(Schema.Unknown),
  visibility: Schema.optional(RuntimeTaskVisibility),
  subagent: Schema.optional(RuntimeSubagentPresentation),
  workflow: Schema.optional(RuntimeWorkflowPresentation),
  resourceLinks: Schema.optional(RuntimeResourceLinks),
});
export type TaskCompletedPayload = typeof TaskCompletedPayload.Type;

const HookStartedPayload = Schema.Struct({
  hookId: TrimmedNonEmptyStringSchema,
  hookName: TrimmedNonEmptyStringSchema,
  hookEvent: TrimmedNonEmptyStringSchema,
});
export type HookStartedPayload = typeof HookStartedPayload.Type;

const HookProgressPayload = Schema.Struct({
  hookId: TrimmedNonEmptyStringSchema,
  output: Schema.optional(Schema.String),
  stdout: Schema.optional(Schema.String),
  stderr: Schema.optional(Schema.String),
});
export type HookProgressPayload = typeof HookProgressPayload.Type;

const HookCompletedPayload = Schema.Struct({
  hookId: TrimmedNonEmptyStringSchema,
  outcome: Schema.Literals(["success", "error", "cancelled"]),
  output: Schema.optional(Schema.String),
  stdout: Schema.optional(Schema.String),
  stderr: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Int),
});
export type HookCompletedPayload = typeof HookCompletedPayload.Type;

const ToolProgressPayload = Schema.Struct({
  toolUseId: Schema.optional(TrimmedNonEmptyStringSchema),
  toolName: Schema.optional(TrimmedNonEmptyStringSchema),
  summary: Schema.optional(TrimmedNonEmptyStringSchema),
  elapsedSeconds: Schema.optional(Schema.Number),
});
export type ToolProgressPayload = typeof ToolProgressPayload.Type;

const ToolSummaryPayload = Schema.Struct({
  summary: TrimmedNonEmptyStringSchema,
  precedingToolUseIds: Schema.optional(Schema.Array(TrimmedNonEmptyStringSchema)),
});
export type ToolSummaryPayload = typeof ToolSummaryPayload.Type;

const AuthStatusPayload = Schema.Struct({
  isAuthenticating: Schema.optional(Schema.Boolean),
  output: Schema.optional(Schema.Array(Schema.String)),
  error: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type AuthStatusPayload = typeof AuthStatusPayload.Type;

const AccountUpdatedPayload = Schema.Struct({
  account: Schema.Unknown,
});
export type AccountUpdatedPayload = typeof AccountUpdatedPayload.Type;

const AccountRateLimitsUpdatedPayload = Schema.Struct({
  rateLimits: Schema.Unknown,
});
export type AccountRateLimitsUpdatedPayload = typeof AccountRateLimitsUpdatedPayload.Type;

const McpStatusUpdatedPayload = Schema.Struct({
  status: Schema.Unknown,
});
export type McpStatusUpdatedPayload = typeof McpStatusUpdatedPayload.Type;

const McpOauthCompletedPayload = Schema.Struct({
  success: Schema.Boolean,
  name: Schema.optional(TrimmedNonEmptyStringSchema),
  error: Schema.optional(TrimmedNonEmptyStringSchema),
  providerThreadId: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
});
export type McpOauthCompletedPayload = typeof McpOauthCompletedPayload.Type;

const ModelReroutedPayload = Schema.Struct({
  fromModel: TrimmedNonEmptyStringSchema,
  toModel: TrimmedNonEmptyStringSchema,
  reason: TrimmedNonEmptyStringSchema,
});
export type ModelReroutedPayload = typeof ModelReroutedPayload.Type;

const ConfigWarningPayload = Schema.Struct({
  summary: TrimmedNonEmptyStringSchema,
  details: Schema.optional(TrimmedNonEmptyStringSchema),
  path: Schema.optional(TrimmedNonEmptyStringSchema),
  range: Schema.optional(Schema.Unknown),
});
export type ConfigWarningPayload = typeof ConfigWarningPayload.Type;

const DeprecationNoticePayload = Schema.Struct({
  summary: TrimmedNonEmptyStringSchema,
  details: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type DeprecationNoticePayload = typeof DeprecationNoticePayload.Type;

const FilesPersistedPayload = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      filename: TrimmedNonEmptyStringSchema,
      fileId: TrimmedNonEmptyStringSchema,
    }),
  ),
  failed: Schema.optional(
    Schema.Array(
      Schema.Struct({
        filename: TrimmedNonEmptyStringSchema,
        error: TrimmedNonEmptyStringSchema,
      }),
    ),
  ),
});
export type FilesPersistedPayload = typeof FilesPersistedPayload.Type;

const RuntimeWarningPayload = Schema.Struct({
  message: TrimmedNonEmptyStringSchema,
  detail: Schema.optional(Schema.Unknown),
  nativeRetry: Schema.optional(ProviderNativeRetryProgress),
});
export type RuntimeWarningPayload = typeof RuntimeWarningPayload.Type;

const RuntimeErrorPayload = Schema.Struct({
  message: TrimmedNonEmptyStringSchema,
  class: Schema.optional(RuntimeErrorClass),
  detail: Schema.optional(Schema.Unknown),
});
export type RuntimeErrorPayload = typeof RuntimeErrorPayload.Type;

const ProviderRuntimeSessionStartedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: SessionStartedType,
  payload: SessionStartedPayload,
});
export type ProviderRuntimeSessionStartedEvent = typeof ProviderRuntimeSessionStartedEvent.Type;

const ProviderRuntimeSessionConfiguredEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: SessionConfiguredType,
  payload: SessionConfiguredPayload,
});
export type ProviderRuntimeSessionConfiguredEvent =
  typeof ProviderRuntimeSessionConfiguredEvent.Type;

const ProviderRuntimeSessionStateChangedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: SessionStateChangedType,
  payload: SessionStateChangedPayload,
});
export type ProviderRuntimeSessionStateChangedEvent =
  typeof ProviderRuntimeSessionStateChangedEvent.Type;

const ProviderRuntimeSessionExitedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: SessionExitedType,
  payload: SessionExitedPayload,
});
export type ProviderRuntimeSessionExitedEvent = typeof ProviderRuntimeSessionExitedEvent.Type;

const ProviderRuntimeThreadStartedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadStartedType,
  payload: ThreadStartedPayload,
});
export type ProviderRuntimeThreadStartedEvent = typeof ProviderRuntimeThreadStartedEvent.Type;

const ProviderRuntimeThreadStateChangedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadStateChangedType,
  payload: ThreadStateChangedPayload,
});
export type ProviderRuntimeThreadStateChangedEvent =
  typeof ProviderRuntimeThreadStateChangedEvent.Type;

const ProviderRuntimeThreadMetadataUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadMetadataUpdatedType,
  payload: ThreadMetadataUpdatedPayload,
});
export type ProviderRuntimeThreadMetadataUpdatedEvent =
  typeof ProviderRuntimeThreadMetadataUpdatedEvent.Type;

const ProviderRuntimeVcsStateChangedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: VcsStateChangedType,
  payload: VcsStateChangedPayload,
});
export type ProviderRuntimeVcsStateChangedEvent = typeof ProviderRuntimeVcsStateChangedEvent.Type;

const ProviderRuntimeThreadTokenUsageUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadTokenUsageUpdatedType,
  payload: ThreadTokenUsageUpdatedPayload,
});
export type ProviderRuntimeThreadTokenUsageUpdatedEvent =
  typeof ProviderRuntimeThreadTokenUsageUpdatedEvent.Type;

const ProviderRuntimeThreadUsageAccountingUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadUsageAccountingUpdatedType,
  payload: UsageAccountingSnapshot,
});

const ProviderRuntimeThreadGoalUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadGoalUpdatedType,
  payload: ThreadGoalUpdatedPayload,
});
export type ProviderRuntimeThreadGoalUpdatedEvent =
  typeof ProviderRuntimeThreadGoalUpdatedEvent.Type;

const ProviderRuntimeThreadGoalClearedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadGoalClearedType,
  payload: ThreadGoalClearedPayload,
});
export type ProviderRuntimeThreadGoalClearedEvent =
  typeof ProviderRuntimeThreadGoalClearedEvent.Type;

const ProviderRuntimeThreadRealtimeStartedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadRealtimeStartedType,
  payload: ThreadRealtimeStartedPayload,
});
export type ProviderRuntimeThreadRealtimeStartedEvent =
  typeof ProviderRuntimeThreadRealtimeStartedEvent.Type;

const ProviderRuntimeThreadRealtimeItemAddedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadRealtimeItemAddedType,
  payload: ThreadRealtimeItemAddedPayload,
});
export type ProviderRuntimeThreadRealtimeItemAddedEvent =
  typeof ProviderRuntimeThreadRealtimeItemAddedEvent.Type;

const ProviderRuntimeThreadRealtimeAudioDeltaEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadRealtimeAudioDeltaType,
  payload: ThreadRealtimeAudioDeltaPayload,
});
export type ProviderRuntimeThreadRealtimeAudioDeltaEvent =
  typeof ProviderRuntimeThreadRealtimeAudioDeltaEvent.Type;

const ProviderRuntimeThreadRealtimeErrorEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadRealtimeErrorType,
  payload: ThreadRealtimeErrorPayload,
});
export type ProviderRuntimeThreadRealtimeErrorEvent =
  typeof ProviderRuntimeThreadRealtimeErrorEvent.Type;

const ProviderRuntimeThreadRealtimeClosedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadRealtimeClosedType,
  payload: ThreadRealtimeClosedPayload,
});
export type ProviderRuntimeThreadRealtimeClosedEvent =
  typeof ProviderRuntimeThreadRealtimeClosedEvent.Type;

const ProviderRuntimeTurnStartedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnStartedType,
  payload: TurnStartedPayload,
});
export type ProviderRuntimeTurnStartedEvent = typeof ProviderRuntimeTurnStartedEvent.Type;

const ProviderRuntimeTurnCompletedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnCompletedType,
  payload: TurnCompletedPayload,
});
export type ProviderRuntimeTurnCompletedEvent = typeof ProviderRuntimeTurnCompletedEvent.Type;

const ProviderRuntimeTurnAbortedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnAbortedType,
  payload: TurnAbortedPayload,
});
export type ProviderRuntimeTurnAbortedEvent = typeof ProviderRuntimeTurnAbortedEvent.Type;

const GeminiSteerRuntimeBinding = {
  ...ProviderRuntimeEventBase.fields,
  provider: ProviderDriverKind.check(Schema.makeFilter((provider) => provider === "gemini")),
  providerInstanceId: ProviderInstanceId,
  subagentRuntimeId: SubagentRuntimeId,
  turnId: TurnId,
};
const GeminiSteerIntentBinding = {
  messageId: MessageId,
  intentSequence: NonNegativeInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
};

// The local submission receipt reports admission to the exact ACP send queue.
const ProviderRuntimeGeminiSteerSubmittedEvent = Schema.Struct({
  ...GeminiSteerRuntimeBinding,
  type: GeminiSteerSubmittedType,
  payload: Schema.Struct(GeminiSteerIntentBinding),
});

// The local request identity stays inside Cafe. ACP responses report outcomes
// of those requests, without proving model consumption.
const ProviderRuntimeGeminiSteerSettledEvent = Schema.Struct({
  ...GeminiSteerRuntimeBinding,
  type: GeminiSteerSettledType,
  payload: Schema.Struct({
    ...GeminiSteerIntentBinding,
    outcome: Schema.Literals(["completed", "cancelled", "unconfirmed"]),
    stopReason: Schema.optional(
      Schema.Literals(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"]),
    ),
  }),
});
export type ProviderRuntimeGeminiSteerSettledEvent =
  typeof ProviderRuntimeGeminiSteerSettledEvent.Type;

const ProviderRuntimeTurnPlanUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnPlanUpdatedType,
  payload: TurnPlanUpdatedPayload,
});
export type ProviderRuntimeTurnPlanUpdatedEvent = typeof ProviderRuntimeTurnPlanUpdatedEvent.Type;

const ProviderRuntimeTurnProposedDeltaEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnProposedDeltaType,
  payload: TurnProposedDeltaPayload,
});
export type ProviderRuntimeTurnProposedDeltaEvent =
  typeof ProviderRuntimeTurnProposedDeltaEvent.Type;

const ProviderRuntimeTurnProposedCompletedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnProposedCompletedType,
  payload: TurnProposedCompletedPayload,
});
export type ProviderRuntimeTurnProposedCompletedEvent =
  typeof ProviderRuntimeTurnProposedCompletedEvent.Type;

const ProviderRuntimeTurnDiffUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnDiffUpdatedType,
  payload: TurnDiffUpdatedPayload,
});
export type ProviderRuntimeTurnDiffUpdatedEvent = typeof ProviderRuntimeTurnDiffUpdatedEvent.Type;

const ProviderRuntimeItemStartedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ItemStartedType,
  payload: ItemLifecyclePayload,
});
export type ProviderRuntimeItemStartedEvent = typeof ProviderRuntimeItemStartedEvent.Type;

const ProviderRuntimeItemUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ItemUpdatedType,
  payload: ItemLifecyclePayload,
});
export type ProviderRuntimeItemUpdatedEvent = typeof ProviderRuntimeItemUpdatedEvent.Type;

const ProviderRuntimeItemCompletedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ItemCompletedType,
  payload: ItemLifecyclePayload,
});
export type ProviderRuntimeItemCompletedEvent = typeof ProviderRuntimeItemCompletedEvent.Type;

const ProviderRuntimeContentDeltaEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ContentDeltaType,
  payload: ContentDeltaPayload,
});
export type ProviderRuntimeContentDeltaEvent = typeof ProviderRuntimeContentDeltaEvent.Type;

const ProviderRuntimeRequestOpenedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: RequestOpenedType,
  payload: RequestOpenedPayload,
});
export type ProviderRuntimeRequestOpenedEvent = typeof ProviderRuntimeRequestOpenedEvent.Type;

const ProviderRuntimeRequestResolvedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: RequestResolvedType,
  payload: RequestResolvedPayload,
});
export type ProviderRuntimeRequestResolvedEvent = typeof ProviderRuntimeRequestResolvedEvent.Type;

const ProviderRuntimeUserInputRequestedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: UserInputRequestedType,
  payload: UserInputRequestedPayload,
});
export type ProviderRuntimeUserInputRequestedEvent =
  typeof ProviderRuntimeUserInputRequestedEvent.Type;

const ProviderRuntimeUserInputResolvedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: UserInputResolvedType,
  payload: UserInputResolvedPayload,
});
export type ProviderRuntimeUserInputResolvedEvent =
  typeof ProviderRuntimeUserInputResolvedEvent.Type;

const ProviderRuntimeTaskStartedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  // Private owner-authored native root for read-only Claude child history.
  // This is not a renderer task field, resume checkpoint, or input authority.
  // Keep it task-only and exact so authenticated journal transport cannot
  // erase the emission-time identity or normalize a malformed spelling.
  claudeSubagentHistorySessionId: Schema.optional(Schema.String.check(Schema.isUUID())),
  type: TaskStartedType,
  payload: TaskStartedPayload,
});
export type ProviderRuntimeTaskStartedEvent = typeof ProviderRuntimeTaskStartedEvent.Type;

const ProviderRuntimeTaskProgressEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  claudeSubagentHistorySessionId: Schema.optional(Schema.String.check(Schema.isUUID())),
  type: TaskProgressType,
  payload: TaskProgressPayload,
});
export type ProviderRuntimeTaskProgressEvent = typeof ProviderRuntimeTaskProgressEvent.Type;

const ProviderRuntimeTaskCompletedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  claudeSubagentHistorySessionId: Schema.optional(Schema.String.check(Schema.isUUID())),
  type: TaskCompletedType,
  payload: TaskCompletedPayload,
});
export type ProviderRuntimeTaskCompletedEvent = typeof ProviderRuntimeTaskCompletedEvent.Type;

const ProviderRuntimeHookStartedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: HookStartedType,
  payload: HookStartedPayload,
});
export type ProviderRuntimeHookStartedEvent = typeof ProviderRuntimeHookStartedEvent.Type;

const ProviderRuntimeHookProgressEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: HookProgressType,
  payload: HookProgressPayload,
});
export type ProviderRuntimeHookProgressEvent = typeof ProviderRuntimeHookProgressEvent.Type;

const ProviderRuntimeHookCompletedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: HookCompletedType,
  payload: HookCompletedPayload,
});
export type ProviderRuntimeHookCompletedEvent = typeof ProviderRuntimeHookCompletedEvent.Type;

const ProviderRuntimeToolProgressEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ToolProgressType,
  payload: ToolProgressPayload,
});
export type ProviderRuntimeToolProgressEvent = typeof ProviderRuntimeToolProgressEvent.Type;

const ProviderRuntimeToolSummaryEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ToolSummaryType,
  payload: ToolSummaryPayload,
});
export type ProviderRuntimeToolSummaryEvent = typeof ProviderRuntimeToolSummaryEvent.Type;

const ProviderRuntimeAuthStatusEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: AuthStatusType,
  payload: AuthStatusPayload,
});
export type ProviderRuntimeAuthStatusEvent = typeof ProviderRuntimeAuthStatusEvent.Type;

const ProviderRuntimeAccountUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: AccountUpdatedType,
  payload: AccountUpdatedPayload,
});
export type ProviderRuntimeAccountUpdatedEvent = typeof ProviderRuntimeAccountUpdatedEvent.Type;

const ProviderRuntimeAccountRateLimitsUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: AccountRateLimitsUpdatedType,
  payload: AccountRateLimitsUpdatedPayload,
});
export type ProviderRuntimeAccountRateLimitsUpdatedEvent =
  typeof ProviderRuntimeAccountRateLimitsUpdatedEvent.Type;

const ProviderRuntimeMcpStatusUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: McpStatusUpdatedType,
  payload: McpStatusUpdatedPayload,
});
export type ProviderRuntimeMcpStatusUpdatedEvent = typeof ProviderRuntimeMcpStatusUpdatedEvent.Type;

const ProviderRuntimeMcpOauthCompletedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: McpOauthCompletedType,
  payload: McpOauthCompletedPayload,
});
export type ProviderRuntimeMcpOauthCompletedEvent =
  typeof ProviderRuntimeMcpOauthCompletedEvent.Type;

const ProviderRuntimeModelReroutedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ModelReroutedType,
  payload: ModelReroutedPayload,
});
export type ProviderRuntimeModelReroutedEvent = typeof ProviderRuntimeModelReroutedEvent.Type;

const ProviderRuntimeConfigWarningEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ConfigWarningType,
  payload: ConfigWarningPayload,
});
export type ProviderRuntimeConfigWarningEvent = typeof ProviderRuntimeConfigWarningEvent.Type;

const ProviderRuntimeDeprecationNoticeEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: DeprecationNoticeType,
  payload: DeprecationNoticePayload,
});
export type ProviderRuntimeDeprecationNoticeEvent =
  typeof ProviderRuntimeDeprecationNoticeEvent.Type;

const ProviderRuntimeFilesPersistedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: FilesPersistedType,
  payload: FilesPersistedPayload,
});
export type ProviderRuntimeFilesPersistedEvent = typeof ProviderRuntimeFilesPersistedEvent.Type;

const ProviderRuntimeWarningEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: RuntimeWarningType,
  payload: RuntimeWarningPayload,
});
export type ProviderRuntimeWarningEvent = typeof ProviderRuntimeWarningEvent.Type;

const ProviderRuntimeErrorEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: RuntimeErrorType,
  payload: RuntimeErrorPayload,
});
export type ProviderRuntimeErrorEvent = typeof ProviderRuntimeErrorEvent.Type;

export const ProviderRuntimeEventV2 = Schema.Union([
  ProviderRuntimeSessionStartedEvent,
  ProviderRuntimeSessionConfiguredEvent,
  ProviderRuntimeSessionStateChangedEvent,
  ProviderRuntimeSessionExitedEvent,
  ProviderRuntimeThreadStartedEvent,
  ProviderRuntimeThreadStateChangedEvent,
  ProviderRuntimeThreadMetadataUpdatedEvent,
  ProviderRuntimeVcsStateChangedEvent,
  ProviderRuntimeThreadTokenUsageUpdatedEvent,
  ProviderRuntimeThreadUsageAccountingUpdatedEvent,
  ProviderRuntimeThreadGoalUpdatedEvent,
  ProviderRuntimeThreadGoalClearedEvent,
  ProviderRuntimeThreadRealtimeStartedEvent,
  ProviderRuntimeThreadRealtimeItemAddedEvent,
  ProviderRuntimeThreadRealtimeAudioDeltaEvent,
  ProviderRuntimeThreadRealtimeErrorEvent,
  ProviderRuntimeThreadRealtimeClosedEvent,
  ProviderRuntimeTurnStartedEvent,
  ProviderRuntimeTurnCompletedEvent,
  ProviderRuntimeTurnAbortedEvent,
  ProviderRuntimeGeminiSteerSubmittedEvent,
  ProviderRuntimeGeminiSteerSettledEvent,
  ProviderRuntimeTurnPlanUpdatedEvent,
  ProviderRuntimeTurnProposedDeltaEvent,
  ProviderRuntimeTurnProposedCompletedEvent,
  ProviderRuntimeTurnDiffUpdatedEvent,
  ProviderRuntimeItemStartedEvent,
  ProviderRuntimeItemUpdatedEvent,
  ProviderRuntimeItemCompletedEvent,
  ProviderRuntimeContentDeltaEvent,
  ProviderRuntimeRequestOpenedEvent,
  ProviderRuntimeRequestResolvedEvent,
  ProviderRuntimeUserInputRequestedEvent,
  ProviderRuntimeUserInputResolvedEvent,
  ProviderRuntimeTaskStartedEvent,
  ProviderRuntimeTaskProgressEvent,
  ProviderRuntimeTaskCompletedEvent,
  ProviderRuntimeHookStartedEvent,
  ProviderRuntimeHookProgressEvent,
  ProviderRuntimeHookCompletedEvent,
  ProviderRuntimeToolProgressEvent,
  ProviderRuntimeToolSummaryEvent,
  ProviderRuntimeAuthStatusEvent,
  ProviderRuntimeAccountUpdatedEvent,
  ProviderRuntimeAccountRateLimitsUpdatedEvent,
  ProviderRuntimeMcpStatusUpdatedEvent,
  ProviderRuntimeMcpOauthCompletedEvent,
  ProviderRuntimeModelReroutedEvent,
  ProviderRuntimeConfigWarningEvent,
  ProviderRuntimeDeprecationNoticeEvent,
  ProviderRuntimeFilesPersistedEvent,
  ProviderRuntimeWarningEvent,
  ProviderRuntimeErrorEvent,
]);
export type ProviderRuntimeEventV2 = typeof ProviderRuntimeEventV2.Type;

export const ProviderRuntimeEvent = ProviderRuntimeEventV2;
export type ProviderRuntimeEvent = ProviderRuntimeEventV2;

// Compatibility aliases for call sites still importing legacy names.
const ProviderRuntimeMessageDeltaEvent = ProviderRuntimeContentDeltaEvent;
export type ProviderRuntimeMessageDeltaEvent = ProviderRuntimeContentDeltaEvent;
const ProviderRuntimeMessageCompletedEvent = ProviderRuntimeItemCompletedEvent;
export type ProviderRuntimeMessageCompletedEvent = ProviderRuntimeItemCompletedEvent;
const ProviderRuntimeToolStartedEvent = ProviderRuntimeItemStartedEvent;
export type ProviderRuntimeToolStartedEvent = ProviderRuntimeItemStartedEvent;
const ProviderRuntimeToolCompletedEvent = ProviderRuntimeItemCompletedEvent;
export type ProviderRuntimeToolCompletedEvent = ProviderRuntimeItemCompletedEvent;
const ProviderRuntimeApprovalRequestedEvent = ProviderRuntimeRequestOpenedEvent;
export type ProviderRuntimeApprovalRequestedEvent = ProviderRuntimeRequestOpenedEvent;
const ProviderRuntimeApprovalResolvedEvent = ProviderRuntimeRequestResolvedEvent;
export type ProviderRuntimeApprovalResolvedEvent = ProviderRuntimeRequestResolvedEvent;

// Legacy helper aliases retained for adapters/tests.
const ProviderRuntimeToolKind = Schema.Literals(["command", "file-read", "file-change", "other"]);
export type ProviderRuntimeToolKind = typeof ProviderRuntimeToolKind.Type;

export const ProviderRuntimeTurnStatus = RuntimeTurnState;
export type ProviderRuntimeTurnStatus = RuntimeTurnState;
