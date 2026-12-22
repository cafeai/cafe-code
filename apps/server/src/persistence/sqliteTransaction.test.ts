import { createHash } from "node:crypto";
// SQLite concurrency tests retain actual native descriptors, file identity and namespace cleanup.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { IsoDateTime, ThreadId } from "@cafecode/contracts";
import { assert, it as effectIt } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { it as nativeIt, vi, type TestContext } from "vitest";

import { ThreadReadStateLive, ThreadReadStateService } from "../notifications/ThreadReadState.ts";
import { makeSqlitePersistenceLive } from "./Layers/Sqlite.ts";
import * as SqliteClient from "./NodeSqliteClient.ts";
import { SQLITE_STATEMENT_DIAGNOSTICS_ENV } from "./sqliteError.ts";
import { withWriteTransaction } from "./sqliteTransaction.ts";

const decodeFixtureJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const BEGIN_IMMEDIATE_FINGERPRINT = createHash("sha256")
  .update("cafe-code/sqlite-statement/v1\0", "utf8")
  .update("BEGIN IMMEDIATE", "utf8")
  .digest("hex")
  .slice(0, 16);

async function createTwoConnectionFixture(context: TestContext) {
  const previousDiagnostics = process.env[SQLITE_STATEMENT_DIAGNOSTICS_ENV];
  const pending = new Set<Promise<unknown>>();
  let directory: string | undefined;
  let writer: DatabaseSync | undefined;
  let runtime:
    | ManagedRuntime.ManagedRuntime<SqlClient.SqlClient | ThreadReadStateService, unknown>
    | undefined;
  let restoreStderr: (() => void) | undefined;
  let onWriteLockAttempt: (() => void) | undefined;
  let diagnosticRemainder = "";
  let retired = false;
  let closing: Promise<void> | undefined;

  const track = <T>(work: Promise<T>): Promise<T> => {
    pending.add(work);
    void work.finally(() => pending.delete(work)).catch(() => undefined);
    return work;
  };
  const releaseWriter = () => {
    if (writer?.isTransaction) writer.exec("ROLLBACK");
  };
  const close = (): Promise<void> => {
    retired = true;
    onWriteLockAttempt = undefined;
    closing ??= (async () => {
      let cleanupFailed = false;
      try {
        releaseWriter();
      } catch {
        cleanupFailed = true;
      }
      await runtime?.dispose().catch(() => {
        cleanupFailed = true;
      });
      await Promise.allSettled(pending);
      try {
        writer?.close();
      } catch {
        cleanupFailed = true;
      }
      writer = undefined;
      restoreStderr?.();
      diagnosticRemainder = "";
      if (previousDiagnostics === undefined) delete process.env[SQLITE_STATEMENT_DIAGNOSTICS_ENV];
      else process.env[SQLITE_STATEMENT_DIAGNOSTICS_ENV] = previousDiagnostics;
      context.signal.removeEventListener("abort", onAbort);
      if (directory) rmSync(directory, { recursive: true, force: true });
      if (cleanupFailed) throw new Error("SQLite fixture cleanup failed.");
    })();
    return closing;
  };
  const onAbort = () => {
    void close().catch(() => undefined);
  };
  context.signal.addEventListener("abort", onAbort, { once: true });
  context.onTestFinished(close);

  process.env[SQLITE_STATEMENT_DIAGNOSTICS_ENV] = "1";
  const originalWrite = process.stderr.write.bind(process.stderr);
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    diagnosticRemainder += text;
    if (diagnosticRemainder.length > 65_536) diagnosticRemainder = "";
    let newline: number;
    while ((newline = diagnosticRemainder.indexOf("\n")) >= 0) {
      const line = diagnosticRemainder.slice(0, newline);
      diagnosticRemainder = diagnosticRemainder.slice(newline + 1);
      const prefix = "[Cafe Code SQLite] ";
      if (!line.startsWith(prefix)) {
        originalWrite(`${line}\n`);
        continue;
      }
      let record: Record<string, unknown>;
      try {
        record = decodeFixtureJson(line.slice(prefix.length));
      } catch {
        continue;
      }
      if (
        record.phase === "start" &&
        (record.fingerprint === BEGIN_IMMEDIATE_FINGERPRINT || record.operation === "insert")
      ) {
        const callback = onWriteLockAttempt;
        if (callback) {
          onWriteLockAttempt = undefined;
          callback();
        }
      }
    }
    return true;
  });
  restoreStderr = () => stderrSpy.mockRestore();

  directory = mkdtempSync(join(tmpdir(), "cafecode-write-tx-"));
  const filename = join(directory, "state.sqlite");
  const persistenceLayer = makeSqlitePersistenceLive(filename).pipe(
    Layer.provide(NodeServices.layer),
  );
  const layer = ThreadReadStateLive.pipe(Layer.provideMerge(persistenceLayer));
  runtime = ManagedRuntime.make(layer);

  const sql = await track(
    runtime.runPromise(Effect.service(SqlClient.SqlClient), { signal: context.signal }),
  );
  const readState = await track(
    runtime.runPromise(Effect.service(ThreadReadStateService), { signal: context.signal }),
  );
  writer = new DatabaseSync(filename);
  writer.exec("PRAGMA busy_timeout = 5000;");

  return {
    filename,
    sql,
    readState,
    writer,
    runtime,
    track,
    onNextWriteLockAttempt: (fn: () => void) => {
      if (retired) throw new Error("SQLite fixture retired.");
      onWriteLockAttempt = fn;
    },
    close,
  };
}

nativeIt(
  "markThreadRead succeeds when another connection commits between read and write",
  async (context) => {
    const fixture = await createTwoConnectionFixture(context);
    try {
      const threadId = ThreadId.make("thread-read-write-race");
      const nowIso = "2026-01-01T00:00:00.000Z";
      fixture.writer
        .prepare(
          `INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode,
            interaction_mode, branch, worktree_path, latest_turn_id, created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, NULL)`,
        )
        .run(
          threadId,
          "project-1",
          "initial",
          JSON.stringify({ provider: "codex", model: "gpt-5.3-codex" }),
          "full-access",
          "default",
          nowIso,
          nowIso,
        );

      // Hold a real write transaction on the second connection with an
      // uncommitted mutation, then commit it the instant connection 1 reaches
      // its first write-lock attempt (BEGIN IMMEDIATE on the fixed code, or
      // INSERT after its deferred SELECT snapshot on the old code).
      fixture.writer.exec("BEGIN IMMEDIATE");
      fixture.writer
        .prepare("UPDATE projection_threads SET title = ? WHERE thread_id = ?")
        .run("updated-by-daemon", threadId);

      let committed = false;
      fixture.onNextWriteLockAttempt(() => {
        fixture.writer.exec("COMMIT");
        committed = true;
      });

      const readAt = IsoDateTime.make("2026-01-01T00:01:00.000Z");
      const result = await fixture.track(
        fixture.runtime.runPromise(
          fixture.readState.markThreadRead({
            threadId,
            readAt,
          }),
          { signal: context.signal },
        ),
      );

      assert.equal(committed, true);
      assert.equal(result.threadId, threadId);
      assert.equal(result.lastReadAt, readAt);
    } finally {
      await fixture.close();
    }
  },
);

nativeIt(
  "read-only sql.withTransaction still runs while another connection holds the write lock",
  async (context) => {
    const fixture = await createTwoConnectionFixture(context);
    try {
      const threadId = ThreadId.make("thread-readonly-concurrent");
      const nowIso = "2026-01-01T00:00:00.000Z";
      fixture.writer
        .prepare(
          `INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode,
            interaction_mode, branch, worktree_path, latest_turn_id, created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, NULL)`,
        )
        .run(
          threadId,
          "project-1",
          "visible-snapshot",
          JSON.stringify({ provider: "codex", model: "gpt-5.3-codex" }),
          "full-access",
          "default",
          nowIso,
          nowIso,
        );

      // Hold the sole SQLite writer lock on connection 2 while connection 1
      // executes a read-only transaction.
      fixture.writer.exec("BEGIN IMMEDIATE");
      try {
        const rows = await fixture.track(
          fixture.runtime.runPromise(
            fixture.sql.withTransaction(
              fixture.sql<{ readonly title: string }>`
                SELECT title FROM projection_threads WHERE thread_id = ${threadId}
              `,
            ),
            { signal: context.signal },
          ),
        );
        assert.deepStrictEqual(rows, [{ title: "visible-snapshot" }]);
        assert.equal(fixture.writer.isTransaction, true);
      } finally {
        fixture.writer.exec("ROLLBACK");
      }
    } finally {
      await fixture.close();
    }
  },
);

nativeIt(
  "withWriteTransaction joins an interrupted BEGIN IMMEDIATE and rolls back cleanly",
  async (context) => {
    const fixture = await createTwoConnectionFixture(context);
    try {
      await fixture.track(
        fixture.runtime.runPromise(
          fixture.sql`CREATE TABLE tx_interrupt_test(value TEXT NOT NULL)`,
          { signal: context.signal },
        ),
      );
      fixture.writer.exec("BEGIN IMMEDIATE");
      let beginStartedResolve!: () => void;
      const beginStarted = new Promise<void>((resolve) => {
        beginStartedResolve = resolve;
      });
      fixture.onNextWriteLockAttempt(() => {
        beginStartedResolve();
      });

      let bodyRan = false;
      const canceled = fixture.runtime.runFork(
        withWriteTransaction(
          fixture.sql,
          Effect.gen(function* () {
            bodyRan = true;
            yield* fixture.sql`INSERT INTO tx_interrupt_test(value) VALUES (${"canceled"})`;
          }),
        ),
      );
      await fixture.track(beginStarted);

      const interrupted = fixture.track(
        fixture.runtime.runPromise(
          Fiber.interrupt(canceled).pipe(Effect.andThen(Fiber.await(canceled))),
        ),
      );
      fixture.writer.exec("ROLLBACK");
      const exit = await interrupted;
      assert.equal(exit._tag, "Failure");
      if (exit._tag === "Failure") {
        assert.equal(Cause.hasInterrupts(exit.cause), true);
      }
      assert.equal(bodyRan, false);

      // The connection and permit remain healthy for subsequent write transactions.
      await fixture.track(
        fixture.runtime.runPromise(
          withWriteTransaction(
            fixture.sql,
            fixture.sql`INSERT INTO tx_interrupt_test(value) VALUES (${"next"})`,
          ),
          { signal: context.signal },
        ),
      );
      const rows = await fixture.track(
        fixture.runtime.runPromise(
          fixture.sql<{ readonly value: string }>`SELECT value FROM tx_interrupt_test`,
          { signal: context.signal },
        ),
      );
      assert.deepStrictEqual(rows, [{ value: "next" }]);
    } finally {
      await fixture.close();
    }
  },
);

effectIt.effect(
  "withWriteTransaction handles savepoint nesting and rejects nesting inside a deferred transaction",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE items(value TEXT NOT NULL)`;

      // Nested withWriteTransaction and nested sql.withTransaction both run as
      // savepoints inside an outer withWriteTransaction.
      yield* withWriteTransaction(
        sql,
        Effect.gen(function* () {
          yield* sql`INSERT INTO items(value) VALUES (${"outer"})`;
          const innerExit = yield* Effect.exit(
            withWriteTransaction(
              sql,
              Effect.gen(function* () {
                yield* sql`INSERT INTO items(value) VALUES (${"rolled-back"})`;
                return yield* Effect.fail("abort-inner");
              }),
            ),
          );
          assert.equal(innerExit._tag, "Failure");
          yield* sql.withTransaction(sql`INSERT INTO items(value) VALUES (${"nested-default"})`);
        }),
      );
      const rows = yield* sql<{ readonly value: string }>`SELECT value FROM items ORDER BY rowid`;
      assert.deepStrictEqual(rows, [{ value: "outer" }, { value: "nested-default" }]);

      // Nesting withWriteTransaction inside an already-open deferred transaction
      // fails closed with SqlError instead of silently running without BEGIN IMMEDIATE.
      const invalidNestingExit = yield* Effect.exit(
        sql.withTransaction(
          withWriteTransaction(sql, sql`INSERT INTO items(value) VALUES (${"never"})`),
        ),
      );
      assert.equal(invalidNestingExit._tag, "Failure");
      if (invalidNestingExit._tag === "Failure") {
        const error = Cause.findErrorOption(invalidNestingExit.cause);
        assert.equal(Option.isSome(error), true);
        if (Option.isSome(error)) {
          assert.equal(error.value._tag, "SqlError");
        }
      }
      const afterRows = yield* sql<{
        readonly value: string;
      }>`SELECT value FROM items ORDER BY rowid`;
      assert.deepStrictEqual(afterRows, [{ value: "outer" }, { value: "nested-default" }]);
    }).pipe(Effect.provide(SqliteClient.layerMemory())),
);

effectIt.effect(
  "withWriteTransaction propagates BEGIN IMMEDIATE LockTimeoutError without dying on rollback and releases its permit",
  () =>
    Effect.gen(function* () {
      const directory = mkdtempSync(join(tmpdir(), "cafecode-begin-imm-busy-"));
      const filename = join(directory, "state.sqlite");
      const lockOwner = new DatabaseSync(filename);
      try {
        lockOwner.exec(
          "PRAGMA journal_mode = WAL; CREATE TABLE items(value TEXT NOT NULL); BEGIN IMMEDIATE;",
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const exit = yield* Effect.exit(
              withWriteTransaction(sql, sql`INSERT INTO items(value) VALUES (${"blocked"})`),
            );
            assert.equal(exit._tag, "Failure");
            if (exit._tag === "Failure") {
              const error = Cause.findErrorOption(exit.cause);
              assert.equal(Option.isSome(error), true);
              if (Option.isSome(error)) {
                assert.equal(error.value._tag, "SqlError");
                assert.equal(error.value.reason._tag, "LockTimeoutError");
              }
            }
            lockOwner.exec("ROLLBACK");
            // Permit and connection remain usable after BEGIN IMMEDIATE fails.
            yield* withWriteTransaction(sql, sql`INSERT INTO items(value) VALUES (${"ok"})`);
            const rows = yield* sql<{ readonly value: string }>`SELECT value FROM items`;
            assert.deepStrictEqual(rows, [{ value: "ok" }]);
          }).pipe(Effect.provide(SqliteClient.layer({ filename, busyTimeoutMs: 25 }))),
        );
      } finally {
        if (lockOwner.isTransaction) lockOwner.exec("ROLLBACK");
        lockOwner.close();
        rmSync(directory, { recursive: true, force: true });
      }
    }),
);
