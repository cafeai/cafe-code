import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import { fileURLToPath } from "node:url";
import type { Worker } from "node:worker_threads";
import * as Fiber from "effect/Fiber";
import {
  type BehaviorRequest,
  BehaviorCatalog,
  type BehaviorTarget,
  ThreadId,
} from "@cafecode/contracts";
import { pluginZip } from "@cafecode/shared/test/pluginZip";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { expect, it } from "vitest";

import { SqlitePersistenceTest } from "../persistence/Sqlite.test.fixture.ts";
import {
  behaviorCatalogFor,
  makeBehaviorPlugins,
  type BehaviorPluginsShape,
} from "./BehaviorPlugins.ts";
import { behaviorDigest } from "./package.ts";
import { behaviorWasmFixture } from "./wasm.test.fixture.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const validCatalog = Schema.is(BehaviorCatalog);
const owner = Effect.succeed(true);
const denied = Effect.succeed(false);
const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
      Effect.provide(SqlitePersistenceTest),
    ),
  );

const example = (id: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFile(
      fileURLToPath(new URL(`../../../../docs/examples/${id}.cafe-plugin.zip`, import.meta.url)),
    ),
  ).pipe(Effect.provide(NodeServices.layer));
const inbox = example("review-inbox");
const counter = example("turn-counter");
const threadId = ThreadId.make("workspace");
const other = ThreadId.make("elsewhere");
const current = (svc: BehaviorPluginsShape, id: string): BehaviorTarget => {
  const entry = svc.current().entries.find((e) => e.plugin.id === id)!;
  expect(entry.enabled).toBe(true);
  return { id, digest: entry.digest, activationId: entry.activationId! };
};
const save = (svc: BehaviorPluginsShape, request: BehaviorRequest) =>
  svc.manage({ ...request, runtime: 1 }, owner).pipe(
    Effect.map((result) => {
      expect(result).toMatchObject({ kind: "saved" });
    }),
  );
function pkg(zip: Uint8Array) {
  return { digest: behaviorDigest(zip), archiveBase64: Buffer.from(zip).toString("base64") };
}
const enable = (svc: BehaviorPluginsShape, id: string, zip: Uint8Array) =>
  Effect.gen(function* () {
    const { digest, archiveBase64 } = pkg(zip);
    yield* save(svc, {
      kind: "install",
      digest,
      archiveBase64,
      generation: svc.current().generation,
    });
    yield* save(svc, { kind: "enable", id, digest, generation: svc.current().generation });
    return current(svc, id);
  });
function setup(sql: SqlClient.SqlClient) {
  const start = (
    thread: ThreadId,
    turn: string | null,
    state = "running",
  ) => sql`INSERT INTO projection_turns
    (thread_id,turn_id,state,requested_at,checkpoint_files_json) VALUES (${thread},${turn},${state},'2026-01-01','[]')`;
  const set = (thread: ThreadId, turn: string, state: string) => sql`UPDATE projection_turns
    SET state=${state} WHERE thread_id=${thread} AND turn_id=${turn}`;
  const finish = (thread: ThreadId, turn: string) =>
    Effect.andThen(start(thread, turn), set(thread, turn, "completed"));
  const threads = sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at) VALUES
    (${threadId},NULL,'Private title','2026-01-01','2026-01-01'),
    (${other},NULL,'Other title','2026-01-01','2026-01-01')`;
  return { threads, start, set, finish };
}

it("shares a ZIP collection, rejects stale dismissals and resumes across a server reload", () =>
  run(
    Effect.gen(function* () {
      const service = yield* makeBehaviorPlugins;
      const sql = yield* SqlClient.SqlClient;
      const { threads, start, set, finish } = setup(sql);
      yield* threads;
      yield* finish(other, "historical");
      expect(yield* sql`SELECT * FROM behavior_plugin_feed`).toEqual([]);
      const target = yield* enable(service, "review-inbox", yield* inbox);
      const read = service.read(target, owner);
      // Copies created by fork/revert and unnamed placeholder updates stay quiet.
      yield* start(threadId, "copy", "completed");
      yield* start(threadId, null);
      yield* sql`UPDATE projection_turns SET state='completed' WHERE turn_id IS NULL`;
      yield* start(threadId, "one", "pending");
      yield* set(threadId, "one", "running");
      yield* set(threadId, "one", "completed");
      yield* set(threadId, "one", "error");
      yield* service.pump;
      expect(yield* read).toEqual({
        ...target,
        version: 2,
        halted: false,
        gaps: 0,
        blocks: [],
        collections: [
          { id: "results", evictions: 0, rows: [{ threadId, sequence: 1, outcome: "error" }] },
        ],
      });
      expect(yield* service.read(target, denied)).toBeNull();
      const dismiss = {
        ...target,
        kind: "dismiss",
        threadId,
        collectionId: "results",
        rowSequence: 1,
      } as const;
      expect(yield* service.invoke(dismiss, denied)).toEqual("forbidden");
      yield* sql`UPDATE projection_threads SET archived_at='now' WHERE thread_id=${threadId}`;
      expect((yield* read)?.collections[0]?.rows).toEqual([]);
      expect(yield* service.invoke(dismiss, owner)).toEqual("changed");
      yield* sql`UPDATE projection_threads SET archived_at=NULL WHERE thread_id=${threadId}`;
      yield* set(threadId, "one", "running");
      yield* service.pump;
      expect((yield* read)?.collections[0]?.rows).toEqual([]);
      yield* set(threadId, "one", "completed");
      yield* service.pump;
      expect(yield* service.invoke(dismiss, owner)).toEqual("changed");
      expect(yield* service.invoke({ ...dismiss, rowSequence: 3 }, owner)).toEqual("ok");
      yield* finish(threadId, "two");
      yield* service.pump;
      expect(yield* service.invoke({ ...dismiss, rowSequence: 3 }, owner)).toEqual("changed");
      const restart = yield* makeBehaviorPlugins;
      const renewed = current(restart, target.id);
      expect(yield* restart.read(target, owner)).toBeNull();
      expect(yield* restart.read(renewed, owner)).toMatchObject({
        version: 6,
        collections: [{ rows: [{ threadId, sequence: 4 }] }],
      });
      expect(encode(yield* restart.read(renewed, owner))).not.toMatch(/Private title|one|two/);
    }),
  ));

it("rolls back event writes, purges deleted threads, advances over holes and fences reactivation", () =>
  run(
    Effect.gen(function* () {
      const service = yield* makeBehaviorPlugins;
      const sql = yield* SqlClient.SqlClient;
      const { threads, finish } = setup(sql);
      yield* threads;
      const target = yield* enable(service, "review-inbox", yield* inbox);
      yield* sql
        .withTransaction(finish(other, "rolled-back").pipe(Effect.andThen(Effect.fail("rollback"))))
        .pipe(Effect.ignore);
      yield* finish(threadId, "one");
      yield* service.pump;
      yield* finish(threadId, "two");
      yield* sql`INSERT INTO hard_deleted_threads VALUES (${threadId},'deleted')`;
      yield* service.pump;
      expect(yield* sql`SELECT * FROM behavior_plugin_items`).toEqual([]);
      expect(yield* sql`SELECT * FROM behavior_plugin_feed`).toEqual([]);
      yield* finish(other, "three");
      yield* service.pump;
      expect(yield* service.read(target, owner)).toMatchObject({
        gaps: 0,
        collections: [{ rows: [{ threadId: other, sequence: 3 }] }],
      });
      const identity = { id: target.id, digest: target.digest };
      yield* save(service, { kind: "disable", generation: 2, ...identity });
      yield* finish(other, "disabled");
      expect(yield* service.read(target, owner)).toBeNull();
      expect(yield* sql`SELECT * FROM behavior_plugin_feed`).toEqual([]);
      yield* save(service, { kind: "enable", generation: 3, ...identity });
      const next = current(service, target.id);
      expect(yield* service.read(next, owner)).toMatchObject({
        gaps: 1,
        collections: [{ rows: [] }],
      });
      yield* save(service, { kind: "remove", generation: 4, ...identity });
      expect(yield* sql`SELECT * FROM behavior_plugin_state`).toEqual([]);
    }),
  ));

it("pauses a dormant observer during a downgrade and delivers one recovery gap across restarts", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* makeBehaviorPlugins;
      const { threads, finish } = setup(sql);
      yield* threads;
      const archive = yield* counter;
      const first = yield* enable(service, "turn-counter", archive);
      yield* finish(threadId, "one");
      yield* service.pump;
      const switchDecoder = (bytes: Uint8Array) => sql`UPDATE behavior_plugin_revisions
    SET archive=${bytes},digest=${behaviorDigest(bytes)},grant_digest=${behaviorDigest(bytes)} WHERE plugin_id=${first.id}`;
      // Stand in for the same on-disk package as seen by a decoder that does
      // not know its API. The original state is still keyed by the real digest.
      yield* switchDecoder(pluginZip({ "manifest.json": { id: first.id, format: 3, hostApi: 2 } }));
      expect((yield* makeBehaviorPlugins).current().suspended?.[0]?.granted).toBe(true);
      yield* finish(other, "dormant");
      expect(yield* sql`SELECT * FROM behavior_plugin_feed`).toHaveLength(0);
      yield* switchDecoder(archive);
      yield* makeBehaviorPlugins;
      yield* finish(other, "two");
      const restarted = yield* makeBehaviorPlugins;
      yield* restarted.pump;
      const read = restarted.read(current(restarted, first.id), owner);
      expect((yield* read)?.gaps).toBe(1);
      expect(
        yield* sql`SELECT cursor,program_state,pending_gap FROM behavior_plugin_state`,
      ).toEqual([{ cursor: 2, program_state: "1", pending_gap: 0 }]);
    }),
  ));

it("coalesces updates for a stalled view and preserves the latest cursor across a collection upgrade", () =>
  run(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* makeBehaviorPlugins;
        const sql = yield* SqlClient.SqlClient;
        const { threads, finish } = setup(sql);
        yield* threads;
        const target = yield* enable(service, "review-inbox", yield* inbox);
        const pull = yield* Stream.toPull(service.watch(target, owner));
        expect((yield* pull)[0]?.version).toBe(1);
        // A connected client has stopped reading. The server should retain a
        // single invalidation, regardless of page count and delivery latency.
        for (let i = 0; i < 12; i++) {
          yield* finish(i % 2 ? other : threadId, "event-" + i);
          yield* service.pump;
        }
        expect(yield* pull).toEqual([yield* service.read(target, owner)]);
        const smaller = pluginZip({
          "manifest.json": {
            format: 3,
            hostApi: 1,
            id: "review-inbox",
            name: "Review",
            version: "2.0.0",
            capabilities: ["commands.register", "panels.open", "turns.observe"],
            contributes: {
              commands: { api: 1, file: "commands.json" },
              panels: { api: 1, file: "panels.json" },
              collections: { api: 1, file: "lists.json" },
            },
          },
          "commands.json": [
            { id: "show", title: "Show", action: { kind: "openPanel", panelId: "inbox" } },
          ],
          "panels.json": [
            {
              id: "inbox",
              title: "Review",
              scope: "workspace",
              blocks: [{ type: "collection", collectionId: "results" }],
            },
          ],
          "lists.json": [
            {
              id: "results",
              api: 1,
              on: { completed: "upsert", error: "upsert", interrupted: "drop" },
              limit: 1,
              dismiss: "done",
            },
          ],
        });
        yield* finish(threadId, "pending");
        yield* save(service, {
          kind: "replaceActive",
          generation: 2,
          previousDigest: target.digest,
          ...pkg(smaller),
        });
        expect(yield* pull).toEqual([null]);
        const live = current(service, target.id);
        expect(yield* service.read(live, owner)).toMatchObject({
          gaps: 0,
          collections: [{ evictions: 1, rows: [{ threadId: other, sequence: 12 }] }],
        });
        yield* service.pump;
        expect(yield* service.read(live, owner)).toMatchObject({
          gaps: 0,
          collections: [{ evictions: 2, rows: [{ threadId, sequence: 13 }] }],
        });
      }),
    ),
  ));

it("reports a retention gap and starts a later observer at the head", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* makeBehaviorPlugins;
      const { threads, finish } = setup(sql);
      yield* threads;
      const target = yield* enable(service, "review-inbox", yield* inbox);
      yield* finish(threadId, "first");
      yield* sql`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4097)
    INSERT INTO behavior_plugin_feed(thread_id,turn_id,outcome) SELECT ${other},'gap-'||i,'interrupted' FROM n`;
      expect(yield* sql`SELECT count(*) AS size FROM behavior_plugin_feed`).toEqual([
        { size: 4096 },
      ]);
      const program = yield* enable(service, "turn-counter", yield* counter);
      yield* service.pump;
      expect(yield* service.read(target, owner)).toMatchObject({
        gaps: 1,
        collections: [{ rows: [] }],
      });
      expect((yield* service.read(program, owner))?.version).toBe(1);
      yield* finish(other, "later");
      yield* service.pump;
      const view = yield* service.read(program, owner);
      expect(view?.version).toEqual(2);
      expect(encode(view?.blocks)).toContain("1");
      const reset = { ...program, kind: "invoke", version: 2, commandId: "reset" } as const;
      expect(yield* service.invoke({ ...reset, commandId: "show" }, owner)).toEqual("forbidden");
      expect(yield* service.invoke(reset, owner)).toEqual("ok");
      expect(yield* service.invoke(reset, owner)).toEqual("changed");
      expect(encode((yield* service.read(program, owner))?.blocks)).toContain("0");
    }),
  ));

function program(
  mode:
    | "success"
    | "command-loop"
    | "command-trap"
    | "event-trap"
    | "migrate-trap"
    | "migrate-loop"
    | "trap",
  stateVersion = 1,
) {
  return pluginZip({
    "manifest.json": {
      format: 3,
      hostApi: 1,
      id: "test-code",
      version: "1.0.0",
      name: "Test code",
      capabilities: ["program.run", "turns.observe", "commands.register", "panels.open"],
      contributes: {
        commands: { api: 1, file: "commands.json" },
        panels: { api: 1, file: "panels.json" },
        program: { api: 1, stateVersion, file: "test.wasm", events: ["turn.settled"] },
      },
    },
    "commands.json": [
      { id: "show", title: "Show", action: { kind: "openPanel", panelId: "status" } },
      { id: "work", title: "Run", action: { kind: "invoke" } },
    ],
    "panels.json": [
      { id: "status", title: "Status", scope: "workspace", blocks: [{ type: "program" }] },
    ],
    "test.wasm": behaviorWasmFixture({ mode }),
  });
}

it("revokes a running handler, rejects a duplicate click and never blocks a neighbor's writes", () =>
  run(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* makeBehaviorPlugins;
        const target = yield* enable(service, "test-code", program("command-loop"));
        const neighbor = yield* enable(service, "review-inbox", yield* inbox);
        const sql = yield* SqlClient.SqlClient;
        const { threads, finish } = setup(sql);
        yield* threads;
        const started = Promise.withResolvers<void>();
        const exited = Promise.withResolvers<number>();
        const observe = (worker: Worker) => {
          if (worker.threadName !== "cafe-behavior") return;
          worker.once("online", () => started.resolve());
          worker.once("exit", (code) => exited.resolve(code));
        };
        process.on("worker", observe);
        try {
          const command = { ...target, kind: "invoke", version: 1, commandId: "work" } as const;
          const pending = yield* Effect.forkScoped(service.invoke(command, owner));
          yield* Effect.promise(() => started.promise);
          expect(yield* service.invoke(command, owner)).toBe("busy");
          yield* finish(threadId, "concurrent");
          yield* save(service, {
            kind: "disable",
            generation: 4,
            id: target.id,
            digest: target.digest,
          });
          expect(yield* Fiber.join(pending)).toBe("failed");
          expect(yield* Effect.promise(() => exited.promise)).toBe(1);
          yield* service.pump;
          expect(yield* service.read(target, owner)).toBeNull();
          expect(yield* service.read(neighbor, owner)).toMatchObject({
            collections: [{ rows: [{ threadId }] }],
          });
          expect(
            yield* sql`SELECT cursor,halted FROM behavior_plugin_state WHERE plugin_id='test-code'`,
          ).toEqual([{ cursor: 0, halted: 0 }]);
        } finally {
          process.off("worker", observe);
        }
      }),
    ),
  ));

it("lets recovery preempt a blocked migration without publishing stale approval", () =>
  run(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* makeBehaviorPlugins;
        const target = yield* enable(service, "test-code", program("success"));
        const started = Promise.withResolvers<void>();
        let exited = false;
        const observe = (worker: Worker) => {
          if (worker.threadName !== "cafe-behavior") return;
          worker.once("online", () => started.resolve());
          worker.once("exit", () => {
            exited = true;
          });
        };
        process.on("worker", observe);
        try {
          const pending = yield* Effect.forkScoped(
            service.manage(
              {
                kind: "replaceActive",
                generation: 2,
                runtime: 1,
                previousDigest: target.digest,
                ...pkg(program("migrate-loop", 2)),
              },
              owner,
            ),
          );
          yield* Effect.promise(() => started.promise);
          let preempted = false;
          const recovery = yield* service.manage(
            { kind: "disableAll", generation: 2, runtime: 1 },
            Effect.sync(() => {
              preempted = !exited;
              return true;
            }),
          );
          expect(preempted).toBe(true);
          expect(recovery.kind).toBe("saved");
          expect((yield* Fiber.join(pending)).kind).toBe("error");
          expect(service.current()).toMatchObject({
            generation: 3,
            entries: [{ enabled: false, digest: target.digest }],
          });
          expect(exited).toBe(true);
        } finally {
          process.off("worker", observe);
        }
      }),
    ),
  ));

it("checks the live session in the writer and refuses an old server after a missed grant cycle", () =>
  run(
    Effect.gen(function* () {
      const service = yield* makeBehaviorPlugins;
      const target = yield* enable(service, "test-code", program("success"));
      const command = { ...target, kind: "invoke", version: 1, commandId: "work" } as const;
      let checks = 0;
      expect(
        yield* service.invoke(
          command,
          Effect.sync(() => ++checks === 1),
        ),
      ).toBe("forbidden");
      expect((yield* service.read(target, owner))?.version).toBe(1);
      const replacement = yield* makeBehaviorPlugins;
      const identity = { id: target.id, digest: target.digest };
      yield* save(replacement, { kind: "disable", generation: 2, ...identity });
      yield* save(replacement, { kind: "enable", generation: 3, ...identity });
      expect(yield* service.read(target, owner)).toBeNull();
      expect(yield* service.invoke({ ...command, version: 2 }, owner)).toBe("changed");
    }),
  ));

it("keeps the last good view on a trap and rolls back a failed migration with pending events", () =>
  run(
    Effect.gen(function* () {
      const service = yield* makeBehaviorPlugins;
      const sql = yield* SqlClient.SqlClient;
      const { threads, finish } = setup(sql);
      yield* threads;
      const target = yield* enable(service, "test-code", program("event-trap"));
      const read = service.read(target, owner);
      const prior = yield* read;
      yield* finish(threadId, "test-turn");
      yield* service.pump;
      expect(yield* read).toEqual({ ...prior, version: 2, halted: true });
      expect(yield* sql`SELECT cursor FROM behavior_plugin_state`).toEqual([{ cursor: 0 }]);
      const retry = { ...target, kind: "retry", version: 2 } as const;
      expect(yield* service.invoke(retry, denied)).toBe("forbidden");
      expect(yield* service.invoke(retry, owner)).toBe("ok");
      yield* service.pump;
      expect(yield* read).toEqual({ ...prior, version: 4, halted: true });
      const swap = {
        kind: "replaceActive",
        generation: 2,
        runtime: 1,
        previousDigest: target.digest,
      } as const;
      expect(yield* service.manage({ ...swap, ...pkg(program("migrate-trap", 2)) }, owner)).toEqual(
        { kind: "error", reason: "program" },
      );
      expect(current(service, target.id)).toEqual(target);
      expect(yield* read).toEqual({ ...prior, version: 4, halted: true });
      yield* save(service, { ...swap, ...pkg(program("command-trap", 2)) });
      expect(yield* read).toBeNull();
      yield* service.pump;
      const next = current(service, target.id);
      expect(yield* sql`SELECT cursor,program_version FROM behavior_plugin_state`).toEqual([
        { cursor: 1, program_version: 2 },
      ]);
      const after = yield* service.read(next, owner);
      expect(after).toMatchObject({ halted: false, version: 6 });
      expect(
        yield* service.invoke({ ...next, kind: "invoke", version: 6, commandId: "work" }, owner),
      ).toBe("failed");
      expect(yield* service.read(next, owner)).toEqual(after);
      expect(
        yield* service.manage(
          { ...swap, generation: 3, previousDigest: next.digest, ...pkg(program("success")) },
          owner,
        ),
      ).toEqual({ kind: "error", reason: "program" });
    }),
  ));

it("does not execute a trapping module on review or install, refuses activation and retains disabled bytes", () =>
  run(
    Effect.gen(function* () {
      const service = yield* makeBehaviorPlugins;
      const { digest, archiveBase64 } = pkg(program("trap"));
      expect(
        (yield* service.manage({ kind: "review", runtime: 1, archiveBase64 }, owner)).kind,
      ).toEqual("review");
      yield* save(service, { kind: "install", generation: 0, digest, archiveBase64 });
      expect(
        yield* service.manage(
          { kind: "enable", runtime: 1, id: "test-code", generation: 1, digest },
          owner,
        ),
      ).toEqual({ kind: "error", reason: "program" });
      expect(service.current()).toMatchObject({ generation: 1, entries: [{ enabled: false }] });
    }),
  ));

const driver = (version: string) =>
  pkg(
    pluginZip({
      "manifest.json": {
        format: 3,
        hostApi: 1,
        id: "lantern",
        version,
        name: "Lantern",
        capabilities: ["providers.register", "commands.register"],
        contributes: {
          commands: { api: 1, file: "menu.json" },
          drivers: { api: 1, file: "drivers.json" },
        },
      },
      "menu.json": [{ id: "focus", title: "Focus", action: { kind: "toggleSidebar" } }],
      "drivers.json": [
        {
          id: "lantern",
          name: "Lantern",
          protocol: "acp",
          executable: "/local/lantern",
          args: ["--acp"],
          models: [{ id: "one", name: "One" }],
        },
      ],
    }),
  );

it("requires digest-specific native approval and hides execution details from viewers and old clients", () =>
  run(
    Effect.gen(function* () {
      const service = yield* makeBehaviorPlugins;
      const sql = yield* SqlClient.SqlClient;
      const first = driver("1.0.0");
      const replacement = driver("1.0.1");
      expect(
        yield* service.manage({ kind: "review", archiveBase64: first.archiveBase64 }, owner),
      ).toEqual({ kind: "error", reason: "invalid" });
      yield* save(service, { kind: "install", generation: 0, ...first });
      const grant = {
        kind: "enable",
        id: "lantern",
        digest: first.digest,
        generation: 1,
        runtime: 1,
      } as const;
      expect(yield* service.manage(grant, owner)).toEqual({ kind: "error", reason: "forbidden" });
      yield* save(service, { ...grant, nativeApproval: first.digest });
      const durable = sql`SELECT native_grant_id FROM behavior_plugin_revisions`;
      const before = yield* durable;
      expect(before[0]?.native_grant_id).toBeTruthy();
      expect(behaviorCatalogFor(service.current(), true).entries).toEqual([]);
      const remote = behaviorCatalogFor(service.current(), false, 1);
      expect(remote.entries[0]?.plugin.capabilities).toEqual(["commands.register"]);
      expect(encode(remote)).not.toMatch(/local|--acp/u);
      expect(validCatalog(remote)).toBe(true);
      const swap = {
        kind: "replaceActive",
        generation: 2,
        previousDigest: first.digest,
        runtime: 1,
        ...replacement,
      } as const;
      expect(yield* service.manage({ ...swap, nativeApproval: first.digest }, owner)).toEqual({
        kind: "error",
        reason: "forbidden",
      });
      yield* save(service, { ...swap, nativeApproval: replacement.digest });
      expect(yield* durable).toEqual(before);
      yield* save(service, { kind: "disableAll", generation: 3 });
      expect(yield* durable).toEqual([{ native_grant_id: null }]);
      yield* save(service, {
        ...grant,
        generation: 4,
        digest: replacement.digest,
        nativeApproval: replacement.digest,
      });
      expect(yield* durable).not.toEqual(before);
      // A malformed disabled neighbor forces structural recovery. This must
      // invalidate the daemon's independent authority, not just hide the UI.
      yield* sql`INSERT INTO behavior_plugin_revisions(plugin_id,digest,archive)
        VALUES ('broken',${"z".repeat(64)},X'00')`;
      const recovered = yield* makeBehaviorPlugins;
      expect(recovered.current()).toEqual({ generation: 6, recovery: true, entries: [] });
      expect(
        yield* sql`SELECT 1 FROM behavior_plugin_revisions WHERE native_grant_id IS NOT NULL OR grant_digest IS NOT NULL`,
      ).toEqual([]);
    }),
  ));
