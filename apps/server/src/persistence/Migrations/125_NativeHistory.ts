import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// A runtime cursor is mutable. A creation record is private, survives a
// provider change, and can never be manufactured by reading a transcript.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE provider_native_history (
      thread_id TEXT NOT NULL,
      driver TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      native_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      cwd TEXT NOT NULL,
      account TEXT NOT NULL,
      owned INTEGER NOT NULL CHECK (owned IN (0,1)),
      claimed INTEGER NOT NULL DEFAULT 0 CHECK (claimed IN (0,1)),
      PRIMARY KEY (thread_id, driver, native_id, scope)
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX idx_native_history_owner
    ON provider_native_history (driver, native_id, thread_id)`;
  // Every daemon and the orchestration store have their own purge boundary.
  // Even a late open or a repeated quiesce must leave no native coordinates.
  yield* sql`CREATE TRIGGER native_history_no_resurrection BEFORE INSERT ON provider_native_history
    WHEN EXISTS (SELECT 1 FROM hard_deleted_threads WHERE thread_id = NEW.thread_id)
    BEGIN SELECT RAISE(ABORT, 'retired native history'); END`;
  // The only mutable bit is a one-way claim. A stale writer must never
  // transfer a receipt to another chat, promote a resume or reset a claim.
  yield* sql`CREATE TRIGGER native_history_claim_only BEFORE UPDATE ON provider_native_history
    WHEN NEW.thread_id IS NOT OLD.thread_id OR NEW.driver IS NOT OLD.driver
      OR NEW.instance_id IS NOT OLD.instance_id OR NEW.native_id IS NOT OLD.native_id
      OR NEW.scope IS NOT OLD.scope OR NEW.cwd IS NOT OLD.cwd OR NEW.account IS NOT OLD.account
      OR NEW.owned IS NOT OLD.owned OR OLD.owned <> 1 OR OLD.claimed <> 0 OR NEW.claimed <> 1
      OR EXISTS (SELECT 1 FROM hard_deleted_threads WHERE thread_id = NEW.thread_id)
    BEGIN SELECT RAISE(ABORT, 'invalid native history transition'); END`;
  yield* sql`CREATE TRIGGER native_history_retire AFTER INSERT ON hard_deleted_threads
    BEGIN DELETE FROM provider_native_history WHERE thread_id = NEW.thread_id; END`;
});
