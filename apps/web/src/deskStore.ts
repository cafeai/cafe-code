import type { EnvironmentId, ScopedThreadRef, WorkspaceDeskState } from "@cafecode/contracts";
import { create } from "zustand";
import type { DraftId } from "./composerDraftStore";

import {
  areWorkspaceDeskStructuresEqual,
  createDeskState,
  deskGroupForTab,
  deskGroupForView,
  deskTabKey,
  DESK_LIMITS,
  hydrateDesk,
  mergeWorkspaceDeskState,
  reduceDesk,
  reduceDeskWithPolicy,
  serializeDesk,
  toWorkspaceDeskState,
  type DeskAction,
  type DeskOpenPolicy,
  type DeskState,
} from "./deskModel";
import type { StateStorage } from "./lib/storage";
import type { ThreadRouteTarget } from "./threadRoutes";

export const DESK_STORAGE_PREFIX = "cafe-code:desk:v1:";
export const DESK_RESIZE_PERSIST_INTERVAL_MS = 200;
const MAX_SERVER_RETURN_TARGETS = 64;

export interface DeskStoreState {
  readonly desk: DeskState;
  /** Window-only presentation. Never serialize this into a layout or sync it
   * to a second device. An explicit selection never follows a moving tab index. */
  readonly focusedThread: ScopedThreadRef | null;
  readonly focusThread: (ref: ScopedThreadRef | null) => void;
  /** Pending editors are view ownership, never persisted open-chat entries. */
  readonly draftEditors: Readonly<Record<string, { draftId: DraftId; groupId: string }>>;
  readonly activeDraftId: DraftId | null;
  /** Mirrors the Desk/chat-tab settings; see `DeskOpenPolicy`. Not persisted. */
  readonly openPolicy: DeskOpenPolicy;
  readonly setOpenPolicy: (policy: DeskOpenPolicy) => void;
  readonly showDraftEditor: (draftId: DraftId, groupId?: string, activate?: boolean) => void;
  readonly promoteDraftEditor: (draftId: DraftId, threadRef: ScopedThreadRef) => boolean;
  readonly reconcileDraftEditors: (draftIds: readonly DraftId[]) => void;
  readonly bindEnvironment: (environmentId: EnvironmentId | null) => void;
  readonly applyServerDesk: (environmentId: EnvironmentId, remote: WorkspaceDeskState) => void;
  readonly acknowledgeServerDeskRevision: (environmentId: EnvironmentId, revision: number) => void;
  readonly applyRebasedServerDesk: (
    environmentId: EnvironmentId,
    nextDesk: DeskState,
    revision: number,
  ) => void;
  readonly dispatch: (action: DeskAction) => void;
  readonly flushPersistence: () => void;
  readonly serverDeskRevision: number | null;
}

type DeskStructuralChangeListener = (
  environmentId: EnvironmentId,
  next: DeskState,
  previous: DeskState,
) => void;
const deskStructuralChangeListeners = new Set<DeskStructuralChangeListener>();

export function subscribeDeskStructuralChanges(listener: DeskStructuralChangeListener): () => void {
  deskStructuralChangeListeners.add(listener);
  return () => {
    deskStructuralChangeListeners.delete(listener);
  };
}

function emitDeskStructuralChange(
  environmentId: EnvironmentId,
  next: DeskState,
  previous: DeskState,
): void {
  for (const listener of deskStructuralChangeListeners) {
    listener(environmentId, next, previous);
  }
}

export function deskStorageKey(environmentId: EnvironmentId): string {
  return `${DESK_STORAGE_PREFIX}${encodeURIComponent(environmentId)}`;
}

function browserStorage(): StateStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

// Standalone editors overlay a pane. Project drafts, like server chats, are tabs.
type DeskReturnTarget = ThreadRouteTarget | { kind: "editor"; draftId: DraftId };

function deskReturnTarget({
  desk,
  focusedThread,
  activeDraftId,
}: DeskStoreState): DeskReturnTarget | undefined {
  // Follow the same visible chat as the route writer. Focus itself ends on switch.
  if (
    focusedThread &&
    deskGroupForTab(desk, deskTabKey({ kind: "server", threadRef: focusedThread }))
  )
    return { kind: "server", threadRef: focusedThread };
  if (activeDraftId) return { kind: "editor", draftId: activeDraftId };
  const key = desk.groups[desk.activeGroupId]?.activeTabKey;
  return key ? desk.targets[key] : undefined;
}

/** A separate factory makes storage denial and environment switching testable
 * without providers, authenticated APIs, or the singleton application store. */
export function createDeskStore(resolveStorage: () => StateStorage | null = browserStorage) {
  // Saved layouts deliberately omit previews and standalone editors. Remember
  // just the selected identity in this window while its server is inactive.
  const returnTargets = new Map<EnvironmentId, DeskReturnTarget>();
  let pendingResize: DeskState | null = null;
  let pendingResizeBase: DeskState | null = null;
  let pendingResizeNotifyStructural = false;
  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  let listeningWindow: Window | null = null;

  const persist = (desk: DeskState) => {
    if (desk.environmentId === null) return;
    try {
      const raw = serializeDesk(desk);
      if (
        raw.length <= DESK_LIMITS.persistedBytes &&
        new TextEncoder().encode(raw).byteLength <= DESK_LIMITS.persistedBytes
      )
        resolveStorage()?.setItem(deskStorageKey(desk.environmentId), raw);
    } catch {
      // Full/disabled storage cannot roll back an already-visible tab action.
      // The existing chats, drafts and queued input are stored independently.
    }
  };

  const discardPendingResize = () => {
    if (resizeTimer !== null) clearTimeout(resizeTimer);
    resizeTimer = null;
    pendingResize = null;
    pendingResizeBase = null;
    pendingResizeNotifyStructural = false;
    listeningWindow?.removeEventListener("pagehide", flushPersistence);
    listeningWindow = null;
  };
  const flushPersistence = () => {
    const latest = pendingResize;
    const base = pendingResizeBase ?? latest;
    const notifyStructural = pendingResizeNotifyStructural;
    discardPendingResize();
    if (latest !== null) {
      persist(latest);
      if (notifyStructural && base !== null && latest.environmentId !== null) {
        emitDeskStructuralChange(latest.environmentId, latest, base);
      }
    }
  };
  const scheduleResizePersistence = (
    desk: DeskState,
    previous: DeskState,
    notifyStructural: boolean,
  ) => {
    if (pendingResizeBase === null) {
      pendingResizeBase = previous;
    }
    pendingResize = desk;
    pendingResizeNotifyStructural = pendingResizeNotifyStructural || notifyStructural;
    if (resizeTimer !== null) return;
    // Pointer movement may update the layout at display refresh frequency.
    // Coalesce only those metadata writes, with a fixed maximum delay rather
    // than postponing forever while the user continues dragging the divider.
    resizeTimer = setTimeout(flushPersistence, DESK_RESIZE_PERSIST_INTERVAL_MS);
    if (typeof window !== "undefined") {
      listeningWindow = window;
      listeningWindow.addEventListener("pagehide", flushPersistence);
    }
  };

  const initialize = (
    set: (patch: Partial<DeskStoreState>) => void,
    get: () => DeskStoreState,
  ): DeskStoreState => ({
    focusedThread: null,
    focusThread: (ref) => {
      const { desk, focusedThread } = get();
      if (ref === null) {
        if (focusedThread) set({ focusedThread: null });
        return;
      }
      const key = deskTabKey({ kind: "server", threadRef: ref });
      const group = deskGroupForView(desk, key);
      const target = group?.tabs.includes(key) ? desk.targets[key] : group?.sidebarView;
      if (
        desk.sidebarMode !== "desk" ||
        ref.environmentId !== desk.environmentId ||
        target?.kind !== "server" ||
        !group
      )
        return;
      // Entering from an inactive tab must not dismiss a preview, switch a
      // maximized group, or alter the selection underneath the temporary view.
      set({ focusedThread: target.threadRef });
    },
    desk: createDeskState(),
    draftEditors: {},
    activeDraftId: null,
    openPolicy: "tabs",
    serverDeskRevision: null,
    flushPersistence,
    setOpenPolicy: (openPolicy) => {
      // Changing the policy never rewrites the current layout: tabs that are
      // already open stay exactly as they are.
      if (get().openPolicy !== openPolicy) set({ openPolicy });
    },
    showDraftEditor: (draftId, groupId, activate = true) => {
      const current = get();
      if (current.desk.environmentId === null) return;
      const previous = current.draftEditors[draftId];
      const destination = groupId ?? previous?.groupId ?? current.desk.activeGroupId;
      const admittedGroup = current.desk.groups[destination]
        ? destination
        : current.desk.activeGroupId;
      const next = activate
        ? reduceDesk(reduceDesk(current.desk, { type: "dismissPreview", groupId: admittedGroup }), {
            type: "activateGroup",
            groupId: admittedGroup,
          })
        : current.desk;
      if (
        previous?.groupId === admittedGroup &&
        (!activate || (current.activeDraftId === draftId && !current.focusedThread)) &&
        next === current.desk
      )
        return;
      set({
        ...(next !== current.desk ? { desk: next } : {}),
        draftEditors: {
          ...current.draftEditors,
          [draftId]: { draftId, groupId: admittedGroup },
        },
        ...(activate ? { activeDraftId: draftId, focusedThread: null } : {}),
      });
      if (next !== current.desk) {
        discardPendingResize();
        persist(next);
      }
    },
    promoteDraftEditor: (draftId, threadRef) => {
      const current = get();
      const editor = current.draftEditors[draftId];
      if (!editor || threadRef.environmentId !== current.desk.environmentId) return false;
      const active = current.activeDraftId === draftId;
      const next = reduceDeskWithPolicy(
        current.desk,
        {
          type: "open",
          target: { kind: "server", threadRef },
          groupId: current.desk.groups[editor.groupId]
            ? editor.groupId
            : current.desk.activeGroupId,
          activate: active,
        },
        current.openPolicy,
      );
      // Respect the existing open-tab limit without retiring a still-owned
      // editor. Reconciliation can promote it when a tab slot becomes free.
      if (!deskGroupForTab(next, deskTabKey({ kind: "server", threadRef }))) return false;
      const { [draftId]: _retired, ...draftEditors } = current.draftEditors;
      set({
        desk: next,
        draftEditors,
        activeDraftId: active ? null : current.activeDraftId,
      });
      discardPendingResize();
      persist(next);
      if (next.environmentId !== null) {
        emitDeskStructuralChange(next.environmentId, next, current.desk);
      }
      return true;
    },
    reconcileDraftEditors: (draftIds) => {
      const current = get();
      const available = new Set(draftIds);
      const retained = Object.entries(current.draftEditors).filter(([id]) =>
        available.has(id as DraftId),
      );
      if (retained.length === Object.keys(current.draftEditors).length) return;
      set({
        draftEditors: Object.fromEntries(retained),
        activeDraftId:
          current.activeDraftId && available.has(current.activeDraftId)
            ? current.activeDraftId
            : null,
      });
    },
    bindEnvironment: (environmentId) => {
      if (get().desk.environmentId === environmentId) return;
      // Flush the exact old namespace before selecting another authenticated
      // environment, so a delayed callback cannot publish into its successor.
      flushPersistence();
      if (environmentId === null) {
        returnTargets.clear();
        set({
          desk: createDeskState(),
          draftEditors: {},
          activeDraftId: null,
          serverDeskRevision: null,
        });
        return;
      }
      const target = returnTargets.get(environmentId);
      returnTargets.delete(environmentId);
      const current = get();
      const leaving = deskReturnTarget(current);
      if (current.desk.environmentId !== null && leaving) {
        returnTargets.set(current.desk.environmentId, leaving);
        // A long-lived window can visit and remove many different servers.
        if (returnTargets.size > MAX_SERVER_RETURN_TARGETS) {
          const oldest = returnTargets.keys().next().value;
          if (oldest !== undefined) returnTargets.delete(oldest);
        }
      }
      let raw: string | null = null;
      try {
        const saved = resolveStorage()?.getItem(deskStorageKey(environmentId));
        // Browser navigation preferences use synchronous local storage only.
        // A custom async adapter is not allowed to hydrate an old environment
        // after a newer authenticated binding has already been selected.
        if (typeof saved === "string") raw = saved;
      } catch {
        // Storage denial affects persistence, never whether chats can open.
      }
      const saved = hydrateDesk(raw, environmentId);
      // Restore before route sync sees the underlying tab. A preview open selects
      // an existing tab in place and never pins a missing chat. Normal catalog
      // reconciliation still rejects stale IDs before writing the route.
      const draftId = target?.kind === "editor" ? target.draftId : null;
      set({
        desk:
          target && target.kind !== "editor"
            ? reduceDesk(saved, { type: "open", target, preview: true })
            : saved,
        draftEditors: draftId ? { [draftId]: { draftId, groupId: saved.activeGroupId } } : {},
        activeDraftId: draftId,
        serverDeskRevision: null,
      });
    },
    applyServerDesk: (environmentId, remote) => {
      const current = get();
      if (current.desk.environmentId !== environmentId) return;
      if (current.serverDeskRevision !== null && remote.revision <= current.serverDeskRevision) {
        return;
      }
      const merged = mergeWorkspaceDeskState(current.desk, remote);
      set({ desk: merged, serverDeskRevision: remote.revision });
      discardPendingResize();
      persist(merged);
    },
    acknowledgeServerDeskRevision: (environmentId, revision) => {
      const current = get();
      if (current.desk.environmentId !== environmentId) return;
      if (current.serverDeskRevision !== null && revision <= current.serverDeskRevision) {
        return;
      }
      set({ serverDeskRevision: revision });
    },
    applyRebasedServerDesk: (environmentId, nextDesk, revision) => {
      const current = get();
      if (
        current.desk.environmentId !== environmentId ||
        nextDesk.environmentId !== environmentId
      ) {
        return;
      }
      if (current.serverDeskRevision !== null && revision < current.serverDeskRevision) {
        return;
      }
      set({ desk: nextDesk, serverDeskRevision: revision });
      discardPendingResize();
      persist(nextDesk);
    },
    dispatch: (action) => {
      const { desk: current, activeDraftId, draftEditors, openPolicy } = get();
      const next = reduceDeskWithPolicy(current, action, openPolicy);
      // Background promotions and provider activity do not navigate. Explicit
      // opens (including a deep link to the underlying active tab) leave Focus.
      const navigate =
        (action.type === "open" && action.activate !== false) ||
        action.type === "select" ||
        action.type === "reopen";
      const focused = get().focusedThread;
      // Pinning the very chat being read only changes its tab membership.
      const preserveFocus =
        focused &&
        action.type === "open" &&
        action.subagent === "pin" &&
        deskTabKey(action.target) === deskTabKey({ kind: "server", threadRef: focused });
      const navigation = navigate && focused && !preserveFocus ? { focusedThread: null } : {};
      // Pane focus on the editor's own group and sidebar-mode changes do not
      // dismiss it. Explicit chat selection must work even if its saved tab was
      // already selected underneath the pending editor (a reducer no-op).
      const capturedGroup = activeDraftId ? draftEditors[activeDraftId]?.groupId : null;
      const editorGroup =
        capturedGroup && current.groups[capturedGroup] ? capturedGroup : current.activeGroupId;
      const leavesEditor =
        action.type === "open" ||
        action.type === "select" ||
        action.type === "reopen" ||
        action.type === "closeAll" ||
        (action.type === "clearIdle" && action.dismissActiveDraft) ||
        action.type === "split" ||
        (action.type === "moveRightToNewGroup" && next !== current) ||
        action.type === "move" ||
        (action.type === "activateGroup" && action.groupId !== editorGroup) ||
        (action.type === "focus" &&
          action.groupId !== null &&
          action.groupId !== editorGroup &&
          next.activeGroupId === action.groupId) ||
        (action.type === "closeGroup" && action.groupId === editorGroup);
      if (next === current) {
        if (activeDraftId && leavesEditor) set({ activeDraftId: null, ...navigation });
        else if (navigate && focused && !preserveFocus) set({ focusedThread: null });
        if (action.type !== "resize") flushPersistence();
        return;
      }
      const structuralChanged =
        // A passive conversion of legacy or remotely opened tabs belongs
        // to this device. It must not immediately close another window's chat.
        action.type !== "syncSubagents" &&
        action.type !== "reconcile" &&
        !areWorkspaceDeskStructuresEqual(
          toWorkspaceDeskState(current, 0),
          toWorkspaceDeskState(next, 0),
        );
      set({
        desk: next,
        ...navigation,
        ...(activeDraftId && leavesEditor ? { activeDraftId: null } : {}),
      });
      if (action.type === "resize") {
        scheduleResizePersistence(next, current, structuralChanged);
      } else {
        // A tab operation includes the latest resize and must be immediately
        // durable. Cancel the stale pending snapshot instead of writing both.
        const hadPendingStructuralResize = pendingResizeNotifyStructural;
        const resizeBase = pendingResizeBase;
        discardPendingResize();
        persist(next);
        if ((structuralChanged || hadPendingStructuralResize) && next.environmentId !== null) {
          emitDeskStructuralChange(
            next.environmentId,
            next,
            hadPendingStructuralResize && resizeBase ? resizeBase : current,
          );
        }
      }
    },
  });

  return create<DeskStoreState>((publish, get) => {
    // Publish the loss of a focused tab atomically with its removal. This covers
    // catalog reconciliation, layout replacement, and environment changes, so
    // reopening a tab with the same key cannot revive an earlier Focus session.
    const set = (patch: Partial<DeskStoreState>) => {
      const focused = get().focusedThread;
      const desk = patch.desk;
      if (
        focused &&
        desk &&
        (desk.environmentId !== focused.environmentId ||
          desk.sidebarMode !== "desk" ||
          !deskGroupForView(desk, deskTabKey({ kind: "server", threadRef: focused })))
      ) {
        publish({ ...patch, focusedThread: null });
      } else publish(patch);
    };
    return initialize(set, get);
  });
}

export const useDeskStore = createDeskStore();
