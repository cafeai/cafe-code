import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** A fork can reference images owned by a different thread. Keep reference
 * checks off the ordinary text-only history, including during queue cleanup.
 * Malformed rows still participate so a bad record cannot authorize removal. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_message_attachment_rows
    ON projection_thread_messages(thread_id, message_id)
    WHERE attachments_json IS NOT NULL AND attachments_json <> '[]'`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_follow_up_attachment_rows
    ON projection_thread_follow_ups(thread_id, item_id)
    WHERE attachments_json <> '[]'`;
});
