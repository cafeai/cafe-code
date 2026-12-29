import type {
  OrchestrationEvent,
  OrchestrationQueuedFollowUp,
  OrchestrationReadModel,
  ThreadId,
} from "@cafecode/contracts";
import {
  DEFAULT_RUNTIME_MODE,
  EventId,
  MessageId,
  OrchestrationCheckpointSummary,
  ProjectCreatedPayload,
  ProjectDeletedPayload,
  ProjectMetaUpdatedPayload,
  ThreadActivityAppendedPayload,
  ThreadArchivedPayload,
  ThreadCreatedPayload,
  ThreadDeletedPayload,
  ThreadDuplicatedPayload,
  ThreadFollowUpBlockedPayload,
  ThreadFollowUpClearedPayload,
  ThreadFollowUpDispatchedPayload,
  ThreadFollowUpEnqueuedPayload,
  ThreadFollowUpRemovedPayload,
  ThreadFollowUpResumedPayload,
  ThreadFollowUpUpdatedPayload,
  ThreadForkedPayload,
  ThreadGoalSyncedPayload,
  ThreadGroupCreatedPayload,
  ThreadGroupDeletedPayload,
  ThreadGroupMetaUpdatedPayload,
  ThreadGroupPurgedPayload,
  ThreadGroupRestoredPayload,
  ThreadInteractionModeSetPayload,
  ThreadMessageSentPayload,
  ThreadMetaUpdatedPayload,
  ThreadOriginMetadataUpdatedPayload,
  ThreadProposedPlanUpsertedPayload,
  ThreadRestoredPayload,
  ThreadRevertedPayload,
  ThreadRuntimeModeSetPayload,
  ThreadSessionSetPayload,
  ThreadSessionStopRequestedPayload,
  ThreadTurnDiffCompletedPayload,
  ThreadTurnInterruptRequestedPayload,
  ThreadTurnStartRequestedPayload,
  ThreadUnarchivedPayload,
  type OrchestrationThreadGroup,
  type ThreadGroupId,
  OrchestrationMessage,
  OrchestrationProposedPlanId,
  OrchestrationSession,
  OrchestrationThread,
  THREAD_DETAIL_ACTIVITY_WINDOW_LIMIT,
  TurnId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
} from "@cafecode/contracts";
import {
  STEER_RECEIPT_ACTIVITY_KINDS,
  STEER_RECEIPT_RETENTION_LIMIT,
} from "@cafecode/shared/providerWorkLog";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { toProjectorDecodeError, type OrchestrationProjectorDecodeError } from "./Errors.ts";
import { isStaleProvisionalSessionReplay } from "./sessionLifecycle.ts";
import { purgableThreadGroup } from "./threadGroups.ts";
import { materializedSubagentLimitFields } from "./sessionSubagentLimits.ts";
import { threadForkPrefix } from "./threadForkCutoff.ts";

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

function updateThreadWithFollowUpState(
  threads: ReadonlyArray<OrchestrationThread>,
  threadId: ThreadId,
  items: ReadonlyArray<OrchestrationQueuedFollowUp>,
  paused: boolean,
  updatedAt: string,
): OrchestrationThread[] {
  return threads.map((thread) => {
    if (thread.id !== threadId) {
      return thread;
    }
    const { queuedFollowUps: _q, followUpQueuePaused: _p, ...rest } = thread;
    return {
      ...rest,
      ...(items.length > 0 ? { queuedFollowUps: [...items] } : {}),
      ...(paused ? { followUpQueuePaused: true } : {}),
      updatedAt,
    };
  });
}

function stripEmptyFollowUpFields(thread: OrchestrationThread): OrchestrationThread {
  const { queuedFollowUps: _q, followUpQueuePaused: _p, ...rest } = thread;
  return rest;
}

type ThreadPatch = Partial<Omit<OrchestrationThread, "id">>;
const MAX_THREAD_MESSAGES = 2_000;
const MAX_THREAD_CHECKPOINTS = 500;

function copiedThreadScopedId(targetThreadId: ThreadId, id: string): string {
  return `copy:${targetThreadId}:${id}`;
}

function copiedMessageId(targetThreadId: ThreadId, messageId: string): MessageId {
  return MessageId.make(copiedThreadScopedId(targetThreadId, messageId));
}

function copiedTurnId(targetThreadId: ThreadId, turnId: string | null): TurnId | null {
  return turnId === null ? null : TurnId.make(copiedThreadScopedId(targetThreadId, turnId));
}

function copiedRequiredTurnId(targetThreadId: ThreadId, turnId: string): TurnId {
  return TurnId.make(copiedThreadScopedId(targetThreadId, turnId));
}

function copiedEventId(targetThreadId: ThreadId, eventId: string): EventId {
  return EventId.make(copiedThreadScopedId(targetThreadId, eventId));
}

function copiedProposedPlanId(
  targetThreadId: ThreadId,
  planId: string,
): OrchestrationProposedPlanId {
  return OrchestrationProposedPlanId.make(copiedThreadScopedId(targetThreadId, planId));
}

function cloneThreadContextForDuplicate(input: {
  readonly sourceThread: OrchestrationThread;
  readonly targetThread: OrchestrationThread;
  readonly duplicatedAt: string;
}): OrchestrationThread {
  const { sourceThread, targetThread, duplicatedAt } = input;
  const copiedMessages = sourceThread.messages.map((message) => ({
    ...message,
    id: copiedMessageId(targetThread.id, message.id),
    turnId: copiedTurnId(targetThread.id, message.turnId),
    ...(message.originatingTurn
      ? {
          originatingTurn: {
            ...message.originatingTurn,
            turnId: copiedRequiredTurnId(targetThread.id, message.originatingTurn.turnId),
          },
        }
      : {}),
    streaming: false,
  }));
  const copiedPlans = sourceThread.proposedPlans.map((plan) => ({
    ...plan,
    id: copiedProposedPlanId(targetThread.id, plan.id),
    turnId: copiedTurnId(targetThread.id, plan.turnId),
    implementationThreadId:
      plan.implementationThreadId === sourceThread.id
        ? targetThread.id
        : plan.implementationThreadId,
  }));
  const copiedActivities = sourceThread.activities.map((activity) => ({
    ...activity,
    id: copiedEventId(targetThread.id, activity.id),
    turnId: copiedTurnId(targetThread.id, activity.turnId),
  }));
  const latestTurn =
    sourceThread.latestTurn === null
      ? null
      : {
          ...sourceThread.latestTurn,
          turnId: copiedRequiredTurnId(targetThread.id, sourceThread.latestTurn.turnId),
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
              : copiedMessageId(targetThread.id, sourceThread.latestTurn.assistantMessageId),
          ...(sourceThread.latestTurn.sourceProposedPlan !== undefined
            ? {
                sourceProposedPlan:
                  sourceThread.latestTurn.sourceProposedPlan.threadId === sourceThread.id
                    ? {
                        threadId: targetThread.id,
                        planId: copiedProposedPlanId(
                          targetThread.id,
                          sourceThread.latestTurn.sourceProposedPlan.planId,
                        ),
                      }
                    : sourceThread.latestTurn.sourceProposedPlan,
              }
            : {}),
        };

  return {
    ...targetThread,
    latestTurn,
    messages: copiedMessages.slice(-MAX_THREAD_MESSAGES),
    proposedPlans: copiedPlans,
    activities: copiedActivities,
    checkpoints: sourceThread.checkpoints.map((checkpoint): OrchestrationCheckpointSummary => ({
      turnId: copiedRequiredTurnId(targetThread.id, checkpoint.turnId),
      checkpointTurnCount: checkpoint.checkpointTurnCount,
      checkpointRef: checkpoint.checkpointRef,
      status: checkpoint.status,
      files: checkpoint.files,
      assistantMessageId:
        checkpoint.assistantMessageId === null
          ? null
          : copiedMessageId(targetThread.id, checkpoint.assistantMessageId),
      completedAt: checkpoint.completedAt,
    })),
    // Context-copy events never clone a live session object. Projection-only
    // duplicates stay unbound, while provider-native forks immediately apply a
    // separate thread.session-set event carrying the target's dormant resume
    // binding. Goals remain provider-thread-owned and are not inferred here.
    session: null,
    goal: null,
    updatedAt: duplicatedAt,
  };
}

function maxIso(left: string | null, right: string): string {
  return left !== null && left > right ? left : right;
}

function terminalSessionStatusForCheckpointStatus(status: "ready" | "missing" | "error") {
  if (status === "ready") {
    return "ready" as const;
  }
  if (status === "error") {
    return "error" as const;
  }
  return "interrupted" as const;
}

function checkpointStatusToLatestTurnState(status: "ready" | "missing" | "error") {
  if (status === "error") return "error" as const;
  if (status === "missing") return "interrupted" as const;
  return "completed" as const;
}

function isLatestTurnTerminal(turn: OrchestrationThread["latestTurn"]): boolean {
  return (
    turn !== null &&
    turn.completedAt !== null &&
    (turn.state === "completed" || turn.state === "interrupted" || turn.state === "error")
  );
}

function updateThread(
  threads: ReadonlyArray<OrchestrationThread>,
  threadId: ThreadId,
  patch: ThreadPatch,
): OrchestrationThread[] {
  return threads.map((thread) => (thread.id === threadId ? { ...thread, ...patch } : thread));
}

function updateThreadGroup(
  model: OrchestrationReadModel,
  groupId: ThreadGroupId,
  patch: Partial<Omit<OrchestrationThreadGroup, "id" | "ownerThreadId">>,
): OrchestrationReadModel {
  return {
    ...model,
    threadGroups: (model.threadGroups ?? []).map((group) =>
      group.id === groupId ? { ...group, ...patch } : group,
    ),
  };
}

function decodeForEvent<A>(
  schema: Schema.Decoder<A, never>,
  value: unknown,
  eventType: OrchestrationEvent["type"],
  field: string,
): Effect.Effect<A, OrchestrationProjectorDecodeError> {
  return Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(toProjectorDecodeError(`${eventType}:${field}`)),
  );
}

function retainThreadMessagesAfterRevert(
  messages: ReadonlyArray<OrchestrationMessage>,
  retainedTurnIds: ReadonlySet<string>,
  turnCount: number,
): ReadonlyArray<OrchestrationMessage> {
  const retainedMessageIds = new Set<string>();
  for (const message of messages) {
    if (message.role === "system") {
      retainedMessageIds.add(message.id);
      continue;
    }
    if (message.turnId !== null && retainedTurnIds.has(message.turnId)) {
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
          (message.turnId === null || retainedTurnIds.has(message.turnId)),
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
          (message.turnId === null || retainedTurnIds.has(message.turnId)),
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
  activities: ReadonlyArray<OrchestrationThread["activities"][number]>,
  retainedTurnIds: ReadonlySet<string>,
): ReadonlyArray<OrchestrationThread["activities"][number]> {
  return activities.filter(
    (activity) => activity.turnId === null || retainedTurnIds.has(activity.turnId),
  );
}

function retainThreadProposedPlansAfterRevert(
  proposedPlans: ReadonlyArray<OrchestrationThread["proposedPlans"][number]>,
  retainedTurnIds: ReadonlySet<string>,
): ReadonlyArray<OrchestrationThread["proposedPlans"][number]> {
  return proposedPlans.filter(
    (proposedPlan) => proposedPlan.turnId === null || retainedTurnIds.has(proposedPlan.turnId),
  );
}

function compareThreadActivities(
  left: OrchestrationThread["activities"][number],
  right: OrchestrationThread["activities"][number],
): number {
  if (left.sequence !== undefined && right.sequence !== undefined) {
    if (left.sequence !== right.sequence) {
      return left.sequence - right.sequence;
    }
  } else if (left.sequence !== undefined) {
    return 1;
  } else if (right.sequence !== undefined) {
    return -1;
  }

  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

export function createEmptyReadModel(nowIso: string): OrchestrationReadModel {
  return {
    snapshotSequence: 0,
    projects: [],
    threads: [],
    updatedAt: nowIso,
  };
}

export function projectEvent(
  model: OrchestrationReadModel,
  event: OrchestrationEvent,
): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError> {
  const nextBase: OrchestrationReadModel = {
    ...model,
    snapshotSequence: event.sequence,
    updatedAt: event.occurredAt,
  };

  switch (event.type) {
    case "project.created":
      return decodeForEvent(ProjectCreatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const existing = nextBase.projects.find((entry) => entry.id === payload.projectId);
          const nextProject = {
            id: payload.projectId,
            title: payload.title,
            workspaceRoot: payload.workspaceRoot,
            additionalWorkspaceRoots: payload.additionalWorkspaceRoots ?? [],
            defaultModelSelection: payload.defaultModelSelection,
            scripts: payload.scripts,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            deletedAt: null,
          };

          return {
            ...nextBase,
            projects: existing
              ? nextBase.projects.map((entry) =>
                  entry.id === payload.projectId ? nextProject : entry,
                )
              : [...nextBase.projects, nextProject],
          };
        }),
      );

    case "project.meta-updated":
      return decodeForEvent(ProjectMetaUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id === payload.projectId
              ? {
                  ...project,
                  ...(payload.title !== undefined ? { title: payload.title } : {}),
                  ...(payload.workspaceRoot !== undefined
                    ? { workspaceRoot: payload.workspaceRoot }
                    : {}),
                  ...(payload.additionalWorkspaceRoots !== undefined
                    ? { additionalWorkspaceRoots: payload.additionalWorkspaceRoots }
                    : {}),
                  ...(payload.defaultModelSelection !== undefined
                    ? { defaultModelSelection: payload.defaultModelSelection }
                    : {}),
                  ...(payload.scripts !== undefined ? { scripts: payload.scripts } : {}),
                  updatedAt: payload.updatedAt,
                }
              : project,
          ),
        })),
      );

    case "project.deleted":
      return decodeForEvent(ProjectDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id === payload.projectId
              ? {
                  ...project,
                  deletedAt: payload.deletedAt,
                  updatedAt: payload.deletedAt,
                }
              : project,
          ),
        })),
      );

    case "thread.created":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadCreatedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread: OrchestrationThread = yield* decodeForEvent(
          OrchestrationThread,
          {
            id: payload.threadId,
            projectId: payload.projectId,
            title: payload.title,
            modelSelection: payload.modelSelection,
            ...(payload.subagentLimits !== undefined
              ? { subagentLimits: payload.subagentLimits }
              : {}),
            ...(payload.codexContextWindowOverride !== undefined
              ? { codexContextWindowOverride: payload.codexContextWindowOverride }
              : {}),
            ...(payload.codexPostTurnPercent !== undefined
              ? { codexPostTurnPercent: payload.codexPostTurnPercent }
              : {}),
            runtimeMode: DEFAULT_RUNTIME_MODE,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: payload.branch,
            worktreePath: payload.worktreePath,
            latestTurn: null,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            archivedAt: null,
            deletedAt: null,
            messages: [],
            activities: [],
            checkpoints: [],
            session: null,
            goal: null,
            ...(payload.groupId !== undefined ? { groupId: payload.groupId } : {}),
            ...(payload.description !== undefined ? { description: payload.description } : {}),
            ...(payload.provenance !== undefined ? { provenance: payload.provenance } : {}),
            ...(payload.origin !== undefined ? { origin: payload.origin } : {}),
          },
          event.type,
          "thread",
        );
        const existing = nextBase.threads.find((entry) => entry.id === thread.id);
        return {
          ...nextBase,
          threads: existing
            ? nextBase.threads.map((entry) => (entry.id === thread.id ? thread : entry))
            : [...nextBase.threads, thread],
        };
      });

    case "thread.duplicated":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadDuplicatedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const sourceThread = nextBase.threads.find((entry) => entry.id === payload.sourceThreadId);
        const targetThread = nextBase.threads.find((entry) => entry.id === payload.targetThreadId);
        if (!sourceThread || !targetThread) {
          return nextBase;
        }
        const copiedThread = stripEmptyFollowUpFields(
          cloneThreadContextForDuplicate({
            sourceThread,
            targetThread,
            duplicatedAt: payload.duplicatedAt,
          }),
        );
        return {
          ...nextBase,
          threads: nextBase.threads.map((entry) =>
            entry.id === payload.targetThreadId ? copiedThread : entry,
          ),
        };
      });

    case "thread.forked":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadForkedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const sourceThread = nextBase.threads.find((entry) => entry.id === payload.sourceThreadId);
        const targetThread = nextBase.threads.find((entry) => entry.id === payload.targetThreadId);
        if (!sourceThread || !targetThread) {
          return nextBase;
        }
        const copiedThread = stripEmptyFollowUpFields(
          cloneThreadContextForDuplicate({
            sourceThread: payload.messageCutoff
              ? threadForkPrefix(sourceThread, payload.messageCutoff, payload.retainedMessageIds)
              : sourceThread,
            targetThread,
            duplicatedAt: payload.forkedAt,
          }),
        );
        return {
          ...nextBase,
          threads: nextBase.threads.map((entry) =>
            entry.id === payload.targetThreadId ? copiedThread : entry,
          ),
        };
      });

    case "thread.deleted":
      return decodeForEvent(ThreadDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            deletedAt: payload.deletedAt,
            updatedAt: payload.deletedAt,
            deletionId: payload.deletionId ?? null,
          }).map((entry) =>
            entry.id === payload.threadId ? stripEmptyFollowUpFields(entry) : entry,
          ),
        })),
      );

    case "thread.restored":
      return decodeForEvent(ThreadRestoredPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            deletedAt: null,
            updatedAt: payload.updatedAt,
            deletionId: null,
            ...(payload.detachFromGroup === true ? { groupId: null } : {}),
          }),
        })),
      );

    case "thread.archived":
      return decodeForEvent(ThreadArchivedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              archivedAt: payload.archivedAt,
              archiveCascadeId: payload.archiveCascadeId ?? null,
              ...((thread?.queuedFollowUps?.length ?? 0) > 0 ? { followUpQueuePaused: true } : {}),
              updatedAt: payload.updatedAt,
            }),
          };
        }),
      );

    case "thread.unarchived":
      return decodeForEvent(ThreadUnarchivedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            archivedAt: null,
            archiveCascadeId: null,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.meta-updated":
      return decodeForEvent(ThreadMetaUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            ...(payload.projectId !== undefined ? { projectId: payload.projectId } : {}),
            ...(payload.title !== undefined ? { title: payload.title } : {}),
            ...(payload.modelSelection !== undefined
              ? { modelSelection: payload.modelSelection }
              : {}),
            ...(payload.subagentLimits !== undefined
              ? { subagentLimits: payload.subagentLimits }
              : {}),
            ...(payload.codexContextWindowOverride !== undefined
              ? { codexContextWindowOverride: payload.codexContextWindowOverride }
              : {}),
            ...(payload.codexPostTurnPercent !== undefined
              ? { codexPostTurnPercent: payload.codexPostTurnPercent }
              : {}),
            ...(payload.branch !== undefined ? { branch: payload.branch } : {}),
            ...(payload.worktreePath !== undefined ? { worktreePath: payload.worktreePath } : {}),
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.metadata-updated":
      return decodeForEvent(
        ThreadOriginMetadataUpdatedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            ...(payload.groupId !== undefined ? { groupId: payload.groupId } : {}),
            ...(payload.origin !== undefined ? { origin: payload.origin } : {}),
            ...(payload.description !== undefined ? { description: payload.description } : {}),
          }),
        })),
      );

    case "thread.group-created":
      return decodeForEvent(ThreadGroupCreatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const groups = nextBase.threadGroups ?? [];
          if (groups.some((group) => group.id === payload.groupId)) return nextBase;
          return {
            ...nextBase,
            threadGroups: [
              ...groups,
              {
                id: payload.groupId,
                ownerThreadId: payload.ownerThreadId,
                title: payload.title,
                description: payload.description,
                provenance: payload.provenance,
                createdAt: payload.createdAt,
                updatedAt: payload.createdAt,
                deletedAt: null,
                deletionId: null,
              },
            ],
          };
        }),
      );

    case "thread.group-deleted":
      return decodeForEvent(ThreadGroupDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) =>
          updateThreadGroup(nextBase, payload.groupId, {
            deletedAt: payload.deletedAt,
            deletionId: payload.deletionId,
            updatedAt: payload.deletedAt,
          }),
        ),
      );

    case "thread.group-purged":
      return decodeForEvent(ThreadGroupPurgedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const group = purgableThreadGroup(nextBase, payload.groupId, payload.deletionId);
          if (!group || group.ownerThreadId !== payload.ownerThreadId) return nextBase;
          // A separately deleted member retains its own deletion identity
          // and history. Its later restore cannot bring back the purged group.
          return {
            ...nextBase,
            threadGroups: (nextBase.threadGroups ?? []).filter((entry) => entry.id !== group.id),
            threads: nextBase.threads.map((thread) =>
              thread.groupId === group.id ? { ...thread, groupId: null } : thread,
            ),
          };
        }),
      );

    case "thread.group-restored":
      return decodeForEvent(ThreadGroupRestoredPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) =>
          updateThreadGroup(nextBase, payload.groupId, {
            deletedAt: null,
            deletionId: null,
            updatedAt: payload.updatedAt,
          }),
        ),
      );

    case "thread.group-meta-updated":
      return decodeForEvent(
        ThreadGroupMetaUpdatedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) =>
          updateThreadGroup(nextBase, payload.groupId, {
            ...(payload.title !== undefined ? { title: payload.title } : {}),
            ...(payload.description !== undefined ? { description: payload.description } : {}),
            updatedAt: payload.updatedAt,
          }),
        ),
      );

    case "thread.runtime-mode-set":
      return decodeForEvent(ThreadRuntimeModeSetPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            runtimeMode: DEFAULT_RUNTIME_MODE,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.interaction-mode-set":
      return decodeForEvent(
        ThreadInteractionModeSetPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.turn-start-requested":
      return decodeForEvent(
        ThreadTurnStartRequestedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              ...(payload.modelSelection !== undefined && payload.scheduledFollowUp === undefined
                ? { modelSelection: payload.modelSelection }
                : {}),
              ...(payload.subagentLimits !== undefined
                ? { subagentLimits: payload.subagentLimits }
                : {}),
              ...(payload.codexContextWindowOverride !== undefined
                ? { codexContextWindowOverride: payload.codexContextWindowOverride }
                : {}),
              ...(payload.codexPostTurnPercent !== undefined
                ? { codexPostTurnPercent: payload.codexPostTurnPercent }
                : {}),
              runtimeMode: DEFAULT_RUNTIME_MODE,
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              session:
                payload.runtimeRecovery?.codexTransientFailure !== undefined
                  ? thread.session
                  : {
                      threadId: payload.threadId,
                      status: "starting",
                      providerName: thread.session?.providerName ?? null,
                      ...(thread.session?.providerInstanceId !== undefined
                        ? { providerInstanceId: thread.session.providerInstanceId }
                        : {}),
                      ...(thread.session?.maxConcurrentSubagents !== undefined
                        ? { maxConcurrentSubagents: thread.session.maxConcurrentSubagents }
                        : {}),
                      ...(thread.session?.codexContextWindowOverride !== undefined
                        ? { codexContextWindowOverride: thread.session.codexContextWindowOverride }
                        : {}),
                      ...(thread.session?.codexAutoCompactTokenLimit !== undefined
                        ? { codexAutoCompactTokenLimit: thread.session.codexAutoCompactTokenLimit }
                        : {}),
                      runtimeMode: thread.session?.runtimeMode ?? payload.runtimeMode,
                      ...(thread.session?.subagentRuntimeId !== undefined
                        ? { subagentRuntimeId: thread.session.subagentRuntimeId }
                        : {}),
                      activeTurnId: null,
                      lastError: null,
                      updatedAt: payload.createdAt,
                    },
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );

    case "thread.message-sent":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadMessageSentPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const message: OrchestrationMessage = yield* decodeForEvent(
          OrchestrationMessage,
          {
            id: payload.messageId,
            role: payload.role,
            text: payload.text,
            ...(payload.attachments !== undefined ? { attachments: payload.attachments } : {}),
            turnId: payload.turnId,
            streaming: payload.streaming,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
          },
          event.type,
          "message",
        );

        const existingMessage = thread.messages.find((entry) => entry.id === message.id);
        const messages = existingMessage
          ? thread.messages.map((entry) =>
              entry.id === message.id
                ? {
                    ...entry,
                    text: message.streaming
                      ? `${entry.text}${message.text}`
                      : message.text.length > 0
                        ? message.text
                        : entry.text,
                    streaming: message.streaming,
                    updatedAt: message.updatedAt,
                    turnId: message.turnId,
                    ...(message.attachments !== undefined
                      ? { attachments: message.attachments }
                      : {}),
                  }
                : entry,
            )
          : [...thread.messages, message];
        const cappedMessages = messages.slice(-MAX_THREAD_MESSAGES);

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            messages: cappedMessages,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.message.assistant-repair-applied":
      return Effect.sync(() => {
        const thread = nextBase.threads.find((entry) => entry.id === event.payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const messages: Array<(typeof thread.messages)[number]> = [];
        for (const message of thread.messages) {
          if (message.id === event.payload.messageId && message.role === "assistant") {
            messages.push({
              ...message,
              text: `${message.text}${event.payload.suffix}`,
              streaming: false,
              updatedAt: event.payload.repairedAt,
              turnId: event.payload.turnId,
            });
          } else {
            messages.push(message);
          }
        }

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, event.payload.threadId, {
            messages,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.session-set":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadSessionSetPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const session: OrchestrationSession = yield* decodeForEvent(
          OrchestrationSession,
          {
            ...payload.session,
            ...materializedSubagentLimitFields(payload.session, thread.session),
          },
          event.type,
          "session",
        );
        if (payload.codexFailedRoot !== undefined) {
          const failed = payload.codexFailedRoot;
          // A positive accepted-send receipt plus fresh failed-root proof is
          // terminal association, never a synthetic start/liveness signal.
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              session,
              latestTurn: {
                turnId: failed.turnId,
                state: "error",
                requestedAt: failed.requestedAt,
                startedAt:
                  thread.latestTurn?.turnId === failed.turnId ? thread.latestTurn.startedAt : null,
                completedAt:
                  thread.latestTurn?.turnId === failed.turnId
                    ? (thread.latestTurn.completedAt ?? failed.completedAt)
                    : failed.completedAt,
                assistantMessageId:
                  thread.latestTurn?.turnId === failed.turnId
                    ? thread.latestTurn.assistantMessageId
                    : null,
              },
              messages: thread.messages.map((message) =>
                message.role === "assistant" && message.turnId === failed.turnId
                  ? { ...message, streaming: false }
                  : message,
              ),
              updatedAt: event.occurredAt,
            }),
          };
        }
        if (
          thread.session !== null &&
          isStaleProvisionalSessionReplay({ current: thread.session, incoming: session })
        ) {
          // Keep the renderer's event projector consistent with the SQLite
          // projector. An older, provider-less start remains in the durable
          // audit log but cannot revive a spinner after reconciliation.
          return nextBase;
        }
        const existingActiveTurnId =
          thread.session?.activeTurnId ??
          (thread.latestTurn?.state === "running" ? thread.latestTurn.turnId : null);
        const terminalLatestTurn = isLatestTurnTerminal(thread.latestTurn)
          ? thread.latestTurn
          : null;
        const permitsTerminalTurnRecovery =
          payload.terminalTurnRecovery === "live-provider-continuation";
        const staleRunningSession =
          !permitsTerminalTurnRecovery &&
          session.status === "running" &&
          session.activeTurnId !== null &&
          terminalLatestTurn !== null &&
          terminalLatestTurn.completedAt !== null &&
          (session.activeTurnId === terminalLatestTurn.turnId ||
            terminalLatestTurn.completedAt >= session.updatedAt);
        const closesActiveTurn =
          session.activeTurnId === null &&
          existingActiveTurnId !== null &&
          (session.status === "ready" ||
            session.status === "error" ||
            session.status === "interrupted" ||
            session.status === "stopped");
        const closedTurnState =
          session.status === "error"
            ? "error"
            : session.status === "ready"
              ? "completed"
              : "interrupted";

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            session: staleRunningSession ? thread.session : session,
            latestTurn: staleRunningSession
              ? thread.latestTurn
              : session.status === "running" && session.activeTurnId !== null
                ? (() => {
                    const isSameTurn = thread.latestTurn?.turnId === session.activeTurnId;
                    const requestedAt = isSameTurn
                      ? thread.latestTurn.requestedAt
                      : thread.session?.status === "starting" &&
                          thread.session.activeTurnId === null
                        ? thread.session.updatedAt
                        : session.updatedAt;
                    return {
                      turnId: session.activeTurnId,
                      state: "running",
                      requestedAt,
                      startedAt: isSameTurn
                        ? (thread.latestTurn.startedAt ?? session.updatedAt)
                        : session.updatedAt,
                      completedAt: null,
                      assistantMessageId: isSameTurn ? thread.latestTurn.assistantMessageId : null,
                    };
                  })()
                : closesActiveTurn
                  ? (() => {
                      const isSameTurn = thread.latestTurn?.turnId === existingActiveTurnId;
                      return {
                        turnId: existingActiveTurnId,
                        state:
                          thread.latestTurn?.state === "error" ||
                          thread.latestTurn?.state === "interrupted"
                            ? thread.latestTurn.state
                            : closedTurnState,
                        requestedAt: isSameTurn
                          ? (thread.latestTurn.requestedAt ?? session.updatedAt)
                          : session.updatedAt,
                        startedAt: isSameTurn
                          ? (thread.latestTurn.startedAt ?? session.updatedAt)
                          : session.updatedAt,
                        completedAt: isSameTurn
                          ? (thread.latestTurn.completedAt ?? session.updatedAt)
                          : session.updatedAt,
                        assistantMessageId: isSameTurn
                          ? thread.latestTurn.assistantMessageId
                          : null,
                      };
                    })()
                  : thread.latestTurn,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.goal-synced":
      return decodeForEvent(ThreadGoalSyncedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            goal: payload.goal,
            updatedAt: event.occurredAt,
          }),
        })),
      );

    case "thread.turn-interrupt-requested":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadTurnInterruptRequestedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const interruptedTurnId =
          payload.turnId ??
          thread.session?.activeTurnId ??
          (thread.latestTurn?.state === "running" ? thread.latestTurn.turnId : null);
        const sessionActiveTurnId = thread.session?.activeTurnId ?? null;
        const interruptMatchesSession =
          payload.turnId === undefined ||
          sessionActiveTurnId === null ||
          sessionActiveTurnId === payload.turnId;
        const shouldCloseSession =
          thread.session !== null &&
          interruptMatchesSession &&
          (thread.session.status === "starting" ||
            thread.session.status === "running" ||
            thread.session.activeTurnId !== null);
        const shouldUpdateLatestTurn =
          interruptedTurnId !== null &&
          (thread.latestTurn === null || thread.latestTurn.turnId === interruptedTurnId);
        const sameLatestTurn =
          thread.latestTurn !== null && thread.latestTurn.turnId === interruptedTurnId;

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            ...(payload.preserveFollowUpQueue !== true && (thread.queuedFollowUps?.length ?? 0) > 0
              ? { followUpQueuePaused: true }
              : {}),
            session: shouldCloseSession
              ? {
                  ...thread.session,
                  status: "interrupted",
                  activeTurnId: null,
                  updatedAt: payload.createdAt,
                }
              : thread.session,
            latestTurn: shouldUpdateLatestTurn
              ? {
                  turnId: interruptedTurnId,
                  state: "interrupted",
                  requestedAt: sameLatestTurn
                    ? (thread.latestTurn?.requestedAt ?? payload.createdAt)
                    : payload.createdAt,
                  startedAt: sameLatestTurn
                    ? (thread.latestTurn?.startedAt ?? payload.createdAt)
                    : payload.createdAt,
                  completedAt: sameLatestTurn
                    ? (thread.latestTurn?.completedAt ?? payload.createdAt)
                    : payload.createdAt,
                  assistantMessageId: sameLatestTurn ? thread.latestTurn?.assistantMessageId : null,
                }
              : thread.latestTurn,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.proposed-plan-upserted":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadProposedPlanUpsertedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const proposedPlans = [
          ...thread.proposedPlans.filter((entry) => entry.id !== payload.proposedPlan.id),
          payload.proposedPlan,
        ]
          .toSorted(
            (left, right) =>
              left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
          )
          .slice(-200);

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            proposedPlans,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.turn-diff-completed":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadTurnDiffCompletedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
        if (!thread) {
          return nextBase;
        }

        const checkpoint = yield* decodeForEvent(
          OrchestrationCheckpointSummary,
          {
            turnId: payload.turnId,
            checkpointTurnCount: payload.checkpointTurnCount,
            checkpointRef: payload.checkpointRef,
            status: payload.status,
            files: payload.files,
            assistantMessageId: payload.assistantMessageId,
            completedAt: payload.completedAt,
          },
          event.type,
          "checkpoint",
        );

        // Do not let a placeholder (status "missing") overwrite a checkpoint
        // that has already been captured with a real git ref (status "ready").
        // ProviderRuntimeIngestion may fire multiple turn.diff.updated events
        // per turn; without this guard later placeholders would clobber the
        // real capture dispatched by CheckpointReactor.
        const existing = thread.checkpoints.find((entry) => entry.turnId === checkpoint.turnId);
        if (existing && existing.status !== "missing" && checkpoint.status === "missing") {
          return nextBase;
        }

        const checkpoints = [
          ...thread.checkpoints.filter((entry) => entry.turnId !== checkpoint.turnId),
          checkpoint,
        ]
          .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
          .slice(-MAX_THREAD_CHECKPOINTS);

        const preservesTurnLifecycle = payload.status === "missing";
        const nextSessionStatus = terminalSessionStatusForCheckpointStatus(payload.status);

        return {
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            checkpoints,
            // `turn.diff.updated` is a change signal, not a provider lifecycle
            // event. Its synthetic `missing` checkpoint records diagnostic
            // metadata only and must never close or manufacture a turn.
            latestTurn: preservesTurnLifecycle
              ? thread.latestTurn
              : {
                  turnId: payload.turnId,
                  state: checkpointStatusToLatestTurnState(payload.status),
                  requestedAt:
                    thread.latestTurn?.turnId === payload.turnId
                      ? thread.latestTurn.requestedAt
                      : payload.completedAt,
                  startedAt:
                    thread.latestTurn?.turnId === payload.turnId
                      ? (thread.latestTurn.startedAt ?? payload.completedAt)
                      : payload.completedAt,
                  completedAt: payload.completedAt,
                  assistantMessageId: payload.assistantMessageId,
                },
            session:
              !preservesTurnLifecycle &&
              thread.session !== null &&
              thread.session.activeTurnId === payload.turnId
                ? {
                    ...thread.session,
                    status: nextSessionStatus,
                    activeTurnId: null,
                    lastError: nextSessionStatus === "ready" ? null : thread.session.lastError,
                    updatedAt: maxIso(thread.session.updatedAt, payload.completedAt),
                  }
                : thread.session,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.reverted":
      return decodeForEvent(ThreadRevertedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }

          const checkpoints = thread.checkpoints
            .filter((entry) => entry.checkpointTurnCount <= payload.turnCount)
            .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
            .slice(-MAX_THREAD_CHECKPOINTS);
          const retainedTurnIds = new Set(checkpoints.map((checkpoint) => checkpoint.turnId));
          const messages = retainThreadMessagesAfterRevert(
            thread.messages,
            retainedTurnIds,
            payload.turnCount,
          ).slice(-MAX_THREAD_MESSAGES);
          const proposedPlans = retainThreadProposedPlansAfterRevert(
            thread.proposedPlans,
            retainedTurnIds,
          ).slice(-200);
          const activities = retainThreadActivitiesAfterRevert(thread.activities, retainedTurnIds);

          const latestCheckpoint = checkpoints.at(-1) ?? null;
          const latestTurn =
            latestCheckpoint === null
              ? null
              : {
                  turnId: latestCheckpoint.turnId,
                  state: checkpointStatusToLatestTurnState(latestCheckpoint.status),
                  requestedAt: latestCheckpoint.completedAt,
                  startedAt: latestCheckpoint.completedAt,
                  completedAt: latestCheckpoint.completedAt,
                  assistantMessageId: latestCheckpoint.assistantMessageId,
                };

          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              checkpoints,
              messages,
              proposedPlans,
              activities,
              latestTurn,
              ...((thread.queuedFollowUps?.length ?? 0) > 0 ? { followUpQueuePaused: true } : {}),
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );

    case "thread.activity-appended":
      return decodeForEvent(
        ThreadActivityAppendedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }

          const ordered = [
            ...thread.activities.filter((entry) => entry.id !== payload.activity.id),
            // Match the SQL projection and renderer: provider-local activity
            // counters are not comparable across sessions or accounts.
            { ...payload.activity, sequence: event.sequence },
          ].toSorted(compareThreadActivities);
          const tail = ordered.slice(-THREAD_DETAIL_ACTIVITY_WINDOW_LIMIT);
          const overflow = ordered.slice(0, -THREAD_DETAIL_ACTIVITY_WINDOW_LIMIT);
          const retained = new Set<string>();
          // Each lane keeps the same creation/id order as the indexed snapshot.
          for (const kind of STEER_RECEIPT_ACTIVITY_KINDS) {
            const isReceipt = (activity: (typeof ordered)[number]) =>
              activity.kind === kind && activity.turnId !== null;
            if (!overflow.some(isReceipt)) continue;
            const receipts = ordered
              .filter(isReceipt)
              .toSorted(
                (left, right) =>
                  left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
              )
              .slice(-STEER_RECEIPT_RETENTION_LIMIT);
            for (const receipt of receipts) retained.add(receipt.id);
          }
          const activities =
            retained.size > 0
              ? [...overflow.filter((activity) => retained.has(activity.id)), ...tail]
              : tail;

          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              activities,
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );

    case "thread.session-stop-requested":
      return decodeForEvent(
        ThreadSessionStopRequestedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread || (thread.queuedFollowUps?.length ?? 0) === 0) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThread(nextBase.threads, payload.threadId, {
              followUpQueuePaused: true,
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );

    case "thread.follow-up-enqueued":
      return decodeForEvent(
        ThreadFollowUpEnqueuedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }
          const queuedFollowUps = [
            ...(thread.queuedFollowUps ?? []).filter((entry) => entry.id !== payload.item.id),
            payload.item,
          ].toSorted(compareQueuedFollowUps);
          const paused =
            payload.pauseQueue === true
              ? true
              : payload.resumeQueue === true
                ? false
                : (thread.followUpQueuePaused ?? false);
          return {
            ...nextBase,
            threads: updateThreadWithFollowUpState(
              nextBase.threads,
              payload.threadId,
              queuedFollowUps,
              paused,
              event.occurredAt,
            ),
          };
        }),
      );

    case "thread.follow-up-updated":
      return decodeForEvent(
        ThreadFollowUpUpdatedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }
          const existing = thread.queuedFollowUps ?? [];
          let queuedFollowUps: ReadonlyArray<OrchestrationQueuedFollowUp>;
          if (payload.prioritize === true) {
            const others = existing
              .filter((entry) => entry.id !== payload.item.id)
              .toSorted(compareQueuedFollowUps);
            queuedFollowUps = [payload.item, ...others].map((entry, index) => ({
              ...entry,
              sortOrder: index,
            }));
          } else {
            queuedFollowUps = [
              ...existing.filter((entry) => entry.id !== payload.item.id),
              payload.item,
            ].toSorted(compareQueuedFollowUps);
          }
          const paused =
            payload.resumeQueue === true ? false : (thread.followUpQueuePaused ?? false);
          return {
            ...nextBase,
            threads: updateThreadWithFollowUpState(
              nextBase.threads,
              payload.threadId,
              queuedFollowUps,
              paused,
              event.occurredAt,
            ),
          };
        }),
      );

    case "thread.follow-up-removed":
      return decodeForEvent(
        ThreadFollowUpRemovedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }
          const queuedFollowUps = (thread.queuedFollowUps ?? []).filter(
            (entry) => entry.id !== payload.itemId,
          );
          const paused =
            queuedFollowUps.length === 0 ? false : (thread.followUpQueuePaused ?? false);
          return {
            ...nextBase,
            threads: updateThreadWithFollowUpState(
              nextBase.threads,
              payload.threadId,
              queuedFollowUps,
              paused,
              event.occurredAt,
            ),
          };
        }),
      );

    case "thread.follow-up-cleared":
      return decodeForEvent(
        ThreadFollowUpClearedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: updateThreadWithFollowUpState(
              nextBase.threads,
              payload.threadId,
              [],
              false,
              event.occurredAt,
            ),
          };
        }),
      );

    case "thread.follow-up-dispatched":
      return decodeForEvent(
        ThreadFollowUpDispatchedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }
          const queuedFollowUps = (thread.queuedFollowUps ?? []).filter(
            (entry) => entry.id !== payload.itemId,
          );
          const paused =
            queuedFollowUps.length === 0 ? false : (thread.followUpQueuePaused ?? false);
          return {
            ...nextBase,
            threads: updateThreadWithFollowUpState(
              nextBase.threads,
              payload.threadId,
              queuedFollowUps,
              paused,
              event.occurredAt,
            ),
          };
        }),
      );

    case "thread.follow-up-blocked":
      return decodeForEvent(
        ThreadFollowUpBlockedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }
          const queuedFollowUps = (thread.queuedFollowUps ?? []).map((entry) =>
            entry.id === payload.itemId
              ? {
                  ...entry,
                  revision: payload.revision,
                  blockedCode: payload.blockedCode,
                  blockedReason: payload.blockedReason,
                  updatedAt: payload.updatedAt,
                }
              : entry,
          );
          return {
            ...nextBase,
            threads: updateThreadWithFollowUpState(
              nextBase.threads,
              payload.threadId,
              queuedFollowUps,
              thread.followUpQueuePaused ?? false,
              event.occurredAt,
            ),
          };
        }),
      );

    case "thread.follow-up-resumed":
      return decodeForEvent(
        ThreadFollowUpResumedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const thread = nextBase.threads.find((entry) => entry.id === payload.threadId);
          if (!thread) {
            return nextBase;
          }
          const queuedFollowUps = (thread.queuedFollowUps ?? []).map((entry) =>
            payload.itemId === undefined || entry.id === payload.itemId
              ? entry.blockedCode !== null || entry.blockedReason !== null
                ? {
                    ...entry,
                    blockedCode: null,
                    blockedReason: null,
                    updatedAt: payload.resumedAt,
                  }
                : entry
              : entry,
          );
          return {
            ...nextBase,
            threads: updateThreadWithFollowUpState(
              nextBase.threads,
              payload.threadId,
              queuedFollowUps,
              false,
              event.occurredAt,
            ),
          };
        }),
      );

    default:
      return Effect.succeed(nextBase);
  }
}
