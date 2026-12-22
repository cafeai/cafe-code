import { createMessageWindow, windowMessageById } from "./messageWindow";
import { scopeProjectRef, scopeThreadRef } from "@cafecode/client-runtime";
import {
  CheckpointRef,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  EventId,
  FollowUpQueueItemId,
  CommandId,
  MessageId,
  MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  SubagentRuntimeId,
  ThreadId,
  ThreadGroupId,
  TurnId,
  type OrchestrationEvent,
  type OrchestrationQueuedFollowUp,
  type OrchestrationSession,
  type OrchestrationShellSnapshot,
  type OrchestrationShellStreamEvent,
  type OrchestrationThread,
  type OrchestrationThreadShell,
  type SubagentLimits,
} from "@cafecode/contracts";
import { describe, expect, it } from "vitest";

import {
  applyShellEvent,
  applyOrchestrationEvent,
  applyOrchestrationEvents,
  evictServerThreadDetail,
  removeEnvironmentState,
  selectBootstrapCompleteForEnvironment,
  selectEnvironmentState,
  selectProjectsAcrossEnvironments,
  selectSidebarThreadsAcrossEnvironments,
  selectSidebarThreadsForProjectRef,
  selectThreadByRef,
  selectThreadDetailHydratedByRef,
  selectThreadExistsByRef,
  setError,
  selectThreadsAcrossEnvironments,
  syncServerShellSnapshot,
  syncServerThreadDetail,
  type AppState,
  type EnvironmentState,
} from "./store";
import {
  deriveActiveSubagentWorkEntries,
  derivePendingApprovals,
  derivePendingUserInputs,
  deriveSubagentWorkEntries,
} from "./session-logic";
import { deriveWorkflowTasks } from "./workflowTaskActivity";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE, type Thread } from "./types";
import { threadForkPrefix } from "./lib/threadForkPrefix";
import { deriveCodexRecoveryPresentation } from "./codexRecovery";

const localEnvironmentId = EnvironmentId.make("environment-local");
const remoteEnvironmentId = EnvironmentId.make("environment-remote");

describe("thread organization updates", () => {
  it("keeps detail membership and labels current without changing chat work state", () => {
    const source = makeThread();
    let state = makeState(source);
    const initial = localEnvironmentStateOf(state);
    const provenance = { creationPath: "cafe-ui" as const, recordedAt: source.createdAt };
    state = withActiveEnvironmentState({
      ...initial,
      threadOrganizationById: {
        [source.id]: { groupId: null, origin: null, description: "Purpose", provenance },
      },
    });
    const before = localEnvironmentStateOf(state);
    const origin = {
      classification: "agent" as const,
      source: "user" as const,
      updatedAt: source.createdAt,
    };
    for (const [index, groupId] of [ThreadGroupId.make("destination"), null].entries()) {
      state = applyOrchestrationEvent(
        state,
        {
          type: "thread.metadata-updated",
          sequence: index + 1,
          eventId: EventId.make(`organization-${index}`),
          aggregateKind: "thread",
          aggregateId: source.id,
          commandId: CommandId.make(`organization-${index}`),
          causationEventId: null,
          correlationId: null,
          occurredAt: source.createdAt,
          metadata: {},
          payload: {
            threadId: source.id,
            groupId,
            ...(index === 0 ? { origin } : {}),
            updatedAt: source.createdAt,
          },
        },
        localEnvironmentId,
      );
      const after = localEnvironmentStateOf(state);
      expect(after.threadOrganizationById?.[source.id]).toEqual({
        groupId,
        origin,
        description: "Purpose",
        provenance,
      });
      expect(after.threadSessionById).toBe(before.threadSessionById);
      expect(after.threadTurnStateById).toBe(before.threadTurnStateById);
      expect(after.messageWindowByThreadId).toBe(before.messageWindowByThreadId);
      expect(after.activityByThreadId).toBe(before.activityByThreadId);
      expect(after.threadShellById).toBe(before.threadShellById);
    }
  });

  it("prunes stale threadOrganizationById entries on shell snapshot sync while retaining live and newer omitted threads", () => {
    const retained = makeThread({ id: ThreadId.make("org-retained") });
    const deleted = makeThread({ id: ThreadId.make("org-deleted") });
    const newerOmitted = makeThread({ id: ThreadId.make("org-newer-omitted") });
    const retainedOrg = {
      groupId: null,
      origin: null,
      description: "Retained purpose",
      provenance: { creationPath: "cafe-ui" as const, recordedAt: retained.createdAt },
    };
    const deletedOrg = {
      groupId: null,
      origin: null,
      description: "Deleted purpose",
      provenance: { creationPath: "cafe-ui" as const, recordedAt: deleted.createdAt },
    };
    const newerOmittedOrg = {
      groupId: null,
      origin: null,
      description: "Newer omitted purpose",
      provenance: { creationPath: "cafe-ui" as const, recordedAt: newerOmitted.createdAt },
    };

    const base = makeState(retained);
    const initialEnv = localEnvironmentStateOf(base);
    const populatedState = withActiveEnvironmentState({
      ...initialEnv,
      threadShellById: {
        ...initialEnv.threadShellById,
        [deleted.id]: { ...initialEnv.threadShellById[retained.id]!, id: deleted.id },
        [newerOmitted.id]: { ...initialEnv.threadShellById[retained.id]!, id: newerOmitted.id },
      },
      subagentPolicySequenceByThreadId: {
        [newerOmitted.id]: 10,
      },
      threadOrganizationById: {
        [retained.id]: retainedOrg,
        [deleted.id]: deletedOrg,
        [newerOmitted.id]: newerOmittedOrg,
      },
    });

    const snapshot: OrchestrationShellSnapshot = {
      snapshotSequence: 5,
      projects: [
        {
          id: retained.projectId!,
          title: "Project",
          workspaceRoot: "/tmp/project",
          defaultModelSelection: null,
          scripts: [],
          createdAt: retained.createdAt,
          updatedAt: retained.createdAt,
        },
      ],
      threads: [
        {
          id: retained.id,
          projectId: retained.projectId!,
          title: retained.title,
          modelSelection: retained.modelSelection,
          runtimeMode: retained.runtimeMode,
          interactionMode: retained.interactionMode,
          branch: retained.branch,
          worktreePath: retained.worktreePath,
          latestTurn: retained.latestTurn,
          createdAt: retained.createdAt,
          updatedAt: retained.createdAt,
          archivedAt: null,
          deletedAt: null,
          session: null,
          latestUserMessageAt: null,
          hasPendingApprovals: false,
          hasPendingUserInput: false,
          hasActionableProposedPlan: false,
        },
      ],
      updatedAt: retained.createdAt,
    };

    const after = localEnvironmentStateOf(
      syncServerShellSnapshot(populatedState, snapshot, localEnvironmentId),
    );
    expect(after.threadOrganizationById).toEqual({
      [retained.id]: retainedOrg,
      [newerOmitted.id]: newerOmittedOrg,
    });
  });
});

function withActiveEnvironmentState(
  environmentState: EnvironmentState,
  overrides: Partial<AppState & EnvironmentState> = {},
): AppState {
  const {
    activeEnvironmentId: overrideActiveEnvironmentId,
    environmentStateById: overrideEnvironmentStateById,
    ...environmentOverrides
  } = overrides;
  const activeEnvironmentId = overrideActiveEnvironmentId ?? localEnvironmentId;
  const mergedEnvironmentState = {
    ...environmentState,
    ...environmentOverrides,
  };
  const environmentStateById =
    overrideEnvironmentStateById ??
    (activeEnvironmentId
      ? {
          [activeEnvironmentId]: mergedEnvironmentState,
        }
      : {});

  return {
    activeEnvironmentId,
    environmentStateById,
  };
}

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: ThreadId.make("thread-1"),
    environmentId: localEnvironmentId,
    codexThreadId: null,
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    session: null,
    messages: [],
    turnDiffSummaries: [],
    activities: [],
    proposedPlans: [],
    error: null,
    createdAt: "2026-02-13T00:00:00.000Z",
    archivedAt: null,
    latestTurn: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  };
}

function makeTurnConfigurationActivity(input: {
  readonly id: string;
  readonly turnId: TurnId;
  readonly sequence?: number;
  readonly createdAt?: string;
  readonly providerDisplayName?: string;
}): Thread["activities"][number] {
  return {
    id: EventId.make(input.id),
    tone: "info",
    kind: "provider.turn.configuration",
    summary: "Turn accepted",
    turnId: input.turnId,
    sequence: input.sequence ?? 1,
    createdAt: input.createdAt ?? "2026-02-27T00:00:01.000Z",
    payload: {
      turnConfiguration: {
        version: 1,
        provider: "codex",
        providerInstanceId: "codex_personal",
        providerDisplayName: input.providerDisplayName ?? "Codex Personal",
        model: "gpt-6.1-sol",
        modelDisplayName: "GPT-6.1 Sol",
        effort: "ultra",
        fastMode: true,
        runtimeMode: "full-access",
        interactionMode: "default",
        settingsSource: "submitted",
      },
    },
  };
}

function makeState(thread: Thread): AppState {
  const projectId = ProjectId.make("project-1");
  const project = {
    id: projectId,
    environmentId: thread.environmentId,
    name: "Project",
    cwd: "/tmp/project",
    defaultModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    createdAt: "2026-02-13T00:00:00.000Z",
    updatedAt: "2026-02-13T00:00:00.000Z",
    scripts: [],
  };
  const threadIdsByProjectId: EnvironmentState["threadIdsByProjectId"] =
    thread.projectId === null
      ? {}
      : {
          [thread.projectId]: [thread.id],
        };
  const environmentState = {
    projectIds: [projectId],
    projectById: {
      [projectId]: project,
    },
    threadIds: [thread.id],
    threadIdsByProjectId,
    threadShellById: {
      [thread.id]: {
        id: thread.id,
        environmentId: thread.environmentId,
        codexThreadId: thread.codexThreadId,
        projectId: thread.projectId,
        title: thread.title,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        subagentLimits: thread.subagentLimits,
        error: thread.error,
        codexContextWindowOverride: thread.codexContextWindowOverride,
        codexPostTurnPercent: thread.codexPostTurnPercent,
        createdAt: thread.createdAt,
        archivedAt: thread.archivedAt,
        updatedAt: thread.updatedAt,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
      },
    },
    threadSessionById: {
      [thread.id]: thread.session,
    },
    threadTurnStateById: {
      [thread.id]: {
        latestTurn: thread.latestTurn,
        ...(thread.pendingSourceProposedPlan
          ? { pendingSourceProposedPlan: thread.pendingSourceProposedPlan }
          : {}),
      },
    },
    messageWindowByThreadId: { [thread.id]: createMessageWindow(thread.messages) },
    activityIdsByThreadId: {
      [thread.id]: thread.activities.map((activity) => activity.id),
    },
    activityByThreadId: {
      [thread.id]: Object.fromEntries(
        thread.activities.map((activity) => [activity.id, activity] as const),
      ) as EnvironmentState["activityByThreadId"][ThreadId],
    },
    pendingRequestRetentionTruncatedByThreadId: {
      [thread.id]: thread.pendingRequestRetentionTruncated,
    },
    proposedPlanIdsByThreadId: {
      [thread.id]: thread.proposedPlans.map((plan) => plan.id),
    },
    proposedPlanByThreadId: {
      [thread.id]: Object.fromEntries(
        thread.proposedPlans.map((plan) => [plan.id, plan] as const),
      ) as EnvironmentState["proposedPlanByThreadId"][ThreadId],
    },
    turnDiffIdsByThreadId: {
      [thread.id]: thread.turnDiffSummaries.map((summary) => summary.turnId),
    },
    turnDiffSummaryByThreadId: {
      [thread.id]: Object.fromEntries(
        thread.turnDiffSummaries.map((summary) => [summary.turnId, summary] as const),
      ) as EnvironmentState["turnDiffSummaryByThreadId"][ThreadId],
    },
    sidebarThreadSummaryById: {},
    bootstrapComplete: true,
  };
  return withActiveEnvironmentState(environmentState, {
    activeEnvironmentId: thread.environmentId,
  });
}

function makeEmptyState(overrides: Partial<AppState & EnvironmentState> = {}): AppState {
  const environmentState: EnvironmentState = {
    projectIds: [],
    projectById: {},
    threadIds: [],
    threadIdsByProjectId: {},
    threadShellById: {},
    threadSessionById: {},
    threadTurnStateById: {},
    messageWindowByThreadId: {},
    activityIdsByThreadId: {},
    activityByThreadId: {},
    proposedPlanIdsByThreadId: {},
    proposedPlanByThreadId: {},
    turnDiffIdsByThreadId: {},
    turnDiffSummaryByThreadId: {},
    sidebarThreadSummaryById: {},
    bootstrapComplete: true,
  };
  return withActiveEnvironmentState(environmentState, overrides);
}

function localEnvironmentStateOf(state: AppState): EnvironmentState {
  return selectEnvironmentState(state, localEnvironmentId);
}

function environmentStateOf(state: AppState, environmentId: EnvironmentId): EnvironmentState {
  return selectEnvironmentState(state, environmentId);
}

function projectsOf(state: AppState) {
  return selectProjectsAcrossEnvironments(state);
}

function threadsOf(state: AppState) {
  return selectThreadsAcrossEnvironments(state);
}

describe("selected native message fork projection", () => {
  it.each([0, 1, 2, 3])(
    "retains exactly the inclusive message prefix at %s without later task/checkpoint state",
    (index) => {
      const turn1 = TurnId.make("first");
      const turn2 = TurnId.make("second");
      const at = "2026-10-05T00:00:00.000Z";
      const source = makeThread({
        messages: ["user", "assistant", "assistant", "assistant"].map((role, i) => ({
          id: MessageId.make(`message-${i}`),
          role: role as "user" | "assistant",
          text: `text-${i}`,
          turnId: i < 3 ? turn1 : turn2,
          createdAt: at,
          completedAt: at,
          streaming: false,
        })),
        turnDiffSummaries: [turn1, turn2].map((turnId, i) => ({
          turnId,
          checkpointTurnCount: i + 1,
          assistantMessageId: MessageId.make(`message-${i === 0 ? 2 : 3}`),
          completedAt: at,
          files: [],
        })),
        activities: [
          ...[turn1, turn2].map((turnId, i) =>
            makeTurnConfigurationActivity({ id: `activity-${i}`, turnId }),
          ),
          ...["approval.requested", "user-input.requested"].map((kind) => ({
            ...makeTurnConfigurationActivity({ id: kind, turnId: turn1 }),
            kind,
          })),
        ],
      });
      const before = JSON.stringify(source);
      const includesCompleteTurn = index >= 2;
      const prefix = threadForkPrefix(
        source,
        {
          sourceMessageId: MessageId.make(`message-${index}`),
          turnId: index < 3 ? turn1 : turn2,
          retainedTurnCount: index < 3 ? 1 : 2,
          includesCompleteTurn,
        },
        source.messages.slice(0, index + 1).map((message) => message.id),
      );
      expect(prefix?.messages.map((message) => message.id)).toEqual(
        source.messages.slice(0, index + 1).map((message) => message.id),
      );
      expect(prefix?.turnDiffSummaries).toHaveLength(index < 2 ? 0 : index === 2 ? 1 : 2);
      expect(prefix?.activities).toHaveLength(index < 2 ? 0 : index === 2 ? 1 : 2);
      expect(prefix?.latestTurn?.state).toBe("interrupted");
      expect(JSON.stringify(source)).toBe(before);
      expect(
        threadForkPrefix(
          source,
          {
            sourceMessageId: MessageId.make("absent"),
            turnId: turn1,
            retainedTurnCount: 1,
            includesCompleteTurn: true,
          },
          [],
        ),
      ).toBeNull();
      // Same-clock rows can sort lexically before the selected message despite
      // being later natively. The event's proven membership excludes that row.
      const outOfOrder = {
        ...source,
        messages: [source.messages[3]!, ...source.messages.slice(0, 3)],
      };
      expect(
        threadForkPrefix(
          outOfOrder,
          {
            sourceMessageId: source.messages[1]!.id,
            turnId: turn1,
            retainedTurnCount: 1,
            includesCompleteTurn: false,
          },
          [source.messages[0]!.id, source.messages[1]!.id],
        )?.messages.map((message) => message.id),
      ).toEqual([source.messages[0]!.id, source.messages[1]!.id]);
    },
  );
});

describe("thread context override copying", () => {
  it.each(["thread.duplicated", "thread.forked"] as const)(
    "copies requested numeric/reset intent through %s, never materialized session evidence",
    (kind) => {
      for (const [value, percent] of [
        [500_000, 50],
        [500_000, 0],
        [null, null],
      ] as const) {
        const source = makeThread({
          codexContextWindowOverride: value,
          codexPostTurnPercent: percent,
          messages: [
            {
              id: MessageId.make("source-failed-input"),
              role: "user",
              text: "Exact source input",
              turnId: null,
              originatingTurn: { turnId: TurnId.make("source-failed-turn"), state: "error" },
              createdAt: "2026-02-13T00:00:00.000Z",
              streaming: false,
            },
          ],
          session: {
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            codexContextWindowOverride: 700_000,
            status: "ready",
            orchestrationStatus: "ready",
            createdAt: "2026-02-13T00:00:00.000Z",
            updatedAt: "2026-02-13T00:00:00.000Z",
          },
        });
        const targetId = ThreadId.make("target-context-chat");
        const target = {
          ...source,
          id: targetId,
          title: "Copied chat",
          session: null,
          codexContextWindowOverride: value,
          codexPostTurnPercent: percent,
          updatedAt: source.createdAt,
          deletedAt: null,
          latestUserMessageAt: null,
          hasPendingApprovals: false,
          hasPendingUserInput: false,
          hasActionableProposedPlan: false,
        };
        const state = applyShellEvent(
          makeState(source),
          { kind: "thread-upserted", sequence: 1, thread: target },
          localEnvironmentId,
        );
        const payload = { sourceThreadId: source.id, targetThreadId: targetId };
        const event =
          kind === "thread.duplicated"
            ? makeEvent(kind, { ...payload, duplicatedAt: source.createdAt })
            : makeEvent(kind, { ...payload, forkedAt: source.createdAt });
        const copied = selectThreadByRef(
          applyOrchestrationEvent(state, { ...event, sequence: 2 }, localEnvironmentId),
          scopeThreadRef(localEnvironmentId, targetId),
        );
        expect(copied?.codexContextWindowOverride).toBe(value);
        expect(copied?.codexPostTurnPercent).toBe(percent);
        expect(copied?.session).toBeNull();
        expect(copied?.messages[0]?.originatingTurn).toEqual({
          turnId: `copy:${targetId}:source-failed-turn`,
          state: "error",
        });
        // A newer target choice is not undone by history-copy delivery, even
        // when source history still carries the original context preference.
        const newer = applyShellEvent(
          state,
          {
            kind: "thread-upserted",
            sequence: 3,
            thread: { ...target, codexContextWindowOverride: 900_000, codexPostTurnPercent: 90 },
          },
          localEnvironmentId,
        );
        expect(
          selectThreadByRef(
            applyOrchestrationEvent(newer, { ...event, sequence: 2 }, localEnvironmentId),
            scopeThreadRef(localEnvironmentId, targetId),
          ),
        ).toMatchObject({ codexContextWindowOverride: 900_000, codexPostTurnPercent: 90 });
      }
    },
  );
});

describe("thread concurrency projection", () => {
  it.each(["thread.duplicated", "thread.forked"] as const)(
    "copies both driver choices and explicit reset through %s without copying session evidence",
    (kind) => {
      for (const limits of [{ codex: 12, claude: 20 }, {}]) {
        const source = makeThread({ subagentLimits: limits });
        const targetId = ThreadId.make("target-limit-chat");
        const target = {
          id: targetId,
          projectId: source.projectId,
          title: "Copied chat",
          modelSelection: source.modelSelection,
          runtimeMode: source.runtimeMode,
          interactionMode: source.interactionMode,
          // The authoritative created/copied shell already carries the copied
          // policy. A later context-copy event must not replace newer evidence.
          subagentLimits: { ...limits },
          branch: null,
          worktreePath: null,
          latestTurn: null,
          createdAt: source.createdAt,
          updatedAt: source.createdAt,
          archivedAt: null,
          deletedAt: null,
          session: null,
          latestUserMessageAt: null,
          hasPendingApprovals: false,
          hasPendingUserInput: false,
          hasActionableProposedPlan: false,
        };
        const state = applyShellEvent(
          makeState(source),
          { kind: "thread-upserted", sequence: 1, thread: target },
          localEnvironmentId,
        );
        const payload = { sourceThreadId: source.id, targetThreadId: targetId };
        const event =
          kind === "thread.duplicated"
            ? makeEvent(kind, { ...payload, duplicatedAt: source.createdAt })
            : makeEvent(kind, { ...payload, forkedAt: source.createdAt });
        const copied = selectThreadByRef(
          applyOrchestrationEvent(state, event, localEnvironmentId),
          scopeThreadRef(localEnvironmentId, targetId),
        );
        expect(copied?.subagentLimits).toEqual(limits);
        expect(copied?.session).toBeNull();
        expect(copied?.subagentLimits).not.toBe(limits);
      }
    },
  );

  it("round-trips desired policy and explicit reset independently from configured session evidence", () => {
    const thread = makeThread();
    let state = applyOrchestrationEvent(
      makeState(thread),
      makeEvent("thread.meta-updated", {
        threadId: thread.id,
        subagentLimits: { codex: 12, claude: 20 },
        updatedAt: "2026-10-03T00:00:00.000Z",
      }),
      localEnvironmentId,
    );
    expect(threadsOf(state)[0]?.subagentLimits).toEqual({ codex: 12, claude: 20 });
    state = applyOrchestrationEvent(
      state,
      makeEvent("thread.session-set", {
        threadId: thread.id,
        session: {
          threadId: thread.id,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          maxConcurrentSubagents: 3,
          updatedAt: "2026-10-03T00:00:01.000Z",
        },
      }),
      localEnvironmentId,
    );
    expect(threadsOf(state)[0]?.session?.maxConcurrentSubagents).toBe(3);
    expect(threadsOf(state)[0]?.subagentLimits).toEqual({ codex: 12, claude: 20 });
    state = applyOrchestrationEvent(
      state,
      {
        ...makeEvent("thread.meta-updated", {
          threadId: thread.id,
          subagentLimits: {},
          updatedAt: "2026-10-03T00:00:02.000Z",
        }),
        sequence: 2,
      },
      localEnvironmentId,
    );
    expect(threadsOf(state)[0]?.subagentLimits).toEqual({});
    expect(threadsOf(state)[0]?.session?.maxConcurrentSubagents).toBe(3);
    state = applyOrchestrationEvent(
      state,
      makeEvent("thread.meta-updated", {
        threadId: thread.id,
        title: "Renamed",
        updatedAt: "2026-10-03T00:00:03.000Z",
      }),
      localEnvironmentId,
    );
    expect(threadsOf(state)[0]?.subagentLimits).toEqual({});
  });

  it("refreshes native runtime evidence and preserves omissions only inside the same account", () => {
    const thread = makeThread();
    let state = makeState(thread);
    const runtimeA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const runtimeB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const setSession = (
      sequence: number,
      runtimeId: string | null | undefined,
      account = "codex",
    ) => {
      state = applyOrchestrationEvent(
        state,
        makeEvent(
          "thread.session-set",
          {
            threadId: thread.id,
            session: {
              threadId: thread.id,
              providerName: "codex",
              providerInstanceId: ProviderInstanceId.make(account),
              status: "ready",
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              // Hold the timestamp fixed: a generation-only update still must
              // invalidate the immutable renderer session/summary cache.
              updatedAt: "2026-10-04T00:00:00.000Z",
              ...(runtimeId !== undefined ? { subagentRuntimeId: runtimeId } : {}),
            },
          },
          { sequence },
        ),
        localEnvironmentId,
      );
    };
    setSession(1, runtimeA);
    expect(threadsOf(state)[0]?.session?.subagentRuntimeId).toBe(runtimeA);
    setSession(2, runtimeB);
    expect(threadsOf(state)[0]?.session?.subagentRuntimeId).toBe(runtimeB);
    setSession(3, undefined);
    expect(threadsOf(state)[0]?.session?.subagentRuntimeId).toBe(runtimeB);
    setSession(4, null);
    expect(threadsOf(state)[0]?.session?.subagentRuntimeId).toBeNull();
    setSession(5, runtimeA);
    setSession(6, undefined, "codex-other");
    expect(threadsOf(state)[0]?.session?.subagentRuntimeId).toBeUndefined();
  });

  it.each([null, undefined])(
    "clears old runtime evidence from an authoritative %s snapshot",
    (runtimeId) => {
      const thread = makeThread({
        session: {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "ready",
          orchestrationStatus: "ready",
          createdAt: "2026-10-04T00:00:00.000Z",
          updatedAt: "2026-10-04T00:00:00.000Z",
          subagentRuntimeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
      });
      const state = syncServerThreadDetail(
        makeState(thread),
        {
          id: thread.id,
          projectId: thread.projectId,
          title: thread.title,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          branch: thread.branch,
          worktreePath: thread.worktreePath,
          latestTurn: null,
          createdAt: thread.createdAt,
          updatedAt: "2026-10-04T00:00:00.000Z",
          archivedAt: null,
          deletedAt: null,
          messages: [],
          proposedPlans: [],
          activities: [],
          checkpoints: [],
          goal: null,
          session: {
            threadId: thread.id,
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            status: "ready",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: "2026-10-04T00:00:00.000Z",
            ...(runtimeId !== undefined ? { subagentRuntimeId: runtimeId } : {}),
          },
        },
        localEnvironmentId,
        10,
      );
      expect(threadsOf(state)[0]?.session?.subagentRuntimeId).toBe(runtimeId);
    },
  );

  it("projects actual compaction request proof and conserves only partial lifecycle omissions under the exact known owner", () => {
    const thread = makeThread();
    let state = makeState(thread);
    const runtimeA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const runtimeB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const setSession = (
      sequence: number,
      request: number | null | undefined,
      runtimeId: string | undefined,
      account = "codex",
    ) => {
      state = applyOrchestrationEvent(
        state,
        makeEvent(
          "thread.session-set",
          {
            threadId: thread.id,
            session: {
              threadId: thread.id,
              providerName: "codex",
              providerInstanceId: ProviderInstanceId.make(account),
              status: "ready",
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              codexContextWindowOverride: 800_000,
              // A proof-only update with unchanged timestamp must invalidate the
              // renderer's session equality cache independently from its context.
              updatedAt: "2026-10-14T00:00:00.000Z",
              ...(runtimeId !== undefined ? { subagentRuntimeId: runtimeId } : {}),
              ...(request !== undefined ? { codexAutoCompactTokenLimit: request } : {}),
            },
          },
          { sequence },
        ),
        localEnvironmentId,
      );
    };
    setSession(1, 800_000, runtimeA);
    expect(threadsOf(state)[0]?.session?.codexAutoCompactTokenLimit).toBe(800_000);
    setSession(2, 150_000, runtimeA);
    expect(threadsOf(state)[0]?.session?.codexAutoCompactTokenLimit).toBe(150_000);
    setSession(3, undefined, undefined);
    expect(threadsOf(state)[0]?.session?.codexAutoCompactTokenLimit).toBe(150_000);
    setSession(4, undefined, runtimeA);
    expect(threadsOf(state)[0]?.session?.codexAutoCompactTokenLimit).toBeUndefined();
    setSession(5, null, runtimeB);
    expect(threadsOf(state)[0]?.session?.codexAutoCompactTokenLimit).toBeNull();
    setSession(6, 800_000, runtimeA);
    setSession(7, undefined, runtimeA, "codex-other");
    expect(threadsOf(state)[0]?.session?.codexAutoCompactTokenLimit).toBeUndefined();
    setSession(8, 800_000, runtimeA);
    setSession(9, undefined, runtimeB);
    expect(threadsOf(state)[0]?.session?.codexAutoCompactTokenLimit).toBeUndefined();
  });

  it.each([null, undefined])(
    "never fills authoritative snapshot compaction proof %s from a saved800K preference",
    (request) => {
      const thread = makeThread({
        codexContextWindowOverride: 800_000,
        session: {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "ready",
          orchestrationStatus: "ready",
          createdAt: "2026-10-14T00:00:00.000Z",
          updatedAt: "2026-10-14T00:00:00.000Z",
          codexContextWindowOverride: 800_000,
          codexAutoCompactTokenLimit: 800_000,
          subagentRuntimeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
      });
      const state = syncServerThreadDetail(
        makeState(thread),
        {
          id: thread.id,
          projectId: thread.projectId,
          title: thread.title,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          branch: thread.branch,
          worktreePath: thread.worktreePath,
          latestTurn: null,
          createdAt: thread.createdAt,
          updatedAt: "2026-10-14T00:00:00.000Z",
          archivedAt: null,
          deletedAt: null,
          messages: [],
          proposedPlans: [],
          activities: [],
          checkpoints: [],
          goal: null,
          codexContextWindowOverride: 800_000,
          session: {
            threadId: thread.id,
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            status: "ready",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: "2026-10-14T00:00:00.000Z",
            codexContextWindowOverride: 800_000,
            subagentRuntimeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            ...(request !== undefined ? { codexAutoCompactTokenLimit: request } : {}),
          },
        },
        localEnvironmentId,
        10,
      );
      expect(threadsOf(state)[0]?.session?.codexAutoCompactTokenLimit).toBe(request);
      expect(threadsOf(state)[0]?.codexContextWindowOverride).toBe(800_000);
    },
  );
});

describe("bootstrap selectors", () => {
  it("reads bootstrap completion for an explicit environment", () => {
    const bootstrappedEnvironment = selectEnvironmentState(
      makeEmptyState({ bootstrapComplete: true }),
      localEnvironmentId,
    );
    const pendingEnvironment = selectEnvironmentState(
      makeEmptyState({ bootstrapComplete: false }),
      localEnvironmentId,
    );
    const state: AppState = {
      activeEnvironmentId: localEnvironmentId,
      environmentStateById: {
        [localEnvironmentId]: bootstrappedEnvironment,
        [remoteEnvironmentId]: pendingEnvironment,
      },
    };

    expect(selectBootstrapCompleteForEnvironment(state, localEnvironmentId)).toBe(true);
    expect(selectBootstrapCompleteForEnvironment(state, remoteEnvironmentId)).toBe(false);
    expect(selectBootstrapCompleteForEnvironment(state, null)).toBe(false);
    expect(selectBootstrapCompleteForEnvironment(state, EnvironmentId.make("missing"))).toBe(false);
  });
});

function makeEvent<T extends OrchestrationEvent["type"]>(
  type: T,
  payload: Extract<OrchestrationEvent, { type: T }>["payload"],
  overrides: Partial<Extract<OrchestrationEvent, { type: T }>> = {},
): Extract<OrchestrationEvent, { type: T }> {
  const sequence = overrides.sequence ?? 1;
  return {
    sequence,
    eventId: EventId.make(`event-${sequence}`),
    aggregateKind: "thread",
    aggregateId:
      "threadId" in payload
        ? payload.threadId
        : "projectId" in payload
          ? payload.projectId
          : ProjectId.make("project-1"),
    occurredAt: "2026-02-27T00:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type,
    payload,
    ...overrides,
  } as Extract<OrchestrationEvent, { type: T }>;
}

describe("environment state removal", () => {
  it("drops local state for removed environments", () => {
    const removedThread = makeThread({
      environmentId: remoteEnvironmentId,
      id: ThreadId.make("thread-removed"),
    });
    const keptThread = makeThread({ id: ThreadId.make("thread-kept") });
    const removedState = makeState(removedThread).environmentStateById[remoteEnvironmentId]!;
    const keptState = makeState(keptThread).environmentStateById[localEnvironmentId]!;
    const state: AppState = {
      activeEnvironmentId: remoteEnvironmentId,
      environmentStateById: {
        [remoteEnvironmentId]: removedState,
        [localEnvironmentId]: keptState,
      },
    };

    const next = removeEnvironmentState(state, remoteEnvironmentId);

    expect(next.activeEnvironmentId).toBeNull();
    expect(next.environmentStateById[remoteEnvironmentId]).toBeUndefined();
    expect(next.environmentStateById[localEnvironmentId]).toBe(keptState);
  });

  it("preserves active environment when removing a different environment", () => {
    const state = makeState(makeThread());

    const next = removeEnvironmentState(state, remoteEnvironmentId);

    expect(next).toBe(state);
  });
});

describe("thread selection memoization", () => {
  it("keeps standalone shells in the environment catalog without a synthetic project index", () => {
    const thread = makeThread({
      projectId: null,
      branch: "stale-main",
      worktreePath: "/stale-project",
    });
    const state = makeState(thread);
    const event: OrchestrationShellStreamEvent = {
      kind: "thread-upserted",
      sequence: 1,
      thread: {
        id: thread.id,
        projectId: null,
        title: thread.title,
        modelSelection: thread.modelSelection,
        runtimeMode: "approval-required",
        interactionMode: thread.interactionMode,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        latestTurn: null,
        createdAt: thread.createdAt,
        updatedAt: thread.createdAt,
        archivedAt: null,
        deletedAt: null,
        session: null,
        latestUserMessageAt: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        hasActionableProposedPlan: false,
      },
    };
    const next = applyShellEvent(state, event, localEnvironmentId);
    expect(localEnvironmentStateOf(next).threadIds).toContain(thread.id);
    expect(localEnvironmentStateOf(next).threadIdsByProjectId).toEqual({});
    expect(selectThreadByRef(next, scopeThreadRef(localEnvironmentId, thread.id))).toMatchObject({
      projectId: null,
      branch: null,
      worktreePath: null,
    });
  });
  it("projects provider errors for standalone chats and allows clearing them", () => {
    const thread = makeThread({ projectId: null, branch: null, worktreePath: null });
    const state = makeState(thread);
    const ref = scopeThreadRef(localEnvironmentId, thread.id);
    const failed = setError(state, ref, "Provider rejected the message.");
    expect(selectThreadByRef(failed, ref)?.error).toBe("Provider rejected the message.");
    expect(selectThreadByRef(setError(failed, ref, null), ref)?.error).toBeNull();
  });

  it("does not rewrite shell state for structurally equal model selections", () => {
    const thread = makeThread();
    const state = makeState(thread);
    const shellEvent: OrchestrationShellStreamEvent = {
      kind: "thread-upserted",
      sequence: 1,
      thread: {
        id: thread.id,
        projectId: thread.projectId,
        title: thread.title,
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        latestTurn: thread.latestTurn,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt ?? thread.createdAt,
        archivedAt: thread.archivedAt,
        deletedAt: null,
        session: null,
        latestUserMessageAt: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        hasActionableProposedPlan: false,
      },
    };

    const populated = applyShellEvent(state, shellEvent, localEnvironmentId);
    const repeated = applyShellEvent(populated, { ...shellEvent, sequence: 2 }, localEnvironmentId);

    // Exact-thread policy authority advances even for equal data, but UI
    // shells retain identity so unrelated selectors need not rerender.
    expect(localEnvironmentStateOf(repeated).threadShellById).toBe(
      localEnvironmentStateOf(populated).threadShellById,
    );
    expect(localEnvironmentStateOf(repeated).subagentPolicySequenceByThreadId?.[thread.id]).toBe(2);
  });

  it("refreshes native-agent retirement hints without count changes and preserves equal summary references", () => {
    const thread = makeThread();
    const state = makeState(thread);
    const liveWork = {
      runtimeId: SubagentRuntimeId.make("10000000-0000-4000-8000-000000000207"),
      taskCount: 3,
      agentCount: 2,
    };
    const shellEvent: Extract<OrchestrationShellStreamEvent, { kind: "thread-upserted" }> = {
      kind: "thread-upserted",
      sequence: 1,
      thread: {
        id: thread.id,
        projectId: thread.projectId,
        title: thread.title,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        latestTurn: thread.latestTurn,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt ?? thread.createdAt,
        archivedAt: thread.archivedAt,
        deletedAt: null,
        session: null,
        latestUserMessageAt: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        hasActionableProposedPlan: false,
        liveWork: { ...liveWork, unconfirmedAgentIds: ["retired-agent-a"] },
      },
    };
    const first = applyShellEvent(state, shellEvent, localEnvironmentId);
    const firstSummary = localEnvironmentStateOf(first).sidebarThreadSummaryById[thread.id];
    expect(firstSummary?.liveWork?.unconfirmedAgentIds).toEqual(["retired-agent-a"]);

    const cloned = applyShellEvent(
      first,
      {
        ...shellEvent,
        sequence: 2,
        thread: {
          ...shellEvent.thread,
          liveWork: { ...liveWork, unconfirmedAgentIds: ["retired-agent-a"] },
        },
      },
      localEnvironmentId,
    );
    // Identical hint bytes do not need a new UI object, but the exact-thread
    // policy stream must still advance to the newly received sequence.
    expect(localEnvironmentStateOf(cloned).sidebarThreadSummaryById[thread.id]).toBe(firstSummary);
    expect(localEnvironmentStateOf(cloned).subagentPolicySequenceByThreadId?.[thread.id]).toBe(2);

    const replaced = applyShellEvent(
      cloned,
      {
        ...shellEvent,
        sequence: 3,
        thread: {
          ...shellEvent.thread,
          liveWork: { ...liveWork, unconfirmedAgentIds: ["retired-agent-b"] },
        },
      },
      localEnvironmentId,
    );
    const replacedSummary = localEnvironmentStateOf(replaced).sidebarThreadSummaryById[thread.id];
    expect(replacedSummary).not.toBe(firstSummary);
    expect(replacedSummary?.liveWork).toEqual({
      ...liveWork,
      unconfirmedAgentIds: ["retired-agent-b"],
    });

    const cleared = applyShellEvent(
      replaced,
      { ...shellEvent, sequence: 4, thread: { ...shellEvent.thread, liveWork: { ...liveWork } } },
      localEnvironmentId,
    );
    const clearedSummary = localEnvironmentStateOf(cleared).sidebarThreadSummaryById[thread.id];
    expect(clearedSummary).not.toBe(replacedSummary);
    expect(clearedSummary?.liveWork).toEqual(liveWork);

    const omitted = applyShellEvent(
      cleared,
      {
        ...shellEvent,
        sequence: 5,
        thread: {
          ...shellEvent.thread,
          liveWork: { ...liveWork, unconfirmedAgentIdsTruncated: true },
        },
      },
      localEnvironmentId,
    );
    const omittedSummary = localEnvironmentStateOf(omitted).sidebarThreadSummaryById[thread.id];
    expect(omittedSummary).not.toBe(clearedSummary);
    expect(omittedSummary?.liveWork?.unconfirmedAgentIdsTruncated).toBe(true);
    expect(localEnvironmentStateOf(omitted).subagentPolicySequenceByThreadId?.[thread.id]).toBe(5);
  });

  it("returns stable thread references for repeated reads of the same state", () => {
    const thread = makeThread({
      messages: [
        {
          id: MessageId.make("message-1"),
          role: "user",
          text: "hello",
          createdAt: "2026-02-13T00:01:00.000Z",
          streaming: false,
        },
      ],
      activities: [
        {
          id: EventId.make("activity-1"),
          tone: "info",
          kind: "step",
          summary: "working",
          payload: {},
          turnId: TurnId.make("turn-1"),
          createdAt: "2026-02-13T00:01:30.000Z",
        },
      ],
      proposedPlans: [
        {
          id: "plan-1",
          turnId: null,
          planMarkdown: "plan",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: "2026-02-13T00:02:00.000Z",
          updatedAt: "2026-02-13T00:02:00.000Z",
        },
      ],
      turnDiffSummaries: [
        {
          turnId: TurnId.make("turn-1"),
          completedAt: "2026-02-13T00:03:00.000Z",
          files: [],
        },
      ],
    });
    const state = makeState(thread);
    const ref = scopeThreadRef(thread.environmentId, thread.id);

    const first = selectThreadByRef(state, ref);
    const second = selectThreadByRef(state, ref);

    expect(first).toBeDefined();
    expect(second).toBe(first);
    expect(second?.messages).toBe(first?.messages);
    expect(second?.activities).toBe(first?.activities);
    expect(second?.proposedPlans).toBe(first?.proposedPlans);
    expect(second?.turnDiffSummaries).toBe(first?.turnDiffSummaries);
  });

  it("reuses the derived thread when the app state wrapper changes but thread data does not", () => {
    const thread = makeThread({
      messages: [
        {
          id: MessageId.make("message-1"),
          role: "assistant",
          text: "done",
          createdAt: "2026-02-13T00:01:00.000Z",
          streaming: false,
        },
      ],
    });
    const state = makeState(thread);
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    const wrappedState: AppState = {
      ...state,
      environmentStateById: { ...state.environmentStateById },
    };

    const first = selectThreadByRef(state, ref);
    const second = selectThreadByRef(wrappedState, ref);

    expect(second).toBe(first);
  });

  it("updates the derived thread when the underlying thread data changes", () => {
    const thread = makeThread();
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    const firstState = makeState(thread);
    const secondState = makeState({
      ...thread,
      messages: [
        {
          id: MessageId.make("message-2"),
          role: "user",
          text: "new",
          createdAt: "2026-02-13T00:04:00.000Z",
          streaming: false,
        },
      ],
    });

    const first = selectThreadByRef(firstState, ref);
    const second = selectThreadByRef(secondState, ref);

    expect(second).not.toBe(first);
    expect(second?.messages).toHaveLength(1);
    expect(second?.messages[0]?.text).toBe("new");
  });

  it("checks thread existence without materializing the full thread", () => {
    const thread = makeThread();
    const state = makeState(thread);
    const ref = scopeThreadRef(thread.environmentId, thread.id);

    expect(selectThreadExistsByRef(state, ref)).toBe(true);
    expect(
      selectThreadExistsByRef(
        state,
        scopeThreadRef(thread.environmentId, ThreadId.make("missing")),
      ),
    ).toBe(false);
    expect(selectThreadExistsByRef(state, null)).toBe(false);
  });

  it("distinguishes a shell-only thread from a conclusively empty detail snapshot", () => {
    const thread = makeThread();
    const hydratedState = makeState(thread);
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    const hydratedEnvironment = hydratedState.environmentStateById[thread.environmentId];
    if (!hydratedEnvironment) {
      throw new Error("Expected test environment state");
    }
    const shellOnlyState: AppState = {
      ...hydratedState,
      environmentStateById: {
        ...hydratedState.environmentStateById,
        [thread.environmentId]: {
          ...hydratedEnvironment,
          messageWindowByThreadId: {},
        },
      },
    };

    expect(selectThreadDetailHydratedByRef(shellOnlyState, ref)).toBe(false);
    // An owned empty array is intentional: detail snapshots always materialize
    // it, so an empty conversation is no longer ambiguous with loading.
    expect(selectThreadDetailHydratedByRef(hydratedState, ref)).toBe(true);
    expect(selectThreadDetailHydratedByRef(hydratedState, null)).toBe(false);
  });
});

describe("incremental orchestration updates", () => {
  it("projects tool bursts like single events across retention, repeats, controls and late terminal clocks", () => {
    const turnId = TurnId.make("burst-turn");
    const stamp = "2026-02-27T00:00:00.000Z";
    const activity = (n: number) => ({
      id: EventId.make("burst-" + n),
      turnId,
      tone: "tool" as const,
      kind: "tool.completed",
      summary: "ran",
      sequence: n,
      createdAt: stamp,
      payload: null,
    });
    const thread = makeThread({
      latestTurn: {
        turnId,
        state: "completed",
        requestedAt: stamp,
        startedAt: stamp,
        completedAt: stamp,
        assistantMessageId: null,
      },
      activities: [
        {
          ...activity(1),
          kind: "approval.requested",
          tone: "info",
          payload: { requestId: "waiting" },
        },
        makeTurnConfigurationActivity({ id: "config", turnId, sequence: 2 }),
        ...Array.from({ length: 498 }, (_, i) => activity(3 + i)),
      ],
    });
    const initial = makeState(thread);
    const append = (sequence: number, row: Thread["activities"][number]) =>
      makeEvent(
        "thread.activity-appended",
        { threadId: thread.id, activity: row },
        { sequence, occurredAt: row.createdAt },
      );
    const batch = [
      append(501, {
        ...activity(501),
        kind: "tool.started",
        createdAt: "2026-02-27T00:00:10.000Z",
      }),
      append(502, { ...activity(502), kind: "tool.updated", sequence: 1 }),
      append(503, activity(503)),
      append(504, { ...activity(502), summary: "changed" }),
      append(505, {
        ...activity(505),
        kind: "user-input.requested",
        payload: { requestId: "second" },
      }),
      append(506, activity(506)),
      append(507, activity(507)),
      append(508, { ...activity(500), summary: "replaced" }),
      append(509, activity(509)),
      append(510, activity(510)),
    ];
    const control = batch.reduce(
      (state, event) => applyOrchestrationEvent(state, event, localEnvironmentId),
      initial,
    );
    const next = applyOrchestrationEvents(initial, batch, localEnvironmentId);
    expect(threadsOf(next)).toEqual(threadsOf(control));
    const retained = threadsOf(next)[0]!;
    expect(retained.activities.map((a) => a.id)).toContain("burst-1");
    expect(retained.activities.map((a) => a.id)).toContain("config");
    expect(retained.latestTurn?.completedAt).toBe("2026-02-27T00:00:10.000Z");
    expect(retained.activities.filter((a) => a.id === "burst-502")).toMatchObject([
      { sequence: 504, summary: "changed" },
    ]);
  });

  it("preserves only the failed-root clock for canonical native retry warnings", () => {
    const at = "2026-02-27T00:00:02.000Z";
    const turnId = TurnId.make("native-retry-clock-root");
    const thread = makeThread({
      latestTurn: {
        turnId,
        state: "error",
        requestedAt: at,
        startedAt: at,
        completedAt: at,
        assistantMessageId: null,
      },
    });
    const activity: Thread["activities"][number] = {
      id: EventId.make("native-retry-clock-child"),
      kind: "runtime.warning",
      tone: "info",
      summary: "Provider reconnecting",
      turnId,
      createdAt: "2026-02-27T00:00:04.000Z",
      payload: {
        message: "Provider reconnecting",
        retrying: true,
        detail: { willRetry: true },
      },
    };
    const nativeCommandId = CommandId.make(
      `provider:codex:${thread.id}:native-event:thread-activity-append:${activity.id}`,
    );
    const append = (
      payload: unknown,
      commandId = nativeCommandId,
      latestTurn = thread.latestTurn,
    ) =>
      threadsOf(
        applyOrchestrationEvent(
          makeState({ ...thread, latestTurn }),
          makeEvent(
            "thread.activity-appended",
            { threadId: thread.id, activity: { ...activity, payload } },
            { commandId },
          ),
          localEnvironmentId,
        ),
      )[0]?.latestTurn;
    const canonical = activity.payload as Record<string, unknown>;

    // Actual app-server ingestion uses the provider prefix. The server prefix
    // is also trusted bookkeeping, without creating a lifecycle/retry grant.
    for (const commandId of [nativeCommandId, CommandId.make("server:native-retry")]) {
      for (const payload of [
        canonical,
        { ...canonical, nativeRetry: { observedCount: 12, timing: "unknown" } },
        {
          ...canonical,
          nativeRetry: { observedCount: 1_024, timing: "unknown", countLimited: true },
        },
      ]) {
        expect(append(payload, commandId)).toEqual(thread.latestTurn);
      }
    }

    // A content-free shape must be exact, including the optional bounded
    // counter. Ordinary, malformed, or client-attributed warnings retain the
    // existing clock extension rather than receiving a broad exemption.
    for (const payload of [
      { message: "Ordinary warning" },
      { ...canonical, retrying: false },
      { ...canonical, detail: { willRetry: false } },
      { ...canonical, detail: { willRetry: true, error: "extra" } },
      { ...canonical, extra: true },
      { ...canonical, nativeRetry: { observedCount: 0, timing: "unknown" } },
      { ...canonical, nativeRetry: { observedCount: 1_025, timing: "unknown" } },
      {
        ...canonical,
        nativeRetry: { observedCount: 12, timing: "unknown", countLimited: false },
      },
      { ...canonical, nativeRetry: { observedCount: 12, timing: "known" } },
    ]) {
      expect(append(payload)?.completedAt).toBe(activity.createdAt);
    }
    expect(append(canonical, CommandId.make("client:native-retry"))?.completedAt).toBe(
      activity.createdAt,
    );
    for (const state of ["completed", "interrupted"] as const) {
      expect(
        append(canonical, nativeCommandId, { ...thread.latestTurn!, state })?.completedAt,
      ).toBe(activity.createdAt);
    }
  });
  it("preserves the failed-root clock for received recovery bookkeeping and child work", () => {
    const at = "2026-02-27T00:00:00.000Z";
    const turnId = TurnId.make("failed-clock-root");
    const thread = makeThread({
      latestTurn: {
        turnId,
        state: "error",
        requestedAt: at,
        startedAt: at,
        completedAt: at,
        assistantMessageId: null,
      },
    });
    const activity: Thread["activities"][number] = {
      id: EventId.make("late-recovery-clock"),
      kind: "runtime.warning",
      tone: "info",
      summary: "Recovery waiting",
      turnId,
      createdAt: "2026-02-27T00:00:45.000Z",
      payload: { recovery: "codex-transient-recovery-waiting" },
    };
    for (const patch of [
      {},
      { payload: { recovery: "codex-transient-continuation-resubmit-attempted" } },
      { payload: { recovery: "codex-transient-continuation-unsubmitted" } },
      { kind: "runtime.error", payload: { message: "Late root diagnostic" } },
      { kind: "task.progress", payload: { subagent: { threadId: "child", status: "active" } } },
    ]) {
      const next = applyOrchestrationEvent(
        makeState(thread),
        makeEvent(
          "thread.activity-appended",
          { threadId: thread.id, activity: { ...activity, ...patch } },
          { commandId: CommandId.make("server:recovery-clock") },
        ),
        localEnvironmentId,
      );
      expect(threadsOf(next)[0]?.latestTurn).toEqual(thread.latestTurn);
    }
    // Native real tool work and malformed/untrusted recovery-shaped rows retain
    // their established timing behavior, rather than gaining a broad exemption.
    for (const [patch, commandId] of [
      [{ kind: "tool.completed", payload: {} }, CommandId.make("server:real-tool")],
      [{}, CommandId.make("client:untrusted-recovery")],
      [
        { payload: { recovery: "codex-transient-continuation-resubmit-attempted" } },
        CommandId.make("client:untrusted-resubmit"),
      ],
      [
        { payload: { recovery: "codex-transient-continuation-unsubmitted" } },
        CommandId.make("client:untrusted-unsubmitted"),
      ],
      [
        {
          kind: "tool.completed",
          payload: { recovery: "codex-transient-continuation-unsubmitted" },
        },
        CommandId.make("server:real-tool-shaped-recovery"),
      ],
      [
        { kind: "task.progress", payload: { subagent: { threadId: "child", status: "bogus" } } },
        CommandId.make("server:invalid-child"),
      ],
    ] as const) {
      const next = applyOrchestrationEvent(
        makeState(thread),
        makeEvent(
          "thread.activity-appended",
          { threadId: thread.id, activity: { ...activity, ...patch } },
          { commandId },
        ),
        localEnvironmentId,
      );
      expect(threadsOf(next)[0]?.latestTurn?.completedAt).toBe(activity.createdAt);
    }
  });
  it("retains one newest preparation terminal through child activity pressure", () => {
    const turnId = TurnId.make("preparation-root");
    const at = "2026-02-27T00:00:00.000Z";
    const marker = (
      phase: "preparing" | "retired",
      sequence: number,
    ): Thread["activities"][number] => ({
      id: EventId.make(`server:codex-preparation:20:0:${phase}`),
      sequence,
      kind: "runtime.warning",
      tone: "info",
      summary: "Preparation",
      turnId,
      createdAt: at,
      payload: {
        recovery: "codex-transient-preparation",
        phase,
        recoveryIntentSequence: 20,
        sourceEventSequence: 10,
        preparationSequence: 0,
        observedWaits: 0,
      },
    });
    const pending = marker("preparing", 1),
      terminal = marker("retired", 2);
    const tail = Array.from({ length: 501 }, (_, index) => ({
      ...pending,
      id: EventId.make(`preparation-child-${index}`),
      sequence: index + 3,
      kind: "tool.completed" as const,
      payload: {},
    }));
    const thread = makeThread({
      session: null,
      latestTurn: {
        turnId,
        state: "error",
        requestedAt: at,
        startedAt: at,
        completedAt: at,
        assistantMessageId: null,
      },
      activities: [pending, terminal, ...tail.slice(0, 500)],
    });
    const next = applyOrchestrationEvent(
      makeState(thread),
      makeEvent(
        "thread.activity-appended",
        { threadId: thread.id, activity: tail[500]! },
        { sequence: tail[500]!.sequence },
      ),
      localEnvironmentId,
    );
    const retained = threadsOf(next)[0]!.activities;
    expect(retained.some((activity) => activity.id === terminal.id)).toBe(true);
    expect(retained.some((activity) => activity.id === pending.id)).toBe(false);
  });
  it.each([
    "codex-transient-recovery-waiting",
    "codex-transient-continuation-attempted",
    "codex-transient-recovery-cancelled",
    "codex-transient-recovery-uncertain",
  ])(
    "retains one exact-owner %s marker across heavy activity, replay and replacement",
    (recovery) => {
      const turnId = TurnId.make("recovery-root");
      const observedAt = "2026-02-27T00:00:00.000Z";
      const owner = {
        providerInstanceId: "codex-work",
        subagentRuntimeId: "10000000-0000-4000-8000-000000000001",
        sessionUpdatedAt: observedAt,
      };
      const waiting: Thread["activities"][number] = {
        id: EventId.make("old-wait"),
        sequence: 1,
        kind: "runtime.warning",
        tone: "info",
        summary: "Recovery waiting",
        turnId,
        createdAt: observedAt,
        payload: {
          ...owner,
          recovery: "codex-transient-recovery-waiting",
          stage: "backoff",
          retryAttempt: 30,
          continuationOrdinal: 37,
          retryAt: "2026-02-27T00:00:45.000Z",
        },
      };
      const latest = {
        ...waiting,
        id: EventId.make("latest-recovery"),
        sequence: 2,
        payload: { ...(waiting.payload as object), recovery },
      };
      const foreign = {
        ...latest,
        id: EventId.make("foreign-recovery"),
        sequence: 3,
        payload: { ...(latest.payload as object), providerInstanceId: "foreign-account" },
      };
      const tail = Array.from({ length: 501 }, (_, index) => ({
        ...waiting,
        id: EventId.make(`recovery-tail-${index}`),
        sequence: index + 4,
        kind: "tool.completed",
        summary: "Ran command",
        payload: {},
      }));
      const thread = makeThread({
        session: {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make(owner.providerInstanceId),
          subagentRuntimeId: owner.subagentRuntimeId,
          status: "ready",
          orchestrationStatus: "ready",
          createdAt: observedAt,
          updatedAt: observedAt,
          lastError: "Synthetic failed root",
        },
        latestTurn: {
          turnId,
          state: "error",
          requestedAt: observedAt,
          startedAt: observedAt,
          completedAt: observedAt,
          assistantMessageId: null,
        },
        activities: [waiting, latest, foreign, ...tail.slice(0, 500)],
      });
      const append = (state: AppState, activity = tail[500]!) =>
        applyOrchestrationEvent(
          state,
          makeEvent(
            "thread.activity-appended",
            { threadId: thread.id, activity },
            { sequence: activity.sequence },
          ),
          localEnvironmentId,
        );
      const next = append(makeState(thread));
      const retained = threadsOf(next)[0]!;
      expect(retained.activities).toHaveLength(501);
      expect(retained.activities.filter((activity) => activity.kind === "runtime.warning")).toEqual(
        [latest],
      );
      const presentation = () =>
        deriveCodexRecoveryPresentation({
          thread: retained,
          activities: retained.activities,
          activeSubagents: [],
        });
      if (recovery === "codex-transient-recovery-waiting") {
        expect(presentation()).toMatchObject({ stage: "backoff", continuationOrdinal: 37 });
      } else if (recovery === "codex-transient-recovery-uncertain") {
        expect(presentation()).toMatchObject({ stage: "uncertain", retryAtMs: null });
      } else if (recovery === "codex-transient-continuation-attempted") {
        expect(presentation()).toMatchObject({
          stage: "reconnecting",
          continuationOrdinal: 37,
          retryAtMs: null,
        });
      } else expect(presentation()).toBeNull();
      // An exact durable replay is idempotent; it cannot increment a derived count.
      expect(threadsOf(append(next))[0]?.activities).toEqual(retained.activities);
      const reloaded = makeState(structuredClone(retained));
      const afterReload = append(reloaded, {
        ...tail[500]!,
        id: EventId.make("post-reload"),
        sequence: 506,
      });
      expect(threadsOf(afterReload)[0]?.activities).toContainEqual(latest);
      for (const session of [
        { ...retained.session!, providerInstanceId: ProviderInstanceId.make("other-account") },
        { ...retained.session!, subagentRuntimeId: "replacement" },
        { ...retained.session!, updatedAt: "2026-02-27T00:00:01.000Z" },
      ]) {
        const changed = append(makeState({ ...retained, session }), {
          ...tail[500]!,
          id: EventId.make("changed-owner"),
          sequence: 506,
        });
        expect(threadsOf(changed)[0]?.activities).toHaveLength(500);
        expect(
          threadsOf(changed)[0]?.activities.some((activity) => activity.id === latest.id),
        ).toBe(false);
      }
    },
  );
  it("does not mark bootstrap complete for incremental events", () => {
    const state = withActiveEnvironmentState(localEnvironmentStateOf(makeState(makeThread())), {
      bootstrapComplete: false,
    });

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.meta-updated", {
        threadId: ThreadId.make("thread-1"),
        title: "Updated title",
        updatedAt: "2026-02-27T00:00:01.000Z",
      }),
      localEnvironmentId,
    );

    expect(localEnvironmentStateOf(next).bootstrapComplete).toBe(false);
  });

  it("moves thread state between project indexes on thread meta project updates", () => {
    const targetProjectId = ProjectId.make("project-2");
    const thread = makeThread({
      messages: [
        {
          id: MessageId.make("message-1"),
          role: "user",
          text: "keep me",
          createdAt: "2026-02-13T00:00:01.000Z",
          streaming: false,
        },
      ],
    });
    const initialState = makeState(thread);
    const initialEnvironment = localEnvironmentStateOf(initialState);
    const sourceProject = initialEnvironment.projectById[ProjectId.make("project-1")]!;
    const state = withActiveEnvironmentState({
      ...initialEnvironment,
      projectIds: [...initialEnvironment.projectIds, targetProjectId],
      projectById: {
        ...initialEnvironment.projectById,
        [targetProjectId]: {
          ...sourceProject,
          id: targetProjectId,
          name: "Project 2",
          cwd: "/tmp/project-2",
        },
      },
      sidebarThreadSummaryById: {
        [thread.id]: {
          id: thread.id,
          environmentId: thread.environmentId,
          projectId: thread.projectId,
          title: thread.title,
          interactionMode: thread.interactionMode,
          session: thread.session,
          createdAt: thread.createdAt,
          archivedAt: thread.archivedAt,
          updatedAt: thread.updatedAt,
          latestTurn: thread.latestTurn,
          branch: thread.branch,
          worktreePath: thread.worktreePath,
          latestUserMessageAt: null,
          hasPendingApprovals: false,
          hasPendingUserInput: false,
          hasActionableProposedPlan: false,
        },
      },
    });

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.meta-updated", {
        threadId: thread.id,
        projectId: targetProjectId,
        updatedAt: "2026-02-27T00:00:01.000Z",
      }),
      localEnvironmentId,
    );

    const nextEnvironment = localEnvironmentStateOf(next);
    expect(nextEnvironment.threadIdsByProjectId[ProjectId.make("project-1")]).toBeUndefined();
    expect(nextEnvironment.threadIdsByProjectId[targetProjectId]).toEqual([thread.id]);
    expect(nextEnvironment.sidebarThreadSummaryById[thread.id]?.projectId).toBe(targetProjectId);
    expect(
      selectThreadByRef(next, scopeThreadRef(localEnvironmentId, thread.id))?.messages,
    ).toEqual(thread.messages);
  });

  it("preserves state identity for no-op project and thread deletes", () => {
    const thread = makeThread();
    const state = makeState(thread);

    const nextAfterProjectDelete = applyOrchestrationEvent(
      state,
      makeEvent("project.deleted", {
        projectId: ProjectId.make("project-missing"),
        deletedAt: "2026-02-27T00:00:01.000Z",
      }),
      localEnvironmentId,
    );
    const nextAfterThreadDelete = applyOrchestrationEvent(
      state,
      makeEvent("thread.deleted", {
        threadId: ThreadId.make("thread-missing"),
        deletedAt: "2026-02-27T00:00:01.000Z",
      }),
      localEnvironmentId,
    );

    expect(nextAfterProjectDelete).toBe(state);
    expect(nextAfterThreadDelete).toBe(state);
  });

  it("reuses an existing project row when project.created arrives with a new id for the same cwd", () => {
    const originalProjectId = ProjectId.make("project-1");
    const recreatedProjectId = ProjectId.make("project-2");
    const state: AppState = makeEmptyState({
      projectIds: [originalProjectId],
      projectById: {
        [originalProjectId]: {
          id: originalProjectId,
          environmentId: localEnvironmentId,
          name: "Project",
          cwd: "/tmp/project",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: DEFAULT_MODEL,
          },
          createdAt: "2026-02-27T00:00:00.000Z",
          updatedAt: "2026-02-27T00:00:00.000Z",
          scripts: [],
        },
      },
    });

    const next = applyOrchestrationEvent(
      state,
      makeEvent("project.created", {
        projectId: recreatedProjectId,
        title: "Project Recreated",
        workspaceRoot: "/tmp/project",
        additionalWorkspaceRoots: [],
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_MODEL,
        },
        scripts: [],
        createdAt: "2026-02-27T00:00:01.000Z",
        updatedAt: "2026-02-27T00:00:01.000Z",
      }),
      localEnvironmentId,
    );

    expect(projectsOf(next)).toHaveLength(1);
    expect(projectsOf(next)[0]?.id).toBe(recreatedProjectId);
    expect(projectsOf(next)[0]?.cwd).toBe("/tmp/project");
    expect(projectsOf(next)[0]?.name).toBe("Project Recreated");
    expect(localEnvironmentStateOf(next).projectIds).toEqual([recreatedProjectId]);
    expect(localEnvironmentStateOf(next).projectById[originalProjectId]).toBeUndefined();
    expect(localEnvironmentStateOf(next).projectById[recreatedProjectId]?.id).toBe(
      recreatedProjectId,
    );
  });

  it("removes stale project index entries when thread.created recreates a thread under a new project", () => {
    const originalProjectId = ProjectId.make("project-1");
    const recreatedProjectId = ProjectId.make("project-2");
    const threadId = ThreadId.make("thread-1");
    const thread = makeThread({
      id: threadId,
      projectId: originalProjectId,
    });
    const state = withActiveEnvironmentState(localEnvironmentStateOf(makeState(thread)), {
      projectIds: [originalProjectId, recreatedProjectId],
      projectById: {
        [originalProjectId]: {
          id: originalProjectId,
          environmentId: localEnvironmentId,
          name: "Project 1",
          cwd: "/tmp/project-1",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: DEFAULT_MODEL,
          },
          createdAt: "2026-02-27T00:00:00.000Z",
          updatedAt: "2026-02-27T00:00:00.000Z",
          scripts: [],
        },
        [recreatedProjectId]: {
          id: recreatedProjectId,
          environmentId: localEnvironmentId,
          name: "Project 2",
          cwd: "/tmp/project-2",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: DEFAULT_MODEL,
          },
          createdAt: "2026-02-27T00:00:00.000Z",
          updatedAt: "2026-02-27T00:00:00.000Z",
          scripts: [],
        },
      },
    });

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.created", {
        threadId,
        projectId: recreatedProjectId,
        title: "Recovered thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_MODEL,
        },
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        createdAt: "2026-02-27T00:00:01.000Z",
        updatedAt: "2026-02-27T00:00:01.000Z",
      }),
      localEnvironmentId,
    );

    expect(threadsOf(next)).toHaveLength(1);
    expect(threadsOf(next)[0]?.projectId).toBe(recreatedProjectId);
    expect(localEnvironmentStateOf(next).threadIdsByProjectId[originalProjectId]).toBeUndefined();
    expect(localEnvironmentStateOf(next).threadIdsByProjectId[recreatedProjectId]).toEqual([
      threadId,
    ]);
  });

  it("updates only the affected thread for message events", () => {
    const thread1 = makeThread({
      id: ThreadId.make("thread-1"),
      messages: [
        {
          id: MessageId.make("message-1"),
          role: "assistant",
          text: "hello",
          turnId: TurnId.make("turn-1"),
          createdAt: "2026-02-27T00:00:00.000Z",
          completedAt: "2026-02-27T00:00:00.000Z",
          streaming: false,
        },
      ],
    });
    const thread2 = makeThread({ id: ThreadId.make("thread-2") });
    const baseState = makeState(thread1);
    const baseEnvironmentState = localEnvironmentStateOf(baseState);
    const state = withActiveEnvironmentState(baseEnvironmentState, {
      threadIds: [thread1.id, thread2.id],
      threadShellById: {
        ...baseEnvironmentState.threadShellById,
        [thread2.id]: {
          id: thread2.id,
          environmentId: thread2.environmentId,
          codexThreadId: thread2.codexThreadId,
          projectId: thread2.projectId,
          title: thread2.title,
          modelSelection: thread2.modelSelection,
          runtimeMode: thread2.runtimeMode,
          interactionMode: thread2.interactionMode,
          error: thread2.error,
          createdAt: thread2.createdAt,
          archivedAt: thread2.archivedAt,
          updatedAt: thread2.updatedAt,
          branch: thread2.branch,
          worktreePath: thread2.worktreePath,
        },
      },
      threadSessionById: {
        ...baseEnvironmentState.threadSessionById,
        [thread2.id]: thread2.session,
      },
      threadTurnStateById: {
        ...baseEnvironmentState.threadTurnStateById,
        [thread2.id]: {
          latestTurn: thread2.latestTurn,
        },
      },
      messageWindowByThreadId: {
        ...baseEnvironmentState.messageWindowByThreadId,
        [thread2.id]: createMessageWindow(thread2.messages),
      },
      activityIdsByThreadId: {
        ...baseEnvironmentState.activityIdsByThreadId,
        [thread2.id]: [],
      },
      activityByThreadId: {
        ...baseEnvironmentState.activityByThreadId,
        [thread2.id]: {},
      },
      proposedPlanIdsByThreadId: {
        ...baseEnvironmentState.proposedPlanIdsByThreadId,
        [thread2.id]: [],
      },
      proposedPlanByThreadId: {
        ...baseEnvironmentState.proposedPlanByThreadId,
        [thread2.id]: {},
      },
      turnDiffIdsByThreadId: {
        ...baseEnvironmentState.turnDiffIdsByThreadId,
        [thread2.id]: [],
      },
      turnDiffSummaryByThreadId: {
        ...baseEnvironmentState.turnDiffSummaryByThreadId,
        [thread2.id]: {},
      },
      sidebarThreadSummaryById: {
        ...baseEnvironmentState.sidebarThreadSummaryById,
      },
      threadIdsByProjectId: {
        [ProjectId.make("project-1")]: [thread1.id, thread2.id],
      },
    });

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.message-sent", {
        threadId: thread1.id,
        messageId: MessageId.make("message-1"),
        role: "assistant",
        text: " world",
        turnId: TurnId.make("turn-1"),
        streaming: true,
        createdAt: "2026-02-27T00:00:01.000Z",
        updatedAt: "2026-02-27T00:00:01.000Z",
      }),
      localEnvironmentId,
    );

    expect(threadsOf(next)[0]?.messages[0]?.text).toBe("hello world");
    expect(threadsOf(next)[0]?.latestTurn?.state).toBe("running");
    const nextEnvironmentState = next.environmentStateById[localEnvironmentId];
    const previousEnvironmentState = state.environmentStateById[localEnvironmentId];
    expect(nextEnvironmentState?.messageWindowByThreadId[thread1.id]?.positions).toBe(
      previousEnvironmentState?.messageWindowByThreadId[thread1.id]?.positions,
    );
    expect(nextEnvironmentState?.messageWindowByThreadId[thread1.id]).not.toBe(
      previousEnvironmentState?.messageWindowByThreadId[thread1.id],
    );
    expect(nextEnvironmentState?.threadShellById[thread2.id]).toBe(
      previousEnvironmentState?.threadShellById[thread2.id],
    );
    expect(nextEnvironmentState?.threadSessionById[thread2.id]).toBe(
      previousEnvironmentState?.threadSessionById[thread2.id],
    );
    expect(nextEnvironmentState?.messageWindowByThreadId[thread2.id]?.positions).toBe(
      previousEnvironmentState?.messageWindowByThreadId[thread2.id]?.positions,
    );
    expect(nextEnvironmentState?.messageWindowByThreadId[thread2.id]).toBe(
      previousEnvironmentState?.messageWindowByThreadId[thread2.id],
    );
  });

  it("preserves streamed assistant text when an empty completion marker closes the message", () => {
    const turnId = TurnId.make("turn-1");
    const messageId = MessageId.make("message-1");
    const thread = makeThread({
      latestTurn: {
        turnId,
        state: "running",
        requestedAt: "2026-02-27T00:00:00.000Z",
        startedAt: "2026-02-27T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: messageId,
      },
      messages: [
        {
          id: messageId,
          role: "assistant",
          text: "That makes sense",
          turnId,
          createdAt: "2026-02-27T00:00:01.000Z",
          streaming: true,
        },
      ],
    });
    const state = makeState(thread);

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.message-sent", {
        threadId: thread.id,
        messageId,
        role: "assistant",
        text: "",
        turnId,
        streaming: false,
        createdAt: "2026-02-27T00:00:02.000Z",
        updatedAt: "2026-02-27T00:00:02.000Z",
      }),
      localEnvironmentId,
    );

    expect(threadsOf(next)[0]?.messages[0]?.text).toBe("That makes sense");
    expect(threadsOf(next)[0]?.messages[0]?.streaming).toBe(false);
  });

  it("applies replay batches in sequence and updates session state", () => {
    const thread = makeThread({
      latestTurn: {
        turnId: TurnId.make("turn-1"),
        state: "running",
        requestedAt: "2026-02-27T00:00:00.000Z",
        startedAt: "2026-02-27T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
    });
    const state = makeState(thread);

    const afterAssistantMessage = applyOrchestrationEvents(
      state,
      [
        makeEvent(
          "thread.session-set",
          {
            threadId: thread.id,
            session: {
              threadId: thread.id,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: TurnId.make("turn-1"),
              lastError: null,
              updatedAt: "2026-02-27T00:00:02.000Z",
            },
          },
          { sequence: 2 },
        ),
        makeEvent(
          "thread.message-sent",
          {
            threadId: thread.id,
            messageId: MessageId.make("assistant-1"),
            role: "assistant",
            text: "done",
            turnId: TurnId.make("turn-1"),
            streaming: false,
            createdAt: "2026-02-27T00:00:03.000Z",
            updatedAt: "2026-02-27T00:00:03.000Z",
          },
          { sequence: 3 },
        ),
      ],
      localEnvironmentId,
    );

    expect(threadsOf(afterAssistantMessage)[0]?.session?.status).toBe("running");
    expect(threadsOf(afterAssistantMessage)[0]?.latestTurn?.state).toBe("running");
    expect(threadsOf(afterAssistantMessage)[0]?.messages).toHaveLength(1);

    const afterSessionReady = applyOrchestrationEvent(
      afterAssistantMessage,
      makeEvent(
        "thread.session-set",
        {
          threadId: thread.id,
          session: {
            threadId: thread.id,
            status: "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: "2026-02-27T00:00:04.000Z",
          },
        },
        { sequence: 4 },
      ),
      localEnvironmentId,
    );

    expect(threadsOf(afterSessionReady)[0]?.session?.status).toBe("ready");
    expect(threadsOf(afterSessionReady)[0]?.latestTurn?.state).toBe("completed");
    expect(threadsOf(afterSessionReady)[0]?.latestTurn?.completedAt).toBe(
      "2026-02-27T00:00:04.000Z",
    );
  });

  it("ignores stale same-turn session replays after terminal readiness", () => {
    const turnId = TurnId.make("turn-1");
    const messageId = MessageId.make("assistant-1");
    const thread = makeThread({
      session: {
        provider: "codex" as never,
        status: "running",
        orchestrationStatus: "running",
        activeTurnId: turnId,
        createdAt: "2026-02-27T00:00:00.000Z",
        updatedAt: "2026-02-27T00:00:10.000Z",
      },
      latestTurn: {
        turnId,
        state: "running",
        requestedAt: "2026-02-27T00:00:00.000Z",
        startedAt: "2026-02-27T00:00:01.000Z",
        completedAt: null,
        assistantMessageId: messageId,
      },
    });
    const state = makeState(thread);

    const next = applyOrchestrationEvents(
      state,
      [
        makeEvent("thread.message-sent", {
          threadId: thread.id,
          messageId,
          role: "assistant",
          text: "",
          turnId,
          streaming: false,
          createdAt: "2026-02-27T00:00:39.671Z",
          updatedAt: "2026-02-27T00:00:39.671Z",
        }),
        makeEvent("thread.session-set", {
          threadId: thread.id,
          session: {
            threadId: thread.id,
            status: "running",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: "2026-02-27T00:00:39.802Z",
          },
        }),
        makeEvent("thread.session-set", {
          threadId: thread.id,
          session: {
            threadId: thread.id,
            status: "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: "2026-02-27T00:00:39.803Z",
          },
        }),
        makeEvent("thread.session-set", {
          threadId: thread.id,
          session: {
            threadId: thread.id,
            status: "running",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: "2026-02-27T00:00:39.000Z",
          },
        }),
        makeEvent("thread.session-set", {
          threadId: thread.id,
          session: {
            threadId: thread.id,
            status: "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: "2026-02-27T00:00:39.000Z",
          },
        }),
      ],
      localEnvironmentId,
    );

    const nextThread = threadsOf(next)[0];
    expect(nextThread?.session?.status).toBe("ready");
    expect(nextThread?.session?.activeTurnId).toBeUndefined();
    expect(nextThread?.session?.updatedAt).toBe("2026-02-27T00:00:39.803Z");
    expect(nextThread?.latestTurn).toMatchObject({
      turnId,
      state: "completed",
      completedAt: "2026-02-27T00:00:39.803Z",
      assistantMessageId: messageId,
    });
  });

  it("marks a turn start request as a starting session before provider events arrive", () => {
    const thread = makeThread();
    const state = makeState(thread);

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.turn-start-requested", {
        threadId: thread.id,
        messageId: MessageId.make("message-starting"),
        codexPostTurnPercent: 0,
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: "2026-02-27T00:00:00.000Z",
      }),
      localEnvironmentId,
    );

    const nextThread = threadsOf(next)[0];
    expect(nextThread?.session?.status).toBe("connecting");
    expect(nextThread?.session?.orchestrationStatus).toBe("starting");
    expect(nextThread?.session?.activeTurnId).toBeUndefined();
    expect(nextThread?.codexPostTurnPercent).toBe(0);
    expect(nextThread?.session).not.toHaveProperty("codexPostTurnPercent");
    expect(nextThread?.runtimeMode).toBe("approval-required");
  });

  it("preserves turn request time when a starting session becomes running", () => {
    const thread = makeThread();
    const state = makeState(thread);

    const requested = applyOrchestrationEvent(
      state,
      makeEvent("thread.turn-start-requested", {
        threadId: thread.id,
        messageId: MessageId.make("message-starting"),
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: "2026-02-27T00:00:00.000Z",
      }),
      localEnvironmentId,
    );
    const running = applyOrchestrationEvent(
      requested,
      makeEvent("thread.session-set", {
        threadId: thread.id,
        session: {
          threadId: thread.id,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: TurnId.make("turn-1"),
          lastError: null,
          updatedAt: "2026-02-27T00:00:05.000Z",
        },
      }),
      localEnvironmentId,
    );

    expect(threadsOf(running)[0]?.latestTurn).toMatchObject({
      turnId: TurnId.make("turn-1"),
      state: "running",
      requestedAt: "2026-02-27T00:00:00.000Z",
      startedAt: "2026-02-27T00:00:05.000Z",
    });
  });

  it("does not replace interactive model settings with a scheduled-run override", () => {
    const thread = makeThread();
    const next = applyOrchestrationEvent(
      makeState(thread),
      makeEvent("thread.turn-start-requested", {
        threadId: thread.id,
        messageId: MessageId.make("scheduled-message"),
        modelSelection: {
          instanceId: thread.modelSelection.instanceId,
          model: "gpt-6.1-sol",
          options: [{ id: "reasoningEffort", value: "medium" }],
        },
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        scheduledFollowUp: {
          scheduleId: "schedule-1",
          runId: "run-1",
          revision: 1,
          expectedModelSelection: thread.modelSelection,
          expectedRuntimeMode: thread.runtimeMode,
          expectedInteractionMode: thread.interactionMode,
        },
        createdAt: "2026-02-27T00:00:00.000Z",
      }),
      localEnvironmentId,
    );
    expect(threadsOf(next)[0]?.modelSelection).toEqual(thread.modelSelection);
    expect(threadsOf(next)[0]?.session?.orchestrationStatus).toBe("starting");
  });

  it("does not regress latestTurn when an older turn diff completes late", () => {
    const state = makeState(
      makeThread({
        latestTurn: {
          turnId: TurnId.make("turn-2"),
          state: "running",
          requestedAt: "2026-02-27T00:00:02.000Z",
          startedAt: "2026-02-27T00:00:03.000Z",
          completedAt: null,
          assistantMessageId: null,
        },
      }),
    );

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.turn-diff-completed", {
        threadId: ThreadId.make("thread-1"),
        turnId: TurnId.make("turn-1"),
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.make("checkpoint-1"),
        status: "ready",
        files: [],
        assistantMessageId: MessageId.make("assistant-1"),
        completedAt: "2026-02-27T00:00:04.000Z",
      }),
      localEnvironmentId,
    );

    expect(threadsOf(next)[0]?.turnDiffSummaries).toHaveLength(1);
    expect(threadsOf(next)[0]?.latestTurn).toEqual(threadsOf(state)[0]?.latestTurn);
  });

  it("does not settle a running turn for missing provider diff metadata", () => {
    const turnId = TurnId.make("turn-1");
    const state = makeState(
      makeThread({
        latestTurn: {
          turnId,
          state: "running",
          requestedAt: "2026-02-27T00:00:00.000Z",
          startedAt: "2026-02-27T00:00:01.000Z",
          completedAt: null,
          assistantMessageId: null,
        },
        session: {
          provider: "codex" as never,
          status: "running",
          orchestrationStatus: "running",
          activeTurnId: turnId,
          createdAt: "2026-02-27T00:00:00.000Z",
          updatedAt: "2026-02-27T00:00:01.000Z",
        },
      }),
    );

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.turn-diff-completed", {
        threadId: ThreadId.make("thread-1"),
        turnId,
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.make("provider-diff:evt"),
        status: "missing",
        files: [],
        assistantMessageId: MessageId.make("assistant:placeholder"),
        completedAt: "2026-02-27T00:00:04.000Z",
      }),
      localEnvironmentId,
    );

    expect(threadsOf(next)[0]?.turnDiffSummaries).toHaveLength(1);
    expect(threadsOf(next)[0]?.latestTurn).toMatchObject({
      turnId,
      state: "running",
      completedAt: null,
      assistantMessageId: null,
    });
  });

  it("rebinds live turn diffs to the authoritative assistant message when it arrives later", () => {
    const turnId = TurnId.make("turn-1");
    const state = makeState(
      makeThread({
        latestTurn: {
          turnId,
          state: "completed",
          requestedAt: "2026-02-27T00:00:00.000Z",
          startedAt: "2026-02-27T00:00:00.000Z",
          completedAt: "2026-02-27T00:00:02.000Z",
          assistantMessageId: MessageId.make("assistant:turn-1"),
        },
        turnDiffSummaries: [
          {
            turnId,
            completedAt: "2026-02-27T00:00:02.000Z",
            status: "ready",
            checkpointTurnCount: 1,
            checkpointRef: CheckpointRef.make("checkpoint-1"),
            assistantMessageId: MessageId.make("assistant:turn-1"),
            files: [{ path: "src/app.ts", additions: 1, deletions: 0 }],
          },
        ],
      }),
    );

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.message-sent", {
        threadId: ThreadId.make("thread-1"),
        messageId: MessageId.make("assistant-real"),
        role: "assistant",
        text: "final answer",
        turnId,
        streaming: false,
        createdAt: "2026-02-27T00:00:03.000Z",
        updatedAt: "2026-02-27T00:00:03.000Z",
      }),
      localEnvironmentId,
    );

    expect(threadsOf(next)[0]?.turnDiffSummaries[0]?.assistantMessageId).toBe(
      MessageId.make("assistant-real"),
    );
    expect(threadsOf(next)[0]?.latestTurn?.assistantMessageId).toBe(
      MessageId.make("assistant-real"),
    );
  });

  it("reverts messages, plans, activities, and checkpoints by retained turns", () => {
    const state = makeState(
      makeThread({
        messages: [
          {
            id: MessageId.make("user-1"),
            role: "user",
            text: "first",
            turnId: TurnId.make("turn-1"),
            createdAt: "2026-02-27T00:00:00.000Z",
            completedAt: "2026-02-27T00:00:00.000Z",
            streaming: false,
          },
          {
            id: MessageId.make("assistant-1"),
            role: "assistant",
            text: "first reply",
            turnId: TurnId.make("turn-1"),
            createdAt: "2026-02-27T00:00:01.000Z",
            completedAt: "2026-02-27T00:00:01.000Z",
            streaming: false,
          },
          {
            id: MessageId.make("user-2"),
            role: "user",
            text: "second",
            turnId: TurnId.make("turn-2"),
            createdAt: "2026-02-27T00:00:02.000Z",
            completedAt: "2026-02-27T00:00:02.000Z",
            streaming: false,
          },
        ],
        proposedPlans: [
          {
            id: "plan-1",
            turnId: TurnId.make("turn-1"),
            planMarkdown: "plan 1",
            implementedAt: null,
            implementationThreadId: null,
            createdAt: "2026-02-27T00:00:00.000Z",
            updatedAt: "2026-02-27T00:00:00.000Z",
          },
          {
            id: "plan-2",
            turnId: TurnId.make("turn-2"),
            planMarkdown: "plan 2",
            implementedAt: null,
            implementationThreadId: null,
            createdAt: "2026-02-27T00:00:02.000Z",
            updatedAt: "2026-02-27T00:00:02.000Z",
          },
        ],
        activities: [
          {
            id: EventId.make("activity-1"),
            tone: "info",
            kind: "step",
            summary: "one",
            payload: {},
            turnId: TurnId.make("turn-1"),
            createdAt: "2026-02-27T00:00:00.000Z",
          },
          {
            id: EventId.make("activity-2"),
            tone: "info",
            kind: "step",
            summary: "two",
            payload: {},
            turnId: TurnId.make("turn-2"),
            createdAt: "2026-02-27T00:00:02.000Z",
          },
        ],
        turnDiffSummaries: [
          {
            turnId: TurnId.make("turn-1"),
            completedAt: "2026-02-27T00:00:01.000Z",
            status: "ready",
            checkpointTurnCount: 1,
            checkpointRef: CheckpointRef.make("ref-1"),
            files: [],
          },
          {
            turnId: TurnId.make("turn-2"),
            completedAt: "2026-02-27T00:00:03.000Z",
            status: "ready",
            checkpointTurnCount: 2,
            checkpointRef: CheckpointRef.make("ref-2"),
            files: [],
          },
        ],
      }),
    );

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.reverted", {
        threadId: ThreadId.make("thread-1"),
        turnCount: 1,
      }),
      localEnvironmentId,
    );

    expect(threadsOf(next)[0]?.messages.map((message) => message.id)).toEqual([
      "user-1",
      "assistant-1",
    ]);
    expect(threadsOf(next)[0]?.proposedPlans.map((plan) => plan.id)).toEqual(["plan-1"]);
    expect(threadsOf(next)[0]?.activities.map((activity) => activity.id)).toEqual([
      EventId.make("activity-1"),
    ]);
    expect(threadsOf(next)[0]?.turnDiffSummaries.map((summary) => summary.turnId)).toEqual([
      TurnId.make("turn-1"),
    ]);
  });

  it("clears pending source proposed plans after revert before a new session-set event", () => {
    const thread = makeThread({
      latestTurn: {
        turnId: TurnId.make("turn-2"),
        state: "completed",
        requestedAt: "2026-02-27T00:00:02.000Z",
        startedAt: "2026-02-27T00:00:02.000Z",
        completedAt: "2026-02-27T00:00:03.000Z",
        assistantMessageId: MessageId.make("assistant-2"),
        sourceProposedPlan: {
          threadId: ThreadId.make("thread-source"),
          planId: "plan-2" as never,
        },
      },
      pendingSourceProposedPlan: {
        threadId: ThreadId.make("thread-source"),
        planId: "plan-2" as never,
      },
      turnDiffSummaries: [
        {
          turnId: TurnId.make("turn-1"),
          completedAt: "2026-02-27T00:00:01.000Z",
          status: "ready",
          checkpointTurnCount: 1,
          checkpointRef: CheckpointRef.make("ref-1"),
          files: [],
        },
        {
          turnId: TurnId.make("turn-2"),
          completedAt: "2026-02-27T00:00:03.000Z",
          status: "ready",
          checkpointTurnCount: 2,
          checkpointRef: CheckpointRef.make("ref-2"),
          files: [],
        },
      ],
    });
    const reverted = applyOrchestrationEvent(
      makeState(thread),
      makeEvent("thread.reverted", {
        threadId: thread.id,
        turnCount: 1,
      }),
      localEnvironmentId,
    );

    expect(threadsOf(reverted)[0]?.pendingSourceProposedPlan).toBeUndefined();

    const next = applyOrchestrationEvent(
      reverted,
      makeEvent("thread.session-set", {
        threadId: thread.id,
        session: {
          threadId: thread.id,
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: TurnId.make("turn-3"),
          lastError: null,
          updatedAt: "2026-02-27T00:00:04.000Z",
        },
      }),
      localEnvironmentId,
    );

    expect(threadsOf(next)[0]?.latestTurn).toMatchObject({
      turnId: TurnId.make("turn-3"),
      state: "running",
    });
    expect(threadsOf(next)[0]?.latestTurn?.sourceProposedPlan).toBeUndefined();
  });

  it("does not extend a completed turn when accepted settings arrive after completion", () => {
    const turnId = TurnId.make("fast-completed-turn");
    const completedAt = "2026-02-27T00:00:10.000Z";
    const thread = makeThread({
      latestTurn: {
        turnId,
        state: "completed",
        requestedAt: "2026-02-27T00:00:00.000Z",
        startedAt: "2026-02-27T00:00:01.000Z",
        completedAt,
        assistantMessageId: MessageId.make("fast-completed-assistant"),
      },
    });
    const state = makeState(thread);
    const activity = makeTurnConfigurationActivity({
      id: "late-accepted-settings",
      turnId,
      createdAt: "2026-02-27T00:00:30.000Z",
    });
    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.activity-appended", { threadId: thread.id, activity }),
      localEnvironmentId,
    );
    expect(threadsOf(next)[0]?.latestTurn).toEqual(thread.latestTurn);
    expect(threadsOf(next)[0]?.activities).toContainEqual(activity);
    // The exception is exact to presentation metadata. Existing late native
    // work still advances the terminal completion edge as it did before.
    const withLateTool = applyOrchestrationEvent(
      state,
      makeEvent("thread.activity-appended", {
        threadId: thread.id,
        activity: {
          ...activity,
          id: EventId.make("late-real-work"),
          kind: "tool.completed",
          payload: {},
        },
      }),
      localEnvironmentId,
    );
    expect(threadsOf(withLateTool)[0]?.latestTurn?.completedAt).toBe(activity.createdAt);
  });

  it("uses aggregate order for same-millisecond subagent restarts live and after reconnect", () => {
    const turnId = TurnId.make("turn-same-millisecond-subagent-restart");
    const childId = "provider-reused-child";
    const priorStartedAt = "2026-02-27T00:00:01.000Z";
    const restartedAt = "2026-02-27T00:10:36.000Z";
    const collidedAt = "2026-02-27T00:10:36.745Z";
    const priorTerminal: Thread["activities"][number] = {
      id: EventId.make("prior-terminal-edge"),
      tone: "info",
      kind: "task.completed",
      summary: "Subagent completed",
      payload: {
        taskId: childId,
        status: "completed",
        subagent: {
          threadId: childId,
          label: "Source factory",
          status: "completed",
          startedAt: priorStartedAt,
        },
      },
      turnId,
      sequence: 10,
      createdAt: "2026-02-27T00:07:34.448Z",
    };
    const delayedTerminalProgress: Thread["activities"][number] = {
      // The id deliberately sorts after the restart id. Opaque identity order
      // must never decide which equal-millisecond lifecycle edge wins.
      id: EventId.make("z-delayed-terminal-progress"),
      tone: "info",
      kind: "task.progress",
      summary: "Turn settings",
      payload: {
        taskId: childId,
        status: "completed",
        subagent: {
          threadId: childId,
          label: "Source factory",
          status: "completed",
          startedAt: priorStartedAt,
        },
      },
      turnId,
      // This obsolete provider/session-local value conflicts with canonical
      // aggregate order and must be replaced by the enclosing event sequence.
      sequence: 999,
      createdAt: collidedAt,
    };
    const restart: Thread["activities"][number] = {
      id: EventId.make("a-new-generation-start"),
      tone: "info",
      kind: "task.started",
      summary: "Subagent started",
      payload: {
        taskId: childId,
        subagent: {
          threadId: childId,
          label: "Source factory",
          status: "active",
          startedAt: restartedAt,
        },
      },
      turnId,
      sequence: 1,
      createdAt: collidedAt,
    };
    const thread = makeThread({
      latestTurn: {
        turnId,
        state: "running",
        requestedAt: "2026-02-27T00:10:35.000Z",
        startedAt: "2026-02-27T00:10:35.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      activities: [priorTerminal],
    });

    const afterDelayedProgress = applyOrchestrationEvent(
      makeState(thread),
      makeEvent(
        "thread.activity-appended",
        { threadId: thread.id, activity: delayedTerminalProgress },
        { sequence: 20 },
      ),
      localEnvironmentId,
    );
    const live = applyOrchestrationEvent(
      afterDelayedProgress,
      makeEvent(
        "thread.activity-appended",
        { threadId: thread.id, activity: restart },
        { sequence: 21 },
      ),
      localEnvironmentId,
    );
    const liveThread = threadsOf(live)[0]!;
    expect(
      liveThread.activities
        .filter((activity) => activity.createdAt === collidedAt)
        .map((activity) => [activity.id, activity.sequence]),
    ).toEqual([
      ["z-delayed-terminal-progress", 20],
      ["a-new-generation-start", 21],
    ]);
    expect(
      deriveActiveSubagentWorkEntries(liveThread.activities, turnId)[0]?.subagent,
    ).toMatchObject({
      id: childId,
      status: "active",
      startedAt: restartedAt,
    });

    // A detail reconnect does not have the enclosing events. The server
    // snapshot therefore carries their canonical aggregate sequences on each
    // activity. Reverse the transport array to prove semantic reconstruction
    // is sequence-driven and matches the live reducer.
    const reconnected = syncServerThreadDetail(
      makeEmptyState(),
      {
        id: thread.id,
        projectId: thread.projectId,
        title: thread.title,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        latestTurn: thread.latestTurn,
        createdAt: thread.createdAt,
        updatedAt: collidedAt,
        archivedAt: null,
        deletedAt: null,
        messages: [],
        proposedPlans: [],
        activities: liveThread.activities.toReversed(),
        checkpoints: [],
        session: null,
        goal: null,
      },
      localEnvironmentId,
      21,
    );
    const reconnectedActivities = threadsOf(reconnected)[0]?.activities ?? [];
    expect(
      deriveActiveSubagentWorkEntries(reconnectedActivities, turnId)[0]?.subagent,
    ).toMatchObject({
      id: childId,
      status: "active",
      startedAt: restartedAt,
    });
  });

  it.each(["running", "completed"] as const)(
    "retains only one valid exact-current configuration beyond 500 rows while %s and after snapshot reload",
    (state) => {
      const turnId = TurnId.make("long-settings-turn");
      const configurations = [
        makeTurnConfigurationActivity({ id: "settings-obsolete", turnId, sequence: 1 }),
        makeTurnConfigurationActivity({
          id: "settings-other-turn",
          turnId: TurnId.make("historical-settings-turn"),
          sequence: 2,
        }),
        makeTurnConfigurationActivity({ id: "settings-latest", turnId, sequence: 3 }),
        makeTurnConfigurationActivity({
          id: "settings-malformed",
          turnId,
          sequence: 4,
          providerDisplayName: "x".repeat(201),
        }),
      ];
      const ordinaryTail: Thread["activities"] = Array.from({ length: 500 }, (_, index) => ({
        id: EventId.make(`settings-tail-${index}`),
        tone: "tool" as const,
        kind: "tool.completed",
        summary: "Ordinary activity",
        payload: {},
        turnId,
        sequence: index + 5,
        createdAt: "2026-02-27T00:01:00.000Z",
      }));
      const thread = makeThread({
        latestTurn: {
          turnId,
          state,
          requestedAt: "2026-02-27T00:00:00.000Z",
          startedAt: "2026-02-27T00:00:01.000Z",
          completedAt: state === "completed" ? "2026-02-27T00:02:00.000Z" : null,
          assistantMessageId: null,
        },
        activities: [...configurations, ...ordinaryTail],
      });
      const newestActivity = {
        ...ordinaryTail[0]!,
        id: EventId.make("settings-tail-newest"),
        sequence: 505,
        createdAt: "2026-02-27T00:02:00.000Z",
      };
      const next = applyOrchestrationEvent(
        makeState(thread),
        makeEvent(
          "thread.activity-appended",
          { threadId: thread.id, activity: newestActivity },
          { sequence: 505 },
        ),
        localEnvironmentId,
      );
      const retained = threadsOf(next)[0]!.activities;
      expect(retained).toHaveLength(501);
      expect(
        retained.filter((activity) => activity.kind === "provider.turn.configuration"),
      ).toEqual([configurations[2]]);
      expect(retained.some((activity) => activity.id === "settings-tail-0")).toBe(false);

      // The server's compact snapshot carries this same one-row exception.
      // Reloading it and receiving further live events must not drop the row
      // merely because it remains chronologically older than the tool tail.
      const snapshot = syncServerThreadDetail(
        makeEmptyState(),
        {
          id: thread.id,
          projectId: thread.projectId,
          title: thread.title,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          branch: thread.branch,
          worktreePath: thread.worktreePath,
          latestTurn: threadsOf(next)[0]!.latestTurn,
          createdAt: thread.createdAt,
          updatedAt: "2026-02-27T00:02:00.000Z",
          archivedAt: null,
          deletedAt: null,
          messages: [],
          proposedPlans: [],
          activities: retained,
          checkpoints: [],
          session: null,
          goal: null,
        },
        localEnvironmentId,
      );
      expect(threadsOf(snapshot)[0]?.activities).toHaveLength(501);
      const afterReload = applyOrchestrationEvent(
        snapshot,
        makeEvent(
          "thread.activity-appended",
          {
            threadId: thread.id,
            activity: {
              ...newestActivity,
              id: EventId.make("settings-after-reload"),
              sequence: 506,
            },
          },
          { sequence: 506 },
        ),
        localEnvironmentId,
      );
      const afterReloadActivities = threadsOf(afterReload)[0]!.activities;
      expect(afterReloadActivities).toHaveLength(501);
      expect(
        afterReloadActivities.filter((activity) => activity.kind === "provider.turn.configuration"),
      ).toEqual([configurations[2]]);
    },
  );

  it.each(["approval", "user-input"] as const)(
    "keeps an unresolved %s visible beyond the tool tail until its exact resolution",
    (kind) => {
      const oldTurn = TurnId.make("completed-request-owner");
      const currentTurn = TurnId.make("current-request-tail");
      const requested: Thread["activities"][number] = {
        id: EventId.make(`${kind}-request-before-tail`),
        turnId: oldTurn,
        tone: "info",
        kind: `${kind}.requested`,
        summary: "Pending request",
        sequence: 1,
        createdAt: "2026-02-27T00:00:01.000Z",
        payload:
          kind === "approval"
            ? {
                requestId: "request-before-tail",
                requestKind: "command",
                defaultToNo: true,
                suppressAlwaysAllowRule: true,
              }
            : {
                requestId: "request-before-tail",
                isBlocking: true,
                questions: [
                  {
                    id: "question-before-tail",
                    header: "Choice",
                    question: "Keep this pending question visible?",
                    options: [{ label: "Yes", description: "Keep the original request" }],
                  },
                ],
              },
      };
      const ordinaryTail = Array.from({ length: 500 }, (_, index) => ({
        id: EventId.make(`request-tail-${index}`),
        turnId: currentTurn,
        tone: "tool" as const,
        kind: "tool.completed",
        summary: "Unrelated work",
        payload: null,
        sequence: index + 2,
        createdAt: "2026-02-27T00:01:00.000Z",
      }));
      const thread = makeThread({
        latestTurn: {
          turnId: currentTurn,
          state: "running",
          requestedAt: "2026-02-27T00:00:30.000Z",
          startedAt: "2026-02-27T00:00:31.000Z",
          completedAt: null,
          assistantMessageId: null,
        },
        activities: [requested, ...ordinaryTail],
      });
      const newest = {
        ...ordinaryTail[0]!,
        id: EventId.make("request-tail-newest"),
        sequence: 502,
      };
      const retainedState = applyOrchestrationEvent(
        makeState(thread),
        makeEvent(
          "thread.activity-appended",
          { threadId: thread.id, activity: newest },
          { sequence: 502 },
        ),
        localEnvironmentId,
      );
      const retained = threadsOf(retainedState)[0]!.activities;
      expect(retained.find((activity) => activity.id === requested.id)).toEqual(requested);
      expect(retained.filter((activity) => activity.kind === "tool.completed")).toHaveLength(500);
      const pending =
        kind === "approval" ? derivePendingApprovals(retained) : derivePendingUserInputs(retained);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.requestId).toBe("request-before-tail");
      if (kind === "approval") {
        expect(pending[0]).toMatchObject({ defaultToNo: true, suppressAlwaysAllowRule: true });
      }

      // The terminal witness has a lower wall clock deliberately. Its newer
      // canonical sequence still settles only this exact request; age and the
      // unrelated current turn did not authorize retiring it earlier.
      const resolved = {
        ...requested,
        id: EventId.make(`${kind}-resolved-before-clock`),
        kind: `${kind}.resolved`,
        sequence: 503,
        createdAt: "2026-02-27T00:00:00.000Z",
        payload: { requestId: "request-before-tail" },
      };
      const settledState = applyOrchestrationEvent(
        retainedState,
        makeEvent(
          "thread.activity-appended",
          { threadId: thread.id, activity: resolved },
          { sequence: 503 },
        ),
        localEnvironmentId,
      );
      const settled = threadsOf(settledState)[0]!.activities;
      expect(derivePendingApprovals(settled)).toEqual([]);
      expect(derivePendingUserInputs(settled)).toEqual([]);
      expect(settled.some((activity) => activity.id === requested.id)).toBe(false);
    },
  );

  it("retains terminal context when a legacy requested row stays in the ordinary activity tail", () => {
    const requestId = "legacy-tail-request";
    const requested: Thread["activities"][number] = {
      id: EventId.make("z-legacy-requested"),
      turnId: null,
      tone: "info",
      kind: "approval.requested",
      summary: "Approval requested",
      payload: { requestId, requestKind: "command" },
      createdAt: "2026-02-27T00:00:00.000Z",
    };
    const resolved = {
      ...requested,
      id: EventId.make("a-legacy-resolved"),
      kind: "approval.resolved",
      payload: { requestId, decision: "cancel" },
    };
    const ordinaryTail = Array.from({ length: 500 }, (_, index) => ({
      ...requested,
      id: EventId.make(`m-legacy-tool-${String(index).padStart(3, "0")}`),
      kind: "tool.completed",
      payload: null,
    }));
    const thread = makeThread({ activities: [resolved, ...ordinaryTail, requested] });
    const next = applyOrchestrationEvent(
      makeState(thread),
      makeEvent(
        "thread.activity-appended",
        {
          threadId: thread.id,
          activity: { ...ordinaryTail[0]!, id: EventId.make("legacy-newest-tool") },
        },
        { sequence: 1 },
      ),
      localEnvironmentId,
    );
    const retained = threadsOf(next)[0]!.activities;
    expect(retained.find((activity) => activity.id === requested.id)).toEqual(requested);
    expect(retained.find((activity) => activity.id === resolved.id)).toEqual(resolved);
    expect(derivePendingApprovals(retained)).toEqual([]);
  });

  it("publishes bounded request omission and accepts a fresh complete detail snapshot", () => {
    const requests: Thread["activities"] = Array.from({ length: 65 }, (_, index) => ({
      id: EventId.make(`overflow-request-${index}`),
      turnId: null,
      tone: "info",
      kind: "approval.requested",
      summary: "Approval requested",
      payload: { requestId: `overflow-${index}`, requestKind: "command" },
      sequence: index,
      createdAt: "2026-02-27T00:00:00.000Z",
    }));
    const ordinaryTail: Thread["activities"] = Array.from({ length: 500 }, (_, index) => ({
      id: EventId.make(`overflow-tool-${index}`),
      turnId: null,
      tone: "tool",
      kind: "tool.completed",
      summary: "Unrelated work",
      payload: null,
      sequence: index + 65,
      createdAt: "2026-02-27T00:01:00.000Z",
    }));
    const thread = makeThread({
      activities: [...requests, ...ordinaryTail],
      pendingRequestRetentionTruncated: false,
    });
    const newest = { ...ordinaryTail[0]!, id: EventId.make("overflow-newest"), sequence: 565 };
    const bounded = applyOrchestrationEvent(
      makeState(thread),
      makeEvent(
        "thread.activity-appended",
        { threadId: thread.id, activity: newest },
        { sequence: 565 },
      ),
      localEnvironmentId,
    );
    const current = threadsOf(bounded)[0]!;
    expect(current.pendingRequestRetentionTruncated).toBe(true);
    expect(derivePendingApprovals(current.activities)).toHaveLength(64);
    expect(current.activities.some((activity) => activity.id === requests[0]!.id)).toBe(false);
    expect(
      current.activities.filter((activity) => activity.kind === "tool.completed"),
    ).toHaveLength(500);

    const resolved = {
      ...requests[64]!,
      id: EventId.make("overflow-latest-resolved"),
      kind: "approval.resolved",
      payload: { requestId: "overflow-64", decision: "cancel" },
      sequence: 566,
    };
    const afterResolution = applyOrchestrationEvent(
      bounded,
      makeEvent(
        "thread.activity-appended",
        { threadId: thread.id, activity: resolved },
        { sequence: 566 },
      ),
      localEnvironmentId,
    );
    // The omitted request is not in this retained subset. Settling a visible
    // request cannot prove that the hidden one disappeared as well.
    expect(threadsOf(afterResolution)[0]?.pendingRequestRetentionTruncated).toBe(true);

    const refreshed = syncServerThreadDetail(
      afterResolution,
      {
        id: thread.id,
        projectId: thread.projectId,
        title: thread.title,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        latestTurn: null,
        createdAt: thread.createdAt,
        updatedAt: "2026-02-27T00:02:00.000Z",
        archivedAt: null,
        deletedAt: null,
        messages: [],
        proposedPlans: [],
        activities: [...requests.slice(0, 64), ...ordinaryTail.slice(2), newest, resolved],
        checkpoints: [],
        session: null,
        goal: null,
        pendingRequestRetentionTruncated: false,
      },
      localEnvironmentId,
      566,
    );
    const complete = threadsOf(refreshed)[0]!;
    expect(complete.pendingRequestRetentionTruncated).toBe(false);
    expect(derivePendingApprovals(complete.activities)).toHaveLength(64);
    expect(complete.activities.some((activity) => activity.id === requests[0]!.id)).toBe(true);
  });

  it("retains only admitted workflow root lifecycle beyond the tail and binds runtime/account incarnations", () => {
    const turnId = TurnId.make("turn-long-workflow");
    const providerInstanceId = ProviderInstanceId.make("claude-workflow-a");
    const runtimeId = SubagentRuntimeId.make("10000000-0000-4000-8000-000000000001");
    const workflow = {
      providerInstanceId,
      runtimeId,
      name: "Review workflow",
      phases: [{ index: 1, title: "Explore" }],
      agents: [
        { index: 1, phaseIndex: 1, status: "completed", totalTokens: 1000, durationMs: 2000 },
      ],
    };
    const rootActivity = (
      sequence: number,
      kind: string,
      payload: Record<string, unknown> = {},
    ): Thread["activities"][number] => ({
      id: EventId.make(`workflow-retention-${sequence}`),
      sequence,
      kind,
      tone: "info",
      summary: "Workflow lifecycle",
      turnId,
      createdAt: "2026-10-09T00:00:01.000Z",
      payload: { taskId: "same-root", workflow, ...payload },
    });
    const lifecycle = [
      rootActivity(1, "task.started", { detail: "Review implementation" }),
      rootActivity(2, "task.progress", { detail: "Obsolete progress" }),
      rootActivity(3, "task.completed", {
        status: "completed",
        usage: { total_tokens: 1000, duration_ms: 2000 },
      }),
      rootActivity(4, "task.progress", {
        detail: "Delayed progress",
        usage: { total_tokens: 9999 },
      }),
      rootActivity(5, "task.progress", {
        workflow: { ...workflow, providerInstanceId: ProviderInstanceId.make("claude-workflow-b") },
        detail: "Foreign account",
      }),
      rootActivity(6, "task.progress", {
        workflow: {
          ...workflow,
          runtimeId: SubagentRuntimeId.make("20000000-0000-4000-8000-000000000001"),
        },
        detail: "Foreign query",
      }),
      rootActivity(7, "task.progress", {
        taskId: "invalid-workflow",
        workflow: { ...workflow, phases: [], agents: undefined },
        detail: "Malformed paired arrays",
      }),
    ];
    const ordinaryTail: Thread["activities"] = Array.from({ length: 500 }, (_, index) => ({
      id: EventId.make(`workflow-retention-tail-${index}`),
      sequence: index + 8,
      kind: "tool.completed",
      tone: "tool",
      summary: "Ordinary activity",
      turnId,
      createdAt: "2026-10-09T00:01:00.000Z",
      payload: {},
    }));
    const thread = makeThread({
      latestTurn: {
        turnId,
        state: "running",
        requestedAt: "2026-10-09T00:00:00.000Z",
        startedAt: "2026-10-09T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      activities: [...lifecycle, ...ordinaryTail],
    });
    const newest = {
      ...ordinaryTail[0]!,
      id: EventId.make("workflow-retention-newest"),
      sequence: 508,
    };
    const next = applyOrchestrationEvent(
      makeState(thread),
      makeEvent(
        "thread.activity-appended",
        { threadId: thread.id, activity: newest },
        { sequence: 2100 },
      ),
      localEnvironmentId,
    );
    const retained = threadsOf(next)[0]?.activities ?? [];
    expect(retained.filter((row) => row.kind.startsWith("task.")).map((row) => row.id)).toEqual([
      "workflow-retention-1",
      "workflow-retention-3",
      "workflow-retention-4",
      "workflow-retention-5",
      "workflow-retention-6",
    ]);
    expect(retained).toHaveLength(505);
    expect(
      deriveWorkflowTasks({
        providerInstanceId,
        runtimeSession: { subagentRuntimeId: runtimeId, orchestrationStatus: "running" },
        activities: retained,
      })[0],
    ).toMatchObject({ status: "completed", totalTokens: 1000, durationMs: 2000 });
    // Detail hydration uses the same compact projection and must not invent
    // child identities for the single numeric snapshot agent.
    const hydrated = syncServerThreadDetail(
      makeState(makeThread({ id: thread.id })),
      {
        id: thread.id,
        projectId: thread.projectId,
        title: thread.title,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        latestTurn: thread.latestTurn,
        createdAt: thread.createdAt,
        updatedAt: "2026-10-09T00:02:00.000Z",
        archivedAt: null,
        deletedAt: null,
        messages: [],
        proposedPlans: [],
        activities: retained,
        checkpoints: [],
        session: null,
        goal: null,
      },
      localEnvironmentId,
      2200,
    );
    expect(
      threadsOf(hydrated)[0]
        ?.activities.filter((row) => row.kind.startsWith("task."))
        .map((row) => row.id),
    ).toEqual([
      "workflow-retention-1",
      "workflow-retention-3",
      "workflow-retention-4",
      "workflow-retention-5",
      "workflow-retention-6",
    ]);
  });

  it("retains compact subagent lifecycle state beyond the live activity tail", () => {
    const turnId = TurnId.make("turn-long-subagents");
    const child = {
      threadId: "provider-child-1",
      label: "Audit long turn",
      status: "active",
      startedAt: "2026-02-27T00:00:01.000Z",
    } as const;
    const lifecycle: Thread["activities"] = [
      {
        id: EventId.make("subagent-start"),
        tone: "info",
        kind: "task.started",
        summary: "Subagent started",
        payload: { taskId: child.threadId, subagent: child },
        turnId,
        sequence: 1,
        createdAt: "2026-02-27T00:00:01.000Z",
      },
      {
        id: EventId.make("subagent-progress-obsolete"),
        tone: "info",
        kind: "task.progress",
        summary: "Subagent update",
        payload: { taskId: child.threadId, detail: "Old detail", subagent: child },
        turnId,
        sequence: 2,
        createdAt: "2026-02-27T00:00:02.000Z",
      },
      {
        id: EventId.make("subagent-progress-latest"),
        tone: "info",
        kind: "task.progress",
        summary: "Subagent update",
        payload: { taskId: child.threadId, detail: "Latest detail", subagent: child },
        turnId,
        sequence: 3,
        createdAt: "2026-02-27T00:00:03.000Z",
      },
      {
        id: EventId.make("subagent-completed"),
        tone: "info",
        kind: "task.completed",
        summary: "Subagent completed",
        payload: {
          taskId: child.threadId,
          status: "completed",
          subagent: { ...child, status: "completed" },
        },
        turnId,
        sequence: 4,
        createdAt: "2026-02-27T00:00:04.000Z",
      },
    ];
    const ordinaryTail: Thread["activities"] = Array.from({ length: 500 }, (_, index) => ({
      id: EventId.make(`ordinary-${String(index + 1).padStart(4, "0")}`),
      tone: "tool" as const,
      kind: "tool.completed",
      summary: `Ordinary activity ${index + 1}`,
      payload: {},
      turnId,
      sequence: index + 5,
      createdAt: "2026-02-27T00:01:00.000Z",
    }));
    const thread = makeThread({
      latestTurn: {
        turnId,
        state: "running",
        requestedAt: "2026-02-27T00:00:00.000Z",
        startedAt: "2026-02-27T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      activities: [...lifecycle, ...ordinaryTail],
    });

    const next = applyOrchestrationEvent(
      makeState(thread),
      makeEvent(
        "thread.activity-appended",
        {
          threadId: thread.id,
          activity: {
            id: EventId.make("ordinary-newest"),
            tone: "tool",
            kind: "tool.completed",
            summary: "Newest ordinary activity",
            payload: {},
            turnId,
            sequence: 505,
            createdAt: "2026-02-27T00:02:00.000Z",
          },
        },
        { sequence: 2_000 },
      ),
      localEnvironmentId,
    );

    const retained = threadsOf(next)[0]?.activities ?? [];
    expect(retained).toHaveLength(503);
    expect(retained.some((activity) => activity.id === "subagent-progress-obsolete")).toBe(false);
    expect(
      retained
        .filter((activity) => activity.kind.startsWith("task."))
        .map((activity) => activity.id),
    ).toEqual(["subagent-start", "subagent-progress-latest", "subagent-completed"]);
  });

  it("retains an active structured child from an older turn across a later turn's activity tail", () => {
    const olderTurnId = TurnId.make("turn-background-child");
    const currentTurnId = TurnId.make("turn-current-work");
    const start: Thread["activities"][number] = {
      id: EventId.make("older-turn-subagent-start"),
      tone: "info",
      kind: "task.started",
      summary: "Subagent started",
      payload: {
        taskId: "provider-background-child",
        subagent: {
          threadId: "provider-background-child",
          label: "Background audit",
          status: "active",
          startedAt: "2026-02-27T00:00:01.000Z",
        },
      },
      turnId: olderTurnId,
      sequence: 1,
      createdAt: "2026-02-27T00:00:01.000Z",
    };
    const ordinaryTail: Thread["activities"] = Array.from({ length: 500 }, (_, index) => ({
      id: EventId.make(`cross-turn-ordinary-${String(index + 1).padStart(4, "0")}`),
      tone: "tool" as const,
      kind: "tool.completed",
      summary: "Ordinary current-turn activity",
      payload: {},
      turnId: currentTurnId,
      sequence: index + 2,
      createdAt: "2026-02-27T00:01:00.000Z",
    }));
    const thread = makeThread({
      latestTurn: {
        turnId: currentTurnId,
        state: "running",
        requestedAt: "2026-02-27T00:00:30.000Z",
        startedAt: "2026-02-27T00:00:30.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      activities: [start, ...ordinaryTail],
    });

    const next = applyOrchestrationEvent(
      makeState(thread),
      makeEvent(
        "thread.activity-appended",
        {
          threadId: thread.id,
          activity: {
            ...ordinaryTail[0]!,
            id: EventId.make("cross-turn-ordinary-newest"),
            sequence: 502,
            createdAt: "2026-02-27T00:02:00.000Z",
          },
        },
        { sequence: 2_050 },
      ),
      localEnvironmentId,
    );

    const retained = threadsOf(next)[0]?.activities ?? [];
    expect(retained).toHaveLength(501);
    expect(retained).toContainEqual(start);
    expect(
      deriveActiveSubagentWorkEntries(retained, currentTurnId).map((entry) => entry.subagent?.id),
    ).toEqual(["provider-background-child"]);
  });

  it("retains prior-turn terminal authority when delayed progress outlives the ordinary tail", () => {
    const olderTurnId = TurnId.make("turn-terminal-background-child");
    const currentTurnId = TurnId.make("turn-after-terminal-child");
    const presentation = {
      threadId: "provider-terminal-child",
      label: "Completed audit",
      status: "active",
      startedAt: "2026-02-27T00:00:01.000Z",
    } as const;
    const lifecycle: Thread["activities"] = [
      {
        id: EventId.make("prior-child-start"),
        tone: "info",
        kind: "task.started",
        summary: "Subagent started",
        payload: { taskId: presentation.threadId, subagent: presentation },
        turnId: olderTurnId,
        sequence: 1,
        createdAt: "2026-02-27T00:00:01.000Z",
      },
      {
        id: EventId.make("prior-child-completed"),
        tone: "info",
        kind: "task.completed",
        summary: "Subagent completed",
        payload: {
          taskId: presentation.threadId,
          status: "completed",
          subagent: { ...presentation, status: "completed" },
        },
        turnId: olderTurnId,
        sequence: 2,
        createdAt: "2026-02-27T00:00:02.000Z",
      },
      {
        id: EventId.make("prior-child-delayed-progress"),
        tone: "info",
        kind: "task.progress",
        summary: "Subagent update",
        payload: {
          taskId: presentation.threadId,
          detail: "Delayed replay",
          subagent: presentation,
        },
        turnId: olderTurnId,
        sequence: 3,
        createdAt: "2026-02-27T00:00:03.000Z",
      },
    ];
    const ordinaryTail: Thread["activities"] = Array.from({ length: 500 }, (_, index) => ({
      id: EventId.make(`terminal-boundary-ordinary-${String(index + 1).padStart(4, "0")}`),
      tone: "tool" as const,
      kind: "tool.completed",
      summary: "Ordinary later-turn activity",
      payload: {},
      turnId: currentTurnId,
      sequence: index + 4,
      createdAt: "2026-02-27T00:01:00.000Z",
    }));
    const thread = makeThread({
      latestTurn: {
        turnId: currentTurnId,
        state: "running",
        requestedAt: "2026-02-27T00:00:30.000Z",
        startedAt: "2026-02-27T00:00:30.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      activities: [...lifecycle, ...ordinaryTail],
    });

    const next = applyOrchestrationEvent(
      makeState(thread),
      makeEvent(
        "thread.activity-appended",
        {
          threadId: thread.id,
          activity: {
            ...ordinaryTail[0]!,
            id: EventId.make("terminal-boundary-ordinary-newest"),
            sequence: 504,
            createdAt: "2026-02-27T00:02:00.000Z",
          },
        },
        { sequence: 2_060 },
      ),
      localEnvironmentId,
    );

    const retained = threadsOf(next)[0]?.activities ?? [];
    expect(
      retained.filter((activity) => activity.turnId === olderTurnId).map((activity) => activity.id),
    ).toEqual(["prior-child-start", "prior-child-completed", "prior-child-delayed-progress"]);
    expect(deriveSubagentWorkEntries(retained, olderTurnId)[0]?.subagent).toMatchObject({
      id: presentation.threadId,
      status: "completed",
      completedAt: "2026-02-27T00:00:02.000Z",
    });
    expect(deriveActiveSubagentWorkEntries(retained, currentTurnId)).toEqual([]);
  });

  it("retains explicit restart authority after a prior-turn terminal edge", () => {
    const olderTurnId = TurnId.make("turn-restarted-background-child");
    const currentTurnId = TurnId.make("turn-after-restarted-child");
    const childId = "provider-restarted-child";
    const lifecycle: Thread["activities"] = [
      {
        id: EventId.make("restarted-child-completed"),
        tone: "info",
        kind: "task.completed",
        summary: "Subagent completed",
        payload: {
          taskId: childId,
          status: "completed",
          subagent: { threadId: childId, label: "Reusable worker", status: "completed" },
        },
        turnId: olderTurnId,
        sequence: 1,
        createdAt: "2026-02-27T00:00:01.000Z",
      },
      {
        id: EventId.make("restarted-child-start"),
        tone: "info",
        kind: "task.started",
        summary: "Subagent restarted",
        payload: {
          taskId: childId,
          subagent: {
            threadId: childId,
            label: "Reusable worker",
            status: "active",
            startedAt: "2026-02-27T00:00:02.000Z",
          },
        },
        turnId: olderTurnId,
        sequence: 2,
        createdAt: "2026-02-27T00:00:02.000Z",
      },
      {
        id: EventId.make("restarted-child-progress"),
        tone: "info",
        kind: "task.progress",
        summary: "Subagent update",
        payload: {
          taskId: childId,
          detail: "Working after restart",
          subagent: { threadId: childId, label: "Reusable worker", status: "active" },
        },
        turnId: olderTurnId,
        sequence: 3,
        createdAt: "2026-02-27T00:00:03.000Z",
      },
    ];
    const ordinaryTail: Thread["activities"] = Array.from({ length: 500 }, (_, index) => ({
      id: EventId.make(`restart-boundary-ordinary-${String(index + 1).padStart(4, "0")}`),
      tone: "tool" as const,
      kind: "tool.completed",
      summary: "Ordinary later-turn activity",
      payload: {},
      turnId: currentTurnId,
      sequence: index + 4,
      createdAt: "2026-02-27T00:01:00.000Z",
    }));
    const thread = makeThread({
      latestTurn: {
        turnId: currentTurnId,
        state: "running",
        requestedAt: "2026-02-27T00:00:30.000Z",
        startedAt: "2026-02-27T00:00:30.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      activities: [...lifecycle, ...ordinaryTail],
    });
    const next = applyOrchestrationEvent(
      makeState(thread),
      makeEvent(
        "thread.activity-appended",
        {
          threadId: thread.id,
          activity: {
            ...ordinaryTail[0]!,
            id: EventId.make("restart-boundary-ordinary-newest"),
            sequence: 504,
          },
        },
        { sequence: 2_070 },
      ),
      localEnvironmentId,
    );
    const retained = threadsOf(next)[0]?.activities ?? [];

    expect(
      retained.filter((activity) => activity.turnId === olderTurnId).map((activity) => activity.id),
    ).toEqual(["restarted-child-completed", "restarted-child-start", "restarted-child-progress"]);
    expect(deriveActiveSubagentWorkEntries(retained, currentTurnId)[0]?.subagent).toMatchObject({
      id: childId,
      status: "active",
      startedAt: "2026-02-27T00:00:02.000Z",
    });
  });

  it("retains the latest 64 Muse steer results outside the ordinary activity tail", () => {
    const turnId = TurnId.make("muse-steers");
    const activities: Thread["activities"] = Array.from({ length: 566 }, (_, index) => ({
      id: EventId.make("event-" + String(index).padStart(3, "0")),
      tone: "info",
      kind: index < 66 ? "provider.turn.steer.muse-receipt" : "tool.completed",
      summary: "Activity",
      payload: index < 66 ? { messageId: "steer-" + index } : {},
      turnId,
      sequence: index + 1,
      createdAt: "2026-02-27T00:01:00.000Z",
    }));
    const thread = makeThread({ activities });
    const next = applyOrchestrationEvent(
      makeState(thread),
      makeEvent(
        "thread.activity-appended",
        {
          threadId: thread.id,
          activity: { ...activities[565]!, id: EventId.make("last"), sequence: 567 },
        },
        { sequence: 567 },
      ),
      localEnvironmentId,
    );
    expect(
      threadsOf(next)[0]?.activities.filter(
        (row) => row.kind === "provider.turn.steer.muse-receipt",
      ),
    ).toEqual(activities.slice(2, 66));
  });

  it("retains ambient visibility and consumption metadata through the tail and detail replacement", () => {
    const olderTurnId = TurnId.make("turn-ambient-background-child");
    const currentTurnId = TurnId.make("turn-after-ambient-child");
    const childId = "provider-ambient-child";
    const processingReceipt: Thread["activities"][number] = {
      id: EventId.make("ambient-claude-consumption"),
      tone: "info",
      kind: "task.progress",
      summary: "Reasoning update",
      payload: {
        taskId: `claude-turn-steer-processing:${"a".repeat(64)}`,
        visibility: "ambient",
        nativeWorkRuntimeId: "16f7d05e-709c-4b84-9638-7f9a0484729b",
        detail: "Claude began processing the submitted follow-up.",
        usage: {
          provider: "claudeAgent",
          messageId: "ambient-claude-message",
          intentSequence: 31,
          providerInstanceId: "claude-retention-account",
          subagentRuntimeId: "16f7d05e-709c-4b84-9638-7f9a0484729b",
        },
      },
      turnId: currentTurnId,
      sequence: 3,
      createdAt: "2026-02-27T00:00:31.000Z",
    };
    const lifecycle: Thread["activities"] = [
      {
        id: EventId.make("ambient-boundary-start"),
        tone: "info",
        kind: "task.started",
        summary: "Subagent started",
        payload: {
          taskId: childId,
          visibility: "visible",
          subagent: { threadId: childId, label: "Ambient worker", status: "active" },
        },
        turnId: olderTurnId,
        sequence: 1,
        createdAt: "2026-02-27T00:00:01.000Z",
      },
      {
        id: EventId.make("ambient-boundary-hidden"),
        tone: "info",
        kind: "task.progress",
        summary: "Subagent visibility changed",
        payload: { taskId: childId, visibility: "ambient" },
        turnId: olderTurnId,
        sequence: 2,
        createdAt: "2026-02-27T00:00:02.000Z",
      },
    ];
    const ordinaryTail: Thread["activities"] = Array.from({ length: 500 }, (_, index) => ({
      id: EventId.make(`ambient-boundary-ordinary-${String(index + 1).padStart(4, "0")}`),
      tone: "tool" as const,
      kind: "tool.completed",
      summary: "Ordinary later-turn activity",
      payload: {},
      turnId: currentTurnId,
      sequence: index + 4,
      createdAt: "2026-02-27T00:01:00.000Z",
    }));
    const thread = makeThread({
      latestTurn: {
        turnId: currentTurnId,
        state: "running",
        requestedAt: "2026-02-27T00:00:30.000Z",
        startedAt: "2026-02-27T00:00:30.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      activities: [...lifecycle, processingReceipt, ...ordinaryTail],
    });
    const next = applyOrchestrationEvent(
      makeState(thread),
      makeEvent(
        "thread.activity-appended",
        {
          threadId: thread.id,
          activity: {
            ...ordinaryTail[0]!,
            id: EventId.make("ambient-boundary-ordinary-newest"),
            sequence: 504,
          },
        },
        { sequence: 2_080 },
      ),
      localEnvironmentId,
    );
    const retained = threadsOf(next)[0]?.activities ?? [];

    expect(
      retained.filter((activity) => activity.turnId === olderTurnId).map((activity) => activity.id),
    ).toEqual(["ambient-boundary-start", "ambient-boundary-hidden"]);
    expect(deriveSubagentWorkEntries(retained, olderTurnId)).toEqual([]);
    expect(retained.find((activity) => activity.id === processingReceipt.id)).toEqual(
      processingReceipt,
    );
    expect(deriveSubagentWorkEntries(retained, currentTurnId)).toEqual([]);

    // A detail replacement transports the actual retained receipt rather than
    // re-creating its message/attempt/owner fields. A later live append must
    // preserve that exact metadata even though it precedes the ordinary tail.
    const hydrated = syncServerThreadDetail(
      makeState(makeThread({ id: thread.id })),
      {
        id: thread.id,
        projectId: thread.projectId,
        title: thread.title,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        latestTurn: thread.latestTurn,
        createdAt: thread.createdAt,
        updatedAt: "2026-02-27T00:02:00.000Z",
        archivedAt: null,
        deletedAt: null,
        messages: [],
        proposedPlans: [],
        activities: retained,
        checkpoints: [],
        session: null,
        goal: null,
      },
      localEnvironmentId,
      2_081,
    );
    const afterReplacement = applyOrchestrationEvent(
      hydrated,
      makeEvent(
        "thread.activity-appended",
        {
          threadId: thread.id,
          activity: {
            ...ordinaryTail[0]!,
            id: EventId.make("ambient-boundary-after-detail"),
            sequence: 505,
          },
        },
        { sequence: 2_082 },
      ),
      localEnvironmentId,
    );
    expect(
      threadsOf(afterReplacement)[0]?.activities.find(
        (activity) => activity.id === processingReceipt.id,
      ),
    ).toEqual(processingReceipt);
  });

  it.each(["subagent", "workflow"] as const)(
    "caps compact lifecycle retention across adversarial %s identities from multiple turns",
    (kind) => {
      const turnId = TurnId.make("turn-subagent-cardinality-limit");
      const olderTurnId = TurnId.make("turn-subagent-cardinality-older");
      const lifecycle: Thread["activities"] = Array.from(
        { length: MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN + 1 },
        (_, index) => ({
          id: EventId.make(`subagent-cardinality-${String(index).padStart(5, "0")}`),
          tone: "info" as const,
          kind: "task.started",
          summary: "Subagent started",
          payload: {
            taskId: `child-${index}`,
            ...(kind === "subagent"
              ? { subagent: { threadId: `child-${index}`, status: "active" } }
              : {
                  workflow: {
                    runtimeId: SubagentRuntimeId.make("10000000-0000-4000-8000-000000000001"),
                    providerInstanceId: ProviderInstanceId.make("claude-cardinality"),
                    phases: [],
                    agents: [],
                  },
                }),
          },
          turnId: index % 2 === 0 ? olderTurnId : turnId,
          sequence: index + 1,
          createdAt: "2026-02-27T00:00:01.000Z",
        }),
      );
      const ordinaryTail: Thread["activities"] = Array.from({ length: 500 }, (_, index) => ({
        id: EventId.make(`ordinary-cardinality-${String(index).padStart(4, "0")}`),
        tone: "tool" as const,
        kind: "tool.completed",
        summary: "Ordinary activity",
        payload: {},
        turnId,
        sequence: lifecycle.length + index + 1,
        createdAt: "2026-02-27T00:01:00.000Z",
      }));
      const thread = makeThread({
        latestTurn: {
          turnId,
          state: "running",
          requestedAt: "2026-02-27T00:00:00.000Z",
          startedAt: "2026-02-27T00:00:00.000Z",
          completedAt: null,
          assistantMessageId: null,
        },
        activities: [...lifecycle, ...ordinaryTail],
      });

      const next = applyOrchestrationEvent(
        makeState(thread),
        makeEvent(
          "thread.activity-appended",
          {
            threadId: thread.id,
            activity: {
              id: EventId.make("ordinary-cardinality-newest"),
              tone: "tool",
              kind: "tool.completed",
              summary: "Newest ordinary activity",
              payload: {},
              turnId,
              sequence: lifecycle.length + ordinaryTail.length + 1,
              createdAt: "2026-02-27T00:02:00.000Z",
            },
          },
          { sequence: 2_100 },
        ),
        localEnvironmentId,
      );

      const retained = threadsOf(next)[0]?.activities ?? [];
      const retainedSubagentStarts = retained.filter(
        (activity) => activity.kind === "task.started",
      );
      expect(retainedSubagentStarts).toHaveLength(MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN);
      expect(retained).toHaveLength(MAX_RUNTIME_SUBAGENT_IDENTITIES_PER_TURN + 500);
      expect(retained.some((activity) => activity.id === "subagent-cardinality-00000")).toBe(false);
    },
  );

  it("closes streaming assistant messages on terminal session-set and turn-interrupt events", () => {
    const turnId = TurnId.make("turn-stream-terminal");
    const baseThread = makeThread({
      session: {
        provider: ProviderDriverKind.make("gemini"),
        providerInstanceId: ProviderInstanceId.make("gemini"),
        status: "running",
        orchestrationStatus: "running",
        activeTurnId: turnId,
        createdAt: "2026-02-27T00:00:00.000Z",
        updatedAt: "2026-02-27T00:00:01.000Z",
      },
      latestTurn: {
        turnId,
        state: "running",
        requestedAt: "2026-02-27T00:00:00.000Z",
        startedAt: "2026-02-27T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: MessageId.make("msg-assistant-streaming"),
      },
      messages: [
        {
          id: MessageId.make("msg-assistant-streaming"),
          role: "assistant",
          text: "Partial streamed reply",
          turnId,
          createdAt: "2026-02-27T00:00:01.000Z",
          streaming: true,
        },
      ],
    });

    const afterSessionReady = applyOrchestrationEvent(
      makeState(baseThread),
      makeEvent("thread.session-set", {
        threadId: baseThread.id,
        session: {
          threadId: baseThread.id,
          status: "ready",
          providerName: "gemini",
          providerInstanceId: ProviderInstanceId.make("gemini"),
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-02-27T00:00:05.000Z",
        },
      }),
      localEnvironmentId,
    );
    expect(threadsOf(afterSessionReady)[0]?.messages[0]).toMatchObject({
      id: MessageId.make("msg-assistant-streaming"),
      streaming: false,
      completedAt: "2026-02-27T00:00:05.000Z",
    });

    const afterInterrupt = applyOrchestrationEvent(
      makeState(baseThread),
      makeEvent("thread.turn-interrupt-requested", {
        threadId: baseThread.id,
        turnId,
        createdAt: "2026-02-27T00:00:06.000Z",
      }),
      localEnvironmentId,
    );
    expect(threadsOf(afterInterrupt)[0]?.messages[0]).toMatchObject({
      id: MessageId.make("msg-assistant-streaming"),
      streaming: false,
      completedAt: "2026-02-27T00:00:06.000Z",
    });
  });

  it("evictServerThreadDetail releases detail slices while preserving shell, sidebar, session, and turn state", () => {
    const thread = makeThread({
      id: ThreadId.make("thread-evict"),
      messages: [
        {
          id: MessageId.make("msg-evict-1"),
          role: "user",
          text: "Large prompt payload",
          createdAt: "2026-02-27T00:00:00.000Z",
          streaming: false,
        },
      ],
      activities: [
        {
          id: EventId.make("act-evict-1"),
          tone: "info",
          kind: "tool.completed",
          summary: "Ran tool",
          payload: {},
          turnId: null,
          createdAt: "2026-02-27T00:00:01.000Z",
        },
      ],
    });
    const ref = scopeThreadRef(localEnvironmentId, thread.id);
    const baseState = makeState(thread);
    const baseEnv = baseState.environmentStateById[localEnvironmentId]!;
    const hydratedState: AppState = {
      ...baseState,
      environmentStateById: {
        ...baseState.environmentStateById,
        [localEnvironmentId]: {
          ...baseEnv,
          sidebarThreadSummaryById: {
            [thread.id]: {
              id: thread.id,
              environmentId: localEnvironmentId,
              projectId: thread.projectId,
              title: thread.title,
              interactionMode: thread.interactionMode,
              session: thread.session,
              createdAt: thread.createdAt,
              archivedAt: thread.archivedAt,
              updatedAt: thread.updatedAt,
              latestTurn: thread.latestTurn,
              branch: thread.branch,
              worktreePath: thread.worktreePath,
              latestUserMessageAt: "2026-02-27T00:00:00.000Z",
              hasPendingApprovals: false,
              hasPendingUserInput: false,
              hasActionableProposedPlan: false,
            },
          },
        },
      },
    };
    expect(selectThreadDetailHydratedByRef(hydratedState, ref)).toBe(true);
    expect(
      hydratedState.environmentStateById[localEnvironmentId]?.messageWindowByThreadId[
        thread.id
      ]?.base.map((message) => message.id),
    ).toEqual([MessageId.make("msg-evict-1")]);

    const evictedState = evictServerThreadDetail(hydratedState, thread.id, localEnvironmentId);
    const envState = evictedState.environmentStateById[localEnvironmentId]!;
    expect(selectThreadDetailHydratedByRef(evictedState, ref)).toBe(false);
    expect(envState.messageWindowByThreadId[thread.id]).toBeUndefined();
    expect(envState.activityIdsByThreadId[thread.id]).toBeUndefined();
    expect(envState.activityByThreadId[thread.id]).toBeUndefined();
    expect(envState.proposedPlanIdsByThreadId[thread.id]).toBeUndefined();
    expect(envState.proposedPlanByThreadId[thread.id]).toBeUndefined();
    expect(envState.turnDiffIdsByThreadId[thread.id]).toBeUndefined();
    expect(envState.turnDiffSummaryByThreadId[thread.id]).toBeUndefined();
    // Shell, sidebar summary, session, and turn state stay intact.
    expect(envState.threadShellById[thread.id]?.title).toBe(thread.title);
    expect(envState.sidebarThreadSummaryById[thread.id]?.id).toBe(thread.id);
    expect(envState.threadTurnStateById[thread.id]).toBeDefined();

    // Repeated eviction is a reference-preserving no-op.
    expect(evictServerThreadDetail(evictedState, thread.id, localEnvironmentId)).toBe(evictedState);
  });

  it("keeps threadShellById stable during streaming assistant deltas and updates on completion", () => {
    const turnId = TurnId.make("turn-stream-shell");
    const messageId = MessageId.make("msg-stream-shell");
    const thread = makeThread({
      id: ThreadId.make("thread-stream-shell"),
      updatedAt: "2026-02-27T00:00:00.000Z",
    });
    const initial = makeState(thread);
    const initialShellMap = initial.environmentStateById[localEnvironmentId]?.threadShellById;

    const afterDelta = applyOrchestrationEvent(
      initial,
      makeEvent(
        "thread.message-sent",
        {
          threadId: thread.id,
          messageId,
          role: "assistant",
          text: "Streaming chunk",
          turnId,
          streaming: true,
          createdAt: "2026-02-27T00:00:01.000Z",
          updatedAt: "2026-02-27T00:00:01.000Z",
        },
        { occurredAt: "2026-02-27T00:00:01.000Z" },
      ),
      localEnvironmentId,
    );
    expect(afterDelta.environmentStateById[localEnvironmentId]?.threadShellById).toBe(
      initialShellMap,
    );
    expect(
      windowMessageById(
        afterDelta.environmentStateById[localEnvironmentId]?.messageWindowByThreadId[thread.id],
        messageId,
      )?.text,
    ).toBe("Streaming chunk");

    const afterComplete = applyOrchestrationEvent(
      afterDelta,
      makeEvent(
        "thread.message-sent",
        {
          threadId: thread.id,
          messageId,
          role: "assistant",
          text: "",
          turnId,
          streaming: false,
          createdAt: "2026-02-27T00:00:01.000Z",
          updatedAt: "2026-02-27T00:00:05.000Z",
        },
        { occurredAt: "2026-02-27T00:00:05.000Z" },
      ),
      localEnvironmentId,
    );
    expect(
      afterComplete.environmentStateById[localEnvironmentId]?.threadShellById[thread.id]?.updatedAt,
    ).toBe("2026-02-27T00:00:05.000Z");
  });

  it("projects all 7 follow-up queue events, pause/resume transitions, and snapshot hydration", () => {
    const baseThread = makeThread();
    const makeItem = (
      id: string,
      sortOrder: number,
      overrides: Partial<OrchestrationQueuedFollowUp> = {},
    ): OrchestrationQueuedFollowUp => ({
      id: FollowUpQueueItemId.make(id),
      sortOrder,
      revision: 1,
      promptText: `Prompt ${id}`,
      attachments: [],
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "full-access",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      queuedAt: "2026-11-10T00:00:00.000Z",
      updatedAt: "2026-11-10T00:00:00.000Z",
      blockedCode: null,
      blockedReason: null,
      ...overrides,
    });

    const itemA = makeItem("fu-a", 0);
    const itemB = makeItem("fu-b", 1);

    // 1. Enqueue both items.
    let state = applyOrchestrationEvents(
      makeState(baseThread),
      [
        makeEvent(
          "thread.follow-up-enqueued",
          { threadId: baseThread.id, item: itemA },
          { sequence: 2 },
        ),
        makeEvent(
          "thread.follow-up-enqueued",
          { threadId: baseThread.id, item: itemB },
          { sequence: 3 },
        ),
      ],
      localEnvironmentId,
    );
    expect(threadsOf(state)[0]?.queuedFollowUps?.map((item) => item.id)).toEqual([
      itemA.id,
      itemB.id,
    ]);

    // 2. Manual turn interrupt without preserveFollowUpQueue pauses the queue.
    state = applyOrchestrationEvent(
      state,
      makeEvent(
        "thread.turn-interrupt-requested",
        { threadId: baseThread.id, createdAt: "2026-11-10T00:00:01.000Z" },
        { sequence: 4 },
      ),
      localEnvironmentId,
    );
    expect(threadsOf(state)[0]?.followUpQueuePaused).toBe(true);

    // 3. Prioritize itemB + resumeQueue moves itemB to front and clears pause.
    state = applyOrchestrationEvent(
      state,
      makeEvent(
        "thread.follow-up-updated",
        {
          threadId: baseThread.id,
          item: { ...itemB, sortOrder: 0, revision: 2, promptText: "Edited B" },
          prioritize: true,
          resumeQueue: true,
        },
        { sequence: 5 },
      ),
      localEnvironmentId,
    );
    expect(threadsOf(state)[0]?.queuedFollowUps?.map((item) => [item.id, item.sortOrder])).toEqual([
      [itemB.id, 0],
      [itemA.id, 1],
    ]);
    expect(threadsOf(state)[0]?.followUpQueuePaused).toBeUndefined();

    // 4. preserveFollowUpQueue: true keeps queue unpaused on interrupt.
    state = applyOrchestrationEvent(
      state,
      makeEvent(
        "thread.turn-interrupt-requested",
        {
          threadId: baseThread.id,
          preserveFollowUpQueue: true,
          createdAt: "2026-11-10T00:00:02.000Z",
        },
        { sequence: 6 },
      ),
      localEnvironmentId,
    );
    expect(threadsOf(state)[0]?.followUpQueuePaused).toBeUndefined();

    // 5. Block, session-stop pause, resume, dispatch, archived/reverted pauses, remove & clear.
    state = applyOrchestrationEvents(
      state,
      [
        makeEvent(
          "thread.follow-up-blocked",
          {
            threadId: baseThread.id,
            itemId: itemB.id,
            revision: 3,
            blockedCode: "provider-unavailable",
            blockedReason: "Disabled",
            updatedAt: "2026-11-10T00:00:03.000Z",
          },
          { sequence: 7 },
        ),
        makeEvent(
          "thread.session-stop-requested",
          { threadId: baseThread.id, createdAt: "2026-11-10T00:00:04.000Z" },
          { sequence: 8 },
        ),
      ],
      localEnvironmentId,
    );
    expect(threadsOf(state)[0]?.followUpQueuePaused).toBe(true);
    expect(threadsOf(state)[0]?.queuedFollowUps?.[0]?.blockedCode).toBe("provider-unavailable");

    state = applyOrchestrationEvents(
      state,
      [
        makeEvent(
          "thread.follow-up-resumed",
          { threadId: baseThread.id, resumedAt: "2026-11-10T00:00:05.000Z" },
          { sequence: 9 },
        ),
        makeEvent(
          "thread.follow-up-dispatched",
          {
            threadId: baseThread.id,
            itemId: itemB.id,
            revision: 3,
            messageId: MessageId.make(itemB.id),
            dispatchedAt: "2026-11-10T00:00:06.000Z",
          },
          { sequence: 10 },
        ),
        makeEvent(
          "thread.archived",
          {
            threadId: baseThread.id,
            updatedAt: "2026-11-10T00:00:07.000Z",
            archivedAt: "2026-11-10T00:00:07.000Z",
          },
          { sequence: 11 },
        ),
      ],
      localEnvironmentId,
    );
    expect(threadsOf(state)[0]?.queuedFollowUps?.map((item) => item.id)).toEqual([itemA.id]);
    expect(threadsOf(state)[0]?.followUpQueuePaused).toBe(true);

    // Enqueue itemC, revert pauses, remove itemA, clear remaining -> both fields omitted.
    const itemC = makeItem("fu-c", 2);
    state = applyOrchestrationEvents(
      state,
      [
        makeEvent(
          "thread.follow-up-enqueued",
          { threadId: baseThread.id, item: itemC, resumeQueue: true },
          { sequence: 12 },
        ),
        makeEvent("thread.reverted", { threadId: baseThread.id, turnCount: 1 }, { sequence: 13 }),
      ],
      localEnvironmentId,
    );
    expect(threadsOf(state)[0]?.followUpQueuePaused).toBe(true);
    state = applyOrchestrationEvent(
      state,
      makeEvent(
        "thread.follow-up-removed",
        {
          threadId: baseThread.id,
          itemId: itemA.id,
          removedAt: "2026-11-10T00:00:08.000Z",
        },
        { sequence: 14 },
      ),
      localEnvironmentId,
    );
    expect(threadsOf(state)[0]?.queuedFollowUps?.map((item) => item.id)).toEqual([itemC.id]);
    state = applyOrchestrationEvent(
      state,
      makeEvent(
        "thread.follow-up-cleared",
        { threadId: baseThread.id, clearedAt: "2026-11-10T00:00:09.000Z" },
        { sequence: 15 },
      ),
      localEnvironmentId,
    );
    expect(threadsOf(state)[0]?.queuedFollowUps).toBeUndefined();
    expect(threadsOf(state)[0]?.followUpQueuePaused).toBeUndefined();

    // 6. syncServerThreadDetail hydrates queuedFollowUps & followUpQueuePaused cleanly and strips empty/false.
    const hydrated = syncServerThreadDetail(
      makeState(baseThread),
      {
        id: baseThread.id,
        projectId: baseThread.projectId,
        title: baseThread.title,
        modelSelection: baseThread.modelSelection,
        runtimeMode: baseThread.runtimeMode,
        interactionMode: baseThread.interactionMode,
        branch: null,
        worktreePath: null,
        latestTurn: null,
        createdAt: baseThread.createdAt,
        updatedAt: baseThread.createdAt,
        archivedAt: null,
        deletedAt: null,
        messages: [],
        proposedPlans: [],
        activities: [],
        checkpoints: [],
        session: null,
        queuedFollowUps: [itemA],
        followUpQueuePaused: true,
      },
      localEnvironmentId,
      20,
    );
    expect(threadsOf(hydrated)[0]?.queuedFollowUps).toEqual([itemA]);
    expect(threadsOf(hydrated)[0]?.followUpQueuePaused).toBe(true);

    const clearedHydrated = syncServerThreadDetail(
      hydrated,
      {
        id: baseThread.id,
        projectId: baseThread.projectId,
        title: baseThread.title,
        modelSelection: baseThread.modelSelection,
        runtimeMode: baseThread.runtimeMode,
        interactionMode: baseThread.interactionMode,
        branch: null,
        worktreePath: null,
        latestTurn: null,
        createdAt: baseThread.createdAt,
        updatedAt: baseThread.createdAt,
        archivedAt: null,
        deletedAt: null,
        messages: [],
        proposedPlans: [],
        activities: [],
        checkpoints: [],
        session: null,
      },
      localEnvironmentId,
      21,
    );
    expect(threadsOf(clearedHydrated)[0]?.queuedFollowUps).toBeUndefined();
    expect(threadsOf(clearedHydrated)[0]?.followUpQueuePaused).toBeUndefined();
  });
});

describe("independent exact-chat Codex context-policy authority", () => {
  const environmentId = EnvironmentId.make("context-local");
  const threadId = ThreadId.make("context-chat");
  const timestamp = "2026-10-12T00:00:00.000Z";
  const empty: AppState = { activeEnvironmentId: environmentId, environmentStateById: {} };

  function detail(value?: number | null, id = threadId): OrchestrationThread {
    return {
      id,
      projectId: null,
      title: "Synthetic context chat",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      ...(value !== undefined ? { codexContextWindowOverride: value } : {}),
      branch: null,
      worktreePath: null,
      latestTurn: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
      deletedAt: null,
      messages: [],
      activities: [],
      proposedPlans: [],
      checkpoints: [],
      session: null,
      goal: null,
    };
  }

  function shell(value?: number | null, id = threadId): OrchestrationThreadShell {
    return {
      ...detail(value, id),
      latestUserMessageAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
    };
  }

  function meta(sequence: number, value?: number | null): OrchestrationEvent {
    return {
      type: "thread.meta-updated",
      sequence,
      eventId: EventId.make(`context-${sequence}`),
      aggregateKind: "thread",
      aggregateId: threadId,
      occurredAt: timestamp,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      payload: {
        threadId,
        title: "Unrelated metadata",
        updatedAt: timestamp,
        ...(value !== undefined ? { codexContextWindowOverride: value } : {}),
      },
    };
  }

  function authority(state: AppState) {
    const current = selectEnvironmentState(state, environmentId);
    return {
      value: current.threadShellById[threadId]?.codexContextWindowOverride,
      sequence: current.codexContextPolicySequenceByThreadId?.[threadId],
    };
  }

  it.each([750_000, null, undefined])(
    "refuses old shell/detail replacements of a newer policy (%s)",
    (older) => {
      const current = syncServerThreadDetail(empty, detail(500_000), environmentId, 5);
      expect(
        authority(
          applyShellEvent(
            current,
            { kind: "thread-upserted", sequence: 4, thread: shell(older) },
            environmentId,
          ),
        ),
      ).toEqual({ value: 500_000, sequence: 5 });
      expect(authority(syncServerThreadDetail(current, detail(older), environmentId, 4))).toEqual({
        value: 500_000,
        sequence: 5,
      });
      expect(authority(syncServerThreadDetail(current, detail(older), environmentId))).toEqual({
        value: 500_000,
        sequence: 5,
      });
    },
  );

  it("retains explicit Reset and advances equal-value witnesses without unrelated certification", () => {
    let state = syncServerThreadDetail(empty, detail(500_000), environmentId, 5);
    state = applyOrchestrationEvent(state, meta(6, null), environmentId);
    expect(authority(state)).toEqual({ value: null, sequence: 6 });
    state = applyOrchestrationEvent(state, meta(9), environmentId);
    expect(authority(state)).toEqual({ value: null, sequence: 6 });
    const event = meta(10);
    if (event.type !== "thread.meta-updated") throw new Error("fixture discriminant");
    state = applyOrchestrationEvent(
      state,
      { ...event, payload: { ...event.payload, subagentLimits: { codex: 12 } } },
      environmentId,
    );
    expect(authority(state)).toEqual({ value: null, sequence: 6 });
    state = syncServerThreadDetail(state, detail(null), environmentId, 12);
    expect(authority(state)).toEqual({ value: null, sequence: 12 });
    expect(authority(applyOrchestrationEvent(state, meta(11, 1_000_000), environmentId))).toEqual({
      value: null,
      sequence: 12,
    });
  });

  it("another chat/environment or an old omission cannot retire the owning policy", () => {
    let current = syncServerThreadDetail(empty, detail(500_000), environmentId, 5);
    current = applyShellEvent(
      current,
      {
        kind: "thread-upserted",
        sequence: 30,
        thread: shell(750_000, ThreadId.make("other-chat")),
      },
      environmentId,
    );
    current = syncServerThreadDetail(
      current,
      detail(null),
      EnvironmentId.make("other-environment"),
      40,
    );
    const omitted = syncServerShellSnapshot(
      current,
      { snapshotSequence: 4, projects: [], threads: [], updatedAt: timestamp },
      environmentId,
    );
    expect(authority(omitted)).toEqual({ value: 500_000, sequence: 5 });
    expect(
      authority(
        applyShellEvent(omitted, { kind: "thread-removed", sequence: 4, threadId }, environmentId),
      ),
    ).toEqual({ value: 500_000, sequence: 5 });
    expect(
      authority(
        applyShellEvent(omitted, { kind: "thread-removed", sequence: 6, threadId }, environmentId),
      ),
    ).toEqual({ value: undefined, sequence: undefined });
  });
});

describe("renderer thread error provenance", () => {
  const originLocalEnvironmentId = EnvironmentId.make("error-origin-local");
  const originRemoteEnvironmentId = EnvironmentId.make("error-origin-remote");
  const threadId = ThreadId.make("error-origin-chat");
  const timestamp = "2026-10-12T00:00:00.000Z";
  const providerError = "Synthetic provider stream disconnected before completion";
  const localError = "Synthetic local attachment validation failed";
  const empty: AppState = {
    activeEnvironmentId: originLocalEnvironmentId,
    environmentStateById: {},
  };

  function session(lastError: string | null = providerError): OrchestrationSession {
    return {
      threadId,
      status: lastError === null ? "ready" : "error",
      providerName: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      runtimeMode: "approval-required",
      activeTurnId: null,
      lastError,
      updatedAt: timestamp,
    };
  }

  function metadata(nativeSession: OrchestrationSession | null) {
    return {
      id: threadId,
      projectId: null,
      title: "Synthetic error provenance chat",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      branch: null,
      worktreePath: null,
      latestTurn: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
      deletedAt: null,
      session: nativeSession,
    };
  }

  function detail(nativeSession: OrchestrationSession | null = session()): OrchestrationThread {
    return {
      ...metadata(nativeSession),
      messages: [],
      proposedPlans: [],
      activities: [],
      checkpoints: [],
      goal: null,
    };
  }

  function shell(nativeSession: OrchestrationSession | null = session()): OrchestrationThreadShell {
    return {
      ...metadata(nativeSession),
      latestUserMessageAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
    };
  }

  function shellSnapshot(
    nativeSession: OrchestrationSession | null = session(),
    sequence = 1,
  ): OrchestrationShellSnapshot {
    return {
      snapshotSequence: sequence,
      projects: [],
      threads: [shell(nativeSession)],
      updatedAt: timestamp,
    };
  }

  function sessionEvent(
    nativeSession: OrchestrationSession,
    sequence = 2,
  ): Extract<OrchestrationEvent, { type: "thread.session-set" }> {
    return {
      sequence,
      eventId: EventId.make(`error-origin-session-${sequence}`),
      aggregateKind: "thread",
      aggregateId: threadId,
      occurredAt: timestamp,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "thread.session-set",
      payload: { threadId, session: nativeSession },
    };
  }

  it.each([originLocalEnvironmentId, originRemoteEnvironmentId])(
    "marks provider errors received through detail or shell snapshots in %s",
    (environmentId) => {
      const ref = scopeThreadRef(environmentId, threadId);
      const nativeDetail = detail();
      const nativeShell = shellSnapshot();
      const beforeDetail = JSON.stringify(nativeDetail);
      const beforeShell = JSON.stringify(nativeShell);
      for (const state of [
        syncServerThreadDetail(empty, nativeDetail, environmentId, 1),
        syncServerShellSnapshot(empty, nativeShell, environmentId),
      ]) {
        const thread = selectThreadByRef(state, ref);
        expect(thread?.error).toBe(providerError);
        expect(thread?.errorOrigin).toBe("provider");
        expect(thread?.session?.lastError).toBe(providerError);
        // Provenance comes from the receiving path, not a Work Log receipt,
        // terminal-turn witness, or a materialized native runtime identity.
        expect(thread?.activities).toEqual([]);
        expect(thread?.latestTurn).toBeNull();
        expect(thread?.session?.subagentRuntimeId).toBeUndefined();
      }
      expect(JSON.stringify(nativeDetail)).toBe(beforeDetail);
      expect(JSON.stringify(nativeShell)).toBe(beforeShell);
    },
  );

  it("marks local validation without altering the canonical provider failure", () => {
    const ref = scopeThreadRef(originLocalEnvironmentId, threadId);
    const received = syncServerThreadDetail(empty, detail(), originLocalEnvironmentId, 1);
    const canonicalSession = selectThreadByRef(received, ref)?.session;
    const failedLocally = setError(received, ref, localError);

    expect(selectThreadByRef(failedLocally, ref)).toMatchObject({
      error: localError,
      errorOrigin: "local",
    });
    expect(selectThreadByRef(failedLocally, ref)?.session).toBe(canonicalSession);
    expect(canonicalSession?.lastError).toBe(providerError);
    expect(setError(failedLocally, ref, localError)).toBe(failedLocally);

    const cleared = setError(failedLocally, ref, null);
    expect(selectThreadByRef(cleared, ref)?.error).toBeNull();
    expect(selectThreadByRef(cleared, ref)?.errorOrigin).toBeUndefined();
    expect(selectThreadByRef(cleared, ref)?.session).toBe(canonicalSession);
    expect(canonicalSession?.lastError).toBe(providerError);
  });

  it("changes same-text local provenance back to provider on an authoritative session event", () => {
    const ref = scopeThreadRef(originLocalEnvironmentId, threadId);
    const received = syncServerThreadDetail(empty, detail(), originLocalEnvironmentId, 1);
    const failedLocally = setError(received, ref, providerError);
    const localEnvironment = selectEnvironmentState(failedLocally, originLocalEnvironmentId);
    const localThread = selectThreadByRef(failedLocally, ref);

    expect(failedLocally).not.toBe(received);
    expect(localThread?.errorOrigin).toBe("local");
    const refreshed = applyOrchestrationEvent(
      failedLocally,
      sessionEvent(session()),
      originLocalEnvironmentId,
    );
    const refreshedEnvironment = selectEnvironmentState(refreshed, originLocalEnvironmentId);
    const refreshedThread = selectThreadByRef(refreshed, ref);
    expect(refreshedThread?.error).toBe(providerError);
    expect(refreshedThread?.errorOrigin).toBe("provider");
    expect(refreshedThread).not.toBe(localThread);
    expect(refreshedEnvironment.threadShellById[threadId]).not.toBe(
      localEnvironment.threadShellById[threadId],
    );
    // Even with identical provider error text and timestamps, an origin-only
    // update must invalidate the renderer shell without rewriting native truth.
    expect(refreshedThread?.session).toBe(localThread?.session);
    expect(refreshedEnvironment.threadSessionById).toBe(localEnvironment.threadSessionById);
  });

  it.each(["snapshot", "upsert", "detail"] as const)(
    "does not carry local provenance into a same-text authoritative %s refresh",
    (channel) => {
      const ref = scopeThreadRef(originLocalEnvironmentId, threadId);
      const received = syncServerShellSnapshot(empty, shellSnapshot(), originLocalEnvironmentId);
      const failedLocally = setError(received, ref, providerError);
      const localThread = selectThreadByRef(failedLocally, ref);
      expect(localThread?.errorOrigin).toBe("local");

      const refreshed =
        channel === "snapshot"
          ? syncServerShellSnapshot(
              failedLocally,
              shellSnapshot(session(), 2),
              originLocalEnvironmentId,
            )
          : channel === "upsert"
            ? applyShellEvent(
                failedLocally,
                { kind: "thread-upserted", sequence: 2, thread: shell() },
                originLocalEnvironmentId,
              )
            : syncServerThreadDetail(failedLocally, detail(), originLocalEnvironmentId, 2);
      const refreshedThread = selectThreadByRef(refreshed, ref);
      expect(refreshedThread?.error).toBe(providerError);
      expect(refreshedThread?.errorOrigin).toBe("provider");
      expect(refreshedThread?.session?.lastError).toBe(providerError);
      expect(refreshedThread).not.toBe(localThread);
      expect(
        selectEnvironmentState(refreshed, originLocalEnvironmentId).threadShellById[threadId],
      ).not.toBe(
        selectEnvironmentState(failedLocally, originLocalEnvironmentId).threadShellById[threadId],
      );
    },
  );

  it.each(["snapshot", "upsert", "detail", "session"] as const)(
    "clears the renderer origin when the authoritative %s clears the error",
    (channel) => {
      const ref = scopeThreadRef(originLocalEnvironmentId, threadId);
      const received = syncServerThreadDetail(empty, detail(), originLocalEnvironmentId, 1);
      const failedLocally = setError(received, ref, localError);
      const healthySession = session(null);
      const cleared =
        channel === "snapshot"
          ? syncServerShellSnapshot(
              failedLocally,
              shellSnapshot(healthySession, 2),
              originLocalEnvironmentId,
            )
          : channel === "upsert"
            ? applyShellEvent(
                failedLocally,
                { kind: "thread-upserted", sequence: 2, thread: shell(healthySession) },
                originLocalEnvironmentId,
              )
            : channel === "detail"
              ? syncServerThreadDetail(
                  failedLocally,
                  detail(healthySession),
                  originLocalEnvironmentId,
                  2,
                )
              : applyOrchestrationEvent(
                  failedLocally,
                  sessionEvent(healthySession),
                  originLocalEnvironmentId,
                );
      expect(selectThreadByRef(cleared, ref)?.error).toBeNull();
      expect(selectThreadByRef(cleared, ref)?.errorOrigin).toBeUndefined();
      expect(selectThreadByRef(cleared, ref)?.session?.lastError).toBeUndefined();
    },
  );

  it("does not retain a local origin across detail hydration without a provider session", () => {
    const ref = scopeThreadRef(originLocalEnvironmentId, threadId);
    const received = syncServerShellSnapshot(empty, shellSnapshot(null), originLocalEnvironmentId);
    const failedLocally = setError(received, ref, localError);
    const hydrated = syncServerThreadDetail(
      failedLocally,
      detail(null),
      originLocalEnvironmentId,
      2,
    );

    expect(selectThreadByRef(failedLocally, ref)?.errorOrigin).toBe("local");
    expect(selectThreadByRef(hydrated, ref)?.error).toBeNull();
    expect(selectThreadByRef(hydrated, ref)?.errorOrigin).toBeUndefined();
    expect(selectThreadByRef(hydrated, ref)?.session).toBeNull();
  });

  it("binds local provenance to the exact environment even for equal thread identifiers", () => {
    const localRef = scopeThreadRef(originLocalEnvironmentId, threadId);
    const remoteRef = scopeThreadRef(originRemoteEnvironmentId, threadId);
    const withLocal = syncServerThreadDetail(empty, detail(), originLocalEnvironmentId, 1);
    const both = syncServerThreadDetail(withLocal, detail(), originRemoteEnvironmentId, 1);
    const remoteBefore = selectEnvironmentState(both, originRemoteEnvironmentId);
    const failedLocally = setError(both, localRef, providerError);

    expect(selectThreadByRef(failedLocally, localRef)?.errorOrigin).toBe("local");
    expect(selectThreadByRef(failedLocally, remoteRef)?.errorOrigin).toBe("provider");
    expect(selectEnvironmentState(failedLocally, originRemoteEnvironmentId)).toBe(remoteBefore);

    const localBefore = selectEnvironmentState(failedLocally, originLocalEnvironmentId);
    const refreshedRemote = applyOrchestrationEvent(
      failedLocally,
      sessionEvent(session()),
      originRemoteEnvironmentId,
    );
    expect(selectEnvironmentState(refreshedRemote, originLocalEnvironmentId)).toBe(localBefore);
    expect(selectThreadByRef(refreshedRemote, localRef)?.errorOrigin).toBe("local");
    expect(selectThreadByRef(refreshedRemote, remoteRef)?.errorOrigin).toBe("provider");
  });
});

describe("shell snapshot project membership", () => {
  const snapshotLocalEnvironmentId = EnvironmentId.make("snapshot-local");
  const snapshotRemoteEnvironmentId = EnvironmentId.make("snapshot-remote");
  const firstProjectId = ProjectId.make("snapshot-first-project");
  const secondProjectId = ProjectId.make("snapshot-second-project");
  const timestamp = "2026-10-05T00:00:00.000Z";
  const empty: AppState = {
    activeEnvironmentId: snapshotLocalEnvironmentId,
    environmentStateById: {},
  };

  function shell(id: string, projectId: ProjectId | null): OrchestrationThreadShell {
    return {
      id: ThreadId.make(id),
      projectId,
      title: id,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      latestTurn: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
      deletedAt: null,
      session: null,
      latestUserMessageAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
    };
  }

  function snapshot(
    threads: readonly OrchestrationThreadShell[],
    snapshotSequence: number,
  ): OrchestrationShellSnapshot {
    return {
      snapshotSequence,
      projects: [firstProjectId, secondProjectId].map((id) => ({
        id,
        title: id,
        workspaceRoot: `/synthetic/${id}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: timestamp,
        updatedAt: timestamp,
      })),
      threads,
      updatedAt: timestamp,
    };
  }

  it.each([snapshotLocalEnvironmentId, snapshotRemoteEnvironmentId])(
    "keeps project threads discoverable through repeated snapshots in %s",
    (environmentId) => {
      const otherEnvironmentId =
        environmentId === snapshotLocalEnvironmentId
          ? snapshotRemoteEnvironmentId
          : snapshotLocalEnvironmentId;
      const threads = [
        shell("first-chat", firstProjectId),
        shell("second-chat", firstProjectId),
        shell("other-project-chat", secondProjectId),
        shell("standalone-chat", null),
      ];
      let state = syncServerShellSnapshot(empty, snapshot(threads, 1), otherEnvironmentId);
      const otherEnvironment = selectEnvironmentState(state, otherEnvironmentId);

      for (const sequence of [1, 2, 3]) {
        state = syncServerShellSnapshot(state, snapshot(threads, sequence), environmentId);
        const environment = selectEnvironmentState(state, environmentId);
        expect(environment.threadIds).toEqual(threads.map((thread) => thread.id));
        expect(environment.threadIdsByProjectId).toEqual({
          [firstProjectId]: [threads[0]!.id, threads[1]!.id],
          [secondProjectId]: [threads[2]!.id],
        });
        expect(
          selectSidebarThreadsForProjectRef(
            state,
            scopeProjectRef(environmentId, firstProjectId),
          ).map((thread) => thread.id),
        ).toEqual([threads[0]!.id, threads[1]!.id]);
        expect(selectSidebarThreadsAcrossEnvironments(state)).toHaveLength(8);
        expect(environment.messageWindowByThreadId).toEqual({});
        expect(selectEnvironmentState(state, otherEnvironmentId)).toBe(otherEnvironment);
      }
    },
  );

  it("registers a project thread whose Desk detail arrived before the shell snapshot", () => {
    const thread = shell("desk-chat", firstProjectId);
    const message = {
      id: MessageId.make("desk-message"),
      role: "user" as const,
      text: "Synthetic saved message",
      turnId: null,
      streaming: false,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const current = syncServerThreadDetail(
      empty,
      {
        ...thread,
        subagentLimits: { codex: 6 },
        messages: [message],
        activities: [],
        proposedPlans: [],
        checkpoints: [],
        goal: null,
      },
      snapshotLocalEnvironmentId,
      5,
    );
    const before = selectEnvironmentState(current, snapshotLocalEnvironmentId);
    const next = syncServerShellSnapshot(
      current,
      snapshot([thread], 4),
      snapshotLocalEnvironmentId,
    );
    const environment = selectEnvironmentState(next, snapshotLocalEnvironmentId);

    expect(
      selectSidebarThreadsForProjectRef(
        next,
        scopeProjectRef(snapshotLocalEnvironmentId, firstProjectId),
      ).map((row) => row.id),
    ).toEqual([thread.id]);
    expect(environment.messageWindowByThreadId[thread.id]).toBe(
      before.messageWindowByThreadId[thread.id],
    );
    expect(environment.threadShellById[thread.id]?.subagentLimits).toEqual({ codex: 6 });
    expect(environment.subagentPolicySequenceByThreadId?.[thread.id]).toBe(5);
  });

  it("rebuilds only current project memberships when refreshed chats move or disappear", () => {
    const moved = shell("moved-chat", firstProjectId);
    const standalone = shell("detached-chat", firstProjectId);
    const removed = shell("removed-chat", secondProjectId);
    const current = syncServerShellSnapshot(
      empty,
      snapshot([moved, standalone, removed], 1),
      snapshotLocalEnvironmentId,
    );
    const next = syncServerShellSnapshot(
      current,
      snapshot(
        [
          { ...moved, projectId: secondProjectId },
          { ...standalone, projectId: null },
        ],
        2,
      ),
      snapshotLocalEnvironmentId,
    );
    const environment = selectEnvironmentState(next, snapshotLocalEnvironmentId);

    expect(environment.threadIdsByProjectId).toEqual({ [secondProjectId]: [moved.id] });
    expect(environment.threadIds).toEqual([moved.id, standalone.id]);
    expect(environment.threadShellById[removed.id]).toBeUndefined();
    expect(
      selectSidebarThreadsForProjectRef(
        next,
        scopeProjectRef(snapshotLocalEnvironmentId, firstProjectId),
      ),
    ).toEqual([]);
    expect(
      selectSidebarThreadsForProjectRef(
        next,
        scopeProjectRef(snapshotLocalEnvironmentId, secondProjectId),
      ).map((thread) => thread.id),
    ).toEqual([moved.id]);
  });
});

describe("exact-thread subagent policy authority", () => {
  const environmentId = EnvironmentId.make("policy-local");
  const threadId = ThreadId.make("policy-chat");
  const timestamp = "2026-10-03T00:00:00.000Z";
  const empty: AppState = { activeEnvironmentId: environmentId, environmentStateById: {} };

  function detail(limits?: SubagentLimits, id = threadId): OrchestrationThread {
    return {
      id,
      projectId: null,
      title: "Synthetic policy chat",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      ...(limits !== undefined ? { subagentLimits: limits } : {}),
      branch: null,
      worktreePath: null,
      latestTurn: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
      deletedAt: null,
      messages: [],
      activities: [],
      proposedPlans: [],
      checkpoints: [],
      session: null,
      goal: null,
    };
  }

  function shell(limits?: SubagentLimits, id = threadId): OrchestrationThreadShell {
    return {
      ...detail(limits, id),
      latestUserMessageAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
    };
  }

  function meta(sequence: number, limits?: SubagentLimits): OrchestrationEvent {
    return {
      type: "thread.meta-updated",
      sequence,
      eventId: EventId.make(`policy-event-${sequence}`),
      aggregateKind: "thread",
      aggregateId: threadId,
      occurredAt: timestamp,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      payload: {
        threadId,
        title: "An unrelated metadata change",
        updatedAt: timestamp,
        ...(limits !== undefined ? { subagentLimits: limits } : {}),
      },
    };
  }

  function authority(state: AppState) {
    const current = selectEnvironmentState(state, environmentId);
    return {
      limits: current.threadShellById[threadId]?.subagentLimits,
      sequence: current.subagentPolicySequenceByThreadId?.[threadId],
    };
  }

  it.each([{ codex: 9 }, undefined])(
    "preserves newer detail policy over older shell rows (%j)",
    (older) => {
      const current = syncServerThreadDetail(empty, detail({ codex: 6 }), environmentId, 5);
      const event = applyShellEvent(
        current,
        { kind: "thread-upserted", sequence: 4, thread: shell(older) },
        environmentId,
      );
      expect(authority(event)).toEqual({ limits: { codex: 6 }, sequence: 5 });
      const snapshot = syncServerShellSnapshot(
        current,
        {
          snapshotSequence: 4,
          projects: [],
          threads: [shell(older)],
          updatedAt: timestamp,
        },
        environmentId,
      );
      expect(authority(snapshot)).toEqual({ limits: { codex: 6 }, sequence: 5 });
    },
  );

  it.each([{ codex: 9 }, undefined])(
    "preserves newer shell policy over older or unsequenced detail (%j)",
    (older) => {
      const current = applyShellEvent(
        empty,
        { kind: "thread-upserted", sequence: 5, thread: shell({ codex: 6 }) },
        environmentId,
      );
      for (const sequence of [4, undefined]) {
        expect(
          authority(syncServerThreadDetail(current, detail(older), environmentId, sequence)),
        ).toEqual({ limits: { codex: 6 }, sequence: 5 });
      }
      const absent = syncServerThreadDetail(current, detail(), environmentId, 6);
      expect(authority(absent)).toEqual({ limits: undefined, sequence: 6 });
      const reset = syncServerThreadDetail(absent, detail({}), environmentId, 7);
      expect(authority(reset)).toEqual({ limits: {}, sequence: 7 });
    },
  );

  it("advances equal-policy snapshot witnesses while rejecting old metadata replacements", () => {
    let state = syncServerThreadDetail(empty, detail({ codex: 6 }), environmentId, 5);
    state = syncServerThreadDetail(state, detail({ codex: 6 }), environmentId, 8);
    expect(authority(state)).toEqual({ limits: { codex: 6 }, sequence: 8 });
    state = applyOrchestrationEvent(state, meta(7, { codex: 9 }), environmentId);
    expect(authority(state)).toEqual({ limits: { codex: 6 }, sequence: 8 });
    state = applyOrchestrationEvent(state, meta(9, {}), environmentId);
    expect(authority(state)).toEqual({ limits: {}, sequence: 9 });
  });

  it("does not certify policy through omitted metadata, another chat or another environment", () => {
    let state = syncServerThreadDetail(empty, detail({ codex: 6 }), environmentId, 5);
    state = applyOrchestrationEvent(state, meta(20), environmentId);
    state = applyShellEvent(
      state,
      {
        kind: "thread-upserted",
        sequence: 30,
        thread: shell({ codex: 10 }, ThreadId.make("other-chat")),
      },
      environmentId,
    );
    state = syncServerThreadDetail(
      state,
      detail({ codex: 12 }),
      EnvironmentId.make("other-environment"),
      40,
    );
    expect(authority(state)).toEqual({ limits: { codex: 6 }, sequence: 5 });
    const event = meta(50);
    const turn: OrchestrationEvent = {
      ...event,
      type: "thread.turn-start-requested",
      payload: {
        threadId,
        messageId: MessageId.make("policy-message"),
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: timestamp,
      },
    };
    state = applyOrchestrationEvent(state, turn, environmentId);
    expect(authority(state)).toEqual({ limits: { codex: 6 }, sequence: 5 });
    state = applyOrchestrationEvent(
      state,
      { ...turn, sequence: 51, payload: { ...turn.payload, subagentLimits: {} } },
      environmentId,
    );
    expect(authority(state)).toEqual({ limits: {}, sequence: 51 });
  });

  it("removes exact-thread authority with the deleted shell", () => {
    const current = syncServerThreadDetail(empty, detail({ codex: 6 }), environmentId, 5);
    const next = applyShellEvent(
      current,
      { kind: "thread-removed", sequence: 6, threadId },
      environmentId,
    );
    expect(authority(next)).toEqual({ limits: undefined, sequence: undefined });
  });

  it("preserves a newer focused row over old omission/removal and admits current deletion", () => {
    const current = syncServerThreadDetail(empty, detail({ codex: 6 }), environmentId, 5);
    const omitted = syncServerShellSnapshot(
      current,
      {
        snapshotSequence: 4,
        projects: [],
        threads: [],
        updatedAt: timestamp,
      },
      environmentId,
    );
    expect(authority(omitted)).toEqual({ limits: { codex: 6 }, sequence: 5 });
    expect(selectEnvironmentState(omitted, environmentId).threadIds).toContain(threadId);
    const shellRemoved = applyShellEvent(
      omitted,
      { kind: "thread-removed", sequence: 4, threadId },
      environmentId,
    );
    expect(shellRemoved).toBe(omitted);
    const deleted: OrchestrationEvent = {
      ...meta(4),
      type: "thread.deleted",
      payload: { threadId, deletedAt: timestamp },
    };
    expect(applyOrchestrationEvent(omitted, deleted, environmentId)).toBe(omitted);
    const newerOmission = syncServerShellSnapshot(
      omitted,
      {
        snapshotSequence: 6,
        projects: [],
        threads: [],
        updatedAt: timestamp,
      },
      environmentId,
    );
    expect(authority(newerOmission)).toEqual({ limits: undefined, sequence: undefined });
    expect(selectEnvironmentState(newerOmission, environmentId).threadIds).not.toContain(threadId);
  });
});
