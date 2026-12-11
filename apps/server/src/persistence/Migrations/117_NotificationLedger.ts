import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Durable notification ledger, Desktop active-presence timestamp, and Phase 4
 * native mobile push subscription store.
 *
 * - `pending_notifications` records unresolved turn completions, user-input
 *   prompts, and approval requests so 15-minute Desktop-inactivity catch-up
 *   flushes and cross-device dismissals survive restarts cleanly.
 * - `notification_presence_meta` tracks `last_desktop_active_at_ms` so the
 *   15-minute inactivity countdown remains accurate across reconnects/restarts.
 * - `native_push_subscriptions` prepares the server-side device token registry
 *   for FCM / APNs (reconciled against `SessionCredentialService` so revoking
 *   a session removes its native push tokens).
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS pending_notifications (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      tag TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      phone_notified_at TEXT,
      FOREIGN KEY (thread_id) REFERENCES projection_threads(thread_id) ON DELETE CASCADE
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_pending_notifications_thread
    ON pending_notifications (thread_id, resolved_at)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_pending_notifications_catchup
    ON pending_notifications (resolved_at, phone_notified_at, created_at)
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS trg_pending_notifications_hard_deleted_thread_insert
    BEFORE INSERT ON pending_notifications
    WHEN EXISTS (
      SELECT 1 FROM hard_deleted_threads WHERE thread_id = NEW.thread_id
    )
    BEGIN
      SELECT RAISE(ABORT, 'hard-deleted thread is permanently retired');
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS trg_pending_notifications_hard_deleted_thread_update
    BEFORE UPDATE ON pending_notifications
    WHEN EXISTS (
      SELECT 1 FROM hard_deleted_threads WHERE thread_id = NEW.thread_id
    )
    BEGIN
      SELECT RAISE(ABORT, 'hard-deleted thread is permanently retired');
    END
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS notification_presence_meta (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      last_desktop_active_at_ms INTEGER NOT NULL
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS native_push_subscriptions (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      notify_on_completion INTEGER NOT NULL DEFAULT 1,
      notify_on_user_input INTEGER NOT NULL DEFAULT 1,
      ui_locale TEXT NOT NULL DEFAULT 'en',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_native_push_subscriptions_session
    ON native_push_subscriptions (session_id)
  `;
});
