import { describe, expect, it } from "vitest";
import { ProviderInstanceId, SubagentRuntimeId, TurnId } from "@cafecode/contracts";
import type {
  EnvironmentId,
  EventId,
  OrchestrationThreadActivity,
  ProjectId,
  ProviderTaskControlCapability,
  ProviderTurnConfiguration,
  TaskAtriumErrorDismissal,
  ThreadId,
} from "@cafecode/contracts";

import type { AppState } from "../../store";
import {
  formatElapsed,
  formatAtriumCardElapsed,
  buildThreadErrorDismissal,
  collectCodexAppServerExitDismissals,
  isSameErrorDismissal,
  mergeTaskAtriumErrorDismissals,
  selectAtriumSnapshot,
} from "./taskAtriumData";

const ENV = "env-1" as EnvironmentId;
const THREAD = "thread-1" as ThreadId;
const PROJECT = "project-1" as ProjectId;
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

it("limits cards, counts and provider filters to the selected server when thread IDs collide", () => {
  const state = buildState({ provider: "codex" });
  const other = "other-server" as EnvironmentId;
  const remote = buildState({ provider: "claudeAgent", holding: true }).environmentStateById[ENV]!;
  state.environmentStateById[other] = remote;
  const local = selectAtriumSnapshot(state, NOW, [], ENV);
  expect(local.cards).toHaveLength(1);
  expect(local.cards[0]?.environmentId).toBe(ENV);
  expect(local.holdingCount).toBe(0);
  expect(local.providerCounts).toEqual([["codex", 1]]);
  const selected = selectAtriumSnapshot(state, NOW, [], other);
  expect(selected.cards).toHaveLength(1);
  expect(selected.cards[0]?.environmentId).toBe(other);
  expect(selected.holdingCount).toBe(1);
  expect(selected.providerCounts).toEqual([["claudeAgent", 1]]);
  expect(selectAtriumSnapshot(state, NOW, [], null).cards).toEqual([]);
  expect(selectAtriumSnapshot(state, NOW, [], "unknown" as EnvironmentId).cards).toEqual([]);
});

const TURN_CONFIGURATION: ProviderTurnConfiguration = {
  version: 1,
  provider: "codex" as ProviderTurnConfiguration["provider"],
  providerInstanceId: "codex_personal" as ProviderTurnConfiguration["providerInstanceId"],
  providerDisplayName: "Codex Personal",
  model: "gpt-6.1-sol",
  modelDisplayName: "GPT-6.1 Sol",
  effort: "ultra",
  fastMode: true,
  runtimeMode: "full-access",
  interactionMode: "default",
  settingsSource: "submitted",
};

function configurationActivity(
  configuration: unknown = TURN_CONFIGURATION,
  turnId: TurnId | null = "turn-1" as TurnId,
  id = "turn-configuration",
): OrchestrationThreadActivity {
  return {
    id: id as EventId,
    kind: "provider.turn.configuration",
    tone: "info",
    summary: "Turn accepted",
    payload: { turnConfiguration: configuration },
    turnId,
    createdAt: new Date(NOW - 40_000).toISOString(),
  };
}

function activity(
  id: string,
  kind: "tool.started" | "tool.completed" | "task.started" | "task.progress" | "task.completed",
  summary: string,
  payload: Record<string, unknown>,
): OrchestrationThreadActivity {
  return {
    id,
    tone: "tool",
    kind,
    summary,
    // Ordinary structured fixtures represent positively observed current work.
    // Explicit runtimeId: undefined below models persisted pre-generation rows.
    payload:
      payload.subagent && typeof payload.subagent === "object"
        ? { ...payload, subagent: { runtimeId: "native-runtime-a", ...payload.subagent } }
        : payload,
    // Ordinary history belongs to the fixture's root. Inter-root native cases
    // must explicitly override this with null and provide their exact owner.
    turnId: TurnId.make("turn-1"),
    createdAt: new Date(NOW - 1000).toISOString(),
  } as OrchestrationThreadActivity;
}

function buildState(options: {
  activities?: OrchestrationThreadActivity[];
  status?: string;
  holding?: boolean;
  provider?: string;
  latestTurnState?: "running" | "interrupted" | "completed" | "error";
  turnId?: TurnId;
  sessionUpdatedAt?: string;
  completedAt?: string;
}): AppState {
  const activities = options.activities ?? [];
  const latestTurnState = options.latestTurnState ?? "running";
  const turnId = options.turnId ?? ("turn-1" as TurnId);
  const activityById: Record<string, OrchestrationThreadActivity> = {};
  for (const entry of activities) activityById[entry.id] = entry;

  return {
    activeEnvironmentId: ENV,
    environmentStateById: {
      [ENV]: {
        projectIds: [PROJECT],
        projectById: { [PROJECT]: { id: PROJECT, name: "cafe-code" } },
        threadIds: [THREAD],
        threadIdsByProjectId: {},
        threadShellById: {},
        threadSessionById: {},
        threadTurnStateById: {},
        messageWindowByThreadId: {},
        activityIdsByThreadId: { [THREAD]: activities.map((entry) => entry.id) },
        activityByThreadId: { [THREAD]: activityById },
        proposedPlanIdsByThreadId: {},
        proposedPlanByThreadId: {},
        turnDiffIdsByThreadId: {},
        turnDiffSummaryByThreadId: {},
        sidebarThreadSummaryById: {
          [THREAD]: {
            id: THREAD,
            environmentId: ENV,
            projectId: PROJECT,
            title: "Port the ambiance engine",
            session: {
              provider: options.provider ?? "claudeAgent",
              orchestrationStatus: options.status ?? "running",
              subagentRuntimeId: "native-runtime-a",
              status: options.status === "error" ? "error" : "running",
              activeTurnId: turnId,
              createdAt: new Date(NOW - 60_000).toISOString(),
              updatedAt: options.sessionUpdatedAt ?? new Date(NOW - 10_000).toISOString(),
            },
            createdAt: new Date(NOW - 60_000).toISOString(),
            archivedAt: null,
            latestTurn: {
              turnId,
              state: latestTurnState,
              requestedAt: new Date(NOW - 45_000).toISOString(),
              startedAt: new Date(NOW - 45_000).toISOString(),
              completedAt:
                latestTurnState === "error" || latestTurnState === "completed"
                  ? (options.completedAt ?? new Date(NOW - 5_000).toISOString())
                  : null,
              assistantMessageId: null,
            },
            branch: null,
            worktreePath: null,
            latestUserMessageAt: null,
            hasPendingApprovals: options.holding ?? false,
            hasPendingUserInput: false,
            hasActionableProposedPlan: false,
          },
        },
        bootstrapComplete: true,
      },
    },
  } as unknown as AppState;
}

describe("selectAtriumSnapshot", () => {
  it("projects the accepted turn's frozen settings without consulting current selections", () => {
    const state = buildState({ provider: "codex", activities: [configurationActivity()] });
    const environment = state.environmentStateById[ENV]!;
    // The shell describes the next request and can change while a turn runs.
    // It must never become the source of the running card's sanity check.
    Object.assign(environment.threadShellById, {
      [THREAD]: {
        modelSelection: { provider: "codex_personal", model: "gpt-6-astra" },
        runtimeMode: "approval-required",
        interactionMode: "plan",
      },
    });
    const first = selectAtriumSnapshot(state, NOW).cards[0]!;
    expect(first.turnConfiguration).toEqual(TURN_CONFIGURATION);
    const later = selectAtriumSnapshot(state, NOW + 1_000).cards[0]!;
    // Avoid schema decoding/new objects on each one-second Atrium clock tick.
    expect(later.turnConfiguration).toBe(first.turnConfiguration);
    expect(later.activityLabel).toBe("Turn accepted");
  });

  it("updates only after the exact latest turn changes, never from a newer unrelated record", () => {
    const future = configurationActivity(
      { ...TURN_CONFIGURATION, modelDisplayName: "GPT-6 Astra", effort: "max", fastMode: false },
      "turn-2" as TurnId,
      "future-configuration",
    );
    const state = buildState({
      provider: "codex",
      activities: [configurationActivity(), future],
    });
    const first = selectAtriumSnapshot(state, NOW).cards[0]!;
    expect(first.turnConfiguration?.modelDisplayName).toBe("GPT-6.1 Sol");
    const environment = state.environmentStateById[ENV]!;
    const summary = environment.sidebarThreadSummaryById[THREAD]!;
    summary.latestTurn = { ...summary.latestTurn!, turnId: "turn-2" as TurnId };
    summary.session = { ...summary.session!, activeTurnId: "turn-2" as TurnId };
    const next = selectAtriumSnapshot(state, NOW + 1_000).cards[0]!;
    expect(next.turnConfiguration?.modelDisplayName).toBe("GPT-6 Astra");
    expect(next.turnConfiguration).not.toBe(first.turnConfiguration);
  });

  it("accepts late immutable metadata while preserving completed parent timing", () => {
    const state = buildState({ status: "ready", latestTurnState: "completed" });
    const first = selectAtriumSnapshot(state, NOW).cards[0]!;
    expect(first.turnConfiguration).toBeNull();
    const environment = state.environmentStateById[ENV]!;
    const entry = configurationActivity({
      ...TURN_CONFIGURATION,
      provider: "claudeAgent",
      providerInstanceId: "claude_work",
      modelDisplayName: "Claude Opus 5.5",
      effort: "max",
      fastMode: false,
    });
    environment.activityIdsByThreadId[THREAD] = [entry.id];
    environment.activityByThreadId[THREAD] = { [entry.id]: entry };
    const later = selectAtriumSnapshot(state, NOW + 1_000).cards[0]!;
    expect(later.turnConfiguration?.modelDisplayName).toBe("Claude Opus 5.5");
    expect(later.turnConfiguration?.fastMode).toBe(false);
    expect(later.completedAt).toBe(first.completedAt);
  });

  it.each(["different-turn", null])("never borrows settings from turn %s", (turnId) => {
    const state = buildState({
      provider: "codex",
      activities: [configurationActivity(TURN_CONFIGURATION, turnId as TurnId | null)],
    });
    expect(selectAtriumSnapshot(state, NOW).cards[0]!.turnConfiguration).toBeNull();
  });

  it("does not show predecessor settings while a new active session turn is pending", () => {
    const state = buildState({ provider: "codex", activities: [configurationActivity()] });
    state.environmentStateById[ENV]!.sidebarThreadSummaryById[THREAD]!.session!.activeTurnId =
      "replacement-turn" as TurnId;
    expect(selectAtriumSnapshot(state, NOW).cards[0]!.turnConfiguration).toBeNull();
  });

  it("rejects snapshots from a different driver or known account instance", () => {
    const wrongDriver = buildState({ activities: [configurationActivity()] });
    expect(selectAtriumSnapshot(wrongDriver, NOW).cards[0]!.turnConfiguration).toBeNull();
    const wrongAccount = buildState({ provider: "codex", activities: [configurationActivity()] });
    wrongAccount.environmentStateById[ENV]!.sidebarThreadSummaryById[
      THREAD
    ]!.session!.providerInstanceId =
      "codex_other" as ProviderTurnConfiguration["providerInstanceId"];
    expect(selectAtriumSnapshot(wrongAccount, NOW).cards[0]!.turnConfiguration).toBeNull();
  });

  it.each([
    { ...TURN_CONFIGURATION, modelDisplayName: "forged\u202Elabel" },
    { ...TURN_CONFIGURATION, version: 2 },
    { ...TURN_CONFIGURATION, fastMode: "false" },
  ])("fails closed for malformed turn settings %j", (configuration) => {
    const state = buildState({
      provider: "codex",
      activities: [configurationActivity(configuration)],
    });
    expect(selectAtriumSnapshot(state, NOW).cards[0]!.turnConfiguration).toBeNull();
  });

  it("exposes only validated public metadata, not arbitrary credential-like payload fields", () => {
    const state = buildState({
      provider: "codex",
      activities: [
        configurationActivity({
          ...TURN_CONFIGURATION,
          authEmail: "private@example.invalid",
          apiKey: "synthetic-secret",
          options: { authToken: "synthetic-token" },
        }),
      ],
    });
    expect(selectAtriumSnapshot(state, NOW).cards[0]!.turnConfiguration).toEqual(
      TURN_CONFIGURATION,
    );
  });

  it("keeps missing legacy settings unknown rather than guessing defaults", () => {
    expect(selectAtriumSnapshot(buildState({}), NOW).cards[0]!.turnConfiguration).toBeNull();
  });

  it("keeps exact surviving children discoverable after root failure age or dismissal", () => {
    const state = buildState({
      provider: "codex",
      status: "ready",
      latestTurnState: "error",
      activities: [
        activity("live-child", "task.progress", "Surviving worker update", {
          taskId: "live-child",
          subagent: { threadId: "live-child", label: "Surviving worker", status: "active" },
        }),
        activity("terminal-child", "task.completed", "Settled worker completed", {
          taskId: "terminal-child",
          status: "completed",
          subagent: { threadId: "terminal-child", label: "Settled worker", status: "completed" },
        }),
      ],
    });
    const environment = state.environmentStateById[ENV]!;
    const summary = environment.sidebarThreadSummaryById[THREAD]!;
    summary.session = {
      ...summary.session!,
      activeTurnId: undefined,
      lastError: "Synthetic failed root request.",
    };
    const snapshot = structuredClone(state);
    const initial = selectAtriumSnapshot(state, NOW);
    const failure = initial.cards[0]!.errorDismissal;
    expect(failure).not.toBeNull();
    if (!failure) throw new Error("Expected the failed root's independent failure identity");
    const laterNow = NOW + 13 * 60 * 60 * 1000;
    for (const visible of [
      selectAtriumSnapshot(state, laterNow),
      selectAtriumSnapshot(state, NOW, [failure]),
      selectAtriumSnapshot(state, laterNow, [failure]),
    ]) {
      expect(visible.cards).toHaveLength(1);
      expect(visible.cards[0]).toMatchObject({
        state: "error",
        completedAt: NOW - 5_000,
        subagents: [
          { id: "live-child", running: true, status: "active", completedAt: null },
          { id: "terminal-child", running: false, status: "completed" },
        ],
      });
      expect(visible.subagentCount).toBe(1);
      expect(visible.runningCount).toBe(0);
      expect(formatAtriumCardElapsed(visible.cards[0]!, laterNow)).toBe("40s");
    }
    expect(state).toEqual(snapshot);

    // Settled native children restore the ordinary historical-failure rules.
    environment.activityIdsByThreadId[THREAD] = ["terminal-child"];
    expect(selectAtriumSnapshot(state, laterNow).cards).toEqual([]);
    expect(selectAtriumSnapshot(state, NOW, [failure]).cards).toEqual([]);
  });

  it.each(["error", "stopped", "replacement", "unknown"] as const)(
    "does not keep a dismissed or aged root on the board from %s child evidence",
    (evidence) => {
      const state = buildState({
        provider: "codex",
        status: "ready",
        latestTurnState: "error",
        activities: [
          activity("unverified-child", "task.progress", "Retained worker update", {
            taskId: "retained-child",
            subagent: { threadId: "retained-child", label: "Retained worker", status: "active" },
          }),
        ],
      });
      const summary = state.environmentStateById[ENV]!.sidebarThreadSummaryById[THREAD]!;
      const initialFailure = selectAtriumSnapshot(state, NOW).cards[0]!.errorDismissal;
      if (!initialFailure) throw new Error("Expected the failed root's failure identity");
      summary.session = {
        ...summary.session!,
        activeTurnId: undefined,
        orchestrationStatus: evidence === "error" || evidence === "stopped" ? evidence : "ready",
        subagentRuntimeId:
          evidence === "replacement"
            ? ("replacement-native-runtime" as NonNullable<
                NonNullable<typeof summary.session>["subagentRuntimeId"]
              >)
            : evidence === "unknown"
              ? null
              : summary.session!.subagentRuntimeId,
      };
      expect(selectAtriumSnapshot(state, NOW).subagentCount).toBe(0);
      expect(selectAtriumSnapshot(state, NOW + 13 * 60 * 60 * 1000).cards).toEqual([]);
      expect(selectAtriumSnapshot(state, NOW, [initialFailure]).cards).toEqual([]);
    },
  );

  it.each(["completed", "error"] as const)(
    "freezes the %s parent duration across late worker/title updates",
    (latestTurnState) => {
      const completedAt = NOW - 5_000;
      const state = buildState({
        latestTurnState,
        status: latestTurnState === "error" ? "error" : "ready",
        completedAt: new Date(completedAt).toISOString(),
        activities: [
          activity("worker-completed", "task.completed", "Worker completed", {
            taskId: "worker",
            status: "completed",
            subagent: { threadId: "worker", label: "Original name", status: "completed" },
          }),
        ],
      });
      const first = selectAtriumSnapshot(state, NOW).cards[0]!;
      expect(first.completedAt).toBe(completedAt);
      expect(formatAtriumCardElapsed(first, NOW)).toBe("40s");
      const environment = state.environmentStateById[ENV]!;
      environment.sidebarThreadSummaryById[THREAD]!.title = "Renamed after completion";
      const rename = {
        ...activity("worker-renamed", "task.progress", "Worker renamed", {
          taskId: "worker",
          subagent: { threadId: "worker", label: "Late worker name", status: "active" },
        }),
        createdAt: new Date(NOW + 30_000).toISOString(),
      };
      environment.activityIdsByThreadId[THREAD] = [
        ...environment.activityIdsByThreadId[THREAD]!,
        rename.id,
      ];
      environment.activityByThreadId[THREAD] = {
        ...environment.activityByThreadId[THREAD],
        [rename.id]: rename,
      };
      const later = selectAtriumSnapshot(state, NOW + 30_000).cards[0]!;
      expect(later.title).toBe("Renamed after completion");
      expect(later.subagents).not.toBe(first.subagents);
      expect(later.completedAt).toBe(completedAt);
      expect(formatAtriumCardElapsed(later, NOW + 30_000)).toBe("40s");
    },
  );

  it("uses a session failure's own edge rather than an unrelated prior turn completion", () => {
    const state = buildState({
      status: "error",
      latestTurnState: "completed",
      sessionUpdatedAt: new Date(NOW - 1_000).toISOString(),
    });
    const card = selectAtriumSnapshot(state, NOW).cards[0]!;
    expect(card.completedAt).toBe(NOW - 1_000);
    expect(formatAtriumCardElapsed(card, NOW + 60_000)).toBe("44s");
  });

  it("keeps live parent time ticking but never guesses a missing terminal boundary", () => {
    const card = selectAtriumSnapshot(buildState({}), NOW).cards[0]!;
    expect(card.completedAt).toBeNull();
    expect(formatAtriumCardElapsed(card, NOW)).toBe("45s");
    expect(formatAtriumCardElapsed(card, NOW + 1_000)).toBe("46s");
    expect(formatAtriumCardElapsed({ ...card, state: "done", completedAt: null }, NOW)).toBe("");
  });

  it("does not use a failed turn's dismissal-identity fallback as its completion time", () => {
    const state = buildState({ latestTurnState: "error", status: "ready" });
    const summary = state.environmentStateById[ENV]!.sidebarThreadSummaryById[THREAD]!;
    summary.latestTurn = { ...summary.latestTurn!, completedAt: null };
    const card = selectAtriumSnapshot(state, NOW).cards[0]!;
    expect(card.state).toBe("error");
    expect(card.errorDismissal?.observedAt).toBe(new Date(NOW - 45_000).toISOString());
    expect(card.completedAt).toBeNull();
    expect(formatAtriumCardElapsed(card, NOW + 30_000)).toBe("");
  });

  it("surfaces a standalone running chat without a project or an eager detail lookup", () => {
    const state = buildState({});
    const environment = state.environmentStateById[ENV]!;
    environment.projectIds = [];
    environment.projectById = {};
    environment.sidebarThreadSummaryById[THREAD]!.projectId = null;
    const snapshot = selectAtriumSnapshot(state, NOW);
    expect(snapshot.cards).toHaveLength(1);
    expect(snapshot.cards[0]).toMatchObject({
      environmentId: ENV,
      threadId: THREAD,
      projectName: "",
      state: "running",
    });
    expect(snapshot.runningCount).toBe(1);
  });
  it("surfaces a running thread with its project and elapsed start", () => {
    const snapshot = selectAtriumSnapshot(buildState({}), NOW);
    expect(snapshot.cards).toHaveLength(1);
    expect(snapshot.cards[0]?.state).toBe("running");
    expect(snapshot.cards[0]?.title).toBe("Port the ambiance engine");
    expect(snapshot.cards[0]?.projectName).toBe("cafe-code");
    expect(snapshot.runningCount).toBe(1);
  });

  it("sorts a thread waiting on the user ahead of running work", () => {
    const snapshot = selectAtriumSnapshot(buildState({ holding: true }), NOW);
    expect(snapshot.cards[0]?.state).toBe("holding");
    expect(snapshot.holdingCount).toBe(1);
  });

  // Claude reports subagents as `Task`/`*agent*` tools, which the adapter
  // classifies to the same canonical item type Codex uses.
  it("extracts Claude subagents from collab_agent_tool_call detail", () => {
    const snapshot = selectAtriumSnapshot(
      buildState({
        provider: "claudeAgent",
        activities: [
          activity("a1", "tool.started", "Subagent task started", {
            itemType: "collab_agent_tool_call",
            itemId: "task-1",
            title: "Subagent task",
            detail: "explore: mapping canvas call sites",
          }),
        ],
      }),
      NOW,
    );
    const [card] = snapshot.cards;
    expect(card?.subagents[0]).toMatchObject({
      id: "task-1",
      label: "explore",
      detail: "mapping canvas call sites",
      status: "unknown",
      running: false,
    });
    expect(snapshot.subagentCount).toBe(0);
  });

  it("extracts Codex subagents from agent-path detail", () => {
    const snapshot = selectAtriumSnapshot(
      buildState({
        provider: "codex",
        activities: [
          activity("a1", "tool.started", "Subagent task started", {
            itemType: "collab_agent_tool_call",
            itemId: "sub-1",
            detail: "Started /root/tests",
          }),
        ],
      }),
      NOW,
    );
    expect(snapshot.cards[0]?.subagents[0]).toMatchObject({
      rowKey: "a1",
      id: "sub-1",
      label: "Tests",
      detail: undefined,
      status: "unknown",
      running: false,
      startedAt: NOW - 1_000,
      completedAt: null,
    });
  });

  it("uses a distinct objective when an older progress update repeats its label", () => {
    const snapshot = selectAtriumSnapshot(
      buildState({
        provider: "claudeAgent",
        activities: [
          activity("task-progress", "task.progress", "Subagent update", {
            taskId: "claude-task-1",
            detail: "Checking activity projection",
            subagent: {
              threadId: "claude-task-1",
              label: "Checking activity projection",
              objective: "Audit the renderer for lifecycle gaps",
              status: "active",
            },
          }),
        ],
      }),
      NOW,
    );
    expect(snapshot.cards[0]?.subagents[0]).toMatchObject({
      label: "Checking activity projection",
      detail: "Audit the renderer for lifecycle gaps",
    });
  });

  it("coalesces structured Claude lifecycle with stable identity, progress and timing", () => {
    const startedAt = new Date(NOW - 65_000).toISOString();
    const snapshot = selectAtriumSnapshot(
      buildState({
        provider: "claudeAgent",
        activities: [
          {
            ...activity("task-start", "task.started", "Subagent started", {
              taskId: "claude-task-1",
              taskType: "local_agent",
              detail: "Audit the renderer",
              subagent: {
                threadId: "claude-task-1",
                label: "Audit the renderer",
                role: "code-reviewer",
                objective: "Audit the renderer for lifecycle gaps",
                status: "active",
                startedAt,
              },
            }),
            createdAt: new Date(NOW - 2_000).toISOString(),
          },
          activity("task-progress", "task.progress", "Subagent update", {
            taskId: "claude-task-1",
            detail: "Checking activity projection",
            subagent: {
              threadId: "claude-task-1",
              label: "Audit the renderer",
              status: "active",
              startedAt,
            },
          }),
        ],
      }),
      NOW,
    );

    expect(snapshot.cards[0]?.subagents).toMatchObject([
      {
        rowKey: "task-start",
        id: "claude-task-1",
        label: "Audit the renderer",
        detail: "Checking activity projection",
        status: "active",
        running: true,
        startedAt: NOW - 65_000,
        completedAt: null,
      },
    ]);
  });

  it("retracts ambient Claude tasks from Atrium and restores later visible work", () => {
    const turnId = "turn-ambient-atrium" as TurnId;
    const presentation = {
      threadId: "claude-ambient-atrium",
      label: "Watch provider state",
      status: "active" as const,
      startedAt: new Date(NOW - 65_000).toISOString(),
    };
    const started = {
      ...activity("ambient-start", "task.started", "Subagent started", {
        taskId: presentation.threadId,
        visibility: "visible",
        subagent: presentation,
      }),
      turnId,
      createdAt: new Date(NOW - 3_000).toISOString(),
    };
    const hidden = {
      ...activity("ambient-hide", "task.progress", "Subagent visibility changed", {
        taskId: presentation.threadId,
        visibility: "ambient",
        subagent: presentation,
      }),
      turnId,
      createdAt: new Date(NOW - 2_000).toISOString(),
    };
    const restored = {
      ...activity("ambient-restore", "task.progress", "Subagent update", {
        taskId: presentation.threadId,
        detail: "Visible again",
        visibility: "visible",
        subagent: presentation,
      }),
      turnId,
      createdAt: new Date(NOW - 1_000).toISOString(),
    };

    const hiddenSnapshot = selectAtriumSnapshot(
      buildState({ activities: [started, hidden], turnId }),
      NOW,
    );
    expect(hiddenSnapshot.cards[0]?.subagents).toEqual([]);
    expect(hiddenSnapshot.subagentCount).toBe(0);

    const restoredSnapshot = selectAtriumSnapshot(
      buildState({ activities: [started, hidden, restored], turnId }),
      NOW,
    );
    expect(restoredSnapshot.cards[0]?.subagents).toHaveLength(1);
    expect(restoredSnapshot.cards[0]?.subagents[0]).toMatchObject({
      id: presentation.threadId,
      detail: "Visible again",
      running: true,
    });
  });

  it("collapses a started/completed pair into one row and marks it finished", () => {
    const snapshot = selectAtriumSnapshot(
      buildState({
        activities: [
          activity("a1", "tool.started", "Subagent task started", {
            itemType: "collab_agent_tool_call",
            itemId: "task-1",
            detail: "explore: scanning",
          }),
          activity("a2", "tool.completed", "Subagent task", {
            itemType: "collab_agent_tool_call",
            itemId: "task-1",
            detail: "explore: scanning",
          }),
        ],
      }),
      NOW,
    );
    expect(snapshot.cards[0]?.subagents).toHaveLength(1);
    expect(snapshot.cards[0]?.subagents[0]?.running).toBe(false);
    expect(snapshot.subagentCount).toBe(0);
  });

  it("returns every subagent row without an overflow remainder", () => {
    const activities = Array.from({ length: 8 }, (_, index) =>
      activity(`a${index}`, "tool.started", "Subagent task started", {
        itemType: "collab_agent_tool_call",
        itemId: `task-${index}`,
        detail: `agent-${index}: working`,
      }),
    );
    const snapshot = selectAtriumSnapshot(buildState({ activities }), NOW);
    expect(snapshot.cards[0]?.subagents).toHaveLength(8);
    expect(snapshot.cards[0]?.subagents.map((subagent) => subagent.id)).toEqual(
      Array.from({ length: 8 }, (_, index) => `task-${index}`),
    );
  });

  it("retains distinct row keys when one provider child is reused across turns", () => {
    const childId = "shared-provider-child";
    const firstTurn = {
      ...activity("first-turn-start", "task.started", "Subagent started", {
        taskId: childId,
        taskType: "subagent",
        detail: "Inspect the first turn",
        subagent: {
          threadId: childId,
          label: "Shared worker",
          status: "completed",
        },
      }),
      turnId: "turn-1" as TurnId,
    };
    const secondTurn = {
      ...activity("second-turn-start", "task.started", "Subagent started", {
        taskId: childId,
        taskType: "subagent",
        detail: "Continue in the next turn",
        subagent: {
          threadId: childId,
          label: "Shared worker",
          status: "active",
        },
      }),
      turnId: "turn-2" as TurnId,
    };

    const snapshot = selectAtriumSnapshot(buildState({ activities: [firstTurn, secondTurn] }), NOW);

    expect(snapshot.cards[0]?.subagents).toHaveLength(2);
    expect(snapshot.cards[0]?.subagents.map((subagent) => subagent.id)).toEqual([childId, childId]);
    expect(snapshot.cards[0]?.subagents.map((subagent) => subagent.rowKey)).toEqual([
      "second-turn-start",
      "first-turn-start",
    ]);
    expect(new Set(snapshot.cards[0]?.subagents.map((subagent) => subagent.rowKey)).size).toBe(2);
  });

  describe("current native agent membership", () => {
    const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000201");
    const foreignRuntimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000202");
    const firstTurn = TurnId.make("native-first-root");
    const nextTurn = TurnId.make("native-next-root");
    const oldControl: ProviderTaskControlCapability = {
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      taskGeneration: "00000000-0000-4000-8000-000000000211",
      canStop: true,
      canBackground: false,
    };
    const newControl: ProviderTaskControlCapability = {
      ...oldControl,
      taskGeneration: "00000000-0000-4000-8000-000000000212",
    };
    const otherControl: ProviderTaskControlCapability = {
      ...oldControl,
      taskGeneration: "00000000-0000-4000-8000-000000000213",
    };

    function started(input: {
      id: string;
      childId: string;
      turnId: TurnId;
      sequence: number;
      historyId: string;
      taskControl: ProviderTaskControlCapability;
    }): OrchestrationThreadActivity {
      return {
        ...activity(input.id, "task.started", "Native worker started", {
          taskId: input.childId,
          subagent: {
            threadId: input.childId,
            runtimeId,
            label: input.childId,
            status: "active",
            historyId: input.historyId,
            taskControl: input.taskControl,
          },
        }),
        turnId: input.turnId,
        sequence: input.sequence,
        createdAt: new Date(NOW - 10_000 + input.sequence * 1_000).toISOString(),
      };
    }

    function nativeState(activities: OrchestrationThreadActivity[], turnId: TurnId): AppState {
      const state = buildState({ activities, turnId });
      const summary = state.environmentStateById[ENV]!.sidebarThreadSummaryById[THREAD]!;
      summary.session = { ...summary.session!, subagentRuntimeId: runtimeId };
      return state;
    }

    it.each(["full", "descriptor-free"] as const)(
      "settles an exact worker from a %s terminal while preserving its independent sibling",
      (terminalShape) => {
        const first = started({
          id: "first-start",
          childId: "child-a",
          turnId: firstTurn,
          sequence: 1,
          historyId: "first-exact-history",
          taskControl: oldControl,
        });
        const sibling = started({
          id: "sibling-start",
          childId: "child-b",
          turnId: firstTurn,
          sequence: 2,
          historyId: "sibling-exact-history",
          taskControl: otherControl,
        });
        expect(
          selectAtriumSnapshot(nativeState([first, sibling], firstTurn), NOW).subagentCount,
        ).toBe(2);
        const terminal: OrchestrationThreadActivity = {
          ...activity("first-terminal", "task.completed", "Native worker completed", {
            taskId: "child-a",
            nativeWorkRuntimeId: runtimeId,
            status: "completed",
            ...(terminalShape === "full"
              ? {
                  subagent: {
                    threadId: "child-a",
                    runtimeId,
                    historyId: "first-exact-history",
                    label: "child-a",
                    status: "completed",
                  },
                }
              : {}),
          }),
          turnId: firstTurn,
          sequence: 3,
          createdAt: new Date(NOW - 7_000).toISOString(),
        };
        const state = nativeState([first, sibling, terminal], firstTurn);
        const before = structuredClone(state);
        const snapshot = selectAtriumSnapshot(state, NOW);
        expect(snapshot.subagentCount).toBe(1);
        const rows = snapshot.cards[0]!.subagents;
        expect(rows).toHaveLength(2);
        const settled = rows.find((row) => row.id === "child-a");
        expect(settled).toMatchObject({
          rowKey: "first-start",
          status: "completed",
          running: false,
          completedAt: NOW - 7_000,
          activity: { turnId: firstTurn, historyId: "first-exact-history", runtimeId },
        });
        expect(settled?.activity.taskControl).toBeUndefined();
        expect(rows.find((row) => row.id === "child-b")).toMatchObject({
          rowKey: "sibling-start",
          status: "active",
          running: true,
          completedAt: null,
          activity: {
            turnId: firstTurn,
            historyId: "sibling-exact-history",
            runtimeId,
            taskControl: otherControl,
          },
        });
        expect(state).toEqual(before);
      },
    );

    it("counts the current native incarnation after late old-root progress without losing either history owner", () => {
      const old = started({
        id: "old-root-start",
        childId: "reused-child",
        turnId: firstTurn,
        sequence: 1,
        historyId: "old-root-history",
        taskControl: oldControl,
      });
      const replacement = started({
        id: "new-root-start",
        childId: "reused-child",
        turnId: nextTurn,
        sequence: 2,
        historyId: "new-root-history",
        taskControl: newControl,
      });
      const sibling = started({
        id: "independent-start",
        childId: "independent-child",
        turnId: nextTurn,
        sequence: 3,
        historyId: "independent-history",
        taskControl: otherControl,
      });
      const lateOld: OrchestrationThreadActivity = {
        ...activity("late-old-root", "task.progress", "Late old-root metadata", {
          taskId: "reused-child",
          subagent: {
            threadId: "reused-child",
            runtimeId,
            label: "reused-child",
            status: "active",
            historyId: "old-root-history",
            taskControl: oldControl,
          },
        }),
        turnId: firstTurn,
        sequence: 4,
        createdAt: new Date(NOW - 6_000).toISOString(),
      };
      const state = nativeState([old, replacement, sibling, lateOld], nextTurn);
      const before = structuredClone(state);
      const snapshot = selectAtriumSnapshot(state, NOW);
      expect(snapshot.subagentCount).toBe(2);
      const rows = snapshot.cards[0]!.subagents;
      expect(rows).toHaveLength(3);
      expect(rows.find((row) => row.rowKey === "old-root-start")).toMatchObject({
        status: "active",
        running: false,
        completedAt: null,
        activity: { turnId: firstTurn, historyId: "old-root-history", taskControl: oldControl },
      });
      expect(rows.find((row) => row.rowKey === "new-root-start")).toMatchObject({
        status: "active",
        running: true,
        completedAt: null,
        activity: { turnId: nextTurn, historyId: "new-root-history", taskControl: newControl },
      });
      expect(rows.find((row) => row.id === "independent-child")).toMatchObject({
        running: true,
        activity: { historyId: "independent-history", taskControl: otherControl },
      });
      expect(state).toEqual(before);
    });

    it("refreshes cached running membership from exact-runtime source hints without erasing history", () => {
      const activities = [
        started({
          id: "hint-a-start",
          childId: "child-a",
          turnId: firstTurn,
          sequence: 1,
          historyId: "hint-a-history",
          taskControl: oldControl,
        }),
        started({
          id: "hint-b-start",
          childId: "child-b",
          turnId: firstTurn,
          sequence: 2,
          historyId: "hint-b-history",
          taskControl: otherControl,
        }),
      ];
      const state = nativeState(activities, firstTurn);
      const before = structuredClone(activities);
      const summary = state.environmentStateById[ENV]!.sidebarThreadSummaryById[THREAD]!;
      const expectRunning = (ids: string[]) => {
        const snapshot = selectAtriumSnapshot(state, NOW);
        expect(snapshot.subagentCount).toBe(ids.length);
        const rows = snapshot.cards[0]!.subagents;
        expect(rows).toHaveLength(2);
        expect(rows.filter((row) => row.running).map((row) => row.id)).toEqual(ids);
        expect(rows.find((row) => row.id === "child-a")).toMatchObject({
          status: "active",
          completedAt: null,
          activity: { turnId: firstTurn, historyId: "hint-a-history", taskControl: oldControl },
        });
        expect(rows.find((row) => row.id === "child-b")).toMatchObject({
          status: "active",
          completedAt: null,
          activity: { turnId: firstTurn, historyId: "hint-b-history", taskControl: otherControl },
        });
      };
      summary.liveWork = {
        runtimeId,
        taskCount: 1,
        agentCount: 1,
        unconfirmedAgentIds: ["child-a"],
      };
      expectRunning(["child-b"]);
      // Activities, runtime, count and clock are identical. Only source-hint
      // identity changes, so an activity-only cache must not retain child B.
      summary.liveWork = {
        runtimeId,
        taskCount: 1,
        agentCount: 1,
        unconfirmedAgentIds: ["child-b"],
      };
      expectRunning(["child-a"]);
      summary.liveWork = { ...summary.liveWork, unconfirmedAgentIdsTruncated: true };
      expectRunning([]);
      // Even zero/overflow evidence from another runtime has no authority over
      // the exact current owner whose historical rows are still retained.
      summary.liveWork = {
        runtimeId: foreignRuntimeId,
        taskCount: 0,
        agentCount: 0,
        unconfirmedAgentIds: ["child-a"],
        unconfirmedAgentIdsTruncated: true,
      };
      expectRunning(["child-a", "child-b"]);
      summary.liveWork = { runtimeId, taskCount: 0, agentCount: 0 };
      expectRunning([]);
      summary.liveWork = { runtimeId, taskCount: 2, agentCount: 2 };
      expectRunning(["child-a", "child-b"]);
      expect(activities).toEqual(before);
    });
  });

  it("settles a legacy child row when its owning turn is terminal", () => {
    const legacy = {
      ...activity("legacy-child", "tool.completed", "Subagent task", {
        itemType: "collab_agent_tool_call",
        itemId: "legacy-child-id",
        detail: "Started /root/legacy_audit",
      }),
      turnId: "turn-1" as TurnId,
    };
    const snapshot = selectAtriumSnapshot(
      buildState({
        activities: [legacy],
        latestTurnState: "completed",
        status: "ready",
      }),
      NOW,
    );

    expect(snapshot.cards[0]?.state).toBe("done");
    expect(snapshot.cards[0]?.subagents[0]).toMatchObject({
      id: "legacy-child-id",
      status: "completed",
      running: false,
    });
    expect(snapshot.subagentCount).toBe(0);
  });

  it("reuses subagent derivation across clock-only snapshot updates", () => {
    const state = buildState({
      activities: [
        activity("subagent", "task.started", "Subagent started", {
          taskId: "cached-child",
          subagent: {
            threadId: "cached-child",
            label: "Cached worker",
            status: "active",
          },
        }),
        ...Array.from({ length: 500 }, (_, index) =>
          activity(`ordinary-${index}`, "tool.completed", "Command completed", {
            itemType: "command_execution",
            itemId: `command-${index}`,
          }),
        ),
      ],
    });

    const first = selectAtriumSnapshot(state, NOW);
    const clockOnly = selectAtriumSnapshot(state, NOW + 1_000);

    expect(first.cards[0]?.subagents).toHaveLength(1);
    expect(clockOnly.cards[0]?.subagents).toBe(first.cards[0]?.subagents);
  });

  it("invalidates cached liveness on runtime replacement without deleting worker history", () => {
    const state = buildState({
      activities: [
        activity("worker", "task.started", "Subagent started", {
          taskId: "worker",
          subagent: { threadId: "worker", label: "Quiet worker", status: "active" },
        }),
      ],
    });
    const first = selectAtriumSnapshot(state, NOW);
    expect(first.subagentCount).toBe(1);
    const summary = state.environmentStateById[ENV]!.sidebarThreadSummaryById[THREAD]!;
    summary.session = { ...summary.session!, subagentRuntimeId: "native-runtime-b" };
    const replaced = selectAtriumSnapshot(state, NOW + 1_000);
    expect(replaced.cards[0]?.subagents).not.toBe(first.cards[0]?.subagents);
    expect(replaced.subagentCount).toBe(0);
    expect(replaced.cards[0]?.subagents[0]).toMatchObject({
      id: "worker",
      label: "Quiet worker",
      status: "unknown",
      running: false,
      completedAt: null,
    });
    summary.session = { ...summary.session!, subagentRuntimeId: "native-runtime-a" };
    expect(selectAtriumSnapshot(state, NOW + 2_000).subagentCount).toBe(1);
    summary.session = { ...summary.session!, orchestrationStatus: "stopped" };
    expect(selectAtriumSnapshot(state, NOW + 3_000).subagentCount).toBe(0);
  });

  it("ignores non-subagent tool activity", () => {
    const snapshot = selectAtriumSnapshot(
      buildState({
        activities: [
          activity("a1", "tool.started", "Command run started", {
            itemType: "command_execution",
            itemId: "cmd-1",
            detail: "yarn build",
          }),
        ],
      }),
      NOW,
    );
    expect(snapshot.cards[0]?.subagents).toHaveLength(0);
    expect(snapshot.cards[0]?.activityLabel).toBe("Command run");
    expect(snapshot.cards[0]?.activityDetail).toBe("yarn build");
  });

  it("drops idle threads that have nothing to report", () => {
    const state = buildState({ status: "ready" });
    const summary = state.environmentStateById[ENV]!.sidebarThreadSummaryById[THREAD]!;
    summary.latestTurn = null;
    expect(selectAtriumSnapshot(state, NOW).cards).toHaveLength(0);
  });

  it("suppresses only the exact historical error occurrence that was cleared", () => {
    const failedState = buildState({ status: "error", latestTurnState: "error" });
    const initial = selectAtriumSnapshot(failedState, NOW);
    const dismissed = initial.cards[0]?.errorDismissal;

    expect(initial.errorCount).toBe(1);
    expect(dismissed).not.toBeNull();
    if (!dismissed) throw new Error("Expected an error occurrence watermark");
    expect(selectAtriumSnapshot(failedState, NOW, [dismissed]).cards).toHaveLength(0);

    const settledProjection = buildState({
      status: "error",
      latestTurnState: "error",
      completedAt: new Date(NOW - 2_000).toISOString(),
    });
    expect(selectAtriumSnapshot(settledProjection, NOW, [dismissed]).cards).toHaveLength(0);

    const laterFailure = buildState({
      status: "error",
      latestTurnState: "error",
      turnId: "turn-2" as TurnId,
    });
    const later = selectAtriumSnapshot(laterFailure, NOW, [dismissed]);
    expect(later.errorCount).toBe(1);
    expect(later.cards[0]?.errorDismissal?.turnId).toBe("turn-2");
  });

  it("uses the transition timestamp to distinguish turnless session failures", () => {
    const firstState = buildState({
      status: "error",
      sessionUpdatedAt: "2026-08-25T01:00:00.000Z",
    });
    const firstSummary = firstState.environmentStateById[ENV]!.sidebarThreadSummaryById[THREAD]!;
    firstSummary.latestTurn = null;
    if (!firstSummary.session) throw new Error("Expected a session fixture");
    firstSummary.session.activeTurnId = undefined;

    const dismissed = selectAtriumSnapshot(firstState, NOW).cards[0]?.errorDismissal;
    expect(dismissed?.turnId).toBeNull();
    if (!dismissed) throw new Error("Expected a turnless error occurrence watermark");
    expect(selectAtriumSnapshot(firstState, NOW, [dismissed]).cards).toHaveLength(0);

    const laterState = buildState({
      status: "error",
      sessionUpdatedAt: "2026-08-25T02:00:00.000Z",
    });
    const laterSummary = laterState.environmentStateById[ENV]!.sidebarThreadSummaryById[THREAD]!;
    laterSummary.latestTurn = null;
    if (!laterSummary.session) throw new Error("Expected a session fixture");
    laterSummary.session.activeTurnId = undefined;

    expect(selectAtriumSnapshot(laterState, NOW, [dismissed]).errorCount).toBe(1);
  });

  it("distinguishes a new app-server exit even if the previous failed turn is unchanged", () => {
    const state = buildState({ status: "error", latestTurnState: "error" });
    const summary = state.environmentStateById[ENV]!.sidebarThreadSummaryById[THREAD]!;
    const session = {
      ...summary.session!,
      provider: "codex" as NonNullable<typeof summary.session>["provider"],
      lastError: "Codex App Server exited unexpectedly.",
      updatedAt: "2026-10-06T12:00:00.000Z",
    };
    const first = buildThreadErrorDismissal({
      environmentId: ENV,
      threadId: THREAD,
      summary,
      latestTurn: summary.latestTurn,
      session,
    });
    const later = buildThreadErrorDismissal({
      environmentId: ENV,
      threadId: THREAD,
      summary,
      latestTurn: summary.latestTurn,
      session: { ...session, updatedAt: "2026-10-06T13:00:00.000Z" },
    });
    expect(first).toEqual({
      environmentId: ENV,
      threadId: THREAD,
      turnId: null,
      observedAt: session.updatedAt,
    });
    expect(isSameErrorDismissal(first, later)).toBe(false);
    expect(isSameErrorDismissal(first, { ...first })).toBe(true);
  });

  it("batches only identical Cafe exit diagnostics for Codex sessions on the exact server", () => {
    const state = buildState({ status: "error", provider: "codex" });
    const environment = state.environmentStateById[ENV]!;
    const summary = environment.sidebarThreadSummaryById[THREAD]!;
    const error = "Codex App Server exited unexpectedly with code 1.";
    const failedSession = { ...summary.session!, lastError: error };
    environment.sidebarThreadSummaryById[THREAD] = { ...summary, session: failedSession };
    const peer = "peer" as ThreadId;
    const overridden = "overridden" as ThreadId;
    const otherProvider = "other-provider" as ThreadId;
    const different = "different-exit-code" as ThreadId;
    environment.sidebarThreadSummaryById[peer] = {
      ...summary,
      id: peer,
      session: { ...failedSession, updatedAt: "2026-10-06T12:00:00.500Z" },
    };
    environment.sidebarThreadSummaryById[overridden] = {
      ...summary,
      id: overridden,
      session: failedSession,
    };
    environment.threadShellById = {
      ...environment.threadShellById,
      [overridden]: {
        error: "Newer local send failure",
      } as (typeof environment.threadShellById)[ThreadId],
    };
    environment.sidebarThreadSummaryById[otherProvider] = {
      ...summary,
      id: otherProvider,
      session: {
        ...failedSession,
        provider: "claudeAgent" as NonNullable<typeof summary.session>["provider"],
      },
    };
    environment.sidebarThreadSummaryById[different] = {
      ...summary,
      id: different,
      session: { ...failedSession, lastError: "Codex App Server exited unexpectedly with code 2." },
    };
    state.environmentStateById["remote" as EnvironmentId] = environment;
    const current = collectCodexAppServerExitDismissals(state, ENV, error);
    expect(current.map((entry) => [entry.environmentId, entry.threadId])).toEqual([
      [ENV, THREAD],
      [ENV, peer],
    ]);
    expect(current.every((entry) => entry.turnId === null)).toBe(true);
    expect(collectCodexAppServerExitDismissals(state, ENV, "An ordinary provider error")).toEqual(
      [],
    );
    expect(collectCodexAppServerExitDismissals(state, "absent" as EnvironmentId, error)).toEqual(
      [],
    );
    expect(JSON.stringify(current)).not.toContain(error);
  });

  it("ages a stale failure off the board without needing a dismissal", () => {
    const state = buildState({ status: "error" });
    const summary = state.environmentStateById[ENV]!.sidebarThreadSummaryById[THREAD]!;
    // A thread that failed days ago is history, not current work. Leaving it
    // pinned forever is what made the board read as permanently broken.
    summary.session = {
      ...summary.session!,
      orchestrationStatus: "error",
      updatedAt: new Date(NOW - 40 * 60 * 60 * 1000).toISOString(),
    };
    summary.latestTurn = null;
    expect(selectAtriumSnapshot(state, NOW).cards).toHaveLength(0);
  });

  it("still shows a failure that happened recently", () => {
    const state = buildState({ status: "error" });
    const summary = state.environmentStateById[ENV]!.sidebarThreadSummaryById[THREAD]!;
    summary.session = {
      ...summary.session!,
      orchestrationStatus: "error",
      updatedAt: new Date(NOW - 60_000).toISOString(),
    };
    summary.latestTurn = null;
    const snapshot = selectAtriumSnapshot(state, NOW);
    expect(snapshot.cards).toHaveLength(1);
    expect(snapshot.cards[0]?.state).toBe("error");
  });

  it("keeps one most-recent dismissal per scoped thread", () => {
    const first: TaskAtriumErrorDismissal = {
      environmentId: ENV,
      threadId: THREAD,
      turnId: "turn-1" as TurnId,
      observedAt: "2026-08-25T01:00:00.000Z",
    };
    const other: TaskAtriumErrorDismissal = {
      environmentId: ENV,
      threadId: "thread-2" as ThreadId,
      turnId: null,
      observedAt: "2026-08-25T02:00:00.000Z",
    };
    const replacement: TaskAtriumErrorDismissal = {
      ...first,
      turnId: "turn-3" as TurnId,
      observedAt: "2026-08-25T03:00:00.000Z",
    };

    expect(mergeTaskAtriumErrorDismissals([first, other], [replacement])).toEqual([
      other,
      replacement,
    ]);
  });
});

describe("formatElapsed", () => {
  it("renders seconds, minutes and hours", () => {
    expect(formatElapsed(NOW - 48_000, NOW)).toBe("48s");
    expect(formatElapsed(NOW - 252_000, NOW)).toBe("4m 12s");
    expect(formatElapsed(NOW - 3_780_000, NOW)).toBe("1h 03m");
  });

  it("renders nothing without a start time", () => {
    expect(formatElapsed(null, NOW)).toBe("");
  });
});
