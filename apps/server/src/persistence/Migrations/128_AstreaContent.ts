import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import astreaBindings from "./127_AstreaThreadBindings.ts";

// Only routing and recovery metadata belong here. In particular none of these
// rows may contain a display name, a snippet or serialized provider output.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The plugin worktree also used 127. Its ledger entry must stay intact,
  // but the binding table must exist before we attach the privacy triggers.
  const [prior] = yield* sql<{
    name: string;
  }>`SELECT name FROM effect_sql_migrations WHERE migration_id = 127`;
  if (prior?.name === "BehaviorPlugins") yield* astreaBindings;
  else if (prior?.name !== "AstreaThreadBindings")
    return yield* Effect.die(new Error("Unrecognized database migration 127 lineage."));
  yield* sql`CREATE TABLE astrea_content_owners (
    thread_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL,
    account_key TEXT NOT NULL CHECK(length(account_key)=64),
    profile_id TEXT NOT NULL CHECK(length(profile_id)=64)
  ) WITHOUT ROWID`;
  yield* sql`CREATE TRIGGER astrea_content_admit BEFORE INSERT ON astrea_content_owners
    WHEN EXISTS (SELECT 1 FROM hard_deleted_threads WHERE thread_id=NEW.thread_id)
      OR EXISTS (SELECT 1 FROM astrea_thread_bindings WHERE thread_id=NEW.thread_id
        AND (instance_id!=NEW.instance_id OR account_key!=NEW.account_key OR profile_id!=NEW.profile_id))
      OR EXISTS (SELECT 1 FROM projection_threads WHERE thread_id=NEW.thread_id AND
        COALESCE(json_extract(model_selection_json,'$.instanceId'),json_extract(model_selection_json,'$.provider'),'')!=NEW.instance_id)
      OR EXISTS (SELECT 1 FROM provider_native_history WHERE thread_id=NEW.thread_id
        AND (driver!='axiom' OR instance_id!=NEW.instance_id OR account IS NOT NEW.account_key OR claimed=1))
    BEGIN SELECT RAISE(ABORT,'invalid AstreaAI content owner'); END`;
  yield* sql`CREATE TRIGGER astrea_content_bind BEFORE INSERT ON astrea_thread_bindings
    WHEN EXISTS (SELECT 1 FROM astrea_content_owners WHERE thread_id=NEW.thread_id
      AND (instance_id!=NEW.instance_id OR account_key!=NEW.account_key OR profile_id!=NEW.profile_id))
    BEGIN SELECT RAISE(ABORT,'invalid AstreaAI content binding'); END`;
  yield* sql`CREATE TRIGGER astrea_content_immutable BEFORE UPDATE ON astrea_content_owners
    BEGIN SELECT RAISE(ABORT,'invalid AstreaAI ownership change'); END`;
  yield* sql`CREATE TABLE astrea_content_claims (thread_id TEXT PRIMARY KEY) WITHOUT ROWID`;
  yield* sql`CREATE TABLE astrea_content_references (
    sequence INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, kind TEXT NOT NULL,
    item_id TEXT NOT NULL, record_id TEXT NOT NULL UNIQUE
  )`;
  yield* sql`CREATE INDEX astrea_content_by_item ON astrea_content_references(thread_id,kind,item_id,sequence)`;
  // A consented adoption must retry with the same nonce even if the CLI
  // committed before the response was lost. Normal opens cannot use it.
  yield* sql`CREATE TABLE astrea_migration_reservations (
    thread_id TEXT PRIMARY KEY, creation_id TEXT NOT NULL UNIQUE, native_id TEXT NOT NULL UNIQUE
  ) WITHOUT ROWID`;
  // Written in the event migration transaction. Original names, fingerprints
  // and filesystem identities stay in the provider's encrypted manifest.
  yield* sql`CREATE TABLE astrea_migration_cleanup (
    thread_id TEXT PRIMARY KEY, record_id TEXT NOT NULL UNIQUE,
    attachment_count INTEGER NOT NULL CHECK(attachment_count>0)
  ) WITHOUT ROWID`;
  yield* sql`CREATE TABLE astrea_media_handles (
    id TEXT PRIMARY KEY,thread_id TEXT NOT NULL, created_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('provisional','retained','media','discarded'))
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX astrea_media_by_thread ON astrea_media_handles(thread_id)`;
  yield* sql`CREATE TRIGGER astrea_media_admit BEFORE INSERT ON astrea_media_handles
    WHEN EXISTS (SELECT 1 FROM hard_deleted_threads WHERE thread_id=NEW.thread_id)
    BEGIN SELECT RAISE(ABORT,'retired AstreaAI media'); END`;
  yield* sql`CREATE TRIGGER astrea_content_retire AFTER INSERT ON hard_deleted_threads
    BEGIN
      DELETE FROM astrea_content_references WHERE thread_id=NEW.thread_id;
      DELETE FROM astrea_content_owners WHERE thread_id=NEW.thread_id;
      DELETE FROM astrea_content_claims WHERE thread_id=NEW.thread_id;
      DELETE FROM astrea_media_handles WHERE thread_id=NEW.thread_id;
      DELETE FROM astrea_migration_reservations WHERE thread_id=NEW.thread_id;
      DELETE FROM astrea_migration_cleanup WHERE thread_id=NEW.thread_id;
    END`;
});
