import { EnvironmentId, ThreadId } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";

import {
  areWorkspaceDeskStructuresEqual,
  createDeskState,
  deskTabKey,
  hydrateDesk,
  mergeWorkspaceDeskState,
  rebaseWorkspaceDeskState,
  reduceDesk,
  serializeDesk,
  toWorkspaceDeskState,
  type DeskState,
} from "./deskModel";

const environmentId = EnvironmentId.make("desk-pin-test");
const server = (id: string) => ({
  kind: "server" as const,
  threadRef: { environmentId, threadId: ThreadId.make(id) },
});
const key = (id: string) => deskTabKey(server(id));

function tabs(...ids: string[]): DeskState {
  let desk = createDeskState(environmentId);
  for (const id of ids) desk = reduceDesk(desk, { type: "open", target: server(id) });
  return desk;
}

describe("Desk subagent pin synchronization", () => {
  it("round trips explicit pins and ignores invalid local annotations without losing tabs", () => {
    const desk = tabs("main", "agent");
    const pinned = reduceDesk(desk, { type: "open", target: server("agent"), subagent: "pin" });
    expect(hydrateDesk(serializeDesk(pinned), environmentId)).toEqual(pinned);
    for (const pinnedSubagentKeys of [[key("missing")], [key("agent"), key("agent")]]) {
      const raw = JSON.stringify({ version: 1, desk: { ...desk, pinnedSubagentKeys } });
      expect(hydrateDesk(raw, environmentId)).toEqual(desk);
    }
    const remote = toWorkspaceDeskState(pinned, 1);
    expect(remote.pinnedSubagentIds).toEqual([ThreadId.make("agent")]);
    expect(
      mergeWorkspaceDeskState(createDeskState(environmentId), remote).pinnedSubagentKeys,
    ).toEqual([key("agent")]);
    expect(areWorkspaceDeskStructuresEqual(remote, toWorkspaceDeskState(desk, 2))).toBe(false);
  });

  it("keeps local pins on an older server echo but respects an explicit clear or tab removal", () => {
    const desk = tabs("main", "agent");
    const pinned = { ...desk, pinnedSubagentKeys: [key("agent")] };
    const legacy = toWorkspaceDeskState(desk, 2);
    expect(legacy.pinnedSubagentIds).toBeUndefined();
    expect(mergeWorkspaceDeskState(pinned, legacy).pinnedSubagentKeys).toEqual([key("agent")]);
    expect(
      mergeWorkspaceDeskState(pinned, { ...legacy, pinnedSubagentIds: [] }).pinnedSubagentKeys,
    ).toBeUndefined();
    expect(
      mergeWorkspaceDeskState(pinned, toWorkspaceDeskState(tabs("main"), 3)).pinnedSubagentKeys,
    ).toBeUndefined();
  });

  it("keeps sidebar navigation local while a remote tab takes precedence", () => {
    const desk = tabs("main");
    const sidebarView = server("agent");
    const local = reduceDesk(desk, { type: "open", target: sidebarView, subagent: "sidebar" });
    expect(toWorkspaceDeskState(local, 1)).toEqual(toWorkspaceDeskState(desk, 1));
    expect(hydrateDesk(serializeDesk(local), environmentId)).toEqual(desk);
    const update = toWorkspaceDeskState(tabs("main", "other"), 2);
    expect(mergeWorkspaceDeskState(local, update).groups.g1?.sidebarView).toEqual(sidebarView);
    const promoted = toWorkspaceDeskState(tabs("main", "agent"), 3);
    const changed = mergeWorkspaceDeskState(local, promoted);
    expect(changed.groups.g1?.sidebarView).toBeUndefined();
    expect(changed.groups.g1?.activeTabKey).toBe(key("agent"));
  });

  it("preserves a view-only split on an echo of its collapsed projection", () => {
    const split = reduceDesk(tabs("main", "other"), {
      type: "split",
      tabKey: key("other"),
      targetGroupId: "g1",
      edge: "right",
    });
    const pane = split.groups[split.activeGroupId]!;
    const local = reduceDesk(split, { type: "open", target: server("other"), subagent: "sidebar" });
    const echo = toWorkspaceDeskState(local, 2);
    expect(echo.layout.kind).toBe("leaf");
    expect(mergeWorkspaceDeskState(local, echo).groups[pane.id]?.sidebarView).toEqual(
      server("other"),
    );
  });

  it("rebases independent pin changes without resurrecting a remotely closed tab", () => {
    const desk = tabs("main", "a", "b", "c", "d");
    const base = toWorkspaceDeskState({ ...desk, pinnedSubagentKeys: [key("a")] }, 1);
    // One device unpins a and pins b and d. The other pins c and closes d.
    const local = { ...desk, pinnedSubagentKeys: [key("b"), key("d")] };
    const remote = toWorkspaceDeskState(
      {
        ...tabs("main", "a", "b", "c"),
        pinnedSubagentKeys: [key("a"), key("c")],
      },
      2,
    );
    const resolved = rebaseWorkspaceDeskState(local, base, remote);
    expect(resolved.pinnedSubagentKeys).toEqual([key("b"), key("c")]);
    expect(resolved.groups.g1?.tabs).not.toContain(key("d"));
  });
});
