import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Migration 129 validated the exact pair of worktree ledger entries.
  // An existing runtime already has the native grant column and event feed.
  const [prior] = yield* sql<{
    name: string;
  }>`SELECT name FROM effect_sql_migrations WHERE migration_id = 128`;
  if (prior?.name === "BehaviorPluginRuntime") return;
  // A daemon can miss intervening disable/enable transitions. The durable
  // grant distinguishes revocation from a normal update of a draining driver.
  yield* sql`ALTER TABLE behavior_plugin_revisions ADD COLUMN native_grant_id TEXT`;
  yield* sql`
    CREATE TABLE behavior_plugin_state (
      plugin_id TEXT PRIMARY KEY,
      digest TEXT NOT NULL,
      version INTEGER NOT NULL,
      cursor INTEGER NOT NULL,
      observing INTEGER NOT NULL,
      pending_gap INTEGER NOT NULL DEFAULT 0,
      gaps INTEGER NOT NULL,
      evictions TEXT NOT NULL,
      program_version INTEGER,
      program_state TEXT NOT NULL,
      program_view TEXT NOT NULL,
      salt TEXT NOT NULL,
      halted INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE behavior_plugin_items (
      plugin_id TEXT NOT NULL,
      collection_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      outcome TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      PRIMARY KEY (plugin_id, collection_id, thread_id)
    ) STRICT, WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX behavior_items_by_thread ON behavior_plugin_items(thread_id,turn_id)`;
  // Never retain tokens, paths, prompts, activity payloads or titles. Avoid
  // constraints on values copied by a trigger in a host projection write.
  yield* sql`
    CREATE TABLE behavior_plugin_feed (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT, turn_id TEXT, outcome TEXT, occurred_at TEXT
    )
  `;
  yield* sql`CREATE INDEX behavior_feed_by_thread ON behavior_plugin_feed(thread_id)`;
  yield* sql`
    CREATE TRIGGER behavior_plugin_trim AFTER INSERT ON behavior_plugin_feed
    WHEN NEW.sequence > 4096
    BEGIN
      DELETE FROM behavior_plugin_feed WHERE sequence <= NEW.sequence - 4096;
    END
  `;
  // A blanket INSERT trigger would publish copied histories on forks and
  // reverts. Missing-row terminal branches are explicit in ProjectionPipeline.
  // Reconciliation performs direct SQL, hence the transition trigger here.
  yield* sql`
    CREATE TRIGGER behavior_plugin_turn AFTER UPDATE OF state ON projection_turns
    WHEN NEW.turn_id IS NOT NULL AND NEW.turn_id = OLD.turn_id AND (
      (OLD.state IN ('running','pending') AND NEW.state IN ('error','completed','interrupted'))
      OR (OLD.state IN ('error','completed','interrupted') AND NEW.state IN ('running','pending'))
    ) AND EXISTS (SELECT 1 FROM behavior_plugin_state WHERE observing = 1)
      AND NOT EXISTS (SELECT 1 FROM hard_deleted_threads WHERE thread_id=NEW.thread_id)
    BEGIN
      INSERT INTO behavior_plugin_feed(thread_id,turn_id,outcome,occurred_at)
        VALUES(NEW.thread_id,NEW.turn_id,
          CASE WHEN NEW.state IN ('running','pending') THEN NULL ELSE NEW.state END,
          coalesce(NEW.completed_at,NEW.started_at,NEW.requested_at));
    END
  `;
  yield* sql`
    CREATE TRIGGER behavior_plugin_revoked AFTER UPDATE OF grant_digest ON behavior_plugin_revisions
    WHEN NEW.grant_digest IS NULL
    BEGIN
      UPDATE behavior_plugin_revisions SET native_grant_id = NULL
        WHERE plugin_id = NEW.plugin_id AND native_grant_id IS NOT NULL;
      UPDATE behavior_plugin_state SET observing = 0 WHERE plugin_id = NEW.plugin_id;
      DELETE FROM behavior_plugin_feed WHERE NOT EXISTS (
        SELECT 1 FROM behavior_plugin_state WHERE observing = 1);
    END
  `;
  yield* sql`
    CREATE TRIGGER behavior_plugin_removed AFTER DELETE ON behavior_plugin_revisions
    BEGIN
      DELETE FROM behavior_plugin_items WHERE plugin_id = OLD.plugin_id;
      DELETE FROM behavior_plugin_state WHERE plugin_id = OLD.plugin_id;
      DELETE FROM behavior_plugin_feed WHERE NOT EXISTS (
        SELECT 1 FROM behavior_plugin_state WHERE observing = 1);
    END
  `;
  // Advance the per-plugin CAS before erasing references. An already running
  // reducer may still hold the deleted row or an unconsumed event.
  yield* sql`
    CREATE TRIGGER behavior_plugin_purge AFTER INSERT ON hard_deleted_threads
    BEGIN
      UPDATE behavior_plugin_state SET version = version + 1
        WHERE plugin_id IN (SELECT plugin_id FROM behavior_plugin_items WHERE thread_id = NEW.thread_id)
          OR (observing = 1 AND EXISTS (SELECT 1 FROM behavior_plugin_feed
                WHERE thread_id = NEW.thread_id AND sequence > behavior_plugin_state.cursor));
      DELETE FROM behavior_plugin_items WHERE thread_id = NEW.thread_id;
      DELETE FROM behavior_plugin_feed WHERE thread_id = NEW.thread_id;
    END
  `;
});
