import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";

const WORKSPACE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const decodeAdditionalWorkspaceRoots = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

function parseAdditionalWorkspaceRoots(raw: string): ReadonlyArray<string> {
  try {
    return decodeAdditionalWorkspaceRoots(raw);
  } catch {
    return [];
  }
}

function sameResolvedPath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

const resolveExistingDirectoryRealPath = Effect.fn(
  "KnownWorkspaces.resolveExistingDirectoryRealPath",
)(function* (
  candidatePath: string,
): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const trimmed = candidatePath.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const resolved = path.resolve(trimmed);
  const realPath = yield* fileSystem
    .realPath(resolved)
    .pipe(Effect.catch(() => Effect.succeed(null)));
  if (realPath === null) {
    return null;
  }

  const stats = yield* fileSystem.stat(realPath).pipe(Effect.catch(() => Effect.succeed(null)));
  return stats?.type === "Directory" ? realPath : null;
});

/**
 * Checks whether `cwd` resolves to a directory Cafe currently knows about:
 * a live project's main or additional workspace root, a live thread's
 * worktree, or a live standalone chat's own workspace directory.
 */
export const isKnownWorkspaceFolder = Effect.fn("KnownWorkspaces.isKnownWorkspaceFolder")(
  function* (
    cwd: string,
  ): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path | ServerConfig> {
    const candidateRealPath = yield* resolveExistingDirectoryRealPath(cwd);
    if (candidateRealPath === null) {
      return false;
    }

    const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
    if (Option.isNone(sqlOption)) {
      return false;
    }
    const sql = sqlOption.value;
    const config = yield* ServerConfig;
    const path = yield* Path.Path;

    const standaloneRoot = path.join(config.baseDir, "standalone-workspaces");
    const standaloneRootRealPath = yield* resolveExistingDirectoryRealPath(standaloneRoot);
    if (standaloneRootRealPath !== null) {
      const workspaceId = path.basename(candidateRealPath);
      if (
        WORKSPACE_ID_RE.test(workspaceId) &&
        sameResolvedPath(path.dirname(candidateRealPath), standaloneRootRealPath)
      ) {
        const standaloneRows = yield* sql<{ readonly ok: number }>`
        SELECT 1 AS "ok"
        FROM standalone_thread_workspaces AS stw
        INNER JOIN projection_threads AS t ON t.thread_id = stw.thread_id
        WHERE stw.workspace_id = ${workspaceId}
          AND t.project_id IS NULL
          AND t.deleted_at IS NULL
          AND stw.cleanup_name IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM hard_deleted_threads AS h WHERE h.thread_id = t.thread_id
          )
        LIMIT 1
      `.pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<{ readonly ok: number }>)));
        if (standaloneRows.length > 0) {
          const expectedPath = yield* resolveExistingDirectoryRealPath(
            path.join(standaloneRoot, workspaceId),
          );
          if (expectedPath !== null && sameResolvedPath(candidateRealPath, expectedPath)) {
            return true;
          }
        }
      }
    }

    const checkedRawPaths = new Set<string>();
    const matchesAnyKnownPath = Effect.fn("KnownWorkspaces.matchesAnyKnownPath")(function* (
      rawPaths: Iterable<string>,
    ) {
      for (const rawPath of rawPaths) {
        const trimmed = rawPath.trim();
        if (trimmed.length === 0 || checkedRawPaths.has(trimmed)) {
          continue;
        }
        checkedRawPaths.add(trimmed);
        const knownRealPath = yield* resolveExistingDirectoryRealPath(trimmed);
        if (knownRealPath !== null && sameResolvedPath(candidateRealPath, knownRealPath)) {
          return true;
        }
      }
      return false;
    });

    const projectRows = yield* sql<{
      readonly workspaceRoot: string;
      readonly additionalWorkspaceRootsJson: string;
    }>`
    SELECT
      workspace_root AS "workspaceRoot",
      additional_workspace_roots_json AS "additionalWorkspaceRootsJson"
    FROM projection_projects
    WHERE deleted_at IS NULL
  `.pipe(
      Effect.catch(() =>
        Effect.succeed(
          [] as ReadonlyArray<{
            readonly workspaceRoot: string;
            readonly additionalWorkspaceRootsJson: string;
          }>,
        ),
      ),
    );

    const projectPaths: Array<string> = [];
    for (const row of projectRows) {
      projectPaths.push(row.workspaceRoot);
      for (const additional of parseAdditionalWorkspaceRoots(row.additionalWorkspaceRootsJson)) {
        projectPaths.push(additional);
      }
    }
    if (yield* matchesAnyKnownPath(projectPaths)) {
      return true;
    }

    const worktreeRows = yield* sql<{ readonly worktreePath: string }>`
    SELECT DISTINCT t.worktree_path AS "worktreePath"
    FROM projection_threads AS t
    WHERE t.deleted_at IS NULL
      AND t.worktree_path IS NOT NULL
      AND t.worktree_path != ''
      AND NOT EXISTS (
        SELECT 1 FROM hard_deleted_threads AS h WHERE h.thread_id = t.thread_id
      )
      AND (
        t.project_id IS NULL
        OR EXISTS (
          SELECT 1 FROM projection_projects AS p
          WHERE p.project_id = t.project_id
            AND p.deleted_at IS NULL
        )
      )
  `.pipe(
      Effect.catch(() => Effect.succeed([] as ReadonlyArray<{ readonly worktreePath: string }>)),
    );

    return yield* matchesAnyKnownPath(worktreeRows.map((row) => row.worktreePath));
  },
);
