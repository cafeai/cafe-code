import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  ThreadId,
  ProjectId,
  TurnId,
} from "@cafecode/contracts";
import { CODEX_HISTORY_RECOVERY_REQUIRED_MESSAGE } from "@cafecode/shared/codexHistorySafety";
import { useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { render } from "vitest-browser-react";

import { useThreadActions } from "../hooks/useThreadActions";

const mocks = vi.hoisted(() => ({
  router: {
    state: {
      location: { href: "/fixture/a" },
      matches: [{ params: { environmentId: "fixture", threadId: "a" } }],
    },
    navigate: vi.fn(async (_options: unknown) => {}),
  },
  dispatch:
    vi.fn<
      (command: {
        type: string;
        threadId?: string;
        sourceThreadId?: string;
        targetThreadId?: string;
        commandId?: string;
      }) => Promise<void>
    >(),
  confirm: vi.fn<(message: string) => Promise<boolean>>(),
  newThread: vi.fn<(projectRef: unknown) => Promise<void>>(),
  newStandaloneChat: vi.fn<() => Promise<void>>(),
  readApi: vi.fn(),
  hardDelete:
    vi.fn<
      (input: {
        threadId: string;
        expectedDeletedAt?: string;
      }) => Promise<{ deleted: boolean; skippedReason?: "restored" }>
    >(),
  project: null as { id: string; environmentId: string; cwd: string } | null,
  workspace: { environmentId: "fixture" },
  desk: { revision: 0 },
  summaryOverrides: {} as Record<string, unknown>,
  toast: vi.fn(),
  toastClose: vi.fn(),
  clear: vi.fn(),
  refreshArchived: vi.fn(),
  refreshDeleted: vi.fn(),
  fallback: "b" as string | null,
  threads: ["a", "b", "c"].map((id) => ({
    id,
    environmentId: "fixture",
    projectId: null as string | null,
    session: null as {
      status: string;
      provider?: string;
      providerInstanceId?: string;
      subagentRuntimeId?: string;
      activeTurnId?: string;
      orchestrationStatus?: string;
      createdAt?: string;
      updatedAt?: string;
    } | null,
    modelSelection: { instanceId: "codex-personal", model: "gpt-6.1-sol" },
    createdAt: "2026-10-07T00:00:00.000Z",
    codexThreadId: "native-a",
    error: null as string | null,
    archivedAt: null,
    latestTurn: null as {
      completedAt: string | null;
      startedAt?: string | null;
      turnId?: string;
    } | null,
    branch: null,
    worktreePath: null as string | null,
    runtimeMode: "full-access",
    interactionMode: "default",
    title: id,
  })),
}));

vi.mock("@tanstack/react-router", () => ({ useRouter: () => mocks.router }));
vi.mock("../hooks/useHandleNewThread", () => ({
  useNewThreadHandler: () => ({
    handleNewThread: mocks.newThread,
    handleNewStandaloneChat: mocks.newStandaloneChat,
  }),
}));
vi.mock("../hooks/useSettings", () => ({
  useSettings: (select: (settings: unknown) => unknown) =>
    select({ sidebarThreadSortOrder: "updated", confirmThreadDelete: false }),
}));
vi.mock("../environmentApi", () => ({
  readEnvironmentApi: mocks.readApi,
  ensureEnvironmentApi: (environmentId: string) => {
    const api = mocks.readApi(environmentId);
    if (!api) throw new Error("Synthetic environment is unavailable.");
    return api;
  },
}));
vi.mock("../environments/workspace", () => ({
  readWorkspaceEnvironmentId: () => mocks.workspace.environmentId,
  useWorkspaceSelection: { getState: () => mocks.workspace },
}));
vi.mock("../deskStore", () => ({
  useDeskStore: { getState: () => ({ desk: mocks.desk }) },
}));
vi.mock("../composerDraftStore", () => ({
  useComposerDraftStore: (select: (store: unknown) => unknown) =>
    select({ clearDraftThread: mocks.clear, clearProjectDraftThreadById: mocks.clear }),
}));
vi.mock("../lib/utils", () => ({
  newCommandId: () => CommandId.make(crypto.randomUUID()),
  newThreadId: () => ThreadId.make(crypto.randomUUID()),
}));
vi.mock("../store", () => ({
  useStore: { getState: () => ({}) },
  selectThreadByRef: (_store: unknown, ref: { environmentId: string; threadId: string }) =>
    mocks.threads.find(
      (thread) => thread.id === ref.threadId && thread.environmentId === ref.environmentId,
    ),
  selectSidebarThreadSummaryByRef: (
    _store: unknown,
    ref: { environmentId: string; threadId: string },
  ) => {
    const thread = mocks.threads.find(
      (candidate) => candidate.id === ref.threadId && candidate.environmentId === ref.environmentId,
    );
    return thread
      ? {
          ...thread,
          hasPendingApprovals: false,
          hasPendingUserInput: false,
          ...mocks.summaryOverrides,
        }
      : undefined;
  },
  selectThreadsForEnvironment: () => mocks.threads,
  selectProjectByRef: (_store: unknown, ref: { environmentId: string; projectId: string }) =>
    mocks.project?.environmentId === ref.environmentId && mocks.project.id === ref.projectId
      ? mocks.project
      : undefined,
}));
vi.mock("./Sidebar.logic", () => ({ getFallbackThreadIdAfterDelete: () => mocks.fallback }));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({ dialogs: { confirm: mocks.confirm } }),
}));
vi.mock("../lib/archivedThreadsState", () => ({
  refreshArchivedThreadsForEnvironment: mocks.refreshArchived,
}));
vi.mock("../lib/deletedThreadsState", () => ({
  refreshDeletedThreadsForEnvironment: mocks.refreshDeleted,
}));
vi.mock("./ui/toast", () => ({
  toastManager: { add: mocks.toast, close: mocks.toastClose },
  stackedThreadToast: (value: unknown) => value,
}));

type Actions = ReturnType<typeof useThreadActions>;
function Harness({ ready }: { ready: (actions: Actions) => void }) {
  const actions = useThreadActions();
  useLayoutEffect(() => ready(actions), [actions, ready]);
  return null;
}

const target = { environmentId: EnvironmentId.make("fixture"), threadId: ThreadId.make("a") };

function navigateTo(threadId: string, environmentId = "fixture") {
  mocks.router.state.location = { href: `/${environmentId}/${threadId}` };
  mocks.router.state.matches = [{ params: { environmentId, threadId } }];
}

function holdCommand() {
  let acknowledge!: () => void;
  const promise = new Promise<void>((resolve) => {
    acknowledge = resolve;
  });
  mocks.dispatch.mockReturnValueOnce(promise);
  return acknowledge;
}

async function mountActions() {
  let actions!: Actions;
  const screen = await render(
    <Harness
      ready={(value) => {
        actions = value;
      }}
    />,
  );
  return { actions, screen };
}

let deleteActionCleanup: (() => Promise<void>) | null = null;
function createDeleteActionFixture(context: TestContext) {
  if (deleteActionCleanup) throw new Error("A delete action fixture is already owned.");
  let retired = false;
  let rendering: ReturnType<typeof mountActions> | undefined;
  let completion: Promise<void> | undefined;
  let unmounting: Promise<void> | undefined;
  const unmountRendered = () =>
    (unmounting ??= Promise.resolve().then(async () => {
      const mounted = await rendering?.catch(() => null);
      await mounted?.screen.unmount();
    }));
  const pending = new Set<Promise<unknown>>();
  const releaseHeldCleanup = new Set<() => void>();
  const assertActive = () => {
    if (retired) throw new Error("Delete action fixture has retired.");
  };
  const cleanup = () => {
    retired = true;
    for (const release of releaseHeldCleanup) release();
    return (completion ??= Promise.resolve().then(async () => {
      await Promise.allSettled(pending);
      await unmountRendered();
      context.signal.removeEventListener("abort", retire);
    }));
  };
  const retire = () => {
    void cleanup().catch(() => {});
  };
  context.signal.addEventListener("abort", retire, { once: true });
  context.onTestFinished(cleanup);
  deleteActionCleanup = cleanup;
  if (context.signal.aborted) retire();
  return {
    async mount() {
      assertActive();
      rendering = mountActions();
      const mounted = await rendering;
      assertActive();
      return mounted;
    },
    async unmount() {
      assertActive();
      if (!rendering) throw new Error("The action fixture has not rendered.");
      await unmountRendered();
    },
    holdCompletion() {
      assertActive();
      let observeEntry!: () => void;
      let finish!: () => void;
      const entered = new Promise<void>((resolve) => {
        observeEntry = resolve;
      });
      const completed = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        releaseHeldCleanup.delete(release);
        finish();
      };
      releaseHeldCleanup.add(release);
      return {
        entered,
        start() {
          assertActive();
          observeEntry();
          return completed;
        },
        release,
      };
    },
    run<T>(start: () => Promise<T>): Promise<T> {
      assertActive();
      const operation = start();
      pending.add(operation);
      void operation.then(
        () => pending.delete(operation),
        () => pending.delete(operation),
      );
      return operation;
    },
    cleanup,
  };
}

async function joinDeleteActionFixture() {
  const owner = deleteActionCleanup;
  if (!owner) return;
  await owner();
  if (deleteActionCleanup === owner) deleteActionCleanup = null;
}

beforeEach(async () => {
  await joinDeleteActionFixture();
  navigateTo("a");
  mocks.router.navigate.mockReset().mockResolvedValue(undefined);
  mocks.dispatch.mockReset().mockResolvedValue(undefined);
  mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.newThread.mockReset().mockResolvedValue(undefined);
  mocks.newStandaloneChat.mockReset().mockResolvedValue(undefined);
  mocks.hardDelete.mockReset().mockResolvedValue({ deleted: true });
  mocks.project = null;
  mocks.readApi.mockReset().mockReturnValue({
    orchestration: { dispatchCommand: mocks.dispatch, hardDeleteThread: mocks.hardDelete },
  });
  mocks.workspace = { environmentId: "fixture" };
  mocks.desk = { revision: 0 };
  mocks.summaryOverrides = {};
  mocks.toast.mockReset().mockReturnValue("toast-id");
  mocks.toastClose.mockClear();
  mocks.clear.mockClear();
  mocks.refreshArchived.mockClear();
  mocks.refreshDeleted.mockClear();
  mocks.fallback = "b";
  mocks.threads.splice(3);
  for (const thread of mocks.threads) {
    thread.session = null;
    thread.projectId = null;
    thread.worktreePath = null;
    thread.error = null;
    thread.latestTurn = null;
    thread.modelSelection = { instanceId: "codex-personal", model: "gpt-6.1-sol" };
  }
});

afterEach(async () => {
  await joinDeleteActionFixture();
});

describe("archive action acknowledgement boundaries", () => {
  it("refuses connecting, active and background work even after a stale menu click", async (context) => {
    const fixture = createDeleteActionFixture(context);
    const { actions } = await fixture.mount();
    const thread = mocks.threads[0]!;
    for (const session of [
      { status: "connecting" },
      { status: "running" },
      { status: "ready", activeTurnId: "still-running" },
      { status: "ready", orchestrationStatus: "ready", subagentRuntimeId: "native" },
    ]) {
      thread.session = session;
      mocks.summaryOverrides = { liveWork: { runtimeId: "native", taskCount: 1, agentCount: 0 } };
      await expect(fixture.run(() => actions.archiveThread(target))).rejects.toThrow("running");
    }
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.refreshArchived).not.toHaveBeenCalled();
  });
  it("refuses a missing exact chat even when a peer environment has the same chat ID", async (context) => {
    const fixture = createDeleteActionFixture(context);
    const { actions } = await fixture.mount();
    const original = mocks.threads[0]!;
    try {
      mocks.threads[0] = { ...original, environmentId: "other" };
      await expect(fixture.run(() => actions.archiveThread(target))).rejects.toThrow();
      expect(mocks.readApi).toHaveBeenCalledExactlyOnceWith(target.environmentId);
      expect(mocks.dispatch).not.toHaveBeenCalled();
      expect(mocks.newStandaloneChat).not.toHaveBeenCalled();
      expect(mocks.refreshArchived).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
      mocks.threads[0] = original;
    }
  });

  it("waits for the exact archive acknowledgement before opening a replacement draft", async (context) => {
    const fixture = createDeleteActionFixture(context);
    const { actions } = await fixture.mount();
    const acknowledgement = fixture.holdCompletion();
    try {
      mocks.dispatch.mockImplementationOnce(acknowledgement.start);
      const operation = fixture.run(() => actions.archiveThread(target));
      await acknowledgement.entered;
      expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: "thread.archive", threadId: target.threadId }),
      );
      expect(mocks.newStandaloneChat).not.toHaveBeenCalled();
      expect(mocks.refreshArchived).not.toHaveBeenCalled();
      acknowledgement.release();
      await operation;
      expect(mocks.newStandaloneChat).toHaveBeenCalledOnce();
      expect(mocks.refreshArchived).toHaveBeenCalledExactlyOnceWith(target.environmentId);
    } finally {
      acknowledgement.release();
      await fixture.cleanup();
    }
  });

  it("keeps an acknowledged archive successful after a replacement-draft failure", async (context) => {
    const fixture = createDeleteActionFixture(context);
    const { actions } = await fixture.mount();
    try {
      mocks.newStandaloneChat.mockRejectedValueOnce(new Error("Synthetic draft rejection"));
      await expect(fixture.run(() => actions.archiveThread(target))).resolves.toBeUndefined();
      expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: "thread.archive", threadId: target.threadId }),
      );
      expect(mocks.refreshArchived).toHaveBeenCalledExactlyOnceWith(target.environmentId);
      expect(mocks.toast).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  });

  it.for(["away and back", "workspace", "unmount"] as const)(
    "retires replacement-draft navigation after %s while the archive acknowledgement is pending",
    async (change, context) => {
      const fixture = createDeleteActionFixture(context);
      const { actions } = await fixture.mount();
      const acknowledgement = fixture.holdCompletion();
      try {
        mocks.dispatch.mockImplementationOnce(acknowledgement.start);
        const operation = fixture.run(() => actions.archiveThread(target));
        await acknowledgement.entered;
        if (change === "away and back") {
          navigateTo("b");
          navigateTo("a");
        } else if (change === "workspace") {
          mocks.workspace = { environmentId: "other" };
        } else {
          await fixture.unmount();
        }
        acknowledgement.release();
        await operation;
        expect(mocks.refreshArchived).toHaveBeenCalledExactlyOnceWith(target.environmentId);
        expect(mocks.newStandaloneChat).not.toHaveBeenCalled();
        expect(mocks.newThread).not.toHaveBeenCalled();
      } finally {
        acknowledgement.release();
        await fixture.cleanup();
      }
    },
  );
});

function assignProjectWorktree(...indices: number[]) {
  mocks.project = { id: "project-a", environmentId: "fixture", cwd: "/synthetic/project" };
  for (const index of indices) {
    mocks.threads[index]!.projectId = mocks.project.id;
    mocks.threads[index]!.worktreePath = "/synthetic/shared-worktree";
  }
}

describe("delete action acknowledgement boundaries", () => {
  it("keeps drafts through Trash and a refused purge until permanent deletion is confirmed", async (context) => {
    const fixture = createDeleteActionFixture(context);
    const { actions } = await fixture.mount();
    try {
      await fixture.run(() => actions.deleteThread(target));
      expect(mocks.clear).not.toHaveBeenCalled();
      mocks.hardDelete.mockResolvedValueOnce({ deleted: false });
      await expect(
        fixture.run(() => actions.hardDeleteThread(target, { confirm: false })),
      ).rejects.toThrow();
      expect(mocks.clear).not.toHaveBeenCalled();
      mocks.hardDelete.mockResolvedValueOnce({ deleted: false, skippedReason: "restored" });
      const restoredResult = await fixture.run(() =>
        actions.hardDeleteThread(target, {
          confirm: false,
          expectedDeletedAt: IsoDateTime.make("2026-09-03T00:00:00.000Z"),
        }),
      );
      expect(restoredResult).toEqual({ deleted: false, skippedReason: "restored" });
      expect(mocks.hardDelete).toHaveBeenLastCalledWith({
        threadId: target.threadId,
        expectedDeletedAt: "2026-09-03T00:00:00.000Z",
      });
      expect(mocks.clear).not.toHaveBeenCalled();
      await fixture.run(() => actions.hardDeleteThread(target, { confirm: false }));
      expect(mocks.clear).toHaveBeenCalledExactlyOnceWith(target);
    } finally {
      await fixture.cleanup();
    }
  });

  it("finishes confirmed deletion without touching Git when fallback navigation rejects", async (context) => {
    const fixture = createDeleteActionFixture(context);
    const { actions } = await fixture.mount();
    const acknowledgement = fixture.holdCompletion();
    try {
      assignProjectWorktree(0);
      mocks.router.navigate.mockRejectedValueOnce(new Error("Synthetic post-ACK refusal"));
      mocks.dispatch.mockImplementationOnce(acknowledgement.start);

      const operation = fixture.run(async () => {
        await actions.deleteThread(target);
        await actions.hardDeleteThread(target, { confirm: false });
      });
      await acknowledgement.entered;
      expect(mocks.hardDelete).not.toHaveBeenCalled();
      acknowledgement.release();
      await operation;

      expect(mocks.hardDelete).toHaveBeenCalledExactlyOnceWith({ threadId: target.threadId });
      expect(mocks.clear).toHaveBeenCalledWith(target);
      expect(mocks.refreshDeleted).toHaveBeenCalledWith(target.environmentId);
    } finally {
      acknowledgement.release();
      await fixture.cleanup();
    }
  });

  it.for(["trash batch", "permanent"] as const)(
    "refuses a missing target environment before %s can report completion",
    async (action, context) => {
      const fixture = createDeleteActionFixture(context);
      const { actions } = await fixture.mount();
      try {
        navigateTo("a", "other");
        mocks.workspace = { environmentId: "other" };
        mocks.threads.push({ ...mocks.threads[0]!, environmentId: "other" });
        const otherApi = {
          orchestration: { dispatchCommand: mocks.dispatch, hardDeleteThread: mocks.hardDelete },
        };
        mocks.readApi.mockImplementation((environmentId: string) =>
          environmentId === "other" ? otherApi : undefined,
        );

        await expect(
          fixture.run(async () => {
            if (action === "trash batch") {
              await actions.moveThreadsToTrash([
                { environmentId: EnvironmentId.make("other"), threadId: target.threadId },
                target,
              ]);
            } else {
              await actions.hardDeleteThread(target, { confirm: false });
            }
          }),
        ).rejects.toThrow();
        expect(mocks.dispatch).not.toHaveBeenCalled();
        expect(mocks.hardDelete).not.toHaveBeenCalled();
        expect(mocks.router.navigate).not.toHaveBeenCalled();
        expect(mocks.confirm).not.toHaveBeenCalled();
        expect(mocks.clear).not.toHaveBeenCalled();
        expect(mocks.toast).not.toHaveBeenCalled();
      } finally {
        await fixture.cleanup();
      }
    },
  );
});

type UndoToastOptions = {
  readonly title: string;
  readonly actionProps?: { readonly children?: unknown; readonly onClick?: () => void };
};
function undoToast(index = 0): UndoToastOptions {
  const options = mocks.toast.mock.calls[index]?.[0] as UndoToastOptions | undefined;
  if (!options?.actionProps?.onClick) throw new Error("No Undo toast was offered.");
  return options;
}

const cleanupReview = {
  projectId: ProjectId.make("fixture-project"),
  turnId: TurnId.make("t"),
  completedAt: "2026-01-01T00:00:00.000Z",
};
describe("archive and Trash Undo", () => {
  it("offers one Undo only for acknowledged cleanup targets and never replays failed requests", async (context) => {
    const fixture = createDeleteActionFixture(context);
    const { actions } = await fixture.mount();
    const refs = ["a", "b", "c", "d"].map((id) => ({
      environmentId: target.environmentId,
      threadId: ThreadId.make(id),
    }));

    mocks.dispatch
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("private failure"));
    await fixture.run(() =>
      actions.archiveOlderChats(
        refs,
        () => cleanupReview,
        () => {},
      ),
    );
    // The active route is skipped. No more commands after an ambiguous failure.
    expect(mocks.dispatch.mock.calls.map(([cmd]) => cmd.threadId)).toEqual(["b", "c"]);
    expect(mocks.refreshArchived).toHaveBeenCalledTimes(1);
    expect(undoToast().title).toBe("Chat archived");
    expect(JSON.stringify(mocks.toast.mock.calls)).not.toContain("private failure");
    undoToast().actionProps!.onClick!();
    await vi.waitFor(() => expect(mocks.dispatch).toHaveBeenCalledTimes(3));
    expect(mocks.dispatch.mock.calls[2]?.[0]).toMatchObject({
      type: "thread.unarchive",
      threadId: "b",
    });
  });
  it("stops a cleanup batch on workspace change and skips rows no longer approved", async (context) => {
    const fixture = createDeleteActionFixture(context);
    const { actions } = await fixture.mount();
    const refs = ["b", "c", "d"].map((id) => ({
      environmentId: target.environmentId,
      threadId: ThreadId.make(id),
    }));
    const blocked = fixture.holdCompletion();
    mocks.dispatch.mockImplementationOnce(blocked.start);
    const work = fixture.run(() =>
      actions.archiveOlderChats(
        refs,
        (ref) => (ref.threadId === "b" ? null : cleanupReview),
        () => {},
      ),
    );
    await blocked.entered;
    mocks.workspace = { environmentId: "other" };
    blocked.release();
    await work;
    expect(mocks.dispatch.mock.calls.map(([cmd]) => cmd.threadId)).toEqual(["c"]);
  });
  it("archives at once and Undo unarchives exactly once (ignoring double clicks)", async (context) => {
    const fixture = createDeleteActionFixture(context);
    const { actions } = await fixture.mount();
    try {
      await fixture.run(() => actions.archiveThreadWithUndo(target));
      const toast = undoToast();
      expect(toast.title).toBe("Chat archived");
      mocks.dispatch.mockClear();
      mocks.readApi.mockClear();
      mocks.refreshArchived.mockClear();

      toast.actionProps!.onClick!();
      toast.actionProps!.onClick!();
      await vi.waitFor(() => expect(mocks.refreshArchived).toHaveBeenCalledOnce());
      expect(mocks.toastClose).toHaveBeenCalledExactlyOnceWith("toast-id");
      expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: "thread.unarchive", threadId: target.threadId }),
      );
      expect(mocks.readApi.mock.calls).toEqual([[target.environmentId]]);
    } finally {
      await fixture.cleanup();
    }
  });

  it("preserves worktrees through Trash/Undo and only undoes the acknowledged part of a failed batch", async (context) => {
    const fixture = createDeleteActionFixture(context);
    const { actions } = await fixture.mount();
    try {
      const second = { environmentId: target.environmentId, threadId: ThreadId.make("b") };
      assignProjectWorktree(0, 1);
      mocks.dispatch
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("Synthetic refusal"));
      await expect(
        fixture.run(() => actions.moveThreadsToTrash([target, second])),
      ).rejects.toThrow();
      expect(mocks.confirm).not.toHaveBeenCalled();
      expect(undoToast().title).toBe("Chat moved to Trash");
      mocks.dispatch.mockClear();
      undoToast().actionProps!.onClick!();
      await vi.waitFor(() => expect(mocks.dispatch).toHaveBeenCalledOnce());
      expect(mocks.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "thread.restore", threadId: "a" }),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it("reports a refused Undo with fixed redacted copy and never retries", async (context) => {
    const fixture = createDeleteActionFixture(context);
    const { actions } = await fixture.mount();
    try {
      await fixture.run(() => actions.moveThreadToTrash(target));
      mocks.dispatch.mockClear();
      mocks.dispatch.mockRejectedValueOnce(new Error("Synthetic server detail /private/x"));

      undoToast().actionProps!.onClick!();
      await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledTimes(2));
      const error = mocks.toast.mock.calls[1]?.[0];
      expect(error).toMatchObject({
        type: "error",
        title: "Could not undo",
        description: "Restore the chat from Trash instead.",
      });
      expect(JSON.stringify(error)).not.toContain("Synthetic");
      expect(mocks.dispatch).toHaveBeenCalledOnce();
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("delete acknowledgement navigation ownership", () => {
  it("fences stale away-and-back and unmount navigation while still deleting the captured chat", async () => {
    const { actions, screen } = await mountActions();
    try {
      mocks.threads[0]!.session = { status: "ready" };
      const acknowledgeStop = holdCommand();
      const pending = actions.deleteThread(target);
      expect(mocks.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "thread.session.stop", threadId: "a" }),
      );
      navigateTo("c");
      navigateTo("a");
      acknowledgeStop();
      await pending;
      expect(mocks.dispatch).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: "thread.delete", threadId: "a" }),
      );
      expect(mocks.router.navigate).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }

    const first = await mountActions();
    const acknowledge = holdCommand();
    const pendingUnmount = first.actions.deleteThread(target);
    await first.screen.unmount();
    const replacement = await mountActions();
    try {
      acknowledge();
      await pendingUnmount;
      expect(mocks.router.navigate).not.toHaveBeenCalled();
      expect(mocks.clear).not.toHaveBeenCalled();
    } finally {
      await replacement.screen.unmount();
    }
  });
});

function duplicationSource(environmentId = "fixture") {
  const source: (typeof mocks.threads)[number] = {
    ...mocks.threads[0]!,
    id: crypto.randomUUID(),
    environmentId,
    title: "Reusable source",
    session: {
      provider: "codex",
      providerInstanceId: "codex-personal",
      subagentRuntimeId: "duplication-runtime",
      status: "ready",
      orchestrationStatus: "ready",
      createdAt: "2026-10-15T00:00:00.000Z",
      updatedAt: "2026-10-15T00:01:00.000Z",
    },
    latestTurn: {
      turnId: "completed-source-turn",
      startedAt: "2026-10-15T00:00:00.000Z",
      completedAt: "2026-10-15T00:01:00.000Z",
    },
  };
  mocks.threads.push(source);
  return {
    source,
    ref: {
      environmentId: EnvironmentId.make(environmentId),
      threadId: ThreadId.make(source.id),
    },
  };
}

describe("shared provider-native chat duplication", () => {
  it("copies through the target environment, redacts opaque failure, and reuses the uncertain thread.fork command", async () => {
    const { ref } = duplicationSource("remote");
    const remoteDispatch = vi.fn().mockRejectedValueOnce(new Error("private-provider-secret"));
    const remoteApi = { orchestration: { dispatchCommand: remoteDispatch } };
    mocks.readApi.mockImplementation((environmentId: string) =>
      environmentId === "remote"
        ? remoteApi
        : { orchestration: { dispatchCommand: mocks.dispatch } },
    );

    const first = await mountActions();
    const second = await mountActions();
    try {
      await first.actions.duplicateThread(ref);
      expect(remoteDispatch).toHaveBeenCalledOnce();
      expect(mocks.router.navigate).not.toHaveBeenCalled();
      expect(JSON.stringify(mocks.toast.mock.calls)).not.toContain("private-provider");

      await second.actions.duplicateThread(ref);
      expect(remoteDispatch).toHaveBeenCalledTimes(2);
      expect(remoteDispatch.mock.calls[1]![0]).toBe(remoteDispatch.mock.calls[0]![0]);
      expect(mocks.router.navigate).toHaveBeenCalledExactlyOnceWith({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: "remote",
          threadId: remoteDispatch.mock.calls[0]![0].targetThreadId,
        },
      });
    } finally {
      await first.screen.unmount();
      await second.screen.unmount();
    }
  });

  it("reports a committed copy with failed navigation without suggesting another copy", async () => {
    const { source, ref } = duplicationSource();
    const { actions, screen } = await mountActions();
    try {
      mocks.router.navigate.mockRejectedValueOnce(new Error("private-router-diagnostic"));
      await actions.duplicateThread(ref);
      expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: "thread.fork", sourceThreadId: source.id }),
      );
      expect(mocks.toast).toHaveBeenCalledExactlyOnceWith({
        type: "warning",
        title: "Chat duplicated, but could not open it",
        description: "Open the copy from the chat list. Do not duplicate it again.",
      });
      expect(JSON.stringify(mocks.toast.mock.calls)).not.toContain("private-router");
    } finally {
      await screen.unmount();
    }
  });

  it.each(["away and back", "selected account", "native runtime"] as const)(
    "preserves a completed copy without stealing later %s navigation",
    async (change) => {
      const { source, ref } = duplicationSource();
      const { actions, screen } = await mountActions();
      const acknowledge = holdCommand();
      let pending: Promise<void> | undefined;
      try {
        pending = actions.duplicateThread(ref);
        if (change === "away and back") {
          navigateTo("b");
          navigateTo("a");
        } else if (change === "selected account") {
          source.modelSelection.instanceId = "later-account";
        } else {
          source.session = { ...source.session!, subagentRuntimeId: "later-native-runtime" };
        }
        acknowledge();
        await pending;
        expect(mocks.router.navigate).not.toHaveBeenCalled();
      } finally {
        acknowledge();
        await pending;
        await screen.unmount();
      }
    },
  );
});

function markHistoryBlocked() {
  mocks.threads[0]!.error = CODEX_HISTORY_RECOVERY_REQUIRED_MESSAGE;
  mocks.threads[0]!.session = {
    provider: "codex",
    providerInstanceId: "codex-personal",
    status: "error",
    subagentRuntimeId: "native-runtime-a",
  };
}

function holdConfirmation() {
  let respond!: (accepted: boolean) => void;
  mocks.confirm.mockReturnValueOnce(
    new Promise<boolean>((resolve) => {
      respond = resolve;
    }),
  );
  return respond;
}

describe("explicit poisoned-history continuation", () => {
  it("rejects confirmation after ownership changes or unmount and reuses uncertain thread.duplicate commands", async () => {
    markHistoryBlocked();
    const { actions, screen } = await mountActions();
    try {
      const respond = holdConfirmation();
      const pending = actions.continueInNewChat(target, () => true);
      mocks.threads[0] = {
        ...mocks.threads[0]!,
        modelSelection: { instanceId: "codex-other", model: "gpt-6.1-sol" },
      };
      respond(true);
      await pending;
      expect(mocks.dispatch).not.toHaveBeenCalled();

      // Re-arm valid source and verify uncertain dispatch command reuse across retry.
      mocks.threads[0]!.modelSelection = { instanceId: "codex-personal", model: "gpt-6.1-sol" };
      mocks.dispatch.mockRejectedValueOnce(new Error("synthetic transport lost"));
      await expect(actions.continueInNewChat(target, () => true)).rejects.toThrow("transport lost");
      expect(mocks.router.navigate).not.toHaveBeenCalled();
      await actions.continueInNewChat(target, () => true);
      expect(mocks.dispatch).toHaveBeenCalledTimes(2);
      expect(mocks.dispatch.mock.calls[1]![0]).toBe(mocks.dispatch.mock.calls[0]![0]);
      expect(mocks.clear).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }

    // Unmount during confirmation retires authority.
    markHistoryBlocked();
    const second = await mountActions();
    const respond = holdConfirmation();
    const pendingUnmount = second.actions.continueInNewChat(target, () => true);
    await second.screen.unmount();
    respond(true);
    await pendingUnmount;
    expect(mocks.dispatch).toHaveBeenCalledTimes(2);
  });
});

describe("unarchiveThread and restoreThread environment API availability (U073-07)", () => {
  it("rejects instead of silently resolving when the environment API is unavailable and succeeds when connected", async (context) => {
    const fixture = createDeleteActionFixture(context);
    const { actions } = await fixture.mount();
    try {
      mocks.readApi.mockReturnValue(undefined);

      await expect(fixture.run(() => actions.unarchiveThread(target))).rejects.toThrow(
        "Environment API not found for environment fixture",
      );
      expect(mocks.dispatch).not.toHaveBeenCalled();
      expect(mocks.refreshArchived).not.toHaveBeenCalled();

      await expect(fixture.run(() => actions.restoreThread(target))).rejects.toThrow(
        "Environment API not found for environment fixture",
      );
      expect(mocks.dispatch).not.toHaveBeenCalled();
      expect(mocks.refreshDeleted).not.toHaveBeenCalled();

      // Connected environment succeeds for both actions and triggers history refresh.
      mocks.readApi.mockReturnValue({
        orchestration: { dispatchCommand: mocks.dispatch },
      });

      await fixture.run(() => actions.unarchiveThread(target));
      expect(mocks.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "thread.unarchive", threadId: target.threadId }),
      );
      expect(mocks.refreshArchived).toHaveBeenCalledExactlyOnceWith(target.environmentId);

      await fixture.run(() => actions.restoreThread(target));
      expect(mocks.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "thread.restore", threadId: target.threadId }),
      );
      expect(mocks.refreshDeleted).toHaveBeenCalledExactlyOnceWith(target.environmentId);
    } finally {
      await fixture.cleanup();
    }
  });
});
