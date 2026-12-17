import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_visualization_invocations_revision
    ON visualization_invocations(revision_id, native_call_key)`;

  // A fork can outlive the producer. Only the revision losing a reference
  // can become unreferenced as a result of that deletion.
  yield* sql`DROP TRIGGER IF EXISTS visualization_history_last_reference`;
  yield* sql`CREATE TRIGGER visualization_history_last_reference
    AFTER DELETE ON visualization_history
    BEGIN
      UPDATE visualization_artifacts SET state = 'retired'
      WHERE revision_id = OLD.revision_id AND state = 'ready'
        AND NOT EXISTS (SELECT 1 FROM visualization_history WHERE revision_id = OLD.revision_id)
        AND NOT EXISTS (SELECT 1 FROM visualization_invocations
          WHERE revision_id = OLD.revision_id AND native_call_key IS NULL);
    END`;
  yield* sql`DROP TRIGGER IF EXISTS visualization_hard_delete`;
  yield* sql`CREATE TRIGGER visualization_hard_delete
    AFTER INSERT ON hard_deleted_threads
    BEGIN
      UPDATE visualization_session_capabilities SET active = 0 WHERE thread_id = NEW.thread_id;
      DELETE FROM visualization_invocations WHERE thread_id = NEW.thread_id;
      DELETE FROM visualization_viewer_tickets WHERE thread_id = NEW.thread_id;
      DELETE FROM visualization_history WHERE thread_id = NEW.thread_id;
      UPDATE visualization_artifacts SET state = 'retired'
        WHERE thread_id = NEW.thread_id AND state IN ('pending', 'ready')
          AND NOT EXISTS (SELECT 1 FROM visualization_history h
            WHERE h.revision_id = visualization_artifacts.revision_id)
          AND NOT EXISTS (SELECT 1 FROM visualization_invocations i
            WHERE i.revision_id = visualization_artifacts.revision_id AND i.native_call_key IS NULL);
    END`;
});
