import {
  CommandId,
  ClientOrchestrationCommand,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MAX_THREAD_GROUP_DEPTH,
  EventId,
  MessageId,
  OrchestrationRpcSchemas,
  ProjectId,
  ProviderInstanceId,
  ThreadGroupId,
  ThreadId,
  TurnId,
  SubagentRuntimeId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type ThreadProvenance,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";

import { decideOrchestrationCommand, readThreadGroupDeletion } from "./decider.ts";
import { createEmptyReadModel, projectEvent } from "./projector.ts";

const NOW = "2026-11-10T00:00:00.000Z";
const decodeClientCommand = Schema.decodeUnknownSync(ClientOrchestrationCommand);
const tid = (value: string) => ThreadId.make(value);
const gid = (value: string) => ThreadGroupId.make(value);
const cid = (value: string) => CommandId.make(value);

let sequence = 0;
let commandCounter = 0;

/** Decide and project a command, as the serialized engine does. */
async function apply(
  model: OrchestrationReadModel,
  command: OrchestrationCommand,
): Promise<{ model: OrchestrationReadModel; events: OrchestrationEvent[] }> {
  const decided = await Effect.runPromise(
    decideOrchestrationCommand({ command, readModel: model }),
  );
  const planned = Array.isArray(decided) ? decided : [decided];
  let next = model;
  const events: OrchestrationEvent[] = [];
  for (const event of planned) {
    sequence += 1;
    const saved = { ...event, sequence } as OrchestrationEvent;
    events.push(saved);
    next = await Effect.runPromise(projectEvent(next, saved));
  }
  return { model: next, events };
}

async function refuse(
  model: OrchestrationReadModel,
  command: OrchestrationCommand,
  expectedError?: string,
) {
  const assertion = expect(
    Effect.runPromise(decideOrchestrationCommand({ command, readModel: model })),
  ).rejects;
  if (expectedError !== undefined) {
    await assertion.toThrow(expectedError);
    return;
  }
  await assertion.toThrow();
}

const nextCommandId = () => cid(`cmd-${++commandCounter}`);

const MCP_PROVENANCE: ThreadProvenance = {
  creationPath: "mcp-launch",
  originThreadId: tid("coordinator"),
  recordedAt: NOW,
};

function createThread(
  threadId: string,
  extra: Partial<Extract<OrchestrationCommand, { type: "thread.create" }>> = {},
): OrchestrationCommand {
  return {
    type: "thread.create",
    commandId: nextCommandId(),
    threadId: tid(threadId),
    projectId: ProjectId.make("project"),
    title: threadId,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
    runtimeMode: "approval-required",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
    createdAt: NOW,
    ...extra,
  };
}

function createGroup(
  groupId: string,
  ownerThreadId: string,
  title = groupId,
): OrchestrationCommand {
  return {
    type: "thread.group.create",
    commandId: nextCommandId(),
    groupId: gid(groupId),
    ownerThreadId: tid(ownerThreadId),
    title,
    provenance: { creationPath: "mcp-launch", attribution: "launch-claim", recordedAt: NOW },
    createdAt: NOW,
  };
}

async function seed(): Promise<OrchestrationReadModel> {
  let model = createEmptyReadModel(NOW);
  model = (
    await apply(model, {
      type: "project.create",
      commandId: nextCommandId(),
      projectId: ProjectId.make("project"),
      title: "Project",
      workspaceRoot: "/tmp/project",
      createdAt: NOW,
    } as OrchestrationCommand)
  ).model;
  return (await apply(model, createThread("coordinator"))).model;
}

/** coordinator → wave(a, b → sub(c)) and a sibling group other(d). */
async function seedTree() {
  let model = await seed();
  for (const command of [
    createGroup("wave", "coordinator", "Wave"),
    createGroup("other", "coordinator", "Other"),
    createThread("a", { groupId: gid("wave"), provenance: MCP_PROVENANCE }),
    createThread("b", { groupId: gid("wave"), provenance: MCP_PROVENANCE }),
    createGroup("sub", "b", "Sub"),
    createThread("c", { groupId: gid("sub"), provenance: MCP_PROVENANCE }),
    createThread("d", { groupId: gid("other"), provenance: MCP_PROVENANCE }),
  ]) {
    model = (await apply(model, command)).model;
  }
  return model;
}

const thread = (model: OrchestrationReadModel, id: string) =>
  model.threads.find((entry) => entry.id === id)!;
const group = (model: OrchestrationReadModel, id: string) =>
  model.threadGroups!.find((entry) => entry.id === id)!;

const move = (
  id: string,
  groupId: string | null,
): Extract<OrchestrationCommand, { type: "thread.metadata.update" }> => ({
  type: "thread.metadata.update",
  commandId: nextCommandId(),
  threadId: tid(id),
  groupId: groupId === null ? null : gid(groupId),
});

describe("thread groups", () => {
  it("reuses only the launch owner's live Agents group, including when a worker delegates", async () => {
    let model = await seedTree();
    model = (await apply(model, createGroup("parent-agents", "coordinator", "Agents"))).model;
    model = (await apply(model, createGroup("child-agents", "b", "AGENTS"))).model;
    const delegate = (id: string) =>
      createThread(id, {
        defaultGroupId: gid(`candidate-${id}`),
        provenance: { ...MCP_PROVENANCE, originThreadId: tid("b") },
      });
    const reused = await apply(model, delegate("first"));
    expect(reused.events.map((event) => event.type)).toEqual(["thread.created"]);
    expect(thread(reused.model, "first").groupId).toBe("child-agents");
    // A trashed group is a different incarnation. It must stay deleted and
    // keep its original members when the same parent delegates again.
    const deleted = await apply(reused.model, {
      type: "thread.group.delete",
      commandId: nextCommandId(),
      groupId: gid("child-agents"),
    });
    const next = await apply(deleted.model, delegate("next"));
    expect(next.events.map((event) => event.type)).toEqual([
      "thread.group-created",
      "thread.created",
    ]);
    expect(group(next.model, "candidate-next")).toMatchObject({
      title: "Agents",
      ownerThreadId: "b",
      provenance: { attribution: "launch-claim", launchThreadId: "b" },
    });
    expect(thread(next.model, "next").groupId).toBe("candidate-next");
    expect(thread(next.model, "first").deletedAt).not.toBeNull();
    expect(group(next.model, "child-agents").deletedAt).not.toBeNull();
  });

  it("refuses ambiguous placement, untrusted origins and missing or retired parents without detaching a worker", async () => {
    const model = await seedTree();
    const candidate = { defaultGroupId: gid("candidate"), provenance: MCP_PROVENANCE };
    await refuse(model, createThread("child", { ...candidate, groupId: gid("wave") }));
    for (const provenance of [
      { creationPath: "cafe-ui", originThreadId: tid("coordinator"), recordedAt: NOW },
      { creationPath: "mcp-owner-client", recordedAt: NOW },
      { creationPath: "mcp-launch", recordedAt: NOW },
      { ...MCP_PROVENANCE, originThreadId: tid("absent") },
    ] as const) {
      await refuse(model, createThread("child", { ...candidate, provenance }));
    }
    for (const type of ["thread.archive", "thread.delete"] as const) {
      const retired = (
        await apply(model, {
          type,
          commandId: nextCommandId(),
          threadId: tid("coordinator"),
        })
      ).model;
      await refuse(retired, createThread("late", candidate));
      await refuse(retired, createThread("named", { groupId: gid("wave") }));
    }
    // A valid-looking worker with a missing ancestor must not start a new
    // implicit tree. The enclosing ancestry is checked on reuse as well.
    const broken = {
      ...model,
      threads: model.threads.filter((entry) => entry.id !== "coordinator"),
    };
    await refuse(
      broken,
      createThread("child", {
        ...candidate,
        provenance: { ...MCP_PROVENANCE, originThreadId: tid("b") },
      }),
    );
    await refuse(broken, createThread("child", { groupId: gid("sub") }));
  });

  it("moves a running existing subtree and detaches it without changing work, context or provenance", async () => {
    const seed = await seedTree();
    const turnId = TurnId.make("running-root");
    const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000111");
    const running = {
      ...thread(seed, "b"),
      branch: "work-branch",
      worktreePath: "/tmp/project-worktree",
      latestTurn: {
        turnId,
        state: "running" as const,
        requestedAt: NOW,
        startedAt: NOW,
        completedAt: null,
        assistantMessageId: null,
      },
      session: {
        threadId: tid("b"),
        status: "running" as const,
        providerName: "codex" as const,
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "approval-required" as const,
        activeTurnId: turnId,
        subagentRuntimeId: runtimeId,
        lastError: null,
        updatedAt: NOW,
      },
      messages: [
        {
          id: MessageId.make("existing-message"),
          role: "user" as const,
          text: "Keep working",
          turnId,
          streaming: false,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
      activities: [
        {
          id: EventId.make("live-child"),
          kind: "task.started",
          tone: "info" as const,
          summary: "Child started",
          turnId,
          createdAt: NOW,
          payload: {
            taskId: "child",
            subagent: { threadId: "child", runtimeId, status: "active" },
          },
        },
      ],
    };
    let model: OrchestrationReadModel = {
      ...seed,
      threads: seed.threads.map((entry) => (entry.id === "b" ? running : entry)),
    };
    for (const groupId of ["other", "other", null]) {
      const applied = await apply(model, move("b", groupId));
      // No stop/start/steer/session/native mode intent, even with an active root and child.
      expect(applied.events.map((event) => event.type)).toEqual(["thread.metadata-updated"]);
      expect(thread(applied.model, "b")).toEqual({ ...running, groupId });
      expect(thread(applied.model, "c")).toEqual(thread(seed, "c"));
      expect(applied.model.threadGroups).toEqual(seed.threadGroups);
      model = applied.model;
    }
  });

  it("keeps historical origin unknown on a move and applies explicit label corrections atomically", async () => {
    let model = (await apply(await seedTree(), createThread("historical"))).model;
    model = (await apply(model, move("historical", "wave"))).model;
    expect(thread(model, "historical").origin).toBeUndefined();
    expect(thread(model, "historical").provenance).toBeUndefined();
    for (const originClassification of ["human", "agent", "unknown"] as const) {
      const applied = await apply(model, {
        ...move("a", "other"),
        type: "thread.metadata.update",
        threadId: tid("a"),
        originClassification,
        description: null,
      });
      expect(applied.events).toHaveLength(1);
      expect(thread(applied.model, "a")).toMatchObject({
        groupId: "other",
        origin: { classification: originClassification, source: "user" },
        provenance: MCP_PROVENANCE,
        description: null,
      });
      model = applied.model;
    }
    await refuse(model, {
      ...move("a", "missing"),
      type: "thread.metadata.update",
      threadId: tid("a"),
      originClassification: "human",
    });
    expect(thread(model, "a").origin?.classification).toBe("unknown");
  });

  it("refuses missing/deleted/archived targets and sources, self/descendant cycles and broken ancestry", async () => {
    const model = await seedTree();
    for (const command of [
      move("missing", "wave"),
      move("a", "missing"),
      move("coordinator", "wave"),
      move("coordinator", "sub"),
      move("b", "sub"),
    ]) {
      await refuse(model, command);
    }
    for (const type of ["thread.archive", "thread.delete"] as const) {
      const sourceGone = (
        await apply(model, { type, commandId: nextCommandId(), threadId: tid("a") })
      ).model;
      await refuse(sourceGone, move("a", "other"));
      await refuse(sourceGone, move("a", null));
      const ownerGone = (
        await apply(model, { type, commandId: nextCommandId(), threadId: tid("b") })
      ).model;
      await refuse(ownerGone, move("d", "sub"));
    }
    const broken = {
      ...model,
      threads: model.threads.filter((entry) => entry.id !== "coordinator"),
    };
    await refuse(broken, move("d", "sub"));
    // Detach needs no old-parent authority and can recover an orphaned member.
    expect(thread((await apply(broken, move("a", null))).model, "a").groupId).toBeNull();
  });

  it("checks the whole retained subtree against the destination depth, including deleted groups", async () => {
    let model = await seedTree();
    let owner = "coordinator";
    for (let depth = 1; depth <= MAX_THREAD_GROUP_DEPTH; depth += 1) {
      model = (await apply(model, createGroup(`deep-${depth}`, owner))).model;
      model = (await apply(model, createThread(`node-${depth}`, { groupId: gid(`deep-${depth}`) })))
        .model;
      owner = `node-${depth}`;
    }
    // A leaf fits at the deepest level, but b owns another group.
    model = (await apply(model, move("a", `deep-${MAX_THREAD_GROUP_DEPTH}`))).model;
    await refuse(model, move("b", `deep-${MAX_THREAD_GROUP_DEPTH}`));
    model = (
      await apply(model, {
        type: "thread.group.delete",
        commandId: nextCommandId(),
        groupId: gid("sub"),
      })
    ).model;
    await refuse(model, move("b", `deep-${MAX_THREAD_GROUP_DEPTH}`));
    model = (await apply(model, move("b", `deep-${MAX_THREAD_GROUP_DEPTH - 1}`))).model;
    model = (
      await apply(model, {
        type: "thread.group.restore",
        commandId: nextCommandId(),
        groupId: gid("sub"),
      })
    ).model;
    expect(thread(model, "c")).toMatchObject({ groupId: "sub", deletedAt: null });
    await refuse(model, move("coordinator", "sub"));
  });

  it("serializes moves with deletion and restore using current membership", async () => {
    let model = await seedTree();
    model = (await apply(model, move("b", "other"))).model;
    model = (await apply(model, move("a", null))).model;
    model = (
      await apply(model, {
        type: "thread.group.delete",
        commandId: cid("delete-old"),
        groupId: gid("wave"),
      })
    ).model;
    for (const id of ["a", "b", "c"]) expect(thread(model, id).deletedAt).toBeNull();
    await refuse(model, move("a", "wave"));
    model = (
      await apply(model, {
        type: "thread.group.delete",
        commandId: cid("delete-new"),
        groupId: gid("other"),
      })
    ).model;
    for (const id of ["b", "c", "d"]) expect(thread(model, id).deletionId).toBe("delete-new");
    await refuse(model, move("b", null));
    model = (
      await apply(model, {
        type: "thread.group.restore",
        commandId: cid("restore-new"),
        groupId: gid("other"),
      })
    ).model;
    expect(thread(model, "b")).toMatchObject({ groupId: "other", deletedAt: null });
    expect(thread(model, "c")).toMatchObject({ groupId: "sub", deletedAt: null });
    expect(thread(model, "a")).toMatchObject({ groupId: null, deletedAt: null });
  });

  it("serializes archive against moves without rewriting archive state", async () => {
    let model = await seedTree();
    model = (await apply(model, createThread("new-owner"))).model;
    model = (await apply(model, createGroup("new-group", "new-owner"))).model;
    model = (await apply(model, move("b", "new-group"))).model;
    model = (
      await apply(model, {
        type: "thread.archive",
        commandId: nextCommandId(),
        threadId: tid("coordinator"),
      })
    ).model;
    for (const id of ["b", "c"]) expect(thread(model, id).archivedAt).toBeNull();
    await refuse(model, move("b", "wave"));
    model = (
      await apply(model, {
        type: "thread.archive",
        commandId: nextCommandId(),
        threadId: tid("new-owner"),
      })
    ).model;
    for (const id of ["b", "c"]) expect(thread(model, id).archivedAt).not.toBeNull();
    await refuse(model, move("b", null));
    model = (
      await apply(model, {
        type: "thread.unarchive",
        commandId: nextCommandId(),
        threadId: tid("new-owner"),
      })
    ).model;
    for (const id of ["b", "c"]) expect(thread(model, id).archivedAt).toBeNull();
  });

  it("records server provenance and a derived origin label on creation", async () => {
    const model = await seedTree();
    expect(thread(model, "a")).toMatchObject({
      groupId: "wave",
      provenance: { creationPath: "mcp-launch", originThreadId: "coordinator" },
      origin: { classification: "agent", source: "recorded" },
    });
    // No provenance means unrecorded: no guessed label.
    expect(thread(model, "coordinator").origin).toBeUndefined();
  });

  it("keeps group creation out of the client command schema", () => {
    const decode = Schema.decodeUnknownExit(ClientOrchestrationCommand);
    const fromRenderer = decodeClientCommand(
      createThread("client", { defaultGroupId: gid("forged") }),
    );
    expect(fromRenderer).not.toHaveProperty("defaultGroupId");
    expect(
      decode({
        type: "thread.group.create",
        commandId: "client-cmd",
        groupId: "g",
        ownerThreadId: "coordinator",
        title: "x",
        provenance: { creationPath: "mcp-launch", attribution: "launch-claim", recordedAt: NOW },
        createdAt: NOW,
      })._tag,
    ).toBe("Failure");
  });

  it("deletes a group's whole subtree but keeps the parent and sibling groups", async () => {
    const before = await seedTree();
    const { model, events } = await apply(before, {
      type: "thread.group.delete",
      commandId: cid("delete-wave"),
      groupId: gid("wave"),
    });
    expect(
      events.filter((event) => event.type === "thread.deleted").map((e) => e.aggregateId),
    ).toEqual(["a", "b", "c"]);
    expect(events.filter((event) => event.type === "thread.group-deleted").length).toBe(2);
    expect(thread(model, "coordinator").deletedAt).toBeNull();
    expect(thread(model, "d").deletedAt).toBeNull();
    expect(group(model, "other").deletedAt).toBeNull();
    for (const id of ["a", "b", "c"]) expect(thread(model, id).deletionId).toBe("delete-wave");
  });

  it("requires the review on the dedicated Trash, Undo and permanent deletion wire methods", () => {
    const decodeReviewed = Schema.decodeUnknownExit(
      OrchestrationRpcSchemas.dispatchReviewedThreadGroupCommand.input,
    );
    for (const type of ["thread.group.delete", "thread.group.restore"]) {
      const legacy = { type, commandId: nextCommandId(), groupId: gid("wave") };
      expect(decodeClientCommand(legacy)).toEqual(legacy);
      expect(decodeReviewed(legacy)._tag).toBe("Failure");
    }
    const decodePurge = Schema.decodeUnknownExit(
      OrchestrationRpcSchemas.hardDeleteReviewedThread.input,
    );
    expect(decodePurge({ threadId: tid("a"), expectedDeletedAt: NOW })._tag).toBe("Failure");
  });

  it("reviews nested and archived members, excluding earlier Trash and separate siblings", async () => {
    let model = await seedTree();
    model = (
      await apply(model, { type: "thread.archive", commandId: nextCommandId(), threadId: tid("c") })
    ).model;
    model = (
      await apply(model, { type: "thread.delete", commandId: nextCommandId(), threadId: tid("a") })
    ).model;
    model = {
      ...model,
      threads: model.threads.map((t) =>
        t.id === "b"
          ? {
              ...t,
              latestTurn: {
                turnId: TurnId.make("running"),
                state: "running",
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: null,
                assistantMessageId: null,
              },
            }
          : t,
      ),
    };
    const groupId = gid("wave");
    const expectedMembership = readThreadGroupDeletion(model, groupId)!.preview;
    expect(expectedMembership).toEqual({
      groupId,
      ownerThreadId: "coordinator",
      title: "Wave",
      threadIds: ["b", "c"],
      groupIds: ["wave", "sub"],
      runningCount: 1,
      archivedCount: 1,
    });
    const command = {
      type: "thread.group.delete",
      commandId: nextCommandId(),
      groupId,
      expectedMembership,
    } as const;
    expect(decodeClientCommand(command)).toEqual(command);
    const deleted = (await apply(model, command)).model;
    expect(readThreadGroupDeletion(deleted, groupId)).toBeNull();
    expect(thread(deleted, "a").deletionId).toBe(thread(model, "a").deletionId);
    expect(thread(deleted, "c").deletionId).toBe(command.commandId);
    expect(thread(deleted, "d").deletedAt).toBeNull();
    expect(thread(deleted, "coordinator").deletedAt).toBeNull();
  });

  it("rejects new members, same-size swaps and empty group additions after a sidebar review", async () => {
    const model = await seedTree();
    const groupId = gid("wave");
    const expectedMembership = readThreadGroupDeletion(model, groupId)!.preview;
    const removeA = (await apply(model, move("a", null))).model;
    for (const changed of [
      (await apply(model, createThread("late", { groupId: gid("sub") }))).model,
      removeA,
      (await apply(removeA, move("d", "wave"))).model,
      (await apply(model, createGroup("empty", "b"))).model,
    ]) {
      await refuse(
        changed,
        {
          type: "thread.group.delete",
          commandId: nextCommandId(),
          groupId,
          expectedMembership,
        },
        "changed after review",
      );
    }
  });

  it("binds Undo to one Trash command even if the same group is deleted twice", async () => {
    const groupId = gid("wave");
    const trash = {
      type: "thread.group.delete",
      commandId: nextCommandId(),
      groupId,
    } as const;
    const undo = {
      type: "thread.group.restore",
      commandId: nextCommandId(),
      groupId,
      expectedDeletionId: trash.commandId,
    } as const;
    expect(decodeClientCommand(undo)).toEqual(undo);
    const deleted = (await apply(await seedTree(), trash)).model;
    const restored = (await apply(deleted, undo)).model;
    expect(thread(restored, "c").deletedAt).toBeNull();
    const again = (await apply(restored, { ...trash, commandId: nextCommandId() })).model;
    await refuse(again, { ...undo, commandId: nextCommandId() }, "deleted again");
  });

  it("purges only a matching empty Trash group and preserves separately deleted members", async () => {
    const live = await seedTree();
    const groupId = gid("other");
    const trash = { type: "thread.group.delete", commandId: nextCommandId(), groupId } as const;
    const purge = {
      type: "thread.group.purge",
      groupId,
      commandId: nextCommandId(),
      expectedDeletionId: trash.commandId,
    } as const;
    expect(decodeClientCommand(purge)).toEqual(purge);
    expect(() => decodeClientCommand({ ...purge, expectedDeletionId: undefined })).toThrow();
    await refuse(live, purge);
    // A purge is never authority to erase an actual member of this batch.
    await refuse((await apply(live, trash)).model, purge);

    const separate = (
      await apply(live, {
        type: "thread.delete",
        commandId: nextCommandId(),
        threadId: tid("d"),
      })
    ).model;
    const deleted = (await apply(separate, trash)).model;
    await refuse(deleted, { ...purge, expectedDeletionId: nextCommandId() });
    const { model, events } = await apply(deleted, purge);
    expect(events.map((event) => event.type)).toEqual(["thread.group-purged"]);
    expect(events[0]?.aggregateId).toBe("coordinator");
    expect(model.threadGroups?.some((entry) => entry.id === groupId)).toBe(false);
    expect(thread(model, "d")).toEqual({ ...thread(separate, "d"), groupId: null });
    expect(thread(model, "coordinator")).toEqual(thread(live, "coordinator"));
    expect(group(model, "wave")).toEqual(group(live, "wave"));
    await refuse(model, { type: "thread.group.restore", groupId, commandId: nextCommandId() });
  });

  it("refuses a worker created after its group was deleted, and captures one created before", async () => {
    let model = await seedTree();
    model = (await apply(model, createThread("early", { groupId: gid("wave") }))).model;
    model = (
      await apply(model, {
        type: "thread.group.delete",
        commandId: cid("del"),
        groupId: gid("wave"),
      })
    ).model;
    expect(thread(model, "early").deletedAt).not.toBeNull();
    await refuse(model, createThread("late", { groupId: gid("wave") }));
  });

  it("cascades a parent delete through its groups with one deletion incarnation", async () => {
    const { model } = await apply(await seedTree(), {
      type: "thread.delete",
      commandId: cid("delete-coordinator"),
      threadId: tid("coordinator"),
    });
    for (const id of ["coordinator", "a", "b", "c", "d"])
      expect(thread(model, id).deletionId).toBe("delete-coordinator");
    for (const id of ["wave", "other", "sub"])
      expect(group(model, id).deletionId).toBe("delete-coordinator");
  });

  it("restores only the chosen group's subtree at the matching incarnation", async () => {
    let model = (
      await apply(await seedTree(), {
        type: "thread.delete",
        commandId: cid("delete-coordinator"),
        threadId: tid("coordinator"),
      })
    ).model;
    // The parent must come back first.
    await refuse(model, {
      type: "thread.group.restore",
      commandId: cid("r0"),
      groupId: gid("wave"),
    });
    // Restoring the parent alone, then re-deleting and restoring one member,
    // gives that member a newer incarnation.
    model = (
      await apply(model, {
        type: "thread.restore",
        commandId: cid("r1"),
        threadId: tid("coordinator"),
      })
    ).model;
    expect(thread(model, "coordinator").deletedAt).toBeNull();
    // Parent restore brings back its own subtree under the same incarnation.
    expect(group(model, "wave").deletedAt).toBeNull();
    expect(thread(model, "a").deletedAt).toBeNull();
  });

  it("does not restore a sibling deleted by the same cascade or a re-deleted member", async () => {
    let model = await seedTree();
    // One cascade tags both sibling groups with the same deletion ID.
    model = (
      await apply(model, {
        type: "thread.delete",
        commandId: cid("cascade"),
        threadId: tid("coordinator"),
      })
    ).model;
    // Defensive bound: make the parent live without its subtree (as a row
    // with no recorded incarnation would be), then restore just one group.
    model = {
      ...model,
      threads: model.threads.map((entry) =>
        entry.id === "coordinator" ? { ...entry, deletedAt: null, deletionId: null } : entry,
      ),
    };
    model = (
      await apply(model, {
        type: "thread.group.restore",
        commandId: cid("rw"),
        groupId: gid("wave"),
      })
    ).model;
    expect(group(model, "wave").deletedAt).toBeNull();
    expect(thread(model, "a").deletedAt).toBeNull();
    expect(group(model, "sub").deletedAt).toBeNull();
    expect(thread(model, "c").deletedAt).toBeNull();
    // The sibling group shared the cascade deletion ID but is not in wave's subtree.
    expect(group(model, "other").deletedAt).not.toBeNull();
    expect(thread(model, "d").deletedAt).not.toBeNull();

    // A member deleted again later carries a newer incarnation and stays deleted.
    model = (
      await apply(model, { type: "thread.delete", commandId: cid("again"), threadId: tid("a") })
    ).model;
    model = (
      await apply(model, {
        type: "thread.group.delete",
        commandId: cid("dw2"),
        groupId: gid("wave"),
      })
    ).model;
    model = (
      await apply(model, {
        type: "thread.group.restore",
        commandId: cid("rw2"),
        groupId: gid("wave"),
      })
    ).model;
    expect(thread(model, "b").deletedAt).toBeNull();
    expect(thread(model, "a").deletedAt).not.toBeNull();
    expect(thread(model, "a").deletionId).toBe("again");
  });

  it("restores a single member under its group shell, or top level when the parent is gone", async () => {
    let model = (
      await apply(await seedTree(), {
        type: "thread.group.delete",
        commandId: cid("dw"),
        groupId: gid("wave"),
      })
    ).model;
    model = (
      await apply(model, { type: "thread.restore", commandId: cid("ra"), threadId: tid("a") })
    ).model;
    expect(thread(model, "a")).toMatchObject({ deletedAt: null, groupId: "wave" });
    expect(group(model, "wave").deletedAt).toBeNull();
    expect(thread(model, "b").deletedAt).not.toBeNull();

    model = (
      await apply(model, {
        type: "thread.delete",
        commandId: cid("dp"),
        threadId: tid("coordinator"),
      })
    ).model;
    model = (
      await apply(model, { type: "thread.restore", commandId: cid("rd"), threadId: tid("d") })
    ).model;
    expect(thread(model, "d")).toMatchObject({ deletedAt: null, groupId: null });
  });

  it("refuses to archive a group with a newly running grandchild or expand a cleanup into a cascade", async () => {
    const model = await seedTree();
    const turnId = TurnId.make("reviewed-turn");
    const turn = {
      turnId,
      state: "completed",
      requestedAt: NOW,
      startedAt: NOW,
      completedAt: NOW,
      assistantMessageId: null,
    } as const;
    const command = {
      type: "thread.archive",
      commandId: cid("guard"),
      threadId: tid("coordinator"),
    } satisfies OrchestrationCommand;
    await expect(
      apply(
        {
          ...model,
          threads: model.threads.map((t) =>
            t.id === "c"
              ? { ...t, latestTurn: { ...turn, state: "running", completedAt: null } }
              : t,
          ),
        },
        command,
      ),
    ).rejects.toThrow("running");
    await expect(
      apply(
        {
          ...model,
          threads: model.threads.map((t) =>
            t.id === "coordinator" ? { ...t, latestTurn: turn } : t,
          ),
        },
        { ...command, cleanup: { projectId: ProjectId.make("project"), turnId, completedAt: NOW } },
      ),
    ).rejects.toThrow("changed");
  });

  it("archives members with their parent and unarchives only that cascade", async () => {
    let model = await seedTree();
    model = (
      await apply(model, { type: "thread.archive", commandId: cid("arch-d"), threadId: tid("d") })
    ).model;
    model = (
      await apply(model, {
        type: "thread.archive",
        commandId: cid("arch-parent"),
        threadId: tid("coordinator"),
      })
    ).model;
    for (const id of ["a", "b", "c"]) expect(thread(model, id).archivedAt).not.toBeNull();
    model = (
      await apply(model, {
        type: "thread.unarchive",
        commandId: cid("unarch"),
        threadId: tid("coordinator"),
      })
    ).model;
    for (const id of ["coordinator", "a", "b", "c"])
      expect(thread(model, id).archivedAt).toBeNull();
    // Independently archived before the cascade: stays archived.
    expect(thread(model, "d").archivedAt).not.toBeNull();
  });

  it("unarchiving a cascaded member leaves its parent and siblings archived while preserving exact subtree cascades", async () => {
    let model = await seedTree();
    // Independently archive d before the parent cascade.
    model = (
      await apply(model, { type: "thread.archive", commandId: cid("arch-d"), threadId: tid("d") })
    ).model;
    model = (
      await apply(model, {
        type: "thread.archive",
        commandId: cid("arch-parent"),
        threadId: tid("coordinator"),
      })
    ).model;

    // Leaf member unarchive must emit only that member, never parent or siblings.
    const unarchiveA = await apply(model, {
      type: "thread.unarchive",
      commandId: cid("unarch-a"),
      threadId: tid("a"),
    });
    expect(unarchiveA.events.map((event) => [event.type, event.aggregateId])).toEqual([
      ["thread.unarchived", "a"],
    ]);
    model = unarchiveA.model;
    expect(thread(model, "a").archivedAt).toBeNull();
    for (const id of ["coordinator", "b", "c", "d"]) {
      expect(thread(model, id).archivedAt).not.toBeNull();
    }

    // Re-archiving a independently gives it no parent cascade ID; parent unarchive must not reverse it.
    model = (
      await apply(model, {
        type: "thread.archive",
        commandId: cid("arch-a-ind"),
        threadId: tid("a"),
      })
    ).model;

    // Unarchiving mid-level member b unarchives b and its own cascaded child c, not parent or siblings.
    const unarchiveB = await apply(model, {
      type: "thread.unarchive",
      commandId: cid("unarch-b"),
      threadId: tid("b"),
    });
    expect(unarchiveB.events.map((event) => [event.type, event.aggregateId])).toEqual([
      ["thread.unarchived", "b"],
      ["thread.unarchived", "c"],
    ]);
    model = unarchiveB.model;
    for (const id of ["b", "c"]) expect(thread(model, id).archivedAt).toBeNull();
    for (const id of ["coordinator", "a", "d"]) expect(thread(model, id).archivedAt).not.toBeNull();

    // Parent unarchive reverses only its remaining exact cascade, leaving independently archived a and d archived.
    const unarchiveCoordinator = await apply(model, {
      type: "thread.unarchive",
      commandId: cid("unarch-coord"),
      threadId: tid("coordinator"),
    });
    expect(unarchiveCoordinator.events.map((event) => [event.type, event.aggregateId])).toEqual([
      ["thread.unarchived", "coordinator"],
    ]);
    model = unarchiveCoordinator.model;
    expect(thread(model, "coordinator").archivedAt).toBeNull();
    for (const id of ["a", "d"]) expect(thread(model, id).archivedAt).not.toBeNull();
  });

  it("preserves independently archived nested children and skips Recycle Bin members during archive cascades", async () => {
    let model = await seedTree();
    model = (
      await apply(model, {
        type: "thread.archive",
        commandId: cid("arch-c-ind"),
        threadId: tid("c"),
      })
    ).model;
    model = (
      await apply(model, {
        type: "thread.archive",
        commandId: cid("arch-parent-2"),
        threadId: tid("coordinator"),
      })
    ).model;

    // Unarchiving b must not reverse independently archived child c.
    const unarchiveB = await apply(model, {
      type: "thread.unarchive",
      commandId: cid("unarch-b-2"),
      threadId: tid("b"),
    });
    expect(unarchiveB.events.map((event) => event.aggregateId)).toEqual(["b"]);
    model = unarchiveB.model;
    expect(thread(model, "c").archivedAt).not.toBeNull();

    // Moving cascaded member a to the Recycle Bin excludes it from parent unarchive.
    model = (
      await apply(model, { type: "thread.delete", commandId: cid("del-a"), threadId: tid("a") })
    ).model;
    const unarchiveCoordinator = await apply(model, {
      type: "thread.unarchive",
      commandId: cid("unarch-coord-2"),
      threadId: tid("coordinator"),
    });
    expect(unarchiveCoordinator.events.map((event) => event.aggregateId)).toEqual([
      "coordinator",
      "d",
    ]);
    expect(thread(unarchiveCoordinator.model, "a").archivedAt).not.toBeNull();
    expect(thread(unarchiveCoordinator.model, "c").archivedAt).not.toBeNull();
  });

  it("refuses new and restored chats on soft-deleted projects while preserving standalone, detach/move recovery and parent rules", async () => {
    const liveProjectId = ProjectId.make("live-project");
    const doomedProjectId = ProjectId.make("doomed-project");
    let model = await seedTree();
    model = (
      await apply(model, {
        type: "project.create",
        commandId: nextCommandId(),
        projectId: liveProjectId,
        title: "Live Project",
        workspaceRoot: "/tmp/live-project",
        createdAt: NOW,
      } as OrchestrationCommand)
    ).model;
    model = (
      await apply(model, {
        type: "project.create",
        commandId: nextCommandId(),
        projectId: doomedProjectId,
        title: "Doomed Project",
        workspaceRoot: "/tmp/doomed-project",
        createdAt: NOW,
      } as OrchestrationCommand)
    ).model;

    // Move member a onto doomedProjectId and member d onto liveProjectId; delete wave then soft-delete doomedProjectId.
    model = (
      await apply(model, {
        type: "thread.meta.update",
        commandId: nextCommandId(),
        threadId: tid("a"),
        projectId: doomedProjectId,
      })
    ).model;
    model = (
      await apply(model, {
        type: "thread.meta.update",
        commandId: nextCommandId(),
        threadId: tid("d"),
        projectId: liveProjectId,
      })
    ).model;
    model = (
      await apply(model, {
        type: "thread.group.delete",
        commandId: cid("del-wave-mixed"),
        groupId: gid("wave"),
      })
    ).model;
    // Historical cleanup: a project whose only thread is already in the Recycle Bin can be deleted without force.
    model = (
      await apply(model, {
        type: "project.delete",
        commandId: cid("del-doomed"),
        projectId: doomedProjectId,
      })
    ).model;

    // Soft-deleted project cannot accept project updates, duplicate deletes, new chats, moves, or restores.
    await refuse(
      model,
      {
        type: "project.meta.update",
        commandId: nextCommandId(),
        projectId: doomedProjectId,
        title: "Zombie",
      },
      "has been deleted",
    );
    await refuse(
      model,
      {
        type: "project.create",
        commandId: nextCommandId(),
        projectId: doomedProjectId,
        title: "Recreated",
        workspaceRoot: "/tmp/doomed-project",
        createdAt: NOW,
      } as OrchestrationCommand,
      "already exists",
    );
    await refuse(
      model,
      {
        type: "project.delete",
        commandId: nextCommandId(),
        projectId: doomedProjectId,
      },
      "has been deleted",
    );
    await refuse(
      model,
      createThread("on-deleted", { projectId: doomedProjectId }),
      "has been deleted",
    );
    await refuse(
      model,
      {
        type: "thread.meta.update",
        commandId: nextCommandId(),
        threadId: tid("d"),
        projectId: doomedProjectId,
      },
      "has been deleted",
    );
    await refuse(
      model,
      {
        type: "thread.restore",
        commandId: nextCommandId(),
        threadId: tid("a"),
      },
      "has been deleted",
    );
    // Atomic group restore refuses when any restored member belongs to a soft-deleted project.
    await refuse(
      model,
      {
        type: "thread.group.restore",
        commandId: nextCommandId(),
        groupId: gid("wave"),
      },
      "has been deleted",
    );
    expect(group(model, "wave").deletedAt).not.toBeNull();

    // Detaching trashed member a to standalone unblocks restoring wave (and preserves b, sub, c).
    model = (
      await apply(model, {
        type: "thread.meta.update",
        commandId: nextCommandId(),
        threadId: tid("a"),
        projectId: null,
      })
    ).model;
    model = (
      await apply(model, {
        type: "thread.group.restore",
        commandId: cid("restore-wave-after-detach"),
        groupId: gid("wave"),
      })
    ).model;
    expect(group(model, "wave").deletedAt).toBeNull();
    expect(thread(model, "a")).toMatchObject({ deletedAt: null, projectId: null, groupId: "wave" });

    // Standalone create/restore still succeeds even when another project is soft-deleted.
    model = (await apply(model, createThread("standalone-chat", { projectId: null }))).model;
    model = (
      await apply(model, {
        type: "thread.delete",
        commandId: nextCommandId(),
        threadId: tid("standalone-chat"),
      })
    ).model;
    model = (
      await apply(model, {
        type: "thread.restore",
        commandId: nextCommandId(),
        threadId: tid("standalone-chat"),
      })
    ).model;
    expect(thread(model, "standalone-chat")).toMatchObject({ deletedAt: null, projectId: null });

    // Force-deleting coordinator's project deletes coordinator and its group; parent rules stay enforced.
    model = (
      await apply(model, {
        type: "project.delete",
        commandId: cid("force-del-main"),
        projectId: ProjectId.make("project"),
        force: true,
      })
    ).model;
    // Parent restore is refused because coordinator's project is soft-deleted.
    await refuse(
      model,
      {
        type: "thread.restore",
        commandId: nextCommandId(),
        threadId: tid("coordinator"),
      },
      "has been deleted",
    );
    // Group restore still requires a live parent first.
    await refuse(
      model,
      {
        type: "thread.group.restore",
        commandId: nextCommandId(),
        groupId: gid("other"),
      },
      "Restore the parent chat first.",
    );
    // Restoring live-project member d whose deleted parent belonged to a deleted project detaches d to top level.
    model = (
      await apply(model, {
        type: "thread.restore",
        commandId: cid("restore-d-orphan"),
        threadId: tid("d"),
      })
    ).model;
    expect(thread(model, "d")).toMatchObject({
      deletedAt: null,
      projectId: liveProjectId,
      groupId: null,
    });
    // Moving coordinator itself to liveProjectId still refuses atomic subtree restore while cascaded members b/c remain on soft-deleted project.
    model = (
      await apply(model, {
        type: "thread.meta.update",
        commandId: nextCommandId(),
        threadId: tid("coordinator"),
        projectId: liveProjectId,
      })
    ).model;
    await refuse(
      model,
      {
        type: "thread.restore",
        commandId: nextCommandId(),
        threadId: tid("coordinator"),
      },
      "has been deleted",
    );
    for (const id of ["b", "c"]) {
      model = (
        await apply(model, {
          type: "thread.meta.update",
          commandId: nextCommandId(),
          threadId: tid(id),
          projectId: liveProjectId,
        })
      ).model;
    }
    model = (
      await apply(model, {
        type: "thread.restore",
        commandId: cid("restore-coordinator-moved"),
        threadId: tid("coordinator"),
      })
    ).model;
    for (const id of ["coordinator", "a", "b", "c"]) {
      expect(thread(model, id).deletedAt).toBeNull();
    }

    // Legacy live/archived thread still pointing at a soft-deleted project cannot duplicate, fork, or unarchive,
    // but can still be cleaned up via thread.delete or detached/moved off the deleted project.
    const legacyModel: OrchestrationReadModel = {
      ...model,
      threads: [
        ...model.threads,
        {
          ...thread(model, "d"),
          id: tid("legacy-live"),
          projectId: doomedProjectId,
          groupId: null,
          deletedAt: null,
          archivedAt: null,
        },
        {
          ...thread(model, "d"),
          id: tid("legacy-archived"),
          projectId: doomedProjectId,
          groupId: null,
          deletedAt: null,
          archivedAt: NOW,
        },
      ],
    };
    await refuse(
      legacyModel,
      {
        type: "thread.duplicate",
        commandId: nextCommandId(),
        sourceThreadId: tid("legacy-live"),
        targetThreadId: tid("legacy-copy"),
        title: "copy",
        createdAt: NOW,
      },
      "has been deleted",
    );
    await refuse(
      legacyModel,
      {
        type: "thread.fork.commit",
        commandId: nextCommandId(),
        sourceThreadId: tid("legacy-live"),
        targetThreadId: tid("legacy-fork"),
        sourceVersion: legacyModel.snapshotSequence,
        title: "fork",
        createdAt: NOW,
        session: {
          threadId: tid("legacy-fork"),
          status: "stopped",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        },
      },
      "has been deleted",
    );
    await refuse(
      legacyModel,
      {
        type: "thread.unarchive",
        commandId: nextCommandId(),
        threadId: tid("legacy-archived"),
      },
      "has been deleted",
    );
    // Historical cleanup via thread.delete still succeeds on a legacy thread attached to a soft-deleted project.
    const cleaned = await apply(legacyModel, {
      type: "thread.delete",
      commandId: nextCommandId(),
      threadId: tid("legacy-live"),
    });
    expect(thread(cleaned.model, "legacy-live").deletedAt).not.toBeNull();
  });

  it("enforces per-owner title uniqueness and the nesting depth bound", async () => {
    let model = await seedTree();
    await refuse(model, createGroup("dup", "coordinator", "wave"));
    let owner = "coordinator";
    for (let depth = 1; depth <= MAX_THREAD_GROUP_DEPTH; depth += 1) {
      model = (await apply(model, createGroup(`g${depth}`, owner))).model;
      model = (await apply(model, createThread(`t${depth}`, { groupId: gid(`g${depth}`) }))).model;
      owner = `t${depth}`;
    }
    await refuse(model, createGroup("too-deep", owner));
    await refuse(
      model,
      createThread("too-deep-worker", {
        defaultGroupId: gid("too-deep"),
        provenance: { ...MCP_PROVENANCE, originThreadId: tid(owner) },
      }),
      "levels deep",
    );
  });

  it("refuses new turns on a chat in the Recycle Bin", async () => {
    const model = (
      await apply(await seedTree(), {
        type: "thread.group.delete",
        commandId: cid("dw"),
        groupId: gid("wave"),
      })
    ).model;
    await refuse(model, {
      type: "thread.turn.start",
      commandId: nextCommandId(),
      threadId: tid("a"),
      message: { messageId: "m1" as never, role: "user", text: "hi", attachments: [] },
      runtimeMode: "approval-required",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: NOW,
    } as OrchestrationCommand);
  });

  it("lets a person correct the label without touching provenance", async () => {
    const { model } = await apply(await seedTree(), {
      type: "thread.metadata.update",
      commandId: nextCommandId(),
      threadId: tid("a"),
      originClassification: "human",
      description: "Audit the relay",
    });
    expect(thread(model, "a")).toMatchObject({
      origin: { classification: "human", source: "user" },
      description: "Audit the relay",
      provenance: { creationPath: "mcp-launch", originThreadId: "coordinator" },
    });
  });

  it("copies neither membership nor groups to a duplicate", async () => {
    const { model } = await apply(await seedTree(), {
      type: "thread.duplicate",
      commandId: nextCommandId(),
      sourceThreadId: tid("b"),
      targetThreadId: tid("b-copy"),
      title: "copy",
      createdAt: NOW,
    });
    expect(thread(model, "b-copy").groupId ?? null).toBeNull();
    expect(thread(model, "b-copy").provenance).toMatchObject({
      creationPath: "duplicate",
      originThreadId: "b",
    });
    expect(model.threadGroups!.some((entry) => entry.ownerThreadId === "b-copy")).toBe(false);
  });
});
