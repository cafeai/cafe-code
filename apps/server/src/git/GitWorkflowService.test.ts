// @effect-diagnostics-next-line nodeBuiltinImport:off - Check the native long path even when the Windows temp root uses a short name.
import { realpath } from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { makeWorktreeOwnershipCheck } from "./worktreeOwnership.ts";
import { SqlitePersistenceTest } from "../persistence/Sqlite.test.fixture.ts";

describe("explicit Git worktree removal", () => {
  it.effect("protects archived forks, survivors of a partial batch and restorable chats", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const check = yield* makeWorktreeOwnershipCheck;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const raw = yield* fs.makeTempDirectoryScoped();
      const target = yield* Effect.promise(() => realpath(raw));
      const alias = process.platform === "win32" ? raw : path.join(cwd, "archived-alias");
      if (process.platform !== "win32") yield* fs.symlink(target, alias);
      const now = "2026-10-07T00:00:00.000Z";
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at
        ) VALUES ('project', 'Test', ${cwd}, '[]', ${now}, ${now})
      `;
      // The project itself lives elsewhere. With no chat binding, this
      // linked directory passes the ownership check.
      yield* check(cwd, target);
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, worktree_path, archived_at, created_at, updated_at
        ) VALUES ('fork', 'project', 'Fork', ${alias}, ${now}, ${now}, ${now})
      `;
      assert.include((yield* Effect.flip(check(cwd, target))).detail, "still in use");

      // Model a sibling that remains active after the first deletion, then
      // the final reversible move to Trash. Only a purge releases its path.
      yield* sql`UPDATE projection_threads SET archived_at = NULL, worktree_path = ${target}`;
      assert.include((yield* Effect.flip(check(cwd, target))).detail, "still in use");
      yield* sql`UPDATE projection_threads SET deleted_at = ${now}`;
      assert.include((yield* Effect.flip(check(cwd, target))).detail, "still in use");
      yield* sql`DELETE FROM projection_threads WHERE thread_id = 'fork'`;
      yield* check(cwd, target);

      // A project or provider can use a subtree directly even if no thread
      // lists the containing worktree. Inspect both independently.
      const nested = path.join(alias, "package");
      yield* fs.makeDirectory(nested);
      yield* sql`UPDATE projection_projects SET additional_workspace_roots_json = json_array(${nested})`;
      assert.include((yield* Effect.flip(check(cwd, target))).detail, "still in use");
      yield* sql`UPDATE projection_projects SET additional_workspace_roots_json = '[]'`;
      yield* check(cwd, target);
      yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id, provider_name, adapter_key, status, last_seen_at, runtime_payload_json
        ) VALUES ('runtime', 'codex', 'codex:default', 'running', ${now}, json_object('cwd', ${nested}))
      `;
      assert.include((yield* Effect.flip(check(cwd, target))).detail, "still in use");
      assert.equal(yield* fs.exists(nested), true);
    }).pipe(Effect.provide(SqlitePersistenceTest.pipe(Layer.provideMerge(NodeServices.layer)))),
  );
});
