import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Shared per-thread monotonic read cursor (`last_read_at`).
 *
 * Stored out-of-band from the `orchestration_events` append-only log so opening
 * or focusing a thread never appends an orchestration event, never bumps
 * `snapshotSequence`, and stays a single lightweight monotonic upsert.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS projection_thread_read_state (
      thread_id TEXT PRIMARY KEY,
      last_read_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (thread_id) REFERENCES projection_threads(thread_id) ON DELETE CASCADE
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS trg_projection_thread_read_state_hard_deleted_thread_insert
    BEFORE INSERT ON projection_thread_read_state
    WHEN EXISTS (
      SELECT 1 FROM hard_deleted_threads WHERE thread_id = NEW.thread_id
    )
    BEGIN
      SELECT RAISE(ABORT, 'hard-deleted thread is permanently retired');
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS trg_projection_thread_read_state_hard_deleted_thread_update
    BEFORE UPDATE ON projection_thread_read_state
    WHEN EXISTS (
      SELECT 1 FROM hard_deleted_threads WHERE thread_id = NEW.thread_id
    )
    BEGIN
      SELECT RAISE(ABORT, 'hard-deleted thread is permanently retired');
    END
  `;

  // One-time upgrade backfill: existing threads start marked read at their
  // current updated timestamp so users do not get flooded with historical
  // unread indicators on upgrade.
  yield* sql`
    INSERT OR IGNORE INTO projection_thread_read_state (thread_id, last_read_at, updated_at)
    SELECT
      t.thread_id,
      COALESCE(t.updated_at, t.created_at),
      COALESCE(t.updated_at, t.created_at)
    FROM projection_threads AS t
    WHERE t.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM hard_deleted_threads AS h WHERE h.thread_id = t.thread_id
      )
  `;
});
