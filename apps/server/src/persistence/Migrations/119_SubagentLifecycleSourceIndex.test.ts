import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";

it.effect("uses indexed child lookups during retirement and preserves other chats' pointers", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* runMigrations({ toMigrationInclusive: 118 });

    // Upgrade with actual retained data. Reuse the same child and turn IDs in
    // a second chat, so a cleanup scoped only by either ID would be detected.
    for (const id of ["retiring", "surviving"]) {
      yield* sql`
        INSERT INTO projection_threads(thread_id, project_id, title, created_at, updated_at)
        VALUES (${id}, NULL, ${id}, '2026-12-14T00:00:00Z', '2026-12-14T00:00:00Z')
      `;
      for (const sequence of [1, 2]) {
        yield* sql`
          INSERT INTO projection_thread_activities(
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at, sequence
          ) VALUES (
            ${id + "-" + sequence}, ${id}, 'turn', 'info', 'task.progress', 'progress',
            '{"subagent":{"threadId":"shared-child"}}', '2026-12-14T00:00:00Z', ${sequence}
          )
        `;
      }
    }
    yield* runMigrations({ toMigrationInclusive: 119 });

    // Check the foreign-key work of the real DELETE. An indexed SELECT of
    // the parent alone would pass even with a full child scan for every row.
    const plan = yield* sql<{ readonly detail: string }>`
      EXPLAIN QUERY PLAN
      DELETE FROM projection_subagent_lifecycle_sources WHERE thread_id = 'retiring'
    `;
    const details = plan.map((row) => row.detail).join("\n");
    assert.match(
      details,
      /SEARCH projection_subagent_lifecycle_latest .*\(activity_id=\? AND child_id=\?\)/,
    );
    assert.notMatch(details, /SCAN projection_subagent_lifecycle_latest/);

    const latest = () => sql`
      SELECT activity_id FROM projection_subagent_lifecycle_latest ORDER BY activity_id
    `;
    assert.deepEqual(yield* latest(), [
      { activity_id: "retiring-2" },
      { activity_id: "surviving-2" },
    ]);
    yield* sql`
      INSERT INTO hard_deleted_threads(thread_id, deleted_at)
      VALUES ('retiring', '2026-12-14T00:01:00Z')
    `;
    assert.deepEqual(yield* latest(), [{ activity_id: "surviving-2" }]);
    assert.deepEqual(
      yield* sql`
      SELECT activity_id FROM projection_subagent_lifecycle_sources ORDER BY activity_id
    `,
      [{ activity_id: "surviving-1" }, { activity_id: "surviving-2" }],
    );
    assert.deepEqual(yield* sql`PRAGMA foreign_key_check`, []);
  }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);
