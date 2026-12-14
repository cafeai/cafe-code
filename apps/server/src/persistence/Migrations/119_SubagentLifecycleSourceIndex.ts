import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * The retirement trigger removes a chat's latest pointers before its sources.
 * SQLite still checks the cascading child key for EVERY removed source. The
 * existing thread-first indexes cannot answer that lookup, so a large purge
 * repeatedly scanned other chats' pointers while holding the shared writer.
 *
 * Index only the compact current pointers. Keep the original retirement
 * trigger, foreign keys, and historical source and activity tables intact.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_subagent_latest_source
    ON projection_subagent_lifecycle_latest(activity_id, child_id)
  `;
});
