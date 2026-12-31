import { EnvironmentId, ThreadId } from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDeskState, deskTabKey, serializeDesk, toWorkspaceDeskState } from "./deskModel";
import {
  createDeskStore,
  DESK_RESIZE_PERSIST_INTERVAL_MS,
  deskStorageKey,
  subscribeDeskStructuralChanges,
} from "./deskStore";
import { createMemoryStorage, type StateStorage } from "./lib/storage";
import type { ThreadRouteTarget } from "./threadRoutes";
import { DraftId } from "./composerDraftStore";

const environmentId = EnvironmentId.make("desk-test");
const otherEnvironment = EnvironmentId.make("desk-other");
const denied = () => {
  throw new Error("denied");
};
const target = (environment = environmentId): ThreadRouteTarget => ({
  kind: "server",
  threadRef: { environmentId: environment, threadId: ThreadId.make("same-id") },
});

function resizableStore() {
  const storage = createMemoryStorage();
  const writes = vi.spyOn(storage, "setItem");
  const store = createDeskStore(() => storage);
  store.getState().bindEnvironment(environmentId);
  store.getState().dispatch({ type: "open", target: target() });
  const second: ThreadRouteTarget = {
    kind: "server",
    threadRef: { environmentId, threadId: ThreadId.make("second") },
  };
  store.getState().dispatch({ type: "open", target: second });
  store
    .getState()
    .dispatch({ type: "split", tabKey: deskTabKey(second), targetGroupId: "g1", edge: "right" });
  const layout = store.getState().desk.layout;
  if (layout.kind !== "split") throw new Error("Expected split layout");
  writes.mockClear();
  return { storage, writes, store, splitId: layout.id };
}

describe("Desk store", () => {
  it("keeps passive migration local and preserves Focus through explicit pinning", () => {
    const storage = createMemoryStorage();
    const store = createDeskStore(() => storage);
    const { bindEnvironment, dispatch, focusThread } = store.getState();
    bindEnvironment(environmentId);
    dispatch({ type: "sidebarMode", mode: "desk" });
    const child = target();
    if (child.kind !== "server") throw new Error("Expected a catalog chat");
    const key = deskTabKey(child);
    dispatch({ type: "open", target: child });
    const notify = vi.fn();
    const unsubscribe = subscribeDeskStructuralChanges(notify);
    try {
      dispatch({ type: "syncSubagents", keys: new Set([key]) });
      expect(notify).not.toHaveBeenCalled();
      focusThread(child.threadRef);
      expect(store.getState().focusedThread).toEqual(child.threadRef);
      dispatch({ type: "keepOpen", tabKey: key });
      expect(store.getState().desk.groups.g1?.tabs).toEqual([]);
      dispatch({ type: "open", target: child, subagent: "pin" });
      expect(notify).toHaveBeenCalledTimes(1);
      expect(store.getState().focusedThread).toEqual(child.threadRef);
      expect(store.getState().desk.pinnedSubagentKeys).toEqual([key]);
      dispatch({ type: "unpinSubagent", key });
      expect(store.getState().desk.groups.g1?.sidebarView).toEqual(child);
      expect(store.getState().focusedThread).toEqual(child.threadRef);
      dispatch({ type: "reconcile", targets: [] });
      expect(store.getState().focusedThread).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it("keeps Focus out of saved layout and retires it on navigation, removal or environment replacement", () => {
    const { store, writes } = resizableStore();
    const { dispatch, focusThread, bindEnvironment } = store.getState();
    const ref = { environmentId, threadId: ThreadId.make("same-id") };
    dispatch({ type: "sidebarMode", mode: "desk" });
    const before = store.getState().desk;
    writes.mockClear();
    focusThread({ ...ref, environmentId: otherEnvironment });
    expect(store.getState().focusedThread).toBeNull();
    focusThread(ref);
    expect(store.getState().focusedThread).toEqual(ref);
    expect(store.getState().desk).toBe(before);
    expect(writes).not.toHaveBeenCalled();
    dispatch({ type: "select", tabKey: before.groups.g2!.activeTabKey! });
    expect(store.getState().focusedThread).toBeNull();
    focusThread(ref);
    dispatch({ type: "close", tabKey: deskTabKey(target()) });
    expect(store.getState().focusedThread).toBeNull();
    dispatch({ type: "open", target: target() });
    focusThread(ref);
    bindEnvironment(otherEnvironment);
    expect(store.getState().focusedThread).toBeNull();
  });

  it("returns to the visible chat from another pane without re-entering Focus", () => {
    const { store, storage } = resizableStore();
    const { dispatch, focusThread, bindEnvironment } = store.getState();
    dispatch({ type: "sidebarMode", mode: "desk" });
    const saved = serializeDesk(store.getState().desk);
    focusThread({ environmentId, threadId: ThreadId.make("same-id") });
    expect(store.getState().desk.activeGroupId).toBe("g2");
    bindEnvironment(otherEnvironment);
    bindEnvironment(environmentId);
    expect(store.getState().focusedThread).toBeNull();
    expect(store.getState().desk.activeGroupId).toBe("g1");
    expect(storage.getItem(deskStorageKey(environmentId))).toBe(saved);
  });

  it("persists local sidebar folds per environment without changing tabs, focus, editors or the synced layout", () => {
    const { store, storage } = resizableStore();
    const { dispatch, showDraftEditor } = store.getState();
    const draftId = DraftId.make("folded-editor");
    showDraftEditor(draftId);
    const before = store.getState().desk;
    const sibling = before.activeGroupId;
    expect(sibling).not.toBe("g1");
    const structuralChange = vi.fn();
    const unsubscribe = subscribeDeskStructuralChanges(structuralChange);
    try {
      dispatch({ type: "toggleSidebarGroup", groupId: "g1" });
      const folded = store.getState().desk;
      expect(folded.groups.g1?.sidebarCollapsed).toBe(true);
      expect(folded.groups[sibling]).toBe(before.groups[sibling]);
      expect(folded.groups.g1?.tabs).toBe(before.groups.g1?.tabs);
      expect(folded.activeGroupId).toBe(sibling);
      expect(store.getState().activeDraftId).toBe(draftId);
      expect(toWorkspaceDeskState(folded, 1)).toEqual(toWorkspaceDeskState(before, 1));
      dispatch({ type: "toggleSidebarGroup", groupId: "unknown" });
      expect(store.getState().desk).toBe(folded);
      expect(structuralChange).not.toHaveBeenCalled();

      const fresh = createDeskStore(() => storage);
      fresh.getState().bindEnvironment(otherEnvironment);
      expect(fresh.getState().desk.groups.g1?.sidebarCollapsed).toBeUndefined();
      fresh.getState().bindEnvironment(environmentId);
      expect(fresh.getState().desk).toEqual(folded);

      // The server owns the name, but its revision cannot reopen this device's list.
      const remote = toWorkspaceDeskState(before, 2);
      fresh.getState().applyServerDesk(environmentId, {
        ...remote,
        groups: { ...remote.groups, g1: { ...remote.groups.g1!, name: "Remote rename" } },
      });
      expect(fresh.getState().desk.groups.g1).toMatchObject({
        name: "Remote rename",
        sidebarCollapsed: true,
      });
      fresh.getState().dispatch({ type: "toggleSidebarGroup", groupId: "g1" });
      fresh.getState().bindEnvironment(null);
      fresh.getState().bindEnvironment(environmentId);
      expect(fresh.getState().desk.groups.g1?.sidebarCollapsed).toBeUndefined();
      expect(structuralChange).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it("opens old and malformed disclosure preferences expanded and starts new splits expanded", () => {
    const { store, storage } = resizableStore();
    const original = store.getState().desk;
    const group = original.groups.g1!;
    // Unknown optional presentation data must not drop an otherwise valid layout.
    storage.setItem(
      deskStorageKey(environmentId),
      JSON.stringify({
        version: 1,
        desk: {
          ...original,
          groups: { ...original.groups, g1: { ...group, sidebarCollapsed: "true" } },
        },
      }),
    );
    const fresh = createDeskStore(() => storage);
    fresh.getState().bindEnvironment(environmentId);
    expect(fresh.getState().desk).toEqual(original);
    const { dispatch } = fresh.getState();
    dispatch({ type: "toggleSidebarGroup", groupId: "g1" });
    const next = {
      kind: "server",
      threadRef: { environmentId, threadId: ThreadId.make("new-tab") },
    } as const;
    dispatch({ type: "open", groupId: "g1", target: next });
    dispatch({ type: "split", targetGroupId: "g1", tabKey: deskTabKey(next), edge: "bottom" });
    const split = fresh.getState().desk;
    expect(split.groups.g1?.sidebarCollapsed).toBe(true);
    expect(split.activeGroupId).not.toBe(original.activeGroupId);
    expect(split.groups[split.activeGroupId]?.sidebarCollapsed).toBeUndefined();
  });

  it("keeps nothing open in single view, including a promoted first-send editor", () => {
    const storage = createMemoryStorage();
    const store = createDeskStore(() => storage);
    store.getState().bindEnvironment(environmentId);
    store.getState().dispatch({ type: "open", target: target() });
    store.getState().setOpenPolicy("single");
    const kept = store.getState().desk;
    // Changing the policy never rewrites tabs that are already open.
    expect(kept.groups.g1?.tabs).toEqual([deskTabKey(target())]);
    store.getState().dispatch({ type: "closeAll" });
    const draftId = DraftId.make("single-view-editor");
    store.getState().showDraftEditor(draftId);
    const threadRef = { environmentId, threadId: ThreadId.make("single-view-promoted") };
    expect(store.getState().promoteDraftEditor(draftId, threadRef)).toBe(true);
    const promoted = deskTabKey({ kind: "server", threadRef });
    expect(store.getState().desk.groups.g1?.previewTabKey).toBe(promoted);
    store.getState().dispatch({ type: "keepOpen", tabKey: promoted });
    expect(store.getState().desk.groups.g1?.previewTabKey).toBe(promoted);
    const reopened = createDeskStore(() => storage);
    reopened.getState().bindEnvironment(environmentId);
    expect(reopened.getState().desk.groups.g1?.tabs).toEqual([]);
  });

  it("persists kept tabs but drops temporary previews across restart", () => {
    const storage = createMemoryStorage();
    const store = createDeskStore(() => storage);
    store.getState().bindEnvironment(environmentId);
    store.getState().dispatch({ type: "open", target: target(), preview: true });
    const reopened = createDeskStore(() => storage);
    reopened.getState().bindEnvironment(environmentId);
    expect(reopened.getState().desk.groups.g1?.tabs).toEqual([]);
    store.getState().dispatch({ type: "keepOpen", tabKey: deskTabKey(target()) });
    reopened.getState().bindEnvironment(null);
    reopened.getState().bindEnvironment(environmentId);
    expect(reopened.getState().desk.groups.g1?.tabs).toEqual([deskTabKey(target())]);
    store.getState().bindEnvironment(otherEnvironment);
    expect(store.getState().desk.groups.g1?.tabs).toEqual([]);
    store.getState().bindEnvironment(environmentId);
    expect(store.getState().desk.groups.g1?.previewTabKey).toBeUndefined();
    expect(store.getState().desk.groups.g1?.tabs).toEqual([deskTabKey(target())]);
  });

  it("returns to each server's last preview without keeping it or reviving a closed chat", () => {
    const storage = createMemoryStorage();
    const store = createDeskStore(() => storage);
    const { bindEnvironment, dispatch, setOpenPolicy } = store.getState();
    const kept: ThreadRouteTarget = {
      kind: "server",
      threadRef: { environmentId, threadId: ThreadId.make("kept") },
    };
    bindEnvironment(environmentId);
    dispatch({ type: "open", target: kept });
    const saved = serializeDesk(store.getState().desk);
    const synced = toWorkspaceDeskState(store.getState().desk, 1);
    dispatch({ type: "open", target: target(), preview: true });
    bindEnvironment(otherEnvironment);
    expect(store.getState().desk.targets).toEqual({});
    setOpenPolicy("single");
    dispatch({ type: "open", target: target(otherEnvironment) });

    bindEnvironment(environmentId);
    setOpenPolicy("tabs");
    store.getState().applyServerDesk(environmentId, synced);
    expect(store.getState().desk.groups.g1).toMatchObject({
      tabs: [deskTabKey(kept), deskTabKey(target())],
      activeTabKey: deskTabKey(target()),
      previewTabKey: deskTabKey(target()),
    });
    expect(serializeDesk(store.getState().desk)).toBe(saved);
    expect(toWorkspaceDeskState(store.getState().desk, 1)).toEqual(synced);
    expect(storage.getItem(deskStorageKey(environmentId))).toBe(saved);
    dispatch({ type: "close", tabKey: deskTabKey(target()) });
    expect(store.getState().desk.closed).toEqual([]);

    bindEnvironment(otherEnvironment);
    const remoteKey = deskTabKey(target(otherEnvironment));
    expect(store.getState().desk.groups.g1).toMatchObject({
      tabs: [remoteKey],
      activeTabKey: remoteKey,
      previewTabKey: remoteKey,
    });
    bindEnvironment(environmentId);
    expect(store.getState().desk.groups.g1?.tabs).toEqual([deskTabKey(kept)]);
    bindEnvironment(null);
    bindEnvironment(otherEnvironment);
    expect(store.getState().desk.groups.g1?.tabs).toEqual([]);
  });

  it("dismisses a preview for a pending editor without consuming editor ownership", () => {
    const { store, storage } = resizableStore();
    const groupId = store.getState().desk.activeGroupId;
    const preview: ThreadRouteTarget = {
      kind: "server",
      threadRef: { environmentId, threadId: ThreadId.make("preview") },
    };
    store.getState().dispatch({ type: "open", target: preview, preview: true });
    const previous = store
      .getState()
      .desk.groups[groupId]!.tabs.find((key) => key !== deskTabKey(preview))!;
    store.getState().dispatch({ type: "close", tabKey: previous });
    const draftId = DraftId.make("pending-preview-editor");
    store.getState().showDraftEditor(draftId, groupId);
    expect(store.getState().desk.groups[groupId]?.tabs).toEqual([]);
    expect(store.getState().activeDraftId).toBe(draftId);
    expect(store.getState().draftEditors[draftId]?.groupId).toBe(groupId);
    const restored = createDeskStore(() => storage);
    restored.getState().bindEnvironment(environmentId);
    expect(Object.keys(restored.getState().desk.groups)).toEqual(["g1"]);
    expect(
      store.getState().promoteDraftEditor(draftId, {
        environmentId,
        threadId: ThreadId.make("sent-preview-editor"),
      }),
    ).toBe(true);
    expect(store.getState().desk.groups[groupId]?.previewTabKey).toBeUndefined();
    expect(store.getState().activeDraftId).toBeNull();
  });

  it("opens a pending editor without changing the sidebar, saved tabs or persisted layout", () => {
    const storage = createMemoryStorage();
    const writes = vi.spyOn(storage, "setItem");
    const store = createDeskStore(() => storage);
    store.getState().bindEnvironment(environmentId);
    store.getState().dispatch({ type: "open", target: target() });
    const saved = store.getState().desk;
    const draftId = DraftId.make("pending-editor");
    writes.mockClear();
    store.getState().showDraftEditor(draftId);
    expect(store.getState().desk).toBe(saved);
    expect(store.getState().desk.sidebarMode).toBe("projects");
    expect(store.getState().activeDraftId).toBe(draftId);
    expect(store.getState().draftEditors[draftId]).toEqual({ draftId, groupId: "g1" });
    expect(writes).not.toHaveBeenCalled();
    store.getState().dispatch({ type: "activateGroup", groupId: "g1" });
    expect(store.getState().activeDraftId).toBe(draftId);
    // The saved tab is still selected underneath the editor. Selecting it
    // explicitly dismisses the editor even when the tab reducer is a no-op.
    store.getState().dispatch({ type: "select", tabKey: deskTabKey(target()) });
    expect(store.getState().activeDraftId).toBeNull();
    expect(store.getState().draftEditors[draftId]).toBeDefined();
  });

  it("persists a right-hand group once and only leaves a pending editor on success", () => {
    const storage = createMemoryStorage();
    const store = createDeskStore(() => storage);
    const { bindEnvironment, dispatch, showDraftEditor } = store.getState();
    bindEnvironment(environmentId);
    for (const id of ["first", "second", "last"]) {
      dispatch({ type: "open", target: { kind: "draft", draftId: DraftId.make(id) } });
    }
    const [first, second, last] = store.getState().desk.groups.g1!.tabs;
    const editor = DraftId.make("pending");
    showDraftEditor(editor);
    const writes = vi.spyOn(storage, "setItem");
    dispatch({ type: "moveRightToNewGroup", tabKey: last! });
    expect(store.getState().activeDraftId).toBe(editor);
    expect(writes).not.toHaveBeenCalled();

    dispatch({ type: "moveRightToNewGroup", tabKey: first! });
    expect(store.getState().activeDraftId).toBeNull();
    expect(store.getState().draftEditors[editor]?.groupId).toBe("g1");
    expect(writes).toHaveBeenCalledTimes(1);
    const restored = createDeskStore(() => storage);
    restored.getState().bindEnvironment(environmentId);
    expect(restored.getState().desk.groups.g2?.tabs).toEqual([second, last]);
  });

  it("creates one saved tab only at promotion and retains the selected sidebar mode", () => {
    const storage = createMemoryStorage();
    const store = createDeskStore(() => storage);
    store.getState().bindEnvironment(environmentId);
    const draftId = DraftId.make("pending-first-send");
    const threadRef = { environmentId, threadId: ThreadId.make("sent-chat") };
    store.getState().showDraftEditor(draftId);
    expect(store.getState().desk.groups.g1?.tabs).toEqual([]);
    expect(store.getState().promoteDraftEditor(draftId, threadRef)).toBe(true);
    const key = deskTabKey({ kind: "server", threadRef });
    expect(store.getState().desk.groups.g1?.tabs).toEqual([key]);
    expect(store.getState().desk.groups.g1?.activeTabKey).toBe(key);
    expect(store.getState().desk.sidebarMode).toBe("projects");
    expect(store.getState().draftEditors).toEqual({});
    expect(store.getState().activeDraftId).toBeNull();
    expect(store.getState().promoteDraftEditor(draftId, threadRef)).toBe(false);
    expect(store.getState().desk.groups.g1?.tabs).toEqual([key]);
    const restored = createDeskStore(() => storage);
    restored.getState().bindEnvironment(environmentId);
    expect(restored.getState().desk).toEqual(store.getState().desk);
    expect(restored.getState().draftEditors).toEqual({});
  });

  it("promotes a background editor into its captured group without stealing newer input", () => {
    const { store } = resizableStore();
    const firstGroup = store.getState().desk.activeGroupId;
    const before = store.getState().desk.groups[firstGroup]?.activeTabKey;
    const firstId = DraftId.make("sending-editor");
    const newerId = DraftId.make("newer-editor");
    store.getState().showDraftEditor(firstId, firstGroup);
    store.getState().dispatch({ type: "activateGroup", groupId: "g1" });
    store.getState().showDraftEditor(newerId, "g1");
    const threadRef = { environmentId, threadId: ThreadId.make("background-sent-chat") };
    expect(store.getState().promoteDraftEditor(firstId, threadRef)).toBe(true);
    expect(store.getState().desk.groups[firstGroup]?.tabs).toContain(
      deskTabKey({ kind: "server", threadRef }),
    );
    expect(store.getState().desk.groups[firstGroup]?.activeTabKey).toBe(before);
    expect(store.getState().desk.activeGroupId).toBe("g1");
    expect(store.getState().activeDraftId).toBe(newerId);
    expect(store.getState().draftEditors[newerId]).toBeDefined();
    store.getState().bindEnvironment(otherEnvironment);
    expect(store.getState().draftEditors).toEqual({});
    expect(store.getState().activeDraftId).toBeNull();
    expect(store.getState().promoteDraftEditor(newerId, threadRef)).toBe(false);
  });

  it("keeps the newly focused saved chat selected when another group's first send completes", () => {
    const { store, storage } = resizableStore();
    const editorGroup = store.getState().desk.activeGroupId;
    const draftId = DraftId.make("sending-editor");
    store.getState().showDraftEditor(draftId, editorGroup);
    const editor = store.getState().draftEditors[draftId];
    const editorSelectedTab = store.getState().desk.groups[editorGroup]?.activeTabKey;
    const savedSelectedTab = store.getState().desk.groups.g1?.activeTabKey;
    store.getState().dispatch({ type: "focus", groupId: "g1" });
    expect(store.getState().activeDraftId).toBeNull();
    expect(store.getState().draftEditors[draftId]).toBe(editor);
    const threadRef = { environmentId, threadId: ThreadId.make("background-sent-chat") };
    expect(store.getState().promoteDraftEditor(draftId, threadRef)).toBe(true);
    expect(store.getState().desk.groups[editorGroup]?.tabs).toContain(
      deskTabKey({ kind: "server", threadRef }),
    );
    expect(store.getState().desk.groups[editorGroup]?.activeTabKey).toBe(editorSelectedTab);
    expect(store.getState().desk.groups.g1?.activeTabKey).toBe(savedSelectedTab);
    expect(store.getState().desk.activeGroupId).toBe("g1");
    expect(store.getState().desk.focusedGroupId).toBe("g1");
    expect(store.getState().activeDraftId).toBeNull();
    expect(store.getState().draftEditors[draftId]).toBeUndefined();
    const restored = createDeskStore(() => storage);
    restored.getState().bindEnvironment(environmentId);
    expect(restored.getState().desk).toEqual(store.getState().desk);
  });

  it("retains the active editor when focusing its own group, restoring groups or rejecting an unknown group", () => {
    const { store } = resizableStore();
    const editorGroup = store.getState().desk.activeGroupId;
    const draftId = DraftId.make("sending-editor");
    store.getState().showDraftEditor(draftId, editorGroup);
    for (const groupId of [editorGroup, editorGroup, null, "missing-group"]) {
      store.getState().dispatch({ type: "focus", groupId });
      expect(store.getState().activeDraftId).toBe(draftId);
      expect(store.getState().draftEditors[draftId]?.groupId).toBe(editorGroup);
    }
    const threadRef = { environmentId, threadId: ThreadId.make("active-sent-chat") };
    expect(store.getState().promoteDraftEditor(draftId, threadRef)).toBe(true);
    expect(store.getState().desk.groups[editorGroup]?.activeTabKey).toBe(
      deskTabKey({ kind: "server", threadRef }),
    );
    expect(store.getState().desk.activeGroupId).toBe(editorGroup);
  });

  it("binds only after authenticated environment selection and persists layout independently", () => {
    const storage = createMemoryStorage();
    const store = createDeskStore(() => storage);
    store.getState().dispatch({ type: "open", target: target() });
    expect(store.getState().desk.targets).toEqual({});
    store.getState().bindEnvironment(environmentId);
    store.getState().dispatch({ type: "open", target: target() });
    store.getState().dispatch({ type: "sidebarMode", mode: "desk" });
    const second = createDeskStore(() => storage);
    second.getState().bindEnvironment(environmentId);
    expect(second.getState().desk).toEqual(store.getState().desk);
    expect(second.getState().desk.groups.g1!.tabs).toEqual([deskTabKey(target())]);
  });

  it("does not leak same-id threads across environment bindings", () => {
    const storage = createMemoryStorage();
    const store = createDeskStore(() => storage);
    store.getState().bindEnvironment(environmentId);
    store.getState().dispatch({ type: "open", target: target() });
    store.getState().bindEnvironment(otherEnvironment);
    expect(store.getState().desk.targets).toEqual({});
    store.getState().dispatch({ type: "open", target: target(otherEnvironment) });
    expect(store.getState().desk.groups.g1!.tabs).toEqual([deskTabKey(target(otherEnvironment))]);
    store.getState().bindEnvironment(environmentId);
    expect(store.getState().desk.groups.g1!.tabs).toEqual([deskTabKey(target())]);
    store.getState().bindEnvironment(null);
    expect(store.getState().desk).toEqual(createDeskState());
  });

  it("storage denial and quota errors never stop in-memory tab operations", () => {
    const storage: StateStorage = { getItem: denied, setItem: denied, removeItem: denied };
    const store = createDeskStore(() => storage);
    expect(() => store.getState().bindEnvironment(environmentId)).not.toThrow();
    expect(() => store.getState().dispatch({ type: "open", target: target() })).not.toThrow();
    expect(store.getState().desk.groups.g1!.tabs).toEqual([deskTabKey(target())]);
    store.getState().bindEnvironment(otherEnvironment);
    store.getState().bindEnvironment(environmentId);
    expect(store.getState().desk.groups.g1?.activeTabKey).toBe(deskTabKey(target()));
  });

  it("does not rewrite storage for no-op actions or repeat bindings", () => {
    const storage = { ...createMemoryStorage(), setItem: vi.fn() };
    const store = createDeskStore(() => storage);
    store.getState().bindEnvironment(environmentId);
    store.getState().dispatch({ type: "close", tabKey: "missing" });
    const before = store.getState().desk;
    store.getState().bindEnvironment(environmentId);
    expect(store.getState().desk).toBe(before);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("leaves invalid persisted data untouched until a real navigation change", () => {
    const storage = createMemoryStorage();
    storage.setItem(deskStorageKey(environmentId), "invalid");
    const store = createDeskStore(() => storage);
    store.getState().bindEnvironment(environmentId);
    expect(store.getState().desk).toEqual(createDeskState(environmentId));
    expect(storage.getItem(deskStorageKey(environmentId))).toBe("invalid");
    store.getState().dispatch({ type: "sidebarMode", mode: "desk" });
    expect(storage.getItem(deskStorageKey(environmentId))).toBe(
      serializeDesk(store.getState().desk),
    );
  });
  it("ignores equal or stale server revisions without dropping a newly kept tab, and supports acknowledgment and rebased updates", () => {
    const storage = createMemoryStorage();
    const store = createDeskStore(() => storage);
    store.getState().bindEnvironment(environmentId);

    const firstTarget = target();
    const secondTarget: ThreadRouteTarget = {
      kind: "server",
      threadRef: { environmentId, threadId: ThreadId.make("second") },
    };
    store.getState().dispatch({ type: "open", target: firstTarget });
    const rev1 = toWorkspaceDeskState(store.getState().desk, 1);

    // Equal revision after serverDeskRevision === 1 must not clobber a newly kept tab.
    store.getState().applyServerDesk(environmentId, rev1);
    expect(store.getState().serverDeskRevision).toBe(1);

    store.getState().dispatch({ type: "open", target: secondTarget, preview: true });
    store.getState().dispatch({ type: "keepOpen", tabKey: deskTabKey(secondTarget) });
    const deskAfterKeepOpen = store.getState().desk;

    // Duplicate same-revision event must be ignored completely.
    store.getState().applyServerDesk(environmentId, rev1);
    expect(store.getState().desk).toBe(deskAfterKeepOpen);
    expect(store.getState().desk.groups.g1?.tabs).toEqual([
      deskTabKey(firstTarget),
      deskTabKey(secondTarget),
    ]);

    // Older revision is also ignored.
    store.getState().applyServerDesk(environmentId, { ...rev1, revision: 0 });
    expect(store.getState().desk).toBe(deskAfterKeepOpen);

    // acknowledgeServerDeskRevision advances revision without disturbing desk identity or local preview.
    const thirdTarget: ThreadRouteTarget = {
      kind: "server",
      threadRef: { environmentId, threadId: ThreadId.make("third") },
    };
    store.getState().dispatch({ type: "open", target: thirdTarget, preview: true });
    const withPreview = store.getState().desk;
    store.getState().acknowledgeServerDeskRevision(environmentId, 2);
    expect(store.getState().serverDeskRevision).toBe(2);
    expect(store.getState().desk).toBe(withPreview);
    expect(store.getState().desk.groups.g1?.previewTabKey).toBe(deskTabKey(thirdTarget));
    // Stale ack is ignored.
    store.getState().acknowledgeServerDeskRevision(environmentId, 2);
    expect(store.getState().serverDeskRevision).toBe(2);

    // Strictly newer revision applies via applyServerDesk.
    const rev3Remote = {
      ...rev1,
      revision: 3,
      groups: {
        ...rev1.groups,
        g1: {
          ...rev1.groups.g1!,
          threadIds: [ThreadId.make("same-id"), ThreadId.make("remote-added")],
        },
      },
    };
    store.getState().applyServerDesk(environmentId, rev3Remote);
    expect(store.getState().serverDeskRevision).toBe(3);

    // applyRebasedServerDesk updates desk, revision, and localStorage cleanly.
    const customRebased = {
      ...deskAfterKeepOpen,
      groups: {
        ...deskAfterKeepOpen.groups,
        g1: { ...deskAfterKeepOpen.groups.g1!, name: "Rebased Main" },
      },
    };
    store.getState().applyRebasedServerDesk(environmentId, customRebased, 4);
    expect(store.getState().serverDeskRevision).toBe(4);
    expect(store.getState().desk).toBe(customRebased);
    expect(storage.getItem(deskStorageKey(environmentId))).toBe(serializeDesk(customRebased));
  });

  it("emits (environmentId, next, previous) on structural open, keepOpen, draft promotion, and resize flush", () => {
    const events: Array<{ env: EnvironmentId; prevTabs: number; nextTabs: number }> = [];
    const unsubscribe = subscribeDeskStructuralChanges((env, next, previous) => {
      events.push({
        env,
        prevTabs: next ? (previous.groups.g1?.tabs.length ?? 0) : -1,
        nextTabs: next.groups.g1?.tabs.length ?? 0,
      });
    });
    try {
      const storage = createMemoryStorage();
      const store = createDeskStore(() => storage);
      store.getState().bindEnvironment(environmentId);

      const t1 = target();
      const t2: ThreadRouteTarget = {
        kind: "server",
        threadRef: { environmentId, threadId: ThreadId.make("preview-then-kept") },
      };
      store.getState().dispatch({ type: "open", target: t1 });
      // Preview open is non-structural.
      store.getState().dispatch({ type: "open", target: t2, preview: true });
      // keepOpen emits with previous still holding only [t1] (preview excluded from previous snapshot, or present locally as preview).
      store.getState().dispatch({ type: "keepOpen", tabKey: deskTabKey(t2) });

      const draftId = DraftId.make("structural-draft");
      store.getState().showDraftEditor(draftId);
      expect(
        store.getState().promoteDraftEditor(draftId, {
          environmentId,
          threadId: ThreadId.make("promoted-structural"),
        }),
      ).toBe(true);

      expect(events).toHaveLength(3);
      expect(events[0]).toEqual({ env: environmentId, prevTabs: 0, nextTabs: 1 });
      expect(events[1]).toEqual({ env: environmentId, prevTabs: 2, nextTabs: 2 });
      expect(events[2]).toEqual({ env: environmentId, prevTabs: 2, nextTabs: 3 });

      store
        .getState()
        .dispatch({ type: "split", tabKey: deskTabKey(t2), targetGroupId: "g1", edge: "right" });
      const layout = store.getState().desk.layout;
      if (layout.kind !== "split") throw new Error("Expected split layout");
      events.length = 0;
      store.getState().dispatch({ type: "resize", splitId: layout.id, ratio: 0.35 });
      store.getState().flushPersistence();
      expect(events).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  });
});

describe("Desk resize persistence coalescing", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("updates layout immediately but bounds storage writes while continuously dragging", () => {
    const { store, writes, splitId } = resizableStore();
    store.getState().dispatch({ type: "resize", splitId, ratio: 0.3 });
    expect(store.getState().desk.layout).toMatchObject({ ratio: 0.3 });
    vi.advanceTimersByTime(DESK_RESIZE_PERSIST_INTERVAL_MS / 2);
    store.getState().dispatch({ type: "resize", splitId, ratio: 0.6 });
    expect(writes).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DESK_RESIZE_PERSIST_INTERVAL_MS / 2);
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      deskStorageKey(environmentId),
      serializeDesk(store.getState().desk),
    );
    store.getState().dispatch({ type: "resize", splitId, ratio: 0.7 });
    vi.advanceTimersByTime(DESK_RESIZE_PERSIST_INTERVAL_MS);
    expect(writes).toHaveBeenCalledTimes(2);
  });

  it("the next tab action writes the latest layout once and cancels the older snapshot", () => {
    const { store, writes, splitId } = resizableStore();
    store.getState().dispatch({ type: "resize", splitId, ratio: 0.65 });
    store.getState().dispatch({ type: "sidebarMode", mode: "desk" });
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      deskStorageKey(environmentId),
      serializeDesk(store.getState().desk),
    );
    vi.advanceTimersByTime(DESK_RESIZE_PERSIST_INTERVAL_MS);
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it("a no-op tab action flushes pending resize without waiting for another render", () => {
    const { store, writes, splitId } = resizableStore();
    store.getState().dispatch({ type: "resize", splitId, ratio: 0.65 });
    store.getState().dispatch({ type: "close", tabKey: "missing" });
    expect(writes).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(DESK_RESIZE_PERSIST_INTERVAL_MS);
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it("flushes the old authenticated namespace before rebinding or clearing it", () => {
    const { store, writes, splitId } = resizableStore();
    store.getState().dispatch({ type: "resize", splitId, ratio: 0.65 });
    const saved = serializeDesk(store.getState().desk);
    store.getState().bindEnvironment(otherEnvironment);
    expect(writes).toHaveBeenCalledExactlyOnceWith(deskStorageKey(environmentId), saved);
    vi.advanceTimersByTime(DESK_RESIZE_PERSIST_INTERVAL_MS);
    expect(writes).toHaveBeenCalledTimes(1);
    store.getState().bindEnvironment(environmentId);
    expect(serializeDesk(store.getState().desk)).toBe(saved);
    store.getState().dispatch({ type: "resize", splitId, ratio: 0.4 });
    store.getState().bindEnvironment(null);
    expect(writes).toHaveBeenCalledTimes(2);
  });

  it("flushes once on pagehide and removes its temporary listener", () => {
    const fakeWindow = new EventTarget();
    const remove = vi.spyOn(fakeWindow, "removeEventListener");
    vi.stubGlobal("window", fakeWindow);
    const { store, writes, splitId } = resizableStore();
    store.getState().dispatch({ type: "resize", splitId, ratio: 0.65 });
    fakeWindow.dispatchEvent(new Event("pagehide"));
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      deskStorageKey(environmentId),
      serializeDesk(store.getState().desk),
    );
    expect(remove).toHaveBeenCalledWith("pagehide", expect.any(Function));
    fakeWindow.dispatchEvent(new Event("pagehide"));
    vi.advanceTimersByTime(DESK_RESIZE_PERSIST_INTERVAL_MS);
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it("supports explicit release flush without changing state or writing twice", () => {
    const { store, writes, splitId } = resizableStore();
    store.getState().dispatch({ type: "resize", splitId, ratio: 0.65 });
    const before = store.getState().desk;
    store.getState().flushPersistence();
    store.getState().flushPersistence();
    expect(store.getState().desk).toBe(before);
    expect(writes).toHaveBeenCalledTimes(1);
  });
});
