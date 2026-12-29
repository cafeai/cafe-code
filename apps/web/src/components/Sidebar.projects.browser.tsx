import "../index.css";

import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadGroupId,
  ThreadId,
  TurnId,
  type OrchestrationShellSnapshot,
  type ThreadGroupDeletionPreview,
} from "@cafecode/contracts";
import { scopeProjectRef, scopeThreadRef, scopedThreadKey } from "@cafecode/client-runtime";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { page } from "vitest/browser";
import type { render } from "vitest-browser-react";
import { create } from "zustand";
import { createScopedBrowserRender } from "./scopedRender.browser.fixture";

import {
  DraftId,
  useComposerDraftStore,
  type ComposerImageAttachment,
} from "../composerDraftStore";
import { createDeskState, reduceDesk } from "../deskModel";
import { useDeskStore } from "../deskStore";
import {
  resetWorkspaceEnvironmentForTests,
  selectWorkspaceEnvironment,
} from "../environments/workspace";
import { writePrimaryEnvironmentDescriptor } from "../environments/primary";
import { desktopThreadNotificationTag } from "../lib/desktopNotifications";
import { useStore } from "../store";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useUiStateStore } from "../uiStateStore";
import { ConfirmDialogHost } from "./ConfirmDialogHost";
import { CommandDialog } from "./ui/command";
import { Sidebar as UiSidebar, SidebarProvider, SidebarTrigger } from "./ui/sidebar";

const useRouteParams = create<Record<string, string>>(() => ({}));

const mocks = vi.hoisted(() => ({
  showMenu: vi.fn(),
  confirm: vi.fn(),
  dispatchCommand: vi.fn(),
  previewGroup: vi.fn(),
  environmentApiAvailable: true,
  navigate: vi.fn(),
  toastAdd: vi.fn(),
  toastClose: vi.fn(),
  settingsOverrides: {} as Record<string, unknown>,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    Link: ({ children, ...props }: Record<string, unknown>) => (
      <a {...(props as Record<string, never>)}>{children as React.ReactNode}</a>
    ),
    useLocation: (opts?: { select?: (loc: { pathname: string }) => unknown }) =>
      opts?.select ? opts.select({ pathname: "/" }) : { pathname: "/" },
    useNavigate: () => mocks.navigate,
    useParams: (opts?: { select?: (params: Record<string, string>) => unknown }) => {
      const params = useRouteParams();
      return opts?.select ? opts.select(params) : params;
    },
    useRouter: () => ({
      navigate: mocks.navigate,
      state: { location: { pathname: "/" }, matches: [] },
    }),
  };
});

vi.mock("../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: mocks.showMenu },
    dialogs: { confirm: mocks.confirm },
    projects: { readFile: vi.fn() },
  }),
  ensureLocalApi: () => ({
    contextMenu: { show: mocks.showMenu },
    dialogs: { confirm: mocks.confirm },
    projects: { readFile: vi.fn() },
  }),
}));

vi.mock("../environmentApi", async (importOriginal) => {
  // A menu, its review, and the subsequent command share one connection.
  // Returning a fresh object on each read would simulate a server replacement.
  const api = {
    orchestration: {
      dispatchCommand: mocks.dispatchCommand,
      previewThreadGroupDeletion: mocks.previewGroup,
    },
    server: { getConfig: vi.fn() },
  };
  return {
    ...(await importOriginal<typeof import("../environmentApi")>()),
    readEnvironmentApi: (environmentId: EnvironmentId) =>
      mocks.environmentApiAvailable && environmentId === ENV_ID ? api : undefined,
  };
});

vi.mock("../hooks/useSettings", async () => {
  const { DEFAULT_UNIFIED_SETTINGS } = await import("@cafecode/contracts/settings");
  const readSettings = () => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    onboardingCompleted: true,
    ...mocks.settingsOverrides,
  });
  return {
    getClientSettings: () => readSettings(),
    useClientSettingsHydrated: () => true,
    __resetClientSettingsPersistenceForTests: vi.fn(),
    useSettings: (selector?: (s: ReturnType<typeof readSettings>) => unknown) => {
      const current = readSettings();
      return selector ? selector(current) : current;
    },
    useUpdateSettings: () => ({ updateSettings: vi.fn(), resetSettings: vi.fn() }),
  };
});

vi.mock("../lib/archivedThreadsState", () => ({
  useArchivedThreadSnapshots: () => ({
    snapshots: [
      {
        environmentId: ENV_ID,
        snapshot: {
          threads: [
            makeShellThread("archived-alpha", { archivedAt: NOW_ISO }),
            makeShellThread("archived-beta", { projectId: PROJECT_B_ID, archivedAt: NOW_ISO }),
          ],
        },
      },
    ],
    error: null,
    isLoading: false,
    refresh: vi.fn(),
  }),
  refreshArchivedThreadsForEnvironment: vi.fn(),
}));

vi.mock("../hooks/useThreadActions", async (importOriginal) => {
  const original = await importOriginal<typeof import("../hooks/useThreadActions")>();
  return {
    ...original,
    useThreadActions: () => ({
      ...original.useThreadActions(),
      archiveThreadWithUndo: vi.fn(),
      moveThreadsToTrash: vi.fn(),
      moveThreadToTrash: vi.fn(),
      duplicateThread: vi.fn(),
    }),
  };
});

vi.mock("../hooks/useHandleNewThread", () => ({
  useNewThreadHandler: () => ({
    handleNewThread: vi.fn(),
    handleNewStandaloneChat: vi.fn(),
  }),
}));

vi.mock("./chat/scheduledFollowupPresence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat/scheduledFollowupPresence")>()),
  readScheduledFollowUpAtFrom: () => undefined,
  readScheduledFollowUpAt: () => undefined,
  useScheduledFollowUpAt: () => undefined,
  useScheduledFollowupPresenceByEnvironment: () => ({}),
  useScheduledFollowupPresence: () => ({}),
}));

vi.mock("./ui/toast", async (importOriginal) => {
  const original = await importOriginal<typeof import("./ui/toast")>();
  return {
    ...original,
    toastManager: {
      add: mocks.toastAdd,
      close: mocks.toastClose,
    },
  };
});

import { DesktopNotificationWatcher } from "./DesktopNotificationWatcher";
import Sidebar from "./Sidebar";

const ENV_ID = EnvironmentId.make("sidebar-projects-fixture-env");
const OTHER_ENV_ID = EnvironmentId.make("sidebar-projects-other-env");
const PROJECT_A_ID = ProjectId.make("project-a");
const PROJECT_B_ID = ProjectId.make("project-b");
const NOW_ISO = "2026-10-01T12:00:00.000Z";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAttachment(id: string): ComposerImageAttachment {
  return {
    type: "image",
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 128,
    previewUrl: "data:image/png;base64,AAAA",
    file: new File(["x"], `${id}.png`, { type: "image/png" }),
  };
}

function seedShellSnapshot(extraThreads: OrchestrationShellSnapshot["threads"] = []): void {
  const snapshot: OrchestrationShellSnapshot = {
    snapshotSequence: 1,
    projects: [
      {
        id: PROJECT_A_ID,
        title: "Alpha Project",
        workspaceRoot: "/tmp/alpha",
        repositoryIdentity: null,
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5",
        },
        scripts: [],
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
      {
        id: PROJECT_B_ID,
        title: "Beta Project",
        workspaceRoot: "/tmp/beta",
        repositoryIdentity: null,
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5",
        },
        scripts: [],
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
    ],
    threads: extraThreads,
    updatedAt: NOW_ISO,
  };
  useStore.getState().syncServerShellSnapshot(snapshot, ENV_ID);
}

let activeFixture: ReturnType<typeof createSidebarFixture>;
function createSidebarFixture(context: TestContext) {
  const owner = createScopedBrowserRender(context);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    async mount({ notifications = false, open = true } = {}) {
      const content = (
        <QueryClientProvider client={queryClient}>
          <ConfirmDialogHost />
          {notifications ? <DesktopNotificationWatcher /> : null}
          <CommandDialog open={false}>
            <SidebarProvider defaultOpen={open}>
              <UiSidebar
                collapsible={notifications ? "offcanvas" : "none"}
                className="cafe-thread-sidebar"
              >
                <Sidebar />
              </UiSidebar>
              {notifications && <SidebarTrigger className="md:hidden" />}
            </SidebarProvider>
          </CommandDialog>
        </QueryClientProvider>
      );
      const screen = await owner.render(
        notifications ? <StrictMode>{content}</StrictMode> : content,
      );
      return { screen, host: screen.container };
    },
    input: owner.run,
    async cleanup() {
      await owner.cleanup();
      queryClient.clear();
    },
  };
}

beforeEach(async (context) => {
  activeFixture = createSidebarFixture(context);
  await activeFixture.input(() => page.viewport(1280, 900));
  mocks.showMenu.mockReset();
  mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.previewGroup.mockReset();
  mocks.dispatchCommand.mockReset().mockResolvedValue({ sequence: 2 });
  mocks.environmentApiAvailable = true;
  mocks.navigate.mockReset();
  mocks.toastAdd.mockReset().mockReturnValue("toast-1");
  mocks.toastClose.mockReset();
  mocks.settingsOverrides = {};

  resetWorkspaceEnvironmentForTests();
  writePrimaryEnvironmentDescriptor({
    environmentId: ENV_ID,
    label: "Local",
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.0.0-test",
    capabilities: { repositoryIdentity: true },
  });
  selectWorkspaceEnvironment(ENV_ID);
  useStore.setState({ environmentStateById: {} });
  useThreadSelectionStore.getState().clearSelection();
  useUiStateStore.setState({
    projectExpandedById: {},
    standaloneChatsExpanded: true,
    projectsSectionExpanded: true,
    expandedThreadGroupKeys: [],
    pinnedThreadKeys: new Set(),
    threadLastOpenedAtById: {},
    threadLastVisitedAtById: {},
  });
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
});

afterEach(async () => {
  await activeFixture.cleanup();
  vi.unstubAllGlobals();
  useRouteParams.setState({}, true);
  useThreadSelectionStore.getState().clearSelection();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  useStore.setState({ environmentStateById: {} });
  resetWorkspaceEnvironmentForTests();
});

async function triggerRemoveAlphaProject(
  fixture: ReturnType<typeof createSidebarFixture>,
  screen: Awaited<ReturnType<typeof render>>,
): Promise<void> {
  mocks.showMenu.mockImplementationOnce(
    async (items: ReadonlyArray<{ readonly id: string; readonly label: string }>) => {
      const deleteItem = items.find((item) => item.label === "Remove project");
      if (!deleteItem) throw new Error("Remove project menu item not found");
      return deleteItem.id;
    },
  );
  const projectButton = screen.getByRole("button", { name: "Alpha Project", exact: true });
  await fixture.input(() => projectButton.click({ button: "right" }));
}

describe("Sidebar removeProject draft preservation (U086-02)", () => {
  it("preserves project draft, attachments, and model selection when environment API is unavailable", async () => {
    const fixture = activeFixture;
    const projectARef = scopeProjectRef(ENV_ID, PROJECT_A_ID);
    const draftId = DraftId.make("draft-alpha-offline");
    const attachment = makeAttachment("att-offline");
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5",
    };
    const draftStore = useComposerDraftStore.getState();
    draftStore.setProjectDraftThreadId(projectARef, draftId);
    draftStore.setPrompt(draftId, "Unsent prompt while offline");
    draftStore.addImages(draftId, [attachment]);
    draftStore.setModelSelection(draftId, modelSelection);

    mocks.environmentApiAvailable = false;
    seedShellSnapshot();
    const { screen } = await fixture.mount();

    await triggerRemoveAlphaProject(fixture, screen);

    await fixture.input(() =>
      expect.poll(() => mocks.toastAdd.mock.calls.length).toBeGreaterThanOrEqual(1),
    );
    expect(mocks.dispatchCommand).not.toHaveBeenCalled();

    const after = useComposerDraftStore.getState();
    expect(after.getDraftThreadByProjectRef(projectARef)?.draftId).toBe(draftId);
    expect(after.draftsByThreadKey[draftId]?.prompt).toBe("Unsent prompt while offline");
    expect(after.draftsByThreadKey[draftId]?.images).toHaveLength(1);
    expect(after.draftsByThreadKey[draftId]?.activeProvider).toBe(modelSelection.instanceId);
    expect(
      after.draftsByThreadKey[draftId]?.modelSelectionByProvider[modelSelection.instanceId],
    ).toMatchObject(modelSelection);
  });

  it("preserves project draft and attachments while project.delete is pending and after rejection", async () => {
    const fixture = activeFixture;
    const projectARef = scopeProjectRef(ENV_ID, PROJECT_A_ID);
    const draftId = DraftId.make("draft-alpha-rejected");
    const attachment = makeAttachment("att-rejected");
    const draftStore = useComposerDraftStore.getState();
    draftStore.setProjectDraftThreadId(projectARef, draftId);
    draftStore.setPrompt(draftId, "Important unsent prompt");
    draftStore.addImages(draftId, [attachment]);

    const deleteDeferred = createDeferred<{ sequence: number }>();
    mocks.dispatchCommand.mockImplementationOnce(() => deleteDeferred.promise);

    seedShellSnapshot();
    const { screen } = await fixture.mount();

    await triggerRemoveAlphaProject(fixture, screen);

    await fixture.input(() => expect.poll(() => mocks.dispatchCommand.mock.calls.length).toBe(1));

    // Still intact while project.delete is awaiting server response.
    const during = useComposerDraftStore.getState();
    expect(during.getDraftThreadByProjectRef(projectARef)?.draftId).toBe(draftId);
    expect(during.draftsByThreadKey[draftId]?.prompt).toBe("Important unsent prompt");
    expect(during.draftsByThreadKey[draftId]?.images).toHaveLength(1);

    // Reject with requires-force invariant error.
    deleteDeferred.reject(
      new Error(
        `Orchestration command invariant failed (project.delete): Project '${PROJECT_A_ID}' is not empty and cannot be deleted without force=true.`,
      ),
    );

    await fixture.input(() =>
      expect.poll(() => mocks.toastAdd.mock.calls.length).toBeGreaterThanOrEqual(1),
    );

    const after = useComposerDraftStore.getState();
    expect(after.getDraftThreadByProjectRef(projectARef)?.draftId).toBe(draftId);
    expect(after.draftsByThreadKey[draftId]?.prompt).toBe("Important unsent prompt");
    expect(after.draftsByThreadKey[draftId]?.images).toHaveLength(1);
  });

  it("preserves a draft retargeted to another project while project.delete is in flight", async () => {
    const fixture = activeFixture;
    const projectARef = scopeProjectRef(ENV_ID, PROJECT_A_ID);
    const projectBRef = scopeProjectRef(ENV_ID, PROJECT_B_ID);
    const draftId = DraftId.make("draft-moved-mid-delete");
    const attachment = makeAttachment("att-moved");
    const draftStore = useComposerDraftStore.getState();
    draftStore.setProjectDraftThreadId(projectARef, draftId);
    draftStore.setPrompt(draftId, "Moved to Beta before delete settled");
    draftStore.addImages(draftId, [attachment]);

    const deleteDeferred = createDeferred<{ sequence: number }>();
    mocks.dispatchCommand.mockImplementationOnce(() => deleteDeferred.promise);

    seedShellSnapshot();
    const { screen } = await fixture.mount();

    await triggerRemoveAlphaProject(fixture, screen);
    await fixture.input(() => expect.poll(() => mocks.dispatchCommand.mock.calls.length).toBe(1));

    // Retarget the original draft to Beta while Alpha's delete is still in flight.
    useComposerDraftStore.getState().setDraftThreadContext(draftId, { projectRef: projectBRef });

    const clearProjectDraftSpy = vi.spyOn(
      useComposerDraftStore.getState(),
      "clearProjectDraftThreadId",
    );
    try {
      deleteDeferred.resolve({ sequence: 2 });

      await fixture.input(() =>
        expect.poll(() => clearProjectDraftSpy.mock.calls.length).toBeGreaterThanOrEqual(1),
      );
    } finally {
      clearProjectDraftSpy.mockRestore();
    }

    const after = useComposerDraftStore.getState();
    expect(after.getDraftThreadByProjectRef(projectBRef)?.draftId).toBe(draftId);
    expect(after.draftsByThreadKey[draftId]?.prompt).toBe("Moved to Beta before delete settled");
    expect(after.draftsByThreadKey[draftId]?.images).toHaveLength(1);
  });

  it("clears the deleted project's draft and attachments only after project.delete succeeds while keeping other projects' drafts", async () => {
    const fixture = activeFixture;
    const projectARef = scopeProjectRef(ENV_ID, PROJECT_A_ID);
    const projectBRef = scopeProjectRef(ENV_ID, PROJECT_B_ID);
    const otherEnvProjectARef = scopeProjectRef(OTHER_ENV_ID, PROJECT_A_ID);
    const draftA = DraftId.make("draft-alpha-delete-ok");
    const draftB = DraftId.make("draft-beta-keep");
    const draftOtherEnv = DraftId.make("draft-other-env-keep");
    const draftStore = useComposerDraftStore.getState();

    draftStore.setProjectDraftThreadId(projectARef, draftA);
    draftStore.setPrompt(draftA, "Alpha draft to clear");
    draftStore.addImages(draftA, [makeAttachment("att-alpha")]);

    draftStore.setProjectDraftThreadId(projectBRef, draftB);
    draftStore.setPrompt(draftB, "Beta draft must remain");

    draftStore.setProjectDraftThreadId(otherEnvProjectARef, draftOtherEnv);
    draftStore.setPrompt(draftOtherEnv, "Other env draft must remain");

    const deleteDeferred = createDeferred<{ sequence: number }>();
    mocks.dispatchCommand.mockImplementationOnce(() => deleteDeferred.promise);

    seedShellSnapshot();
    const { screen } = await fixture.mount();

    await triggerRemoveAlphaProject(fixture, screen);
    await fixture.input(() => expect.poll(() => mocks.dispatchCommand.mock.calls.length).toBe(1));

    // Before server ACK, Alpha's draft is still preserved.
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectARef)?.draftId).toBe(
      draftA,
    );

    deleteDeferred.resolve({ sequence: 2 });

    await fixture.input(() =>
      expect
        .poll(() => useComposerDraftStore.getState().getDraftThreadByProjectRef(projectARef))
        .toBeNull(),
    );

    const after = useComposerDraftStore.getState();
    expect(after.draftsByThreadKey[draftA]).toBeUndefined();
    expect(after.getDraftThreadByProjectRef(projectBRef)?.draftId).toBe(draftB);
    expect(after.draftsByThreadKey[draftB]?.prompt).toBe("Beta draft must remain");
    expect(after.getDraftThreadByProjectRef(otherEnvProjectARef)?.draftId).toBe(draftOtherEnv);
    expect(after.draftsByThreadKey[draftOtherEnv]?.prompt).toBe("Other env draft must remain");
  });
});

function makeShellThread(
  id: string,
  overrides: Partial<OrchestrationShellSnapshot["threads"][number]> = {},
): OrchestrationShellSnapshot["threads"][number] {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId: PROJECT_A_ID,
    title: id,
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    archivedAt: null,
    deletedAt: null,
    session: {
      threadId,
      status: "ready",
      providerName: "codex",
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      updatedAt: NOW_ISO,
    },
    latestUserMessageAt: NOW_ISO,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  };
}

function completedChat(index: number) {
  const at = new Date(Date.now() - (index + 1) * 86_400_000).toISOString();
  return makeShellThread("chat-" + index, {
    createdAt: at,
    latestUserMessageAt: at,
    updatedAt: at,
    lastReadAt: at,
    latestTurn: {
      turnId: TurnId.make("turn-" + index),
      requestedAt: at,
      startedAt: at,
      completedAt: at,
      state: "completed",
      assistantMessageId: null,
    },
  });
}

const pinFixtureChat = (index: number, value: boolean) =>
  useUiStateStore
    .getState()
    .setThreadPinned(
      scopedThreadKey(scopeThreadRef(ENV_ID, ThreadId.make("chat-" + index))),
      value,
    );

function standaloneChats() {
  return Array.from({ length: 60 }, (_, i) => ({ ...completedChat(i), projectId: null }));
}

function installChatNotifications() {
  const listeners = new Set<(tag: string) => void>();
  vi.stubGlobal("desktopBridge", {
    showNotification: vi.fn(),
    onNotificationClick: (listener: (tag: string) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  mocks.navigate.mockImplementation(({ params }) => useRouteParams.setState(params, true));
  return (threadId: ThreadId) => {
    expect(listeners.size).toBe(1);
    for (const listener of listeners)
      listener(desktopThreadNotificationTag(scopeThreadRef(ENV_ID, threadId)));
  };
}

function sidebarViewport(host: HTMLElement) {
  const viewport = host
    .querySelector('[data-sidebar="content"]')
    ?.closest('[data-slot="scroll-area-viewport"]');
  if (!(viewport instanceof HTMLElement)) throw new Error("Expected a scrolling sidebar");
  return viewport;
}

function centerDistance(viewport: HTMLElement, row: Element) {
  const bounds = viewport.getBoundingClientRect();
  const item = row.getBoundingClientRect();
  return Math.abs((item.top + item.bottom - bounds.top - bounds.bottom) / 2);
}

describe("Chat notification navigation", () => {
  it("consumes a Web Push launch once and waits for the chat list to load", async () => {
    const initialUrl = window.location.href;
    const initialState = window.history.state;
    const params = { environmentId: ENV_ID, threadId: ThreadId.make("chat-30") };
    useRouteParams.setState(params, true);
    window.history.replaceState(null, "", `/${ENV_ID}/chat-30?fromNotification=1`);
    mocks.navigate.mockImplementation(() =>
      window.history.replaceState(null, "", `/${ENV_ID}/chat-30`),
    );
    try {
      const { host, screen } = await activeFixture.mount({ notifications: true });
      expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({
        to: "/$environmentId/$threadId",
        params,
        replace: true,
        search: {},
      });
      seedShellSnapshot(standaloneChats());
      const row = screen.getByTestId("thread-row-chat-30");
      await expect.element(row).toHaveAttribute("data-active", "true");
      await expect.poll(() => centerDistance(sidebarViewport(host), row.element())).toBeLessThan(1);
    } finally {
      window.history.replaceState(initialState, "", initialUrl);
    }
  });

  it("reveals an overflow chat, respects manual scrolling and centers a repeat notification", async () => {
    const notify = installChatNotifications();
    const chats = standaloneChats();
    seedShellSnapshot(chats);
    const target = chats[30]!;
    const { host, screen } = await activeFixture.mount({ notifications: true, open: false });
    const viewport = sidebarViewport(host);
    const row = screen.getByTestId(`thread-row-${target.id}`);
    expect(row.query()).toBeNull();
    notify(target.id);
    await expect.element(row).toHaveAttribute("data-active", "true");
    expect(host.querySelector('[data-slot="sidebar"]')).toHaveAttribute("data-state", "expanded");
    await expect.poll(() => centerDistance(viewport, row.element())).toBeLessThan(1);

    viewport.scrollTop = 0;
    useRouteParams.setState({ environmentId: ENV_ID, threadId: chats[31]!.id }, true);
    await expect.element(row).toHaveAttribute("data-active", "false");
    expect(viewport.scrollTop).toBe(0);
    notify(chats[31]!.id);
    const next = screen.getByTestId(`thread-row-${chats[31]!.id}`);
    await expect.poll(() => centerDistance(viewport, next.element())).toBeLessThan(1);
    notify(chats[0]!.id);
    await expect.poll(() => viewport.scrollTop).toBe(0);
  });

  it("reopens Hidden for the current nested chat and clamps to the end of the list", async () => {
    const notify = installChatNotifications();
    const projectKey = `${ENV_ID}:/tmp/alpha`;
    mocks.settingsOverrides = {
      hiddenSidebarProjectKeys: [projectKey],
      sidebarThreadPreviewCount: 15,
    };
    useUiStateStore.setState({ projectExpandedById: { [projectKey]: false } });
    const groupId = ThreadGroupId.make("group");
    const target = makeShellThread("nested", { projectId: null, groupId });
    seedShellSnapshot([
      ...Array.from({ length: 15 }, (_, i) => ({ ...completedChat(i), projectId: null })),
      ...Array.from({ length: 15 }, (_, i) => ({
        ...completedChat(i + 15),
        projectId: PROJECT_B_ID,
      })),
      makeShellThread("owner", {
        ownedGroups: [{ id: groupId, title: "Group", createdAt: NOW_ISO }],
      }),
      target,
    ]);
    useRouteParams.setState({ environmentId: ENV_ID, threadId: target.id }, true);
    const { host, screen } = await activeFixture.mount({ notifications: true });
    await activeFixture.input(() => screen.getByTestId("sidebar-hidden-projects-toggle").click());
    const viewport = sidebarViewport(host);
    viewport.scrollTop = 0;
    const row = screen.getByTestId("thread-row-nested");
    await expect.element(row).not.toBeInTheDocument();
    notify(target.id);
    await expect.element(row).toHaveAttribute("data-active", "true");
    await expect.poll(() => viewport.scrollTop).toBeGreaterThan(0);
    expect(viewport.scrollTop).toBeCloseTo(viewport.scrollHeight - viewport.clientHeight, 0);
    expect(row.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      viewport.getBoundingClientRect().bottom,
    );
    expect(useUiStateStore.getState().projectExpandedById[projectKey]).toBe(false);
  });

  it("waits for Desk to open the chat, then reveals its folded pane through a conflicting filter", async () => {
    const notify = installChatNotifications();
    const previous = useDeskStore.getState().desk;
    const target = makeShellThread("desk-target");
    const other = makeShellThread("desk-other", { hasPendingUserInput: true });
    seedShellSnapshot([target, other]);
    const desk = reduceDesk(createDeskState(ENV_ID), { type: "sidebarMode", mode: "desk" });
    const withTab = reduceDesk(desk, {
      type: "open",
      target: { kind: "server", threadRef: scopeThreadRef(ENV_ID, other.id) },
    });
    useDeskStore.setState({
      desk: reduceDesk(withTab, { type: "toggleSidebarGroup", groupId: withTab.activeGroupId }),
    });
    try {
      const { screen } = await activeFixture.mount({ notifications: true });
      await activeFixture.input(() =>
        screen.getByRole("button", { name: "Filter Desk chats by status" }).click(),
      );
      await activeFixture.input(() =>
        page.getByRole("menuitemradio", { name: /Needs you/ }).click(),
      );
      notify(target.id);
      await expect.poll(() => useRouteParams.getState().threadId).toBe(target.id);
      expect(useDeskStore.getState().desk.groups[desk.activeGroupId]?.sidebarCollapsed).toBe(true);
      useDeskStore.getState().dispatch({
        type: "open",
        target: { kind: "server", threadRef: scopeThreadRef(ENV_ID, target.id) },
      });
      await expect
        .element(screen.getByRole("button", { name: target.title, exact: true }))
        .toHaveAttribute("data-active", "true");
      await expect
        .element(screen.getByRole("button", { name: "Clear Desk filter" }))
        .not.toBeInTheDocument();
    } finally {
      await activeFixture.cleanup();
      useDeskStore.setState({ desk: previous });
      localStorage.removeItem(`cafe-code:desk:v1:${ENV_ID}`);
    }
  });

  it("leaves the mobile chat unobstructed and centers it when the drawer opens", async () => {
    await activeFixture.input(() => page.viewport(430, 740));
    const notify = installChatNotifications();
    const chats = standaloneChats();
    seedShellSnapshot(chats);
    const { screen } = await activeFixture.mount({ notifications: true });
    notify(chats[30]!.id);
    await expect.poll(() => useRouteParams.getState().threadId).toBe(chats[30]!.id);
    expect(page.getByRole("dialog").query()).toBeNull();
    await activeFixture.input(() => screen.getByRole("button", { name: "Toggle Sidebar" }).click());
    const row = page.getByTestId("thread-row-chat-30");
    await expect.element(row).toHaveAttribute("data-active", "true");
    await expect
      .poll(() => centerDistance(sidebarViewport(document.body), row.element()))
      .toBeLessThan(1);
  });

  it("drops a pending reveal if you navigate away before opening the drawer", async () => {
    await activeFixture.input(() => page.viewport(430, 740));
    const notify = installChatNotifications();
    const chats = standaloneChats();
    seedShellSnapshot(chats);
    const { screen } = await activeFixture.mount({ notifications: true });
    const target = chats[30]!.id;
    await act(async () => notify(target));
    await act(async () =>
      useRouteParams.setState({ environmentId: ENV_ID, threadId: chats[0]!.id }, true),
    );
    await act(async () =>
      useRouteParams.setState({ environmentId: ENV_ID, threadId: target }, true),
    );
    await activeFixture.input(() => screen.getByRole("button", { name: "Toggle Sidebar" }).click());
    await expect.element(page.getByRole("button", { name: "Show 54 more chats" })).toBeVisible();
    expect(page.getByTestId(`thread-row-${target}`).query()).toBeNull();
  });
});

describe("Project chat history", () => {
  it("pins an older chat into the compact preview, then unpins it using the row menu", async () => {
    const fixture = activeFixture;
    seedShellSnapshot(Array.from({ length: 23 }, (_, i) => completedChat(i)));
    const { screen, host } = await fixture.mount();
    await expect
      .element(screen.getByTestId("sidebar-thread-overflow-label"))
      .toHaveTextContent("Show all 20");
    await fixture.input(() => screen.getByTestId("sidebar-thread-overflow-toggle").click());
    await expect.poll(() => host.querySelectorAll("[data-thread-item]").length).toBe(20);
    await fixture.input(() => screen.getByTestId("sidebar-thread-overflow-toggle").click());
    await fixture.input(() => screen.getByTestId("project-chat-history").click());
    await expect.element(page.getByText("Older chats (3)")).toBeVisible();
    await fixture.input(() => page.getByRole("searchbox").fill("chat-22"));
    await expect
      .element(page.getByRole("button", { name: "chat-21", exact: true }))
      .not.toBeInTheDocument();
    await fixture.input(() => page.getByRole("button", { name: "Pin chat-22" }).click());
    await expect.element(page.getByText("No matching chats")).toBeVisible();
    await fixture.input(() => page.getByRole("button", { name: "Close", exact: true }).click());
    const row = screen.getByTestId("thread-row-chat-22");
    await expect.element(row).toBeVisible();
    expect(host.querySelector("[data-testid^='thread-row-']")?.getAttribute("data-testid")).toBe(
      "thread-row-chat-22",
    );
    await expect.element(row.getByRole("img", { name: "Pinned" })).toBeVisible();
    mocks.showMenu.mockResolvedValueOnce("unpin");
    await fixture.input(() => row.click({ button: "right" }));
    expect(mocks.showMenu.mock.calls[0]?.[0]).toContainEqual({ id: "unpin", label: "Unpin chat" });
    await expect.element(row).not.toBeInTheDocument();
    mocks.showMenu.mockResolvedValueOnce("pin");
    await fixture.input(() => screen.getByTestId("thread-row-chat-3").click({ button: "right" }));
    await expect
      .element(screen.getByTestId("thread-row-chat-3").getByRole("img", { name: "Pinned" }))
      .toBeVisible();
  });
  it("keeps exceptions across cutoffs and archives only reviewed chats in this project", async () => {
    const fixture = activeFixture;
    seedShellSnapshot([
      ...Array.from({ length: 23 }, (_, i) => completedChat(i)),
      makeShellThread("elsewhere", { projectId: PROJECT_B_ID }),
    ]);
    const { screen } = await fixture.mount();
    await fixture.input(() => screen.getByTestId("project-chat-history").click());
    await fixture.input(() => page.getByText("Clean up…", { exact: true }).click());
    await expect.element(page.getByRole("button", { name: "Archive 3" })).toBeVisible();
    await fixture.input(() => page.getByText("chat-21", { exact: true }).click());
    await fixture.input(() => page.getByRole("button", { name: "21 chats kept" }).click());
    await expect.element(page.getByText("Unchecked chats")).toBeVisible();
    await fixture.input(() => page.getByRole("button", { name: "Back to cleanup" }).click());
    await fixture.input(() => page.getByText("30 days", { exact: true }).click());
    await expect.element(page.getByText("No chats to archive")).toBeVisible();
    await fixture.input(() => page.getByText("7 days", { exact: true }).click());
    await fixture.input(() => page.getByRole("button", { name: "Archive 2" }).click());
    await expect.poll(() => mocks.dispatchCommand.mock.calls.length).toBe(2);
    expect(mocks.dispatchCommand.mock.calls.map((call) => call[0].threadId)).toEqual([
      "chat-22",
      "chat-20",
    ]);
    expect(mocks.dispatchCommand.mock.calls[0]?.[0]).toMatchObject({
      type: "thread.archive",
      cleanup: { projectId: PROJECT_A_ID, turnId: "turn-22" },
    });
    await expect.poll(() => mocks.toastAdd.mock.calls.length).toBe(1);
    expect(mocks.toastAdd.mock.calls[0]?.[0].title).toBe("2 chats archived");
  });
  it("rechecks the reviewed set as pins change and never selects a newly eligible chat", async () => {
    const fixture = activeFixture;

    seedShellSnapshot(Array.from({ length: 23 }, (_, i) => completedChat(i)));
    pinFixtureChat(22, true);
    const { screen } = await fixture.mount();
    await fixture.input(() => screen.getByTestId("project-chat-history").click());
    await fixture.input(() => page.getByText("Clean up…", { exact: true }).click());
    await expect.element(page.getByRole("button", { name: "Archive 2" })).toBeVisible();
    pinFixtureChat(22, false);
    pinFixtureChat(21, true);
    await fixture.input(() => page.getByRole("button", { name: "Archive 1" }).click());
    await expect.poll(() => mocks.toastAdd.mock.calls.length).toBe(1);
    expect(mocks.dispatchCommand.mock.calls.map(([cmd]) => cmd.threadId)).toEqual(["chat-20"]);
  });
  it("opens the selected older chat in its own environment", async () => {
    const fixture = activeFixture;
    seedShellSnapshot(Array.from({ length: 23 }, (_, i) => completedChat(i)));
    const { screen } = await fixture.mount();
    await fixture.input(() => screen.getByTestId("project-chat-history").click());
    await fixture.input(() => page.getByRole("button", { name: "chat-21", exact: true }).click());
    await expect.element(page.getByTestId("project-history-dialog")).not.toBeInTheDocument();
    expect(mocks.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: { threadId: "chat-21", environmentId: ENV_ID } }),
    );
    expect(mocks.dispatchCommand).not.toHaveBeenCalled();
  });
  it("scopes archive restore to the selected project and promotes restored chats", async () => {
    const fixture = activeFixture;
    seedShellSnapshot([completedChat(0)]);
    mocks.showMenu.mockResolvedValueOnce("history");
    const { screen } = await fixture.mount();
    await fixture.input(() =>
      screen.getByRole("button", { name: "Alpha Project", exact: true }).click({ button: "right" }),
    );
    await fixture.input(() => page.getByText("Archived (1)").click());
    await expect.element(page.getByText("archived-beta")).not.toBeInTheDocument();
    await fixture.input(() => page.getByRole("button", { name: "Restore", exact: true }).click());
    await expect
      .poll(() => mocks.dispatchCommand.mock.calls[0]?.[0])
      .toMatchObject({ type: "thread.unarchive", threadId: "archived-alpha" });
    expect(
      useUiStateStore.getState().threadLastOpenedAtById[
        scopedThreadKey(scopeThreadRef(ENV_ID, ThreadId.make("archived-alpha")))
      ],
    ).toBeDefined();
  });
});

async function openGroupTrashReview(previewOwner?: ThreadId) {
  const fixture = activeFixture;
  const groupId = ThreadGroupId.make("group-workers");
  const nested = ThreadGroupId.make("group-review");
  const owner = makeShellThread("coordinator", {
    ownedGroups: [{ id: groupId, title: "Workers", createdAt: NOW_ISO }],
  });
  const lead = makeShellThread("lead", {
    groupId,
    ownedGroups: [{ id: nested, title: "Review", createdAt: NOW_ISO }],
  });
  const reviewer = makeShellThread("reviewer", { groupId: nested });
  seedShellSnapshot([owner, lead, reviewer]);

  // The shell only exposes two active descendants. The server also finds
  // an archived member, which must be counted and bound to the command.
  const preview: ThreadGroupDeletionPreview = {
    groupId,
    ownerThreadId: previewOwner ?? owner.id,
    title: "Workers",
    threadIds: [lead.id, reviewer.id, ThreadId.make("archived-worker")],
    groupIds: [groupId, nested],
    runningCount: 0,
    archivedCount: 1,
  };
  mocks.previewGroup.mockResolvedValue(structuredClone(preview));
  mocks.showMenu.mockResolvedValueOnce("delete-group");
  const { screen } = await fixture.mount();
  const group = screen.getByRole("button", { name: "Workers 1 chat", exact: true });
  await fixture.input(() => group.click({ button: "right" }));
  await expect.poll(() => mocks.previewGroup.mock.calls.length).toBe(1);
  expect(mocks.previewGroup).toHaveBeenCalledExactlyOnceWith({ groupId });
  return preview;
}

async function confirmGroupTrashReview() {
  const fixture = activeFixture;
  const preview = await openGroupTrashReview();
  const confirm = page.getByRole("button", { name: "Move 3 chats to Trash", exact: true });
  await expect.element(confirm).toBeVisible();
  expect(mocks.dispatchCommand).not.toHaveBeenCalled();
  expect(useUiStateStore.getState().expandedThreadGroupKeys).toEqual([]);
  await fixture.input(() => confirm.click());
  await expect.poll(() => mocks.toastAdd.mock.calls.length).toBe(1);
  expect(mocks.dispatchCommand).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "thread.group.delete",
      commandId: expect.any(String),
      groupId: preview.groupId,
      expectedMembership: preview,
    }),
  );
  expect(mocks.navigate).not.toHaveBeenCalled();
  return preview.groupId;
}

describe("Project sidebar group actions", () => {
  it("refuses a preview for the same group ID under a different parent", async () => {
    await openGroupTrashReview(ThreadId.make("other-coordinator"));
    // Wait for the refusal before checking the absence of UI or mutations.
    // An unresolved preview would otherwise satisfy both negative checks.
    await expect.poll(() => mocks.toastAdd.mock.calls.length).toBe(1);
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.dispatchCommand).not.toHaveBeenCalled();
  });

  it("reviews hidden descendants and binds Undo to just the acknowledged group deletion", async () => {
    const fixture = activeFixture;
    const groupId = await confirmGroupTrashReview();
    const deletionId = mocks.dispatchCommand.mock.calls[0]?.[0].commandId;
    const undo = mocks.toastAdd.mock.calls[0]?.[0].actionProps;
    expect(undo).toMatchObject({ children: "Undo", onClick: expect.any(Function) });
    // A second click while the toast closes cannot restore a later deletion.
    await fixture.input(() => Promise.all([undo.onClick(), undo.onClick()]));
    await expect.poll(() => mocks.dispatchCommand.mock.calls.length).toBe(2);
    expect(mocks.dispatchCommand.mock.calls[1]?.[0]).toMatchObject({
      type: "thread.group.restore",
      groupId,
      expectedDeletionId: deletionId,
    });
    expect(mocks.toastClose).toHaveBeenCalledExactlyOnceWith("toast-1");
  });

  it("does not retry or offer Undo after the server rejects changed membership", async () => {
    mocks.dispatchCommand.mockRejectedValueOnce(new Error("private membership detail"));
    await confirmGroupTrashReview();
    const toast = mocks.toastAdd.mock.calls[0]?.[0];
    expect(toast.type).toBe("error");
    expect(toast.actionProps).toBeUndefined();
    expect(JSON.stringify(toast)).not.toContain("private membership detail");
  });
});

describe("Sidebar nested thread-group status summaries (U086-05)", () => {
  it("shows nested thread-group approval status on a collapsed project and respects descendant visit cursors", async () => {
    const fixture = activeFixture;
    const group1Id = ThreadGroupId.make("group-alpha-1");
    const group2Id = ThreadGroupId.make("group-alpha-2");
    const groupBetaId = ThreadGroupId.make("group-beta-1");
    const betaChildId = ThreadId.make("beta-child");

    seedShellSnapshot([
      makeShellThread("alpha-parent", {
        projectId: PROJECT_A_ID,
        ownedGroups: [{ id: group1Id, title: "Alpha workers", createdAt: NOW_ISO }],
      }),
      makeShellThread("alpha-child", {
        projectId: PROJECT_A_ID,
        groupId: group1Id,
        ownedGroups: [{ id: group2Id, title: "Nested workers", createdAt: NOW_ISO }],
        session: {
          threadId: ThreadId.make("alpha-child"),
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW_ISO,
        },
      }),
      makeShellThread("alpha-grandchild", {
        projectId: PROJECT_A_ID,
        groupId: group2Id,
        hasPendingApprovals: true,
      }),
      makeShellThread("beta-parent", {
        projectId: PROJECT_B_ID,
        ownedGroups: [{ id: groupBetaId, title: "Beta workers", createdAt: NOW_ISO }],
      }),
      makeShellThread("beta-child", {
        projectId: PROJECT_B_ID,
        groupId: groupBetaId,
        latestTurn: {
          turnId: "turn-beta-1" as never,
          state: "completed",
          assistantMessageId: null,
          requestedAt: "2026-10-01T11:00:00.000Z",
          startedAt: "2026-10-01T11:00:00.000Z",
          completedAt: "2026-10-01T11:05:00.000Z",
        },
      }),
    ]);

    useUiStateStore.setState({
      projectExpandedById: {
        [`${ENV_ID}:/tmp/alpha`]: false,
        [`${ENV_ID}:/tmp/beta`]: false,
      },
      threadLastVisitedAtById: {
        [scopedThreadKey(scopeThreadRef(ENV_ID, betaChildId))]: "2026-10-01T11:10:00.000Z",
      },
    });

    const { host } = await fixture.mount();
    const alphaButton = host.querySelector<HTMLButtonElement>('button[data-sidebar="menu-button"]');
    expect(alphaButton).not.toBeNull();
    const statuses = [...host.querySelectorAll<HTMLElement>("[data-project-status]")].map((el) =>
      el.getAttribute("data-project-status"),
    );
    // Alpha surfaces Pending Approval from its depth-2 nested descendant; Beta's
    // visited nested completion stays cleared instead of showing stale Completed.
    expect(statuses).toEqual(["Pending Approval"]);
  });

  it("summarizes nested group members in project N more overflow without leaking visible rows' children or inflating count", async () => {
    const fixture = activeFixture;
    mocks.settingsOverrides = { sidebarThreadPreviewCount: 1 };
    const visibleGroupId = ThreadGroupId.make("group-visible-row");
    const overflowGroup1Id = ThreadGroupId.make("group-overflow-1");
    const overflowGroup2Id = ThreadGroupId.make("group-overflow-2");

    seedShellSnapshot([
      // Newest top-level row (visible within previewCount = 1); its nested child
      // needs approval but MUST NOT leak into the "1 more" overflow summary.
      makeShellThread("alpha-visible", {
        projectId: PROJECT_A_ID,
        latestUserMessageAt: "2026-10-01T12:05:00.000Z",
        ownedGroups: [{ id: visibleGroupId, title: "Visible group", createdAt: NOW_ISO }],
      }),
      makeShellThread("alpha-visible-child", {
        projectId: PROJECT_A_ID,
        groupId: visibleGroupId,
        hasPendingApprovals: true,
      }),
      // Older top-level row (overflowed behind "1 more"); its nested descendants
      // have Working + Awaiting Input -> highest priority is Awaiting Input (1).
      makeShellThread("alpha-overflow", {
        projectId: PROJECT_A_ID,
        latestUserMessageAt: "2026-10-01T12:01:00.000Z",
        ownedGroups: [{ id: overflowGroup1Id, title: "Overflow group", createdAt: NOW_ISO }],
      }),
      makeShellThread("alpha-overflow-child", {
        projectId: PROJECT_A_ID,
        groupId: overflowGroup1Id,
        ownedGroups: [{ id: overflowGroup2Id, title: "Overflow nested", createdAt: NOW_ISO }],
        session: {
          threadId: ThreadId.make("alpha-overflow-child"),
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW_ISO,
        },
      }),
      makeShellThread("alpha-overflow-grandchild", {
        projectId: PROJECT_A_ID,
        groupId: overflowGroup2Id,
        hasPendingUserInput: true,
      }),
    ]);

    const { screen } = await fixture.mount();
    await expect
      .element(screen.getByTestId("sidebar-thread-overflow-label"))
      .toHaveTextContent("1 more");
    const summary = screen.getByTestId("sidebar-thread-overflow-summary");
    await expect.element(summary).toHaveAttribute("data-status", "Awaiting Input");
    await expect.element(summary).toHaveTextContent("1 needs input");
  });

  it("summarizes nested group members in collapsed Chats section and Chats N more overflow without duplicates", async () => {
    const fixture = activeFixture;
    mocks.settingsOverrides = { sidebarThreadPreviewCount: 1 };
    const s1GroupId = ThreadGroupId.make("group-standalone-1");
    const s1NestedGroupId = ThreadGroupId.make("group-standalone-1-nested");
    const s2GroupId = ThreadGroupId.make("group-standalone-2");

    seedShellSnapshot([
      makeShellThread("standalone-1", {
        projectId: null,
        latestUserMessageAt: "2026-10-01T12:05:00.000Z",
        ownedGroups: [{ id: s1GroupId, title: "Standalone workers", createdAt: NOW_ISO }],
      }),
      makeShellThread("standalone-1-child", {
        projectId: null,
        groupId: s1GroupId,
        hasPendingApprovals: true,
        ownedGroups: [{ id: s1NestedGroupId, title: "Deep workers", createdAt: NOW_ISO }],
      }),
      makeShellThread("standalone-1-grandchild", {
        projectId: null,
        groupId: s1NestedGroupId,
        hasPendingApprovals: true,
      }),
      makeShellThread("standalone-2", {
        projectId: null,
        latestUserMessageAt: "2026-10-01T12:01:00.000Z",
        ownedGroups: [{ id: s2GroupId, title: "Overflow standalone", createdAt: NOW_ISO }],
      }),
      makeShellThread("standalone-2-child", {
        projectId: null,
        groupId: s2GroupId,
        hasPendingApprovals: true,
      }),
    ]);

    // 1. Collapsed Chats section summarizes all 3 nested pending-approval descendants once.
    useUiStateStore.setState({ standaloneChatsExpanded: false });
    const { screen } = await fixture.mount();
    const chatsSectionStatus = screen.getByTestId("sidebar-chats-section-status");
    await expect.element(chatsSectionStatus).toHaveAttribute("data-status", "Pending Approval");
    await expect.element(chatsSectionStatus).toHaveTextContent("3 need approval");

    // 2. Expanding Chats shows standalone-1 + "1 more" whose summary includes standalone-2-child.
    await fixture.input(() => screen.getByTestId("sidebar-chats-section-toggle").click());
    await expect
      .element(screen.getByTestId("sidebar-thread-overflow-label"))
      .toHaveTextContent("1 more");
    const overflowSummary = screen.getByTestId("sidebar-thread-overflow-summary");
    await expect.element(overflowSummary).toHaveAttribute("data-status", "Pending Approval");
    await expect.element(overflowSummary).toHaveTextContent("1 needs approval");
  });

  it("attributes cross-project and standalone nested descendants to their owning hidden or collapsed project without duplicates", async () => {
    const fixture = activeFixture;
    mocks.settingsOverrides = {
      hiddenSidebarProjectKeys: [`${ENV_ID}:/tmp/alpha`],
    };
    const alphaGroupId = ThreadGroupId.make("group-hidden-alpha");
    const betaGroupId = ThreadGroupId.make("group-shown-beta");

    seedShellSnapshot([
      makeShellThread("hidden-alpha-parent", {
        projectId: PROJECT_A_ID,
        ownedGroups: [{ id: alphaGroupId, title: "Hidden alpha workers", createdAt: NOW_ISO }],
      }),
      // Standalone chat nested inside hidden Alpha Project.
      makeShellThread("hidden-alpha-standalone-child", {
        projectId: null,
        groupId: alphaGroupId,
        hasPendingApprovals: true,
      }),
      makeShellThread("shown-beta-parent", {
        projectId: PROJECT_B_ID,
        ownedGroups: [{ id: betaGroupId, title: "Shown beta workers", createdAt: NOW_ISO }],
      }),
      // Chat with projectId=PROJECT_A_ID but nested under visible Beta Project:
      // must NOT be attributed to Hidden projects when Alpha is hidden.
      makeShellThread("shown-beta-alpha-child", {
        projectId: PROJECT_A_ID,
        groupId: betaGroupId,
        hasPendingUserInput: true,
      }),
    ]);

    const { screen } = await fixture.mount();
    const hiddenSummary = screen.getByTestId("sidebar-hidden-projects-summary");
    await expect.element(hiddenSummary).toHaveAttribute("data-status", "Pending Approval");
    await expect.element(hiddenSummary).toHaveTextContent("1 needs approval");

    // Collapsing the Projects section summarizes both hidden and shown projects'
    // nested descendants once (Pending Approval beats Awaiting Input).
    await fixture.input(() => screen.getByTestId("sidebar-projects-section-toggle").click());
    const projectsSectionStatus = screen.getByTestId("sidebar-projects-section-status");
    await expect.element(projectsSectionStatus).toHaveAttribute("data-status", "Pending Approval");
    await expect.element(projectsSectionStatus).toHaveTextContent("1 needs approval");
  });
});

describe("Sidebar multi-selection SVG and nested target handling (U086-04)", () => {
  it("preserves multi-selection when pressing or right-clicking SVG icons inside thread rows, group rows, and overflow toggles, while clearing on outside SVG and HTML clicks", async () => {
    const fixture = activeFixture;
    mocks.settingsOverrides = { sidebarThreadPreviewCount: 2 };
    const groupId = ThreadGroupId.make("group-svg-select");
    const t1 = makeShellThread("svg-thread-1", {
      projectId: PROJECT_A_ID,
      latestUserMessageAt: "2026-10-01T12:05:00.000Z",
      ownedGroups: [{ id: groupId, title: "SVG workers", createdAt: NOW_ISO }],
    });
    const t1Child = makeShellThread("svg-thread-1-child", {
      projectId: PROJECT_A_ID,
      groupId,
      latestUserMessageAt: "2026-10-01T12:04:00.000Z",
    });
    const t2 = makeShellThread("svg-thread-2", {
      projectId: PROJECT_A_ID,
      latestUserMessageAt: "2026-10-01T12:03:00.000Z",
    });
    const t3 = makeShellThread("svg-thread-3", {
      projectId: PROJECT_A_ID,
      latestUserMessageAt: "2026-10-01T12:01:00.000Z",
    });
    seedShellSnapshot([t1, t1Child, t2, t3]);

    const key1 = scopedThreadKey(scopeThreadRef(ENV_ID, t1.id));
    const key2 = scopedThreadKey(scopeThreadRef(ENV_ID, t2.id));
    useThreadSelectionStore.getState().toggleThread(key1);
    useThreadSelectionStore.getState().toggleThread(key2);
    expect([...useThreadSelectionStore.getState().selectedThreadKeys].toSorted()).toEqual(
      [key1, key2].toSorted(),
    );

    const { host } = await fixture.mount();

    const rowSvg = host.querySelector<SVGElement>(`[data-testid="thread-row-${t1.id}"] svg`);
    const rowPath = rowSvg?.querySelector("path") ?? rowSvg;
    const groupSvg = host.querySelector<SVGElement>(
      `[data-testid="thread-group-row-${groupId}"] svg`,
    );
    const groupPath = groupSvg?.querySelector("path") ?? groupSvg;
    const overflowSvg = host.querySelector<SVGElement>(
      '[data-testid="sidebar-thread-overflow-toggle"] svg',
    );
    const overflowPath = overflowSvg?.querySelector("path") ?? overflowSvg;
    const outsideSvg = host.querySelector<SVGElement>(
      '[data-testid="command-palette-trigger"] svg',
    );

    expect(rowSvg).not.toBeNull();
    expect(groupSvg).not.toBeNull();
    expect(overflowSvg).not.toBeNull();
    expect(outsideSvg).not.toBeNull();
    expect(rowSvg instanceof HTMLElement).toBe(false);
    expect(rowPath instanceof Element).toBe(true);

    // Left- and right-button mousedown on SVG / nested <path> inside a selected thread row.
    rowSvg!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    rowPath!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));
    expect([...useThreadSelectionStore.getState().selectedThreadKeys].toSorted()).toEqual(
      [key1, key2].toSorted(),
    );

    // Left- and right-button mousedown on SVG / nested <path> inside a thread-group row.
    groupSvg!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    groupPath!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));
    expect([...useThreadSelectionStore.getState().selectedThreadKeys].toSorted()).toEqual(
      [key1, key2].toSorted(),
    );

    // Left- and right-button mousedown on SVG / nested <path> inside an overflow toggle.
    overflowSvg!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    overflowPath!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));
    expect([...useThreadSelectionStore.getState().selectedThreadKeys].toSorted()).toEqual(
      [key1, key2].toSorted(),
    );

    // Text node inside a thread row also preserves selection.
    const rowText = host.querySelector(`[data-testid="thread-row-${t1.id}"] span`)?.firstChild;
    expect(rowText).not.toBeNull();
    rowText!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect([...useThreadSelectionStore.getState().selectedThreadKeys].toSorted()).toEqual(
      [key1, key2].toSorted(),
    );

    // Real click on the group chevron SVG expands the group without clearing selection.
    await fixture.input(() => page.elementLocator(groupSvg!).click());
    expect(host.querySelector(`[data-testid="thread-row-${t1Child.id}"]`)).not.toBeNull();
    expect([...useThreadSelectionStore.getState().selectedThreadKeys].toSorted()).toEqual(
      [key1, key2].toSorted(),
    );

    // Real click on the overflow toggle SVG expands overflow without clearing selection.
    await fixture.input(() => page.elementLocator(overflowSvg!).click());
    expect(host.querySelector(`[data-testid="thread-row-${t3.id}"]`)).not.toBeNull();
    expect([...useThreadSelectionStore.getState().selectedThreadKeys].toSorted()).toEqual(
      [key1, key2].toSorted(),
    );

    // Clicking an outside SVG icon still clears multi-selection.
    outsideSvg!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(useThreadSelectionStore.getState().hasSelection()).toBe(false);
  });
});
