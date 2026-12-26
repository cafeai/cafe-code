import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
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
