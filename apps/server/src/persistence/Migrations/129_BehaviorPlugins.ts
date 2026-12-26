import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import astreaContent from "./128_AstreaContent.ts";

export const behaviorPluginSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE behavior_plugin_registry (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      generation INTEGER NOT NULL CHECK (generation BETWEEN 0 AND 9007199254740991)
    ) STRICT
  `;
  yield* sql`INSERT INTO behavior_plugin_registry (singleton, generation) VALUES (1, 0)`;

  // Only an explicit approval can populate grant_digest. Keep the exact ZIP
  // so restart validation covers the capability declarations as well.
  yield* sql`
    CREATE TABLE behavior_plugin_revisions (
      plugin_id TEXT PRIMARY KEY CHECK (length(plugin_id) BETWEEN 1 AND 64),
      digest TEXT NOT NULL CHECK (length(digest) = 64),
      archive BLOB NOT NULL CHECK (length(archive) BETWEEN 1 AND 262144),
      quarantined INTEGER NOT NULL DEFAULT 0 CHECK (quarantined IN (0, 1)),
      grant_digest TEXT CHECK (grant_digest IS NULL OR (quarantined = 0 AND grant_digest = digest))
    ) STRICT, WITHOUT ROWID
  `;
});

// Effect advances by number alone. Replay only the missing schema for a
// known history. Recreating the registry would discard grants and revisions.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [first, second] = yield* sql<{ name: string }>`
    SELECT name FROM effect_sql_migrations WHERE migration_id IN (127,128) ORDER BY migration_id
  `;
  if (first?.name === "AstreaThreadBindings" && second?.name === "AstreaContent") {
    return yield* behaviorPluginSchema;
  }
  if (first?.name === "BehaviorPlugins") {
    if (second?.name === "BehaviorPluginRuntime") return yield* astreaContent;
    // Upgraded from plugin registry only. Migration 128 installed both Astrea schemas.
    if (second?.name === "AstreaContent") return;
  }
  return yield* Effect.die(new Error("Unrecognized database migrations 127 and 128."));
});
