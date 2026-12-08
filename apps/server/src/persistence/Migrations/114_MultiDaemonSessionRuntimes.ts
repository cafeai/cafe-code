import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Track multiple live daemon generations for scheduling and visualization
 * capabilities so a replacement primary daemon can start alongside draining
 * predecessors without invalidating active predecessor sessions.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS scheduling_session_active_runtimes (
      generation TEXT PRIMARY KEY NOT NULL,
      daemon_id TEXT,
      created_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS visualization_session_active_runtimes (
      generation TEXT PRIMARY KEY NOT NULL,
      daemon_id TEXT,
      created_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;

  yield* sql`
    INSERT OR IGNORE INTO scheduling_session_active_runtimes (generation, daemon_id, created_at)
    SELECT generation, NULL, '1970-01-01T00:00:00.000Z'
    FROM scheduling_session_runtime
    WHERE singleton = 1
  `;

  yield* sql`
    INSERT OR IGNORE INTO visualization_session_active_runtimes (generation, daemon_id, created_at)
    SELECT generation, NULL, '1970-01-01T00:00:00.000Z'
    FROM visualization_session_runtime
    WHERE singleton = 1
  `;
});
