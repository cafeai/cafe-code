import type { CDPSession } from "@vitest/browser-playwright";
import { selectWorkspaceEnvironment } from "../../environments/workspace";
import "../../index.css";

import { EnvironmentId, ThreadGroupId, ThreadId, type ContextMenuItem } from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { cdp, page, userEvent } from "vitest/browser";
import { DraftId } from "../../composerDraftStore";

import {
  createDeskState,
  deskGroupIds,
  deskTabKey,
  hydrateDesk,
  serializeDesk,
} from "../../deskModel";
import { useDeskStore } from "../../deskStore";
import type { ThreadRouteTarget } from "../../threadRoutes";
import type { SidebarThreadSummary } from "../../types";
import { type ThreadStatusPill } from "../Sidebar.logic";
import { SidebarProvider } from "../ui/sidebar";
import { browserInputPoint as browserPoint } from "../nativeInput.browser.fixture";
import { createScopedBrowserRender } from "../scopedRender.browser.fixture";
import DeskWorkspace from "./DeskWorkspace";
import { ConfirmDialogHost } from "../ConfirmDialogHost";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn<(options: { to: string; params?: Record<string, string> }) => Promise<void>>(),
  showMenu: vi.fn<(items: ContextMenuItem[]) => Promise<string | undefined>>(),
  rename: vi.fn(async () => undefined),
  archive: vi.fn(async () => undefined),
  recycle: vi.fn(async () => undefined),
  delete: vi.fn(async () => undefined),
  hardDelete: vi.fn(async () => undefined),
  duplicate: vi.fn(async (_ref: unknown) => undefined),
  confirm: vi.fn(async () => true),
  previewDeletion: vi.fn(async (_input: unknown) => ({
    enabled: true,
    ticket: "reviewed-session",
    providers: [{ name: "Work", count: 1, remote: false, descendants: false }],
    unverified: 0,
  })),
  palette: vi.fn(),
  macPlatform: false,
  showSidebarTrigger: false,
  // Per-test client setting overrides over the shared defaults.
  settings: {} as Record<string, unknown>,
  preferencesReady: true,
  sidebarThreads: [] as readonly SidebarThreadSummary[],
  newChat: vi.fn(async () => {}),
  openInEditor: vi.fn(async () => undefined),
  openTerminal: vi.fn(async () => undefined),
  // Status rendered by every tab's metadata; null keeps the fixture idle.
  tabStatus: null as ThreadStatusPill | null,
  // Synthetic authoritative inventory and reactive route parameters exercise
  // route echo reconciliation without providers, transports or user profiles.
  params: {} as Record<string, string>,
  primaryEnvironmentId: "workspace-fixture",
  routeListeners: new Set<() => void>(),
  environment: {
    bootstrapComplete: true,
    threadShellById: Object.fromEntries(
      ["one", "two", "three"].map((id) => [id, { id, archivedAt: null }]),
    ) as Record<string, { id: string; archivedAt: string | null }>,
  },
  composer: {
    draftThreadsByThreadKey: {} as Record<
      string,
      {
        environmentId: string;
        threadId: string;
        projectId?: string | null;
        promotedTo?: { environmentId: string; threadId: string };
      }
    >,
  },
}));
vi.mock("@tanstack/react-router", async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await importOriginal<typeof import("@tanstack/react-router")>()),
    useNavigate: () => mocks.navigate,
    useParams: ({ select }: { select: (params: Record<string, string>) => unknown }) => {
      const params = useSyncExternalStore(
        (listener) => {
          mocks.routeListeners.add(listener);
          return () => {
            mocks.routeListeners.delete(listener);
          };
        },
        () => mocks.params,
      );
      return select(params);
    },
  };
});
vi.mock("../../environments/primary", () => ({
  usePrimaryEnvironmentId: () => mocks.primaryEnvironmentId,
  readPrimaryEnvironmentDescriptor: () => ({ environmentId: mocks.primaryEnvironmentId }),
  getPrimaryKnownEnvironment: () => null,
}));
vi.mock("../../env", () => ({ isElectron: true }));
vi.mock("../sidebar/ContentSidebarNewChatButton", async () => {
  const { SidebarNewChatButton } = await import("../sidebar/SidebarNewChatButton");
  return {
    ContentSidebarNewChatButton: () => <SidebarNewChatButton onClick={mocks.newChat} />,
  };
});
vi.mock("../../environments/workspaceData", () => ({
  // Only expose the sidebar catalog needed to classify a linked chat. Keep
  // the layout disconnected from real transcripts and server subscriptions.
  useWorkspaceSidebarThreads: () => mocks.sidebarThreads,
}));
vi.mock("../../store", () => ({
  useStore: (selector: (state: object) => unknown) => selector({}),
  selectEnvironmentState: () => mocks.environment,
  selectThreadByRef: () => undefined,
}));
vi.mock("../../composerDraftStore", () => ({
  DraftId: { make: (value: string) => value },
  finalizePromotedDraftThreadByRef: vi.fn(),
  useComposerDraftStore: (selector: (state: typeof mocks.composer) => unknown) =>
    selector(mocks.composer),
}));
vi.mock("../ChatView.logic", () => ({ threadHasStarted: () => false }));
vi.mock("../../uiStateStore", async () => {
  const { create } = await import("zustand");
  return {
    useUiStateStore: create(() => ({
      sessionRailDocked: true,
      pinnedThreadKeys: new Set<string>(),
      threadLastVisitedAtById: {},
    })),
  };
});
vi.mock("../../commandPaletteStore", () => ({
  useCommandPaletteStore: { getState: () => ({ setOpen: mocks.palette }) },
}));
// The real transport reads authentication and tracing configuration. Keep
// the Desk fixture disconnected and exercise its confirmation through the
// same environment-scoped preview method used by the tab menu.
vi.mock("../../environmentApi", () => ({
  readEnvironmentApi: (id: string) =>
    id === "workspace-fixture"
      ? { orchestration: { previewThreadDeletion: mocks.previewDeletion } }
      : undefined,
}));
vi.mock("../../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: mocks.showMenu },
    dialogs: { confirm: mocks.confirm },
    shell: { openInEditor: mocks.openInEditor, openTerminal: mocks.openTerminal },
  }),
  ensureLocalApi: () => ({
    contextMenu: { show: mocks.showMenu },
    dialogs: { confirm: mocks.confirm },
    persistence: {},
  }),
}));
vi.mock("../../hooks/useThreadActions", () => ({
  useThreadActions: () => ({
    archiveThreadWithUndo: mocks.archive,
    moveThreadToTrash: mocks.recycle,
    deleteThread: mocks.delete,
    hardDeleteThread: mocks.hardDelete,
    duplicateThread: mocks.duplicate,
  }),
}));
// The fixture owns device preferences as well as the catalog. Deliberately
// deliver them independently to exercise a delayed desktop settings read.
vi.mock("../../hooks/devicePreferencesState", () => ({
  useDevicePreferencesHydrated: () => mocks.preferencesReady,
}));
vi.mock("../../hooks/useSettings", async () => {
  const { DEFAULT_UNIFIED_SETTINGS } = await import("@cafecode/contracts/settings");
  return {
    getClientSettings: () => ({ ...DEFAULT_UNIFIED_SETTINGS, ...mocks.settings }),
    useSettings: (select: (settings: typeof DEFAULT_UNIFIED_SETTINGS) => unknown) =>
      select({ ...DEFAULT_UNIFIED_SETTINGS, ...mocks.settings }),
  };
});
vi.mock("../../threadRename", () => ({ renameThread: mocks.rename }));
vi.mock("../ui/toast", () => ({
  toastManager: { add: vi.fn() },
  stackedThreadToast: (value: unknown) => value,
}));
vi.mock("../../lib/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/utils")>()),
  cn: (...values: unknown[]) => values.flat().filter(Boolean).join(" "),
  newCommandId: () => "fixture-command",
  newThreadId: () => "fixture-duplicate-thread",
  isMacPlatform: () => mocks.macPlatform,
}));
vi.mock("./useDeskTabMetadata", () => {
  const projectName = "Fixture project";
  const metadata = (target: ThreadRouteTarget) => ({
    title: target.kind === "server" ? `Chat ${target.threadRef.threadId}` : "New chat",
    projectName,
    threadRef: target.kind === "server" ? target.threadRef : null,
    working: false,
    canDuplicate: target.kind === "server",
    canMove: target.kind === "server",
    attention: false,
    exists: true,
    status: mocks.tabStatus,
  });
  return {
    useDeskTabMetadata: metadata,
    readDeskTabMetadata: metadata,
    readDeskTabOpenContext: (target: ThreadRouteTarget) => ({
      environmentId:
        target.kind === "server" ? target.threadRef.environmentId : mocks.primaryEnvironmentId,
      cwd: target.kind === "server" ? `/fixture/${target.threadRef.threadId}` : null,
    }),
  };
});
vi.mock("../../rpc/serverState", () => ({
  useServerAvailableEditors: () => ["vscode", "file-manager"],
  useServerTerminal: () => ({ available: true, label: "Terminal" }),
}));
vi.mock("../../localCapabilities", () => ({
  getLocalShellCapabilities: () => ({ canOpenLocalEditor: true, canOpenLocalTerminal: true }),
}));
vi.mock("../../editorOpenOptions", () => ({
  resolveEditorOpenOptions: () => [{ value: "vscode", label: "VS Code" }],
}));
vi.mock("../../editorPreferences", () => ({
  usePreferredEditor: () => ["vscode", vi.fn()],
}));
vi.mock("../NoActiveThreadState", () => ({
  // Render the Desk-supplied actions so the empty-state controls stay testable.
  NoActiveThreadState: (props: { secondaryActions?: import("react").ReactNode }) => (
    <div>
      <p>No active chat</p>
      {props.secondaryActions}
    </div>
  ),
}));
vi.mock("../ChatView", async () => {
  const { useChatPane } = await import("../../chatPaneContext");
  const { ContentSidebarTriggerWithUnreadDot } = await import("../sidebar/unseenCompletions");
  return {
    default: function FixtureChatView({
      threadId,
      draftId,
      navigationSlot,
      navigationShowsTitle,
    }: {
      threadId: string;
      draftId?: string;
      navigationSlot?: (controls: import("react").ReactNode) => import("react").ReactNode;
      navigationShowsTitle?: boolean;
    }) {
      const pane = useChatPane();
      return (
        <div
          className="flex min-h-0 flex-1 flex-col"
          data-mock-chat={threadId}
          data-mock-draft={draftId}
          data-pane-active={pane.active}
          data-pane-visible={pane.visible}
        >
          {navigationSlot?.(
            <>
              {mocks.showSidebarTrigger ? <ContentSidebarTriggerWithUnreadDot /> : null}
              {navigationShowsTitle ? <h2 data-chat-header-title>Chat {threadId}</h2> : null}
            </>,
          )}
          <div className="p-3">
            <p>Existing chat {threadId}</p>
            <button
              type="button"
              aria-label={`Toggle rail ${threadId}`}
              aria-pressed={pane.sessionRailDocked === true}
              onClick={() => pane.onSessionRailDockedChange?.(!pane.sessionRailDocked)}
            >
              Rail
            </button>
            <label>
              Existing composer {threadId}
              <textarea aria-label={`Existing composer ${threadId}`} />
            </label>
          </div>
        </div>
      );
    },
  };
});

const environmentId = EnvironmentId.make("workspace-fixture");
const target = (id: string): ThreadRouteTarget => ({
  kind: "server",
  threadRef: { environmentId, threadId: ThreadId.make(id) },
});
const key = (id: string) => deskTabKey(target(id));
beforeEach(async () => {
  selectWorkspaceEnvironment(null);
  await page.viewport(1440, 900);
  useDeskStore.setState({
    desk: createDeskState(environmentId),
    draftEditors: {},
    activeDraftId: null,
    openPolicy: "tabs",
  });
  mocks.params = {};
  mocks.primaryEnvironmentId = environmentId;
  mocks.macPlatform = false;
  mocks.showSidebarTrigger = false;
  mocks.settings = {};
  mocks.preferencesReady = true;
  mocks.sidebarThreads = [];
  mocks.newChat.mockClear();
  mocks.openInEditor.mockClear();
  mocks.openTerminal.mockClear();
  mocks.composer.draftThreadsByThreadKey = {};
  mocks.environment = {
    bootstrapComplete: true,
    threadShellById: Object.fromEntries(
      ["one", "two", "three"].map((id) => [id, { id, archivedAt: null }]),
    ),
  };
  mocks.showMenu.mockReset();
  mocks.showMenu.mockResolvedValue(undefined);
  mocks.navigate.mockReset();
  mocks.navigate.mockImplementation(async (options) => {
    mocks.params = options.params ?? {};
    for (const notify of mocks.routeListeners) notify();
  });
  mocks.rename.mockClear();
  mocks.archive.mockClear();
  mocks.recycle.mockClear();
  mocks.delete.mockClear();
  mocks.hardDelete.mockClear();
  mocks.duplicate.mockReset().mockResolvedValue(undefined);
  mocks.confirm.mockClear();
  mocks.previewDeletion.mockClear();
  mocks.palette.mockClear();
});
let restoreFixture: ReturnType<typeof createScopedBrowserRender> | undefined;
afterEach(async () => {
  await restoreFixture?.cleanup();
  restoreFixture = undefined;
  selectWorkspaceEnvironment(null);
  localStorage.removeItem("cafe-code:desk:v1:remote-workspace-fixture");
  useDeskStore.setState({
    desk: createDeskState(),
    draftEditors: {},
    activeDraftId: null,
    openPolicy: "tabs",
  });
  localStorage.removeItem(`cafe-code:desk:v1:${environmentId}`);
});

async function setup(ids = ["one", "two", "three"]) {
  ids.forEach((id) => useDeskStore.getState().dispatch({ type: "open", target: target(id) }));
  const host = document.createElement("div");
  host.style.width = "100%";
  document.body.append(host);
  const screen = await render(
    <SidebarProvider defaultOpen={false}>
      <DeskWorkspace />
    </SidebarProvider>,
    { container: host },
  );
  return {
    screen,
    host,
    async cleanup() {
      await screen.unmount();
      host.remove();
    },
  };
}

function deferMenu() {
  let resolveMenu!: (choice: string | undefined) => void;
  const result = new Promise<string | undefined>((resolve) => {
    resolveMenu = resolve;
  });
  mocks.showMenu.mockImplementationOnce(() => result);
  return async (choice: string | undefined) => {
    resolveMenu(choice);
    // Observe the continuation and the React commit it can schedule. This is
    // a browser frame boundary, not a retry of the action under test.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  };
}

/** PointerSensor needs an activation move and a subsequent measured move.
 * Playwright's generic HTML drag helper can jump directly to mouseup before
 * React publishes the activated droppable registry. Send real Chromium input
 * with frame boundaries, preserving the same pointer path as a user drag.
 */
async function dragPointer(
  source: Element,
  destination: { x: number; y: number },
  whileDragging?: (moveTo: (point: { x: number; y: number }) => Promise<void>) => Promise<void>,
) {
  const rect = source.getBoundingClientRect();
  const start = browserPoint({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
  const end = browserPoint(destination);
  const input: CDPSession = cdp();
  let releasePoint = end;
  let releaseRequired = false;
  const moveTo = async (point: { x: number; y: number }) => {
    releasePoint = browserPoint(point);
    await input.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      ...releasePoint,
      button: "left",
      buttons: 1,
    });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  };
  await input.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...start });
  try {
    // Acquire cleanup responsibility before awaiting this fixture's native
    // press: a failed response does not prove Chromium never applied it.
    // Press preparation and its first frame must therefore share the same
    // finalizer as the subsequent movement and assertions.
    releaseRequired = true;
    await input.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      ...start,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    // Pointer down can activate the source pane. Let that ordinary React update
    // settle before crossing the activation threshold, as a physical drag does.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    for (let step = 1; step <= 8; step += 1) {
      await input.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: start.x + ((end.x - start.x) * step) / 8,
        y: start.y + ((end.y - start.y) * step) / 8,
        button: "left",
        buttons: 1,
      });
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    await whileDragging?.(moveTo);
  } finally {
    if (releaseRequired) {
      await input.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        ...releasePoint,
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
      // dnd-kit intentionally suppresses clicks for 50ms after pointer release.
      // Let that documented sensor teardown finish before the next interaction
      // or test, instead of falsely treating the suppressed click as a UI bug.
      await new Promise<void>((resolve) => setTimeout(resolve, 75));
    }
  }
}

function expectInsertionSlot(host: HTMLElement, strip: Element, index: number) {
  const markers = host.querySelectorAll<HTMLElement>("[data-desk-insertion-index]");
  expect(markers).toHaveLength(1);
  const marker = markers[0]!;
  expect(strip.contains(marker)).toBe(true);
  expect(marker.dataset.deskInsertionIndex).toBe(String(index));
  // Reordering is distinct from moving/splitting a pane. Assert the feedback
  // before release: checking only final order missed the misleading rectangle.
  expect(host.querySelector(".desk-drop-hint")).toBeNull();
  const markerBounds = marker.getBoundingClientRect();
  const stripBounds = strip.getBoundingClientRect();
  expect(markerBounds.left).toBeGreaterThanOrEqual(stripBounds.left - 2);
  expect(markerBounds.right).toBeLessThanOrEqual(stripBounds.right + 2);
}

function rootDeskSplit() {
  const layout = useDeskStore.getState().desk.layout;
  if (layout.kind !== "split") throw new Error("Expected a split fixture layout");
  return layout;
}

function expectUsablePanes(host: HTMLElement, count: number) {
  const panes = host.querySelectorAll(".desk-pane");
  expect(panes).toHaveLength(count);
  for (const pane of panes) {
    const bounds = pane.getBoundingClientRect();
    // CSS layout rounds fractional percentages to physical layout units. The
    // tolerance is below one CSS pixel, not permission to hide a small pane.
    expect(bounds.width).toBeGreaterThanOrEqual(379.9);
    expect(bounds.height).toBeGreaterThanOrEqual(279.9);
  }
}

describe("Desk workspace navigation chrome", () => {
  it.for([true, false])(
    "applies the reviewed provider history choice (%s) to the clicked chat",
    async (include, context) => {
      const fixture = createScopedBrowserRender(context);
      restoreFixture = fixture;
      for (const id of ["one", "two"])
        useDeskStore.getState().dispatch({ type: "open", target: target(id) });
      const screen = await fixture.render(
        <SidebarProvider defaultOpen={false}>
          <DeskWorkspace />
          <ConfirmDialogHost />
        </SidebarProvider>,
      );
      mocks.showMenu.mockResolvedValueOnce("delete-forever");
      await fixture.run(() =>
        screen.getByRole("tab", { name: "Chat one", exact: true }).click({ button: "right" }),
      );
      const toggle = page.getByRole("switch", { name: "Also delete provider history" });
      await expect.element(toggle).toBeChecked();
      expect(mocks.previewDeletion).toHaveBeenCalledExactlyOnceWith({
        threadId: "one",
        trashCommandId: "fixture-command",
      });
      expect(mocks.delete).not.toHaveBeenCalled();
      expect(mocks.hardDelete).not.toHaveBeenCalled();
      if (!include) {
        await fixture.run(() => toggle.click());
        await expect.element(toggle).not.toBeChecked();
      }
      await fixture.run(() =>
        page.getByRole("button", { name: "Delete permanently", exact: true }).click(),
      );
      const ref = { environmentId, threadId: "one" };
      await expect.poll(() => mocks.hardDelete.mock.calls.length).toBe(1);
      expect(mocks.hardDelete).toHaveBeenCalledExactlyOnceWith(
        ref,
        include ? { confirm: false, historyTicket: "reviewed-session" } : { confirm: false },
      );
      if (include)
        expect(mocks.delete).toHaveBeenCalledExactlyOnceWith(ref, {
          trashCommandId: "fixture-command",
        });
      else expect(mocks.delete).toHaveBeenCalledExactlyOnceWith(ref);
      expect(mocks.confirm).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "isolates an inactive pane and restores the exact split with tab bar %s",
    async (showDeskTabs) => {
      mocks.settings = { deskEnabled: true, showDeskTabs };
      const { dispatch } = useDeskStore.getState();
      dispatch({ type: "sidebarMode", mode: "desk" });
      const { screen, host, cleanup } = await setup(["one", "two"]);
      try {
        dispatch({ type: "split", tabKey: key("two"), targetGroupId: "g1", edge: "right" });
        const main = screen.getByRole("region", { name: "Main chat group" });
        await main.getByRole("button", { name: "Focus this chat" }).click();
        await expect.element(screen.getByRole("heading", { name: "Chat one" })).toBeVisible();
        expect(host.querySelectorAll(".desk-pane")).toHaveLength(1);
        expect(host.querySelector('[role="tablist"]')).toBeNull();
        expect(useDeskStore.getState().desk.activeGroupId).toBe("g2");
        await screen.getByRole("button", { name: "Exit Focus" }).click();
        await expect.element(screen.getByText("Existing chat two")).toBeVisible();
        expect(host.querySelectorAll(".desk-pane")).toHaveLength(2);
        expect(Boolean(host.querySelector('[role="tablist"]'))).toBe(showDeskTabs);
        expect(useDeskStore.getState().desk.activeGroupId).toBe("g2");
        await expect.poll(() => mocks.params.threadId).toBe("two");
      } finally {
        await cleanup();
      }
    },
  );

  it("keeps the chat selected through Maximize group when a hidden editor's first send completes", async () => {
    const draftId = DraftId.make("sending-editor");
    const draft = {
      environmentId,
      threadId: "three",
      projectId: null,
      promotedTo: { environmentId, threadId: "three" },
    };
    mocks.composer.draftThreadsByThreadKey = { [draftId]: draft };
    for (const id of ["one", "two"])
      useDeskStore.getState().dispatch({ type: "open", target: target(id) });
    useDeskStore.getState().dispatch({
      type: "split",
      tabKey: key("two"),
      targetGroupId: "g1",
      edge: "right",
    });
    useDeskStore.getState().showDraftEditor(draftId, "g2");
    mocks.params = { draftId };
    const { screen, host, cleanup } = await setup([]);
    try {
      await expect
        .element(screen.getByRole("textbox", { name: "Existing composer three" }))
        .toBeVisible();
      const editor = useDeskStore.getState().draftEditors[draftId];
      mocks.showMenu.mockResolvedValueOnce("focus");
      await screen.getByRole("tab", { name: "Chat one", exact: true }).click({ button: "right" });
      expect(mocks.showMenu.mock.lastCall?.[0]).toContainEqual({
        id: "focus",
        label: "Maximize group",
        disabled: false,
      });
      await vi.waitFor(() => {
        expect(useDeskStore.getState().activeDraftId).toBeNull();
        expect(useDeskStore.getState().desk.activeGroupId).toBe("g1");
        expect(useDeskStore.getState().desk.focusedGroupId).toBe("g1");
        expect(mocks.params).toEqual({ environmentId, threadId: "one" });
      });
      expect(useDeskStore.getState().draftEditors[draftId]).toBe(editor);
      const hiddenComposer = host.querySelector<HTMLTextAreaElement>(
        '[data-mock-draft="sending-editor"] textarea',
      );
      expect(hiddenComposer).not.toBeNull();
      expect(hiddenComposer?.closest("[hidden][inert]")).not.toBeNull();
      expect(mocks.composer.draftThreadsByThreadKey[draftId]).toBe(draft);
      const navigations = mocks.navigate.mock.calls.length;
      // Model the first-send ownership handoff to the canonical saved chat.
      mocks.composer.draftThreadsByThreadKey = {};
      expect(
        useDeskStore.getState().promoteDraftEditor(draftId, {
          environmentId,
          threadId: ThreadId.make("three"),
        }),
      ).toBe(true);
      await vi.waitFor(() => {
        expect(useDeskStore.getState().desk.groups.g2?.tabs).toContain(key("three"));
        expect(useDeskStore.getState().desk.groups.g2?.activeTabKey).toBe(key("two"));
        expect(useDeskStore.getState().desk.groups.g1?.activeTabKey).toBe(key("one"));
        expect(useDeskStore.getState().desk.activeGroupId).toBe("g1");
        expect(useDeskStore.getState().desk.focusedGroupId).toBe("g1");
        expect(mocks.params).toEqual({ environmentId, threadId: "one" });
        expect(
          host.querySelector('[data-mock-chat="one"][data-pane-active="true"]'),
        ).not.toBeNull();
      });
      expect(mocks.navigate.mock.calls).toHaveLength(navigations);
      expect(useDeskStore.getState().draftEditors[draftId]).toBeUndefined();
    } finally {
      await cleanup();
    }
  });

  it("renders the standalone editor without an open-chat tab from a saved Desk", async () => {
    const draftId = DraftId.make("standalone-editor");
    const draft = { environmentId, threadId: "future-chat", projectId: null };
    mocks.composer.draftThreadsByThreadKey = { [draftId]: draft };
    mocks.params = { draftId };
    const { host, cleanup } = await setup(["one"]);
    try {
      await vi.waitFor(() => {
        expect(useDeskStore.getState().activeDraftId).toBe(draftId);
        expect(useDeskStore.getState().desk.sidebarMode).toBe("projects");
        expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([key("one")]);
        expect(
          host.querySelector('[data-mock-draft="standalone-editor"][data-pane-active="true"]'),
        ).not.toBeNull();
        expect(
          Array.from(host.querySelectorAll<HTMLElement>("[data-desk-tab-key]")).some(
            (tab) => tab.dataset.deskTabKey === deskTabKey({ kind: "draft", draftId }),
          ),
        ).toBe(false);
      });
      const composer = host.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Existing composer future-chat"]',
      );
      expect(composer).not.toBeNull();
      composer!.focus();
      expect(useDeskStore.getState().activeDraftId).toBe(draftId);
      expect(mocks.composer.draftThreadsByThreadKey[draftId]).toBe(draft);
      const tab = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-desk-tab-key]")).find(
        (button) => button.dataset.deskTabKey === key("one"),
      );
      await userEvent.click(tab!);
      await vi.waitFor(() => {
        expect(useDeskStore.getState().activeDraftId).toBeNull();
        expect(
          host.querySelector('[data-mock-chat="one"][data-pane-active="true"]'),
        ).not.toBeNull();
      });
      expect(mocks.composer.draftThreadsByThreadKey[draftId]).toBe(draft);
    } finally {
      await cleanup();
    }
  });

  it("keeps a hidden queue host when the last-selected server candidate still belongs to a pending draft", async () => {
    const pendingDraft = {
      environmentId,
      threadId: "draft-local-one",
      promotedTo: { environmentId, threadId: "one" },
    };
    const { host, cleanup } = await setup(["one"]);
    try {
      useDeskStore.getState().dispatch({ type: "closeAll" });
      await vi.waitFor(() =>
        expect(
          host.querySelector('[data-mock-chat="one"][data-pane-visible="false"]'),
        ).not.toBeNull(),
      );
      mocks.composer.draftThreadsByThreadKey = { pending: pendingDraft };
      // Synthetic catalog updates are observed on the next ordinary render.
      useDeskStore.getState().dispatch({ type: "sidebarMode", mode: "desk" });
      await vi.waitFor(() => {
        expect(host.querySelectorAll("[data-mock-chat]")).toHaveLength(1);
        const owner = host.querySelector('[data-mock-draft="pending"]');
        expect(owner).not.toBeNull();
        expect(owner?.getAttribute("data-pane-visible")).toBe("false");
        expect(owner?.getAttribute("data-pane-active")).toBe("false");
        expect(owner?.closest("[hidden][inert]")).not.toBeNull();
        expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([]);
      });
    } finally {
      await cleanup();
    }
  });

  it("drags the first tab after the last tab through the real pointer sensor", async () => {
    const { screen, host, cleanup } = await setup();
    try {
      const source = screen.getByRole("tab", { name: "Chat one", exact: true });
      const cell = screen
        .getByRole("tab", { name: "Chat three", exact: true })
        .element()
        .closest(".desk-tab-cell")!;
      const box = cell.getBoundingClientRect();
      await dragPointer(
        source.element(),
        { x: box.left + box.width * 0.65, y: box.top + box.height / 2 },
        async () => {
          await vi.waitFor(() =>
            expectInsertionSlot(
              host,
              screen.getByRole("tablist", { name: "Main tabs" }).element(),
              3,
            ),
          );
        },
      );
      await vi.waitFor(() =>
        expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([
          key("two"),
          key("three"),
          key("one"),
        ]),
      );
      expect(host.querySelector("[data-desk-insertion-index]")).toBeNull();
      expect(deskGroupIds(useDeskStore.getState().desk.layout)).toEqual(["g1"]);
    } finally {
      await cleanup();
    }
  });

  it("updates before/after slots within one hovered tab and reorders in the middle", async () => {
    const { screen, host, cleanup } = await setup();
    try {
      const strip = screen.getByRole("tablist", { name: "Main tabs" }).element();
      const cell = screen
        .getByRole("tab", { name: "Chat two", exact: true })
        .element()
        .closest(".desk-tab-cell")!;
      const box = cell.getBoundingClientRect();
      const before = { x: box.left + box.width * 0.25, y: box.top + box.height / 2 };
      const after = { x: box.left + box.width * 0.75, y: before.y };
      await dragPointer(
        screen.getByRole("tab", { name: "Chat one", exact: true }).element(),
        before,
        async (moveTo) => {
          await vi.waitFor(() => expectInsertionSlot(host, strip, 1));
          const firstBoundary = host
            .querySelector<HTMLElement>("[data-desk-insertion-index]")!
            .getBoundingClientRect().left;
          // The target ID does not change across its midpoint. Both the slot
          // and final move must follow the new side without an onDragOver.
          await moveTo(after);
          await vi.waitFor(() => {
            expectInsertionSlot(host, strip, 2);
            expect(
              host
                .querySelector<HTMLElement>("[data-desk-insertion-index]")!
                .getBoundingClientRect().left,
            ).toBeGreaterThan(firstBoundary);
          });
          await moveTo(before);
          await vi.waitFor(() => expectInsertionSlot(host, strip, 1));
          await moveTo(after);
          await vi.waitFor(() => expectInsertionSlot(host, strip, 2));
        },
      );
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([
        key("two"),
        key("one"),
        key("three"),
      ]);
      expect(deskGroupIds(useDeskStore.getState().desk.layout)).toEqual(["g1"]);
      expect(host.querySelector("[data-desk-insertion-index]")).toBeNull();
      expect(host.querySelector(".desk-drop-hint")).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("inserts into another group's tab strip without creating a split", async () => {
    const { screen, host, cleanup } = await setup();
    try {
      mocks.showMenu.mockResolvedValueOnce("split-right");
      await screen.getByRole("button", { name: "Main tab actions" }).click();
      const strip = screen.getByRole("tablist", { name: "Group 2 tabs" }).element();
      const box = screen
        .getByRole("tab", { name: "Chat three", exact: true })
        .element()
        .closest(".desk-tab-cell")!
        .getBoundingClientRect();
      await dragPointer(
        screen.getByRole("tab", { name: "Chat one", exact: true }).element(),
        { x: box.left + box.width * 0.25, y: box.top + box.height / 2 },
        async () => {
          await vi.waitFor(() => expectInsertionSlot(host, strip, 0));
        },
      );
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([key("two")]);
      expect(useDeskStore.getState().desk.groups.g2?.tabs).toEqual([key("one"), key("three")]);
      expect(deskGroupIds(useDeskStore.getState().desk.layout)).toEqual(["g1", "g2"]);
      expect(host.querySelector("[data-desk-insertion-index]")).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("clears an insertion slot on Escape without moving the tab", async () => {
    const { screen, host, cleanup } = await setup();
    try {
      host.style.width = "calc(100% - 180px)";
      const strip = screen.getByRole("tablist", { name: "Main tabs" }).element();
      const box = screen
        .getByRole("tab", { name: "Chat two", exact: true })
        .element()
        .closest(".desk-tab-cell")!
        .getBoundingClientRect();
      const before = useDeskStore.getState().desk.groups.g1?.tabs;
      await dragPointer(
        screen.getByRole("tab", { name: "Chat one", exact: true }).element(),
        { x: box.left + box.width * 0.75, y: box.top + box.height / 2 },
        async () => {
          await vi.waitFor(() => expectInsertionSlot(host, strip, 2));
          await userEvent.keyboard("{Escape}");
          await vi.waitFor(() => {
            expect(host.querySelector("[data-desk-insertion-index]")).toBeNull();
            expect(host.querySelector(".desk-drop-hint")).toBeNull();
          });
        },
      );
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual(before);
      expect(deskGroupIds(useDeskStore.getState().desk.layout)).toEqual(["g1"]);
    } finally {
      await cleanup();
    }
  });

  it("keeps insertion slots aligned after overflow scrolling", async () => {
    const ids = Array.from({ length: 12 }, (_, index) => `overflow-${index}`);
    mocks.environment.threadShellById = Object.fromEntries(
      ids.map((id) => [id, { id, archivedAt: null }]),
    );
    const { screen, host, cleanup } = await setup(ids);
    try {
      host.style.width = "680px";
      const strip = screen.getByRole("tablist", { name: "Main tabs" }).element() as HTMLElement;
      const source = screen.getByRole("tab", { name: "Chat overflow-11", exact: true }).element();
      // Resizing the fixture schedules the same selected-tab reveal as the
      // real UI. Wait for that observer before measuring a physical gesture;
      // a positive old scroll offset alone does not mean the source is visible.
      await vi.waitFor(() => {
        expect(strip.scrollLeft).toBeGreaterThan(0);
        const sourceBounds = source.getBoundingClientRect();
        const viewport = strip.getBoundingClientRect();
        expect(sourceBounds.left).toBeGreaterThanOrEqual(viewport.left);
        expect(sourceBounds.right).toBeLessThanOrEqual(viewport.right + 1);
      });
      const targetCell = screen
        .getByRole("tab", { name: "Chat overflow-10", exact: true })
        .element()
        .closest(".desk-tab-cell")!;
      const box = targetCell.getBoundingClientRect();
      await dragPointer(
        source,
        { x: box.left + box.width * 0.25, y: box.top + box.height / 2 },
        async (moveTo) => {
          await vi.waitFor(() => expectInsertionSlot(host, strip, 10));
          // Scroll during the active drag. dnd-kit's measured tab rectangles
          // follow the scroll; the raw pointer must not gain its scroll delta.
          strip.scrollLeft -= 40;
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const shifted = targetCell.getBoundingClientRect();
          await moveTo({
            x: shifted.left + shifted.width * 0.25,
            y: shifted.top + shifted.height / 2,
          });
          await vi.waitFor(() => {
            expectInsertionSlot(host, strip, 10);
            const marker = host
              .querySelector<HTMLElement>("[data-desk-insertion-index]")!
              .getBoundingClientRect();
            expect(Math.abs(marker.left - targetCell.getBoundingClientRect().left)).toBeLessThan(3);
          });
        },
      );
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual(
        [...ids.slice(0, 10), ids[11]!, ids[10]!].map(key),
      );
      expect(deskGroupIds(useDeskStore.getState().desk.layout)).toEqual(["g1"]);
      expect(host.querySelector("[data-desk-insertion-index]")).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it.for([
    {
      label: "Desk enabled (keeps italic preview styling)",
      deskEnabled: true,
      openPolicy: "tabs" as const,
      expectedPreviewAttr: "true",
      expectedFontStyle: "italic",
    },
    {
      label: "Desk disabled (uses normal title styling in single-view mode)",
      deskEnabled: false,
      openPolicy: "single" as const,
      expectedPreviewAttr: "false",
      expectedFontStyle: "normal",
    },
  ])(
    "styles hidden-tab preview titles with $label",
    async ({ deskEnabled, openPolicy, expectedPreviewAttr, expectedFontStyle }, context) => {
      const fixture = createScopedBrowserRender(context);
      restoreFixture = fixture;
      mocks.settings = { deskEnabled, showDeskTabs: false };
      useDeskStore.getState().setOpenPolicy(openPolicy);
      useDeskStore.getState().dispatch({ type: "open", target: target("one"), preview: false });
      useDeskStore.getState().dispatch({ type: "open", target: target("two"), preview: true });
      const screen = await fixture.render(
        <SidebarProvider defaultOpen={false}>
          <DeskWorkspace />
        </SidebarProvider>,
      );
      const heading = screen.getByRole("heading", { name: "Chat two" });
      await expect.element(heading).toBeVisible();
      expect(useDeskStore.getState().desk.groups.g1?.previewTabKey).toBe(key("two"));
      const header = heading.element().closest<HTMLElement>(".desk-title-header");
      expect(header?.dataset.preview).toBe(expectedPreviewAttr);
      expect(getComputedStyle(heading.element()).fontStyle).toBe(expectedFontStyle);
    },
  );

  it("moves a tab to another pane center without accidentally splitting", async () => {
    const { screen, cleanup } = await setup();
    try {
      mocks.showMenu.mockResolvedValueOnce("split-right");
      await screen.getByRole("button", { name: "Main tab actions" }).click();
      const pane = screen.getByRole("region", { name: "Group 2 chat group" });
      await expect.element(pane).toBeVisible();
      const box = pane.element().getBoundingClientRect();
      await dragPointer(screen.getByRole("tab", { name: "Chat one", exact: true }).element(), {
        x: box.left + box.width / 2,
        y: box.top + box.height / 2,
      });
      await vi.waitFor(() =>
        expect(useDeskStore.getState().desk.groups.g2?.tabs).toEqual([key("three"), key("one")]),
      );
      expect(deskGroupIds(useDeskStore.getState().desk.layout)).toEqual(["g1", "g2"]);
    } finally {
      await cleanup();
    }
  });

  it("splits at a pane edge through pointer dragging", async () => {
    const { screen, cleanup } = await setup();
    try {
      const pane = screen.getByRole("region", { name: "Main chat group" });
      const box = pane.element().getBoundingClientRect();
      await dragPointer(screen.getByRole("tab", { name: "Chat one", exact: true }).element(), {
        x: box.left + 5,
        y: box.top + box.height / 2,
      });
      await vi.waitFor(() =>
        expect(deskGroupIds(useDeskStore.getState().desk.layout)).toEqual(["g2", "g1"]),
      );
      expect(useDeskStore.getState().desk.groups.g2?.tabs).toEqual([key("one")]);
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([key("two"), key("three")]);
    } finally {
      await cleanup();
    }
  });

  it("clears the preview and does not move a tab when released outside the workspace", async () => {
    const { screen, host, cleanup } = await setup();
    try {
      // Leave room for a real pointer outside the pane but still in the page.
      // The dragged tab rectangle still overlaps the pane there, which must
      // never substitute for an actual pointer hit.
      host.style.width = "calc(100% - 180px)";
      const pane = screen.getByRole("region", { name: "Main chat group" });
      const box = pane.element().getBoundingClientRect();
      const before = useDeskStore.getState().desk.groups.g1?.tabs;
      await dragPointer(
        screen.getByRole("tab", { name: "Chat one", exact: true }).element(),
        { x: box.left + box.width / 2, y: box.top + box.height / 2 },
        async (moveTo) => {
          await vi.waitFor(() => expect(host.querySelector(".desk-drop-hint")).not.toBeNull());
          await moveTo({ x: box.right + 8, y: box.top + box.height / 2 });
          await vi.waitFor(() => expect(host.querySelector(".desk-drop-hint")).toBeNull());
        },
      );
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual(before);
      expect(deskGroupIds(useDeskStore.getState().desk.layout)).toEqual(["g1"]);
    } finally {
      await cleanup();
    }
  });

  it("retains the newest tab selection while an older route echo arrives", async () => {
    const { screen, cleanup } = await setup();
    const pending: Array<{ params: Record<string, string>; finish: () => void }> = [];
    try {
      await vi.waitFor(() => expect(mocks.params.threadId).toBe("three"));
      mocks.navigate.mockImplementation(
        (options) =>
          new Promise<void>((resolve) => {
            pending.push({ params: options.params ?? {}, finish: resolve });
          }),
      );
      await screen.getByRole("tab", { name: "Chat one", exact: true }).click();
      await screen.getByRole("tab", { name: "Chat two", exact: true }).click();
      // Route writes may be serialized; a second tab choice stays in Desk
      // state until the outstanding navigation echo is safely reconciled.
      await vi.waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(1));
      expect(useDeskStore.getState().desk.groups.g1?.activeTabKey).toBe(key("two"));
      const old = pending.find((entry) => entry.params.threadId === "one")!;
      mocks.params = old.params;
      for (const notify of mocks.routeListeners) notify();
      old.finish();
      await vi.waitFor(() =>
        expect(pending.some((entry) => entry.params.threadId === "two")).toBe(true),
      );
      expect(useDeskStore.getState().desk.groups.g1?.activeTabKey).toBe(key("two"));
      const latest = pending.find((entry) => entry.params.threadId === "two")!;
      mocks.params = latest.params;
      for (const notify of mocks.routeListeners) notify();
      latest.finish();
      await expect
        .element(screen.getByRole("tab", { name: "Chat two", exact: true }))
        .toHaveAttribute("aria-selected", "true");
    } finally {
      for (const entry of pending) entry.finish();
      await cleanup();
    }
  });

  it("does not prune on reconnect uncertainty and retires archived views only from an authoritative inventory", async () => {
    const { screen, host, cleanup } = await setup();
    try {
      await vi.waitFor(() => expect(mocks.params.threadId).toBe("three"));
      const saved = mocks.environment.threadShellById;
      mocks.environment = { bootstrapComplete: false, threadShellById: {} };
      mocks.params = { ...mocks.params };
      for (const notify of mocks.routeListeners) notify();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([
        key("one"),
        key("two"),
        key("three"),
      ]);
      mocks.environment = {
        bootstrapComplete: true,
        threadShellById: {
          ...saved,
          three: { id: "three", archivedAt: "2026-09-29T00:00:00.000Z" },
        },
      };
      mocks.params = { ...mocks.params };
      for (const notify of mocks.routeListeners) notify();
      await vi.waitFor(() =>
        expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([key("one"), key("two")]),
      );
      await expect
        .element(screen.getByRole("textbox", { name: "Existing composer two" }))
        .toBeVisible();
      expect(host.querySelector('[data-mock-chat="three"]')).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("unmounts old-environment panes immediately when the authenticated environment changes", async () => {
    const { host, cleanup } = await setup();
    try {
      await vi.waitFor(() => expect(mocks.params.threadId).toBe("three"));
      mocks.primaryEnvironmentId = "other-fixture";
      mocks.environment = { bootstrapComplete: false, threadShellById: {} };
      mocks.params = {};
      for (const notify of mocks.routeListeners) notify();
      await vi.waitFor(() =>
        expect(useDeskStore.getState().desk.environmentId).toBe("other-fixture"),
      );
      expect(host.querySelectorAll("[data-mock-chat]")).toHaveLength(0);
      expect(Object.keys(useDeskStore.getState().desk.targets)).toHaveLength(0);
    } finally {
      await cleanup();
      localStorage.removeItem("cafe-code:desk:v1:other-fixture");
    }
  });

  it("does not reopen a closed tab from its route echo and admits an explicit later deep link", async () => {
    const { screen, cleanup } = await setup();
    try {
      await vi.waitFor(() => expect(mocks.params.threadId).toBe("three"));
      await screen.getByRole("tab", { name: "Chat one", exact: true }).click();
      await vi.waitFor(() => expect(mocks.params.threadId).toBe("one"));
      await screen.getByRole("button", { name: "Close tab Chat one" }).click();
      await vi.waitFor(() => expect(mocks.params.threadId).toBe("two"));
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([key("two"), key("three")]);
      // A later independent history/deep-link change is different from the
      // expected navigation echo and is allowed to open that chat again.
      mocks.params = { environmentId, threadId: "one" };
      for (const notify of mocks.routeListeners) notify();
      await expect
        .element(screen.getByRole("tab", { name: "Chat one", exact: true }))
        .toBeVisible();
      expect(useDeskStore.getState().desk.groups.g1?.activeTabKey).toBe(key("one"));
      const tabs = useDeskStore.getState().desk.groups.g1?.tabs;
      mocks.params = { environmentId: "other-environment", threadId: "one" };
      for (const notify of mocks.routeListeners) notify();
      await vi.waitFor(() => expect(mocks.params.environmentId).toBe(environmentId));
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual(tabs);
    } finally {
      await cleanup();
    }
  });

  it("opens a linked subagent without adding a tab until explicitly pinned", async (context) => {
    const fixture = createScopedBrowserRender(context);
    restoreFixture = fixture;
    const groupId = ThreadGroupId.make("review");
    const createdAt = "2026-11-10T00:00:00.000Z";
    const owner: SidebarThreadSummary = {
      id: ThreadId.make("one"),
      environmentId,
      projectId: null,
      title: "Chat one",
      interactionMode: "default",
      session: null,
      createdAt,
      archivedAt: null,
      latestTurn: null,
      branch: null,
      worktreePath: null,
      latestUserMessageAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      ownedGroups: [{ id: groupId, title: "Review", createdAt }],
    };
    mocks.sidebarThreads = [
      owner,
      { ...owner, id: ThreadId.make("two"), title: "Chat two", ownedGroups: [], groupId },
    ];
    // Simulate a link from outside Desk. Even when ordinary chats open in
    // kept tabs, navigation must not silently pin an agent on the user's behalf.
    mocks.settings = { chatClickBehavior: "open" };
    mocks.preferencesReady = false;
    useDeskStore.getState().dispatch({ type: "open", target: target("one") });
    mocks.params = { environmentId, threadId: "two" };
    const screen = await fixture.render(
      <SidebarProvider defaultOpen={false}>
        <DeskWorkspace />
      </SidebarProvider>,
    );
    const parentTab = screen.getByRole("tab", { name: "Chat one", exact: true });
    const memberTab = screen.getByRole("tab", { name: "Chat two", exact: true });
    await expect.element(parentTab).toHaveAttribute("aria-selected", "true");
    expect(mocks.navigate).not.toHaveBeenCalled();
    mocks.preferencesReady = true;
    mocks.params = { ...mocks.params };
    for (const notify of mocks.routeListeners) notify();
    await expect.element(screen.getByText("Existing chat two", { exact: true })).toBeVisible();
    await expect.element(parentTab).toBeVisible();
    await expect.element(memberTab).not.toBeInTheDocument();
    expect(mocks.params.threadId).toBe("two");
    await fixture.run(() => screen.getByRole("button", { name: "Pin to tab bar" }).click());
    await expect.element(memberTab).toHaveAttribute("aria-selected", "true");
    await fixture.run(() => parentTab.click());
    await expect.element(screen.getByText("Existing chat one", { exact: true })).toBeVisible();
    await expect.element(memberTab).toBeVisible();
    const restored = hydrateDesk(serializeDesk(useDeskStore.getState().desk), environmentId);
    expect(restored.groups.g1?.tabs).toEqual([key("one"), key("two")]);
  });

  it("restores a current preview URL without making it a kept tab", async () => {
    const first = await setup(["one"]);
    useDeskStore.getState().dispatch({ type: "open", target: target("two"), preview: true });
    await expect
      .element(first.screen.getByRole("tab", { name: "Chat two", exact: true }))
      .toHaveAttribute("aria-selected", "true");
    await vi.waitFor(() => expect(mocks.params.threadId).toBe("two"));
    const saved = serializeDesk(useDeskStore.getState().desk);
    await first.cleanup();
    useDeskStore.setState({ desk: hydrateDesk(saved, environmentId) });
    const reopened = await setup([]);
    try {
      await expect
        .element(reopened.screen.getByRole("tab", { name: "Chat two", exact: true }))
        .toHaveAttribute("data-preview", "true");
      const persisted = hydrateDesk(serializeDesk(useDeskStore.getState().desk), environmentId);
      expect(persisted.groups.g1?.tabs).toEqual([key("one")]);
      expect(persisted.closed).toEqual([]);
    } finally {
      await reopened.cleanup();
    }
  });

  it("keeps active chat, route and composer focus when native right-click opens inactive tab one", async () => {
    const { screen, host, cleanup } = await setup();
    try {
      useDeskStore.getState().dispatch({
        type: "split",
        tabKey: key("three"),
        targetGroupId: "g1",
        edge: "right",
      });
      const composer = screen.getByRole("textbox", { name: "Existing composer three" });
      await composer.fill("Keep this group's unsent input");
      await expect.element(composer).toHaveFocus();
      await vi.waitFor(() => expect(mocks.params.threadId).toBe("three"));
      const before = useDeskStore.getState().desk;
      const finish = deferMenu();
      // This includes native pointerdown/mousedown/focus/contextmenu/up.
      // Dispatching contextmenu alone cannot reproduce the focus regression.
      await screen.getByRole("tab", { name: "Chat one", exact: true }).click({ button: "right" });
      expect(mocks.showMenu).toHaveBeenCalledOnce();
      expect(mocks.showMenu.mock.lastCall?.[0][0]).toEqual({
        id: "copy-thread-id",
        label: "Copy chat reference",
      });
      expect(useDeskStore.getState().desk).toBe(before);
      expect(mocks.params.threadId).toBe("three");
      await expect.element(composer).toHaveFocus();
      await expect.element(composer).toHaveValue("Keep this group's unsent input");
      expect(host.querySelector('[data-mock-chat="three"]')?.getAttribute("data-pane-active")).toBe(
        "true",
      );
      await finish(undefined);
      expect(useDeskStore.getState().desk).toBe(before);
      await expect.element(composer).toHaveFocus();
      // Ordinary pointer selection and keyboard pane focus still activate.
      await screen.getByRole("tab", { name: "Chat one", exact: true }).click();
      await vi.waitFor(() => expect(mocks.params.threadId).toBe("one"));
      (composer.element() as HTMLTextAreaElement).focus();
      await vi.waitFor(() => expect(mocks.params.threadId).toBe("three"));
    } finally {
      await cleanup();
    }
  });

  it("rejects delayed environment replacement menu action close even when group/chat IDs are reused", async () => {
    const { screen, cleanup } = await setup();
    const replacementEnvironment = EnvironmentId.make("menu-replacement-fixture");
    try {
      const finish = deferMenu();
      await screen.getByRole("button", { name: "Main tab actions", exact: true }).click();
      expect(mocks.showMenu).toHaveBeenCalledOnce();
      mocks.primaryEnvironmentId = replacementEnvironment;
      mocks.params = {};
      for (const notify of mocks.routeListeners) notify();
      await vi.waitFor(() =>
        expect(useDeskStore.getState().desk.environmentId).toBe(replacementEnvironment),
      );
      for (const id of ["one", "two", "three"]) {
        useDeskStore.getState().dispatch({
          type: "open",
          target: {
            kind: "server",
            threadRef: { environmentId: replacementEnvironment, threadId: ThreadId.make(id) },
          },
        });
      }
      await vi.waitFor(() => {
        expect(mocks.params.environmentId).toBe(replacementEnvironment);
        expect(mocks.params.threadId).toBe("three");
      });
      const replacement = useDeskStore.getState().desk;
      expect(replacement.groups.g1?.tabs).toHaveLength(3);
      await finish("close");
      expect(useDeskStore.getState().desk).toBe(replacement);
      await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
      expect(mocks.rename).not.toHaveBeenCalled();
      expect(mocks.archive).not.toHaveBeenCalled();
      expect(mocks.delete).not.toHaveBeenCalled();
    } finally {
      await cleanup();
      localStorage.removeItem(`cafe-code:desk:v1:${replacementEnvironment}`);
    }
  });

  it("rejects delayed close-group after the clicked tab changes group ownership", async () => {
    const { screen, cleanup } = await setup();
    try {
      useDeskStore.getState().dispatch({
        type: "split",
        tabKey: key("three"),
        targetGroupId: "g1",
        edge: "right",
      });
      await expect
        .element(screen.getByRole("region", { name: "Group 2 chat group" }))
        .toBeVisible();
      const finish = deferMenu();
      await screen.getByRole("tab", { name: "Chat one", exact: true }).click({ button: "right" });
      useDeskStore
        .getState()
        .dispatch({ type: "move", tabKey: key("one"), groupId: "g2", index: 1 });
      await vi.waitFor(() => expect(mocks.params.threadId).toBe("one"));
      const moved = useDeskStore.getState().desk;
      await finish("close-group");
      expect(useDeskStore.getState().desk).toBe(moved);
      expect(moved.groups.g1?.tabs).toEqual([key("two")]);
      expect(moved.groups.g2?.tabs).toEqual([key("three"), key("one")]);
    } finally {
      await cleanup();
    }
  });

  it("retires an older menu while allowing its same-layout successor to act", async () => {
    const { screen, cleanup } = await setup();
    try {
      const first = deferMenu();
      await screen.getByRole("button", { name: "Main tab actions", exact: true }).click();
      const second = deferMenu();
      await screen.getByRole("button", { name: "Main tab actions", exact: true }).click();
      const before = useDeskStore.getState().desk;
      await first("close-all");
      expect(useDeskStore.getState().desk).toBe(before);
      await second("session-rail");
      expect(useDeskStore.getState().desk.groups.g1?.sessionRailDocked).toBe(false);
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual(before.groups.g1?.tabs);
    } finally {
      await cleanup();
    }
  });

  it("does not let an unmounted workspace's menu act on an identical remount", async () => {
    const first = await setup();
    const finish = deferMenu();
    await first.screen.getByRole("button", { name: "Main tab actions", exact: true }).click();
    await first.cleanup();
    const second = await setup([]);
    try {
      const before = useDeskStore.getState().desk;
      await finish("close-all");
      expect(useDeskStore.getState().desk).toBe(before);
      await expect
        .element(second.screen.getByRole("tab", { name: "Chat three", exact: true }))
        .toBeVisible();
    } finally {
      await second.cleanup();
    }
  });

  it("rejects a group rename form after a same-environment layout reset", async () => {
    const { screen, cleanup } = await setup();
    try {
      mocks.showMenu.mockResolvedValueOnce("rename-group");
      await screen.getByRole("button", { name: "Main tab actions", exact: true }).click();
      const input = screen.getByRole("textbox", { name: "Group name" });
      await input.fill("Stale group name");
      // Equal persisted values do not prove the same owner incarnation.
      useDeskStore.setState({ desk: structuredClone(useDeskStore.getState().desk) });
      const replacement = useDeskStore.getState().desk;
      await screen.getByRole("button", { name: "Save", exact: true }).click();
      expect(useDeskStore.getState().desk).toBe(replacement);
      expect(replacement.groups.g1?.name).toBe("Main");
      await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
    } finally {
      await cleanup();
    }
  });

  it("keeps the x divider mounted across pointer and keyboard limits and permits reversing", async () => {
    const { screen, host, cleanup } = await setup();
    try {
      host.style.width = "1000px";
      mocks.showMenu.mockResolvedValueOnce("split-right");
      await screen.getByRole("button", { name: "Main tab actions" }).click();
      await screen.getByRole("button", { name: "Toggle rail three" }).click();
      await vi.waitFor(() => expectUsablePanes(host, 2));
      const separator = screen.getByRole("separator", { name: "Resize chat groups" });
      const divider = separator.element();
      const workspace = host.querySelector(".desk-workspace")!.getBoundingClientRect();
      const min = Math.max(0.2, 380 / workspace.width);
      const max = Math.min(0.8, 1 - 380 / workspace.width);
      const point = (ratio: number) => ({
        x: workspace.left + workspace.width * ratio,
        y: workspace.top + workspace.height * 0.5,
      });
      const groups = useDeskStore.getState().desk.groups;
      const targets = useDeskStore.getState().desk.targets;
      const composer = screen.getByRole("textbox", { name: "Existing composer three" });
      await composer.fill("Keep this unsent draft while resizing");
      const composerElement = composer.element();

      // One continuous captured drag crosses both limits, then comes back.
      // A disappearing separator would silently lose pointer capture and
      // make the return movement ineffective even if the final pane fit.
      await dragPointer(divider, point(0.01), async (moveTo) => {
        expect(rootDeskSplit().ratio).toBeCloseTo(min, 5);
        expectUsablePanes(host, 2);
        expect(separator.element()).toBe(divider);
        await moveTo(point(0.99));
        expect(rootDeskSplit().ratio).toBeCloseTo(max, 5);
        expectUsablePanes(host, 2);
        expect(separator.element()).toBe(divider);
        await moveTo(point(0.5));
        expect(rootDeskSplit().ratio).toBeCloseTo(0.5, 5);
      });
      await expect
        .element(separator)
        .toHaveAttribute("aria-valuemin", String(Math.round(min * 100)));
      await expect
        .element(separator)
        .toHaveAttribute("aria-valuemax", String(Math.round(max * 100)));

      (divider as HTMLElement).focus();
      await userEvent.keyboard("{ArrowLeft}".repeat(16));
      expect(rootDeskSplit().ratio).toBeCloseTo(min, 5);
      await expect.element(separator).toHaveFocus();
      await userEvent.keyboard("{ArrowRight}");
      expect(rootDeskSplit().ratio).toBeCloseTo(min + 0.05, 5);
      await userEvent.keyboard("{ArrowRight}".repeat(16));
      expect(rootDeskSplit().ratio).toBeCloseTo(max, 5);
      await userEvent.keyboard("{ArrowLeft}");
      expect(rootDeskSplit().ratio).toBeCloseTo(max - 0.05, 5);
      expectUsablePanes(host, 2);
      expect(separator.element()).toBe(divider);
      expect(composer.element()).toBe(composerElement);
      await expect.element(composer).toHaveValue("Keep this unsent draft while resizing");
      expect(useDeskStore.getState().desk.groups).toBe(groups);
      expect(useDeskStore.getState().desk.targets).toBe(targets);
      expect(useDeskStore.getState().desk.groups.g2?.sessionRailDocked).toBe(false);
      expect(useDeskStore.getState().desk.focusedGroupId).toBeNull();
      expect(mocks.rename).not.toHaveBeenCalled();
    } finally {
      useDeskStore.getState().flushPersistence();
      await cleanup();
    }
  });

  it("reserves both nested x panes when clamping the parent and child dividers", async () => {
    await page.viewport(1440, 1080);
    const { screen, host, cleanup } = await setup();
    try {
      mocks.showMenu.mockResolvedValueOnce("split-right");
      await screen.getByRole("button", { name: "Main tab actions" }).click();
      mocks.showMenu.mockResolvedValueOnce("split-right");
      await screen.getByRole("button", { name: "Main tab actions" }).click();
      await vi.waitFor(() => expectUsablePanes(host, 3));
      const dividers = host.querySelectorAll<HTMLElement>('.desk-divider[data-axis="x"]');
      expect(dividers).toHaveLength(2);
      const outer = dividers[0]!;
      const inner = dividers[1]!;
      const workspace = host.querySelector(".desk-workspace")!.getBoundingClientRect();
      const point = (ratio: number) => ({
        x: workspace.left + workspace.width * ratio,
        y: workspace.top + workspace.height * 0.5,
      });
      const groupIds = deskGroupIds(useDeskStore.getState().desk.layout);
      const groups = useDeskStore.getState().desk.groups;
      const targets = useDeskStore.getState().desk.targets;
      await dragPointer(outer, point(0.01), async (moveTo) => {
        // The first subtree contains two panes, not one. A leaf-only bound
        // would make its child divider vanish during this same gesture.
        expect(rootDeskSplit().ratio).toBeCloseTo((2 * 380) / workspace.width, 5);
        expectUsablePanes(host, 3);
        expect(outer.isConnected && inner.isConnected).toBe(true);
        await moveTo(point(0.99));
        expect(rootDeskSplit().ratio).toBeCloseTo(1 - 380 / workspace.width, 5);
        expectUsablePanes(host, 3);
      });
      const parentRatio = rootDeskSplit().ratio;
      await dragPointer(inner, point(0.01), async (moveTo) => {
        expectUsablePanes(host, 3);
        expect(outer.isConnected && inner.isConnected).toBe(true);
        await moveTo(point(parentRatio - 0.01));
        expectUsablePanes(host, 3);
        await moveTo(point(parentRatio / 2));
        const child = rootDeskSplit().children[0];
        expect(child.kind === "split" && child.ratio).toBeCloseTo(0.5, 5);
      });
      expect(deskGroupIds(useDeskStore.getState().desk.layout)).toEqual(groupIds);
      expect(useDeskStore.getState().desk.groups).toBe(groups);
      expect(useDeskStore.getState().desk.targets).toBe(targets);
      expect(useDeskStore.getState().desk.focusedGroupId).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("restores three groups in a smaller Desk and returns to the saved columns without losing a draft", async (context) => {
    const fixture = createScopedBrowserRender(context);
    restoreFixture = fixture;
    const { dispatch } = useDeskStore.getState();
    for (const id of ["one", "two", "three"]) dispatch({ type: "open", target: target(id) });
    for (const id of ["three", "two"]) {
      dispatch({ type: "split", targetGroupId: "g1", tabKey: key(id), edge: "right" });
    }
    dispatch({ type: "focus", groupId: "g3" });
    const saved = rootDeskSplit();
    const screen = await fixture.render(
      <div data-restore-test="" style={{ width: 1000 }}>
        <SidebarProvider defaultOpen={false}>
          <DeskWorkspace />
        </SidebarProvider>
      </div>,
    );
    const host = screen.container.querySelector<HTMLElement>("[data-restore-test]")!;
    const restore = screen.getByRole("button", { name: "Restore layout", exact: true });
    const composer = screen.getByRole("textbox", { name: "Existing composer two" });
    await fixture.run(() => composer.fill("Keep this draft"));
    const editor = composer.element();
    await expect.element(restore).toBeEnabled();

    // An open native menu retains its original Desk reference across a resize.
    // It must not clear explicit focus if the offered restore no longer fits.
    const finish = deferMenu();
    await fixture.run(() => screen.getByRole("button", { name: "Group 3 tab actions" }).click());
    host.style.width = "700px";
    await expect.element(restore).toBeDisabled();
    await expect
      .element(screen.getByText("Enlarge the window to restore all groups"))
      .toBeVisible();
    await fixture.run(() => finish("focus"));
    expect(useDeskStore.getState().desk.focusedGroupId).toBe("g3");

    host.style.width = "1000px";
    await expect.element(restore).toBeEnabled();
    await fixture.run(() => restore.click());
    await vi.waitFor(() => expectUsablePanes(host, 3));
    expect(host.querySelectorAll('.desk-divider[data-axis="y"]')).toHaveLength(1);
    expect(useDeskStore.getState().desk.focusedGroupId).toBeNull();
    host.style.width = "1300px";
    await vi.waitFor(() =>
      expect(host.querySelectorAll('.desk-divider[data-axis="x"]')).toHaveLength(2),
    );
    expectUsablePanes(host, 3);
    expect(rootDeskSplit()).toBe(saved);
    expect(composer.element()).toBe(editor);
    await expect.element(composer).toHaveValue("Keep this draft");
  });

  it("disables impossible restores and recovers automatically when the window expands", async () => {
    const { screen, host, cleanup } = await setup();
    try {
      mocks.showMenu.mockResolvedValueOnce("split-right");
      await screen.getByRole("button", { name: "Main tab actions" }).click();
      useDeskStore.getState().dispatch({ type: "resize", splitId: rootDeskSplit().id, ratio: 0.2 });
      await screen.getByRole("button", { name: "Toggle rail three" }).click();
      const groups = useDeskStore.getState().desk.groups;
      const targets = useDeskStore.getState().desk.targets;
      const layout = useDeskStore.getState().desk.layout;
      const composer = screen.getByRole("textbox", { name: "Existing composer three" });
      await composer.fill("Keep this draft through a narrow window");
      const composerElement = composer.element();
      await page.viewport(650, 850);
      const restore = screen.getByRole("button", { name: "Restore all groups", exact: true });
      await expect.element(restore).toBeDisabled();
      await expect
        .element(restore)
        .toHaveAttribute("title", "Enlarge the window to restore all groups");
      expect(host.querySelectorAll(".desk-pane")).toHaveLength(1);
      expect(host.querySelector(".desk-divider")).toBeNull();
      expect(useDeskStore.getState().desk.focusedGroupId).toBeNull();
      await expect
        .element(screen.getByRole("button", { name: "Restore layout", exact: true }))
        .not.toBeInTheDocument();
      await screen.getByRole("button", { name: "Group 2 tab actions" }).click();
      expect(mocks.showMenu.mock.lastCall?.[0]).toContainEqual({
        id: "focus",
        label: "Restore all groups",
        disabled: true,
      });
      await page.viewport(1000, 850);
      await vi.waitFor(() => expectUsablePanes(host, 2));
      await expect
        .element(screen.getByRole("button", { name: "Maximize Group 2", exact: true }))
        .toBeEnabled();

      // Explicit focus survives the same narrow interval; restoring becomes
      // possible on expansion without rewriting the preferred 20/80 ratio.
      await screen.getByRole("button", { name: "Maximize Group 2", exact: true }).click();
      await page.viewport(650, 850);
      await expect.element(restore).toBeDisabled();
      const restoreLayout = screen.getByRole("button", { name: "Restore layout", exact: true });
      await expect.element(restoreLayout).toBeDisabled();
      await expect
        .element(restoreLayout)
        .toHaveAttribute("title", "Enlarge the window to restore all groups");
      expect(useDeskStore.getState().desk.focusedGroupId).toBe("g2");
      await page.viewport(1000, 850);
      await expect.element(restore).toBeEnabled();
      await expect.element(restoreLayout).toBeEnabled();
      await restore.click();
      await vi.waitFor(() => expectUsablePanes(host, 2));
      expect(useDeskStore.getState().desk.focusedGroupId).toBeNull();
      expect(useDeskStore.getState().desk.layout).toBe(layout);
      expect(useDeskStore.getState().desk.groups).toBe(groups);
      expect(useDeskStore.getState().desk.targets).toBe(targets);
      expect(composer.element()).toBe(composerElement);
      await expect.element(composer).toHaveValue("Keep this draft through a narrow window");
      expect(mocks.rename).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  it("keeps separate Desk layouts for local and remote servers with colliding thread IDs", async () => {
    const { screen, cleanup } = await setup();
    try {
      const remote = EnvironmentId.make("remote-workspace-fixture");
      mocks.params = {};
      for (const listener of mocks.routeListeners) listener();
      selectWorkspaceEnvironment(remote);
      await vi.waitFor(() => expect(useDeskStore.getState().desk.environmentId).toBe(remote));
      expect(
        Object.values(useDeskStore.getState().desk.groups).flatMap((group) => group.tabs),
      ).toEqual([]);
      const remoteTarget: ThreadRouteTarget = {
        kind: "server",
        threadRef: { environmentId: remote, threadId: ThreadId.make("one") },
      };
      useDeskStore.getState().dispatch({ type: "open", target: remoteTarget });
      await expect
        .element(screen.getByRole("tab", { name: "Chat one", exact: true }))
        .toBeVisible();
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([deskTabKey(remoteTarget)]);
      mocks.params = {};
      for (const listener of mocks.routeListeners) listener();
      selectWorkspaceEnvironment(environmentId);
      await vi.waitFor(() =>
        expect(useDeskStore.getState().desk.environmentId).toBe(environmentId),
      );
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([
        key("one"),
        key("two"),
        key("three"),
      ]);
      await expect
        .element(screen.getByRole("tab", { name: "Chat two", exact: true }))
        .toBeVisible();
    } finally {
      await cleanup();
    }
  });

  it("blurs stale focus in an inactive split pane when external navigation activates another pane", async () => {
    const { screen, cleanup } = await setup(["one", "two"]);
    try {
      useDeskStore.getState().dispatch({
        type: "split",
        tabKey: key("two"),
        targetGroupId: "g1",
        edge: "right",
      });
      const firstComposer = screen.getByRole("textbox", { name: "Existing composer one" });
      await expect.element(firstComposer).toBeVisible();
      await firstComposer.click();
      await expect.element(firstComposer).toHaveFocus();
      await vi.waitFor(() => expect(useDeskStore.getState().desk.activeGroupId).toBe("g1"));

      // Simulate clicking a notification or deep link for a chat already open in g2.
      mocks.params = { environmentId, threadId: "two" };
      for (const notify of mocks.routeListeners) notify();

      await vi.waitFor(() => {
        expect(useDeskStore.getState().desk.activeGroupId).toBe("g2");
        expect(useDeskStore.getState().desk.groups.g2?.activeTabKey).toBe(key("two"));
      });
      await expect.element(firstComposer).not.toHaveFocus();
    } finally {
      await cleanup();
    }
  });
});
