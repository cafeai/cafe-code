import { EnvironmentId, ProjectId, ThreadId } from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearThreadUi,
  hydratePersistedProjectState,
  hydratePersistedUiState,
  markThreadVisited,
  PERSISTED_STATE_KEY,
  type PersistedUiState,
  persistState,
  removeThreadUiForNonPrimaryEnvironment,
  reorderProjects,
  setDefaultAdvertisedEndpointKey,
  setNavigationSidebarOpen,
  setProjectExpanded,
  setSessionRailDocked,
  setChatRightPanelWidth,
  setThreadPlanSidebarOpen,
  setComposerTabCollapsed,
  setStandaloneChatsExpanded,
  setProjectsSectionExpanded,
  setThreadGroupExpanded,
  setQuotaBucketCollapsed,
  MAX_EXPANDED_THREAD_GROUP_KEYS,
  MAX_COLLAPSED_QUOTA_BUCKET_IDS,
  syncProjects,
  syncThreads,
  type UiState,
} from "./uiStateStore";

function makeUiState(overrides: Partial<UiState> = {}): UiState {
  return {
    projectExpandedById: {},
    projectOrder: [],
    standaloneChatsExpanded: true,
    projectsSectionExpanded: true,
    expandedThreadGroupKeys: [],
    threadLastVisitedAtById: {},
    threadPlanSidebarOpenById: {},
    composerTabCollapsed: false,
    defaultAdvertisedEndpointKey: null,
    navigationSidebarOpen: true,
    sessionRailDocked: false,
    chatRightPanelWidth: null,
    contextWindowCollapsed: false,
    collapsedQuotaBucketIds: [],
    ...overrides,
  };
}

describe("uiStateStore pure functions", () => {
  it("stores expanded thread groups as a bounded newest-last list", () => {
    let state = makeUiState();
    state = setThreadGroupExpanded(state, "g1", true);
    state = setThreadGroupExpanded(state, "g2", true);
    state = setThreadGroupExpanded(state, "g1", true);
    expect(state.expandedThreadGroupKeys).toEqual(["g1", "g2"]);
    state = setThreadGroupExpanded(state, "g1", false);
    expect(state.expandedThreadGroupKeys).toEqual(["g2"]);
    for (let index = 0; index < MAX_EXPANDED_THREAD_GROUP_KEYS + 5; index += 1) {
      state = setThreadGroupExpanded(state, `bulk-${index}`, true);
    }
    expect(state.expandedThreadGroupKeys).toHaveLength(MAX_EXPANDED_THREAD_GROUP_KEYS);
    expect(state.expandedThreadGroupKeys.at(-1)).toBe(`bulk-${MAX_EXPANDED_THREAD_GROUP_KEYS + 4}`);
  });

  it("toggles, deduplicates, and bounds minimized quota bucket ids", () => {
    let state = makeUiState();
    state = setQuotaBucketCollapsed(state, " 3p-5h ", true);
    state = setQuotaBucketCollapsed(state, "gemini-5h", true);
    expect(setQuotaBucketCollapsed(state, "3p-5h", true)).toBe(state);
    expect(setQuotaBucketCollapsed(state, "   ", true)).toBe(state);
    expect(setQuotaBucketCollapsed(state, "x".repeat(257), true)).toBe(state);
    expect(state.collapsedQuotaBucketIds).toEqual(["3p-5h", "gemini-5h"]);

    state = setQuotaBucketCollapsed(state, "3p-5h", false);
    expect(setQuotaBucketCollapsed(state, "3p-5h", false)).toBe(state);
    expect(state.collapsedQuotaBucketIds).toEqual(["gemini-5h"]);

    for (let index = 0; index < MAX_COLLAPSED_QUOTA_BUCKET_IDS + 4; index += 1) {
      state = setQuotaBucketCollapsed(state, `bucket-${index}`, true);
    }
    expect(state.collapsedQuotaBucketIds).toHaveLength(MAX_COLLAPSED_QUOTA_BUCKET_IDS);
    expect(state.collapsedQuotaBucketIds.at(-1)).toBe(
      `bucket-${MAX_COLLAPSED_QUOTA_BUCKET_IDS + 3}`,
    );
  });

  it("migrates independent legacy tab choices into one shared preference", () => {
    for (const legacy of [
      { codeReviewCollapsed: true },
      { messageDeliveryCollapsed: true },
      { codeReviewCollapsed: false, messageDeliveryCollapsed: true },
      { codeReviewCollapsed: true, messageDeliveryCollapsed: false },
    ]) {
      expect(hydratePersistedUiState(legacy).composerTabCollapsed).toBe(true);
      expect(
        hydratePersistedUiState({ ...legacy, composerTabCollapsed: false }).composerTabCollapsed,
      ).toBe(false);
    }
    expect(
      hydratePersistedUiState({ codeReviewCollapsed: false, messageDeliveryCollapsed: false })
        .composerTabCollapsed,
    ).toBe(false);
    expect(
      hydratePersistedUiState({ messageDeliveryCollapsed: "true" } as unknown as PersistedUiState)
        .composerTabCollapsed,
    ).toBe(false);
  });
  it("keeps the shared editor-wide tab preference when chats or servers are removed", () => {
    const local = "environment-local:thread-1";
    const remote = "environment-remote:thread-1";
    const state = setComposerTabCollapsed(
      makeUiState({ threadPlanSidebarOpenById: { [local]: true, [remote]: false } }),
      true,
    );
    expect(state.composerTabCollapsed).toBe(true);
    expect(setComposerTabCollapsed(state, true)).toBe(state);
    expect(clearThreadUi(state, remote).composerTabCollapsed).toBe(true);
    expect(syncThreads(state, [{ key: local }]).composerTabCollapsed).toBe(true);
    expect(syncThreads(state, []).composerTabCollapsed).toBe(true);
    expect(
      removeThreadUiForNonPrimaryEnvironment(state, EnvironmentId.make("environment-local"))
        .composerTabCollapsed,
    ).toBe(true);
    const expanded = setComposerTabCollapsed(state, false);
    expect(expanded.composerTabCollapsed).toBe(false);
    expect(setComposerTabCollapsed(expanded, false)).toBe(expanded);
    expect(expanded.threadPlanSidebarOpenById).toEqual({ [local]: true, [remote]: false });
  });

  it("markThreadVisited stores the provided server timestamp", () => {
    const threadId = ThreadId.make("thread-1");
    const initialState = makeUiState();

    const next = markThreadVisited(initialState, threadId, "2026-02-25T12:30:00.700Z");

    expect(next.threadLastVisitedAtById[threadId]).toBe("2026-02-25T12:30:00.700Z");
  });

  it("markThreadVisited does not move visit state backwards under clock skew", () => {
    const threadId = ThreadId.make("thread-1");
    const initialState = makeUiState({
      threadLastVisitedAtById: {
        [threadId]: "2026-02-25T12:30:00.700Z",
      },
    });

    const next = markThreadVisited(initialState, threadId, "2026-02-25T12:30:00.000Z");

    expect(next).toBe(initialState);
  });

  it("reorderProjects moves a project to a target index", () => {
    const project1 = ProjectId.make("project-1");
    const project2 = ProjectId.make("project-2");
    const project3 = ProjectId.make("project-3");
    const initialState = makeUiState({
      projectOrder: [project1, project2, project3],
    });

    const next = reorderProjects(initialState, [project1], [project3]);

    expect(next.projectOrder).toEqual([project2, project3, project1]);
  });

  it("setDefaultAdvertisedEndpointKey stores endpoint preference by stable key", () => {
    const initialState = makeUiState();

    const next = setDefaultAdvertisedEndpointKey(initialState, "desktop-core:lan:http");

    expect(next.defaultAdvertisedEndpointKey).toBe("desktop-core:lan:http");
    expect(setDefaultAdvertisedEndpointKey(next, "desktop-core:lan:http")).toBe(next);
    expect(setDefaultAdvertisedEndpointKey(next, "")).toMatchObject({
      defaultAdvertisedEndpointKey: null,
    });
  });

  it("setNavigationSidebarOpen stores the global focus-mode sidebar preference", () => {
    const initialState = makeUiState();

    const collapsed = setNavigationSidebarOpen(initialState, false);
    const expanded = setNavigationSidebarOpen(collapsed, true);

    expect(collapsed.navigationSidebarOpen).toBe(false);
    expect(expanded.navigationSidebarOpen).toBe(true);
    expect(setNavigationSidebarOpen(expanded, true)).toBe(expanded);
  });

  it("setSessionRailDocked stores the global composer-vs-side placement", () => {
    const initialState = makeUiState();

    const docked = setSessionRailDocked(initialState, true);
    const undocked = setSessionRailDocked(docked, false);

    expect(docked.sessionRailDocked).toBe(true);
    expect(undocked.sessionRailDocked).toBe(false);
    expect(setSessionRailDocked(docked, true)).toBe(docked);
  });

  it("retains only bounded client-wide right-column width choices", () => {
    const initial = makeUiState();
    const resized = setChatRightPanelWidth(initial, 480);
    expect(resized.chatRightPanelWidth).toBe(480);
    expect(setChatRightPanelWidth(resized, 480)).toBe(resized);
    for (const invalid of [Number.NaN, Infinity, 0, -1, 641]) {
      expect(setChatRightPanelWidth(resized, invalid)).toBe(resized);
    }
    expect(setChatRightPanelWidth(resized, null).chatRightPanelWidth).toBeNull();
  });

  it("reorderProjects moves all member keys of a multi-member group together", () => {
    const keyALocal = "env-local:proj-a";
    const keyARemote = "env-remote:proj-a";
    const keyB = "env-local:proj-b";
    const keyC = "env-local:proj-c";
    const initialState = makeUiState({
      projectOrder: [keyALocal, keyARemote, keyB, keyC],
    });

    const next = reorderProjects(initialState, [keyALocal, keyARemote], [keyC]);

    expect(next.projectOrder).toEqual([keyB, keyC, keyALocal, keyARemote]);
  });

  it("reorderProjects handles member keys scattered across projectOrder", () => {
    const keyALocal = "env-local:proj-a";
    const keyB = "env-local:proj-b";
    const keyARemote = "env-remote:proj-a";
    const keyC = "env-local:proj-c";
    const initialState = makeUiState({
      projectOrder: [keyALocal, keyB, keyARemote, keyC],
    });

    const next = reorderProjects(initialState, [keyALocal, keyARemote], [keyC]);

    expect(next.projectOrder).toEqual([keyB, keyC, keyALocal, keyARemote]);
  });

  it("reorderProjects places group after target when dragged from before a non-last target", () => {
    const keyALocal = "env-local:proj-a";
    const keyARemote = "env-remote:proj-a";
    const keyB = "env-local:proj-b";
    const keyC = "env-local:proj-c";
    const keyD = "env-local:proj-d";
    const initialState = makeUiState({
      projectOrder: [keyALocal, keyARemote, keyB, keyC, keyD],
    });

    const next = reorderProjects(initialState, [keyALocal, keyARemote], [keyC]);

    expect(next.projectOrder).toEqual([keyB, keyC, keyALocal, keyARemote, keyD]);
  });

  it("reorderProjects places group before target when dragged from after", () => {
    const keyB = "env-local:proj-b";
    const keyC = "env-local:proj-c";
    const keyALocal = "env-local:proj-a";
    const keyARemote = "env-remote:proj-a";
    const initialState = makeUiState({
      projectOrder: [keyB, keyC, keyALocal, keyARemote],
    });

    const next = reorderProjects(initialState, [keyALocal, keyARemote], [keyB]);

    expect(next.projectOrder).toEqual([keyALocal, keyARemote, keyB, keyC]);
  });

  it("reorderProjects with multi-member target inserts after first target occurrence", () => {
    const keyALocal = "env-local:proj-a";
    const keyARemote = "env-remote:proj-a";
    const keyBLocal = "env-local:proj-b";
    const keyBRemote = "env-remote:proj-b";
    const initialState = makeUiState({
      projectOrder: [keyALocal, keyARemote, keyBLocal, keyBRemote],
    });

    const next = reorderProjects(initialState, [keyALocal, keyARemote], [keyBLocal, keyBRemote]);

    // Target members may become non-contiguous; this is fine because the
    // sidebar groups by logical key using first-occurrence positioning.
    expect(next.projectOrder).toEqual([keyBLocal, keyALocal, keyARemote, keyBRemote]);
  });

  it("reorderProjects is a no-op when dragged group equals target group", () => {
    const key1 = "env-local:proj-a";
    const key2 = "env-remote:proj-a";
    const initialState = makeUiState({
      projectOrder: [key1, key2, "env-local:proj-b"],
    });

    const next = reorderProjects(initialState, [key1, key2], [key1, key2]);

    expect(next).toBe(initialState);
  });

  it("reorderProjects is a no-op for missing branded and grouped drag keys", () => {
    const cases: ReadonlyArray<{
      projectOrder: ReadonlyArray<string>;
      draggedKeys: ReadonlyArray<string>;
      targetKeys: ReadonlyArray<string>;
    }> = [
      {
        projectOrder: [ProjectId.make("project-1"), ProjectId.make("project-2")],
        draggedKeys: [ProjectId.make("missing")],
        targetKeys: [ProjectId.make("project-2")],
      },
      {
        projectOrder: ["env-local:proj-a", "env-local:proj-b"],
        draggedKeys: ["env-local:missing"],
        targetKeys: ["env-local:proj-b"],
      },
    ];

    for (const { projectOrder, draggedKeys, targetKeys } of cases) {
      const initialState = makeUiState({ projectOrder: [...projectOrder] });
      expect(reorderProjects(initialState, draggedKeys, targetKeys)).toBe(initialState);
    }
  });

  it("syncProjects preserves current project order during snapshot recovery", () => {
    const project1 = ProjectId.make("project-1");
    const project2 = ProjectId.make("project-2");
    const project3 = ProjectId.make("project-3");
    const initialState = makeUiState({
      projectExpandedById: {
        [project1]: true,
        [project2]: false,
      },
      projectOrder: [project2, project1],
    });

    const next = syncProjects(initialState, [
      { key: project1, logicalKey: project1, cwd: "/tmp/project-1" },
      { key: project2, logicalKey: project2, cwd: "/tmp/project-2" },
      { key: project3, logicalKey: project3, cwd: "/tmp/project-3" },
    ]);

    expect(next.projectOrder).toEqual([project2, project1, project3]);
    expect(next.projectExpandedById[project2]).toBe(false);
  });

  it("syncProjects preserves manual order across project id churn at the same cwd", () => {
    // Under the current design, physical key and logical key are both
    // cwd-derived, so an internal project-id change doesn't alter the store
    // keys. This test locks in that stability: re-syncing the same cwds keeps
    // manual order and collapse state.
    const keyProject1 = "env-local:/tmp/project-1";
    const keyProject2 = "env-local:/tmp/project-2";
    const initialState = syncProjects(
      makeUiState({
        projectExpandedById: {
          [keyProject1]: true,
          [keyProject2]: false,
        },
        projectOrder: [keyProject2, keyProject1],
      }),
      [
        { key: keyProject1, logicalKey: keyProject1, cwd: "/tmp/project-1" },
        { key: keyProject2, logicalKey: keyProject2, cwd: "/tmp/project-2" },
      ],
    );

    const next = syncProjects(initialState, [
      { key: keyProject1, logicalKey: keyProject1, cwd: "/tmp/project-1" },
      { key: keyProject2, logicalKey: keyProject2, cwd: "/tmp/project-2" },
    ]);

    expect(next.projectOrder).toEqual([keyProject2, keyProject1]);
    expect(next.projectExpandedById[keyProject2]).toBe(false);
  });

  it("syncProjects returns a new state when only project cwd changes", () => {
    const project1 = ProjectId.make("project-1");
    const initialState = syncProjects(
      makeUiState({
        projectExpandedById: {
          [project1]: false,
        },
        projectOrder: [project1],
      }),
      [{ key: project1, logicalKey: project1, cwd: "/tmp/project-1" }],
    );

    const next = syncProjects(initialState, [
      { key: project1, logicalKey: project1, cwd: "/tmp/project-1-renamed" },
    ]);

    expect(next).not.toBe(initialState);
    expect(next.projectOrder).toEqual([project1]);
    expect(next.projectExpandedById[project1]).toBe(false);
  });

  it("syncProjects keys projectExpandedById by the logical key, not the physical key", () => {
    // In repository grouping mode, multiple physical projects (different
    // environments or different repo-relative paths) collapse into one
    // logical group. The group's expand state must be keyed by the logical
    // key so clicks on the grouped row toggle the shared state, and so the
    // state survives subsequent syncProjects calls (which rebuild the map
    // from incoming inputs).
    const physicalLocal = "env-local:/repo/project";
    const physicalRemote = "env-remote:/repo/project";
    const logicalKey = "repo-canonical-key";

    const initial = syncProjects(makeUiState(), [
      { key: physicalLocal, logicalKey, cwd: "/repo/project" },
      { key: physicalRemote, logicalKey, cwd: "/repo/project" },
    ]);

    expect(initial.projectExpandedById).toEqual({ [logicalKey]: true });

    const afterCollapse = { ...initial, projectExpandedById: { [logicalKey]: false } };
    const next = syncProjects(afterCollapse, [
      { key: physicalLocal, logicalKey, cwd: "/repo/project" },
      { key: physicalRemote, logicalKey, cwd: "/repo/project" },
    ]);

    expect(next.projectExpandedById[logicalKey]).toBe(false);
  });

  it("syncProjects preserves expand state when a project's logical key changes", () => {
    // Example: late-arriving repo metadata flips grouping identity from the
    // physical key to a canonical repository key. The row did not actually
    // change, so the user's collapse choice must carry over.
    const physicalKey = "env-local:/repo/project";
    const previousLogicalKey = physicalKey;
    const nextLogicalKey = "repo-canonical-key";

    const initial = syncProjects(makeUiState(), [
      { key: physicalKey, logicalKey: previousLogicalKey, cwd: "/repo/project" },
    ]);

    expect(initial.projectExpandedById[previousLogicalKey]).toBe(true);

    const afterCollapse = {
      ...initial,
      projectExpandedById: { [previousLogicalKey]: false },
    };
    const next = syncProjects(afterCollapse, [
      { key: physicalKey, logicalKey: nextLogicalKey, cwd: "/repo/project" },
    ]);

    expect(next.projectExpandedById[nextLogicalKey]).toBe(false);
  });

  it("syncThreads prunes missing thread UI state", () => {
    const thread1 = ThreadId.make("thread-1");
    const thread2 = ThreadId.make("thread-2");
    const initialState = makeUiState({
      threadLastVisitedAtById: {
        [thread1]: "2026-02-25T12:35:00.000Z",
        [thread2]: "2026-02-25T12:36:00.000Z",
      },
      threadPlanSidebarOpenById: {
        [thread1]: false,
        [thread2]: true,
      },
    });

    const next = syncThreads(initialState, [{ key: thread1 }]);

    expect(next.threadLastVisitedAtById).toEqual({
      [thread1]: "2026-02-25T12:35:00.000Z",
    });
    expect(next.threadPlanSidebarOpenById).toEqual({
      [thread1]: false,
    });
  });

  it("removeThreadUiForNonPrimaryEnvironment prunes stale scoped thread UI state", () => {
    const primaryEnvironmentId = EnvironmentId.make("environment-primary");
    const primaryThreadKey = "environment-primary:thread-1";
    const staleThreadKey = "environment-stale:thread-2";
    const legacyThreadKey = ThreadId.make("thread-legacy");
    const initialState = makeUiState({
      threadLastVisitedAtById: {
        [primaryThreadKey]: "2026-02-25T12:35:00.000Z",
        [staleThreadKey]: "2026-02-25T12:36:00.000Z",
        [legacyThreadKey]: "2026-02-25T12:37:00.000Z",
      },
      threadPlanSidebarOpenById: {
        [primaryThreadKey]: false,
        [staleThreadKey]: true,
        [legacyThreadKey]: true,
      },
    });

    const next = removeThreadUiForNonPrimaryEnvironment(initialState, primaryEnvironmentId);

    expect(next.threadLastVisitedAtById).toEqual({
      [primaryThreadKey]: "2026-02-25T12:35:00.000Z",
      [legacyThreadKey]: "2026-02-25T12:37:00.000Z",
    });
    expect(next.threadPlanSidebarOpenById).toEqual({
      [primaryThreadKey]: false,
      [legacyThreadKey]: true,
    });
  });

  it("syncThreads seeds visit state for unseen snapshot threads", () => {
    const thread1 = ThreadId.make("thread-1");
    const initialState = makeUiState();

    const next = syncThreads(initialState, [
      {
        key: thread1,
        seedVisitedAt: "2026-02-25T12:35:00.000Z",
      },
    ]);

    expect(next.threadLastVisitedAtById).toEqual({
      [thread1]: "2026-02-25T12:35:00.000Z",
    });
  });

  it("setProjectExpanded updates expansion without touching order", () => {
    const project1 = ProjectId.make("project-1");
    const initialState = makeUiState({
      projectExpandedById: {
        [project1]: true,
      },
      projectOrder: [project1],
    });

    const next = setProjectExpanded(initialState, project1, false);

    expect(next.projectExpandedById[project1]).toBe(false);
    expect(next.projectOrder).toEqual([project1]);
  });

  it("setThreadPlanSidebarOpen stores explicit per-thread sidebar preference", () => {
    const thread1 = ThreadId.make("thread-1");
    const initialState = makeUiState();

    const closed = setThreadPlanSidebarOpen(initialState, thread1, false);
    const opened = setThreadPlanSidebarOpen(closed, thread1, true);

    expect(closed.threadPlanSidebarOpenById).toEqual({ [thread1]: false });
    expect(opened.threadPlanSidebarOpenById).toEqual({ [thread1]: true });
    expect(setThreadPlanSidebarOpen(opened, thread1, true)).toBe(opened);
  });

  it("clearThreadUi removes visit and sidebar state for deleted threads", () => {
    const thread1 = ThreadId.make("thread-1");
    const initialState = makeUiState({
      threadLastVisitedAtById: {
        [thread1]: "2026-02-25T12:35:00.000Z",
      },
      threadPlanSidebarOpenById: {
        [thread1]: false,
      },
    });

    const next = clearThreadUi(initialState, thread1);

    expect(next.threadLastVisitedAtById).toEqual({});
    expect(next.threadPlanSidebarOpenById).toEqual({});
  });
});

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => {
      store.clear();
    },
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

describe("uiStateStore persistence round-trip", () => {
  let localStorageStub: Storage;

  beforeEach(() => {
    localStorageStub = createLocalStorageStub();
    vi.stubGlobal("window", { localStorage: localStorageStub });
    vi.stubGlobal("localStorage", localStorageStub);
    // Reset module-level persistence state so tests don't bleed into each other.
    hydratePersistedProjectState({ collapsedProjectCwds: [], expandedProjectCwds: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("restores the shared tab choice on reload and stops writing legacy preferences", () => {
    for (const collapsed of [true, false]) {
      persistState(setComposerTabCollapsed(makeUiState(), collapsed));
      const persisted = JSON.parse(
        localStorageStub.getItem(PERSISTED_STATE_KEY)!,
      ) as PersistedUiState;
      expect(hydratePersistedUiState(persisted).composerTabCollapsed).toBe(collapsed);
      expect(persisted).not.toHaveProperty("threadCodeReviewCollapsedById");
      expect(persisted).not.toHaveProperty("codeReviewCollapsed");
      expect(persisted).not.toHaveProperty("messageDeliveryCollapsed");
    }
    expect(hydratePersistedUiState({}).composerTabCollapsed).toBe(false);
    for (const invalid of [null, "true", 1, {}, []]) {
      expect(
        hydratePersistedUiState({ composerTabCollapsed: invalid } as PersistedUiState)
          .composerTabCollapsed,
      ).toBe(false);
    }
  });

  it("migrates a valid minimized thread without overriding a new global choice", () => {
    const key = "environment-local:thread-1";
    const legacy = { threadCodeReviewCollapsedById: { [key]: true } };
    expect(hydratePersistedUiState(legacy).composerTabCollapsed).toBe(true);
    expect(
      hydratePersistedUiState({ ...legacy, codeReviewCollapsed: false }).composerTabCollapsed,
    ).toBe(false);
    expect(
      hydratePersistedUiState({ ...legacy, codeReviewCollapsed: true }).composerTabCollapsed,
    ).toBe(true);
    expect(
      hydratePersistedUiState({
        threadCodeReviewCollapsedById: {
          "unscoped-thread": true,
          "environment-local:expanded": false,
          [`environment-local:${"x".repeat(512)}`]: true,
        },
      }).composerTabCollapsed,
    ).toBe(false);
    const tooManyInvalid = Object.fromEntries(
      Array.from({ length: 10_000 }, (_, index) => [`invalid-${index}`, true]),
    );
    expect(
      hydratePersistedUiState({
        threadCodeReviewCollapsedById: { ...tooManyInvalid, [key]: true },
      }).composerTabCollapsed,
    ).toBe(false);
  });

  it("preserves all-collapsed project state across restart", () => {
    // Regression: pre-fix, persistState only wrote `expandedProjectCwds`, so
    // an empty array on rehydrate was indistinguishable from a fresh install
    // and the syncProjects fallback re-expanded every row.
    const projectA = { key: "kA", logicalKey: "kA", cwd: "/projA" };
    const projectB = { key: "kB", logicalKey: "kB", cwd: "/projB" };

    let state = syncProjects(makeUiState(), [projectA, projectB]);
    state = setProjectExpanded(state, projectA.key, false);
    state = setProjectExpanded(state, projectB.key, false);
    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    hydratePersistedProjectState(persisted);
    const rehydrated = syncProjects(makeUiState(), [projectA, projectB]);

    expect(rehydrated.projectExpandedById).toEqual({
      [projectA.key]: false,
      [projectB.key]: false,
    });
  });

  it("respects mixed expand state on rehydrate and defaults new projects to expanded", () => {
    const projectA = { key: "kA", logicalKey: "kA", cwd: "/projA" };
    const projectB = { key: "kB", logicalKey: "kB", cwd: "/projB" };
    const projectC = { key: "kC", logicalKey: "kC", cwd: "/projC" };

    let state = syncProjects(makeUiState(), [projectA, projectB]);
    state = setProjectExpanded(state, projectB.key, false);
    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    hydratePersistedProjectState(persisted);
    const rehydrated = syncProjects(makeUiState(), [projectA, projectB, projectC]);

    expect(rehydrated.projectExpandedById).toEqual({
      [projectA.key]: true,
      [projectB.key]: false,
      [projectC.key]: true,
    });
  });

  it("preserves legacy not-in-expanded-list = collapsed for one upgrade session", () => {
    // Pre-fix shape only stored expandedProjectCwds. Absence of
    // collapsedProjectCwds opts the session into the legacy fallback so
    // upgrade users do not see previously collapsed rows pop open.
    hydratePersistedProjectState({
      expandedProjectCwds: ["/projA"],
    });

    const rehydrated = syncProjects(makeUiState(), [
      { key: "kA", logicalKey: "kA", cwd: "/projA" },
      { key: "kB", logicalKey: "kB", cwd: "/projB" },
    ]);

    expect(rehydrated.projectExpandedById).toEqual({
      kA: true,
      kB: false,
    });
  });

  it("preserves manual project order across restart", () => {
    const projectA = { key: "kOrderA", logicalKey: "kOrderA", cwd: "/order-projA" };
    const projectB = { key: "kOrderB", logicalKey: "kOrderB", cwd: "/order-projB" };
    const projectC = { key: "kOrderC", logicalKey: "kOrderC", cwd: "/order-projC" };

    let state = syncProjects(makeUiState(), [projectA, projectB, projectC]);
    state = reorderProjects(state, [projectC.key], [projectA.key]);
    expect(state.projectOrder).toEqual([projectC.key, projectA.key, projectB.key]);
    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(persisted.projectOrderCwds).toEqual([projectC.cwd, projectA.cwd, projectB.cwd]);

    hydratePersistedProjectState(persisted);
    // Fresh state (empty projectOrder) so syncProjects derives order from
    // persistedProjectOrderCwds rather than the in-memory projectOrder branch.
    const rehydrated = syncProjects(makeUiState(), [projectA, projectB, projectC]);

    expect(rehydrated.projectOrder).toEqual([projectC.key, projectA.key, projectB.key]);
  });

  it("persists the default advertised endpoint preference", () => {
    const state = setDefaultAdvertisedEndpointKey(makeUiState(), "desktop-core:lan:http");

    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(persisted.defaultAdvertisedEndpointKey).toBe("desktop-core:lan:http");
  });

  it("persists the global navigation sidebar visibility choice", () => {
    const state = setNavigationSidebarOpen(makeUiState(), false);

    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(persisted.navigationSidebarOpen).toBe(false);
  });

  it("persists the Chats section collapse and defaults it open", () => {
    const state = setStandaloneChatsExpanded(makeUiState(), false);
    expect(setStandaloneChatsExpanded(state, false)).toBe(state);

    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(persisted.standaloneChatsExpanded).toBe(false);
    expect(hydratePersistedUiState(persisted).standaloneChatsExpanded).toBe(false);
    expect(hydratePersistedUiState({}).standaloneChatsExpanded).toBe(true);
  });

  it("persists the Projects section collapse independently and defaults it open", () => {
    const state = setProjectsSectionExpanded(makeUiState(), false);
    expect(setProjectsSectionExpanded(state, false)).toBe(state);
    expect(state.standaloneChatsExpanded).toBe(true);

    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(persisted.projectsSectionExpanded).toBe(false);
    expect(hydratePersistedUiState(persisted).projectsSectionExpanded).toBe(false);
    expect(hydratePersistedUiState(persisted).standaloneChatsExpanded).toBe(true);
    expect(hydratePersistedUiState({}).projectsSectionExpanded).toBe(true);
  });

  it("persists the global session-rail placement", () => {
    const state = setSessionRailDocked(makeUiState(), true);

    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    const rehydrated = hydratePersistedUiState(persisted);

    expect(persisted.sessionRailDocked).toBe(true);
    expect(rehydrated.sessionRailDocked).toBe(true);
    expect(hydratePersistedUiState({}).sessionRailDocked).toBe(false);
  });

  it("persists minimized quota bucket ids and sanitizes malformed values on hydration", () => {
    const state = setQuotaBucketCollapsed(makeUiState(), "3p-5h", true);
    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(persisted.collapsedQuotaBucketIds).toEqual(["3p-5h"]);
    expect(hydratePersistedUiState(persisted).collapsedQuotaBucketIds).toEqual(["3p-5h"]);
    expect(hydratePersistedUiState({}).collapsedQuotaBucketIds).toEqual([]);

    const overCap = Array.from(
      { length: MAX_COLLAPSED_QUOTA_BUCKET_IDS + 5 },
      (_, index) => `cap-${index}`,
    );
    const hydrated = hydratePersistedUiState({
      collapsedQuotaBucketIds: [
        "",
        "   ",
        "x".repeat(257),
        123 as unknown as string,
        "  keep-trimmed  ",
        "keep-trimmed",
        ...overCap,
      ],
    });
    expect(hydrated.collapsedQuotaBucketIds).toHaveLength(MAX_COLLAPSED_QUOTA_BUCKET_IDS);
    expect(hydrated.collapsedQuotaBucketIds).not.toContain("");
    expect(hydrated.collapsedQuotaBucketIds).not.toContain("x".repeat(257));
    expect(hydrated.collapsedQuotaBucketIds.at(-1)).toBe(
      `cap-${MAX_COLLAPSED_QUOTA_BUCKET_IDS + 4}`,
    );
  });

  it("restores the preferred right-column width without trusting malformed storage", () => {
    persistState(setChatRightPanelWidth(makeUiState(), 480));
    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(hydratePersistedUiState(persisted).chatRightPanelWidth).toBe(480);
    expect(hydratePersistedUiState({}).chatRightPanelWidth).toBeNull();
    for (const invalid of ["480", Number.NaN, Infinity, -1, 641, {}, []]) {
      expect(
        hydratePersistedUiState({
          chatRightPanelWidth: invalid,
        } as unknown as PersistedUiState).chatRightPanelWidth,
      ).toBeNull();
    }
  });

  it("persists explicit per-thread plan sidebar choices", () => {
    const thread1 = ThreadId.make("thread-1");
    const thread2 = ThreadId.make("thread-2");
    const state = makeUiState({
      threadPlanSidebarOpenById: {
        [thread1]: false,
        [thread2]: true,
      },
    });

    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(persisted.threadPlanSidebarOpenById).toEqual({
      [thread1]: false,
      [thread2]: true,
    });
  });

  it("preserves completed-turn read cursors across restart", () => {
    const threadKey = "environment-primary:thread-1";
    const visitedAt = "2026-08-25T00:02:37.000Z";
    const state = makeUiState({
      threadLastVisitedAtById: {
        [threadKey]: visitedAt,
      },
    });

    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    const rehydrated = hydratePersistedUiState(persisted);

    expect(persisted.threadLastVisitedAtById).toEqual({ [threadKey]: visitedAt });
    expect(rehydrated.threadLastVisitedAtById).toEqual({ [threadKey]: visitedAt });
  });

  it("rejects malformed completed-turn read cursors during startup hydration", () => {
    const rehydrated = hydratePersistedUiState({
      threadLastVisitedAtById: {
        "environment-primary:valid-thread": "2026-08-25T00:02:37.000Z",
        "environment-primary:invalid-thread": "not-a-timestamp",
        "": "2026-08-25T00:02:37.000Z",
      },
    });

    expect(rehydrated.threadLastVisitedAtById).toEqual({
      "environment-primary:valid-thread": "2026-08-25T00:02:37.000Z",
    });
  });

  it("preserves expand state across restart when project's logical key changes", () => {
    // After restart, in-memory previousExpandedById is empty, so the
    // previousLogicalKey-to-state bridge in syncProjects cannot help. The
    // persisted-cwd fallback is the only mechanism that can carry collapse
    // state across a restart that also flips a project into a new logical
    // group (e.g. late-arriving repo metadata). This locks in that path.
    const physicalKey = "env-local:/lk-restart-proj";
    const previousLogicalKey = physicalKey;
    const cwd = "/lk-restart-proj";

    let state = syncProjects(makeUiState(), [
      { key: physicalKey, logicalKey: previousLogicalKey, cwd },
    ]);
    state = setProjectExpanded(state, previousLogicalKey, false);
    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    hydratePersistedProjectState(persisted);

    const nextLogicalKey = "lk-restart-canonical";
    const rehydrated = syncProjects(makeUiState(), [
      { key: physicalKey, logicalKey: nextLogicalKey, cwd },
    ]);

    expect(rehydrated.projectExpandedById[nextLogicalKey]).toBe(false);
  });
});
