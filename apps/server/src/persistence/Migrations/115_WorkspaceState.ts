import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Normalized server-scoped workspace state (Tier 3B) and synced Desk structure.
 *
 * Moves shared workspace preferences, project ordering/hiding/grouping overrides,
 * model favorites/ordering, pricing overrides, error/update dismissals, and Desk
 * groups/tabs/layout out of the monolithic `client-settings.json` file into
 * atomic SQLite tables so concurrent multi-client edits never clobber each other.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS workspace_preferences (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      sidebar_project_grouping_mode TEXT NOT NULL,
      sidebar_project_sort_order TEXT NOT NULL,
      sidebar_thread_sort_order TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS workspace_project_order (
      project_id TEXT PRIMARY KEY,
      position INTEGER NOT NULL CHECK (position >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_workspace_project_order_pos
    ON workspace_project_order(position, project_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS workspace_hidden_projects (
      project_key TEXT PRIMARY KEY,
      created_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS workspace_project_grouping_overrides (
      project_key TEXT PRIMARY KEY,
      mode TEXT NOT NULL
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS workspace_model_favorites (
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      position INTEGER NOT NULL CHECK (position >= 0),
      PRIMARY KEY (provider, model)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_workspace_model_favorites_pos
    ON workspace_model_favorites(position, provider, model)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS workspace_provider_model_prefs (
      instance_id TEXT PRIMARY KEY,
      hidden_models_json TEXT NOT NULL CHECK (json_valid(hidden_models_json)),
      model_order_json TEXT NOT NULL CHECK (json_valid(model_order_json))
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS workspace_model_pricing_overrides (
      model_key TEXT PRIMARY KEY,
      input REAL NOT NULL,
      cached_input REAL NOT NULL,
      cache_write REAL NOT NULL,
      output REAL NOT NULL
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS workspace_dismissed_errors (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      observed_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, thread_id)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS workspace_dismissed_provider_updates (
      update_key TEXT PRIMARY KEY,
      dismissed_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS workspace_desk_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      desk_json TEXT NOT NULL CHECK (json_valid(desk_json)),
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
});
