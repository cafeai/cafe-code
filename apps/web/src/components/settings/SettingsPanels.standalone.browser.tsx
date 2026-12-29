import "../../index.css";
import {
  CommandId,
  EnvironmentId,
  ThreadGroupId,
  ThreadId,
  type EnvironmentApi,
  type LocalApi,
  type OrchestrationShellSnapshot,
} from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render as renderReact } from "vitest-browser-react";
import type { ReactNode } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { page } from "vitest/browser";
import { ArchivedThreadsPanel, RecentlyDeletedThreadsPanel } from "./SettingsPanels";
import { createScopedBrowserRender } from "../scopedRender.browser.fixture";
import { toastManager } from "../ui/toast";
import { useStore } from "../../store";
import { writePrimaryEnvironmentDescriptor } from "../../environments/primary";
import {
  resetWorkspaceEnvironmentForTests,
  selectWorkspaceEnvironment,
} from "../../environments/workspace";
import { __resetLocalApiForTests } from "../../localApi";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime/catalog";

const mocks = vi.hoisted(() => ({
  archived: [] as Array<{ environmentId: EnvironmentId; snapshot: OrchestrationShellSnapshot }>,
  deleted: [] as Array<{ environmentId: EnvironmentId; snapshot: OrchestrationShellSnapshot }>,
  archivedEnvironmentIds: [] as EnvironmentId[][],
  deletedEnvironmentIds: [] as EnvironmentId[][],
  unarchive: vi.fn(),
  restore: vi.fn(),
  hardDelete: vi.fn(),
  refreshArchived: vi.fn(),
  refreshDeleted: vi.fn(),
  contextMenu: vi.fn(),
  confirm: vi.fn(),
}));
vi.mock("../../environments/workspaceApi", () => ({
  readWorkspaceApi: () => window.nativeApi,
  ensureWorkspaceApi: () => window.nativeApi,
  getWorkspaceServerConfig: () => null,
  patchWorkspaceServerConfig: vi.fn(),
}));
vi.mock("../../hooks/useThreadActions", () => ({
  useThreadActions: () => ({
    unarchiveThread: mocks.unarchive,
    moveThreadToTrash: vi.fn(),
    restoreThread: mocks.restore,
    hardDeleteThread: mocks.hardDelete,
  }),
}));
vi.mock("../../lib/archivedThreadsState", () => ({
  useArchivedThreadSnapshots: (environmentIds: EnvironmentId[]) => {
    mocks.archivedEnvironmentIds.push([...environmentIds]);
    return {
      // The fixture must honor the requested environment set; returning every
      // snapshot unconditionally would hide a missing standalone-only server.
      snapshots: mocks.archived.filter((entry) => environmentIds.includes(entry.environmentId)),
      error: null,
      isLoading: false,
      refresh: mocks.refreshArchived,
    };
  },
}));
vi.mock("../../lib/deletedThreadsState", () => ({
  useDeletedThreadSnapshots: (environmentIds: EnvironmentId[]) => {
    mocks.deletedEnvironmentIds.push([...environmentIds]);
    return {
      snapshots: mocks.deleted.filter((entry) => environmentIds.includes(entry.environmentId)),
      error: null,
      isLoading: false,
      refresh: mocks.refreshDeleted,
    };
  },
}));
const primary = EnvironmentId.make("history-primary-fixture");
const remote = EnvironmentId.make("history-remote-fixture");
const threadId = ThreadId.make("standalone-history");
function registerSecondaryEnvironment(environmentId: EnvironmentId, connected: boolean) {
  useSavedEnvironmentRegistryStore.setState({
    byId: {
      ...useSavedEnvironmentRegistryStore.getState().byId,
      [environmentId]: {
        environmentId,
        label: "Fixture secondary",
        httpBaseUrl: "http://fixture.invalid",
        wsBaseUrl: "ws://fixture.invalid",
        createdAt: "2026-09-01T00:00:00Z",
        lastConnectedAt: null,
      },
    },
  });
  useSavedEnvironmentRuntimeStore
    .getState()
    .patch(environmentId, { connectionState: connected ? "connected" : "disconnected" });
}
// History navigation uses the same router context as the real Settings page.
function render(
  children: ReactNode,
  mount: (view: ReactNode) => ReturnType<typeof renderReact> = renderReact,
) {
  const root = createRootRoute({ component: () => children });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return mount(<RouterProvider router={router} />);
}
function snapshot(title: string): OrchestrationShellSnapshot {
  // Shell-only history fixture: there is deliberately no project or detail.
  return {
    projects: [],
    threads: [
      {
        id: threadId,
        projectId: null,
        title,
        createdAt: "2026-09-01T00:00:00Z",
        updatedAt: "2026-09-04T00:00:00Z",
        archivedAt: "2026-09-02T00:00:00Z",
        deletedAt: "2026-09-03T00:00:00Z",
      },
    ],
  } as unknown as OrchestrationShellSnapshot;
}
const groupDeletedAt = "2026-09-03T00:00:00Z";
const deletionId = CommandId.make("group-deletion");
function deletedGroupSnapshot(): OrchestrationShellSnapshot {
  const base = snapshot("Deleted standalone");
  const groupId = ThreadGroupId.make("group-1");
  return {
    ...base,
    deletedThreadGroups: [
      {
        id: groupId,
        ownerThreadId: ThreadId.make("owner-1"),
        title: "Group One",
        deletedAt: groupDeletedAt,
        deletionId,
      },
    ],
    threads: base.threads.map((thread) => ({
      ...thread,
      groupId,
      deletedAt: groupDeletedAt,
      deletionId,
    })),
  };
}
let fixture: ReturnType<typeof createScopedBrowserRender>;
beforeEach(async (context) => {
  fixture = createScopedBrowserRender(context);
  await fixture.run(() => page.viewport(1100, 800));
  await fixture.run(() => __resetLocalApiForTests());
  resetWorkspaceEnvironmentForTests();
  useSavedEnvironmentRegistryStore.setState({ byId: {} });
  useSavedEnvironmentRuntimeStore.setState({ byId: {} });
  writePrimaryEnvironmentDescriptor({
    environmentId: primary,
    label: "Fixture primary",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "fixture",
    capabilities: { repositoryIdentity: true, standaloneChats: true },
  });
  window.nativeApi = {
    contextMenu: { show: mocks.contextMenu },
    dialogs: { confirm: mocks.confirm },
  } as unknown as LocalApi;
  useStore.setState({ environmentStateById: {} });
  mocks.archived = [{ environmentId: primary, snapshot: snapshot("Archived standalone") }];
  mocks.deleted = [{ environmentId: primary, snapshot: snapshot("Deleted standalone") }];
  mocks.archivedEnvironmentIds = [];
  mocks.deletedEnvironmentIds = [];
  for (const mock of [
    mocks.unarchive,
    mocks.restore,
    mocks.hardDelete,
    mocks.refreshArchived,
    mocks.refreshDeleted,
    mocks.contextMenu,
    mocks.confirm,
  ])
    mock.mockReset();
  mocks.unarchive.mockResolvedValue(undefined);
  mocks.restore.mockResolvedValue(undefined);
  mocks.hardDelete.mockResolvedValue(undefined);
  mocks.confirm.mockResolvedValue(true);
});
afterEach(async () => {
  await fixture.cleanup();
  __resetEnvironmentApiOverridesForTests();
  delete window.nativeApi;
  useStore.setState({ environmentStateById: {} });
  writePrimaryEnvironmentDescriptor(null);
  await __resetLocalApiForTests();
});

describe("standalone history settings", () => {
  it("changes history immediately with the selected server and keeps bulk deletion scoped after a delayed confirmation", async () => {
    registerSecondaryEnvironment(remote, true);
    mocks.deleted.push({ environmentId: remote, snapshot: snapshot("Remote deleted standalone") });
    let confirm!: (answer: boolean) => void;
    mocks.confirm.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          confirm = resolve;
        }),
    );
    const screen = await render(<RecentlyDeletedThreadsPanel />);
    try {
      await expect
        .element(screen.getByRole("heading", { name: "Deleted standalone", exact: true }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("heading", { name: "Remote deleted standalone", exact: true }))
        .not.toBeInTheDocument();
      await screen.getByRole("button", { name: "Empty Trash", exact: true }).click();
      selectWorkspaceEnvironment(remote);
      await expect
        .element(screen.getByRole("heading", { name: "Remote deleted standalone", exact: true }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("heading", { name: "Deleted standalone", exact: true }))
        .not.toBeInTheDocument();
      expect(mocks.deletedEnvironmentIds.at(-1)).toEqual([remote]);
      confirm(true);
      await vi.waitFor(() =>
        expect(mocks.hardDelete).toHaveBeenCalledExactlyOnceWith(
          { environmentId: primary, threadId },
          { confirm: false, refresh: false, expectedDeletedAt: "2026-09-03T00:00:00Z" },
        ),
      );
    } finally {
      await screen.unmount();
    }
  });
  it("queries and unarchives only the selected standalone-only server", async () => {
    registerSecondaryEnvironment(remote, true);
    mocks.archived = [
      { environmentId: remote, snapshot: snapshot("Secondary archived standalone") },
    ];
    selectWorkspaceEnvironment(remote);
    const screen = await render(<ArchivedThreadsPanel />);
    try {
      expect(mocks.archivedEnvironmentIds.at(-1)).toEqual([remote]);
      await expect
        .element(
          screen.getByRole("heading", { name: "Secondary archived standalone", exact: true }),
        )
        .toBeVisible();
      await screen.getByRole("button", { name: "Unarchive", exact: true }).click();
      expect(mocks.unarchive).toHaveBeenCalledExactlyOnceWith({ environmentId: remote, threadId });
      expect(mocks.hardDelete).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });
  it("queries and restores only the selected server without including other connected or offline servers", async () => {
    const disconnected = EnvironmentId.make("history-disconnected-fixture");
    const unknown = EnvironmentId.make("history-unknown-fixture");
    registerSecondaryEnvironment(remote, true);
    registerSecondaryEnvironment(disconnected, false);
    useSavedEnvironmentRuntimeStore.getState().patch(unknown, { connectionState: "connected" });
    mocks.deleted = [
      { environmentId: remote, snapshot: snapshot("Secondary deleted standalone") },
      { environmentId: disconnected, snapshot: snapshot("Disconnected history") },
      { environmentId: unknown, snapshot: snapshot("Unknown history") },
    ];
    mocks.contextMenu.mockResolvedValue("restore");
    selectWorkspaceEnvironment(remote);
    const screen = await render(<RecentlyDeletedThreadsPanel />);
    try {
      expect(mocks.deletedEnvironmentIds.at(-1)).toEqual([remote]);
      await expect
        .element(screen.getByRole("heading", { name: "Disconnected history", exact: true }))
        .not.toBeInTheDocument();
      await expect
        .element(screen.getByRole("heading", { name: "Unknown history", exact: true }))
        .not.toBeInTheDocument();
      screen
        .getByRole("heading", { name: "Secondary deleted standalone", exact: true })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 50 }));
      await vi.waitFor(() =>
        expect(mocks.restore).toHaveBeenCalledExactlyOnceWith({ environmentId: remote, threadId }),
      );
      expect(mocks.hardDelete).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });
  it("does not permanently delete any history if the existing confirmation is declined", async () => {
    mocks.confirm.mockResolvedValue(false);
    const screen = await render(<RecentlyDeletedThreadsPanel />);
    try {
      await screen.getByRole("button", { name: "Empty Trash", exact: true }).click();
      expect(mocks.hardDelete).not.toHaveBeenCalled();
      expect(mocks.refreshDeleted).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });
  it("reviews a Trash group once per click and purges only the approved deletion batch", async () => {
    const owner = fixture;
    mocks.deleted = [{ environmentId: primary, snapshot: deletedGroupSnapshot() }];
    const preview = vi.fn(async () => ({
      enabled: true,
      providers: [],
      ticket: "",
      unverified: 0,
    }));
    const dispatchCommand = vi.fn();
    __setEnvironmentApiOverrideForTests(primary, {
      orchestration: { previewThreadDeletion: preview, dispatchCommand },
    } as unknown as EnvironmentApi);
    mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mocks.hardDelete.mockResolvedValue({ deleted: true });

    const screen = await render(<RecentlyDeletedThreadsPanel />, owner.render);
    const remove = screen.getByRole("button", { name: "Delete group forever", exact: true });
    await owner.run(() => remove.click());
    await owner.run(() => vi.waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1)));
    expect(mocks.hardDelete).not.toHaveBeenCalled();
    expect(mocks.refreshDeleted).not.toHaveBeenCalled();

    await owner.run(() => remove.click());
    await owner.run(() => vi.waitFor(() => expect(mocks.refreshDeleted).toHaveBeenCalledTimes(1)));
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
    expect(preview.mock.calls).toEqual([[{ threadId }], [{ threadId }]]);
    expect(mocks.hardDelete).toHaveBeenCalledExactlyOnceWith(
      { environmentId: primary, threadId },
      {
        confirm: false,
        refresh: false,
        expectedDeletedAt: groupDeletedAt,
        expectedDeletionId: deletionId,
      },
    );
    expect(dispatchCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "thread.group.purge",
        groupId: "group-1",
        expectedDeletionId: deletionId,
      }),
    );
  });
  it("passes expectedDeletedAt during Empty Trash, disables conflicting actions while emptying, and treats restored refusals as skipped", async () => {
    mocks.deleted = [{ environmentId: primary, snapshot: deletedGroupSnapshot() }];
    let finishFirstDelete!: (value: { deleted: false; skippedReason: "restored" }) => void;
    mocks.hardDelete.mockImplementation(
      () =>
        new Promise<{ deleted: false; skippedReason: "restored" }>((resolve) => {
          finishFirstDelete = resolve;
        }),
    );
    const screen = await render(<RecentlyDeletedThreadsPanel />);
    try {
      await screen.getByRole("button", { name: "Empty Trash", exact: true }).click();
      await vi.waitFor(() =>
        expect(mocks.hardDelete).toHaveBeenCalledExactlyOnceWith(
          { environmentId: primary, threadId },
          {
            confirm: false,
            refresh: false,
            expectedDeletedAt: groupDeletedAt,
          },
        ),
      );
      // Group actions and row context menu must be disabled while Trash is emptying.
      await expect
        .element(screen.getByRole("button", { name: "Restore group", exact: true }))
        .toBeDisabled();
      await expect
        .element(screen.getByRole("button", { name: "Delete group forever", exact: true }))
        .toBeDisabled();
      screen
        .getByRole("heading", { name: "Deleted standalone", exact: true })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 50 }));
      expect(mocks.contextMenu).not.toHaveBeenCalled();

      finishFirstDelete({ deleted: false, skippedReason: "restored" });
      await vi.waitFor(() => expect(mocks.refreshDeleted).toHaveBeenCalled());
      expect(mocks.restore).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  for (const { button, Panel, action, refresh, title } of [
    {
      button: "Unarchive",
      Panel: ArchivedThreadsPanel,
      action: mocks.unarchive,
      refresh: mocks.refreshArchived,
      title: "Could not unarchive chat",
    },
    {
      button: "Restore",
      Panel: RecentlyDeletedThreadsPanel,
      action: mocks.restore,
      refresh: mocks.refreshDeleted,
      title: "Could not restore chat",
    },
  ]) {
    it(`reports a disconnected ${button} action without refreshing history`, async () => {
      const toastAdd = vi.spyOn(toastManager, "add").mockReturnValue("toast-err");
      const owner = fixture;
      try {
        action.mockRejectedValueOnce(
          new Error("Environment API not found for environment history-primary-fixture"),
        );
        const screen = await render(<Panel />, owner.render);
        await owner.run(() => screen.getByRole("button", { name: button, exact: true }).click());
        await owner.run(() =>
          vi.waitFor(() =>
            expect(toastAdd).toHaveBeenCalledWith(
              expect.objectContaining({ type: "error", title }),
            ),
          ),
        );
        expect(refresh).not.toHaveBeenCalled();
      } finally {
        await owner.cleanup();
        toastAdd.mockRestore();
      }
    });
  }
});
