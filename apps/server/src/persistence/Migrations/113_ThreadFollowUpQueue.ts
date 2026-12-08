import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Durable per-thread follow-up queue and queue pause state.
 *
 * Keeps queued prompts server-side so multi-device clients and background
 * sessions see the exact durable queue and the server advances turns without
 * requiring an open client view on that environment.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS projection_thread_follow_ups (
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      prompt_text TEXT NOT NULL,
      attachments_json TEXT NOT NULL CHECK (json_valid(attachments_json)),
      model_selection_json TEXT NOT NULL CHECK (json_valid(model_selection_json)),
      delivery_priority TEXT,
      axiom_web_enabled INTEGER,
      axiom_command_json TEXT CHECK (axiom_command_json IS NULL OR json_valid(axiom_command_json)),
      axiom_mcp_revision INTEGER,
      runtime_mode TEXT NOT NULL,
      interaction_mode TEXT NOT NULL,
      queued_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      blocked_code TEXT,
      blocked_reason TEXT,
      PRIMARY KEY (thread_id, item_id),
      FOREIGN KEY (thread_id) REFERENCES projection_threads(thread_id) ON DELETE CASCADE
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_thread_follow_ups_order
    ON projection_thread_follow_ups(thread_id, sort_order, queued_at, item_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS projection_thread_follow_up_state (
      thread_id TEXT PRIMARY KEY,
      paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
      updated_at TEXT NOT NULL,
      FOREIGN KEY (thread_id) REFERENCES projection_threads(thread_id) ON DELETE CASCADE
    ) WITHOUT ROWID
  `;

  for (const table of [
    "projection_thread_follow_ups",
    "projection_thread_follow_up_state",
  ] as const) {
    yield* sql.unsafe(`
      CREATE TRIGGER IF NOT EXISTS trg_${table}_hard_deleted_thread_insert
      BEFORE INSERT ON ${table}
      WHEN EXISTS (SELECT 1 FROM hard_deleted_threads WHERE thread_id = NEW.thread_id)
      BEGIN
        SELECT RAISE(ABORT, 'hard-deleted thread is permanently retired');
      END
    `);
    yield* sql.unsafe(`
      CREATE TRIGGER IF NOT EXISTS trg_${table}_hard_deleted_thread_update
      BEFORE UPDATE ON ${table}
      WHEN EXISTS (SELECT 1 FROM hard_deleted_threads WHERE thread_id = NEW.thread_id)
      BEGIN
        SELECT RAISE(ABORT, 'hard-deleted thread is permanently retired');
      END
    `);
  }
});
