import type {
  EnvironmentId,
  WorkspaceDeskState,
  WorkspaceStateSnapshot,
  WorkspaceUpdateDeskInput,
} from "@cafecode/contracts";

import {
  areWorkspaceDeskStructuresEqual,
  createDeskState,
  hasNonDefaultWorkspaceDeskStructure,
  rebaseWorkspaceDeskState,
  toWorkspaceDeskState,
} from "./deskModel";
import type { DeskStoreState, subscribeDeskStructuralChanges } from "./deskStore";

const MAX_CONFLICT_RETRIES = 3;

export interface DeskSyncWorkspaceApi {
  readonly updateDesk: (input: WorkspaceUpdateDeskInput) => Promise<WorkspaceStateSnapshot>;
  readonly getState: () => Promise<WorkspaceStateSnapshot>;
}

export interface DeskServerSyncDependencies {
  readonly getDeskStoreState: () => DeskStoreState;
  readonly subscribeStructuralChanges: typeof subscribeDeskStructuralChanges;
  readonly readWorkspaceApi: (environmentId: EnvironmentId) => DeskSyncWorkspaceApi | undefined;
  readonly applyWorkspaceSnapshot: (
    environmentId: EnvironmentId,
    snapshot: WorkspaceStateSnapshot,
  ) => void;
}

export interface DeskServerSyncEnvironmentConfig {
  readonly environmentId: EnvironmentId | null;
  readonly serverDeskSupported: boolean;
  readonly remoteDesk: WorkspaceDeskState | null;
}

export interface DeskServerSyncController {
  readonly syncEnvironmentConfig: (config: DeskServerSyncEnvironmentConfig) => void;
  readonly dispose: () => void;
}

interface EnvSyncEntry {
  serverDeskSupported: boolean;
  inFlight: boolean;
  dirty: boolean;
  unsyncedLocalEdits: boolean;
  pendingBase: WorkspaceDeskState | null;
  deferredRemote: WorkspaceDeskState | null;
  lastSyncedDesk: WorkspaceDeskState | null;
  seeded: boolean;
  conflictRetries: number;
}

function createEnvSyncEntry(): EnvSyncEntry {
  return {
    serverDeskSupported: false,
    inFlight: false,
    dirty: false,
    unsyncedLocalEdits: false,
    pendingBase: null,
    deferredRemote: null,
    lastSyncedDesk: null,
    seeded: false,
    conflictRetries: 0,
  };
}

/**
 * Coordinates single-flight serialized Desk sync per environment with optimistic
 * revision concurrency, rebasing local edits (such as keeping a notification
 * chat on first send) over concurrent remote updates without clobbering the
 * active chat or redirecting the user away.
 */
export function createDeskServerSyncController(
  deps: DeskServerSyncDependencies,
): DeskServerSyncController {
  const entries = new Map<EnvironmentId, EnvSyncEntry>();
  let disposed = false;

  const getEntry = (environmentId: EnvironmentId): EnvSyncEntry => {
    let entry = entries.get(environmentId);
    if (!entry) {
      entry = createEnvSyncEntry();
      entries.set(environmentId, entry);
    }
    return entry;
  };

  const flush = async (environmentId: EnvironmentId): Promise<void> => {
    const entry = getEntry(environmentId);
    if (entry.inFlight || disposed) return;
    entry.inFlight = true;
    entry.conflictRetries = 0;

    try {
      while (!disposed && entry.dirty) {
        const store = deps.getDeskStoreState();
        if (!entry.serverDeskSupported) {
          entry.dirty = false;
          break;
        }
        if (store.desk.environmentId !== environmentId) {
          entry.unsyncedLocalEdits = true;
          entry.dirty = false;
          break;
        }
        const workspaceApi = deps.readWorkspaceApi(environmentId);
        if (!workspaceApi) {
          entry.unsyncedLocalEdits = true;
          entry.dirty = false;
          break;
        }

        const currentDesk = store.desk;
        const currentRevision = store.serverDeskRevision;
        const nextPayload = toWorkspaceDeskState(currentDesk, (currentRevision ?? 0) + 1);
        if (
          entry.lastSyncedDesk !== null &&
          areWorkspaceDeskStructuresEqual(entry.lastSyncedDesk, nextPayload)
        ) {
          entry.dirty = false;
          entry.pendingBase = null;
          entry.unsyncedLocalEdits = false;
          break;
        }

        entry.dirty = false;
        try {
          const snapshot = await workspaceApi.updateDesk({
            desk: nextPayload,
            expectedRevision: currentRevision ?? 0,
          });
          if (disposed) return;

          if (snapshot.desk) {
            entry.lastSyncedDesk = snapshot.desk;
            entry.seeded = true;
            // Acknowledge revision before projecting snapshot into config store
            // so synchronous listeners do not treat our own write as remote drift.
            deps
              .getDeskStoreState()
              .acknowledgeServerDeskRevision(environmentId, snapshot.desk.revision);
            deps.applyWorkspaceSnapshot(environmentId, snapshot);
            entry.conflictRetries = 0;
            entry.unsyncedLocalEdits = false;
            if (entry.dirty) {
              entry.pendingBase = snapshot.desk;
              continue;
            }
            entry.pendingBase = null;
            break;
          }

          deps.applyWorkspaceSnapshot(environmentId, snapshot);
          entry.conflictRetries = 0;
          entry.unsyncedLocalEdits = false;
          entry.pendingBase = null;
          break;
        } catch {
          if (disposed) return;
          try {
            const snapshot = await workspaceApi.getState();
            if (disposed) return;
            if (snapshot.desk) {
              const latestStore = deps.getDeskStoreState();
              if (latestStore.desk.environmentId !== environmentId) {
                entry.unsyncedLocalEdits = true;
                entry.dirty = false;
                break;
              }
              const rebased = rebaseWorkspaceDeskState(
                latestStore.desk,
                entry.pendingBase,
                snapshot.desk,
              );
              entry.lastSyncedDesk = snapshot.desk;
              entry.seeded = true;
              latestStore.applyRebasedServerDesk(environmentId, rebased, snapshot.desk.revision);
              deps.applyWorkspaceSnapshot(environmentId, snapshot);
              entry.pendingBase = snapshot.desk;
              const rebasedPayload = toWorkspaceDeskState(rebased, snapshot.desk.revision + 1);
              if (
                !areWorkspaceDeskStructuresEqual(snapshot.desk, rebasedPayload) &&
                entry.conflictRetries < MAX_CONFLICT_RETRIES
              ) {
                entry.conflictRetries += 1;
                entry.dirty = true;
                continue;
              }
              entry.dirty = false;
              entry.unsyncedLocalEdits = !areWorkspaceDeskStructuresEqual(
                snapshot.desk,
                rebasedPayload,
              );
              if (!entry.unsyncedLocalEdits) {
                entry.pendingBase = null;
              }
              break;
            }
            // Server still has no persisted Desk row (or failed transiently).
            entry.seeded = false;
            entry.unsyncedLocalEdits = true;
            entry.dirty = false;
            break;
          } catch {
            // Both write and recovery read failed (offline); preserve local state & pendingBase.
            entry.seeded = false;
            entry.unsyncedLocalEdits = true;
            entry.dirty = false;
            break;
          }
        }
      }
    } finally {
      entry.inFlight = false;
      const deferred = entry.deferredRemote;
      entry.deferredRemote = null;
      if (!disposed && !entry.dirty && !entry.unsyncedLocalEdits && deferred !== null) {
        const latestStore = deps.getDeskStoreState();
        const latestRev =
          latestStore.desk.environmentId === environmentId ? latestStore.serverDeskRevision : null;
        if (latestRev === null || deferred.revision > latestRev) {
          entry.lastSyncedDesk = deferred;
          latestStore.applyServerDesk(environmentId, deferred);
        }
      }
    }
  };

  const unsubscribeStructural = deps.subscribeStructuralChanges(
    (changedEnvId, _nextDesk, previousDesk) => {
      if (disposed) return;
      const entry = getEntry(changedEnvId);
      if (entry.pendingBase === null) {
        entry.pendingBase = entry.lastSyncedDesk ?? toWorkspaceDeskState(previousDesk, 0);
      }
      entry.dirty = true;
      entry.unsyncedLocalEdits = false;
      if (entry.serverDeskSupported && !entry.inFlight) {
        void flush(changedEnvId);
      }
    },
  );

  const syncEnvironmentConfig = (config: DeskServerSyncEnvironmentConfig): void => {
    if (disposed || !config.environmentId) return;
    const { environmentId, serverDeskSupported, remoteDesk } = config;
    const entry = getEntry(environmentId);
    entry.serverDeskSupported = serverDeskSupported;

    if (!serverDeskSupported) {
      entry.dirty = false;
      entry.unsyncedLocalEdits = false;
      entry.pendingBase = null;
      entry.deferredRemote = null;
      return;
    }

    if (remoteDesk !== null) {
      entry.seeded = true;
      const store = deps.getDeskStoreState();
      const storeRevision =
        store.desk.environmentId === environmentId ? store.serverDeskRevision : null;

      if (entry.inFlight) {
        if (entry.deferredRemote === null || remoteDesk.revision > entry.deferredRemote.revision) {
          entry.deferredRemote = remoteDesk;
        }
        return;
      }

      if (entry.dirty || entry.unsyncedLocalEdits) {
        if (store.desk.environmentId !== environmentId) return;
        const rebased = rebaseWorkspaceDeskState(store.desk, entry.pendingBase, remoteDesk);
        entry.lastSyncedDesk = remoteDesk;
        store.applyRebasedServerDesk(environmentId, rebased, remoteDesk.revision);
        entry.pendingBase = remoteDesk;
        entry.unsyncedLocalEdits = false;
        const rebasedProjected = toWorkspaceDeskState(rebased, 0);
        if (!areWorkspaceDeskStructuresEqual(rebasedProjected, remoteDesk)) {
          entry.dirty = true;
          void flush(environmentId);
        } else {
          entry.dirty = false;
          entry.pendingBase = null;
        }
        return;
      }

      if (storeRevision !== null && remoteDesk.revision <= storeRevision) {
        entry.lastSyncedDesk = remoteDesk;
        return;
      }

      entry.lastSyncedDesk = remoteDesk;
      store.applyServerDesk(environmentId, remoteDesk);
      return;
    }

    if (entry.inFlight) return;
    if (entry.dirty || entry.unsyncedLocalEdits) {
      entry.dirty = true;
      void flush(environmentId);
      return;
    }

    if (!entry.seeded) {
      const localDesk = deps.getDeskStoreState().desk;
      if (
        localDesk.environmentId === environmentId &&
        hasNonDefaultWorkspaceDeskStructure(localDesk)
      ) {
        entry.seeded = true;
        entry.dirty = true;
        entry.pendingBase = toWorkspaceDeskState(createDeskState(environmentId), 0);
        void flush(environmentId);
      }
    }
  };

  return {
    syncEnvironmentConfig,
    dispose: () => {
      disposed = true;
      unsubscribeStructural();
      entries.clear();
    },
  };
}
