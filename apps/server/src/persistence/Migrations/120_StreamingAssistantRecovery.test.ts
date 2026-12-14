import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type * as Statement from "effect/unstable/sql/Statement";

import { runMigrations } from "../Migrations.ts";
import { reconcileStoppedRuntimeSessions } from "../RuntimeSessionReconciliation.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";

it.effect(
  "limits both stopped-runtime repairs to streaming candidates and preserves live messages",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 119 });
      const before = "2026-12-01T00:00:00.000Z";
      const closed = "2026-12-01T00:01:00.000Z";
      const stopped = "2026-12-01T00:02:00.000Z";

      // A shared turn id must never bridge two different chats. Neither a
      // streaming non-assistant nor a draft without a turn belongs to the set.
      yield* sql`
      INSERT INTO provider_session_runtime
        (thread_id,provider_name,adapter_key,status,last_seen_at,runtime_payload_json)
      VALUES ('old','codex','codex','stopped',${stopped},'{}'),
             ('live','codex','codex','running',${stopped},'{}')
    `;
      yield* sql`
      INSERT INTO projection_turns
        (thread_id,turn_id,state,requested_at,completed_at,checkpoint_files_json)
      VALUES ('old','same','completed',${before},${closed},'[]'),
             ('live','same','completed',${before},${closed},'[]')
    `;
      yield* sql`
      INSERT INTO projection_thread_messages
        (message_id,thread_id,turn_id,role,text,is_streaming,created_at,updated_at)
      VALUES ('orphan','old','same','assistant','reply',1,${before},${before}),
             ('other','live','same','assistant','reply',1,${before},${before}),
             ('user','old','same','user','prompt',1,${before},${before}),
             ('draft','old',NULL,'assistant','draft',1,${before},${before}),
             ('done','old','same','assistant','finished',0,${before},${before})
    `;
      yield* runMigrations({ toMigrationInclusive: 120 });

      // Check the actual periodic UPDATE plans, including their correlated
      // turn checks. A simplified lookup could still pass after predicate drift.
      const repairs: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const observed = new Proxy(sql, {
        apply(target, thisArg, args) {
          const statement = Reflect.apply(target, thisArg, args) as Statement.Statement<unknown>;
          const compiled = statement.compile();
          if (/UPDATE\s+projection_thread_messages\b/iu.test(compiled[0])) repairs.push(compiled);
          return statement;
        },
      });
      yield* reconcileStoppedRuntimeSessions.pipe(
        Effect.provideService(SqlClient.SqlClient, observed),
      );
      assert.equal(repairs.length, 2);
      for (const [query, params] of repairs) {
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          "EXPLAIN QUERY PLAN " + query,
          params,
        );
        assert.match(
          plan.map((row) => row.detail).join("\n"),
          /USING (?:COVERING )?INDEX idx_projection_messages_streaming_assistant/,
        );
      }
      assert.deepEqual(
        yield* sql`
      SELECT message_id, is_streaming, updated_at FROM projection_thread_messages ORDER BY message_id
    `,
        [
          { message_id: "done", is_streaming: 0, updated_at: before },
          { message_id: "draft", is_streaming: 1, updated_at: before },
          { message_id: "orphan", is_streaming: 0, updated_at: closed },
          { message_id: "other", is_streaming: 1, updated_at: before },
          { message_id: "user", is_streaming: 1, updated_at: before },
        ],
      );
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);
