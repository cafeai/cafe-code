// @effect-diagnostics nodeBuiltinImport:off
import * as NodeServices from "@effect/platform-node/NodeServices";
import { unlinkSync, symlinkSync } from "node:fs";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { WorkspaceFileSystem } from "../Services/WorkspaceFileSystem.ts";
import { WorkspaceFileSystemLive } from "./WorkspaceFileSystem.ts";
import { WorkspacePathsLive } from "./WorkspacePaths.ts";

function createSymlinkOrSkipOnWindowsPrivilegeError(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath);
    return true;
  } catch (error) {
    if (
      process.platform === "win32" &&
      error instanceof Error &&
      "code" in error &&
      error.code === "EPERM"
    ) {
      return false;
    }
    throw error;
  }
}

const ProjectLayer = WorkspaceFileSystemLive.pipe(Layer.provide(WorkspacePathsLive));

const TestLayer = Layer.empty.pipe(
  Layer.provideMerge(ProjectLayer),
  Layer.provideMerge(WorkspacePathsLive),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-workspace-files-",
  });
});

it.layer(TestLayer)("WorkspaceFileSystemLive", (it) => {
  describe("writeFile", () => {
    it.effect("writes files relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const result = yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "plans/effect-rpc.md",
          contents: "# Plan\n",
        });
        const saved = yield* fileSystem
          .readFileString(path.join(cwd, "plans/effect-rpc.md"))
          .pipe(Effect.orDie);

        expect(result).toEqual({ relativePath: "plans/effect-rpc.md" });
        expect(saved).toBe("# Plan\n");
      }),
    );

    it.effect("rejects writes outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;

        const error = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "../escape.md",
            contents: "# nope\n",
          })
          .pipe(Effect.flip);

        expect(error.message).toContain(
          "Workspace file path must be relative to the project root: ../escape.md",
        );

        const escapedPath = path.resolve(cwd, "..", "escape.md");
        const escapedStat = yield* fileSystem
          .stat(escapedPath)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        expect(escapedStat).toBeNull();
      }),
    );

    it.effect("rejects writes through symlinked directories outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const outside = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;

        if (!createSymlinkOrSkipOnWindowsPrivilegeError(outside, path.join(cwd, "linked"))) {
          return;
        }

        const error = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "linked/nested/escape.md",
            contents: "# nope\n",
          })
          .pipe(Effect.flip);

        expect(error.message).toContain(
          "Workspace file path must be relative to the project root: linked/nested/escape.md",
        );

        const escapedFileStat = yield* fileSystem
          .stat(path.join(outside, "nested", "escape.md"))
          .pipe(Effect.catch(() => Effect.succeed(null)));
        const escapedDirectoryStat = yield* fileSystem
          .stat(path.join(outside, "nested"))
          .pipe(Effect.catch(() => Effect.succeed(null)));
        expect(escapedFileStat).toBeNull();
        expect(escapedDirectoryStat).toBeNull();
      }),
    );

    it.effect("rejects writes to symlinked files outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const outside = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const outsideFile = path.join(outside, "escape.md");

        yield* fileSystem.writeFileString(outsideFile, "original\n");
        if (!createSymlinkOrSkipOnWindowsPrivilegeError(outsideFile, path.join(cwd, "escape.md"))) {
          return;
        }

        const error = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "escape.md",
            contents: "modified\n",
          })
          .pipe(Effect.flip);

        expect(error.message).toContain(
          "Workspace file path must be relative to the project root: escape.md",
        );

        const outsideContents = yield* fileSystem.readFileString(outsideFile).pipe(Effect.orDie);
        expect(outsideContents).toBe("original\n");
      }),
    );

    it.effect("rejects writes to dangling symlinked files outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const outside = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const outsideFile = path.join(outside, "dangling-escape.md");

        if (!createSymlinkOrSkipOnWindowsPrivilegeError(outsideFile, path.join(cwd, "escape.md"))) {
          return;
        }

        const error = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "escape.md",
            contents: "created-outside\n",
          })
          .pipe(Effect.flip);

        expect(error._tag).toBe("WorkspacePathOutsideRootError");
        expect(error.message).toContain(
          "Workspace file path must be relative to the project root: escape.md",
        );

        const outsideStat = yield* fileSystem
          .stat(outsideFile)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        expect(outsideStat).toBeNull();
      }),
    );

    it.effect("rejects writes to dangling symlinked files inside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const missingInside = path.join(cwd, "missing-target.md");

        if (
          !createSymlinkOrSkipOnWindowsPrivilegeError(
            missingInside,
            path.join(cwd, "dangling-inside.md"),
          )
        ) {
          return;
        }

        const error = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "dangling-inside.md",
            contents: "should-not-create\n",
          })
          .pipe(Effect.flip);

        expect(error._tag).toBe("WorkspacePathOutsideRootError");

        const targetStat = yield* fileSystem
          .stat(missingInside)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        expect(targetStat).toBeNull();
      }),
    );

    it.effect("rejects writes through dangling symlinked parent directories", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const outside = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const missingOutsideDir = path.join(outside, "missing-dir");

        if (
          !createSymlinkOrSkipOnWindowsPrivilegeError(
            missingOutsideDir,
            path.join(cwd, "dangling-dir"),
          )
        ) {
          return;
        }

        const error = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "dangling-dir/nested/escape.md",
            contents: "# nope\n",
          })
          .pipe(Effect.flip);

        expect(error._tag).toBe("WorkspacePathOutsideRootError");

        const outsideStat = yield* fileSystem
          .stat(missingOutsideDir)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        expect(outsideStat).toBeNull();
      }),
    );

    it.effect("does not follow a late dangling leaf symlink during creation", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir;
        const outside = yield* makeTempDir;
        const path = yield* Path.Path;
        const baseFileSystem = yield* FileSystem.FileSystem;
        const outsideFile = path.join(outside, "raced-escape.md");
        const leafPath = path.join(cwd, "raced.md");
        let injected = false;
        let symlinkSupported = true;

        const racingFileSystem: FileSystem.FileSystem = {
          ...baseFileSystem,
          writeFileString: (filePath, data, options) =>
            Effect.suspend(() => {
              if (!injected) {
                injected = true;
                symlinkSupported = createSymlinkOrSkipOnWindowsPrivilegeError(
                  outsideFile,
                  leafPath,
                );
              }
              return baseFileSystem.writeFileString(filePath, data, options);
            }),
        };

        const racingLayer = Layer.fresh(WorkspaceFileSystemLive).pipe(
          Layer.provide(Layer.fresh(WorkspacePathsLive)),
          Layer.provide(Layer.succeed(FileSystem.FileSystem, racingFileSystem)),
        );

        const result = yield* Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem;
          return yield* workspaceFileSystem
            .writeFile({
              cwd,
              relativePath: "raced.md",
              contents: "raced-outside\n",
            })
            .pipe(Effect.result);
        }).pipe(Effect.provide(racingLayer));

        expect(injected).toBe(true);
        if (!symlinkSupported) {
          return;
        }

        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure._tag).toBe("WorkspaceFileSystemError");
        }

        const outsideStat = yield* baseFileSystem
          .stat(outsideFile)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        expect(outsideStat).toBeNull();
      }),
    );

    it.effect("rejects a dangling link substituted before overwriting a checked file", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir;
        const outside = yield* makeTempDir;
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const destination = path.join(outside, "missing.md");
        const leaf = path.join(cwd, "plan.md");
        yield* fs.writeFileString(leaf, "original");
        let prepared = false;
        let substituted = false;
        let supported = true;
        const racingFileSystem: FileSystem.FileSystem = {
          ...fs,
          makeDirectory: (name, options) =>
            fs.makeDirectory(name, options).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  prepared = true;
                }),
              ),
            ),
          realPath: (name) =>
            fs.realPath(name).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (!prepared || path.basename(name) !== "plan.md" || substituted) return;
                  substituted = true;
                  unlinkSync(leaf);
                  supported = createSymlinkOrSkipOnWindowsPrivilegeError(destination, leaf);
                }),
              ),
            ),
        };
        const result = yield* Effect.gen(function* () {
          const workspace = yield* WorkspaceFileSystem;
          return yield* workspace
            .writeFile({ cwd, relativePath: "plan.md", contents: "new" })
            .pipe(Effect.result);
        }).pipe(
          Effect.provide(
            Layer.fresh(ProjectLayer).pipe(
              Layer.provide(Layer.succeed(FileSystem.FileSystem, racingFileSystem)),
            ),
          ),
        );
        expect(substituted).toBe(true);
        if (!supported) return;
        expect(yield* fs.exists(destination)).toBe(false);
        expect(result._tag).toBe("Failure");
      }),
    );

    it.effect("overwrites existing regular files inside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const targetFile = path.join(cwd, "notes.md");

        yield* fileSystem.writeFileString(targetFile, "before\n");

        const result = yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "notes.md",
          contents: "after\n",
        });

        expect(result).toEqual({ relativePath: "notes.md" });
        const saved = yield* fileSystem.readFileString(targetFile).pipe(Effect.orDie);
        expect(saved).toBe("after\n");
      }),
    );

    it.effect(
      "writes through symlinked files and directories that stay inside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem;
          const cwd = yield* makeTempDir;
          const path = yield* Path.Path;
          const fileSystem = yield* FileSystem.FileSystem;
          const realDir = path.join(cwd, "real-dir");
          const realFile = path.join(realDir, "existing.md");

          yield* fileSystem.makeDirectory(realDir, { recursive: true });
          yield* fileSystem.writeFileString(realFile, "before\n");

          if (
            !createSymlinkOrSkipOnWindowsPrivilegeError(realDir, path.join(cwd, "linked-dir")) ||
            !createSymlinkOrSkipOnWindowsPrivilegeError(realFile, path.join(cwd, "linked-file.md"))
          ) {
            return;
          }

          const overwriteResult = yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "linked-file.md",
            contents: "updated-via-link\n",
          });
          expect(overwriteResult).toEqual({ relativePath: "linked-file.md" });
          expect(yield* fileSystem.readFileString(realFile).pipe(Effect.orDie)).toBe(
            "updated-via-link\n",
          );

          const nestedCreateResult = yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "linked-dir/sub/new.md",
            contents: "created-in-linked-dir\n",
          });
          expect(nestedCreateResult).toEqual({ relativePath: "linked-dir/sub/new.md" });
          expect(
            yield* fileSystem
              .readFileString(path.join(realDir, "sub", "new.md"))
              .pipe(Effect.orDie),
          ).toBe("created-in-linked-dir\n");
        }),
    );

    it.effect(
      "writes files inside a symlinked workspace root while rejecting dangling escapes",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem;
          const container = yield* makeTempDir;
          const outside = yield* makeTempDir;
          const path = yield* Path.Path;
          const fileSystem = yield* FileSystem.FileSystem;
          const realRoot = path.join(container, "real-root");
          const linkedRoot = path.join(container, "linked-root");

          yield* fileSystem.makeDirectory(realRoot, { recursive: true });
          if (!createSymlinkOrSkipOnWindowsPrivilegeError(realRoot, linkedRoot)) {
            return;
          }

          const created = yield* workspaceFileSystem.writeFile({
            cwd: linkedRoot,
            relativePath: "nested/plan.md",
            contents: "first\n",
          });
          expect(created).toEqual({ relativePath: "nested/plan.md" });
          expect(
            yield* fileSystem
              .readFileString(path.join(realRoot, "nested", "plan.md"))
              .pipe(Effect.orDie),
          ).toBe("first\n");

          const updated = yield* workspaceFileSystem.writeFile({
            cwd: linkedRoot,
            relativePath: "nested/plan.md",
            contents: "second\n",
          });
          expect(updated).toEqual({ relativePath: "nested/plan.md" });
          expect(
            yield* fileSystem
              .readFileString(path.join(realRoot, "nested", "plan.md"))
              .pipe(Effect.orDie),
          ).toBe("second\n");

          const outsideFile = path.join(outside, "symlink-root-escape.md");
          if (
            !createSymlinkOrSkipOnWindowsPrivilegeError(
              outsideFile,
              path.join(realRoot, "dangling.md"),
            )
          ) {
            return;
          }

          const error = yield* workspaceFileSystem
            .writeFile({
              cwd: linkedRoot,
              relativePath: "dangling.md",
              contents: "nope\n",
            })
            .pipe(Effect.flip);
          expect(error._tag).toBe("WorkspacePathOutsideRootError");
          expect(
            yield* fileSystem.stat(outsideFile).pipe(Effect.catch(() => Effect.succeed(null))),
          ).toBeNull();
        }),
    );
  });
});
