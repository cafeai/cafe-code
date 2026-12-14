import {
  DEFAULT_WORKSPACE_STATE_SNAPSHOT,
  EnvironmentId,
  ThreadId,
  type WorkspaceDeskState,
  type WorkspaceStateSnapshot,
  type WorkspaceUpdateDeskInput,
} from "@cafecode/contracts";
import { describe, expect, it, vi } from "vitest";

import { createDeskState, deskTabKey, reduceDesk, toWorkspaceDeskState } from "./deskModel";
import { createDeskStore, subscribeDeskStructuralChanges } from "./deskStore";
import { createDeskServerSyncController, type DeskSyncWorkspaceApi } from "./deskServerSync";
import { createMemoryStorage } from "./lib/storage";
import type { ThreadRouteTarget } from "./threadRoutes";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

const target = (id: string, environmentId = envA): ThreadRouteTarget => ({
  kind: "server",
  threadRef: { environmentId, threadId: ThreadId.make(id) },
});
const key = (id: string, environmentId = envA) => deskTabKey(target(id, environmentId));

function makeSnapshot(desk: WorkspaceDeskState | null): WorkspaceStateSnapshot {
  return {
    ...DEFAULT_WORKSPACE_STATE_SNAPSHOT,
    revision: desk?.revision ?? 0,
    desk,
  };
}

function makeServerDesk(
  threadIds: readonly string[],
  revision: number,
  environmentId = envA,
): WorkspaceDeskState {
  let state = createDeskState(environmentId);
  for (const id of threadIds) {
    state = reduceDesk(state, { type: "open", target: target(id, environmentId) });
  }
  return toWorkspaceDeskState(state, revision);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setupHarness(
  apis: Record<string, DeskSyncWorkspaceApi | undefined> = {},
  initialEnv: EnvironmentId | null = envA,
) {
  const storage = createMemoryStorage();
  const store = createDeskStore(() => storage);
  if (initialEnv) {
    store.getState().bindEnvironment(initialEnv);
  }
  let controller!: ReturnType<typeof createDeskServerSyncController>;
  const appliedSnapshots: Array<{
    environmentId: EnvironmentId;
    snapshot: WorkspaceStateSnapshot;
  }> = [];

  controller = createDeskServerSyncController({
    getDeskStoreState: () => store.getState(),
    subscribeStructuralChanges: subscribeDeskStructuralChanges,
    readWorkspaceApi: (environmentId) => apis[environmentId],
    applyWorkspaceSnapshot: (environmentId, snapshot) => {
      appliedSnapshots.push({ environmentId, snapshot });
      // Mirror synchronous React config echo after applying snapshot.
      controller.syncEnvironmentConfig({
        environmentId: store.getState().desk.environmentId,
        serverDeskSupported: true,
        remoteDesk: snapshot.desk,
      });
    },
  });

  return { store, controller, appliedSnapshots, storage };
}

describe("DeskServerSync controller", () => {
  it("preserves a newly kept preview tab when an in-flight same-revision snapshot arrives", async () => {
    const updateCall = deferred<WorkspaceStateSnapshot>();
    const updateDesk = vi.fn<DeskSyncWorkspaceApi["updateDesk"]>(() => updateCall.promise);
    const getState = vi.fn<DeskSyncWorkspaceApi["getState"]>();
    const { store, controller } = setupHarness({ [envA]: { updateDesk, getState } });

    try {
      const rev1 = makeServerDesk(["A"], 1);
      controller.syncEnvironmentConfig({
        environmentId: envA,
        serverDeskSupported: true,
        remoteDesk: rev1,
      });
      expect(store.getState().serverDeskRevision).toBe(1);

      // User clicks notification B -> preview, then sends -> keepOpen(B).
      store.getState().dispatch({ type: "open", target: target("B"), preview: true });
      store.getState().dispatch({ type: "keepOpen", tabKey: key("B") });
      expect(updateDesk).toHaveBeenCalledTimes(1);
      expect(updateDesk).toHaveBeenCalledWith({
        desk: expect.objectContaining({
          groups: expect.objectContaining({
            g1: expect.objectContaining({ threadIds: ["A", "B"] }),
          }),
        }),
        expectedRevision: 1,
      });

      // Same-revision workspaceStateUpdated / WS reconnect snapshot arrives while updateDesk is in flight.
      controller.syncEnvironmentConfig({
        environmentId: envA,
        serverDeskSupported: true,
        remoteDesk: { ...rev1 },
      });
      expect(store.getState().desk.groups.g1?.tabs).toEqual([key("A"), key("B")]);
      expect(store.getState().desk.groups.g1?.activeTabKey).toBe(key("B"));

      const rev2 = makeServerDesk(["A", "B"], 2);
      updateCall.resolve(makeSnapshot(rev2));
      await vi.waitFor(() => expect(store.getState().serverDeskRevision).toBe(2));

      expect(store.getState().desk.groups.g1?.tabs).toEqual([key("A"), key("B")]);
      expect(store.getState().desk.groups.g1?.previewTabKey).toBeUndefined();
      expect(store.getState().desk.groups.g1?.activeTabKey).toBe(key("B"));
      expect(getState).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it("serializes overlapping structural edits without sending concurrent stale-revision writes", async () => {
    const firstWrite = deferred<WorkspaceStateSnapshot>();
    const secondWrite = deferred<WorkspaceStateSnapshot>();
    const writes: WorkspaceUpdateDeskInput[] = [];
    const updateDesk = vi.fn<DeskSyncWorkspaceApi["updateDesk"]>().mockImplementation((input) => {
      writes.push(input);
      return writes.length === 1 ? firstWrite.promise : secondWrite.promise;
    });
    const getState = vi.fn<DeskSyncWorkspaceApi["getState"]>();
    const { store, controller } = setupHarness({ [envA]: { updateDesk, getState } });

    try {
      controller.syncEnvironmentConfig({
        environmentId: envA,
        serverDeskSupported: true,
        remoteDesk: makeServerDesk(["A"], 1),
      });

      store.getState().dispatch({ type: "open", target: target("B") });
      expect(writes).toHaveLength(1);
      expect(writes[0]?.expectedRevision).toBe(1);

      // Edit C while B write is in flight: must queue, not issue a second overlapping RPC.
      store.getState().dispatch({ type: "open", target: target("C") });
      expect(writes).toHaveLength(1);

      firstWrite.resolve(makeSnapshot(makeServerDesk(["A", "B"], 2)));
      await vi.waitFor(() => expect(writes).toHaveLength(2));
      expect(writes[1]?.expectedRevision).toBe(2);
      expect(writes[1]?.desk.groups.g1?.threadIds).toEqual(["A", "B", "C"]);

      secondWrite.resolve(makeSnapshot(makeServerDesk(["A", "B", "C"], 3)));
      await vi.waitFor(() => expect(store.getState().serverDeskRevision).toBe(3));
      expect(getState).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it("rebases a kept notification tab over a multi-device revision conflict and preserves active tab B", async () => {
    const writes: WorkspaceUpdateDeskInput[] = [];
    let serverRevision = 2; // Remote client already bumped server to rev 2 [A, C].
    let serverThreads = ["A", "C"];
    const updateDesk = vi
      .fn<DeskSyncWorkspaceApi["updateDesk"]>()
      .mockImplementation(async (input) => {
        writes.push(input);
        if (input.expectedRevision !== serverRevision) {
          throw new Error("Workspace Desk revision conflict.");
        }
        serverRevision += 1;
        serverThreads = [...input.desk.groups.g1!.threadIds];
        return makeSnapshot(makeServerDesk(serverThreads, serverRevision));
      });
    const getState = vi
      .fn<DeskSyncWorkspaceApi["getState"]>()
      .mockImplementation(async () => makeSnapshot(makeServerDesk(serverThreads, serverRevision)));

    const { store, controller } = setupHarness({ [envA]: { updateDesk, getState } });

    try {
      // Client starts synced at rev 1 [A].
      controller.syncEnvironmentConfig({
        environmentId: envA,
        serverDeskSupported: true,
        remoteDesk: makeServerDesk(["A"], 1),
      });

      // User clicks notification B -> preview, then sends -> keepOpen(B).
      store.getState().dispatch({ type: "open", target: target("B"), preview: true });
      store.getState().dispatch({ type: "keepOpen", tabKey: key("B") });

      await vi.waitFor(() => expect(store.getState().serverDeskRevision).toBe(3));
      expect(getState).toHaveBeenCalledOnce();
      expect(writes).toHaveLength(2);
      expect(writes[0]?.expectedRevision).toBe(1);
      expect(writes[1]?.expectedRevision).toBe(2);
      expect(store.getState().desk.groups.g1?.tabs).toEqual([key("A"), key("C"), key("B")]);
      expect(store.getState().desk.groups.g1?.previewTabKey).toBeUndefined();
      expect(store.getState().desk.groups.g1?.activeTabKey).toBe(key("B"));
    } finally {
      controller.dispose();
    }
  });

  it("recovers from a transient write failure when getState shows an unchanged server revision", async () => {
    let failFirst = true;
    const updateDesk = vi
      .fn<DeskSyncWorkspaceApi["updateDesk"]>()
      .mockImplementation(async (input) => {
        if (failFirst) {
          failFirst = false;
          throw new Error("transient network reset");
        }
        return makeSnapshot({ ...input.desk, revision: 2 });
      });
    const getState = vi
      .fn<DeskSyncWorkspaceApi["getState"]>()
      .mockResolvedValue(makeSnapshot(makeServerDesk(["A"], 1)));

    const { store, controller } = setupHarness({ [envA]: { updateDesk, getState } });
    try {
      controller.syncEnvironmentConfig({
        environmentId: envA,
        serverDeskSupported: true,
        remoteDesk: makeServerDesk(["A"], 1),
      });
      store.getState().dispatch({ type: "open", target: target("B"), preview: true });
      store.getState().dispatch({ type: "keepOpen", tabKey: key("B") });

      await vi.waitFor(() => expect(store.getState().serverDeskRevision).toBe(2));
      expect(updateDesk).toHaveBeenCalledTimes(2);
      expect(store.getState().desk.groups.g1?.tabs).toEqual([key("A"), key("B")]);
      expect(store.getState().desk.groups.g1?.activeTabKey).toBe(key("B"));
    } finally {
      controller.dispose();
    }
  });

  it("preserves unsynced local edits when offline and rebases on later reconnect snapshot", async () => {
    const updateDesk = vi
      .fn<DeskSyncWorkspaceApi["updateDesk"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(async (input) =>
        makeSnapshot({ ...input.desk, revision: (input.expectedRevision ?? 0) + 1 }),
      );
    const getState = vi
      .fn<DeskSyncWorkspaceApi["getState"]>()
      .mockRejectedValue(new Error("offline"));

    const { store, controller } = setupHarness({ [envA]: { updateDesk, getState } });
    try {
      controller.syncEnvironmentConfig({
        environmentId: envA,
        serverDeskSupported: true,
        remoteDesk: makeServerDesk(["A"], 1),
      });
      store.getState().dispatch({ type: "open", target: target("B"), preview: true });
      store.getState().dispatch({ type: "keepOpen", tabKey: key("B") });

      await vi.waitFor(() => expect(getState).toHaveBeenCalledOnce());
      // Local tab B stays intact while offline.
      expect(store.getState().desk.groups.g1?.tabs).toEqual([key("A"), key("B")]);
      expect(store.getState().desk.groups.g1?.activeTabKey).toBe(key("B"));

      // Reconnect delivers remote rev 2 [A, C]. Controller rebases B and flushes rev 3 [A, C, B].
      controller.syncEnvironmentConfig({
        environmentId: envA,
        serverDeskSupported: true,
        remoteDesk: makeServerDesk(["A", "C"], 2),
      });
      await vi.waitFor(() => expect(store.getState().serverDeskRevision).toBe(3));
      expect(store.getState().desk.groups.g1?.tabs).toEqual([key("A"), key("C"), key("B")]);
      expect(store.getState().desk.groups.g1?.activeTabKey).toBe(key("B"));
    } finally {
      controller.dispose();
    }
  });

  it("preserves a cold-start kept open made before serverConfig finishes loading", async () => {
    const updateDesk = vi
      .fn<DeskSyncWorkspaceApi["updateDesk"]>()
      .mockImplementation(async (input) =>
        makeSnapshot({ ...input.desk, revision: (input.expectedRevision ?? 0) + 1 }),
      );
    const getState = vi.fn<DeskSyncWorkspaceApi["getState"]>();
    const { store, controller } = setupHarness({ [envA]: { updateDesk, getState } });

    try {
      // Cold start: serverConfig hasn't loaded yet, user opens B with chatClickBehavior: "open".
      store.getState().dispatch({ type: "open", target: target("B"), preview: false });

      // Initial server config arrives with remote rev 1 [A].
      controller.syncEnvironmentConfig({
        environmentId: envA,
        serverDeskSupported: true,
        remoteDesk: makeServerDesk(["A"], 1),
      });

      await vi.waitFor(() => expect(store.getState().serverDeskRevision).toBe(2));
      expect(store.getState().desk.groups.g1?.tabs).toEqual([key("A"), key("B")]);
      expect(store.getState().desk.groups.g1?.activeTabKey).toBe(key("B"));
    } finally {
      controller.dispose();
    }
  });

  it("re-applies serverDeskRevision when switching away and back to an environment", async () => {
    const { store, controller } = setupHarness({});
    try {
      const envARev3 = makeServerDesk(["A", "B"], 3, envA);
      const envBRev1 = makeServerDesk(["X"], 1, envB);

      controller.syncEnvironmentConfig({
        environmentId: envA,
        serverDeskSupported: true,
        remoteDesk: envARev3,
      });
      expect(store.getState().serverDeskRevision).toBe(3);

      // Switch to envB.
      store.getState().bindEnvironment(envB);
      controller.syncEnvironmentConfig({
        environmentId: envB,
        serverDeskSupported: true,
        remoteDesk: envBRev1,
      });
      expect(store.getState().serverDeskRevision).toBe(1);
      expect(store.getState().desk.groups.g1?.tabs).toEqual([key("X", envB)]);

      // Switch back to envA -> bindEnvironment resets serverDeskRevision to null, sync restores it.
      store.getState().bindEnvironment(envA);
      expect(store.getState().serverDeskRevision).toBeNull();
      controller.syncEnvironmentConfig({
        environmentId: envA,
        serverDeskSupported: true,
        remoteDesk: envARev3,
      });
      expect(store.getState().serverDeskRevision).toBe(3);
      expect(store.getState().desk.groups.g1?.tabs).toEqual([key("A", envA), key("B", envA)]);
    } finally {
      controller.dispose();
    }
  });

  it("flushes keepOpen made while initial seed (remoteDesk === null) is in flight", async () => {
    const seedWrite = deferred<WorkspaceStateSnapshot>();
    const secondWrite = deferred<WorkspaceStateSnapshot>();
    const writes: WorkspaceUpdateDeskInput[] = [];
    const updateDesk = vi.fn<DeskSyncWorkspaceApi["updateDesk"]>().mockImplementation((input) => {
      writes.push(input);
      return writes.length === 1 ? seedWrite.promise : secondWrite.promise;
    });
    const getState = vi.fn<DeskSyncWorkspaceApi["getState"]>();
    const { store, controller } = setupHarness({ [envA]: { updateDesk, getState } });

    try {
      // Non-default local layout hydrated before server has any Desk row.
      store.getState().dispatch({ type: "open", target: target("A") });
      controller.syncEnvironmentConfig({
        environmentId: envA,
        serverDeskSupported: true,
        remoteDesk: null,
      });
      expect(writes).toHaveLength(1);
      expect(writes[0]?.expectedRevision).toBe(0);

      // Notification B preview -> send (keepOpen) races with seed write.
      store.getState().dispatch({ type: "open", target: target("B"), preview: true });
      store.getState().dispatch({ type: "keepOpen", tabKey: key("B") });
      expect(writes).toHaveLength(1);

      seedWrite.resolve(makeSnapshot(makeServerDesk(["A"], 1)));
      await vi.waitFor(() => expect(writes).toHaveLength(2));
      expect(writes[1]?.expectedRevision).toBe(1);
      expect(writes[1]?.desk.groups.g1?.threadIds).toEqual(["A", "B"]);

      secondWrite.resolve(makeSnapshot(makeServerDesk(["A", "B"], 2)));
      await vi.waitFor(() => expect(store.getState().serverDeskRevision).toBe(2));
      expect(store.getState().desk.groups.g1?.tabs).toEqual([key("A"), key("B")]);
      expect(store.getState().desk.groups.g1?.activeTabKey).toBe(key("B"));
    } finally {
      controller.dispose();
    }
  });
});
