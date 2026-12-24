// Existing files need a write-only open without create or truncate and exact
// descriptor identity. Effect FileSystem does not expose those flags or bigint stats.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { constants } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { lstat, open, realpath } from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import {
  WorkspaceFileSystem,
  WorkspaceFileSystemError,
  type WorkspaceFileSystemShape,
} from "../Services/WorkspaceFileSystem.ts";
import { WorkspacePathOutsideRootError } from "../Services/WorkspacePaths.ts";
import { WorkspacePaths } from "../Services/WorkspacePaths.ts";

function isInsideOrEqualRoot(path: Path.Path, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative.length === 0 ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

async function overwriteWorkspaceFile(path: Path.Path, target: string, contents: string) {
  const before = await lstat(target, { bigint: true });
  if (!before.isFile()) throw new Error("Expected a regular workspace file.");
  const flags = constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(target, flags);
  try {
    const held = await file.stat({ bigint: true });
    if (
      !held.isFile() ||
      before.dev !== held.dev ||
      before.ino !== held.ino ||
      path.relative(target, await realpath(target)) !== ""
    ) {
      throw new Error("The workspace file changed before writing.");
    }
    await file.truncate(0);
    await file.writeFile(contents);
  } finally {
    await file.close();
  }
}

function isNotFoundError(error: PlatformError.PlatformError): boolean {
  return error.reason._tag === "NotFound";
}

// The Node Effect adapter uses callback realpath, which can leave 8.3
// aliases in Windows paths. Normalize existing names with the same native
// resolver as the descriptor check. Do this for roots and targets together,
// before the containment check, never by relaxing the final identity check.
const canonicalExisting = (cwd: string, relativePath: string, existing: string) =>
  process.platform !== "win32"
    ? Effect.succeed(existing)
    : Effect.tryPromise({
        try: () => realpath(existing),
        catch: (cause) =>
          new WorkspaceFileSystemError({
            cwd,
            relativePath,
            operation: "workspaceFileSystem.realPath",
            detail: "Could not verify the workspace path.",
            cause,
          }),
      });

export const makeWorkspaceFileSystem = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths;

  const realPathOrFileSystemError = Effect.fn("WorkspaceFileSystem.realPath")(function* (
    cwd: string,
    relativePath: string,
    absolutePath: string,
    operation: string,
  ) {
    return yield* fileSystem.realPath(absolutePath).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceFileSystemError({
            cwd,
            relativePath,
            operation,
            detail: cause.message,
            cause,
          }),
      ),
      Effect.flatMap((existing) => canonicalExisting(cwd, relativePath, existing)),
    );
  });

  const realPathIfExists = Effect.fn("WorkspaceFileSystem.realPathIfExists")(function* (
    cwd: string,
    relativePath: string,
    absolutePath: string,
  ) {
    return yield* fileSystem.realPath(absolutePath).pipe(
      Effect.catch((cause) =>
        isNotFoundError(cause)
          ? Effect.succeed(null)
          : Effect.fail(
              new WorkspaceFileSystemError({
                cwd,
                relativePath,
                operation: "workspaceFileSystem.realPathIfExists",
                detail: cause.message,
                cause,
              }),
            ),
      ),
      Effect.flatMap((existing) =>
        existing === null ? Effect.succeed(null) : canonicalExisting(cwd, relativePath, existing),
      ),
    );
  });

  const isSymlinkEntry = Effect.fn("WorkspaceFileSystem.isSymlinkEntry")(function* (
    cwd: string,
    relativePath: string,
    absolutePath: string,
  ) {
    return yield* fileSystem.readLink(absolutePath).pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        isNotFoundError(cause)
          ? Effect.succeed(false)
          : Effect.fail(
              new WorkspaceFileSystemError({
                cwd,
                relativePath,
                operation: "workspaceFileSystem.readLink",
                detail: cause.message,
                cause,
              }),
            ),
      ),
    );
  });

  const nearestExistingRealPath = Effect.fn("WorkspaceFileSystem.nearestExistingRealPath")(
    function* (input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly absolutePath: string;
    }) {
      let currentPath = input.absolutePath;
      while (true) {
        const realPath = yield* realPathIfExists(input.cwd, input.relativePath, currentPath);
        if (realPath !== null) {
          return realPath;
        }
        const isDanglingLink = yield* isSymlinkEntry(input.cwd, input.relativePath, currentPath);
        if (isDanglingLink) {
          return yield* new WorkspacePathOutsideRootError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
          });
        }

        const parentPath = path.dirname(currentPath);
        if (parentPath === currentPath) {
          return yield* new WorkspaceFileSystemError({
            cwd: input.cwd,
            relativePath: input.relativePath,
            operation: "workspaceFileSystem.nearestExistingRealPath",
            detail: `No existing ancestor found for ${input.absolutePath}`,
          });
        }
        currentPath = parentPath;
      }
    },
  );

  const guardWriteTargetWithinRealRoot = Effect.fn(
    "WorkspaceFileSystem.guardWriteTargetWithinRealRoot",
  )(function* (input: {
    readonly cwd: string;
    readonly relativePath: string;
    readonly absolutePath: string;
    readonly requireExistingParent: boolean;
  }) {
    const rootRealPath = yield* realPathOrFileSystemError(
      input.cwd,
      input.relativePath,
      input.cwd,
      "workspaceFileSystem.realPathRoot",
    );
    const parentPath = path.dirname(input.absolutePath);
    const ancestorRealPath = input.requireExistingParent
      ? yield* realPathOrFileSystemError(
          input.cwd,
          input.relativePath,
          parentPath,
          "workspaceFileSystem.realPathParent",
        )
      : yield* nearestExistingRealPath({
          cwd: input.cwd,
          relativePath: input.relativePath,
          absolutePath: parentPath,
        });
    if (!isInsideOrEqualRoot(path, rootRealPath, ancestorRealPath)) {
      return yield* new WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }

    const candidateTargetPath = input.requireExistingParent
      ? path.join(ancestorRealPath, path.basename(input.absolutePath))
      : input.absolutePath;
    const targetRealPath = yield* realPathIfExists(
      input.cwd,
      input.relativePath,
      candidateTargetPath,
    );
    if (targetRealPath !== null) {
      if (!isInsideOrEqualRoot(path, rootRealPath, targetRealPath)) {
        return yield* new WorkspacePathOutsideRootError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
        });
      }
      return { writePath: targetRealPath, createOnly: false } as const;
    }

    const isDanglingTarget = yield* isSymlinkEntry(
      input.cwd,
      input.relativePath,
      candidateTargetPath,
    );
    if (isDanglingTarget) {
      return yield* new WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }
    if (
      input.requireExistingParent &&
      !isInsideOrEqualRoot(path, rootRealPath, candidateTargetPath)
    ) {
      return yield* new WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }

    return { writePath: candidateTargetPath, createOnly: true } as const;
  });

  const writeFile: WorkspaceFileSystemShape["writeFile"] = Effect.fn(
    "WorkspaceFileSystem.writeFile",
  )(function* (input) {
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });

    yield* guardWriteTargetWithinRealRoot({
      cwd: input.cwd,
      relativePath: input.relativePath,
      absolutePath: target.absolutePath,
      requireExistingParent: false,
    });
    yield* fileSystem.makeDirectory(path.dirname(target.absolutePath), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceFileSystemError({
            cwd: input.cwd,
            relativePath: input.relativePath,
            operation: "workspaceFileSystem.makeDirectory",
            detail: cause.message,
            cause,
          }),
      ),
    );
    const validatedTarget = yield* guardWriteTargetWithinRealRoot({
      cwd: input.cwd,
      relativePath: input.relativePath,
      absolutePath: target.absolutePath,
      requireExistingParent: true,
    });
    // Neither branch can create a file through a late dangling link.
    const writeError = (cause: unknown) =>
      new WorkspaceFileSystemError({
        cwd: input.cwd,
        relativePath: input.relativePath,
        operation: "workspaceFileSystem.writeFile",
        detail: "Could not write the workspace file.",
        cause,
      });
    if (validatedTarget.createOnly && process.platform === "win32") {
      // CREATE_NEW can follow a dangling Windows symlink that appeared after
      // validation. Publish a complete file by inserting a new directory
      // entry instead. CreateHardLink fails if the name already exists, even
      // when its target is missing. Never fall back to an unsafe direct write.
      yield* Effect.gen(function* () {
        const stage = yield* fileSystem.makeTempDirectoryScoped({
          directory: path.dirname(validatedTarget.writePath),
          prefix: ".cafe-write-",
        });
        const source = path.join(stage, "contents");
        yield* fileSystem.writeFileString(source, input.contents, { flag: "wx" });
        yield* fileSystem.link(source, validatedTarget.writePath);
      }).pipe(Effect.scoped, Effect.mapError(writeError));
    } else if (validatedTarget.createOnly) {
      yield* fileSystem
        .writeFileString(validatedTarget.writePath, input.contents, { flag: "wx" })
        .pipe(Effect.mapError(writeError));
    } else {
      yield* Effect.tryPromise({
        try: () => overwriteWorkspaceFile(path, validatedTarget.writePath, input.contents),
        catch: writeError,
      }).pipe(Effect.uninterruptible);
    }
    return { relativePath: target.relativePath };
  });
  return { writeFile } satisfies WorkspaceFileSystemShape;
});

export const WorkspaceFileSystemLive = Layer.effect(WorkspaceFileSystem, makeWorkspaceFileSystem);
