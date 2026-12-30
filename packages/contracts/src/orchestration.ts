import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { ProviderOptionSelections } from "./model.ts";
import { AxiomCommand } from "./axiomCommand.ts";
import {
  ProviderDeliveryPriority,
  ProviderPrioritySessionBinding,
  ProviderTaskControlInput,
  ProviderTaskControlResult,
} from "./providerTaskControls.ts";
import { MaxConcurrentSubagents, SubagentLimits } from "./subagentLimits.ts";
import { CodexContextWindowOverride, CodexPostTurnPercent } from "./codexContextWindow.ts";
import { ProviderDiagnosticSnapshot } from "./providerDiagnostic.ts";
import { RepositoryIdentity } from "./environment.ts";
import { LegacyCodexReviewTarget, RemovedCodexReviewField } from "./codexReview.ts";
import { ProviderUserInputUnanswered, hasDisjointUserInputAnswers } from "./providerUserInput.ts";
import { UserInputQuestion } from "./providerRuntime.ts";
import {
  ApprovalRequestId,
  CheckpointRef,
  CommandId,
  EventId,
  FollowUpQueueItemId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderItemId,
  RuntimeItemId,
  SubagentRuntimeId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnId,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import {
  ProviderThreadGoal,
  ProviderThreadGoalClearInput,
  ProviderThreadGoalSetInput,
} from "./providerGoal.ts";
import {
  OrchestrationThreadGroup,
  OrchestrationThreadGroupSummary,
  ThreadDescription,
  ThreadGroupId,
  ThreadGroupProvenance,
  ThreadGroupTitle,
  ThreadOrigin,
  ThreadOriginClassification,
  ThreadProvenance,
} from "./threadOrganization.ts";

export const ORCHESTRATION_WS_METHODS = {
  dispatchCommand: "orchestration.dispatchCommand",
  dispatchReviewedThreadGroupCommand: "orchestration.dispatchReviewedThreadGroupCommand",
  replayEvents: "orchestration.replayEvents",
  getArchivedShellSnapshot: "orchestration.getArchivedShellSnapshot",
  getDeletedShellSnapshot: "orchestration.getDeletedShellSnapshot",
  getThreadTurnWorkLogPresence: "orchestration.getThreadTurnWorkLogPresence",
  getThreadTurnActivityPage: "orchestration.getThreadTurnActivityPage",
  getThreadActivityDiagnostic: "orchestration.getThreadActivityDiagnostic",
  getThreadTurnSubagentDetail: "orchestration.getThreadTurnSubagentDetail",
  controlTask: "orchestration.controlTask",
  previewThreadGroupDeletion: "orchestration.previewThreadGroupDeletion",
  previewThreadDeletion: "orchestration.previewThreadDeletion",
  hardDeleteThread: "orchestration.hardDeleteThread",
  hardDeleteReviewedThread: "orchestration.hardDeleteReviewedThread",
  hardDeleteThreadKeepingWorkspace: "orchestration.hardDeleteThreadKeepingWorkspace",
  astreaDraft: "orchestration.astreaDraft",
  astreaMigration: "orchestration.astreaMigration",
  setFollowUpEditHold: "orchestration.setFollowUpEditHold",
  markThreadRead: "orchestration.markThreadRead",
  repairAssistantMessageFromProviderJournal:
    "orchestration.repairAssistantMessageFromProviderJournal",
  repairThreadAssistantMessages: "orchestration.repairThreadAssistantMessages",
  subscribeShell: "orchestration.subscribeShell",
  subscribeThread: "orchestration.subscribeThread",
} as const;

export const ProviderApprovalPolicy = Schema.Literals([
  "untrusted",
  "on-failure",
  "on-request",
  "never",
]);
export type ProviderApprovalPolicy = typeof ProviderApprovalPolicy.Type;
export const ProviderSandboxMode = Schema.Literals([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export type ProviderSandboxMode = typeof ProviderSandboxMode.Type;

export const ProviderMessageRepairSource = Schema.Literals([
  "provider-journal",
  "upstream-provider",
]);
export type ProviderMessageRepairSource = typeof ProviderMessageRepairSource.Type;

export const ProviderThreadMessageRepairSourcePolicy = Schema.Literals([
  "local-only",
  "local-then-upstream",
  "upstream-only",
]);
export type ProviderThreadMessageRepairSourcePolicy =
  typeof ProviderThreadMessageRepairSourcePolicy.Type;

/**
 * `ModelSelection` — selection of a model on a configured provider instance.
 *
 * The routing key is `instanceId` (a user-defined slug identifying one
 * configured provider instance). Drivers, credentials, working-directory
 * bindings, and any other per-instance state are recovered from the
 * runtime registry via the instance id.
 *
 * Wire legacy: persisted selections produced before the driver/instance
 * split carried a `provider: <driver-id>` field instead. The schema absorbs
 * that shape via a pre-decoding transform — `{provider, model}` is promoted
 * to `{instanceId: defaultInstanceIdForDriver(provider), model}`. No
 * post-decode compatibility code lives in the runtime; the transform is the
 * only compat surface.
 */
const ModelSelectionWire = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
});

// Source shape for persisted legacy payloads. Fields are typed as
// `Schema.Unknown` so malformed drafts still make it into the transform and
// fail validation through the target schema (with proper error messages)
// rather than at the source-struct layer where the error is less actionable.
const ModelSelectionSource = Schema.Struct({
  provider: Schema.optional(Schema.Unknown),
  instanceId: Schema.optional(Schema.Unknown),
  model: Schema.Unknown,
  options: Schema.optional(Schema.Unknown),
});

export const ModelSelection = ModelSelectionSource.pipe(
  Schema.decodeTo(
    ModelSelectionWire,
    SchemaTransformation.transformOrFail({
      decode: (raw) => {
        // Resolve the routing key: prefer an explicit `instanceId`; fall
        // back to promoting the legacy `provider` slug (the canonical
        // `defaultInstanceIdForDriver` mapping) so persisted rollout-era
        // payloads decode without data loss. The target schema brands the
        // string as `ProviderInstanceId`.
        const instanceIdSource =
          raw.instanceId !== undefined
            ? raw.instanceId
            : typeof raw.provider === "string"
              ? raw.provider
              : undefined;
        const base: Record<string, unknown> = {
          instanceId: instanceIdSource,
          model: raw.model,
        };
        if (raw.options !== undefined) base.options = raw.options;
        return Effect.succeed(base as typeof ModelSelectionWire.Encoded);
      },
      encode: (value) => {
        const base: Record<string, unknown> = {
          model: value.model,
          instanceId: value.instanceId,
        };
        if (value.options !== undefined) base.options = value.options;
        return Effect.succeed(base as typeof ModelSelectionSource.Encoded);
      },
    }),
  ),
);
export type ModelSelection = typeof ModelSelection.Type;

// Historical turns and native owners can still report earlier access policies.
// Current Cafe chat intent always uses DEFAULT_RUNTIME_MODE.
export const RuntimeMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "full-access",
]);
export type RuntimeMode = typeof RuntimeMode.Type;
export const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";
// The provider boundary still uses an explicit Gemini bypass mode. Older
// turn records and live native owners can report Plan and Auto.
export const ProviderInteractionMode = Schema.Literals([
  "default",
  "plan",
  "auto",
  "gemini-bypass",
]);
export type ProviderInteractionMode = typeof ProviderInteractionMode.Type;
export const DEFAULT_PROVIDER_INTERACTION_MODE: ProviderInteractionMode = "default";
export const ProviderRequestKind = Schema.Literals([
  "command",
  "terminal-input",
  "file-read",
  "file-change",
]);
export type ProviderRequestKind = typeof ProviderRequestKind.Type;
export const AssistantDeliveryMode = Schema.Literals(["buffered", "streaming"]);
export type AssistantDeliveryMode = typeof AssistantDeliveryMode.Type;
export const ProviderApprovalDecision = Schema.Literals([
  "accept",
  "acceptForSession",
  "decline",
  "cancel",
]);
export type ProviderApprovalDecision = typeof ProviderApprovalDecision.Type;
export const ProviderUserInputAnswers = Schema.Record(Schema.String, Schema.Unknown);
export type ProviderUserInputAnswers = typeof ProviderUserInputAnswers.Type;

export const PROVIDER_SEND_TURN_MAX_INPUT_CHARS = 120_000;
// Files and images share one budget per message. Native encrypted drafts and
// sends have their own stricter bound, independent of Cafe's general limit.
export const PROVIDER_SEND_TURN_MAX_ATTACHMENTS = 32;
export const ASTREA_SEND_TURN_MAX_ATTACHMENTS = 8;
export const PROVIDER_SEND_TURN_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const PROVIDER_SEND_TURN_MAX_FILE_BYTES = 100 * 1024 * 1024;
export const PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES = 250 * 1024 * 1024;
const PROVIDER_SEND_TURN_MAX_IMAGE_DATA_URL_CHARS = 14_000_000;
const CHAT_ATTACHMENT_ID_MAX_CHARS = 128;
// Correlation id is command id by design in this model.
export const CorrelationId = CommandId;
export type CorrelationId = typeof CorrelationId.Type;

const ChatAttachmentId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CHAT_ATTACHMENT_ID_MAX_CHARS),
  Schema.isPattern(/^[a-z0-9_-]+$/i),
);
export type ChatAttachmentId = typeof ChatAttachmentId.Type;

export const ChatImageAttachment = Schema.Struct({
  type: Schema.Literal("image"),
  id: ChatAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100), Schema.isPattern(/^image\//i)),
  sizeBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)),
});
export type ChatImageAttachment = typeof ChatImageAttachment.Type;

/** Arbitrary files are inert, server-owned uploads, never client filesystem paths. */
export const ChatFileAttachment = Schema.Struct({
  type: Schema.Literal("file"),
  id: ChatAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  sizeBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_FILE_BYTES)),
});
export type ChatFileAttachment = typeof ChatFileAttachment.Type;

const UploadChatImageAttachment = Schema.Struct({
  type: Schema.Literal("image"),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100), Schema.isPattern(/^image\//i)),
  sizeBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)),
  dataUrl: TrimmedNonEmptyString.check(
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_IMAGE_DATA_URL_CHARS),
  ),
});
export type UploadChatImageAttachment = typeof UploadChatImageAttachment.Type;

// A large batch travels over the authenticated file stream. This reference is
// client input only. Normalization copies verified bytes into an ordinary image
// with a new identity before history, the queue or a provider sees the message.
export const StagedChatImageAttachment = Schema.Struct({
  type: Schema.Literal("image-upload"),
  id: ChatAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: Schema.Literals(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  sizeBytes: PositiveInt.check(Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)),
});
export type StagedChatImageAttachment = typeof StagedChatImageAttachment.Type;
export const isStagedChatImageAttachment = Schema.is(StagedChatImageAttachment);

export const ChatAttachment = Schema.Union([ChatImageAttachment, ChatFileAttachment]);
export type ChatAttachment = typeof ChatAttachment.Type;
const UploadChatAttachment = Schema.Union([
  UploadChatImageAttachment,
  ChatFileAttachment,
  StagedChatImageAttachment,
]);
export type UploadChatAttachment = typeof UploadChatAttachment.Type;
export const UploadOrPersistedChatAttachment = Schema.Union([
  UploadChatAttachment,
  ChatImageAttachment,
]);
export type UploadOrPersistedChatAttachment = typeof UploadOrPersistedChatAttachment.Type;

export const MAX_SERVER_FOLLOW_UPS_PER_THREAD = 64;

export const FollowUpQueueBlockedCode = Schema.Literals([
  "stopped-before-send",
  "review-before-send",
  "policy-denied",
  "delivery-failed",
  "secrets-unavailable",
  "provider-unavailable",
  "attachments-unavailable",
]);
export type FollowUpQueueBlockedCode = typeof FollowUpQueueBlockedCode.Type;

export const FollowUpQueueSendMode = Schema.Literals(["auto", "steer", "interrupt-and-send"]);
export type FollowUpQueueSendMode = typeof FollowUpQueueSendMode.Type;

const AxiomMcpRevision = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);

export const OrchestrationQueuedFollowUp = Schema.Struct({
  id: FollowUpQueueItemId,
  sortOrder: NonNegativeInt,
  revision: PositiveInt,
  promptText: Schema.String.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  attachments: Schema.Array(ChatAttachment).check(
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
  ),
  modelSelection: ModelSelection,
  deliveryPriority: Schema.optional(ProviderDeliveryPriority),
  axiomWebEnabled: Schema.optional(Schema.Boolean),
  axiomCommand: Schema.optional(AxiomCommand),
  axiomMcpRevision: Schema.optional(AxiomMcpRevision),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  queuedAt: IsoDateTime,
  updatedAt: IsoDateTime,
  blockedCode: Schema.NullOr(FollowUpQueueBlockedCode),
  blockedReason: Schema.NullOr(Schema.String),
});
export type OrchestrationQueuedFollowUp = typeof OrchestrationQueuedFollowUp.Type;

/** Native draft payloads never enter the durable orchestration command log. */
export const AstreaDraftContent = Schema.Struct({
  prompt: Schema.String.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  // A provisional ordinary upload is never an encrypted draft handle.
  attachments: Schema.Array(Schema.Union([UploadChatImageAttachment, ChatAttachment])).check(
    Schema.isMaxLength(ASTREA_SEND_TURN_MAX_ATTACHMENTS),
  ),
  modelSelection: Schema.optional(ModelSelection),
  axiomWebEnabled: Schema.optional(Schema.Boolean),
  axiomCommand: Schema.optional(AxiomCommand),
  axiomMcpRevision: Schema.optional(AxiomMcpRevision),
  queueEditingItemId: Schema.optional(FollowUpQueueItemId),
  queueEditingRevision: Schema.optional(PositiveInt),
});
export type AstreaDraftContent = typeof AstreaDraftContent.Type;

const astreaDraftScope = {
  contentScope: Schema.optional(Schema.String),
  instanceId: ProviderInstanceId,
  threadId: ThreadId,
  slot: Schema.Literals(["draft", "queueBackup"]),
};
export const AstreaDraftInput = Schema.Union([
  Schema.Struct({ ...astreaDraftScope, action: Schema.Literal("load") }),
  Schema.Struct({
    ...astreaDraftScope,
    action: Schema.Literal("save"),
    revision: NonNegativeInt,
    draft: AstreaDraftContent,
  }),
  Schema.Struct({
    ...astreaDraftScope,
    action: Schema.Literal("delete"),
    revision: NonNegativeInt,
  }),
]);
export type AstreaDraftInput = typeof AstreaDraftInput.Type;
export const AstreaDraftResult = Schema.Struct({
  legacy: Schema.optional(Schema.Literal(true)),
  revision: NonNegativeInt,
  draft: Schema.NullOr(AstreaDraftContent),
});
export type AstreaDraftResult = typeof AstreaDraftResult.Type;

export const AstreaMigrationInput = Schema.Struct({
  threadId: ThreadId,
  instanceId: ProviderInstanceId,
  contentScope: Schema.String,
  action: Schema.Literals(["preview", "migrate"]),
  confirmation: Schema.optional(Schema.String),
});
export type AstreaMigrationInput = typeof AstreaMigrationInput.Type;

export const AstreaMigrationResult = Schema.Struct({
  state: Schema.Literals(["ready", "blocked", "native", "migrated"]),
  eventCount: NonNegativeInt,
  messageCount: NonNegativeInt,
  attachmentCount: NonNegativeInt,
  confirmation: Schema.optional(Schema.String),
});
export type AstreaMigrationResult = typeof AstreaMigrationResult.Type;

export const FollowUpEditHoldInput = Schema.Struct({
  threadId: ThreadId,
  itemId: Schema.NullOr(FollowUpQueueItemId),
});
export type FollowUpEditHoldInput = typeof FollowUpEditHoldInput.Type;

export const ProjectScriptIcon = Schema.Literals([
  "play",
  "test",
  "lint",
  "configure",
  "build",
  "debug",
]);
export type ProjectScriptIcon = typeof ProjectScriptIcon.Type;

export const ProjectScript = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  icon: ProjectScriptIcon,
  runOnWorktreeCreate: Schema.Boolean,
});
export type ProjectScript = typeof ProjectScript.Type;

export const AdditionalWorkspaceRoots = Schema.Array(TrimmedNonEmptyString).pipe(
  Schema.withDecodingDefault(Effect.succeed([])),
);
export type AdditionalWorkspaceRoots = typeof AdditionalWorkspaceRoots.Type;

export const OrchestrationProject = Schema.Struct({
  id: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  additionalWorkspaceRoots: Schema.optional(AdditionalWorkspaceRoots),
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  scripts: Schema.Array(ProjectScript),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestrationProject = typeof OrchestrationProject.Type;

export const OrchestrationMessageRole = Schema.Literals(["user", "assistant", "system"]);
export type OrchestrationMessageRole = typeof OrchestrationMessageRole.Type;

/** Exact projected input owner for presentation; never native retry authority. */
export const OrchestrationMessageOriginatingTurn = Schema.Struct({
  turnId: TurnId,
  state: Schema.Literals(["running", "interrupted", "completed", "error"]),
});

export const OrchestrationMessage = Schema.Struct({
  id: MessageId,
  role: OrchestrationMessageRole,
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  turnId: Schema.NullOr(TurnId),
  originatingTurn: Schema.optional(OrchestrationMessageOriginatingTurn),
  streaming: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationMessage = typeof OrchestrationMessage.Type;

export const OrchestrationProposedPlanId = TrimmedNonEmptyString;
export type OrchestrationProposedPlanId = typeof OrchestrationProposedPlanId.Type;

export const OrchestrationProposedPlan = Schema.Struct({
  id: OrchestrationProposedPlanId,
  turnId: Schema.NullOr(TurnId),
  planMarkdown: TrimmedNonEmptyString,
  implementedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  implementationThreadId: Schema.NullOr(ThreadId).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationProposedPlan = typeof OrchestrationProposedPlan.Type;

const SourceProposedPlanReference = Schema.Struct({
  threadId: ThreadId,
  planId: OrchestrationProposedPlanId,
});

export const OrchestrationSessionStatus = Schema.Literals([
  "idle",
  "starting",
  "running",
  "ready",
  "interrupted",
  "stopped",
  "error",
]);
export type OrchestrationSessionStatus = typeof OrchestrationSessionStatus.Type;

export const OrchestrationSession = Schema.Struct({
  threadId: ThreadId,
  subagentRuntimeId: Schema.optional(Schema.NullOr(SubagentRuntimeId)),
  status: OrchestrationSessionStatus,
  providerName: Schema.NullOr(TrimmedNonEmptyString),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  maxConcurrentSubagents: Schema.optional(Schema.NullOr(MaxConcurrentSubagents)),
  // Exact materialized Cafe configuration, not a reconstructed context meter.
  codexContextWindowOverride: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  // Received exact-opening request evidence only. Missing legacy metadata
  // cannot be reconstructed from a saved context override or token usage.
  codexAutoCompactTokenLimit: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  activeTurnId: Schema.NullOr(TurnId),
  lastError: Schema.NullOr(TrimmedNonEmptyString),
  updatedAt: IsoDateTime,
});
export type OrchestrationSession = typeof OrchestrationSession.Type;

export const OrchestrationCheckpointFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  kind: TrimmedNonEmptyString,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type OrchestrationCheckpointFile = typeof OrchestrationCheckpointFile.Type;

export const OrchestrationCheckpointStatus = Schema.Literals(["ready", "missing", "error"]);
export type OrchestrationCheckpointStatus = typeof OrchestrationCheckpointStatus.Type;

export const OrchestrationCheckpointSummary = Schema.Struct({
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  assistantMessageId: Schema.NullOr(MessageId),
  completedAt: IsoDateTime,
});
export type OrchestrationCheckpointSummary = typeof OrchestrationCheckpointSummary.Type;

export const OrchestrationThreadActivityTone = Schema.Literals([
  "info",
  "tool",
  "approval",
  "error",
]);
export type OrchestrationThreadActivityTone = typeof OrchestrationThreadActivityTone.Type;

export const OrchestrationThreadActivity = Schema.Struct({
  id: EventId,
  tone: OrchestrationThreadActivityTone,
  kind: TrimmedNonEmptyString,
  summary: TrimmedNonEmptyString,
  payload: Schema.Unknown,
  turnId: Schema.NullOr(TurnId),
  sequence: Schema.optional(NonNegativeInt),
  createdAt: IsoDateTime,
});
export type OrchestrationThreadActivity = typeof OrchestrationThreadActivity.Type;

const OrchestrationLatestTurnState = Schema.Literals([
  "running",
  "interrupted",
  "completed",
  "error",
]);
export type OrchestrationLatestTurnState = typeof OrchestrationLatestTurnState.Type;

export const OrchestrationLatestTurn = Schema.Struct({
  turnId: TurnId,
  state: OrchestrationLatestTurnState,
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  assistantMessageId: Schema.NullOr(MessageId),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
});
export type OrchestrationLatestTurn = typeof OrchestrationLatestTurn.Type;

export const OrchestrationThread = Schema.Struct({
  id: ThreadId,
  // A project is optional execution context, not the owner of a conversation.
  // Keep null explicit so omission cannot accidentally inherit another project.
  projectId: Schema.NullOr(ProjectId),
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  subagentLimits: Schema.optional(SubagentLimits),
  // Dedicated Codex chat intent: null Reset inherits the selected account's
  // live preference, then native guidance. Never copied to sticky model options.
  codexContextWindowOverride: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  // This is chat intent only. Null inherits the account, zero keeps native
  // behavior and 1–100 requests that whole percentage on the next opening.
  codexPostTurnPercent: Schema.optional(Schema.NullOr(CodexPostTurnPercent)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  latestTurn: Schema.NullOr(OrchestrationLatestTurn),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  lastReadAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  archivedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  deletedAt: Schema.NullOr(IsoDateTime),
  messages: Schema.Array(OrchestrationMessage),
  proposedPlans: Schema.Array(OrchestrationProposedPlan).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  activities: Schema.Array(OrchestrationThreadActivity),
  // Presentation-only omission evidence. A bounded detail snapshot cannot
  // silently imply that every pending interaction was delivered; omission
  // never cancels a request or grants permission to answer a different owner.
  pendingRequestRetentionTruncated: Schema.optional(Schema.Boolean),
  checkpoints: Schema.Array(OrchestrationCheckpointSummary),
  session: Schema.NullOr(OrchestrationSession),
  // Older snapshots predate durable provider goals. Keep the field optional at
  // the transport boundary; current projectors emit either a canonical goal or
  // null, while legacy snapshots decode without a migration-time rewrite.
  goal: Schema.optional(Schema.NullOr(ProviderThreadGoal)),
  // Organization/origin metadata. Every field is optional so historical
  // snapshots decode unchanged: absence means top level / unrecorded origin.
  // None of these fields grants permission, native ownership or retry rights.
  groupId: Schema.optional(Schema.NullOr(ThreadGroupId)),
  origin: Schema.optional(ThreadOrigin),
  description: Schema.optional(Schema.NullOr(ThreadDescription)),
  provenance: Schema.optional(Schema.NullOr(ThreadProvenance)),
  // Exact cascade incarnation tags (command IDs). Restore/unarchive cascades
  // match these within a subtree; they never reach across sibling groups.
  deletionId: Schema.optional(Schema.NullOr(CommandId)),
  archiveCascadeId: Schema.optional(Schema.NullOr(CommandId)),
  queuedFollowUps: Schema.optional(Schema.Array(OrchestrationQueuedFollowUp)),
  followUpQueuePaused: Schema.optional(Schema.Boolean),
});
export type OrchestrationThread = typeof OrchestrationThread.Type;

export const OrchestrationReadModel = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  projects: Schema.Array(OrchestrationProject),
  threads: Schema.Array(OrchestrationThread),
  // Engine-side group records, including soft-deleted ones needed for exact
  // subtree restore. Client snapshots receive live summaries on owner shells.
  threadGroups: Schema.optional(Schema.Array(OrchestrationThreadGroup)),
  updatedAt: IsoDateTime,
});
export type OrchestrationReadModel = typeof OrchestrationReadModel.Type;

export const OrchestrationProjectShell = Schema.Struct({
  id: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  additionalWorkspaceRoots: Schema.optional(AdditionalWorkspaceRoots),
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  scripts: Schema.Array(ProjectScript),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationProjectShell = typeof OrchestrationProjectShell.Type;

// Keep this optional shell metadata small independently of historical roster
// retention. Overflow remains explicit instead of emitting an oversized frame.
export const MAX_UNCONFIRMED_NATIVE_AGENTS = 64;
export const OrchestrationLiveWork = Schema.Struct({
  runtimeId: SubagentRuntimeId,
  taskCount: NonNegativeInt,
  agentCount: NonNegativeInt,
  // Presentation-only source-retirement hints. They never end native work,
  // grant a task control or erase historical lifecycle records.
  unconfirmedAgentIds: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(512))).check(
      Schema.isMaxLength(MAX_UNCONFIRMED_NATIVE_AGENTS),
    ),
  ),
  unconfirmedAgentIdsTruncated: Schema.optional(Schema.Boolean),
});
export type OrchestrationLiveWork = typeof OrchestrationLiveWork.Type;

export const OrchestrationThreadShell = Schema.Struct({
  id: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  subagentLimits: Schema.optional(SubagentLimits),
  codexContextWindowOverride: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  codexPostTurnPercent: Schema.optional(Schema.NullOr(CodexPostTurnPercent)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  latestTurn: Schema.NullOr(OrchestrationLatestTurn),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  lastReadAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  archivedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  deletedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  // Trash snapshots only. Older servers omit the command identity.
  deletionId: Schema.optional(Schema.NullOr(CommandId)),
  session: Schema.NullOr(OrchestrationSession),
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
  hasPendingApprovals: Schema.Boolean,
  hasPendingUserInput: Schema.Boolean,
  hasActionableProposedPlan: Schema.Boolean,
  liveWork: Schema.optional(OrchestrationLiveWork),
  // Sidebar containment: members name their group; owners carry compact live
  // group summaries. Older servers omit both and render flat.
  groupId: Schema.optional(Schema.NullOr(ThreadGroupId)),
  origin: Schema.optional(ThreadOrigin),
  ownedGroups: Schema.optional(Schema.Array(OrchestrationThreadGroupSummary)),
});
export type OrchestrationThreadShell = typeof OrchestrationThreadShell.Type;

export const OrchestrationDeletedThreadGroup = Schema.Struct({
  id: ThreadGroupId,
  ownerThreadId: ThreadId,
  title: ThreadGroupTitle,
  deletedAt: IsoDateTime,
  // Match the exact deletion shared by the group and its deleted members.
  deletionId: Schema.optionalKey(CommandId),
});
export type OrchestrationDeletedThreadGroup = typeof OrchestrationDeletedThreadGroup.Type;

export const OrchestrationShellSnapshot = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  projects: Schema.Array(OrchestrationProjectShell),
  threads: Schema.Array(OrchestrationThreadShell),
  // Recycle-bin view only: groups in the Recycle Bin, for group restore and
  // cleanup entries. Live groups travel on their owner's shell instead.
  deletedThreadGroups: Schema.optional(Schema.Array(OrchestrationDeletedThreadGroup)),
  updatedAt: IsoDateTime,
});
export type OrchestrationShellSnapshot = typeof OrchestrationShellSnapshot.Type;

export const OrchestrationShellStreamEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("project-upserted"),
    sequence: NonNegativeInt,
    project: OrchestrationProjectShell,
  }),
  Schema.Struct({
    kind: Schema.Literal("project-removed"),
    sequence: NonNegativeInt,
    projectId: ProjectId,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread-upserted"),
    sequence: NonNegativeInt,
    thread: OrchestrationThreadShell,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread-removed"),
    sequence: NonNegativeInt,
    threadId: ThreadId,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread-read-updated"),
    threadId: ThreadId,
    lastReadAt: IsoDateTime,
  }),
]);
export type OrchestrationShellStreamEvent = typeof OrchestrationShellStreamEvent.Type;

export const OrchestrationShellStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: OrchestrationShellSnapshot,
  }),
  OrchestrationShellStreamEvent,
]);
export type OrchestrationShellStreamItem = typeof OrchestrationShellStreamItem.Type;

export const OrchestrationSubscribeThreadInput = Schema.Struct({
  threadId: ThreadId,
  includeStandaloneChats: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationSubscribeThreadInput = typeof OrchestrationSubscribeThreadInput.Type;

export const OrchestrationThreadDetailSnapshot = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  thread: OrchestrationThread,
});
export type OrchestrationThreadDetailSnapshot = typeof OrchestrationThreadDetailSnapshot.Type;

// Large long-running threads cannot safely be serialized as one WebSocket RPC
// frame. These limits are part of the wire contract: the server emits fixed-size
// UTF-8 JSON chunks and the renderer rejects declarations that could allocate an
// unbounded assembly buffer. The total ceiling is intentionally much larger than
// the per-frame lane while still placing a finite cap on an authenticated remote
// server's ability to consume renderer memory.
export const THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES = 256 * 1024;
export const THREAD_DETAIL_SNAPSHOT_MAX_BYTES = 256 * 1024 * 1024;
export const THREAD_DETAIL_SNAPSHOT_MAX_CHUNKS = Math.ceil(
  THREAD_DETAIL_SNAPSHOT_MAX_BYTES / THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES,
);
export const THREAD_DETAIL_SNAPSHOT_CHUNK_BASE64_MAX_CHARS =
  Math.ceil(THREAD_DETAIL_SNAPSHOT_CHUNK_RAW_BYTES / 3) * 4;

const ThreadDetailSnapshotSha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

export const OrchestrationThreadDetailSnapshotChunk = Schema.Struct({
  kind: Schema.Literal("snapshot-chunk"),
  snapshotSequence: NonNegativeInt,
  sha256: ThreadDetailSnapshotSha256,
  chunkIndex: NonNegativeInt.check(Schema.isLessThan(THREAD_DETAIL_SNAPSHOT_MAX_CHUNKS)),
  chunkCount: PositiveInt.check(Schema.isLessThanOrEqualTo(THREAD_DETAIL_SNAPSHOT_MAX_CHUNKS)),
  encodedBytes: PositiveInt.check(Schema.isLessThanOrEqualTo(THREAD_DETAIL_SNAPSHOT_MAX_BYTES)),
  data: Schema.String.check(Schema.isMaxLength(THREAD_DETAIL_SNAPSHOT_CHUNK_BASE64_MAX_CHARS)),
});
export type OrchestrationThreadDetailSnapshotChunk =
  typeof OrchestrationThreadDetailSnapshotChunk.Type;

/** Shared bounded live activity tail; older work is read on explicit expansion. */
export const THREAD_DETAIL_ACTIVITY_WINDOW_LIMIT = 500;
export const THREAD_TURN_ACTIVITY_PAGE_MAX_LIMIT = 1_000;

/**
 * Captured projection ordering values, not an ownership or authorization token.
 *
 * A live Claude summary may be upserted under the same activity id at a later
 * ledger sequence. Resolving that mutable id again would move an "earlier"
 * boundary. Keep the caller's received tuple immutable instead, and always
 * apply it inside the independently authenticated exact thread/turn range.
 * These finite fields cannot authorize a provider read or reveal a sibling
 * turn; they only narrow an already admitted local projection query.
 */
export const OrchestrationThreadActivityCursor = Schema.Struct({
  sequence: Schema.NullOr(
    NonNegativeInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
  ),
  createdAt: IsoDateTime.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(128),
    Schema.isPattern(/^[^\p{Cc}\p{Bidi_Control}]+$/u),
  ),
  activityId: EventId.check(
    Schema.isMaxLength(4_096),
    Schema.isPattern(/^[^\p{Cc}\p{Bidi_Control}]+$/u),
  ),
});
export type OrchestrationThreadActivityCursor = typeof OrchestrationThreadActivityCursor.Type;

/** Presentation-only exclusions can narrow an exact earlier-work range. */
export const EarlierWorkLogExcludedActivityIds = Schema.Array(
  OrchestrationThreadActivityCursor.fields.activityId,
).check(Schema.isMaxLength(THREAD_TURN_ACTIVITY_PAGE_MAX_LIMIT));

/** A received operation identity narrows presentation history, never ownership. */
export const WORK_LOG_OPERATION_ID_MAX_LENGTH = 4_096;
export const WorkLogOperationIdentity = Schema.Struct({
  kind: Schema.Literals(["tool", "summary"]),
  id: Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(WORK_LOG_OPERATION_ID_MAX_LENGTH),
    Schema.isPattern(/^[^\p{Cc}\p{Bidi_Control}]+$/u),
  ),
});
export type WorkLogOperationIdentity = typeof WorkLogOperationIdentity.Type;
export const EarlierWorkLogExcludedOperations = Schema.Array(WorkLogOperationIdentity).check(
  Schema.isMaxLength(THREAD_TURN_ACTIVITY_PAGE_MAX_LIMIT),
);

// Lexical SQL comparisons only preserve instant order for one canonical UTC
// spelling. Reject impossible dates too, including leap-day normalization.
const WorkLogTimestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  Schema.makeFilter((value) => {
    const time = Date.parse(value);
    return Number.isFinite(time) && DateTime.formatIso(DateTime.makeUnsafe(time)) === value;
  }),
);

/** A half-open interval within one exact turn. Null leaves that end open. */
export const WorkLogRange = Schema.Struct({
  startAt: Schema.NullOr(WorkLogTimestamp),
  endAt: Schema.NullOr(WorkLogTimestamp),
}).check(
  Schema.makeFilter(({ startAt, endAt }) => startAt === null || endAt === null || startAt < endAt),
);
export type WorkLogRange = typeof WorkLogRange.Type;

export const WORK_LOG_RANGE_MAX_COUNT = 24;
export const WORK_LOG_PREVIEW_LIMIT = 6;
export const WORK_LOG_PREVIEW_LABEL_MAX_LENGTH = 160;
export const WORK_LOG_PREVIEW_DETAIL_MAX_LENGTH = 240;

const workLogPreviewLine = (maximum: number) =>
  Schema.String.check(
    Schema.isMaxLength(maximum),
    Schema.isPattern(/^[^\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+$/u),
  );

export const WorkLogToolName = Schema.String.check(Schema.isPattern(/^[\w.-]{1,160}$/));
export const WorkLogWebAction = Schema.Literals(["search", "openPage", "findInPage", "browse"]);
export type WorkLogWebAction = typeof WorkLogWebAction.Type;

// Collapsed cards carry bounded lines only: a label plus the start of the
// command, path, query or public summary it names. Output, results, payloads
// and private diagnostics never belong on this path.
export const WorkLogPreviewItem = Schema.Struct({
  id: OrchestrationThreadActivityCursor.fields.activityId,
  createdAt: WorkLogTimestamp,
  kind: workLogPreviewLine(128),
  // A public summary's item id lets the reader omit one already shown inline.
  operationId: Schema.optional(WorkLogOperationIdentity.fields.id),
  // Joins a saved tool to its live row, whose receipt id can differ. This is
  // not operationId: saved clients reject that field on anything but summaries.
  toolCallId: Schema.optional(WorkLogOperationIdentity.fields.id),
  // Open text, so a type added later cannot invalidate a whole response.
  itemType: Schema.optional(workLogPreviewLine(64)),
  // Gives a known MCP action the same readable title as its live row.
  toolName: Schema.optional(WorkLogToolName),
  // A native web tool can search, open a page, or find text within it.
  webAction: Schema.optional(WorkLogWebAction),
  failed: Schema.Boolean,
  label: workLogPreviewLine(WORK_LOG_PREVIEW_LABEL_MAX_LENGTH),
  detail: Schema.optional(workLogPreviewLine(WORK_LOG_PREVIEW_DETAIL_MAX_LENGTH)),
}).check(
  Schema.makeFilter((item) => item.operationId === undefined || item.kind === "reasoning.summary"),
  Schema.makeFilter((item) => item.toolCallId === undefined || /^(?:tool|task)\./u.test(item.kind)),
  Schema.makeFilter(
    (item) =>
      item.webAction === undefined ||
      (item.itemType === "web_search" && item.kind.startsWith("tool.")),
  ),
);
export type WorkLogPreviewItem = typeof WorkLogPreviewItem.Type;

const WorkLogRangeLookup = Schema.Struct({ turnId: TurnId, workRange: WorkLogRange });
export const WorkLogRangeSummary = Schema.Struct({
  ...WorkLogRangeLookup.fields,
  totalCount: NonNegativeInt,
  failedCount: NonNegativeInt,
  preview: Schema.Array(WorkLogPreviewItem).check(Schema.isMaxLength(WORK_LOG_PREVIEW_LIMIT)),
}).check(
  Schema.makeFilter(
    ({ totalCount, failedCount, preview }) =>
      failedCount <= totalCount && preview.length <= totalCount,
  ),
);
export type WorkLogRangeSummary = typeof WorkLogRangeSummary.Type;

export const OrchestrationThreadTurnActivityPageInput = Schema.Struct({
  // Range offsets count logical operations backwards from the newest row.
  // They never combine with a sequence cursor or its exclusions.
  workRange: Schema.optional(WorkLogRange),
  threadId: ThreadId,
  turnId: TurnId,
  offset: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(THREAD_TURN_ACTIVITY_PAGE_MAX_LIMIT)).pipe(
    Schema.withDecodingDefault(Effect.succeed(50)),
  ),
  before: Schema.optional(OrchestrationThreadActivityCursor),
  excludeActivityIds: Schema.optional(EarlierWorkLogExcludedActivityIds),
  excludeOperations: Schema.optional(EarlierWorkLogExcludedOperations),
  // The exact current turn's accepted settings already render its start ACK.
  // This only narrows presentation history; it grants no provider authority.
  excludeTurnStartAck: Schema.optional(Schema.Boolean),
  failedOnly: Schema.optional(Schema.Boolean),
}).check(
  Schema.makeFilter(
    (input) =>
      (input.workRange === undefined || input.before === undefined) &&
      (input.before === undefined || input.offset === 0) &&
      (input.excludeActivityIds === undefined || input.before !== undefined) &&
      (input.excludeOperations === undefined || input.before !== undefined) &&
      (input.excludeTurnStartAck === undefined || input.before !== undefined) &&
      (input.failedOnly === undefined || input.workRange !== undefined),
  ),
);
export type OrchestrationThreadTurnActivityPageInput =
  typeof OrchestrationThreadTurnActivityPageInput.Type;

export const OrchestrationThreadTurnActivityPage = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  offset: NonNegativeInt,
  limit: PositiveInt,
  totalCount: NonNegativeInt,
  activities: Schema.Array(OrchestrationThreadActivity),
  workRange: Schema.optional(WorkLogRange),
  failedCount: Schema.optional(NonNegativeInt),
  failedOnly: Schema.optional(Schema.Boolean),
  // Echo the exact consumed bound so a newer renderer can detect a saved
  // server which silently ignored its additive cursor field.
  before: Schema.optional(OrchestrationThreadActivityCursor),
  excludeActivityIds: Schema.optional(EarlierWorkLogExcludedActivityIds),
  excludeOperations: Schema.optional(EarlierWorkLogExcludedOperations),
  excludeTurnStartAck: Schema.optional(Schema.Boolean),
}).check(
  Schema.makeFilter((page) =>
    page.workRange === undefined
      ? page.failedCount === undefined && page.failedOnly === undefined
      : page.before === undefined &&
        page.excludeActivityIds === undefined &&
        page.excludeOperations === undefined &&
        page.excludeTurnStartAck === undefined &&
        page.failedCount !== undefined &&
        page.failedCount <= page.totalCount &&
        page.limit <= THREAD_TURN_ACTIVITY_PAGE_MAX_LIMIT &&
        page.activities.length <= page.limit &&
        (page.failedOnly !== true || page.activities.length <= page.failedCount),
  ),
);
export type OrchestrationThreadTurnActivityPage = typeof OrchestrationThreadTurnActivityPage.Type;

/**
 * Hard wire limits for provider-owned subagent history returned to a renderer.
 *
 * Provider rollouts may contain hours of private reasoning, command output,
 * and tool payloads. The detail RPC canonicalizes that history to public chat
 * text only, and these limits keep both the server response and authenticated
 * remote renderer allocation finite.
 */
export const THREAD_TURN_SUBAGENT_ID_MAX_LENGTH = 512;
export const THREAD_TURN_SUBAGENT_DETAIL_MAX_MESSAGES = 64;
export const THREAD_TURN_SUBAGENT_DETAIL_MAX_ACTIVITIES = 128;
export const THREAD_TURN_SUBAGENT_DETAIL_MAX_MESSAGE_BYTES = 32_768;
export const THREAD_TURN_SUBAGENT_DETAIL_MAX_TOTAL_BYTES = 131_072;
export const THREAD_TURN_SUBAGENT_DETAIL_MAX_ENCODED_BYTES = 1_048_576;
export const THREAD_TURN_SUBAGENT_DETAIL_MESSAGE_KEY_MAX_LENGTH = 64;
export const THREAD_TURN_SUBAGENT_DETAIL_MAX_GAPS = 2;

/**
 * Provider-owned authorization keys are opaque, not display strings. Never
 * trim or otherwise normalize them: two whitespace variants can identify
 * different immutable child/history bindings. Keep both transport boundaries
 * on this same bounded validator, rejecting control and bidi-control text
 * without modifying any admitted ordinary whitespace.
 */
export const ThreadTurnSubagentId = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(THREAD_TURN_SUBAGENT_ID_MAX_LENGTH),
  Schema.isPattern(/^[^\p{Cc}\p{Bidi_Control}]+$/u),
);

export const OrchestrationThreadTurnSubagentDetailInput = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  subagentId: ThreadTurnSubagentId,
  /**
   * Optional provider transcript identity carried by the same durable
   * subagent presentation. It is never authority by itself: the server must
   * prove the exact `(threadId, turnId, subagentId, historyId)` activity tuple
   * before forwarding it to a provider adapter.
   */
  historyId: Schema.optional(ThreadTurnSubagentId),
});
export type OrchestrationThreadTurnSubagentDetailInput =
  typeof OrchestrationThreadTurnSubagentDetailInput.Type;

const ThreadTurnSubagentDetailMessageKey = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_TURN_SUBAGENT_DETAIL_MESSAGE_KEY_MAX_LENGTH),
);

const threadTurnSubagentUtf8ByteLength = (value: string): number =>
  new TextEncoder().encode(value).byteLength;

const ThreadTurnSubagentDetailText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.makeFilter(
    (text) =>
      threadTurnSubagentUtf8ByteLength(text) <= THREAD_TURN_SUBAGENT_DETAIL_MAX_MESSAGE_BYTES,
    {
      expected: `public subagent text with at most ${THREAD_TURN_SUBAGENT_DETAIL_MAX_MESSAGE_BYTES} UTF-8 bytes`,
    },
  ),
);

/**
 * Metadata for a single provider message whose middle was removed.
 *
 * `text` on the containing message is the retained head and `tail` is the
 * retained suffix. Keeping the marker typed (rather than synthesizing a
 * provider-authored Markdown message) prevents malformed code fences and
 * makes the discontinuity unambiguous to every renderer.
 */
export const OrchestrationThreadTurnSubagentDetailContentOmission = Schema.Struct({
  tail: ThreadTurnSubagentDetailText,
  omittedUtf8Bytes: PositiveInt,
});
export type OrchestrationThreadTurnSubagentDetailContentOmission =
  typeof OrchestrationThreadTurnSubagentDetailContentOmission.Type;

// Provider item times are display provenance, never lifecycle authority. Admit
// only a finite canonical UTC timestamp, not arbitrary provider-owned strings.
const ThreadTurnSubagentDetailTimestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  Schema.makeFilter((value) => {
    const time = Date.parse(value);
    return Number.isFinite(time) && DateTime.formatIso(DateTime.makeUnsafe(time)) === value;
  }),
);

export const OrchestrationThreadTurnSubagentDetailMessage = Schema.Struct({
  key: ThreadTurnSubagentDetailMessageKey,
  role: Schema.Literals(["user", "assistant"]),
  // Deliberately use a non-trimming string schema: Markdown indentation and
  // newlines are public assistant content and must survive the wire boundary.
  text: ThreadTurnSubagentDetailText,
  omission: Schema.optional(OrchestrationThreadTurnSubagentDetailContentOmission),
  timestamp: Schema.optional(ThreadTurnSubagentDetailTimestamp),
  phase: Schema.optional(Schema.Literals(["commentary", "final_answer"])),
}).check(
  Schema.makeFilter((message) => message.phase === undefined || message.role === "assistant"),
  Schema.makeFilter(
    (message) =>
      threadTurnSubagentUtf8ByteLength(message.text) +
        (message.omission === undefined
          ? 0
          : threadTurnSubagentUtf8ByteLength(message.omission.tail)) <=
      THREAD_TURN_SUBAGENT_DETAIL_MAX_MESSAGE_BYTES,
    {
      expected: `a public subagent message with at most ${THREAD_TURN_SUBAGENT_DETAIL_MAX_MESSAGE_BYTES} retained UTF-8 bytes`,
    },
  ),
);
export type OrchestrationThreadTurnSubagentDetailMessage =
  typeof OrchestrationThreadTurnSubagentDetailMessage.Type;

/** The one chronological discontinuity between the retained head and tail. */
export const OrchestrationThreadTurnSubagentDetailGap = Schema.Struct({
  // `null` means that all retained messages follow the omitted prefix. In the
  // normal head+tail policy this is a retained message key instead.
  afterMessageKey: Schema.NullOr(ThreadTurnSubagentDetailMessageKey),
  omittedMessages: PositiveInt,
  omittedUtf8Bytes: NonNegativeInt,
});
export type OrchestrationThreadTurnSubagentDetailGap =
  typeof OrchestrationThreadTurnSubagentDetailGap.Type;

/** Fixed operation categories; optional detail is a conservative display summary. */
export const SubagentDetailActivityKind = Schema.Literals([
  "command",
  "file_read",
  "file_edit",
  "agent_message",
  "tool",
]);
export type SubagentDetailActivityKind = typeof SubagentDetailActivityKind.Type;
export const SUBAGENT_ACTIVITY_DETAIL_MAX_BYTES = 512;
export const SubagentActivityDetail = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isPattern(/^[^\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]+$/u),
  Schema.makeFilter(
    (text) =>
      text === text.trim() &&
      threadTurnSubagentUtf8ByteLength(text) <= SUBAGENT_ACTIVITY_DETAIL_MAX_BYTES,
    { expected: "single-line activity detail of at most 512 UTF-8 bytes" },
  ),
);
export const SubagentDetailActivity = Schema.Struct({
  key: Schema.String.check(Schema.isPattern(/^a[0-9a-z]{1,32}$/)),
  kind: SubagentDetailActivityKind,
  detail: Schema.optional(SubagentActivityDetail),
  timestamp: Schema.optional(ThreadTurnSubagentDetailTimestamp),
});
export type SubagentDetailActivity = typeof SubagentDetailActivity.Type;

/**
 * Shared flat body fields for both the public orchestration response and the
 * provider-daemon response. Keeping one field set prevents the two authenticated
 * transports from silently accepting different message or omission shapes.
 */
export const OrchestrationThreadTurnSubagentDetailBodyFields = {
  messages: Schema.Array(OrchestrationThreadTurnSubagentDetailMessage).check(
    Schema.isMaxLength(THREAD_TURN_SUBAGENT_DETAIL_MAX_MESSAGES),
  ),
  gaps: Schema.Array(OrchestrationThreadTurnSubagentDetailGap).check(
    Schema.isMaxLength(THREAD_TURN_SUBAGENT_DETAIL_MAX_GAPS),
  ),
  truncated: Schema.Boolean,
  // Native pagination may stop before its beginning; missing totals are not
  // guessed or represented as an exact counted gap. Older adapters omit this.
  historyIncomplete: Schema.optional(Schema.Boolean),
  activities: Schema.optional(
    Schema.Array(SubagentDetailActivity).check(
      Schema.isMaxLength(THREAD_TURN_SUBAGENT_DETAIL_MAX_ACTIVITIES),
    ),
  ),
  // Separate from public-message omissions: a tool-only worker may have no
  // public prose while still having a bounded, useful operation history.
  activityHistoryIncomplete: Schema.optional(Schema.Boolean),
} as const;

const OrchestrationThreadTurnSubagentDetailBodyStruct = Schema.Struct(
  OrchestrationThreadTurnSubagentDetailBodyFields,
);
export type OrchestrationThreadTurnSubagentDetailBody =
  typeof OrchestrationThreadTurnSubagentDetailBodyStruct.Type;

/**
 * Validate cross-field transcript invariants shared by every detail transport.
 *
 * In particular, a gap may identify an omitted prefix or a middle range, but it
 * may never follow the final retained message. That rule makes "latest" a wire
 * contract instead of a renderer convention: every accepted shortened history
 * still ends with the newest retained provider message.
 */
export function orchestrationThreadTurnSubagentDetailBodyIssues(
  detail: OrchestrationThreadTurnSubagentDetailBody,
): Array<Schema.FilterIssue> {
  const issues: Array<Schema.FilterIssue> = [];
  const activityKeys = new Set<string>();
  for (const [index, activity] of (detail.activities ?? []).entries()) {
    if (
      activity.detail !== undefined &&
      activity.kind !== "command" &&
      activity.kind !== "file_read" &&
      activity.kind !== "file_edit"
    ) {
      issues.push({
        path: ["activities", index, "detail"],
        issue: "only file and command activities may carry display detail",
      });
    }
    if (activityKeys.has(activity.key)) {
      issues.push({ path: ["activities", index, "key"], issue: "activity keys must be unique" });
    }
    activityKeys.add(activity.key);
  }
  const keys = new Set<string>();
  const keyIndexes = new Map<string, number>();
  let retainedBytes = 0;
  for (let index = 0; index < detail.messages.length; index += 1) {
    const message = detail.messages[index];
    if (!message) continue;
    if (keys.has(message.key)) {
      issues.push({ path: ["messages", index, "key"], issue: "message keys must be unique" });
    }
    keys.add(message.key);
    keyIndexes.set(message.key, index);
    retainedBytes += threadTurnSubagentUtf8ByteLength(message.text);
    if (message.omission !== undefined) {
      retainedBytes += threadTurnSubagentUtf8ByteLength(message.omission.tail);
    }
  }
  if (retainedBytes > THREAD_TURN_SUBAGENT_DETAIL_MAX_TOTAL_BYTES) {
    issues.push({
      path: ["messages"],
      issue: `retained public transcript exceeds ${THREAD_TURN_SUBAGENT_DETAIL_MAX_TOTAL_BYTES} UTF-8 bytes`,
    });
  }
  const gapAnchors = new Set<string | null>();
  let previousGapAnchorIndex = -2;
  for (let index = 0; index < detail.gaps.length; index += 1) {
    const gap = detail.gaps[index];
    if (!gap) continue;
    if (gapAnchors.has(gap.afterMessageKey)) {
      issues.push({ path: ["gaps", index], issue: "gap anchors must be unique" });
    }
    gapAnchors.add(gap.afterMessageKey);
    const anchorIndex = gap.afterMessageKey === null ? -1 : keyIndexes.get(gap.afterMessageKey);
    if (anchorIndex === undefined) {
      issues.push({
        path: ["gaps", index, "afterMessageKey"],
        issue: "gap anchor must reference a retained public message key",
      });
      continue;
    }
    if (anchorIndex <= previousGapAnchorIndex) {
      issues.push({
        path: ["gaps", index, "afterMessageKey"],
        issue: "gap anchors must follow retained transcript chronology",
      });
    }
    previousGapAnchorIndex = Math.max(previousGapAnchorIndex, anchorIndex);
    if (anchorIndex >= detail.messages.length - 1) {
      issues.push({
        path: ["gaps", index, "afterMessageKey"],
        issue: "a shortened transcript must retain a message after every gap",
      });
    }
  }
  const hasOmission =
    detail.historyIncomplete === true ||
    detail.gaps.length > 0 ||
    detail.messages.some((message) => message.omission !== undefined);
  if (detail.truncated !== hasOmission) {
    issues.push({
      path: ["truncated"],
      issue: "truncated must exactly reflect upstream, message or transcript omissions",
    });
  }
  if (
    threadTurnSubagentUtf8ByteLength(JSON.stringify(detail)) >
    THREAD_TURN_SUBAGENT_DETAIL_MAX_ENCODED_BYTES
  ) {
    issues.push({
      path: [],
      issue: `encoded public subagent detail exceeds ${THREAD_TURN_SUBAGENT_DETAIL_MAX_ENCODED_BYTES} UTF-8 bytes`,
    });
  }
  return issues;
}

export const OrchestrationThreadTurnSubagentDetailBody =
  OrchestrationThreadTurnSubagentDetailBodyStruct.check(
    Schema.makeFilter(orchestrationThreadTurnSubagentDetailBodyIssues),
  );

export const OrchestrationThreadTurnSubagentDetail = Schema.Struct({
  provider: ProviderDriverKind,
  ...OrchestrationThreadTurnSubagentDetailBodyFields,
}).check(Schema.makeFilter(orchestrationThreadTurnSubagentDetailBodyIssues));
export type OrchestrationThreadTurnSubagentDetail =
  typeof OrchestrationThreadTurnSubagentDetail.Type;

export const THREAD_TURN_WORK_LOG_PRESENCE_MAX_TURNS = 256;

/** Private diagnostics are read only after an explicit disclosure action. */
export const OrchestrationThreadActivityDiagnosticInput = Schema.Struct({
  threadId: ThreadId,
  turnId: Schema.NullOr(TurnId),
  activityId: EventId,
});
export type OrchestrationThreadActivityDiagnosticInput =
  typeof OrchestrationThreadActivityDiagnosticInput.Type;
export const OrchestrationThreadActivityDiagnosticResult = Schema.Struct({
  threadId: ThreadId,
  turnId: Schema.NullOr(TurnId),
  activityId: EventId,
  diagnostic: Schema.NullOr(ProviderDiagnosticSnapshot),
});
export type OrchestrationThreadActivityDiagnosticResult =
  typeof OrchestrationThreadActivityDiagnosticResult.Type;

export const OrchestrationThreadTurnWorkLogPresenceInput = Schema.Struct({
  threadId: ThreadId,
  // One turn can span several message boundaries. Preserve request order
  // independently from the original deduplicated turn-level presence list.
  workRanges: Schema.optional(
    Schema.Array(WorkLogRangeLookup).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(WORK_LOG_RANGE_MAX_COUNT),
    ),
  ),
  turnIds: Schema.Array(TurnId).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(THREAD_TURN_WORK_LOG_PRESENCE_MAX_TURNS),
  ),
  before: Schema.optional(OrchestrationThreadActivityCursor),
  excludeActivityIds: Schema.optional(EarlierWorkLogExcludedActivityIds),
  excludeOperations: Schema.optional(EarlierWorkLogExcludedOperations),
  excludeTurnStartAck: Schema.optional(Schema.Boolean),
}).check(
  Schema.makeFilter(
    (input) =>
      (input.workRanges === undefined ||
        (input.before === undefined &&
          input.workRanges.every(({ turnId }) => input.turnIds.includes(turnId)))) &&
      (input.before === undefined || input.turnIds.length === 1) &&
      (input.excludeActivityIds === undefined || input.before !== undefined) &&
      (input.excludeOperations === undefined || input.before !== undefined) &&
      (input.excludeTurnStartAck === undefined || input.before !== undefined),
  ),
);
export type OrchestrationThreadTurnWorkLogPresenceInput =
  typeof OrchestrationThreadTurnWorkLogPresenceInput.Type;

export const OrchestrationThreadTurnWorkLogPresenceResult = Schema.Struct({
  threadId: ThreadId,
  // An older server can silently discard an additive request field. Advertise
  // range support even on ordinary presence probes before switching readers.
  workRangeVersion: Schema.optional(Schema.Literal(1)),
  workSummaries: Schema.optional(
    Schema.Array(WorkLogRangeSummary).check(Schema.isMaxLength(WORK_LOG_RANGE_MAX_COUNT)),
  ),
  turnIdsWithWorkLog: Schema.Array(TurnId).check(
    Schema.isMaxLength(THREAD_TURN_WORK_LOG_PRESENCE_MAX_TURNS),
  ),
});
export type OrchestrationThreadTurnWorkLogPresenceResult =
  typeof OrchestrationThreadTurnWorkLogPresenceResult.Type;

export const ProjectCreateCommand = Schema.Struct({
  type: Schema.Literal("project.create"),
  commandId: CommandId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  additionalWorkspaceRoots: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  createWorkspaceRootIfMissing: Schema.optional(Schema.Boolean),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  createdAt: IsoDateTime,
});

const ProjectMetaUpdateCommand = Schema.Struct({
  type: Schema.Literal("project.meta.update"),
  commandId: CommandId,
  projectId: ProjectId,
  title: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  additionalWorkspaceRoots: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
});

const ProjectDeleteCommand = Schema.Struct({
  type: Schema.Literal("project.delete"),
  commandId: CommandId,
  projectId: ProjectId,
  force: Schema.optional(Schema.Boolean),
});

const ThreadCreateCommand = Schema.Struct({
  astreaContentScope: Schema.optional(Schema.String),
  type: Schema.Literal("thread.create"),
  commandId: CommandId,
  threadId: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  subagentLimits: Schema.optional(SubagentLimits),
  codexContextWindowOverride: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  codexPostTurnPercent: Schema.optional(Schema.NullOr(CodexPostTurnPercent)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  // Initial membership; subsequent thread.metadata.update moves validate the
  // retained containment tree.
  groupId: Schema.optional(ThreadGroupId),
  description: Schema.optional(ThreadDescription),
  // Server-resolved. The client dispatch normalizer always overwrites it, so a
  // renderer can never claim an agent or MCP creation path.
  provenance: Schema.optional(ThreadProvenance),
  createdAt: IsoDateTime,
});

const ThreadDuplicateCommand = Schema.Struct({
  type: Schema.Literal("thread.duplicate"),
  commandId: CommandId,
  sourceThreadId: ThreadId,
  targetThreadId: ThreadId,
  title: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
});

const ThreadForkCommand = Schema.Struct({
  type: Schema.Literal("thread.fork"),
  commandId: CommandId,
  sourceThreadId: ThreadId,
  /** Exact Cafe message; native UUIDs are resolved only by the provider owner. */
  sourceMessageId: Schema.optional(MessageId),
  targetThreadId: ThreadId,
  title: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
});

/** Server-resolved projection boundary, never accepted from the client. */
export const ThreadForkMessageCutoff = Schema.Struct({
  sourceMessageId: MessageId,
  turnId: TurnId,
  retainedTurnCount: PositiveInt,
  includesCompleteTurn: Schema.Boolean,
});
export type ThreadForkMessageCutoff = typeof ThreadForkMessageCutoff.Type;

const ThreadDeleteCommand = Schema.Struct({
  type: Schema.Literal("thread.delete"),
  commandId: CommandId,
  threadId: ThreadId,
});

const ThreadRestoreCommand = Schema.Struct({
  type: Schema.Literal("thread.restore"),
  commandId: CommandId,
  threadId: ThreadId,
});

const ThreadArchiveCommand = Schema.Struct({
  type: Schema.Literal("thread.archive"),
  commandId: CommandId,
  threadId: ThreadId,
  // A cleanup preview authorizes just this completed turn and project, never
  // a later conversation or a subtree attached after the user reviewed it.
  cleanup: Schema.optional(
    Schema.Struct({ projectId: ProjectId, turnId: TurnId, completedAt: IsoDateTime }),
  ),
});

const ThreadUnarchiveCommand = Schema.Struct({
  type: Schema.Literal("thread.unarchive"),
  commandId: CommandId,
  threadId: ThreadId,
});

/** Editable organization only; provenance and runtime ownership are never writable. */
const ThreadMetadataUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.metadata.update"),
  commandId: CommandId,
  threadId: ThreadId,
  // Omitted means unchanged; null returns this chat (with its subtree) to top level.
  groupId: Schema.optional(Schema.NullOr(ThreadGroupId)),
  originClassification: Schema.optional(ThreadOriginClassification),
  // Omitted means unchanged; null clears.
  description: Schema.optional(Schema.NullOr(ThreadDescription)),
});

export const ThreadGroupDeletionPreviewInput = Schema.Struct({ groupId: ThreadGroupId });
export type ThreadGroupDeletionPreviewInput = typeof ThreadGroupDeletionPreviewInput.Type;

/**
 * The same live subtree the server would send to Trash. Include archived
 * members and empty nested groups. Chat IDs are parent-first so a permanent
 * purge can work backwards without detaching a surviving child on failure.
 * Counts describe the review, never permission to stop or erase native work.
 */
export const ThreadGroupDeletionPreview = Schema.Struct({
  groupId: ThreadGroupId,
  ownerThreadId: ThreadId,
  title: ThreadGroupTitle,
  threadIds: Schema.Array(ThreadId),
  groupIds: Schema.Array(ThreadGroupId),
  runningCount: NonNegativeInt,
  archivedCount: NonNegativeInt,
});
export type ThreadGroupDeletionPreview = typeof ThreadGroupDeletionPreview.Type;

const ThreadGroupDeleteCommand = Schema.Struct({
  type: Schema.Literal("thread.group.delete"),
  commandId: CommandId,
  groupId: ThreadGroupId,
  // A reviewed sidebar operation must fail if its scope has changed. Existing
  // management clients still request the current subtree in a single command.
  expectedMembership: Schema.optionalKey(ThreadGroupDeletionPreview),
});

const ThreadGroupRestoreCommand = Schema.Struct({
  type: Schema.Literal("thread.group.restore"),
  commandId: CommandId,
  groupId: ThreadGroupId,
  // Undo belongs to a single deletion, even across a restore and re-delete.
  expectedDeletionId: Schema.optionalKey(CommandId),
});

// A separate command, never an option on Trash, so a legacy server cannot
// reinterpret a final purge. This removes only the empty group record. Each
// member still needs its own guarded permanent deletion first.
const ThreadGroupPurgeCommand = Schema.Struct({
  type: Schema.Literal("thread.group.purge"),
  commandId: CommandId,
  groupId: ThreadGroupId,
  expectedDeletionId: CommandId,
});

// An old backend can ignore unknown fields on a known command. Give reviewed
// operations separate wire methods that require the guard, so a reconnect to
// an older backend can only fail, never silently widen the deletion or Undo.
const ReviewedThreadGroupCommand = Schema.Union([
  Schema.Struct({
    ...ThreadGroupDeleteCommand.fields,
    expectedMembership: ThreadGroupDeletionPreview,
  }),
  Schema.Struct({ ...ThreadGroupRestoreCommand.fields, expectedDeletionId: CommandId }),
]);

const ThreadGroupMetaUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.group.meta.update"),
  commandId: CommandId,
  groupId: ThreadGroupId,
  title: Schema.optional(ThreadGroupTitle),
  description: Schema.optional(Schema.NullOr(ThreadDescription)),
});

/**
 * Group creation is deliberately absent from the client command unions: the
 * product offers no renderer entry point. The management tool dispatches it.
 */
const ThreadGroupCreateCommand = Schema.Struct({
  type: Schema.Literal("thread.group.create"),
  commandId: CommandId,
  groupId: ThreadGroupId,
  ownerThreadId: ThreadId,
  title: ThreadGroupTitle,
  description: Schema.optional(ThreadDescription),
  provenance: ThreadGroupProvenance,
  createdAt: IsoDateTime,
});

const ThreadMetaUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.meta.update"),
  commandId: CommandId,
  threadId: ThreadId,
  // Omitted means unchanged; null explicitly removes the project association.
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  title: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  subagentLimits: Schema.optional(SubagentLimits),
  codexContextWindowOverride: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  codexPostTurnPercent: Schema.optional(Schema.NullOr(CodexPostTurnPercent)),
  branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});

const ThreadRuntimeModeSetCommand = Schema.Struct({
  type: Schema.Literal("thread.runtime-mode.set"),
  commandId: CommandId,
  threadId: ThreadId,
  runtimeMode: RuntimeMode,
  createdAt: IsoDateTime,
});

const ThreadInteractionModeSetCommand = Schema.Struct({
  type: Schema.Literal("thread.interaction-mode.set"),
  commandId: CommandId,
  threadId: ThreadId,
  interactionMode: ProviderInteractionMode,
  createdAt: IsoDateTime,
});

const ThreadTurnStartBootstrapCreateThread = Schema.Struct({
  projectId: Schema.NullOr(ProjectId),
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  subagentLimits: Schema.optional(SubagentLimits),
  codexContextWindowOverride: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  codexPostTurnPercent: Schema.optional(Schema.NullOr(CodexPostTurnPercent)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

const ThreadTurnStartBootstrap = Schema.Struct({
  createThread: Schema.optional(ThreadTurnStartBootstrapCreateThread),
});

export type ThreadTurnStartBootstrap = typeof ThreadTurnStartBootstrap.Type;

/**
 * Server-only compare-and-recover authority. The source sequence names an
 * immutable, server-authored terminal-root observation (owner loss or a
 * transient Codex failure); admission and the provider reactor both check
 * the durable controls after that observation.
 * This field intentionally does not exist on ClientThreadTurnStartCommand.
 */
export const ThreadTurnRuntimeRecovery = Schema.Struct({
  sourceEventSequence: NonNegativeInt,
  turnId: TurnId,
  sessionUpdatedAt: IsoDateTime,
  // A transient failure continues an existing native context, unlike owner
  // loss. Bind its exact account/generation and retain the original chain's
  // delay ramp across definitively accepted, subsequently failed turns.
  // No provider cursor or raw native thread identity crosses this boundary.
  codexTransientFailure: Schema.optional(
    Schema.Struct({
      providerInstanceId: ProviderInstanceId,
      subagentRuntimeId: SubagentRuntimeId,
      chainSourceEventSequence: PositiveInt,
      retryAttempt: NonNegativeInt.check(Schema.isLessThanOrEqualTo(30)),
      // Count accepted Cafe continuation generations independently from the
      // capped delay exponent and native reconnect observations. These optional
      // values are display metadata only and never participate in admission.
      continuationOrdinal: Schema.optional(
        PositiveInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
      ),
      continuationOrdinalLowerBound: Schema.optional(Schema.Literal(true)),
    }),
  ),
});
export type ThreadTurnRuntimeRecovery = typeof ThreadTurnRuntimeRecovery.Type;

/**
 * Durable, server-only authority for one scheduled occurrence. Expected chat
 * settings fence a concurrent user edit separately from the optional model
 * selected for this run. This is deliberately absent from the client command
 * schema: a renderer cannot turn an ordinary submission into unattended work.
 */
export const ScheduledSteerTarget = Schema.Struct({
  provider: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  subagentRuntimeId: SubagentRuntimeId,
  turnId: TurnId,
  runtimeMode: RuntimeMode,
  // Only an explicit model override must match the native settings. An
  // inherited selection means "this turn as it is", never switch accounts.
  modelOverride: Schema.NullOr(ModelSelection),
});
export type ScheduledSteerTarget = typeof ScheduledSteerTarget.Type;

export const ThreadTurnScheduledFollowUp = Schema.Struct({
  steerTarget: Schema.optional(ScheduledSteerTarget),
  scheduleId: TrimmedNonEmptyString,
  runId: TrimmedNonEmptyString,
  revision: PositiveInt,
  expectedModelSelection: ModelSelection,
  expectedRuntimeMode: RuntimeMode,
  expectedInteractionMode: ProviderInteractionMode,
});
export type ThreadTurnScheduledFollowUp = typeof ThreadTurnScheduledFollowUp.Type;

export const ThreadTurnQueuedFollowUp = Schema.Struct({
  itemId: FollowUpQueueItemId,
  revision: PositiveInt,
});
export type ThreadTurnQueuedFollowUp = typeof ThreadTurnQueuedFollowUp.Type;

export const ThreadTurnStartCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.start"),
  axiomCommand: Schema.optional(AxiomCommand),
  axiomWebEnabled: Schema.optional(Schema.Boolean),
  axiomMcpRevision: Schema.optional(AxiomMcpRevision),
  codexReview: RemovedCodexReviewField,
  deliveryPriority: Schema.optional(ProviderDeliveryPriority),
  commandId: CommandId,
  threadId: ThreadId,
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.Array(ChatAttachment).check(
      Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
    ),
  }),
  modelSelection: Schema.optional(ModelSelection),
  // Internal management sends name a destination, never a provider override.
  // Resolve its selection only after the serialized decider has ruled out a
  // steer. This is intentionally absent from ClientThreadTurnStartCommand.
  useThreadModelSelection: Schema.optional(Schema.Literal(true)),
  subagentLimits: Schema.optional(SubagentLimits),
  codexContextWindowOverride: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  codexPostTurnPercent: Schema.optional(Schema.NullOr(CodexPostTurnPercent)),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  bootstrap: Schema.optional(ThreadTurnStartBootstrap),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  runtimeRecovery: Schema.optional(ThreadTurnRuntimeRecovery),
  scheduledFollowUp: Schema.optional(ThreadTurnScheduledFollowUp),
  queuedFollowUp: Schema.optional(ThreadTurnQueuedFollowUp),
  createdAt: IsoDateTime,
});

const ClientThreadTurnStartCommand = Schema.Struct({
  astreaContentScope: Schema.optional(Schema.String),
  type: Schema.Literal("thread.turn.start"),
  axiomCommand: Schema.optional(AxiomCommand),
  axiomWebEnabled: Schema.optional(Schema.Boolean),
  axiomMcpRevision: Schema.optional(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
    ),
  ),
  codexReview: RemovedCodexReviewField,
  deliveryPriority: Schema.optional(ProviderDeliveryPriority),
  commandId: CommandId,
  threadId: ThreadId,
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.Array(UploadChatAttachment).check(
      Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
    ),
  }),
  modelSelection: Schema.optional(ModelSelection),
  subagentLimits: Schema.optional(SubagentLimits),
  codexContextWindowOverride: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  codexPostTurnPercent: Schema.optional(Schema.NullOr(CodexPostTurnPercent)),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  bootstrap: Schema.optional(ThreadTurnStartBootstrap),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  createdAt: IsoDateTime,
});

const ThreadTurnInterruptCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.interrupt"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

const ThreadTurnSteerCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.steer"),
  axiomCommand: Schema.optional(AxiomCommand),
  axiomWebEnabled: Schema.optional(Schema.Boolean),
  axiomMcpRevision: Schema.optional(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
    ),
  ),
  deliveryPriority: Schema.optional(ProviderDeliveryPriority),
  expectedPrioritySession: Schema.optional(ProviderPrioritySessionBinding),
  commandId: CommandId,
  threadId: ThreadId,
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.Array(ChatAttachment).check(
      Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
    ),
  }),
  /**
   * Server-only guard for replaying a steer that was accepted immediately
   * before its original turn became terminal. Browser commands deliberately
   * cannot author this field. Provider reactors must not route a guarded
   * recovery into a different active turn that appeared after reconciliation.
   */
  terminalRecovery: Schema.optional(
    Schema.Struct({
      staleTurnId: TurnId,
      intentSequence: NonNegativeInt,
    }),
  ),
  createdAt: IsoDateTime,
});

const ClientThreadTurnSteerCommand = Schema.Struct({
  astreaContentScope: Schema.optional(Schema.String),
  type: Schema.Literal("thread.turn.steer"),
  axiomCommand: Schema.optional(AxiomCommand),
  axiomWebEnabled: Schema.optional(Schema.Boolean),
  axiomMcpRevision: Schema.optional(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
    ),
  ),
  deliveryPriority: Schema.optional(ProviderDeliveryPriority),
  expectedPrioritySession: Schema.optional(ProviderPrioritySessionBinding),
  commandId: CommandId,
  threadId: ThreadId,
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.Array(UploadChatAttachment).check(
      Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
    ),
  }),
  createdAt: IsoDateTime,
});

const ThreadApprovalRespondCommand = Schema.Struct({
  type: Schema.Literal("thread.approval.respond"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  decision: ProviderApprovalDecision,
  createdAt: IsoDateTime,
});

const ThreadUserInputRespondCommand = Schema.Struct({
  type: Schema.Literal("thread.user-input.respond"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  answers: ProviderUserInputAnswers,
  unanswered: Schema.optional(ProviderUserInputUnanswered),
  createdAt: IsoDateTime,
}).check(Schema.makeFilter(hasDisjointUserInputAnswers));

const ThreadUserInputSnoozeCommand = Schema.Struct({
  type: Schema.Literal("thread.user-input.snooze"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  createdAt: IsoDateTime,
});

const ThreadAsyncQuestionsResolveCommand = Schema.Struct({
  type: Schema.Literal("thread.async-questions.resolve"),
  commandId: CommandId,
  threadId: ThreadId,
  activityId: EventId,
  questionIndexes: Schema.Array(NonNegativeInt).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(16),
  ),
  createdAt: IsoDateTime,
});

/** Management-only operations retain an exact question incarnation and their
 * own notice identity. They are deliberately excluded from the public client
 * command union: provider payloads and ordinary renderer input cannot mint MCP
 * provenance or turn an acknowledgement into a completed native response. */
const ThreadMcpUserInputRespondCommand = Schema.Struct({
  type: Schema.Literal("thread.mcp-user-input.respond"),
  commandId: CommandId,
  threadId: ThreadId,
  // An MCP target copies an existing opaque callback identity. Decoding must
  // not normalize it into a different native owner's request.
  requestId: Schema.toType(ApprovalRequestId),
  expectedRequestCreatedAt: IsoDateTime,
  answers: ProviderUserInputAnswers,
  unanswered: Schema.optional(ProviderUserInputUnanswered),
  noticeMessageId: MessageId,
  action: Schema.Literals(["answered", "skipped", "cleared"]),
  createdAt: IsoDateTime,
}).check(Schema.makeFilter(hasDisjointUserInputAnswers));

const ThreadAsyncQuestionAnswerCommand = Schema.Struct({
  type: Schema.Literal("thread.async-question.answer"),
  commandId: CommandId,
  threadId: ThreadId,
  activityId: EventId,
  questionIndex: NonNegativeInt.check(Schema.isLessThanOrEqualTo(15)),
  answer: Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS),
  ),
  messageId: MessageId,
  noticeMessageId: MessageId,
  createdAt: IsoDateTime,
});

const ThreadMcpAsyncQuestionsResolveCommand = Schema.Struct({
  type: Schema.Literal("thread.mcp-async-questions.resolve"),
  commandId: CommandId,
  threadId: ThreadId,
  activityId: EventId,
  questionIndexes: Schema.Array(NonNegativeInt).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(16),
  ),
  noticeMessageId: MessageId,
  action: Schema.Literals(["skipped", "cleared"]),
  createdAt: IsoDateTime,
});

const ThreadCheckpointRevertCommand = Schema.Struct({
  type: Schema.Literal("thread.checkpoint.revert"),
  commandId: CommandId,
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  createdAt: IsoDateTime,
});

const ThreadSessionStopCommand = Schema.Struct({
  type: Schema.Literal("thread.session.stop"),
  commandId: CommandId,
  threadId: ThreadId,
  createdAt: IsoDateTime,
});

const ThreadGoalSetCommand = Schema.Struct({
  type: Schema.Literal("thread.goal.set"),
  commandId: CommandId,
  ...ProviderThreadGoalSetInput.fields,
  /**
   * Codex TUI replacement semantics are clear-then-create, not an objective
   * edit. The provider reactor executes both RPCs serially when this is true
   * so accounting resets cannot interleave with another goal command.
   */
  replaceExisting: Schema.optional(Schema.Boolean),
  /**
   * Optional optimistic-concurrency guard from the detail snapshot that opened
   * the goal dialog. It protects a slow renderer from overwriting a newer
   * provider-side goal update after reconnect.
   */
  expectedUpdatedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  createdAt: IsoDateTime,
});

const ThreadCompactCommand = Schema.Struct({
  type: Schema.Literal("thread.compact"),
  commandId: CommandId,
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
  createdAt: IsoDateTime,
});

const ThreadGoalClearCommand = Schema.Struct({
  type: Schema.Literal("thread.goal.clear"),
  commandId: CommandId,
  ...ProviderThreadGoalClearInput.fields,
  expectedUpdatedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  createdAt: IsoDateTime,
});

const ThreadFollowUpCommandCommonFields = {
  commandId: CommandId,
  threadId: ThreadId,
  itemId: FollowUpQueueItemId,
  promptText: Schema.String.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  modelSelection: ModelSelection,
  deliveryPriority: Schema.optional(ProviderDeliveryPriority),
  axiomWebEnabled: Schema.optional(Schema.Boolean),
  axiomCommand: Schema.optional(AxiomCommand),
  axiomMcpRevision: Schema.optional(AxiomMcpRevision),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
} as const;

export const ClientThreadFollowUpEnqueueCommand = Schema.Struct({
  astreaContentScope: Schema.optional(Schema.String),
  type: Schema.Literal("thread.follow-up.enqueue"),
  ...ThreadFollowUpCommandCommonFields,
  attachments: Schema.Array(UploadChatAttachment).check(
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
  ),
  blockedCode: Schema.optional(Schema.NullOr(FollowUpQueueBlockedCode)),
  blockedReason: Schema.optional(Schema.NullOr(Schema.String)),
  resumeQueue: Schema.optional(Schema.Boolean),
  pauseQueue: Schema.optional(Schema.Boolean),
  createdAt: IsoDateTime,
});

export const ThreadFollowUpEnqueueCommand = Schema.Struct({
  type: Schema.Literal("thread.follow-up.enqueue"),
  ...ThreadFollowUpCommandCommonFields,
  attachments: Schema.Array(ChatAttachment).check(
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
  ),
  blockedCode: Schema.optional(Schema.NullOr(FollowUpQueueBlockedCode)),
  blockedReason: Schema.optional(Schema.NullOr(Schema.String)),
  resumeQueue: Schema.optional(Schema.Boolean),
  pauseQueue: Schema.optional(Schema.Boolean),
  createdAt: IsoDateTime,
});

export const ClientThreadFollowUpUpdateCommand = Schema.Struct({
  astreaContentScope: Schema.optional(Schema.String),
  type: Schema.Literal("thread.follow-up.update"),
  ...ThreadFollowUpCommandCommonFields,
  expectedRevision: PositiveInt,
  attachments: Schema.Array(UploadOrPersistedChatAttachment).check(
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
  ),
  updatedAt: IsoDateTime,
});

export const ThreadFollowUpUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.follow-up.update"),
  ...ThreadFollowUpCommandCommonFields,
  expectedRevision: PositiveInt,
  attachments: Schema.Array(ChatAttachment).check(
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
  ),
  updatedAt: IsoDateTime,
});

export const ThreadFollowUpRemoveCommand = Schema.Struct({
  type: Schema.Literal("thread.follow-up.remove"),
  commandId: CommandId,
  threadId: ThreadId,
  itemId: FollowUpQueueItemId,
  removedAt: IsoDateTime,
});

export const ThreadFollowUpClearCommand = Schema.Struct({
  type: Schema.Literal("thread.follow-up.clear"),
  commandId: CommandId,
  threadId: ThreadId,
  clearedAt: IsoDateTime,
});

export const ThreadFollowUpSendNowCommand = Schema.Struct({
  type: Schema.Literal("thread.follow-up.send-now"),
  commandId: CommandId,
  threadId: ThreadId,
  itemId: FollowUpQueueItemId,
  expectedRevision: Schema.optional(PositiveInt),
  mode: FollowUpQueueSendMode,
  expectedPrioritySession: Schema.optional(ProviderPrioritySessionBinding),
  createdAt: IsoDateTime,
});

export const ThreadFollowUpResumeCommand = Schema.Struct({
  type: Schema.Literal("thread.follow-up.resume"),
  commandId: CommandId,
  threadId: ThreadId,
  itemId: Schema.optional(FollowUpQueueItemId),
  resumedAt: IsoDateTime,
});

// Only the management server can offer a candidate ID for the launch chat's
// default group. Keep this out of ClientOrchestrationCommand, just like direct
// group creation. Existing events and ordinary chat creates need no migration.
const DispatchableThreadCreateCommand = Schema.Struct({
  ...ThreadCreateCommand.fields,
  defaultGroupId: Schema.optional(ThreadGroupId),
});

const DispatchableClientOrchestrationCommand = Schema.Union([
  ProjectCreateCommand,
  ProjectMetaUpdateCommand,
  ProjectDeleteCommand,
  DispatchableThreadCreateCommand,
  ThreadDuplicateCommand,
  ThreadForkCommand,
  ThreadDeleteCommand,
  ThreadRestoreCommand,
  ThreadArchiveCommand,
  ThreadUnarchiveCommand,
  ThreadMetaUpdateCommand,
  ThreadMetadataUpdateCommand,
  ThreadGroupDeleteCommand,
  ThreadGroupRestoreCommand,
  ThreadGroupPurgeCommand,
  ThreadGroupMetaUpdateCommand,
  ThreadRuntimeModeSetCommand,
  ThreadInteractionModeSetCommand,
  ThreadTurnStartCommand,
  ThreadTurnInterruptCommand,
  ThreadTurnSteerCommand,
  ThreadApprovalRespondCommand,
  ThreadUserInputRespondCommand,
  ThreadUserInputSnoozeCommand,
  ThreadAsyncQuestionsResolveCommand,
  ThreadCheckpointRevertCommand,
  ThreadSessionStopCommand,
  ThreadGoalSetCommand,
  ThreadGoalClearCommand,
  ThreadCompactCommand,
  ThreadFollowUpEnqueueCommand,
  ThreadFollowUpUpdateCommand,
  ThreadFollowUpRemoveCommand,
  ThreadFollowUpClearCommand,
  ThreadFollowUpSendNowCommand,
  ThreadFollowUpResumeCommand,
]);

export const ClientOrchestrationCommand = Schema.Union([
  ProjectCreateCommand,
  ProjectMetaUpdateCommand,
  ProjectDeleteCommand,
  ThreadCreateCommand,
  ThreadDuplicateCommand,
  ThreadForkCommand,
  ThreadDeleteCommand,
  ThreadRestoreCommand,
  ThreadArchiveCommand,
  ThreadUnarchiveCommand,
  ThreadMetaUpdateCommand,
  ThreadMetadataUpdateCommand,
  ThreadGroupDeleteCommand,
  ThreadGroupRestoreCommand,
  ThreadGroupPurgeCommand,
  ThreadGroupMetaUpdateCommand,
  ThreadRuntimeModeSetCommand,
  ThreadInteractionModeSetCommand,
  ClientThreadTurnStartCommand,
  ThreadTurnInterruptCommand,
  ClientThreadTurnSteerCommand,
  ThreadApprovalRespondCommand,
  ThreadUserInputRespondCommand,
  ThreadUserInputSnoozeCommand,
  ThreadAsyncQuestionsResolveCommand,
  ThreadCheckpointRevertCommand,
  ThreadSessionStopCommand,
  ThreadGoalSetCommand,
  ThreadGoalClearCommand,
  ThreadCompactCommand,
  ClientThreadFollowUpEnqueueCommand,
  ClientThreadFollowUpUpdateCommand,
  ThreadFollowUpRemoveCommand,
  ThreadFollowUpClearCommand,
  ThreadFollowUpSendNowCommand,
  ThreadFollowUpResumeCommand,
]).pipe(
  Schema.check(
    Schema.makeFilter((command) =>
      String(command.commandId).startsWith("server:")
        ? {
            path: ["commandId"],
            issue: "The 'server:' command-id namespace is reserved for server-authored commands.",
          }
        : undefined,
    ),
  ),
);
export type ClientOrchestrationCommand = typeof ClientOrchestrationCommand.Type;

export const TerminalTurnRecoveryReason = Schema.Literal("live-provider-continuation");
export type TerminalTurnRecoveryReason = typeof TerminalTurnRecoveryReason.Type;

/** An accepted root which failed before any observed native start. Server-only. */
export const CodexFailedRootAssociation = Schema.Struct({
  turnId: TurnId,
  previousTurnId: TurnId,
  messageId: MessageId,
  intentSequence: PositiveInt,
  requestedAt: IsoDateTime,
  completedAt: IsoDateTime,
});

const ThreadSessionSetCommand = Schema.Struct({
  type: Schema.Literal("thread.session.set"),
  commandId: CommandId,
  threadId: ThreadId,
  session: OrchestrationSession,
  terminalTurnRecovery: Schema.optional(TerminalTurnRecoveryReason),
  // Server-only compare-and-set for asynchronous provider observations. The
  // engine checks this under serialized command admission, never trusting an
  // earlier ingestion shell read to close a subsequently accepted turn. Only
  // lifecycle metadata is carried, not provider content or private identity.
  expectedSessionLifecycle: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        status: OrchestrationSessionStatus,
        activeTurnId: Schema.NullOr(TurnId),
        providerName: Schema.NullOr(TrimmedNonEmptyString),
        providerInstanceId: Schema.NullOr(ProviderInstanceId),
        subagentRuntimeId: Schema.optional(Schema.NullOr(SubagentRuntimeId)),
        updatedAt: IsoDateTime,
      }),
    ),
  ),
  // A failed asynchronous startup must also still own the latest durable user
  // intent. Stop/settings commands can supersede a start without changing the
  // session tuple above. The engine checks this sequence in its serial worker;
  // this server-only admission field is never copied into the persisted event.
  expectedTurnStartIntentSequence: Schema.optional(NonNegativeInt),
  // Server-only admission fence for unscoped diagnostics. Automatic recovery
  // can queue a new input without changing the lifecycle tuple, so its pending
  // row must be checked under the engine's serialized worker as well. This
  // guard is never accepted from clients or copied into persisted events.
  requiresNoPendingTurnStart: Schema.optional(Schema.Literal(true)),
  // Positive native starts have their own turn-admission semantics, but must
  // still not replace a newer native context while their observation is queued.
  expectedSubagentRuntimeId: Schema.optional(Schema.NullOr(SubagentRuntimeId)),
  // Fresh private native proof alone cannot select a saved request. The
  // engine also verifies its exact durable intent, one-use attempt and ACK.
  // This association creates a terminal error directly, never a running turn.
  codexFailedRoot: Schema.optional(CodexFailedRootAssociation),
  // Internal positive ACK adoption. The engine joins this exact saved intent
  // to its consumed attempt and accepted old-to-new owner receipt atomically
  // with controls. It is neither client authority nor persisted event metadata.
  codexRecoveryAccepted: Schema.optional(
    Schema.Struct({
      turnId: TurnId,
      previousTurnId: TurnId,
      messageId: MessageId,
      intentSequence: PositiveInt,
      requestedAt: IsoDateTime,
    }),
  ),
  // Server-only admission proof for a replacement ACK. This is deliberately
  // absent from the persisted event: the engine verifies the durable intent
  // and current projection while serializing this command with user controls.
  codexRootReplacement: Schema.optional(
    Schema.Struct({
      expectedTurnId: TurnId,
      providerInstanceId: ProviderInstanceId,
      messageId: MessageId,
      intentSequence: NonNegativeInt,
    }),
  ),
  // Server-only user-message attribution when promoting a persisted steer to a new turn.
  pendingMessageId: Schema.optional(MessageId),
  createdAt: IsoDateTime,
});

/** Server-only commit produced after a provider-native fork succeeds. */
const ThreadForkCommitCommand = Schema.Struct({
  type: Schema.Literal("thread.fork.commit"),
  commandId: CommandId,
  sourceThreadId: ThreadId,
  // Server-observed sequence, never accepted from the public fork command.
  sourceVersion: NonNegativeInt,
  messageCutoff: Schema.optional(ThreadForkMessageCutoff),
  retainedMessageIds: Schema.optional(Schema.Array(MessageId).check(Schema.isMaxLength(2000))),
  targetThreadId: ThreadId,
  title: TrimmedNonEmptyString,
  session: OrchestrationSession,
  createdAt: IsoDateTime,
});

const ThreadMessageAssistantDeltaCommand = Schema.Struct({
  type: Schema.Literal("thread.message.assistant.delta"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  delta: Schema.String,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

const ThreadMessageAssistantCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.message.assistant.complete"),
  // A detached reply can be written only while its captured runtime still
  // owns the chat. Ordinary turn-bound completions keep their existing path.
  expectedSubagentRuntimeId: Schema.optional(SubagentRuntimeId),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  finalText: Schema.optional(Schema.String),
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

const ThreadMessageAssistantRepairSuffixCommand = Schema.Struct({
  type: Schema.Literal("thread.message.assistant.repair-suffix"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  turnId: TurnId,
  suffix: Schema.String,
  provider: ProviderDriverKind,
  providerInstanceId: Schema.optional(ProviderInstanceId),
  itemId: Schema.optional(RuntimeItemId),
  source: Schema.optional(ProviderMessageRepairSource),
  sourceEventId: Schema.optional(EventId),
  oldLength: NonNegativeInt,
  newLength: NonNegativeInt,
  appendedLength: NonNegativeInt,
  createdAt: IsoDateTime,
});

const ThreadProposedPlanUpsertCommand = Schema.Struct({
  type: Schema.Literal("thread.proposed-plan.upsert"),
  commandId: CommandId,
  threadId: ThreadId,
  proposedPlan: OrchestrationProposedPlan,
  createdAt: IsoDateTime,
});

const ThreadTurnDiffCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.diff.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: TurnId,
  completedAt: IsoDateTime,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  assistantMessageId: Schema.optional(MessageId),
  checkpointTurnCount: NonNegativeInt,
  createdAt: IsoDateTime,
});

const ThreadActivityAppendCommand = Schema.Struct({
  type: Schema.Literal("thread.activity.append"),
  expectedSubagentRuntimeId: Schema.optional(Schema.NullOr(SubagentRuntimeId)),
  commandId: CommandId,
  threadId: ThreadId,
  activity: OrchestrationThreadActivity,
  createdAt: IsoDateTime,
});

const ThreadRevertCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.revert.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  // Server-only completion fence. A provider-native rewind may finish after a
  // newer human control commits; never truncate that newer intent's view.
  expectedControlSequence: Schema.optional(NonNegativeInt),
  createdAt: IsoDateTime,
});

const ThreadGoalSyncCommand = Schema.Struct({
  type: Schema.Literal("thread.goal.sync"),
  commandId: CommandId,
  threadId: ThreadId,
  goal: Schema.NullOr(ProviderThreadGoal),
  createdAt: IsoDateTime,
});

export const ThreadFollowUpDispatchCommand = Schema.Struct({
  type: Schema.Literal("thread.follow-up.dispatch"),
  commandId: CommandId,
  threadId: ThreadId,
  itemId: FollowUpQueueItemId,
  expectedRevision: PositiveInt,
  expectedControlSequence: NonNegativeInt,
  createdAt: IsoDateTime,
});

export const ThreadFollowUpBlockCommand = Schema.Struct({
  type: Schema.Literal("thread.follow-up.block"),
  commandId: CommandId,
  threadId: ThreadId,
  itemId: FollowUpQueueItemId,
  expectedRevision: PositiveInt,
  blockedCode: FollowUpQueueBlockedCode,
  blockedReason: Schema.String,
  updatedAt: IsoDateTime,
});

const InternalOrchestrationCommand = Schema.Union([
  ThreadGroupCreateCommand,
  ThreadMcpUserInputRespondCommand,
  ThreadAsyncQuestionAnswerCommand,
  ThreadMcpAsyncQuestionsResolveCommand,
  ThreadForkCommitCommand,
  ThreadSessionSetCommand,
  ThreadMessageAssistantDeltaCommand,
  ThreadMessageAssistantCompleteCommand,
  ThreadMessageAssistantRepairSuffixCommand,
  ThreadProposedPlanUpsertCommand,
  ThreadTurnDiffCompleteCommand,
  ThreadActivityAppendCommand,
  ThreadRevertCompleteCommand,
  ThreadGoalSyncCommand,
  ThreadFollowUpDispatchCommand,
  ThreadFollowUpBlockCommand,
]);
export type InternalOrchestrationCommand = typeof InternalOrchestrationCommand.Type;

export const OrchestrationCommand = Schema.Union([
  DispatchableClientOrchestrationCommand,
  InternalOrchestrationCommand,
]);
export type OrchestrationCommand = typeof OrchestrationCommand.Type;

export const OrchestrationEventType = Schema.Literals([
  "project.created",
  "project.meta-updated",
  "project.deleted",
  "thread.created",
  "thread.duplicated",
  "thread.forked",
  "thread.deleted",
  "thread.restored",
  "thread.archived",
  "thread.unarchived",
  "thread.meta-updated",
  "thread.metadata-updated",
  "thread.group-created",
  "thread.group-deleted",
  "thread.group-restored",
  "thread.group-purged",
  "thread.group-meta-updated",
  "thread.runtime-mode-set",
  "thread.interaction-mode-set",
  "thread.message-sent",
  "thread.message.assistant-repair-applied",
  "thread.turn-start-requested",
  "thread.turn-interrupt-requested",
  "thread.turn-steer-requested",
  "thread.approval-response-requested",
  "thread.user-input-response-requested",
  "thread.user-input-snooze-requested",
  "thread.checkpoint-revert-requested",
  "thread.reverted",
  "thread.session-stop-requested",
  "thread.session-set",
  "thread.goal-set-requested",
  "thread.goal-clear-requested",
  "thread.compaction-requested",
  "thread.goal-synced",
  "thread.proposed-plan-upserted",
  "thread.turn-diff-completed",
  "thread.activity-appended",
  "thread.follow-up-enqueued",
  "thread.follow-up-updated",
  "thread.follow-up-removed",
  "thread.follow-up-cleared",
  "thread.follow-up-dispatched",
  "thread.follow-up-blocked",
  "thread.follow-up-resumed",
]);
export type OrchestrationEventType = typeof OrchestrationEventType.Type;

export const OrchestrationAggregateKind = Schema.Literals(["project", "thread"]);
export type OrchestrationAggregateKind = typeof OrchestrationAggregateKind.Type;
export const OrchestrationActorKind = Schema.Literals(["client", "server", "provider"]);

export const ProjectCreatedPayload = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  additionalWorkspaceRoots: Schema.optional(AdditionalWorkspaceRoots),
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  scripts: Schema.Array(ProjectScript),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ProjectMetaUpdatedPayload = Schema.Struct({
  projectId: ProjectId,
  title: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  additionalWorkspaceRoots: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
  updatedAt: IsoDateTime,
});

export const ProjectDeletedPayload = Schema.Struct({
  projectId: ProjectId,
  deletedAt: IsoDateTime,
});

export const ThreadCreatedPayload = Schema.Struct({
  threadId: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  subagentLimits: Schema.optional(SubagentLimits),
  codexContextWindowOverride: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  codexPostTurnPercent: Schema.optional(Schema.NullOr(CodexPostTurnPercent)),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  groupId: Schema.optional(ThreadGroupId),
  description: Schema.optional(ThreadDescription),
  provenance: Schema.optional(ThreadProvenance),
  origin: Schema.optional(ThreadOrigin),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadDuplicatedPayload = Schema.Struct({
  sourceThreadId: ThreadId,
  targetThreadId: ThreadId,
  duplicatedAt: IsoDateTime,
});

export const ThreadForkedPayload = Schema.Struct({
  sourceThreadId: ThreadId,
  messageCutoff: Schema.optional(ThreadForkMessageCutoff),
  retainedMessageIds: Schema.optional(Schema.Array(MessageId).check(Schema.isMaxLength(2000))),
  targetThreadId: ThreadId,
  forkedAt: IsoDateTime,
});

export const ThreadDeletedPayload = Schema.Struct({
  threadId: ThreadId,
  // Exact delete operation (command ID). Legacy events omit it and therefore
  // never join a cascade restore.
  deletionId: Schema.optional(CommandId),
  deletedAt: IsoDateTime,
});

export const ThreadRestoredPayload = Schema.Struct({
  threadId: ThreadId,
  // The owning group cannot be restored (its owner is gone): return top level.
  detachFromGroup: Schema.optional(Schema.Boolean),
  updatedAt: IsoDateTime,
});

export const ThreadArchivedPayload = Schema.Struct({
  threadId: ThreadId,
  archiveCascadeId: Schema.optional(CommandId),
  archivedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadUnarchivedPayload = Schema.Struct({
  threadId: ThreadId,
  updatedAt: IsoDateTime,
});

export const ThreadMetaUpdatedPayload = Schema.Struct({
  threadId: ThreadId,
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  title: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  subagentLimits: Schema.optional(SubagentLimits),
  codexContextWindowOverride: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  codexPostTurnPercent: Schema.optional(Schema.NullOr(CodexPostTurnPercent)),
  branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  updatedAt: IsoDateTime,
});

export const ThreadOriginMetadataUpdatedPayload = Schema.Struct({
  threadId: ThreadId,
  groupId: Schema.optional(Schema.NullOr(ThreadGroupId)),
  origin: Schema.optional(ThreadOrigin),
  description: Schema.optional(Schema.NullOr(ThreadDescription)),
  updatedAt: IsoDateTime,
});

export const ThreadGroupCreatedPayload = Schema.Struct({
  groupId: ThreadGroupId,
  ownerThreadId: ThreadId,
  title: ThreadGroupTitle,
  description: Schema.NullOr(ThreadDescription),
  provenance: ThreadGroupProvenance,
  createdAt: IsoDateTime,
});

export const ThreadGroupDeletedPayload = Schema.Struct({
  groupId: ThreadGroupId,
  ownerThreadId: ThreadId,
  deletionId: CommandId,
  deletedAt: IsoDateTime,
});

export const ThreadGroupRestoredPayload = Schema.Struct({
  groupId: ThreadGroupId,
  ownerThreadId: ThreadId,
  updatedAt: IsoDateTime,
});

export const ThreadGroupPurgedPayload = Schema.Struct({
  groupId: ThreadGroupId,
  ownerThreadId: ThreadId,
  deletionId: CommandId,
  purgedAt: IsoDateTime,
});

export const ThreadGroupMetaUpdatedPayload = Schema.Struct({
  groupId: ThreadGroupId,
  ownerThreadId: ThreadId,
  title: Schema.optional(ThreadGroupTitle),
  description: Schema.optional(Schema.NullOr(ThreadDescription)),
  updatedAt: IsoDateTime,
});

export const ThreadRuntimeModeSetPayload = Schema.Struct({
  threadId: ThreadId,
  runtimeMode: RuntimeMode,
  updatedAt: IsoDateTime,
});

export const ThreadInteractionModeSetPayload = Schema.Struct({
  threadId: ThreadId,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  updatedAt: IsoDateTime,
});

export const ThreadMessageSentPayload = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  role: OrchestrationMessageRole,
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  turnId: Schema.NullOr(TurnId),
  streaming: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadMessageAssistantRepairAppliedPayload = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  turnId: TurnId,
  suffix: Schema.String,
  provider: ProviderDriverKind,
  providerInstanceId: Schema.optional(ProviderInstanceId),
  itemId: Schema.optional(RuntimeItemId),
  source: Schema.optional(ProviderMessageRepairSource),
  sourceEventId: Schema.optional(EventId),
  oldLength: NonNegativeInt,
  newLength: NonNegativeInt,
  appendedLength: NonNegativeInt,
  repairedAt: IsoDateTime,
});

export const ThreadTurnStartRequestedPayload = Schema.Struct({
  // The decider also resolves inherited selections for automated sends.
  // Older events and inherited settings cannot authorize stopping an owner.
  explicitModelSelection: Schema.optional(Schema.Literal(true)),
  threadId: ThreadId,
  axiomCommand: Schema.optional(AxiomCommand),
  axiomWebEnabled: Schema.optional(Schema.Boolean),
  axiomMcpRevision: Schema.optional(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
    ),
  ),
  codexReview: Schema.optional(LegacyCodexReviewTarget),
  deliveryPriority: Schema.optional(ProviderDeliveryPriority),
  messageId: MessageId,
  modelSelection: Schema.optional(ModelSelection),
  subagentLimits: Schema.optional(SubagentLimits),
  codexContextWindowOverride: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  codexPostTurnPercent: Schema.optional(Schema.NullOr(CodexPostTurnPercent)),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  runtimeRecovery: Schema.optional(ThreadTurnRuntimeRecovery),
  scheduledFollowUp: Schema.optional(ThreadTurnScheduledFollowUp),
  queuedFollowUp: Schema.optional(ThreadTurnQueuedFollowUp),
  terminalSteerRecovery: Schema.optional(
    Schema.Struct({
      staleTurnId: TurnId,
      intentSequence: NonNegativeInt,
    }),
  ),
  createdAt: IsoDateTime,
});

export const ThreadTurnInterruptRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  turnId: Schema.optional(TurnId),
  preserveFollowUpQueue: Schema.optional(Schema.Boolean),
  createdAt: IsoDateTime,
});

export const ThreadTurnSteerRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  scheduledFollowUp: Schema.optional(ThreadTurnScheduledFollowUp),
  axiomCommand: Schema.optional(AxiomCommand),
  axiomWebEnabled: Schema.optional(Schema.Boolean),
  axiomMcpRevision: Schema.optional(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
    ),
  ),
  deliveryPriority: Schema.optional(ProviderDeliveryPriority),
  // Optional decoding retains old event readability. New explicit-priority
  // intents require this immutable recipient and never infer it during replay.
  expectedPrioritySession: Schema.optional(ProviderPrioritySessionBinding),
  messageId: MessageId,
  /**
   * Immutable turn target captured when the orchestration command is
   * accepted. Older persisted events and the narrow pre-materialization race
   * can have no target; recovery code must treat `null` as unbound and must
   * never substitute a later provider turn.
   */
  expectedTurnId: Schema.NullOr(TurnId).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  terminalSteerRecovery: Schema.optional(
    Schema.Struct({
      staleTurnId: TurnId,
      intentSequence: NonNegativeInt,
    }),
  ),
  createdAt: IsoDateTime,
});

export const ThreadApprovalResponseRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  decision: ProviderApprovalDecision,
  createdAt: IsoDateTime,
});

const ThreadUserInputResponseRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  // The public renderer command retains its existing ingress normalization;
  // persisted canonical/MCP identities must survive later decode unchanged.
  requestId: Schema.toType(ApprovalRequestId),
  answers: ProviderUserInputAnswers,
  unanswered: Schema.optional(ProviderUserInputUnanswered),
  // Only the management-only command writes this intent. A later native
  // resolution must independently join its exact request incarnation before
  // publishing the primary-chat acknowledgement.
  mcpResponse: Schema.optional(
    Schema.Struct({
      requestCreatedAt: IsoDateTime,
      noticeMessageId: MessageId,
      action: Schema.Literals(["answered", "skipped", "cleared"]),
      // Exact canonical wording is captured before the callback is consumed;
      // the successful reactor must never recover it from a later projection.
      // Provider decoding trims fields at initial ingestion. This is a saved
      // canonical snapshot: re-running those transformations here would change
      // opaque IDs or exact wording after validation and before settlement.
      questions: Schema.Array(Schema.toType(UserInputQuestion)).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(64),
      ),
    }),
  ),
  createdAt: IsoDateTime,
}).check(Schema.makeFilter(hasDisjointUserInputAnswers));

const ThreadUserInputSnoozeRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  createdAt: IsoDateTime,
});

export const ThreadCheckpointRevertRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  createdAt: IsoDateTime,
});

export const ThreadRevertedPayload = Schema.Struct({
  threadId: ThreadId,
  turnCount: NonNegativeInt,
});

export const ThreadSessionStopRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  createdAt: IsoDateTime,
});

export const ThreadSessionSetPayload = Schema.Struct({
  threadId: ThreadId,
  session: OrchestrationSession,
  terminalTurnRecovery: Schema.optional(TerminalTurnRecoveryReason),
  codexFailedRoot: Schema.optional(CodexFailedRootAssociation),
  pendingMessageId: Schema.optional(MessageId),
});

export const ThreadGoalSetRequestedPayload = Schema.Struct({
  ...ProviderThreadGoalSetInput.fields,
  replaceExisting: Schema.optional(Schema.Boolean),
  expectedUpdatedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  createdAt: IsoDateTime,
});

export const ThreadCompactionRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
  createdAt: IsoDateTime,
});

export const ThreadGoalClearRequestedPayload = Schema.Struct({
  ...ProviderThreadGoalClearInput.fields,
  expectedUpdatedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  createdAt: IsoDateTime,
});

export const ThreadGoalSyncedPayload = Schema.Struct({
  threadId: ThreadId,
  goal: Schema.NullOr(ProviderThreadGoal),
});

export const ThreadProposedPlanUpsertedPayload = Schema.Struct({
  threadId: ThreadId,
  proposedPlan: OrchestrationProposedPlan,
});

export const ThreadTurnDiffCompletedPayload = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  assistantMessageId: Schema.NullOr(MessageId),
  completedAt: IsoDateTime,
});

export const ThreadActivityAppendedPayload = Schema.Struct({
  threadId: ThreadId,
  activity: OrchestrationThreadActivity,
});

export const ThreadFollowUpEnqueuedPayload = Schema.Struct({
  threadId: ThreadId,
  item: OrchestrationQueuedFollowUp,
  resumeQueue: Schema.optional(Schema.Boolean),
  pauseQueue: Schema.optional(Schema.Boolean),
});

export const ThreadFollowUpUpdatedPayload = Schema.Struct({
  threadId: ThreadId,
  item: OrchestrationQueuedFollowUp,
  prioritize: Schema.optional(Schema.Boolean),
  resumeQueue: Schema.optional(Schema.Boolean),
});

export const ThreadFollowUpRemovedPayload = Schema.Struct({
  threadId: ThreadId,
  itemId: FollowUpQueueItemId,
  removedAt: IsoDateTime,
});

export const ThreadFollowUpClearedPayload = Schema.Struct({
  threadId: ThreadId,
  clearedAt: IsoDateTime,
});

export const ThreadFollowUpDispatchedPayload = Schema.Struct({
  threadId: ThreadId,
  itemId: FollowUpQueueItemId,
  revision: PositiveInt,
  messageId: MessageId,
  dispatchedAt: IsoDateTime,
});

export const ThreadFollowUpBlockedPayload = Schema.Struct({
  threadId: ThreadId,
  itemId: FollowUpQueueItemId,
  revision: PositiveInt,
  blockedCode: FollowUpQueueBlockedCode,
  blockedReason: Schema.String,
  updatedAt: IsoDateTime,
});

export const ThreadFollowUpResumedPayload = Schema.Struct({
  threadId: ThreadId,
  itemId: Schema.optional(FollowUpQueueItemId),
  resumedAt: IsoDateTime,
});

export const OrchestrationEventMetadata = Schema.Struct({
  providerTurnId: Schema.optional(TrimmedNonEmptyString),
  providerItemId: Schema.optional(ProviderItemId),
  adapterKey: Schema.optional(TrimmedNonEmptyString),
  requestId: Schema.optional(ApprovalRequestId),
  ingestedAt: Schema.optional(IsoDateTime),
});
export type OrchestrationEventMetadata = typeof OrchestrationEventMetadata.Type;

const EventBaseFields = {
  sequence: NonNegativeInt,
  eventId: EventId,
  aggregateKind: OrchestrationAggregateKind,
  aggregateId: Schema.Union([ProjectId, ThreadId]),
  occurredAt: IsoDateTime,
  commandId: Schema.NullOr(CommandId),
  causationEventId: Schema.NullOr(EventId),
  correlationId: Schema.NullOr(CommandId),
  metadata: OrchestrationEventMetadata,
} as const;

export const OrchestrationEvent = Schema.Union([
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.created"),
    payload: ProjectCreatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.meta-updated"),
    payload: ProjectMetaUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.deleted"),
    payload: ProjectDeletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.created"),
    payload: ThreadCreatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.duplicated"),
    payload: ThreadDuplicatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.forked"),
    payload: ThreadForkedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.deleted"),
    payload: ThreadDeletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.restored"),
    payload: ThreadRestoredPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.archived"),
    payload: ThreadArchivedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.unarchived"),
    payload: ThreadUnarchivedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.meta-updated"),
    payload: ThreadMetaUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.metadata-updated"),
    payload: ThreadOriginMetadataUpdatedPayload,
  }),
  // Group events are filed on the owner thread's stream so per-thread
  // tombstones and hard-delete purge fence them with no new aggregate kind.
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.group-created"),
    payload: ThreadGroupCreatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.group-deleted"),
    payload: ThreadGroupDeletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.group-restored"),
    payload: ThreadGroupRestoredPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.group-purged"),
    payload: ThreadGroupPurgedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.group-meta-updated"),
    payload: ThreadGroupMetaUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.runtime-mode-set"),
    payload: ThreadRuntimeModeSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.interaction-mode-set"),
    payload: ThreadInteractionModeSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.message-sent"),
    payload: ThreadMessageSentPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.message.assistant-repair-applied"),
    payload: ThreadMessageAssistantRepairAppliedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-start-requested"),
    payload: ThreadTurnStartRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-interrupt-requested"),
    payload: ThreadTurnInterruptRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-steer-requested"),
    payload: ThreadTurnSteerRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.approval-response-requested"),
    payload: ThreadApprovalResponseRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.user-input-response-requested"),
    payload: ThreadUserInputResponseRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.user-input-snooze-requested"),
    payload: ThreadUserInputSnoozeRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.checkpoint-revert-requested"),
    payload: ThreadCheckpointRevertRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.reverted"),
    payload: ThreadRevertedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.session-stop-requested"),
    payload: ThreadSessionStopRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.session-set"),
    payload: ThreadSessionSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.goal-set-requested"),
    payload: ThreadGoalSetRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.compaction-requested"),
    payload: ThreadCompactionRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.goal-clear-requested"),
    payload: ThreadGoalClearRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.goal-synced"),
    payload: ThreadGoalSyncedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.proposed-plan-upserted"),
    payload: ThreadProposedPlanUpsertedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-diff-completed"),
    payload: ThreadTurnDiffCompletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.activity-appended"),
    payload: ThreadActivityAppendedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.follow-up-enqueued"),
    payload: ThreadFollowUpEnqueuedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.follow-up-updated"),
    payload: ThreadFollowUpUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.follow-up-removed"),
    payload: ThreadFollowUpRemovedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.follow-up-cleared"),
    payload: ThreadFollowUpClearedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.follow-up-dispatched"),
    payload: ThreadFollowUpDispatchedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.follow-up-blocked"),
    payload: ThreadFollowUpBlockedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.follow-up-resumed"),
    payload: ThreadFollowUpResumedPayload,
  }),
]);
export type OrchestrationEvent = typeof OrchestrationEvent.Type;

export const OrchestrationThreadStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: OrchestrationThreadDetailSnapshot,
  }),
  OrchestrationThreadDetailSnapshotChunk,
  Schema.Struct({
    kind: Schema.Literal("event"),
    event: OrchestrationEvent,
  }),
]);
export type OrchestrationThreadStreamItem = typeof OrchestrationThreadStreamItem.Type;

export const OrchestrationCommandReceiptStatus = Schema.Literals(["accepted", "rejected"]);
export type OrchestrationCommandReceiptStatus = typeof OrchestrationCommandReceiptStatus.Type;

export const ProviderSessionRuntimeStatus = Schema.Literals([
  "starting",
  "running",
  "stopped",
  "error",
]);
export type ProviderSessionRuntimeStatus = typeof ProviderSessionRuntimeStatus.Type;

export const ProjectionPendingApprovalStatus = Schema.Literals(["pending", "resolved"]);
export type ProjectionPendingApprovalStatus = typeof ProjectionPendingApprovalStatus.Type;

export const ProjectionPendingApprovalDecision = Schema.NullOr(ProviderApprovalDecision);
export type ProjectionPendingApprovalDecision = typeof ProjectionPendingApprovalDecision.Type;

export const DispatchResult = Schema.Struct({
  sequence: NonNegativeInt,
});
export type DispatchResult = typeof DispatchResult.Type;

export const OrchestrationReplayEventsInput = Schema.Struct({
  fromSequenceExclusive: NonNegativeInt,
  includeStandaloneChats: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationReplayEventsInput = typeof OrchestrationReplayEventsInput.Type;

const OrchestrationReplayEventsResult = Schema.Array(OrchestrationEvent);
export type OrchestrationReplayEventsResult = typeof OrchestrationReplayEventsResult.Type;

// Preview is a distinct, read-only method. An older server must never mistake
// a request to preview history for permission to purge a chat.
export const ThreadDeletionPreviewInput = Schema.Struct({
  threadId: ThreadId,
  trashCommandId: Schema.optionalKey(CommandId),
});
export type ThreadDeletionPreviewInput = typeof ThreadDeletionPreviewInput.Type;
const HistoryTicket = Schema.String.check(Schema.isMaxLength(128));
export const ThreadDeletionPreview = Schema.Struct({
  ticket: HistoryTicket,
  enabled: Schema.Boolean,
  unverified: NonNegativeInt,
  providers: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      count: NonNegativeInt,
      remote: Schema.Boolean,
      descendants: Schema.Boolean,
    }),
  ),
});
export type ThreadDeletionPreview = typeof ThreadDeletionPreview.Type;
export const ThreadHistoryOutcome = Schema.Struct({
  removed: NonNegativeInt,
  retained: NonNegativeInt,
  unconfirmed: NonNegativeInt,
  details: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      reason: Schema.Literals([
        "unverified",
        "shared",
        "unavailable",
        "busy",
        "changed",
        "unconfirmed",
      ]),
    }),
  ),
});
export type ThreadHistoryOutcome = typeof ThreadHistoryOutcome.Type;
export const ThreadHardDeleteInput = Schema.Struct({
  threadId: ThreadId,
  // Absence is always local-only, including legacy clients.
  historyTicket: Schema.optionalKey(HistoryTicket),
  // When sent by Trash purges, the server refuses before stopping or deleting
  // if the chat is no longer in Trash with this exact deletion timestamp.
  expectedDeletedAt: Schema.optionalKey(IsoDateTime),
  // A live group purge knows its own Trash command ID. Recheck that exact
  // incarnation even for local-only purges with no provider history ticket.
  expectedDeletionId: Schema.optionalKey(CommandId),
});
export type ThreadHardDeleteInput = typeof ThreadHardDeleteInput.Type;

export const ThreadHardDeleteResult = Schema.Struct({
  deleted: Schema.Boolean,
  skippedReason: Schema.optionalKey(Schema.Literals(["restored"])),
  history: Schema.optionalKey(ThreadHistoryOutcome),
});
export type ThreadHardDeleteResult = typeof ThreadHardDeleteResult.Type;

export const ProviderJournalMessageRepairStatus = Schema.Literals([
  "repaired",
  "unchanged",
  "not-eligible",
  "source-not-found",
  "ambiguous-source",
  "diverged",
  "upstream-unavailable",
  "failed",
]);
export type ProviderJournalMessageRepairStatus = typeof ProviderJournalMessageRepairStatus.Type;

export const ProviderJournalMessageRepairInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
});
export type ProviderJournalMessageRepairInput = typeof ProviderJournalMessageRepairInput.Type;

export const ProviderJournalMessageRepairResult = Schema.Struct({
  status: ProviderJournalMessageRepairStatus,
  threadId: ThreadId,
  messageId: MessageId,
  reason: Schema.optional(Schema.String),
  oldLength: Schema.optional(NonNegativeInt),
  newLength: Schema.optional(NonNegativeInt),
  appendedLength: Schema.optional(NonNegativeInt),
  candidateCount: Schema.optional(NonNegativeInt),
  provider: Schema.optional(ProviderDriverKind),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  itemId: Schema.optional(RuntimeItemId),
  sourceEventId: Schema.optional(EventId),
  source: Schema.optional(ProviderMessageRepairSource),
});
export type ProviderJournalMessageRepairResult = typeof ProviderJournalMessageRepairResult.Type;

export const ProviderThreadAssistantMessagesRepairInput = Schema.Struct({
  threadId: ThreadId,
  sourcePolicy: Schema.optional(ProviderThreadMessageRepairSourcePolicy),
});
export type ProviderThreadAssistantMessagesRepairInput =
  typeof ProviderThreadAssistantMessagesRepairInput.Type;

export const ProviderThreadAssistantMessagesRepairCounts = Schema.Struct({
  totalMessages: NonNegativeInt,
  eligibleMessages: NonNegativeInt,
  localAttempts: NonNegativeInt,
  upstreamAttempts: NonNegativeInt,
  repaired: NonNegativeInt,
  unchanged: NonNegativeInt,
  notEligible: NonNegativeInt,
  sourceNotFound: NonNegativeInt,
  ambiguousSource: NonNegativeInt,
  diverged: NonNegativeInt,
  upstreamUnavailable: NonNegativeInt,
  failed: NonNegativeInt,
});
export type ProviderThreadAssistantMessagesRepairCounts =
  typeof ProviderThreadAssistantMessagesRepairCounts.Type;

export const ProviderThreadAssistantMessagesRepairResult = Schema.Struct({
  threadId: ThreadId,
  sourcePolicy: ProviderThreadMessageRepairSourcePolicy,
  counts: ProviderThreadAssistantMessagesRepairCounts,
  results: Schema.Array(ProviderJournalMessageRepairResult),
});
export type ProviderThreadAssistantMessagesRepairResult =
  typeof ProviderThreadAssistantMessagesRepairResult.Type;

// Explicit wire opt-in lets existing clients keep decoding their project-only
// catalog. New clients advertise support for null associations on each read;
// backend capability admission independently gates creation on older servers.
const OrchestrationCatalogInput = Schema.Struct({
  includeStandaloneChats: Schema.optionalKey(Schema.Boolean),
});

export const OrchestrationRpcSchemas = {
  dispatchCommand: {
    input: ClientOrchestrationCommand,
    output: DispatchResult,
  },
  dispatchReviewedThreadGroupCommand: {
    input: ReviewedThreadGroupCommand,
    output: DispatchResult,
  },
  replayEvents: {
    input: OrchestrationReplayEventsInput,
    output: OrchestrationReplayEventsResult,
  },
  getArchivedShellSnapshot: {
    input: OrchestrationCatalogInput,
    output: OrchestrationShellSnapshot,
  },
  getDeletedShellSnapshot: {
    input: OrchestrationCatalogInput,
    output: OrchestrationShellSnapshot,
  },
  previewThreadGroupDeletion: {
    input: ThreadGroupDeletionPreviewInput,
    output: ThreadGroupDeletionPreview,
  },
  previewThreadDeletion: {
    input: ThreadDeletionPreviewInput,
    output: ThreadDeletionPreview,
  },
  hardDeleteThread: {
    input: ThreadHardDeleteInput,
    output: ThreadHardDeleteResult,
  },
  hardDeleteReviewedThread: {
    input: Schema.Struct({ ...ThreadHardDeleteInput.fields, expectedDeletionId: CommandId }),
    output: ThreadHardDeleteResult,
  },
  // A legacy server may silently strip extra flags from ordinary purge
  // requests and recursively delete working files. Use a dedicated wire
  // method and require clients to send the reviewed group incarnation, or
  // explicitly null for purges without a group incarnation.
  hardDeleteThreadKeepingWorkspace: {
    input: Schema.Struct({
      ...ThreadHardDeleteInput.fields,
      expectedDeletionId: Schema.NullOr(CommandId),
    }),
    output: ThreadHardDeleteResult,
  },
  astreaDraft: {
    input: AstreaDraftInput,
    output: AstreaDraftResult,
  },
  astreaMigration: {
    input: AstreaMigrationInput,
    output: AstreaMigrationResult,
  },
  setFollowUpEditHold: {
    input: FollowUpEditHoldInput,
    output: Schema.Void,
  },
  repairAssistantMessageFromProviderJournal: {
    input: ProviderJournalMessageRepairInput,
    output: ProviderJournalMessageRepairResult,
  },
  repairThreadAssistantMessages: {
    input: ProviderThreadAssistantMessagesRepairInput,
    output: ProviderThreadAssistantMessagesRepairResult,
  },
  getThreadTurnActivityPage: {
    input: OrchestrationThreadTurnActivityPageInput,
    output: OrchestrationThreadTurnActivityPage,
  },
  getThreadActivityDiagnostic: {
    input: OrchestrationThreadActivityDiagnosticInput,
    output: OrchestrationThreadActivityDiagnosticResult,
  },
  getThreadTurnWorkLogPresence: {
    input: OrchestrationThreadTurnWorkLogPresenceInput,
    output: OrchestrationThreadTurnWorkLogPresenceResult,
  },
  getThreadTurnSubagentDetail: {
    input: OrchestrationThreadTurnSubagentDetailInput,
    output: OrchestrationThreadTurnSubagentDetail,
  },
  controlTask: { input: ProviderTaskControlInput, output: ProviderTaskControlResult },
  subscribeThread: {
    input: OrchestrationSubscribeThreadInput,
    output: OrchestrationThreadStreamItem,
  },
  subscribeShell: {
    input: OrchestrationCatalogInput,
    output: OrchestrationShellStreamItem,
  },
} as const;

export class OrchestrationGetSnapshotError extends Schema.TaggedErrorClass<OrchestrationGetSnapshotError>()(
  "OrchestrationGetSnapshotError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationDispatchCommandError extends Schema.TaggedErrorClass<OrchestrationDispatchCommandError>()(
  "OrchestrationDispatchCommandError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationReplayEventsError extends Schema.TaggedErrorClass<OrchestrationReplayEventsError>()(
  "OrchestrationReplayEventsError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
