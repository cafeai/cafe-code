import "../../index.css";

import { ProviderDriverKind, type EnvironmentApi } from "@cafecode/contracts";
import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";

const atriumHarness = vi.hoisted(() => {
  const now = Date.now();
  const thread = "thread-1";
  const env = "env-1";
  const initialState = {
    activeEnvironmentId: env,
    environmentStateById: {
      [env]: {
        projectIds: ["project-1"],
        projectById: { "project-1": { id: "project-1", name: "cafe-code" } },
        threadIds: [thread, "thread-2", "thread-error"],
        threadSessionById: {},
        threadTurnStateById: {},
        activityIdsByThreadId: { [thread]: ["a1", "a2"] },
        activityByThreadId: {
          [thread]: {
            a1: {
              id: "a1",
              tone: "tool",
              kind: "tool.started",
              summary: "Subagent task started",
              payload: {
                itemType: "collab_agent_tool_call",
                itemId: "task-1",
                detail: "explore: mapping canvas call sites",
              },
              turnId: "turn-1",
              createdAt: new Date(now - 5_000).toISOString(),
            },
            a2: {
              id: "a2",
              tone: "tool",
              kind: "tool.started",
              summary: "Command run started",
              payload: { itemType: "command_execution", itemId: "cmd-1", detail: "yarn build" },
              turnId: null,
              createdAt: new Date(now - 1_000).toISOString(),
            },
          },
        },
        sidebarThreadSummaryById: {
          "thread-error": {
            id: "thread-error",
            environmentId: env,
            projectId: "project-1",
            title: "Recover failed provider session",
            session: {
              provider: "claudeAgent",
              orchestrationStatus: "error",
              status: "error",
              activeTurnId: "turn-error",
              createdAt: new Date(now - 180_000).toISOString(),
              updatedAt: new Date(now - 30_000).toISOString(),
            },
            createdAt: new Date(now - 180_000).toISOString(),
            archivedAt: null,
            latestTurn: {
              turnId: "turn-error",
              state: "error",
              requestedAt: new Date(now - 90_000).toISOString(),
              startedAt: new Date(now - 89_000).toISOString(),
              completedAt: new Date(now - 30_000).toISOString(),
              assistantMessageId: null,
            },
            branch: null,
            worktreePath: null,
            latestUserMessageAt: null,
            hasPendingApprovals: false,
            hasPendingUserInput: false,
            hasActionableProposedPlan: false,
          },
          "thread-2": {
            id: "thread-2",
            environmentId: env,
            projectId: "project-1",
            title: "Fix flaky provider reconnect test",
            session: { provider: "codex", orchestrationStatus: "running" },
            createdAt: new Date(now - 300_000).toISOString(),
            archivedAt: null,
            latestTurn: {
              turnId: "t2",
              state: "running",
              requestedAt: new Date(now - 252_000).toISOString(),
              startedAt: new Date(now - 252_000).toISOString(),
              completedAt: null,
              assistantMessageId: null,
            },
            branch: null,
            worktreePath: null,
            latestUserMessageAt: null,
            hasPendingApprovals: false,
            hasPendingUserInput: false,
            hasActionableProposedPlan: false,
          },
          [thread]: {
            id: thread,
            environmentId: env,
            projectId: "project-1",
            title: "Port the ambiance engine to WebGL",
            session: {
              provider: "claudeAgent",
              orchestrationStatus: "running",
              subagentRuntimeId: "native-runtime-a",
            },
            createdAt: new Date(now - 120_000).toISOString(),
            archivedAt: null,
            latestTurn: {
              turnId: "turn-1",
              state: "running",
              requestedAt: new Date(now - 66_000).toISOString(),
              startedAt: new Date(now - 66_000).toISOString(),
              completedAt: null as string | null,
              assistantMessageId: null,
            },
            branch: null,
            worktreePath: null,
            latestUserMessageAt: null,
            hasPendingApprovals: false,
            hasPendingUserInput: false,
            hasActionableProposedPlan: false,
          },
        },
      },
    },
  };
  // The fixture starts with one server, but environment isolation tests add
  // another server with exactly the same projection shape. Widen only the
  // map's keys; every stored environment retains the inferred field types.
  const environmentStateById: Record<
    string,
    (typeof initialState.environmentStateById)[typeof env]
  > = initialState.environmentStateById;
  const state = { ...initialState, environmentStateById };
  const useStore = Object.assign((selector: (value: typeof state) => unknown) => selector(state), {
    getState: () => state,
  });
  const theme = { value: "dark" as "light" | "dark" };
  const updateSettings = vi.fn();
  const retainedDetails: Array<{
    environmentId: string;
    threadId: string;
    release: ReturnType<typeof vi.fn>;
  }> = [];
  const retainThreadDetailSubscription = vi.fn((environmentId: string, threadId: string) => {
    const release = vi.fn();
    retainedDetails.push({ environmentId, threadId, release });
    return release;
  });
  const usage = {
    cost: 0,
    tokens: 0,
    loaded: false,
    hasUnpriced: false,
    daily: [],
    rangeTokens: 0,
    rangeCost: 0,
    outputTokens: 0,
    cachedShare: null,
    cacheSavings: 0,
    raw: null,
  };
  const subagentDetailReads = vi.fn<EnvironmentApi["orchestration"]["getThreadTurnSubagentDetail"]>(
    async (_request) => ({
      provider: "claudeAgent" as ProviderDriverKind,
      messages: [{ key: "public-report", role: "assistant", text: "Latest worker report" }],
      gaps: [],
      truncated: false,
    }),
  );
  // Each synthetic server owns its own reader. Equal native child IDs in two
  // servers must never allow the renderer to fall back to the primary API.
  const subagentDetailReadersByEnvironment = new Map<
    string,
    EnvironmentApi["orchestration"]["getThreadTurnSubagentDetail"]
  >([[env, subagentDetailReads]]);
  return {
    theme,
    updateSettings,
    retainedDetails,
    retainThreadDetailSubscription,
    usage,
    settings: {
      ambianceAtriumEnabled: true,
      continueBackgroundAnimations: true,
      ambianceAtriumColor: "",
      ambianceColor: "",
      appAccentColor: "",
      themeAccentColor: "",
      dismissedTaskAtriumErrors: [],
    },
    useStore,
    subagentDetailReads,
    subagentDetailReadersByEnvironment,
  };
});

// Desktop detection is a module-load constant, just as it is in Electron.
// The separate browser-only overlay test covers the absence of the bridge.
vi.mock("../../env", () => ({ isElectron: true }));

vi.mock("../../hooks/useSettings", () => ({
  useSettings: (selector: (settings: typeof atriumHarness.settings) => unknown) =>
    selector(atriumHarness.settings),
  useUpdateSettings: () => ({
    updateSettings: atriumHarness.updateSettings,
    resetSettings: vi.fn(),
  }),
}));

vi.mock("../../hooks/useTheme", () => ({
  useTheme: () => ({
    theme: atriumHarness.theme.value,
    resolvedTheme: atriumHarness.theme.value,
    setTheme: () => {},
  }),
}));

vi.mock("../../store", () => ({
  selectAnyThreadRunning: () => true,
  selectProjectByRef: () => undefined,
  useStore: atriumHarness.useStore,
}));

vi.mock("../../environmentApi", () => ({
  readEnvironmentApi: (environmentId: string) => {
    const read = atriumHarness.subagentDetailReadersByEnvironment.get(environmentId);
    return read ? { orchestration: { getThreadTurnSubagentDetail: read } } : undefined;
  },
}));
vi.mock("../../localApi", () => ({
  readLocalApi: () => undefined,
  ensureLocalApi: () => {
    throw new Error("No local API is admitted by the Atrium fixture.");
  },
}));
// Worker details render real Markdown, whose workspace selector must use
// this fixture's exact environment without importing saved-host bootstrap or
// native persistence. Detail retrieval still uses the exact environment API
// fixture above, preserving the owner/history assertions in these tests.
vi.mock("../../environments/workspace", () => ({
  useWorkspaceEnvironmentId: () => atriumHarness.useStore.getState().activeEnvironmentId,
  useWorkspaceContextEnvironmentId: () => atriumHarness.useStore.getState().activeEnvironmentId,
  readWorkspaceEnvironmentId: () => atriumHarness.useStore.getState().activeEnvironmentId,
}));

vi.mock("../../environments/runtime/service", () => ({
  retainThreadDetailSubscription: atriumHarness.retainThreadDetailSubscription,
}));

vi.mock("../stats/useUsageCostSummary", () => ({
  useUsageCostSummary: () => atriumHarness.usage,
}));

const navigations: Array<Record<string, unknown>> = [];
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => (options: Record<string, unknown>) => {
    navigations.push(options);
    return Promise.resolve();
  },
}));

import { TaskAtriumBoard } from "./TaskAtrium";
import { TaskAtriumOverlay } from "./TaskAtriumOverlay";
import { useTaskAtriumStore } from "./taskAtriumStore";

async function renderInTheme(theme: "dark") {
  atriumHarness.theme.value = theme;
  document.documentElement.classList.toggle("dark", theme === "dark");
  const host = document.createElement("div");
  host.style.height = "100vh";
  host.style.display = "flex";
  host.style.flexDirection = "column";
  document.body.append(host);
  const screen = await render(<TaskAtriumBoard />, { container: host });
  return { host, screen };
}

function addRunningThreads(count: number): () => void {
  const environment = atriumHarness.useStore.getState().environmentStateById["env-1"]!;
  const previousThreadIds = [...environment.threadIds];
  const summaries = environment.sidebarThreadSummaryById as unknown as Record<
    string,
    (typeof environment.sidebarThreadSummaryById)["thread-2"]
  >;
  const base = summaries["thread-2"]!;
  const addedIds = Array.from({ length: count }, (_, index) => `thread-scroll-${index + 1}`);

  for (const [index, threadId] of addedIds.entries()) {
    summaries[threadId] = {
      ...base,
      id: threadId,
      title: `Scrollable task ${index + 1}`,
      session: { ...base.session },
      latestTurn: { ...base.latestTurn, turnId: `turn-scroll-${index + 1}` },
    };
  }
  environment.threadIds = [...previousThreadIds, ...addedIds];

  return () => {
    environment.threadIds = previousThreadIds;
    for (const threadId of addedIds) delete summaries[threadId];
  };
}

type FixtureSubagentStatus = "waiting" | "active" | "completed" | "failed" | "stopped" | "unknown";

function installStructuredSubagents(
  count: number,
  statusForIndex: (index: number) => FixtureSubagentStatus = () => "active",
): () => void {
  type HarnessActivity = {
    id: string;
    tone: string;
    kind: string;
    summary: string;
    payload: Record<string, unknown>;
    turnId: string | null;
    createdAt: string;
  };
  const environment = atriumHarness.useStore.getState().environmentStateById["env-1"]!;
  const activityIdsByThreadId = environment.activityIdsByThreadId as Record<string, string[]>;
  const activityByThreadId = environment.activityByThreadId as unknown as Record<
    string,
    Record<string, HarnessActivity>
  >;
  const previousIds = activityIdsByThreadId["thread-1"];
  const previousActivities = activityByThreadId["thread-1"];
  const ids: string[] = [];
  const activities: Record<string, HarnessActivity> = {};
  const fixtureNow = Date.now();

  for (let index = 0; index < count; index += 1) {
    const id = `subagent-${index + 1}`;
    const status = statusForIndex(index);
    const terminal = status === "completed" || status === "failed" || status === "stopped";
    const createdAt = new Date(fixtureNow - (count - index) * 1_000).toISOString();
    ids.push(id);
    activities[id] = {
      id,
      tone: "info",
      kind: terminal ? "task.completed" : "task.progress",
      summary: terminal ? "Subagent completed" : "Subagent update",
      payload: {
        taskId: `claude-task-${index + 1}`,
        ...(terminal ? { status } : {}),
        detail:
          index === count - 1
            ? `Visible task description ${index + 1} has a bounded preview when the provider text wraps across several narrow card lines; its complete text remains available in the worker detail.`
            : `Visible task description ${index + 1}`,
        subagent: {
          threadId: `claude-task-${index + 1}`,
          // Unknown is a projection of missing/current-generation evidence,
          // not a native progress status: providers emit progress as active.
          runtimeId: status === "unknown" ? "unverified-native-runtime" : "native-runtime-a",
          label: `Claude worker ${index + 1}`,
          objective: `Original task objective ${index + 1}`,
          status: status === "unknown" ? "active" : status,
          startedAt: new Date(fixtureNow - (count - index) * 1_000 - 60_000).toISOString(),
        },
      },
      turnId: "turn-1",
      createdAt,
    };
  }
  activityIdsByThreadId["thread-1"] = ids;
  activityByThreadId["thread-1"] = activities;

  return () => {
    if (previousIds) activityIdsByThreadId["thread-1"] = previousIds;
    else delete activityIdsByThreadId["thread-1"];
    if (previousActivities) activityByThreadId["thread-1"] = previousActivities;
    else delete activityByThreadId["thread-1"];
  };
}

type HarnessSubagentActivity = {
  id: string;
  tone: string;
  kind: string;
  summary: string;
  payload: Record<string, unknown>;
  turnId: string | null;
  createdAt: string;
};

type SubagentDetail = Awaited<
  ReturnType<EnvironmentApi["orchestration"]["getThreadTurnSubagentDetail"]>
>;

/**
 * Preserve every durable detail-routing field in these received lifecycle
 * fixtures. Native child IDs can be reused across turns or servers; unique
 * display names alone cannot establish that the correct history was read.
 */
function installExactSubagentActivities(
  fixtures: readonly {
    activityId: string;
    turnId: string;
    subagentId: string;
    historyId: string;
    label: string;
    status: "active" | "completed";
  }[],
  environmentId = "env-1",
): () => void {
  const environment = atriumHarness.useStore.getState().environmentStateById[environmentId]!;
  const activityIdsByThreadId = environment.activityIdsByThreadId as Record<string, string[]>;
  const activityByThreadId = environment.activityByThreadId as unknown as Record<
    string,
    Record<string, HarnessSubagentActivity>
  >;
  const previousIds = activityIdsByThreadId["thread-1"];
  const previousActivities = activityByThreadId["thread-1"];
  const activities: Record<string, HarnessSubagentActivity> = {};
  const fixtureNow = Date.now();
  for (const [index, fixture] of fixtures.entries()) {
    const createdAt = new Date(fixtureNow - (fixtures.length - index) * 1_000).toISOString();
    activities[fixture.activityId] = {
      id: fixture.activityId,
      tone: "info",
      kind: fixture.status === "completed" ? "task.completed" : "task.progress",
      summary: "Subagent update",
      payload: {
        taskId: fixture.subagentId,
        status: fixture.status,
        subagent: {
          threadId: fixture.subagentId,
          historyId: fixture.historyId,
          runtimeId: "native-runtime-a",
          label: fixture.label,
          objective: "Inspect only the selected synthetic history",
          status: fixture.status,
          startedAt: new Date(fixtureNow - 60_000).toISOString(),
          ...(fixture.status === "completed" ? { completedAt: createdAt } : {}),
        },
      },
      turnId: fixture.turnId,
      createdAt,
    };
  }
  activityIdsByThreadId["thread-1"] = fixtures.map((fixture) => fixture.activityId);
  activityByThreadId["thread-1"] = activities;
  return () => {
    if (previousIds) activityIdsByThreadId["thread-1"] = previousIds;
    else delete activityIdsByThreadId["thread-1"];
    if (previousActivities) activityByThreadId["thread-1"] = previousActivities;
    else delete activityByThreadId["thread-1"];
  };
}

function taskCard(host: HTMLElement, title: string): HTMLElement {
  const openButton = host.querySelector<HTMLButtonElement>(
    `button[aria-label=${JSON.stringify(`Open ${title}`)}]`,
  );
  const card = openButton?.closest<HTMLElement>('[data-cafe-atrium-task-card="true"]');
  if (!card) throw new Error(`Atrium card did not mount: ${title}`);
  return card;
}

/** Assert exact ordered identities rather than matching worker-name prefixes. */
function visibleSubagentNames(host: HTMLElement): string[] {
  return Array.from(
    host.querySelectorAll<HTMLButtonElement>(
      '[data-cafe-atrium-subagent-row="true"] button[aria-label]',
    ),
    (button) => button.getAttribute("aria-label") ?? "",
  );
}

function workerNames(...indices: number[]): string[] {
  return indices.map((index) => `View Claude worker ${index} activity`);
}

const workerView = () =>
  page.getByRole("group", { name: "Subagent view for Port the ambiance engine to WebGL" });
const workerPages = () =>
  page.getByRole("group", { name: "Subagent pages for Port the ambiance engine to WebGL" });

function subagentPageStatus(host: HTMLElement): string | null | undefined {
  return host.querySelector('[data-cafe-atrium-subagent-page-status="true"]')?.textContent;
}

describe("TaskAtriumBoard", () => {
  it("opens exact worker activity and refreshes terminal names without resurrecting stale work", async () => {
    const restore = installStructuredSubagents(1);
    atriumHarness.subagentDetailReads.mockClear();
    const { host, screen } = await renderInTheme("dark");
    try {
      await page
        .getByRole("button", { name: "View Claude worker 1 activity", exact: true })
        .click();
      await expect
        .element(page.getByRole("region", { name: "Subagent detail: Claude worker 1" }))
        .toBeVisible();
      await expect.element(page.getByText("Latest worker report", { exact: true })).toBeVisible();
      expect(atriumHarness.subagentDetailReads).toHaveBeenCalledExactlyOnceWith({
        threadId: "thread-1",
        turnId: "turn-1",
        subagentId: "claude-task-1",
      });
      const environment = atriumHarness.useStore.getState().environmentStateById["env-1"]!;
      const previous = environment.activityByThreadId["thread-1"] as unknown as Record<
        string,
        Record<string, unknown>
      >;
      const previousIds = environment.activityIdsByThreadId["thread-1"]!;
      const terminal = {
        ...previous["subagent-1"]!,
        id: "terminal-worker",
        kind: "task.completed",
        createdAt: new Date().toISOString(),
        payload: {
          taskId: "claude-task-1",
          status: "completed",
          subagent: {
            threadId: "claude-task-1",
            runtimeId: "native-runtime-a",
            label: "Finished audit",
            status: "completed",
          },
        },
      };
      environment.activityByThreadId["thread-1"] = {
        ...previous,
        "terminal-worker": terminal,
      } as unknown as (typeof environment.activityByThreadId)["thread-1"];
      environment.activityIdsByThreadId["thread-1"] = [...previousIds, "terminal-worker"];
      await expect
        .element(page.getByRole("region", { name: "Subagent detail: Finished audit" }))
        .toBeVisible();
      await vi.waitFor(() => expect(atriumHarness.subagentDetailReads).toHaveBeenCalledTimes(2));
      // The selected worker moved out of Active, but selection must still
      // resolve against retained history and refresh its terminal metadata.
      expect(visibleSubagentNames(host)).toEqual([]);
      expect(host.textContent).toContain("No active subagents");
      await page.getByRole("button", { name: "Back to conversation", exact: true }).click();
      await expect
        .element(page.getByRole("button", { name: "View Finished audit activity", exact: true }))
        .not.toBeInTheDocument();
      await workerView().getByRole("button", { name: "History (1)", exact: true }).click();
      await expect
        .element(page.getByRole("button", { name: "View Finished audit activity", exact: true }))
        .toBeVisible();
      const row = host.querySelector('[data-cafe-atrium-subagent-row="true"]');
      expect(row?.textContent).toContain("Done");
      expect(row?.textContent).not.toContain("Working");
    } finally {
      restore();
      await screen.unmount();
      host.remove();
    }
  });

  it("reads distinct active and retained histories for a reused child after the parent provider changes", async () => {
    const restore = installExactSubagentActivities([
      {
        activityId: "retained-worker",
        turnId: "turn-before-provider-change",
        subagentId: "reused-native-child",
        historyId: "retained-claude-history",
        label: "Retained history worker",
        status: "completed",
      },
      {
        activityId: "current-worker",
        turnId: "turn-1",
        subagentId: "reused-native-child",
        historyId: "current-codex-history",
        label: "Current history worker",
        status: "active",
      },
    ]);
    const environment = atriumHarness.useStore.getState().environmentStateById["env-1"]!;
    const summary = environment.sidebarThreadSummaryById["thread-1"]!;
    const previousSession = summary.session;
    const previousRead = atriumHarness.subagentDetailReads.getMockImplementation()!;
    summary.session = { ...previousSession, provider: "codex" };
    const retainedText =
      "Claude retained literal \uE200cite\uE202turn4search3\uE201 remains readable.";
    atriumHarness.subagentDetailReads.mockClear();
    atriumHarness.subagentDetailReads.mockImplementation(async (request) => {
      if (request.historyId === "retained-claude-history") {
        return {
          provider: ProviderDriverKind.make("claudeAgent"),
          messages: [{ key: "retained-report", role: "assistant", text: retainedText }],
          activities: [{ key: "retained-read", kind: "file_read", detail: "src/retained.ts" }],
          gaps: [],
          truncated: false,
        };
      }
      if (request.historyId !== "current-codex-history") {
        throw new Error("Unexpected synthetic history binding");
      }
      return {
        provider: ProviderDriverKind.make("codex"),
        messages: [{ key: "current-report", role: "assistant", text: "Current Codex report" }],
        activities: [{ key: "current-command", kind: "command", detail: "rg current src" }],
        gaps: [],
        truncated: false,
      };
    });
    const { host, screen } = await renderInTheme("dark");
    try {
      await page.getByRole("button", { name: "View Current history worker activity" }).click();
      await expect.element(page.getByText("Current Codex report", { exact: true })).toBeVisible();
      await expect.element(page.getByText("rg current src", { exact: true })).toBeVisible();
      expect(atriumHarness.subagentDetailReads).toHaveBeenCalledExactlyOnceWith({
        threadId: "thread-1",
        turnId: "turn-1",
        subagentId: "reused-native-child",
        historyId: "current-codex-history",
      });
      await page.getByRole("button", { name: "Back to conversation", exact: true }).click();
      await workerView().getByRole("button", { name: "History (1)", exact: true }).click();
      await page.getByRole("button", { name: "View Retained history worker activity" }).click();
      // The historical response owns formatting even though the parent now
      // uses Codex. Claude's literal private-use text must not become a Codex
      // citation or vanish, and no current-history activity may remain.
      await expect.element(page.getByText(retainedText, { exact: true })).toBeVisible();
      await expect.element(page.getByText("src/retained.ts", { exact: true })).toBeVisible();
      expect(document.body.textContent).not.toContain("Current Codex report");
      expect(document.body.textContent).not.toContain("rg current src");
      expect(atriumHarness.subagentDetailReads.mock.calls).toEqual([
        [
          {
            threadId: "thread-1",
            turnId: "turn-1",
            subagentId: "reused-native-child",
            historyId: "current-codex-history",
          },
        ],
        [
          {
            threadId: "thread-1",
            turnId: "turn-before-provider-change",
            subagentId: "reused-native-child",
            historyId: "retained-claude-history",
          },
        ],
      ]);
      await expect
        .element(page.getByRole("region", { name: "Subagent detail: Retained history worker" }))
        .toMatchTextContent("Completed");
    } finally {
      await screen.unmount();
      summary.session = previousSession;
      atriumHarness.subagentDetailReads.mockImplementation(previousRead);
      restore();
      host.remove();
    }
  });

  it("binds equal native child IDs to their environment and discards a delayed read after a workspace switch", async () => {
    const state = atriumHarness.useStore.getState();
    const remoteEnvironmentId = "synthetic-saved-server";
    const previousEnvironmentId = state.activeEnvironmentId;
    const previousRead = atriumHarness.subagentDetailReads.getMockImplementation()!;
    const remoteEnvironment = structuredClone(state.environmentStateById["env-1"]!);
    for (const summary of Object.values(remoteEnvironment.sidebarThreadSummaryById)) {
      summary.environmentId = remoteEnvironmentId;
    }
    remoteEnvironment.sidebarThreadSummaryById["thread-1"]!.title = "Saved server conversation";
    state.environmentStateById[remoteEnvironmentId] = remoteEnvironment;
    const fixture = {
      activityId: "equal-lifecycle-row",
      turnId: "turn-1",
      subagentId: "equal-native-child",
      historyId: "equal-native-history",
      label: "Environment bound worker",
      status: "active" as const,
    };
    const restoreLocal = installExactSubagentActivities([fixture]);
    const restoreRemote = installExactSubagentActivities([fixture], remoteEnvironmentId);
    let resolveLocal!: (detail: SubagentDetail) => void;
    const delayedLocal = new Promise<SubagentDetail>((resolve) => {
      resolveLocal = resolve;
    });
    atriumHarness.subagentDetailReads.mockClear();
    atriumHarness.subagentDetailReads.mockImplementation(() => delayedLocal);
    const remoteRead = vi.fn<EnvironmentApi["orchestration"]["getThreadTurnSubagentDetail"]>(
      async () => ({
        provider: ProviderDriverKind.make("claudeAgent"),
        messages: [{ key: "remote-report", role: "assistant", text: "Saved server public report" }],
        activities: [{ key: "remote-read", kind: "file_read", detail: "src/saved-server.ts" }],
        gaps: [],
        truncated: false,
      }),
    );
    atriumHarness.subagentDetailReadersByEnvironment.set(remoteEnvironmentId, remoteRead);
    const { host, screen } = await renderInTheme("dark");
    try {
      await page.getByRole("button", { name: "View Environment bound worker activity" }).click();
      await vi.waitFor(() => expect(atriumHarness.subagentDetailReads).toHaveBeenCalledTimes(1));
      state.activeEnvironmentId = remoteEnvironmentId;
      await screen.rerender(<TaskAtriumBoard />);
      await vi.waitFor(
        () => expect(document.querySelector('[data-cafe-atrium-subagent-popup="true"]')).toBeNull(),
        { timeout: 3_000 },
      );
      await expect
        .element(page.getByRole("button", { name: "Open Saved server conversation", exact: true }))
        .toBeVisible();
      await page.getByRole("button", { name: "View Environment bound worker activity" }).click();
      await expect
        .element(page.getByText("Saved server public report", { exact: true }))
        .toBeVisible();
      await expect.element(page.getByText("src/saved-server.ts", { exact: true })).toBeVisible();
      const exactRequest = {
        threadId: "thread-1",
        turnId: "turn-1",
        subagentId: "equal-native-child",
        historyId: "equal-native-history",
      };
      expect(atriumHarness.subagentDetailReads).toHaveBeenCalledExactlyOnceWith(exactRequest);
      expect(remoteRead).toHaveBeenCalledExactlyOnceWith(exactRequest);

      // Resolve the primary server only after the saved server has painted.
      // A same-ID response from a retired component cannot overwrite the
      // selected environment's messages or activities.
      resolveLocal({
        provider: ProviderDriverKind.make("codex"),
        messages: [{ key: "retired-report", role: "assistant", text: "Retired primary report" }],
        activities: [{ key: "retired-command", kind: "command", detail: "rg retired-primary src" }],
        gaps: [],
        truncated: false,
      });
      await delayedLocal;
      await screen.rerender(<TaskAtriumBoard />);
      await expect
        .element(page.getByText("Saved server public report", { exact: true }))
        .toBeVisible();
      expect(document.body.textContent).not.toContain("Retired primary report");
      expect(document.body.textContent).not.toContain("rg retired-primary src");
      expect(atriumHarness.subagentDetailReads).toHaveBeenCalledTimes(1);
      expect(remoteRead).toHaveBeenCalledTimes(1);
    } finally {
      await screen.unmount();
      resolveLocal({
        provider: ProviderDriverKind.make("codex"),
        messages: [],
        gaps: [],
        truncated: false,
      });
      state.activeEnvironmentId = previousEnvironmentId;
      restoreRemote();
      restoreLocal();
      delete state.environmentStateById[remoteEnvironmentId];
      atriumHarness.subagentDetailReadersByEnvironment.delete(remoteEnvironmentId);
      atriumHarness.subagentDetailReads.mockImplementation(previousRead);
      host.remove();
    }
  });

  it("revokes a removed worker selection and keeps replacement-history failure and Retry inside its popup", async () => {
    const fixture = {
      activityId: "reused-lifecycle-row",
      turnId: "turn-1",
      subagentId: "reused-selected-child",
      historyId: "removed-history",
      label: "Removed worker",
      status: "active" as const,
    };
    const restore = installExactSubagentActivities([fixture]);
    const previousRead = atriumHarness.subagentDetailReads.getMockImplementation()!;
    let resolveRemoved!: (detail: SubagentDetail) => void;
    const delayedRemoved = new Promise<SubagentDetail>((resolve) => {
      resolveRemoved = resolve;
    });
    let replacementAttempts = 0;
    atriumHarness.subagentDetailReads.mockClear();
    atriumHarness.subagentDetailReads.mockImplementation(async (request) => {
      if (request.historyId === "removed-history") return delayedRemoved;
      if (request.historyId !== "replacement-history") {
        throw new Error("Unexpected synthetic replacement history");
      }
      replacementAttempts += 1;
      if (replacementAttempts === 1) throw new Error("PRIVATE_SYNTHETIC_PROVIDER_FAILURE");
      return {
        provider: ProviderDriverKind.make("claudeAgent"),
        messages: [
          { key: "replacement-report", role: "assistant", text: "Replacement public report" },
        ],
        activities: [{ key: "replacement-edit", kind: "file_edit", detail: "src/replacement.ts" }],
        gaps: [],
        truncated: false,
      };
    });
    const { host, screen } = await renderInTheme("dark");
    let restoreReplacement: (() => void) | undefined;
    try {
      await page.getByRole("button", { name: "View Removed worker activity" }).click();
      await vi.waitFor(() => expect(atriumHarness.subagentDetailReads).toHaveBeenCalledTimes(1));
      const environment = atriumHarness.useStore.getState().environmentStateById["env-1"]!;
      environment.activityIdsByThreadId["thread-1"] = [];
      environment.activityByThreadId["thread-1"] =
        {} as (typeof environment.activityByThreadId)["thread-1"];
      // Reuse the board fixtures' existing bounded three-second allowance
      // for its one-second projection clock plus the popup's closing motion.
      await vi.waitFor(
        () => expect(document.querySelector('[data-cafe-atrium-subagent-popup="true"]')).toBeNull(),
        { timeout: 3_000 },
      );
      restoreReplacement = installExactSubagentActivities([
        { ...fixture, historyId: "replacement-history", label: "Replacement worker" },
      ]);
      await expect
        .element(page.getByRole("button", { name: "View Replacement worker activity" }))
        .toBeVisible();
      resolveRemoved({
        provider: ProviderDriverKind.make("codex"),
        messages: [
          { key: "removed-report", role: "assistant", text: "Removed worker private history" },
        ],
        activities: [{ key: "removed-command", kind: "command", detail: "rg removed-history src" }],
        gaps: [],
        truncated: false,
      });
      await delayedRemoved;
      await screen.rerender(<TaskAtriumBoard />);
      expect(document.querySelector('[data-cafe-atrium-subagent-popup="true"]')).toBeNull();
      expect(document.body.textContent).not.toContain("Removed worker private history");
      expect(document.body.textContent).not.toContain("rg removed-history src");

      await page.getByRole("button", { name: "View Replacement worker activity" }).click();
      await expect
        .element(page.getByText("Transcript unavailable.", { exact: true }))
        .toBeVisible();
      // Base UI marks the underlying board inert while the detail dialog is
      // open; inspect its retained DOM rather than querying an accessible
      // role which the modal deliberately hides from assistive technology.
      expect(
        host.querySelector('button[aria-label="Open Port the ambiance engine to WebGL"]'),
      ).not.toBeNull();
      expect(document.body.textContent).not.toContain("PRIVATE_SYNTHETIC_PROVIDER_FAILURE");
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await expect
        .element(page.getByText("Replacement public report", { exact: true }))
        .toBeVisible();
      await expect.element(page.getByText("src/replacement.ts", { exact: true })).toBeVisible();
      expect(document.querySelector('[data-subagent-detail-unavailable="true"]')).toBeNull();
      expect(document.body.textContent).not.toContain("Removed worker private history");
      expect(atriumHarness.subagentDetailReads.mock.calls).toEqual([
        [
          {
            threadId: "thread-1",
            turnId: "turn-1",
            subagentId: "reused-selected-child",
            historyId: "removed-history",
          },
        ],
        [
          {
            threadId: "thread-1",
            turnId: "turn-1",
            subagentId: "reused-selected-child",
            historyId: "replacement-history",
          },
        ],
        [
          {
            threadId: "thread-1",
            turnId: "turn-1",
            subagentId: "reused-selected-child",
            historyId: "replacement-history",
          },
        ],
      ]);
    } finally {
      await screen.unmount();
      resolveRemoved({
        provider: ProviderDriverKind.make("codex"),
        messages: [],
        gaps: [],
        truncated: false,
      });
      restoreReplacement?.();
      restore();
      atriumHarness.subagentDetailReads.mockImplementation(previousRead);
      host.remove();
    }
  });

  it("stops old worker clocks after native replacement while keeping exact history inspectable", async () => {
    const restore = installStructuredSubagents(1);
    const environment = atriumHarness.useStore.getState().environmentStateById["env-1"]!;
    const summary = environment.sidebarThreadSummaryById["thread-1"]!;
    const previousSession = summary.session;
    atriumHarness.subagentDetailReads.mockClear();
    const { host, screen } = await renderInTheme("dark");
    try {
      const worker = page.getByRole("button", {
        name: "View Claude worker 1 activity",
        exact: true,
      });
      await expect.element(worker).toBeVisible();
      await expect.element(worker).toMatchTextContent("Working");
      summary.session = { ...previousSession, subagentRuntimeId: "native-runtime-replacement" };
      await expect.element(worker).not.toBeInTheDocument();
      await workerView().getByRole("button", { name: "History (1)", exact: true }).click();
      await expect.element(worker).toMatchTextContent("Status unavailable");
      const row = host.querySelector('[data-cafe-atrium-subagent-row="true"]');
      expect(row?.querySelector(".font-mono")).toBeNull();
      await worker.click();
      await expect.element(page.getByText("Latest worker report", { exact: true })).toBeVisible();
      await expect
        .element(
          page
            .getByRole("region", { name: "Subagent detail: Claude worker 1" })
            .getByText("Status unavailable", { exact: true }),
        )
        .toBeVisible();
      expect(atriumHarness.subagentDetailReads).toHaveBeenCalledWith({
        threadId: "thread-1",
        turnId: "turn-1",
        subagentId: "claude-task-1",
      });
      expect(host.querySelector('[data-subagent-live-elapsed="true"]')).toBeNull();
      await page.getByRole("button", { name: "Back to conversation", exact: true }).click();
      summary.session = previousSession;
      await expect.element(worker).not.toBeInTheDocument();
      await workerView().getByRole("button", { name: "Active (1)", exact: true }).click();
      await expect.element(worker).toMatchTextContent("Working");
    } finally {
      summary.session = previousSession;
      restore();
      await screen.unmount();
      host.remove();
    }
  });

  it("keeps a failed Codex root terminal while its exact surviving child remains inspectable", async () => {
    const restore = installExactSubagentActivities([
      {
        activityId: "surviving-codex-child",
        turnId: "turn-1",
        subagentId: "surviving-codex-child",
        historyId: "surviving-codex-history",
        label: "Surviving Codex worker",
        status: "active",
      },
      {
        activityId: "settled-codex-child",
        turnId: "turn-1",
        subagentId: "settled-codex-child",
        historyId: "settled-codex-history",
        label: "Settled Codex worker",
        status: "completed",
      },
    ]);
    const environment = atriumHarness.useStore.getState().environmentStateById["env-1"]!;
    const summary = environment.sidebarThreadSummaryById["thread-1"]!;
    const previousSession = summary.session;
    const previousLatestTurn = summary.latestTurn;
    const previousRead = atriumHarness.subagentDetailReads.getMockImplementation()!;
    const failedAt = Date.now() - 13 * 60 * 60 * 1000;
    const failedTurn = {
      ...previousLatestTurn,
      state: "error",
      requestedAt: new Date(failedAt - 40_000).toISOString(),
      startedAt: new Date(failedAt - 40_000).toISOString(),
      completedAt: new Date(failedAt).toISOString(),
    };
    const survivingSession = {
      ...previousSession,
      provider: "codex",
      orchestrationStatus: "ready",
      activeTurnId: null,
      lastError: "Synthetic failed root request.",
    };
    summary.session = survivingSession;
    summary.latestTurn = failedTurn;
    atriumHarness.subagentDetailReads.mockClear();
    atriumHarness.subagentDetailReads.mockImplementation(async () => ({
      provider: ProviderDriverKind.make("codex"),
      messages: [{ key: "surviving-report", role: "assistant", text: "Surviving worker report" }],
      gaps: [],
      truncated: false,
    }));
    const { host, screen } = await renderInTheme("dark");
    try {
      const worker = page.getByRole("button", {
        name: "View Surviving Codex worker activity",
        exact: true,
      });
      await expect.element(worker).toBeVisible();
      await expect.element(worker).toMatchTextContent("Working");
      await expect
        .element(workerView().getByRole("button", { name: "Active (1)", exact: true }))
        .toBeVisible();
      const card = taskCard(host, summary.title);
      const parentStatus = card.querySelector('[data-cafe-atrium-card-status="error"]');
      expect(parentStatus).not.toBeNull();
      // The decorative shared indicator also contains a hidden accessible
      // label. Assert the visible sibling label, not both text copies.
      expect(parentStatus?.lastChild?.textContent).toBe("Failed");
      // A late child update cannot restart the failed root's elapsed clock.
      expect(card.textContent).toContain("40s");
      await worker.click();
      await expect
        .element(page.getByText("Surviving worker report", { exact: true }))
        .toBeVisible();
      expect(atriumHarness.subagentDetailReads).toHaveBeenCalledExactlyOnceWith({
        threadId: "thread-1",
        turnId: "turn-1",
        subagentId: "surviving-codex-child",
        historyId: "surviving-codex-history",
      });
      const liveElapsed = document.querySelector('[data-subagent-detail-elapsed="true"]');
      expect(liveElapsed).not.toBeNull();
      expect(liveElapsed?.textContent).toMatch(/^Working for /);
      await page.getByRole("button", { name: "Back to conversation", exact: true }).click();
      await workerView().getByRole("button", { name: "History (1)", exact: true }).click();
      await expect
        .element(
          page.getByRole("button", { name: "View Settled Codex worker activity", exact: true }),
        )
        .toMatchTextContent("Done");
      expect(summary.latestTurn).toEqual(failedTurn);
      expect(summary.session).toEqual(survivingSession);

      // Replacement evidence cannot borrow the old generation to keep even
      // a previously proven worker active or preserve this historical card.
      summary.session = { ...survivingSession, subagentRuntimeId: "replacement-native-runtime" };
      await expect.element(workerView()).not.toBeInTheDocument();
      expect(
        host.querySelector(`button[aria-label=${JSON.stringify(`Open ${summary.title}`)}]`),
      ).toBeNull();
      expect(summary.latestTurn).toEqual(failedTurn);
    } finally {
      summary.session = previousSession;
      summary.latestTurn = previousLatestTurn;
      restore();
      atriumHarness.subagentDetailReads.mockImplementation(previousRead);
      await screen.unmount();
      host.remove();
      document.documentElement.classList.remove("dark");
    }
  });

  it("keeps 800 historical workers out of the initial DOM and reads exact details from bounded pages", async () => {
    const restore = installStructuredSubagents(800, () => "completed");
    atriumHarness.subagentDetailReads.mockClear();
    navigations.length = 0;
    const { host, screen } = await renderInTheme("dark");
    try {
      await expect
        .element(workerView().getByRole("button", { name: "Active (0)", exact: true }))
        .toHaveAttribute("aria-pressed", "true");
      expect(visibleSubagentNames(host)).toEqual([]);
      expect(host.querySelectorAll('[data-cafe-subagent-avatar="true"]')).toHaveLength(0);
      expect(host.textContent).toContain("No active subagents");
      expect(atriumHarness.subagentDetailReads).not.toHaveBeenCalled();

      await workerView().getByRole("button", { name: "History (800)", exact: true }).click();
      expect(visibleSubagentNames(host)).toEqual(workerNames(800, 799, 798, 797, 796));
      expect(subagentPageStatus(host)).toBe("1–5 of 800 · Page 1 of 160");
      expect(host.querySelectorAll('[data-cafe-subagent-avatar="true"]')).toHaveLength(5);
      await workerPages().getByRole("button", { name: "Next subagents page" }).click();
      expect(visibleSubagentNames(host)).toEqual(workerNames(795, 794, 793, 792, 791));
      expect(subagentPageStatus(host)).toBe("6–10 of 800 · Page 2 of 160");
      await page
        .getByRole("button", { name: "View Claude worker 791 activity", exact: true })
        .click();
      await expect
        .element(page.getByRole("region", { name: "Subagent detail: Claude worker 791" }))
        .toBeVisible();
      await expect.element(page.getByText("Latest worker report", { exact: true })).toBeVisible();
      expect(atriumHarness.subagentDetailReads).toHaveBeenCalledExactlyOnceWith({
        threadId: "thread-1",
        turnId: "turn-1",
        subagentId: "claude-task-791",
      });
      await page.getByRole("button", { name: "Back to conversation", exact: true }).click();
      expect(visibleSubagentNames(host)).toEqual(workerNames(795, 794, 793, 792, 791));
      expect(subagentPageStatus(host)).toBe("6–10 of 800 · Page 2 of 160");
      expect(navigations).toHaveLength(0);
    } finally {
      restore();
      await screen.unmount();
      host.remove();
    }
  });

  it("retains detail for the visible card window and releases every subscription on unmount", async () => {
    atriumHarness.retainThreadDetailSubscription.mockClear();
    atriumHarness.retainedDetails.length = 0;
    const { host, screen } = await renderInTheme("dark");
    let mounted = true;
    try {
      await vi.waitFor(() => {
        expect(atriumHarness.retainThreadDetailSubscription).toHaveBeenCalled();
      });
      expect(atriumHarness.retainThreadDetailSubscription.mock.calls.length).toBeLessThanOrEqual(
        24,
      );
      const releases = atriumHarness.retainedDetails.map((entry) => entry.release);
      await screen.unmount();
      mounted = false;
      expect(releases.every((release) => release.mock.calls.length === 1)).toBe(true);
    } finally {
      if (mounted) await screen.unmount();
      host.remove();
    }
  });

  it("keeps every card reachable while bounding and rotating detail hydration", async () => {
    atriumHarness.retainThreadDetailSubscription.mockClear();
    atriumHarness.retainedDetails.length = 0;
    const restoreThreads = addRunningThreads(40);
    const { host, screen } = await renderInTheme("dark");
    host.style.width = "390px";
    host.style.height = "420px";
    try {
      await vi.waitFor(() => {
        expect(host.querySelectorAll('[data-cafe-atrium-task-card="true"]')).toHaveLength(43);
        expect(atriumHarness.retainThreadDetailSubscription).toHaveBeenCalled();
      });
      expect(host.textContent).not.toContain("and more");
      const activeSubscriptionCount = () =>
        atriumHarness.retainedDetails.filter((entry) => entry.release.mock.calls.length === 0)
          .length;
      expect(activeSubscriptionCount()).toBeLessThanOrEqual(24);

      const scroller = host.querySelector<HTMLElement>('[data-cafe-atrium-task-scroll="true"]');
      const cards = scroller?.querySelectorAll<HTMLElement>('[data-cafe-atrium-task-card="true"]');
      expect(scroller).not.toBeNull();
      expect(cards).toHaveLength(43);
      if (!scroller || !cards) throw new Error("Expected complete Atrium card stack");
      const lastCard = cards.item(cards.length - 1);
      const lastCardKey = JSON.parse(lastCard.dataset.cafeAtriumCardKey ?? "null") as
        | [string, string]
        | null;
      expect(lastCardKey).not.toBeNull();
      // Scroll the final card itself into view: the usage summary (or its
      // layout-matching placeholder) follows the grid in the same pane, so
      // the pane's very bottom can sit beyond the detail prefetch margin.
      lastCard.scrollIntoView({ block: "end" });
      scroller.dispatchEvent(new Event("scroll"));

      await vi.waitFor(() => {
        expect(atriumHarness.retainThreadDetailSubscription).toHaveBeenCalledWith(
          "env-1",
          lastCardKey?.[1],
        );
        expect(activeSubscriptionCount()).toBeLessThanOrEqual(24);
      });
    } finally {
      restoreThreads();
      await screen.unmount();
      host.remove();
    }
  });
});

async function mountOverlay() {
  const host = document.createElement("div");
  document.body.append(host);
  const screen = await render(<TaskAtriumOverlay />, { container: host });
  return { host, screen };
}

const overlay = () => document.querySelector('[data-cafe-task-atrium-overlay="true"]');

describe("TaskAtriumOverlay", () => {
  it("closes on Escape without reselecting the Atrium opener", async () => {
    useTaskAtriumStore.getState().setOpen(false);
    const opener = document.createElement("button");
    opener.textContent = "Open Atrium";
    document.body.append(opener);
    opener.focus();
    const { host, screen } = await mountOverlay();
    try {
      useTaskAtriumStore.getState().setOpen(true);
      // Base UI transfers initial focus on the next animation frame, after
      // the popup enters the DOM. Dismiss only after that transfer: otherwise
      // Escape can close it while the opener still has its original focus,
      // which does not exercise the no-return-focus contract below.
      await vi.waitFor(() => {
        expect(overlay()).not.toBeNull();
        expect(overlay()?.contains(document.activeElement)).toBe(true);
      });
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      await vi.waitFor(() => {
        expect(overlay()).toBeNull();
        expect(useTaskAtriumStore.getState().open).toBe(false);
        expect(document.activeElement).not.toBe(opener);
      });
    } finally {
      useTaskAtriumStore.getState().setOpen(false);
      await screen.unmount();
      host.remove();
      opener.remove();
    }
  });
});

describe("TaskAtriumBoard interaction", () => {
  it("persists exact historical error occurrences when errors are cleared", async () => {
    atriumHarness.updateSettings.mockClear();
    const { host, screen } = await renderInTheme("dark");
    try {
      const clearButtonSelector = "button[aria-label='Clear Task Atrium errors']";
      await vi.waitFor(() => {
        expect(host.querySelector(clearButtonSelector)).not.toBeNull();
      });
      // A failed card beside two running ones must stay visible in the summary.
      expect(host.querySelector("[data-cafe-atrium-overview-headline]")?.textContent).toContain(
        "2 working",
      );
      expect(host.textContent).toContain("1 chat stopped on an error");
      host.querySelector<HTMLElement>(clearButtonSelector)?.click();

      await vi.waitFor(() => {
        expect(atriumHarness.updateSettings).toHaveBeenCalledOnce();
      });
      expect(atriumHarness.updateSettings).toHaveBeenCalledWith({
        dismissedTaskAtriumErrors: [
          expect.objectContaining({
            environmentId: "env-1",
            threadId: "thread-error",
            turnId: "turn-error",
          }),
        ],
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("opens the thread and closes the panel when a card is clicked", async () => {
    navigations.length = 0;
    useTaskAtriumStore.getState().setOpen(true);
    const { host, screen } = await renderInTheme("dark");
    try {
      const cardSelector = "button[aria-label='Open Port the ambiance engine to WebGL']";
      await vi.waitFor(() => {
        expect(host.querySelector(cardSelector)).not.toBeNull();
      });
      host.querySelector<HTMLElement>(cardSelector)?.click();

      await vi.waitFor(() => {
        expect(navigations).toHaveLength(1);
        expect(navigations[0]?.to).toBe("/$environmentId/$threadId");
        expect((navigations[0]?.params as { threadId?: string })?.threadId).toBe("thread-1");
        // The overlay covers the whole window, so navigating without closing
        // would change the route behind a panel that still hides it.
        expect(useTaskAtriumStore.getState().open).toBe(false);
      });
    } finally {
      useTaskAtriumStore.getState().setOpen(false);
      await screen.unmount();
      host.remove();
    }
  });
});
