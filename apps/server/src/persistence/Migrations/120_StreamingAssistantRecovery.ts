import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * The provider reaper periodically closes streams left by a stopped runtime.
 * Both repairs start with exactly this small set. Without a partial index even
 * a sweep with no stale streams reads the whole transcript table twice while
 * interactive queries queue behind it. Keep text and timestamps out of the
 * key so token deltas do not change it. SQLite removes the entry on completion.
 *
 * Building the index visits existing messages once. It needs no replay, JSON
 * decoding or change to the proof that a particular turn has actually ended.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_messages_streaming_assistant
    ON projection_thread_messages(thread_id, turn_id)
    WHERE is_streaming = 1 AND role = 'assistant' AND turn_id IS NOT NULL
  `;
});
