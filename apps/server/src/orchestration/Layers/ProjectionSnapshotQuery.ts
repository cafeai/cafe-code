import {
  ChatAttachment,
  AdditionalWorkspaceRoots,
  IsoDateTime,
  MAX_CONCURRENT_SUBAGENTS,
  MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN,
  MAX_UNCONFIRMED_NATIVE_AGENTS,
  MessageId,
  NonNegativeInt,
  SubagentRuntimeId,
  OrchestrationCheckpointFile,
  OrchestrationProposedPlanId,
  OrchestrationReadModel,
  OrchestrationMessageOriginatingTurn,
  OrchestrationShellSnapshot,
  OrchestrationThread,
  OrchestrationThreadActivity,
  OrchestrationThreadTurnActivityPageInput,
  OrchestrationThreadTurnSubagentDetailInput,
  OrchestrationThreadTurnWorkLogPresenceInput,
  OrchestrationThreadActivityCursor,
  EarlierWorkLogExcludedActivityIds,
  EarlierWorkLogExcludedOperations,
  type WorkLogOperationIdentity,
  THREAD_DETAIL_ACTIVITY_WINDOW_LIMIT,
  ProviderThreadGoal,
  ProjectScript,
  TurnId,
  type OrchestrationCheckpointSummary,
  type OrchestrationLatestTurn,
  type OrchestrationMessage,
  type OrchestrationProjectShell,
  type OrchestrationProposedPlan,
  type OrchestrationProject,
  type OrchestrationSession,
  type OrchestrationThreadShell,
  type OrchestrationThreadGroupSummary,
  type OrchestrationLiveWork,
  ModelSelection,
  ProjectId,
  ThreadId,
} from "@cafecode/contracts";
import {
  CODEX_ROUTINE_WARNING_FORMATS,
  CODEX_STEER_PROGRESS_MESSAGES,
  CODEX_STEER_PROGRESS_TASK_PREFIXES,
  CODEX_STEER_WAIT_MESSAGE,
  CODEX_TURN_RUNNING_MESSAGE,
  STEER_RECEIPT_ACTIVITY_KINDS,
  STEER_RECEIPT_RETENTION_LIMIT,
  HIDDEN_PROVIDER_WARNING_MESSAGES,
  PUBLIC_REASONING_SUMMARY_PROVIDERS,
} from "@cafecode/shared/providerWorkLog";
import { MAX_PENDING_REQUEST_RETENTION_IDENTITIES } from "@cafecode/shared/pendingRequestRetention";
import {
  readAllThreadGroups,
  readLiveGroupSummaries,
  readThreadOrganization,
  type ThreadOrganizationRecord,
} from "../../persistence/threadOrganization.ts";
import {
  readThreadFollowUpState,
  readThreadFollowUpStates,
  type ThreadFollowUpProjectionState,
} from "../../persistence/threadFollowUpQueue.ts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";
import type * as SqlError from "effect/unstable/sql/SqlError";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { resolveAstreaThread, resolveAstreaActivities } from "../../provider/astreaEvents.ts";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";
import { readThreadForkSourceVersion } from "../threadForkSourceVersion.ts";

import {
  isPersistenceError,
  PersistenceDecodeError,
  toPersistenceDecodeError,
  toPersistenceSqlError,
  type ProjectionRepositoryError,
} from "../../persistence/Errors.ts";
import { ProjectionCheckpoint } from "../../persistence/Services/ProjectionCheckpoints.ts";
import { ProjectionProject } from "../../persistence/Services/ProjectionProjects.ts";
import { ProjectionState } from "../../persistence/Services/ProjectionState.ts";
import { ProjectionThreadActivity } from "../../persistence/Services/ProjectionThreadActivities.ts";
import { makeProviderActivityDiagnosticStore } from "../../persistence/Layers/ProviderActivityDiagnostics.ts";
import { ProjectionThreadMessage } from "../../persistence/Services/ProjectionThreadMessages.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { ProjectionThreadProposedPlan } from "../../persistence/Services/ProjectionThreadProposedPlans.ts";
import { ProjectionThreadSessionSqlRow } from "../../persistence/Services/ProjectionThreadSessions.ts";
import {
  ProjectionThread,
  ProjectionThreadSqlRow,
} from "../../persistence/Services/ProjectionThreads.ts";
import { RepositoryIdentityResolver } from "../../project/Services/RepositoryIdentityResolver.ts";
import { buildCodexSteerClientCorrelationId } from "../../provider/codexSteerCorrelation.ts";
import {
  hydrateAndReadUnsettledCodexSteerIntents,
  pruneSettledAcceptedCodexSteerRecoveryCandidate,
  pruneSettledCodexSteerIntent,
  readAcceptedCodexSteerRecoveryBarriers,
  type PersistedUnsettledCodexSteerIntent,
} from "../codexSteerIntentLedger.ts";
import { enrichLegacyActivityOrder } from "../legacyActivityOrder.ts";
import { makeWorkLogRangeQuery } from "../workLogRangeQuery.ts";
import {
  hydrateSubagentLifecycleForThread,
  hydrateSubagentLifecyclePage,
  type SubagentLifecycleHydrationResult,
} from "../subagentLifecycleRetention.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "./ProjectionPipeline.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionAcceptedCodexSteerCandidate,
  type ProjectionCodexSteerAcceptanceEvidence,
  type ProjectionCodexSteerAcceptanceEvidenceInput,
  type ProjectionCodexSteerIntentRecoveryBarriers,
  type ProjectionLegacyCodexSteerCandidate,
  type ProjectionSnapshotCounts,
  type ProjectionThreadCheckpointContext,
  type ProjectionThreadCheckpointWorkspace,
  type ProjectionSnapshotQueryShape,
  type ProjectionUnsettledCodexSteerIntentEvent,
} from "../Services/ProjectionSnapshotQuery.ts";

const decodeReadModel = Schema.decodeUnknownEffect(OrchestrationReadModel);
const decodeShellSnapshot = Schema.decodeUnknownEffect(OrchestrationShellSnapshot);
const decodeThread = Schema.decodeUnknownEffect(OrchestrationThread);
const decodeQuestionActivity = Schema.decodeUnknownOption(OrchestrationThreadActivity);
const MAX_QUESTION_ACTIVITY_BYTES = 1_048_576;
const ASYNC_QUESTION_ACTIVITY_ID = /^codex-async-questions:[a-f0-9]{64}$/u;

interface BoundedQuestionActivityRow {
  readonly id: string;
  readonly turnId: string | null;
  readonly tone: string;
  readonly kind: string;
  readonly summary: string;
  readonly payloadJson: string | null;
  readonly sequence: number | null;
  readonly createdAt: string;
}

/** The SQL boundary replaces oversized bodies with null before they enter JS.
 * Decode one finite body at a time; malformed records are omission evidence,
 * never error text containing provider-authored question or answer content. */
function decodeBoundedQuestionActivity(row: BoundedQuestionActivityRow) {
  if (!ASYNC_QUESTION_ACTIVITY_ID.test(row.id) || row.payloadJson === null) return Option.none();
  try {
    return decodeQuestionActivity({
      id: row.id,
      turnId: row.turnId,
      tone: row.tone,
      kind: row.kind,
      summary: row.summary,
      payload: JSON.parse(row.payloadJson),
      ...(row.sequence !== null ? { sequence: row.sequence } : {}),
      createdAt: row.createdAt,
    });
  } catch {
    return Option.none();
  }
}
export const THREAD_DETAIL_ACTIVITY_LIMIT = THREAD_DETAIL_ACTIVITY_WINDOW_LIMIT;
export const THREAD_DETAIL_MESSAGE_LIMIT = 2_000;
const ProjectionProjectDbRowSchema = ProjectionProject.mapFields(
  Struct.assign({
    additionalWorkspaceRoots: Schema.fromJsonString(AdditionalWorkspaceRoots),
    defaultModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
    scripts: Schema.fromJsonString(Schema.Array(ProjectScript)),
  }),
);
const ProjectionThreadMessageDbRowSchema = ProjectionThreadMessage.mapFields(
  Struct.assign({
    isStreaming: Schema.Number,
    attachments: Schema.NullOr(Schema.fromJsonString(Schema.Array(ChatAttachment))),
    originatingTurn: Schema.NullOr(Schema.fromJsonString(OrchestrationMessageOriginatingTurn)),
  }),
);
type ProjectionThreadMessageDbRow = Schema.Schema.Type<typeof ProjectionThreadMessageDbRowSchema>;
const ProjectionThreadProposedPlanDbRowSchema = ProjectionThreadProposedPlan;
const ProjectionThreadDbRowSchema = ProjectionThreadSqlRow;
const ProjectionThreadActivityDbRowSchema = ProjectionThreadActivity.mapFields(
  Struct.assign({
    payload: Schema.fromJsonString(Schema.Unknown),
    sequence: Schema.NullOr(NonNegativeInt),
  }),
);
const ProjectionThreadDetailActivityDbRowSchema = Schema.Struct({
  ...ProjectionThreadActivityDbRowSchema.fields,
  /** One metadata-only warning bit shared by every row in a detail result. */
  subagentRetentionTruncated: Schema.Number,
  /** True only when the all-turn normalized lifecycle sidecar is complete. */
  subagentRetentionHydrated: Schema.Number,
  /** Bounded pending interactions omitted from this detail, never retired. */
  pendingRequestRetentionTruncated: Schema.Number,
});
const ProjectionThreadSessionDbRowSchema = ProjectionThreadSessionSqlRow;
const ProjectionThreadGoalDbRowSchema = ProviderThreadGoal;
const ProjectionCheckpointDbRowSchema = ProjectionCheckpoint.mapFields(
  Struct.assign({
    files: Schema.fromJsonString(Schema.Array(OrchestrationCheckpointFile)),
  }),
);
const ProjectionLatestTurnDbRowSchema = Schema.Struct({
  threadId: ProjectionThread.fields.threadId,
  turnId: TurnId,
  state: Schema.String,
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  assistantMessageId: Schema.NullOr(MessageId),
  sourceProposedPlanThreadId: Schema.NullOr(ThreadId),
  sourceProposedPlanId: Schema.NullOr(OrchestrationProposedPlanId),
});
const ProjectionStateDbRowSchema = ProjectionState;
const ProjectionCountsRowSchema = Schema.Struct({
  projectCount: Schema.Number,
  threadCount: Schema.Number,
});
const WorkspaceRootLookupInput = Schema.Struct({
  workspaceRoot: Schema.String,
});
const ProjectIdLookupInput = Schema.Struct({
  projectId: ProjectId,
});
const ThreadIdLookupInput = Schema.Struct({
  threadId: ThreadId,
});
const CodexSteerAcceptanceEvidenceLookupInput = Schema.Struct({
  exactLookup: Schema.Boolean,
  threadId: Schema.NullOr(ThreadId),
  acceptedTurnId: Schema.NullOr(TurnId),
  messageId: Schema.NullOr(MessageId),
  exactEventSequence: Schema.NullOr(NonNegativeInt),
  exactIntentSequence: Schema.NullOr(NonNegativeInt),
  exactActivityId: Schema.NullOr(Schema.String),
  exactClientCorrelationId: Schema.NullOr(Schema.String),
  exactAcceptedAt: Schema.NullOr(IsoDateTime),
});
const CodexSteerAcceptanceEvidenceRowSchema = Schema.Struct({
  threadId: ThreadId,
  acceptedTurnId: TurnId,
  intentSequence: NonNegativeInt,
  clientCorrelationId: Schema.NullOr(Schema.String),
  messageId: MessageId,
  messageTurnId: Schema.NullOr(TurnId),
  messageText: Schema.String,
  messageAttachments: Schema.NullOr(Schema.fromJsonString(Schema.Array(ChatAttachment))),
  acceptedAt: IsoDateTime,
  turnState: Schema.Literals(["running", "completed", "error", "interrupted"]),
  turnCompletedAt: Schema.NullOr(IsoDateTime),
  processingObserved: NonNegativeInt,
  recoveryObserved: NonNegativeInt,
  interruptRequested: NonNegativeInt,
  sessionStopRequested: NonNegativeInt,
});
const ExactCodexSteerAcceptanceLookupInput = Schema.Struct({
  eventSequence: NonNegativeInt,
  intentSequence: NonNegativeInt,
  intentCreatedAt: IsoDateTime,
  threadId: ThreadId,
  activityId: Schema.String,
  acceptedTurnId: TurnId,
  clientCorrelationId: Schema.NullOr(Schema.String),
  messageId: MessageId,
  acceptedAt: IsoDateTime,
});
const ExactCodexSteerAcceptanceRowSchema = Schema.Struct({
  threadId: ThreadId,
  acceptedTurnId: TurnId,
  intentSequence: NonNegativeInt,
  clientCorrelationId: Schema.NullOr(Schema.String),
  messageId: MessageId,
  messageTurnId: Schema.NullOr(TurnId),
  messageText: Schema.String,
  messageAttachments: Schema.NullOr(Schema.fromJsonString(Schema.Array(ChatAttachment))),
  acceptedAt: IsoDateTime,
  turnState: Schema.Literals(["running", "completed", "error", "interrupted"]),
  turnCompletedAt: Schema.NullOr(IsoDateTime),
});
const ExactCodexSteerTerminalEvidenceLookupInput = Schema.Struct({
  eventSequence: NonNegativeInt,
  intentSequence: NonNegativeInt,
  intentCreatedAt: IsoDateTime,
  threadId: ThreadId,
  acceptedTurnId: TurnId,
  clientCorrelationId: Schema.NullOr(Schema.String),
  messageId: MessageId,
  acceptedAt: IsoDateTime,
});
const ExactCodexSteerProcessingEvidenceRowSchema = Schema.Struct({
  processingObserved: NonNegativeInt,
});
const ExactCodexSteerRecoveryEvidenceRowSchema = Schema.Struct({
  recoveryObserved: NonNegativeInt,
});
const ExactCodexSteerControlEvidenceRowSchema = Schema.Struct({
  historyComplete: NonNegativeInt,
  interruptRequested: NonNegativeInt,
  sessionStopRequested: NonNegativeInt,
});
type ExactCodexSteerAcceptanceRow = Schema.Schema.Type<typeof ExactCodexSteerAcceptanceRowSchema>;
interface ExactCodexSteerEvidenceFlags {
  readonly processingObserved: boolean;
  readonly recoveryObserved: boolean;
  readonly interruptRequested: boolean;
  readonly sessionStopRequested: boolean;
}

const exactCodexSteerAcceptanceRowToEvidence = (
  row: ExactCodexSteerAcceptanceRow,
  flags: ExactCodexSteerEvidenceFlags,
): ProjectionCodexSteerAcceptanceEvidence => ({
  threadId: row.threadId,
  acceptedTurnId: row.acceptedTurnId,
  intentSequence: row.intentSequence,
  clientCorrelationId: row.clientCorrelationId,
  messageId: row.messageId,
  messageTurnId: row.messageTurnId,
  messageText: row.messageText,
  messageAttachments: row.messageAttachments ?? [],
  acceptedAt: row.acceptedAt,
  turnState: row.turnState,
  turnCompletedAt: row.turnCompletedAt,
  ...flags,
});
const CodexSteerIntentRecoveryBarrierLookupInput = Schema.Struct({
  sequence: NonNegativeInt,
  threadId: ThreadId,
  messageId: MessageId,
  expectedTurnId: Schema.NullOr(TurnId),
});
const CodexSteerIntentRecoveryBarrierRowSchema = Schema.Struct({
  intentVerified: NonNegativeInt,
  newerTurnRequested: NonNegativeInt,
  interruptRequested: NonNegativeInt,
  sessionStopRequested: NonNegativeInt,
});
const CodexSteerProcessingEvidenceLookupInput = Schema.Struct({
  candidateSequence: NonNegativeInt,
  candidateCreatedAt: IsoDateTime,
  threadId: ThreadId,
  expectedTurnId: Schema.NullOr(TurnId),
  messageId: MessageId,
  clientCorrelationId: Schema.String,
  taskId: Schema.String,
});
const CodexSteerProcessingEvidenceRowSchema = Schema.Struct({
  processingObserved: NonNegativeInt,
});
const CodexSteerAcceptedBarrierCandidateLookupInput = Schema.Struct({
  sequence: NonNegativeInt,
  intentSequence: NonNegativeInt,
  intentCreatedAt: IsoDateTime,
  threadId: ThreadId,
  activityId: Schema.String,
  acceptedTurnId: TurnId,
  clientCorrelationId: Schema.NullOr(Schema.String),
  messageId: MessageId,
  acceptedAt: IsoDateTime,
});
const CodexSteerAcceptedBarrierCandidateRowSchema = Schema.Struct({
  isCandidate: NonNegativeInt,
  processingObserved: NonNegativeInt,
  recoveryObserved: NonNegativeInt,
});
const ThreadTurnActivityPageLookupInput = OrchestrationThreadTurnActivityPageInput;
const decodeRangePage = Schema.decodeUnknownEffect(ThreadTurnActivityPageLookupInput);
const decodeRangePresence = Schema.decodeUnknownEffect(OrchestrationThreadTurnWorkLogPresenceInput);
const ThreadTurnLookupInput = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  before: Schema.optional(OrchestrationThreadActivityCursor),
  excludeActivityIds: Schema.optional(EarlierWorkLogExcludedActivityIds),
  excludeOperations: Schema.optional(EarlierWorkLogExcludedOperations),
  excludeTurnStartAck: Schema.optional(Schema.Boolean),
});
const ThreadTurnSubagentLookupInput = OrchestrationThreadTurnSubagentDetailInput;
const CountRowSchema = Schema.Struct({
  count: NonNegativeInt,
});
const WorkLogPresenceRowSchema = Schema.Struct({
  hasWorkLog: NonNegativeInt,
});
const SubagentActivityPresenceRowSchema = Schema.Struct({
  hasSubagentActivity: NonNegativeInt,
});
const ProjectionProjectLookupRowSchema = ProjectionProjectDbRowSchema;
const ProjectionThreadIdLookupRowSchema = Schema.Struct({
  threadId: ThreadId,
});
const ProjectionThreadCheckpointContextThreadRowSchema = Schema.Struct({
  threadId: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  workspaceRoot: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  invalidThroughTurnCount: Schema.NullOr(NonNegativeInt),
  associationSequence: Schema.NullOr(NonNegativeInt),
  associationChangedAt: Schema.NullOr(Schema.String),
  retiredTurn: NonNegativeInt,
  eligibleTurn: NonNegativeInt,
});
const REQUIRED_SNAPSHOT_PROJECTORS = [
  ORCHESTRATION_PROJECTOR_NAMES.projects,
  ORCHESTRATION_PROJECTOR_NAMES.threads,
  ORCHESTRATION_PROJECTOR_NAMES.threadMessages,
  ORCHESTRATION_PROJECTOR_NAMES.threadProposedPlans,
  ORCHESTRATION_PROJECTOR_NAMES.threadActivities,
  ORCHESTRATION_PROJECTOR_NAMES.threadSessions,
  ORCHESTRATION_PROJECTOR_NAMES.threadGoals,
  ORCHESTRATION_PROJECTOR_NAMES.checkpoints,
] as const;

/** Engine/detail metadata fields; absent record = top level, unrecorded origin. */
function threadOrganizationFields(record: ThreadOrganizationRecord | undefined) {
  if (!record) return {};
  return {
    ...(record.groupId !== null ? { groupId: record.groupId } : {}),
    ...(record.origin !== null ? { origin: record.origin } : {}),
    ...(record.description !== null ? { description: record.description } : {}),
    ...(record.provenance !== null ? { provenance: record.provenance } : {}),
    ...(record.deletionId !== null ? { deletionId: record.deletionId } : {}),
    ...(record.archiveCascadeId !== null ? { archiveCascadeId: record.archiveCascadeId } : {}),
  };
}

function threadFollowUpFields(state: ThreadFollowUpProjectionState | undefined) {
  if (!state) return {};
  return {
    ...(state.items.length > 0 ? { queuedFollowUps: [...state.items] } : {}),
    ...(state.paused ? { followUpQueuePaused: true } : {}),
  };
}

/** Shell fields stay compact: no description or provenance text. */
function threadShellOrganizationFields(
  record: ThreadOrganizationRecord | undefined,
  ownedGroups: ReadonlyArray<OrchestrationThreadGroupSummary> | undefined,
) {
  return {
    ...(record?.groupId ? { groupId: record.groupId } : {}),
    ...(record?.origin ? { origin: record.origin } : {}),
    ...(ownedGroups && ownedGroups.length > 0 ? { ownedGroups: [...ownedGroups] } : {}),
  };
}

function maxIso(left: string | null, right: string): string {
  if (left === null) {
    return right;
  }
  return left > right ? left : right;
}

function computeSnapshotSequence(
  stateRows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionStateDbRowSchema>>,
): number {
  if (stateRows.length === 0) {
    return 0;
  }
  const sequenceByProjector = new Map(
    stateRows.map((row) => [row.projector, row.lastAppliedSequence] as const),
  );

  let minSequence = Number.POSITIVE_INFINITY;
  for (const projector of REQUIRED_SNAPSHOT_PROJECTORS) {
    const sequence = sequenceByProjector.get(projector);
    if (sequence === undefined) {
      return 0;
    }
    if (sequence < minSequence) {
      minSequence = sequence;
    }
  }

  return Number.isFinite(minSequence) ? minSequence : 0;
}

function mapLatestTurn(
  row: Schema.Schema.Type<typeof ProjectionLatestTurnDbRowSchema>,
): OrchestrationLatestTurn {
  return {
    turnId: row.turnId,
    state:
      row.state === "error"
        ? "error"
        : row.state === "interrupted"
          ? "interrupted"
          : row.state === "completed"
            ? "completed"
            : "running",
    requestedAt: row.requestedAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    assistantMessageId: row.assistantMessageId,
    ...(row.sourceProposedPlanThreadId !== null && row.sourceProposedPlanId !== null
      ? {
          sourceProposedPlan: {
            threadId: row.sourceProposedPlanThreadId,
            planId: row.sourceProposedPlanId,
          },
        }
      : {}),
  };
}

function mapSessionRow(
  row: Schema.Schema.Type<typeof ProjectionThreadSessionDbRowSchema>,
): OrchestrationSession {
  return {
    threadId: row.threadId,
    status: row.status,
    providerName: row.providerName,
    ...(row.providerInstanceId !== null ? { providerInstanceId: row.providerInstanceId } : {}),
    runtimeMode: row.runtimeMode,
    ...(row.subagentRuntimeId !== undefined ? { subagentRuntimeId: row.subagentRuntimeId } : {}),
    ...(row.maxConcurrentSubagents !== undefined
      ? { maxConcurrentSubagents: row.maxConcurrentSubagents }
      : {}),
    ...(row.codexContextWindowOverride !== undefined
      ? { codexContextWindowOverride: row.codexContextWindowOverride }
      : {}),
    ...(row.codexAutoCompactTokenLimit !== undefined
      ? { codexAutoCompactTokenLimit: row.codexAutoCompactTokenLimit }
      : {}),
    activeTurnId: row.activeTurnId,
    lastError: row.lastError,
    updatedAt: row.updatedAt,
  };
}

type SessionLifecycle = Pick<
  OrchestrationSession,
  "status" | "activeTurnId" | "lastError" | "updatedAt"
>;
type LatestTurnLifecycle = Pick<OrchestrationLatestTurn, "turnId" | "state" | "completedAt">;

function reconcileSessionLifecycle(
  session: SessionLifecycle,
  latestTurn: LatestTurnLifecycle | null | undefined,
): SessionLifecycle {
  if (session.activeTurnId === null) {
    return session;
  }

  if (latestTurn?.turnId !== session.activeTurnId) {
    if (session.status !== "running") {
      return {
        ...session,
        activeTurnId: null,
      };
    }
    if (
      latestTurn !== null &&
      latestTurn !== undefined &&
      latestTurn.completedAt !== null &&
      latestTurn.completedAt >= session.updatedAt &&
      (latestTurn.state === "completed" ||
        latestTurn.state === "interrupted" ||
        latestTurn.state === "error")
    ) {
      return {
        ...session,
        status: latestTurn.state === "completed" ? "ready" : latestTurn.state,
        activeTurnId: null,
        lastError: latestTurn.state === "completed" ? null : session.lastError,
        updatedAt: maxIso(session.updatedAt, latestTurn.completedAt),
      };
    }
    return session;
  }

  if (latestTurn.state === "completed" && latestTurn.completedAt !== null) {
    return {
      ...session,
      status: "ready",
      activeTurnId: null,
      lastError: null,
      updatedAt: maxIso(session.updatedAt, latestTurn.completedAt),
    };
  }

  if (latestTurn.state === "interrupted" || latestTurn.state === "error") {
    return {
      ...session,
      status: latestTurn.state,
      activeTurnId: null,
      updatedAt:
        latestTurn.completedAt !== null
          ? maxIso(session.updatedAt, latestTurn.completedAt)
          : session.updatedAt,
    };
  }

  if (latestTurn.state === "running" && session.status !== "running") {
    return {
      ...session,
      status: "running",
    };
  }

  return session;
}

function mapSessionRowForThread(
  row: Schema.Schema.Type<typeof ProjectionThreadSessionDbRowSchema>,
  latestTurn: OrchestrationLatestTurn | null | undefined,
): OrchestrationSession {
  const session = mapSessionRow(row);
  return { ...session, ...reconcileSessionLifecycle(session, latestTurn) };
}

function codexSnapshotAssistantMessageKey(row: ProjectionThreadMessageDbRow): string | undefined {
  const text = row.text.trim();
  if (
    row.role !== "assistant" ||
    row.turnId === null ||
    row.isStreaming !== 0 ||
    text.length === 0 ||
    (row.attachments?.length ?? 0) > 0
  ) {
    return undefined;
  }
  return [row.threadId, row.turnId, text].join("\u0000");
}

function isCodexSnapshotAssistantItemMessageId(messageId: MessageId): boolean {
  return /^assistant:item-\d+$/.test(String(messageId));
}

function dedupeCodexSnapshotAssistantMessages(
  rows: ReadonlyArray<ProjectionThreadMessageDbRow>,
): ReadonlyArray<ProjectionThreadMessageDbRow> {
  const liveAssistantMessageKeys = new Set<string>();
  for (const row of rows) {
    if (isCodexSnapshotAssistantItemMessageId(row.messageId)) {
      continue;
    }
    const key = codexSnapshotAssistantMessageKey(row);
    if (key) {
      liveAssistantMessageKeys.add(key);
    }
  }

  const retainedSnapshotKeys = new Set<string>();
  return rows.filter((row) => {
    const key = codexSnapshotAssistantMessageKey(row);
    if (!key || !isCodexSnapshotAssistantItemMessageId(row.messageId)) {
      return true;
    }
    // Codex delayed snapshot backfill is reconciliation data. When the live
    // stream has already produced the same assistant text for the same turn,
    // keep the live message and suppress the snapshot-only item row so old
    // projections do not show duplicated assistant bubbles.
    if (liveAssistantMessageKeys.has(key) || retainedSnapshotKeys.has(key)) {
      return false;
    }
    retainedSnapshotKeys.add(key);
    return true;
  });
}

function mapProjectShellRow(
  row: Schema.Schema.Type<typeof ProjectionProjectDbRowSchema>,
  repositoryIdentity: OrchestrationProject["repositoryIdentity"],
): OrchestrationProjectShell {
  return {
    id: row.projectId,
    title: row.title,
    workspaceRoot: row.workspaceRoot,
    additionalWorkspaceRoots: row.additionalWorkspaceRoots,
    repositoryIdentity,
    defaultModelSelection: row.defaultModelSelection,
    scripts: row.scripts,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapProposedPlanRow(
  row: Schema.Schema.Type<typeof ProjectionThreadProposedPlanDbRowSchema>,
): OrchestrationProposedPlan {
  return {
    id: row.planId,
    turnId: row.turnId,
    planMarkdown: row.planMarkdown,
    implementedAt: row.implementedAt,
    implementationThreadId: row.implementationThreadId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapActivityRow(
  row: Schema.Schema.Type<typeof ProjectionThreadActivityDbRowSchema>,
): OrchestrationThreadActivity {
  const activity = {
    id: row.activityId,
    tone: row.tone,
    kind: row.kind,
    summary: row.summary,
    payload: row.payload,
    turnId: row.turnId,
    createdAt: row.createdAt,
  };
  if (row.sequence !== null) {
    return Object.assign(activity, { sequence: row.sequence });
  }
  return activity;
}

function toPersistenceSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): ProjectionRepositoryError =>
    Schema.isSchemaError(cause)
      ? toPersistenceDecodeError(decodeOperation)(cause)
      : toPersistenceSqlError(sqlOperation)(cause);
}

const readThreadLastReadAt = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId | null,
): Effect.Effect<ReadonlyMap<ThreadId, IsoDateTime>, SqlError.SqlError> =>
  (threadId === null
    ? sql<{ readonly threadId: string; readonly lastReadAt: string }>`
        SELECT thread_id AS "threadId", last_read_at AS "lastReadAt"
        FROM projection_thread_read_state
      `
    : sql<{ readonly threadId: string; readonly lastReadAt: string }>`
        SELECT thread_id AS "threadId", last_read_at AS "lastReadAt"
        FROM projection_thread_read_state
        WHERE thread_id = ${threadId}
      `
  ).pipe(
    Effect.map((rows) => {
      const map = new Map<ThreadId, IsoDateTime>();
      for (const row of rows) {
        map.set(ThreadId.make(row.threadId), IsoDateTime.make(row.lastReadAt));
      }
      return map;
    }),
  );

const makeProjectionSnapshotQuery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const turns = yield* ProjectionTurnRepository;
  const diagnosticStore = makeProviderActivityDiagnosticStore(sql);
  /**
   * A native child can be re-admitted under a newer root turn. Its immutable
   * per-turn history is deliberately retained, but those earlier heads are
   * not independent live workers. An exact structured start binds the current
   * presentation owner. Late terminal/progress edges from an older turn cannot
   * retire that newer owner. Generic task controls and tool item IDs keep their
   * original turn namespace; this read policy grants no native control.
   *
   * Ingestion qualifies the shared full schema once and materializes one
   * binding per native task slot. Recheck only that exact source witness here;
   * progress refreshes never hydrate historical starts or parse their payloads.
   * All binding owner/watermark metadata remains relevant to stale-copy
   * suppression, so metadata work is proportional to stored native slots.
   * Source payload equality is checked only for active owners and identities
   * already selected by detail's bounded lanes, never every completed slot.
   * An invalidated binding retains its owner/order watermark and suppresses
   * unconfirmed agent heads until qualified evidence renews it. That is unknown
   * presentation, never provider termination or native-control permission.
   */
  const liveWorkBindingCtes = (threadId: typeof ThreadId.Encoded | null, detail = false) => sql`
    current_live_work AS MATERIALIZED (
      -- Only active work needs an independent lookup. On detail reads the
      -- exact session must drive the three-column active range even when most
      -- of a long runtime's tool and task slots have already finished.
      SELECT work.* FROM projection_thread_sessions AS sessions
      ${
        detail
          ? sql`CROSS JOIN projection_live_work AS work INDEXED BY idx_projection_live_work_active`
          : sql`JOIN projection_live_work AS work`
      }
        ON work.thread_id = sessions.thread_id AND work.runtime_id = sessions.subagent_runtime_id
      WHERE sessions.status NOT IN ('stopped', 'error')
        AND work.active = 1
        AND ${threadId === null ? sql`1 = 1` : sql`sessions.thread_id = ${threadId}`}
    ),
    known_native_agent_bindings AS MATERIALIZED (
      -- 0: unconfirmed source/head; 1: exact witness checked; 2: inactive,
      -- unselected owner metadata only. State2 can suppress obsolete copies,
      -- but cannot hydrate a start, count active work or emit an unknown hint.
      SELECT binding.thread_id, binding.runtime_id, binding.work_id,
        binding.turn_id, binding.activity_id,
        -- Reuse the exact head witness qualified below, including a terminal
        -- that no longer repeats the native child descriptor. Only detail
        -- needs this pointer and only source_current=1 can expose it.
        ${detail ? sql`owning_activity.activity_id AS owning_activity_id,` : sql``}
        CASE WHEN binding.valid != 1 OR owning_activity.activity_id IS NULL THEN 0
          WHEN owning_head.active = 1 OR ${
            detail
              ? sql`binding.work_id IN (
            SELECT work_id FROM retained_native_agent_identity_keys
          )`
              : sql`0 = 1`
          } THEN
            CASE WHEN activity.activity_id IS NOT NULL THEN 1 ELSE 0 END
          ELSE 2 END AS source_current
      FROM projection_native_agent_bindings AS binding
      JOIN projection_thread_sessions AS sessions
        ON sessions.thread_id = binding.thread_id
          AND sessions.subagent_runtime_id = binding.runtime_id
          AND sessions.status NOT IN ('stopped', 'error')
      LEFT JOIN projection_live_work AS owning_head
        ON owning_head.thread_id = binding.thread_id AND owning_head.runtime_id = binding.runtime_id
          AND owning_head.turn_id = COALESCE(binding.turn_id, '')
          AND owning_head.lane = 'task' AND owning_head.work_id = binding.work_id
      LEFT JOIN projection_thread_activities AS owning_activity
        ON owning_activity.activity_id = owning_head.activity_id
          AND owning_activity.thread_id = binding.thread_id
          AND owning_activity.turn_id IS binding.turn_id
          AND owning_activity.sequence IS owning_head.sequence
          AND owning_activity.created_at = owning_head.created_at
          AND owning_activity.kind IN ('task.started', 'task.progress', 'task.completed')
      LEFT JOIN projection_thread_activities AS activity
        ON activity.activity_id = CASE WHEN binding.valid = 1
          AND owning_activity.activity_id IS NOT NULL
          AND (owning_head.active = 1 OR ${
            detail
              ? sql`binding.work_id IN (
            SELECT work_id FROM retained_native_agent_identity_keys
          )`
              : sql`0 = 1`
          }) THEN binding.activity_id END
          AND activity.thread_id = binding.thread_id AND activity.turn_id IS binding.turn_id
          AND activity.kind = 'task.started' AND activity.sequence IS binding.activity_sequence
          AND activity.created_at = binding.created_at
          AND activity.payload_json = CASE WHEN activity.activity_id IS NOT NULL THEN binding.payload_json END
      WHERE ${threadId === null ? sql`1 = 1` : sql`sessions.thread_id = ${threadId}`}
    ),
    native_agent_start_anchors AS (
      SELECT * FROM known_native_agent_bindings WHERE source_current = 1
    ),
    current_live_work_heads AS (
      SELECT work.* FROM current_live_work AS work
      LEFT JOIN known_native_agent_bindings AS anchor
        ON anchor.thread_id = work.thread_id AND anchor.runtime_id = work.runtime_id
          AND anchor.work_id = work.work_id AND work.lane = 'task' AND work.is_agent = 1
      WHERE (anchor.activity_id IS NULL OR
        (anchor.source_current = 1 AND COALESCE(anchor.turn_id, '') = work.turn_id))
        AND NOT (
          work.lane = 'tool'
          AND EXISTS (
            -- Look up the exact sibling slot first. Only a Gemini workflow
            -- replaces its detached tool. Other lanes can reuse an ID.
            SELECT 1 FROM projection_live_work AS task_work
            JOIN projection_thread_activities AS task_activity
              ON task_activity.activity_id = task_work.activity_id
                AND task_activity.thread_id = task_work.thread_id
            JOIN projection_thread_activities AS tool_activity
              ON tool_activity.activity_id = work.activity_id
                AND tool_activity.thread_id = work.thread_id
            WHERE task_work.thread_id = work.thread_id
              AND task_work.runtime_id = work.runtime_id
              AND task_work.turn_id = work.turn_id
              AND task_work.lane = 'task'
              AND task_work.active = 1
              AND task_work.is_agent = 0
              AND task_work.work_id = work.work_id
              AND json_extract(task_activity.payload_json, '$.workflow.source') = 'gemini-workflow-record'
              AND json_extract(tool_activity.payload_json, '$.geminiDetachedToolVersion') = 1
          )
        )
    )`;
  const listLiveWorkRows = SqlSchema.findAll({
    Request: Schema.NullOr(ThreadId),
    Result: Schema.Struct({
      threadId: ThreadId,
      runtimeId: SubagentRuntimeId,
      taskCount: NonNegativeInt,
      agentCount: NonNegativeInt,
      unconfirmedAgentIds: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
    execute: (threadId) => sql`
      WITH ${liveWorkBindingCtes(threadId)}
      SELECT sessions.thread_id AS "threadId", sessions.subagent_runtime_id AS "runtimeId",
        SUM(CASE WHEN work.is_agent = 0 AND work.active = 1 THEN 1 ELSE 0 END) AS "taskCount",
        SUM(CASE WHEN work.is_agent = 1 AND work.active = 1 THEN 1 ELSE 0 END) AS "agentCount",
        (
          SELECT json_group_array(work_id) FROM (
            SELECT binding.work_id FROM known_native_agent_bindings AS binding
            WHERE binding.thread_id = sessions.thread_id
              AND binding.runtime_id = sessions.subagent_runtime_id
              AND binding.source_current = 0
            ORDER BY binding.work_id LIMIT ${MAX_UNCONFIRMED_NATIVE_AGENTS + 1}
          )
        ) AS "unconfirmedAgentIds"
      FROM projection_thread_sessions AS sessions
      LEFT JOIN current_live_work_heads AS work
        ON work.thread_id = sessions.thread_id AND work.runtime_id = sessions.subagent_runtime_id
        AND work.active = 1
      WHERE sessions.status NOT IN ('stopped', 'error')
        AND ${threadId === null ? sql`1 = 1` : sql`sessions.thread_id = ${threadId}`}
        AND (EXISTS (SELECT 1 FROM projection_live_work AS observed
          WHERE observed.thread_id = sessions.thread_id AND observed.runtime_id = sessions.subagent_runtime_id)
          OR EXISTS (SELECT 1 FROM known_native_agent_bindings AS binding
            WHERE binding.thread_id = sessions.thread_id
              AND binding.runtime_id = sessions.subagent_runtime_id))
      GROUP BY sessions.thread_id, sessions.subagent_runtime_id`,
  });
  const readLiveWorkSummaries = (threadId: ThreadId | null) =>
    listLiveWorkRows(threadId).pipe(
      Effect.map(
        (rows) =>
          new Map(
            rows.map(
              ({ threadId: id, unconfirmedAgentIds, ...summary }) =>
                [
                  id,
                  {
                    ...summary,
                    // These exact-runtime display hints prevent retained historical
                    // starts from reviving an invalidated owner while another agent is
                    // still live. They grant no provider/control/history authority. Keep
                    // one bounded sentinel so clients can fail closed on hint overflow.
                    ...(unconfirmedAgentIds.length === 0
                      ? {}
                      : {
                          unconfirmedAgentIds: unconfirmedAgentIds.slice(
                            0,
                            MAX_UNCONFIRMED_NATIVE_AGENTS,
                          ),
                          ...(unconfirmedAgentIds.length > MAX_UNCONFIRMED_NATIVE_AGENTS
                            ? { unconfirmedAgentIdsTruncated: true }
                            : {}),
                        }),
                  } satisfies OrchestrationLiveWork,
                ] as const,
            ),
          ),
      ),
      Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.liveWork:query")),
    );
  const repositoryIdentityResolver = yield* RepositoryIdentityResolver;
  const lifecycleHydrationScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const lifecycleHydrationSemaphore = yield* Semaphore.make(2);
  const lifecycleHydrationThreads = new Set<string>();
  const lifecycleHydrationAdmissionLimit = 8;
  /**
   * The historical Work Log count, page, and presence queries must agree on
   * exactly which persisted activities can produce a Work Log row. Keeping
   * this as one trusted, static SQL fragment prevents the three queries from
   * drifting and, importantly, ensures provider subagent lifecycle events do
   * not consume command-log pages after subagents moved to their own roster.
   *
   * Thread and turn identities remain separately bound SQL parameters at each
   * call site. The strings below are application-owned SQL, never provider or
   * user input. `payload.subagent` is a reserved structured-lifecycle marker;
   * fail closed for every non-null JSON value so malformed provider metadata
   * cannot make a subagent row leak back into the ordinary Work Log.
   * Async questions likewise render beside assistant messages, so their
   * presentation metadata must not create empty historical Work Log pages.
   * They retain the normal bounded thread-detail activity hydration window.
   */
  const routineSteerProgressPredicate = sql.or([
    ...CODEX_STEER_PROGRESS_TASK_PREFIXES.map(
      (prefix) => sql`COALESCE(json_extract(payload_json, '$.taskId'), '') GLOB ${`${prefix}*`}`,
    ),
    ...CODEX_STEER_PROGRESS_MESSAGES.map(
      (message) =>
        sql`(json_extract(payload_json, '$.detail') = ${message} OR json_extract(payload_json, '$.description') = ${message})`,
    ),
  ]);
  const routineRuntimeWarningPredicate = sql.or([
    ...[
      CODEX_STEER_WAIT_MESSAGE,
      CODEX_TURN_RUNNING_MESSAGE,
      ...HIDDEN_PROVIDER_WARNING_MESSAGES,
    ].map((message) => sql`json_extract(payload_json, '$.message') = ${message}`),
    ...CODEX_ROUTINE_WARNING_FORMATS.map(
      (format) =>
        sql`COALESCE(json_extract(payload_json, '$.message'), '') GLOB ${`${format.prefix}*${format.suffix}`}`,
    ),
  ]);
  // JS readers use String.trim(); SQLite's default trim removes ASCII space
  // only. Bind the exact ECMAScript WhiteSpace/LineTerminator character set in
  // this application-owned SQL so blank ids/details cannot create empty pages.
  const ecmaTrimCharacters =
    "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
  const summaryDetail = "json_extract(payload_json, '$.detail')";
  // Printable multiline summaries allow LF/CR/tab. Reject other Cc and all
  // bidi controls; NUL needs instr() because SQLite GLOB stops at NUL.
  const unsafeSummaryPattern =
    "('*[' || char(1) || '-' || char(8) || char(11) || char(12) || char(14) || '-' || char(31) || char(127) || '-' || char(159) || char(1564,8206,8207,8234,8235,8236,8237,8238,8294,8295,8296,8297) || ']*')";
  // SQLite length counts Unicode scalars; JS presentation bounds UTF-16 units.
  // The common ASCII/BMP path is constant work. Only an astral-containing near-
  // limit row needs a bounded walk, stopped as soon as 4,097 units are reached.
  // Provenance comes from the same application-owned constant ingestion uses;
  // these are literal code identifiers, never received values.
  const summaryProviders = PUBLIC_REASONING_SUMMARY_PROVIDERS.map(
    (provider) => `'${provider}'`,
  ).join(",");
  const summaryUtf16Bound = `(CASE WHEN length(${summaryDetail}) > 4096 THEN 0 WHEN length(${summaryDetail}) <= 2048 OR ${summaryDetail} NOT GLOB ('*[' || char(65536) || '-' || char(1114111) || ']*') THEN 1 ELSE (WITH RECURSIVE summary_source(detail) AS (SELECT ${summaryDetail}), summary_units(position,total) AS (VALUES(0,0) UNION ALL SELECT position+1,total+CASE WHEN unicode(substr(detail,position+1,1)) > 65535 THEN 2 ELSE 1 END FROM summary_units,summary_source WHERE position < length(detail) AND total <= 4096) SELECT max(total) <= 4096 FROM summary_units) END)`;
  const historicalWorkLogActivityPredicate = sql.and([
    "kind != 'context-window.updated'",
    "kind != 'checkpoint.captured'",
    // These records render in task cards or the subagent roster. Match the
    // ordinary renderer before advertising history, including null/future
    // workflow metadata, which must never fall through to a generic task.
    "(kind NOT GLOB 'task.*' OR json_type(payload_json, '$.workflow') IS NULL)",
    "NOT (kind IN ('task.started', 'task.progress', 'task.completed') AND COALESCE(json_extract(payload_json, '$.visibility'), '') = 'ambient')",
    "COALESCE(json_extract(payload_json, '$.itemType'), '') != 'collab_agent_tool_call'",
    // Guardian approval reviews already have a public live Work Log start.
    // Preserve that exact exception in historical discovery without admitting
    // ordinary starts, ambient work, reserved workflow metadata or collab rows.
    // The shared subagent predicate below remains independently fail-closed.
    "(kind != 'task.started' OR (json_type(payload_json, '$.taskType') = 'text' AND json_extract(payload_json, '$.taskType') = 'approval-review' AND COALESCE(json_extract(payload_json, '$.visibility'), '') != 'ambient' AND json_type(payload_json, '$.workflow') IS NULL AND COALESCE(json_extract(payload_json, '$.itemType'), '') != 'collab_agent_tool_call'))",
    "kind != 'provider.async-questions'",
    // Optional-policy notices render in the primary conversation, including
    // unknown future envelopes which the renderer must never expose as prose.
    "kind != 'provider.subagent-limit.not-applied'",
    "summary != 'Checkpoint captured'",
    "(kind != 'tool.started' OR json_extract(payload_json, '$.itemType') = 'context_compaction' OR (json_extract(payload_json, '$.itemType') = 'command_execution' AND json_extract(payload_json, '$.data.toolName') = 'Bash' AND json_type(payload_json, '$.data.commandInspectionVersion') IN ('integer', 'real') AND json_extract(payload_json, '$.data.commandInspectionVersion') = 1 AND json_extract(payload_json, '$.data.inspectionProvider') = 'claudeAgent'))",
    `(kind != 'reasoning.summary' OR (json_type(payload_json, '$.summaryVersion') IN ('integer', 'real') AND json_extract(payload_json, '$.summaryVersion') = 1 AND json_extract(payload_json, '$.provider') IN (${summaryProviders}) AND json_extract(payload_json, '$.streamKind') = 'reasoning_summary_text' AND json_type(payload_json, '$.itemId') = 'text' AND length(trim(json_extract(payload_json, '$.itemId'), ${ecmaTrimCharacters})) > 0 AND json_type(payload_json, '$.detail') = 'text' AND length(trim(${summaryDetail}, ${ecmaTrimCharacters})) > 0 AND instr(${summaryDetail},char(0)) = 0 AND ${summaryDetail} NOT GLOB ${unsafeSummaryPattern} AND ${summaryUtf16Bound} AND json_type(payload_json, '$.truncated') IN ('true', 'false') AND json_extract(payload_json, '$.status') IN ('inProgress', 'completed', 'failed')))`,
    "NOT (kind IN ('task.started', 'task.progress', 'task.completed') AND json_type(payload_json, '$.subagent') IS NOT NULL)",
    // GLOB is case-sensitive, matching the renderer's exact startsWith check.
    // SQLite LIKE would also hide ordinary lower/mixed-case provider output.
    "NOT (kind IN ('tool.updated', 'tool.completed') AND COALESCE(json_extract(payload_json, '$.detail'), '') GLOB 'ExitPlanMode:*')",
    "NOT (kind = 'provider.turn.steer.failed' AND COALESCE(json_extract(payload_json, '$.retryableFollowUp'), 0) = 1)",
    // The server-authored acceptance receipt is an outcome of one exact steer
    // intent, not a periodic observation. Keep it beside the attempted receipt
    // in presence/count/page queries so historical logs can show the handoff.
    // The repeated native progress/wait observations below stay filtered; none
    // of these presentation choices grants settlement or retry authority.
    sql`NOT (kind = 'task.progress' AND COALESCE(${routineSteerProgressPredicate}, 0))`,
    sql`NOT (kind = 'runtime.warning' AND COALESCE(${routineRuntimeWarningPredicate}, 0))`,
  ]);
  // Diagnostics are bounded and keyed only by Cafe thread/turn identity. Never
  // log provider child ids or presentation text when the safety ceiling trips.
  const reportedSubagentRetentionLimits = new Map<string, true>();
  const fallbackHydrationResult: SubagentLifecycleHydrationResult = {
    complete: false,
    retired: false,
    advanced: false,
  };
  const runForegroundLifecycleHydration = (threadId: ThreadId) =>
    hydrateSubagentLifecyclePage(sql, threadId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("foreground subagent lifecycle hydration failed").pipe(
          Effect.annotateLogs({ reason: error.reason._tag }),
          Effect.as(fallbackHydrationResult),
        ),
      ),
    );
  const scheduleLifecycleHydration = (threadId: ThreadId) =>
    Effect.suspend(() => {
      if (lifecycleHydrationThreads.has(threadId)) return Effect.void;
      // Bound both active and semaphore-queued jobs. When full, do not leave a
      // sticky marker: the next detail request retries admission after another
      // exact-thread worker retires.
      if (lifecycleHydrationThreads.size >= lifecycleHydrationAdmissionLimit) return Effect.void;
      lifecycleHydrationThreads.add(threadId);
      const worker = lifecycleHydrationSemaphore.withPermits(1)(
        hydrateSubagentLifecycleForThread(sql, threadId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("background subagent lifecycle hydration failed").pipe(
              Effect.annotateLogs({ reason: error.reason._tag }),
            ),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              lifecycleHydrationThreads.delete(threadId);
            }),
          ),
        ),
      );
      return worker.pipe(Effect.forkIn(lifecycleHydrationScope), Effect.asVoid);
    });
  const repositoryIdentityResolutionConcurrency = 4;
  const resolveRepositoryIdentitiesForProjects = Effect.fn(
    "ProjectionSnapshotQuery.resolveRepositoryIdentitiesForProjects",
  )(function* (
    projectRows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionProjectDbRowSchema>>,
    options?: {
      readonly includeDeleted?: boolean;
    },
  ) {
    const filteredProjectRows =
      options?.includeDeleted === true
        ? projectRows
        : projectRows.filter((row) => row.deletedAt === null);
    const uniqueWorkspaceRoots = [...new Set(filteredProjectRows.map((row) => row.workspaceRoot))];
    const repositoryIdentityByWorkspaceRoot = new Map(
      yield* Effect.forEach(
        uniqueWorkspaceRoots,
        (workspaceRoot) =>
          repositoryIdentityResolver
            .resolve(workspaceRoot)
            .pipe(Effect.map((identity) => [workspaceRoot, identity] as const)),
        { concurrency: repositoryIdentityResolutionConcurrency },
      ),
    );

    return new Map(
      filteredProjectRows.map((row) => [
        row.projectId,
        repositoryIdentityByWorkspaceRoot.get(row.workspaceRoot) ?? null,
      ]),
    );
  });

  const listProjectRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionProjectDbRowSchema,
    execute: () =>
      sql`
        SELECT
          project_id AS "projectId",
          title,
          workspace_root AS "workspaceRoot",
          additional_workspace_roots_json AS "additionalWorkspaceRoots",
          default_model_selection_json AS "defaultModelSelection",
          scripts_json AS "scripts",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        ORDER BY created_at ASC, project_id ASC
      `,
  });

  const listThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          model_selection_json AS "modelSelection",
          subagent_limits_json AS "subagentLimits",
          codex_context_window_override AS "codexContextWindowOverride",
          codex_context_window_override_known AS "codexContextWindowOverrideKnown",
          codex_post_turn_percent AS "codexPostTurnPercent",
          codex_post_turn_percent_known AS "codexPostTurnPercentKnown",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          deleted_at AS "deletedAt"
        FROM projection_threads
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  const listActiveThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          model_selection_json AS "modelSelection",
          subagent_limits_json AS "subagentLimits",
          codex_context_window_override AS "codexContextWindowOverride",
          codex_context_window_override_known AS "codexContextWindowOverrideKnown",
          codex_post_turn_percent AS "codexPostTurnPercent",
          codex_post_turn_percent_known AS "codexPostTurnPercentKnown",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
        ORDER BY project_id ASC, created_at ASC, thread_id ASC
      `,
  });

  const listArchivedThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          model_selection_json AS "modelSelection",
          subagent_limits_json AS "subagentLimits",
          codex_context_window_override AS "codexContextWindowOverride",
          codex_context_window_override_known AS "codexContextWindowOverrideKnown",
          codex_post_turn_percent AS "codexPostTurnPercent",
          codex_post_turn_percent_known AS "codexPostTurnPercentKnown",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NOT NULL
        ORDER BY project_id ASC, archived_at DESC, thread_id DESC
      `,
  });

  const listDeletedThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          model_selection_json AS "modelSelection",
          subagent_limits_json AS "subagentLimits",
          codex_context_window_override AS "codexContextWindowOverride",
          codex_context_window_override_known AS "codexContextWindowOverrideKnown",
          codex_post_turn_percent AS "codexPostTurnPercent",
          codex_post_turn_percent_known AS "codexPostTurnPercentKnown",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE deleted_at IS NOT NULL
        ORDER BY project_id ASC, deleted_at DESC, thread_id DESC
      `,
  });

  // Reuse the indexed durable input association without rewriting canonical
  // message.turnId or deriving ownership from chronology. A same-ID newer
  // submission cannot borrow an earlier turn's outcome. The requested_at
  // index looks attractive for ORDER BY but walks newer, unrelated turns for
  // each user message. Seek the exact (chat, input) first, then order only
  // matching retries. This applies to both full and windowed snapshots.
  const originatingTurnSql = sql`
    (SELECT json_object('turnId', owner.turn_id, 'state', owner.state)
     FROM projection_turns owner INDEXED BY idx_projection_turns_thread_pending_message
     WHERE messages.role = 'user'
       AND owner.thread_id = messages.thread_id
       AND owner.pending_message_id = messages.message_id
       AND owner.turn_id IS NOT NULL
       AND (messages.turn_id IS NULL OR messages.turn_id = owner.turn_id)
       AND owner.requested_at >= messages.updated_at
       AND owner.state IN ('running', 'interrupted', 'completed', 'error')
     ORDER BY owner.requested_at DESC, owner.turn_id DESC LIMIT 1)
  `;

  const listThreadMessageRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: () =>
      sql`
        SELECT
          message_id AS "messageId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          attachments_json AS "attachments",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          ${originatingTurnSql} AS "originatingTurn"
        FROM projection_thread_messages messages
        ORDER BY thread_id ASC, created_at ASC, message_id ASC
      `,
  });

  const listThreadProposedPlanRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: () =>
      sql`
        SELECT
          plan_id AS "planId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          plan_markdown AS "planMarkdown",
          implemented_at AS "implementedAt",
          implementation_thread_id AS "implementationThreadId",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans
        ORDER BY thread_id ASC, created_at ASC, plan_id ASC
      `,
  });

  const listThreadActivityRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: () =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        ORDER BY
          thread_id ASC,
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  const listThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          status,
          provider_name AS "providerName",
          provider_instance_id AS "providerInstanceId",
          runtime_mode AS "runtimeMode",
          max_concurrent_subagents AS "maxConcurrentSubagents",
          subagent_runtime_id AS "subagentRuntimeId",
          max_concurrent_subagents_known AS "maxConcurrentSubagentsKnown",
          codex_context_window_override AS "codexContextWindowOverride",
          codex_context_window_override_known AS "codexContextWindowOverrideKnown",
          codex_auto_compact_token_limit AS "codexAutoCompactTokenLimit",
          codex_auto_compact_token_limit_known AS "codexAutoCompactTokenLimitKnown",
          active_turn_id AS "activeTurnId",
          last_error AS "lastError",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        ORDER BY thread_id ASC
      `,
  });

  const listThreadGoalRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadGoalDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          objective,
          status,
          token_budget AS "tokenBudget",
          tokens_used AS "tokensUsed",
          time_used_seconds AS "timeUsedSeconds",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_goals
        ORDER BY thread_id ASC
      `,
  });

  const listActiveThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          sessions.thread_id AS "threadId",
          sessions.status,
          sessions.provider_name AS "providerName",
          sessions.provider_instance_id AS "providerInstanceId",
          sessions.runtime_mode AS "runtimeMode",
          sessions.max_concurrent_subagents AS "maxConcurrentSubagents",
          sessions.subagent_runtime_id AS "subagentRuntimeId",
          sessions.max_concurrent_subagents_known AS "maxConcurrentSubagentsKnown",
          sessions.codex_context_window_override AS "codexContextWindowOverride",
          sessions.codex_context_window_override_known AS "codexContextWindowOverrideKnown",
          sessions.codex_auto_compact_token_limit AS "codexAutoCompactTokenLimit",
          sessions.codex_auto_compact_token_limit_known AS "codexAutoCompactTokenLimitKnown",
          sessions.active_turn_id AS "activeTurnId",
          sessions.last_error AS "lastError",
          sessions.updated_at AS "updatedAt"
        FROM projection_thread_sessions sessions
        INNER JOIN projection_threads threads
          ON threads.thread_id = sessions.thread_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
        ORDER BY sessions.thread_id ASC
      `,
  });

  const listArchivedThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          sessions.thread_id AS "threadId",
          sessions.status,
          sessions.provider_name AS "providerName",
          sessions.provider_instance_id AS "providerInstanceId",
          sessions.runtime_mode AS "runtimeMode",
          sessions.max_concurrent_subagents AS "maxConcurrentSubagents",
          sessions.subagent_runtime_id AS "subagentRuntimeId",
          sessions.max_concurrent_subagents_known AS "maxConcurrentSubagentsKnown",
          sessions.codex_context_window_override AS "codexContextWindowOverride",
          sessions.codex_context_window_override_known AS "codexContextWindowOverrideKnown",
          sessions.codex_auto_compact_token_limit AS "codexAutoCompactTokenLimit",
          sessions.codex_auto_compact_token_limit_known AS "codexAutoCompactTokenLimitKnown",
          sessions.active_turn_id AS "activeTurnId",
          sessions.last_error AS "lastError",
          sessions.updated_at AS "updatedAt"
        FROM projection_thread_sessions sessions
        INNER JOIN projection_threads threads
          ON threads.thread_id = sessions.thread_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NOT NULL
        ORDER BY sessions.thread_id ASC
      `,
  });

  const listDeletedThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          sessions.thread_id AS "threadId",
          sessions.status,
          sessions.provider_name AS "providerName",
          sessions.provider_instance_id AS "providerInstanceId",
          sessions.runtime_mode AS "runtimeMode",
          sessions.max_concurrent_subagents AS "maxConcurrentSubagents",
          sessions.subagent_runtime_id AS "subagentRuntimeId",
          sessions.max_concurrent_subagents_known AS "maxConcurrentSubagentsKnown",
          sessions.codex_context_window_override AS "codexContextWindowOverride",
          sessions.codex_context_window_override_known AS "codexContextWindowOverrideKnown",
          sessions.codex_auto_compact_token_limit AS "codexAutoCompactTokenLimit",
          sessions.codex_auto_compact_token_limit_known AS "codexAutoCompactTokenLimitKnown",
          sessions.active_turn_id AS "activeTurnId",
          sessions.last_error AS "lastError",
          sessions.updated_at AS "updatedAt"
        FROM projection_thread_sessions sessions
        INNER JOIN projection_threads threads
          ON threads.thread_id = sessions.thread_id
        WHERE threads.deleted_at IS NOT NULL
        ORDER BY sessions.thread_id ASC
      `,
  });

  const listCheckpointRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionCheckpointDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          assistant_message_id AS "assistantMessageId",
          COALESCE(checkpoint_completed_at, completed_at) AS "completedAt"
        FROM projection_turns
        WHERE checkpoint_turn_count IS NOT NULL
          AND checkpoint_ref IS NOT NULL
          AND checkpoint_status IS NOT NULL
          AND checkpoint_files_json IS NOT NULL
          AND COALESCE(checkpoint_completed_at, completed_at) IS NOT NULL
        ORDER BY thread_id ASC, checkpoint_turn_count ASC
      `,
  });

  const listLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        WHERE threads.latest_turn_id IS NOT NULL
        ORDER BY turns.thread_id ASC
      `,
  });

  const listActiveLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
          AND threads.latest_turn_id IS NOT NULL
        ORDER BY turns.thread_id ASC
      `,
  });

  const listArchivedLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NOT NULL
          AND threads.latest_turn_id IS NOT NULL
        ORDER BY turns.thread_id ASC
      `,
  });

  const listDeletedLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        WHERE threads.deleted_at IS NOT NULL
          AND threads.latest_turn_id IS NOT NULL
        ORDER BY turns.thread_id ASC
      `,
  });

  const listProjectionStateRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionStateDbRowSchema,
    execute: () =>
      sql`
        SELECT
          projector,
          last_applied_sequence AS "lastAppliedSequence",
          updated_at AS "updatedAt"
        FROM projection_state
      `,
  });

  const readProjectionCounts = SqlSchema.findOne({
    Request: Schema.Void,
    Result: ProjectionCountsRowSchema,
    execute: () =>
      sql`
        SELECT
          (SELECT COUNT(*) FROM projection_projects) AS "projectCount",
          (SELECT COUNT(*) FROM projection_threads) AS "threadCount"
      `,
  });

  const getActiveProjectRowByWorkspaceRoot = SqlSchema.findOneOption({
    Request: WorkspaceRootLookupInput,
    Result: ProjectionProjectLookupRowSchema,
    execute: ({ workspaceRoot }) =>
      sql`
        SELECT
          project_id AS "projectId",
          title,
          workspace_root AS "workspaceRoot",
          additional_workspace_roots_json AS "additionalWorkspaceRoots",
          default_model_selection_json AS "defaultModelSelection",
          scripts_json AS "scripts",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        WHERE workspace_root = ${workspaceRoot}
          AND deleted_at IS NULL
        ORDER BY created_at ASC, project_id ASC
        LIMIT 1
      `,
  });

  const getActiveProjectRowById = SqlSchema.findOneOption({
    Request: ProjectIdLookupInput,
    Result: ProjectionProjectLookupRowSchema,
    execute: ({ projectId }) =>
      sql`
        SELECT
          project_id AS "projectId",
          title,
          workspace_root AS "workspaceRoot",
          additional_workspace_roots_json AS "additionalWorkspaceRoots",
          default_model_selection_json AS "defaultModelSelection",
          scripts_json AS "scripts",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        WHERE project_id = ${projectId}
          AND deleted_at IS NULL
        LIMIT 1
      `,
  });

  const getFirstActiveThreadIdByProject = SqlSchema.findOneOption({
    Request: ProjectIdLookupInput,
    Result: ProjectionThreadIdLookupRowSchema,
    execute: ({ projectId }) =>
      sql`
        SELECT
          thread_id AS "threadId"
        FROM projection_threads
        WHERE project_id = ${projectId}
          AND deleted_at IS NULL
          AND archived_at IS NULL
        ORDER BY created_at ASC, thread_id ASC
        LIMIT 1
      `,
  });

  const getThreadCheckpointContextThreadRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ threadId: ThreadId, checkpointTurnId: Schema.optionalKey(TurnId) }),
    Result: ProjectionThreadCheckpointContextThreadRowSchema,
    execute: ({ threadId, checkpointTurnId }) =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          projects.workspace_root AS "workspaceRoot",
          threads.worktree_path AS "worktreePath",
          fence.invalid_through_turn_count AS "invalidThroughTurnCount",
          fence.association_sequence AS "associationSequence",
          fence.changed_at AS "associationChangedAt",
          EXISTS(SELECT 1 FROM thread_checkpoint_retired_turns AS retired
            WHERE retired.thread_id = threads.thread_id AND retired.turn_id = ${checkpointTurnId ?? null}
          ) AS "retiredTurn",
          EXISTS(SELECT 1 FROM projection_turns AS turn
            INNER JOIN thread_checkpoint_request_epochs AS request
              ON request.thread_id = turn.thread_id AND request.message_id = turn.pending_message_id
            WHERE turn.thread_id = threads.thread_id AND turn.turn_id = ${checkpointTurnId ?? null}
              AND request.association_sequence = fence.association_sequence
          ) AS "eligibleTurn"
        FROM projection_threads AS threads
        LEFT JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        LEFT JOIN thread_checkpoint_workspace_fences AS fence
          ON fence.thread_id = threads.thread_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
        LIMIT 1
      `,
  });

  const getThreadRowById = SqlSchema.findOneOption({
    Request: Schema.Struct({
      threadId: ThreadId,
      includeArchived: Schema.Boolean,
    }),
    Result: ProjectionThreadDbRowSchema,
    execute: ({ threadId, includeArchived }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          model_selection_json AS "modelSelection",
          subagent_limits_json AS "subagentLimits",
          codex_context_window_override AS "codexContextWindowOverride",
          codex_context_window_override_known AS "codexContextWindowOverrideKnown",
          codex_post_turn_percent AS "codexPostTurnPercent",
          codex_post_turn_percent_known AS "codexPostTurnPercentKnown",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE thread_id = ${threadId}
          AND deleted_at IS NULL
          ${includeArchived ? sql`` : sql`AND archived_at IS NULL`}
        LIMIT 1
      `,
  });

  const listActiveCodexThreadIdRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadIdLookupRowSchema,
    execute: () =>
      sql`
        SELECT threads.thread_id AS "threadId"
        FROM projection_threads AS threads
        INNER JOIN projection_thread_sessions AS sessions
          ON sessions.thread_id = threads.thread_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
          AND sessions.provider_name = 'codex'
        ORDER BY threads.thread_id ASC
      `,
  });

  /**
   * Decide whether one already-authenticated compact acceptance barrier still
   * needs terminal recovery. Every lookup starts from the activity primary key
   * and exact thread/turn/message tuple supplied by the ledger helper; unlike
   * the retired discovery branch, it never searches the event journal.
   *
   * Provider progress may suppress this prefilter under the historical
   * correlation contract, but permanent pruning is stricter: a non-null
   * correlation must also carry the exact MessageId. That distinction keeps a
   * provider-authored partial observation from destroying Cafe's only durable
   * recovery candidate. Trusted recovered evidence may settle it directly.
   *
   * Both processing witnesses must start from the selected thread/turn activity
   * range, then authenticate each candidate through its exact command-id index.
   * An ordinary inner join lets SQLite reverse that order and walk the mature
   * thread's entire event stream before applying the activity predicates. Since
   * the native SQLite call is synchronous, that plan can starve HTTP readiness
   * and WebSocket heartbeats even though all ownership predicates are correct.
   * CROSS JOIN fixes the loop order; the existing indexes fix the two admitted
   * lookup shapes. Do not replace either with a stream scan or drop any of the
   * provenance predicates, including the deliberately different pruning rule.
   */
  const findPostTerminalAcceptedSteerCandidateRow = SqlSchema.findOne({
    Request: CodexSteerAcceptedBarrierCandidateLookupInput,
    Result: CodexSteerAcceptedBarrierCandidateRowSchema,
    execute: ({
      sequence,
      intentSequence,
      intentCreatedAt,
      threadId,
      activityId,
      acceptedTurnId,
      clientCorrelationId,
      messageId,
      acceptedAt,
    }) =>
      sql`
        WITH exact_accepted AS (
          SELECT 1
          FROM orchestration_pending_codex_steer_acceptances AS pending
          INNER JOIN orchestration_events AS intent
            ON intent.sequence = pending.intent_sequence
          INNER JOIN projection_thread_activities AS accepted
            ON accepted.activity_id = ${activityId}
          INNER JOIN projection_turns AS accepted_turn
            ON accepted_turn.thread_id = accepted.thread_id
            AND accepted_turn.turn_id = accepted.turn_id
          INNER JOIN projection_thread_messages AS accepted_message
            ON accepted_message.thread_id = accepted.thread_id
            AND accepted_message.message_id = ${messageId}
            AND accepted_message.role = 'user'
          WHERE pending.sequence = ${sequence}
            AND pending.intent_sequence = ${intentSequence}
            AND pending.thread_id = ${threadId}
            AND pending.activity_id = ${activityId}
            AND pending.accepted_turn_id = ${acceptedTurnId}
            AND pending.message_id = ${messageId}
            AND pending.client_correlation_id IS ${clientCorrelationId}
            AND pending.accepted_at = ${acceptedAt}
            AND intent.aggregate_kind = 'thread'
            AND intent.stream_id = ${threadId}
            AND intent.event_type IN (
              'thread.turn-start-requested',
              'thread.turn-steer-requested'
            )
            AND intent.actor_kind IN ('client', 'server')
            AND json_extract(intent.payload_json, '$.threadId') = ${threadId}
            AND json_extract(intent.payload_json, '$.messageId') = ${messageId}
            AND json_extract(intent.payload_json, '$.createdAt') = intent.occurred_at
            AND intent.occurred_at = ${intentCreatedAt}
            AND accepted.thread_id = ${threadId}
            AND accepted.turn_id = ${acceptedTurnId}
            AND accepted.kind = 'provider.turn.steer.accepted'
            AND accepted.created_at = ${acceptedAt}
            AND json_extract(accepted.payload_json, '$.provider') = 'codex'
            AND json_extract(accepted.payload_json, '$.messageId') = ${messageId}
            AND json_extract(accepted.payload_json, '$.acceptedTurnId') = ${acceptedTurnId}
            AND json_extract(accepted.payload_json, '$.clientCorrelationId') IS
              ${clientCorrelationId}
            AND accepted_turn.completed_at IS NOT NULL
            AND accepted_turn.state IN ('completed', 'error', 'interrupted')
          LIMIT 1
        ),
        evidence AS (
          SELECT
            EXISTS (
              SELECT 1
              FROM projection_thread_activities AS processing
                INDEXED BY idx_projection_thread_activities_thread_turn_kind_created_id
              CROSS JOIN orchestration_events AS processing_event
                INDEXED BY idx_orch_events_command_id
                ON processing_event.command_id =
                  'provider:codex:' || processing.thread_id || ':' ||
                  processing.activity_id || ':thread-activity-append:' ||
                  processing.activity_id
                AND processing_event.sequence > ${intentSequence}
                AND processing_event.aggregate_kind = 'thread'
                AND processing_event.stream_id = processing.thread_id
                AND processing_event.event_type = 'thread.activity-appended'
                AND processing_event.actor_kind = 'provider'
                AND json_extract(processing_event.payload_json, '$.threadId') =
                  processing.thread_id
                AND json_extract(processing_event.payload_json, '$.activity.id') =
                  processing.activity_id
                AND json_extract(processing_event.payload_json, '$.activity.kind') =
                  processing.kind
                AND json_extract(processing_event.payload_json, '$.activity.turnId') IS
                  processing.turn_id
                AND json_extract(processing_event.payload_json, '$.activity.createdAt') =
                  processing.created_at
                AND json_extract(processing_event.payload_json, '$.activity.payload') =
                  json(processing.payload_json)
              WHERE processing.thread_id = ${threadId}
                AND processing.turn_id = ${acceptedTurnId}
                AND processing.kind = 'task.progress'
                AND processing.created_at >= ${intentCreatedAt}
                AND (
                  (
                    ${clientCorrelationId} IS NOT NULL
                    AND json_extract(processing.payload_json, '$.taskId') =
                      'codex-turn-steer-processing:' || ${clientCorrelationId}
                    AND json_extract(
                      processing.payload_json,
                      '$.usage.clientCorrelationId'
                    ) = ${clientCorrelationId}
                    AND (
                      json_extract(processing.payload_json, '$.usage.messageId') IS NULL
                      OR json_extract(processing.payload_json, '$.usage.messageId') = ${messageId}
                    )
                  )
                  OR (
                    ${clientCorrelationId} IS NULL
                    AND json_extract(processing.payload_json, '$.taskId') =
                      'codex-turn-steer-processing:' || ${messageId}
                    AND json_extract(processing.payload_json, '$.usage.messageId') = ${messageId}
                  )
                )
              LIMIT 1
            ) AS processing_observed,
            EXISTS (
              SELECT 1
              FROM projection_thread_activities AS processing
                INDEXED BY idx_projection_thread_activities_thread_turn_kind_created_id
              CROSS JOIN orchestration_events AS processing_event
                INDEXED BY idx_orch_events_command_id
                ON processing_event.command_id =
                  'provider:codex:' || processing.thread_id || ':' ||
                  processing.activity_id || ':thread-activity-append:' ||
                  processing.activity_id
                AND processing_event.sequence > ${intentSequence}
                AND processing_event.aggregate_kind = 'thread'
                AND processing_event.stream_id = processing.thread_id
                AND processing_event.event_type = 'thread.activity-appended'
                AND processing_event.actor_kind = 'provider'
                AND json_extract(processing_event.payload_json, '$.threadId') =
                  processing.thread_id
                AND json_extract(processing_event.payload_json, '$.activity.id') =
                  processing.activity_id
                AND json_extract(processing_event.payload_json, '$.activity.kind') =
                  processing.kind
                AND json_extract(processing_event.payload_json, '$.activity.turnId') IS
                  processing.turn_id
                AND json_extract(processing_event.payload_json, '$.activity.createdAt') =
                  processing.created_at
                AND json_extract(processing_event.payload_json, '$.activity.payload') =
                  json(processing.payload_json)
              WHERE processing.thread_id = ${threadId}
                AND processing.turn_id = ${acceptedTurnId}
                AND processing.kind = 'task.progress'
                AND processing.created_at >= ${intentCreatedAt}
                AND (
                  (
                    ${clientCorrelationId} IS NOT NULL
                    AND json_extract(processing.payload_json, '$.taskId') =
                      'codex-turn-steer-processing:' || ${clientCorrelationId}
                    AND json_extract(
                      processing.payload_json,
                      '$.usage.clientCorrelationId'
                    ) = ${clientCorrelationId}
                    AND json_extract(processing.payload_json, '$.usage.messageId') = ${messageId}
                  )
                  OR (
                    ${clientCorrelationId} IS NULL
                    AND json_extract(processing.payload_json, '$.taskId') =
                      'codex-turn-steer-processing:' || ${messageId}
                    AND json_extract(processing.payload_json, '$.usage.messageId') = ${messageId}
                  )
                )
              LIMIT 1
            ) AS prunable_processing_observed,
            EXISTS (
              SELECT 1
              FROM projection_thread_activities AS recovered
              INNER JOIN orchestration_codex_steer_recovery_barriers AS recovery_barrier
                ON recovery_barrier.sequence > ${sequence}
                AND recovery_barrier.thread_id = ${threadId}
                AND recovery_barrier.barrier_kind = 'provider.turn.steer.recovered'
                AND recovery_barrier.candidate_sequence = ${intentSequence}
                AND recovery_barrier.activity_id = recovered.activity_id
                AND recovery_barrier.message_id = ${messageId}
                AND recovery_barrier.turn_id = recovered.turn_id
                AND recovery_barrier.accepted_turn_id = ${acceptedTurnId}
                AND recovery_barrier.client_correlation_id IS ${clientCorrelationId}
                AND recovery_barrier.activity_created_at = recovered.created_at
              WHERE recovered.thread_id = ${threadId}
                AND recovered.kind = 'provider.turn.steer.recovered'
                AND recovered.created_at >= ${acceptedAt}
                AND json_extract(recovered.payload_json, '$.provider') = 'codex'
                AND json_extract(recovered.payload_json, '$.messageId') = ${messageId}
                AND json_extract(recovered.payload_json, '$.acceptedTurnId') = ${acceptedTurnId}
                AND json_extract(recovered.payload_json, '$.recoveredTurnId') = recovered.turn_id
                AND json_extract(recovered.payload_json, '$.clientCorrelationId') IS
                  ${clientCorrelationId}
              LIMIT 1
            ) AS recovery_observed
        )
        SELECT
          CASE
            WHEN EXISTS (SELECT 1 FROM exact_accepted)
              AND evidence.processing_observed = 0
              AND evidence.recovery_observed = 0
            THEN 1
            ELSE 0
          END AS "isCandidate",
          CASE
            WHEN EXISTS (SELECT 1 FROM exact_accepted)
            THEN evidence.prunable_processing_observed
            ELSE 0
          END AS "processingObserved",
          CASE
            WHEN EXISTS (SELECT 1 FROM exact_accepted)
            THEN evidence.recovery_observed
            ELSE 0
          END AS "recoveryObserved"
        FROM evidence
      `,
  });

  /**
   * Authenticate one accepted-steer receipt without asking SQLite to discover
   * any recovery evidence. The live ACK path calls this while Codex is still
   * running, so every relation is selected by an immutable primary/unique key:
   * activity id, accepted-event sequence, intent sequence, message identity,
   * and thread/turn identity. Keeping recovery subqueries out of this statement
   * is an event-loop liveness boundary. A correlated EXISTS in the former
   * all-in-one query caused SQLite to scan a mature thread's complete event
   * stream synchronously, starving WebSocket pings for tens of seconds.
   */
  const findExactCodexSteerAcceptanceRows = SqlSchema.findAll({
    Request: ExactCodexSteerAcceptanceLookupInput,
    Result: ExactCodexSteerAcceptanceRowSchema,
    execute: ({
      eventSequence,
      intentSequence,
      intentCreatedAt,
      threadId,
      activityId,
      acceptedTurnId,
      clientCorrelationId,
      messageId,
      acceptedAt,
    }) =>
      sql`
        SELECT
          accepted.thread_id AS "threadId",
          accepted.turn_id AS "acceptedTurnId",
          accepted_intent.sequence AS "intentSequence",
          json_extract(accepted.payload_json, '$.clientCorrelationId') AS
            "clientCorrelationId",
          json_extract(accepted.payload_json, '$.messageId') AS "messageId",
          message.turn_id AS "messageTurnId",
          message.text AS "messageText",
          message.attachments_json AS "messageAttachments",
          accepted.created_at AS "acceptedAt",
          accepted_turn.state AS "turnState",
          accepted_turn.completed_at AS "turnCompletedAt"
        FROM projection_thread_activities AS accepted
        CROSS JOIN orchestration_events AS accepted_event
        CROSS JOIN orchestration_events AS accepted_intent
        CROSS JOIN projection_thread_messages AS message
        CROSS JOIN projection_turns AS accepted_turn
        WHERE accepted.activity_id = ${activityId}
          AND accepted.thread_id = ${threadId}
          AND accepted.turn_id = ${acceptedTurnId}
          AND accepted.kind = 'provider.turn.steer.accepted'
          AND accepted.created_at = ${acceptedAt}
          AND json_extract(accepted.payload_json, '$.provider') = 'codex'
          AND json_extract(accepted.payload_json, '$.messageId') = ${messageId}
          AND json_extract(accepted.payload_json, '$.acceptedTurnId') = ${acceptedTurnId}
          AND json_extract(accepted.payload_json, '$.clientCorrelationId') IS
            ${clientCorrelationId}
          AND (
            json_extract(accepted.payload_json, '$.intentSequence') = ${intentSequence}
            OR json_type(accepted.payload_json, '$.intentSequence') IS NULL
          )
          AND (
            json_type(accepted.payload_json, '$.clientCorrelationId') IS NULL
            OR json_type(accepted.payload_json, '$.clientCorrelationId') IN ('text', 'null')
          )
          AND accepted_event.sequence = ${eventSequence}
          AND accepted_event.aggregate_kind = 'thread'
          AND accepted_event.stream_id = ${threadId}
          AND accepted_event.event_type = 'thread.activity-appended'
          AND accepted_event.actor_kind = 'server'
          AND json_extract(accepted_event.payload_json, '$.threadId') = ${threadId}
          AND json_extract(accepted_event.payload_json, '$.activity.id') = ${activityId}
          AND json_extract(accepted_event.payload_json, '$.activity.kind') = accepted.kind
          AND json_extract(accepted_event.payload_json, '$.activity.turnId') = ${acceptedTurnId}
          AND json_extract(accepted_event.payload_json, '$.activity.createdAt') = ${acceptedAt}
          AND json_extract(accepted_event.payload_json, '$.activity.payload.provider') = 'codex'
          AND json_extract(accepted_event.payload_json, '$.activity.payload.messageId') =
            ${messageId}
          AND json_extract(
            accepted_event.payload_json,
            '$.activity.payload.acceptedTurnId'
          ) = ${acceptedTurnId}
          AND json_extract(
            accepted_event.payload_json,
            '$.activity.payload.clientCorrelationId'
          ) IS ${clientCorrelationId}
          AND json_extract(accepted_event.payload_json, '$.activity.payload') =
            json(accepted.payload_json)
          AND accepted_intent.sequence = ${intentSequence}
          AND accepted_intent.sequence < accepted_event.sequence
          AND accepted_intent.aggregate_kind = 'thread'
          AND accepted_intent.stream_id = ${threadId}
          AND accepted_intent.event_type IN (
            'thread.turn-start-requested',
            'thread.turn-steer-requested'
          )
          AND accepted_intent.actor_kind IN ('client', 'server')
          AND accepted_intent.occurred_at = ${intentCreatedAt}
          AND json_extract(accepted_intent.payload_json, '$.threadId') = ${threadId}
          AND json_extract(accepted_intent.payload_json, '$.messageId') = ${messageId}
          AND json_extract(accepted_intent.payload_json, '$.createdAt') =
            accepted_intent.occurred_at
          AND message.thread_id = ${threadId}
          AND message.message_id = ${messageId}
          AND message.role = 'user'
          AND accepted_turn.thread_id = ${threadId}
          AND accepted_turn.turn_id = ${acceptedTurnId}
        LIMIT 1
      `,
  });

  /**
   * Read acceptance evidence from the complete projection history rather than
   * the bounded thread-detail tails. A projected activity is trusted only when
   * its exact id and correlation fields are backed by a server-authored
   * `thread.activity-appended` orchestration event. This prevents a provider
   * warning (or a malformed projection row) from becoming replay authority.
   */
  const listCodexSteerAcceptanceEvidenceRows = SqlSchema.findAll({
    Request: CodexSteerAcceptanceEvidenceLookupInput,
    Result: CodexSteerAcceptanceEvidenceRowSchema,
    execute: ({
      exactLookup,
      threadId,
      acceptedTurnId,
      messageId,
      exactEventSequence,
      exactIntentSequence,
      exactActivityId,
      exactClientCorrelationId,
      exactAcceptedAt,
    }) => {
      // Emit supplied identities as equalities in both forms. An optional
      // `(parameter IS NULL OR column = parameter)` hides the legacy caller's
      // known thread/turn from SQLite's index selection, even when both values
      // are present. Missing filters still mean complete historical coverage;
      // this changes the access path, never the admitted evidence set.
      const acceptedIdentityPredicate = exactLookup
        ? sql`
            accepted.activity_id = ${exactActivityId}
            AND accepted.thread_id = ${threadId}
            AND accepted.turn_id = ${acceptedTurnId}
            AND accepted.created_at = ${exactAcceptedAt}
            AND json_extract(accepted.payload_json, '$.messageId') = ${messageId}
            AND json_extract(accepted.payload_json, '$.clientCorrelationId') IS
              ${exactClientCorrelationId}
          `
        : sql.and([
            threadId === null ? sql`1 = 1` : sql`accepted.thread_id = ${threadId}`,
            acceptedTurnId === null ? sql`1 = 1` : sql`accepted.turn_id = ${acceptedTurnId}`,
            messageId === null
              ? sql`1 = 1`
              : sql`json_extract(accepted.payload_json, '$.messageId') = ${messageId}`,
          ]);
      const acceptedEventIdentityPredicate = exactLookup
        ? sql`accepted_event.sequence = ${exactEventSequence}`
        : sql`
            accepted_event.aggregate_kind = 'thread'
            AND accepted_event.stream_id = accepted.thread_id
            AND accepted_event.event_type = 'thread.activity-appended'
          `;
      const acceptedIntentIdentityPredicate = exactLookup
        ? sql`accepted_intent.sequence = ${exactIntentSequence}`
        : sql`
            accepted_intent.sequence = json_extract(accepted.payload_json, '$.intentSequence')
          `;
      const acceptedIntentPayloadPredicate = exactLookup
        ? sql`
            (
              json_extract(accepted.payload_json, '$.intentSequence') =
                accepted_intent.sequence
              OR json_type(accepted.payload_json, '$.intentSequence') IS NULL
            )
          `
        : sql`
            json_extract(accepted.payload_json, '$.intentSequence') = accepted_intent.sequence
          `;

      return sql`
        SELECT
          accepted.thread_id AS "threadId",
          accepted.turn_id AS "acceptedTurnId",
          accepted_intent.sequence AS "intentSequence",
          json_extract(accepted.payload_json, '$.clientCorrelationId') AS "clientCorrelationId",
          json_extract(accepted.payload_json, '$.messageId') AS "messageId",
          message.turn_id AS "messageTurnId",
          message.text AS "messageText",
          message.attachments_json AS "messageAttachments",
          accepted.created_at AS "acceptedAt",
          accepted_turn.state AS "turnState",
          accepted_turn.completed_at AS "turnCompletedAt",
          EXISTS (
            SELECT 1
            FROM projection_thread_activities AS processing
              INDEXED BY idx_projection_thread_activities_thread_turn_kind_created_id
            CROSS JOIN orchestration_events AS processing_event
              INDEXED BY idx_orch_events_command_id
              ON processing_event.command_id =
                'provider:codex:' || processing.thread_id || ':' ||
                processing.activity_id || ':thread-activity-append:' || processing.activity_id
              AND processing_event.sequence > accepted_intent.sequence
              AND processing_event.aggregate_kind = 'thread'
              AND processing_event.stream_id = processing.thread_id
              AND processing_event.event_type = 'thread.activity-appended'
              AND processing_event.actor_kind = 'provider'
              AND json_extract(processing_event.payload_json, '$.threadId') =
                processing.thread_id
              AND json_extract(processing_event.payload_json, '$.activity.id') =
                processing.activity_id
              AND json_extract(processing_event.payload_json, '$.activity.kind') = processing.kind
              AND json_extract(processing_event.payload_json, '$.activity.turnId') IS
                processing.turn_id
              AND json_extract(processing_event.payload_json, '$.activity.createdAt') =
                processing.created_at
              AND json_extract(processing_event.payload_json, '$.activity.payload') =
                json(processing.payload_json)
            WHERE processing.thread_id = accepted.thread_id
              AND processing.turn_id = accepted.turn_id
              AND processing.kind = 'task.progress'
              AND processing.created_at >= accepted_intent.occurred_at
              AND (
                (
                  json_extract(accepted.payload_json, '$.clientCorrelationId') IS NOT NULL
                  AND json_extract(processing.payload_json, '$.taskId') =
                    'codex-turn-steer-processing:' ||
                      json_extract(accepted.payload_json, '$.clientCorrelationId')
                  AND json_extract(processing.payload_json, '$.usage.clientCorrelationId') =
                    json_extract(accepted.payload_json, '$.clientCorrelationId')
                  AND (
                    json_extract(processing.payload_json, '$.usage.messageId') IS NULL
                    OR json_extract(processing.payload_json, '$.usage.messageId') =
                      json_extract(accepted.payload_json, '$.messageId')
                  )
                )
                OR (
                  json_extract(accepted.payload_json, '$.clientCorrelationId') IS NULL
                  AND json_extract(processing.payload_json, '$.taskId') =
                    'codex-turn-steer-processing:' ||
                      json_extract(accepted.payload_json, '$.messageId')
                  AND json_extract(processing.payload_json, '$.usage.messageId') =
                    json_extract(accepted.payload_json, '$.messageId')
                )
              )
            LIMIT 1
          ) AS "processingObserved",
          EXISTS (
            SELECT 1
            FROM projection_thread_activities AS recovered
            WHERE recovered.thread_id = accepted.thread_id
              AND recovered.kind = 'provider.turn.steer.recovered'
              AND json_extract(recovered.payload_json, '$.provider') = 'codex'
              AND json_extract(recovered.payload_json, '$.messageId') =
                json_extract(accepted.payload_json, '$.messageId')
              AND json_extract(recovered.payload_json, '$.acceptedTurnId') = accepted.turn_id
              AND json_extract(recovered.payload_json, '$.recoveredTurnId') = recovered.turn_id
              AND json_extract(recovered.payload_json, '$.intentSequence') =
                accepted_intent.sequence
              AND json_extract(recovered.payload_json, '$.clientCorrelationId') IS
                json_extract(accepted.payload_json, '$.clientCorrelationId')
              AND EXISTS (
                SELECT 1
                FROM orchestration_events AS recovered_event
                WHERE recovered_event.aggregate_kind = 'thread'
                  AND recovered_event.sequence > accepted_event.sequence
                  AND recovered_event.stream_id = recovered.thread_id
                  AND recovered_event.event_type = 'thread.activity-appended'
                  AND recovered_event.actor_kind = 'server'
                  AND json_extract(recovered_event.payload_json, '$.threadId') =
                    recovered.thread_id
                  AND json_extract(recovered_event.payload_json, '$.activity.id') =
                    recovered.activity_id
                  AND json_extract(recovered_event.payload_json, '$.activity.kind') =
                    recovered.kind
                  AND json_extract(recovered_event.payload_json, '$.activity.turnId') =
                    recovered.turn_id
                  AND json_extract(recovered_event.payload_json, '$.activity.payload.provider') =
                    'codex'
                  AND json_extract(recovered_event.payload_json, '$.activity.payload.messageId') =
                    json_extract(recovered.payload_json, '$.messageId')
                  AND json_extract(
                    recovered_event.payload_json,
                    '$.activity.payload.acceptedTurnId'
                  ) = json_extract(recovered.payload_json, '$.acceptedTurnId')
                  AND json_extract(
                    recovered_event.payload_json,
                    '$.activity.payload.recoveredTurnId'
                  ) = recovered.turn_id
                  AND json_extract(
                    recovered_event.payload_json,
                    '$.activity.payload.intentSequence'
                  ) = accepted_intent.sequence
                  AND json_extract(
                    recovered_event.payload_json,
                    '$.activity.payload.clientCorrelationId'
                  ) IS json_extract(recovered.payload_json, '$.clientCorrelationId')
                LIMIT 1
              )
            LIMIT 1
          ) AS "recoveryObserved",
          EXISTS (
            SELECT 1
            FROM orchestration_events AS interrupt_event
            WHERE interrupt_event.aggregate_kind = 'thread'
              AND interrupt_event.stream_id = accepted.thread_id
              AND interrupt_event.event_type = 'thread.turn-interrupt-requested'
              AND interrupt_event.actor_kind IN ('client', 'server')
              AND json_extract(interrupt_event.payload_json, '$.threadId') = accepted.thread_id
              AND (
                interrupt_event.sequence > accepted_event.sequence
                OR interrupt_event.occurred_at >= accepted.created_at
              )
              AND (
                json_extract(interrupt_event.payload_json, '$.turnId') IS NULL
                OR json_extract(interrupt_event.payload_json, '$.turnId') = accepted.turn_id
              )
            LIMIT 1
          ) AS "interruptRequested",
          EXISTS (
            SELECT 1
            FROM orchestration_events AS stop_event
            WHERE stop_event.aggregate_kind = 'thread'
              AND stop_event.stream_id = accepted.thread_id
              AND stop_event.event_type = 'thread.session-stop-requested'
              AND stop_event.actor_kind IN ('client', 'server')
              AND json_extract(stop_event.payload_json, '$.threadId') = accepted.thread_id
              AND (
                stop_event.sequence > accepted_event.sequence
                OR stop_event.occurred_at >= accepted.created_at
              )
            LIMIT 1
          ) AS "sessionStopRequested"
        FROM projection_thread_activities AS accepted
        -- The projected acceptance is the narrow outer owner. In particular,
        -- do not let a mature thread's event stream drive the correlated
        -- processing lookup repeatedly before its exact command-id probe.
        -- Authenticate the intent by its primary key first. Only a later
        -- event can witness acceptance, so the stream search can seek past
        -- the entire pre-intent history. Keep every matching later witness
        -- and the independent stop/interrupt time comparisons above.
        CROSS JOIN orchestration_events AS accepted_intent
          ON ${acceptedIntentIdentityPredicate}
          AND accepted_intent.aggregate_kind = 'thread'
          AND accepted_intent.stream_id = accepted.thread_id
          AND accepted_intent.event_type IN (
            'thread.turn-start-requested',
            'thread.turn-steer-requested'
          )
          AND accepted_intent.actor_kind IN ('client', 'server')
          AND json_extract(accepted_intent.payload_json, '$.threadId') = accepted.thread_id
          AND json_extract(accepted_intent.payload_json, '$.messageId') =
            json_extract(accepted.payload_json, '$.messageId')
          AND json_extract(accepted_intent.payload_json, '$.createdAt') =
            accepted_intent.occurred_at
        CROSS JOIN orchestration_events AS accepted_event
          ON ${acceptedEventIdentityPredicate}
          AND accepted_event.sequence > accepted_intent.sequence
          AND accepted_event.aggregate_kind = 'thread'
          AND accepted_event.stream_id = accepted.thread_id
          AND accepted_event.event_type = 'thread.activity-appended'
          AND accepted_event.actor_kind = 'server'
          AND json_extract(accepted_event.payload_json, '$.threadId') = accepted.thread_id
          AND json_extract(accepted_event.payload_json, '$.activity.id') = accepted.activity_id
          AND json_extract(accepted_event.payload_json, '$.activity.kind') = accepted.kind
          AND json_extract(accepted_event.payload_json, '$.activity.turnId') = accepted.turn_id
          AND json_extract(accepted_event.payload_json, '$.activity.payload.provider') = 'codex'
          AND json_extract(accepted_event.payload_json, '$.activity.payload.messageId') =
            json_extract(accepted.payload_json, '$.messageId')
          AND json_extract(accepted_event.payload_json, '$.activity.payload.acceptedTurnId') =
            accepted.turn_id
          AND json_extract(
            accepted_event.payload_json,
            '$.activity.payload.clientCorrelationId'
          ) IS json_extract(accepted.payload_json, '$.clientCorrelationId')
        CROSS JOIN projection_thread_messages AS message
          ON message.thread_id = accepted.thread_id
          AND message.message_id = json_extract(accepted.payload_json, '$.messageId')
          AND message.role = 'user'
        CROSS JOIN projection_turns AS accepted_turn
          ON accepted_turn.thread_id = accepted.thread_id
          AND accepted_turn.turn_id = accepted.turn_id
        WHERE accepted.kind = 'provider.turn.steer.accepted'
          AND json_extract(accepted.payload_json, '$.provider') = 'codex'
          AND json_extract(accepted.payload_json, '$.acceptedTurnId') = accepted.turn_id
          AND ${acceptedIntentPayloadPredicate}
          AND (
            json_type(accepted.payload_json, '$.clientCorrelationId') IS NULL
            OR json_type(accepted.payload_json, '$.clientCorrelationId') = 'text'
          )
          AND ${acceptedIdentityPredicate}
        ORDER BY accepted.created_at ASC, accepted.thread_id ASC, accepted.turn_id ASC,
          json_extract(accepted.payload_json, '$.messageId') ASC
      `;
    },
  });

  /**
   * Terminal-only processing evidence starts from the selective
   * thread/turn/kind projection index, then performs one deterministic
   * command-id lookup for each candidate activity. CROSS JOIN is intentional:
   * without the fixed join order SQLite has previously chosen the much larger
   * thread event stream as the outer relation on mature ledgers.
   */
  const findExactAcceptedCodexSteerProcessingEvidenceRow = SqlSchema.findOne({
    Request: ExactCodexSteerTerminalEvidenceLookupInput,
    Result: ExactCodexSteerProcessingEvidenceRowSchema,
    execute: ({
      intentSequence,
      intentCreatedAt,
      threadId,
      acceptedTurnId,
      clientCorrelationId,
      messageId,
    }) =>
      sql`
        SELECT EXISTS (
          SELECT 1
          FROM projection_thread_activities AS processing
            INDEXED BY idx_projection_thread_activities_thread_turn_kind_created_id
          CROSS JOIN orchestration_events AS processing_event
            INDEXED BY idx_orch_events_command_id
            ON processing_event.command_id =
              'provider:codex:' || processing.thread_id || ':' ||
              processing.activity_id || ':thread-activity-append:' || processing.activity_id
            AND processing_event.sequence > ${intentSequence}
            AND processing_event.aggregate_kind = 'thread'
            AND processing_event.stream_id = processing.thread_id
            AND processing_event.event_type = 'thread.activity-appended'
            AND processing_event.actor_kind = 'provider'
            AND json_extract(processing_event.payload_json, '$.threadId') = processing.thread_id
            AND json_extract(processing_event.payload_json, '$.activity.id') =
              processing.activity_id
            AND json_extract(processing_event.payload_json, '$.activity.kind') = processing.kind
            AND json_extract(processing_event.payload_json, '$.activity.turnId') IS
              processing.turn_id
            AND json_extract(processing_event.payload_json, '$.activity.createdAt') =
              processing.created_at
            AND json_extract(processing_event.payload_json, '$.activity.payload') =
              json(processing.payload_json)
          WHERE processing.thread_id = ${threadId}
            AND processing.turn_id IS ${acceptedTurnId}
            AND processing.kind = 'task.progress'
            AND processing.created_at >= ${intentCreatedAt}
            AND (
              (
                ${clientCorrelationId} IS NOT NULL
                AND json_extract(processing.payload_json, '$.taskId') =
                  'codex-turn-steer-processing:' || ${clientCorrelationId}
                AND json_extract(processing.payload_json, '$.usage.clientCorrelationId') =
                  ${clientCorrelationId}
                AND (
                  json_extract(processing.payload_json, '$.usage.messageId') IS NULL
                  OR json_extract(processing.payload_json, '$.usage.messageId') = ${messageId}
                )
              )
              OR (
                ${clientCorrelationId} IS NULL
                AND json_extract(processing.payload_json, '$.taskId') =
                  'codex-turn-steer-processing:' || ${messageId}
                AND json_extract(processing.payload_json, '$.usage.messageId') = ${messageId}
              )
            )
          LIMIT 1
        ) AS "processingObserved"
      `,
  });

  /**
   * A successful automatic recovery has a deterministic server command id.
   * Start from the narrow thread/kind activity set and authenticate each row
   * with a command-id index probe; never search the event stream for a JSON
   * payload lookalike. This preserves the exact intent/message/accepted-turn
   * generation while keeping recovery revalidation independent of thread age.
   */
  const findExactAcceptedCodexSteerRecoveryEvidenceRow = SqlSchema.findOne({
    Request: ExactCodexSteerTerminalEvidenceLookupInput,
    Result: ExactCodexSteerRecoveryEvidenceRowSchema,
    execute: ({
      eventSequence,
      intentSequence,
      threadId,
      acceptedTurnId,
      clientCorrelationId,
      messageId,
      acceptedAt,
    }) =>
      sql`
        SELECT EXISTS (
          SELECT 1
          FROM projection_thread_activities AS recovered
            INDEXED BY idx_projection_thread_activities_thread_kind_created_id
          CROSS JOIN orchestration_events AS recovered_event
            INDEXED BY idx_orch_events_command_id
            ON recovered_event.command_id = 'server:' || recovered.activity_id
            AND recovered_event.sequence > ${eventSequence}
            AND recovered_event.aggregate_kind = 'thread'
            AND recovered_event.stream_id = recovered.thread_id
            AND recovered_event.event_type = 'thread.activity-appended'
            AND recovered_event.actor_kind = 'server'
            AND json_extract(recovered_event.payload_json, '$.threadId') = recovered.thread_id
            AND json_extract(recovered_event.payload_json, '$.activity.id') = recovered.activity_id
            AND json_extract(recovered_event.payload_json, '$.activity.kind') = recovered.kind
            AND json_extract(recovered_event.payload_json, '$.activity.turnId') =
              recovered.turn_id
            AND json_extract(recovered_event.payload_json, '$.activity.createdAt') =
              recovered.created_at
            AND json_extract(recovered_event.payload_json, '$.activity.payload') =
              json(recovered.payload_json)
          WHERE recovered.thread_id = ${threadId}
            AND recovered.kind = 'provider.turn.steer.recovered'
            AND recovered.created_at >= ${acceptedAt}
            AND json_extract(recovered.payload_json, '$.provider') = 'codex'
            AND json_extract(recovered.payload_json, '$.messageId') = ${messageId}
            AND json_extract(recovered.payload_json, '$.acceptedTurnId') = ${acceptedTurnId}
            AND json_extract(recovered.payload_json, '$.recoveredTurnId') = recovered.turn_id
            AND json_extract(recovered.payload_json, '$.intentSequence') = ${intentSequence}
            AND json_extract(recovered.payload_json, '$.clientCorrelationId') IS
              ${clientCorrelationId}
          LIMIT 1
        ) AS "recoveryObserved"
      `,
  });

  /**
   * Manual Stop is generation-ordered after the original steer intent, not
   * after the delayed provider ACK. The append-time control ledger therefore
   * recognizes an interrupt/session-stop that commits while `turn/steer` is
   * still awaiting its response, without scanning the later event suffix.
   *
   * Every compact row is rebound to its immutable source event by INTEGER
   * PRIMARY KEY and the complete actor/thread/type/time/turn tuple is checked
   * again. The migration completeness fence makes historical absence
   * non-authoritative: an intent older than the ledger returns
   * `historyComplete = 0`, causing recovery to fail closed.
   */
  const findExactAcceptedCodexSteerControlEvidenceRow = SqlSchema.findOne({
    Request: ExactCodexSteerTerminalEvidenceLookupInput,
    Result: ExactCodexSteerControlEvidenceRowSchema,
    execute: ({ intentSequence, threadId, acceptedTurnId }) =>
      sql`
        WITH
        interrupt_without_turn_candidate AS MATERIALIZED (
          SELECT sequence, thread_id, barrier_kind, turn_id, occurred_at
          FROM orchestration_codex_steer_control_barriers
            INDEXED BY idx_codex_steer_control_thread_kind_turn_sequence
          WHERE thread_id = ${threadId}
            AND barrier_kind = 'thread.turn-interrupt-requested'
            AND turn_id IS NULL
            AND sequence > ${intentSequence}
          ORDER BY sequence ASC
          LIMIT 1
        ),
        interrupt_for_turn_candidate AS MATERIALIZED (
          SELECT sequence, thread_id, barrier_kind, turn_id, occurred_at
          FROM orchestration_codex_steer_control_barriers
            INDEXED BY idx_codex_steer_control_thread_kind_turn_sequence
          WHERE thread_id = ${threadId}
            AND barrier_kind = 'thread.turn-interrupt-requested'
            AND turn_id = ${acceptedTurnId}
            AND sequence > ${intentSequence}
          ORDER BY sequence ASC
          LIMIT 1
        ),
        interrupt_candidates AS MATERIALIZED (
          SELECT * FROM interrupt_without_turn_candidate
          UNION ALL
          SELECT * FROM interrupt_for_turn_candidate
        ),
        authenticated_interrupts AS MATERIALIZED (
          SELECT interrupt_barrier.sequence
          FROM interrupt_candidates AS interrupt_barrier
          CROSS JOIN orchestration_events AS interrupt_event
            ON interrupt_event.sequence = interrupt_barrier.sequence
            AND interrupt_event.aggregate_kind = 'thread'
            AND interrupt_event.stream_id = interrupt_barrier.thread_id
            AND interrupt_event.event_type = interrupt_barrier.barrier_kind
            AND interrupt_event.actor_kind IN ('client', 'server')
            AND interrupt_event.occurred_at = interrupt_barrier.occurred_at
            AND json_extract(interrupt_event.payload_json, '$.threadId') =
              interrupt_barrier.thread_id
            AND json_extract(interrupt_event.payload_json, '$.createdAt') =
              interrupt_event.occurred_at
            AND json_extract(interrupt_event.payload_json, '$.turnId') IS
              interrupt_barrier.turn_id
        ),
        stop_candidate AS MATERIALIZED (
          SELECT sequence, thread_id, barrier_kind, turn_id, occurred_at
          FROM orchestration_codex_steer_control_barriers
            INDEXED BY idx_codex_steer_control_thread_kind_turn_sequence
          WHERE thread_id = ${threadId}
            AND barrier_kind = 'thread.session-stop-requested'
            AND turn_id IS NULL
            AND sequence > ${intentSequence}
          ORDER BY sequence ASC
          LIMIT 1
        ),
        authenticated_stop AS MATERIALIZED (
          SELECT stop_barrier.sequence
          FROM stop_candidate AS stop_barrier
          CROSS JOIN orchestration_events AS stop_event
            ON stop_event.sequence = stop_barrier.sequence
            AND stop_event.aggregate_kind = 'thread'
            AND stop_event.stream_id = stop_barrier.thread_id
            AND stop_event.event_type = stop_barrier.barrier_kind
            AND stop_event.actor_kind IN ('client', 'server')
            AND stop_event.occurred_at = stop_barrier.occurred_at
            AND json_extract(stop_event.payload_json, '$.threadId') = stop_barrier.thread_id
            AND json_extract(stop_event.payload_json, '$.createdAt') = stop_event.occurred_at
        )
        SELECT
          CASE
            WHEN EXISTS (
              SELECT 1
              FROM orchestration_codex_steer_control_barrier_state AS control_state
              WHERE control_state.singleton = 1
                AND ${intentSequence} >= control_state.indexed_from_sequence
              LIMIT 1
            )
              AND (SELECT COUNT(*) FROM authenticated_interrupts) =
                (SELECT COUNT(*) FROM interrupt_candidates)
              AND (SELECT COUNT(*) FROM authenticated_stop) =
                (SELECT COUNT(*) FROM stop_candidate)
            THEN 1
            ELSE 0
          END AS "historyComplete",
          EXISTS (SELECT 1 FROM authenticated_interrupts) AS "interruptRequested",
          EXISTS (SELECT 1 FROM authenticated_stop) AS "sessionStopRequested"
      `,
  });

  /**
   * Verify processing evidence only after TypeScript derives the one canonical
   * token for the persisted MessageId. SQLite does not provide Cafe's
   * domain-separated SHA-256 construction, so a prefix/shape comparison in the
   * discovery query would let a wrong-token activity suppress an undelivered
   * intent. Binding the independently derived token, exact task id, and raw
   * message identity here makes all three fields agree before replay settles.
   * The indexed deterministic provider command id then binds the projection
   * row back to its immutable source event, and that event must be newer than
   * this exact candidate generation. Wall-clock timestamps are insufficient:
   * reconnect replay can deliver an older observation after a newer intent.
   */
  const findExactCodexSteerProcessingEvidenceRow = SqlSchema.findOne({
    Request: CodexSteerProcessingEvidenceLookupInput,
    Result: CodexSteerProcessingEvidenceRowSchema,
    execute: ({
      candidateSequence,
      candidateCreatedAt,
      threadId,
      expectedTurnId,
      messageId,
      clientCorrelationId,
      taskId,
    }) =>
      sql`
        SELECT EXISTS (
          SELECT 1
          -- This join order is a startup-liveness boundary, not merely a
          -- planner hint. On mature ledgers SQLite otherwise starts from
          -- idx_orch_events_stream_sequence and synchronously scans every
          -- later event in a long-running thread before it considers the
          -- selective task-progress projection predicate. CROSS JOIN keeps
          -- the small thread/kind/created-at candidate set outermost, then the
          -- immutable source event is one command-id index probe per row.
          FROM projection_thread_activities AS processing
            INDEXED BY idx_projection_thread_activities_thread_turn_kind_created_id
          CROSS JOIN orchestration_events AS processing_event
            INDEXED BY idx_orch_events_command_id
            ON processing_event.command_id =
              'provider:codex:' || processing.thread_id || ':' ||
              processing.activity_id || ':thread-activity-append:' || processing.activity_id
            AND processing_event.sequence > ${candidateSequence}
            AND processing_event.aggregate_kind = 'thread'
            AND processing_event.stream_id = processing.thread_id
            AND processing_event.event_type = 'thread.activity-appended'
            AND processing_event.actor_kind = 'provider'
            AND json_extract(processing_event.payload_json, '$.threadId') =
              processing.thread_id
            AND json_extract(processing_event.payload_json, '$.activity.id') =
              processing.activity_id
            AND json_extract(processing_event.payload_json, '$.activity.kind') = processing.kind
            AND json_extract(processing_event.payload_json, '$.activity.turnId') IS
              processing.turn_id
            AND json_extract(processing_event.payload_json, '$.activity.createdAt') =
              processing.created_at
            AND json_extract(processing_event.payload_json, '$.activity.payload') =
              json(processing.payload_json)
          WHERE processing.thread_id = ${threadId}
            AND processing.turn_id IS ${expectedTurnId}
            AND processing.kind = 'task.progress'
            AND processing.created_at >= ${candidateCreatedAt}
            AND json_type(processing.payload_json, '$.taskId') = 'text'
            AND json_extract(processing.payload_json, '$.taskId') = ${taskId}
            AND json_type(processing.payload_json, '$.usage.clientCorrelationId') = 'text'
            AND json_extract(processing.payload_json, '$.usage.clientCorrelationId') =
              ${clientCorrelationId}
            AND json_type(processing.payload_json, '$.usage.messageId') = 'text'
            AND json_extract(processing.payload_json, '$.usage.messageId') = ${messageId}
          LIMIT 1
        ) AS "processingObserved"
      `,
  });

  /**
   * Re-read only the event ledger immediately before replay I/O. Projection
   * state is intentionally not enough here: Stop and session-stop intents can
   * commit after the original steer while their provider side effects are
   * still pending. The CTE authenticates the complete immutable intent tuple,
   * and every barrier is limited to later client/server-authored events in the
   * same thread stream.
   */
  const findCodexSteerIntentRecoveryBarrierRow = SqlSchema.findOne({
    Request: CodexSteerIntentRecoveryBarrierLookupInput,
    Result: CodexSteerIntentRecoveryBarrierRowSchema,
    execute: ({ sequence, threadId, messageId, expectedTurnId }) =>
      sql`
        WITH exact_intent AS (
          SELECT 1
          FROM orchestration_events AS intent
          WHERE intent.sequence = ${sequence}
            AND intent.aggregate_kind = 'thread'
            AND intent.stream_id = ${threadId}
            AND intent.event_type = 'thread.turn-steer-requested'
            AND intent.actor_kind IN ('client', 'server')
            AND json_extract(intent.payload_json, '$.threadId') = ${threadId}
            AND json_extract(intent.payload_json, '$.messageId') = ${messageId}
            AND json_extract(intent.payload_json, '$.expectedTurnId') IS ${expectedTurnId}
          LIMIT 1
        )
        SELECT
          EXISTS (SELECT 1 FROM exact_intent) AS "intentVerified",
          EXISTS (
            SELECT 1
            FROM orchestration_events AS later_event
            WHERE EXISTS (SELECT 1 FROM exact_intent)
              AND later_event.sequence > ${sequence}
              AND later_event.aggregate_kind = 'thread'
              AND later_event.stream_id = ${threadId}
              AND later_event.event_type = 'thread.turn-start-requested'
              AND later_event.actor_kind IN ('client', 'server')
              AND json_extract(later_event.payload_json, '$.threadId') = ${threadId}
            LIMIT 1
          ) AS "newerTurnRequested",
          EXISTS (
            SELECT 1
            FROM orchestration_events AS later_event
            WHERE EXISTS (SELECT 1 FROM exact_intent)
              AND later_event.sequence > ${sequence}
              AND later_event.aggregate_kind = 'thread'
              AND later_event.stream_id = ${threadId}
              AND later_event.event_type = 'thread.turn-interrupt-requested'
              AND later_event.actor_kind IN ('client', 'server')
              AND json_extract(later_event.payload_json, '$.threadId') = ${threadId}
            LIMIT 1
          ) AS "interruptRequested",
          EXISTS (
            SELECT 1
            FROM orchestration_events AS later_event
            WHERE EXISTS (SELECT 1 FROM exact_intent)
              AND later_event.sequence > ${sequence}
              AND later_event.aggregate_kind = 'thread'
              AND later_event.stream_id = ${threadId}
              AND later_event.event_type = 'thread.session-stop-requested'
              AND later_event.actor_kind IN ('client', 'server')
              AND json_extract(later_event.payload_json, '$.threadId') = ${threadId}
            LIMIT 1
          ) AS "sessionStopRequested"
      `,
  });

  // Read the exact newest window in reverse index order. Returning the rows
  // this way avoids a second SQLite sort carrying message and attachment
  // bodies. The detail reader restores chronological order before deduplication.
  const listNewestThreadMessageRows = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          message_id AS "messageId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          attachments_json AS "attachments",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          ${originatingTurnSql} AS "originatingTurn"
        FROM projection_thread_messages AS messages
          INDEXED BY idx_projection_thread_messages_thread_created_id
        WHERE thread_id = ${threadId}
        ORDER BY created_at DESC, message_id DESC
        LIMIT ${THREAD_DETAIL_MESSAGE_LIMIT}
      `,
  });

  const listThreadProposedPlanRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          plan_id AS "planId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          plan_markdown AS "planMarkdown",
          implemented_at AS "implementedAt",
          implementation_thread_id AS "implementationThreadId",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans
        WHERE thread_id = ${threadId}
        ORDER BY created_at ASC, plan_id ASC
      `,
  });

  const getThreadContextWindowRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId }) => sql`
      SELECT activity_id AS "activityId", thread_id AS "threadId",
        turn_id AS "turnId", tone, kind, summary, payload_json AS "payload",
        sequence, created_at AS "createdAt"
      FROM projection_thread_activities INDEXED BY idx_projection_context_window_latest
      WHERE thread_id = ${threadId} AND kind = 'context-window.updated'
      ORDER BY CASE WHEN sequence IS NULL THEN 0 ELSE 1 END DESC,
        sequence DESC, created_at DESC, activity_id DESC
      LIMIT 1
    `,
  });

  const listThreadActivityRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadDetailActivityDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        WITH recent_activity_ids AS (
          SELECT activity_id
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
          ORDER BY
            CASE WHEN sequence IS NULL THEN 0 ELSE 1 END DESC,
            sequence DESC,
            created_at DESC,
            activity_id DESC
          LIMIT ${THREAD_DETAIL_ACTIVITY_LIMIT}
        ),
        request_lifecycle_rows AS MATERIALIZED (
          -- Only indexed interaction kinds are inspected. Ordinary tool history
          -- never expands this lane; selected payloads remain bounded below.
          SELECT activity_id, kind, sequence, created_at,
            CASE WHEN kind IN ('approval.requested', 'approval.resolved',
              'provider.approval.respond.failed') THEN 'approval' ELSE 'question' END AS lane,
            json_extract(payload_json, '$.requestId') AS request_id,
            CASE WHEN kind IN ('approval.resolved', 'user-input.resolved') THEN 2 ELSE 1 END AS lifecycle_rank
          FROM projection_thread_activities
            INDEXED BY idx_projection_thread_activities_thread_kind_created_id
          WHERE thread_id = ${threadId}
            AND kind IN ('approval.requested', 'approval.resolved', 'provider.approval.respond.failed',
              'user-input.requested', 'user-input.resolved', 'provider.user-input.respond.failed')
            AND CASE WHEN json_valid(payload_json) THEN
              json_type(payload_json, '$.requestId') = 'text'
              AND length(json_extract(payload_json, '$.requestId')) > 0
              AND (kind NOT IN ('provider.approval.respond.failed', 'provider.user-input.respond.failed')
                OR (kind = 'provider.approval.respond.failed'
                  AND json_type(payload_json, '$.detail') = 'text' AND (
                  lower(COALESCE(json_extract(payload_json, '$.detail'), '')) LIKE '%stale pending approval request%'
                  OR lower(COALESCE(json_extract(payload_json, '$.detail'), '')) LIKE '%unknown pending approval request%'
                  OR lower(COALESCE(json_extract(payload_json, '$.detail'), '')) LIKE '%unknown pending permission request%'))
                OR (kind = 'provider.user-input.respond.failed'
                  AND json_type(payload_json, '$.detail') = 'text' AND (
                  lower(COALESCE(json_extract(payload_json, '$.detail'), '')) LIKE '%stale pending user-input request%'
                  OR lower(COALESCE(json_extract(payload_json, '$.detail'), '')) LIKE '%unknown pending user-input request%')))
            ELSE 0 END
        ),
        request_lifecycle_heads AS (
          SELECT * FROM (
            SELECT lifecycle.*, ROW_NUMBER() OVER (
              PARTITION BY lane, request_id ORDER BY
                CASE WHEN sequence IS NULL THEN 0 ELSE 1 END DESC,
                sequence DESC, created_at DESC, lifecycle_rank DESC, activity_id DESC
            ) AS head_rank FROM request_lifecycle_rows AS lifecycle
          ) WHERE head_rank = 1
        ),
        pending_request_heads AS (
          SELECT * FROM request_lifecycle_heads
          WHERE kind IN ('approval.requested', 'user-input.requested')
            AND (lane != 'approval' OR EXISTS (
              SELECT 1 FROM projection_pending_approvals AS approval
              WHERE approval.thread_id = ${threadId}
                AND approval.request_id = request_lifecycle_heads.request_id
                AND approval.status = 'pending'
            ))
          ORDER BY CASE WHEN sequence IS NULL THEN 0 ELSE 1 END DESC,
            sequence DESC, created_at DESC, lifecycle_rank DESC, activity_id DESC
        ),
        retained_pending_request_heads AS (
          SELECT * FROM pending_request_heads
          ORDER BY CASE WHEN sequence IS NULL THEN 0 ELSE 1 END DESC,
            sequence DESC, created_at DESC, lifecycle_rank DESC, activity_id DESC
          LIMIT ${MAX_PENDING_REQUEST_RETENTION_IDENTITIES}
        ),
        retained_request_identities AS (
          SELECT lane, request_id FROM retained_pending_request_heads
          UNION
          SELECT lifecycle.lane, lifecycle.request_id
          FROM recent_activity_ids AS recent JOIN request_lifecycle_rows AS lifecycle
            ON lifecycle.activity_id = recent.activity_id
          WHERE lifecycle.kind IN ('approval.requested', 'user-input.requested')
        ),
        retained_request_terminal_ids AS (
          -- A legacy same-clock terminal can sort just before its request in
          -- the ordinary cursor order. Keep that exact witness too so trimming
          -- cannot resurrect a settled card. At most 500+64 identities qualify.
          SELECT activity_id FROM (
            SELECT lifecycle.activity_id, ROW_NUMBER() OVER (
              PARTITION BY lifecycle.lane, lifecycle.request_id ORDER BY
                CASE WHEN lifecycle.sequence IS NULL THEN 0 ELSE 1 END DESC,
                lifecycle.sequence DESC, lifecycle.created_at DESC,
                lifecycle.lifecycle_rank DESC, lifecycle.activity_id DESC
            ) AS terminal_rank
            FROM retained_request_identities AS retained
            JOIN request_lifecycle_rows AS lifecycle
              ON lifecycle.lane = retained.lane AND lifecycle.request_id = retained.request_id
            WHERE lifecycle.kind NOT IN ('approval.requested', 'user-input.requested')
          ) WHERE terminal_rank = 1
        ),
        mcp_question_notice_candidates AS MATERIALIZED (
          -- Primary-chat notices must survive an ordinary burst of tool work.
          -- Legacy v1 notices contain only metadata. V2 includes exact bounded
          -- questions/answers, so count and encoded-byte budgets are distinct.
          -- Ordinary-tail rows cost no additional hydration bytes here.
          SELECT activity_id, created_at,
            CASE WHEN activity_id IN (SELECT activity_id FROM recent_activity_ids)
              THEN 0 ELSE length(CAST(payload_json AS BLOB)) END AS extra_bytes
          FROM projection_thread_activities
            INDEXED BY idx_projection_thread_activities_thread_kind_created_id
          WHERE thread_id = ${threadId} AND kind = 'mcp.question.resolved'
            AND length(CAST(payload_json AS BLOB)) <= 1048576
            AND CASE WHEN json_valid(payload_json) THEN
              json_type(payload_json, '$.version') = 'integer'
              AND json_extract(payload_json, '$.source') = 'mcp'
              AND json_extract(payload_json, '$.action') IN ('answered', 'skipped', 'cleared')
              AND json_type(payload_json, '$.questionCount') = 'integer'
              AND json_extract(payload_json, '$.questionCount') BETWEEN 1 AND 64
              AND (
                (json_extract(payload_json, '$.version') = 1
                  AND length(CAST(payload_json AS BLOB)) <= 1024)
                OR (json_extract(payload_json, '$.version') = 2
                  AND json_type(payload_json, '$.items') = 'array'
                  AND json_array_length(payload_json, '$.items') = json_extract(payload_json, '$.questionCount'))
              )
            ELSE 0 END
          ORDER BY created_at DESC, activity_id DESC
          LIMIT 64
        ),
        retained_mcp_question_notice_ids AS (
          -- Retain the newest prefix that fits a cumulative 1 MiB *extra*
          -- budget. Older small receipts do not jump over an omitted newer
          -- one. UI still applies the exact versioned payload policy; this
          -- storage envelope never grants callback or MCP response authority.
          SELECT activity_id FROM (
            SELECT activity_id, SUM(extra_bytes) OVER (
              ORDER BY created_at DESC, activity_id DESC ROWS UNBOUNDED PRECEDING
            ) AS retained_extra_bytes
            FROM mcp_question_notice_candidates
          ) WHERE retained_extra_bytes <= 1048576
        ),
        retained_subagent_limit_notice_ids AS (
          -- Optional-policy warnings must survive ordinary tool bursts without
          -- growing transcript hydration. Probe only this exact thread/kind
          -- index, retain the newest 16 finite envelopes, and bound each body
          -- to 1 KiB. The UI still correlates the accepted message and intent;
          -- this display retention never grants retry or native policy proof.
          SELECT activity_id
          FROM projection_thread_activities
            INDEXED BY idx_projection_thread_activities_thread_kind_created_id
          WHERE thread_id = ${threadId}
            AND kind = 'provider.subagent-limit.not-applied'
            AND tone = 'info'
            AND length(CAST(payload_json AS BLOB)) <= 1024
            AND CASE WHEN json_valid(payload_json) THEN
              json_type(payload_json, '$.version') = 'integer'
              AND json_extract(payload_json, '$.version') = 1
              AND json_type(payload_json, '$.reason') = 'text'
              AND json_extract(payload_json, '$.reason') = 'support-unconfirmed'
              AND json_type(payload_json, '$.fallback') = 'text'
              AND json_extract(payload_json, '$.fallback') = 'current-provider-policy'
              AND json_type(payload_json, '$.requestedLimit') = 'integer'
              AND json_extract(payload_json, '$.requestedLimit') BETWEEN 1 AND ${MAX_CONCURRENT_SUBAGENTS}
              AND json_type(payload_json, '$.messageId') = 'text'
              AND length(json_extract(payload_json, '$.messageId')) > 0
              AND json_type(payload_json, '$.intentSequence') = 'integer'
              AND json_extract(payload_json, '$.intentSequence') BETWEEN 1 AND 9007199254740991
            ELSE 0 END
          ORDER BY created_at DESC, activity_id DESC
          LIMIT 16
        ),
        retained_steer_receipt_ids AS (
          -- Select each bounded receipt lane through the existing index
          -- before inspecting payloads, independent of ordinary tool activity.
          ${sql.join(
            " UNION ALL ",
            false,
          )(
            STEER_RECEIPT_ACTIVITY_KINDS.map(
              (kind) => sql`
                SELECT activity_id FROM (
                  SELECT activity_id, turn_id, payload_json
                  FROM projection_thread_activities
                    INDEXED BY idx_projection_thread_activities_thread_kind_created_id
                  WHERE thread_id = ${threadId} AND kind = ${kind}
                  ORDER BY created_at DESC, activity_id DESC
                  LIMIT ${STEER_RECEIPT_RETENTION_LIMIT}
                ) WHERE turn_id IS NOT NULL
                  AND length(CAST(payload_json AS BLOB)) <= 8192
                  AND json_valid(payload_json)
              `,
            ),
          )}
        ),
        latest_task_plan_activity_id AS (
          SELECT activity_id
          FROM projection_thread_activities
            INDEXED BY idx_projection_thread_activities_thread_kind_created_id
          WHERE thread_id = ${threadId}
            AND kind = 'turn.plan.updated'
          -- The thread-recent index matches this ordering but does not contain
          -- the kind column. On a mature thread with no plan (or only a very old plan),
          -- SQLite can otherwise walk hundreds of thousands of recent activity
          -- entries and perform a table lookup for each one before proving that
          -- no newer plan exists. NodeSqlite executes synchronously, so that
          -- cold scan also starves HTTP and WebSocket liveness. Force the
          -- thread+kind index to bound the candidate set to plan rows; sorting
          -- that normally tiny set is substantially safer than scanning the
          -- full thread history.
          ORDER BY
            CASE WHEN sequence IS NULL THEN 0 ELSE 1 END DESC,
            sequence DESC,
            created_at DESC,
            activity_id DESC
          LIMIT 1
        ),
        latest_turn_configuration_activity_id AS (
          -- A single start snapshot remains useful throughout a multi-hour
          -- turn, even after ordinary tool activity fills the bounded tail.
          -- Probe only the exact latest-turn/kind range. The forced index
          -- prevents a missing snapshot on an old thread from cold-scanning
          -- all history, and LIMIT 1 bounds extra payload hydration even when
          -- malformed or duplicate presentation rows are present.
          SELECT activity_id
          FROM projection_thread_activities
            INDEXED BY idx_projection_thread_activities_thread_turn_kind_created_id
          WHERE thread_id = ${threadId}
            AND turn_id = (
              SELECT latest_turn_id
              FROM projection_threads
              WHERE thread_id = ${threadId}
              LIMIT 1
            )
            AND kind = 'provider.turn.configuration'
          ORDER BY
            CASE WHEN sequence IS NULL THEN 0 ELSE 1 END DESC,
            sequence DESC,
            created_at DESC,
            activity_id DESC
          LIMIT 1
        ),
        latest_recovery_presentation_activity_id AS (
          -- One exact-owned current-turn display observation survives an
          -- arbitrary child/tool tail. Cancellation and uncertain ACK dominate
          -- an earlier countdown just as they do in the live renderer. Indexed
          -- owner equality plus native ordering bounds the lookup to one row;
          -- no transcript JSON scan or provider work is authorized here.
          SELECT activity_id FROM projection_thread_activities
            INDEXED BY idx_projection_recovery_presentation_owner_order
          WHERE thread_id = ${threadId}
            AND turn_id = (SELECT latest_turn_id FROM projection_threads
              WHERE thread_id = ${threadId} LIMIT 1)
            AND kind = 'runtime.warning'
            AND json_extract(payload_json, '$.recovery') IN (
              'codex-transient-root-failed', 'codex-transient-recovery-waiting',
              'codex-transient-recovery-cancelled', 'codex-transient-recovery-uncertain',
              'codex-transient-continuation-attempted'
            )
            AND json_extract(payload_json, '$.providerInstanceId') = (
              SELECT provider_instance_id FROM projection_thread_sessions WHERE thread_id = ${threadId})
            AND json_extract(payload_json, '$.subagentRuntimeId') = (
              SELECT subagent_runtime_id FROM projection_thread_sessions WHERE thread_id = ${threadId})
            AND json_extract(payload_json, '$.sessionUpdatedAt') = (
              SELECT updated_at FROM projection_thread_sessions WHERE thread_id = ${threadId})
          ORDER BY CASE WHEN sequence IS NULL THEN 0 ELSE 1 END DESC,
            sequence DESC, created_at DESC, activity_id DESC LIMIT 1
        ),
        subagent_hydration AS (
          SELECT CASE
            WHEN COUNT(*) = 3 AND COALESCE(SUM(completed), 0) = 3 THEN 1
            ELSE 0
          END AS complete
          FROM projection_subagent_lifecycle_hydration
          WHERE thread_id = ${threadId}
        ),
        global_subagent_latest_prefix AS (
          -- Every identity contributes at most three materialized pointers.
          -- Therefore 3 * (limit + sentinel) newest pointers are sufficient to
          -- discover the newest 4,097 exact identities without parsing JSON or
          -- walking unbounded progress history.
          SELECT
            latest.turn_id,
            latest.child_id,
            latest.sequence_known,
            latest.sequence,
            latest.created_at,
            latest.activity_id
          FROM subagent_hydration
          CROSS JOIN projection_subagent_lifecycle_latest AS latest
            INDEXED BY idx_projection_subagent_latest_thread_order
          WHERE subagent_hydration.complete = 1
            AND latest.thread_id = ${threadId}
          ORDER BY
            latest.sequence_known DESC,
            latest.sequence DESC,
            latest.created_at DESC,
            latest.activity_id DESC
          LIMIT ${(MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN + 1) * 3}
        ),
        global_subagent_identity_heads AS (
          SELECT turn_id, child_id, sequence_known, sequence, created_at, activity_id
          FROM (
            SELECT
              prefix.*,
              ROW_NUMBER() OVER (
                PARTITION BY prefix.turn_id, prefix.child_id
                ORDER BY
                  prefix.sequence_known DESC,
                  prefix.sequence DESC,
                  prefix.created_at DESC,
                  prefix.activity_id DESC
              ) AS identity_rank
            FROM global_subagent_latest_prefix AS prefix
          )
          WHERE identity_rank = 1
          ORDER BY sequence_known DESC, sequence DESC, created_at DESC, activity_id DESC
          LIMIT ${MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN + 1}
        ),
        retained_global_subagent_identities AS (
          SELECT turn_id, child_id
          FROM global_subagent_identity_heads
          LIMIT ${MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN}
        ),
        global_subagent_lifecycle_activity_ids AS (
          SELECT DISTINCT latest.activity_id
          FROM retained_global_subagent_identities AS identity
          CROSS JOIN projection_subagent_lifecycle_latest AS latest
          WHERE latest.thread_id = ${threadId}
            AND latest.turn_id = identity.turn_id
            AND latest.child_id = identity.child_id
        ),
        current_turn_lifecycle_rows AS MATERIALIZED (
          -- This legacy lane remains authoritative only while exact-thread
          -- hydration is incomplete. CASE guards every JSON function so old
          -- malformed payload text cannot abort a thread detail snapshot. The
          -- explicit materialization and forced turn index are intentional:
          -- both renderer identities below consume this rowset, and inlining
          -- it makes a mature turn synchronously read and decode every task
          -- lifecycle row twice on node:sqlite's main thread.
          SELECT
            activities.activity_id,
            activities.turn_id,
            activities.kind,
            activities.sequence,
            activities.created_at,
            CASE WHEN json_valid(activities.payload_json) THEN
              CASE WHEN json_type(activities.payload_json, '$.subagent.threadId') = 'text'
                THEN json_extract(activities.payload_json, '$.subagent.threadId')
                WHEN json_type(activities.payload_json, '$.workflow.runtimeId') = 'text'
                  AND length(json_extract(activities.payload_json, '$.workflow.runtimeId')) BETWEEN 1 AND 128
                  AND instr(CAST(json_extract(activities.payload_json, '$.workflow.runtimeId') AS BLOB), X'00') = 0
                  AND json_extract(activities.payload_json, '$.workflow.runtimeId') NOT GLOB '*[^A-Za-z0-9_-]*'
                  AND json_type(activities.payload_json, '$.workflow.providerInstanceId') = 'text'
                  AND length(json_extract(activities.payload_json, '$.workflow.providerInstanceId')) BETWEEN 1 AND 128
                  AND instr(CAST(json_extract(activities.payload_json, '$.workflow.providerInstanceId') AS BLOB), X'00') = 0
                  AND json_extract(activities.payload_json, '$.workflow.providerInstanceId') NOT GLOB '*[^A-Za-z0-9_-]*'
                  AND json_type(activities.payload_json, '$.workflowRetentionId') = 'text'
                  AND length(json_extract(activities.payload_json, '$.workflowRetentionId')) = 80
                  AND instr(CAST(json_extract(activities.payload_json, '$.workflowRetentionId') AS BLOB), X'00') = 0
                  AND substr(json_extract(activities.payload_json, '$.workflowRetentionId'), 1, 16) = 'sha256:workflow:'
                  AND substr(json_extract(activities.payload_json, '$.workflowRetentionId'), 17) NOT GLOB '*[^a-f0-9]*'
                THEN json_extract(activities.payload_json, '$.workflowRetentionId')
                ELSE NULL
              END
            ELSE NULL END AS presentation_child_id,
            CASE WHEN json_valid(activities.payload_json) THEN
              CASE WHEN json_type(activities.payload_json, '$.visibility') = 'text'
                AND json_extract(activities.payload_json, '$.visibility') = 'ambient'
                AND json_type(activities.payload_json, '$.taskId') = 'text'
                THEN json_extract(activities.payload_json, '$.taskId')
                ELSE NULL
              END
            ELSE NULL END AS ambient_task_id
          FROM subagent_hydration
          CROSS JOIN projection_thread_activities AS activities
            INDEXED BY idx_projection_thread_activities_thread_turn_kind_created_id
          WHERE subagent_hydration.complete = 0
            AND activities.thread_id = ${threadId}
            AND activities.turn_id = (
              SELECT latest_turn_id
              FROM projection_threads
              WHERE thread_id = ${threadId}
              LIMIT 1
            )
            AND activities.kind IN ('task.started', 'task.progress', 'task.completed')
        ),
        raw_current_turn_subagent_identity_edges AS MATERIALIZED (
          SELECT
            activity_id, turn_id, kind, sequence, created_at,
            presentation_child_id AS child_id
          FROM current_turn_lifecycle_rows
          WHERE presentation_child_id IS NOT NULL
          UNION ALL
          SELECT
            activity_id, turn_id, kind, sequence, created_at,
            ambient_task_id AS child_id
          FROM current_turn_lifecycle_rows
          WHERE ambient_task_id IS NOT NULL
            -- One activity can deliberately name both the presentation child
            -- and an ambient task deletion target. Preserve both exact keys,
            -- but do not make two identical ranking edges for the same key.
            AND ambient_task_id IS NOT presentation_child_id
        ),
        current_turn_subagent_identity_edges AS MATERIALIZED (
          SELECT *
          FROM raw_current_turn_subagent_identity_edges
          WHERE child_id IS NOT NULL
            AND CASE
              WHEN length(child_id) NOT BETWEEN 1 AND 512 THEN 0
              WHEN length(CAST(child_id AS BLOB)) = length(child_id) THEN 1
              ELSE (
                WITH RECURSIVE utf16_length(character_offset, code_units) AS (
                  SELECT 0, 0
                  UNION ALL
                  SELECT
                    character_offset + 1,
                    code_units + CASE
                      WHEN unicode(substr(child_id, character_offset + 1, 1)) > 65535
                      THEN 2 ELSE 1
                    END
                  FROM utf16_length
                  WHERE character_offset < length(child_id)
                )
                SELECT CASE WHEN code_units <= 512 THEN 1 ELSE 0 END
                FROM utf16_length
                WHERE character_offset = length(child_id)
                LIMIT 1
              )
            END = 1
            AND instr(CAST(child_id AS BLOB), X'00') = 0
            AND child_id NOT GLOB ('*[' || char(1) || '-' || char(31) || char(127) || char(128) || '-' || char(159) || ']*')
            AND instr(child_id, char(1564)) = 0
            AND instr(child_id, char(8206)) = 0
            AND instr(child_id, char(8207)) = 0
            AND instr(child_id, char(8234)) = 0
            AND instr(child_id, char(8235)) = 0
            AND instr(child_id, char(8236)) = 0
            AND instr(child_id, char(8237)) = 0
            AND instr(child_id, char(8238)) = 0
            AND instr(child_id, char(8294)) = 0
            AND instr(child_id, char(8295)) = 0
            AND instr(child_id, char(8296)) = 0
            AND instr(child_id, char(8297)) = 0
        ),
        latest_current_turn_subagent_edges AS MATERIALIZED (
          -- Rank the full legacy rowset only once. Identity recency can then be
          -- derived from these at-most-three kind heads because the newest edge
          -- for an identity is necessarily the newest edge of one of its kinds.
          SELECT
            activity_id,
            turn_id,
            child_id,
            kind,
            sequence_known,
            sequence,
            created_at
          FROM (
            SELECT
              edges.activity_id,
              edges.turn_id,
              edges.child_id,
              edges.kind,
              CASE WHEN edges.sequence IS NULL THEN 0 ELSE 1 END AS sequence_known,
              edges.sequence,
              edges.created_at,
              ROW_NUMBER() OVER (
                PARTITION BY edges.turn_id, edges.child_id, edges.kind
                ORDER BY
                  CASE WHEN edges.sequence IS NULL THEN 0 ELSE 1 END DESC,
                  edges.sequence DESC,
                  edges.created_at DESC,
                  edges.activity_id DESC
              ) AS lifecycle_rank
            FROM current_turn_subagent_identity_edges AS edges
          )
          WHERE lifecycle_rank = 1
        ),
        current_turn_subagent_identities AS (
          SELECT turn_id, child_id, sequence_known, sequence, created_at, activity_id
          FROM (
            SELECT
              edges.turn_id,
              edges.child_id,
              CASE WHEN edges.sequence IS NULL THEN 0 ELSE 1 END AS sequence_known,
              edges.sequence,
              edges.created_at,
              edges.activity_id,
              ROW_NUMBER() OVER (
                PARTITION BY edges.turn_id, edges.child_id
                ORDER BY
                  CASE WHEN edges.sequence IS NULL THEN 0 ELSE 1 END DESC,
                  edges.sequence DESC,
                  edges.created_at DESC,
                  edges.activity_id DESC
              ) AS identity_rank
            FROM latest_current_turn_subagent_edges AS edges
          )
          WHERE identity_rank = 1
          ORDER BY sequence_known DESC, sequence DESC, created_at DESC, activity_id DESC
          LIMIT ${MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN + 1}
        ),
        retained_current_turn_subagent_identities AS (
          SELECT turn_id, child_id
          FROM current_turn_subagent_identities
          LIMIT ${MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN}
        ),
        latest_current_turn_subagent_lifecycle_activity_ids AS (
          SELECT edges.activity_id
          FROM retained_current_turn_subagent_identities AS identity
          CROSS JOIN latest_current_turn_subagent_edges AS edges
          WHERE edges.turn_id = identity.turn_id
            AND edges.child_id = identity.child_id
        ),
        ${liveWorkBindingCtes(threadId, true)},
        recent_native_agent_identity_keys AS MATERIALIZED (
          -- Inspect only the already-selected ordinary tail. These exact
          -- opaque strings select existing current-runtime binding evidence;
          -- they do not qualify a new owner or trim/alias a native identity.
          -- CASE guards every JSON read, including corrupt legacy tail rows.
          -- A qualified 512-UTF16-unit key uses at most 1536 UTF8 bytes. Bound
          -- both dimensions before UNION; SQLite character length alone stops
          -- at embedded NUL and cannot bound an adversarial trailing string.
          SELECT CASE WHEN json_valid(activity.payload_json) THEN
            CASE WHEN json_type(activity.payload_json, '$.taskId') = 'text'
              AND length(json_extract(activity.payload_json, '$.taskId')) BETWEEN 1 AND 512
              AND length(CAST(json_extract(activity.payload_json, '$.taskId') AS BLOB)) BETWEEN 1 AND 1536
              THEN json_extract(activity.payload_json, '$.taskId') END
          END AS work_id
          FROM recent_activity_ids AS recent
          CROSS JOIN projection_thread_activities AS activity
          WHERE activity.activity_id = recent.activity_id
            AND substr(activity.kind, 1, 5) = 'task.'
            AND CASE WHEN json_valid(activity.payload_json) THEN
              json_extract(activity.payload_json, '$.nativeWorkRuntimeId') = (
                SELECT subagent_runtime_id FROM projection_thread_sessions WHERE thread_id = ${threadId})
              OR json_extract(activity.payload_json, '$.individualTaskControl.runtimeId') = (
                SELECT subagent_runtime_id FROM projection_thread_sessions WHERE thread_id = ${threadId})
              OR json_extract(activity.payload_json, '$.subagent.runtimeId') = (
                SELECT subagent_runtime_id FROM projection_thread_sessions WHERE thread_id = ${threadId})
            ELSE 0 END
          UNION
          SELECT CASE WHEN json_valid(activity.payload_json) THEN
            CASE WHEN json_type(activity.payload_json, '$.subagent.threadId') = 'text'
              AND length(json_extract(activity.payload_json, '$.subagent.threadId')) BETWEEN 1 AND 512
              AND length(CAST(json_extract(activity.payload_json, '$.subagent.threadId') AS BLOB)) BETWEEN 1 AND 1536
              THEN json_extract(activity.payload_json, '$.subagent.threadId') END
          END AS work_id
          FROM recent_activity_ids AS recent
          CROSS JOIN projection_thread_activities AS activity
          WHERE activity.activity_id = recent.activity_id
            AND substr(activity.kind, 1, 5) = 'task.'
            AND CASE WHEN json_valid(activity.payload_json) THEN
              json_extract(activity.payload_json, '$.nativeWorkRuntimeId') = (
                SELECT subagent_runtime_id FROM projection_thread_sessions WHERE thread_id = ${threadId})
              OR json_extract(activity.payload_json, '$.individualTaskControl.runtimeId') = (
                SELECT subagent_runtime_id FROM projection_thread_sessions WHERE thread_id = ${threadId})
              OR json_extract(activity.payload_json, '$.subagent.runtimeId') = (
                SELECT subagent_runtime_id FROM projection_thread_sessions WHERE thread_id = ${threadId})
            ELSE 0 END
        ),
        retained_native_agent_identity_keys AS (
          SELECT work_id FROM recent_native_agent_identity_keys WHERE work_id IS NOT NULL
          UNION
          SELECT child_id AS work_id FROM retained_global_subagent_identities
          UNION
          SELECT child_id AS work_id FROM retained_current_turn_subagent_identities
        ),
        retained_native_agent_start_anchors AS MATERIALIZED (
          -- Binding rows persist after completion. Retain their payloads only
          -- for identities the existing bounded detail lanes already selected,
          -- rather than reopening every completed native start in this runtime.
          -- source_current=1 already means a checked active owner or one of
          -- these selected identities. Inactive unselected metadata is state2
          -- and cannot expand the payload set or masquerade as a live start.
          SELECT activity_id, owning_activity_id FROM native_agent_start_anchors
        ),
        retained_activity_ids AS (
          SELECT activity_id
          FROM recent_activity_ids
          UNION
          SELECT activity_id FROM retained_pending_request_heads
          UNION
          SELECT activity_id FROM retained_request_terminal_ids
          UNION
          SELECT activity_id FROM retained_mcp_question_notice_ids
          UNION
          SELECT activity_id FROM retained_subagent_limit_notice_ids
          UNION
          SELECT activity_id FROM retained_steer_receipt_ids
          UNION
          SELECT work.activity_id
          FROM current_live_work_heads AS work WHERE work.active = 1
          UNION
          SELECT activity_id FROM retained_native_agent_start_anchors
          UNION
          -- Keep a selected start and its head together so an old start
          -- cannot revive completed work outside the ordinary activity tail.
          SELECT owning_activity_id FROM retained_native_agent_start_anchors
          UNION
          SELECT activity_id
          FROM latest_task_plan_activity_id
          UNION
          SELECT activity_id
          FROM latest_turn_configuration_activity_id
          UNION
          SELECT activity_id
          FROM latest_recovery_presentation_activity_id
          UNION
          SELECT activity_id
          FROM global_subagent_lifecycle_activity_ids
          UNION
          SELECT activity_id
          FROM latest_current_turn_subagent_lifecycle_activity_ids
        )
        SELECT *
        FROM (
          SELECT
            activities.activity_id AS "activityId",
            activities.thread_id AS "threadId",
            activities.turn_id AS "turnId",
            activities.tone,
            activities.kind,
            activities.summary,
            activities.payload_json AS "payload",
            CASE WHEN subagent_hydration.complete = 1 THEN COALESCE(
              (
                SELECT source.sequence
                FROM projection_subagent_lifecycle_sources AS source
                WHERE source.activity_id = activities.activity_id
                  AND source.sequence_known = 1
                LIMIT 1
              ),
              activities.sequence
            ) ELSE activities.sequence END AS sequence,
            activities.created_at AS "createdAt",
            CASE WHEN subagent_hydration.complete = 1 THEN
              CASE WHEN (
                SELECT COUNT(*) FROM global_subagent_identity_heads
              ) > ${MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN} THEN 1 ELSE 0 END
            ELSE
              CASE WHEN (
                SELECT COUNT(*) FROM current_turn_subagent_identities
              ) > ${MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN} THEN 1 ELSE 0 END
            END AS "subagentRetentionTruncated",
            subagent_hydration.complete AS "subagentRetentionHydrated",
            CASE WHEN EXISTS (
              SELECT 1 FROM pending_request_heads AS pending
              WHERE pending.activity_id NOT IN (SELECT activity_id FROM recent_activity_ids)
                AND pending.activity_id NOT IN (SELECT activity_id FROM retained_pending_request_heads)
            ) THEN 1 ELSE 0 END
              AS "pendingRequestRetentionTruncated"
          -- Keep the bounded retained-id set outermost. Mature sqlite_stat1
          -- estimates can otherwise reorder this join into a synchronous scan
          -- of the entire activity primary-key index before probing retained.
          FROM retained_activity_ids AS retained
          CROSS JOIN projection_thread_activities AS activities
            INDEXED BY sqlite_autoindex_projection_thread_activities_1
          CROSS JOIN subagent_hydration
          WHERE activities.activity_id = retained.activity_id
        ) AS retained_activities
        ORDER BY
          CASE WHEN sequence IS NULL THEN 0 ELSE 1 END ASC,
          sequence ASC,
          "createdAt" ASC,
          "activityId" ASC
      `,
  });

  /**
   * Match the same null-first total order used by both snapshots and pages.
   * Never resolve the cursor id to a mutable row: Claude disclosed summaries
   * deliberately replace their prior projection at a newer ledger sequence.
   * The tuple is only a read filter, and every caller below still binds both
   * exact thread and native turn before applying this predicate.
   */
  const activityBeforePredicate = (
    before: typeof OrchestrationThreadActivityCursor.Encoded | undefined,
  ) => {
    if (before === undefined) return sql`1 = 1`;
    const earlierTie = sql`(created_at < ${before.createdAt} OR
      (created_at = ${before.createdAt} AND activity_id < ${before.activityId}))`;
    return before.sequence === null
      ? sql`sequence IS NULL AND ${earlierTie}`
      : sql`(sequence IS NULL OR sequence < ${before.sequence} OR
          (sequence = ${before.sequence} AND ${earlierTie}))`;
  };

  // Exact retained snapshot identities narrow all three earlier-work queries
  // alike. In particular, a configuration retained before the raw tail must
  // not create a disclosure whose reader then removes its only duplicate.
  // Bind the values as SQL parameters inside the existing thread/turn range.
  const trimCharacters = sql.unsafe(ecmaTrimCharacters);
  const itemId = sql`CASE WHEN json_type(payload_json, '$.itemId') = 'text'
    THEN trim(json_extract(payload_json, '$.itemId'), ${trimCharacters}) END`;
  const toolId = sql`COALESCE(NULLIF(CASE
    WHEN json_type(payload_json, '$.data.toolCallId') = 'text'
    THEN trim(json_extract(payload_json, '$.data.toolCallId'), ${trimCharacters}) END, ''), ${itemId})`;
  const taskToolId = sql`CASE WHEN json_type(payload_json, '$.workLogToolCallId') = 'text'
    THEN trim(json_extract(payload_json, '$.workLogToolCallId'), ${trimCharacters}) END`;
  const workLogRanges = makeWorkLogRangeQuery(sql, {
    historicalWorkLogActivityPredicate,
    itemId,
    toolId,
    taskToolId,
  });

  const excludedActivityPredicate = (
    ids: ReadonlyArray<string> | undefined,
    turnId: string,
    excludeTurnStartAck: boolean | undefined,
    operations: ReadonlyArray<WorkLogOperationIdentity> | undefined,
  ) => {
    const tools = operations?.filter((operation) => operation.kind === "tool").map(({ id }) => id);
    const summaries = operations
      ?.filter((operation) => operation.kind === "summary")
      .map(({ id }) => id);
    // These are static application-owned expressions. Values remain bound,
    // and native identity never widens the authenticated thread/turn range.
    // Match readWorkLogOperationIdentity: a nonblank explicit toolCallId wins
    // over itemId, with the exact ECMAScript trim set. Invalid/nonmatching ids
    // cannot borrow a valid fallback's exclusion or hide unidentified work.
    return sql.and([
      ids?.length ? sql`activity_id NOT IN ${sql.in(ids)}` : sql`1 = 1`,
      tools?.length
        ? sql`NOT ((kind IN ('tool.started', 'tool.updated', 'tool.completed')
            AND COALESCE(${toolId} IN ${sql.in(tools)}, 0)) OR
            (kind IN ('task.started', 'task.progress', 'task.completed')
            AND COALESCE(${taskToolId} IN ${sql.in(tools)}, 0)))`
        : sql`1 = 1`,
      summaries?.length
        ? sql`NOT (kind = 'reasoning.summary' AND COALESCE(${itemId} IN ${sql.in(summaries)}, 0))`
        : sql`1 = 1`,
      // Match the renderer's exact configured-turn suppression even after the
      // separate ACK row leaves the live tail. Keep legacy ACKs eligible when
      // accepted Codex settings are absent, malformed or from another turn.
      excludeTurnStartAck
        ? sql`NOT (kind = 'task.progress' AND COALESCE(json_extract(payload_json, '$.taskId'), '') = ${`codex-turn-start:${turnId}`})`
        : sql`1 = 1`,
    ]);
  };

  // Only explicitly opened pages resolve their bounded selected ids to full
  // payloads. Keep the exact owner checks on this second lookup as well.
  const listWorkRangeActivities = SqlSchema.findAll({
    Request: Schema.Struct({
      threadId: ThreadId,
      turnId: TurnId,
      ids: Schema.Array(ProjectionThreadActivity.fields.activityId),
    }),
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, turnId, ids }) => sql`
      SELECT activity_id AS "activityId", thread_id AS "threadId", turn_id AS "turnId",
        tone, kind, summary, payload_json AS "payload", sequence, created_at AS "createdAt"
      FROM projection_thread_activities INDEXED BY sqlite_autoindex_projection_thread_activities_1
      WHERE activity_id IN ${sql.in(ids)} AND thread_id = ${threadId} AND turn_id = ${turnId}
      ORDER BY created_at, sequence, activity_id
    `,
  });

  const countThreadActivityRowsByTurn = SqlSchema.findOne({
    Request: ThreadTurnActivityPageLookupInput,
    Result: CountRowSchema,
    execute: ({
      threadId,
      turnId,
      before,
      excludeActivityIds,
      excludeTurnStartAck,
      excludeOperations,
    }) =>
      sql`
        SELECT COUNT(*) AS "count"
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
          AND turn_id = ${turnId}
          AND ${activityBeforePredicate(before)}
          AND ${excludedActivityPredicate(excludeActivityIds, turnId, excludeTurnStartAck, excludeOperations)}
          AND ${historicalWorkLogActivityPredicate}
      `,
  });

  // A historical batch has at most 256 turns. Drive the lookup from those
  // exact candidates so SQLite can seek the (thread_id, turn_id) index and
  // stop at the first displayable row for each. Grouping the activity table
  // would have to inspect every matching row even in a very long turn.
  // Bind both values in each pair. Returning only the position keeps opaque
  // ids out of the result and lets the caller restore order without a sort.
  const listHistoricalWorkLogPositions = SqlSchema.findAll({
    Request: OrchestrationThreadTurnWorkLogPresenceInput,
    Result: Schema.Struct({ turnIndex: NonNegativeInt }),
    execute: ({ threadId, turnIds }) =>
      sql`
        WITH requested(turn_index, requested_turn_id) AS (
          VALUES ${sql.csv(turnIds.map((id, index) => sql`(${index}, ${id})`))}
        )
        SELECT requested.turn_index AS "turnIndex"
        FROM requested
        WHERE EXISTS (
          SELECT 1
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
            AND turn_id = requested.requested_turn_id
            AND ${historicalWorkLogActivityPredicate}
          LIMIT 1
        )
      `,
  });

  const findThreadTurnWorkLogPresence = SqlSchema.findOne({
    Request: ThreadTurnLookupInput,
    Result: WorkLogPresenceRowSchema,
    execute: ({
      threadId,
      turnId,
      before,
      excludeActivityIds,
      excludeTurnStartAck,
      excludeOperations,
    }) =>
      sql`
        SELECT EXISTS(
          SELECT 1
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
            AND turn_id = ${turnId}
            AND ${activityBeforePredicate(before)}
            AND ${excludedActivityPredicate(excludeActivityIds, turnId, excludeTurnStartAck, excludeOperations)}
            AND ${historicalWorkLogActivityPredicate}
          LIMIT 1
        ) AS "hasWorkLog"
      `,
  });

  const findThreadTurnSubagentActivityPresence = SqlSchema.findOne({
    Request: ThreadTurnSubagentLookupInput,
    Result: SubagentActivityPresenceRowSchema,
    execute: ({ threadId, turnId, subagentId, historyId }) =>
      sql`
        SELECT EXISTS(
          SELECT 1
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
            AND turn_id = ${turnId}
            AND kind IN ('task.started', 'task.progress', 'task.completed')
            AND json_type(payload_json, '$.subagent.threadId') = 'text'
            AND json_extract(payload_json, '$.subagent.threadId') = ${subagentId}
            AND (
              ${historyId ?? null} IS NULL
              OR (
                json_type(payload_json, '$.subagent.historyId') = 'text'
                AND json_extract(payload_json, '$.subagent.historyId') = ${historyId ?? null}
              )
            )
          LIMIT 1
        ) AS "hasSubagentActivity"
      `,
  });

  const listThreadActivityRowsByTurnPage = SqlSchema.findAll({
    Request: ThreadTurnActivityPageLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({
      threadId,
      turnId,
      offset,
      limit,
      before,
      excludeActivityIds,
      excludeTurnStartAck,
      excludeOperations,
    }) => {
      // Keyset mode reads the nearest older bounded page, then the service
      // reverses those rows back to ordinary chronological display. Legacy
      // historical readers keep their existing ascending offset behavior.
      const order =
        before === undefined
          ? sql`CASE WHEN sequence IS NULL THEN 0 ELSE 1 END ASC,
              sequence ASC, created_at ASC, activity_id ASC`
          : sql`CASE WHEN sequence IS NULL THEN 0 ELSE 1 END DESC,
              sequence DESC, created_at DESC, activity_id DESC`;
      return sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
          AND turn_id = ${turnId}
          AND ${activityBeforePredicate(before)}
          AND ${excludedActivityPredicate(excludeActivityIds, turnId, excludeTurnStartAck, excludeOperations)}
          AND ${historicalWorkLogActivityPredicate}
        ORDER BY ${order}
        LIMIT ${limit}
        OFFSET ${offset}
      `;
    },
  });

  const getThreadSessionRowByThread = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          status,
          provider_name AS "providerName",
          provider_instance_id AS "providerInstanceId",
          runtime_mode AS "runtimeMode",
          max_concurrent_subagents AS "maxConcurrentSubagents",
          subagent_runtime_id AS "subagentRuntimeId",
          max_concurrent_subagents_known AS "maxConcurrentSubagentsKnown",
          codex_context_window_override AS "codexContextWindowOverride",
          codex_context_window_override_known AS "codexContextWindowOverrideKnown",
          codex_auto_compact_token_limit AS "codexAutoCompactTokenLimit",
          codex_auto_compact_token_limit_known AS "codexAutoCompactTokenLimitKnown",
          active_turn_id AS "activeTurnId",
          last_error AS "lastError",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        WHERE thread_id = ${threadId}
        LIMIT 1
      `,
  });

  const getThreadGoalRowByThread = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadGoalDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          objective,
          status,
          token_budget AS "tokenBudget",
          tokens_used AS "tokensUsed",
          time_used_seconds AS "timeUsedSeconds",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_goals
        WHERE thread_id = ${threadId}
        LIMIT 1
      `,
  });

  const getLatestTurnRowByThread = SqlSchema.findOneOption({
    Request: Schema.Struct({
      threadId: ThreadId,
      includeArchived: Schema.Boolean,
    }),
    Result: ProjectionLatestTurnDbRowSchema,
    execute: ({ threadId, includeArchived }) =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
          ${includeArchived ? sql`` : sql`AND threads.archived_at IS NULL`}
        LIMIT 1
      `,
  });

  // Both a baseline and the full history must ignore partially projected
  // checkpoints. A completed turn alone is not a checkpoint. Conversely a
  // provider placeholder with its own completion timestamp still counts.
  const completeCheckpoint = sql`
    checkpoint_turn_count IS NOT NULL
    AND checkpoint_ref IS NOT NULL
    AND checkpoint_status IS NOT NULL
    AND checkpoint_files_json IS NOT NULL
    AND COALESCE(checkpoint_completed_at, completed_at) IS NOT NULL
  `;

  const listCheckpointRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionCheckpointDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          assistant_message_id AS "assistantMessageId",
          COALESCE(checkpoint_completed_at, completed_at) AS "completedAt"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND ${completeCheckpoint}
        ORDER BY checkpoint_turn_count ASC
      `,
  });

  const getSnapshot: ProjectionSnapshotQueryShape["getSnapshot"] = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listProjects:query",
                "ProjectionSnapshotQuery.getSnapshot:listProjects:decodeRows",
              ),
            ),
          ),
          listThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreads:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreads:decodeRows",
              ),
            ),
          ),
          listThreadMessageRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadMessages:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadMessages:decodeRows",
              ),
            ),
          ),
          listThreadProposedPlanRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadProposedPlans:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadProposedPlans:decodeRows",
              ),
            ),
          ),
          listThreadActivityRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadActivities:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadActivities:decodeRows",
              ),
            ),
          ),
          listThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadSessions:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listThreadGoalRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadGoals:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadGoals:decodeRows",
              ),
            ),
          ),
          listCheckpointRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listCheckpoints:query",
                "ProjectionSnapshotQuery.getSnapshot:listCheckpoints:decodeRows",
              ),
            ),
          ),
          listLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listLatestTurns:query",
                "ProjectionSnapshotQuery.getSnapshot:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listProjectionState:query",
                "ProjectionSnapshotQuery.getSnapshot:listProjectionState:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(
          ([
            projectRows,
            threadRows,
            messageRows,
            proposedPlanRows,
            activityRows,
            sessionRows,
            goalRows,
            checkpointRows,
            latestTurnRows,
            stateRows,
          ]) =>
            Effect.gen(function* () {
              const organizationByThread = yield* readThreadOrganization(sql, null).pipe(
                Effect.mapError(
                  toPersistenceSqlError("ProjectionSnapshotQuery.organization:query"),
                ),
              );
              const lastReadByThread = yield* readThreadLastReadAt(sql, null).pipe(
                Effect.mapError(
                  toPersistenceSqlError("ProjectionSnapshotQuery.getSnapshot:lastReadAt:query"),
                ),
              );
              const followUpStatesByThread = yield* readThreadFollowUpStates(sql, null);
              const messagesByThread = new Map<string, Array<OrchestrationMessage>>();
              const proposedPlansByThread = new Map<string, Array<OrchestrationProposedPlan>>();
              const activitiesByThread = new Map<string, Array<OrchestrationThreadActivity>>();
              const checkpointsByThread = new Map<string, Array<OrchestrationCheckpointSummary>>();
              const sessionsByThread = new Map<string, OrchestrationSession>();
              const goalsByThread = new Map<string, ProviderThreadGoal>();
              const latestTurnByThread = new Map<string, OrchestrationLatestTurn>();

              let updatedAt: string | null = null;

              for (const row of projectRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of threadRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of stateRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }

              for (const row of messageRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }

              for (const row of dedupeCodexSnapshotAssistantMessages(messageRows)) {
                const threadMessages = messagesByThread.get(row.threadId) ?? [];
                threadMessages.push({
                  id: row.messageId,
                  role: row.role,
                  text: row.text,
                  ...(row.attachments !== null ? { attachments: row.attachments } : {}),
                  turnId: row.turnId,
                  ...(row.originatingTurn ? { originatingTurn: row.originatingTurn } : {}),
                  streaming: row.isStreaming === 1,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                });
                messagesByThread.set(row.threadId, threadMessages);
              }

              for (const row of proposedPlanRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
                const threadProposedPlans = proposedPlansByThread.get(row.threadId) ?? [];
                threadProposedPlans.push({
                  id: row.planId,
                  turnId: row.turnId,
                  planMarkdown: row.planMarkdown,
                  implementedAt: row.implementedAt,
                  implementationThreadId: row.implementationThreadId,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                });
                proposedPlansByThread.set(row.threadId, threadProposedPlans);
              }

              for (const row of activityRows) {
                updatedAt = maxIso(updatedAt, row.createdAt);
                const threadActivities = activitiesByThread.get(row.threadId) ?? [];
                threadActivities.push({
                  id: row.activityId,
                  tone: row.tone,
                  kind: row.kind,
                  summary: row.summary,
                  payload: row.payload,
                  turnId: row.turnId,
                  ...(row.sequence !== null ? { sequence: row.sequence } : {}),
                  createdAt: row.createdAt,
                });
                activitiesByThread.set(row.threadId, threadActivities);
              }

              for (const row of checkpointRows) {
                updatedAt = maxIso(updatedAt, row.completedAt);
                const threadCheckpoints = checkpointsByThread.get(row.threadId) ?? [];
                threadCheckpoints.push({
                  turnId: row.turnId,
                  checkpointTurnCount: row.checkpointTurnCount,
                  checkpointRef: row.checkpointRef,
                  status: row.status,
                  files: row.files,
                  assistantMessageId: row.assistantMessageId,
                  completedAt: row.completedAt,
                });
                checkpointsByThread.set(row.threadId, threadCheckpoints);
              }

              for (const row of latestTurnRows) {
                updatedAt = maxIso(updatedAt, row.requestedAt);
                if (row.startedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.startedAt);
                }
                if (row.completedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.completedAt);
                }
                if (latestTurnByThread.has(row.threadId)) {
                  continue;
                }
                latestTurnByThread.set(row.threadId, {
                  turnId: row.turnId,
                  state:
                    row.state === "error"
                      ? "error"
                      : row.state === "interrupted"
                        ? "interrupted"
                        : row.state === "completed"
                          ? "completed"
                          : "running",
                  requestedAt: row.requestedAt,
                  startedAt: row.startedAt,
                  completedAt: row.completedAt,
                  assistantMessageId: row.assistantMessageId,
                  ...(row.sourceProposedPlanThreadId !== null && row.sourceProposedPlanId !== null
                    ? {
                        sourceProposedPlan: {
                          threadId: row.sourceProposedPlanThreadId,
                          planId: row.sourceProposedPlanId,
                        },
                      }
                    : {}),
                });
              }

              for (const row of sessionRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
                sessionsByThread.set(
                  row.threadId,
                  mapSessionRowForThread(row, latestTurnByThread.get(row.threadId) ?? null),
                );
              }
              for (const row of goalRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
                goalsByThread.set(row.threadId, row);
              }

              const repositoryIdentities = yield* resolveRepositoryIdentitiesForProjects(
                projectRows,
                { includeDeleted: true },
              );

              const projects: ReadonlyArray<OrchestrationProject> = projectRows.map((row) => ({
                id: row.projectId,
                title: row.title,
                workspaceRoot: row.workspaceRoot,
                additionalWorkspaceRoots: row.additionalWorkspaceRoots,
                repositoryIdentity: repositoryIdentities.get(row.projectId) ?? null,
                defaultModelSelection: row.defaultModelSelection,
                scripts: row.scripts,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                deletedAt: row.deletedAt,
              }));

              const threads: ReadonlyArray<OrchestrationThread> = threadRows.map((row) => ({
                id: row.threadId,
                projectId: row.projectId,
                title: row.title,
                modelSelection: row.modelSelection,
                ...(row.subagentLimits !== undefined ? { subagentLimits: row.subagentLimits } : {}),
                ...(row.codexContextWindowOverride !== undefined
                  ? { codexContextWindowOverride: row.codexContextWindowOverride }
                  : {}),
                ...(row.codexPostTurnPercent !== undefined
                  ? { codexPostTurnPercent: row.codexPostTurnPercent }
                  : {}),
                runtimeMode: row.runtimeMode,
                interactionMode: row.interactionMode,
                branch: row.branch,
                worktreePath: row.worktreePath,
                latestTurn: latestTurnByThread.get(row.threadId) ?? null,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                lastReadAt: lastReadByThread.get(row.threadId) ?? null,
                archivedAt: row.archivedAt,
                deletedAt: row.deletedAt,
                messages: messagesByThread.get(row.threadId) ?? [],
                proposedPlans: proposedPlansByThread.get(row.threadId) ?? [],
                activities: activitiesByThread.get(row.threadId) ?? [],
                // The complete legacy read model carries every activity; the
                // bounded-detail omission budget does not apply to this path.
                pendingRequestRetentionTruncated: false,
                checkpoints: checkpointsByThread.get(row.threadId) ?? [],
                session: sessionsByThread.get(row.threadId) ?? null,
                goal: goalsByThread.get(row.threadId) ?? null,
                ...threadOrganizationFields(organizationByThread.get(row.threadId)),
                ...threadFollowUpFields(followUpStatesByThread.get(row.threadId)),
              }));

              const snapshot = {
                snapshotSequence: computeSnapshotSequence(stateRows),
                projects,
                threads,
                updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
              };

              return yield* decodeReadModel(snapshot).pipe(
                Effect.mapError(
                  toPersistenceDecodeError("ProjectionSnapshotQuery.getSnapshot:decodeReadModel"),
                ),
              );
            }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getSnapshot:query")(error);
        }),
      );

  const getCommandReadModel: ProjectionSnapshotQueryShape["getCommandReadModel"] = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listProjects:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listProjects:decodeRows",
              ),
            ),
          ),
          listThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreads:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreads:decodeRows",
              ),
            ),
          ),
          listThreadProposedPlanRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadProposedPlans:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadProposedPlans:decodeRows",
              ),
            ),
          ),
          listThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadSessions:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listThreadGoalRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadGoals:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadGoals:decodeRows",
              ),
            ),
          ),
          listLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listLatestTurns:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listProjectionState:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listProjectionState:decodeRows",
              ),
            ),
          ),
          readThreadOrganization(sql, null).pipe(
            Effect.mapError(
              toPersistenceSqlError(
                "ProjectionSnapshotQuery.getCommandReadModel:organization:query",
              ),
            ),
          ),
          readAllThreadGroups(sql).pipe(
            Effect.mapError(
              toPersistenceSqlError("ProjectionSnapshotQuery.getCommandReadModel:groups:query"),
            ),
          ),
          readThreadFollowUpStates(sql, null),
          readThreadLastReadAt(sql, null).pipe(
            Effect.mapError(
              toPersistenceSqlError("ProjectionSnapshotQuery.getCommandReadModel:lastReadAt:query"),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(
          ([
            projectRows,
            threadRows,
            proposedPlanRows,
            sessionRows,
            goalRows,
            latestTurnRows,
            stateRows,
            organizationByThread,
            threadGroupRecords,
            followUpStatesByThread,
            lastReadByThread,
          ]) =>
            Effect.sync(() => {
              let updatedAt: string | null = null;
              const projects: OrchestrationProject[] = [];
              const threads: OrchestrationThread[] = [];

              for (let index = 0; index < projectRows.length; index += 1) {
                const row = projectRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
                projects.push({
                  id: row.projectId,
                  title: row.title,
                  workspaceRoot: row.workspaceRoot,
                  additionalWorkspaceRoots: row.additionalWorkspaceRoots,
                  defaultModelSelection: row.defaultModelSelection,
                  scripts: row.scripts,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                  deletedAt: row.deletedAt,
                });
              }
              for (let index = 0; index < threadRows.length; index += 1) {
                const row = threadRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (let index = 0; index < proposedPlanRows.length; index += 1) {
                const row = proposedPlanRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (let index = 0; index < sessionRows.length; index += 1) {
                const row = sessionRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (let index = 0; index < latestTurnRows.length; index += 1) {
                const row = latestTurnRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.requestedAt);
                if (row.startedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.startedAt);
                }
                if (row.completedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.completedAt);
                }
              }
              for (let index = 0; index < stateRows.length; index += 1) {
                const row = stateRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }

              const latestTurnByThread = new Map<string, OrchestrationLatestTurn>();
              for (let index = 0; index < latestTurnRows.length; index += 1) {
                const row = latestTurnRows[index];
                if (!row) {
                  continue;
                }
                latestTurnByThread.set(row.threadId, mapLatestTurn(row));
              }
              const proposedPlansByThread = new Map<string, Array<OrchestrationProposedPlan>>();
              const sessionByThread = new Map<string, OrchestrationSession>();
              const goalByThread = new Map<string, ProviderThreadGoal>();

              for (let index = 0; index < sessionRows.length; index += 1) {
                const row = sessionRows[index];
                if (!row) {
                  continue;
                }
                sessionByThread.set(
                  row.threadId,
                  mapSessionRowForThread(row, latestTurnByThread.get(row.threadId) ?? null),
                );
              }
              for (let index = 0; index < goalRows.length; index += 1) {
                const row = goalRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
                goalByThread.set(row.threadId, row);
              }

              for (let index = 0; index < proposedPlanRows.length; index += 1) {
                const row = proposedPlanRows[index];
                if (!row) {
                  continue;
                }
                const threadProposedPlans = proposedPlansByThread.get(row.threadId) ?? [];
                threadProposedPlans.push(mapProposedPlanRow(row));
                proposedPlansByThread.set(row.threadId, threadProposedPlans);
              }

              for (let index = 0; index < threadRows.length; index += 1) {
                const row = threadRows[index];
                if (!row) {
                  continue;
                }
                threads.push({
                  id: row.threadId,
                  projectId: row.projectId,
                  title: row.title,
                  modelSelection: row.modelSelection,
                  ...(row.subagentLimits !== undefined
                    ? { subagentLimits: row.subagentLimits }
                    : {}),
                  ...(row.codexContextWindowOverride !== undefined
                    ? { codexContextWindowOverride: row.codexContextWindowOverride }
                    : {}),
                  ...(row.codexPostTurnPercent !== undefined
                    ? { codexPostTurnPercent: row.codexPostTurnPercent }
                    : {}),
                  runtimeMode: row.runtimeMode,
                  interactionMode: row.interactionMode,
                  branch: row.branch,
                  worktreePath: row.worktreePath,
                  latestTurn: latestTurnByThread.get(row.threadId) ?? null,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                  lastReadAt: lastReadByThread.get(row.threadId) ?? null,
                  archivedAt: row.archivedAt,
                  deletedAt: row.deletedAt,
                  messages: [],
                  proposedPlans: proposedPlansByThread.get(row.threadId) ?? [],
                  activities: [],
                  checkpoints: [],
                  session: sessionByThread.get(row.threadId) ?? null,
                  goal: goalByThread.get(row.threadId) ?? null,
                  ...threadOrganizationFields(organizationByThread.get(row.threadId)),
                  ...threadFollowUpFields(followUpStatesByThread.get(row.threadId)),
                });
              }

              return {
                snapshotSequence: computeSnapshotSequence(stateRows),
                projects,
                threads,
                threadGroups: threadGroupRecords,
                updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
              } satisfies OrchestrationReadModel;
            }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getCommandReadModel:query")(error);
        }),
      );

  const getShellSnapshot: ProjectionSnapshotQueryShape["getShellSnapshot"] = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listProjects:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listProjects:decodeRows",
              ),
            ),
          ),
          listActiveThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listThreads:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listThreads:decodeRows",
              ),
            ),
          ),
          listActiveThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listThreadSessions:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listActiveLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listLatestTurns:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listProjectionState:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listProjectionState:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(([projectRows, threadRows, sessionRows, latestTurnRows, stateRows]) =>
          Effect.gen(function* () {
            const liveWorkByThread = yield* readLiveWorkSummaries(null);
            const organizationByThread = yield* readThreadOrganization(sql, null).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.organization:query")),
            );
            const ownedGroupsByThread = yield* readLiveGroupSummaries(sql, null).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.ownedGroups:query")),
            );
            const lastReadByThread = yield* readThreadLastReadAt(sql, null).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.lastReadAt:query")),
            );
            let updatedAt: string | null = null;
            for (const row of projectRows) {
              updatedAt = maxIso(updatedAt, row.updatedAt);
            }
            for (const row of threadRows) {
              updatedAt = maxIso(updatedAt, row.updatedAt);
            }
            for (const row of sessionRows) {
              updatedAt = maxIso(updatedAt, row.updatedAt);
            }
            for (const row of latestTurnRows) {
              updatedAt = maxIso(updatedAt, row.requestedAt);
              if (row.startedAt !== null) {
                updatedAt = maxIso(updatedAt, row.startedAt);
              }
              if (row.completedAt !== null) {
                updatedAt = maxIso(updatedAt, row.completedAt);
              }
            }
            for (const row of stateRows) {
              updatedAt = maxIso(updatedAt, row.updatedAt);
            }

            const repositoryIdentities = yield* resolveRepositoryIdentitiesForProjects(projectRows);
            const latestTurnByThread = new Map(
              latestTurnRows.map((row) => [row.threadId, mapLatestTurn(row)] as const),
            );
            const sessionByThread = new Map(
              sessionRows.map(
                (row) =>
                  [
                    row.threadId,
                    mapSessionRowForThread(row, latestTurnByThread.get(row.threadId) ?? null),
                  ] as const,
              ),
            );

            const snapshot = {
              snapshotSequence: computeSnapshotSequence(stateRows),
              projects: projectRows
                .filter((row) => row.deletedAt === null)
                .map((row) =>
                  mapProjectShellRow(row, repositoryIdentities.get(row.projectId) ?? null),
                ),
              threads: threadRows
                .filter((row) => row.deletedAt === null)
                .map((row): OrchestrationThreadShell => ({
                  id: row.threadId,
                  projectId: row.projectId,
                  title: row.title,
                  modelSelection: row.modelSelection,
                  ...(row.subagentLimits !== undefined
                    ? { subagentLimits: row.subagentLimits }
                    : {}),
                  ...(row.codexContextWindowOverride !== undefined
                    ? { codexContextWindowOverride: row.codexContextWindowOverride }
                    : {}),
                  ...(row.codexPostTurnPercent !== undefined
                    ? { codexPostTurnPercent: row.codexPostTurnPercent }
                    : {}),
                  runtimeMode: row.runtimeMode,
                  interactionMode: row.interactionMode,
                  branch: row.branch,
                  worktreePath: row.worktreePath,
                  latestTurn: latestTurnByThread.get(row.threadId) ?? null,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                  lastReadAt: lastReadByThread.get(row.threadId) ?? null,
                  archivedAt: row.archivedAt,
                  deletedAt: row.deletedAt,
                  session: sessionByThread.get(row.threadId) ?? null,
                  latestUserMessageAt: row.latestUserMessageAt,
                  hasPendingApprovals: row.pendingApprovalCount > 0,
                  hasPendingUserInput: row.pendingUserInputCount > 0,
                  hasActionableProposedPlan: row.hasActionableProposedPlan > 0,
                  ...(liveWorkByThread.get(row.threadId)
                    ? { liveWork: liveWorkByThread.get(row.threadId)! }
                    : {}),
                  ...threadShellOrganizationFields(
                    organizationByThread.get(row.threadId),
                    ownedGroupsByThread.get(row.threadId),
                  ),
                })),
              updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
            };

            return yield* decodeShellSnapshot(snapshot).pipe(
              Effect.mapError(
                toPersistenceDecodeError(
                  "ProjectionSnapshotQuery.getShellSnapshot:decodeShellSnapshot",
                ),
              ),
            );
          }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getShellSnapshot:query")(error);
        }),
      );

  const getArchivedShellSnapshot: ProjectionSnapshotQueryShape["getArchivedShellSnapshot"] = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjects:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjects:decodeRows",
              ),
            ),
          ),
          listArchivedThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreads:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreads:decodeRows",
              ),
            ),
          ),
          listArchivedThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreadSessions:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listArchivedLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listLatestTurns:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjectionState:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjectionState:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(([projectRows, threadRows, sessionRows, latestTurnRows, stateRows]) =>
          Effect.gen(function* () {
            const liveWorkByThread = yield* readLiveWorkSummaries(null);
            const organizationByThread = yield* readThreadOrganization(sql, null).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.organization:query")),
            );
            const ownedGroupsByThread = yield* readLiveGroupSummaries(sql, null).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.ownedGroups:query")),
            );
            const lastReadByThread = yield* readThreadLastReadAt(sql, null).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.lastReadAt:query")),
            );
            let updatedAt: string | null = null;
            for (const row of projectRows) {
              updatedAt = maxIso(updatedAt, row.updatedAt);
            }
            for (const row of threadRows) {
              updatedAt = maxIso(updatedAt, row.updatedAt);
            }
            for (const row of sessionRows) {
              updatedAt = maxIso(updatedAt, row.updatedAt);
            }
            for (const row of latestTurnRows) {
              updatedAt = maxIso(updatedAt, row.requestedAt);
              if (row.startedAt !== null) {
                updatedAt = maxIso(updatedAt, row.startedAt);
              }
              if (row.completedAt !== null) {
                updatedAt = maxIso(updatedAt, row.completedAt);
              }
            }
            for (const row of stateRows) {
              updatedAt = maxIso(updatedAt, row.updatedAt);
            }

            const activeProjectIds = new Set(threadRows.map((row) => row.projectId));
            const repositoryIdentities = yield* resolveRepositoryIdentitiesForProjects(
              projectRows.filter((row) => activeProjectIds.has(row.projectId)),
            );
            const latestTurnByThread = new Map(
              latestTurnRows.map((row) => [row.threadId, mapLatestTurn(row)] as const),
            );
            const sessionByThread = new Map(
              sessionRows.map(
                (row) =>
                  [
                    row.threadId,
                    mapSessionRowForThread(row, latestTurnByThread.get(row.threadId) ?? null),
                  ] as const,
              ),
            );

            const snapshot = {
              snapshotSequence: computeSnapshotSequence(stateRows),
              projects: projectRows
                .filter((row) => row.deletedAt === null && activeProjectIds.has(row.projectId))
                .map((row) =>
                  mapProjectShellRow(row, repositoryIdentities.get(row.projectId) ?? null),
                ),
              threads: threadRows.map((row): OrchestrationThreadShell => ({
                id: row.threadId,
                projectId: row.projectId,
                title: row.title,
                modelSelection: row.modelSelection,
                ...(row.subagentLimits !== undefined ? { subagentLimits: row.subagentLimits } : {}),
                ...(row.codexContextWindowOverride !== undefined
                  ? { codexContextWindowOverride: row.codexContextWindowOverride }
                  : {}),
                ...(row.codexPostTurnPercent !== undefined
                  ? { codexPostTurnPercent: row.codexPostTurnPercent }
                  : {}),
                runtimeMode: row.runtimeMode,
                interactionMode: row.interactionMode,
                branch: row.branch,
                worktreePath: row.worktreePath,
                latestTurn: latestTurnByThread.get(row.threadId) ?? null,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                lastReadAt: lastReadByThread.get(row.threadId) ?? null,
                archivedAt: row.archivedAt,
                deletedAt: row.deletedAt,
                session: sessionByThread.get(row.threadId) ?? null,
                latestUserMessageAt: row.latestUserMessageAt,
                hasPendingApprovals: row.pendingApprovalCount > 0,
                hasPendingUserInput: row.pendingUserInputCount > 0,
                hasActionableProposedPlan: row.hasActionableProposedPlan > 0,
                ...(liveWorkByThread.get(row.threadId)
                  ? { liveWork: liveWorkByThread.get(row.threadId)! }
                  : {}),
                ...threadShellOrganizationFields(
                  organizationByThread.get(row.threadId),
                  ownedGroupsByThread.get(row.threadId),
                ),
              })),
              updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
            };

            return yield* decodeShellSnapshot(snapshot).pipe(
              Effect.mapError(
                toPersistenceDecodeError(
                  "ProjectionSnapshotQuery.getArchivedShellSnapshot:decodeShellSnapshot",
                ),
              ),
            );
          }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getArchivedShellSnapshot:query")(
            error,
          );
        }),
      );

  const getDeletedShellSnapshot: ProjectionSnapshotQueryShape["getDeletedShellSnapshot"] = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getDeletedShellSnapshot:listProjects:query",
                "ProjectionSnapshotQuery.getDeletedShellSnapshot:listProjects:decodeRows",
              ),
            ),
          ),
          listDeletedThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getDeletedShellSnapshot:listThreads:query",
                "ProjectionSnapshotQuery.getDeletedShellSnapshot:listThreads:decodeRows",
              ),
            ),
          ),
          listDeletedThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getDeletedShellSnapshot:listThreadSessions:query",
                "ProjectionSnapshotQuery.getDeletedShellSnapshot:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listDeletedLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getDeletedShellSnapshot:listLatestTurns:query",
                "ProjectionSnapshotQuery.getDeletedShellSnapshot:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getDeletedShellSnapshot:listProjectionState:query",
                "ProjectionSnapshotQuery.getDeletedShellSnapshot:listProjectionState:decodeRows",
              ),
            ),
          ),
          // Read the group and member deletion IDs in the same SQLite snapshot
          // as deleted_at. A restore and re-delete between separate reads must
          // never pair an old Trash row with a new command's identity.
          readThreadOrganization(sql, null).pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.organization:query")),
          ),
          readAllThreadGroups(sql).pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.deletedGroups:query")),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap((rows) =>
          Effect.gen(function* () {
            const [
              projectRows,
              threadRows,
              sessionRows,
              latestTurnRows,
              stateRows,
              organizationByThread,
              groups,
            ] = rows;
            const liveWorkByThread = yield* readLiveWorkSummaries(null);
            const ownedGroupsByThread = yield* readLiveGroupSummaries(sql, null).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.ownedGroups:query")),
            );
            const lastReadByThread = yield* readThreadLastReadAt(sql, null).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.lastReadAt:query")),
            );
            const deletedThreadGroups = groups.filter((group) => group.deletedAt !== null);
            // Keep command IDs out of ordinary live and Archive shell payloads.
            const deletedShellOrganization = (threadId: ThreadId) => {
              const record = organizationByThread.get(threadId);
              return {
                ...threadShellOrganizationFields(record, ownedGroupsByThread.get(threadId)),
                ...(record?.deletionId != null ? { deletionId: record.deletionId } : {}),
              };
            };
            let updatedAt: string | null = null;
            for (const row of projectRows) {
              updatedAt = maxIso(updatedAt, row.updatedAt);
            }
            for (const row of threadRows) {
              updatedAt = maxIso(updatedAt, row.updatedAt);
              if (row.deletedAt !== null) {
                updatedAt = maxIso(updatedAt, row.deletedAt);
              }
            }
            for (const row of sessionRows) {
              updatedAt = maxIso(updatedAt, row.updatedAt);
            }
            for (const row of latestTurnRows) {
              updatedAt = maxIso(updatedAt, row.requestedAt);
              if (row.startedAt !== null) {
                updatedAt = maxIso(updatedAt, row.startedAt);
              }
              if (row.completedAt !== null) {
                updatedAt = maxIso(updatedAt, row.completedAt);
              }
            }
            for (const row of stateRows) {
              updatedAt = maxIso(updatedAt, row.updatedAt);
            }

            const activeProjectIds = new Set(threadRows.map((row) => row.projectId));
            const repositoryIdentities = yield* resolveRepositoryIdentitiesForProjects(
              projectRows.filter((row) => activeProjectIds.has(row.projectId)),
              { includeDeleted: true },
            );
            const latestTurnByThread = new Map(
              latestTurnRows.map((row) => [row.threadId, mapLatestTurn(row)] as const),
            );
            const sessionByThread = new Map(
              sessionRows.map(
                (row) =>
                  [
                    row.threadId,
                    mapSessionRowForThread(row, latestTurnByThread.get(row.threadId) ?? null),
                  ] as const,
              ),
            );

            const snapshot = {
              snapshotSequence: computeSnapshotSequence(stateRows),
              projects: projectRows
                .filter((row) => activeProjectIds.has(row.projectId))
                .map((row) =>
                  mapProjectShellRow(row, repositoryIdentities.get(row.projectId) ?? null),
                ),
              threads: threadRows.map((row): OrchestrationThreadShell => ({
                id: row.threadId,
                projectId: row.projectId,
                title: row.title,
                modelSelection: row.modelSelection,
                ...(row.subagentLimits !== undefined ? { subagentLimits: row.subagentLimits } : {}),
                ...(row.codexContextWindowOverride !== undefined
                  ? { codexContextWindowOverride: row.codexContextWindowOverride }
                  : {}),
                ...(row.codexPostTurnPercent !== undefined
                  ? { codexPostTurnPercent: row.codexPostTurnPercent }
                  : {}),
                runtimeMode: row.runtimeMode,
                interactionMode: row.interactionMode,
                branch: row.branch,
                worktreePath: row.worktreePath,
                latestTurn: latestTurnByThread.get(row.threadId) ?? null,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                lastReadAt: lastReadByThread.get(row.threadId) ?? null,
                archivedAt: row.archivedAt,
                deletedAt: row.deletedAt,
                session: sessionByThread.get(row.threadId) ?? null,
                latestUserMessageAt: row.latestUserMessageAt,
                hasPendingApprovals: row.pendingApprovalCount > 0,
                hasPendingUserInput: row.pendingUserInputCount > 0,
                hasActionableProposedPlan: row.hasActionableProposedPlan > 0,
                ...(liveWorkByThread.get(row.threadId)
                  ? { liveWork: liveWorkByThread.get(row.threadId)! }
                  : {}),
                ...deletedShellOrganization(row.threadId),
              })),
              deletedThreadGroups: deletedThreadGroups.map((group) => ({
                id: group.id,
                ownerThreadId: group.ownerThreadId,
                title: group.title,
                deletedAt: group.deletedAt!,
                ...(group.deletionId !== null ? { deletionId: group.deletionId } : {}),
              })),
              updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
            };

            return yield* decodeShellSnapshot(snapshot).pipe(
              Effect.mapError(
                toPersistenceDecodeError(
                  "ProjectionSnapshotQuery.getDeletedShellSnapshot:decodeShellSnapshot",
                ),
              ),
            );
          }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getDeletedShellSnapshot:query")(
            error,
          );
        }),
      );

  const getSnapshotSequence: ProjectionSnapshotQueryShape["getSnapshotSequence"] = () =>
    listProjectionStateRows(undefined).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getSnapshotSequence:query",
          "ProjectionSnapshotQuery.getSnapshotSequence:decodeRows",
        ),
      ),
      Effect.map((stateRows) => ({
        snapshotSequence: computeSnapshotSequence(stateRows),
      })),
    );

  const getCounts: ProjectionSnapshotQueryShape["getCounts"] = () =>
    readProjectionCounts(undefined).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getCounts:query",
          "ProjectionSnapshotQuery.getCounts:decodeRow",
        ),
      ),
      Effect.map((row): ProjectionSnapshotCounts => ({
        projectCount: row.projectCount,
        threadCount: row.threadCount,
      })),
    );

  const getActiveProjectByWorkspaceRoot: ProjectionSnapshotQueryShape["getActiveProjectByWorkspaceRoot"] =
    (workspaceRoot) =>
      getActiveProjectRowByWorkspaceRoot({ workspaceRoot }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getActiveProjectByWorkspaceRoot:query",
            "ProjectionSnapshotQuery.getActiveProjectByWorkspaceRoot:decodeRow",
          ),
        ),
        Effect.flatMap((option) =>
          Option.isNone(option)
            ? Effect.succeed(Option.none<OrchestrationProject>())
            : repositoryIdentityResolver.resolve(option.value.workspaceRoot).pipe(
                Effect.map((repositoryIdentity) =>
                  Option.some({
                    id: option.value.projectId,
                    title: option.value.title,
                    workspaceRoot: option.value.workspaceRoot,
                    repositoryIdentity,
                    defaultModelSelection: option.value.defaultModelSelection,
                    scripts: option.value.scripts,
                    createdAt: option.value.createdAt,
                    updatedAt: option.value.updatedAt,
                    deletedAt: option.value.deletedAt,
                  } satisfies OrchestrationProject),
                ),
              ),
        ),
      );

  const getProjectShellById: ProjectionSnapshotQueryShape["getProjectShellById"] = (projectId) =>
    getActiveProjectRowById({ projectId }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getProjectShellById:query",
          "ProjectionSnapshotQuery.getProjectShellById:decodeRow",
        ),
      ),
      Effect.flatMap((option) =>
        Option.isNone(option)
          ? Effect.succeed(Option.none<OrchestrationProjectShell>())
          : repositoryIdentityResolver
              .resolve(option.value.workspaceRoot)
              .pipe(
                Effect.map((repositoryIdentity) =>
                  Option.some(mapProjectShellRow(option.value, repositoryIdentity)),
                ),
              ),
      ),
    );

  const getFirstActiveThreadIdByProjectId: ProjectionSnapshotQueryShape["getFirstActiveThreadIdByProjectId"] =
    (projectId) =>
      getFirstActiveThreadIdByProject({ projectId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getFirstActiveThreadIdByProjectId:query",
            "ProjectionSnapshotQuery.getFirstActiveThreadIdByProjectId:decodeRow",
          ),
        ),
        Effect.map(Option.map((row) => row.threadId)),
      );

  // Keep one interpretation of the workspace and the exact-turn retirement
  // and eligibility witnesses for both pre-turn baselines and full diffs.
  const getThreadCheckpointWorkspace = (
    threadId: ThreadId,
    checkpointTurnId?: TurnId,
  ): Effect.Effect<Option.Option<ProjectionThreadCheckpointWorkspace>, ProjectionRepositoryError> =>
    Effect.gen(function* () {
      const threadRow = yield* getThreadCheckpointContextThreadRow({
        threadId,
        ...(checkpointTurnId !== undefined ? { checkpointTurnId } : {}),
      }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadCheckpointContext:getThread:query",
            "ProjectionSnapshotQuery.getThreadCheckpointContext:getThread:decodeRow",
          ),
        ),
      );
      if (Option.isNone(threadRow)) {
        return Option.none<ProjectionThreadCheckpointWorkspace>();
      }

      return Option.some({
        threadId: threadRow.value.threadId,
        projectId: threadRow.value.projectId,
        workspaceRoot: threadRow.value.workspaceRoot,
        worktreePath: threadRow.value.worktreePath,
        ...(threadRow.value.invalidThroughTurnCount !== null &&
        threadRow.value.associationSequence !== null &&
        threadRow.value.associationChangedAt !== null
          ? {
              workspaceFence: {
                invalidThroughTurnCount: threadRow.value.invalidThroughTurnCount,
                associationSequence: threadRow.value.associationSequence,
                changedAt: threadRow.value.associationChangedAt,
                ...(checkpointTurnId !== undefined
                  ? {
                      retiredTurn: threadRow.value.retiredTurn === 1,
                      eligibleTurn: threadRow.value.eligibleTurn === 1,
                    }
                  : {}),
              },
            }
          : {}),
      });
    });

  const getThreadCheckpointContext: ProjectionSnapshotQueryShape["getThreadCheckpointContext"] = (
    threadId,
    checkpointTurnId,
  ) =>
    Effect.gen(function* () {
      const workspace = yield* getThreadCheckpointWorkspace(threadId, checkpointTurnId);
      if (Option.isNone(workspace)) {
        return Option.none<ProjectionThreadCheckpointContext>();
      }

      const checkpointRows = yield* listCheckpointRowsByThread({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadCheckpointContext:listCheckpoints:query",
            "ProjectionSnapshotQuery.getThreadCheckpointContext:listCheckpoints:decodeRows",
          ),
        ),
      );

      return Option.some({
        ...workspace.value,
        checkpoints: checkpointRows.map((row): OrchestrationCheckpointSummary => ({
          turnId: row.turnId,
          checkpointTurnCount: row.checkpointTurnCount,
          checkpointRef: row.checkpointRef,
          status: row.status,
          files: row.files,
          assistantMessageId: row.assistantMessageId,
          completedAt: row.completedAt,
        })),
      });
    });

  const getThreadOrganization: NonNullable<
    ProjectionSnapshotQueryShape["getThreadOrganization"]
  > = (threadIds) =>
    Effect.gen(function* () {
      const groups = yield* readAllThreadGroups(sql);
      if (threadIds === null) {
        return { groups, threads: yield* readThreadOrganization(sql, null) };
      }
      const threads = new Map<string, ThreadOrganizationRecord>();
      for (const threadId of threadIds) {
        const record = (yield* readThreadOrganization(sql, threadId)).get(threadId);
        if (record) threads.set(threadId, record);
      }
      return { groups, threads };
    }).pipe(
      Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.getThreadOrganization:query")),
    );

  const decodeLatestTurnRow = Schema.decodeUnknownEffect(ProjectionLatestTurnDbRowSchema);
  const decodeThreadSessionRow = Schema.decodeUnknownEffect(ProjectionThreadSessionDbRowSchema);

  const getThreadRuntimeShellById: NonNullable<
    ProjectionSnapshotQueryShape["getThreadRuntimeShellById"]
  > = (threadId) =>
    Effect.gen(function* () {
      const rows = yield* sql<{
        readonly threadId: ThreadId;
        readonly latestTurnId: unknown;
        readonly latestTurnState: unknown;
        readonly latestTurnRequestedAt: unknown;
        readonly latestTurnStartedAt: unknown;
        readonly latestTurnCompletedAt: unknown;
        readonly latestTurnAssistantMessageId: unknown;
        readonly latestTurnSourceProposedPlanThreadId: unknown;
        readonly latestTurnSourceProposedPlanId: unknown;
        readonly sessionThreadId: unknown;
        readonly sessionStatus: unknown;
        readonly sessionProviderName: unknown;
        readonly sessionProviderInstanceId: unknown;
        readonly sessionRuntimeMode: unknown;
        readonly sessionMaxConcurrentSubagents: unknown;
        readonly sessionSubagentRuntimeId: unknown;
        readonly sessionMaxConcurrentSubagentsKnown: unknown;
        readonly sessionCodexContextWindowOverride: unknown;
        readonly sessionCodexContextWindowOverrideKnown: unknown;
        readonly sessionCodexAutoCompactTokenLimit: unknown;
        readonly sessionCodexAutoCompactTokenLimitKnown: unknown;
        readonly sessionActiveTurnId: unknown;
        readonly sessionLastError: unknown;
        readonly sessionUpdatedAt: unknown;
      }>`
        SELECT
          threads.thread_id AS "threadId",
          turns.turn_id AS "latestTurnId",
          turns.state AS "latestTurnState",
          turns.requested_at AS "latestTurnRequestedAt",
          turns.started_at AS "latestTurnStartedAt",
          turns.completed_at AS "latestTurnCompletedAt",
          turns.assistant_message_id AS "latestTurnAssistantMessageId",
          turns.source_proposed_plan_thread_id AS "latestTurnSourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "latestTurnSourceProposedPlanId",
          sessions.thread_id AS "sessionThreadId",
          sessions.status AS "sessionStatus",
          sessions.provider_name AS "sessionProviderName",
          sessions.provider_instance_id AS "sessionProviderInstanceId",
          sessions.runtime_mode AS "sessionRuntimeMode",
          sessions.max_concurrent_subagents AS "sessionMaxConcurrentSubagents",
          sessions.subagent_runtime_id AS "sessionSubagentRuntimeId",
          sessions.max_concurrent_subagents_known AS "sessionMaxConcurrentSubagentsKnown",
          sessions.codex_context_window_override AS "sessionCodexContextWindowOverride",
          sessions.codex_context_window_override_known AS "sessionCodexContextWindowOverrideKnown",
          sessions.codex_auto_compact_token_limit AS "sessionCodexAutoCompactTokenLimit",
          sessions.codex_auto_compact_token_limit_known AS "sessionCodexAutoCompactTokenLimitKnown",
          sessions.active_turn_id AS "sessionActiveTurnId",
          sessions.last_error AS "sessionLastError",
          sessions.updated_at AS "sessionUpdatedAt"
        FROM projection_threads AS threads
        LEFT JOIN projection_turns AS turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        LEFT JOIN projection_thread_sessions AS sessions
          ON sessions.thread_id = threads.thread_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
        LIMIT 1
      `.pipe(
        Effect.mapError(
          toPersistenceSqlError("ProjectionSnapshotQuery.getThreadRuntimeShellById:query"),
        ),
      );

      const row = rows[0];
      if (row === undefined) {
        return Option.none();
      }

      const decodedThreadId = yield* Schema.decodeUnknownEffect(ThreadId)(row.threadId).pipe(
        Effect.mapError(
          toPersistenceDecodeError(
            "ProjectionSnapshotQuery.getThreadRuntimeShellById:decodeThreadId",
          ),
        ),
      );
      const latestTurn =
        row.latestTurnId === null
          ? null
          : mapLatestTurn(
              yield* decodeLatestTurnRow({
                threadId: row.threadId,
                turnId: row.latestTurnId,
                state: row.latestTurnState,
                requestedAt: row.latestTurnRequestedAt,
                startedAt: row.latestTurnStartedAt,
                completedAt: row.latestTurnCompletedAt,
                assistantMessageId: row.latestTurnAssistantMessageId,
                sourceProposedPlanThreadId: row.latestTurnSourceProposedPlanThreadId,
                sourceProposedPlanId: row.latestTurnSourceProposedPlanId,
              }).pipe(
                Effect.mapError(
                  toPersistenceDecodeError(
                    "ProjectionSnapshotQuery.getThreadRuntimeShellById:decodeLatestTurn",
                  ),
                ),
              ),
            );
      const session =
        row.sessionThreadId === null
          ? null
          : mapSessionRowForThread(
              yield* decodeThreadSessionRow({
                threadId: row.sessionThreadId,
                status: row.sessionStatus,
                providerName: row.sessionProviderName,
                providerInstanceId: row.sessionProviderInstanceId,
                runtimeMode: row.sessionRuntimeMode,
                maxConcurrentSubagents: row.sessionMaxConcurrentSubagents,
                subagentRuntimeId: row.sessionSubagentRuntimeId,
                maxConcurrentSubagentsKnown: row.sessionMaxConcurrentSubagentsKnown,
                codexContextWindowOverride: row.sessionCodexContextWindowOverride,
                codexContextWindowOverrideKnown: row.sessionCodexContextWindowOverrideKnown,
                codexAutoCompactTokenLimit: row.sessionCodexAutoCompactTokenLimit,
                codexAutoCompactTokenLimitKnown: row.sessionCodexAutoCompactTokenLimitKnown,
                activeTurnId: row.sessionActiveTurnId,
                lastError: row.sessionLastError,
                updatedAt: row.sessionUpdatedAt,
              }).pipe(
                Effect.mapError(
                  toPersistenceDecodeError(
                    "ProjectionSnapshotQuery.getThreadRuntimeShellById:decodeSession",
                  ),
                ),
              ),
              latestTurn,
            );

      return Option.some({
        id: decodedThreadId,
        latestTurn,
        session,
      });
    });

  const readThreadShellById = (
    threadId: ThreadId,
    includeArchived: boolean,
    operation: "getThreadShellById" | "getThreadShellByIdIncludingArchived",
  ): Effect.Effect<Option.Option<OrchestrationThreadShell>, ProjectionRepositoryError> =>
    Effect.gen(function* () {
      const [threadRow, latestTurnRow, sessionRow] = yield* Effect.all([
        getThreadRowById({ threadId, includeArchived }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `ProjectionSnapshotQuery.${operation}:getThread:query`,
              `ProjectionSnapshotQuery.${operation}:getThread:decodeRow`,
            ),
          ),
        ),
        getLatestTurnRowByThread({ threadId, includeArchived }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `ProjectionSnapshotQuery.${operation}:getLatestTurn:query`,
              `ProjectionSnapshotQuery.${operation}:getLatestTurn:decodeRow`,
            ),
          ),
        ),
        getThreadSessionRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              `ProjectionSnapshotQuery.${operation}:getSession:query`,
              `ProjectionSnapshotQuery.${operation}:getSession:decodeRow`,
            ),
          ),
        ),
      ]);

      if (Option.isNone(threadRow)) {
        return Option.none<OrchestrationThreadShell>();
      }

      const liveWork = (yield* readLiveWorkSummaries(threadId)).get(threadId);
      const organization = (yield* readThreadOrganization(sql, threadId).pipe(
        Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.organization:query")),
      )).get(threadId);
      const ownedGroups = (yield* readLiveGroupSummaries(sql, threadId).pipe(
        Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.ownedGroups:query")),
      )).get(threadId);
      const lastReadAt =
        (yield* readThreadLastReadAt(sql, threadId).pipe(
          Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.lastReadAt:query")),
        )).get(threadId) ?? null;

      return Option.some({
        id: threadRow.value.threadId,
        projectId: threadRow.value.projectId,
        title: threadRow.value.title,
        modelSelection: threadRow.value.modelSelection,
        ...(threadRow.value.subagentLimits !== undefined
          ? { subagentLimits: threadRow.value.subagentLimits }
          : {}),
        ...(threadRow.value.codexContextWindowOverride !== undefined
          ? { codexContextWindowOverride: threadRow.value.codexContextWindowOverride }
          : {}),
        ...(threadRow.value.codexPostTurnPercent !== undefined
          ? { codexPostTurnPercent: threadRow.value.codexPostTurnPercent }
          : {}),
        runtimeMode: threadRow.value.runtimeMode,
        interactionMode: threadRow.value.interactionMode,
        branch: threadRow.value.branch,
        worktreePath: threadRow.value.worktreePath,
        latestTurn: Option.isSome(latestTurnRow) ? mapLatestTurn(latestTurnRow.value) : null,
        createdAt: threadRow.value.createdAt,
        updatedAt: threadRow.value.updatedAt,
        lastReadAt,
        archivedAt: threadRow.value.archivedAt,
        deletedAt: threadRow.value.deletedAt,
        session: Option.isSome(sessionRow)
          ? mapSessionRowForThread(
              sessionRow.value,
              Option.isSome(latestTurnRow) ? mapLatestTurn(latestTurnRow.value) : null,
            )
          : null,
        latestUserMessageAt: threadRow.value.latestUserMessageAt,
        hasPendingApprovals: threadRow.value.pendingApprovalCount > 0,
        hasPendingUserInput: threadRow.value.pendingUserInputCount > 0,
        hasActionableProposedPlan: threadRow.value.hasActionableProposedPlan > 0,
        ...(liveWork ? { liveWork } : {}),
        ...threadShellOrganizationFields(organization, ownedGroups),
      } satisfies OrchestrationThreadShell);
    });

  const getThreadShellById: ProjectionSnapshotQueryShape["getThreadShellById"] = (threadId) =>
    readThreadShellById(threadId, false, "getThreadShellById");

  const getThreadShellByIdIncludingArchived: NonNullable<
    ProjectionSnapshotQueryShape["getThreadShellByIdIncludingArchived"]
  > = (threadId) => readThreadShellById(threadId, true, "getThreadShellByIdIncludingArchived");

  const getPostTerminalStaleSteerCandidates: ProjectionSnapshotQueryShape["getPostTerminalStaleSteerCandidates"] =
    (providedActiveCodexThreadIds, providedLegacyCandidateThreadIds = []) =>
      Effect.gen(function* () {
        const activeCodexThreadIds =
          providedActiveCodexThreadIds ??
          (yield* listActiveCodexThreadIdRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getPostTerminalStaleSteerCandidates:listActiveCodexThreads:query",
                "ProjectionSnapshotQuery.getPostTerminalStaleSteerCandidates:listActiveCodexThreads:decodeRows",
              ),
            ),
            Effect.map((rows) => rows.map((row) => row.threadId)),
          ));

        // The old query placed the complete correlated recovery predicate on
        // a global projection/event scan. Mature installations can retain
        // millions of activity rows, and fresh databases no longer create the
        // retired JSON expression indexes which happened to mask that shape.
        // Legacy candidates are derived from the lightweight shell snapshot
        // by the startup owner. Never rediscover them with a per-thread scan:
        // mature threads may contain millions of messages and activities, and
        // that old bootstrap fan-out can block node:sqlite's synchronous main
        // thread even when both compact ledgers are empty.
        const uniqueThreadIds = [...new Set(activeCodexThreadIds)];
        const activeThreadIdSet = new Set(uniqueThreadIds);
        const legacyCandidates = [...new Set(providedLegacyCandidateThreadIds)]
          .filter((threadId) => activeThreadIdSet.has(threadId))
          .map(
            (threadId) =>
              ({ _tag: "legacy", threadId }) satisfies ProjectionLegacyCodexSteerCandidate,
          );
        const acceptedBarriers = yield* hydrateAndReadUnsettledCodexSteerIntents(
          sql,
          uniqueThreadIds,
        ).pipe(
          Effect.flatMap(() => readAcceptedCodexSteerRecoveryBarriers(sql, uniqueThreadIds)),
          Effect.mapError(
            toPersistenceSqlError(
              "ProjectionSnapshotQuery.getPostTerminalStaleSteerCandidates:readAcceptedLedger",
            ),
          ),
        );
        const acceptedCandidateRows = yield* Effect.forEach(
          acceptedBarriers,
          (barrier) =>
            findPostTerminalAcceptedSteerCandidateRow(barrier).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getPostTerminalStaleSteerCandidates:acceptedCandidateQuery",
                  "ProjectionSnapshotQuery.getPostTerminalStaleSteerCandidates:acceptedCandidateDecodeRow",
                ),
              ),
              Effect.flatMap((row) => {
                const correlationIsCanonical =
                  barrier.clientCorrelationId !== null &&
                  barrier.clientCorrelationId ===
                    buildCodexSteerClientCorrelationId(barrier.messageId);
                const mayPrune =
                  row.recoveryObserved > 0 ||
                  (row.processingObserved > 0 && correlationIsCanonical);
                if (mayPrune) {
                  return pruneSettledAcceptedCodexSteerRecoveryCandidate(sql, barrier).pipe(
                    Effect.mapError(
                      toPersistenceSqlError(
                        "ProjectionSnapshotQuery.getPostTerminalStaleSteerCandidates:pruneSettledAcceptedCandidate",
                      ),
                    ),
                    Effect.as(null),
                  );
                }
                return Effect.succeed(
                  row.isCandidate > 0
                    ? ({
                        _tag: "accepted",
                        threadId: barrier.threadId,
                        eventSequence: barrier.sequence,
                        intentSequence: barrier.intentSequence,
                        intentCreatedAt: barrier.intentCreatedAt,
                        activityId: barrier.activityId,
                        acceptedTurnId: barrier.acceptedTurnId,
                        clientCorrelationId: barrier.clientCorrelationId,
                        messageId: barrier.messageId,
                        acceptedAt: barrier.acceptedAt,
                      } satisfies ProjectionAcceptedCodexSteerCandidate)
                    : null,
                );
              }),
            ),
          { concurrency: 4 },
        );
        return [
          ...legacyCandidates,
          ...acceptedCandidateRows.flatMap((candidate) => (candidate === null ? [] : [candidate])),
        ].toSorted((left, right) => {
          const threadOrder = left.threadId.localeCompare(right.threadId);
          if (threadOrder !== 0) {
            return threadOrder;
          }
          if (left._tag !== right._tag) {
            return left._tag === "legacy" ? -1 : 1;
          }
          return left._tag === "accepted" && right._tag === "accepted"
            ? left.eventSequence - right.eventSequence
            : 0;
        });
      });

  const getCodexSteerAcceptanceEvidence: ProjectionSnapshotQueryShape["getCodexSteerAcceptanceEvidence"] =
    (input: ProjectionCodexSteerAcceptanceEvidenceInput = {}) => {
      const exactAcceptedBarrier = input.exactAcceptedBarrier;

      if (exactAcceptedBarrier === undefined) {
        return listCodexSteerAcceptanceEvidenceRows({
          exactLookup: false,
          threadId: input.threadId ?? null,
          acceptedTurnId: input.acceptedTurnId ?? null,
          messageId: input.messageId ?? null,
          exactEventSequence: null,
          exactIntentSequence: null,
          exactActivityId: null,
          exactClientCorrelationId: null,
          exactAcceptedAt: null,
        }).pipe(
          // Fixed, content-free attribution makes a slow historical scan
          // distinguishable from the exact ACK path in local debug traces.
          // Never attach thread/message ids or prompt-bearing row data.
          Effect.withSpan("orchestration.codex_steer.acceptance_evidence.legacy_scan", {
            attributes: {
              "codex.steer.evidence.phase": "legacy-scan",
            },
          }),
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getCodexSteerAcceptanceEvidence:query",
              "ProjectionSnapshotQuery.getCodexSteerAcceptanceEvidence:decodeRows",
            ),
          ),
          Effect.map((rows): ReadonlyArray<ProjectionCodexSteerAcceptanceEvidence> =>
            rows.map((row) =>
              exactCodexSteerAcceptanceRowToEvidence(row, {
                processingObserved: row.processingObserved > 0,
                recoveryObserved: row.recoveryObserved > 0,
                interruptRequested: row.interruptRequested > 0,
                sessionStopRequested: row.sessionStopRequested > 0,
              }),
            ),
          ),
        );
      }

      return findExactCodexSteerAcceptanceRows(exactAcceptedBarrier).pipe(
        Effect.withSpan("orchestration.codex_steer.acceptance_evidence.exact_base", {
          attributes: {
            "codex.steer.evidence.phase": "exact-base",
          },
        }),
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getCodexSteerAcceptanceEvidence:exactAcceptanceQuery",
            "ProjectionSnapshotQuery.getCodexSteerAcceptanceEvidence:exactAcceptanceDecodeRows",
          ),
        ),
        Effect.flatMap((rows) => {
          const row = rows[0];
          if (row === undefined) {
            return Effect.succeed<ReadonlyArray<ProjectionCodexSteerAcceptanceEvidence>>([]);
          }

          // A running accepted turn cannot require terminal replay. Returning
          // the authenticated base row immediately is important: node:sqlite
          // is synchronous, so even an ultimately-false historical evidence
          // scan can prevent Effect RPC's ping/pong fibers from running and
          // make every renderer subscription reconnect after a successful
          // steer. Provider progress is reconciled when the turn terminates.
          if (row.turnState === "running" && row.turnCompletedAt === null) {
            return Effect.succeed<ReadonlyArray<ProjectionCodexSteerAcceptanceEvidence>>([
              exactCodexSteerAcceptanceRowToEvidence(row, {
                processingObserved: false,
                recoveryObserved: false,
                interruptRequested: false,
                sessionStopRequested: false,
              }),
            ]).pipe(
              Effect.withSpan(
                "orchestration.codex_steer.acceptance_evidence.exact_classification",
                {
                  attributes: {
                    "codex.steer.evidence.phase": "classification",
                    "codex.steer.evidence.turn_state": "running",
                  },
                },
              ),
            );
          }

          const terminalLookup = {
            eventSequence: exactAcceptedBarrier.eventSequence,
            intentSequence: exactAcceptedBarrier.intentSequence,
            intentCreatedAt: exactAcceptedBarrier.intentCreatedAt,
            threadId: exactAcceptedBarrier.threadId,
            acceptedTurnId: exactAcceptedBarrier.acceptedTurnId,
            clientCorrelationId: exactAcceptedBarrier.clientCorrelationId,
            messageId: exactAcceptedBarrier.messageId,
            acceptedAt: exactAcceptedBarrier.acceptedAt,
          };
          return Effect.all(
            [
              findExactAcceptedCodexSteerProcessingEvidenceRow(terminalLookup),
              findExactAcceptedCodexSteerRecoveryEvidenceRow(terminalLookup),
              findExactAcceptedCodexSteerControlEvidenceRow(terminalLookup),
            ],
            // Keep node:sqlite statements serialized. A corrupt local ledger
            // must not amplify one recovery candidate into concurrent main-
            // thread work, and each statement already owns a selective index.
            { concurrency: 1 },
          ).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCodexSteerAcceptanceEvidence:exactTerminalEvidenceQuery",
                "ProjectionSnapshotQuery.getCodexSteerAcceptanceEvidence:exactTerminalEvidenceDecodeRow",
              ),
            ),
            Effect.map(([processing, recovery, control]) =>
              control.historyComplete > 0
                ? ([
                    exactCodexSteerAcceptanceRowToEvidence(row, {
                      processingObserved: processing.processingObserved > 0,
                      recoveryObserved: recovery.recoveryObserved > 0,
                      interruptRequested: control.interruptRequested > 0,
                      sessionStopRequested: control.sessionStopRequested > 0,
                    }),
                  ] satisfies ReadonlyArray<ProjectionCodexSteerAcceptanceEvidence>)
                : [],
            ),
            Effect.withSpan("orchestration.codex_steer.acceptance_evidence.exact_terminal", {
              attributes: {
                "codex.steer.evidence.phase": "terminal-probes",
                "codex.steer.evidence.turn_state": "terminal",
                "codex.steer.evidence.probe_count": 3,
              },
            }),
          );
        }),
      );
    };

  const getUnsettledCodexSteerIntentEvents: ProjectionSnapshotQueryShape["getUnsettledCodexSteerIntentEvents"] =
    (input) =>
      listActiveCodexThreadIdRows(undefined).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getUnsettledCodexSteerIntentEvents:listActiveCodexThreads:query",
            "ProjectionSnapshotQuery.getUnsettledCodexSteerIntentEvents:listActiveCodexThreads:decodeRows",
          ),
        ),
        Effect.map((rows) =>
          rows
            .map((row) => row.threadId)
            .filter((threadId) => input?.threadId === undefined || threadId === input.threadId),
        ),
        Effect.flatMap((activeCodexThreadIds) =>
          hydrateAndReadUnsettledCodexSteerIntents(sql, activeCodexThreadIds),
        ),
        Effect.mapError(
          toPersistenceSqlError(
            "ProjectionSnapshotQuery.getUnsettledCodexSteerIntentEvents:readLedger",
          ),
        ),
        Effect.flatMap((rows) => {
          if (input?.reconcileDurableProcessing === false) {
            return Effect.succeed<ReadonlyArray<PersistedUnsettledCodexSteerIntent | null>>(rows);
          }
          return Effect.forEach(
            rows,
            (row) => {
              const clientCorrelationId = buildCodexSteerClientCorrelationId(row.messageId);
              return findExactCodexSteerProcessingEvidenceRow({
                candidateSequence: row.sequence,
                candidateCreatedAt: row.createdAt,
                threadId: row.threadId,
                expectedTurnId: row.expectedTurnId,
                messageId: row.messageId,
                clientCorrelationId,
                taskId: `codex-turn-steer-processing:${clientCorrelationId}`,
              }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getUnsettledCodexSteerIntentEvents:processingQuery",
                    "ProjectionSnapshotQuery.getUnsettledCodexSteerIntentEvents:processingDecodeRow",
                  ),
                ),
                Effect.flatMap((processing) =>
                  processing.processingObserved > 0
                    ? pruneSettledCodexSteerIntent(sql, row).pipe(
                        Effect.mapError(
                          toPersistenceSqlError(
                            "ProjectionSnapshotQuery.getUnsettledCodexSteerIntentEvents:pruneProcessedCandidate",
                          ),
                        ),
                        Effect.as(null),
                      )
                    : Effect.succeed(row),
                ),
              );
            },
            // Genuine crash-before-I/O candidates are rare. Keep the exact
            // evidence lookups bounded so corrupt or adversarial ledgers cannot
            // turn startup reconciliation into unbounded SQLite contention.
            { concurrency: 8 },
          );
        }),
        Effect.map((rows): ReadonlyArray<ProjectionUnsettledCodexSteerIntentEvent> =>
          rows.flatMap((row) =>
            row === null
              ? []
              : [
                  {
                    sequence: row.sequence,
                    threadId: row.threadId,
                    messageId: row.messageId,
                    expectedTurnId: row.expectedTurnId,
                    createdAt: row.createdAt,
                  },
                ],
          ),
        ),
      );

  const getCodexSteerIntentRecoveryBarriers: ProjectionSnapshotQueryShape["getCodexSteerIntentRecoveryBarriers"] =
    (input) =>
      findCodexSteerIntentRecoveryBarrierRow(input).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getCodexSteerIntentRecoveryBarriers:query",
            "ProjectionSnapshotQuery.getCodexSteerIntentRecoveryBarriers:decodeRow",
          ),
        ),
        Effect.map((row): ProjectionCodexSteerIntentRecoveryBarriers => ({
          intentVerified: row.intentVerified > 0,
          newerTurnRequested: row.newerTurnRequested > 0,
          interruptRequested: row.interruptRequested > 0,
          sessionStopRequested: row.sessionStopRequested > 0,
        })),
      );

  const getThreadTurnActivityPage: ProjectionSnapshotQueryShape["getThreadTurnActivityPage"] = (
    input,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          if (input.workRange !== undefined) {
            const rangeError = toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadTurnActivityPage:range:query",
              "ProjectionSnapshotQuery.getThreadTurnActivityPage:range:decode",
            );
            // Recheck the public request before deriving any internal query.
            // Ambiguous cursor/range requests must not select a wider history.
            yield* decodeRangePage(input).pipe(Effect.mapError(rangeError));
            const { threadId, turnId, workRange, offset, limit } = input;
            const excludeStartAck = yield* workLogRanges.hasCodexConfiguration(threadId, turnId);
            const { totalCount, failedCount, ids } = yield* workLogRanges
              .page({
                threadId,
                turnId,
                workRange,
                offset,
                limit,
                excludeStartAck,
                failedOnly: input.failedOnly === true,
              })
              .pipe(Effect.mapError(rangeError));
            const rows =
              ids.length === 0
                ? []
                : yield* listWorkRangeActivities({
                    threadId,
                    turnId,
                    ids,
                  }).pipe(Effect.mapError(rangeError));
            return {
              threadId,
              turnId,
              workRange,
              offset,
              limit,
              totalCount,
              failedCount,
              ...(input.failedOnly === undefined ? {} : { failedOnly: input.failedOnly }),
              activities: rows.map(mapActivityRow),
            };
          }
          const [countRow, activityRows] = yield* Effect.all([
            countThreadActivityRowsByTurn(input).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadTurnActivityPage:countActivities:query",
                  "ProjectionSnapshotQuery.getThreadTurnActivityPage:countActivities:decodeRow",
                ),
              ),
            ),
            listThreadActivityRowsByTurnPage(input).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadTurnActivityPage:listActivities:query",
                  "ProjectionSnapshotQuery.getThreadTurnActivityPage:listActivities:decodeRows",
                ),
              ),
            ),
          ]);

          // Count and page describe one short SQLite read transaction. Across
          // requests the live range can change (including summary replacement),
          // so before-mode's count is remaining work before that captured cursor,
          // not a claim of frozen history or historical versions. Older pages use
          // another received tuple rather than offsets in that changing prefix.
          const orderedRows = input.before === undefined ? activityRows : activityRows.toReversed();
          return {
            threadId: input.threadId,
            turnId: input.turnId,
            offset: input.offset,
            limit: input.limit,
            totalCount: countRow.count,
            activities: orderedRows.map(mapActivityRow),
            ...(input.before === undefined ? {} : { before: input.before }),
            ...(input.excludeActivityIds === undefined
              ? {}
              : { excludeActivityIds: input.excludeActivityIds }),
            ...(input.excludeOperations === undefined
              ? {}
              : { excludeOperations: input.excludeOperations }),
            ...(input.excludeTurnStartAck === undefined
              ? {}
              : { excludeTurnStartAck: input.excludeTurnStartAck }),
          };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isPersistenceError(cause)
            ? cause
            : toPersistenceSqlError(
                "ProjectionSnapshotQuery.getThreadTurnActivityPage:transaction",
              )(cause),
        ),
        Effect.flatMap((page) =>
          resolveAstreaActivities(sql, page.threadId, page.activities).pipe(
            Effect.map((activities) => ({ ...page, activities })),
            Effect.orElseSucceed(() => page),
          ),
        ),
      );

  const getThreadTurnWorkLogPresence: ProjectionSnapshotQueryShape["getThreadTurnWorkLogPresence"] =
    (input) =>
      Effect.gen(function* () {
        // First occurrence wins, independently of SQLite row order. An
        // earlier-work cursor and its exclusions belong to the exact turn
        // being read, so keep those on the filtered lookup below.
        const uniqueTurnIds = [...new Set(input.turnIds)];
        const lookupError = toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadTurnWorkLogPresence:query",
          "ProjectionSnapshotQuery.getThreadTurnWorkLogPresence:decodeRow",
        );
        if (input.workRanges !== undefined) {
          yield* decodeRangePresence(input).pipe(Effect.mapError(lookupError));
          const { threadId, workRanges } = input;
          // Preserve request order even when one turn contributes several
          // blocks. A single read transaction keeps the batch coherent, and
          // sequential admission limits temporary SQL work to one range.
          const workSummaries = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const configured = new Map<TurnId, boolean>();
                return yield* Effect.forEach(
                  workRanges,
                  ({ turnId, workRange }) =>
                    Effect.gen(function* () {
                      let excludeStartAck = configured.get(turnId);
                      if (excludeStartAck === undefined) {
                        excludeStartAck = yield* workLogRanges.hasCodexConfiguration(
                          threadId,
                          turnId,
                        );
                        configured.set(turnId, excludeStartAck);
                      }
                      return yield* workLogRanges.summary({
                        threadId,
                        turnId,
                        workRange,
                        excludeStartAck,
                      });
                    }),
                  { concurrency: 1 },
                );
              }),
            )
            .pipe(Effect.mapError(lookupError));
          const present = new Set(
            workSummaries.filter((entry) => entry.totalCount > 0).map((entry) => entry.turnId),
          );
          return {
            threadId,
            workRangeVersion: 1 as const,
            workSummaries,
            turnIdsWithWorkLog: uniqueTurnIds.filter((turnId) => present.has(turnId)),
          };
        }
        if (
          uniqueTurnIds.length > 1 &&
          input.before === undefined &&
          input.excludeActivityIds === undefined &&
          input.excludeOperations === undefined &&
          input.excludeTurnStartAck === undefined
        ) {
          const positions = yield* listHistoricalWorkLogPositions({
            threadId: input.threadId,
            turnIds: uniqueTurnIds,
          }).pipe(Effect.mapError(lookupError));
          const present = new Set(positions.map((row) => row.turnIndex));
          return {
            threadId: input.threadId,
            workRangeVersion: 1 as const,
            turnIdsWithWorkLog: uniqueTurnIds.filter((_, index) => present.has(index)),
          };
        }

        const presenceRows = yield* Effect.forEach(uniqueTurnIds, (turnId) =>
          findThreadTurnWorkLogPresence({
            threadId: input.threadId,
            turnId,
            ...(input.before === undefined ? {} : { before: input.before }),
            ...(input.excludeActivityIds === undefined
              ? {}
              : { excludeActivityIds: input.excludeActivityIds }),
            ...(input.excludeOperations === undefined
              ? {}
              : { excludeOperations: input.excludeOperations }),
            ...(input.excludeTurnStartAck === undefined
              ? {}
              : { excludeTurnStartAck: input.excludeTurnStartAck }),
          }).pipe(
            Effect.mapError(lookupError),
            Effect.map((row) => ({ turnId, hasWorkLog: row.hasWorkLog > 0 })),
          ),
        );

        return {
          threadId: input.threadId,
          workRangeVersion: 1 as const,
          turnIdsWithWorkLog: presenceRows.flatMap(({ turnId, hasWorkLog }) =>
            hasWorkLog ? [turnId] : [],
          ),
        };
      });

  const hasThreadTurnSubagentActivity: ProjectionSnapshotQueryShape["hasThreadTurnSubagentActivity"] =
    (input) =>
      findThreadTurnSubagentActivityPresence(input).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.hasThreadTurnSubagentActivity:query",
            "ProjectionSnapshotQuery.hasThreadTurnSubagentActivity:decodeRow",
          ),
        ),
        Effect.map((row) => row.hasSubagentActivity > 0),
      );

  const loadThreadDetailById = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const [
        threadRow,
        messageRows,
        proposedPlanRows,
        activityRows,
        checkpointRows,
        latestTurnRow,
        sessionRow,
        goalRow,
      ] = yield* Effect.all([
        getThreadRowById({ threadId, includeArchived: false }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getThread:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getThread:decodeRow",
            ),
          ),
        ),
        listNewestThreadMessageRows({ threadId }).pipe(
          // Invert both keys together, including SQLite's exact binary ID
          // tie-break. Snapshot duplicate selection keeps the first occurrence.
          Effect.map((rows) => rows.toReversed()),
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listMessages:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listMessages:decodeRows",
            ),
          ),
        ),
        listThreadProposedPlanRowsByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listPlans:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listPlans:decodeRows",
            ),
          ),
        ),
        listThreadActivityRowsByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listActivities:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listActivities:decodeRows",
            ),
          ),
        ),
        listCheckpointRowsByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listCheckpoints:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listCheckpoints:decodeRows",
            ),
          ),
        ),
        getLatestTurnRowByThread({ threadId, includeArchived: false }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getLatestTurn:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getLatestTurn:decodeRow",
            ),
          ),
        ),
        getThreadSessionRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getSession:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getSession:decodeRow",
            ),
          ),
        ),
        getThreadGoalRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getGoal:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getGoal:decodeRow",
            ),
          ),
        ),
      ]);

      if (activityRows[0]?.subagentRetentionTruncated === 1) {
        const diagnosticKey = threadId;
        if (!reportedSubagentRetentionLimits.has(diagnosticKey)) {
          reportedSubagentRetentionLimits.set(diagnosticKey, true);
          while (reportedSubagentRetentionLimits.size > MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN) {
            const oldest = reportedSubagentRetentionLimits.keys().next().value;
            if (typeof oldest !== "string") break;
            reportedSubagentRetentionLimits.delete(oldest);
          }
          yield* Effect.logWarning("thread detail subagent retention reached safety limit", {
            threadId,
            retainedIdentityLimit: MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN,
          });
        }
      }

      if (Option.isNone(threadRow)) {
        return {
          thread: Option.none<OrchestrationThread>(),
          subagentRetentionHydrated: false,
        };
      }

      const organization = (yield* readThreadOrganization(sql, threadRow.value.threadId).pipe(
        Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.organization:query")),
      )).get(threadRow.value.threadId);
      const lastReadAt =
        (yield* readThreadLastReadAt(sql, threadRow.value.threadId).pipe(
          Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.lastReadAt:query")),
        )).get(threadRow.value.threadId) ?? null;
      const followUpState = yield* readThreadFollowUpState(sql, threadRow.value.threadId);
      const thread = {
        id: threadRow.value.threadId,
        projectId: threadRow.value.projectId,
        title: threadRow.value.title,
        modelSelection: threadRow.value.modelSelection,
        ...(threadRow.value.subagentLimits !== undefined
          ? { subagentLimits: threadRow.value.subagentLimits }
          : {}),
        ...(threadRow.value.codexContextWindowOverride !== undefined
          ? { codexContextWindowOverride: threadRow.value.codexContextWindowOverride }
          : {}),
        ...(threadRow.value.codexPostTurnPercent !== undefined
          ? { codexPostTurnPercent: threadRow.value.codexPostTurnPercent }
          : {}),
        runtimeMode: threadRow.value.runtimeMode,
        interactionMode: threadRow.value.interactionMode,
        branch: threadRow.value.branch,
        worktreePath: threadRow.value.worktreePath,
        latestTurn: Option.isSome(latestTurnRow) ? mapLatestTurn(latestTurnRow.value) : null,
        createdAt: threadRow.value.createdAt,
        updatedAt: threadRow.value.updatedAt,
        lastReadAt,
        archivedAt: threadRow.value.archivedAt,
        deletedAt: null,
        messages: dedupeCodexSnapshotAssistantMessages(messageRows).map((row) => {
          const message = {
            id: row.messageId,
            role: row.role,
            text: row.text,
            turnId: row.turnId,
            ...(row.originatingTurn ? { originatingTurn: row.originatingTurn } : {}),
            streaming: row.isStreaming === 1,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
          };
          if (row.attachments !== null) {
            return Object.assign(message, { attachments: row.attachments });
          }
          return message;
        }),
        proposedPlans: proposedPlanRows.map(mapProposedPlanRow),
        activities: activityRows.map(mapActivityRow),
        pendingRequestRetentionTruncated: activityRows[0]?.pendingRequestRetentionTruncated === 1,
        checkpoints: checkpointRows.map((row) => ({
          turnId: row.turnId,
          checkpointTurnCount: row.checkpointTurnCount,
          checkpointRef: row.checkpointRef,
          status: row.status,
          files: row.files,
          assistantMessageId: row.assistantMessageId,
          completedAt: row.completedAt,
        })),
        session: Option.isSome(sessionRow)
          ? mapSessionRowForThread(
              sessionRow.value,
              Option.isSome(latestTurnRow) ? mapLatestTurn(latestTurnRow.value) : null,
            )
          : null,
        goal: Option.getOrNull(goalRow),
        // Detail omits the cascade tags; they are engine bookkeeping.
        ...threadOrganizationFields(
          organization && { ...organization, deletionId: null, archiveCascadeId: null },
        ),
        ...threadFollowUpFields(followUpState),
      };

      return {
        thread: Option.some(
          yield* decodeThread(thread).pipe(
            Effect.mapError(
              toPersistenceDecodeError("ProjectionSnapshotQuery.getThreadDetailById:decodeThread"),
            ),
          ),
        ),
        subagentRetentionHydrated: activityRows[0]?.subagentRetentionHydrated === 1,
      };
    });

  const repairLegacyThreadActivityOrder = <
    Thread extends {
      readonly id: ThreadId;
      readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
    },
  >(
    thread: Thread,
  ) =>
    Effect.gen(function* () {
      const repairRows = thread.activities.map((activity) => ({
        ...activity,
        threadId: thread.id,
        activityId: activity.id,
      }));
      const enriched = yield* enrichLegacyActivityOrder(sql, repairRows);
      const ordered = enriched.toSorted((left, right) => {
        const leftKnown = left.sequence === undefined || left.sequence === null ? 0 : 1;
        const rightKnown = right.sequence === undefined || right.sequence === null ? 0 : 1;
        return (
          leftKnown - rightKnown ||
          (left.sequence ?? -1) - (right.sequence ?? -1) ||
          left.createdAt.localeCompare(right.createdAt) ||
          left.activityId.localeCompare(right.activityId)
        );
      });
      return {
        ...thread,
        activities: ordered.map((row) => {
          const { threadId: _threadId, activityId: _activityId, ...activity } = row;
          return activity;
        }),
      };
    });

  const getThreadQuestionContextById: ProjectionSnapshotQueryShape["getThreadQuestionContextById"] =
    (threadId) =>
      Effect.gen(function* () {
        // Reuse the detail projection's exact pending lifecycle selection and
        // bounded extra retention. This read needs no messages, plans,
        // checkpoints or subagent-history hydration to expose callback state.
        const [shell, rows] = yield* sql
          .withTransaction(
            Effect.all([
              getThreadShellById(threadId),
              listThreadActivityRowsByThread({ threadId }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getThreadQuestionContextById:listActivities:query",
                    "ProjectionSnapshotQuery.getThreadQuestionContextById:listActivities:decodeRows",
                  ),
                ),
              ),
            ]),
          )
          .pipe(
            Effect.mapError((error) =>
              isPersistenceError(error)
                ? error
                : toPersistenceSqlError(
                    "ProjectionSnapshotQuery.getThreadQuestionContextById:query",
                  )(error),
            ),
          );
        if (Option.isNone(shell)) return Option.none();
        const context = {
          ...shell.value,
          activities: yield* resolveAstreaActivities(sql, threadId, rows.map(mapActivityRow)).pipe(
            Effect.mapError(
              () =>
                new PersistenceDecodeError({
                  operation: "ProjectionSnapshotQuery.astreaQuestions",
                  issue: "Encrypted questions unavailable.",
                }),
            ),
          ),
          pendingRequestRetentionTruncated: rows[0]?.pendingRequestRetentionTruncated === 1,
        };
        // Legacy rows may lack ledger sequences. The same ordering repair as
        // full detail preserves exact request/resolution order without
        // pretending an empty transcript was hydrated.
        return Option.some(
          yield* repairLegacyThreadActivityOrder(context).pipe(
            Effect.mapError(
              toPersistenceSqlError(
                "ProjectionSnapshotQuery.getThreadQuestionContextById:repairLegacyActivityOrder",
              ),
            ),
          ),
        );
      });

  const repairLoadedThreadDetail = (
    loaded: Effect.Success<ReturnType<typeof loadThreadDetailById>>,
    operation: string,
  ) => {
    if (loaded.subagentRetentionHydrated || Option.isNone(loaded.thread)) {
      return Effect.succeed(loaded.thread);
    }
    return repairLegacyThreadActivityOrder(loaded.thread.value).pipe(
      Effect.map(Option.some),
      Effect.mapError(toPersistenceSqlError(operation)),
    );
  };

  const getThreadDetailById: ProjectionSnapshotQueryShape["getThreadDetailById"] = (threadId) =>
    Effect.gen(function* () {
      const hydration = yield* runForegroundLifecycleHydration(threadId);
      const loaded = yield* sql.withTransaction(loadThreadDetailById(threadId)).pipe(
        Effect.mapError((error) => {
          if (isPersistenceError(error)) return error;
          return toPersistenceSqlError("ProjectionSnapshotQuery.getThreadDetailById:query")(error);
        }),
      );
      const detail = yield* repairLoadedThreadDetail(
        loaded,
        "ProjectionSnapshotQuery.getThreadDetailById:repairLegacyActivityOrder",
      );
      if (!hydration.complete && !hydration.retired) {
        yield* scheduleLifecycleHydration(threadId);
      }
      if (Option.isNone(detail)) return detail;
      return Option.some(
        yield* resolveAstreaThread(sql, detail.value).pipe(
          Effect.mapError(
            () =>
              new PersistenceDecodeError({
                operation: "ProjectionSnapshotQuery.astreaContent",
                issue: "AstreaAI encrypted chat is locked.",
              }),
          ),
        ),
      );
    });

  const getThreadDetailSnapshotById: ProjectionSnapshotQueryShape["getThreadDetailSnapshotById"] = (
    threadId,
  ) =>
    Effect.gen(function* () {
      const hydration = yield* runForegroundLifecycleHydration(threadId);
      const [loaded, stateRows] = yield* sql
        .withTransaction(
          Effect.all([
            loadThreadDetailById(threadId),
            listProjectionStateRows(undefined).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadDetailSnapshotById:listProjectionState:query",
                  "ProjectionSnapshotQuery.getThreadDetailSnapshotById:listProjectionState:decodeRows",
                ),
              ),
            ),
          ]),
        )
        .pipe(
          Effect.mapError((error) => {
            if (isPersistenceError(error)) {
              return error;
            }
            return toPersistenceSqlError(
              "ProjectionSnapshotQuery.getThreadDetailSnapshotById:query",
            )(error);
          }),
        );
      const threadDetail = yield* repairLoadedThreadDetail(
        loaded,
        "ProjectionSnapshotQuery.getThreadDetailSnapshotById:repairLegacyActivityOrder",
      );
      if (!hydration.complete && !hydration.retired) {
        yield* scheduleLifecycleHydration(threadId);
      }
      if (Option.isNone(threadDetail)) return Option.none();
      return Option.some({
        snapshotSequence: computeSnapshotSequence(stateRows),
        thread: yield* resolveAstreaThread(
          sql,
          threadDetail.value,
          computeSnapshotSequence(stateRows),
        ).pipe(Effect.orElseSucceed(() => threadDetail.value)),
      });
    });

  const getContextBootstrapRow = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: Schema.Struct({ pending: Schema.Literals([0, 1]) }),
    execute: (threadId) => sql`
      SELECT pending FROM projection_thread_context_bootstraps WHERE thread_id = ${threadId}
    `,
  });

  const getThreadAsyncQuestionActivitiesPage: ProjectionSnapshotQueryShape["getThreadAsyncQuestionActivitiesPage"] =
    (input) =>
      Effect.gen(function* () {
        const limit = input.limit ?? 20;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)
          return yield* new PersistenceDecodeError({
            operation: "ProjectionSnapshotQuery.questionPage:limit",
            issue: "Question pages require a finite limit from 1 to 64.",
          });
        const before =
          input.before === undefined
            ? undefined
            : yield* Schema.decodeUnknownEffect(OrchestrationThreadActivityCursor)(
                input.before,
              ).pipe(
                Effect.mapError(
                  toPersistenceDecodeError("ProjectionSnapshotQuery.questionPage:cursor"),
                ),
              );
        const predicate =
          before === undefined
            ? sql`thread_id = ${input.threadId} AND kind = 'provider.async-questions'`
            : sql`thread_id = ${input.threadId} AND kind = 'provider.async-questions'
              AND (created_at < ${before.createdAt}
                OR (created_at = ${before.createdAt} AND activity_id < ${before.activityId}))`;
        // Creation time/id are immutable when handled indexes are updated.
        // The existing index therefore bounds both scanning and hydration,
        // whereas ordering by the mutable sequence would sort the whole lane
        // and could move a handled question across an already issued cursor.
        const rows = yield* sql<BoundedQuestionActivityRow>`
          SELECT activity_id AS id, turn_id AS "turnId", tone, kind, summary,
            CASE WHEN length(CAST(payload_json AS BLOB)) <= ${MAX_QUESTION_ACTIVITY_BYTES}
              THEN payload_json ELSE NULL END AS "payloadJson",
            sequence, created_at AS "createdAt"
          FROM projection_thread_activities
            INDEXED BY idx_projection_thread_activities_thread_kind_created_id
          WHERE ${predicate}
          ORDER BY created_at DESC, activity_id DESC
          LIMIT ${limit + 1}
        `.pipe(
          Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.questionPage:query")),
        );
        const selected = rows.slice(0, limit);
        const activities: OrchestrationThreadActivity[] = [];
        let omittedCount = 0;
        for (const row of selected) {
          const decoded = decodeBoundedQuestionActivity(row);
          if (Option.isSome(decoded)) activities.push(decoded.value);
          else omittedCount += 1;
        }
        const hasMore = rows.length > limit;
        const last = selected.at(-1);
        const nextCursor =
          hasMore && last
            ? yield* Schema.decodeUnknownEffect(OrchestrationThreadActivityCursor)({
                sequence: last.sequence,
                createdAt: last.createdAt,
                activityId: last.id,
              }).pipe(
                Effect.mapError(
                  toPersistenceDecodeError("ProjectionSnapshotQuery.questionPage:nextCursor"),
                ),
              )
            : null;
        return { activities, hasMore, nextCursor, omittedCount };
      });

  const getThreadAsyncQuestionActivity: ProjectionSnapshotQueryShape["getThreadAsyncQuestionActivity"] =
    (input) =>
      Effect.gen(function* () {
        if (!ASYNC_QUESTION_ACTIVITY_ID.test(input.activityId)) return Option.none();
        const [row] = yield* sql<BoundedQuestionActivityRow>`
          SELECT activity_id AS id, turn_id AS "turnId", tone, kind, summary,
            CASE WHEN length(CAST(payload_json AS BLOB)) <= ${MAX_QUESTION_ACTIVITY_BYTES}
              THEN payload_json ELSE NULL END AS "payloadJson",
            sequence, created_at AS "createdAt"
          FROM projection_thread_activities
          WHERE activity_id = ${input.activityId} AND thread_id = ${input.threadId}
            AND kind = 'provider.async-questions'
          LIMIT 1
        `.pipe(
          Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.exactQuestion:query")),
        );
        return row ? decodeBoundedQuestionActivity(row) : Option.none();
      });

  return {
    hasActiveDesktopWork: () =>
      Effect.gen(function* () {
        // Reuse the shell's canonical lifecycle reconciliation, including ready
        // rows with a still-running exact turn and terminalized stale sessions.
        // Read only finite lifecycle columns, never titles/transcripts/history.
        const roots = yield* sql<
          SessionLifecycle & {
            latestTurnId: TurnId | null;
            latestState: OrchestrationLatestTurn["state"] | null;
            latestCompletedAt: string | null;
          }
        >`
        SELECT sessions.status, sessions.active_turn_id AS "activeTurnId",
          NULL AS "lastError", sessions.updated_at AS "updatedAt",
          turns.turn_id AS "latestTurnId", turns.state AS "latestState",
          turns.completed_at AS "latestCompletedAt"
        FROM projection_thread_sessions AS sessions
        LEFT JOIN projection_threads AS threads ON threads.thread_id = sessions.thread_id
        LEFT JOIN projection_turns AS turns ON turns.thread_id = threads.thread_id
          AND turns.turn_id = threads.latest_turn_id
        WHERE sessions.status IN ('starting', 'running')
          OR (sessions.status = 'ready' AND sessions.active_turn_id IS NOT NULL)
        LIMIT 4097
      `.pipe(Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.desktopRoots")));
        // More than 4096 candidate roots is explicit conservative power intent,
        // not permission to load an unbounded model or claim all work is idle.
        if (
          roots.length > 4096 ||
          roots.some((row) => {
            const latest =
              row.latestTurnId !== null && row.latestState !== null
                ? {
                    turnId: row.latestTurnId,
                    state: row.latestState,
                    completedAt: row.latestCompletedAt,
                  }
                : null;
            const session = reconcileSessionLifecycle(row, latest);
            return session.status === "starting" || session.status === "running";
          })
        )
          return true;
        return yield* sql<{ active: number }>`
        WITH ${liveWorkBindingCtes(null)}
        SELECT EXISTS (SELECT 1 FROM current_live_work_heads WHERE active = 1) AS active
      `.pipe(
          Effect.map((rows) => rows[0]?.active === 1),
          Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.desktopChildren")),
        );
      }),
    getCommandReadModel,
    hasPendingContextBootstrap: (threadId) =>
      getContextBootstrapRow(threadId).pipe(
        Effect.map((row) => Option.isSome(row) && row.value.pending === 1),
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.hasPendingContextBootstrap:query",
            "ProjectionSnapshotQuery.hasPendingContextBootstrap:decodeRow",
          ),
        ),
      ),
    getSnapshot,
    getShellSnapshot,
    getArchivedShellSnapshot,
    getDeletedShellSnapshot,
    getSnapshotSequence,
    getThreadForkSourceVersion: (threadId) =>
      readThreadForkSourceVersion(sql, threadId).pipe(
        Effect.mapError(
          toPersistenceSqlError("ProjectionSnapshotQuery.getThreadForkSourceVersion"),
        ),
      ),
    getThreadForkMessageCount: (threadId) =>
      sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM (
        SELECT 1 FROM projection_thread_messages INDEXED BY idx_projection_thread_messages_thread_created_id
        WHERE thread_id = ${threadId} LIMIT 2001
      )
    `.pipe(
        Effect.map((rows) => rows[0]!.count),
        Effect.mapError(toPersistenceSqlError("ProjectionSnapshotQuery.getThreadForkMessageCount")),
      ),
    getCounts,
    getActiveProjectByWorkspaceRoot,
    getProjectShellById,
    listProjects: () =>
      listProjectRows(undefined).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.listProjects:query",
            "ProjectionSnapshotQuery.listProjects:decodeRows",
          ),
        ),
        Effect.map((rows) =>
          rows.map((row): OrchestrationProject => ({
            id: row.projectId,
            title: row.title,
            workspaceRoot: row.workspaceRoot,
            additionalWorkspaceRoots: row.additionalWorkspaceRoots,
            defaultModelSelection: row.defaultModelSelection,
            scripts: row.scripts,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            deletedAt: row.deletedAt,
          })),
        ),
      ),
    getFirstActiveThreadIdByProjectId,
    getThreadCheckpointContext,
    getThreadShellById,
    getThreadRuntimeShellById,
    getThreadShellByIdIncludingArchived,
    getThreadOrganization,
    getThreadContextWindowActivity: (threadId) =>
      getThreadContextWindowRow({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadContextWindowActivity:query",
            "ProjectionSnapshotQuery.getThreadContextWindowActivity:decodeRow",
          ),
        ),
        Effect.map(Option.map(mapActivityRow)),
      ),
    getThreadAsyncQuestionActivitiesPage,
    getThreadAsyncQuestionActivity,
    getPostTerminalStaleSteerCandidates,
    getCodexSteerAcceptanceEvidence,
    getUnsettledCodexSteerIntentEvents,
    getCodexSteerIntentRecoveryBarriers,
    getThreadTurnActivityPage,
    getThreadActivityDiagnostic: diagnosticStore.read,
    getThreadTurnWorkLogPresence,
    hasThreadTurnSubagentActivity,
    getThreadDetailById,
    getThreadWorkStatusById: (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const thread = yield* getThreadShellById(threadId);
            if (Option.isNone(thread)) return Option.none();
            // Reuse canonical pending-start ownership in the same read transaction;
            // do not combine an old root with a newer removed placeholder.
            const pending = yield* turns.getPendingTurnStartByThreadId({ threadId });
            return Option.some({
              thread: thread.value,
              pendingTurnStart: Option.isSome(pending)
                ? { messageId: pending.value.messageId, requestedAt: pending.value.requestedAt }
                : null,
            });
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            isPersistenceError(error)
              ? error
              : toPersistenceSqlError("ProjectionSnapshotQuery.getThreadWorkStatusById:query")(
                  error,
                ),
          ),
        ),
    getThreadMessageTail: ({ threadId, limit }) =>
      Effect.gen(function* () {
        const boundedLimit = yield* Schema.decodeUnknownEffect(
          Schema.Number.check(
            Schema.isInt(),
            Schema.isGreaterThanOrEqualTo(0),
            Schema.isLessThanOrEqualTo(100),
          ),
        )(limit).pipe(
          Effect.mapError(
            toPersistenceDecodeError("ProjectionSnapshotQuery.getThreadMessageTail:limit"),
          ),
        );
        if (boundedLimit === 0) return { messages: [], hasMore: false };
        const rows = yield* sql`
        SELECT message_id AS id, role,
          CASE WHEN length(CAST(text AS BLOB)) <= 65536 THEN text ELSE '' END AS text,
          CASE WHEN length(CAST(text AS BLOB)) <= 65536 THEN 0 ELSE 1 END AS omitted,
          turn_id AS "turnId", is_streaming AS streaming, created_at AS "createdAt", updated_at AS "updatedAt"
        FROM projection_thread_messages WHERE thread_id = ${threadId}
        ORDER BY created_at DESC, message_id DESC LIMIT ${boundedLimit + 1}
      `.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Array(
                Schema.Struct({
                  id: MessageId,
                  role: Schema.Literals(["user", "assistant", "system"]),
                  text: Schema.String,
                  omitted: Schema.Number,
                  turnId: Schema.NullOr(TurnId),
                  streaming: Schema.Number,
                  createdAt: IsoDateTime,
                  updatedAt: IsoDateTime,
                }),
              ),
            ),
          ),
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadMessageTail:query",
              "ProjectionSnapshotQuery.getThreadMessageTail:decode",
            ),
          ),
        );
        return {
          messages: rows
            .slice(0, boundedLimit)
            .reverse()
            .map(({ omitted, streaming, ...row }) => ({
              ...row,
              streaming: streaming === 1,
              textOmitted: omitted === 1,
            })),
          hasMore: rows.length > boundedLimit,
        };
      }),
    getThreadQuestionContextById,
    getThreadDetailSnapshotById,
  } satisfies ProjectionSnapshotQueryShape;
});

export const OrchestrationProjectionSnapshotQueryLive = Layer.effect(
  ProjectionSnapshotQuery,
  makeProjectionSnapshotQuery,
).pipe(Layer.provide(ProjectionTurnRepositoryLive));
