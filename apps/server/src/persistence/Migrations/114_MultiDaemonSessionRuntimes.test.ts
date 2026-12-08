import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";

it.effect("creates multi-daemon active runtime tables and backfills singleton generations", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 113 });

    yield* sql`INSERT INTO scheduling_session_runtime (singleton, generation) VALUES (1, 'sched-legacy-gen')`;
    yield* sql`INSERT INTO visualization_session_runtime (singleton, generation) VALUES (1, 'viz-legacy-gen')`;

    expect(yield* runMigrations({ toMigrationInclusive: 114 })).toEqual([
      [114, "MultiDaemonSessionRuntimes"],
    ]);

    expect(
      yield* sql`SELECT generation, daemon_id FROM scheduling_session_active_runtimes`,
    ).toEqual([{ generation: "sched-legacy-gen", daemon_id: null }]);
    expect(
      yield* sql`SELECT generation, daemon_id FROM visualization_session_active_runtimes`,
    ).toEqual([{ generation: "viz-legacy-gen", daemon_id: null }]);

    // Idempotent re-run produces no further migrations.
    expect(yield* runMigrations({ toMigrationInclusive: 114 })).toEqual([]);
  }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);
