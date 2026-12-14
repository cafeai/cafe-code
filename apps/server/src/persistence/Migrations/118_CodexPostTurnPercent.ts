import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Store the chat preference separately from any provider-session evidence.
 * Existing rows remain absent. A deliberate reset is known NULL, native mode
 * is zero, and a positive percentage is always an exact integer.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE projection_threads ADD COLUMN codex_post_turn_percent INTEGER
    CHECK (codex_post_turn_percent IS NULL OR
      (typeof(codex_post_turn_percent) = 'integer' AND codex_post_turn_percent BETWEEN 0 AND 100))`;
  yield* sql`ALTER TABLE projection_threads ADD COLUMN codex_post_turn_percent_known INTEGER NOT NULL DEFAULT 0
    CHECK (codex_post_turn_percent_known IN (0, 1) AND
      (codex_post_turn_percent_known = 1 OR codex_post_turn_percent IS NULL))`;

  // An explicit preference edit invalidates earlier automatic recovery intent,
  // including a return to inheritance. Keep the recovery index prospective.
  // A combined context and percentage edit shares one event sequence.
  yield* sql`
    CREATE TRIGGER trg_codex_post_turn_percent_recovery_control
    AFTER INSERT ON orchestration_events
    WHEN NEW.aggregate_kind = 'thread'
      AND NEW.actor_kind IN ('client', 'server')
      AND NEW.event_type = 'thread.meta-updated'
      AND json_extract(NEW.payload_json, '$.threadId') = NEW.stream_id
      AND json_type(NEW.payload_json, '$.codexPostTurnPercent') IS NOT NULL
    BEGIN
      INSERT INTO orchestration_runtime_recovery_controls (sequence, thread_id, event_type, turn_id)
      VALUES (NEW.sequence, NEW.stream_id, NEW.event_type, NULL)
      ON CONFLICT (sequence) DO NOTHING;
    END
  `;
});
