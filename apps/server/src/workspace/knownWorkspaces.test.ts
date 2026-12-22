import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { isKnownWorkspaceFolder } from "./knownWorkspaces.ts";

const encodeStringArrayJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

describe("isKnownWorkspaceFolder", () => {
  it.effect(
    "matches live project roots, additional roots, worktrees, and standalone workspaces by real path",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-known-ws-base-" });
        const parentDir = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-known-ws-parent-" });

        const projDir = path.join(parentDir, "proj");
        const projSubDir = path.join(projDir, "sub");
        const projSiblingDir = path.join(parentDir, "proj-other");
        const additionalDir = path.join(parentDir, "extra");
        const worktreeDir = path.join(parentDir, "worktree");
        const deletedWorktreeDir = path.join(parentDir, "deleted-worktree");
        const hardDeletedWorktreeDir = path.join(parentDir, "hard-deleted-worktree");
        const liveStandaloneId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
        const deletedStandaloneId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
        const cleanupStandaloneId = "cccccccc-dddd-4eee-8fff-000000000000";
        const liveStandaloneDir = path.join(baseDir, "standalone-workspaces", liveStandaloneId);
        const deletedStandaloneDir = path.join(
          baseDir,
          "standalone-workspaces",
          deletedStandaloneId,
        );
        const cleanupStandaloneDir = path.join(
          baseDir,
          "standalone-workspaces",
          cleanupStandaloneId,
        );

        for (const dir of [
          projDir,
          projSubDir,
          projSiblingDir,
          additionalDir,
          worktreeDir,
          deletedWorktreeDir,
          hardDeletedWorktreeDir,
          liveStandaloneDir,
          deletedStandaloneDir,
          cleanupStandaloneDir,
        ]) {
          yield* fs.makeDirectory(dir, { recursive: true });
        }
        const symlinkToProj = path.join(parentDir, "proj-link");
        yield* fs.symlink(projDir, symlinkToProj);
        const regularFile = path.join(parentDir, "not-a-dir.txt");
        yield* fs.writeFileString(regularFile, "hello");

        const testLayer = Layer.mergeAll(
          SqlitePersistenceMemory,
          ServerConfig.layerTest(parentDir, baseDir),
          NodeServices.layer,
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const nowIso = "2026-10-03T00:00:00.000Z";
          yield* sql`
            INSERT INTO projection_projects (
              project_id,
              title,
              workspace_root,
              additional_workspace_roots_json,
              scripts_json,
              created_at,
              updated_at
            )
            VALUES (
              'p-live',
              'Live',
              ${projDir},
              ${encodeStringArrayJson([additionalDir])},
              '[]',
              ${nowIso},
              ${nowIso}
            )
          `;
          yield* sql`
            INSERT INTO projection_threads (
              thread_id,
              project_id,
              title,
              worktree_path,
              created_at,
              updated_at,
              deleted_at
            )
            VALUES
              ('t-wt-live', 'p-live', 'WT Live', ${worktreeDir}, ${nowIso}, ${nowIso}, NULL),
              ('t-wt-del', 'p-live', 'WT Deleted', ${deletedWorktreeDir}, ${nowIso}, ${nowIso}, ${nowIso}),
              ('t-wt-hard', 'p-live', 'WT Hard', ${hardDeletedWorktreeDir}, ${nowIso}, ${nowIso}, NULL),
              ('t-sa-live', NULL, 'SA Live', NULL, ${nowIso}, ${nowIso}, NULL),
              ('t-sa-del', NULL, 'SA Deleted', NULL, ${nowIso}, ${nowIso}, ${nowIso}),
              ('t-sa-clean', NULL, 'SA Cleanup', NULL, ${nowIso}, ${nowIso}, NULL)
          `;
          yield* sql`
            INSERT INTO hard_deleted_threads (thread_id, deleted_at)
            VALUES ('t-wt-hard', ${nowIso})
          `;
          yield* sql`
            INSERT INTO standalone_thread_workspaces (
              thread_id,
              workspace_id,
              created_at,
              cleanup_name
            )
            VALUES
              ('t-sa-live', ${liveStandaloneId}, ${nowIso}, NULL),
              ('t-sa-del', ${deletedStandaloneId}, ${nowIso}, NULL),
              ('t-sa-clean', ${cleanupStandaloneId}, ${nowIso}, 'cleanup-pending')
          `;

          // Allowed folders
          assert.equal(yield* isKnownWorkspaceFolder(projDir), true);
          assert.equal(yield* isKnownWorkspaceFolder(symlinkToProj), true);
          assert.equal(yield* isKnownWorkspaceFolder(additionalDir), true);
          assert.equal(yield* isKnownWorkspaceFolder(worktreeDir), true);
          assert.equal(yield* isKnownWorkspaceFolder(liveStandaloneDir), true);

          // Refused folders
          assert.equal(yield* isKnownWorkspaceFolder(parentDir), false);
          assert.equal(yield* isKnownWorkspaceFolder(projSiblingDir), false);
          assert.equal(yield* isKnownWorkspaceFolder(projSubDir), false);
          assert.equal(yield* isKnownWorkspaceFolder(deletedWorktreeDir), false);
          assert.equal(yield* isKnownWorkspaceFolder(hardDeletedWorktreeDir), false);
          assert.equal(yield* isKnownWorkspaceFolder(deletedStandaloneDir), false);
          assert.equal(yield* isKnownWorkspaceFolder(cleanupStandaloneDir), false);
          assert.equal(
            yield* isKnownWorkspaceFolder(path.join(baseDir, "standalone-workspaces")),
            false,
          );
          assert.equal(yield* isKnownWorkspaceFolder(path.join(parentDir, "missing")), false);
          assert.equal(yield* isKnownWorkspaceFolder(regularFile), false);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
