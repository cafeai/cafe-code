// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolve Windows 8.3 paths natively and retain the full width of file IDs.
import { realpath, stat } from "node:fs/promises";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

class DirectoryInspectionError extends Data.TaggedError("DirectoryInspectionError") {}

interface WorktreeDirectory {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * Windows Git may expand the short name in TEMP, while callback realpath
 * retains it. Use the native final name for containment checks (including
 * nested workspace roots), and compare the volume and file ID separately.
 * A missing directory is meaningful for stale registrations. A failed stat
 * after resolution is a race and must refuse removal.
 */
export function inspectWorktreeDirectory(
  fs: FileSystem.FileSystem,
  value: string,
): Effect.Effect<WorktreeDirectory | null, DirectoryInspectionError> {
  if (process.platform === "win32") {
    return Effect.tryPromise({
      try: async () => {
        let path: string;
        try {
          path = await realpath(value);
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
          throw error;
        }
        const info = await stat(path, { bigint: true });
        if (!info.isDirectory()) throw new Error("Expected a worktree directory.");
        return { path, dev: info.dev, ino: info.ino };
      },
      catch: () => new DirectoryInspectionError(),
    });
  }

  return Effect.gen(function* () {
    const path = yield* fs
      .realPath(value)
      .pipe(
        Effect.catch((error) =>
          error.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.fail(error),
        ),
      );
    if (path === null) return null;
    const info = yield* fs.stat(path);
    return { path, dev: BigInt(info.dev), ino: BigInt(Option.getOrElse(info.ino, () => 0)) };
  }).pipe(Effect.mapError(() => new DirectoryInspectionError()));
}

// Never turn the comparison key into a working directory or Git argument.
// With no file ID, only an exact canonical pathname establishes equality.
export const sameWorktreeDirectory = (a: WorktreeDirectory, b: WorktreeDirectory) =>
  a.ino !== 0n && b.ino !== 0n ? a.dev === b.dev && a.ino === b.ino : a.path === b.path;
