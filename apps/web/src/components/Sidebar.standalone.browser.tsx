import "../index.css";
import { EnvironmentId, ProviderDriverKind, ThreadId } from "@cafecode/contracts";
import { scopeThreadRef, scopedThreadKey } from "@cafecode/client-runtime";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { page, userEvent } from "vitest/browser";
import { useState } from "react";
import { render } from "vitest-browser-react";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { showContextMenu } from "../contextMenuView";
import { useThreadSelectionStore } from "../threadSelectionStore";
import type { SidebarThreadSummary } from "../types";
import { buildStandaloneCatalog } from "./sidebar/standaloneNavigation.logic";
import { SidebarStandaloneChats } from "./Sidebar";

const mocks = vi.hoisted(() => ({
  archive: vi.fn(),
  delete: vi.fn(),
  trash: vi.fn(),
  rename: vi.fn(),
  duplicate: vi.fn(),
  deleteGroup: vi.fn(),
  showMenu: vi.fn(),
  copyText: vi.fn<(value: string) => Promise<void>>(),
  confirm: vi.fn(),
}));
vi.mock("../hooks/useThreadActions", () => ({
  useThreadActions: () => ({
    archiveThreadWithUndo: mocks.archive,
    moveThreadsToTrash: mocks.delete,
    moveThreadToTrash: mocks.trash,
    duplicateThread: vi.fn(),
    deleteThreadGroup: vi.fn(),
  }),
}));
// This row fixture owns only the menu boundary. Importing the real API from
// an asynchronous mock pulls in runtime/service, which imports this same API
// back; it also unnecessarily admits the real transport graph into the test.
vi.mock("../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: mocks.showMenu },
    dialogs: { confirm: mocks.confirm },
  }),
  ensureLocalApi: () => ({
    contextMenu: { show: mocks.showMenu },
    dialogs: { confirm: mocks.confirm },
  }),
}));
vi.mock("../threadRename", () => ({ renameThread: mocks.rename }));
vi.mock("../lib/copyToClipboard", () => ({ copyTextToClipboard: mocks.copyText }));
vi.mock("../hooks/useSettings", async () => {
  const { DEFAULT_UNIFIED_SETTINGS } = await import("@cafecode/contracts/settings");
  const settings = { ...DEFAULT_UNIFIED_SETTINGS };
  return {
    getClientSettings: () => settings,
    useClientSettingsHydrated: () => true,
    __resetClientSettingsPersistenceForTests: vi.fn(),
    useSettings: (selector?: (settings: typeof DEFAULT_UNIFIED_SETTINGS) => unknown) =>
      selector ? selector(settings) : settings,
    useUpdateSettings: () => ({ updateSettings: vi.fn() }),
  };
});

const environmentId = EnvironmentId.make("standalone-navigation-fixture");
const saved: SidebarThreadSummary = {
  environmentId,
  id: ThreadId.make("saved-chat"),
  projectId: null,
  title: "Saved standalone chat",
  interactionMode: "default",
  session: null,
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-02T00:00:00Z",
  archivedAt: null,
  latestTurn: null,
  branch: null,
  worktreePath: null,
  latestUserMessageAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
};
function standaloneFixture(
  id: string,
  title: string,
  latestUserMessageAt: string,
  extra: Partial<SidebarThreadSummary> = {},
): SidebarThreadSummary {
  return { ...saved, id: ThreadId.make(id), title, latestUserMessageAt, ...extra };
}
const draftId = DraftId.make("unsent-standalone-draft");
let menuFixtureCleanup: (() => Promise<void>) | null = null;
beforeEach(async () => {
  await page.viewport(1100, 800);
  mocks.archive.mockReset();
  mocks.archive.mockResolvedValue(undefined);
  mocks.delete.mockReset();
  mocks.delete.mockResolvedValue(undefined);
  mocks.trash.mockReset();
  mocks.trash.mockResolvedValue(undefined);
  mocks.rename.mockReset();
  mocks.rename.mockResolvedValue(undefined);
  mocks.duplicate.mockReset().mockResolvedValue(undefined);
  mocks.showMenu.mockReset().mockResolvedValue(undefined);
  mocks.copyText.mockReset().mockResolvedValue(undefined);
  mocks.confirm.mockReset().mockResolvedValue(true);
  useThreadSelectionStore.getState().clearSelection();
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  useComposerDraftStore
    .getState()
    .createStandaloneDraftSession(
      draftId,
      environmentId,
      ThreadId.make("future-chat"),
      "2026-09-03T00:00:00Z",
    );
});
afterEach(async () => {
  await menuFixtureCleanup?.();
  menuFixtureCleanup = null;
  useThreadSelectionStore.getState().clearSelection();
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
});

async function setup(threads: readonly SidebarThreadSummary[] = [saved]) {
  const onOpen = vi.fn();
  const onExpansionChange = vi.fn();
  const onNewChat = vi.fn();
  const screen = await render(
    <div className="w-72">
      <SidebarStandaloneChats
        onNewChat={onNewChat}
        entries={buildStandaloneCatalog({ threads, sortOrder: "updated_at" })}
        previewCount={8}
        expanded={false}
        activeTarget={null}
        jumpLabelByKey={new Map()}
        onOpen={onOpen}
        onExpansionChange={onExpansionChange}
      />
    </div>,
  );
  return { screen, onOpen, onNewChat };
}

/** Retain late renders and native input through cancellation before the shared
 * sidebar stores are reset. Menu admission itself never changes the chat. */
function createStandaloneMenuFixture(context: TestContext, closeMenu?: () => Promise<void>) {
  let retired = false;
  let rendering: ReturnType<typeof setup> | undefined;
  let completion: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();
  const cleanup = () => {
    retired = true;
    return (completion ??= Promise.resolve().then(async () => {
      await Promise.allSettled([...pending]);
      await closeMenu?.();
      const mounted = await rendering?.catch(() => null);
      await mounted?.screen.unmount();
      context.signal.removeEventListener("abort", retire);
    }));
  };
  const retire = () => {
    void cleanup();
  };
  context.signal.addEventListener("abort", retire, { once: true });
  context.onTestFinished(cleanup);
  menuFixtureCleanup = cleanup;
  if (context.signal.aborted) retire();
  return {
    async mount(threads: readonly SidebarThreadSummary[]) {
      if (retired) throw new Error("Standalone menu fixture retired");
      rendering = setup(threads);
      const mounted = await rendering;
      if (retired) {
        await cleanup();
        throw new Error("Standalone menu fixture retired");
      }
      return mounted;
    },
    async input(operation: () => Promise<unknown>) {
      if (retired) throw new Error("Standalone menu fixture retired");
      const promise = operation();
      pending.add(promise);
      try {
        await promise;
      } finally {
        pending.delete(promise);
      }
    },
  };
}

describe("standalone Chats catalog", () => {
  it("copies the ID of the right-clicked chat while another chat is active", async (context) => {
    let menu: Promise<string | null> | undefined;
    const owner = createStandaloneMenuFixture(context, async () => {
      if (!menu) return;
      await showContextMenu([]);
      await menu;
    });
    const source = standaloneFixture("copy-source", "Chat to copy", "2026-09-03T00:00:00Z");
    const { screen, onOpen } = await owner.mount([saved, source]);
    mocks.showMenu.mockImplementationOnce((items, position) => {
      menu = showContextMenu(items, position);
      return menu;
    });
    await owner.input(() =>
      screen.getByTestId(`thread-row-${source.id}`).click({ button: "right" }),
    );
    expect(mocks.copyText).not.toHaveBeenCalled();
    const chatMenu = page.getByRole("menu");
    const firstItem = chatMenu.getByRole("menuitem").first();
    await owner.input(() => expect.element(firstItem).toHaveTextContent("Copy chat reference"));
    const separators = chatMenu.getByRole("separator").elements();
    expect(separators).toHaveLength(1);
    expect(separators[0]?.nextElementSibling).toBe(
      chatMenu.getByRole("menuitem", { name: "Move to Trash", exact: true }).element(),
    );
    await owner.input(() => firstItem.click());
    await owner.input(() => expect.poll(() => mocks.copyText.mock.calls).toEqual([[source.id]]));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("offers archive without an inline delete action or row navigation", async () => {
    const { screen, onOpen } = await setup();
    try {
      const row = screen.getByTestId(`thread-row-${saved.id}`);
      await row.hover();
      await expect
        .element(screen.getByRole("button", { name: `Delete ${saved.title}`, exact: true }))
        .not.toBeInTheDocument();
      const archive = screen.getByRole("button", { name: `Archive ${saved.title}`, exact: true });
      await expect.element(archive).toBeVisible();
      (archive.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      expect(mocks.archive).toHaveBeenCalledExactlyOnceWith(
        scopeThreadRef(environmentId, saved.id),
      );
      expect(mocks.delete).not.toHaveBeenCalled();
      expect(mocks.trash).not.toHaveBeenCalled();
      expect(onOpen).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });
  it("keeps unsent drafts out of the saved Chats catalog without discarding content", async () => {
    useComposerDraftStore.getState().setPrompt(draftId, "Keep this unsent message");
    const original = useComposerDraftStore.getState().getDraftSession(draftId);
    const { screen, onOpen, onNewChat } = await setup([]);
    try {
      await expect.element(screen.getByText("No chats yet")).toBeVisible();
      await screen.getByRole("button", { name: "New chat", exact: true }).click();
      expect(onNewChat).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-testid^="thread-row-"]')).toBeNull();
      await expect.element(screen.getByText("Keep this unsent message")).not.toBeInTheDocument();
      expect(useComposerDraftStore.getState().getDraftSession(draftId)).toBe(original);
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
        "Keep this unsent message",
      );
      expect(mocks.archive).not.toHaveBeenCalled();
      expect(mocks.delete).not.toHaveBeenCalled();
      expect(onOpen).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });
  it("renders standalone rows cleanly without repository PR status or worktree actions", async () => {
    const forged = buildStandaloneCatalog({
      threads: [{ ...saved, branch: "foreign-branch", worktreePath: "/private/foreign-project" }],
      sortOrder: "updated_at",
    });
    const screen = await render(
      <SidebarStandaloneChats
        onNewChat={vi.fn()}
        entries={forged}
        previewCount={8}
        expanded={false}
        activeTarget={null}
        jumpLabelByKey={new Map()}
        onOpen={vi.fn()}
        onExpansionChange={vi.fn()}
      />,
    );
    try {
      await expect.element(screen.getByTestId(`thread-row-${saved.id}`)).toBeVisible();
    } finally {
      await screen.unmount();
    }
  });
  it("reuses saved-row inline F2 rename, exact scoped archive, and click navigation", async () => {
    const { screen, onOpen } = await setup();
    try {
      const row = screen.getByTestId(`thread-row-${saved.id}`);
      await row.click();
      expect(onOpen).toHaveBeenCalledExactlyOnceWith(
        {
          kind: "server",
          threadRef: scopeThreadRef(environmentId, saved.id),
        },
        true,
      );
      const archive = screen.getByTestId(`thread-archive-${saved.id}`);
      (row.element() as HTMLElement).focus();
      await userEvent.keyboard("{F2}");
      const input = screen.getByRole("textbox", { name: "Chat title" });
      await input.fill("Canonical title");
      await userEvent.keyboard("{Enter}");
      await expect.element(input).not.toBeInTheDocument();
      expect(mocks.rename).toHaveBeenCalledExactlyOnceWith(
        scopeThreadRef(environmentId, saved.id),
        "Canonical title",
        saved.title,
      );
      await archive.click();
      expect(mocks.archive).toHaveBeenCalledExactlyOnceWith(
        scopeThreadRef(environmentId, saved.id),
      );
    } finally {
      await screen.unmount();
    }
  });
  it("keeps modified selection environment-scoped and does not navigate on Ctrl/Cmd click", async () => {
    const { screen, onOpen } = await setup();
    try {
      const key = scopedThreadKey(scopeThreadRef(environmentId, saved.id));
      const row = screen.getByTestId(`thread-row-${saved.id}`);
      row
        .element()
        .dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, metaKey: true }));
      await vi.waitFor(() =>
        expect(useThreadSelectionStore.getState().selectedThreadKeys.has(key)).toBe(true),
      );
      expect(onOpen).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });
  it("moves one chat or a whole selection to Trash at once, without a confirmation dialog", async () => {
    const other = standaloneFixture("other-chat", "Other standalone chat", "2026-09-03T00:00:00Z");
    const { screen, onOpen } = await setup([saved, other]);
    try {
      mocks.showMenu.mockResolvedValueOnce("delete");
      await screen.getByTestId(`thread-row-${saved.id}`).click({ button: "right" });
      await expect.poll(() => mocks.trash.mock.calls.length).toBe(1);
      expect(mocks.showMenu.mock.calls[0]?.[0]).toContainEqual({
        id: "delete",
        label: "Move to Trash",
        destructive: true,
      });
      expect(mocks.trash).toHaveBeenCalledExactlyOnceWith(scopeThreadRef(environmentId, saved.id));

      // Both rows selected: one batch (and so one Undo toast) for both chats.
      const selection = useThreadSelectionStore.getState();
      for (const thread of [saved, other])
        selection.toggleThread(scopedThreadKey(scopeThreadRef(environmentId, thread.id)));
      mocks.showMenu.mockResolvedValueOnce("delete");
      await screen.getByTestId(`thread-row-${other.id}`).click({ button: "right" });
      await expect.poll(() => mocks.delete.mock.calls.length).toBe(1);
      expect(mocks.showMenu.mock.calls[1]?.[0]).toEqual([
        { id: "delete", label: "Move to Trash (2)", destructive: true },
      ]);
      expect(mocks.delete.mock.calls[0]?.[0]).toEqual(
        expect.arrayContaining([
          scopeThreadRef(environmentId, saved.id),
          scopeThreadRef(environmentId, other.id),
        ]),
      );
      expect(mocks.delete.mock.calls[0]?.[0]).toHaveLength(2);
      expect(mocks.confirm).not.toHaveBeenCalled();
      expect(mocks.trash).toHaveBeenCalledOnce();
      expect(onOpen).not.toHaveBeenCalled();
      await vi.waitFor(() =>
        expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(0),
      );
    } finally {
      await screen.unmount();
    }
  });
  it("archives a saved standalone chat on the first tap on mobile", async () => {
    await page.viewport(390, 800);
    const { screen } = await setup();
    try {
      const archive = screen.getByTestId(`thread-archive-${saved.id}`);
      await expect.element(archive).toBeVisible();
      await archive.click();
      await vi.waitFor(() => expect(mocks.archive).toHaveBeenCalledOnce());
      expect(mocks.archive).toHaveBeenCalledExactlyOnceWith(
        scopeThreadRef(environmentId, saved.id),
      );
    } finally {
      await screen.unmount();
    }
  });

  it("collapses the Chats section, keeping the open chat and surfacing hidden work", async () => {
    const open = standaloneFixture("open-chat", "Chat being viewed", "2026-09-04T00:00:00Z");
    const working = standaloneFixture("working-chat", "Busy chat", "2026-09-03T00:00:00Z", {
      session: {
        provider: ProviderDriverKind.make("codex"),
        status: "running",
        orchestrationStatus: "running",
        createdAt: saved.createdAt,
        updatedAt: saved.updatedAt!,
      },
    });
    const threads = [open, working, saved];
    const onSectionExpandedChange = vi.fn();
    function Harness() {
      const [sectionExpanded, setSectionExpanded] = useState(true);
      return (
        <div className="w-72">
          <SidebarStandaloneChats
            onNewChat={vi.fn()}
            entries={buildStandaloneCatalog({ threads, sortOrder: "updated_at" })}
            previewCount={8}
            expanded={false}
            sectionExpanded={sectionExpanded}
            onSectionExpandedChange={(next) => {
              onSectionExpandedChange(next);
              setSectionExpanded(next);
            }}
            activeTarget={{ kind: "server", threadRef: scopeThreadRef(environmentId, open.id) }}
            jumpLabelByKey={new Map()}
            onOpen={vi.fn()}
            onExpansionChange={vi.fn()}
          />
        </div>
      );
    }
    const screen = await render(<Harness />);
    try {
      const toggle = screen.getByTestId("sidebar-chats-section-toggle");
      await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
      await expect.element(screen.getByTestId(`thread-row-${working.id}`)).toBeVisible();
      await toggle.click();
      expect(onSectionExpandedChange).toHaveBeenLastCalledWith(false);
      await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
      // Like a collapsed project, the chat being viewed stays reachable.
      await expect.element(screen.getByTestId(`thread-row-${open.id}`)).toBeVisible();
      await expect.element(screen.getByTestId(`thread-row-${working.id}`)).not.toBeInTheDocument();
      await expect.element(screen.getByTestId(`thread-row-${saved.id}`)).not.toBeInTheDocument();
      await expect
        .element(screen.getByTestId("sidebar-chats-section-status"))
        .toHaveAttribute("data-status", "Working");
      await toggle.click();
      expect(onSectionExpandedChange).toHaveBeenLastCalledWith(true);
      await expect.element(screen.getByTestId(`thread-row-${working.id}`)).toBeVisible();
      await expect
        .element(screen.getByTestId("sidebar-chats-section-status"))
        .not.toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });
});
