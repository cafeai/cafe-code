import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// This is the recovery record, not a projection. Never recreate it during
// event replay. A reservation has no native id until both sides have agreed.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE astrea_thread_bindings (
      thread_id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      profile_id TEXT NOT NULL CHECK (length(profile_id) = 64),
      account_key TEXT NOT NULL CHECK (length(account_key) = 64),
      creation_id TEXT NOT NULL UNIQUE CHECK (length(creation_id) = 36),
      native_id TEXT UNIQUE,
      CHECK (native_id IS NULL OR length(native_id) BETWEEN 8 AND 128)
    ) WITHOUT ROWID`;
  yield* sql`CREATE TRIGGER astrea_binding_reserve BEFORE INSERT ON astrea_thread_bindings
    WHEN NEW.native_id IS NOT NULL
      OR EXISTS (SELECT 1 FROM hard_deleted_threads WHERE thread_id = NEW.thread_id)
    BEGIN SELECT RAISE(ABORT, 'invalid AstreaAI reservation'); END`;
  yield* sql`CREATE TRIGGER astrea_binding_complete_once BEFORE UPDATE ON astrea_thread_bindings
    WHEN OLD.native_id IS NOT NULL OR NEW.native_id IS NULL
      OR NEW.thread_id IS NOT OLD.thread_id OR NEW.instance_id IS NOT OLD.instance_id
      OR NEW.profile_id IS NOT OLD.profile_id OR NEW.account_key IS NOT OLD.account_key
      OR NEW.creation_id IS NOT OLD.creation_id
    BEGIN SELECT RAISE(ABORT, 'invalid AstreaAI binding transition'); END`;
  yield* sql`CREATE TRIGGER astrea_binding_retire AFTER INSERT ON hard_deleted_threads
    BEGIN DELETE FROM astrea_thread_bindings WHERE thread_id = NEW.thread_id; END`;
});
