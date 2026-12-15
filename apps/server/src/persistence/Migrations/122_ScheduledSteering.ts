import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import installAccountReview from "./087_SchedulingAccountReview.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Existing attempts belong to standalone turns. No history or saved
  // instructions need to be decoded or rewritten for the new opt-in.
  yield* sql`ALTER TABLE scheduled_followup_runs ADD COLUMN delivery_kind TEXT NOT NULL DEFAULT 'turn'
    CHECK (delivery_kind IN ('turn','steer'))`;
  yield* sql`ALTER TABLE scheduled_followup_runs ADD COLUMN waiting_reason TEXT
    CHECK (waiting_reason IN ('idle','input','unavailable','busy'))`;

  // SQLite cannot widen a CHECK constraint in place. Retain every live
  // binding and its exact generation, uniqueness and hard-delete revocation.
  yield* sql`CREATE TABLE scheduling_session_capabilities_next (
    thread_id TEXT PRIMARY KEY,
    provider_instance_id TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('codex','claudeAgent','grok','gemini')),
    session_generation TEXT NOT NULL UNIQUE,
    runtime_generation TEXT NOT NULL,
    active INTEGER NOT NULL CHECK (active IN (0,1)),
    token_digest TEXT NOT NULL UNIQUE CHECK (length(token_digest) = 64)
  )`;
  yield* sql`INSERT INTO scheduling_session_capabilities_next
    SELECT thread_id,provider_instance_id,provider,session_generation,runtime_generation,active,token_digest
    FROM scheduling_session_capabilities`;
  yield* sql`DROP TRIGGER scheduling_session_hard_delete`;
  // Both triggers reference the table by name. Reinstall them within the
  // migration transaction so ALTER never parses a dangling reference.
  yield* sql`DROP TRIGGER trg_scheduled_followups_account_review`;
  yield* sql`DROP TABLE scheduling_session_capabilities`;
  yield* sql`ALTER TABLE scheduling_session_capabilities_next RENAME TO scheduling_session_capabilities`;
  yield* installAccountReview;
  yield* sql`CREATE TRIGGER scheduling_session_hard_delete
    AFTER INSERT ON hard_deleted_threads
    BEGIN DELETE FROM scheduling_session_capabilities WHERE thread_id = NEW.thread_id; END`;
});
