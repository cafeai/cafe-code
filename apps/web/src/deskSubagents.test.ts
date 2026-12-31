import { EnvironmentId, ThreadId } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";

import {
  createDeskState,
  DESK_LIMITS,
  deskGroupForTab,
  deskGroupForView,
  deskGroupIds,
  deskTabKey,
  deskVisibleTarget,
  hydrateDesk,
  reduceDesk,
  serializeDesk,
  type DeskState,
} from "./deskModel";

const environmentId = EnvironmentId.make("local");
const chat = (id: string, environment = environmentId) => ({
  kind: "server" as const,
  threadRef: { environmentId: environment, threadId: ThreadId.make(id) },
});
const key = (id: string) => deskTabKey(chat(id));
const visible = (desk: DeskState) => deskVisibleTarget(desk, desk.groups[desk.activeGroupId]);

/** Ordinary opens also model a saved Desk from before subagent membership
 * was known. No permissions or chat content are required to rebuild it. */
function withTabs(...ids: string[]): DeskState {
  return ids.reduce(
    (desk, id) => reduceDesk(desk, { type: "open", target: chat(id) }),
    createDeskState(environmentId),
  );
}

describe("Desk sidebar-only subagents", () => {
  it("preserves an ordinary preview underneath the sidebar view and returns to it on selection", () => {
    const initial = reduceDesk(withTabs("owner"), {
      type: "open",
      target: chat("preview"),
      preview: true,
    });
    const browsing = reduceDesk(initial, {
      type: "open",
      target: chat("agent"),
      subagent: "sidebar",
    });
    expect(visible(browsing)).toEqual(chat("agent"));
    expect(browsing.groups.g1).toMatchObject({
      tabs: [key("owner"), key("preview")],
      activeTabKey: key("preview"),
      previewTabKey: key("preview"),
    });
    // The selected tab didn't change while browsing. Clicking that same tab
    // must still dismiss the agent, without keeping or discarding the preview.
    const back = reduceDesk(browsing, { type: "select", tabKey: key("preview") });
    expect(visible(back)).toEqual(chat("preview"));
    expect(back).toEqual(initial);
    expect(hydrateDesk(serializeDesk(browsing), environmentId)).toEqual(withTabs("owner"));
  });

  it("selects the existing pane for an agent already displayed in another split", () => {
    const split = reduceDesk(withTabs("left", "right"), {
      type: "split",
      tabKey: key("right"),
      targetGroupId: "g1",
      edge: "right",
    });
    const rightId = split.activeGroupId;
    const left = reduceDesk(split, {
      type: "open",
      groupId: "g1",
      target: chat("first"),
      subagent: "sidebar",
    });
    const both = reduceDesk(left, {
      type: "open",
      groupId: rightId,
      target: chat("second"),
      subagent: "sidebar",
    });
    const selected = reduceDesk(both, {
      type: "open",
      groupId: rightId,
      target: chat("first"),
      subagent: "sidebar",
    });
    expect(selected.activeGroupId).toBe("g1");
    expect(deskGroupForView(selected, key("first"))?.id).toBe("g1");
    expect(deskGroupForTab(selected, key("first"))).toBeUndefined();
    expect(visible(selected)).toEqual(chat("first"));
    expect(deskVisibleTarget(selected, selected.groups[rightId])).toEqual(chat("second"));
    expect(hydrateDesk(serializeDesk(selected), environmentId).groups).toEqual(split.groups);
  });

  it("retains a sidebar-only split after unpinning its last tab until that chat is archived", () => {
    const pinned = reduceDesk(withTabs("owner"), {
      type: "open",
      target: chat("agent"),
      subagent: "pin",
    });
    const split = reduceDesk(pinned, {
      type: "split",
      tabKey: key("agent"),
      targetGroupId: "g1",
      edge: "right",
    });
    const focused = reduceDesk(split, { type: "focus", groupId: split.activeGroupId });
    const unpinned = reduceDesk(focused, { type: "unpinSubagent", key: key("agent") });
    expect(visible(unpinned)).toEqual(chat("agent"));
    expect(unpinned.groups[split.activeGroupId]?.tabs).toEqual([]);
    expect(unpinned.closed).toEqual([]);
    expect(deskGroupIds(hydrateDesk(serializeDesk(unpinned), environmentId).layout)).toEqual([
      "g1",
    ]);

    // Only a complete inventory can retire this view. A different server's
    // thread with an identical id cannot keep the empty split alive.
    const archived = reduceDesk(unpinned, {
      type: "reconcile",
      targets: [chat("owner"), chat("agent", EnvironmentId.make("remote"))],
    });
    expect(deskGroupIds(archived.layout)).toEqual(["g1"]);
    expect(visible(archived)).toEqual(chat("owner"));
    expect(archived.focusedGroupId).toBe("g1");
    expect(archived.closed).toEqual([]);
  });

  it("migrates only confirmed members and preserves the current chat and explicit pins", () => {
    const legacy = withTabs("owner", "unknown", "inactive", "current");
    const pinned = reduceDesk(legacy, {
      type: "open",
      target: chat("pinned"),
      subagent: "pin",
    });
    const current = reduceDesk(pinned, { type: "select", tabKey: key("current") });
    const keys = new Set(["inactive", "current", "pinned"].map(key));
    const migrated = reduceDesk(current, { type: "syncSubagents", keys });
    expect(visible(migrated)).toEqual(chat("current"));
    expect(migrated.groups.g1?.tabs).toEqual([key("owner"), key("unknown"), key("pinned")]);
    expect(migrated.closed).toEqual([]);
    // An inventory refresh must not repeatedly publish the same conversion.
    expect(reduceDesk(migrated, { type: "syncSubagents", keys })).toBe(migrated);
  });

  it("can browse at the tab limit and keeps the active view if pinning has no room", () => {
    const full = withTabs(...Array.from({ length: DESK_LIMITS.tabs }, (_, i) => `chat-${i}`));
    const browsing = reduceDesk(full, { type: "open", target: chat("agent"), subagent: "sidebar" });
    expect(visible(browsing)).toEqual(chat("agent"));
    expect(browsing.groups.g1?.tabs).toEqual(full.groups.g1?.tabs);
    expect(reduceDesk(browsing, { type: "open", target: chat("agent"), subagent: "pin" })).toEqual(
      browsing,
    );
  });
});
