import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";
import { behaviorPluginSchema } from "./129_BehaviorPlugins.ts";
import behaviorRuntime from "./130_BehaviorPluginRuntime.ts";

for (const history of ["astrea", "plugins", "plugins-runtime"] as const) {
  it.effect(`preserves the ${history} worktree ledger and data while installing both schemas`, () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: history === "astrea" ? 128 : 126 });
      if (history === "astrea") {
        yield* sql`INSERT INTO astrea_content_claims (thread_id) VALUES ('private-thread')`;
      } else {
        yield* behaviorPluginSchema;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (127, 'BehaviorPlugins')`;
        yield* sql`UPDATE behavior_plugin_registry SET generation = 42 WHERE singleton = 1`;
        if (history === "plugins-runtime") {
          yield* behaviorRuntime;
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
            VALUES (128, 'BehaviorPluginRuntime')`;
          yield* sql`INSERT INTO behavior_plugin_feed (thread_id, outcome) VALUES ('task', 'completed')`;
        }
      }
      const ledger = sql`SELECT migration_id, name FROM effect_sql_migrations
        WHERE migration_id IN (127,128) ORDER BY migration_id`;
      const before = yield* ledger;
      yield* runMigrations({ toMigrationInclusive: 130 });
      assert.deepEqual((yield* ledger).slice(0, before.length), before);
      assert.deepEqual(
        yield* sql`SELECT thread_id FROM astrea_content_claims`,
        history === "astrea" ? [{ thread_id: "private-thread" }] : [],
      );
      assert.deepEqual(yield* sql`SELECT native_id FROM astrea_thread_bindings`, []);
      assert.deepEqual(yield* sql`SELECT generation FROM behavior_plugin_registry`, [
        { generation: history === "astrea" ? 0 : 42 },
      ]);
      assert.deepEqual(yield* sql`SELECT native_grant_id FROM behavior_plugin_revisions`, []);
      assert.deepEqual(
        yield* sql`SELECT outcome FROM behavior_plugin_feed`,
        history === "plugins-runtime" ? [{ outcome: "completed" }] : [],
      );
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 130 }), []);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );
}

it.effect("rejects an unknown worktree ledger without recording a guessed repair", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 126 });
    yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
      VALUES (127, 'UnknownFixture'), (128, 'BehaviorPluginRuntime')`;
    const result = yield* Effect.exit(runMigrations({ toMigrationInclusive: 130 }));
    assert.strictEqual(result._tag, "Failure");
    assert.deepEqual(
      yield* sql`SELECT name FROM effect_sql_migrations WHERE migration_id > 128`,
      [],
    );
  }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);
