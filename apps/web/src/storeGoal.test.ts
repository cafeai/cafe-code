import { scopeThreadRef } from "@cafecode/client-runtime";
import {
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadGoal,
  ThreadId,
  type OrchestrationEvent,
  type OrchestrationShellSnapshot,
  type OrchestrationThread,
  type OrchestrationThreadShell,
  type SubagentLimits,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";

import {
  applyOrchestrationEvent,
  applyShellEvent,
  evictServerThreadDetail,
  selectEnvironmentState,
  selectThreadByRef,
  selectThreadDetailHydratedByRef,
  selectThreadsAcrossEnvironments,
  selectThreadShellsAcrossEnvironments,
  setError,
  syncServerShellSnapshot,
  syncServerThreadDetail,
  type AppState,
} from "./store";

const decodeGoal = Schema.decodeUnknownSync(ProviderThreadGoal);

const localEnvironmentId = EnvironmentId.make("goal-local");
const remoteEnvironmentId = EnvironmentId.make("goal-remote");
const projectId = ProjectId.make("goal-project");
const threadId = ThreadId.make("goal-chat");
const createdAt = "2026-10-14T00:00:00.000Z";
const updatedAt = "2026-10-14T00:05:00.000Z";
const empty: AppState = {
  activeEnvironmentId: localEnvironmentId,
  environmentStateById: {},
};

interface ThreadMetadataInput {
  readonly id?: ThreadId;
  readonly title?: string;
  readonly updatedAt?: string;
  readonly subagentLimits?: SubagentLimits;
}

function makeGoal(
  overrides: {
    readonly threadId?: ThreadId;
    readonly objective?: string;
    readonly status?: ProviderThreadGoal["status"];
    readonly tokenBudget?: number | null;
    readonly tokensUsed?: number;
    readonly timeUsedSeconds?: number;
    readonly createdAt?: string;
    readonly updatedAt?: string;
  } = {},
): ProviderThreadGoal {
  return decodeGoal({
    threadId: overrides.threadId ?? threadId,
    objective: overrides.objective ?? "Finish the web goal store fix",
    status: overrides.status ?? "active",
    tokenBudget: overrides.tokenBudget !== undefined ? overrides.tokenBudget : 50_000,
    tokensUsed: overrides.tokensUsed ?? 1_200,
    timeUsedSeconds: overrides.timeUsedSeconds ?? 45,
    createdAt: overrides.createdAt ?? createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
  });
}

function makeMetadata(input: ThreadMetadataInput = {}) {
  return {
    id: input.id ?? threadId,
    projectId,
    title: input.title ?? "Goal thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    ...(input.subagentLimits !== undefined ? { subagentLimits: input.subagentLimits } : {}),
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt,
    updatedAt: input.updatedAt ?? createdAt,
    archivedAt: null,
    deletedAt: null,
    session: null,
  };
}

function makeShell(input: ThreadMetadataInput = {}): OrchestrationThreadShell {
  return {
    ...makeMetadata(input),
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
  };
}

function makeDetail(
  input: ThreadMetadataInput & {
    readonly goal?: ProviderThreadGoal | null;
    readonly omitGoal?: boolean;
  } = {},
): OrchestrationThread {
  return {
    ...makeMetadata(input),
    messages: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    ...(!input.omitGoal ? { goal: input.goal !== undefined ? input.goal : null } : {}),
  };
}

function makeShellSnapshot(
  threads: readonly OrchestrationThreadShell[],
  snapshotSequence: number,
): OrchestrationShellSnapshot {
  return {
    snapshotSequence,
    projects: [
      {
        id: projectId,
        title: "Goal Project",
        workspaceRoot: "/synthetic/goal-project",
        defaultModelSelection: null,
        scripts: [],
        createdAt,
        updatedAt: createdAt,
      },
    ],
    threads,
    updatedAt: createdAt,
  };
}

function makeGoalSyncedEvent(input: {
  readonly threadId?: ThreadId;
  readonly goal: ProviderThreadGoal | null;
  readonly sequence?: number;
  readonly occurredAt?: string;
}): Extract<OrchestrationEvent, { type: "thread.goal-synced" }> {
  const targetId = input.threadId ?? threadId;
  const sequence = input.sequence ?? 2;
  return {
    type: "thread.goal-synced",
    sequence,
    eventId: EventId.make(`goal-synced-${targetId}-${sequence}`),
    aggregateKind: "thread",
    aggregateId: targetId,
    occurredAt: input.occurredAt ?? updatedAt,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      threadId: targetId,
      goal: input.goal,
    },
  };
}

describe("web thread goal state (S22-001)", () => {
  it("preserves a schema-valid active goal across syncServerThreadDetail and thread.goal-synced via selectThreadsAcrossEnvironments", () => {
    const activeGoal = makeGoal();
    const ref = scopeThreadRef(localEnvironmentId, threadId);
    const hydrated = syncServerThreadDetail(
      empty,
      makeDetail({
        title: "Hydrated with active goal",
        goal: activeGoal,
      }),
      localEnvironmentId,
      1,
    );

    const hydratedAcross = selectThreadsAcrossEnvironments(hydrated);
    expect(hydratedAcross).toHaveLength(1);
    expect(hydratedAcross[0]?.title).toBe("Hydrated with active goal");
    expect(hydratedAcross[0]?.goal).toEqual(activeGoal);
    expect(selectThreadByRef(hydrated, ref)?.goal).toEqual(activeGoal);

    // Re-syncing an equal goal payload keeps both slice and derived thread references stable.
    const derivedBefore = selectThreadByRef(hydrated, ref);
    const goalSliceBefore = selectEnvironmentState(hydrated, localEnvironmentId).threadGoalById;
    const resynced = syncServerThreadDetail(
      hydrated,
      makeDetail({
        title: "Hydrated with active goal",
        goal: makeGoal(),
      }),
      localEnvironmentId,
      1,
    );
    expect(selectEnvironmentState(resynced, localEnvironmentId).threadGoalById).toBe(
      goalSliceBefore,
    );
    expect(selectThreadByRef(resynced, ref)).toBe(derivedBefore);

    // Updating the goal via thread.goal-synced propagates through selectThreadsAcrossEnvironments.
    const pausedGoal = makeGoal({
      status: "paused",
      tokensUsed: 4_500,
      timeUsedSeconds: 180,
      updatedAt,
    });
    const synced = applyOrchestrationEvent(
      hydrated,
      makeGoalSyncedEvent({ goal: pausedGoal, sequence: 2, occurredAt: updatedAt }),
      localEnvironmentId,
    );

    const syncedAcross = selectThreadsAcrossEnvironments(synced);
    expect(syncedAcross[0]?.updatedAt).toBe(updatedAt);
    expect(syncedAcross[0]?.goal).toEqual(pausedGoal);
    expect(selectThreadByRef(synced, ref)?.goal).toEqual(pausedGoal);

    // thread.goal-synced also populates goal directly on a shell-hydrated thread.
    const shellSeeded = syncServerShellSnapshot(
      empty,
      makeShellSnapshot([makeShell()], 1),
      localEnvironmentId,
    );
    expect(selectThreadsAcrossEnvironments(shellSeeded)[0]?.goal).toBeUndefined();
    const shellGoalSynced = applyOrchestrationEvent(
      shellSeeded,
      makeGoalSyncedEvent({ goal: activeGoal, sequence: 2, occurredAt: updatedAt }),
      localEnvironmentId,
    );
    expect(selectThreadsAcrossEnvironments(shellGoalSynced)[0]?.goal).toEqual(activeGoal);
  });

  it("handles replacement and explicit clear on both detail sync and thread.goal-synced, including same-timestamp cache invalidation", () => {
    const ref = scopeThreadRef(localEnvironmentId, threadId);
    const initialGoal = makeGoal({
      objective: "Initial objective",
      tokenBudget: 25_000,
      tokensUsed: 900,
      timeUsedSeconds: 30,
    });
    const hydrated = syncServerThreadDetail(
      empty,
      makeDetail({ goal: initialGoal, updatedAt: createdAt }),
      localEnvironmentId,
      1,
    );
    const initialDerived = selectThreadByRef(hydrated, ref);
    expect(initialDerived?.goal).toEqual(initialGoal);

    // Replace goal at the exact same occurredAt as shell.updatedAt so shell stays referentially equal.
    const replacementGoal = makeGoal({
      objective: "Replacement objective with reset accounting",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: "2026-10-14T00:01:00.000Z",
      updatedAt: "2026-10-14T00:01:00.000Z",
    });
    const replaced = applyOrchestrationEvent(
      hydrated,
      makeGoalSyncedEvent({ goal: replacementGoal, sequence: 2, occurredAt: createdAt }),
      localEnvironmentId,
    );
    expect(selectEnvironmentState(replaced, localEnvironmentId).threadShellById[threadId]).toBe(
      selectEnvironmentState(hydrated, localEnvironmentId).threadShellById[threadId],
    );
    const replacedDerived = selectThreadByRef(replaced, ref);
    expect(replacedDerived).not.toBe(initialDerived);
    expect(replacedDerived?.goal).toEqual(replacementGoal);
    expect(selectThreadsAcrossEnvironments(replaced)[0]?.goal).toEqual(replacementGoal);

    // Explicit clear via thread.goal-synced at the same timestamp must invalidate cache to null.
    const clearedByEvent = applyOrchestrationEvent(
      replaced,
      makeGoalSyncedEvent({ goal: null, sequence: 3, occurredAt: createdAt }),
      localEnvironmentId,
    );
    expect(
      selectEnvironmentState(clearedByEvent, localEnvironmentId).threadShellById[threadId],
    ).toBe(selectEnvironmentState(replaced, localEnvironmentId).threadShellById[threadId]);
    expect(selectThreadsAcrossEnvironments(clearedByEvent)[0]?.goal).toBeNull();
    expect(selectThreadByRef(clearedByEvent, ref)?.goal).toBeNull();

    // Detail sync can also replace an active goal and explicitly clear it (or normalize omitted legacy goal to null).
    const restoredByDetail = syncServerThreadDetail(
      clearedByEvent,
      makeDetail({ goal: replacementGoal, updatedAt }),
      localEnvironmentId,
      4,
    );
    expect(selectThreadsAcrossEnvironments(restoredByDetail)[0]?.goal).toEqual(replacementGoal);

    const clearedByDetail = syncServerThreadDetail(
      restoredByDetail,
      makeDetail({ goal: null, updatedAt }),
      localEnvironmentId,
      5,
    );
    expect(selectThreadsAcrossEnvironments(clearedByDetail)[0]?.goal).toBeNull();

    const clearedByLegacyDetail = syncServerThreadDetail(
      restoredByDetail,
      makeDetail({ omitGoal: true, updatedAt }),
      localEnvironmentId,
      6,
    );
    expect(selectThreadsAcrossEnvironments(clearedByLegacyDetail)[0]?.goal).toBeNull();
  });

  it("respects the shell/detail distinction across shell snapshots, shell upserts, and detail eviction", () => {
    const ref = scopeThreadRef(localEnvironmentId, threadId);
    const deletedId = ThreadId.make("goal-deleted-by-snapshot");
    const newerOmittedId = ThreadId.make("goal-newer-omitted");

    // Shell-only thread leaves goal undefined and never places goal on ThreadShell.
    const shellOnly = syncServerShellSnapshot(
      empty,
      makeShellSnapshot([makeShell()], 1),
      localEnvironmentId,
    );
    expect(selectThreadsAcrossEnvironments(shellOnly)[0]?.goal).toBeUndefined();
    expect("goal" in (selectThreadShellsAcrossEnvironments(shellOnly)[0] ?? {})).toBe(false);

    // Applying an unrelated local error update on a shell-only thread still keeps goal undefined.
    const shellWithLocalError = setError(shellOnly, ref, "Local validation error");
    expect(selectThreadByRef(shellWithLocalError, ref)?.goal).toBeUndefined();
    expect(selectEnvironmentState(shellWithLocalError, localEnvironmentId).threadGoalById).toEqual(
      {},
    );

    // Hydrate goals for live, deleted, and newer-omitted threads.
    const liveGoal = makeGoal({ threadId, objective: "Live thread goal" });
    const deletedGoal = makeGoal({ threadId: deletedId, objective: "Deleted thread goal" });
    const newerOmittedGoal = makeGoal({
      threadId: newerOmittedId,
      objective: "Newer omitted thread goal",
    });

    let state = syncServerThreadDetail(
      shellOnly,
      makeDetail({ id: threadId, goal: liveGoal }),
      localEnvironmentId,
      2,
    );
    state = syncServerThreadDetail(
      state,
      makeDetail({ id: deletedId, goal: deletedGoal }),
      localEnvironmentId,
      2,
    );
    state = syncServerThreadDetail(
      state,
      makeDetail({
        id: newerOmittedId,
        subagentLimits: { codex: 4 },
        goal: newerOmittedGoal,
      }),
      localEnvironmentId,
      10,
    );

    // A shell upsert updating title must preserve the hydrated goal.
    const afterShellUpsert = applyShellEvent(
      state,
      {
        kind: "thread-upserted",
        sequence: 3,
        thread: makeShell({ id: threadId, title: "Updated via shell stream" }),
      },
      localEnvironmentId,
    );
    expect(selectThreadByRef(afterShellUpsert, ref)?.title).toBe("Updated via shell stream");
    expect(selectThreadByRef(afterShellUpsert, ref)?.goal).toEqual(liveGoal);

    // A shell snapshot retains live + newer-omitted goals and prunes deleted threads.
    const afterShellSnapshot = syncServerShellSnapshot(
      afterShellUpsert,
      makeShellSnapshot([makeShell({ id: threadId, title: "Refreshed shell" })], 5),
      localEnvironmentId,
    );
    const snapshotEnv = selectEnvironmentState(afterShellSnapshot, localEnvironmentId);
    expect(snapshotEnv.threadGoalById).toEqual({
      [threadId]: liveGoal,
      [newerOmittedId]: newerOmittedGoal,
    });
    expect(selectThreadByRef(afterShellSnapshot, ref)?.goal).toEqual(liveGoal);
    expect(
      selectThreadByRef(afterShellSnapshot, scopeThreadRef(localEnvironmentId, newerOmittedId))
        ?.goal,
    ).toEqual(newerOmittedGoal);

    // Evicting thread detail releases the detail-only goal slice while keeping shell and sidebar.
    const evicted = evictServerThreadDetail(afterShellSnapshot, threadId, localEnvironmentId);
    expect(selectThreadDetailHydratedByRef(evicted, ref)).toBe(false);
    expect(selectThreadByRef(evicted, ref)?.goal).toBeUndefined();
    expect(selectEnvironmentState(evicted, localEnvironmentId).threadGoalById?.[threadId]).toBe(
      undefined,
    );
    expect(
      selectEnvironmentState(evicted, localEnvironmentId).threadShellById[threadId]?.title,
    ).toBe("Refreshed shell");
    expect(evictServerThreadDetail(evicted, threadId, localEnvironmentId)).toBe(evicted);

    // Rehydrating after eviction restores the fresh detail goal cleanly.
    const reopenedGoal = makeGoal({ objective: "Reopened goal", status: "complete" });
    const rehydrated = syncServerThreadDetail(
      evicted,
      makeDetail({ id: threadId, goal: reopenedGoal }),
      localEnvironmentId,
      11,
    );
    expect(
      selectThreadsAcrossEnvironments(rehydrated).find((thread) => thread.id === threadId)?.goal,
    ).toEqual(reopenedGoal);
  });

  it("resets goal to null on thread.created, thread.duplicated, and thread.forked without altering the source goal", () => {
    const sourceGoal = makeGoal({ objective: "Source provider goal" });
    const targetId = ThreadId.make("goal-copied-target");
    const targetShell = makeShell({ id: targetId, title: "Copied target" });

    for (const kind of ["thread.duplicated", "thread.forked"] as const) {
      let state = syncServerThreadDetail(
        empty,
        makeDetail({ id: threadId, goal: sourceGoal }),
        localEnvironmentId,
        1,
      );
      state = applyShellEvent(
        state,
        { kind: "thread-upserted", sequence: 2, thread: targetShell },
        localEnvironmentId,
      );
      // Even if target somehow held a prior goal, context duplication/fork resets it to null.
      state = applyOrchestrationEvent(
        state,
        makeGoalSyncedEvent({
          threadId: targetId,
          goal: makeGoal({ threadId: targetId, objective: "Stale target goal" }),
          sequence: 3,
        }),
        localEnvironmentId,
      );

      const copyEvent: OrchestrationEvent =
        kind === "thread.duplicated"
          ? {
              type: "thread.duplicated",
              sequence: 4,
              eventId: EventId.make(`dup-${kind}`),
              aggregateKind: "thread",
              aggregateId: targetId,
              occurredAt: updatedAt,
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              payload: {
                sourceThreadId: threadId,
                targetThreadId: targetId,
                duplicatedAt: updatedAt,
              },
            }
          : {
              type: "thread.forked",
              sequence: 4,
              eventId: EventId.make(`fork-${kind}`),
              aggregateKind: "thread",
              aggregateId: targetId,
              occurredAt: updatedAt,
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              payload: {
                sourceThreadId: threadId,
                targetThreadId: targetId,
                forkedAt: updatedAt,
              },
            };

      const copied = applyOrchestrationEvent(state, copyEvent, localEnvironmentId);
      expect(selectThreadByRef(copied, scopeThreadRef(localEnvironmentId, threadId))?.goal).toEqual(
        sourceGoal,
      );
      expect(
        selectThreadByRef(copied, scopeThreadRef(localEnvironmentId, targetId))?.goal,
      ).toBeNull();
    }

    // thread.created explicitly starts with goal: null.
    const createdId = ThreadId.make("goal-fresh-created");
    const created = applyOrchestrationEvent(
      empty,
      {
        type: "thread.created",
        sequence: 1,
        eventId: EventId.make("goal-created-1"),
        aggregateKind: "thread",
        aggregateId: createdId,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId: createdId,
          projectId,
          title: "Fresh thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt,
          updatedAt: createdAt,
        },
      },
      localEnvironmentId,
    );
    expect(selectThreadsAcrossEnvironments(created)[0]?.goal).toBeNull();
  });

  it("enforces exact thread/environment owner guards, delete watermarks, and preserves goal across unrelated events", () => {
    const activeGoal = makeGoal({ objective: "Local environment goal" });
    const remoteGoal = makeGoal({ objective: "Remote environment goal", status: "paused" });
    const foreignThreadId = ThreadId.make("goal-foreign-owner");

    // Cross-environment isolation for identical threadIds.
    let state = syncServerThreadDetail(
      empty,
      makeDetail({ id: threadId, subagentLimits: { codex: 3 }, goal: activeGoal }),
      localEnvironmentId,
      5,
    );
    state = syncServerThreadDetail(
      state,
      makeDetail({ id: threadId, goal: remoteGoal }),
      remoteEnvironmentId,
      1,
    );

    expect(selectThreadByRef(state, scopeThreadRef(localEnvironmentId, threadId))?.goal).toEqual(
      activeGoal,
    );
    expect(selectThreadByRef(state, scopeThreadRef(remoteEnvironmentId, threadId))?.goal).toEqual(
      remoteGoal,
    );
    expect(selectThreadsAcrossEnvironments(state).map((thread) => thread.goal)).toEqual([
      activeGoal,
      remoteGoal,
    ]);

    // Clearing local goal never touches remote environment's goal.
    const localCleared = applyOrchestrationEvent(
      state,
      makeGoalSyncedEvent({ goal: null, sequence: 6 }),
      localEnvironmentId,
    );
    expect(
      selectThreadByRef(localCleared, scopeThreadRef(localEnvironmentId, threadId))?.goal,
    ).toBeNull();
    expect(
      selectThreadByRef(localCleared, scopeThreadRef(remoteEnvironmentId, threadId))?.goal,
    ).toEqual(remoteGoal);

    // Foreign goal.threadId is rejected on thread.goal-synced without altering existing goal or updatedAt.
    const foreignEventRejected = applyOrchestrationEvent(
      state,
      makeGoalSyncedEvent({
        threadId,
        goal: makeGoal({ threadId: foreignThreadId, objective: "Spoofed goal" }),
        sequence: 7,
        occurredAt: "2026-10-14T00:09:00.000Z",
      }),
      localEnvironmentId,
    );
    expect(foreignEventRejected).toBe(state);

    // Foreign goal.threadId in syncServerThreadDetail fails closed to null.
    const foreignDetailId = ThreadId.make("goal-foreign-detail");
    const foreignDetailState = syncServerThreadDetail(
      state,
      makeDetail({
        id: foreignDetailId,
        goal: makeGoal({ threadId: foreignThreadId, objective: "Mismatched detail goal" }),
      }),
      localEnvironmentId,
      8,
    );
    expect(
      selectThreadByRef(foreignDetailState, scopeThreadRef(localEnvironmentId, foreignDetailId))
        ?.goal,
    ).toBeNull();

    // thread.goal-synced for an unknown thread is a no-op.
    const unknownEventState = applyOrchestrationEvent(
      state,
      makeGoalSyncedEvent({
        threadId: ThreadId.make("goal-unknown"),
        goal: makeGoal({ threadId: ThreadId.make("goal-unknown") }),
        sequence: 9,
      }),
      localEnvironmentId,
    );
    expect(unknownEventState).toBe(state);

    // Unrelated thread updates preserve active goal.
    const afterMetaUpdate = applyOrchestrationEvent(
      state,
      {
        type: "thread.meta-updated",
        sequence: 6,
        eventId: EventId.make("goal-meta-6"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: updatedAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId,
          title: "Renamed while goal active",
          updatedAt,
        },
      },
      localEnvironmentId,
    );
    expect(
      selectThreadByRef(afterMetaUpdate, scopeThreadRef(localEnvironmentId, threadId))?.goal,
    ).toEqual(activeGoal);

    // Stale thread.deleted and shell thread-removed (below policy watermark 5) preserve threadGoalById.
    const staleDeleted = applyOrchestrationEvent(
      state,
      {
        type: "thread.deleted",
        sequence: 4,
        eventId: EventId.make("goal-stale-delete-4"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: updatedAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId,
          deletedAt: updatedAt,
        },
      },
      localEnvironmentId,
    );
    expect(staleDeleted).toBe(state);
    expect(
      selectEnvironmentState(staleDeleted, localEnvironmentId).threadGoalById?.[threadId],
    ).toEqual(activeGoal);

    const staleShellRemoved = applyShellEvent(
      state,
      { kind: "thread-removed", sequence: 4, threadId },
      localEnvironmentId,
    );
    expect(staleShellRemoved).toBe(state);

    // Authoritative delete/remove cleans up threadGoalById without touching other environments.
    const deleted = applyOrchestrationEvent(
      state,
      {
        type: "thread.deleted",
        sequence: 10,
        eventId: EventId.make("goal-delete-10"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: updatedAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId,
          deletedAt: updatedAt,
        },
      },
      localEnvironmentId,
    );
    expect(selectEnvironmentState(deleted, localEnvironmentId).threadGoalById).toEqual({});
    expect(selectThreadByRef(deleted, scopeThreadRef(remoteEnvironmentId, threadId))?.goal).toEqual(
      remoteGoal,
    );

    const shellRemoved = applyShellEvent(
      state,
      { kind: "thread-removed", sequence: 10, threadId },
      localEnvironmentId,
    );
    expect(selectEnvironmentState(shellRemoved, localEnvironmentId).threadGoalById).toEqual({});
  });
});
