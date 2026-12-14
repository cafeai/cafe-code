import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";

it.effect(
  "preserves legacy post-turn absence and requires exact, known intent on later writes",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 117 });
      yield* sql`
      INSERT INTO projection_threads(thread_id, project_id, title, created_at, updated_at)
      VALUES ('legacy', NULL, 'Legacy', '2026-10-12T00:00:00.000Z', '2026-10-12T00:00:00.000Z')
    `;
      yield* runMigrations({ toMigrationInclusive: 118 });
      const read = () => sql`
      SELECT codex_post_turn_percent AS percent, codex_post_turn_percent_known AS known
      FROM projection_threads WHERE thread_id = 'legacy'
    `;
      assert.deepEqual(yield* read(), [{ percent: null, known: 0 }]);
      const set = (percent: number | null, known: number) => sql`
      UPDATE projection_threads SET codex_post_turn_percent = ${percent},
        codex_post_turn_percent_known = ${known} WHERE thread_id = 'legacy'
    `;
      // Native mode is a deliberate opt-out, even when the inherited account
      // sets a percentage. Do not collapse zero into inherited or unknown.
      for (const percent of [null, 0, 1, 100]) {
        yield* set(percent, 1);
        assert.deepEqual(yield* read(), [{ percent, known: 1 }]);
      }
      for (const invalid of [-1, 1.5, 101]) {
        assert.equal((yield* Effect.result(set(invalid, 1)))._tag, "Failure");
      }
      assert.equal((yield* Effect.result(set(0, 0)))._tag, "Failure");
      assert.equal((yield* Effect.result(set(null, 2)))._tag, "Failure");
      assert.deepEqual(yield* read(), [{ percent: 100, known: 1 }]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);
