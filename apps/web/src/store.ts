import type {
  ApprovalRequestId,
  EnvironmentId,
  ModelSelection,
  MessageId,
  OrchestrationCheckpointSummary,
  OrchestrationEvent,
  OrchestrationLatestTurn,
  OrchestrationMessage,
  OrchestrationProposedPlanId,
  OrchestrationProposedPlan,
  OrchestrationQueuedFollowUp,
  OrchestrationReadModel,
  OrchestrationShellSnapshot,
  OrchestrationShellStreamEvent,
  OrchestrationSession,
  OrchestrationSessionStatus,
  OrchestrationThread,
  OrchestrationThreadShell,
  OrchestrationThreadActivity,
  ProjectId,
  ProviderThreadGoal,
  ScopedProjectRef,
  ScopedThreadRef,
} from "@cafecode/contracts";
import {
  isCodexNativeRetryWarningPayload,
  isProviderDriverKind,
  MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN,
  ProviderDriverKind,
  RuntimeSubagentPresentation,
  THREAD_DETAIL_ACTIVITY_WINDOW_LIMIT,
} from "@cafecode/contracts";
import type { ThreadId, TurnId } from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { resolveModelSlugForProvider } from "@cafecode/shared/model";
import { derivePendingRequestRetention } from "@cafecode/shared/pendingRequestRetention";
import {
  STEER_RECEIPT_ACTIVITY_KINDS,
  STEER_RECEIPT_RETENTION_LIMIT,
} from "@cafecode/shared/providerWorkLog";
import { create } from "zustand";
import {
  type ChatMessage,
  type Project,
  type ProposedPlan,
  type SidebarThreadSummary,
  type ThreadOrganizationDetail,
  type Thread,
  type ThreadSession,
  type ThreadShell,
  type ThreadTurnState,
  type TurnDiffSummary,
} from "./types";
import { resolveEnvironmentHttpUrl } from "./environments/runtime";
import { sanitizeThreadErrorMessage } from "./rpc/transportError";
import {
  createMessageWindow,
  MAX_THREAD_MESSAGES,
  replaceWindowMessage,
  upsertWindowMessage,
  windowMessageById,
  type MessageWindow,
} from "./messageWindow";
import { getThreadFromEnvironmentState } from "./threadDerivation";
import { readTurnConfiguration } from "./turnConfiguration";
import { readWorkflowTaskPresentation } from "./workflowTaskActivity";
import { subagentLimitsEqual } from "./subagentConcurrency";
import { threadForkPrefix } from "./lib/threadForkPrefix";
import { isCurrentCodexRecoveryMarker, latestCodexPreparationMarker } from "./codexRecovery";
import { compareActivityWindowOrder } from "./activityOrder";
const isProviderDriverKindValue = Schema.is(ProviderDriverKind);
const isRuntimeSubagentPresentation = Schema.is(RuntimeSubagentPresentation);

export interface EnvironmentState {
  projectIds: ProjectId[];
  projectById: Record<ProjectId, Project>;

  // ---------------------------------------------------------------------------
  // Thread bookkeeping — written by BOTH shell stream and detail stream.
  // Both streams ensure the thread is registered here; the bookkeeping is
  // additive (append-only IDs) so concurrent writes are safe.
  // ---------------------------------------------------------------------------
  threadIds: ThreadId[];
  threadIdsByProjectId: Record<ProjectId, ThreadId[]>;

  // ---------------------------------------------------------------------------
  // Thread shell / session / turn — written by BOTH shell stream and detail
  // stream.  The shell stream is the *authoritative* source (server pre-
  // computes these from the projection pipeline), but the detail stream also
  // writes them so the active thread has up-to-date state even if the shell
  // event hasn't arrived yet.  Structural equality checks in both write
  // functions prevent unnecessary React re-renders when both streams deliver
  // equivalent data.
  // ---------------------------------------------------------------------------
  threadShellById: Record<ThreadId, ThreadShell>;
  /**
   * Exact-thread policy authority, committed atomically with its shell. This
   * is not the environment cursor: another chat's event proves nothing about
   * this chat's policy. Optional for existing in-memory fixture/state shapes.
   */
  subagentPolicySequenceByThreadId?: Record<ThreadId, number>;
  /** Independent watermark: unrelated subagent saves cannot certify context intent. */
  codexContextPolicySequenceByThreadId?: Record<ThreadId, number>;
  /** Partial metadata updates may save post-turn policy independently of the window. */
  codexPostTurnPolicySequenceByThreadId?: Record<ThreadId, number>;
  threadSessionById: Record<ThreadId, ThreadSession | null>;
  threadTurnStateById: Record<ThreadId, ThreadTurnState>;

  // ---------------------------------------------------------------------------
  // Thread detail content — written ONLY by the detail stream
  // (writeThreadState / syncServerThreadDetail).  The shell stream never
  // touches these.
  // ---------------------------------------------------------------------------
  messageWindowByThreadId: Record<ThreadId, MessageWindow>;
  activityIdsByThreadId: Record<ThreadId, string[]>;
  activityByThreadId: Record<ThreadId, Record<string, OrchestrationThreadActivity>>;
  /** Detail-only display omission; absence on a legacy snapshot stays unknown. */
  pendingRequestRetentionTruncatedByThreadId?: Record<ThreadId, boolean | undefined>;
  /** Detail-only provider-owned goal state; shell snapshots intentionally omit objectives. */
  threadGoalById?: Record<ThreadId, ProviderThreadGoal | null>;
  /** Detail-only origin/description/provenance, read by the metadata dialog. */
  threadOrganizationById?: Record<ThreadId, ThreadOrganizationDetail>;
  /** Server-owned follow-up queue items per thread. */
  queuedFollowUpsByThreadId?: Record<ThreadId, readonly OrchestrationQueuedFollowUp[]>;
  /** Server-owned follow-up queue pause flags per thread. */
  followUpQueuePausedByThreadId?: Record<ThreadId, boolean>;
  /** Server-projected snoozed user-input request IDs (stops auto-continue across all devices). */
  snoozedUserInputRequestIdsByThreadId?: Record<ThreadId, readonly ApprovalRequestId[]>;
  proposedPlanIdsByThreadId: Record<ThreadId, string[]>;
  proposedPlanByThreadId: Record<ThreadId, Record<string, ProposedPlan>>;
  turnDiffIdsByThreadId: Record<ThreadId, TurnId[]>;
  turnDiffSummaryByThreadId: Record<ThreadId, Record<TurnId, TurnDiffSummary>>;

  // ---------------------------------------------------------------------------
  // Sidebar summary — written ONLY by the shell stream
  // (writeThreadShellState / mapThreadShell).  Pre-computed server-side with
  // fields like latestUserMessageAt, hasPendingApprovals, etc.  The detail
  // stream must NOT write here; the shell stream is the single source of
  // truth for sidebar data.
  // ---------------------------------------------------------------------------
  sidebarThreadSummaryById: Record<ThreadId, SidebarThreadSummary>;

  bootstrapComplete: boolean;
}

export interface AppState {
  activeEnvironmentId: EnvironmentId | null;
  environmentStateById: Record<string, EnvironmentState>;
}

const initialEnvironmentState: EnvironmentState = {
  projectIds: [],
  projectById: {},
  threadIds: [],
  threadIdsByProjectId: {},
  threadShellById: {},
  subagentPolicySequenceByThreadId: {},
  codexContextPolicySequenceByThreadId: {},
  codexPostTurnPolicySequenceByThreadId: {},
  threadSessionById: {},
  threadTurnStateById: {},
  messageWindowByThreadId: {},
  activityIdsByThreadId: {},
  activityByThreadId: {},
  pendingRequestRetentionTruncatedByThreadId: {},
  threadGoalById: {},
  proposedPlanIdsByThreadId: {},
  proposedPlanByThreadId: {},
  turnDiffIdsByThreadId: {},
  turnDiffSummaryByThreadId: {},
  sidebarThreadSummaryById: {},
  bootstrapComplete: false,
};

const initialState: AppState = {
  activeEnvironmentId: null,
  environmentStateById: {},
};

const MAX_THREAD_CHECKPOINTS = 500;
const MAX_THREAD_PROPOSED_PLANS = 200;
const MAX_THREAD_ACTIVITIES = THREAD_DETAIL_ACTIVITY_WINDOW_LIMIT;
const EMPTY_THREAD_IDS: ThreadId[] = [];

function arraysEqual<T>(left: readonly T[], right: readonly T[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

// Accepts the open `instanceId` string carried on `ModelSelection`; malformed
// values pass through unchanged, while valid slugs use any registered alias
// table for model normalization.
function compareQueuedFollowUps(
  left: OrchestrationQueuedFollowUp,
  right: OrchestrationQueuedFollowUp,
): number {
  return (
    left.sortOrder - right.sortOrder ||
    left.queuedAt.localeCompare(right.queuedAt) ||
    left.id.localeCompare(right.id)
  );
}

function normalizeModelSelection<T extends { instanceId: string; model: string }>(selection: T): T {
  if (!isProviderDriverKind(selection.instanceId)) {
    return selection;
  }
  return {
    ...selection,
    model: resolveModelSlugForProvider(selection.instanceId, selection.model),
  };
}

function modelSelectionsEqual(
  left: ModelSelection | null | undefined,
  right: ModelSelection | null | undefined,
): boolean {
  if (left === right) return true;
  if (left == null || right == null) return false;
  if (left.instanceId !== right.instanceId || left.model !== right.model) return false;
  const leftOptions = left.options ?? [];
  const rightOptions = right.options ?? [];
  return (
    leftOptions.length === rightOptions.length &&
    leftOptions.every(
      (option, index) =>
        option.id === rightOptions[index]?.id && option.value === rightOptions[index]?.value,
    )
  );
}

function mapProjectScripts(scripts: ReadonlyArray<Project["scripts"][number]>): Project["scripts"] {
  return scripts.map((script) => ({ ...script }));
}

function mapSession(session: OrchestrationSession): ThreadSession {
  return {
    provider: toLegacyProvider(session.providerName),
    providerInstanceId: session.providerInstanceId ?? undefined,
    status: toLegacySessionStatus(session.status),
    orchestrationStatus: session.status,
    activeTurnId: session.activeTurnId ?? undefined,
    createdAt: session.updatedAt,
    updatedAt: session.updatedAt,
    ...(session.subagentRuntimeId !== undefined
      ? { subagentRuntimeId: session.subagentRuntimeId }
      : {}),
    ...(session.maxConcurrentSubagents !== undefined
      ? { maxConcurrentSubagents: session.maxConcurrentSubagents }
      : {}),
    ...(session.codexContextWindowOverride !== undefined
      ? { codexContextWindowOverride: session.codexContextWindowOverride }
      : {}),
    ...(session.codexAutoCompactTokenLimit !== undefined
      ? { codexAutoCompactTokenLimit: session.codexAutoCompactTokenLimit }
      : {}),
    ...(session.lastError ? { lastError: session.lastError } : {}),
  };
}

function mapMessage(environmentId: EnvironmentId, message: OrchestrationMessage): ChatMessage {
  const attachments = message.attachments?.map((attachment) =>
    attachment.type === "file"
      ? attachment
      : {
          type: "image" as const,
          id: attachment.id,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          previewUrl: resolveEnvironmentHttpUrl({
            environmentId,
            pathname: attachmentPreviewRoutePath(attachment.id),
          }),
        },
  );

  return {
    id: message.id,
    role: message.role,
    text: message.text,
    turnId: message.turnId,
    ...(message.originatingTurn ? { originatingTurn: message.originatingTurn } : {}),
    createdAt: message.createdAt,
    streaming: message.streaming,
    ...(message.streaming ? {} : { completedAt: message.updatedAt }),
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
  };
}

function mapProposedPlan(proposedPlan: OrchestrationProposedPlan): ProposedPlan {
  return {
    id: proposedPlan.id,
    turnId: proposedPlan.turnId,
    planMarkdown: proposedPlan.planMarkdown,
    implementedAt: proposedPlan.implementedAt,
    implementationThreadId: proposedPlan.implementationThreadId,
    createdAt: proposedPlan.createdAt,
    updatedAt: proposedPlan.updatedAt,
  };
}

function mapTurnDiffSummary(checkpoint: OrchestrationCheckpointSummary): TurnDiffSummary {
  return {
    turnId: checkpoint.turnId,
    completedAt: checkpoint.completedAt,
    status: checkpoint.status,
    assistantMessageId: checkpoint.assistantMessageId ?? undefined,
    checkpointTurnCount: checkpoint.checkpointTurnCount,
    checkpointRef: checkpoint.checkpointRef,
    files: checkpoint.files.map((file) => ({ ...file })),
  };
}

function mapProject(
  project:
    | OrchestrationReadModel["projects"][number]
    | OrchestrationShellSnapshot["projects"][number],
  environmentId: EnvironmentId,
): Project {
  return {
    id: project.id,
    environmentId,
    name: project.title,
    cwd: project.workspaceRoot,
    additionalWorkspaceRoots: [...(project.additionalWorkspaceRoots ?? [])],
    repositoryIdentity: project.repositoryIdentity ?? null,
    defaultModelSelection: project.defaultModelSelection
      ? normalizeModelSelection(project.defaultModelSelection)
      : null,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    scripts: mapProjectScripts(project.scripts),
  };
}

function mapThread(thread: OrchestrationThread, environmentId: EnvironmentId): Thread {
  const error = sanitizeThreadErrorMessage(thread.session?.lastError);
  return {
    id: thread.id,
    environmentId,
    codexThreadId: null,
    projectId: thread.projectId,
    title: thread.title,
    modelSelection: normalizeModelSelection(thread.modelSelection),
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    subagentLimits: thread.subagentLimits,
    codexContextWindowOverride: thread.codexContextWindowOverride,
    codexPostTurnPercent: thread.codexPostTurnPercent,
    session: thread.session ? mapSession(thread.session) : null,
    messages: thread.messages.map((message) => mapMessage(environmentId, message)),
    proposedPlans: thread.proposedPlans.map(mapProposedPlan),
    error,
    errorOrigin: error === null ? undefined : "provider",
    createdAt: thread.createdAt,
    archivedAt: thread.archivedAt,
    updatedAt: thread.updatedAt,
    ...(thread.lastReadAt !== undefined ? { lastReadAt: thread.lastReadAt } : {}),
    latestTurn: thread.latestTurn,
    pendingSourceProposedPlan: thread.latestTurn?.sourceProposedPlan,
    branch: thread.projectId === null ? null : thread.branch,
    worktreePath: thread.projectId === null ? null : thread.worktreePath,
    turnDiffSummaries: thread.checkpoints.map(mapTurnDiffSummary),
    activities: thread.activities.map((activity) => ({ ...activity })),
    pendingRequestRetentionTruncated: thread.pendingRequestRetentionTruncated,
    goal:
      thread.goal !== undefined && thread.goal !== null && thread.goal.threadId === thread.id
        ? { ...thread.goal }
        : null,
    ...(thread.queuedFollowUps !== undefined && thread.queuedFollowUps.length > 0
      ? { queuedFollowUps: thread.queuedFollowUps }
      : {}),
    ...(thread.followUpQueuePaused === true ? { followUpQueuePaused: true } : {}),
    organization: {
      groupId: thread.groupId ?? null,
      origin: thread.origin ?? null,
      description: thread.description ?? null,
      provenance: thread.provenance ?? null,
    },
  };
}

function mapThreadShell(
  thread: OrchestrationThreadShell,
  environmentId: EnvironmentId,
): {
  shell: ThreadShell;
  session: ThreadSession | null;
  turnState: ThreadTurnState;
  summary: SidebarThreadSummary;
} {
  const error = sanitizeThreadErrorMessage(thread.session?.lastError);
  const shell: ThreadShell = {
    id: thread.id,
    environmentId,
    codexThreadId: null,
    projectId: thread.projectId,
    title: thread.title,
    modelSelection: normalizeModelSelection(thread.modelSelection),
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    subagentLimits: thread.subagentLimits,
    codexContextWindowOverride: thread.codexContextWindowOverride,
    codexPostTurnPercent: thread.codexPostTurnPercent,
    error,
    errorOrigin: error === null ? undefined : "provider",
    createdAt: thread.createdAt,
    archivedAt: thread.archivedAt,
    updatedAt: thread.updatedAt,
    ...(thread.lastReadAt !== undefined ? { lastReadAt: thread.lastReadAt } : {}),
    branch: thread.projectId === null ? null : thread.branch,
    worktreePath: thread.projectId === null ? null : thread.worktreePath,
  };
  const session = thread.session ? mapSession(thread.session) : null;
  const turnState: ThreadTurnState = {
    latestTurn: thread.latestTurn,
    pendingSourceProposedPlan: thread.latestTurn?.sourceProposedPlan,
  };
  const summary: SidebarThreadSummary = {
    id: thread.id,
    environmentId,
    projectId: thread.projectId,
    title: thread.title,
    interactionMode: thread.interactionMode,
    session,
    createdAt: thread.createdAt,
    archivedAt: thread.archivedAt,
    updatedAt: thread.updatedAt,
    ...(thread.lastReadAt !== undefined ? { lastReadAt: thread.lastReadAt } : {}),
    latestTurn: thread.latestTurn,
    branch: thread.projectId === null ? null : thread.branch,
    worktreePath: thread.projectId === null ? null : thread.worktreePath,
    latestUserMessageAt: thread.latestUserMessageAt,
    hasPendingApprovals: thread.hasPendingApprovals,
    hasPendingUserInput: thread.hasPendingUserInput,
    hasActionableProposedPlan: thread.hasActionableProposedPlan,
    liveWork: thread.liveWork,
    groupId: thread.groupId ?? null,
    ...(thread.origin ? { origin: thread.origin } : {}),
    ...(thread.ownedGroups && thread.ownedGroups.length > 0
      ? { ownedGroups: thread.ownedGroups }
      : {}),
  };
  return {
    shell,
    session,
    turnState,
    summary,
  };
}

function toThreadShell(thread: Thread): ThreadShell {
  return {
    id: thread.id,
    environmentId: thread.environmentId,
    codexThreadId: thread.codexThreadId,
    projectId: thread.projectId,
    title: thread.title,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    subagentLimits: thread.subagentLimits,
    codexContextWindowOverride: thread.codexContextWindowOverride,
    codexPostTurnPercent: thread.codexPostTurnPercent,
    error: thread.error,
    errorOrigin: thread.errorOrigin,
    createdAt: thread.createdAt,
    archivedAt: thread.archivedAt,
    updatedAt: thread.updatedAt,
    ...(thread.lastReadAt !== undefined ? { lastReadAt: thread.lastReadAt } : {}),
    branch: thread.projectId === null ? null : thread.branch,
    worktreePath: thread.projectId === null ? null : thread.worktreePath,
  };
}

function toThreadTurnState(thread: Thread): ThreadTurnState {
  return {
    latestTurn: thread.latestTurn,
    ...(thread.pendingSourceProposedPlan
      ? { pendingSourceProposedPlan: thread.pendingSourceProposedPlan }
      : {}),
  };
}

function copiedThreadScopedId(targetThreadId: ThreadId, id: string): string {
  return `copy:${targetThreadId}:${id}`;
}

function copiedTurnId(targetThreadId: ThreadId, turnId: TurnId | null | undefined): TurnId | null {
  return turnId == null ? null : (copiedThreadScopedId(targetThreadId, turnId) as TurnId);
}

function cloneThreadContextForDuplicate(input: {
  readonly sourceThread: Thread;
  readonly targetThread: Thread;
  readonly duplicatedAt: string;
}): Thread {
  const { sourceThread, targetThread, duplicatedAt } = input;
  const latestTurn =
    sourceThread.latestTurn === null
      ? null
      : {
          ...sourceThread.latestTurn,
          turnId: copiedThreadScopedId(targetThread.id, sourceThread.latestTurn.turnId) as TurnId,
          state:
            sourceThread.latestTurn.state === "running"
              ? ("interrupted" as const)
              : sourceThread.latestTurn.state,
          completedAt:
            sourceThread.latestTurn.completedAt ??
            (sourceThread.latestTurn.state === "running" ? duplicatedAt : null),
          assistantMessageId:
            sourceThread.latestTurn.assistantMessageId === null
              ? null
              : (copiedThreadScopedId(
                  targetThread.id,
                  sourceThread.latestTurn.assistantMessageId,
                ) as MessageId),
          ...(sourceThread.latestTurn.sourceProposedPlan !== undefined
            ? {
                sourceProposedPlan:
                  sourceThread.latestTurn.sourceProposedPlan.threadId === sourceThread.id
                    ? {
                        threadId: targetThread.id,
                        planId: copiedThreadScopedId(
                          targetThread.id,
                          sourceThread.latestTurn.sourceProposedPlan.planId,
                        ) as OrchestrationProposedPlanId,
                      }
                    : sourceThread.latestTurn.sourceProposedPlan,
              }
            : {}),
        };

  return {
    ...targetThread,
    subagentLimits: sourceThread.subagentLimits ? { ...sourceThread.subagentLimits } : undefined,
    codexContextWindowOverride: sourceThread.codexContextWindowOverride,
    codexPostTurnPercent: sourceThread.codexPostTurnPercent,
    latestTurn,
    pendingSourceProposedPlan: latestTurn?.sourceProposedPlan,
    session: null,
    error: null,
    errorOrigin: undefined,
    // A duplicate carries visible conversation context into a fresh provider
    // session. Provider-owned goal continuation state must never cross that
    // new session boundary.
    goal: null,
    messages: sourceThread.messages.map((message) => ({
      ...message,
      id: copiedThreadScopedId(targetThread.id, message.id) as MessageId,
      turnId: copiedTurnId(targetThread.id, message.turnId),
      ...(message.originatingTurn
        ? {
            originatingTurn: {
              ...message.originatingTurn,
              turnId: copiedTurnId(targetThread.id, message.originatingTurn.turnId)!,
            },
          }
        : {}),
      streaming: false,
    })),
    proposedPlans: sourceThread.proposedPlans.map((plan) => ({
      ...plan,
      id: copiedThreadScopedId(targetThread.id, plan.id) as OrchestrationProposedPlanId,
      turnId: copiedTurnId(targetThread.id, plan.turnId),
      implementationThreadId:
        plan.implementationThreadId === sourceThread.id
          ? targetThread.id
          : plan.implementationThreadId,
    })),
    activities: sourceThread.activities
      .filter((activity) => activity.kind !== "user-input.requested")
      .map((activity): OrchestrationThreadActivity => {
        if (activity.sequence !== undefined) {
          return {
            id: copiedThreadScopedId(
              targetThread.id,
              activity.id,
            ) as OrchestrationThreadActivity["id"],
            tone: activity.tone,
            kind: activity.kind,
            summary: activity.summary,
            payload: activity.payload,
            turnId: copiedTurnId(targetThread.id, activity.turnId),
            sequence: activity.sequence,
            createdAt: activity.createdAt,
          };
        }
        return {
          id: copiedThreadScopedId(
            targetThread.id,
            activity.id,
          ) as OrchestrationThreadActivity["id"],
          tone: activity.tone,
          kind: activity.kind,
          summary: activity.summary,
          payload: activity.payload,
          turnId: copiedTurnId(targetThread.id, activity.turnId),
          createdAt: activity.createdAt,
        };
      }),
    turnDiffSummaries: sourceThread.turnDiffSummaries.map((summary): TurnDiffSummary => {
      const copiedSummary: TurnDiffSummary = {
        turnId: copiedThreadScopedId(targetThread.id, summary.turnId) as TurnId,
        completedAt: summary.completedAt,
        files: summary.files,
      };
      if (summary.status !== undefined) {
        copiedSummary.status = summary.status;
      }
      if (summary.checkpointRef !== undefined) {
        copiedSummary.checkpointRef = summary.checkpointRef;
      }
      if (summary.assistantMessageId !== undefined) {
        copiedSummary.assistantMessageId = copiedThreadScopedId(
          targetThread.id,
          summary.assistantMessageId,
        ) as MessageId;
      }
      if (summary.checkpointTurnCount !== undefined) {
        copiedSummary.checkpointTurnCount = summary.checkpointTurnCount;
      }
      return copiedSummary;
    }),
    updatedAt: duplicatedAt,
  };
}

function sourceProposedPlansEqual(
  left: OrchestrationLatestTurn["sourceProposedPlan"] | undefined,
  right: OrchestrationLatestTurn["sourceProposedPlan"] | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return left.threadId === right.threadId && left.planId === right.planId;
}

function latestTurnsEqual(
  left: OrchestrationLatestTurn | null | undefined,
  right: OrchestrationLatestTurn | null | undefined,
): boolean {
  if (left === right) return true;
  if (left == null || right == null) return false;
  return (
    left.turnId === right.turnId &&
    left.state === right.state &&
    left.requestedAt === right.requestedAt &&
    left.startedAt === right.startedAt &&
    left.completedAt === right.completedAt &&
    left.assistantMessageId === right.assistantMessageId &&
    sourceProposedPlansEqual(left.sourceProposedPlan, right.sourceProposedPlan)
  );
}

function threadSessionsEqual(
  left: ThreadSession | null | undefined,
  right: ThreadSession | null | undefined,
): boolean {
  if (left === right) return true;
  if (left == null || right == null) return false;
  return (
    left.provider === right.provider &&
    left.providerInstanceId === right.providerInstanceId &&
    left.status === right.status &&
    left.orchestrationStatus === right.orchestrationStatus &&
    left.activeTurnId === right.activeTurnId &&
    left.createdAt === right.createdAt &&
    left.updatedAt === right.updatedAt &&
    left.lastError === right.lastError &&
    left.subagentRuntimeId === right.subagentRuntimeId &&
    left.maxConcurrentSubagents === right.maxConcurrentSubagents &&
    left.codexContextWindowOverride === right.codexContextWindowOverride &&
    left.codexAutoCompactTokenLimit === right.codexAutoCompactTokenLimit
  );
}

function sidebarThreadSummariesEqual(
  left: SidebarThreadSummary | undefined,
  right: SidebarThreadSummary,
): boolean {
  return (
    left !== undefined &&
    left.id === right.id &&
    left.projectId === right.projectId &&
    left.title === right.title &&
    left.interactionMode === right.interactionMode &&
    threadSessionsEqual(left.session, right.session) &&
    left.createdAt === right.createdAt &&
    left.archivedAt === right.archivedAt &&
    left.updatedAt === right.updatedAt &&
    latestTurnsEqual(left.latestTurn, right.latestTurn) &&
    left.branch === right.branch &&
    left.worktreePath === right.worktreePath &&
    left.latestUserMessageAt === right.latestUserMessageAt &&
    left.hasPendingApprovals === right.hasPendingApprovals &&
    left.hasPendingUserInput === right.hasPendingUserInput &&
    left.hasActionableProposedPlan === right.hasActionableProposedPlan &&
    left.liveWork?.runtimeId === right.liveWork?.runtimeId &&
    left.liveWork?.taskCount === right.liveWork?.taskCount &&
    left.liveWork?.agentCount === right.liveWork?.agentCount &&
    left.liveWork?.unconfirmedAgentIdsTruncated === right.liveWork?.unconfirmedAgentIdsTruncated &&
    (left.liveWork?.unconfirmedAgentIds === right.liveWork?.unconfirmedAgentIds ||
      (left.liveWork?.unconfirmedAgentIds?.length === right.liveWork?.unconfirmedAgentIds?.length &&
        left.liveWork?.unconfirmedAgentIds?.every(
          (id, index) => id === right.liveWork?.unconfirmedAgentIds?.[index],
        ) === true)) &&
    (left.groupId ?? null) === (right.groupId ?? null) &&
    left.origin?.classification === right.origin?.classification &&
    left.origin?.source === right.origin?.source &&
    threadGroupSummariesEqual(left.ownedGroups, right.ownedGroups)
  );
}

function threadGroupSummariesEqual(
  left: SidebarThreadSummary["ownedGroups"],
  right: SidebarThreadSummary["ownedGroups"],
): boolean {
  if (left === right) return true;
  if ((left?.length ?? 0) !== (right?.length ?? 0)) return false;
  return (left ?? []).every((group, index) => {
    const other = right?.[index];
    return other !== undefined && group.id === other.id && group.title === other.title;
  });
}

function threadShellsEqual(left: ThreadShell | undefined, right: ThreadShell): boolean {
  return (
    left !== undefined &&
    left.id === right.id &&
    left.environmentId === right.environmentId &&
    left.codexThreadId === right.codexThreadId &&
    left.projectId === right.projectId &&
    left.title === right.title &&
    modelSelectionsEqual(left.modelSelection, right.modelSelection) &&
    left.runtimeMode === right.runtimeMode &&
    left.interactionMode === right.interactionMode &&
    subagentLimitsEqual(left.subagentLimits, right.subagentLimits) &&
    left.codexContextWindowOverride === right.codexContextWindowOverride &&
    left.error === right.error &&
    left.codexPostTurnPercent === right.codexPostTurnPercent &&
    left.errorOrigin === right.errorOrigin &&
    left.createdAt === right.createdAt &&
    left.archivedAt === right.archivedAt &&
    left.updatedAt === right.updatedAt &&
    left.branch === right.branch &&
    left.worktreePath === right.worktreePath
  );
}

function threadTurnStatesEqual(left: ThreadTurnState | undefined, right: ThreadTurnState): boolean {
  return (
    left !== undefined &&
    latestTurnsEqual(left.latestTurn, right.latestTurn) &&
    sourceProposedPlansEqual(left.pendingSourceProposedPlan, right.pendingSourceProposedPlan)
  );
}

function appendId<T extends string>(ids: readonly T[], id: T): T[] {
  return ids.includes(id) ? [...ids] : [...ids, id];
}

function removeId<T extends string>(ids: readonly T[], id: T): T[] {
  return ids.filter((value) => value !== id);
}

function buildActivitySlice(thread: Thread): {
  ids: string[];
  byId: Record<string, OrchestrationThreadActivity>;
} {
  return {
    ids: thread.activities.map((activity) => activity.id),
    byId: Object.fromEntries(
      thread.activities.map((activity) => [activity.id, activity] as const),
    ) as Record<string, OrchestrationThreadActivity>,
  };
}

function buildProposedPlanSlice(thread: Thread): {
  ids: string[];
  byId: Record<string, ProposedPlan>;
} {
  return {
    ids: thread.proposedPlans.map((plan) => plan.id),
    byId: Object.fromEntries(
      thread.proposedPlans.map((plan) => [plan.id, plan] as const),
    ) as Record<string, ProposedPlan>,
  };
}

function buildTurnDiffSlice(thread: Thread): {
  ids: TurnId[];
  byId: Record<TurnId, TurnDiffSummary>;
} {
  return {
    ids: thread.turnDiffSummaries.map((summary) => summary.turnId),
    byId: Object.fromEntries(
      thread.turnDiffSummaries.map((summary) => [summary.turnId, summary] as const),
    ) as Record<TurnId, TurnDiffSummary>,
  };
}

function getProjects(state: EnvironmentState): Project[] {
  return state.projectIds.flatMap((projectId) => {
    const project = state.projectById[projectId];
    return project ? [project] : [];
  });
}

function getThreads(state: EnvironmentState): Thread[] {
  return state.threadIds.flatMap((threadId) => {
    const thread = getThreadFromEnvironmentState(state, threadId);
    return thread ? [thread] : [];
  });
}

/**
 * Ensure a thread is registered in the bookkeeping indices (threadIds,
 * threadIdsByProjectId).  Shared by both the shell stream and detail stream
 * write paths — the bookkeeping is additive (append-only IDs) so concurrent
 * writes from both streams are safe.
 */
function ensureThreadRegistered(
  state: EnvironmentState,
  threadId: ThreadId,
  nextProjectId: ProjectId | null,
  previousProjectId: ProjectId | null | undefined,
): EnvironmentState {
  let nextState = state;

  if (!state.threadIds.includes(threadId)) {
    nextState = {
      ...nextState,
      threadIds: [...nextState.threadIds, threadId],
    };
  }

  let threadIdsByProjectId = nextState.threadIdsByProjectId;
  if (previousProjectId !== nextProjectId && previousProjectId) {
    const previousIds = threadIdsByProjectId[previousProjectId] ?? EMPTY_THREAD_IDS;
    const nextIds = removeId(previousIds, threadId);
    if (nextIds.length === 0) {
      const { [previousProjectId]: _removed, ...rest } = threadIdsByProjectId;
      threadIdsByProjectId = rest as Record<ProjectId, ThreadId[]>;
    } else if (!arraysEqual(previousIds, nextIds)) {
      threadIdsByProjectId = {
        ...threadIdsByProjectId,
        [previousProjectId]: nextIds,
      };
    }
  }
  // Shell snapshots rebuild the indices while retaining prior shells for
  // policy reconciliation. An unchanged project association therefore does
  // not prove membership is already indexed, including for open Desk chats.
  // Standalone shells remain catalog-only without a synthetic project key.
  if (nextProjectId !== null) {
    const projectThreadIds = threadIdsByProjectId[nextProjectId] ?? EMPTY_THREAD_IDS;
    const nextProjectThreadIds = appendId(projectThreadIds, threadId);
    if (!arraysEqual(projectThreadIds, nextProjectThreadIds)) {
      threadIdsByProjectId = {
        ...threadIdsByProjectId,
        [nextProjectId]: nextProjectThreadIds,
      };
    }
  }
  if (threadIdsByProjectId !== nextState.threadIdsByProjectId) {
    nextState = {
      ...nextState,
      threadIdsByProjectId,
    };
  }

  return nextState;
}

/** Reconcile exact-thread policy and its witness in the same state transaction. */
function reconcileThreadSubagentPolicy(
  state: EnvironmentState,
  shell: ThreadShell,
  sequence: number | undefined,
): { state: EnvironmentState; shell: ThreadShell } {
  const previousSequence = state.subagentPolicySequenceByThreadId?.[shell.id];
  if (previousSequence !== undefined && (sequence === undefined || sequence <= previousSequence)) {
    const previous = state.threadShellById[shell.id]?.subagentLimits;
    return {
      state,
      shell: subagentLimitsEqual(previous, shell.subagentLimits)
        ? shell
        : { ...shell, subagentLimits: previous },
    };
  }
  if (sequence === undefined) return { state, shell };
  return {
    shell,
    state: {
      ...state,
      subagentPolicySequenceByThreadId: {
        ...state.subagentPolicySequenceByThreadId,
        [shell.id]: sequence,
      },
    },
  };
}

/**
 * Both fields can share one metadata command but each has its own witness.
 * For example, a later window-only detail event cannot suppress an earlier
 * post-turn update still in flight from the shell stream (or vice versa).
 */
function reconcileThreadCodexContextPolicy(
  state: EnvironmentState,
  shell: ThreadShell,
  windowSequence: number | undefined,
  postTurnSequence: number | undefined,
): { state: EnvironmentState; shell: ThreadShell } {
  const previous = state.threadShellById[shell.id];
  for (const field of ["codexContextWindowOverride", "codexPostTurnPercent"] as const) {
    const isWindow = field === "codexContextWindowOverride";
    const watermark = isWindow
      ? "codexContextPolicySequenceByThreadId"
      : "codexPostTurnPolicySequenceByThreadId";
    const sequence = isWindow ? windowSequence : postTurnSequence;
    const previousSequence = state[watermark]?.[shell.id];
    if (
      previousSequence !== undefined &&
      (sequence === undefined || sequence <= previousSequence)
    ) {
      if (previous?.[field] !== shell[field]) shell = { ...shell, [field]: previous?.[field] };
    } else if (sequence !== undefined) {
      state = { ...state, [watermark]: { ...state[watermark], [shell.id]: sequence } };
    }
  }
  return { state, shell };
}

/**
 * Detail-stream writer owns messages, activities, plans and diffs, but also
 * keeps the shared shell/session/turn current. Policy watermarks travel with
 * their maps atomically; sidebar summaries remain shell-stream-only.
 */
function threadOrganizationsEqual(
  left: ThreadOrganizationDetail | undefined,
  right: ThreadOrganizationDetail,
): boolean {
  return (
    left !== undefined &&
    left.groupId === right.groupId &&
    left.description === right.description &&
    left.origin?.classification === right.origin?.classification &&
    left.origin?.source === right.origin?.source &&
    left.origin?.updatedAt === right.origin?.updatedAt &&
    left.provenance?.creationPath === right.provenance?.creationPath &&
    left.provenance?.originThreadId === right.provenance?.originThreadId &&
    left.provenance?.recordedAt === right.provenance?.recordedAt
  );
}

function threadGoalsEqual(
  left: ProviderThreadGoal | null | undefined,
  right: ProviderThreadGoal | null | undefined,
): boolean {
  if (left === right) return true;
  if (left == null || right == null) return false;
  return (
    left.threadId === right.threadId &&
    left.objective === right.objective &&
    left.status === right.status &&
    left.tokenBudget === right.tokenBudget &&
    left.tokensUsed === right.tokensUsed &&
    left.timeUsedSeconds === right.timeUsedSeconds &&
    left.createdAt === right.createdAt &&
    left.updatedAt === right.updatedAt
  );
}

function writeThreadState(
  state: EnvironmentState,
  nextThread: Thread,
  previousThread?: Thread,
  policySequence?: number,
  contextPolicySequence?: number,
  postTurnPolicySequence?: number,
): EnvironmentState {
  // Local lifecycle/error changes carry no policy witness. Qualified stream
  // snapshots/events alone may replace a previously sequenced policy.
  const subagentPolicy = reconcileThreadSubagentPolicy(
    state,
    toThreadShell(nextThread),
    policySequence,
  );
  const policy = reconcileThreadCodexContextPolicy(
    subagentPolicy.state,
    subagentPolicy.shell,
    contextPolicySequence,
    postTurnPolicySequence,
  );
  const nextShell = policy.shell;
  const nextTurnState = toThreadTurnState(nextThread);
  const previousShell = state.threadShellById[nextThread.id];
  const previousTurnState = state.threadTurnStateById[nextThread.id];

  let nextState = ensureThreadRegistered(
    policy.state,
    nextThread.id,
    nextThread.projectId,
    previousThread?.projectId,
  );

  if (!threadShellsEqual(previousShell, nextShell)) {
    nextState = {
      ...nextState,
      threadShellById: {
        ...nextState.threadShellById,
        [nextThread.id]: nextShell,
      },
    };
  }

  if (!threadSessionsEqual(previousThread?.session ?? null, nextThread.session)) {
    nextState = {
      ...nextState,
      threadSessionById: {
        ...nextState.threadSessionById,
        [nextThread.id]: nextThread.session,
      },
    };
  }

  if (!threadTurnStatesEqual(previousTurnState, nextTurnState)) {
    nextState = {
      ...nextState,
      threadTurnStateById: {
        ...nextState.threadTurnStateById,
        [nextThread.id]: nextTurnState,
      },
    };
  }

  if (previousThread?.messages !== nextThread.messages) {
    const nextWindow = createMessageWindow(nextThread.messages);
    if (nextState.messageWindowByThreadId[nextThread.id] !== nextWindow) {
      nextState = {
        ...nextState,
        messageWindowByThreadId: {
          ...nextState.messageWindowByThreadId,
          [nextThread.id]: nextWindow,
        },
      };
    }
  }

  if (previousThread?.activities !== nextThread.activities) {
    const nextActivitySlice = buildActivitySlice(nextThread);
    nextState = {
      ...nextState,
      activityIdsByThreadId: {
        ...nextState.activityIdsByThreadId,
        [nextThread.id]: nextActivitySlice.ids,
      },
      activityByThreadId: {
        ...nextState.activityByThreadId,
        [nextThread.id]: nextActivitySlice.byId,
      },
    };
  }

  if (
    nextThread.organization !== undefined &&
    !threadOrganizationsEqual(
      nextState.threadOrganizationById?.[nextThread.id],
      nextThread.organization,
    )
  ) {
    nextState = {
      ...nextState,
      threadOrganizationById: {
        ...nextState.threadOrganizationById,
        [nextThread.id]: nextThread.organization,
      },
    };
  }

  if (previousThread?.queuedFollowUps !== nextThread.queuedFollowUps) {
    if (nextThread.queuedFollowUps !== undefined && nextThread.queuedFollowUps.length > 0) {
      nextState = {
        ...nextState,
        queuedFollowUpsByThreadId: {
          ...nextState.queuedFollowUpsByThreadId,
          [nextThread.id]: nextThread.queuedFollowUps,
        },
      };
    } else if (nextState.queuedFollowUpsByThreadId?.[nextThread.id] !== undefined) {
      const { [nextThread.id]: _removedFollowUps, ...rest } = nextState.queuedFollowUpsByThreadId;
      nextState = {
        ...nextState,
        queuedFollowUpsByThreadId: rest,
      };
    }
  }

  if (previousThread?.followUpQueuePaused !== nextThread.followUpQueuePaused) {
    if (nextThread.followUpQueuePaused === true) {
      nextState = {
        ...nextState,
        followUpQueuePausedByThreadId: {
          ...nextState.followUpQueuePausedByThreadId,
          [nextThread.id]: true,
        },
      };
    } else if (nextState.followUpQueuePausedByThreadId?.[nextThread.id] !== undefined) {
      const { [nextThread.id]: _removedPaused, ...rest } = nextState.followUpQueuePausedByThreadId;
      nextState = {
        ...nextState,
        followUpQueuePausedByThreadId: rest,
      };
    }
  }

  if (
    previousThread?.pendingRequestRetentionTruncated !== nextThread.pendingRequestRetentionTruncated
  ) {
    nextState = {
      ...nextState,
      pendingRequestRetentionTruncatedByThreadId: {
        ...nextState.pendingRequestRetentionTruncatedByThreadId,
        [nextThread.id]: nextThread.pendingRequestRetentionTruncated,
      },
    };
  }

  const previousGoal = nextState.threadGoalById?.[nextThread.id];
  if (!threadGoalsEqual(previousGoal, nextThread.goal)) {
    if (nextThread.goal !== undefined) {
      nextState = {
        ...nextState,
        threadGoalById: {
          ...nextState.threadGoalById,
          [nextThread.id]: nextThread.goal,
        },
      };
    } else if (
      nextState.threadGoalById !== undefined &&
      Object.hasOwn(nextState.threadGoalById, nextThread.id)
    ) {
      const { [nextThread.id]: _removedGoal, ...rest } = nextState.threadGoalById;
      nextState = {
        ...nextState,
        threadGoalById: rest,
      };
    }
  }

  if (previousThread?.proposedPlans !== nextThread.proposedPlans) {
    const nextProposedPlanSlice = buildProposedPlanSlice(nextThread);
    nextState = {
      ...nextState,
      proposedPlanIdsByThreadId: {
        ...nextState.proposedPlanIdsByThreadId,
        [nextThread.id]: nextProposedPlanSlice.ids,
      },
      proposedPlanByThreadId: {
        ...nextState.proposedPlanByThreadId,
        [nextThread.id]: nextProposedPlanSlice.byId,
      },
    };
  }

  if (previousThread?.turnDiffSummaries !== nextThread.turnDiffSummaries) {
    const nextTurnDiffSlice = buildTurnDiffSlice(nextThread);
    nextState = {
      ...nextState,
      turnDiffIdsByThreadId: {
        ...nextState.turnDiffIdsByThreadId,
        [nextThread.id]: nextTurnDiffSlice.ids,
      },
      turnDiffSummaryByThreadId: {
        ...nextState.turnDiffSummaryByThreadId,
        [nextThread.id]: nextTurnDiffSlice.byId,
      },
    };
  }

  return nextState;
}

/**
 * Write thread state from the **shell stream** (all-threads subscription).
 *
 * Owns: sidebarThreadSummaryById (pre-computed server-side sidebar data).
 * Also writes threadShellById / threadSessionById / threadTurnStateById as
 * the authoritative source for these fields.  The detail stream may also
 * write them for the focused thread (see writeThreadState); structural
 * equality checks prevent unnecessary re-renders.
 * Does NOT write message/activity/proposedPlan/turnDiff content — that is
 * detail-stream-only.
 */
function writeThreadShellState(
  state: EnvironmentState,
  nextThread: {
    shell: ThreadShell;
    session: ThreadSession | null;
    turnState: ThreadTurnState;
    summary: SidebarThreadSummary;
  },
  policySequence: number,
): EnvironmentState {
  const subagentPolicy = reconcileThreadSubagentPolicy(state, nextThread.shell, policySequence);
  const policy = reconcileThreadCodexContextPolicy(
    subagentPolicy.state,
    subagentPolicy.shell,
    policySequence,
    policySequence,
  );
  nextThread = { ...nextThread, shell: policy.shell };
  const previousShell = state.threadShellById[nextThread.shell.id];

  let nextState = ensureThreadRegistered(
    policy.state,
    nextThread.shell.id,
    nextThread.shell.projectId,
    previousShell?.projectId,
  );

  if (!threadShellsEqual(previousShell, nextThread.shell)) {
    nextState = {
      ...nextState,
      threadShellById: {
        ...nextState.threadShellById,
        [nextThread.shell.id]: nextThread.shell,
      },
    };
  }

  if (
    !threadSessionsEqual(state.threadSessionById[nextThread.shell.id] ?? null, nextThread.session)
  ) {
    nextState = {
      ...nextState,
      threadSessionById: {
        ...nextState.threadSessionById,
        [nextThread.shell.id]: nextThread.session,
      },
    };
  }

  if (
    !threadTurnStatesEqual(state.threadTurnStateById[nextThread.shell.id], nextThread.turnState)
  ) {
    nextState = {
      ...nextState,
      threadTurnStateById: {
        ...nextState.threadTurnStateById,
        [nextThread.shell.id]: nextThread.turnState,
      },
    };
  }

  if (
    !sidebarThreadSummariesEqual(
      state.sidebarThreadSummaryById[nextThread.shell.id],
      nextThread.summary,
    )
  ) {
    nextState = {
      ...nextState,
      sidebarThreadSummaryById: {
        ...nextState.sidebarThreadSummaryById,
        [nextThread.shell.id]: nextThread.summary,
      },
    };
  }

  return nextState;
}

function retainThreadScopedRecord<T>(
  record: Record<ThreadId, T>,
  nextThreadIds: ReadonlySet<ThreadId>,
): Record<ThreadId, T> {
  return Object.fromEntries(
    Object.entries(record).flatMap(([threadId, value]) =>
      nextThreadIds.has(threadId as ThreadId) ? [[threadId, value] as const] : [],
    ),
  ) as Record<ThreadId, T>;
}

function removeThreadState(state: EnvironmentState, threadId: ThreadId): EnvironmentState {
  const shell = state.threadShellById[threadId];
  if (!shell) {
    return state;
  }

  const nextThreadIds = removeId(state.threadIds, threadId);
  const currentProjectThreadIds =
    shell.projectId === null
      ? EMPTY_THREAD_IDS
      : (state.threadIdsByProjectId[shell.projectId] ?? EMPTY_THREAD_IDS);
  const nextProjectThreadIds = removeId(currentProjectThreadIds, threadId);
  const nextThreadIdsByProjectId =
    shell.projectId === null
      ? state.threadIdsByProjectId
      : nextProjectThreadIds.length === 0
        ? (() => {
            const { [shell.projectId]: _removed, ...rest } = state.threadIdsByProjectId;
            return rest as Record<ProjectId, ThreadId[]>;
          })()
        : {
            ...state.threadIdsByProjectId,
            [shell.projectId]: nextProjectThreadIds,
          };

  const { [threadId]: _removedShell, ...threadShellById } = state.threadShellById;
  const { [threadId]: _removedPolicySequence, ...subagentPolicySequenceByThreadId } =
    state.subagentPolicySequenceByThreadId ?? {};
  const { [threadId]: _removedContextPolicySequence, ...codexContextPolicySequenceByThreadId } =
    state.codexContextPolicySequenceByThreadId ?? {};
  const { [threadId]: _removedPostTurnPolicySequence, ...codexPostTurnPolicySequenceByThreadId } =
    state.codexPostTurnPolicySequenceByThreadId ?? {};
  const { [threadId]: _removedSession, ...threadSessionById } = state.threadSessionById;
  const { [threadId]: _removedTurnState, ...threadTurnStateById } = state.threadTurnStateById;
  const { [threadId]: _removedMessages, ...messageWindowByThreadId } =
    state.messageWindowByThreadId;
  const { [threadId]: _removedActivityIds, ...activityIdsByThreadId } = state.activityIdsByThreadId;
  const { [threadId]: _removedActivities, ...activityByThreadId } = state.activityByThreadId;
  const {
    [threadId]: _removedPendingRequestRetention,
    ...pendingRequestRetentionTruncatedByThreadId
  } = state.pendingRequestRetentionTruncatedByThreadId ?? {};
  const { [threadId]: _removedGoal, ...threadGoalById } = state.threadGoalById ?? {};
  const { [threadId]: _removedPlanIds, ...proposedPlanIdsByThreadId } =
    state.proposedPlanIdsByThreadId;
  const { [threadId]: _removedPlans, ...proposedPlanByThreadId } = state.proposedPlanByThreadId;
  const { [threadId]: _removedTurnDiffIds, ...turnDiffIdsByThreadId } = state.turnDiffIdsByThreadId;
  const { [threadId]: _removedTurnDiffs, ...turnDiffSummaryByThreadId } =
    state.turnDiffSummaryByThreadId;
  const { [threadId]: _removedSidebarSummary, ...sidebarThreadSummaryById } =
    state.sidebarThreadSummaryById;
  const { [threadId]: _removedOrganization, ...threadOrganizationById } =
    state.threadOrganizationById ?? {};
  const { [threadId]: _removedFollowUps, ...queuedFollowUpsByThreadId } =
    state.queuedFollowUpsByThreadId ?? {};
  const { [threadId]: _removedFollowUpPaused, ...followUpQueuePausedByThreadId } =
    state.followUpQueuePausedByThreadId ?? {};

  return {
    ...state,
    threadIds: nextThreadIds,
    threadIdsByProjectId: nextThreadIdsByProjectId,
    threadShellById,
    subagentPolicySequenceByThreadId,
    codexContextPolicySequenceByThreadId,
    codexPostTurnPolicySequenceByThreadId,
    threadSessionById,
    threadTurnStateById,
    messageWindowByThreadId,
    activityIdsByThreadId,
    activityByThreadId,
    pendingRequestRetentionTruncatedByThreadId,
    threadGoalById,
    proposedPlanIdsByThreadId,
    proposedPlanByThreadId,
    turnDiffIdsByThreadId,
    turnDiffSummaryByThreadId,
    sidebarThreadSummaryById,
    threadOrganizationById,
    queuedFollowUpsByThreadId,
    followUpQueuePausedByThreadId,
  };
}

function checkpointStatusToLatestTurnState(status: "ready" | "missing" | "error") {
  if (status === "error") {
    return "error" as const;
  }
  if (status === "missing") {
    return "interrupted" as const;
  }
  return "completed" as const;
}

function maxIso(left: string | null, right: string): string {
  return left !== null && left > right ? left : right;
}

function latestTurnStateIsTerminal(state: NonNullable<Thread["latestTurn"]>["state"]): boolean {
  return state === "completed" || state === "error" || state === "interrupted";
}

/**
 * Match the projection pipeline's narrow terminal-clock exclusions. Retry
 * bookkeeping is not renewed root execution; schema-valid child work beneath
 * a failed root has its own clock. Ordinary late real tool work keeps the
 * existing clock extension semantics. This never changes lifecycle status.
 */
function isTerminalClockBookkeeping(
  event: Extract<OrchestrationEvent, { type: "thread.activity-appended" }>,
  state: NonNullable<Thread["latestTurn"]>["state"],
): boolean {
  const activity = event.payload.activity;
  if (
    activity.kind === "provider.turn.configuration" ||
    activity.kind === "provider.context.bootstrap.accepted" ||
    activity.kind === "runtime.error"
  )
    return true;
  if (
    state === "error" &&
    activity.kind === "runtime.warning" &&
    (event.commandId?.startsWith("provider:codex:") || event.commandId?.startsWith("server:")) &&
    isCodexNativeRetryWarningPayload(activity.payload)
  )
    return true;
  const payload = activity.payload;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false;
  const recovery = Object.getOwnPropertyDescriptor(payload, "recovery")?.value;
  if (
    event.commandId?.startsWith("server:") &&
    activity.kind === "runtime.warning" &&
    [
      "codex-transient-recovery-waiting",
      "codex-transient-continuation-attempted",
      "codex-transient-continuation-resubmit-attempted",
      "codex-transient-continuation-unsubmitted",
      "codex-transient-continuation-accepted",
      "codex-transient-recovery-cancelled",
      "codex-transient-recovery-uncertain",
    ].includes(recovery)
  )
    return true;
  return (
    state === "error" &&
    ["task.started", "task.progress", "task.completed"].includes(activity.kind) &&
    isRuntimeSubagentPresentation(Object.getOwnPropertyDescriptor(payload, "subagent")?.value)
  );
}

function shouldIgnoreStaleSessionSet(thread: Thread, incomingSession: ThreadSession): boolean {
  const previousSession = thread.session;
  if (previousSession === null) {
    return false;
  }

  const latestTurn = thread.latestTurn;
  if (
    latestTurn !== null &&
    latestTurnStateIsTerminal(latestTurn.state) &&
    incomingSession.activeTurnId === latestTurn.turnId
  ) {
    // Provider replay can deliver an old `running` snapshot for the same turn
    // after the terminal session snapshot. Terminal same-turn lifecycle state is
    // immutable; a real follow-up must use a fresh provider turn id.
    return true;
  }

  if (incomingSession.updatedAt >= previousSession.updatedAt) {
    return false;
  }

  if (
    latestTurn !== null &&
    latestTurnStateIsTerminal(latestTurn.state) &&
    (incomingSession.activeTurnId === undefined ||
      incomingSession.activeTurnId === latestTurn.turnId)
  ) {
    return true;
  }

  return (
    incomingSession.activeTurnId === previousSession.activeTurnId &&
    incomingSession.orchestrationStatus === previousSession.orchestrationStatus
  );
}

function mergeSessionSnapshot(
  previousSession: ThreadSession | null,
  incomingSession: ThreadSession,
): ThreadSession {
  if (previousSession === null) {
    return incomingSession;
  }

  return {
    ...incomingSession,
    // Only a partial lifecycle edge (omitted generation) may conserve already
    // observed proof under the exact account and known native generation. A
    // complete explicit generation observation with no proof, even the same
    // generation, is authoritative legacy/unknown data and clears old proof.
    ...(incomingSession.codexAutoCompactTokenLimit === undefined &&
    previousSession.provider === incomingSession.provider &&
    previousSession.providerInstanceId === incomingSession.providerInstanceId &&
    incomingSession.subagentRuntimeId === undefined &&
    typeof previousSession.subagentRuntimeId === "string" &&
    previousSession.subagentRuntimeId.length > 0 &&
    previousSession.codexAutoCompactTokenLimit !== undefined
      ? { codexAutoCompactTokenLimit: previousSession.codexAutoCompactTokenLimit }
      : {}),
    // Ordinary lifecycle edges may omit generation evidence. Retain it only
    // within the exact provider/account; explicit null clears it when a legacy
    // runtime is materialized, and an account switch cannot borrow authority.
    ...(incomingSession.subagentRuntimeId === undefined &&
    previousSession.provider === incomingSession.provider &&
    previousSession.providerInstanceId === incomingSession.providerInstanceId &&
    previousSession.subagentRuntimeId !== undefined
      ? { subagentRuntimeId: previousSession.subagentRuntimeId }
      : {}),
    createdAt: previousSession.createdAt,
    updatedAt: maxIso(previousSession.updatedAt, incomingSession.updatedAt),
  };
}

function sessionStatusToSettledLatestTurnState(status: OrchestrationSessionStatus) {
  if (status === "error") {
    return "error" as const;
  }
  if (status === "ready") {
    return "completed" as const;
  }
  if (status === "interrupted" || status === "stopped") {
    return "interrupted" as const;
  }
  return null;
}

function closeStreamingMessagesForTerminalTurn(
  messages: readonly ChatMessage[],
  turnId: TurnId,
  completedAt: string,
): ChatMessage[] {
  let changed = false;
  const next = messages.map((message) => {
    if (!message.streaming || message.turnId !== turnId) {
      return message;
    }
    changed = true;
    return {
      ...message,
      streaming: false,
      completedAt:
        message.completedAt === undefined ? completedAt : maxIso(message.completedAt, completedAt),
    };
  });
  return changed ? next : (messages as ChatMessage[]);
}

function compareActivities(
  left: Thread["activities"][number],
  right: Thread["activities"][number],
): number {
  // The retention floor and DB-backed older-page cursor must share an order,
  // including legacy null-sequence ties; locale-specific opaque-id ordering
  // could otherwise strand an evicted row on the wrong side of the cursor.
  return compareActivityWindowOrder(left, right);
}

function boundedSubagentIdentity(value: unknown): string | undefined {
  // Keep this authorization-adjacent provider identity byte-exact, matching the
  // renderer coalescer. Trimming or whitespace normalization could collapse two
  // distinct provider children into one retention slot. The value never becomes
  // display text; controls and bidi controls fail closed before it is used as a
  // compact-state key.
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    !/[\p{Cc}\p{Bidi_Control}]/u.test(value)
    ? value
    : undefined;
}

function structuredTaskLifecycleKeys(
  activity: OrchestrationThreadActivity,
): ReadonlyArray<{ identity: string; lifecycle: string }> {
  if (
    activity.turnId === null ||
    (activity.kind !== "task.started" &&
      activity.kind !== "task.progress" &&
      activity.kind !== "task.completed")
  ) {
    return [];
  }
  const payload =
    typeof activity.payload === "object" &&
    activity.payload !== null &&
    !Array.isArray(activity.payload)
      ? (activity.payload as Record<string, unknown>)
      : null;
  const subagent =
    typeof payload?.subagent === "object" &&
    payload.subagent !== null &&
    !Array.isArray(payload.subagent)
      ? (payload.subagent as Record<string, unknown>)
      : null;
  const presentationIdentity = boundedSubagentIdentity(subagent?.threadId);
  const ambientTaskIdentity =
    payload?.visibility === "ambient" ? boundedSubagentIdentity(payload.taskId) : undefined;
  // An ambient edge is an authoritative visibility tombstone and is allowed to
  // omit presentation metadata. Retain its exact task identity so an older
  // visible start cannot reappear merely because the tombstone left the normal
  // 500-row tail. When both identities are present, preserve both deletion
  // targets exactly as `deriveSubagentActivities` does.
  const identities = [presentationIdentity, ambientTaskIdentity].filter(
    (identity, index, all): identity is string =>
      identity !== undefined && all.indexOf(identity) === index,
  );
  const keys = identities.map((identity) => ({
    identity: JSON.stringify([activity.turnId, identity]),
    lifecycle: JSON.stringify([activity.turnId, identity, activity.kind]),
  }));
  const workflow = readWorkflowTaskPresentation(activity);
  const workflowTaskId = workflow ? boundedSubagentIdentity(payload?.taskId) : undefined;
  if (workflow && workflowTaskId) {
    // Snapshot agent indices are never provider child ids. Retain only the
    // admitted root, with its exact Cafe query/account stamp, under the same
    // finite identity ceiling used for structured native tasks. Another query
    // reusing a native root id must not replace this query's terminal authority.
    const identity = [
      "workflow",
      activity.turnId,
      workflow.providerInstanceId,
      workflow.runtimeId,
      workflowTaskId,
    ];
    keys.push({
      identity: JSON.stringify(identity),
      lifecycle: JSON.stringify([...identity, activity.kind]),
    });
  }
  return keys;
}

/**
 * Retain the ordinary bounded tail plus the minimum durable state needed by
 * compact renderer projections across every turn that can still own live work.
 *
 * A subagent or workflow root may stay silent while hundreds of unrelated tool
 * rows arrive. If
 * its lifecycle edges were treated like ordinary history, it would disappear
 * from chat/Atrium before it finished. Keeping the latest start, progress, and
 * terminal edge per structured identity reconstructs restarts and rejects
 * a delayed post-terminal progress replay without making the full activity
 * history unbounded. Retaining only the latest three events overall would be
 * incorrect: three later progress snapshots could evict the authoritative
 * completion or explicit restart. The latest plan snapshot follows the same
 * established compact-retention rule. One validated configuration for the
 * exact current turn also survives the tail, so a 16-hour run keeps its
 * account/model sanity check without retaining settings for every historical
 * turn.
 */
function retainThreadActivityWindow(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  currentTurnId: TurnId | null | undefined,
  session: Thread["session"],
): {
  readonly activities: OrchestrationThreadActivity[];
  readonly pendingRequestRetentionTruncated: boolean;
} {
  const byId = new Map<string, OrchestrationThreadActivity>();
  for (const activity of activities) byId.set(activity.id, activity);
  const ordered = [...byId.values()].toSorted(compareActivities);
  const retainedIds = new Set<string>(
    ordered.slice(-MAX_THREAD_ACTIVITIES).map((activity) => activity.id),
  );
  const pendingRequestRetention = derivePendingRequestRetention(ordered, retainedIds);
  for (const activityId of pendingRequestRetention.activityIds) retainedIds.add(activityId);

  const latestPlan = ordered.findLast((activity) => activity.kind === "turn.plan.updated");
  if (latestPlan) retainedIds.add(latestPlan.id);
  const latestTurnConfiguration = currentTurnId
    ? ordered.findLast(
        (activity) =>
          activity.turnId === currentTurnId &&
          activity.kind === "provider.turn.configuration" &&
          readTurnConfiguration(activity.payload) !== undefined,
      )
    : undefined;
  if (latestTurnConfiguration) retainedIds.add(latestTurnConfiguration.id);

  // Native children can produce more than the ordinary tail while a failed
  // root waits. Keep exactly one latest owner-bound operational marker so a
  // reload does not lose its retry number/deadline or resurrect a cancelled
  // wait. Foreign/replayed owner metadata earns no retention exception.
  const latestRecovery = ordered.findLast((activity) =>
    isCurrentCodexRecoveryMarker(activity, currentTurnId ?? null, session),
  );
  if (latestRecovery) retainedIds.add(latestRecovery.id);

  // A cold preparation may retire the old native runtime before opening the
  // replacement. Keep one bounded current-turn preparation observation,
  // including its terminal marker, without claiming native-owner evidence.
  const latestPreparation = latestCodexPreparationMarker(ordered, currentTurnId ?? null);
  if (latestPreparation) retainedIds.add(latestPreparation.activity.id);

  // Mirror the indexed snapshot membership order. These receipts retain their
  // durable sequence order in the final window, independently of the tool tail.
  for (const kind of STEER_RECEIPT_ACTIVITY_KINDS) {
    const receipts = ordered
      .filter((activity) => activity.kind === kind && activity.turnId !== null)
      .toSorted((left, right) => {
        if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
        if (left.id === right.id) return 0;
        return left.id < right.id ? -1 : 1;
      })
      .slice(-STEER_RECEIPT_RETENTION_LIMIT);
    for (const receipt of receipts) retainedIds.add(receipt.id);
  }

  const retainedSubagentIdentities = new Set<string>();
  const latestSubagentLifecycleByKey = new Map<string, OrchestrationThreadActivity>();
  // Walk newest-first so an adversarial stream of unique ids cannot make the
  // compact exception unbounded across many turns. Once the identity ceiling is
  // reached, older identities fall back to the ordinary 500-row activity tail.
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const activity = ordered[index]!;
    for (const keys of structuredTaskLifecycleKeys(activity)) {
      if (!retainedSubagentIdentities.has(keys.identity)) {
        if (retainedSubagentIdentities.size >= MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN) continue;
        retainedSubagentIdentities.add(keys.identity);
      }
      if (!latestSubagentLifecycleByKey.has(keys.lifecycle)) {
        latestSubagentLifecycleByKey.set(keys.lifecycle, activity);
      }
    }
  }
  for (const activity of latestSubagentLifecycleByKey.values()) retainedIds.add(activity.id);

  return {
    activities: ordered.filter((activity) => retainedIds.has(activity.id)),
    pendingRequestRetentionTruncated: pendingRequestRetention.truncated,
  };
}

function buildLatestTurn(params: {
  previous: Thread["latestTurn"];
  turnId: NonNullable<Thread["latestTurn"]>["turnId"];
  state: NonNullable<Thread["latestTurn"]>["state"];
  requestedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  assistantMessageId: NonNullable<Thread["latestTurn"]>["assistantMessageId"];
  sourceProposedPlan?: Thread["pendingSourceProposedPlan"];
}): NonNullable<Thread["latestTurn"]> {
  const resolvedPlan =
    params.previous?.turnId === params.turnId
      ? params.previous.sourceProposedPlan
      : params.sourceProposedPlan;
  return {
    turnId: params.turnId,
    state: params.state,
    requestedAt: params.requestedAt,
    startedAt: params.startedAt,
    completedAt: params.completedAt,
    assistantMessageId: params.assistantMessageId,
    ...(resolvedPlan ? { sourceProposedPlan: resolvedPlan } : {}),
  };
}

function retainThreadMessagesAfterRevert(
  messages: ReadonlyArray<ChatMessage>,
  retainedTurnIds: ReadonlySet<string>,
  turnCount: number,
): ChatMessage[] {
  const retainedMessageIds = new Set<string>();
  for (const message of messages) {
    if (message.role === "system") {
      retainedMessageIds.add(message.id);
      continue;
    }
    if (
      message.turnId !== undefined &&
      message.turnId !== null &&
      retainedTurnIds.has(message.turnId)
    ) {
      retainedMessageIds.add(message.id);
    }
  }

  const retainedUserCount = messages.filter(
    (message) => message.role === "user" && retainedMessageIds.has(message.id),
  ).length;
  const missingUserCount = Math.max(0, turnCount - retainedUserCount);
  if (missingUserCount > 0) {
    const fallbackUserMessages = messages
      .filter(
        (message) =>
          message.role === "user" &&
          !retainedMessageIds.has(message.id) &&
          (message.turnId === undefined ||
            message.turnId === null ||
            retainedTurnIds.has(message.turnId)),
      )
      .toSorted(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
      )
      .slice(0, missingUserCount);
    for (const message of fallbackUserMessages) {
      retainedMessageIds.add(message.id);
    }
  }

  const retainedAssistantCount = messages.filter(
    (message) => message.role === "assistant" && retainedMessageIds.has(message.id),
  ).length;
  const missingAssistantCount = Math.max(0, turnCount - retainedAssistantCount);
  if (missingAssistantCount > 0) {
    const fallbackAssistantMessages = messages
      .filter(
        (message) =>
          message.role === "assistant" &&
          !retainedMessageIds.has(message.id) &&
          (message.turnId === undefined ||
            message.turnId === null ||
            retainedTurnIds.has(message.turnId)),
      )
      .toSorted(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
      )
      .slice(0, missingAssistantCount);
    for (const message of fallbackAssistantMessages) {
      retainedMessageIds.add(message.id);
    }
  }

  return messages.filter((message) => retainedMessageIds.has(message.id));
}

function retainThreadActivitiesAfterRevert(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  retainedTurnIds: ReadonlySet<string>,
): OrchestrationThreadActivity[] {
  return activities.filter(
    (activity) => activity.turnId === null || retainedTurnIds.has(activity.turnId),
  );
}

function retainThreadProposedPlansAfterRevert(
  proposedPlans: ReadonlyArray<ProposedPlan>,
  retainedTurnIds: ReadonlySet<string>,
): ProposedPlan[] {
  return proposedPlans.filter(
    (proposedPlan) => proposedPlan.turnId === null || retainedTurnIds.has(proposedPlan.turnId),
  );
}

function toLegacySessionStatus(
  status: OrchestrationSessionStatus,
): "connecting" | "ready" | "running" | "error" | "closed" {
  switch (status) {
    case "starting":
      return "connecting";
    case "running":
      return "running";
    case "error":
      return "error";
    case "ready":
    case "interrupted":
      return "ready";
    case "idle":
    case "stopped":
      return "closed";
  }
}

function toLegacyProvider(providerName: string | null): ProviderDriverKind {
  if (isProviderDriverKindValue(providerName)) {
    return providerName;
  }
  return ProviderDriverKind.make("codex");
}

function attachmentPreviewRoutePath(attachmentId: string): string {
  return `/attachments/${encodeURIComponent(attachmentId)}`;
}

function updateThreadState(
  state: EnvironmentState,
  threadId: ThreadId,
  updater: (thread: Thread) => Thread,
  policySequence?: number,
  contextPolicySequence?: number,
  postTurnPolicySequence?: number,
): EnvironmentState {
  const currentThread = getThreadFromEnvironmentState(state, threadId);
  if (!currentThread) {
    return state;
  }
  const nextThread = updater(currentThread);
  if (nextThread === currentThread) {
    return state;
  }
  return writeThreadState(
    state,
    nextThread,
    currentThread,
    policySequence,
    contextPolicySequence,
    postTurnPolicySequence,
  );
}

function upsertThreadMessageSlice(
  state: EnvironmentState,
  threadId: ThreadId,
  message: ChatMessage,
): EnvironmentState {
  return {
    ...state,
    messageWindowByThreadId: {
      ...state.messageWindowByThreadId,
      [threadId]: upsertWindowMessage(state.messageWindowByThreadId[threadId], message),
    },
  };
}

function rebindTurnDiffSummaryForAssistantMessage(
  state: EnvironmentState,
  threadId: ThreadId,
  turnId: TurnId,
  assistantMessageId: MessageId,
): EnvironmentState {
  const previousById = state.turnDiffSummaryByThreadId[threadId];
  const previousSummary = previousById?.[turnId];
  if (
    !previousById ||
    !previousSummary ||
    previousSummary.assistantMessageId === assistantMessageId
  ) {
    return state;
  }

  return {
    ...state,
    turnDiffSummaryByThreadId: {
      ...state.turnDiffSummaryByThreadId,
      [threadId]: {
        ...previousById,
        [turnId]: {
          ...previousSummary,
          assistantMessageId,
        },
      },
    },
  };
}

function updateLatestTurnForAssistantMessage(
  state: EnvironmentState,
  input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId | null | undefined;
    readonly messageId: MessageId;
    readonly createdAt: string;
    readonly updatedAt: string;
  },
): EnvironmentState {
  if (input.turnId === null || input.turnId === undefined) {
    return state;
  }

  const previousTurnState = state.threadTurnStateById[input.threadId];
  const currentLatestTurn = previousTurnState?.latestTurn ?? null;
  if (currentLatestTurn !== null && currentLatestTurn.turnId !== input.turnId) {
    return state;
  }

  const previousState = currentLatestTurn?.state;
  const terminalState =
    previousState === "completed" || previousState === "error" || previousState === "interrupted"
      ? previousState
      : null;
  const nextLatestTurn = buildLatestTurn({
    previous: currentLatestTurn,
    turnId: input.turnId,
    state: terminalState ?? "running",
    requestedAt:
      currentLatestTurn?.turnId === input.turnId ? currentLatestTurn.requestedAt : input.createdAt,
    startedAt:
      currentLatestTurn?.turnId === input.turnId
        ? (currentLatestTurn.startedAt ?? input.createdAt)
        : input.createdAt,
    sourceProposedPlan: previousTurnState?.pendingSourceProposedPlan,
    completedAt:
      terminalState !== null
        ? maxIso(currentLatestTurn?.completedAt ?? null, input.updatedAt)
        : null,
    assistantMessageId: input.messageId,
  });
  const nextTurnState: ThreadTurnState = {
    latestTurn: nextLatestTurn,
    ...(previousTurnState?.pendingSourceProposedPlan
      ? { pendingSourceProposedPlan: previousTurnState.pendingSourceProposedPlan }
      : {}),
  };

  if (threadTurnStatesEqual(previousTurnState, nextTurnState)) {
    return state;
  }

  return {
    ...state,
    threadTurnStateById: {
      ...state.threadTurnStateById,
      [input.threadId]: nextTurnState,
    },
  };
}

function markThreadShellUpdated(
  state: EnvironmentState,
  threadId: ThreadId,
  updatedAt: string,
): EnvironmentState {
  const shell = state.threadShellById[threadId];
  if (!shell || shell.updatedAt === updatedAt) {
    return state;
  }

  return {
    ...state,
    threadShellById: {
      ...state.threadShellById,
      [threadId]: {
        ...shell,
        updatedAt,
      },
    },
  };
}

function applyThreadMessageSentEvent(
  state: EnvironmentState,
  event: Extract<OrchestrationEvent, { type: "thread.message-sent" }>,
  environmentId: EnvironmentId,
): EnvironmentState {
  if (!state.threadShellById[event.payload.threadId]) {
    return state;
  }

  const message = mapMessage(environmentId, {
    id: event.payload.messageId,
    role: event.payload.role,
    text: event.payload.text,
    ...(event.payload.attachments !== undefined ? { attachments: event.payload.attachments } : {}),
    turnId: event.payload.turnId,
    streaming: event.payload.streaming,
    createdAt: event.payload.createdAt,
    updatedAt: event.payload.updatedAt,
  });

  let nextState = upsertThreadMessageSlice(state, event.payload.threadId, message);

  if (event.payload.role === "assistant" && event.payload.turnId !== null) {
    nextState = rebindTurnDiffSummaryForAssistantMessage(
      nextState,
      event.payload.threadId,
      event.payload.turnId,
      event.payload.messageId,
    );
    nextState = updateLatestTurnForAssistantMessage(nextState, {
      threadId: event.payload.threadId,
      turnId: event.payload.turnId,
      messageId: event.payload.messageId,
      createdAt: event.payload.createdAt,
      updatedAt: event.payload.updatedAt,
    });
  }

  if (event.payload.streaming && nextState.threadShellById[event.payload.threadId]?.updatedAt) {
    return nextState;
  }

  return markThreadShellUpdated(nextState, event.payload.threadId, event.occurredAt);
}

function applyThreadMessageAssistantRepairAppliedEvent(
  state: EnvironmentState,
  event: Extract<OrchestrationEvent, { type: "thread.message.assistant-repair-applied" }>,
): EnvironmentState {
  const window = state.messageWindowByThreadId[event.payload.threadId];
  const previousMessage = windowMessageById(window, event.payload.messageId);
  if (!window || previousMessage?.role !== "assistant") return state;

  const nextMessage: ChatMessage = {
    ...previousMessage,
    text: `${previousMessage.text}${event.payload.suffix}`,
    streaming: false,
    turnId: event.payload.turnId,
    completedAt: event.payload.repairedAt,
  };

  const nextState: EnvironmentState = {
    ...state,
    messageWindowByThreadId: {
      ...state.messageWindowByThreadId,
      [event.payload.threadId]: replaceWindowMessage(window, nextMessage),
    },
  };

  return markThreadShellUpdated(nextState, event.payload.threadId, event.occurredAt);
}

function buildProjectState(
  projects: ReadonlyArray<Project>,
): Pick<EnvironmentState, "projectIds" | "projectById"> {
  return {
    projectIds: projects.map((project) => project.id),
    projectById: Object.fromEntries(
      projects.map((project) => [project.id, project] as const),
    ) as Record<ProjectId, Project>,
  };
}

function getStoredEnvironmentState(
  state: AppState,
  environmentId: EnvironmentId,
): EnvironmentState {
  return state.environmentStateById[environmentId] ?? initialEnvironmentState;
}

function commitEnvironmentState(
  state: AppState,
  environmentId: EnvironmentId,
  nextEnvironmentState: EnvironmentState,
): AppState {
  const currentEnvironmentState = state.environmentStateById[environmentId];
  const environmentStateById =
    currentEnvironmentState === nextEnvironmentState
      ? state.environmentStateById
      : {
          ...state.environmentStateById,
          [environmentId]: nextEnvironmentState,
        };

  if (environmentStateById === state.environmentStateById) {
    return state;
  }

  return {
    ...state,
    environmentStateById,
  };
}

function syncEnvironmentShellSnapshot(
  state: EnvironmentState,
  snapshot: OrchestrationShellSnapshot,
  environmentId: EnvironmentId,
): EnvironmentState {
  const nextProjects = snapshot.projects.map((project) => mapProject(project, environmentId));
  const nextThreadIds = new Set(snapshot.threads.map((thread) => thread.id));
  // A focused stream may already prove a row exists after this older shell
  // snapshot's cut. Omission at that cut is not a newer deletion authority.
  const newerOmittedIds = new Set(
    Object.values(state.threadShellById)
      .filter(
        (thread) =>
          !nextThreadIds.has(thread.id) &&
          Math.max(
            state.subagentPolicySequenceByThreadId?.[thread.id] ?? -1,
            state.codexContextPolicySequenceByThreadId?.[thread.id] ?? -1,
            state.codexPostTurnPolicySequenceByThreadId?.[thread.id] ?? -1,
          ) > snapshot.snapshotSequence,
      )
      .map((thread) => thread.id),
  );
  for (const id of newerOmittedIds) nextThreadIds.add(id);
  let nextState: EnvironmentState = {
    ...state,
    ...buildProjectState(nextProjects),
    threadIds: [],
    threadIdsByProjectId: {},
    // Keep prior policy and its exact cursor available while reconciling a
    // lagging shell snapshot against a newer focused detail stream.
    threadShellById: retainThreadScopedRecord(state.threadShellById, nextThreadIds),
    subagentPolicySequenceByThreadId: retainThreadScopedRecord(
      state.subagentPolicySequenceByThreadId ?? {},
      nextThreadIds,
    ),
    codexContextPolicySequenceByThreadId: retainThreadScopedRecord(
      state.codexContextPolicySequenceByThreadId ?? {},
      nextThreadIds,
    ),
    codexPostTurnPolicySequenceByThreadId: retainThreadScopedRecord(
      state.codexPostTurnPolicySequenceByThreadId ?? {},
      nextThreadIds,
    ),
    threadSessionById: retainThreadScopedRecord(state.threadSessionById, newerOmittedIds),
    threadTurnStateById: retainThreadScopedRecord(state.threadTurnStateById, newerOmittedIds),
    sidebarThreadSummaryById: retainThreadScopedRecord(
      state.sidebarThreadSummaryById,
      newerOmittedIds,
    ),
    messageWindowByThreadId: retainThreadScopedRecord(state.messageWindowByThreadId, nextThreadIds),
    activityIdsByThreadId: retainThreadScopedRecord(state.activityIdsByThreadId, nextThreadIds),
    activityByThreadId: retainThreadScopedRecord(state.activityByThreadId, nextThreadIds),
    pendingRequestRetentionTruncatedByThreadId: retainThreadScopedRecord(
      state.pendingRequestRetentionTruncatedByThreadId ?? {},
      nextThreadIds,
    ),
    threadGoalById: retainThreadScopedRecord(state.threadGoalById ?? {}, nextThreadIds),
    threadOrganizationById: retainThreadScopedRecord(
      state.threadOrganizationById ?? {},
      nextThreadIds,
    ),
    queuedFollowUpsByThreadId: retainThreadScopedRecord(
      state.queuedFollowUpsByThreadId ?? {},
      nextThreadIds,
    ),
    followUpQueuePausedByThreadId: retainThreadScopedRecord(
      state.followUpQueuePausedByThreadId ?? {},
      nextThreadIds,
    ),
    proposedPlanIdsByThreadId: retainThreadScopedRecord(
      state.proposedPlanIdsByThreadId,
      nextThreadIds,
    ),
    proposedPlanByThreadId: retainThreadScopedRecord(state.proposedPlanByThreadId, nextThreadIds),
    turnDiffIdsByThreadId: retainThreadScopedRecord(state.turnDiffIdsByThreadId, nextThreadIds),
    turnDiffSummaryByThreadId: retainThreadScopedRecord(
      state.turnDiffSummaryByThreadId,
      nextThreadIds,
    ),
    bootstrapComplete: true,
  };

  for (const thread of snapshot.threads) {
    nextState = writeThreadShellState(
      nextState,
      mapThreadShell(thread, environmentId),
      snapshot.snapshotSequence,
    );
  }
  for (const id of newerOmittedIds) {
    nextState = ensureThreadRegistered(
      nextState,
      id,
      state.threadShellById[id]!.projectId,
      undefined,
    );
  }

  return nextState;
}

export function syncServerShellSnapshot(
  state: AppState,
  snapshot: OrchestrationShellSnapshot,
  environmentId: EnvironmentId,
): AppState {
  return commitEnvironmentState(
    state,
    environmentId,
    syncEnvironmentShellSnapshot(
      getStoredEnvironmentState(state, environmentId),
      snapshot,
      environmentId,
    ),
  );
}

export function syncServerThreadDetail(
  state: AppState,
  thread: OrchestrationThread,
  environmentId: EnvironmentId,
  snapshotSequence?: number,
): AppState {
  const environmentState = getStoredEnvironmentState(state, environmentId);
  const previousThread = getThreadFromEnvironmentState(environmentState, thread.id);
  return commitEnvironmentState(
    state,
    environmentId,
    writeThreadState(
      environmentState,
      mapThread(thread, environmentId),
      previousThread,
      snapshotSequence,
      snapshotSequence,
      snapshotSequence,
    ),
  );
}

/**
 * Releases detail-only slices for an idle thread once its detail subscription
 * is disposed, while keeping the shell, sidebar summary, session, and turn
 * state intact so navigation, badges, and unread indicators continue working.
 * Removing `messageWindowByThreadId[threadId]` resets `selectThreadDetailHydratedByRef`
 * to `false` so reopening the thread hydrates cleanly from a fresh snapshot.
 */
export function evictServerThreadDetail(
  state: AppState,
  threadId: ThreadId,
  environmentId: EnvironmentId,
): AppState {
  const environmentState = state.environmentStateById[environmentId];
  if (!environmentState) {
    return state;
  }

  const hasDetail =
    Object.hasOwn(environmentState.messageWindowByThreadId, threadId) ||
    Object.hasOwn(environmentState.activityIdsByThreadId, threadId) ||
    Object.hasOwn(environmentState.activityByThreadId, threadId) ||
    (environmentState.pendingRequestRetentionTruncatedByThreadId !== undefined &&
      Object.hasOwn(environmentState.pendingRequestRetentionTruncatedByThreadId, threadId)) ||
    (environmentState.threadGoalById !== undefined &&
      Object.hasOwn(environmentState.threadGoalById, threadId)) ||
    (environmentState.threadOrganizationById !== undefined &&
      Object.hasOwn(environmentState.threadOrganizationById, threadId)) ||
    Object.hasOwn(environmentState.proposedPlanIdsByThreadId, threadId) ||
    Object.hasOwn(environmentState.proposedPlanByThreadId, threadId) ||
    Object.hasOwn(environmentState.turnDiffIdsByThreadId, threadId) ||
    Object.hasOwn(environmentState.turnDiffSummaryByThreadId, threadId);

  if (!hasDetail) {
    return state;
  }

  const { [threadId]: _removedMessages, ...messageWindowByThreadId } =
    environmentState.messageWindowByThreadId;
  const { [threadId]: _removedActivityIds, ...activityIdsByThreadId } =
    environmentState.activityIdsByThreadId;
  const { [threadId]: _removedActivities, ...activityByThreadId } =
    environmentState.activityByThreadId;
  const { [threadId]: _removedPlanIds, ...proposedPlanIdsByThreadId } =
    environmentState.proposedPlanIdsByThreadId;
  const { [threadId]: _removedPlans, ...proposedPlanByThreadId } =
    environmentState.proposedPlanByThreadId;
  const { [threadId]: _removedTurnDiffIds, ...turnDiffIdsByThreadId } =
    environmentState.turnDiffIdsByThreadId;
  const { [threadId]: _removedTurnDiffs, ...turnDiffSummaryByThreadId } =
    environmentState.turnDiffSummaryByThreadId;

  let pendingRequestRetentionTruncatedByThreadId =
    environmentState.pendingRequestRetentionTruncatedByThreadId;
  if (
    pendingRequestRetentionTruncatedByThreadId !== undefined &&
    Object.hasOwn(pendingRequestRetentionTruncatedByThreadId, threadId)
  ) {
    const { [threadId]: _removedRetention, ...rest } = pendingRequestRetentionTruncatedByThreadId;
    pendingRequestRetentionTruncatedByThreadId = rest;
  }

  let threadGoalById = environmentState.threadGoalById;
  if (threadGoalById !== undefined && Object.hasOwn(threadGoalById, threadId)) {
    const { [threadId]: _removedGoal, ...rest } = threadGoalById;
    threadGoalById = rest;
  }

  let threadOrganizationById = environmentState.threadOrganizationById;
  if (threadOrganizationById !== undefined && Object.hasOwn(threadOrganizationById, threadId)) {
    const { [threadId]: _removedOrg, ...rest } = threadOrganizationById;
    threadOrganizationById = rest;
  }

  return commitEnvironmentState(state, environmentId, {
    ...environmentState,
    messageWindowByThreadId,
    activityIdsByThreadId,
    activityByThreadId,
    ...(pendingRequestRetentionTruncatedByThreadId !== undefined
      ? { pendingRequestRetentionTruncatedByThreadId }
      : {}),
    ...(threadGoalById !== undefined ? { threadGoalById } : {}),
    ...(threadOrganizationById !== undefined ? { threadOrganizationById } : {}),
    proposedPlanIdsByThreadId,
    proposedPlanByThreadId,
    turnDiffIdsByThreadId,
    turnDiffSummaryByThreadId,
  });
}

type ActivityAppend = Extract<OrchestrationEvent, { type: "thread.activity-appended" }>;

function isToolAppend(event: OrchestrationEvent): event is ActivityAppend {
  if (event.type !== "thread.activity-appended") return false;
  const { kind } = event.payload.activity;
  return kind === "tool.started" || kind === "tool.updated" || kind === "tool.completed";
}

/** A batch is either a single event of any kind or a consecutive run of
 * distinct, new, ordered tool rows. Adding only ordinary tail rows can only
 * shrink the retained ordinary prefix. No request, receipt, task or policy
 * can change owner inside such a run. Replacements and controls must observe
 * the exact intermediate eviction boundary, so always split before them. */
function appendThreadActivities(
  state: EnvironmentState,
  events: readonly ActivityAppend[],
): EnvironmentState {
  const last = events[events.length - 1]!;
  return updateThreadState(state, last.payload.threadId, (thread) => {
    const activities = thread.activities.slice();
    let latestTurn = thread.latestTurn;
    for (const event of events) {
      // The outer sequence is durable across provider restarts. The retention
      // pass keys by id (last occurrence wins) before sorting by this order.
      activities.push({ ...event.payload.activity, sequence: event.sequence });
      latestTurn =
        // Accepted settings are presentation metadata, not a model execution
        // edge. Their late durable append must not inflate generation time,
        // completion labels or terminal lifecycle state after a fast turn.
        event.payload.activity.turnId !== null &&
        latestTurn?.turnId === event.payload.activity.turnId &&
        latestTurnStateIsTerminal(latestTurn.state) &&
        !isTerminalClockBookkeeping(event, latestTurn.state)
          ? buildLatestTurn({
              previous: latestTurn,
              turnId: latestTurn.turnId,
              state: latestTurn.state,
              requestedAt: latestTurn.requestedAt,
              startedAt: latestTurn.startedAt,
              completedAt: maxIso(latestTurn.completedAt, event.payload.activity.createdAt),
              assistantMessageId: latestTurn.assistantMessageId,
              sourceProposedPlan: thread.pendingSourceProposedPlan,
            })
          : latestTurn;
    }
    const retained = retainThreadActivityWindow(
      activities,
      latestTurn?.turnId ?? last.payload.activity.turnId,
      thread.session,
    );
    return {
      ...thread,
      activities: retained.activities,
      // Once a snapshot/earlier live update omitted requests, the retained
      // subset cannot prove that the omitted callbacks settled. Only a
      // fresh authoritative detail snapshot may clear that display flag.
      pendingRequestRetentionTruncated: retained.pendingRequestRetentionTruncated
        ? true
        : thread.pendingRequestRetentionTruncated,
      latestTurn,
      updatedAt: last.occurredAt,
    };
  });
}

function applyEnvironmentOrchestrationEvent(
  state: EnvironmentState,
  event: OrchestrationEvent,
  environmentId: EnvironmentId,
): EnvironmentState {
  switch (event.type) {
    case "project.created": {
      const nextProject = mapProject(
        {
          id: event.payload.projectId,
          title: event.payload.title,
          workspaceRoot: event.payload.workspaceRoot,
          additionalWorkspaceRoots: event.payload.additionalWorkspaceRoots ?? [],
          repositoryIdentity: event.payload.repositoryIdentity ?? null,
          defaultModelSelection: event.payload.defaultModelSelection,
          scripts: event.payload.scripts,
          createdAt: event.payload.createdAt,
          updatedAt: event.payload.updatedAt,
          deletedAt: null,
        },
        environmentId,
      );
      const existingProjectId =
        state.projectIds.find(
          (projectId) =>
            projectId === event.payload.projectId ||
            state.projectById[projectId]?.cwd === event.payload.workspaceRoot,
        ) ?? null;
      let projectById = state.projectById;
      let projectIds = state.projectIds;

      if (existingProjectId !== null && existingProjectId !== nextProject.id) {
        const { [existingProjectId]: _removedProject, ...restProjectById } = state.projectById;
        projectById = {
          ...restProjectById,
          [nextProject.id]: nextProject,
        };
        projectIds = state.projectIds.map((projectId) =>
          projectId === existingProjectId ? nextProject.id : projectId,
        );
      } else {
        projectById = {
          ...state.projectById,
          [nextProject.id]: nextProject,
        };
        projectIds =
          existingProjectId === null && !state.projectIds.includes(nextProject.id)
            ? [...state.projectIds, nextProject.id]
            : state.projectIds;
      }

      return {
        ...state,
        projectById,
        projectIds,
      };
    }

    case "project.meta-updated": {
      const project = state.projectById[event.payload.projectId];
      if (!project) {
        return state;
      }
      const nextProject: Project = {
        ...project,
        ...(event.payload.title !== undefined ? { name: event.payload.title } : {}),
        ...(event.payload.workspaceRoot !== undefined ? { cwd: event.payload.workspaceRoot } : {}),
        ...(event.payload.additionalWorkspaceRoots !== undefined
          ? { additionalWorkspaceRoots: [...event.payload.additionalWorkspaceRoots] }
          : {}),
        ...(event.payload.repositoryIdentity !== undefined
          ? { repositoryIdentity: event.payload.repositoryIdentity ?? null }
          : {}),
        ...(event.payload.defaultModelSelection !== undefined
          ? {
              defaultModelSelection: event.payload.defaultModelSelection
                ? normalizeModelSelection(event.payload.defaultModelSelection)
                : null,
            }
          : {}),
        ...(event.payload.scripts !== undefined
          ? { scripts: mapProjectScripts(event.payload.scripts) }
          : {}),
        updatedAt: event.payload.updatedAt,
      };
      return {
        ...state,
        projectById: {
          ...state.projectById,
          [event.payload.projectId]: nextProject,
        },
      };
    }

    case "project.deleted": {
      if (!state.projectById[event.payload.projectId]) {
        return state;
      }
      const { [event.payload.projectId]: _removedProject, ...projectById } = state.projectById;
      return {
        ...state,
        projectById,
        projectIds: removeId(state.projectIds, event.payload.projectId),
      };
    }

    case "thread.created": {
      const previousThread = getThreadFromEnvironmentState(state, event.payload.threadId);
      const nextThread = mapThread(
        {
          id: event.payload.threadId,
          projectId: event.payload.projectId,
          title: event.payload.title,
          modelSelection: event.payload.modelSelection,
          runtimeMode: event.payload.runtimeMode,
          interactionMode: event.payload.interactionMode,
          subagentLimits: event.payload.subagentLimits,
          codexContextWindowOverride: event.payload.codexContextWindowOverride,
          codexPostTurnPercent: event.payload.codexPostTurnPercent,
          branch: event.payload.branch,
          worktreePath: event.payload.worktreePath,
          latestTurn: null,
          createdAt: event.payload.createdAt,
          updatedAt: event.payload.updatedAt,
          archivedAt: null,
          deletedAt: null,
          messages: [],
          proposedPlans: [],
          activities: [],
          checkpoints: [],
          session: null,
          goal: null,
        },
        environmentId,
      );
      return writeThreadState(
        state,
        nextThread,
        previousThread,
        event.sequence,
        event.sequence,
        event.sequence,
      );
    }

    case "thread.duplicated": {
      const sourceThread = getThreadFromEnvironmentState(state, event.payload.sourceThreadId);
      const targetThread = getThreadFromEnvironmentState(state, event.payload.targetThreadId);
      const targetSummary = state.sidebarThreadSummaryById[event.payload.targetThreadId];
      if (!sourceThread || !targetThread || !targetSummary) {
        return state;
      }
      const nextThread = cloneThreadContextForDuplicate({
        sourceThread,
        targetThread,
        duplicatedAt: event.payload.duplicatedAt,
      });
      // Created/copied target metadata already owns the scalar policy. A
      // source's newer cross-stream metadata cannot retroactively rewrite it.
      const nextState = writeThreadState(state, nextThread, targetThread);
      return {
        ...nextState,
        sidebarThreadSummaryById: {
          ...nextState.sidebarThreadSummaryById,
          [nextThread.id]: {
            ...targetSummary,
            session: null,
            latestTurn: nextThread.latestTurn,
            latestUserMessageAt:
              sourceThread.messages.findLast((message) => message.role === "user")?.createdAt ??
              null,
            hasPendingApprovals: false,
            hasPendingUserInput: false,
            hasActionableProposedPlan: sourceThread.proposedPlans.some(
              (plan) => plan.implementedAt === null,
            ),
            updatedAt: event.payload.duplicatedAt,
          },
        },
      };
    }

    case "thread.forked": {
      const originalSource = getThreadFromEnvironmentState(state, event.payload.sourceThreadId);
      const sourceThread =
        originalSource && event.payload.messageCutoff
          ? threadForkPrefix(
              originalSource,
              event.payload.messageCutoff,
              event.payload.retainedMessageIds,
            )
          : originalSource;
      const targetThread = getThreadFromEnvironmentState(state, event.payload.targetThreadId);
      const targetSummary = state.sidebarThreadSummaryById[event.payload.targetThreadId];
      if (!sourceThread || !targetThread || !targetSummary) {
        return state;
      }
      const nextThread = cloneThreadContextForDuplicate({
        sourceThread,
        targetThread,
        duplicatedAt: event.payload.forkedAt,
      });
      const nextState = writeThreadState(state, nextThread, targetThread);
      return {
        ...nextState,
        sidebarThreadSummaryById: {
          ...nextState.sidebarThreadSummaryById,
          [nextThread.id]: {
            ...targetSummary,
            session: null,
            latestTurn: nextThread.latestTurn,
            latestUserMessageAt:
              sourceThread.messages.findLast((message) => message.role === "user")?.createdAt ??
              null,
            hasPendingApprovals: false,
            hasPendingUserInput: false,
            hasActionableProposedPlan: sourceThread.proposedPlans.some(
              (plan) => plan.implementedAt === null,
            ),
            updatedAt: event.payload.forkedAt,
          },
        },
      };
    }

    case "thread.deleted":
      return Math.max(
        state.subagentPolicySequenceByThreadId?.[event.payload.threadId] ?? -1,
        state.codexContextPolicySequenceByThreadId?.[event.payload.threadId] ?? -1,
        state.codexPostTurnPolicySequenceByThreadId?.[event.payload.threadId] ?? -1,
      ) > event.sequence
        ? state
        : removeThreadState(state, event.payload.threadId);

    case "thread.restored":
      return state;

    case "thread.archived":
      return updateThreadState(state, event.payload.threadId, (thread) => ({
        ...thread,
        archivedAt: event.payload.archivedAt,
        ...((thread.queuedFollowUps?.length ?? 0) > 0 ? { followUpQueuePaused: true } : {}),
        updatedAt: event.payload.updatedAt,
      }));

    case "thread.unarchived":
      return updateThreadState(state, event.payload.threadId, (thread) => ({
        ...thread,
        archivedAt: null,
        updatedAt: event.payload.updatedAt,
      }));

    case "thread.meta-updated": {
      const nextState = updateThreadState(
        state,
        event.payload.threadId,
        (thread) => ({
          ...thread,
          ...(event.payload.projectId !== undefined ? { projectId: event.payload.projectId } : {}),
          ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
          ...(event.payload.subagentLimits !== undefined
            ? { subagentLimits: event.payload.subagentLimits }
            : {}),
          ...(event.payload.codexContextWindowOverride !== undefined
            ? { codexContextWindowOverride: event.payload.codexContextWindowOverride }
            : {}),
          ...(event.payload.codexPostTurnPercent !== undefined
            ? { codexPostTurnPercent: event.payload.codexPostTurnPercent }
            : {}),
          ...(event.payload.modelSelection !== undefined
            ? { modelSelection: normalizeModelSelection(event.payload.modelSelection) }
            : {}),
          ...(event.payload.branch !== undefined ? { branch: event.payload.branch } : {}),
          ...(event.payload.worktreePath !== undefined
            ? { worktreePath: event.payload.worktreePath }
            : {}),
          updatedAt: event.payload.updatedAt,
        }),
        event.payload.subagentLimits !== undefined ? event.sequence : undefined,
        event.payload.codexContextWindowOverride !== undefined ? event.sequence : undefined,
        event.payload.codexPostTurnPercent !== undefined ? event.sequence : undefined,
      );
      const currentSummary = nextState.sidebarThreadSummaryById[event.payload.threadId];
      if (!currentSummary) {
        return nextState;
      }
      const nextSummary: SidebarThreadSummary = {
        ...currentSummary,
        ...(event.payload.projectId !== undefined ? { projectId: event.payload.projectId } : {}),
        ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
        ...(event.payload.branch !== undefined ? { branch: event.payload.branch } : {}),
        ...(event.payload.worktreePath !== undefined
          ? { worktreePath: event.payload.worktreePath }
          : {}),
        updatedAt: event.payload.updatedAt,
      };
      return sidebarThreadSummariesEqual(currentSummary, nextSummary)
        ? nextState
        : {
            ...nextState,
            sidebarThreadSummaryById: {
              ...nextState.sidebarThreadSummaryById,
              [event.payload.threadId]: nextSummary,
            },
          };
    }

    case "thread.runtime-mode-set":
      return updateThreadState(state, event.payload.threadId, (thread) => ({
        ...thread,
        runtimeMode: event.payload.runtimeMode,
        updatedAt: event.payload.updatedAt,
      }));

    case "thread.interaction-mode-set":
      return updateThreadState(state, event.payload.threadId, (thread) => ({
        ...thread,
        interactionMode: event.payload.interactionMode,
        updatedAt: event.payload.updatedAt,
      }));

    case "thread.metadata-updated": {
      // Detail view of organization; the shell stream remains the
      // sidebar's source of truth and also republishes this thread.
      const current = state.threadOrganizationById?.[event.payload.threadId];
      if (!current) return state;
      const next: ThreadOrganizationDetail = {
        ...current,
        ...(event.payload.groupId !== undefined ? { groupId: event.payload.groupId } : {}),
        ...(event.payload.origin !== undefined ? { origin: event.payload.origin } : {}),
        ...(event.payload.description !== undefined
          ? { description: event.payload.description }
          : {}),
      };
      return {
        ...state,
        threadOrganizationById: { ...state.threadOrganizationById, [event.payload.threadId]: next },
      };
    }

    case "thread.goal-synced":
      if (event.payload.goal !== null && event.payload.goal.threadId !== event.payload.threadId) {
        return state;
      }
      return updateThreadState(state, event.payload.threadId, (thread) => ({
        ...thread,
        goal: event.payload.goal === null ? null : { ...event.payload.goal },
        updatedAt: event.occurredAt,
      }));

    case "thread.turn-start-requested":
      return updateThreadState(
        state,
        event.payload.threadId,
        (thread) => {
          const previousSession = thread.session;
          return {
            ...thread,
            // Scheduled overrides configure this occurrence, not the user's
            // next interactive turn. Match the server projection and retain the
            // reviewed chat selection while still showing actual accepted-turn
            // configuration through the normal activity/session surfaces.
            ...(event.payload.modelSelection !== undefined &&
            event.payload.scheduledFollowUp === undefined
              ? { modelSelection: normalizeModelSelection(event.payload.modelSelection) }
              : {}),
            runtimeMode: event.payload.runtimeMode,
            interactionMode: event.payload.interactionMode,
            ...(event.payload.subagentLimits !== undefined
              ? { subagentLimits: event.payload.subagentLimits }
              : {}),
            ...(event.payload.codexContextWindowOverride !== undefined
              ? { codexContextWindowOverride: event.payload.codexContextWindowOverride }
              : {}),
            ...(event.payload.codexPostTurnPercent !== undefined
              ? { codexPostTurnPercent: event.payload.codexPostTurnPercent }
              : {}),
            pendingSourceProposedPlan: event.payload.sourceProposedPlan,
            session: {
              ...(previousSession?.subagentRuntimeId !== undefined
                ? { subagentRuntimeId: previousSession.subagentRuntimeId }
                : {}),
              ...(previousSession?.maxConcurrentSubagents !== undefined
                ? { maxConcurrentSubagents: previousSession.maxConcurrentSubagents }
                : {}),
              ...(previousSession?.codexContextWindowOverride !== undefined
                ? { codexContextWindowOverride: previousSession.codexContextWindowOverride }
                : {}),
              ...(previousSession?.codexAutoCompactTokenLimit !== undefined
                ? { codexAutoCompactTokenLimit: previousSession.codexAutoCompactTokenLimit }
                : {}),
              provider: previousSession?.provider ?? ProviderDriverKind.make("codex"),
              ...(previousSession?.providerInstanceId !== undefined
                ? { providerInstanceId: previousSession.providerInstanceId }
                : {}),
              status: "connecting",
              orchestrationStatus: "starting",
              activeTurnId: undefined,
              createdAt: previousSession?.createdAt ?? event.payload.createdAt,
              updatedAt: event.payload.createdAt,
            },
            updatedAt: event.occurredAt,
          };
        },
        event.payload.subagentLimits !== undefined ? event.sequence : undefined,
        event.payload.codexContextWindowOverride !== undefined ? event.sequence : undefined,
        event.payload.codexPostTurnPercent !== undefined ? event.sequence : undefined,
      );

    case "thread.turn-interrupt-requested": {
      return updateThreadState(state, event.payload.threadId, (thread) => {
        const terminalTurnId = event.payload.turnId ?? thread.session?.activeTurnId ?? null;
        const nextMessages =
          terminalTurnId !== null
            ? closeStreamingMessagesForTerminalTurn(
                thread.messages,
                terminalTurnId,
                event.payload.createdAt,
              )
            : thread.messages;
        const latestTurn = thread.latestTurn;
        const shouldUpdateLatestTurn =
          event.payload.turnId !== undefined &&
          latestTurn !== null &&
          latestTurn.turnId === event.payload.turnId;
        const shouldPauseFollowUpQueue =
          event.payload.preserveFollowUpQueue !== true &&
          (thread.queuedFollowUps?.length ?? 0) > 0 &&
          thread.followUpQueuePaused !== true;
        if (
          !shouldUpdateLatestTurn &&
          nextMessages === thread.messages &&
          !shouldPauseFollowUpQueue
        ) {
          return thread;
        }
        return {
          ...thread,
          messages: nextMessages,
          ...(shouldPauseFollowUpQueue ? { followUpQueuePaused: true } : {}),
          ...(shouldUpdateLatestTurn && latestTurn !== null && event.payload.turnId !== undefined
            ? {
                latestTurn: buildLatestTurn({
                  previous: latestTurn,
                  turnId: event.payload.turnId,
                  state: "interrupted",
                  requestedAt: latestTurn.requestedAt,
                  startedAt: latestTurn.startedAt ?? event.payload.createdAt,
                  completedAt: latestTurn.completedAt ?? event.payload.createdAt,
                  assistantMessageId: latestTurn.assistantMessageId,
                }),
              }
            : {}),
          updatedAt: event.occurredAt,
        };
      });
    }

    case "thread.message-sent":
      return applyThreadMessageSentEvent(state, event, environmentId);

    case "thread.message.assistant-repair-applied":
      return applyThreadMessageAssistantRepairAppliedEvent(state, event);

    case "thread.session-set":
      return updateThreadState(state, event.payload.threadId, (thread) => {
        const previousSession = thread.session;
        const incomingSession = mapSession(event.payload.session);
        if (shouldIgnoreStaleSessionSet(thread, incomingSession)) {
          return thread;
        }
        const previousActiveTurnId = thread.session?.activeTurnId ?? null;
        const settledState = sessionStatusToSettledLatestTurnState(event.payload.session.status);
        const currentLatestTurn = thread.latestTurn;
        const latestTurn =
          event.payload.session.status === "running" && event.payload.session.activeTurnId !== null
            ? (() => {
                const isSameTurn = currentLatestTurn?.turnId === event.payload.session.activeTurnId;
                const requestedAt = isSameTurn
                  ? currentLatestTurn.requestedAt
                  : previousSession?.orchestrationStatus === "starting" &&
                      previousSession.activeTurnId === undefined
                    ? previousSession.updatedAt
                    : event.payload.session.updatedAt;
                return buildLatestTurn({
                  previous: currentLatestTurn,
                  turnId: event.payload.session.activeTurnId,
                  state: "running",
                  requestedAt,
                  startedAt: isSameTurn
                    ? (currentLatestTurn.startedAt ?? event.payload.session.updatedAt)
                    : event.payload.session.updatedAt,
                  completedAt: null,
                  assistantMessageId: isSameTurn ? currentLatestTurn.assistantMessageId : null,
                  sourceProposedPlan: thread.pendingSourceProposedPlan,
                });
              })()
            : settledState !== null &&
                previousActiveTurnId !== null &&
                currentLatestTurn?.turnId === previousActiveTurnId
              ? buildLatestTurn({
                  previous: currentLatestTurn,
                  turnId: previousActiveTurnId,
                  state:
                    currentLatestTurn.state === "error" || currentLatestTurn.state === "interrupted"
                      ? currentLatestTurn.state
                      : settledState,
                  requestedAt: currentLatestTurn.requestedAt,
                  startedAt: currentLatestTurn.startedAt ?? event.payload.session.updatedAt,
                  completedAt:
                    currentLatestTurn.completedAt === null
                      ? event.payload.session.updatedAt
                      : maxIso(currentLatestTurn.completedAt, event.payload.session.updatedAt),
                  assistantMessageId: currentLatestTurn.assistantMessageId,
                  sourceProposedPlan: thread.pendingSourceProposedPlan,
                })
              : currentLatestTurn;
        const nextMessages =
          event.payload.codexFailedRoot !== undefined
            ? closeStreamingMessagesForTerminalTurn(
                thread.messages,
                event.payload.codexFailedRoot.turnId,
                event.payload.codexFailedRoot.completedAt,
              )
            : event.payload.session.activeTurnId === null &&
                settledState !== null &&
                previousActiveTurnId !== null
              ? closeStreamingMessagesForTerminalTurn(
                  thread.messages,
                  previousActiveTurnId,
                  event.payload.session.updatedAt,
                )
              : thread.messages;
        return {
          ...thread,
          messages: nextMessages,
          session: mergeSessionSnapshot(previousSession, incomingSession),
          error: sanitizeThreadErrorMessage(event.payload.session.lastError),
          // Authoritative provider receipt replaces any renderer-local grant,
          // including when the received error text happens to be unchanged.
          errorOrigin: sanitizeThreadErrorMessage(event.payload.session.lastError)
            ? "provider"
            : undefined,
          latestTurn,
          updatedAt: event.occurredAt,
        };
      });

    case "thread.session-stop-requested":
      return updateThreadState(state, event.payload.threadId, (thread) => {
        const shouldPauseQueue =
          (thread.queuedFollowUps?.length ?? 0) > 0 && thread.followUpQueuePaused !== true;
        if (thread.session === null && !shouldPauseQueue) {
          return thread;
        }
        return {
          ...thread,
          ...(thread.session === null
            ? {}
            : {
                session: {
                  ...thread.session,
                  status: "closed",
                  orchestrationStatus: "stopped",
                  activeTurnId: undefined,
                  updatedAt: event.payload.createdAt,
                },
              }),
          ...(shouldPauseQueue ? { followUpQueuePaused: true } : {}),
          updatedAt: event.occurredAt,
        };
      });

    case "thread.proposed-plan-upserted":
      return updateThreadState(state, event.payload.threadId, (thread) => {
        const proposedPlan = mapProposedPlan(event.payload.proposedPlan);
        const proposedPlans = [
          ...thread.proposedPlans.filter((entry) => entry.id !== proposedPlan.id),
          proposedPlan,
        ]
          .toSorted(
            (left, right) =>
              left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
          )
          .slice(-MAX_THREAD_PROPOSED_PLANS);
        return {
          ...thread,
          proposedPlans,
          updatedAt: event.occurredAt,
        };
      });

    case "thread.turn-diff-completed":
      return updateThreadState(state, event.payload.threadId, (thread) => {
        const checkpoint = mapTurnDiffSummary({
          turnId: event.payload.turnId,
          checkpointTurnCount: event.payload.checkpointTurnCount,
          checkpointRef: event.payload.checkpointRef,
          status: event.payload.status,
          files: event.payload.files,
          assistantMessageId: event.payload.assistantMessageId,
          completedAt: event.payload.completedAt,
        });
        const existing = thread.turnDiffSummaries.find(
          (entry) => entry.turnId === checkpoint.turnId,
        );
        if (existing && existing.status !== "missing" && checkpoint.status === "missing") {
          return thread;
        }
        const turnDiffSummaries = [
          ...thread.turnDiffSummaries.filter((entry) => entry.turnId !== checkpoint.turnId),
          checkpoint,
        ]
          .toSorted(
            (left, right) =>
              (left.checkpointTurnCount ?? Number.MAX_SAFE_INTEGER) -
              (right.checkpointTurnCount ?? Number.MAX_SAFE_INTEGER),
          )
          .slice(-MAX_THREAD_CHECKPOINTS);
        const latestTurn =
          thread.latestTurn === null || thread.latestTurn.turnId === event.payload.turnId
            ? (() => {
                const preserveRunningForMissingProviderDiff =
                  event.payload.status === "missing" &&
                  thread.latestTurn?.state === "running" &&
                  thread.latestTurn.completedAt === null;
                const preserveCompletedForMissingProviderDiff =
                  event.payload.status === "missing" && thread.latestTurn?.state === "completed";
                return buildLatestTurn({
                  previous: thread.latestTurn,
                  turnId: event.payload.turnId,
                  state: preserveRunningForMissingProviderDiff
                    ? "running"
                    : preserveCompletedForMissingProviderDiff
                      ? "completed"
                      : checkpointStatusToLatestTurnState(event.payload.status),
                  requestedAt: thread.latestTurn?.requestedAt ?? event.payload.completedAt,
                  startedAt: thread.latestTurn?.startedAt ?? event.payload.completedAt,
                  completedAt: preserveRunningForMissingProviderDiff
                    ? null
                    : maxIso(thread.latestTurn?.completedAt ?? null, event.payload.completedAt),
                  assistantMessageId: preserveRunningForMissingProviderDiff
                    ? (thread.latestTurn?.assistantMessageId ?? null)
                    : event.payload.assistantMessageId,
                  sourceProposedPlan: thread.pendingSourceProposedPlan,
                });
              })()
            : thread.latestTurn;
        const nextMessages =
          event.payload.status === "missing"
            ? thread.messages
            : closeStreamingMessagesForTerminalTurn(
                thread.messages,
                event.payload.turnId,
                event.payload.completedAt,
              );
        return {
          ...thread,
          messages: nextMessages,
          turnDiffSummaries,
          latestTurn,
          updatedAt: event.occurredAt,
        };
      });

    case "thread.reverted":
      return updateThreadState(state, event.payload.threadId, (thread) => {
        const turnDiffSummaries = thread.turnDiffSummaries
          .filter(
            (entry) =>
              entry.checkpointTurnCount !== undefined &&
              entry.checkpointTurnCount <= event.payload.turnCount,
          )
          .toSorted(
            (left, right) =>
              (left.checkpointTurnCount ?? Number.MAX_SAFE_INTEGER) -
              (right.checkpointTurnCount ?? Number.MAX_SAFE_INTEGER),
          )
          .slice(-MAX_THREAD_CHECKPOINTS);
        const retainedTurnIds = new Set(turnDiffSummaries.map((entry) => entry.turnId));
        const messages = retainThreadMessagesAfterRevert(
          thread.messages,
          retainedTurnIds,
          event.payload.turnCount,
        ).slice(-MAX_THREAD_MESSAGES);
        const proposedPlans = retainThreadProposedPlansAfterRevert(
          thread.proposedPlans,
          retainedTurnIds,
        ).slice(-MAX_THREAD_PROPOSED_PLANS);
        const activities = retainThreadActivitiesAfterRevert(thread.activities, retainedTurnIds);
        const latestCheckpoint = turnDiffSummaries.at(-1) ?? null;

        return {
          ...thread,
          turnDiffSummaries,
          messages,
          proposedPlans,
          activities,
          pendingSourceProposedPlan: undefined,
          ...((thread.queuedFollowUps?.length ?? 0) > 0 ? { followUpQueuePaused: true } : {}),
          latestTurn:
            latestCheckpoint === null
              ? null
              : {
                  turnId: latestCheckpoint.turnId,
                  state: checkpointStatusToLatestTurnState(
                    (latestCheckpoint.status ?? "ready") as "ready" | "missing" | "error",
                  ),
                  requestedAt: latestCheckpoint.completedAt,
                  startedAt: latestCheckpoint.completedAt,
                  completedAt: latestCheckpoint.completedAt,
                  assistantMessageId: latestCheckpoint.assistantMessageId ?? null,
                },
          updatedAt: event.occurredAt,
        };
      });

    case "thread.activity-appended":
      return appendThreadActivities(state, [event]);

    case "thread.follow-up-enqueued":
      return updateThreadState(state, event.payload.threadId, (thread) => {
        const queuedFollowUps = [
          ...(thread.queuedFollowUps ?? []).filter((entry) => entry.id !== event.payload.item.id),
          event.payload.item,
        ].toSorted(compareQueuedFollowUps);
        const paused =
          event.payload.pauseQueue === true
            ? true
            : event.payload.resumeQueue === true
              ? false
              : (thread.followUpQueuePaused ?? false);
        const { queuedFollowUps: _q, followUpQueuePaused: _p, ...rest } = thread;
        return {
          ...rest,
          ...(queuedFollowUps.length > 0 ? { queuedFollowUps } : {}),
          ...(paused ? { followUpQueuePaused: true } : {}),
          updatedAt: event.occurredAt,
        };
      });

    case "thread.follow-up-updated":
      return updateThreadState(state, event.payload.threadId, (thread) => {
        const existing = thread.queuedFollowUps ?? [];
        let queuedFollowUps: readonly OrchestrationQueuedFollowUp[];
        if (event.payload.prioritize === true) {
          const others = existing
            .filter((entry) => entry.id !== event.payload.item.id)
            .toSorted(compareQueuedFollowUps);
          queuedFollowUps = [event.payload.item, ...others].map((entry, index) => ({
            ...entry,
            sortOrder: index,
          }));
        } else {
          queuedFollowUps = [
            ...existing.filter((entry) => entry.id !== event.payload.item.id),
            event.payload.item,
          ].toSorted(compareQueuedFollowUps);
        }
        const paused =
          event.payload.resumeQueue === true ? false : (thread.followUpQueuePaused ?? false);
        const { queuedFollowUps: _q, followUpQueuePaused: _p, ...rest } = thread;
        return {
          ...rest,
          ...(queuedFollowUps.length > 0 ? { queuedFollowUps } : {}),
          ...(paused ? { followUpQueuePaused: true } : {}),
          updatedAt: event.occurredAt,
        };
      });

    case "thread.follow-up-removed":
      return updateThreadState(state, event.payload.threadId, (thread) => {
        const queuedFollowUps = (thread.queuedFollowUps ?? []).filter(
          (entry) => entry.id !== event.payload.itemId,
        );
        const paused = queuedFollowUps.length === 0 ? false : (thread.followUpQueuePaused ?? false);
        const { queuedFollowUps: _q, followUpQueuePaused: _p, ...rest } = thread;
        return {
          ...rest,
          ...(queuedFollowUps.length > 0 ? { queuedFollowUps } : {}),
          ...(paused ? { followUpQueuePaused: true } : {}),
          updatedAt: event.occurredAt,
        };
      });

    case "thread.follow-up-cleared":
      return updateThreadState(state, event.payload.threadId, (thread) => {
        const { queuedFollowUps: _q, followUpQueuePaused: _p, ...rest } = thread;
        return {
          ...rest,
          updatedAt: event.occurredAt,
        };
      });

    case "thread.follow-up-dispatched":
      return updateThreadState(state, event.payload.threadId, (thread) => {
        const queuedFollowUps = (thread.queuedFollowUps ?? []).filter(
          (entry) => entry.id !== event.payload.itemId,
        );
        const paused = queuedFollowUps.length === 0 ? false : (thread.followUpQueuePaused ?? false);
        const { queuedFollowUps: _q, followUpQueuePaused: _p, ...rest } = thread;
        return {
          ...rest,
          ...(queuedFollowUps.length > 0 ? { queuedFollowUps } : {}),
          ...(paused ? { followUpQueuePaused: true } : {}),
          updatedAt: event.occurredAt,
        };
      });

    case "thread.follow-up-blocked":
      return updateThreadState(state, event.payload.threadId, (thread) => {
        const queuedFollowUps = (thread.queuedFollowUps ?? []).map((entry) =>
          entry.id === event.payload.itemId
            ? {
                ...entry,
                revision: event.payload.revision,
                blockedCode: event.payload.blockedCode,
                blockedReason: event.payload.blockedReason,
                updatedAt: event.payload.updatedAt,
              }
            : entry,
        );
        const { queuedFollowUps: _q, followUpQueuePaused: _p, ...rest } = thread;
        return {
          ...rest,
          ...(queuedFollowUps.length > 0 ? { queuedFollowUps } : {}),
          ...(thread.followUpQueuePaused === true ? { followUpQueuePaused: true } : {}),
          updatedAt: event.occurredAt,
        };
      });

    case "thread.follow-up-resumed":
      return updateThreadState(state, event.payload.threadId, (thread) => {
        const queuedFollowUps = (thread.queuedFollowUps ?? []).map((entry) =>
          event.payload.itemId === undefined || entry.id === event.payload.itemId
            ? entry.blockedCode !== null || entry.blockedReason !== null
              ? {
                  ...entry,
                  blockedCode: null,
                  blockedReason: null,
                  updatedAt: event.payload.resumedAt,
                }
              : entry
            : entry,
        );
        const { queuedFollowUps: _q, followUpQueuePaused: _p, ...rest } = thread;
        return {
          ...rest,
          ...(queuedFollowUps.length > 0 ? { queuedFollowUps } : {}),
          updatedAt: event.occurredAt,
        };
      });

    case "thread.approval-response-requested":
    case "thread.user-input-response-requested":
      return state;

    case "thread.user-input-snooze-requested": {
      const existing = state.snoozedUserInputRequestIdsByThreadId?.[event.payload.threadId] ?? [];
      if (existing.includes(event.payload.requestId)) {
        return state;
      }
      return {
        ...state,
        snoozedUserInputRequestIdsByThreadId: {
          ...state.snoozedUserInputRequestIdsByThreadId,
          [event.payload.threadId]: [...existing, event.payload.requestId],
        },
      };
    }
  }

  return state;
}

function applyEnvironmentShellEvent(
  state: EnvironmentState,
  event: OrchestrationShellStreamEvent,
  environmentId: EnvironmentId,
): EnvironmentState {
  switch (event.kind) {
    case "project-upserted": {
      const nextProject = mapProject(event.project, environmentId);
      const existingProjectId =
        state.projectIds.find(
          (projectId) =>
            projectId === event.project.id ||
            state.projectById[projectId]?.cwd === event.project.workspaceRoot,
        ) ?? null;
      let projectById = state.projectById;
      let projectIds = state.projectIds;

      if (existingProjectId !== null && existingProjectId !== nextProject.id) {
        const { [existingProjectId]: _removedProject, ...restProjectById } = state.projectById;
        projectById = {
          ...restProjectById,
          [nextProject.id]: nextProject,
        };
        projectIds = state.projectIds.map((projectId) =>
          projectId === existingProjectId ? nextProject.id : projectId,
        );
      } else {
        projectById = {
          ...state.projectById,
          [nextProject.id]: nextProject,
        };
        projectIds =
          existingProjectId === null && !state.projectIds.includes(nextProject.id)
            ? [...state.projectIds, nextProject.id]
            : state.projectIds;
      }

      return {
        ...state,
        projectById,
        projectIds,
      };
    }
    case "project-removed": {
      if (!state.projectById[event.projectId]) {
        return state;
      }
      const { [event.projectId]: _removedProject, ...projectById } = state.projectById;
      return {
        ...state,
        projectById,
        projectIds: removeId(state.projectIds, event.projectId),
      };
    }
    case "thread-upserted":
      return writeThreadShellState(
        state,
        mapThreadShell(event.thread, environmentId),
        event.sequence,
      );
    case "thread-removed":
      return Math.max(
        state.subagentPolicySequenceByThreadId?.[event.threadId] ?? -1,
        state.codexContextPolicySequenceByThreadId?.[event.threadId] ?? -1,
        state.codexPostTurnPolicySequenceByThreadId?.[event.threadId] ?? -1,
      ) > event.sequence
        ? state
        : removeThreadState(state, event.threadId);
    case "thread-read-updated": {
      const existingSummary = state.sidebarThreadSummaryById[event.threadId];
      const existingShell = state.threadShellById[event.threadId];
      if (!existingSummary && !existingShell) {
        return state;
      }
      const nextReadAt = (prev: string | null | undefined) => {
        if (!prev) return event.lastReadAt;
        const prevMs = Date.parse(prev);
        const nextMs = Date.parse(event.lastReadAt);
        if (!Number.isNaN(prevMs) && !Number.isNaN(nextMs)) {
          return nextMs >= prevMs ? event.lastReadAt : prev;
        }
        return event.lastReadAt >= prev ? event.lastReadAt : prev;
      };
      return {
        ...state,
        ...(existingSummary
          ? {
              sidebarThreadSummaryById: {
                ...state.sidebarThreadSummaryById,
                [event.threadId]: {
                  ...existingSummary,
                  lastReadAt: nextReadAt(existingSummary.lastReadAt),
                },
              },
            }
          : {}),
        ...(existingShell
          ? {
              threadShellById: {
                ...state.threadShellById,
                [event.threadId]: {
                  ...existingShell,
                  lastReadAt: nextReadAt(existingShell.lastReadAt),
                },
              },
            }
          : {}),
      };
    }
  }
}

export function applyOrchestrationEvents(
  state: AppState,
  events: ReadonlyArray<OrchestrationEvent>,
  environmentId: EnvironmentId,
): AppState {
  if (events.length === 0) {
    return state;
  }
  const currentEnvironmentState = getStoredEnvironmentState(state, environmentId);
  let nextEnvironmentState = currentEnvironmentState;
  for (let index = 0; index < events.length; index++) {
    const first = events[index]!;
    if (isToolAppend(first) && index + 1 < events.length && isToolAppend(events[index + 1]!)) {
      const { threadId, activity } = first.payload;
      const existing = nextEnvironmentState.activityByThreadId[threadId];
      const seen = new Set<string>();
      const burst: ActivityAppend[] = [];
      // Bound transient storage even for a large reconnect backlog. A repeated
      // id can replace an exception retained outside the ordinary tail.
      for (
        let cursor = index;
        cursor < events.length && burst.length < MAX_THREAD_ACTIVITIES;
        cursor++
      ) {
        const next = events[cursor]!;
        if (
          !isToolAppend(next) ||
          next.payload.threadId !== threadId ||
          next.payload.activity.turnId !== activity.turnId ||
          (cursor > index && next.sequence <= events[cursor - 1]!.sequence)
        )
          break;
        const id = next.payload.activity.id;
        if (seen.has(id) || (existing && Object.hasOwn(existing, id))) break;
        seen.add(id);
        burst.push(next);
      }
      if (burst.length > 1) {
        nextEnvironmentState = appendThreadActivities(nextEnvironmentState, burst);
        index += burst.length - 1;
        continue;
      }
    }
    nextEnvironmentState = applyEnvironmentOrchestrationEvent(
      nextEnvironmentState,
      first,
      environmentId,
    );
  }
  return commitEnvironmentState(state, environmentId, nextEnvironmentState);
}

function getEnvironmentEntries(
  state: AppState,
): ReadonlyArray<readonly [EnvironmentId, EnvironmentState]> {
  return Object.entries(state.environmentStateById) as unknown as ReadonlyArray<
    readonly [EnvironmentId, EnvironmentState]
  >;
}

export function selectEnvironmentState(
  state: AppState,
  environmentId: EnvironmentId | null | undefined,
): EnvironmentState {
  return environmentId ? getStoredEnvironmentState(state, environmentId) : initialEnvironmentState;
}

export function selectProjectsForEnvironment(
  state: AppState,
  environmentId: EnvironmentId | null | undefined,
): Project[] {
  return getProjects(selectEnvironmentState(state, environmentId));
}

export function selectThreadsForEnvironment(
  state: AppState,
  environmentId: EnvironmentId | null | undefined,
): Thread[] {
  return getThreads(selectEnvironmentState(state, environmentId));
}

export function selectProjectsAcrossEnvironments(state: AppState): Project[] {
  return getEnvironmentEntries(state).flatMap(([, environmentState]) =>
    getProjects(environmentState),
  );
}

export function selectThreadsAcrossEnvironments(state: AppState): Thread[] {
  return getEnvironmentEntries(state).flatMap(([, environmentState]) =>
    getThreads(environmentState),
  );
}

/** Like `selectThreadsAcrossEnvironments` but returns stable `ThreadShell` references from the store (no derived data). */
export function selectThreadShellsAcrossEnvironments(state: AppState): ThreadShell[] {
  return getEnvironmentEntries(state).flatMap(([, environmentState]) =>
    environmentState.threadIds.flatMap((threadId) => {
      const shell = environmentState.threadShellById[threadId];
      return shell ? [shell] : [];
    }),
  );
}

export function selectSidebarThreadsAcrossEnvironments(state: AppState): SidebarThreadSummary[] {
  return getEnvironmentEntries(state).flatMap(([environmentId, environmentState]) =>
    environmentState.threadIds.flatMap((threadId) => {
      const thread = environmentState.sidebarThreadSummaryById[threadId];
      return thread && thread.environmentId === environmentId ? [thread] : [];
    }),
  );
}

export function selectSidebarThreadsForEnvironment(
  state: AppState,
  environmentId: EnvironmentId | null | undefined,
): SidebarThreadSummary[] {
  const environmentState = selectEnvironmentState(state, environmentId);
  return environmentState.threadIds.flatMap((threadId) => {
    const thread = environmentState.sidebarThreadSummaryById[threadId];
    return thread && thread.environmentId === environmentId ? [thread] : [];
  });
}

export function selectAnyThreadRunning(
  state: AppState,
  environmentId?: EnvironmentId | null,
): boolean {
  const environments =
    environmentId === undefined
      ? getEnvironmentEntries(state)
      : environmentId
        ? [[environmentId, selectEnvironmentState(state, environmentId)] as const]
        : [];
  for (const [, environmentState] of environments) {
    for (const threadId of environmentState.threadIds) {
      const session =
        environmentState.threadSessionById[threadId] ??
        environmentState.sidebarThreadSummaryById[threadId]?.session ??
        null;
      if (session?.status === "running" || session?.orchestrationStatus === "running") {
        return true;
      }

      const latestTurn =
        environmentState.threadTurnStateById[threadId]?.latestTurn ??
        environmentState.sidebarThreadSummaryById[threadId]?.latestTurn ??
        null;
      if (latestTurn?.state === "running") {
        return true;
      }
    }
  }

  return false;
}

export function selectSidebarThreadsForProjectRef(
  state: AppState,
  ref: ScopedProjectRef | null | undefined,
): SidebarThreadSummary[] {
  if (!ref) {
    return [];
  }

  const environmentState = selectEnvironmentState(state, ref.environmentId);
  const threadIds = environmentState.threadIdsByProjectId[ref.projectId] ?? EMPTY_THREAD_IDS;
  return threadIds.flatMap((threadId) => {
    const thread = environmentState.sidebarThreadSummaryById[threadId];
    return thread ? [thread] : [];
  });
}

export function selectSidebarThreadsForProjectRefs(
  state: AppState,
  refs: readonly ScopedProjectRef[],
): SidebarThreadSummary[] {
  if (refs.length === 0) return [];
  if (refs.length === 1) return selectSidebarThreadsForProjectRef(state, refs[0]);
  return refs.flatMap((ref) => selectSidebarThreadsForProjectRef(state, ref));
}

export function selectBootstrapCompleteForActiveEnvironment(state: AppState): boolean {
  return selectEnvironmentState(state, state.activeEnvironmentId).bootstrapComplete;
}

export function selectBootstrapCompleteForEnvironment(
  state: AppState,
  environmentId: EnvironmentId | null | undefined,
): boolean {
  return selectEnvironmentState(state, environmentId).bootstrapComplete;
}

export function selectProjectByRef(
  state: AppState,
  ref: ScopedProjectRef | null | undefined,
): Project | undefined {
  return ref
    ? selectEnvironmentState(state, ref.environmentId).projectById[ref.projectId]
    : undefined;
}

export function selectThreadByRef(
  state: AppState,
  ref: ScopedThreadRef | null | undefined,
): Thread | undefined {
  return ref
    ? getThreadFromEnvironmentState(selectEnvironmentState(state, ref.environmentId), ref.threadId)
    : undefined;
}

/** Detail-only organization metadata; present once the thread detail loaded. */
export function selectThreadOrganizationByRef(
  state: AppState,
  ref: ScopedThreadRef | null | undefined,
): ThreadOrganizationDetail | undefined {
  return ref
    ? selectEnvironmentState(state, ref.environmentId).threadOrganizationById?.[ref.threadId]
    : undefined;
}

export function selectThreadExistsByRef(
  state: AppState,
  ref: ScopedThreadRef | null | undefined,
): boolean {
  return ref
    ? selectEnvironmentState(state, ref.environmentId).threadShellById[ref.threadId] !== undefined
    : false;
}

const EMPTY_SNOOZED_USER_INPUT_REQUEST_IDS: readonly ApprovalRequestId[] = [];

export function selectSnoozedUserInputRequestIds(
  state: AppState,
  ref: ScopedThreadRef | null | undefined,
): readonly ApprovalRequestId[] {
  if (!ref) return EMPTY_SNOOZED_USER_INPUT_REQUEST_IDS;
  return (
    selectEnvironmentState(state, ref.environmentId).snoozedUserInputRequestIdsByThreadId?.[
      ref.threadId
    ] ?? EMPTY_SNOOZED_USER_INPUT_REQUEST_IDS
  );
}

/**
 * Reports whether the per-thread detail stream has materialized its first
 * complete snapshot for this thread.
 *
 * The shell stream deliberately never writes `messageWindowByThreadId`, while
 * `writeThreadState` always materializes that entry for a detail snapshot,
 * including a conclusively empty one. Checking property ownership therefore
 * distinguishes "history is still loading" from "this thread has no
 * messages" without guessing from elapsed time or session status.
 */
export function selectThreadDetailHydratedByRef(
  state: AppState,
  ref: ScopedThreadRef | null | undefined,
): boolean {
  if (!ref) {
    return false;
  }

  const environmentState = selectEnvironmentState(state, ref.environmentId);
  return Object.hasOwn(environmentState.messageWindowByThreadId, ref.threadId);
}

export function selectSidebarThreadSummaryByRef(
  state: AppState,
  ref: ScopedThreadRef | null | undefined,
): SidebarThreadSummary | undefined {
  return ref
    ? selectEnvironmentState(state, ref.environmentId).sidebarThreadSummaryById[ref.threadId]
    : undefined;
}

export function setError(
  state: AppState,
  threadRef: ScopedThreadRef,
  error: string | null,
): AppState {
  const nextEnvironmentState = updateThreadState(
    getStoredEnvironmentState(state, threadRef.environmentId),
    threadRef.threadId,
    (thread) => {
      const errorOrigin = error === null ? undefined : ("local" as const);
      if (thread.error === error && thread.errorOrigin === errorOrigin) return thread;
      // This action represents an explicit local operation/validation result,
      // not a provider-session acknowledgment or canonical error dismissal.
      return { ...thread, error, errorOrigin };
    },
  );
  return commitEnvironmentState(state, threadRef.environmentId, nextEnvironmentState);
}

export function applyOrchestrationEvent(
  state: AppState,
  event: OrchestrationEvent,
  environmentId: EnvironmentId,
): AppState {
  return commitEnvironmentState(
    state,
    environmentId,
    applyEnvironmentOrchestrationEvent(
      getStoredEnvironmentState(state, environmentId),
      event,
      environmentId,
    ),
  );
}

export function applyShellEvent(
  state: AppState,
  event: OrchestrationShellStreamEvent,
  environmentId: EnvironmentId,
): AppState {
  return commitEnvironmentState(
    state,
    environmentId,
    applyEnvironmentShellEvent(
      getStoredEnvironmentState(state, environmentId),
      event,
      environmentId,
    ),
  );
}

export function setActiveEnvironmentId(state: AppState, environmentId: EnvironmentId): AppState {
  if (state.activeEnvironmentId === environmentId) {
    return state;
  }

  return {
    ...state,
    activeEnvironmentId: environmentId,
  };
}

export function removeEnvironmentState(state: AppState, environmentId: EnvironmentId): AppState {
  if (!state.environmentStateById[environmentId] && state.activeEnvironmentId !== environmentId) {
    return state;
  }

  const { [environmentId]: _removed, ...environmentStateById } = state.environmentStateById;
  return {
    ...state,
    activeEnvironmentId:
      state.activeEnvironmentId === environmentId ? null : state.activeEnvironmentId,
    environmentStateById,
  };
}

interface AppStore extends AppState {
  setActiveEnvironmentId: (environmentId: EnvironmentId) => void;
  removeEnvironmentState: (environmentId: EnvironmentId) => void;
  syncServerShellSnapshot: (
    snapshot: OrchestrationShellSnapshot,
    environmentId: EnvironmentId,
  ) => void;
  syncServerThreadDetail: (
    thread: OrchestrationThread,
    environmentId: EnvironmentId,
    snapshotSequence?: number,
    catchUpEvents?: readonly OrchestrationEvent[],
  ) => void;
  evictServerThreadDetail: (threadId: ThreadId, environmentId: EnvironmentId) => void;
  applyOrchestrationEvent: (event: OrchestrationEvent, environmentId: EnvironmentId) => void;
  applyOrchestrationEvents: (
    events: ReadonlyArray<OrchestrationEvent>,
    environmentId: EnvironmentId,
  ) => void;
  applyShellEvent: (event: OrchestrationShellStreamEvent, environmentId: EnvironmentId) => void;
  setError: (threadRef: ScopedThreadRef, error: string | null) => void;
}

export const useStore = create<AppStore>((set) => ({
  ...initialState,
  setActiveEnvironmentId: (environmentId) =>
    set((state) => setActiveEnvironmentId(state, environmentId)),
  removeEnvironmentState: (environmentId) =>
    set((state) => removeEnvironmentState(state, environmentId)),
  syncServerShellSnapshot: (snapshot, environmentId) =>
    set((state) => syncServerShellSnapshot(state, snapshot, environmentId)),
  syncServerThreadDetail: (thread, environmentId, snapshotSequence, catchUpEvents = []) =>
    set((state) => {
      // Use the normal reducers inside one notification so subscribers never
      // act on a stale intermediate turn between a snapshot and its live tail.
      const baseline = syncServerThreadDetail(state, thread, environmentId, snapshotSequence);
      return applyOrchestrationEvents(baseline, catchUpEvents, environmentId);
    }),
  evictServerThreadDetail: (threadId, environmentId) =>
    set((state) => evictServerThreadDetail(state, threadId, environmentId)),
  applyOrchestrationEvent: (event, environmentId) =>
    set((state) => applyOrchestrationEvent(state, event, environmentId)),
  applyOrchestrationEvents: (events, environmentId) =>
    set((state) => applyOrchestrationEvents(state, events, environmentId)),
  applyShellEvent: (event, environmentId) =>
    set((state) => applyShellEvent(state, event, environmentId)),
  setError: (threadRef, error) => set((state) => setError(state, threadRef, error)),
}));
