import type {
  MessageId,
  OrchestrationQueuedFollowUp,
  ProviderThreadGoal,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import { windowMessages } from "./messageWindow";
import type { EnvironmentState } from "./store";
import type {
  ProposedPlan,
  Thread,
  ThreadSession,
  ThreadShell,
  ThreadTurnState,
  TurnDiffSummary,
} from "./types";

const EMPTY_MESSAGES: Thread["messages"] = [];
const EMPTY_ACTIVITIES: Thread["activities"] = [];
const EMPTY_PROPOSED_PLANS: ProposedPlan[] = [];
const EMPTY_TURN_DIFF_SUMMARIES: TurnDiffSummary[] = [];
const EMPTY_ACTIVITY_MAP: Record<string, Thread["activities"][number]> = {};
const EMPTY_PROPOSED_PLAN_MAP: Record<string, ProposedPlan> = {};
const EMPTY_TURN_DIFF_MAP: Record<TurnId, TurnDiffSummary> = {};

const collectedByIdsCache = new WeakMap<readonly string[], WeakMap<object, readonly unknown[]>>();
const threadCache = new WeakMap<
  ThreadShell,
  {
    session: ThreadSession | null;
    turnState: ThreadTurnState | undefined;
    messages: Thread["messages"];
    activities: Thread["activities"];
    pendingRequestRetentionTruncated: boolean | undefined;
    goal: ProviderThreadGoal | null | undefined;
    proposedPlans: Thread["proposedPlans"];
    turnDiffSummaries: Thread["turnDiffSummaries"];
    queuedFollowUps: readonly OrchestrationQueuedFollowUp[] | undefined;
    followUpQueuePaused: boolean | undefined;
    thread: Thread;
  }
>();

function collectByIds<TKey extends string, TValue>(
  ids: readonly TKey[] | undefined,
  byId: Record<TKey, TValue> | undefined,
  emptyValue: TValue[],
): TValue[] {
  if (!ids || ids.length === 0 || !byId) {
    return emptyValue;
  }

  const cachedByRecord = collectedByIdsCache.get(ids);
  const cached = cachedByRecord?.get(byId);
  if (cached) {
    return cached as TValue[];
  }

  const nextValues = ids.flatMap((id) => {
    const value = byId[id];
    return value ? [value] : [];
  });
  const nextCachedByRecord = cachedByRecord ?? new WeakMap<object, readonly unknown[]>();
  nextCachedByRecord.set(byId, nextValues);
  if (!cachedByRecord) {
    collectedByIdsCache.set(ids, nextCachedByRecord);
  }
  return nextValues;
}

function selectThreadMessages(state: EnvironmentState, threadId: ThreadId): Thread["messages"] {
  const window = state.messageWindowByThreadId[threadId];
  if (!window) return EMPTY_MESSAGES;
  const messages = windowMessages(window);
  return messages.length === 0 ? EMPTY_MESSAGES : messages;
}

function selectThreadActivities(state: EnvironmentState, threadId: ThreadId): Thread["activities"] {
  return collectByIds(
    state.activityIdsByThreadId[threadId],
    state.activityByThreadId[threadId] ?? EMPTY_ACTIVITY_MAP,
    EMPTY_ACTIVITIES,
  );
}

function selectThreadProposedPlans(
  state: EnvironmentState,
  threadId: ThreadId,
): Thread["proposedPlans"] {
  return collectByIds(
    state.proposedPlanIdsByThreadId[threadId],
    state.proposedPlanByThreadId[threadId] ?? EMPTY_PROPOSED_PLAN_MAP,
    EMPTY_PROPOSED_PLANS,
  );
}

function selectThreadTurnDiffSummaries(
  state: EnvironmentState,
  threadId: ThreadId,
): Thread["turnDiffSummaries"] {
  return collectByIds(
    state.turnDiffIdsByThreadId[threadId],
    state.turnDiffSummaryByThreadId[threadId] ?? EMPTY_TURN_DIFF_MAP,
    EMPTY_TURN_DIFF_SUMMARIES,
  );
}

export function getThreadFromEnvironmentState(
  state: EnvironmentState,
  threadId: ThreadId,
): Thread | undefined {
  const shell = state.threadShellById[threadId];
  if (!shell) {
    return undefined;
  }

  const session = state.threadSessionById[threadId] ?? null;
  const turnState = state.threadTurnStateById[threadId];
  const messages = selectThreadMessages(state, threadId);
  const activities = selectThreadActivities(state, threadId);
  const pendingRequestRetentionTruncated =
    state.pendingRequestRetentionTruncatedByThreadId?.[threadId];
  const goal = state.threadGoalById?.[threadId];
  const proposedPlans = selectThreadProposedPlans(state, threadId);
  const turnDiffSummaries = selectThreadTurnDiffSummaries(state, threadId);
  const queuedFollowUps = state.queuedFollowUpsByThreadId?.[threadId];
  const followUpQueuePaused = state.followUpQueuePausedByThreadId?.[threadId];
  const cached = threadCache.get(shell);

  if (
    cached &&
    cached.session === session &&
    cached.turnState === turnState &&
    cached.messages === messages &&
    cached.activities === activities &&
    cached.pendingRequestRetentionTruncated === pendingRequestRetentionTruncated &&
    cached.goal === goal &&
    cached.proposedPlans === proposedPlans &&
    cached.turnDiffSummaries === turnDiffSummaries &&
    cached.queuedFollowUps === queuedFollowUps &&
    cached.followUpQueuePaused === followUpQueuePaused
  ) {
    return cached.thread;
  }

  const thread: Thread = {
    ...shell,
    session,
    latestTurn: turnState?.latestTurn ?? null,
    pendingSourceProposedPlan: turnState?.pendingSourceProposedPlan,
    messages,
    activities,
    pendingRequestRetentionTruncated,
    ...(goal !== undefined ? { goal } : {}),
    proposedPlans,
    turnDiffSummaries,
    ...(queuedFollowUps !== undefined && queuedFollowUps.length > 0 ? { queuedFollowUps } : {}),
    ...(followUpQueuePaused === true ? { followUpQueuePaused: true } : {}),
  };

  threadCache.set(shell, {
    session,
    turnState,
    messages,
    activities,
    pendingRequestRetentionTruncated,
    goal,
    proposedPlans,
    turnDiffSummaries,
    queuedFollowUps,
    followUpQueuePaused,
    thread,
  });

  return thread;
}
