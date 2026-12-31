import "../../index.css";

import {
  type CommandId,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  type ThreadGroupDeletionPreview,
  ThreadGroupId,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import type { UnifiedSettings } from "@cafecode/contracts/settings";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";

import {
  useComposerDraftStore,
  type DraftId,
  type DraftSessionState,
} from "../../composerDraftStore";
import { createDeskState, deskTabKey, hydrateDesk } from "../../deskModel";
import { useDeskStore } from "../../deskStore";
import { selectEnvironmentState, selectSidebarThreadSummaryByRef, useStore } from "../../store";
import type { ThreadRouteTarget } from "../../threadRoutes";
import type { SidebarThreadSummary } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { SidebarThreadGroupContext } from "../sidebar/SidebarThreadGroups";
import { buildSidebarThreadGroupIndex } from "../sidebar/threadGroups.logic";
import { DeskSidebar } from "./DeskSidebar";

const mocks = vi.hoisted(() => ({
  rename: vi.fn(),
  archive: vi.fn(),
  recycle: vi.fn(),
  delete: vi.fn(),
  deleteGroup: vi.fn(),
  hardDelete: vi.fn(),
  duplicate: vi.fn(),
  readEnvironmentApi: vi.fn(),
  copy: vi.fn(),
  showMenu: vi.fn(),
  confirm: vi.fn(),
  working: false,
  settings: {} as Partial<UnifiedSettings>,
}));
vi.mock("../../threadRename", () => ({ renameThread: mocks.rename }));
vi.mock("../../lib/copyToClipboard", () => ({ copyTextToClipboard: mocks.copy }));
vi.mock("../../environmentApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../environmentApi")>()),
  readEnvironmentApi: mocks.readEnvironmentApi,
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: vi.fn() },
  stackedThreadToast: (value: unknown) => value,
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
vi.mock("../../hooks/useSettings", async () => {
  const { DEFAULT_UNIFIED_SETTINGS } = await import("@cafecode/contracts/settings");
  // Exercise the actual defaults unless a test explicitly chooses a different
  // click policy. Both the row and the navigation helper read this preference.
  const settings = () => ({ ...DEFAULT_UNIFIED_SETTINGS, ...mocks.settings });
  return {
    getClientSettings: settings,
    useSettings: (select: (value: typeof DEFAULT_UNIFIED_SETTINGS) => unknown) =>
      select(settings()),
  };
});
vi.mock("../../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: mocks.showMenu },
    dialogs: { confirm: mocks.confirm },
  }),
  ensureLocalApi: () => ({
    contextMenu: { show: mocks.showMenu },
    dialogs: { confirm: mocks.confirm },
  }),
}));
// Canonical summary rendering is independent of the layout. The row must pass
// its full route target to navigation and its scoped identity to metadata
// actions; it must never infer either identity from its display title.
vi.mock("./useDeskTabMetadata", () => {
  const metadata = (target: ThreadRouteTarget) => ({
    title:
      target.kind === "draft"
        ? "New chat"
        : (selectSidebarThreadSummaryByRef(useStore.getState(), target.threadRef)?.title ??
          `Chat ${target.threadRef.environmentId}`),
    projectName: "Fixture project",
    activityAt: new Date(Date.now() - (2 * 24 * 60 + 5) * 60_000).toISOString(),
    threadRef: target.kind === "server" ? target.threadRef : null,
    exists: true,
    working: mocks.working,
    ownsGroups:
      target.kind === "server" &&
      Boolean(
        selectSidebarThreadSummaryByRef(useStore.getState(), target.threadRef)?.ownedGroups?.length,
      ),
    canDuplicate: target.kind === "server" && !mocks.working,
    canMove: target.kind === "server" && !mocks.working,
    attention: false,
    status: null,
  });
  return { useDeskTabMetadata: metadata, readDeskTabMetadata: metadata };
});

const environmentId = EnvironmentId.make("fixture");
const chat: ThreadRouteTarget = {
  kind: "server",
  threadRef: { environmentId, threadId: ThreadId.make("chat-1") },
};
const draft: ThreadRouteTarget = { kind: "draft", draftId: "draft-1" as DraftId };
let deskActionCleanup: (() => Promise<void>) | null = null;

const createdAt = "2026-11-10T00:00:00.000Z";
const readySession: NonNullable<SidebarThreadSummary["session"]> = {
  provider: ProviderDriverKind.make("codex"),
  status: "ready",
  orchestrationStatus: "ready",
  createdAt,
  updatedAt: createdAt,
  subagentRuntimeId: "runtime",
};

function summary(title: string, fields: Partial<SidebarThreadSummary> = {}): SidebarThreadSummary {
  return {
    id: ThreadId.make(title),
    environmentId,
    projectId: null,
    title,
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
    ...fields,
  };
}

function targetFor(thread: SidebarThreadSummary): ThreadRouteTarget {
  return {
    kind: "server",
    threadRef: { environmentId: thread.environmentId, threadId: thread.id },
  };
}

/** Join the exact render and native input before shared store/DOM cleanup,
 * including when the public test signal retires an in-flight operation. */
function createDeskActionFixture(context: TestContext) {
  let retired = false;
  let rendering: ReturnType<typeof render> | undefined;
  let completion: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();
  const originalEnvironments = useStore.getState().environmentStateById;
  const originalExpandedGroups = useUiStateStore.getState().expandedThreadGroupKeys;
  const originalDrafts = useComposerDraftStore.getState().draftThreadsByThreadKey;
  const assertActive = () => {
    if (retired) throw new Error("Desk action fixture has retired.");
  };
  const setThreads = (threads: readonly SidebarThreadSummary[]) => {
    assertActive();
    useStore.setState((state) => ({
      environmentStateById: {
        ...state.environmentStateById,
        [environmentId]: {
          ...selectEnvironmentState(state, environmentId),
          threadIds: threads.map((thread) => thread.id),
          sidebarThreadSummaryById: Object.fromEntries(
            threads.map((thread) => [thread.id, thread]),
          ),
        },
      },
    }));
  };
  const cleanup = () => {
    retired = true;
    return (completion ??= Promise.resolve().then(async () => {
      await Promise.allSettled([...pending]);
      const screen = await rendering?.catch(() => null);
      await screen?.unmount();
      useStore.setState({ environmentStateById: originalEnvironments });
      useUiStateStore.setState({ expandedThreadGroupKeys: originalExpandedGroups });
      if (useComposerDraftStore.getState().draftThreadsByThreadKey !== originalDrafts) {
        useComposerDraftStore.setState({ draftThreadsByThreadKey: originalDrafts });
      }
      context.signal.removeEventListener("abort", retire);
    }));
  };
  const retire = () => {
    void cleanup().catch(() => {});
  };
  context.signal.addEventListener("abort", retire, { once: true });
  context.onTestFinished(cleanup);
  deskActionCleanup = cleanup;
  return {
    async mount(
      threads: readonly SidebarThreadSummary[] = [],
      drafts?: Readonly<Record<string, DraftSessionState>>,
    ) {
      assertActive();
      setThreads(threads);
      if (drafts) {
        useComposerDraftStore.setState({
          draftThreadsByThreadKey: { ...originalDrafts, ...drafts },
        });
      }
      useUiStateStore.setState({ expandedThreadGroupKeys: [] });
      const onNavigate = vi.fn();
      const onNewChat = vi.fn();
      rendering = render(
        <>
          <button type="button">Before Desk</button>
          <ConfirmDialogHost />
          <SidebarThreadGroupContext.Provider
            value={{
              index: buildSidebarThreadGroupIndex(threads),
              activeThreadKey: null,
              groupActions: {
                deleteThreadGroup: mocks.deleteGroup,
                restoreThreadGroup: vi.fn(),
                hardDeleteThread: mocks.hardDelete,
              },
            }}
          >
            <DeskSidebar onNavigate={onNavigate} onNewChat={onNewChat} newChatDisabled />
          </SidebarThreadGroupContext.Provider>
        </>,
      );
      const screen = await rendering;
      assertActive();
      return { screen, onNavigate, onNewChat };
    },
    async input(operation: () => Promise<unknown>) {
      assertActive();
      const admitted = operation();
      pending.add(admitted);
      try {
        await admitted;
        assertActive();
      } finally {
        pending.delete(admitted);
      }
    },
    setThreads,
    cleanup,
  };
}

beforeEach(async () => {
  await page.viewport(1100, 800);
  useDeskStore.setState({
    desk: createDeskState(environmentId),
    draftEditors: {},
    activeDraftId: null,
  });
  mocks.rename.mockReset();
  mocks.rename.mockResolvedValue(undefined);
  for (const action of [
    mocks.archive,
    mocks.recycle,
    mocks.delete,
    mocks.deleteGroup,
    mocks.hardDelete,
    mocks.duplicate,
    mocks.copy,
  ])
    action.mockReset().mockResolvedValue(undefined);
  mocks.readEnvironmentApi.mockReset();
  mocks.showMenu.mockReset().mockResolvedValue(null);
  mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.working = false;
  mocks.settings = {};
});
afterEach(async () => {
  await deskActionCleanup?.();
  deskActionCleanup = null;
  useDeskStore.setState({ desk: createDeskState(), draftEditors: {}, activeDraftId: null });
  localStorage.removeItem(`cafe-code:desk:v1:${environmentId}`);
});

async function setup() {
  useDeskStore.getState().dispatch({ type: "open", target: chat });
  useDeskStore.getState().dispatch({ type: "open", target: draft });
  const onNavigate = vi.fn();
  const onNewChat = vi.fn();
  const screen = await render(
    <>
      <DeskSidebar onNavigate={onNavigate} onNewChat={onNewChat} newChatDisabled={false} />
      <button type="button">Outside Desk</button>
    </>,
  );
  return { screen, onNavigate, onNewChat };
}

function deferredMenu() {
  let answer!: (action: string | null) => void;
  const promise = new Promise<string | null>((resolve) => {
    answer = resolve;
  });
  return { promise, answer };
}

function openRowMenu(element: Element) {
  element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
}

describe("Desk sidebar", () => {
  it("clears idle kept and preview views across splits without mutating chats", async (context) => {
    const fixture = createDeskActionFixture(context);
    const dispatch = useDeskStore.getState().dispatch;
    dispatch({ type: "open", target: chat });
    dispatch({ type: "open", target: draft });
    dispatch({ type: "split", tabKey: deskTabKey(draft), targetGroupId: "g1", edge: "right" });
    const preview: ThreadRouteTarget = {
      kind: "server",
      threadRef: { environmentId, threadId: ThreadId.make("preview") },
    };
    dispatch({ type: "open", target: preview, preview: true, groupId: "g1" });
    const { screen, onNavigate, onNewChat } = await fixture.mount();
    const action = screen.getByRole("button", { name: "Clear desk", exact: true });
    try {
      await expect.element(action).not.toBeDisabled();
      await fixture.input(() => action.click());
      const cleared = useDeskStore.getState().desk;
      expect(Object.values(cleared.groups)).toHaveLength(1);
      expect(cleared.groups[cleared.activeGroupId]?.tabs).toEqual([]);
      expect(cleared.closed.map((entry) => entry.tabKey)).toEqual([
        deskTabKey(chat),
        deskTabKey(draft),
      ]);
      expect(cleared.targets[deskTabKey(preview)]).toBeUndefined();
      await expect.element(screen.getByText("No open chats", { exact: true })).toBeVisible();
      await expect.element(action).toBeDisabled();
      const restored = hydrateDesk(
        localStorage.getItem(`cafe-code:desk:v1:${environmentId}`),
        environmentId,
      );
      expect(restored.groups[restored.activeGroupId]?.tabs).toEqual([]);
      expect(restored.closed).toEqual(cleared.closed);
      expect(onNavigate).not.toHaveBeenCalled();
      expect(onNewChat).not.toHaveBeenCalled();
      for (const mutation of [
        mocks.rename,
        mocks.archive,
        mocks.recycle,
        mocks.delete,
        mocks.hardDelete,
        mocks.duplicate,
      ])
        expect(mutation).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps a starting preview, background work, and unanswered input open across splits", async (context) => {
    const fixture = createDeskActionFixture(context);
    const idle = summary("Idle chat");
    const starting = summary("Starting chat", {
      session: { ...readySession, status: "connecting", orchestrationStatus: "starting" },
    });
    const background = summary("Background chat", {
      session: readySession,
      liveWork: { runtimeId: "runtime", taskCount: 0, agentCount: 1 },
    });
    const awaiting = summary("Unanswered chat", { hasPendingUserInput: true });
    const { dispatch } = useDeskStore.getState();
    dispatch({ type: "open", target: targetFor(idle) });
    dispatch({ type: "open", target: targetFor(background) });
    const backgroundKey = deskTabKey(targetFor(background));
    dispatch({ type: "split", tabKey: backgroundKey, targetGroupId: "g1", edge: "right" });
    const otherPane = useDeskStore.getState().desk.activeGroupId;
    const awaitingKey = deskTabKey(targetFor(awaiting));
    dispatch({ type: "open", target: targetFor(awaiting), groupId: otherPane });
    dispatch({ type: "open", target: targetFor(starting), groupId: "g1", preview: true });
    const startingKey = deskTabKey(targetFor(starting));
    const { screen } = await fixture.mount([idle, starting, background, awaiting]);
    const clear = screen.getByRole("button", { name: "Clear desk", exact: true });
    try {
      await fixture.input(() => clear.click());
      const cleared = useDeskStore.getState().desk;
      expect(cleared.groups.g1).toMatchObject({ tabs: [startingKey], previewTabKey: startingKey });
      expect(cleared.groups[otherPane]?.tabs).toEqual([backgroundKey, awaitingKey]);
      expect(cleared.closed.map((entry) => entry.tabKey)).toEqual([deskTabKey(targetFor(idle))]);
      await expect.element(clear).toBeDisabled();

      fixture.setThreads([
        idle,
        starting,
        { ...background, session: { ...readySession, subagentRuntimeId: "replacement" } },
        awaiting,
      ]);
      await expect.element(clear).not.toBeDisabled();
      await fixture.input(() => clear.click());
      expect(useDeskStore.getState().desk.groups[otherPane]?.tabs).toEqual([awaitingKey]);
      await expect.element(clear).toBeDisabled();
    } finally {
      await fixture.cleanup();
    }
  });

  it("folds a pane without navigating and keeps the count, nested activity and keyboard disclosure live", async (context) => {
    const fixture = createDeskActionFixture(context);
    const wave = ThreadGroupId.make("fold-wave");
    const owner = summary("Coordinator", { ownedGroups: [{ id: wave, title: "Wave", createdAt }] });
    const worker = summary("Child without a tab", { groupId: wave, hasPendingApprovals: true });
    const sibling = summary("Other pane");
    const { dispatch } = useDeskStore.getState();
    dispatch({ type: "open", target: targetFor(owner) });
    dispatch({ type: "open", target: targetFor(sibling) });
    dispatch({
      type: "split",
      tabKey: deskTabKey(targetFor(sibling)),
      targetGroupId: "g1",
      edge: "right",
    });
    const active = useDeskStore.getState().desk.activeGroupId;
    const { screen, onNavigate } = await fixture.mount([owner, worker, sibling]);
    const main = screen.getByRole("region", { name: "Main tab group" });
    const ownerRow = main.getByRole("button", { name: owner.title, exact: true });
    const nested = main.getByRole("button", { name: "Wave 1 chat" });
    const collapse = main.getByRole("button", { name: "Collapse Main", exact: true });
    const expand = main.getByRole("button", { name: "Expand Main", exact: true });
    try {
      await fixture.input(() => nested.click());
      await fixture.input(() => collapse.click());
      await expect.element(expand).toHaveAttribute("aria-expanded", "false");
      await expect.element(ownerRow).not.toBeInTheDocument();
      await expect.element(nested).not.toBeInTheDocument();
      await expect
        .element(screen.getByRole("button", { name: sibling.title, exact: true }))
        .toBeVisible();
      expect(useDeskStore.getState().desk.activeGroupId).toBe(active);
      expect(onNavigate).not.toHaveBeenCalled();
      expect(main.element().querySelector("[data-desk-group-count]")?.textContent).toBe("1");
      await expect.element(main.getByText("Pending Approval", { exact: true })).toBeInTheDocument();

      // The catalog tree stays the same while current shell state changes.
      // Hidden members have no row subscription to update this indicator.
      fixture.setThreads([
        owner,
        { ...worker, hasPendingApprovals: false, session: { ...readySession, status: "running" } },
        sibling,
      ]);
      await expect.element(main.getByText("Working", { exact: true })).toBeInTheDocument();
      await expect
        .element(main.getByText("Pending Approval", { exact: true }))
        .not.toBeInTheDocument();
      expand.element().focus();
      await fixture.input(() => userEvent.keyboard("{Enter}"));
      await expect.element(collapse).toHaveAttribute("aria-expanded", "true");
      await expect.element(ownerRow).toBeVisible();
      await expect.element(nested).toHaveAttribute("aria-expanded", "true");
      await expect
        .element(main.getByRole("button", { name: worker.title, exact: true }))
        .toBeVisible();
      expect(onNavigate).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  });

  it("filters across panes and collapsed groups, then opens the exact match without clearing hidden tabs", async (context) => {
    const fixture = createDeskActionFixture(context);
    const wave = ThreadGroupId.make("wave");
    const review = ThreadGroupId.make("review");
    const owner = summary("Coordinator", { ownedGroups: [{ id: wave, title: "Wave", createdAt }] });
    const lead = summary("Lead", {
      groupId: wave,
      ownedGroups: [{ id: review, title: "Review", createdAt }],
    });
    const question = summary("Review question", { groupId: review, hasPendingUserInput: true });
    const running = summary("Worker in another pane", {
      groupId: wave,
      session: readySession,
      liveWork: { runtimeId: "runtime", taskCount: 1, agentCount: 0 },
    });
    const failed = summary("Failed check", {
      groupId: wave,
      lastReadAt: createdAt,
      latestTurn: {
        turnId: TurnId.make("failed"),
        state: "error",
        assistantMessageId: null,
        requestedAt: createdAt,
        startedAt: createdAt,
        completedAt: createdAt,
      },
    });
    const threads = [owner, lead, question, running, failed];
    const { dispatch } = useDeskStore.getState();
    dispatch({ type: "open", target: targetFor(running), subagent: "pin" });
    dispatch({ type: "open", target: targetFor(owner) });
    dispatch({
      type: "split",
      tabKey: deskTabKey(targetFor(owner)),
      targetGroupId: "g1",
      edge: "right",
    });
    // A top-level fold lasts through a filter, even when the user selects
    // a matching tab in the folded pane.
    dispatch({ type: "toggleSidebarGroup", groupId: "g1" });
    const initial = useDeskStore.getState().desk;
    const { screen, onNavigate } = await fixture.mount(threads);
    const choose = async (name: RegExp) => {
      await fixture.input(() =>
        screen.getByRole("button", { name: "Filter Desk chats by status" }).click(),
      );
      await fixture.input(() => page.getByRole("menuitemradio", { name }).click());
    };
    try {
      await choose(/Running\s*1$/);
      // Two trees include the same worker. Its open tab keeps ownership.
      await expect
        .element(screen.getByRole("button", { name: running.title, exact: true }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: "Clear desk", exact: true }))
        .not.toBeInTheDocument();
      await expect
        .element(screen.getByRole("button", { name: /^Activate group / }))
        .not.toBeInTheDocument();
      expect(useDeskStore.getState().desk).toBe(initial);
      await fixture.input(() =>
        screen.getByRole("button", { name: running.title, exact: true }).click(),
      );
      expect(useDeskStore.getState().desk.activeGroupId).toBe("g1");
      await choose(/Failed\s*1$/);
      await expect
        .element(screen.getByRole("button", { name: failed.title, exact: true }))
        .toBeVisible();
      // New shell state updates the list without opening a transcript.
      fixture.setThreads(
        threads.map((thread) =>
          thread === failed ? summary(failed.title, { groupId: wave }) : thread,
        ),
      );
      await expect.element(screen.getByText("No matching chats")).toBeVisible();
      await choose(/Needs you\s*1$/);
      await fixture.input(() =>
        screen.getByRole("button", { name: question.title, exact: true }).click(),
      );
      expect(onNavigate).toHaveBeenLastCalledWith(targetFor(question));
      expect(useUiStateStore.getState().expandedThreadGroupKeys).toEqual([]);
      await fixture.input(() => screen.getByRole("button", { name: "Clear Desk filter" }).click());
      await expect
        .element(screen.getByRole("button", { name: owner.title, exact: true }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: "Expand Main", exact: true }))
        .toHaveAttribute("aria-expanded", "false");
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toContain(
        deskTabKey(targetFor(running)),
      );
      expect(mocks.archive).not.toHaveBeenCalled();
      expect(mocks.delete).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  });

  it("browses subagents in place until the user explicitly keeps a tab", async (context) => {
    const fixture = createDeskActionFixture(context);
    // Ordinary chat preferences must not turn a single click on a member
    // into a permanent tab. Leave the subagent preference at its default.
    mocks.settings = { chatClickBehavior: "open" };
    const groupId = ThreadGroupId.make("research");
    const parent = summary("Coordinator", {
      ownedGroups: [{ id: groupId, title: "Research", createdAt }],
    });
    const first = summary("Researcher", { groupId });
    const second = summary("Reviewer", { groupId });
    const parentKey = deskTabKey(targetFor(parent));
    const childKey = deskTabKey(targetFor(first));
    useDeskStore.getState().dispatch({ type: "open", target: targetFor(parent) });
    const { screen, onNavigate } = await fixture.mount([parent, first, second]);
    const row = (name: string) => screen.getByRole("button", { name, exact: true });
    const group = () => useDeskStore.getState().desk.groups.g1;
    const restoredTabs = () =>
      hydrateDesk(localStorage.getItem(`cafe-code:desk:v1:${environmentId}`), environmentId).groups
        .g1?.tabs;
    try {
      await fixture.input(() => row("Research 2 chats").click());
      for (const member of [first, second]) {
        await fixture.input(() => row(member.title).click());
        await expect.element(row(member.title)).toHaveAttribute("aria-current", "page");
        expect(onNavigate).toHaveBeenLastCalledWith(targetFor(member));
        expect(group()).toMatchObject({
          activeTabKey: parentKey,
          sidebarView: targetFor(member),
          tabs: [parentKey],
        });
        expect(restoredTabs()).toEqual([parentKey]);
      }
      await fixture.input(() => row(parent.title).click());
      await expect.element(row(parent.title)).toHaveAttribute("aria-current", "page");
      expect(group()?.sidebarView).toBeUndefined();
      expect(onNavigate).toHaveBeenLastCalledWith(targetFor(parent));

      // A real double click includes both single-click events. The temporary
      // view must become one kept tab, without changing the ordinary chat pin.
      await fixture.input(() => row(first.title).dblClick());
      expect(group()?.activeTabKey).toBe(childKey);
      expect(group()?.tabs).toEqual([parentKey, childKey]);
      expect(restoredTabs()).toEqual([parentKey, childKey]);
      await fixture.input(() => row(parent.title).click());
      expect(group()?.tabs).toEqual([parentKey, childKey]);
      mocks.showMenu.mockResolvedValueOnce("unpin-tab");
      await fixture.input(() => row(first.title).click({ button: "right" }));
      expect(mocks.showMenu.mock.calls[0]?.[0]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "unpin-tab", label: "Unpin from tab bar" }),
          expect.objectContaining({ id: "pin", label: "Pin chat" }),
        ]),
      );
      await expect.poll(() => group()?.tabs).toEqual([parentKey]);
      expect(restoredTabs()).toEqual([parentKey]);
      mocks.showMenu.mockResolvedValueOnce("pin-tab");
      await fixture.input(() => row(first.title).click({ button: "right" }));
      expect(mocks.showMenu.mock.calls[1]?.[0]).toContainEqual(
        expect.objectContaining({ id: "pin-tab", label: "Pin to tab bar" }),
      );
      await expect.poll(restoredTabs).toEqual([parentKey, childKey]);
      expect(mocks.archive).not.toHaveBeenCalled();
      expect(mocks.delete).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  });

  it("can keep a subagent tab on first click independently of ordinary chat previews", async (context) => {
    const fixture = createDeskActionFixture(context);
    mocks.settings = { subagentTabBehavior: "open", chatClickBehavior: "preview" };
    const groupId = ThreadGroupId.make("workers");
    const owner = summary("Owner", {
      ownedGroups: [{ id: groupId, title: "Workers", createdAt }],
    });
    const worker = summary("Worker", { groupId });
    useDeskStore.getState().dispatch({ type: "open", target: targetFor(owner) });
    const { screen } = await fixture.mount([owner, worker]);
    try {
      await fixture.input(() => screen.getByRole("button", { name: "Workers 1 chat" }).click());
      await fixture.input(() =>
        screen.getByRole("button", { name: worker.title, exact: true }).click(),
      );
      const pane = useDeskStore.getState().desk.groups.g1;
      expect(pane?.tabs).toEqual([deskTabKey(targetFor(owner)), deskTabKey(targetFor(worker))]);
      expect(pane?.previewTabKey).toBeUndefined();
    } finally {
      await fixture.cleanup();
    }
  });

  it("opens catalog members in their Desk pane and keeps the selected path after clearing its owner", async (context) => {
    const fixture = createDeskActionFixture(context);
    mocks.settings = { subagentTabBehavior: "preview", chatClickBehavior: "open" };
    const waveId = ThreadGroupId.make("wave");
    const reviewId = ThreadGroupId.make("review");
    const coordinator = summary("Coordinator", {
      ownedGroups: [{ id: waveId, title: "Wave", createdAt }],
    });
    const runningSession = { ...readySession, status: "running" as const };
    const workerProjectId = ProjectId.make("worker-project");
    const worker = summary("Worker", { groupId: waveId, projectId: workerProjectId });
    const lead = summary("Lead without a tab", {
      groupId: waveId,
      ownedGroups: [{ id: reviewId, title: "Review", createdAt }],
    });
    const reviewer = summary("Reviewer", { groupId: reviewId, session: runningSession });
    const mainChat = summary("Main chat", { session: runningSession });
    const workerDraftId = "pending-worker" as DraftId;
    const workerDraft = { kind: "draft", draftId: workerDraftId } as const;
    const workerDraftKey = deskTabKey(workerDraft);
    const coordinatorKey = deskTabKey(targetFor(coordinator));
    const reviewerKey = deskTabKey(targetFor(reviewer));
    const mainKey = deskTabKey(targetFor(mainChat));
    const { dispatch } = useDeskStore.getState();
    dispatch({ type: "open", target: targetFor(mainChat) });
    dispatch({ type: "open", target: workerDraft });
    dispatch({ type: "open", target: targetFor(coordinator) });
    dispatch({ type: "split", tabKey: coordinatorKey, targetGroupId: "g1", edge: "right" });
    const ownerPane = useDeskStore.getState().desk.activeGroupId;
    dispatch({ type: "select", tabKey: mainKey });
    const { screen, onNavigate } = await fixture.mount(
      [mainChat, coordinator, worker, lead, reviewer],
      {
        [workerDraftId]: {
          threadId: worker.id,
          environmentId,
          projectId: workerProjectId,
          logicalProjectKey: null,
          createdAt,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          promotedTo: { environmentId, threadId: worker.id },
        },
      },
    );
    const pane = screen.getByRole("region", { name: "Group 2 tab group", exact: true });
    const wave = pane.getByRole("button", { name: "Wave 2 chats", exact: true });
    const review = pane.getByRole("button", { name: "Review 1 chat", exact: true });
    const workerRow = pane.getByRole("button", { name: "Worker", exact: true });
    const leadRow = pane.getByRole("button", { name: lead.title, exact: true });
    const reviewerRow = pane.getByRole("button", { name: "Reviewer", exact: true });
    try {
      // The owner is the only open tab in this pane. Its catalog group and
      // closed descendants are discoverable without opening any views.
      expect(wave.element().getAttribute("aria-expanded")).toBe("false");
      await expect.element(workerRow).not.toBeInTheDocument();
      await fixture.input(() => wave.click());
      await expect.element(workerRow).toBeVisible();
      await expect.element(leadRow).toBeVisible();
      await expect.element(reviewerRow).not.toBeInTheDocument();
      await fixture.input(() => review.click());
      await expect.element(reviewerRow).toBeVisible();
      expect(useDeskStore.getState().desk.groups[ownerPane]?.tabs).toEqual([coordinatorKey]);
      expect(onNavigate).not.toHaveBeenCalled();

      // The provider has materialized Worker's shell, while its draft still
      // owns first-send initialization in Main. The catalog link selects it.
      await fixture.input(() => workerRow.click());
      const selectedDraft = useDeskStore.getState().desk;
      expect(selectedDraft).toMatchObject({
        activeGroupId: "g1",
        groups: {
          g1: { tabs: [mainKey, workerDraftKey], activeTabKey: workerDraftKey },
          [ownerPane]: { tabs: [coordinatorKey] },
        },
      });

      await fixture.input(() => reviewerRow.click());
      expect(onNavigate).toHaveBeenLastCalledWith(targetFor(reviewer));
      expect(useDeskStore.getState().desk).toMatchObject({
        activeGroupId: ownerPane,
        groups: {
          g1: { tabs: [mainKey, workerDraftKey] },
          [ownerPane]: { tabs: [coordinatorKey, reviewerKey], previewTabKey: reviewerKey },
        },
      });
      const activateMain = screen.getByRole("button", { name: "Activate group Main", exact: true });
      await fixture.input(() => activateMain.click());
      await fixture.input(() => reviewerRow.click());
      await expect.element(reviewerRow).toHaveAttribute("aria-current", "page");
      expect(useDeskStore.getState().desk.groups[ownerPane]?.tabs).toEqual([
        coordinatorKey,
        reviewerKey,
      ]);
      await fixture.input(() => wave.click());
      await expect.element(reviewerRow).toHaveAttribute("aria-current", "page");
      await expect.element(workerRow).not.toBeInTheDocument();

      const clear = screen.getByRole("button", { name: "Clear desk", exact: true });
      await fixture.input(() => clear.click());
      expect(useDeskStore.getState().desk.groups[ownerPane]?.tabs).toEqual([reviewerKey]);
      await expect.element(wave).toHaveAttribute("aria-expanded", "false");
      await expect.element(reviewerRow).toHaveAttribute("aria-current", "page");
      await expect.element(clear).toBeDisabled();
    } finally {
      await fixture.cleanup();
    }
  });

  it("pins and unpins the underlying chat without moving the Desk tab", async () => {
    const { screen, onNavigate } = await setup();
    const row = screen.getByRole("button", { name: "Chat fixture", exact: true });
    const before = useDeskStore.getState().desk;
    try {
      mocks.showMenu.mockResolvedValueOnce("pin");
      openRowMenu(row.element());
      await expect.element(row.getByRole("img", { name: "Pinned" })).toBeVisible();
      mocks.showMenu.mockResolvedValueOnce("unpin");
      openRowMenu(row.element());
      await expect.element(row.getByRole("img", { name: "Pinned" })).not.toBeInTheDocument();
      expect(mocks.showMenu.mock.calls[1]?.[0]).toContainEqual({
        id: "unpin",
        label: "Unpin chat",
      });
      expect(useDeskStore.getState().desk).toBe(before);
      expect(onNavigate).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("keeps duplicate pending across repeated menu gestures and preserves the original tab", async () => {
    const { screen, onNavigate } = await setup();
    let acknowledge!: () => void;
    const acknowledgement = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    mocks.duplicate.mockReturnValueOnce(acknowledgement);
    mocks.showMenu.mockResolvedValue("duplicate");
    const row = screen.getByRole("button", { name: "Chat fixture", exact: true });
    const before = useDeskStore.getState().desk;
    try {
      openRowMenu(row.element());
      await expect.poll(() => mocks.duplicate.mock.calls.length).toBe(1);
      openRowMenu(row.element());
      await expect.poll(() => mocks.showMenu.mock.calls.length).toBe(2);
      expect(mocks.showMenu.mock.calls[1]?.[0]).toContainEqual({
        id: "duplicate",
        label: "Duplicate chat",
        disabled: true,
      });
      expect(mocks.duplicate).toHaveBeenCalledExactlyOnceWith(chat.threadRef);
      expect(useDeskStore.getState().desk).toBe(before);
      acknowledge();
      await acknowledgement;
      expect(useDeskStore.getState().desk).toBe(before);
      expect(onNavigate).not.toHaveBeenCalled();
    } finally {
      acknowledge();
      await acknowledgement;
      await screen.unmount();
    }
  });

  it("rejects a delayed duplicate choice when the clicked chat becomes busy", async () => {
    const { screen, onNavigate } = await setup();
    const reply = deferredMenu();
    mocks.showMenu.mockReturnValueOnce(reply.promise);
    const before = useDeskStore.getState().desk;
    try {
      openRowMenu(screen.getByRole("button", { name: "Chat fixture", exact: true }).element());
      await expect.poll(() => mocks.showMenu.mock.calls.length).toBe(1);
      mocks.working = true;
      reply.answer("duplicate");
      await reply.promise;
      // This fresh menu also exposes the current refusal rather than keeping
      // the eligibility captured before the source changed.
      openRowMenu(screen.getByRole("button", { name: "Chat fixture", exact: true }).element());
      await expect.poll(() => mocks.showMenu.mock.calls.length).toBe(2);
      expect(mocks.showMenu.mock.calls[1]?.[0]).toContainEqual({
        id: "duplicate",
        label: "Duplicate chat",
        disabled: true,
      });
      expect(mocks.duplicate).not.toHaveBeenCalled();
      expect(useDeskStore.getState().desk).toBe(before);
      expect(onNavigate).not.toHaveBeenCalled();
    } finally {
      reply.answer(null);
      await reply.promise;
      await screen.unmount();
    }
  });

  it("discards a delayed rename choice after the tab was closed and reopened", async () => {
    const { screen } = await setup();
    const reply = deferredMenu();
    mocks.showMenu.mockReturnValueOnce(reply.promise);
    openRowMenu(screen.getByRole("button", { name: "Chat fixture", exact: true }).element());
    await expect.poll(() => mocks.showMenu.mock.calls.length).toBe(1);
    // Use the real navigation reducer: the same ID is a new open-tab intent,
    // even if React has not yet committed the intermediate row removal.
    useDeskStore.getState().dispatch({ type: "close", tabKey: deskTabKey(chat) });
    useDeskStore.getState().dispatch({ type: "reopen" });
    const reopened = useDeskStore.getState().desk;
    reply.answer("rename");
    await reply.promise;
    expect(useDeskStore.getState().desk).toBe(reopened);
    expect(reopened.groups.g1?.tabs).toContain(deskTabKey(chat));
    await expect
      .element(screen.getByRole("textbox", { name: "Chat title" }))
      .not.toBeInTheDocument();
    expect(mocks.rename).not.toHaveBeenCalled();
  });

  it("accepts only the latest row's menu and preserves an unchanged close choice", async () => {
    const { screen, onNavigate } = await setup();
    const first = deferredMenu();
    const second = deferredMenu();
    mocks.showMenu.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    openRowMenu(screen.getByRole("button", { name: "Chat fixture", exact: true }).element());
    openRowMenu(screen.getByRole("button", { name: "New chat", exact: true }).element());
    const original = useDeskStore.getState().desk;
    first.answer("close");
    await first.promise;
    expect(useDeskStore.getState().desk).toBe(original);
    second.answer("close");
    await second.promise;
    expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([deskTabKey(chat)]);
    expect(mocks.archive).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it.each(["row", "sidebar"])(
    "revokes an unanswered chat mutation when its %s unmounts",
    async (unmount) => {
      const { screen } = await setup();
      const reply = deferredMenu();
      mocks.showMenu.mockReturnValueOnce(reply.promise);
      openRowMenu(screen.getByRole("button", { name: "Chat fixture", exact: true }).element());
      if (unmount === "sidebar") await screen.unmount();
      else {
        useDeskStore.getState().dispatch({ type: "close", tabKey: deskTabKey(chat) });
        await expect
          .element(screen.getByRole("button", { name: "Chat fixture", exact: true }))
          .not.toBeInTheDocument();
      }
      reply.answer("delete-forever");
      await reply.promise;
      expect(mocks.confirm).not.toHaveBeenCalled();
      expect(mocks.delete).not.toHaveBeenCalled();
      expect(mocks.hardDelete).not.toHaveBeenCalled();
    },
  );

  it("keeps a directly started rename after an older menu answers", async () => {
    const { screen } = await setup();
    const reply = deferredMenu();
    mocks.showMenu.mockReturnValueOnce(reply.promise);
    const row = screen.getByRole("button", { name: "Chat fixture", exact: true });
    openRowMenu(row.element());
    row.element().focus();
    await userEvent.keyboard("{F2}");
    const original = useDeskStore.getState().desk;
    reply.answer("close");
    await reply.promise;
    expect(useDeskStore.getState().desk).toBe(original);
    await expect.element(screen.getByRole("textbox", { name: "Chat title" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
  });

  it("keeps server chat actions bound to the clicked chat after another tab is selected", async () => {
    const { screen } = await setup();
    await screen.getByRole("button", { name: "Chat fixture", exact: true }).click();
    const reply = deferredMenu();
    mocks.showMenu.mockReturnValueOnce(reply.promise);
    openRowMenu(screen.getByRole("button", { name: "Chat fixture", exact: true }).element());
    useDeskStore.getState().dispatch({ type: "select", tabKey: deskTabKey(draft) });
    reply.answer("delete-forever");
    await reply.promise;
    await expect.poll(() => mocks.hardDelete.mock.calls.length).toBe(1);
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.delete).toHaveBeenCalledExactlyOnceWith(chat.threadRef);
    expect(mocks.hardDelete).toHaveBeenCalledExactlyOnceWith(chat.threadRef, { confirm: false });
  });

  it("copies the agent group ID by right click without expanding or navigating", async (context) => {
    const fixture = createDeskActionFixture(context);
    const groupId = ThreadGroupId.make("wave-42");
    const owner = summary("Coordinator", {
      ownedGroups: [{ id: groupId, title: "Wave", createdAt }],
    });
    const previewThreadGroupDeletion = vi.fn();
    const api = { orchestration: { previewThreadGroupDeletion } };
    mocks.readEnvironmentApi.mockImplementation((id) => (id === environmentId ? api : undefined));
    useDeskStore.getState().dispatch({ type: "open", target: targetFor(owner) });
    const { screen, onNavigate } = await fixture.mount([owner, summary("Worker", { groupId })]);
    const heading = screen.getByRole("button", { name: "Wave 1 chat", exact: true });
    try {
      mocks.showMenu.mockResolvedValueOnce("copy-group-id");
      await fixture.input(() => heading.click({ button: "right" }));
      await expect.poll(() => mocks.copy.mock.calls.length).toBe(1);
      expect(mocks.copy).toHaveBeenCalledExactlyOnceWith(groupId);
      expect(mocks.showMenu).toHaveBeenCalledOnce();
      expect(mocks.showMenu.mock.calls[0]?.[0]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "copy-group-id", label: "Copy group ID" }),
          expect.objectContaining({ id: "delete-group", label: "Move group to Trash…" }),
          expect.objectContaining({
            id: "delete-group-permanently",
            label: "Delete permanently…",
            destructive: true,
          }),
        ]),
      );
      await expect.element(heading).toHaveAttribute("aria-expanded", "false");
      expect(onNavigate).not.toHaveBeenCalled();
      expect(previewThreadGroupDeletion).not.toHaveBeenCalled();
      expect(mocks.deleteGroup).not.toHaveBeenCalled();
      expect(mocks.hardDelete).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  });

  it("binds permanent deletion to the approved group review after a cancellation", async (context) => {
    const fixture = createDeskActionFixture(context);
    const groupId = ThreadGroupId.make("workers");
    const nested = ThreadGroupId.make("review");
    const owner = summary("Coordinator", {
      ownedGroups: [{ id: groupId, title: "Workers", createdAt }],
    });
    const lead = summary("Lead", {
      groupId,
      ownedGroups: [{ id: nested, title: "Review", createdAt }],
    });
    const reviewer = summary("Reviewer", { groupId: nested });
    const preview: ThreadGroupDeletionPreview = {
      groupId,
      ownerThreadId: owner.id,
      title: "Workers",
      threadIds: [lead.id, reviewer.id],
      groupIds: [groupId, nested],
      runningCount: 0,
      archivedCount: 0,
    };
    const previewThreadGroupDeletion = vi.fn().mockResolvedValue(structuredClone(preview));
    const previewThreadDeletion = vi.fn(
      async ({ threadId, trashCommandId }: { threadId: ThreadId; trashCommandId: CommandId }) => ({
        enabled: true,
        ticket: `ticket-${threadId}-${trashCommandId}`,
        providers: [{ name: "Work", count: 1, remote: false, descendants: false }],
        unverified: 0,
      }),
    );
    const dispatchCommand = vi.fn();
    const api = {
      orchestration: { previewThreadGroupDeletion, previewThreadDeletion, dispatchCommand },
    };
    mocks.readEnvironmentApi.mockImplementation((id) => (id === environmentId ? api : undefined));
    mocks.hardDelete.mockResolvedValue({ deleted: true });
    useDeskStore.getState().dispatch({ type: "open", target: targetFor(owner) });
    const { screen, onNavigate } = await fixture.mount([owner, lead, reviewer]);
    const heading = screen.getByRole("button", { name: "Workers 1 chat", exact: true });
    const actions = screen.getByRole("button", { name: "Group actions for Workers" });
    const review = async () => {
      mocks.showMenu.mockResolvedValueOnce("delete-group-permanently");
      await fixture.input(() => heading.hover());
      await fixture.input(() => actions.click());
      await expect
        .element(page.getByRole("switch", { name: "Also delete provider history" }))
        .toBeChecked();
      expect(mocks.deleteGroup).not.toHaveBeenCalled();
      expect(mocks.hardDelete).not.toHaveBeenCalled();
    };
    try {
      await review();
      await fixture.input(() => page.getByRole("button", { name: "Cancel", exact: true }).click());
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      expect(mocks.deleteGroup).not.toHaveBeenCalled();
      expect(mocks.hardDelete).not.toHaveBeenCalled();

      // A new review must own both the group mutation and every member's
      // history ticket. The cancelled request must contribute no authority.
      const cancelledId = previewThreadDeletion.mock.calls[0]?.[0].trashCommandId;
      expect(cancelledId).toEqual(expect.any(String));
      previewThreadDeletion.mockClear();
      await review();
      await fixture.input(() =>
        page.getByRole("button", { name: "Delete permanently", exact: true }).click(),
      );
      await expect.poll(() => mocks.hardDelete.mock.calls.length).toBe(2);
      expect(mocks.deleteGroup).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          environmentId,
          groupId,
          ownerThreadId: owner.id,
          expectedMembership: preview,
          commandId: expect.any(String),
        }),
      );
      const commandId = mocks.deleteGroup.mock.calls[0]?.[0].commandId;
      expect(commandId).not.toBe(cancelledId);
      await expect
        .poll(() => dispatchCommand.mock.calls)
        .toEqual([
          [
            expect.objectContaining({
              type: "thread.group.purge",
              groupId,
              expectedDeletionId: commandId,
              commandId: expect.any(String),
            }),
          ],
        ]);
      expect(dispatchCommand.mock.calls[0]?.[0].commandId).not.toBe(commandId);
      expect(previewThreadDeletion).toHaveBeenCalledTimes(2);
      for (const threadId of preview.threadIds) {
        expect(previewThreadDeletion).toHaveBeenCalledWith({ threadId, trashCommandId: commandId });
        expect(mocks.hardDelete).toHaveBeenCalledWith(
          { environmentId, threadId },
          expect.objectContaining({
            confirm: false,
            expectedDeletionId: commandId,
            historyTicket: `ticket-${threadId}-${commandId}`,
          }),
        );
      }
      expect(mocks.delete).not.toHaveBeenCalled();
      expect(onNavigate).not.toHaveBeenCalled();
      await expect.element(heading).toHaveAttribute("aria-expanded", "false");
    } finally {
      await fixture.cleanup();
    }
  });

  it("warns about grouped workers before deleting a parent even when the worker has no open tab", async (context) => {
    const fixture = createDeskActionFixture(context);
    const groupId = ThreadGroupId.make("agents");
    const owner = summary("Coordinator", {
      ownedGroups: [{ id: groupId, title: "Agents", createdAt }],
    });
    useDeskStore.getState().dispatch({ type: "open", target: targetFor(owner) });
    const { screen } = await fixture.mount([owner, summary("Worker", { groupId })]);
    try {
      mocks.showMenu.mockResolvedValueOnce("delete-forever");
      mocks.confirm.mockResolvedValueOnce(false);
      openRowMenu(screen.getByRole("button", { name: owner.title, exact: true }).element());
      await expect.poll(() => mocks.confirm.mock.calls.length).toBe(1);
      expect(mocks.showMenu.mock.calls[0]?.[0]).toContainEqual(
        expect.objectContaining({ id: "delete", label: "Move chat and groups to Trash" }),
      );
      expect(mocks.confirm.mock.calls[0]?.[0]).toContain(
        "including nested chats, will move to Trash",
      );
      expect(mocks.delete).not.toHaveBeenCalled();
      expect(mocks.hardDelete).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  });

  it("requires permanent-delete consent before any existing lifecycle action and preserves exact scope", async () => {
    const { screen } = await setup();
    const row = screen.getByRole("button", { name: "Chat fixture", exact: true });
    const open = () =>
      row
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    mocks.showMenu.mockResolvedValue("delete-forever");
    mocks.confirm.mockResolvedValueOnce(false);
    open();
    await expect.poll(() => mocks.confirm.mock.calls.length).toBe(1);
    expect(mocks.delete).not.toHaveBeenCalled();
    expect(mocks.hardDelete).not.toHaveBeenCalled();
    expect(useDeskStore.getState().desk.targets[deskTabKey(chat)]).toEqual(chat);
    open();
    await expect.poll(() => mocks.hardDelete.mock.calls.length).toBe(1);
    expect(mocks.delete).toHaveBeenCalledExactlyOnceWith(
      chat.kind === "server" ? chat.threadRef : null,
    );
    expect(mocks.hardDelete).toHaveBeenCalledExactlyOnceWith(
      chat.kind === "server" ? chat.threadRef : null,
      { confirm: false },
    );
    expect(mocks.delete.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.hardDelete.mock.invocationCallOrder[0]!,
    );
    await expect
      .poll(() => Object.values(useDeskStore.getState().desk.groups).flatMap((group) => group.tabs))
      .not.toContain(deskTabKey(chat));
  });

  it("keeps drafts view-only and refuses archive after the chat becomes busy", async () => {
    const { screen } = await setup();
    const draftRow = screen.getByRole("button", { name: "New chat", exact: true });
    // A transport/menu implementation cannot manufacture a server action for
    // an unpromoted local draft even if it returns an absent action ID.
    mocks.showMenu.mockResolvedValueOnce("duplicate");
    draftRow
      .element()
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await expect.poll(() => mocks.showMenu.mock.calls.length).toBe(1);
    expect(mocks.showMenu.mock.calls[0]?.[0]).toEqual([{ id: "close", label: "Close tab" }]);
    expect(mocks.duplicate).not.toHaveBeenCalled();
    mocks.working = true;
    mocks.showMenu.mockResolvedValueOnce("archive");
    screen
      .getByRole("button", { name: "Chat fixture", exact: true })
      .element()
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await expect.poll(() => mocks.showMenu.mock.calls.length).toBe(2);
    expect(mocks.showMenu.mock.calls[1]?.[0][0]).toEqual({
      id: "copy-thread-id",
      label: "Copy chat reference",
    });
    expect(mocks.showMenu.mock.calls[1]?.[0]).toContainEqual({
      id: "archive",
      label: "Archive chat",
      disabled: true,
    });
    expect(mocks.archive).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it("shows confirmed deletion only on the affected chat and deduplicates pending requests", async (context) => {
    const fixture = createDeskActionFixture(context);
    const peer = summary("Another chat");
    const { dispatch } = useDeskStore.getState();
    dispatch({ type: "open", target: chat });
    dispatch({ type: "open", target: targetFor(peer) });
    const { screen } = await fixture.mount([
      summary("Chat fixture", { id: chat.threadRef.threadId }),
      peer,
    ]);
    const row = screen.getByRole("button", { name: "Chat fixture", exact: true });
    const other = screen.getByRole("button", { name: peer.title, exact: true });
    const open = () => fixture.input(() => row.click({ button: "right" }));
    // Release the synthetic dialog and purge even if a preceding assertion fails.
    let consent!: (accepted: boolean) => void;
    let finishPurge!: () => void;
    const decision = new Promise<boolean>((resolve) => {
      consent = resolve;
    });
    const purge = new Promise<void>((resolve) => {
      finishPurge = resolve;
    });
    const release = () => {
      consent(false);
      finishPurge();
    };
    context.signal.addEventListener("abort", release, { once: true });
    try {
      mocks.confirm.mockReturnValueOnce(decision);
      mocks.hardDelete.mockReturnValueOnce(purge);
      mocks.showMenu.mockResolvedValue("delete-forever");
      await open();
      await expect.poll(() => mocks.confirm.mock.calls.length).toBe(1);
      await open();
      expect(mocks.showMenu.mock.calls[1]?.[0]).toContainEqual({
        id: "delete-forever",
        label: "Delete permanently…",
        destructive: true,
        disabled: true,
      });
      expect(row.element().hasAttribute("aria-busy")).toBe(false);
      expect(mocks.confirm).toHaveBeenCalledOnce();
      expect(mocks.delete).not.toHaveBeenCalled();
      consent(false);
      await decision;

      await open();
      await expect.poll(() => mocks.hardDelete.mock.calls.length).toBe(1);
      await expect.element(row).toHaveAttribute("aria-busy", "true");
      await expect.element(row.getByText("Deleting chat…")).toBeVisible();
      expect(other.element().hasAttribute("aria-busy")).toBe(false);
      await open();
      expect(mocks.showMenu.mock.calls[3]?.[0]).toContainEqual({
        id: "delete-forever",
        label: "Deleting chat…",
        destructive: true,
        disabled: true,
      });
      expect(mocks.confirm).toHaveBeenCalledTimes(2);
      expect(mocks.delete).toHaveBeenCalledOnce();
      expect(mocks.hardDelete).toHaveBeenCalledOnce();
      finishPurge();
      await expect
        .poll(() =>
          Object.values(useDeskStore.getState().desk.groups).flatMap((group) => group.tabs),
        )
        .not.toContain(deskTabKey(chat));
      await expect.element(other).toBeInTheDocument();
    } finally {
      release();
      context.signal.removeEventListener("abort", release);
      await fixture.cleanup();
    }
  });

  it("rechecks archive idleness after the menu answers", async () => {
    const { screen } = await setup();
    const reply = deferredMenu();
    mocks.showMenu.mockReturnValueOnce(reply.promise);
    screen
      .getByRole("button", { name: "Chat fixture", exact: true })
      .element()
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await expect.poll(() => mocks.showMenu.mock.calls.length).toBe(1);
    expect(mocks.showMenu.mock.calls[0]?.[0]).toContainEqual({
      id: "archive",
      label: "Archive chat",
      disabled: false,
    });
    // A new turn starts while the menu is open: the stale choice is refused.
    mocks.working = true;
    reply.answer("archive");
    await reply.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.archive).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(
      Object.values(useDeskStore.getState().desk.groups).flatMap((group) => group.tabs),
    ).toContain(deskTabKey(chat));
  });

  it("saves group names on blur and ignores IME Enter and Escape during composition", async () => {
    const { screen, onNavigate } = await setup();
    try {
      await screen.getByRole("button", { name: "Activate group Main" }).click();
      onNavigate.mockClear();
      await userEvent.keyboard("{F2}");
      const input = screen.getByRole("textbox", { name: "Group name" });
      await input.fill("開発");
      for (const key of ["Enter", "Escape"]) {
        input
          .element()
          .dispatchEvent(new KeyboardEvent("keydown", { key, isComposing: true, bubbles: true }));
        await expect.element(input).toHaveValue("開発");
        expect(useDeskStore.getState().desk.groups.g1?.name).toBe("Main");
      }
      const outside = screen.getByRole("button", { name: "Outside Desk" });
      await outside.click();
      await expect.element(input).not.toBeInTheDocument();
      expect(useDeskStore.getState().desk.groups.g1?.name).toBe("開発");
      expect(document.activeElement).toBe(outside.element());
      expect(onNavigate).not.toHaveBeenCalled();
      expect(mocks.rename).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("discards an unfinished group edit when the environment changes before blur", async () => {
    const { screen } = await setup();
    const otherEnvironmentId = EnvironmentId.make("other-group-fixture");
    try {
      await screen.getByRole("button", { name: "Activate group Main" }).hover();
      await screen.getByRole("button", { name: "Rename group Main" }).click();
      const input = screen.getByRole("textbox", { name: "Group name" });
      await input.fill("Old environment name");
      const element = input.element() as HTMLInputElement;
      // Exercise the narrow interval before React removes the old editor as
      // well as the remount: a blur must not target the new layout's reused g1.
      useDeskStore.getState().bindEnvironment(otherEnvironmentId);
      element.blur();
      await expect.element(input).not.toBeInTheDocument();
      expect(useDeskStore.getState().desk.environmentId).toBe(otherEnvironmentId);
      expect(useDeskStore.getState().desk.groups.g1?.name).toBe("Main");
      await expect
        .element(screen.getByRole("button", { name: "Activate group Main" }))
        .toBeVisible();
      expect(mocks.rename).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
      localStorage.removeItem(`cafe-code:desk:v1:${otherEnvironmentId}`);
    }
  });

  it("offers direct rename and retains an editable title after failure", async () => {
    const { screen, onNavigate } = await setup();
    try {
      mocks.rename.mockRejectedValueOnce(new Error("Reconnect to this environment."));
      await screen.getByRole("button", { name: "Chat fixture", exact: true }).hover();
      await screen.getByRole("button", { name: "Rename Chat fixture" }).click();
      await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
      await screen.getByRole("textbox", { name: "Chat title" }).fill("A useful title");
      await userEvent.keyboard("{Enter}");
      await expect.element(screen.getByRole("alert")).toMatchTextContent("Could not rename");
      expect(screen.getByRole("alert").element().textContent).not.toContain(
        "Reconnect to this environment.",
      );
      await expect
        .element(screen.getByRole("textbox", { name: "Chat title" }))
        .toHaveValue("A useful title");
      expect(onNavigate).not.toHaveBeenCalled();
      await userEvent.keyboard("{Enter}");
      await expect
        .element(screen.getByRole("textbox", { name: "Chat title" }))
        .not.toBeInTheDocument();
      expect(mocks.rename).toHaveBeenLastCalledWith(
        chat.threadRef,
        "A useful title",
        "Chat fixture",
      );
      expect(mocks.rename).toHaveBeenCalledTimes(2);
    } finally {
      await screen.unmount();
    }
  });

  it("saves on blur and does not interpret IME confirmation as submission", async () => {
    const { screen, onNavigate } = await setup();
    try {
      await screen.getByRole("button", { name: "Chat fixture", exact: true }).hover();
      await screen.getByRole("button", { name: "Rename Chat fixture" }).click();
      const input = screen.getByRole("textbox", { name: "Chat title" });
      const element = input.element() as HTMLInputElement;
      expect(element.selectionStart).toBe(0);
      expect(element.selectionEnd).toBe("Chat fixture".length);
      await input.fill("A new title");
      element.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      );
      expect(mocks.rename).not.toHaveBeenCalled();
      await screen.getByRole("button", { name: "Outside Desk" }).click();
      await expect.element(input).not.toBeInTheDocument();
      expect(mocks.rename).toHaveBeenCalledExactlyOnceWith(
        chat.threadRef,
        "A new title",
        "Chat fixture",
      );
      expect(onNavigate).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("submits once when Enter is followed by blur before the response", async () => {
    const { screen } = await setup();
    let resolve!: () => void;
    mocks.rename.mockImplementationOnce(
      () =>
        new Promise<void>((done) => {
          resolve = done;
        }),
    );
    try {
      await screen.getByRole("button", { name: "Chat fixture", exact: true }).hover();
      await screen.getByRole("button", { name: "Rename Chat fixture" }).click();
      const input = screen.getByRole("textbox", { name: "Chat title" });
      await input.fill("Delayed rename");
      await userEvent.keyboard("{Enter}");
      expect(mocks.rename).toHaveBeenCalledOnce();
      await expect.element(input).toHaveAttribute("readonly");
      const outside = screen.getByRole("button", { name: "Outside Desk" });
      await outside.click();
      expect(mocks.rename).toHaveBeenCalledOnce();
      resolve();
      await expect.element(input).not.toBeInTheDocument();
      expect(document.activeElement).toBe(outside.element());
      expect(mocks.rename).toHaveBeenCalledOnce();
    } finally {
      resolve?.();
      await screen.unmount();
    }
  });
});
