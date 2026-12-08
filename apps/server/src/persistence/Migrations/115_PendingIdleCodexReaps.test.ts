import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Migrator from "effect/unstable/sql/Migrator";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";
import { createPendingIdleCodexReaps } from "./115_PendingIdleCodexReaps.ts";

it.effect("creates pending_idle_codex_reaps idempotently with thread/reap uniqueness", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 114 });
    expect(yield* runMigrations({ toMigrationInclusive: 115 })).toEqual([
      [115, "PendingIdleCodexReaps"],
    ]);
    yield* sql`
      INSERT INTO pending_idle_codex_reaps (thread_id, reap_id, created_at)
      VALUES ('thread-1', 'reap-1', '2026-04-14T00:00:00.000Z')
    `;
    yield* sql`
      INSERT OR IGNORE INTO pending_idle_codex_reaps (thread_id, reap_id, created_at)
      VALUES ('thread-1', 'reap-1', '2026-04-14T00:01:00.000Z')
    `;
    expect(
      yield* sql`
        SELECT thread_id AS "threadId", reap_id AS "reapId", created_at AS "createdAt"
        FROM pending_idle_codex_reaps
      `,
    ).toEqual([
      {
        threadId: "thread-1",
        reapId: "reap-1",
        createdAt: "2026-04-14T00:00:00.000Z",
      },
    ]);
    expect(yield* runMigrations({ toMigrationInclusive: 115 })).toEqual([]);
  }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect(
  "preserves pending idle reaps and installs the queue over the earlier performance schema",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 112 });
      yield* Migrator.make({})({
        loader: Migrator.fromRecord({ "113_PendingIdleCodexReaps": createPendingIdleCodexReaps }),
      });
      yield* sql`
      INSERT INTO pending_idle_codex_reaps (thread_id, reap_id, created_at)
      VALUES ('thread-legacy', 'reap-legacy', '2026-04-14T00:00:00.000Z')
    `;

      expect(yield* runMigrations()).toEqual([
        [114, "MultiDaemonSessionRuntimes"],
        [115, "PendingIdleCodexReaps"],
      ]);
      expect(yield* sql`SELECT reap_id AS "reapId" FROM pending_idle_codex_reaps`).toEqual([
        { reapId: "reap-legacy" },
      ]);
      expect(yield* sql`SELECT 1 FROM projection_thread_follow_ups`).toEqual([]);
      expect(yield* sql`SELECT 1 FROM projection_thread_follow_up_state`).toEqual([]);
      expect(yield* runMigrations()).toEqual([]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);
