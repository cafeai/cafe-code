import { buildProjectChatLists, canCleanUpChat, DAY_MS } from "./sidebar/projectChats";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderDriverKind, ThreadGroupId, SubagentRuntimeId } from "@cafecode/contracts";
import { scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";

import {
  buildSidebarThreadContextMenuItems,
  collectVisibleSidebarThreads,
  computeVisibleSidebarThreadKeys,
  createThreadJumpHintVisibilityController,
  isContextMenuPointerDown,
  isProjectDeleteRequiresForceError,
  reconcileConfirmedMultiSelectTrashTargets,
  resolveAdjacentThreadId,
  resolveMultiSelectTrashTargets,
  getFallbackThreadIdAfterDelete,
  getProjectSortTimestamp,
  hasUnseenCompletion,
  orderItemsByPreferredIds,
  resolveProjectStatusIndicator,
  resolveThreadStatusPill,
  shouldClearThreadSelectionOnMouseDown,
  sortProjectsForSidebar,
  summarizeHiddenThreadStatuses,
  THREAD_JUMP_HINT_SHOW_DELAY_MS,
  type ThreadStatusPill,
} from "./Sidebar.logic";
import { buildStandaloneCatalog } from "./sidebar/standaloneNavigation.logic";
import {
  buildSidebarThreadGroupIndex,
  sidebarRootThreadKey,
  sidebarThreadGroupKey,
} from "./sidebar/threadGroups.logic";
import {
  EnvironmentId,
  OrchestrationLatestTurn,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@cafecode/contracts";
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  type Project,
  type SidebarThreadSummary,
  type Thread,
} from "../types";

const localEnvironmentId = EnvironmentId.make("environment-local");

function testLists(
  threadsByProjectKey: ReadonlyMap<string, readonly SidebarThreadSummary[]>,
  groupIndex: ReturnType<typeof buildSidebarThreadGroupIndex>,
  environmentId: EnvironmentId,
  previewCount: number,
) {
  return buildProjectChatLists({
    threadsByProjectKey,
    groupIndex,
    environmentId,
    previewCount,
    now: 0,
    sortOrder: "updated_at",
    navigation: {
      pins: new Set(),
      opened: {},
      visits: {},
      scheduled: {},
      drafts: new Set(),
      activeKey: null,
    },
  }).lists;
}
function makeLatestTurn(overrides?: {
  completedAt?: string | null;
  startedAt?: string | null;
}): OrchestrationLatestTurn {
  return {
    turnId: "turn-1" as never,
    state: "completed",
    assistantMessageId: null,
    requestedAt: "2026-03-09T10:00:00.000Z",
    startedAt: overrides?.startedAt ?? "2026-03-09T10:00:00.000Z",
    completedAt: overrides?.completedAt ?? "2026-03-09T10:05:00.000Z",
  };
}

describe("hasUnseenCompletion", () => {
  it("returns true when a thread completed after its last visit", () => {
    expect(
      hasUnseenCompletion({
        hasActionableProposedPlan: false,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        interactionMode: "default",
        latestTurn: makeLatestTurn(),
        lastVisitedAt: "2026-03-09T10:04:00.000Z",
        session: null,
      }),
    ).toBe(true);
  });

  it("never marks agent-created chats unread but keeps their attention states", () => {
    const base = {
      hasActionableProposedPlan: false,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      interactionMode: "default" as const,
      session: null,
    };
    const agent = {
      classification: "agent" as const,
      source: "recorded" as const,
      updatedAt: "2026-03-09T09:00:00.000Z",
    };
    expect(hasUnseenCompletion({ ...base, latestTurn: makeLatestTurn(), origin: agent })).toBe(
      false,
    );
    expect(
      resolveThreadStatusPill({
        thread: {
          ...base,
          latestTurn: { ...makeLatestTurn(), state: "error" },
          origin: agent,
        },
      }),
    ).toBeNull();
    expect(
      resolveThreadStatusPill({
        thread: {
          ...base,
          hasPendingApprovals: true,
          latestTurn: makeLatestTurn(),
          origin: agent,
        },
      })?.label,
    ).toBe("Pending Approval");
    // A person relabelling the chat as human restores unread completions.
    expect(
      hasUnseenCompletion({
        ...base,
        latestTurn: makeLatestTurn(),
        origin: { ...agent, classification: "human", source: "user" },
      }),
    ).toBe(true);
  });
});

describe("createThreadJumpHintVisibilityController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("delays showing jump hints until the configured delay elapses", () => {
    const visibilityChanges: boolean[] = [];
    const controller = createThreadJumpHintVisibilityController({
      delayMs: THREAD_JUMP_HINT_SHOW_DELAY_MS,
      onVisibilityChange: (visible) => {
        visibilityChanges.push(visible);
      },
    });

    controller.sync(true);
    vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS - 1);

    expect(visibilityChanges).toEqual([]);

    vi.advanceTimersByTime(1);

    expect(visibilityChanges).toEqual([true]);
  });

  it("hides immediately when the modifiers are released", () => {
    const visibilityChanges: boolean[] = [];
    const controller = createThreadJumpHintVisibilityController({
      delayMs: THREAD_JUMP_HINT_SHOW_DELAY_MS,
      onVisibilityChange: (visible) => {
        visibilityChanges.push(visible);
      },
    });

    controller.sync(true);
    vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS);
    controller.sync(false);

    expect(visibilityChanges).toEqual([true, false]);
  });

  it("cancels a pending reveal when the modifier is released early", () => {
    const visibilityChanges: boolean[] = [];
    const controller = createThreadJumpHintVisibilityController({
      delayMs: THREAD_JUMP_HINT_SHOW_DELAY_MS,
      onVisibilityChange: (visible) => {
        visibilityChanges.push(visible);
      },
    });

    controller.sync(true);
    vi.advanceTimersByTime(Math.floor(THREAD_JUMP_HINT_SHOW_DELAY_MS / 2));
    controller.sync(false);
    vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS);

    expect(visibilityChanges).toEqual([]);
  });
});

describe("shouldClearThreadSelectionOnMouseDown", () => {
  it("preserves selection for thread items", () => {
    const child = {
      closest: (selector: string) =>
        selector.includes("[data-thread-item]") ? ({} as Element) : null,
    } as unknown as HTMLElement;

    expect(shouldClearThreadSelectionOnMouseDown(child)).toBe(false);
  });

  it("preserves selection for thread list toggle controls", () => {
    const selectionSafe = {
      closest: (selector: string) =>
        selector.includes("[data-thread-selection-safe]") ? ({} as Element) : null,
    } as unknown as HTMLElement;

    expect(shouldClearThreadSelectionOnMouseDown(selectionSafe)).toBe(false);
  });

  it("clears selection for unrelated sidebar clicks", () => {
    const unrelated = {
      closest: () => null,
    } as unknown as HTMLElement;

    expect(shouldClearThreadSelectionOnMouseDown(unrelated)).toBe(true);
  });

  it("preserves selection for non-HTML SVG elements and nested text nodes inside safe targets", () => {
    const svgIcon = {
      closest: (selector: string) =>
        selector.includes("[data-thread-item]") ? ({} as Element) : null,
    } as unknown as SVGElement;
    const textNode = {
      parentElement: {
        closest: (selector: string) =>
          selector.includes("[data-thread-selection-safe]") ? ({} as Element) : null,
      },
    } as unknown as Text;
    const outsideSvg = {
      closest: () => null,
    } as unknown as SVGElement;

    expect(shouldClearThreadSelectionOnMouseDown(svgIcon)).toBe(false);
    expect(shouldClearThreadSelectionOnMouseDown(textNode)).toBe(false);
    expect(shouldClearThreadSelectionOnMouseDown(outsideSvg)).toBe(true);
    expect(shouldClearThreadSelectionOnMouseDown(null)).toBe(true);
  });
});

describe("orderItemsByPreferredIds", () => {
  it("keeps preferred ids first, skips stale ids, and preserves the relative order of remaining items", () => {
    const ordered = orderItemsByPreferredIds({
      items: [
        { id: ProjectId.make("project-1"), name: "One" },
        { id: ProjectId.make("project-2"), name: "Two" },
        { id: ProjectId.make("project-3"), name: "Three" },
      ],
      preferredIds: [
        ProjectId.make("project-3"),
        ProjectId.make("project-missing"),
        ProjectId.make("project-1"),
      ],
      getId: (project) => project.id,
    });

    expect(ordered.map((project) => project.id)).toEqual([
      ProjectId.make("project-3"),
      ProjectId.make("project-1"),
      ProjectId.make("project-2"),
    ]);
  });

  it("does not duplicate items when preferred ids repeat", () => {
    const ordered = orderItemsByPreferredIds({
      items: [
        { id: ProjectId.make("project-1"), name: "One" },
        { id: ProjectId.make("project-2"), name: "Two" },
      ],
      preferredIds: [
        ProjectId.make("project-2"),
        ProjectId.make("project-1"),
        ProjectId.make("project-2"),
      ],
      getId: (project) => project.id,
    });

    expect(ordered.map((project) => project.id)).toEqual([
      ProjectId.make("project-2"),
      ProjectId.make("project-1"),
    ]);
  });

  it("honors projectOrder physical keys via getProjectOrderKey", async () => {
    // Regression guard for #1904 / the regression introduced by #2055:
    // `projectOrder` is populated with physical keys (envId + cwd-derived)
    // by the store and by drag-end handlers. Readers must identify projects
    // with the same key format, or manual sort silently snaps back.
    const { getProjectOrderKey } = await import("../logicalProject");
    const projects = [
      {
        environmentId: EnvironmentId.make("environment-local"),
        id: ProjectId.make("id-alpha"),
        cwd: "/work/alpha",
      },
      {
        environmentId: EnvironmentId.make("environment-local"),
        id: ProjectId.make("id-beta"),
        cwd: "/work/beta",
      },
      {
        environmentId: EnvironmentId.make("environment-local"),
        id: ProjectId.make("id-gamma"),
        cwd: "/work/gamma",
      },
    ];
    const ordered = orderItemsByPreferredIds({
      items: projects,
      preferredIds: [getProjectOrderKey(projects[2]!), getProjectOrderKey(projects[0]!)],
      getId: getProjectOrderKey,
    });

    expect(ordered.map((project) => project.cwd)).toEqual([
      "/work/gamma",
      "/work/alpha",
      "/work/beta",
    ]);
  });
});

describe("resolveAdjacentThreadId", () => {
  it("resolves adjacent thread ids in ordered sidebar traversal", () => {
    const threads = [
      ThreadId.make("thread-1"),
      ThreadId.make("thread-2"),
      ThreadId.make("thread-3"),
    ];

    expect(
      resolveAdjacentThreadId({
        threadIds: threads,
        currentThreadId: threads[1] ?? null,
        direction: "previous",
      }),
    ).toBe(threads[0]);
    expect(
      resolveAdjacentThreadId({
        threadIds: threads,
        currentThreadId: threads[1] ?? null,
        direction: "next",
      }),
    ).toBe(threads[2]);
    expect(
      resolveAdjacentThreadId({
        threadIds: threads,
        currentThreadId: null,
        direction: "next",
      }),
    ).toBe(threads[0]);
    expect(
      resolveAdjacentThreadId({
        threadIds: threads,
        currentThreadId: null,
        direction: "previous",
      }),
    ).toBe(threads[2]);
    expect(
      resolveAdjacentThreadId({
        threadIds: threads,
        currentThreadId: threads[0] ?? null,
        direction: "previous",
      }),
    ).toBeNull();
  });
});

describe("isContextMenuPointerDown", () => {
  it("treats secondary-button presses as context menu gestures on all platforms", () => {
    expect(
      isContextMenuPointerDown({
        button: 2,
        ctrlKey: false,
        isMac: false,
      }),
    ).toBe(true);
  });

  it("treats ctrl+primary-click as a context menu gesture on macOS", () => {
    expect(
      isContextMenuPointerDown({
        button: 0,
        ctrlKey: true,
        isMac: true,
      }),
    ).toBe(true);
  });

  it("does not treat ctrl+primary-click as a context menu gesture off macOS", () => {
    expect(
      isContextMenuPointerDown({
        button: 0,
        ctrlKey: true,
        isMac: false,
      }),
    ).toBe(false);
  });
});

describe("buildSidebarThreadContextMenuItems", () => {
  it("identifies the wider Trash action for a parent with groups", () => {
    const base = { debugEnabled: false, repairRunning: false };
    expect(buildSidebarThreadContextMenuItems(base)).toContainEqual({
      id: "delete",
      label: "Move to Trash",
      destructive: true,
    });
    expect(buildSidebarThreadContextMenuItems({ ...base, ownsGroups: true })).toContainEqual({
      id: "delete",
      label: "Move chat and groups to Trash",
      destructive: true,
    });
  });

  it("includes thread-wide provider repair on the thread context menu", () => {
    const items = buildSidebarThreadContextMenuItems({
      debugEnabled: true,
      repairRunning: false,
    });
    const repairItem = items.find((item) => item.id === "repair-thread");

    expect(repairItem).toMatchObject({
      label: "Attempt repair from provider history",
      disabled: false,
    });
    expect(items.map((item) => item.id)).toEqual([
      "copy-thread-id",
      "rename",
      "pin",
      "edit-metadata",
      "fork",
      "move",
      "secrets",
      "repair-thread",
      "delete",
    ]);
  });

  it("disables thread repair while another repair is running", () => {
    const repairItem = buildSidebarThreadContextMenuItems({
      debugEnabled: true,
      repairRunning: true,
    }).find((item) => item.id === "repair-thread");

    expect(repairItem?.disabled).toBe(true);
  });

  it("disables native duplication when the source is unsupported or unsettled", () => {
    const forkItem = buildSidebarThreadContextMenuItems({
      debugEnabled: false,
      repairRunning: false,
      forkDisabled: true,
    }).find((item) => item.id === "fork");

    expect(forkItem).toMatchObject({
      label: "Duplicate chat",
      disabled: true,
    });
  });

  it("keeps the established native-fork action identity behind the Duplicate chat label", () => {
    const items = buildSidebarThreadContextMenuItems({
      debugEnabled: false,
      repairRunning: false,
      forkDisabled: false,
    });
    expect(items.find((item) => item.id === "fork")).toMatchObject({
      label: "Duplicate chat",
      disabled: false,
    });
    expect(items.map((item) => item.id)).not.toContain("duplicate");
  });

  it("hides thread repair outside debug mode", () => {
    const items = buildSidebarThreadContextMenuItems({
      debugEnabled: false,
      repairRunning: false,
    });

    expect(items.some((item) => item.id === "repair-thread")).toBe(false);
    expect(items[0]?.label).toBe("Copy chat reference");
    expect(items.map((item) => item.id)).toEqual([
      "copy-thread-id",
      "rename",
      "pin",
      "edit-metadata",
      "fork",
      "move",
      "secrets",
      "delete",
    ]);
  });
});

describe("resolveThreadStatusPill", () => {
  const baseThread = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "plan" as const,
    latestTurn: null,
    lastVisitedAt: undefined,
    session: {
      provider: ProviderDriverKind.make("codex"),
      status: "running" as const,
      createdAt: "2026-03-09T10:00:00.000Z",
      updatedAt: "2026-03-09T10:00:00.000Z",
      orchestrationStatus: "running" as const,
    },
  };

  it("shows pending approval before all other statuses", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasPendingApprovals: true,
          hasPendingUserInput: true,
        },
      }),
    ).toMatchObject({ label: "Pending Approval", pulse: false });
  });

  it("shows awaiting input when plan mode is blocked on user answers", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasPendingUserInput: true,
        },
      }),
    ).toMatchObject({ label: "Awaiting Input", pulse: false });
  });

  it("falls back to working when the thread is actively running without blockers", () => {
    expect(
      resolveThreadStatusPill({
        thread: baseThread,
      }),
    ).toMatchObject({ label: "Working", pulse: true });
  });

  it("shows plan ready when a settled plan turn has a proposed plan ready for follow-up", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasActionableProposedPlan: true,
          latestTurn: makeLatestTurn(),
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "ready",
          },
        },
      }),
    ).toMatchObject({ label: "Plan Ready", pulse: false });
  });

  it("does not show plan ready after the proposed plan was implemented elsewhere", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          latestTurn: makeLatestTurn(),
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "ready",
          },
        },
      }),
    ).toMatchObject({ label: "Completed", pulse: false });
  });

  it("shows failed instead of completed when the unseen turn ended in error", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestTurn: { ...makeLatestTurn(), state: "error" },
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "ready",
          },
        },
      }),
    ).toMatchObject({ label: "Failed", pulse: false });
  });

  it("shows completed when there is an unseen completion and no active blocker", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestTurn: makeLatestTurn(),
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "ready",
          },
        },
      }),
    ).toMatchObject({ label: "Completed", pulse: false });
  });

  it.each([
    { reason: "restart failure", lastError: "The provider process ended during an active turn." },
    { reason: "other interruption failure", lastError: "Synthetic provider failure" },
  ])("shows failed for an unseen interrupted turn with a $reason", ({ lastError }) => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestTurn: { ...makeLatestTurn(), state: "interrupted" },
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "interrupted",
            lastError,
          },
        },
      }),
    ).toMatchObject({ label: "Failed", pulse: false });
  });

  it.each([undefined, ""])(
    "keeps an ordinary interrupted turn without an error (%s) from showing failed",
    (lastError) => {
      expect(
        resolveThreadStatusPill({
          thread: {
            ...baseThread,
            interactionMode: "default",
            latestTurn: { ...makeLatestTurn(), state: "interrupted" },
            session: {
              ...baseThread.session,
              status: "ready",
              orchestrationStatus: "interrupted",
              ...(lastError !== undefined ? { lastError } : {}),
            },
          },
        }),
      ).toMatchObject({ label: "Completed", pulse: false });
    },
  );

  it("clears an interrupted failure indicator once the chat is viewed", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestTurn: { ...makeLatestTurn(), state: "interrupted" },
          lastVisitedAt: "2026-03-09T10:05:00.000Z",
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "interrupted",
            lastError: "The provider process ended during an active turn.",
          },
        },
      }),
    ).toBeNull();
  });

  it("does not attach a session error to a successfully completed turn", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestTurn: makeLatestTurn(),
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "ready",
            lastError: "An unrelated session error",
          },
        },
      }),
    ).toMatchObject({ label: "Completed", dotClass: "bg-status-done", pulse: false });
  });

  const settledThread = {
    ...baseThread,
    interactionMode: "default" as const,
    latestTurn: makeLatestTurn(),
    session: {
      ...baseThread.session,
      status: "ready" as const,
      orchestrationStatus: "ready" as const,
    },
  };

  it("shows a scheduled clock instead of an unseen completion", () => {
    expect(
      resolveThreadStatusPill({
        thread: { ...settledThread, scheduledFollowUpAt: "2026-03-10T09:00:00.000Z" },
      }),
    ).toMatchObject({ label: "Scheduled", clock: true, pulse: false });
  });

  it("shows a scheduled clock for a viewed, otherwise idle chat", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...settledThread,
          lastVisitedAt: "2026-03-09T10:05:00.000Z",
          scheduledFollowUpAt: "2026-03-10T09:00:00.000Z",
        },
      }),
    ).toMatchObject({ label: "Scheduled" });
  });

  it("keeps working and unseen failure ahead of a schedule", () => {
    expect(
      resolveThreadStatusPill({
        thread: { ...baseThread, scheduledFollowUpAt: "2026-03-10T09:00:00.000Z" },
      }),
    ).toMatchObject({ label: "Working" });
    expect(
      resolveThreadStatusPill({
        thread: {
          ...settledThread,
          latestTurn: { ...makeLatestTurn(), state: "error" },
          scheduledFollowUpAt: "2026-03-10T09:00:00.000Z",
        },
      }),
    ).toMatchObject({ label: "Failed" });
  });
});

describe("resolveProjectStatusIndicator", () => {
  it("returns null when no threads have a notable status", () => {
    expect(resolveProjectStatusIndicator([null, null])).toBeNull();
  });

  it("surfaces the highest-priority actionable state across project threads", () => {
    expect(
      resolveProjectStatusIndicator([
        {
          label: "Completed",
          colorClass: "text-emerald-600",
          dotClass: "bg-emerald-500",
          pulse: false,
        },
        {
          label: "Pending Approval",
          colorClass: "text-amber-600",
          dotClass: "bg-amber-500",
          pulse: false,
        },
        {
          label: "Working",
          colorClass: "text-sky-600",
          dotClass: "bg-sky-500",
          pulse: true,
        },
      ]),
    ).toMatchObject({ label: "Pending Approval" });
  });

  it("prefers plan-ready over completed when no stronger action is needed", () => {
    expect(
      resolveProjectStatusIndicator([
        {
          label: "Completed",
          colorClass: "text-emerald-600",
          dotClass: "bg-emerald-500",
          pulse: false,
        },
        {
          label: "Plan Ready",
          colorClass: "text-violet-600",
          dotClass: "bg-violet-500",
          pulse: false,
        },
      ]),
    ).toMatchObject({ label: "Plan Ready" });
  });
});

function pill(label: ThreadStatusPill["label"]): ThreadStatusPill {
  return {
    label,
    colorClass: `text-${label}`,
    dotClass: `bg-${label}`,
    pulse: label === "Working" || label === "Connecting",
  };
}

describe("summarizeHiddenThreadStatuses", () => {
  it("returns null when hidden chats have no notable status", () => {
    expect(summarizeHiddenThreadStatuses([])).toBeNull();
    expect(summarizeHiddenThreadStatuses([null, null])).toBeNull();
  });

  it("summarizes only the highest-priority status and counts its members", () => {
    expect(
      summarizeHiddenThreadStatuses([
        pill("Completed"),
        pill("Pending Approval"),
        null,
        pill("Completed"),
      ]),
    ).toEqual({ status: pill("Pending Approval"), count: 1, text: "1 needs approval" });
    expect(summarizeHiddenThreadStatuses([pill("Completed"), pill("Completed")])).toEqual({
      status: pill("Completed"),
      count: 2,
      text: "2 unread",
    });
  });

  it("groups equal-priority working and connecting chats under the working pill", () => {
    expect(summarizeHiddenThreadStatuses([pill("Connecting"), pill("Working")])).toEqual({
      status: pill("Working"),
      count: 2,
      text: "2 working",
    });
    expect(summarizeHiddenThreadStatuses([pill("Connecting")])?.text).toBe("1 connecting");
  });
});

function makeProject(overrides: Partial<Project> = {}): Project {
  const { defaultModelSelection, ...rest } = overrides;
  return {
    id: ProjectId.make("project-1"),
    environmentId: localEnvironmentId,
    name: "Project",
    cwd: "/tmp/project",
    defaultModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      ...defaultModelSelection,
    },
    createdAt: "2026-03-09T10:00:00.000Z",
    updatedAt: "2026-03-09T10:00:00.000Z",
    scripts: [],
    ...rest,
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
      model: "gpt-5.4",
      ...overrides?.modelSelection,
    },
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    session: null,
    messages: [],
    proposedPlans: [],
    error: null,
    createdAt: "2026-03-09T10:00:00.000Z",
    archivedAt: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
    latestTurn: null,
    branch: null,
    worktreePath: null,
    turnDiffSummaries: [],
    activities: [],
    ...overrides,
  };
}

describe("getFallbackThreadIdAfterDelete", () => {
  it("returns the top remaining thread in the deleted thread's project sidebar order", () => {
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads: [
        makeThread({
          id: ThreadId.make("thread-oldest"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:00:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-active"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:05:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-newest"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:10:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-other-project"),
          projectId: ProjectId.make("project-2"),
          createdAt: "2026-03-09T10:20:00.000Z",
          messages: [],
        }),
      ],
      deletedThreadId: ThreadId.make("thread-active"),
      sortOrder: "created_at",
    });

    expect(fallbackThreadId).toBe(ThreadId.make("thread-newest"));
  });

  it("skips other threads being deleted in the same action", () => {
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads: [
        makeThread({
          id: ThreadId.make("thread-active"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:05:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-newest"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:10:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-next"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:07:00.000Z",
          messages: [],
        }),
      ],
      deletedThreadId: ThreadId.make("thread-active"),
      deletedThreadIds: new Set([ThreadId.make("thread-active"), ThreadId.make("thread-newest")]),
      sortOrder: "created_at",
    });

    expect(fallbackThreadId).toBe(ThreadId.make("thread-next"));
  });
});

describe("isProjectDeleteRequiresForceError", () => {
  it("detects the non-empty project delete invariant", () => {
    expect(
      isProjectDeleteRequiresForceError(
        new Error(
          "Orchestration command invariant failed (project.delete): Project 'project-1' is not empty and cannot be deleted without force=true.",
        ),
      ),
    ).toBe(true);
    expect(
      isProjectDeleteRequiresForceError({
        commandType: "project.delete",
        detail: "Project 'project-1' is not empty and cannot be deleted without force=true.",
      }),
    ).toBe(true);
  });

  it("ignores unrelated command failures", () => {
    expect(
      isProjectDeleteRequiresForceError(
        new Error(
          "Orchestration command invariant failed (thread.delete): Thread 'thread-1' cannot be deleted.",
        ),
      ),
    ).toBe(false);
    expect(isProjectDeleteRequiresForceError("Project API unavailable.")).toBe(false);
  });
});
describe("sortProjectsForSidebar", () => {
  it("never attributes standalone chat activity to a real project", () => {
    const projects = [
      makeProject({ id: ProjectId.make("one"), name: "One", updatedAt: "2026-10-01T00:00:00Z" }),
      makeProject({ id: ProjectId.make("two"), name: "Two", updatedAt: "2026-10-02T00:00:00Z" }),
    ];
    const standalone = makeThread({ projectId: null, updatedAt: "2026-10-03T00:00:00Z" });
    expect(
      sortProjectsForSidebar(projects, [standalone], "updated_at").map((project) => project.id),
    ).toEqual(["two", "one"]);
  });
  it("sorts projects by the most recent user message across their threads", () => {
    const projects = [
      makeProject({ id: ProjectId.make("project-1"), name: "Older project" }),
      makeProject({ id: ProjectId.make("project-2"), name: "Newer project" }),
    ];
    const threads = [
      makeThread({
        projectId: ProjectId.make("project-1"),
        updatedAt: "2026-03-09T10:20:00.000Z",
        messages: [
          {
            id: "message-1" as never,
            role: "user",
            text: "older project user message",
            createdAt: "2026-03-09T10:01:00.000Z",
            streaming: false,
            completedAt: "2026-03-09T10:01:00.000Z",
          },
        ],
      }),
      makeThread({
        id: ThreadId.make("thread-2"),
        projectId: ProjectId.make("project-2"),
        updatedAt: "2026-03-09T10:05:00.000Z",
        messages: [
          {
            id: "message-2" as never,
            role: "user",
            text: "newer project user message",
            createdAt: "2026-03-09T10:05:00.000Z",
            streaming: false,
            completedAt: "2026-03-09T10:05:00.000Z",
          },
        ],
      }),
    ];

    const sorted = sortProjectsForSidebar(projects, threads, "updated_at");

    expect(sorted.map((project) => project.id)).toEqual([
      ProjectId.make("project-2"),
      ProjectId.make("project-1"),
    ]);
  });

  it("falls back to project timestamps when a project has no threads", () => {
    const sorted = sortProjectsForSidebar(
      [
        makeProject({
          id: ProjectId.make("project-1"),
          name: "Older project",
          updatedAt: "2026-03-09T10:01:00.000Z",
        }),
        makeProject({
          id: ProjectId.make("project-2"),
          name: "Newer project",
          updatedAt: "2026-03-09T10:05:00.000Z",
        }),
      ],
      [],
      "updated_at",
    );

    expect(sorted.map((project) => project.id)).toEqual([
      ProjectId.make("project-2"),
      ProjectId.make("project-1"),
    ]);
  });

  it("falls back to name and id ordering when projects have no sortable timestamps", () => {
    const sorted = sortProjectsForSidebar(
      [
        makeProject({
          id: ProjectId.make("project-2"),
          name: "Beta",
          createdAt: undefined,
          updatedAt: undefined,
        }),
        makeProject({
          id: ProjectId.make("project-1"),
          name: "Alpha",
          createdAt: undefined,
          updatedAt: undefined,
        }),
      ],
      [],
      "updated_at",
    );

    expect(sorted.map((project) => project.id)).toEqual([
      ProjectId.make("project-1"),
      ProjectId.make("project-2"),
    ]);
  });

  it("preserves manual project ordering", () => {
    const projects = [
      makeProject({ id: ProjectId.make("project-2"), name: "Second" }),
      makeProject({ id: ProjectId.make("project-1"), name: "First" }),
    ];

    const sorted = sortProjectsForSidebar(projects, [], "manual");

    expect(sorted.map((project) => project.id)).toEqual([
      ProjectId.make("project-2"),
      ProjectId.make("project-1"),
    ]);
  });

  it("lets an active thread timestamp outrank the project fallback timestamp", () => {
    const sorted = sortProjectsForSidebar(
      [
        makeProject({
          id: ProjectId.make("project-1"),
          name: "Visible project",
          updatedAt: "2026-03-09T10:01:00.000Z",
        }),
        makeProject({
          id: ProjectId.make("project-2"),
          name: "Newer project fallback",
          updatedAt: "2026-03-09T10:00:00.000Z",
        }),
      ],
      [
        makeThread({
          id: ThreadId.make("thread-visible"),
          projectId: ProjectId.make("project-1"),
          updatedAt: "2026-03-09T10:02:00.000Z",
          archivedAt: null,
        }),
      ],
      "updated_at",
    );

    expect(sorted.map((project) => project.id)).toEqual([
      ProjectId.make("project-1"),
      ProjectId.make("project-2"),
    ]);
  });

  it("returns the project timestamp when no threads are present", () => {
    const timestamp = getProjectSortTimestamp(
      makeProject({ updatedAt: "2026-03-09T10:10:00.000Z" }),
      [],
      "updated_at",
    );

    expect(timestamp).toBe(Date.parse("2026-03-09T10:10:00.000Z"));
  });
});

function makeSidebarSummary(
  id: string,
  overrides: Partial<SidebarThreadSummary> = {},
): SidebarThreadSummary {
  return {
    id: ThreadId.make(id),
    environmentId: localEnvironmentId,
    projectId: null,
    title: id,
    interactionMode: "default",
    session: null,
    createdAt: "2026-11-10T00:00:00.000Z",
    updatedAt: "2026-11-10T00:00:00.000Z",
    archivedAt: null,
    latestTurn: null,
    branch: null,
    worktreePath: null,
    latestUserMessageAt: "2026-11-10T00:00:00.000Z",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  };
}

function threadKeyOf(thread: Pick<SidebarThreadSummary, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

describe("project chat history", () => {
  const now = Date.parse("2026-12-10T00:00:00Z");
  const at = (age: number) => new Date(now - age).toISOString();
  const recent = Array.from({ length: 20 }, (_, i) =>
    makeSidebarSummary("recent-" + i, { latestUserMessageAt: at((i + 1) * 3600000) }),
  );
  const session = {
    provider: ProviderDriverKind.make("codex"),
    status: "running" as const,
    orchestrationStatus: "running" as const,
    createdAt: at(10 * DAY_MS),
    updatedAt: at(9 * DAY_MS),
  };
  function project(
    threads: SidebarThreadSummary[],
    navigation: Partial<Parameters<typeof buildProjectChatLists>[0]["navigation"]> = {},
    time = now,
  ) {
    const result = buildProjectChatLists({
      threadsByProjectKey: new Map([["project", threads]]),
      environmentId: localEnvironmentId,
      groupIndex: buildSidebarThreadGroupIndex(threads),
      previewCount: 2,
      sortOrder: "created_at",
      now: time,
      navigation: {
        pins: new Set(),
        opened: {},
        visits: {},
        scheduled: {},
        drafts: new Set(),
        activeKey: null,
        ...navigation,
      },
    });
    return { ...result.lists.get("project")!, nextExpiry: result.nextExpiry };
  }
  it("keeps the newest 20 plus every chat used in the last 48 hours, inclusive", () => {
    const boundary = makeSidebarSummary("boundary", { latestUserMessageAt: at(2 * DAY_MS) });
    const lastOpen = makeSidebarSummary("opened");
    const freshTurn = makeSidebarSummary("completed", {
      latestTurn: makeLatestTurn({ completedAt: at(DAY_MS) }),
      lastReadAt: at(DAY_MS),
    });
    const metadata = makeSidebarSummary("metadata", { updatedAt: at(0) });
    const rows = [...recent, boundary, lastOpen, freshTurn, metadata];
    const navigation = { opened: { [threadKeyOf(lastOpen)]: at(DAY_MS) } };
    const before = project(rows, navigation);
    expect(before.recent).toHaveLength(23);
    expect(before.older.map((row) => row.thread)).toEqual([metadata]);
    expect(before.nextExpiry).toBe(now + 1);
    const after = project(rows, navigation, now + 1);
    expect(after.older.map((row) => row.thread)).toEqual([boundary, metadata]);
    expect(project(rows, navigation, now + 60 * DAY_MS).recent).toHaveLength(20);
  });
  it("keeps old pins and live work visible without displacing the newest twenty", () => {
    const pinned = makeSidebarSummary("pinned");
    const running = makeSidebarSummary("running", { session });
    const starting = makeSidebarSummary("starting", {
      session: { ...session, status: "connecting", orchestrationStatus: "starting" },
    });
    const pending = makeSidebarSummary("turn", {
      latestTurn: { ...makeLatestTurn(), state: "running", completedAt: null },
    });
    const other = makeSidebarSummary("other");
    const result = project([...recent, pinned, running, starting, pending, other], {
      pins: new Set([threadKeyOf(pinned)]),
    });
    expect(result.recent).toHaveLength(24);
    expect(result.preview[0]).toBe(pinned);
    expect(result.preview).toEqual(expect.arrayContaining([running, starting, pending]));
    expect(result.older.map((row) => row.thread)).toEqual([other]);
  });
  it("keeps current background work out of history and ignores a retired runtime", () => {
    const runtimeId = SubagentRuntimeId.make("10000000-0000-4000-8000-000000000001");
    const ready = {
      ...session,
      status: "ready" as const,
      orchestrationStatus: "ready" as const,
      subagentRuntimeId: runtimeId,
    };
    const liveWork = { runtimeId, taskCount: 1, agentCount: 0 };
    const worker = makeSidebarSummary("background", { session: ready, liveWork });
    const stale = makeSidebarSummary("stale", {
      session: {
        ...ready,
        subagentRuntimeId: SubagentRuntimeId.make("10000000-0000-4000-8000-000000000002"),
      },
      liveWork,
    });
    const unknown = makeSidebarSummary("unknown", {
      session: ready,
      liveWork: { ...liveWork, taskCount: 0, unconfirmedAgentIds: ["unconfirmed"] },
    });
    const result = project([...recent, worker, stale, unknown]);
    expect(result.preview).toEqual(expect.arrayContaining([worker, unknown]));
    expect(result.older.map((row) => row.thread)).toEqual([stale]);
  });
  it("protects active, unread, waiting, drafted and scheduled chats and nested work", () => {
    const draft = makeSidebarSummary("draft");
    const active = makeSidebarSummary("active");
    const scheduled = makeSidebarSummary("scheduled");
    const groupId = ThreadGroupId.make("nested");
    const owner = makeSidebarSummary("owner", {
      ownedGroups: [{ id: groupId, title: "workers", createdAt: at(10 * DAY_MS) }],
    });
    const child = makeSidebarSummary("child", { groupId, session });
    const unread = makeSidebarSummary("unread", { latestTurn: makeLatestTurn() });
    const waiting = makeSidebarSummary("waiting", { hasPendingUserInput: true });
    const idle = makeSidebarSummary("finished", {
      latestTurn: makeLatestTurn(),
      lastReadAt: at(12 * DAY_MS),
    });
    const result = project(
      [...recent, owner, child, active, unread, draft, scheduled, waiting, idle],
      {
        drafts: new Set([threadKeyOf(draft)]),
        activeKey: threadKeyOf(active),
        scheduled: { [localEnvironmentId]: { [scheduled.id]: at(-DAY_MS) } },
      },
    );
    expect(result.older.map((row) => row.thread)).toEqual([idle]);
    expect(result.recent).toHaveLength(26);
    expect(result.recent).toContain(owner);
    expect(result.recent).not.toContain(child);
    const row = result.older[0]!;
    expect(canCleanUpChat(row, now - 7 * DAY_MS)).toBe(true);
    expect(canCleanUpChat({ ...row, thread: { ...idle, groupId } }, now)).toBe(false);
    expect(
      canCleanUpChat({ ...row, thread: { ...idle, ownedGroups: owner.ownedGroups } }, now),
    ).toBe(false);
  });
});

describe("computeVisibleSidebarThreadKeys", () => {
  const remoteEnvironmentId = EnvironmentId.make("environment-remote");
  const projectA = { projectKey: "logical-a" };
  const projectB = { projectKey: "logical-b" };
  const hiddenProject = { projectKey: "logical-hidden" };

  it("excludes nested group children from shortcut numbering and preview slicing across standalone and projects", () => {
    const sParent = makeSidebarSummary("s-parent", {
      latestUserMessageAt: "2026-11-10T05:00:00.000Z",
      ownedGroups: [
        {
          id: ThreadGroupId.make("g-standalone"),
          title: "Standalone workers",
          createdAt: "2026-11-10T00:00:00.000Z",
        },
      ],
    });
    const sChild = makeSidebarSummary("s-child", {
      latestUserMessageAt: "2026-11-10T04:30:00.000Z",
      groupId: ThreadGroupId.make("g-standalone"),
    });
    const sSecond = makeSidebarSummary("s-second", {
      latestUserMessageAt: "2026-11-10T04:00:00.000Z",
    });
    const sThird = makeSidebarSummary("s-third", {
      latestUserMessageAt: "2026-11-10T03:00:00.000Z",
    });

    const pParent = makeSidebarSummary("p-parent", {
      projectId: ProjectId.make("proj-a"),
      latestUserMessageAt: "2026-11-10T05:00:00.000Z",
      ownedGroups: [
        {
          id: ThreadGroupId.make("g-project"),
          title: "Project workers",
          createdAt: "2026-11-10T00:00:00.000Z",
        },
      ],
    });
    const pChild = makeSidebarSummary("p-child", {
      projectId: ProjectId.make("proj-a"),
      latestUserMessageAt: "2026-11-10T04:30:00.000Z",
      groupId: ThreadGroupId.make("g-project"),
    });
    const pSecond = makeSidebarSummary("p-second", {
      projectId: ProjectId.make("proj-a"),
      latestUserMessageAt: "2026-11-10T04:00:00.000Z",
    });
    const pArchived = makeSidebarSummary("p-archived", {
      projectId: ProjectId.make("proj-a"),
      latestUserMessageAt: "2026-11-10T06:00:00.000Z",
      archivedAt: "2026-11-10T07:00:00.000Z",
    });
    const pForeignEnv = makeSidebarSummary("p-foreign", {
      environmentId: remoteEnvironmentId,
      projectId: ProjectId.make("proj-a"),
      latestUserMessageAt: "2026-11-10T06:30:00.000Z",
    });
    const hiddenThread = makeSidebarSummary("hidden-1", {
      projectId: ProjectId.make("proj-hidden"),
      latestUserMessageAt: "2026-11-10T05:00:00.000Z",
    });

    const allThreads = [
      sParent,
      sChild,
      sSecond,
      sThird,
      pParent,
      pChild,
      pSecond,
      pArchived,
      pForeignEnv,
      hiddenThread,
    ];
    const threadGroupIndex = buildSidebarThreadGroupIndex(allThreads);
    const standaloneCatalog = buildStandaloneCatalog({
      threads: allThreads,
      sortOrder: "updated_at",
    });
    const threadsByProjectKey = new Map<string, readonly SidebarThreadSummary[]>([
      [projectA.projectKey, [pParent, pChild, pSecond, pArchived, pForeignEnv]],
      [hiddenProject.projectKey, [hiddenThread]],
    ]);

    const visibleKeys = computeVisibleSidebarThreadKeys({
      workspaceEnvironmentId: localEnvironmentId,
      standaloneChatsExpanded: true,
      standaloneCatalog,
      standaloneCatalogExpanded: false,
      routeThreadKey: null,
      sidebarThreadPreviewCount: 2,
      projectsSectionExpanded: true,
      collapsedProjectsSectionProjects: [],
      shownProjects: [projectA],
      hiddenProjectsOpen: false,
      hiddenProjects: [hiddenProject],
      projectChatLists: testLists(threadsByProjectKey, threadGroupIndex, localEnvironmentId, 2),
      projectExpandedById: {},
      expandedThreadListsByProject: new Set(),
      threadGroupIndex,
    });

    // Top-level preview slicing keeps s-parent + s-second and p-parent + p-second;
    // nested children never consume shortcut slots or push top-level rows out.
    expect(visibleKeys).toEqual([
      threadKeyOf(sParent),
      threadKeyOf(sSecond),
      threadKeyOf(pParent),
      threadKeyOf(pSecond),
    ]);

    // Opening hidden projects appends their visible top-level rows after shown projects.
    const withHiddenOpen = computeVisibleSidebarThreadKeys({
      workspaceEnvironmentId: localEnvironmentId,
      standaloneChatsExpanded: true,
      standaloneCatalog,
      standaloneCatalogExpanded: false,
      routeThreadKey: null,
      sidebarThreadPreviewCount: 2,
      projectsSectionExpanded: true,
      collapsedProjectsSectionProjects: [],
      shownProjects: [projectA],
      hiddenProjectsOpen: true,
      hiddenProjects: [hiddenProject],
      projectChatLists: testLists(threadsByProjectKey, threadGroupIndex, localEnvironmentId, 2),
      projectExpandedById: {},
      expandedThreadListsByProject: new Set(),
      threadGroupIndex,
    });
    expect(withHiddenOpen).toEqual([
      threadKeyOf(sParent),
      threadKeyOf(sSecond),
      threadKeyOf(pParent),
      threadKeyOf(pSecond),
      threadKeyOf(hiddenThread),
    ]);
  });

  it("pins top-level group roots when Chats or a project is collapsed and a nested child is active", () => {
    const sParent = makeSidebarSummary("s-parent", {
      ownedGroups: [
        {
          id: ThreadGroupId.make("g-s"),
          title: "S group",
          createdAt: "2026-11-10T00:00:00.000Z",
        },
      ],
    });
    const sChild = makeSidebarSummary("s-child", { groupId: ThreadGroupId.make("g-s") });
    const pParent = makeSidebarSummary("p-parent", {
      projectId: ProjectId.make("proj-a"),
      ownedGroups: [
        {
          id: ThreadGroupId.make("g-p"),
          title: "P group",
          createdAt: "2026-11-10T00:00:00.000Z",
        },
      ],
    });
    const pChild = makeSidebarSummary("p-child", {
      projectId: null,
      groupId: ThreadGroupId.make("g-p"),
    });
    const pOther = makeSidebarSummary("p-other", {
      projectId: ProjectId.make("proj-b"),
    });

    const threads = [sParent, sChild, pParent, pChild, pOther];
    const threadGroupIndex = buildSidebarThreadGroupIndex(threads);
    const standaloneCatalog = buildStandaloneCatalog({ threads, sortOrder: "updated_at" });
    const threadsByProjectKey = new Map<string, readonly SidebarThreadSummary[]>([
      [projectA.projectKey, [pParent]],
      [projectB.projectKey, [pOther]],
    ]);

    // Collapsed Chats section pins s-parent when s-child is routed.
    expect(
      computeVisibleSidebarThreadKeys({
        workspaceEnvironmentId: localEnvironmentId,
        standaloneChatsExpanded: false,
        standaloneCatalog,
        standaloneCatalogExpanded: false,
        routeThreadKey: threadKeyOf(sChild),
        sidebarThreadPreviewCount: 5,
        projectsSectionExpanded: true,
        collapsedProjectsSectionProjects: [],
        shownProjects: [projectA, projectB],
        hiddenProjectsOpen: false,
        hiddenProjects: [],
        projectChatLists: testLists(threadsByProjectKey, threadGroupIndex, localEnvironmentId, 5),
        projectExpandedById: { [projectA.projectKey]: false, [projectB.projectKey]: false },
        expandedThreadListsByProject: new Set(),
        threadGroupIndex,
      }),
    ).toEqual([threadKeyOf(sParent)]);

    // Collapsed project A pins p-parent when its nested standalone child p-child is routed.
    const collapsedProjectKeys = computeVisibleSidebarThreadKeys({
      workspaceEnvironmentId: localEnvironmentId,
      standaloneChatsExpanded: true,
      standaloneCatalog,
      standaloneCatalogExpanded: false,
      routeThreadKey: threadKeyOf(pChild),
      sidebarThreadPreviewCount: 5,
      projectsSectionExpanded: true,
      collapsedProjectsSectionProjects: [],
      shownProjects: [projectA, projectB],
      hiddenProjectsOpen: false,
      hiddenProjects: [],
      projectChatLists: testLists(threadsByProjectKey, threadGroupIndex, localEnvironmentId, 5),
      projectExpandedById: { [projectA.projectKey]: false, [projectB.projectKey]: true },
      expandedThreadListsByProject: new Set(),
      threadGroupIndex,
    });
    expect(collapsedProjectKeys).toEqual([
      threadKeyOf(sParent),
      threadKeyOf(pParent),
      threadKeyOf(pOther),
    ]);

    // Adjacent traversal from a nested active child steps from its top-level root.
    const activeRootKey = sidebarRootThreadKey(threadGroupIndex, threadKeyOf(pChild));
    expect(
      resolveAdjacentThreadId({
        threadIds: collapsedProjectKeys,
        currentThreadId: activeRootKey,
        direction: "next",
      }),
    ).toBe(threadKeyOf(pOther));
    expect(
      resolveAdjacentThreadId({
        threadIds: collapsedProjectKeys,
        currentThreadId: activeRootKey,
        direction: "previous",
      }),
    ).toBe(threadKeyOf(sParent));
  });
});

describe("multi-project multi-select Trash resolution policy", () => {
  const remoteEnvironmentId = EnvironmentId.make("environment-remote");
  const projectA = { projectKey: "logical-a" };
  const projectB = { projectKey: "logical-b" };
  const projectCollapsed = { projectKey: "logical-collapsed" };
  const projectHidden = { projectKey: "logical-hidden" };

  function buildWorkspaceFixture() {
    const standaloneVisible = makeSidebarSummary("s-visible", {
      latestUserMessageAt: "2026-11-10T05:00:00.000Z",
    });
    const standaloneOverflow = makeSidebarSummary("s-overflow", {
      latestUserMessageAt: "2026-11-10T01:00:00.000Z",
    });
    const aParent = makeSidebarSummary("a-parent", {
      projectId: ProjectId.make("proj-a"),
      latestUserMessageAt: "2026-11-10T05:00:00.000Z",
      ownedGroups: [
        {
          id: ThreadGroupId.make("g-expanded"),
          title: "Expanded group",
          createdAt: "2026-11-10T00:01:00.000Z",
        },
        {
          id: ThreadGroupId.make("g-collapsed"),
          title: "Collapsed group",
          createdAt: "2026-11-10T00:02:00.000Z",
        },
      ],
    });
    const aExpandedChild = makeSidebarSummary("a-expanded-child", {
      projectId: ProjectId.make("proj-b"),
      groupId: ThreadGroupId.make("g-expanded"),
    });
    const aCollapsedChild = makeSidebarSummary("a-collapsed-child", {
      projectId: null,
      groupId: ThreadGroupId.make("g-collapsed"),
    });
    const bTopLevel = makeSidebarSummary("b-top", {
      projectId: ProjectId.make("proj-b"),
      latestUserMessageAt: "2026-11-10T04:00:00.000Z",
    });
    const bGroupedPeer = makeSidebarSummary("b-grouped-peer", {
      projectId: ProjectId.make("proj-b-peer"),
      latestUserMessageAt: "2026-11-10T03:00:00.000Z",
    });
    const collapsedProjectThread = makeSidebarSummary("collapsed-1", {
      projectId: ProjectId.make("proj-collapsed"),
    });
    const hiddenProjectThread = makeSidebarSummary("hidden-1", {
      projectId: ProjectId.make("proj-hidden"),
    });
    const archivedThread = makeSidebarSummary("archived-1", {
      projectId: ProjectId.make("proj-a"),
      archivedAt: "2026-11-10T06:00:00.000Z",
    });
    const remoteThread = makeSidebarSummary("remote-1", {
      environmentId: remoteEnvironmentId,
      projectId: ProjectId.make("proj-a"),
    });

    const allThreads = [
      standaloneVisible,
      standaloneOverflow,
      aParent,
      aExpandedChild,
      aCollapsedChild,
      bTopLevel,
      bGroupedPeer,
      collapsedProjectThread,
      hiddenProjectThread,
      archivedThread,
      remoteThread,
    ];
    const threadGroupIndex = buildSidebarThreadGroupIndex(allThreads);
    const expandedGroupKey = sidebarThreadGroupKey(
      localEnvironmentId,
      ThreadGroupId.make("g-expanded"),
    );

    const visibleThreadsByKey = collectVisibleSidebarThreads({
      workspaceEnvironmentId: localEnvironmentId,
      standaloneChatsExpanded: true,
      standaloneCatalog: buildStandaloneCatalog({ threads: allThreads, sortOrder: "updated_at" }),
      standaloneCatalogExpanded: false,
      routeThreadKey: null,
      sidebarThreadPreviewCount: 1,
      projectsSectionExpanded: true,
      collapsedProjectsSectionProjects: [],
      shownProjects: [projectA, projectB, projectCollapsed],
      hiddenProjectsOpen: false,
      hiddenProjects: [projectHidden],
      projectChatLists: testLists(
        new Map<string, readonly SidebarThreadSummary[]>([
          [projectA.projectKey, [aParent, archivedThread, remoteThread]],
          [projectB.projectKey, [bTopLevel, bGroupedPeer, aExpandedChild]],
          [projectCollapsed.projectKey, [collapsedProjectThread]],
          [projectHidden.projectKey, [hiddenProjectThread]],
        ]),
        threadGroupIndex,
        localEnvironmentId,
        1,
      ),
      projectExpandedById: {
        [projectA.projectKey]: true,
        [projectB.projectKey]: true,
        [projectCollapsed.projectKey]: false,
      },
      expandedThreadListsByProject: new Set([projectB.projectKey]),
      threadGroupIndex,
      expandedThreadGroupKeys: [expandedGroupKey],
    });

    return {
      standaloneVisible,
      standaloneOverflow,
      aParent,
      aExpandedChild,
      aCollapsedChild,
      bTopLevel,
      bGroupedPeer,
      collapsedProjectThread,
      hiddenProjectThread,
      archivedThread,
      remoteThread,
      visibleThreadsByKey,
    };
  }

  it("resolves visible multi-project, standalone, logical-grouped, and expanded-group selections without dropping foreign projects", () => {
    const f = buildWorkspaceFixture();
    const selected = [
      threadKeyOf(f.standaloneVisible),
      threadKeyOf(f.aParent),
      threadKeyOf(f.aExpandedChild),
      threadKeyOf(f.bTopLevel),
      threadKeyOf(f.bGroupedPeer),
    ];

    const resolution = resolveMultiSelectTrashTargets({
      selectedThreadKeys: selected,
      visibleThreadsByKey: f.visibleThreadsByKey,
      environmentId: localEnvironmentId,
    });

    expect(resolution.unresolvedKeys).toEqual([]);
    expect(resolution.targets).toEqual([
      {
        key: threadKeyOf(f.standaloneVisible),
        ref: scopeThreadRef(localEnvironmentId, f.standaloneVisible.id),
      },
      {
        key: threadKeyOf(f.aParent),
        ref: scopeThreadRef(localEnvironmentId, f.aParent.id),
      },
      {
        key: threadKeyOf(f.aExpandedChild),
        ref: scopeThreadRef(localEnvironmentId, f.aExpandedChild.id),
      },
      {
        key: threadKeyOf(f.bTopLevel),
        ref: scopeThreadRef(localEnvironmentId, f.bTopLevel.id),
      },
      {
        key: threadKeyOf(f.bGroupedPeer),
        ref: scopeThreadRef(localEnvironmentId, f.bGroupedPeer.id),
      },
    ]);
  });

  it("never admits hidden, collapsed, overflowed, archived, wrong-environment, or poisoned keys", () => {
    const f = buildWorkspaceFixture();
    const poisonedKey = scopedThreadKey(
      scopeThreadRef(localEnvironmentId, ThreadId.make("spoofed-id")),
    );
    const mapWithPoison = new Map(f.visibleThreadsByKey);
    mapWithPoison.set(poisonedKey, f.aParent);

    const resolution = resolveMultiSelectTrashTargets({
      selectedThreadKeys: [
        threadKeyOf(f.aParent),
        threadKeyOf(f.standaloneOverflow),
        threadKeyOf(f.aCollapsedChild),
        threadKeyOf(f.collapsedProjectThread),
        threadKeyOf(f.hiddenProjectThread),
        threadKeyOf(f.archivedThread),
        threadKeyOf(f.remoteThread),
        poisonedKey,
      ],
      visibleThreadsByKey: mapWithPoison,
      environmentId: localEnvironmentId,
    });

    expect(resolution.targets).toEqual([
      {
        key: threadKeyOf(f.aParent),
        ref: scopeThreadRef(localEnvironmentId, f.aParent.id),
      },
    ]);
    expect(resolution.unresolvedKeys).toEqual([
      threadKeyOf(f.standaloneOverflow),
      threadKeyOf(f.aCollapsedChild),
      threadKeyOf(f.collapsedProjectThread),
      threadKeyOf(f.hiddenProjectThread),
      threadKeyOf(f.archivedThread),
      threadKeyOf(f.remoteThread),
      poisonedKey,
    ]);

    // Null workspace environment fails closed.
    const nullEnvResolution = resolveMultiSelectTrashTargets({
      selectedThreadKeys: [threadKeyOf(f.aParent)],
      visibleThreadsByKey: f.visibleThreadsByKey,
      environmentId: null,
    });
    expect(nullEnvResolution.targets).toEqual([]);
    expect(nullEnvResolution.unresolvedKeys).toEqual([threadKeyOf(f.aParent)]);
  });

  it("rechecks selection, visibility, archive state, and environment after context-menu confirmation", () => {
    const f = buildWorkspaceFixture();
    const initial = resolveMultiSelectTrashTargets({
      selectedThreadKeys: [threadKeyOf(f.aParent), threadKeyOf(f.bTopLevel)],
      visibleThreadsByKey: f.visibleThreadsByKey,
      environmentId: localEnvironmentId,
    });

    // Newly selected chats added while menu was open are never trashed; deselected chats are excluded.
    const afterSelectionDrift = reconcileConfirmedMultiSelectTrashTargets({
      initialTargets: initial.targets,
      currentSelectedThreadKeys: new Set([
        threadKeyOf(f.aParent),
        threadKeyOf(f.standaloneVisible),
      ]),
      visibleThreadsByKey: f.visibleThreadsByKey,
      openedEnvironmentId: localEnvironmentId,
      currentEnvironmentId: localEnvironmentId,
    });
    expect(afterSelectionDrift.targets).toEqual([
      { key: threadKeyOf(f.aParent), ref: scopeThreadRef(localEnvironmentId, f.aParent.id) },
    ]);
    expect(afterSelectionDrift.deselectedKeys).toEqual([threadKeyOf(f.bTopLevel)]);
    expect(afterSelectionDrift.droppedKeys).toEqual([]);

    // Environment switch while the menu is open aborts the entire batch.
    const afterEnvSwitch = reconcileConfirmedMultiSelectTrashTargets({
      initialTargets: initial.targets,
      currentSelectedThreadKeys: new Set([threadKeyOf(f.aParent), threadKeyOf(f.bTopLevel)]),
      visibleThreadsByKey: f.visibleThreadsByKey,
      openedEnvironmentId: localEnvironmentId,
      currentEnvironmentId: remoteEnvironmentId,
    });
    expect(afterEnvSwitch.targets).toEqual([]);
    expect(afterEnvSwitch.droppedKeys).toEqual([threadKeyOf(f.aParent), threadKeyOf(f.bTopLevel)]);

    // A chat archived or hidden while the menu is open is excluded from both trash and selection clear.
    const afterVisibilityLoss = new Map(f.visibleThreadsByKey);
    afterVisibilityLoss.set(threadKeyOf(f.bTopLevel), {
      ...f.bTopLevel,
      archivedAt: "2026-11-10T09:00:00.000Z",
    });
    const reconciled = reconcileConfirmedMultiSelectTrashTargets({
      initialTargets: initial.targets,
      currentSelectedThreadKeys: new Set([threadKeyOf(f.aParent), threadKeyOf(f.bTopLevel)]),
      visibleThreadsByKey: afterVisibilityLoss,
      openedEnvironmentId: localEnvironmentId,
      currentEnvironmentId: localEnvironmentId,
    });
    expect(reconciled.targets).toEqual([
      { key: threadKeyOf(f.aParent), ref: scopeThreadRef(localEnvironmentId, f.aParent.id) },
    ]);
    expect(reconciled.droppedKeys).toEqual([threadKeyOf(f.bTopLevel)]);
  });
});
