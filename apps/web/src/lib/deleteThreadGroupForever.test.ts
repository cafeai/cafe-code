import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  ThreadGroupId,
  ThreadId,
} from "@cafecode/contracts";
import { beforeEach, expect, it, vi } from "vitest";
import {
  getActiveConfirmRequest,
  registerConfirmDialogHost,
  resolveConfirmRequest,
  subscribeConfirmDialog,
} from "./confirmDialog";
import { deleteThreadGroupForever } from "./deleteThreadGroupForever";

const fixture = vi.hoisted(() => ({
  readApi: vi.fn(),
  preview: vi.fn(),
  toast: vi.fn(),
  onReconnect: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock("../environmentApi", () => ({
  readEnvironmentApi: fixture.readApi,
  onEnvironmentReconnect: fixture.onReconnect,
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (data: unknown) => data,
  toastManager: { add: fixture.toast },
}));
// Exercise the real review and scoped ticket lookup without loading composer state.
vi.mock("./utils", () => ({ newCommandId: () => CommandId.make("group-command") }));

const environmentId = EnvironmentId.make("reviewed-server");
const ownerThreadId = ThreadId.make("owner");
const parent = ThreadId.make("parent");
const child = ThreadId.make("child");
const api = {
  orchestration: { previewThreadDeletion: fixture.preview, dispatchCommand: fixture.dispatch },
};
const confirm = vi.fn<(message: string) => Promise<boolean>>();
const moveToTrash = vi.fn<(id: CommandId) => Promise<void>>();
const hardDeleteThread =
  vi.fn<Parameters<typeof deleteThreadGroupForever>[0]["hardDeleteThread"]>();
const group = {
  environmentId,
  ownerThreadId,
  groupId: ThreadGroupId.make("group"),
  title: "Agents",
  ownsReview: () => true,
  threadIds: [parent, child],
  locale: "en",
  confirm,
  hardDeleteThread,
} as const;

beforeEach(() => {
  vi.resetAllMocks();
  fixture.readApi.mockImplementation((id) => (id === environmentId ? api : undefined));
  fixture.preview.mockResolvedValue({ enabled: false, unverified: 0, providers: [], ticket: "" });
  confirm.mockResolvedValue(true);
  moveToTrash.mockResolvedValue(undefined);
  hardDeleteThread.mockResolvedValue({ deleted: true });
});

it("rejects empty, repeated or parent-owning membership before review", async () => {
  for (const threadIds of [[], [parent, parent], [ownerThreadId, child]]) {
    expect(await deleteThreadGroupForever({ ...group, threadIds, moveToTrash })).toBe("failed");
  }
  expect(fixture.preview).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  expect(moveToTrash).not.toHaveBeenCalled();
  expect(hardDeleteThread).not.toHaveBeenCalled();
});

it("never stops or purges on cancellation and does not queue overlapping group reviews", async () => {
  confirm.mockResolvedValueOnce(false);
  const action = { ...group, moveToTrash, detail: "The parent chat is kept." };
  const first = deleteThreadGroupForever(action);
  expect(await deleteThreadGroupForever(action)).toBe("cancelled");
  expect(await first).toBe("cancelled");
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(action.detail));
  expect(moveToTrash).not.toHaveBeenCalled();
  expect(hardDeleteThread).not.toHaveBeenCalled();
});

it.each([false, true])(
  "binds the approved live members to one Trash command, provider history included = %s",
  async (include) => {
    fixture.preview.mockImplementation(async ({ threadId }) => ({
      enabled: false,
      ticket: "ticket-" + threadId,
      unverified: 0,
      providers: [{ name: "Work", count: 1, remote: false, descendants: true }],
    }));
    const threadIds = [...group.threadIds];
    const dispose = registerConfirmDialogHost();
    const unsubscribe = subscribeConfirmDialog(() => {
      const request = getActiveConfirmRequest();
      if (!request) return;
      // A later shell update cannot widen the reviewed set or change its order.
      threadIds.push(ThreadId.make("unreviewed"));
      if (include) request.choice?.onChange(true);
      resolveConfirmRequest(request.id, true);
    });
    try {
      expect(await deleteThreadGroupForever({ ...group, threadIds, moveToTrash })).toBe(
        "completed",
      );
      expect(confirm).not.toHaveBeenCalled();
      expect(fixture.preview.mock.calls).toEqual([
        [{ threadId: parent, trashCommandId: "group-command" }],
        [{ threadId: child, trashCommandId: "group-command" }],
      ]);
      expect(moveToTrash).toHaveBeenCalledExactlyOnceWith("group-command");
      expect(moveToTrash).toHaveBeenCalledBefore(hardDeleteThread);
      expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "thread.group.purge",
          groupId: group.groupId,
          expectedDeletionId: "group-command",
        }),
      );
      expect(hardDeleteThread.mock.calls).toEqual(
        [child, parent].map((threadId) => [
          { environmentId, threadId },
          {
            confirm: false,
            refresh: false,
            expectedDeletionId: "group-command",
            ...(include
              ? { historyTicket: "ticket-" + threadId, collectHistory: expect.any(Function) }
              : {}),
          },
        ]),
      );
    } finally {
      unsubscribe();
      dispose();
    }
  },
);

it("retains the Trash timestamp and skips restored members without another delete", async () => {
  const deletedAt = IsoDateTime.make("2026-09-01T00:00:00Z");
  hardDeleteThread.mockResolvedValueOnce({ deleted: false, skippedReason: "restored" });
  expect(await deleteThreadGroupForever({ ...group, deletedAt })).toBe("skipped");
  expect(fixture.preview.mock.calls).toEqual([[{ threadId: parent }], [{ threadId: child }]]);
  expect(hardDeleteThread.mock.calls).toEqual(
    [child, parent].map((threadId) => [
      { environmentId, threadId },
      { confirm: false, refresh: false, expectedDeletedAt: deletedAt },
    ]),
  );
  expect(fixture.dispatch).not.toHaveBeenCalled();
  expect(fixture.toast).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: "warning", description: expect.stringContaining("1 of 2") }),
  );
});

it.each(["transport", "menu", "adapter"])(
  "retires an incomplete review when its %s changes",
  async (kind) => {
    let active = true;
    let invalidate: () => void;
    const release = vi.fn();
    fixture.onReconnect.mockImplementation((_id, callback: () => void) => {
      invalidate = callback;
      return release;
    });
    fixture.preview.mockImplementationOnce(async () => {
      if (kind === "transport") invalidate();
      else if (kind === "menu") active = false;
      else fixture.readApi.mockReturnValue({ ...api });
      return { enabled: false, providers: [], unverified: 0 };
    });
    expect(
      await deleteThreadGroupForever({ ...group, moveToTrash, ownsReview: () => active }),
    ).toBe("failed");
    expect(fixture.preview).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(moveToTrash).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  },
);

it.each(["confirmation", "move", "purge"])(
  "does not continue on a replacement connection after %s",
  async (phase) => {
    const nextApi = { ...api };
    const replace = () => fixture.readApi.mockReturnValue(nextApi);
    if (phase === "confirmation")
      confirm.mockImplementationOnce(async () => {
        replace();
        return true;
      });
    if (phase === "move")
      moveToTrash.mockImplementationOnce(async () => {
        replace();
      });
    if (phase === "purge")
      hardDeleteThread.mockImplementationOnce(async () => {
        replace();
        return { deleted: true };
      });
    expect(await deleteThreadGroupForever({ ...group, moveToTrash })).toBe("failed");
    expect(moveToTrash).toHaveBeenCalledTimes(phase === "confirmation" ? 0 : 1);
    expect(hardDeleteThread).toHaveBeenCalledTimes(phase === "purge" ? 1 : 0);
  },
);

it("never retries or starts purging after a rejected move", async () => {
  moveToTrash.mockRejectedValueOnce(new Error("private server text"));
  expect(await deleteThreadGroupForever({ ...group, moveToTrash })).toBe("failed");
  expect(moveToTrash).toHaveBeenCalledTimes(1);
  expect(hardDeleteThread).not.toHaveBeenCalled();
  expect(fixture.toast).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(fixture.toast.mock.calls)).not.toContain("private server text");
});

it("stops on the first uncertain member and leaves the remaining owner in Trash", async () => {
  hardDeleteThread.mockResolvedValueOnce({ deleted: true }).mockRejectedValueOnce(new Error());
  const threadIds = [parent, child, ThreadId.make("leaf")];
  expect(await deleteThreadGroupForever({ ...group, threadIds, moveToTrash })).toBe("failed");
  expect(hardDeleteThread.mock.calls.map(([ref]) => ref.threadId)).toEqual(["leaf", child]);
  expect(fixture.toast).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: "error", description: expect.stringContaining("1 of 3") }),
  );
});
