import "../../index.css";
import { EnvironmentId, ThreadId } from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { page, userEvent } from "vitest/browser";
import { useState } from "react";
import { render } from "vitest-browser-react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import type { SidebarThreadSummary } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import { SidebarStandaloneChats } from "../Sidebar";
import { useThreadMetadataDialogStore } from "../ThreadMetadataDialog";
import { buildStandaloneCatalog } from "./standaloneNavigation.logic";
import { SidebarThreadGroupContext } from "./SidebarThreadGroups";
import { buildSidebarThreadGroupIndex } from "./threadGroups.logic";
import { useThreadMoveDialogStore } from "../../threadMoveDialogStore";

const mocks = vi.hoisted(() => ({
  archive: vi.fn(),
  delete: vi.fn(),
  confirmDelete: vi.fn(),
  rename: vi.fn(),
  gitStatus: vi.fn(),
  duplicate: vi.fn(),
  deleteGroup: vi.fn(),
  showMenu: vi.fn(),
  copyText: vi.fn<(value: string) => Promise<void>>(),
  confirm: vi.fn(),
}));

vi.mock("../../hooks/useThreadActions", () => ({
  useThreadActions: () => ({
    archiveThread: mocks.archive,
    deleteThread: mocks.delete,
    confirmAndDeleteThread: mocks.confirmDelete,
    duplicateThread: mocks.duplicate,
    deleteThreadGroup: mocks.deleteGroup,
  }),
}));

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

vi.mock("../../threadRename", () => ({ renameThread: mocks.rename }));
vi.mock("../../lib/copyToClipboard", () => ({ copyTextToClipboard: mocks.copyText }));
vi.mock("../../hooks/useSettings", async () => {
  const { DEFAULT_UNIFIED_SETTINGS } = await import("@cafecode/contracts/settings");
  const settings = { ...DEFAULT_UNIFIED_SETTINGS, confirmThreadArchive: false };
  return {
    getClientSettings: () => settings,
    useClientSettingsHydrated: () => true,
    __resetClientSettingsPersistenceForTests: vi.fn(),
    useSettings: (selector?: (settings: typeof DEFAULT_UNIFIED_SETTINGS) => unknown) =>
      selector ? selector(settings) : settings,
    useUpdateSettings: () => ({ updateSettings: vi.fn() }),
  };
});
vi.mock("../../lib/gitStatusState", () => ({
  useGitStatus: mocks.gitStatus,
  resetGitStatusStateForTests: vi.fn(),
}));

const environmentId = EnvironmentId.make("large-sidebar-fixture");
const LARGE_COUNT = 108;
const PREVIEW_COUNT = 5;

function buildThreads(count: number): SidebarThreadSummary[] {
  const baseMs = Date.parse("2026-10-01T00:00:00Z");
  return Array.from({ length: count }, (_, index) => {
    const padded = String(index).padStart(3, "0");
    const timestamp = new Date(baseMs - index * 60_000).toISOString();
    return {
      environmentId,
      id: ThreadId.make(`chat-${padded}`),
      projectId: null,
      title: `Large project chat ${padded} with a full descriptive title`,
      interactionMode: "default",
      session: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
      latestTurn: null,
      branch: null,
      worktreePath: null,
      latestUserMessageAt: timestamp,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
    };
  });
}

function LargeListHarness({ threads }: { threads: readonly SidebarThreadSummary[] }) {
  const [expanded, setExpanded] = useState(false);
  const [sectionExpanded, setSectionExpanded] = useState(true);
  const entries = buildStandaloneCatalog({ threads, sortOrder: "updated_at" });
  const groupContext = {
    index: buildSidebarThreadGroupIndex(threads),
    activeThreadKey: null,
  };

  return (
    <div className="w-72 overflow-auto" style={{ height: "720px" }}>
      <SidebarThreadGroupContext.Provider value={groupContext}>
        <SidebarStandaloneChats
          onNewChat={vi.fn()}
          entries={entries}
          previewCount={PREVIEW_COUNT}
          expanded={expanded}
          sectionExpanded={sectionExpanded}
          onSectionExpandedChange={setSectionExpanded}
          activeTarget={null}
          jumpLabelByKey={new Map()}
          onOpen={vi.fn()}
          onExpansionChange={setExpanded}
        />
      </SidebarThreadGroupContext.Provider>
    </div>
  );
}

let activeCleanup: (() => Promise<void>) | null = null;

async function mountLargeListFixture(
  context: TestContext,
  threads: readonly SidebarThreadSummary[],
) {
  const listContainer = document.createElement("div");
  document.body.append(listContainer);

  let screen: Awaited<ReturnType<typeof render>> | null = null;
  let retired = false;
  let cleanupPromise: Promise<void> | null = null;

  const dispose = () => {
    cleanupPromise ??= (async () => {
      retired = true;
      await screen?.unmount();
      listContainer.remove();
      if (activeCleanup === dispose) {
        activeCleanup = null;
      }
    })();
    return cleanupPromise;
  };

  activeCleanup = dispose;
  context.signal.addEventListener("abort", () => void dispose(), { once: true });
  context.onTestFinished(dispose);

  if (retired || context.signal.aborted) {
    throw new Error("Large list fixture retired before render.");
  }

  screen = await render(<LargeListHarness threads={threads} />, { container: listContainer });
  if (retired || context.signal.aborted) {
    await dispose();
    throw new Error("Large list fixture retired during render.");
  }

  return { screen, listContainer };
}

beforeEach(async () => {
  await page.viewport(1100, 800);
  mocks.archive.mockReset().mockResolvedValue(undefined);
  mocks.delete.mockReset().mockResolvedValue(undefined);
  mocks.confirmDelete.mockReset().mockResolvedValue(undefined);
  mocks.rename.mockReset().mockResolvedValue(undefined);
  mocks.gitStatus.mockReset().mockReturnValue({ data: null });
  mocks.duplicate.mockReset().mockResolvedValue(undefined);
  mocks.showMenu.mockReset().mockResolvedValue(undefined);
  mocks.copyText.mockReset().mockResolvedValue(undefined);
  mocks.deleteGroup.mockReset().mockResolvedValue(undefined);
  mocks.confirm.mockReset().mockResolvedValue(true);
  useUiStateStore.setState({ expandedThreadGroupKeys: [] });
  useThreadMetadataDialogStore.getState().close();
  useThreadSelectionStore.getState().clearSelection();
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
});

afterEach(async () => {
  await activeCleanup?.();
  const target = useThreadMoveDialogStore.getState().target;
  if (target) useThreadMoveDialogStore.getState().close(target);
  useThreadSelectionStore.getState().clearSelection();
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
});

describe("Sidebar large list expand/collapse and delegated tooltips", () => {
  it("expands and collapses 108 chats without ghost nodes and preserves delegated tooltips", async (context) => {
    const threads = buildThreads(LARGE_COUNT);
    const { screen, listContainer } = await mountLargeListFixture(context, threads);

    const getRowElements = () =>
      Array.from(listContainer.querySelectorAll<HTMLLIElement>("li[data-thread-item]"));

    expect(getRowElements()).toHaveLength(PREVIEW_COUNT);
    const overflowToggle = screen.getByTestId("sidebar-thread-overflow-toggle");
    await expect
      .element(screen.getByTestId("sidebar-thread-overflow-label"))
      .toHaveTextContent(`${LARGE_COUNT - PREVIEW_COUNT} more`);

    // Expand 5 -> 108 chats.
    await overflowToggle.click();
    await expect
      .element(screen.getByTestId("sidebar-thread-overflow-label"))
      .toHaveTextContent("Show fewer");
    expect(getRowElements()).toHaveLength(LARGE_COUNT);

    // Delegated hover tooltip opens for an expanded row title beyond the preview.
    const row5Title = screen.getByTestId("thread-title-chat-005");
    await row5Title.hover();
    await vi.waitFor(
      () => {
        const popup = document.querySelector<HTMLElement>('[data-slot="tooltip-popup"]');
        expect(popup).not.toBeNull();
        expect(popup?.textContent).toBe("Large project chat 005 with a full descriptive title");
      },
      { timeout: 4_000, interval: 16 },
    );

    // Clicking "Show fewer" collapses 108 -> 5 immediately with zero lingering
    // @formkit/auto-animate ghost <li> elements and dismisses the active tooltip.
    await overflowToggle.click();
    await expect
      .element(screen.getByTestId("sidebar-thread-overflow-label"))
      .toHaveTextContent(`${LARGE_COUNT - PREVIEW_COUNT} more`);
    expect(getRowElements()).toHaveLength(PREVIEW_COUNT);
    expect(listContainer.querySelector('[style*="position: absolute"]')).toBeNull();
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();

    // Warm tooltip switch across adjacent row triggers (title -> rename button).
    const row0Title = screen.getByTestId("thread-title-chat-000");
    await row0Title.hover();
    await vi.waitFor(
      () => {
        const popup = document.querySelector<HTMLElement>('[data-slot="tooltip-popup"]');
        expect(popup?.textContent).toBe("Large project chat 000 with a full descriptive title");
      },
      { timeout: 4_000, interval: 16 },
    );

    const renameButton = screen.getByRole("button", {
      name: "Rename Large project chat 000 with a full descriptive title",
      exact: true,
    });
    await renameButton.hover();
    await vi.waitFor(
      () => {
        const popup = document.querySelector<HTMLElement>('[data-slot="tooltip-popup"]');
        expect(popup?.textContent).toBe("Rename (F2)");
      },
      { timeout: 1_000, interval: 16 },
    );

    // Collapsing the whole section after re-expanding clears all 108 rows immediately.
    await overflowToggle.click();
    expect(getRowElements()).toHaveLength(LARGE_COUNT);
    const sectionToggle = screen.getByTestId("sidebar-chats-section-toggle");
    await sectionToggle.click();
    expect(getRowElements()).toHaveLength(0);
    await sectionToggle.click();
    expect(getRowElements()).toHaveLength(LARGE_COUNT);
  });

  it("opens tooltip on keyboard focus-visible and closes on Escape", async (context) => {
    const threads = buildThreads(10);
    const { screen } = await mountLargeListFixture(context, threads);

    const firstRow = screen.getByTestId("thread-row-chat-000");
    (firstRow.element() as HTMLElement).focus();
    await userEvent.tab();

    await vi.waitFor(
      () => {
        const popup = document.querySelector<HTMLElement>('[data-slot="tooltip-popup"]');
        expect(popup).not.toBeNull();
        expect(popup?.textContent).toBe("Rename (F2)");
      },
      { timeout: 2_000, interval: 16 },
    );

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(
      () => {
        expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
      },
      { timeout: 2_000, interval: 16 },
    );
  });
});
