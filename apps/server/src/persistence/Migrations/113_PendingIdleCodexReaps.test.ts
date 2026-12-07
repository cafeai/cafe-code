import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";

it.effect("creates pending_idle_codex_reaps idempotently with thread/reap uniqueness", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 112 });
    expect(yield* runMigrations({ toMigrationInclusive: 113 })).toEqual([
      [113, "PendingIdleCodexReaps"],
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
    expect(yield* runMigrations({ toMigrationInclusive: 113 })).toEqual([]);
  }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);
