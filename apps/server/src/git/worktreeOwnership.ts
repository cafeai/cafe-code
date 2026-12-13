import { GitCommandError } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// This is an infrequent, explicitly requested operation. Refuse an incomplete
// inventory instead of letting a truncated result authorize deletion.
const MAX_WORKSPACE_ROOTS = 4_096;

/**
 * The Git driver supplies the canonical registered worktree after inspecting
 * local files. Consult this backend's own durable paths at that point. A
 * renderer cannot enumerate archived forks or know which batch members
 * committed. A chat in Trash keeps its path for Undo until permanent purge.
 */
export const makeWorktreeOwnershipCheck = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return Effect.fn("GitWorkflowService.checkWorktreeOwnership")(function* (
    cwd: string,
    target: string,
  ) {
    const refuse = () =>
      new GitCommandError({
        operation: "GitWorkflowService.removeWorktree",
        command: "git worktree remove",
        cwd,
        detail: "This worktree is still in use or its ownership could not be verified.",
      });

    // Read only workspace bindings. A project or provider may use this
    // directory (or a subdirectory) directly, without a thread worktree path.
    // Group duplicate paths in SQLite before any filesystem queries.
    const readRoots = sql<{ readonly root: string }>`
      SELECT worktree_path AS root FROM projection_threads WHERE worktree_path IS NOT NULL
      UNION SELECT workspace_root FROM projection_projects WHERE deleted_at IS NULL
      UNION SELECT extra.value FROM projection_projects AS projects,
        json_each(projects.additional_workspace_roots_json) AS extra
        WHERE projects.deleted_at IS NULL
      UNION SELECT json_extract(runtime_payload_json, '$.cwd') FROM provider_session_runtime
        WHERE json_extract(runtime_payload_json, '$.cwd') IS NOT NULL
      LIMIT ${MAX_WORKSPACE_ROOTS + 1}
    `.pipe(Effect.mapError(refuse));
    const roots = yield* readRoots;
    if (roots.length > MAX_WORKSPACE_ROOTS) return yield* refuse();

    const targetInfo = yield* fileSystem.stat(target).pipe(Effect.mapError(refuse));
    const inside = (root: string) => {
      const relative = path.relative(target, root);
      return (
        relative === "" ||
        (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      );
    };
    for (const { root } of roots) {
      if (typeof root !== "string" || !path.isAbsolute(root) || inside(root))
        return yield* refuse();
      // A previously removed, unrelated root cannot be an alias of this
      // existing checkout. Access refusal and other failures remain uncertain.
      const canonical = yield* fileSystem
        .realPath(root)
        .pipe(
          Effect.catch((error) =>
            error.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.fail(refuse()),
          ),
        );
      if (canonical === null) continue;
      if (inside(canonical)) return yield* refuse();

      // Windows short names and other aliases may survive realpath. Treat
      // device/inode pairs as comparison keys only, never as a Git cwd.
      const info = yield* fileSystem.stat(canonical).pipe(Effect.mapError(refuse));
      if (
        targetInfo.dev === info.dev &&
        Option.isSome(targetInfo.ino) &&
        targetInfo.ino.value !== 0 &&
        Option.isSome(info.ino) &&
        info.ino.value === targetInfo.ino.value
      )
        return yield* refuse();
    }

    // Reread after filesystem IO. Do not hold a database writer across Git
    // or allow a newly bound alias to escape the inventory we inspected.
    const inspected = new Set(roots.map(({ root }) => root));
    const current = yield* readRoots;
    if (current.length !== roots.length || current.some(({ root }) => !inspected.has(root))) {
      return yield* refuse();
    }
  });
});
