import * as Schema from "effect/Schema";
import { isDeepStrictEqual } from "node:util";

import type {
  CommandId,
  OrchestrationCommand,
  OrchestrationEvent,
  OrchestrationQueuedFollowUp,
  OrchestrationReadModel,
  OrchestrationThread,
  OrchestrationThreadGroup,
  ProviderInteractionMode,
  ProviderPrioritySessionBinding,
  ThreadGroupDeletionPreview,
  ThreadGroupId,
  ThreadId,
  ThreadProvenance,
} from "@cafecode/contracts";
import {
  DEFAULT_RUNTIME_MODE,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MAX_LIVE_THREAD_GROUPS_PER_OWNER,
  MAX_SERVER_FOLLOW_UPS_PER_THREAD,
  MAX_THREAD_GROUP_DEPTH,
  MessageId,
  defaultThreadOriginClassification,
} from "@cafecode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  formatCodexAsyncQuestionAnswer,
  normalizeCodexAsyncQuestions,
} from "@cafecode/shared/codexAsyncQuestions";

import { OrchestrationCommandInvariantError } from "./Errors.ts";
import {
  listThreadsByProjectId,
  requireProject,
  requireProjectAbsent,
  requireProjectNotDeleted,
  requireThread,
  requireThreadArchived,
  requireThreadAbsent,
  requireThreadNotArchived,
} from "./commandInvariants.ts";
import { projectEvent } from "./projector.ts";
import { resolveThreadForkMessageCutoff } from "./threadForkCutoff.ts";
import {
  activeThreadGroupDepth,
  collectArchiveClosure,
  collectDeletionClosure,
  collectRestoreClosure,
  findThreadGroup,
  liveGroupsOwnedBy,
  normalizedGroupTitle,
  purgableThreadGroup,
  threadGroups,
  threadGroupMoveError,
  type ContainmentClosure,
} from "./threadGroups.ts";
import { SESSION_LIFECYCLE_SUPERSEDED, sessionLifecycleSnapshot } from "./sessionLifecycle.ts";
import {
  derivePendingQuestionRequests,
  validatePendingQuestionResponse,
} from "./pendingQuestions.ts";
import {
  makeMcpQuestionResolutionActivity,
  makeNativeMcpQuestionResolutionItems,
  type McpQuestionResolutionItem,
} from "./mcpQuestionNotice.ts";

const RETIRED_CHAT_WORKFLOW = "This chat uses Full access without a selectable workflow.";
const DEFAULT_AGENT_GROUP_TITLE = "Agents";

function requestsRetiredChatWorkflow(mode: ProviderInteractionMode): boolean {
  return mode === "plan" || mode === "auto";
}

const encodeJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

function withEventBase(
  input: Pick<OrchestrationCommand, "commandId"> & {
    readonly aggregateKind: OrchestrationEvent["aggregateKind"];
    readonly aggregateId: OrchestrationEvent["aggregateId"];
    readonly occurredAt: string;
    readonly metadata?: OrchestrationEvent["metadata"];
  },
): Omit<OrchestrationEvent, "sequence" | "type" | "payload"> {
  return {
    eventId: crypto.randomUUID() as OrchestrationEvent["eventId"],
    aggregateKind: input.aggregateKind,
    aggregateId: input.aggregateId,
    occurredAt: input.occurredAt,
    commandId: input.commandId,
    causationEventId: null,
    correlationId: input.commandId,
    metadata: input.metadata ?? {},
  };
}

type PlannedOrchestrationEvent = Omit<OrchestrationEvent, "sequence">;

/**
 * One delete batch: owner-stream group deletions plus ordinary thread
 * deletions, all tagged with the same exact deletion incarnation. Every
 * `thread.deleted` keeps the existing ThreadDeletionReactor stop request, which
 * is a requested native stop, not proof of cleanup.
 */
function closureDeletionEvents(
  closure: ContainmentClosure,
  deletionId: CommandId,
  occurredAt: string,
): PlannedOrchestrationEvent[] {
  return [
    ...closure.groups.map((group): PlannedOrchestrationEvent => ({
      ...withEventBase({
        aggregateKind: "thread",
        aggregateId: group.ownerThreadId,
        occurredAt,
        commandId: deletionId,
      }),
      type: "thread.group-deleted",
      payload: {
        groupId: group.id,
        ownerThreadId: group.ownerThreadId,
        deletionId,
        deletedAt: occurredAt,
      },
    })),
    ...closure.threads.map((thread): PlannedOrchestrationEvent => ({
      ...withEventBase({
        aggregateKind: "thread",
        aggregateId: thread.id,
        occurredAt,
        commandId: deletionId,
      }),
      type: "thread.deleted",
      payload: { threadId: thread.id, deletionId, deletedAt: occurredAt },
    })),
  ];
}

function closureRestoreEvents(
  closure: ContainmentClosure,
  commandId: CommandId,
  occurredAt: string,
): PlannedOrchestrationEvent[] {
  return [
    ...closure.groups.map((group): PlannedOrchestrationEvent => ({
      ...withEventBase({
        aggregateKind: "thread",
        aggregateId: group.ownerThreadId,
        occurredAt,
        commandId,
      }),
      type: "thread.group-restored",
      payload: { groupId: group.id, ownerThreadId: group.ownerThreadId, updatedAt: occurredAt },
    })),
    ...closure.threads.map((thread): PlannedOrchestrationEvent => ({
      ...withEventBase({
        aggregateKind: "thread",
        aggregateId: thread.id,
        occurredAt,
        commandId,
      }),
      type: "thread.restored",
      payload: { threadId: thread.id, updatedAt: occurredAt },
    })),
  ];
}

function isLiveThread(thread: OrchestrationThread | undefined): thread is OrchestrationThread {
  return thread !== undefined && thread.deletedAt === null;
}

function requireGroupTitleAvailable(input: {
  readonly existingGroups: ReadonlyArray<OrchestrationThreadGroup>;
  readonly candidateTitle: string;
  readonly commandType: OrchestrationCommand["type"];
}): Effect.Effect<void, OrchestrationCommandInvariantError> {
  const title = normalizedGroupTitle(input.candidateTitle);
  if (input.existingGroups.some((other) => normalizedGroupTitle(other.title) === title)) {
    return Effect.fail(
      new OrchestrationCommandInvariantError({
        commandType: input.commandType,
        detail: "This chat already has a group with that title.",
      }),
    );
  }
  return Effect.void;
}

function requireOwnerGroupSlotAvailable(input: {
  readonly existingGroups: ReadonlyArray<OrchestrationThreadGroup>;
  readonly candidateTitle: string;
  readonly commandType: OrchestrationCommand["type"];
}): Effect.Effect<void, OrchestrationCommandInvariantError> {
  if (input.existingGroups.length >= MAX_LIVE_THREAD_GROUPS_PER_OWNER) {
    return Effect.fail(
      new OrchestrationCommandInvariantError({
        commandType: input.commandType,
        detail: `A chat can own at most ${MAX_LIVE_THREAD_GROUPS_PER_OWNER} live groups.`,
      }),
    );
  }
  return requireGroupTitleAvailable(input);
}

function requireRestorableGroups(input: {
  readonly readModel: OrchestrationReadModel;
  readonly commandType: OrchestrationCommand["type"];
  readonly groups: ReadonlyArray<OrchestrationThreadGroup>;
}): Effect.Effect<void, OrchestrationCommandInvariantError> {
  return Effect.gen(function* () {
    const liveByOwner = new Map<ThreadId, OrchestrationThreadGroup[]>();
    for (const group of input.groups) {
      const existingGroups = liveByOwner.get(group.ownerThreadId) ?? [
        ...liveGroupsOwnedBy(input.readModel, group.ownerThreadId),
      ];
      yield* requireOwnerGroupSlotAvailable({
        existingGroups,
        candidateTitle: group.title,
        commandType: input.commandType,
      });
      existingGroups.push(group);
      liveByOwner.set(group.ownerThreadId, existingGroups);
    }
  });
}

/** Recorded label derived from server provenance; absent provenance stays unknown. */
function recordedOriginFields(provenance: ThreadProvenance | undefined, recordedAt: string) {
  if (provenance === undefined) return {};
  return {
    provenance,
    origin: {
      classification: defaultThreadOriginClassification(provenance),
      source: "recorded" as const,
      updatedAt: recordedAt,
    },
  };
}

type DecideOrchestrationCommandResult =
  | PlannedOrchestrationEvent
  | ReadonlyArray<PlannedOrchestrationEvent>;

/** Only management-only commands call this helper. The public client command
 * union has no provenance flag which a provider or ordinary renderer could
 * use to impersonate a completed management action. This is presentation
 * metadata, never a model message or permission/retry authority. */
function mcpQuestionNotice(
  command: Extract<
    OrchestrationCommand,
    {
      readonly type: "thread.async-question.answer" | "thread.mcp-async-questions.resolve";
    }
  >,
  action: "answered" | "skipped" | "cleared",
  items: readonly McpQuestionResolutionItem[],
): Extract<OrchestrationCommand, { readonly type: "thread.activity.append" }> {
  return {
    type: "thread.activity.append",
    commandId: command.commandId,
    threadId: command.threadId,
    createdAt: command.createdAt,
    activity: makeMcpQuestionResolutionActivity({
      noticeMessageId: command.noticeMessageId,
      action,
      items,
      createdAt: command.createdAt,
    }),
  };
}

export function threadHasUnsettledTurnStart(
  thread: OrchestrationReadModel["threads"][number],
): boolean {
  if (thread.session?.status === "starting" || thread.session?.status === "running") {
    return true;
  }
  if (thread.session?.activeTurnId !== null && thread.session?.activeTurnId !== undefined) {
    return true;
  }
  return false;
}

/**
 * Read one committed model for both the sidebar review and the decision.
 * The shell subscription excludes archived chats and can lag the command
 * worker. Only the worker's own closure may decide which events to emit.
 */
export function readThreadGroupDeletion(
  readModel: OrchestrationReadModel,
  groupId: ThreadGroupId,
): { readonly preview: ThreadGroupDeletionPreview; readonly closure: ContainmentClosure } | null {
  const group = findThreadGroup(readModel, groupId);
  if (!group || group.deletedAt !== null) return null;
  const closure = collectDeletionClosure(readModel, [group]);
  let runningCount = 0;
  let archivedCount = 0;
  for (const thread of closure.threads) {
    // Even malformed cyclic containment must never delete the parent.
    if (thread.id === group.ownerThreadId) return null;
    if (thread.archivedAt !== null) archivedCount += 1;
    // Use the same conservative turn evidence as archive. This count cannot
    // establish whether a provider has stopped independent native work.
    if (threadHasUnsettledTurnStart(thread) || thread.latestTurn?.state === "running") {
      runningCount += 1;
    }
  }
  return {
    closure,
    preview: {
      groupId,
      ownerThreadId: group.ownerThreadId,
      title: group.title,
      threadIds: closure.threads.map((member) => member.id),
      groupIds: closure.groups.map((member) => member.id),
      runningCount,
      archivedCount,
    },
  };
}

function activeTurnIdForSteer(
  thread: OrchestrationReadModel["threads"][number],
): NonNullable<OrchestrationReadModel["threads"][number]["latestTurn"]>["turnId"] | null {
  if (thread.session?.activeTurnId !== null && thread.session?.activeTurnId !== undefined) {
    return thread.session.activeTurnId;
  }
  // A running projection row is not enough proof that a provider turn is still
  // steerable. After a restart or stop-all, durable runtime state can be
  // stopped while a stale `projection_turns.state = running` row remains. In
  // that case upstream Codex CLI/TUI would start/resume fresh local app-server
  // state instead of steering a dead turn, so only use the latest-turn fallback
  // while the session itself still claims an active running provider boundary.
  if (thread.session?.status === "running" && thread.latestTurn?.state === "running") {
    return thread.latestTurn.turnId;
  }
  return null;
}

const decideCommandSequence = Effect.fn("decideCommandSequence")(function* ({
  commands,
  readModel,
}: {
  readonly commands: ReadonlyArray<OrchestrationCommand>;
  readonly readModel: OrchestrationReadModel;
}): Effect.fn.Return<ReadonlyArray<PlannedOrchestrationEvent>, OrchestrationCommandInvariantError> {
  let nextReadModel = readModel;
  let nextSequence = readModel.snapshotSequence;
  const plannedEvents: PlannedOrchestrationEvent[] = [];

  for (const nextCommand of commands) {
    const decided = yield* decideOrchestrationCommand({
      command: nextCommand,
      readModel: nextReadModel,
    });
    const nextEvents = Array.isArray(decided) ? decided : [decided];
    for (const nextEvent of nextEvents) {
      plannedEvents.push(nextEvent);
      nextSequence += 1;
      nextReadModel = yield* projectEvent(nextReadModel, {
        ...nextEvent,
        sequence: nextSequence,
      }).pipe(Effect.orDie);
    }
  }

  return plannedEvents;
});

type FollowUpQueueCommand = Extract<
  OrchestrationCommand,
  {
    type:
      | "thread.follow-up.enqueue"
      | "thread.follow-up.update"
      | "thread.follow-up.remove"
      | "thread.follow-up.clear"
      | "thread.follow-up.resume"
      | "thread.follow-up.block"
      | "thread.follow-up.dispatch"
      | "thread.follow-up.send-now";
  }
>;

function resolveFollowUpPrioritySessionBinding(input: {
  readonly commandType: string;
  readonly targetThread: OrchestrationThread;
  readonly activeTurnId: ReturnType<typeof activeTurnIdForSteer>;
  readonly deliveryPriority: OrchestrationQueuedFollowUp["deliveryPriority"];
  readonly expectedPrioritySession?: ProviderPrioritySessionBinding | undefined;
}): Effect.Effect<ProviderPrioritySessionBinding | undefined, OrchestrationCommandInvariantError> {
  return Effect.gen(function* () {
    if (input.deliveryPriority === undefined) {
      return undefined;
    }
    const prioritySession = input.targetThread.session;
    const activeTurnId = input.activeTurnId;
    if (
      !prioritySession ||
      prioritySession.status !== "running" ||
      prioritySession.providerInstanceId === undefined ||
      activeTurnId === null
    ) {
      return yield* new OrchestrationCommandInvariantError({
        commandType: input.commandType,
        detail: "Explicit message priority can only target an active running provider turn.",
      });
    }
    if (input.expectedPrioritySession !== undefined) {
      if (
        prioritySession.providerInstanceId !== input.expectedPrioritySession.providerInstanceId ||
        activeTurnId !== input.expectedPrioritySession.activeTurnId ||
        (prioritySession.subagentRuntimeId ?? null) !==
          input.expectedPrioritySession.subagentRuntimeId
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: input.commandType,
          detail: "The active provider session changed before this prioritized steer was admitted.",
        });
      }
      return input.expectedPrioritySession;
    }
    return {
      providerInstanceId: prioritySession.providerInstanceId,
      activeTurnId,
      subagentRuntimeId: prioritySession.subagentRuntimeId ?? null,
    };
  });
}

function buildQueuedFollowUpTurnEvents(input: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly item: OrchestrationQueuedFollowUp;
  readonly createdAt: string;
  readonly mode: "start" | "steer";
  readonly expectedTurnId?: NonNullable<ReturnType<typeof activeTurnIdForSteer>> | undefined;
  readonly expectedPrioritySession?: ProviderPrioritySessionBinding | undefined;
}): ReadonlyArray<Omit<OrchestrationEvent, "sequence">> {
  const messageId = MessageId.make(input.item.id);
  const dispatchedEvent: Omit<OrchestrationEvent, "sequence"> = {
    ...withEventBase({
      aggregateKind: "thread",
      aggregateId: input.threadId,
      occurredAt: input.createdAt,
      commandId: input.commandId,
    }),
    type: "thread.follow-up-dispatched",
    payload: {
      threadId: input.threadId,
      itemId: input.item.id,
      revision: input.item.revision,
      messageId,
      dispatchedAt: input.createdAt,
    },
  };
  const userMessageEvent: Omit<OrchestrationEvent, "sequence"> = {
    ...withEventBase({
      aggregateKind: "thread",
      aggregateId: input.threadId,
      occurredAt: input.createdAt,
      commandId: input.commandId,
    }),
    causationEventId: dispatchedEvent.eventId,
    type: "thread.message-sent",
    payload: {
      threadId: input.threadId,
      messageId,
      role: "user",
      text: input.item.promptText,
      attachments: [...input.item.attachments],
      turnId: null,
      streaming: false,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    },
  };
  if (input.mode === "steer") {
    const steerEvent: Omit<OrchestrationEvent, "sequence"> = {
      ...withEventBase({
        aggregateKind: "thread",
        aggregateId: input.threadId,
        occurredAt: input.createdAt,
        commandId: input.commandId,
      }),
      causationEventId: userMessageEvent.eventId,
      type: "thread.turn-steer-requested",
      payload: {
        threadId: input.threadId,
        ...(input.item.axiomCommand !== undefined ? { axiomCommand: input.item.axiomCommand } : {}),
        ...(input.item.axiomWebEnabled !== undefined
          ? { axiomWebEnabled: input.item.axiomWebEnabled }
          : {}),
        ...(input.item.axiomMcpRevision !== undefined
          ? { axiomMcpRevision: input.item.axiomMcpRevision }
          : {}),
        ...(input.item.deliveryPriority !== undefined
          ? { deliveryPriority: input.item.deliveryPriority }
          : {}),
        ...(input.item.deliveryPriority !== undefined && input.expectedPrioritySession !== undefined
          ? { expectedPrioritySession: input.expectedPrioritySession }
          : {}),
        messageId,
        expectedTurnId: input.expectedTurnId ?? null,
        createdAt: input.createdAt,
      },
    };
    return [dispatchedEvent, userMessageEvent, steerEvent];
  }

  const startEvent: Omit<OrchestrationEvent, "sequence"> = {
    ...withEventBase({
      aggregateKind: "thread",
      aggregateId: input.threadId,
      occurredAt: input.createdAt,
      commandId: input.commandId,
    }),
    causationEventId: userMessageEvent.eventId,
    type: "thread.turn-start-requested",
    payload: {
      threadId: input.threadId,
      ...(input.item.axiomCommand !== undefined ? { axiomCommand: input.item.axiomCommand } : {}),
      ...(input.item.axiomWebEnabled !== undefined
        ? { axiomWebEnabled: input.item.axiomWebEnabled }
        : {}),
      ...(input.item.axiomMcpRevision !== undefined
        ? { axiomMcpRevision: input.item.axiomMcpRevision }
        : {}),
      ...(input.item.deliveryPriority !== undefined
        ? { deliveryPriority: input.item.deliveryPriority }
        : {}),
      messageId,
      modelSelection: input.item.modelSelection,
      runtimeMode: input.item.runtimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      queuedFollowUp: {
        itemId: input.item.id,
        revision: input.item.revision,
      },
      createdAt: input.createdAt,
    },
  };
  return [dispatchedEvent, userMessageEvent, startEvent];
}

const decideFollowUpQueueCommand = Effect.fn("decideFollowUpQueueCommand")(function* ({
  command,
  readModel,
  followUpQueueDispatchVerified,
}: {
  readonly command: FollowUpQueueCommand;
  readonly readModel: OrchestrationReadModel;
  readonly followUpQueueDispatchVerified: boolean;
}): Effect.fn.Return<DecideOrchestrationCommandResult, OrchestrationCommandInvariantError> {
  switch (command.type) {
    case "thread.follow-up.enqueue": {
      const targetThread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (targetThread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' is deleted and cannot queue follow-ups.`,
        });
      }
      if (requestsRetiredChatWorkflow(command.interactionMode)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: RETIRED_CHAT_WORKFLOW,
        });
      }
      if (command.pauseQueue === true && command.resumeQueue === true) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Cannot pause and resume the follow-up queue in the same enqueue command.",
        });
      }
      if (command.promptText.trim().length === 0 && command.attachments.length === 0) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Queued follow-up must include text or at least one attachment.",
        });
      }
      const existingItems = targetThread.queuedFollowUps ?? [];
      if (
        existingItems.some((item) => item.id === command.itemId) ||
        targetThread.messages.some((message) => String(message.id) === String(command.itemId))
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Queued follow-up '${command.itemId}' already exists.`,
        });
      }
      if (existingItems.length >= MAX_SERVER_FOLLOW_UPS_PER_THREAD) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Follow-up queue limit (${MAX_SERVER_FOLLOW_UPS_PER_THREAD}) reached.`,
        });
      }
      const nextSortOrder =
        existingItems.reduce((max, item) => Math.max(max, item.sortOrder), -1) + 1;
      const item: OrchestrationQueuedFollowUp = {
        id: command.itemId,
        sortOrder: nextSortOrder,
        revision: 1,
        promptText: command.promptText,
        attachments: command.attachments,
        modelSelection: command.modelSelection,
        ...(command.deliveryPriority !== undefined
          ? { deliveryPriority: command.deliveryPriority }
          : {}),
        ...(command.axiomWebEnabled !== undefined
          ? { axiomWebEnabled: command.axiomWebEnabled }
          : {}),
        ...(command.axiomCommand !== undefined ? { axiomCommand: command.axiomCommand } : {}),
        ...(command.axiomMcpRevision !== undefined
          ? { axiomMcpRevision: command.axiomMcpRevision }
          : {}),
        runtimeMode: command.runtimeMode,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        queuedAt: command.createdAt,
        updatedAt: command.createdAt,
        blockedCode: command.blockedCode ?? null,
        blockedReason: command.blockedReason ?? null,
      };
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.follow-up-enqueued",
        payload: {
          threadId: command.threadId,
          item,
          ...(command.pauseQueue !== undefined ? { pauseQueue: command.pauseQueue } : {}),
          ...(command.resumeQueue !== undefined ? { resumeQueue: command.resumeQueue } : {}),
        },
      };
    }

    case "thread.follow-up.update": {
      const targetThread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (targetThread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' is deleted and cannot update follow-ups.`,
        });
      }
      if (requestsRetiredChatWorkflow(command.interactionMode)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: RETIRED_CHAT_WORKFLOW,
        });
      }
      if (command.promptText.trim().length === 0 && command.attachments.length === 0) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Queued follow-up must include text or at least one attachment.",
        });
      }
      const existing = (targetThread.queuedFollowUps ?? []).find(
        (item) => item.id === command.itemId,
      );
      if (!existing) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Queued follow-up item was not found.",
        });
      }
      if (existing.revision !== command.expectedRevision) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Queued follow-up item was modified concurrently.",
        });
      }
      const updatedItem: OrchestrationQueuedFollowUp = {
        id: existing.id,
        sortOrder: existing.sortOrder,
        revision: existing.revision + 1,
        promptText: command.promptText,
        attachments: command.attachments,
        modelSelection: command.modelSelection,
        ...(command.deliveryPriority !== undefined
          ? { deliveryPriority: command.deliveryPriority }
          : {}),
        ...(command.axiomWebEnabled !== undefined
          ? { axiomWebEnabled: command.axiomWebEnabled }
          : {}),
        ...(command.axiomCommand !== undefined ? { axiomCommand: command.axiomCommand } : {}),
        ...(command.axiomMcpRevision !== undefined
          ? { axiomMcpRevision: command.axiomMcpRevision }
          : {}),
        runtimeMode: command.runtimeMode,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        queuedAt: existing.queuedAt,
        updatedAt: command.updatedAt,
        blockedCode: null,
        blockedReason: null,
      };
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.updatedAt,
          commandId: command.commandId,
        }),
        type: "thread.follow-up-updated",
        payload: {
          threadId: command.threadId,
          item: updatedItem,
        },
      };
    }

    case "thread.follow-up.remove": {
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (targetThread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' is deleted and cannot modify follow-ups.`,
        });
      }
      if (!(targetThread.queuedFollowUps ?? []).some((item) => item.id === command.itemId)) {
        return [];
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.removedAt,
          commandId: command.commandId,
        }),
        type: "thread.follow-up-removed",
        payload: {
          threadId: command.threadId,
          itemId: command.itemId,
          removedAt: command.removedAt,
        },
      };
    }

    case "thread.follow-up.clear": {
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (targetThread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' is deleted and cannot clear follow-ups.`,
        });
      }
      if ((targetThread.queuedFollowUps ?? []).length === 0) {
        return [];
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.clearedAt,
          commandId: command.commandId,
        }),
        type: "thread.follow-up-cleared",
        payload: {
          threadId: command.threadId,
          clearedAt: command.clearedAt,
        },
      };
    }

    case "thread.follow-up.resume": {
      const targetThread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (targetThread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' is deleted and cannot resume follow-ups.`,
        });
      }
      const items = targetThread.queuedFollowUps ?? [];
      if (command.itemId !== undefined) {
        const targetItem = items.find((item) => item.id === command.itemId);
        if (!targetItem) {
          return [];
        }
        if (
          targetThread.followUpQueuePaused !== true &&
          targetItem.blockedCode === null &&
          targetItem.blockedReason === null
        ) {
          return [];
        }
      } else if (
        targetThread.followUpQueuePaused !== true &&
        items.every((item) => item.blockedCode === null && item.blockedReason === null)
      ) {
        return [];
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.resumedAt,
          commandId: command.commandId,
        }),
        type: "thread.follow-up-resumed",
        payload: {
          threadId: command.threadId,
          ...(command.itemId !== undefined ? { itemId: command.itemId } : {}),
          resumedAt: command.resumedAt,
        },
      };
    }

    case "thread.follow-up.block": {
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (targetThread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' is deleted and cannot block follow-ups.`,
        });
      }
      const existing = (targetThread.queuedFollowUps ?? []).find(
        (item) => item.id === command.itemId,
      );
      if (!existing) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Queued follow-up item was not found.",
        });
      }
      if (existing.revision !== command.expectedRevision) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Queued follow-up item was modified concurrently.",
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.updatedAt,
          commandId: command.commandId,
        }),
        type: "thread.follow-up-blocked",
        payload: {
          threadId: command.threadId,
          itemId: existing.id,
          revision: existing.revision + 1,
          blockedCode: command.blockedCode,
          blockedReason: command.blockedReason,
          updatedAt: command.updatedAt,
        },
      };
    }

    case "thread.follow-up.dispatch": {
      if (!followUpQueueDispatchVerified || !command.commandId.startsWith("server:")) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Queued follow-up dispatch requires writer-locked server verification.",
        });
      }
      const targetThread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (targetThread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' is deleted and cannot dispatch follow-ups.`,
        });
      }
      if (targetThread.followUpQueuePaused === true) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Follow-up queue is paused.",
        });
      }
      if (threadHasUnsettledTurnStart(targetThread)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Queued follow-up is waiting for an idle chat.",
        });
      }
      const head = targetThread.queuedFollowUps?.[0];
      if (!head || head.id !== command.itemId || head.revision !== command.expectedRevision) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Queued follow-up head item no longer matches.",
        });
      }
      if (head.blockedCode !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Queued follow-up head item is blocked.",
        });
      }
      return buildQueuedFollowUpTurnEvents({
        commandId: command.commandId,
        threadId: command.threadId,
        item: head,
        createdAt: command.createdAt,
        mode: "start",
      });
    }

    case "thread.follow-up.send-now": {
      const targetThread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (targetThread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' is deleted and cannot send follow-ups.`,
        });
      }
      const item = (targetThread.queuedFollowUps ?? []).find(
        (entry) => entry.id === command.itemId,
      );
      if (!item) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Queued follow-up item was not found.",
        });
      }
      if (command.expectedRevision !== undefined && item.revision !== command.expectedRevision) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Queued follow-up item was modified concurrently.",
        });
      }
      const activeTurnId = activeTurnIdForSteer(targetThread);
      const hasRunningSession =
        targetThread.session?.status === "running" || targetThread.session?.status === "starting";
      const unsettled = threadHasUnsettledTurnStart(targetThread);
      const boundProviderInstanceId =
        targetThread.session?.providerInstanceId ?? targetThread.session?.providerName;
      const requestsProviderInstanceSwitch =
        boundProviderInstanceId !== undefined &&
        item.modelSelection.instanceId !== boundProviderInstanceId;

      if (command.mode === "interrupt-and-send") {
        if (hasRunningSession || activeTurnId !== null || unsettled) {
          const prioritizedItem: OrchestrationQueuedFollowUp = {
            ...item,
            sortOrder: 0,
            revision: item.revision + 1,
            updatedAt: command.createdAt,
            blockedCode: null,
            blockedReason: null,
          };
          const updatedEvent: Omit<OrchestrationEvent, "sequence"> = {
            ...withEventBase({
              aggregateKind: "thread",
              aggregateId: command.threadId,
              occurredAt: command.createdAt,
              commandId: command.commandId,
            }),
            type: "thread.follow-up-updated",
            payload: {
              threadId: command.threadId,
              item: prioritizedItem,
              prioritize: true,
              resumeQueue: true,
            },
          };
          const interruptEvent: Omit<OrchestrationEvent, "sequence"> = {
            ...withEventBase({
              aggregateKind: "thread",
              aggregateId: command.threadId,
              occurredAt: command.createdAt,
              commandId: command.commandId,
            }),
            causationEventId: updatedEvent.eventId,
            type: "thread.turn-interrupt-requested",
            payload: {
              threadId: command.threadId,
              ...(activeTurnId !== null ? { turnId: activeTurnId } : {}),
              preserveFollowUpQueue: true,
              createdAt: command.createdAt,
            },
          };
          return [updatedEvent, interruptEvent];
        }
        return buildQueuedFollowUpTurnEvents({
          commandId: command.commandId,
          threadId: command.threadId,
          item,
          createdAt: command.createdAt,
          mode: "start",
        });
      }

      // A native steer cannot apply a new Muse model or effort. Preserve
      // the original queue row and its settings for a later ordinary turn.
      if (
        activeTurnId !== null &&
        targetThread.session?.providerName === "muse" &&
        !isDeepStrictEqual(targetThread.modelSelection, item.modelSelection)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail:
            "A Muse Code follow-up with different model settings must wait for the next turn.",
        });
      }
      if (command.mode === "steer") {
        if (
          activeTurnId === null ||
          requestsProviderInstanceSwitch ||
          item.axiomCommand !== undefined
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "No steerable active turn is currently running.",
          });
        }
        const expectedPrioritySession = yield* resolveFollowUpPrioritySessionBinding({
          commandType: command.type,
          targetThread,
          activeTurnId,
          deliveryPriority: item.deliveryPriority,
          expectedPrioritySession: command.expectedPrioritySession,
        });
        return buildQueuedFollowUpTurnEvents({
          commandId: command.commandId,
          threadId: command.threadId,
          item,
          createdAt: command.createdAt,
          mode: "steer",
          expectedTurnId: activeTurnId,
          expectedPrioritySession,
        });
      }

      // mode === "auto"
      if (unsettled) {
        if (
          activeTurnId !== null &&
          !requestsProviderInstanceSwitch &&
          item.axiomCommand === undefined
        ) {
          const expectedPrioritySession = yield* resolveFollowUpPrioritySessionBinding({
            commandType: command.type,
            targetThread,
            activeTurnId,
            deliveryPriority: item.deliveryPriority,
            expectedPrioritySession: command.expectedPrioritySession,
          });
          return buildQueuedFollowUpTurnEvents({
            commandId: command.commandId,
            threadId: command.threadId,
            item,
            createdAt: command.createdAt,
            mode: "steer",
            expectedTurnId: activeTurnId,
            expectedPrioritySession,
          });
        }
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Queued follow-up cannot start while a turn is active or starting.",
        });
      }

      return buildQueuedFollowUpTurnEvents({
        commandId: command.commandId,
        threadId: command.threadId,
        item,
        createdAt: command.createdAt,
        mode: "start",
      });
    }
  }
});

export const decideOrchestrationCommand = Effect.fn("decideOrchestrationCommand")(function* ({
  command,
  readModel,
  runtimeRecoveryBarrierVerified = false,
  codexRootReplacementVerified = false,
  codexFailedRootVerified = false,
  codexFailedRootGenerationTransferVerified = false,
  codexRecoveryAcceptedVerified = false,
  scheduledFollowUpVerified = false,
  followUpQueueDispatchVerified = false,
}: {
  readonly command: OrchestrationCommand;
  readonly readModel: OrchestrationReadModel;
  /** Only the engine's durable loss-marker/control-barrier read may set this. */
  readonly runtimeRecoveryBarrierVerified?: boolean;
  /** Only the engine's serialized durable steer/control-barrier read may set this. */
  readonly codexRootReplacementVerified?: boolean;
  /** Exact internal intent/attempt/ACK and control barrier, checked by the engine. */
  readonly codexFailedRootVerified?: boolean;
  readonly codexFailedRootGenerationTransferVerified?: boolean;
  readonly codexRecoveryAcceptedVerified?: boolean;
  /** Only an exact occurrence claimed in the event commit transaction may set this. */
  readonly scheduledFollowUpVerified?: boolean;
  /** Only the engine's writer-locked queue dispatch admission may set this. */
  readonly followUpQueueDispatchVerified?: boolean;
}): Effect.fn.Return<DecideOrchestrationCommandResult, OrchestrationCommandInvariantError> {
  switch (command.type) {
    case "project.create": {
      yield* requireProjectAbsent({
        readModel,
        command,
        projectId: command.projectId,
      });

      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "project.created",
        payload: {
          projectId: command.projectId,
          title: command.title,
          workspaceRoot: command.workspaceRoot,
          additionalWorkspaceRoots: command.additionalWorkspaceRoots ?? [],
          defaultModelSelection: command.defaultModelSelection ?? null,
          scripts: [],
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "project.meta.update": {
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "project.meta-updated",
        payload: {
          projectId: command.projectId,
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(command.workspaceRoot !== undefined ? { workspaceRoot: command.workspaceRoot } : {}),
          ...(command.additionalWorkspaceRoots !== undefined
            ? { additionalWorkspaceRoots: command.additionalWorkspaceRoots }
            : {}),
          ...(command.defaultModelSelection !== undefined
            ? { defaultModelSelection: command.defaultModelSelection }
            : {}),
          ...(command.scripts !== undefined ? { scripts: command.scripts } : {}),
          updatedAt: occurredAt,
        },
      };
    }

    case "project.delete": {
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const projectThreads = listThreadsByProjectId(readModel, command.projectId).filter(
        (thread) => thread.deletedAt === null,
      );
      // Deleting an owner already cascades through its groups; do not issue a
      // second, differently tagged delete for a member it covers.
      const cascaded = new Set<string>();
      for (const thread of projectThreads) {
        for (const member of collectDeletionClosure(
          readModel,
          liveGroupsOwnedBy(readModel, thread.id),
        ).threads) {
          cascaded.add(member.id);
        }
      }
      const activeThreads = projectThreads.filter((thread) => !cascaded.has(thread.id));
      if (activeThreads.length > 0 && command.force !== true) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project '${command.projectId}' is not empty and cannot be deleted without force=true.`,
        });
      }
      if (activeThreads.length > 0) {
        return yield* decideCommandSequence({
          readModel,
          commands: [
            ...activeThreads.map(
              (thread): Extract<OrchestrationCommand, { type: "thread.delete" }> => ({
                type: "thread.delete",
                commandId: command.commandId,
                threadId: thread.id,
              }),
            ),
            {
              type: "project.delete",
              commandId: command.commandId,
              projectId: command.projectId,
            },
          ],
        });
      }

      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "project.deleted" as const,
        payload: {
          projectId: command.projectId,
          deletedAt: occurredAt,
        },
      };
    }

    case "thread.create": {
      if (command.projectId !== null) {
        yield* requireProject({ readModel, command, projectId: command.projectId });
      } else if (command.branch !== null || command.worktreePath !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Standalone chats cannot select a branch or worktree.",
        });
      }
      yield* requireThreadAbsent({
        readModel,
        command,
        threadId: command.threadId,
      });
      let groupId = command.groupId;
      if (command.defaultGroupId !== undefined) {
        // Only a server-issued launch request opts into automatic membership.
        // The group belongs to the launching chat itself, even if that chat
        // is a member of another group. Never infer an owner from the UI.
        const { defaultGroupId, ...member } = command;
        const launch = command.provenance;
        if (
          groupId !== undefined ||
          launch?.creationPath !== "mcp-launch" ||
          !launch.originThreadId
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Automatic grouping requires a Cafe launch chat and no explicit group.",
          });
        }
        const ownerThreadId = launch.originThreadId;
        const existing = liveGroupsOwnedBy(readModel, ownerThreadId).find(
          (group) =>
            normalizedGroupTitle(group.title) === normalizedGroupTitle(DEFAULT_AGENT_GROUP_TITLE),
        );
        if (!existing) {
          // Decide both events in the same serialized command and commit them
          // under one receipt. A racing sibling sees the winner's group. The
          // member has an explicit ID, so it cannot re-enter this branch.
          return yield* decideCommandSequence({
            readModel,
            commands: [
              {
                type: "thread.group.create",
                commandId: command.commandId,
                groupId: defaultGroupId,
                ownerThreadId,
                title: DEFAULT_AGENT_GROUP_TITLE,
                provenance: {
                  creationPath: "mcp-launch",
                  attribution: "launch-claim",
                  launchThreadId: ownerThreadId,
                  recordedAt: launch.recordedAt,
                },
                createdAt: command.createdAt,
              },
              { ...member, groupId: defaultGroupId },
            ],
          });
        }
        groupId = existing.id;
      }
      if (groupId !== undefined) {
        // The engine serializes commands, so a create decided after a group
        // delete is refused here and one decided before is in that delete's
        // closure. Neither path can leave an orphaned member.
        const group = findThreadGroup(readModel, groupId);
        const depth = group ? activeThreadGroupDepth(readModel, group) : null;
        if (depth === null || depth > MAX_THREAD_GROUP_DEPTH) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `Thread group '${groupId}' is not available. Check its parent chats and nesting depth.`,
          });
        }
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.created",
        payload: {
          threadId: command.threadId,
          projectId: command.projectId,
          title: command.title,
          modelSelection: command.modelSelection,
          ...(command.subagentLimits !== undefined
            ? { subagentLimits: command.subagentLimits }
            : {}),
          ...(command.codexContextWindowOverride !== undefined
            ? { codexContextWindowOverride: command.codexContextWindowOverride }
            : {}),
          ...(command.codexPostTurnPercent !== undefined
            ? { codexPostTurnPercent: command.codexPostTurnPercent }
            : {}),
          runtimeMode: DEFAULT_RUNTIME_MODE,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          branch: command.branch,
          worktreePath: command.worktreePath,
          ...(groupId !== undefined ? { groupId } : {}),
          ...(command.description !== undefined ? { description: command.description } : {}),
          ...recordedOriginFields(command.provenance, command.createdAt),
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.duplicate": {
      const sourceThread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.sourceThreadId,
      });
      if (sourceThread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.sourceThreadId}' is in the Recycle Bin and cannot be duplicated.`,
        });
      }
      yield* requireProjectNotDeleted({
        readModel,
        command,
        projectId: sourceThread.projectId,
      });
      yield* requireThreadAbsent({
        readModel,
        command,
        threadId: command.targetThreadId,
      });

      const createdEventBase = withEventBase({
        aggregateKind: "thread",
        aggregateId: command.targetThreadId,
        occurredAt: command.createdAt,
        commandId: command.commandId,
      });
      return [
        {
          ...createdEventBase,
          type: "thread.created" as const,
          payload: {
            threadId: command.targetThreadId,
            projectId: sourceThread.projectId,
            title: command.title,
            modelSelection: sourceThread.modelSelection,
            ...(sourceThread.subagentLimits !== undefined
              ? { subagentLimits: sourceThread.subagentLimits }
              : {}),
            ...(sourceThread.codexContextWindowOverride !== undefined
              ? { codexContextWindowOverride: sourceThread.codexContextWindowOverride }
              : {}),
            ...(sourceThread.codexPostTurnPercent !== undefined
              ? { codexPostTurnPercent: sourceThread.codexPostTurnPercent }
              : {}),
            runtimeMode: DEFAULT_RUNTIME_MODE,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: sourceThread.branch,
            worktreePath: sourceThread.worktreePath,
            // A copy is top level and owns no groups: membership is never
            // copied, so the source group cannot gain a duplicate row.
            ...(sourceThread.description ? { description: sourceThread.description } : {}),
            ...recordedOriginFields(
              {
                creationPath: "duplicate",
                originThreadId: command.sourceThreadId,
                recordedAt: command.createdAt,
              },
              command.createdAt,
            ),
            createdAt: command.createdAt,
            updatedAt: command.createdAt,
          },
        },
        {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.targetThreadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "thread.duplicated" as const,
          payload: {
            sourceThreadId: command.sourceThreadId,
            targetThreadId: command.targetThreadId,
            duplicatedAt: command.createdAt,
          },
        },
      ];
    }

    case "thread.fork":
      return yield* new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail:
          "Provider-native thread forks must be prepared by the authenticated server transport.",
      });

    case "thread.fork.commit": {
      const sourceThread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.sourceThreadId,
      });
      if (sourceThread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.sourceThreadId}' is in the Recycle Bin and cannot be forked.`,
        });
      }
      yield* requireProjectNotDeleted({
        readModel,
        command,
        projectId: sourceThread.projectId,
      });
      if (command.messageCutoff) {
        const boundary = yield* Effect.try({
          try: () =>
            resolveThreadForkMessageCutoff(sourceThread, command.messageCutoff!.sourceMessageId),
          catch: () =>
            new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "The selected fork message is no longer available.",
            }),
        });
        if (
          encodeJsonString(boundary) !== encodeJsonString(command.messageCutoff) ||
          !command.retainedMessageIds ||
          !command.retainedMessageIds.includes(command.messageCutoff.sourceMessageId) ||
          new Set(command.retainedMessageIds).size !== command.retainedMessageIds.length ||
          command.retainedMessageIds.some(
            (id) => !sourceThread.messages.some((message) => message.id === id),
          ) ||
          sourceThread.session?.providerName !== "claudeAgent" ||
          sourceThread.session.providerInstanceId !== command.session.providerInstanceId ||
          sourceThread.modelSelection.instanceId !== command.session.providerInstanceId
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "The selected fork account or message boundary changed.",
          });
        }
      }
      if (
        sourceThread.latestTurn?.state === "running" ||
        sourceThread.session?.status === "starting" ||
        sourceThread.session?.status === "running"
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.sourceThreadId}' must be idle before it can be forked.`,
        });
      }
      yield* requireThreadAbsent({
        readModel,
        command,
        threadId: command.targetThreadId,
      });
      if (
        command.session.threadId !== command.targetThreadId ||
        command.session.status !== "stopped" ||
        command.session.activeTurnId !== null
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Fork commits require a stopped target provider session binding.",
        });
      }

      return [
        {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.targetThreadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "thread.created" as const,
          payload: {
            threadId: command.targetThreadId,
            projectId: sourceThread.projectId,
            title: command.title,
            modelSelection: sourceThread.modelSelection,
            runtimeMode: DEFAULT_RUNTIME_MODE,
            ...(sourceThread.subagentLimits !== undefined
              ? { subagentLimits: sourceThread.subagentLimits }
              : {}),
            ...(sourceThread.codexContextWindowOverride !== undefined
              ? { codexContextWindowOverride: sourceThread.codexContextWindowOverride }
              : {}),
            ...(sourceThread.codexPostTurnPercent !== undefined
              ? { codexPostTurnPercent: sourceThread.codexPostTurnPercent }
              : {}),
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: sourceThread.branch,
            worktreePath: sourceThread.worktreePath,
            ...(sourceThread.description ? { description: sourceThread.description } : {}),
            ...recordedOriginFields(
              {
                creationPath: "fork",
                originThreadId: command.sourceThreadId,
                recordedAt: command.createdAt,
              },
              command.createdAt,
            ),
            createdAt: command.createdAt,
            updatedAt: command.createdAt,
          },
        },
        {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.targetThreadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "thread.forked" as const,
          payload: {
            sourceThreadId: command.sourceThreadId,
            ...(command.messageCutoff ? { messageCutoff: command.messageCutoff } : {}),
            ...(command.retainedMessageIds
              ? { retainedMessageIds: command.retainedMessageIds }
              : {}),
            targetThreadId: command.targetThreadId,
            forkedAt: command.createdAt,
          },
        },
        {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.targetThreadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "thread.session-set" as const,
          payload: {
            threadId: command.targetThreadId,
            session: command.session,
          },
        },
      ];
    }

    case "thread.delete": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (thread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' is already in the Recycle Bin.`,
        });
      }
      const occurredAt = yield* nowIso;
      const deleted: PlannedOrchestrationEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.deleted",
        payload: {
          threadId: command.threadId,
          deletionId: command.commandId,
          deletedAt: occurredAt,
        },
      };
      // Owned groups and their members join the same batch, so no member can
      // remain beneath a parent that is in the Recycle Bin.
      const cascade = collectDeletionClosure(
        readModel,
        liveGroupsOwnedBy(readModel, command.threadId),
      );
      if (cascade.groups.length === 0) return deleted;
      return [deleted, ...closureDeletionEvents(cascade, command.commandId, occurredAt)];
    }

    case "thread.restore": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (thread.deletedAt === null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread '${command.threadId}' is not in the Recycle Bin.`,
        });
      }
      const occurredAt = yield* nowIso;
      let groupShellToRestore: OrchestrationThreadGroup | undefined;
      let detachFromGroup = false;
      if (thread.groupId) {
        const group = findThreadGroup(readModel, thread.groupId);
        const owner = group
          ? readModel.threads.find((entry) => entry.id === group.ownerThreadId)
          : undefined;
        if (!group || !isLiveThread(owner)) {
          // The parent is gone or in the Recycle Bin: return top level rather
          // than beneath an invisible owner.
          detachFromGroup = true;
        } else if (group.deletedAt !== null) {
          groupShellToRestore = group;
        }
      }
      // Restoring a thread also restores its own subtree, but only rows that
      // still carry this thread's exact deletion incarnation.
      const deletionId = thread.deletionId ?? null;
      const subtree =
        deletionId === null
          ? { groups: [], threads: [] }
          : collectRestoreClosure(
              readModel,
              threadGroups(readModel).filter((group) => group.ownerThreadId === thread.id),
              deletionId,
            );
      for (const candidate of [thread, ...subtree.threads]) {
        yield* requireProjectNotDeleted({
          readModel,
          command,
          projectId: candidate.projectId,
        });
      }
      const groupsToRestore = [
        ...(groupShellToRestore ? [groupShellToRestore] : []),
        ...subtree.groups,
      ];
      if (groupsToRestore.length > 0) {
        yield* requireRestorableGroups({
          readModel,
          commandType: command.type,
          groups: groupsToRestore,
        });
      }
      const before = groupShellToRestore
        ? closureRestoreEvents(
            { groups: [groupShellToRestore], threads: [] },
            command.commandId,
            occurredAt,
          )
        : [];
      const restored: PlannedOrchestrationEvent = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.restored",
        payload: {
          threadId: command.threadId,
          ...(detachFromGroup ? { detachFromGroup: true } : {}),
          updatedAt: occurredAt,
        },
      };
      const after = closureRestoreEvents(subtree, command.commandId, occurredAt);
      if (before.length === 0 && after.length === 0) return restored;
      return [...before, restored, ...after];
    }

    case "thread.archive": {
      const owner = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      // Archiving a parent also archives its group members, otherwise live
      // members would vanish beneath a parent the sidebar no longer shows.
      const members = collectArchiveClosure(readModel, command.threadId).threads.filter(
        (thread) => thread.id !== command.threadId && thread.archivedAt === null,
      );
      // The transport can stop the owner's session after archive. Check here,
      // in command order, even if the menu opened before a turn was accepted.
      if (
        [owner, ...members].some(
          (thread) => threadHasUnsettledTurnStart(thread) || thread.latestTurn?.state === "running",
        )
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "A chat is still running.",
        });
      }
      const cleanup = command.cleanup;
      if (
        cleanup &&
        (owner.projectId !== cleanup.projectId ||
          owner.groupId != null ||
          members.length > 0 ||
          owner.latestTurn?.state !== "completed" ||
          owner.latestTurn.turnId !== cleanup.turnId ||
          owner.latestTurn.completedAt !== cleanup.completedAt ||
          (owner.queuedFollowUps?.length ?? 0) > 0)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The chat changed after cleanup review.",
        });
      }
      const archived = (threadId: OrchestrationThread["id"]): PlannedOrchestrationEvent => ({
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.archived",
        payload: {
          threadId,
          ...(members.length > 0 ? { archiveCascadeId: command.commandId } : {}),
          archivedAt: occurredAt,
          updatedAt: occurredAt,
        },
      });
      if (members.length === 0) return archived(command.threadId);
      return [archived(command.threadId), ...members.map((member) => archived(member.id))];
    }

    case "thread.unarchive": {
      const archivedThread = yield* requireThreadArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      const unarchived = (threadId: OrchestrationThread["id"]): PlannedOrchestrationEvent => ({
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.unarchived",
        payload: {
          threadId,
          updatedAt: occurredAt,
        },
      });
      // Reverse the exact cascade only within this thread's own downward
      // subtree, never upward to its parent or across siblings. Members
      // archived independently carry another cascade ID (or none) and stay
      // archived.
      const cascadeId = archivedThread.archiveCascadeId ?? null;
      const members =
        cascadeId === null
          ? []
          : collectArchiveClosure(readModel, archivedThread.id).threads.filter(
              (thread) =>
                thread.id !== archivedThread.id &&
                thread.archivedAt !== null &&
                thread.archiveCascadeId === cascadeId,
            );
      for (const candidate of [archivedThread, ...members]) {
        yield* requireProjectNotDeleted({
          readModel,
          command,
          projectId: candidate.projectId,
        });
      }
      if (members.length === 0) return unarchived(command.threadId);
      return [unarchived(command.threadId), ...members.map((member) => unarchived(member.id))];
    }

    case "thread.metadata.update": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      if (thread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This chat is in the Recycle Bin.",
        });
      }
      if (
        command.groupId === undefined &&
        command.originClassification === undefined &&
        command.description === undefined
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "No metadata change was requested.",
        });
      }
      if (command.groupId !== undefined) {
        // Serialized with delete/archive/restore: validate the current tree,
        // never the MCP caller's earlier shell snapshot. This emits no work intent.
        const detail = threadGroupMoveError(readModel, thread, command.groupId);
        if (detail !== undefined) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail,
          });
        }
      }
      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.metadata-updated",
        payload: {
          threadId: command.threadId,
          ...(command.groupId !== undefined ? { groupId: command.groupId } : {}),
          // A saved label is the user's correction; provenance is untouched.
          ...(command.originClassification !== undefined
            ? {
                origin: {
                  classification: command.originClassification,
                  source: "user" as const,
                  updatedAt: occurredAt,
                },
              }
            : {}),
          ...(command.description !== undefined ? { description: command.description } : {}),
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.group.create": {
      const owner = yield* requireThread({ readModel, command, threadId: command.ownerThreadId });
      if (owner.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The parent chat is in the Recycle Bin.",
        });
      }
      if (findThreadGroup(readModel, command.groupId)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread group '${command.groupId}' already exists.`,
        });
      }
      const ownerGroups = liveGroupsOwnedBy(readModel, owner.id);
      yield* requireOwnerGroupSlotAvailable({
        existingGroups: ownerGroups,
        candidateTitle: command.title,
        commandType: command.type,
      });
      const depth = activeThreadGroupDepth(readModel, {
        id: command.groupId,
        ownerThreadId: owner.id,
        title: command.title,
        description: null,
        provenance: command.provenance,
        createdAt: command.createdAt,
        updatedAt: command.createdAt,
        deletedAt: null,
        deletionId: null,
      });
      if (depth === null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail:
            "The parent chat and its enclosing groups must be active. Restore or unarchive them first.",
        });
      }
      if (depth > MAX_THREAD_GROUP_DEPTH) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Groups can be nested at most ${MAX_THREAD_GROUP_DEPTH} levels deep.`,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: owner.id,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.group-created",
        payload: {
          groupId: command.groupId,
          ownerThreadId: owner.id,
          title: command.title,
          description: command.description ?? null,
          provenance: command.provenance,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.group.meta.update": {
      const group = findThreadGroup(readModel, command.groupId);
      if (!group || group.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread group '${command.groupId}' is not available.`,
        });
      }
      if (command.title === undefined && command.description === undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "No group change was requested.",
        });
      }
      if (command.title !== undefined) {
        yield* requireGroupTitleAvailable({
          existingGroups: liveGroupsOwnedBy(readModel, group.ownerThreadId).filter(
            (other) => other.id !== group.id,
          ),
          candidateTitle: command.title,
          commandType: command.type,
        });
      }
      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: group.ownerThreadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.group-meta-updated",
        payload: {
          groupId: group.id,
          ownerThreadId: group.ownerThreadId,
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(command.description !== undefined ? { description: command.description } : {}),
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.group.delete": {
      const deletion = readThreadGroupDeletion(readModel, command.groupId);
      if (!deletion) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread group '${command.groupId}' is not available; it may already be deleted.`,
        });
      }
      // Recompute inside the serialized command worker. Comparing the full
      // parent-first lists catches same-size swaps and preserves the order
      // the caller will reverse for a child-first permanent purge.
      if (
        command.expectedMembership !== undefined &&
        !isDeepStrictEqual(command.expectedMembership, deletion.preview)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The group changed after review. Review it again before deleting.",
        });
      }
      const occurredAt = yield* nowIso;
      return closureDeletionEvents(deletion.closure, command.commandId, occurredAt);
    }

    case "thread.group.purge": {
      const group = purgableThreadGroup(readModel, command.groupId, command.expectedDeletionId);
      if (!group) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The deleted group changed or still has chats. Review it in Trash.",
        });
      }
      // The parent survives. Its own stream records the final removal so a
      // rebuild cannot resurrect a restorable empty group after the last
      // member's event stream has been erased.
      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: group.ownerThreadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.group-purged",
        payload: {
          groupId: group.id,
          ownerThreadId: group.ownerThreadId,
          deletionId: command.expectedDeletionId,
          purgedAt: occurredAt,
        },
      };
    }

    case "thread.group.restore": {
      const group = findThreadGroup(readModel, command.groupId);
      if (!group || group.deletedAt === null || group.deletionId === null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Thread group '${command.groupId}' is not in the Recycle Bin.`,
        });
      }
      if (
        command.expectedDeletionId !== undefined &&
        command.expectedDeletionId !== group.deletionId
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This group was deleted again. Review it in Trash before restoring.",
        });
      }
      const owner = readModel.threads.find((thread) => thread.id === group.ownerThreadId);
      if (!isLiveThread(owner)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Restore the parent chat first.",
        });
      }
      const closure = collectRestoreClosure(readModel, [group], group.deletionId);
      for (const candidate of closure.threads) {
        yield* requireProjectNotDeleted({
          readModel,
          command,
          projectId: candidate.projectId,
        });
      }
      yield* requireRestorableGroups({
        readModel,
        commandType: command.type,
        groups: closure.groups,
      });
      const occurredAt = yield* nowIso;
      return closureRestoreEvents(closure, command.commandId, occurredAt);
    }

    case "thread.meta.update": {
      const existingThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const associationChanged =
        command.projectId !== undefined && existingThread.projectId !== command.projectId;
      const destinationProjectId =
        command.projectId === undefined ? existingThread.projectId : command.projectId;
      if (
        destinationProjectId === null &&
        (command.branch != null || command.worktreePath != null)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Standalone chats cannot select a branch or worktree.",
        });
      }
      if (command.projectId !== undefined && command.projectId !== null) {
        yield* requireProject({
          readModel,
          command,
          projectId: command.projectId,
        });
      }
      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.meta-updated",
        payload: {
          threadId: command.threadId,
          ...(command.projectId !== undefined ? { projectId: command.projectId } : {}),
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(command.modelSelection !== undefined
            ? { modelSelection: command.modelSelection }
            : {}),
          ...(command.subagentLimits !== undefined
            ? { subagentLimits: command.subagentLimits }
            : {}),
          ...(command.codexContextWindowOverride !== undefined
            ? { codexContextWindowOverride: command.codexContextWindowOverride }
            : {}),
          ...(command.codexPostTurnPercent !== undefined
            ? { codexPostTurnPercent: command.codexPostTurnPercent }
            : {}),
          ...(associationChanged
            ? { branch: null }
            : command.branch !== undefined
              ? { branch: command.branch }
              : {}),
          ...(associationChanged
            ? { worktreePath: null }
            : command.worktreePath !== undefined
              ? { worktreePath: command.worktreePath }
              : {}),
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.runtime-mode.set": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (command.runtimeMode !== DEFAULT_RUNTIME_MODE) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Full access is the only chat access policy.",
        });
      }
      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.runtime-mode-set",
        payload: {
          threadId: command.threadId,
          runtimeMode: command.runtimeMode,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.interaction-mode.set": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (requestsRetiredChatWorkflow(command.interactionMode)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: RETIRED_CHAT_WORKFLOW,
        });
      }
      const occurredAt = yield* nowIso;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        }),
        type: "thread.interaction-mode-set",
        payload: {
          threadId: command.threadId,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.turn.start": {
      if (Object.hasOwn(command, "codexReview")) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Native Codex review has been removed.",
        });
      }
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // A chat in the Recycle Bin (for example after a group delete) must not
      // start new work through any path, including queued renderer rows.
      if (targetThread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This chat is in the Recycle Bin.",
        });
      }
      if (
        command.axiomCommand !== undefined &&
        (threadHasUnsettledTurnStart(targetThread) ||
          command.message.attachments.length > 0 ||
          command.runtimeRecovery !== undefined ||
          command.scheduledFollowUp !== undefined ||
          command.sourceProposedPlan !== undefined)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail:
            "Native AstreaAI commands require an idle conversation and explicit input without attachments or automatic continuation.",
        });
      }
      if (command.scheduledFollowUp !== undefined) {
        const scheduled = command.scheduledFollowUp;
        // Only an explicitly bound scheduled intent can join a running turn.
        // Never inherit the ordinary manual new-turn fallback or account switch.
        // Validate authority first so a forged/retired occurrence cannot use a
        // busy rejection as permission to queue a new dispatch identity.
        if (
          !scheduledFollowUpVerified ||
          !command.commandId.startsWith("server:") ||
          targetThread.archivedAt !== null ||
          targetThread.deletedAt !== null ||
          command.bootstrap !== undefined ||
          command.runtimeRecovery !== undefined ||
          command.sourceProposedPlan !== undefined ||
          command.deliveryPriority !== undefined ||
          command.axiomWebEnabled === true ||
          command.axiomCommand !== undefined ||
          command.runtimeMode !== targetThread.runtimeMode ||
          command.interactionMode !== targetThread.interactionMode ||
          scheduled.expectedRuntimeMode !== targetThread.runtimeMode ||
          scheduled.expectedInteractionMode !== targetThread.interactionMode ||
          !isDeepStrictEqual(scheduled.expectedModelSelection, targetThread.modelSelection) ||
          (command.modelSelection !== undefined &&
            command.modelSelection.instanceId !== targetThread.modelSelection.instanceId) ||
          (command.subagentLimits !== undefined &&
            !isDeepStrictEqual(command.subagentLimits, targetThread.subagentLimits ?? {})) ||
          (command.codexContextWindowOverride !== undefined &&
            command.codexContextWindowOverride !==
              (targetThread.codexContextWindowOverride ?? null)) ||
          (command.codexPostTurnPercent !== undefined &&
            command.codexPostTurnPercent !== (targetThread.codexPostTurnPercent ?? null))
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Scheduled follow-up authorization no longer matches this chat.",
          });
        }
        const target = scheduled.steerTarget;
        const unsettled = threadHasUnsettledTurnStart(targetThread);
        if (
          target
            ? !unsettled ||
              targetThread.session?.status !== "running" ||
              targetThread.session.activeTurnId !== target.turnId ||
              targetThread.latestTurn?.turnId !== target.turnId ||
              targetThread.latestTurn.state !== "running" ||
              targetThread.session.providerName !== target.provider ||
              targetThread.session.providerInstanceId !== target.providerInstanceId ||
              targetThread.session.subagentRuntimeId !== target.subagentRuntimeId ||
              targetThread.session.runtimeMode !== target.runtimeMode ||
              command.modelSelection?.instanceId !== target.providerInstanceId
            : unsettled
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Scheduled follow-up is waiting for an idle chat.",
          });
        }
      }
      if (command.queuedFollowUp !== undefined && threadHasUnsettledTurnStart(targetThread)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Queued follow-up cannot start while a turn start is unsettled.",
        });
      }
      if (command.runtimeRecovery !== undefined) {
        // Recovery applies to precisely one verified terminal root: either a
        // stopped lost owner or a failed root in the same healthy native
        // generation. It never grants permission to steer newer work or
        // reopen an archived thread. Stop has no reliable row representation, so this
        // snapshot comparison supplements (never replaces) the engine's
        // durable, sequence-ordered control barrier.
        const recovery = command.runtimeRecovery;
        const transient = recovery.codexTransientFailure;
        if (
          !runtimeRecoveryBarrierVerified ||
          !command.commandId.startsWith("server:") ||
          targetThread.archivedAt !== null ||
          targetThread.deletedAt !== null ||
          (transient === undefined
            ? targetThread.session?.status !== "stopped"
            : targetThread.session?.status !== "ready" ||
              targetThread.session.providerName !== "codex" ||
              targetThread.session.providerInstanceId !== transient.providerInstanceId ||
              targetThread.session.subagentRuntimeId !== transient.subagentRuntimeId ||
              targetThread.modelSelection.instanceId !== transient.providerInstanceId ||
              targetThread.latestTurn?.state !== "error" ||
              command.message.attachments.length !== 0) ||
          targetThread.session?.activeTurnId !== null ||
          targetThread.session?.updatedAt !== recovery.sessionUpdatedAt ||
          targetThread.latestTurn?.turnId !== recovery.turnId ||
          command.bootstrap !== undefined ||
          command.runtimeMode !== targetThread.runtimeMode ||
          command.interactionMode !== targetThread.interactionMode ||
          (command.modelSelection !== undefined &&
            !isDeepStrictEqual(command.modelSelection, targetThread.modelSelection)) ||
          (command.subagentLimits !== undefined &&
            !isDeepStrictEqual(command.subagentLimits, targetThread.subagentLimits ?? {})) ||
          (command.codexContextWindowOverride !== undefined &&
            command.codexContextWindowOverride !==
              (targetThread.codexContextWindowOverride ?? null)) ||
          (command.codexPostTurnPercent !== undefined &&
            command.codexPostTurnPercent !== (targetThread.codexPostTurnPercent ?? null))
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Runtime recovery no longer matches the verified terminal turn.",
          });
        }
      }
      if (requestsRetiredChatWorkflow(command.interactionMode)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: RETIRED_CHAT_WORKFLOW,
        });
      }
      const boundProviderInstanceId =
        targetThread.session?.providerInstanceId ?? targetThread.session?.providerName;
      const requestsProviderInstanceSwitch =
        command.modelSelection !== undefined &&
        boundProviderInstanceId !== undefined &&
        command.modelSelection.instanceId !== boundProviderInstanceId;
      if (threadHasUnsettledTurnStart(targetThread) && !requestsProviderInstanceSwitch) {
        const activeTurnId = activeTurnIdForSteer(targetThread);
        // A start may become a steer when the renderer's ready snapshot lags.
        // Capture its exact canonical recipient now; replay must never borrow
        // a later Claude account or runtime merely because this chat still runs.
        let expectedPrioritySession: ProviderPrioritySessionBinding | undefined;
        if (command.deliveryPriority !== undefined) {
          const prioritySession = targetThread.session;
          if (
            prioritySession?.providerName !== "claudeAgent" ||
            prioritySession.providerInstanceId === undefined ||
            prioritySession.status !== "running" ||
            activeTurnId === null ||
            prioritySession.activeTurnId !== activeTurnId
          ) {
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "Explicit delivery priority requires the exact active Claude session.",
            });
          }
          expectedPrioritySession = {
            providerInstanceId: prioritySession.providerInstanceId,
            subagentRuntimeId: prioritySession.subagentRuntimeId ?? null,
            activeTurnId,
          };
        }
        // A stale ready snapshot may race a session still starting. Persist
        // one ordinary intent even without a target, retaining the original
        // message and attachments. An unbound Claude intent must wait for
        // the next turn. It cannot borrow an active turn discovered later.
        const userMessageEvent: Omit<OrchestrationEvent, "sequence"> = {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          type: "thread.message-sent",
          payload: {
            threadId: command.threadId,
            messageId: command.message.messageId,
            role: "user",
            text: command.message.text,
            attachments: command.message.attachments,
            turnId: activeTurnId,
            streaming: false,
            createdAt: command.createdAt,
            updatedAt: command.createdAt,
          },
        };
        const turnSteerRequestedEvent: Omit<OrchestrationEvent, "sequence"> = {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          causationEventId: userMessageEvent.eventId,
          type: "thread.turn-steer-requested",
          payload: {
            ...(command.axiomCommand !== undefined ? { axiomCommand: command.axiomCommand } : {}),
            ...(command.axiomWebEnabled !== undefined
              ? { axiomWebEnabled: command.axiomWebEnabled }
              : {}),
            ...(command.axiomMcpRevision !== undefined
              ? { axiomMcpRevision: command.axiomMcpRevision }
              : {}),
            threadId: command.threadId,
            ...(command.deliveryPriority !== undefined
              ? {
                  deliveryPriority: command.deliveryPriority,
                  ...(expectedPrioritySession !== undefined ? { expectedPrioritySession } : {}),
                }
              : {}),
            messageId: command.message.messageId,
            ...(command.scheduledFollowUp ? { scheduledFollowUp: command.scheduledFollowUp } : {}),
            expectedTurnId: activeTurnId,
            createdAt: command.createdAt,
          },
        };
        // The scheduler borrows the live owner's settings and never edits them.
        if (command.scheduledFollowUp) return [userMessageEvent, turnSteerRequestedEvent];
        // A stale-ready submit can become a native steer. Retain its requested
        // policy as pending metadata, but never turn that edit into authority
        // to replace the process that still owns the active root/children.
        const pendingLimits: ReadonlyArray<PlannedOrchestrationEvent> =
          command.subagentLimits === undefined &&
          command.codexContextWindowOverride === undefined &&
          command.codexPostTurnPercent === undefined
            ? []
            : [
                {
                  ...withEventBase({
                    aggregateKind: "thread",
                    aggregateId: command.threadId,
                    occurredAt: command.createdAt,
                    commandId: command.commandId,
                  }),
                  type: "thread.meta-updated",
                  payload: {
                    threadId: command.threadId,
                    ...(command.subagentLimits !== undefined
                      ? { subagentLimits: command.subagentLimits }
                      : {}),
                    ...(command.codexContextWindowOverride !== undefined
                      ? { codexContextWindowOverride: command.codexContextWindowOverride }
                      : {}),
                    ...(command.codexPostTurnPercent !== undefined
                      ? { codexPostTurnPercent: command.codexPostTurnPercent }
                      : {}),
                    updatedAt: command.createdAt,
                  },
                },
              ];
        return [...pendingLimits, userMessageEvent, turnSteerRequestedEvent];
      }
      // An explicit provider-instance change cannot be represented as a live
      // steer: provider steering APIs keep using the session that already owns
      // the active turn and do not accept a replacement routing key. Preserve
      // the requested model selection on a normal turn-start intent so the
      // provider reactor can replace stale runtime ownership before sending.
      // The renderer queues ordinary sends while a turn is genuinely active;
      // this branch handles the stale projection/runtime races that otherwise
      // make a composer-selected Codex turn run through Claude (or vice versa).
      const sourceProposedPlan = command.sourceProposedPlan;
      const sourceThread = sourceProposedPlan
        ? yield* requireThread({
            readModel,
            command,
            threadId: sourceProposedPlan.threadId,
          })
        : null;
      const sourcePlan =
        sourceProposedPlan && sourceThread
          ? sourceThread.proposedPlans.find((entry) => entry.id === sourceProposedPlan.planId)
          : null;
      if (sourceProposedPlan && !sourcePlan) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${sourceProposedPlan.planId}' does not exist on thread '${sourceProposedPlan.threadId}'.`,
        });
      }
      if (
        sourceThread &&
        (sourceThread.projectId !== targetThread.projectId ||
          (targetThread.projectId === null && sourceThread.id !== targetThread.id))
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${sourceProposedPlan?.planId}' belongs to thread '${sourceThread.id}' in a different project.`,
        });
      }
      const userMessageEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.message.messageId,
          role: "user",
          text: command.message.text,
          attachments: command.message.attachments,
          turnId: null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
      // An MCP send can wait behind a model/account edit. Bind the canonical
      // selection here, after the active-turn branch, so it never becomes a
      // provider switch on an in-flight turn or reverts a newer selection.
      // This snapshot also supplies per-turn controls that opening or resuming
      // a native session alone does not set (notably Codex reasoning effort).
      const modelSelection =
        command.modelSelection ??
        (command.useThreadModelSelection === true &&
        command.runtimeRecovery === undefined &&
        command.scheduledFollowUp === undefined &&
        command.queuedFollowUp === undefined
          ? targetThread.modelSelection
          : undefined);
      const turnStartRequestedEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        causationEventId: userMessageEvent.eventId,
        type: "thread.turn-start-requested",
        payload: {
          ...(command.axiomCommand !== undefined ? { axiomCommand: command.axiomCommand } : {}),
          ...(command.axiomWebEnabled !== undefined
            ? { axiomWebEnabled: command.axiomWebEnabled }
            : {}),
          ...(command.axiomMcpRevision !== undefined
            ? { axiomMcpRevision: command.axiomMcpRevision }
            : {}),
          threadId: command.threadId,
          ...(command.deliveryPriority !== undefined
            ? { deliveryPriority: command.deliveryPriority }
            : {}),
          messageId: command.message.messageId,
          ...(modelSelection !== undefined ? { modelSelection } : {}),
          // Preserve the origin before an inherited model becomes indistinguishable
          // from an interactive selection. Only the server constructs this event.
          ...(command.modelSelection !== undefined &&
          command.useThreadModelSelection !== true &&
          command.runtimeRecovery === undefined &&
          command.scheduledFollowUp === undefined &&
          command.queuedFollowUp === undefined &&
          command.axiomCommand === undefined
            ? { explicitModelSelection: true as const }
            : {}),
          ...(command.subagentLimits !== undefined
            ? { subagentLimits: command.subagentLimits }
            : {}),
          ...(command.codexContextWindowOverride !== undefined
            ? { codexContextWindowOverride: command.codexContextWindowOverride }
            : {}),
          ...(command.codexPostTurnPercent !== undefined
            ? { codexPostTurnPercent: command.codexPostTurnPercent }
            : {}),
          ...(command.titleSeed !== undefined ? { titleSeed: command.titleSeed } : {}),
          runtimeMode: targetThread.runtimeMode,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          ...(sourceProposedPlan !== undefined ? { sourceProposedPlan } : {}),
          ...(command.runtimeRecovery !== undefined
            ? { runtimeRecovery: command.runtimeRecovery }
            : {}),
          ...(command.scheduledFollowUp !== undefined
            ? { scheduledFollowUp: command.scheduledFollowUp }
            : {}),
          ...(command.queuedFollowUp !== undefined
            ? { queuedFollowUp: command.queuedFollowUp }
            : {}),
          createdAt: command.createdAt,
        },
      };
      return [userMessageEvent, turnStartRequestedEvent];
    }

    case "thread.turn.interrupt": {
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const activeTurnId =
        command.turnId ??
        targetThread.session?.activeTurnId ??
        (targetThread.latestTurn?.state === "running" ? targetThread.latestTurn.turnId : undefined);
      // Stamp the provider turn id onto the event before projections process it.
      // Projection handlers intentionally clear activeTurnId for interrupt
      // events, but provider reactors still need the upstream turn id to send a
      // valid Codex `turn/interrupt` request.
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.turn-interrupt-requested",
        payload: {
          threadId: command.threadId,
          ...(activeTurnId !== undefined && activeTurnId !== null ? { turnId: activeTurnId } : {}),
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.turn.steer": {
      if (command.axiomCommand !== undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Native AstreaAI commands cannot steer an active turn.",
        });
      }
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (targetThread.deletedAt !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This chat is in the Recycle Bin.",
        });
      }
      const activeTurnId =
        targetThread.session?.status === "running" ? targetThread.session.activeTurnId : null;
      // Renderer attachment preparation and transport can race an account
      // switch. Only the observed recipient authorizes urgent steering; never
      // reinterpret a rejected binding as permission to start another turn.
      const expectedPrioritySession = command.expectedPrioritySession;
      if (
        command.deliveryPriority !== undefined &&
        (expectedPrioritySession === undefined ||
          targetThread.session?.providerName !== "claudeAgent" ||
          targetThread.session.providerInstanceId !== expectedPrioritySession.providerInstanceId ||
          activeTurnId !== expectedPrioritySession.activeTurnId ||
          (targetThread.session.subagentRuntimeId ?? null) !==
            expectedPrioritySession.subagentRuntimeId)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The explicit-priority Claude session changed. The message was not delivered.",
        });
      }
      const userMessageEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.message.messageId,
          role: "user",
          text: command.message.text,
          attachments: command.message.attachments,
          turnId: activeTurnId,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
      if (activeTurnId === null) {
        const turnStartRequestedEvent: Omit<OrchestrationEvent, "sequence"> = {
          ...withEventBase({
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt: command.createdAt,
            commandId: command.commandId,
          }),
          causationEventId: userMessageEvent.eventId,
          type: "thread.turn-start-requested",
          payload: {
            ...(command.axiomCommand !== undefined ? { axiomCommand: command.axiomCommand } : {}),
            ...(command.axiomWebEnabled !== undefined
              ? { axiomWebEnabled: command.axiomWebEnabled }
              : {}),
            ...(command.axiomMcpRevision !== undefined
              ? { axiomMcpRevision: command.axiomMcpRevision }
              : {}),
            threadId: command.threadId,
            ...(command.deliveryPriority !== undefined
              ? { deliveryPriority: command.deliveryPriority }
              : {}),
            messageId: command.message.messageId,
            modelSelection: targetThread.modelSelection,
            runtimeMode: targetThread.runtimeMode,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            ...(command.terminalRecovery !== undefined
              ? { terminalSteerRecovery: command.terminalRecovery }
              : {}),
            createdAt: command.createdAt,
          },
        };
        return [userMessageEvent, turnStartRequestedEvent];
      }
      const turnSteerRequestedEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        causationEventId: userMessageEvent.eventId,
        type: "thread.turn-steer-requested",
        payload: {
          ...(command.axiomCommand !== undefined ? { axiomCommand: command.axiomCommand } : {}),
          ...(command.axiomWebEnabled !== undefined
            ? { axiomWebEnabled: command.axiomWebEnabled }
            : {}),
          ...(command.axiomMcpRevision !== undefined
            ? { axiomMcpRevision: command.axiomMcpRevision }
            : {}),
          threadId: command.threadId,
          ...(command.deliveryPriority !== undefined
            ? { deliveryPriority: command.deliveryPriority }
            : {}),
          messageId: command.message.messageId,
          expectedTurnId: activeTurnId,
          ...(command.deliveryPriority !== undefined && expectedPrioritySession !== undefined
            ? { expectedPrioritySession }
            : {}),
          ...(command.terminalRecovery !== undefined
            ? { terminalSteerRecovery: command.terminalRecovery }
            : {}),
          createdAt: command.createdAt,
        },
      };
      return [userMessageEvent, turnSteerRequestedEvent];
    }

    case "thread.approval.respond": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {
            requestId: command.requestId,
          },
        }),
        type: "thread.approval-response-requested",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          decision: command.decision,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.mcp-user-input.respond": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      if (thread.archivedAt !== null || thread.deletedAt !== null)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This chat is no longer available for a question response.",
        });
      const request = derivePendingQuestionRequests(thread.activities).find(
        (entry) => entry.requestId === command.requestId,
      );
      const validated = validatePendingQuestionResponse(request, {
        expectedRequestCreatedAt: command.expectedRequestCreatedAt,
        answers: command.answers,
        ...(command.unanswered !== undefined ? { unanswered: command.unanswered } : {}),
      });
      if (!validated.ok)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: validated.reason,
        });
      // The policy helper refuses an absent request. Keep that ownership
      // explicit for the saved snapshot instead of reconstructing wording
      // after the provider has consumed its callback.
      if (!request)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This question is no longer available.",
        });
      const hasAnswers = Object.keys(validated.answers).length > 0;
      const dispositions = Object.values(validated.unanswered ?? {});
      if (
        (command.action === "answered" && !hasAnswers) ||
        (command.action !== "answered" && hasAnswers) ||
        (command.action === "skipped" && dispositions.some((value) => value !== "skipped")) ||
        (command.action === "cleared" && dispositions.some((value) => value !== "dismissed"))
      )
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The requested question action does not match its response.",
        });
      yield* Effect.try({
        try: () => {
          // A mixed answer can contain all three actual dispositions. Check
          // each eventual receipt now: a native success must not newly fail
          // because its exact question text exceeds the presentation budget.
          for (const action of ["answered", "skipped", "cleared"] as const) {
            const items = makeNativeMcpQuestionResolutionItems({
              questions: request.questions,
              answers: validated.answers,
              ...(validated.unanswered !== undefined ? { unanswered: validated.unanswered } : {}),
              action,
            });
            if (items.length === 0) continue;
            makeMcpQuestionResolutionActivity({
              noticeMessageId: command.noticeMessageId,
              action,
              items,
              createdAt: command.createdAt,
            });
          }
        },
        catch: () =>
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "The complete question and response are too large or invalid to record safely.",
          }),
      });
      // This is an intent acknowledgement only. The provider reactor publishes
      // the notice after the exact native callback succeeds, not at dispatch.
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: { requestId: command.requestId },
        }),
        type: "thread.user-input-response-requested",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          answers: validated.answers,
          ...(validated.unanswered !== undefined ? { unanswered: validated.unanswered } : {}),
          mcpResponse: {
            requestCreatedAt: command.expectedRequestCreatedAt,
            noticeMessageId: command.noticeMessageId,
            action: command.action,
            questions: request.questions,
          },
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.user-input.respond": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {
            requestId: command.requestId,
          },
        }),
        type: "thread.user-input-response-requested",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          answers: command.answers,
          ...(command.unanswered !== undefined ? { unanswered: command.unanswered } : {}),
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.user-input.snooze": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {
            requestId: command.requestId,
          },
        }),
        type: "thread.user-input-snooze-requested",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.checkpoint.revert": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.checkpoint-revert-requested",
        payload: {
          threadId: command.threadId,
          turnCount: command.turnCount,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.session.stop": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.session-stop-requested",
        payload: {
          threadId: command.threadId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.compact": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        !thread.session ||
        thread.session.providerInstanceId !== command.providerInstanceId ||
        (thread.session.providerName !== "codex" &&
          thread.session.providerName !== "opencode" &&
          thread.session.providerName !== "axiom")
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Select the existing Codex, OpenCode or AstreaAI conversation before compacting.",
        });
      }
      if (threadHasUnsettledTurnStart(thread)) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Wait for the current turn to finish before compacting.",
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.compaction-requested",
        payload: {
          threadId: command.threadId,
          providerInstanceId: command.providerInstanceId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.goal.set": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        command.objective === undefined &&
        command.status === undefined &&
        command.tokenBudget === undefined
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "A goal update must change objective, status, or token budget.",
        });
      }
      if (
        command.replaceExisting === true &&
        (command.objective === undefined || command.objective === null)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Replacing a goal requires a new objective.",
        });
      }
      if (
        command.expectedUpdatedAt !== undefined &&
        command.expectedUpdatedAt !== (thread.goal?.updatedAt ?? null)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail:
            "The provider goal changed after this editor opened. Refresh the goal and apply the change again.",
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.goal-set-requested",
        payload: {
          threadId: command.threadId,
          ...(command.objective !== undefined ? { objective: command.objective } : {}),
          ...(command.status !== undefined ? { status: command.status } : {}),
          ...(command.tokenBudget !== undefined ? { tokenBudget: command.tokenBudget } : {}),
          ...(command.replaceExisting !== undefined
            ? { replaceExisting: command.replaceExisting }
            : {}),
          ...(command.expectedUpdatedAt !== undefined
            ? { expectedUpdatedAt: command.expectedUpdatedAt }
            : {}),
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.goal.clear": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        command.expectedUpdatedAt !== undefined &&
        command.expectedUpdatedAt !== (thread.goal?.updatedAt ?? null)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail:
            "The provider goal changed after this editor opened. Refresh the goal before clearing it.",
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.goal-clear-requested",
        payload: {
          threadId: command.threadId,
          ...(command.expectedUpdatedAt !== undefined
            ? { expectedUpdatedAt: command.expectedUpdatedAt }
            : {}),
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.session.set": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Normalize the captured guard as well as the live state. Legacy guards
      // may omit a null native generation after SQL hydration, while the
      // in-memory projector still retains an explicit clear from startup.
      const expectedLifecycle =
        command.expectedSessionLifecycle === undefined
          ? undefined
          : sessionLifecycleSnapshot(command.expectedSessionLifecycle);
      const currentLifecycle = sessionLifecycleSnapshot(thread.session);
      if (
        command.expectedSubagentRuntimeId !== undefined &&
        command.expectedSubagentRuntimeId !== (thread.session?.subagentRuntimeId ?? null)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: SESSION_LIFECYCLE_SUPERSEDED,
        });
      }
      const sameConcreteLifecycle =
        expectedLifecycle != null &&
        currentLifecycle !== null &&
        expectedLifecycle.activeTurnId !== null &&
        expectedLifecycle.activeTurnId === currentLifecycle.activeTurnId &&
        expectedLifecycle.status === currentLifecycle.status &&
        expectedLifecycle.providerName === currentLifecycle.providerName &&
        expectedLifecycle.providerInstanceId === currentLifecycle.providerInstanceId &&
        expectedLifecycle.subagentRuntimeId === currentLifecycle.subagentRuntimeId;
      if (
        expectedLifecycle !== undefined &&
        !sameConcreteLifecycle &&
        !isDeepStrictEqual(expectedLifecycle, currentLifecycle)
      ) {
        // Provider ingestion runs independently of user intent/ACK admission.
        // Recheck its captured tuple here, where a later start or Stop cannot
        // interleave with the resulting session mutation. Provider clocks are
        // not an ordering authority, so deliberately compare identity/state
        // rather than rejecting all events with older timestamps. A heartbeat
        // can change only the clock for the exact same concrete active turn;
        // it must not invalidate that turn's genuine terminal notification.
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: SESSION_LIFECYCLE_SUPERSEDED,
        });
      }
      const failedRoot = command.codexFailedRoot;
      const recoveryAccepted = command.codexRecoveryAccepted;
      if (
        recoveryAccepted !== undefined &&
        (!codexRecoveryAcceptedVerified ||
          !command.commandId.startsWith("server:") ||
          command.expectedSessionLifecycle === undefined ||
          command.expectedSubagentRuntimeId == null ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null ||
          thread.session == null ||
          thread.session.status === "stopped" ||
          thread.session.status === "interrupted" ||
          thread.session.providerName !== "codex" ||
          thread.session.providerInstanceId !== command.session.providerInstanceId ||
          thread.modelSelection.instanceId !== command.session.providerInstanceId ||
          (thread.latestTurn?.turnId !== recoveryAccepted.previousTurnId &&
            thread.latestTurn?.turnId !== recoveryAccepted.turnId) ||
          (thread.latestTurn?.turnId === recoveryAccepted.previousTurnId &&
            thread.latestTurn.state !== "error") ||
          (thread.latestTurn?.turnId === recoveryAccepted.turnId &&
            thread.latestTurn.state !== "running") ||
          (thread.session.activeTurnId !== null &&
            thread.session.activeTurnId !== recoveryAccepted.turnId) ||
          command.session.threadId !== command.threadId ||
          command.session.providerName !== "codex" ||
          command.session.status !== "running" ||
          command.session.activeTurnId !== recoveryAccepted.turnId ||
          command.session.subagentRuntimeId == null ||
          recoveryAccepted.turnId === recoveryAccepted.previousTurnId ||
          command.codexFailedRoot !== undefined ||
          command.codexRootReplacement !== undefined ||
          command.terminalTurnRecovery !== undefined)
      )
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Codex recovery acceptance is no longer authorized.",
        });
      if (
        failedRoot !== undefined &&
        (!codexFailedRootVerified ||
          !command.commandId.startsWith("server:") ||
          command.expectedSessionLifecycle === undefined ||
          command.expectedSubagentRuntimeId == null ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null ||
          (thread.session?.status !== "ready" && thread.session?.status !== "error") ||
          thread.session.providerName !== "codex" ||
          thread.session.activeTurnId !== null ||
          thread.session.providerInstanceId !== command.session.providerInstanceId ||
          // Only the engine's immutable old-intent/new-ACK join may transfer
          // generations. This context is not a client command or event field.
          (thread.session.subagentRuntimeId !== command.session.subagentRuntimeId &&
            !codexFailedRootGenerationTransferVerified) ||
          thread.modelSelection.instanceId !== command.session.providerInstanceId ||
          (thread.latestTurn?.turnId !== failedRoot.previousTurnId &&
            thread.latestTurn?.turnId !== failedRoot.turnId) ||
          (thread.latestTurn?.turnId === failedRoot.previousTurnId &&
            thread.latestTurn.state !== "error") ||
          (thread.latestTurn?.turnId === failedRoot.turnId &&
            thread.latestTurn.state !== "error" &&
            thread.latestTurn.state !== "running") ||
          failedRoot.turnId === failedRoot.previousTurnId ||
          command.session.threadId !== command.threadId ||
          command.session.status !== "ready" ||
          command.session.providerName !== "codex" ||
          command.session.activeTurnId !== null ||
          command.session.lastError === null ||
          command.session.updatedAt !== failedRoot.completedAt ||
          command.terminalTurnRecovery !== undefined ||
          command.codexRootReplacement !== undefined)
      )
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Codex failed-root acceptance is no longer authorized.",
        });
      const replacement = command.codexRootReplacement;
      if (
        replacement !== undefined &&
        (!codexRootReplacementVerified ||
          !String(command.commandId).startsWith("server:") ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null ||
          thread.session?.status !== "running" ||
          thread.session.providerName !== "codex" ||
          thread.session.activeTurnId !== replacement.expectedTurnId ||
          thread.session.providerInstanceId !== replacement.providerInstanceId ||
          (thread.latestTurn !== null && thread.latestTurn.turnId !== replacement.expectedTurnId) ||
          command.session.threadId !== command.threadId ||
          command.session.status !== "running" ||
          command.session.providerName !== "codex" ||
          command.session.providerInstanceId !== replacement.providerInstanceId ||
          command.session.activeTurnId === null ||
          command.session.activeTurnId === replacement.expectedTurnId)
      ) {
        // Inventory RPCs happen outside this serialized boundary. Neither a
        // previously valid snapshot nor a late successful native ACK may
        // override Stop, a newer turn, or a changed provider route admitted in
        // the meantime. Keep the failure fixed and free of private identifiers.
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Codex completed-root replacement is no longer authorized.",
        });
      }
      if (
        command.pendingMessageId !== undefined &&
        (command.session.status !== "running" || command.session.activeTurnId === null)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Pending message attribution requires a running session with an active turn.",
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {},
        }),
        type: "thread.session-set",
        payload: {
          threadId: command.threadId,
          session: command.session,
          ...(failedRoot !== undefined ? { codexFailedRoot: failedRoot } : {}),
          ...(command.terminalTurnRecovery !== undefined
            ? { terminalTurnRecovery: command.terminalTurnRecovery }
            : {}),
          ...(command.pendingMessageId !== undefined
            ? { pendingMessageId: command.pendingMessageId }
            : {}),
        },
      };
    }

    case "thread.goal.sync": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (command.goal !== null && command.goal.threadId !== command.threadId) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Provider goal thread identity does not match the Cafe thread.",
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.goal-synced",
        payload: {
          threadId: command.threadId,
          goal: command.goal,
        },
      };
    }

    case "thread.message.assistant.delta": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "assistant",
          text: command.delta,
          turnId: command.turnId ?? null,
          streaming: true,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.message.assistant.complete": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        command.expectedSubagentRuntimeId !== undefined &&
        (!thread.session ||
          command.expectedSubagentRuntimeId !== thread.session.subagentRuntimeId ||
          (thread.session.status !== "starting" &&
            thread.session.status !== "ready" &&
            thread.session.status !== "running"))
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: SESSION_LIFECYCLE_SUPERSEDED,
        });
      }
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "assistant",
          // A non-empty terminal payload is replacement text in every
          // projection/renderer reducer. Provider ingestion supplies it only
          // after binding the completed item to all observed stream deltas.
          text: command.finalText ?? "",
          turnId: command.turnId ?? null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.message.assistant.repair-suffix": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.message.assistant-repair-applied",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          turnId: command.turnId,
          suffix: command.suffix,
          provider: command.provider,
          ...(command.providerInstanceId !== undefined
            ? { providerInstanceId: command.providerInstanceId }
            : {}),
          ...(command.itemId !== undefined ? { itemId: command.itemId } : {}),
          ...(command.source !== undefined ? { source: command.source } : {}),
          ...(command.sourceEventId !== undefined ? { sourceEventId: command.sourceEventId } : {}),
          oldLength: command.oldLength,
          newLength: command.newLength,
          appendedLength: command.appendedLength,
          repairedAt: command.createdAt,
        },
      };
    }

    case "thread.proposed-plan.upsert": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.proposed-plan-upserted",
        payload: {
          threadId: command.threadId,
          proposedPlan: command.proposedPlan,
        },
      };
    }

    case "thread.turn.diff.complete": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.turn-diff-completed",
        payload: {
          threadId: command.threadId,
          turnId: command.turnId,
          checkpointTurnCount: command.checkpointTurnCount,
          checkpointRef: command.checkpointRef,
          status: command.status,
          files: command.files,
          assistantMessageId: command.assistantMessageId ?? null,
          completedAt: command.completedAt,
        },
      };
    }

    case "thread.revert.complete": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.reverted",
        payload: {
          threadId: command.threadId,
          turnCount: command.turnCount,
        },
      };
    }

    case "thread.async-question.answer":
    case "thread.mcp-async-questions.resolve": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const activity = thread.activities.find((entry) => entry.id === command.activityId);
      const payload = activity?.payload;
      if (
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        activity?.kind !== "provider.async-questions" ||
        !/^codex-async-questions:[a-f0-9]{64}$/u.test(command.activityId) ||
        !payload ||
        typeof payload !== "object" ||
        Array.isArray(payload)
      )
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This question is no longer available.",
        });
      const source = payload as Record<string, unknown>;
      const questions = normalizeCodexAsyncQuestions(source.questions);
      const indexes =
        command.type === "thread.async-question.answer"
          ? [command.questionIndex]
          : command.questionIndexes;
      const handled =
        source.handledQuestionIndexes === undefined ? [] : source.handledQuestionIndexes;
      if (
        typeof source.itemId !== "string" ||
        source.itemId.length === 0 ||
        source.itemId.length > 512 ||
        indexes.length === 0 ||
        indexes.length > 16 ||
        new Set(indexes).size !== indexes.length ||
        indexes.some(
          (index) => !Number.isSafeInteger(index) || index < 0 || index >= questions.length,
        ) ||
        !Array.isArray(handled) ||
        handled.length > 16 ||
        handled.some(
          (index) => !Number.isSafeInteger(index) || index < 0 || index >= questions.length,
        )
      )
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The question selection is invalid.",
        });
      if (indexes.some((index) => handled.includes(index)))
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This question has already been handled.",
        });
      const commands: OrchestrationCommand[] = [];
      if (command.type === "thread.async-question.answer") {
        const text = formatCodexAsyncQuestionAnswer(
          questions[command.questionIndex]!.title,
          command.answer,
        );
        if (text === null)
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "The answer is empty, invalid, or too long.",
          });
        commands.push({
          type: "thread.turn.start",
          commandId: command.commandId,
          threadId: command.threadId,
          message: { messageId: command.messageId, role: "user", text, attachments: [] },
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: command.createdAt,
        });
      }
      commands.push({
        type: "thread.async-questions.resolve",
        commandId: command.commandId,
        threadId: command.threadId,
        activityId: command.activityId,
        questionIndexes: indexes,
        createdAt: command.createdAt,
      });
      const notice = yield* Effect.try({
        try: () => {
          const action =
            command.type === "thread.async-question.answer" ? "answered" : command.action;
          const items: McpQuestionResolutionItem[] = indexes.map((index) => ({
            question: {
              id: `${command.activityId}:${index}`,
              header: "",
              question: questions[index]!.title,
            },
            ...(command.type === "thread.async-question.answer"
              ? { answer: command.answer.trim() }
              : {
                  disposition: action === "skipped" ? ("skipped" as const) : ("dismissed" as const),
                }),
          }));
          return mcpQuestionNotice(command, action, items);
        },
        catch: () =>
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "The complete question and response are too large or invalid to record safely.",
          }),
      });
      commands.push(notice);
      // The engine rehydrates the exact persisted question under its writer;
      // all message/turn intent, handled indexes and notice events commit or
      // roll back together. No provider request is issued by this decision.
      return yield* decideCommandSequence({ commands, readModel });
    }

    case "thread.async-questions.resolve": {
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const activity = thread.activities.find((entry) => entry.id === command.activityId);
      const payload = activity?.payload;
      if (
        activity?.kind !== "provider.async-questions" ||
        !/^codex-async-questions:[a-f0-9]{64}$/u.test(command.activityId) ||
        !payload ||
        typeof payload !== "object" ||
        Array.isArray(payload)
      )
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This question is no longer available.",
        });
      const source = payload as Record<string, unknown>;
      const questions = normalizeCodexAsyncQuestions(source.questions);
      if (
        !command.questionIndexes.length ||
        command.questionIndexes.length > 16 ||
        command.questionIndexes.some(
          (index) => !Number.isSafeInteger(index) || index < 0 || index >= questions.length,
        )
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "The question selection is invalid.",
        });
      }
      const previous = Array.isArray(source.handledQuestionIndexes)
        ? source.handledQuestionIndexes
            .slice(0, 16)
            .filter(
              (index): index is number =>
                Number.isSafeInteger(index) && index >= 0 && index < questions.length,
            )
        : [];
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        }),
        type: "thread.activity-appended",
        payload: {
          threadId: command.threadId,
          activity: {
            ...activity,
            payload: {
              ...source,
              handledQuestionIndexes: [...new Set([...previous, ...command.questionIndexes])].sort(
                (a, b) => a - b,
              ),
            },
          },
        },
      };
    }

    case "thread.activity.append": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      if (
        command.expectedSubagentRuntimeId !== undefined &&
        command.expectedSubagentRuntimeId !== (thread.session?.subagentRuntimeId ?? null)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: SESSION_LIFECYCLE_SUPERSEDED,
        });
      }
      const requestId =
        typeof command.activity.payload === "object" &&
        command.activity.payload !== null &&
        "requestId" in command.activity.payload &&
        typeof (command.activity.payload as { requestId?: unknown }).requestId === "string"
          ? ((command.activity.payload as { requestId: string })
              .requestId as OrchestrationEvent["metadata"]["requestId"])
          : undefined;
      return {
        ...withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          ...(requestId !== undefined ? { metadata: { requestId } } : {}),
        }),
        type: "thread.activity-appended",
        payload: {
          threadId: command.threadId,
          activity: command.activity,
        },
      };
    }

    case "thread.follow-up.enqueue":
    case "thread.follow-up.update":
    case "thread.follow-up.remove":
    case "thread.follow-up.clear":
    case "thread.follow-up.resume":
    case "thread.follow-up.block":
    case "thread.follow-up.dispatch":
    case "thread.follow-up.send-now": {
      return yield* decideFollowUpQueueCommand({
        command,
        readModel,
        followUpQueueDispatchVerified,
      });
    }

    default: {
      command satisfies never;
      const fallback = command as never as { type: string };
      return yield* new OrchestrationCommandInvariantError({
        commandType: fallback.type,
        detail: `Unknown command type: ${fallback.type}`,
      });
    }
  }
});
