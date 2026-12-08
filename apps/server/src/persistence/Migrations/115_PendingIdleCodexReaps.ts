import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import createThreadFollowUpQueue from "./113_ThreadFollowUpQueue.ts";

/**
 * Durable write-ahead log of Codex idle-reap attempts whose daemon outcome is
 * not yet settled. Recording `(thread_id, reap_id)` before sending the daemon
 * RPC lets a replacement backend fence an in-flight or delayed reap after a
 * server crash or restart.
 */
export const createPendingIdleCodexReaps = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS pending_idle_codex_reaps (
      thread_id TEXT NOT NULL,
      reap_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, reap_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_pending_idle_codex_reaps_thread_created
    ON pending_idle_codex_reaps (thread_id, created_at, reap_id)
  `;
});

// Early performance builds used id 113 for the idle-reap log. On those
// databases the migrator skips the follow-up queue's id 113, so ensure both
// schemas exist without changing the recorded history or dropping any rows.
export default createThreadFollowUpQueue.pipe(Effect.andThen(createPendingIdleCodexReaps));
