import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlitePersistenceTest } from "../persistence/Sqlite.test.fixture.ts";
import { reserveJournalRetirement } from "./JournalRetirement.ts";

const owner = "provider-daemon:1111222233334444";

it.effect("refuses to infer retirement for legacy, preexisting and unproved journals", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const other of [
      "provider-daemon",
      "provider-supervisor",
      owner.toUpperCase(),
      owner + "f",
    ]) {
      assert.isNull(yield* reserveJournalRetirement(sql, other, true));
    }
    assert.deepEqual(yield* sql`SELECT * FROM storage_journal_retirements`, []);
    assert.deepEqual(yield* sql`SELECT * FROM storage_event_compaction`, []);
    yield* sql`INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
      VALUES (${owner}, '2026-01-01T00:00:00.000Z', '{}')`;
    assert.isNull(yield* reserveJournalRetirement(sql, owner, true));
    assert.isNull(yield* reserveJournalRetirement(sql, "provider-daemon:abcdabcdabcdabcd", false));
    assert.deepEqual(
      yield* sql`SELECT * FROM storage_journal_retirements WHERE retired_at IS NOT NULL`,
      [],
    );
  }).pipe(Effect.provide(SqlitePersistenceTest)),
);

it.effect("invalidates old and overlapping claims, including a normalized owner alias", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const closed = yield* reserveJournalRetirement(sql, owner, true);
    assert.ok(closed);
    yield* closed(0);
    const retired = () =>
      sql`SELECT * FROM storage_journal_retirements WHERE retired_at IS NOT NULL`;
    assert.equal((yield* retired()).length, 1);
    assert.isNull(yield* reserveJournalRetirement(sql, owner + " ", true));
    assert.deepEqual(yield* retired(), []);

    const reused = "provider-daemon:aaaa1111bbbb2222";
    const first = yield* reserveJournalRetirement(sql, reused, true);
    assert.ok(first);
    assert.isNull(yield* reserveJournalRetirement(sql, reused, true));
    yield* first(0);
    assert.deepEqual(yield* retired(), []);
  }).pipe(Effect.provide(SqlitePersistenceTest)),
);

it.effect("refuses to attest to a cursor changed outside the closing writer", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const close = yield* reserveJournalRetirement(sql, owner, true);
    assert.ok(close);
    yield* sql`INSERT INTO provider_daemon_events (owner_key, emitted_at, event_json)
      VALUES (${owner}, '2026-01-01T00:00:00.000Z', '{}')`;
    yield* close(0);
    assert.deepEqual(
      yield* sql`SELECT retired_at FROM storage_journal_retirements WHERE owner_key = ${owner}`,
      [{ retired_at: null }],
    );
  }).pipe(Effect.provide(SqlitePersistenceTest)),
);
