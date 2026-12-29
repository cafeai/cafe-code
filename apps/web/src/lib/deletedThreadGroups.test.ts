import {
  CommandId,
  EnvironmentId,
  ThreadGroupId,
  ThreadId,
  type OrchestrationShellSnapshot,
  type OrchestrationThreadShell,
} from "@cafecode/contracts";
import { describe, expect, it } from "vitest";

import { collectDeletedThreadGroupEntries } from "./deletedThreadGroups";

const environmentId = EnvironmentId.make("env");
const CASCADE = "2026-11-10T01:00:00.000Z";
const LATER = "2026-11-10T02:00:00.000Z";

function shell(id: string, groupId: string | null, deletedAt: string, deletionId?: CommandId) {
  return {
    id: ThreadId.make(id),
    groupId: groupId ? ThreadGroupId.make(groupId) : null,
    deletedAt,
    ...(deletionId ? { deletionId } : {}),
  } as unknown as OrchestrationThreadShell;
}

describe("Recycle Bin group entries", () => {
  it("keeps independent deletions separate even when every timestamp matches", () => {
    const batch = CommandId.make("wave-delete");
    const earlier = CommandId.make("independent-delete");
    const nested = (id: string, owner: string, deletionId: CommandId) => ({
      id: ThreadGroupId.make(id),
      ownerThreadId: ThreadId.make(owner),
      title: id,
      deletedAt: CASCADE,
      deletionId,
    });
    const snapshot: OrchestrationShellSnapshot = {
      snapshotSequence: 1,
      projects: [],
      updatedAt: CASCADE,
      threads: [
        shell("lead", "wave", CASCADE, batch),
        shell("reviewer", "reviews", CASCADE, batch),
        shell("old-worker", "old-work", CASCADE, earlier),
        shell("deleted-again", "wave", CASCADE, earlier),
        // A partial/missing ID cannot join an identified group by its time.
        shell("missing-id", "wave", CASCADE),
      ],
      deletedThreadGroups: [
        nested("wave", "owner", batch),
        nested("reviews", "lead", batch),
        nested("old-work", "lead", earlier),
      ],
    };
    expect(collectDeletedThreadGroupEntries([{ environmentId, snapshot }])).toMatchObject([
      {
        group: { id: "wave", deletionId: batch },
        threadIds: ["lead", "reviewer"],
        nestedGroupCount: 1,
      },
      {
        group: { id: "old-work", deletionId: earlier },
        threadIds: ["old-worker"],
        nestedGroupCount: 0,
      },
    ]);
  });

  it("uses matching timestamps on older snapshots without deletion IDs", () => {
    const snapshot = {
      snapshotSequence: 1,
      projects: [],
      updatedAt: CASCADE,
      threads: [
        shell("a", "wave", CASCADE),
        shell("b", "wave", CASCADE),
        shell("c", "sub", CASCADE),
        // Deleted again later on its own: not part of this group's batch.
        shell("e", "wave", LATER),
      ],
      deletedThreadGroups: [
        {
          id: ThreadGroupId.make("wave"),
          ownerThreadId: ThreadId.make("p"),
          title: "Wave",
          deletedAt: CASCADE,
        },
        {
          id: ThreadGroupId.make("sub"),
          ownerThreadId: ThreadId.make("b"),
          title: "Sub",
          deletedAt: CASCADE,
        },
      ],
    } as OrchestrationShellSnapshot;
    const entries = collectDeletedThreadGroupEntries([{ environmentId, snapshot }]);
    // The nested group is reached through its parent entry, not listed again.
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      group: { id: "wave" },
      threadIds: ["a", "b", "c"],
      nestedGroupCount: 1,
    });
  });
});
