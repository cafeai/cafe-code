// The scoped fixture creates and retires its own temporary database directory.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import fs from "node:fs";
import os from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import path from "node:path";

import {
  CommandId,
  EventId,
  MessageId,
  ProviderInstanceId,
  ThreadGroupId,
  ThreadId,
  TurnId,
  SubagentRuntimeId,
  type OrchestrationCommand,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";

import { ServerConfig } from "../../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { makeSqlitePersistenceLive } from "../../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolverLive } from "../../project/Layers/RepositoryIdentityResolver.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";

/** Isolated SQLite/Node services only: no providers, binaries, profiles or inference. */
async function openSystem(baseDir: string) {
  const layer = Layer.mergeAll(
    OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
    ),
    OrchestrationProjectionSnapshotQueryLive,
  ).pipe(
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(RepositoryIdentityResolverLive),
    Layer.provideMerge(makeSqlitePersistenceLive(path.join(baseDir, "groups.sqlite"))),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(layer);
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const query = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
  return {
    dispatch: (command: OrchestrationCommand) => runtime.runPromise(engine.dispatch(command)),
    read: <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient | never>) =>
      runtime.runPromise(effect as Effect.Effect<A, E>),
    retire: (threadId: ThreadId) =>
      runtime.runPromise(engine.retireThreadForHardDelete({ threadId })),
    purge: (threadId: ThreadId) => runtime.runPromise(engine.purgeHardDeletedThread({ threadId })),
    query,
    dispose: () => runtime.dispose(),
  };
}

const now = "2026-11-10T00:00:00.000Z";
let counter = 0;
const create = (
  id: string,
  extra: Partial<Extract<OrchestrationCommand, { type: "thread.create" }>> = {},
): OrchestrationCommand => ({
  type: "thread.create",
  commandId: CommandId.make(`create-${id}-${++counter}`),
  threadId: ThreadId.make(id),
  projectId: null,
  title: id,
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "synthetic" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  createdAt: now,
  ...extra,
});

describe("thread group projections", () => {
  it("serializes competing first workers, retains one receipt per create and reuses the group after reopening", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "cafe-worker-placement-"));
    const owner = ThreadId.make("parent");
    const worker = (id: string) =>
      create(id, {
        defaultGroupId: ThreadGroupId.make(`candidate-${id}`),
        provenance: { creationPath: "mcp-launch", originThreadId: owner, recordedAt: now },
      });
    try {
      let system = await openSystem(baseDir);
      let groupId: ThreadGroupId;
      try {
        const start = await system.dispatch(create(owner));
        const first = worker("a");
        const [a, b] = await Promise.all([system.dispatch(first), system.dispatch(worker("b"))]);
        // Exactly one transaction also creates the group. The reported
        // sequence always identifies the child, never just the new group.
        expect([a.sequence, b.sequence].toSorted((x, y) => x - y)).toEqual([
          start.sequence + 2,
          start.sequence + 3,
        ]);
        expect(await system.dispatch(first)).toEqual(a);
        const shell = await system.read(system.query.getShellSnapshot());
        const groups = shell.threads.find((entry) => entry.id === owner)?.ownedGroups;
        expect(groups).toHaveLength(1);
        groupId = groups![0]!.id;
        expect(groups![0]?.title).toBe("Agents");
        for (const id of ["a", "b"]) {
          expect(shell.threads.find((entry) => entry.id === id)?.groupId).toBe(groupId);
        }
      } finally {
        await system.dispose();
      }
      system = await openSystem(baseDir);
      try {
        await system.dispatch(worker("c"));
        const organization = await system.read(system.query.getThreadOrganization!(null));
        expect(organization.groups).toHaveLength(1);
        expect(organization.threads.get("c")?.groupId).toBe(groupId);
        await system.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("trash-parent"),
          threadId: owner,
        });
        const trash = await system.read(system.query.getDeletedShellSnapshot());
        expect(trash.threads.map((entry) => entry.id).toSorted()).toEqual([
          "a",
          "b",
          "c",
          "parent",
        ]);
        await expect(system.dispatch(worker("late"))).rejects.toThrow();
      } finally {
        await system.dispose();
      }
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("projects groups/metadata to SQL, rebuilds the engine model and purges on hard delete", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "cafe-thread-groups-"));
    try {
      let system = await openSystem(baseDir);
      try {
        await system.dispatch(create("owner"));
        await system.dispatch({
          type: "thread.group.create",
          commandId: CommandId.make("group"),
          groupId: ThreadGroupId.make("wave"),
          ownerThreadId: ThreadId.make("owner"),
          title: "Wave",
          description: "Audit workers",
          provenance: {
            creationPath: "mcp-launch",
            attribution: "launch-claim",
            launchThreadId: ThreadId.make("owner"),
            recordedAt: now,
          },
          createdAt: now,
        });
        await system.dispatch(
          create("worker", {
            description: "Check relay PoW",
            provenance: {
              creationPath: "mcp-launch",
              originThreadId: ThreadId.make("owner"),
              recordedAt: now,
            },
          }),
        );

        const workerId = ThreadId.make("worker");
        const turnId = TurnId.make("existing-root");
        const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000111");
        await system.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("running-session"),
          threadId: workerId,
          createdAt: now,
          session: {
            threadId: workerId,
            status: "running",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: turnId,
            subagentRuntimeId: runtimeId,
            lastError: null,
            updatedAt: now,
          },
        });
        await system.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.make("existing-transcript"),
          threadId: workerId,
          messageId: MessageId.make("streaming-reply"),
          turnId,
          delta: "Still working",
          createdAt: now,
        });
        await system.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("existing-child"),
          threadId: workerId,
          createdAt: now,
          activity: {
            id: EventId.make("child-start"),
            kind: "task.started",
            tone: "info",
            summary: "Child working",
            turnId,
            createdAt: now,
            payload: {
              taskId: "child",
              subagent: { threadId: "child", runtimeId, status: "active" },
            },
          },
        });
        const before = Option.getOrThrow(
          await system.read(system.query.getThreadDetailById(workerId)),
        );
        const beforeShell = Option.getOrThrow(
          await system.read(system.query.getThreadShellById(workerId)),
        );
        expect(beforeShell.liveWork).toMatchObject({ runtimeId, agentCount: 1 });
        const move = {
          type: "thread.metadata.update" as const,
          commandId: CommandId.make("move-existing"),
          threadId: workerId,
          groupId: ThreadGroupId.make("wave"),
        };
        const receipt = await system.dispatch(move);
        expect(await system.dispatch(move)).toEqual(receipt);
        expect(
          Option.getOrThrow(await system.read(system.query.getThreadDetailById(workerId))),
        ).toEqual({ ...before, groupId: "wave" });
        expect(
          Option.getOrThrow(await system.read(system.query.getThreadShellById(workerId))),
        ).toEqual({ ...beforeShell, groupId: "wave" });
        await system.dispatch({
          ...move,
          commandId: CommandId.make("detach-existing"),
          groupId: null,
        });
        expect(
          Option.getOrThrow(await system.read(system.query.getThreadDetailById(workerId))),
        ).toEqual(before);
        await system.dispatch({ ...move, commandId: CommandId.make("regroup-existing") });

        const shell = await system.read(system.query.getShellSnapshot());
        const owner = shell.threads.find((thread) => thread.id === "owner")!;
        const worker = shell.threads.find((thread) => thread.id === "worker")!;
        expect(owner.ownedGroups).toEqual([{ id: "wave", title: "Wave", createdAt: now }]);
        expect(worker).toMatchObject({
          groupId: "wave",
          origin: { classification: "agent", source: "recorded" },
        });
        // Shells stay compact: no description text.
        expect(JSON.stringify(shell)).not.toContain("Check relay PoW");
        const detail = Option.getOrThrow(
          await system.read(system.query.getThreadDetailById(ThreadId.make("worker"))),
        );
        expect(detail).toMatchObject({
          description: "Check relay PoW",
          provenance: { creationPath: "mcp-launch", originThreadId: "owner" },
        });

        await system.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("correct-origin"),
          threadId: workerId,
          originClassification: "human",
        });
        expect(
          Option.getOrThrow(await system.read(system.query.getThreadShellById(workerId))),
        ).toMatchObject({
          groupId: "wave",
          origin: { classification: "human", source: "user" },
          liveWork: { agentCount: 1 },
        });

        await system.dispatch({
          type: "thread.group.delete",
          commandId: CommandId.make("delete-wave"),
          groupId: ThreadGroupId.make("wave"),
        });
        const deleted = await system.read(system.query.getDeletedShellSnapshot());
        expect(deleted.deletedThreadGroups?.map((group) => group.id)).toEqual(["wave"]);
        expect(deleted.threads.map((thread) => thread.id)).toEqual(["worker"]);
        // Both sides of the Trash relationship must survive schema decoding.
        // The command identity distinguishes repeats within one millisecond.
        expect(deleted.deletedThreadGroups?.[0]?.deletionId).toBe("delete-wave");
        expect(deleted.threads[0]?.deletionId).toBe("delete-wave");
      } finally {
        await system.dispose();
      }

      // A fresh process rebuilds the command read model from SQL, including
      // the deleted group's exact incarnation, so restore still works.
      system = await openSystem(baseDir);
      try {
        await system.dispatch({
          type: "thread.group.restore",
          commandId: CommandId.make("restore-wave"),
          groupId: ThreadGroupId.make("wave"),
        });
        const shell = await system.read(system.query.getShellSnapshot());
        expect(shell.threads.find((thread) => thread.id === "worker")).toMatchObject({
          groupId: "wave",
          origin: { classification: "human", source: "user" },
        });
        expect(shell.threads.find((thread) => thread.id === "worker")).not.toHaveProperty(
          "deletionId",
        );
        const restored = Option.getOrThrow(
          await system.read(system.query.getThreadDetailById(ThreadId.make("worker"))),
        );
        expect(restored.provenance).toMatchObject({
          creationPath: "mcp-launch",
          originThreadId: "owner",
        });
        expect(restored.messages.map((message) => message.text)).toEqual(["Still working"]);

        // Hard delete of the owner removes its groups and returns members to
        // top level instead of orphaning them beneath a missing group.
        await system.retire(ThreadId.make("owner"));
        await expect(
          system.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("move-after-parent-retirement"),
            threadId: ThreadId.make("worker"),
            groupId: ThreadGroupId.make("wave"),
          }),
        ).rejects.toThrow();
        await system.purge(ThreadId.make("owner"));
        const organization = await system.read(system.query.getThreadOrganization!(null));
        expect(organization.groups).toEqual([]);
        expect(organization.threads.get("worker")?.groupId).toBeNull();
      } finally {
        await system.dispose();
      }
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("keeps parent receipts after the last leaf is gone and replays the final group purge", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "cafe-group-purge-"));
    const groupId = ThreadGroupId.make("reviewed");
    const owner = ThreadId.make("owner");
    const leaf = ThreadId.make("leaf");
    const survivor = ThreadId.make("earlier-trash");
    const trash = {
      type: "thread.group.delete",
      commandId: CommandId.make("first-trash"),
      groupId,
    } as const;
    const undo = {
      type: "thread.group.restore",
      commandId: CommandId.make("first-undo"),
      groupId,
    } as const;
    const again = { ...trash, commandId: CommandId.make("second-trash") };
    const purge = {
      type: "thread.group.purge",
      commandId: CommandId.make("finish-group"),
      groupId,
      expectedDeletionId: again.commandId,
    } as const;
    try {
      let system = await openSystem(baseDir);
      let result: { sequence: number };
      try {
        await system.dispatch(create(owner));
        await system.dispatch({
          type: "thread.group.create",
          commandId: CommandId.make("create-group"),
          groupId,
          ownerThreadId: owner,
          title: "Workers",
          provenance: { creationPath: "mcp-launch", attribution: "launch-claim", recordedAt: now },
          createdAt: now,
        });
        await system.dispatch(create(survivor, { groupId }));
        await system.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("independent"),
          threadId: survivor,
        });
        await system.dispatch(create(leaf, { groupId }));
        const trashAck = await system.dispatch(trash);
        const undoAck = await system.dispatch(undo);
        const againAck = await system.dispatch(again);

        // The engine already hides a retired leaf. The SQL member still
        // exists until purge finishes and must block removal of the shell.
        await system.retire(leaf);
        await expect(
          system.dispatch({ ...purge, commandId: CommandId.make("too-early") }),
        ).rejects.toThrow();
        const pending = await system.read(system.query.getThreadOrganization!(null));
        expect(pending.groups[0]?.deletionId).toBe(again.commandId);
        expect(pending.threads.get(survivor)?.groupId).toBe(groupId);
        await system.purge(leaf);
        // Old commands still resolve their original receipts. In particular
        // the first Undo cannot be re-admitted against the second deletion.
        expect(await system.dispatch(trash)).toEqual(trashAck);
        expect(await system.dispatch(undo)).toEqual(undoAck);
        expect(await system.dispatch(again)).toEqual(againAck);
        result = await system.dispatch(purge);
        const after = await system.read(system.query.getThreadOrganization!(null));
        expect(after.groups).toEqual([]);
        expect(after.threads.get(survivor)).toMatchObject({
          groupId: null,
          deletionId: "independent",
        });

        // Rebuild organization from the retained event streams. The leaf's
        // entire stream is now gone. The owner's purge must still be enough.
        await system.read(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DELETE FROM projection_thread_metadata`;
            yield* sql`UPDATE projection_state SET last_applied_sequence = 0 WHERE projector = 'projection.threads'`;
          }),
        );
      } finally {
        await system.dispose();
      }
      system = await openSystem(baseDir);
      try {
        expect(await system.dispatch(purge)).toEqual(result);
        const replayed = await system.read(system.query.getThreadOrganization!(null));
        expect(replayed.groups).toEqual([]);
        expect(replayed.threads.get(survivor)).toMatchObject({
          groupId: null,
          deletionId: "independent",
        });
        await expect(
          system.dispatch({ ...undo, commandId: CommandId.make("undo-purged") }),
        ).rejects.toThrow();
        await system.dispatch({
          type: "thread.restore",
          commandId: CommandId.make("recover-independent"),
          threadId: survivor,
        });
        const shell = await system.read(system.query.getShellSnapshot());
        expect(shell.threads.map((thread) => thread.id).toSorted()).toEqual([survivor, owner]);
        expect(shell.threads.find((thread) => thread.id === survivor)?.groupId ?? null).toBeNull();
      } finally {
        await system.dispose();
      }
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
