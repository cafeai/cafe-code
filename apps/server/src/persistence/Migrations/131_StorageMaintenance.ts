import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A missing receipt is inconclusive. In particular, do not infer retirement
  // from the age, name or contents of a pre-migration journal. A NULL date is
  // never sufficient for maintenance, even for an apparently inactive owner.
  yield* sql`
    CREATE TABLE storage_journal_retirements (
      owner_key TEXT PRIMARY KEY,
      last_cursor INTEGER NOT NULL,
      retired_at TEXT,
      CHECK (last_cursor >= 0 OR (last_cursor = -1 AND retired_at IS NULL))
    ) STRICT, WITHOUT ROWID
  `;
  // Empty until an approved operation commits a real compaction boundary.
  yield* sql`
    CREATE TABLE storage_event_compaction (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      through_sequence INTEGER NOT NULL CHECK (through_sequence >= 0)
    ) STRICT
  `;
});
