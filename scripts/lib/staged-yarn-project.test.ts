import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  releasePackageFiles,
  updateReleasePackageVersions,
} from "../update-release-package-versions.ts";
import { copyStagedYarnProject, stagedYarnProjectFiles } from "./staged-yarn-project.ts";

const JsonObjectSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObject = Schema.decodeUnknownEffect(JsonObjectSchema);
const supportedWorkspacePattern =
  /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*(?:\/\*)?$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectWorkspaceDependencyNames(manifest: Readonly<Record<string, unknown>>): string[] {
  const names: string[] = [];
  for (const field of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    const section = manifest[field];
    if (!isRecord(section)) continue;
    for (const [dependency, range] of Object.entries(section)) {
      if (typeof range === "string" && range.startsWith("workspace:")) {
        names.push(dependency);
      }
    }
  }
  return names;
}

const discoverDeclaredRootWorkspaces = Effect.fn("discoverDeclaredRootWorkspaces")(function* (
  repoRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rootManifestText = yield* fs.readFileString(path.join(repoRoot, "package.json"));
  const rootManifest = yield* decodeJsonObject(rootManifestText);
  expect(Array.isArray(rootManifest.workspaces)).toBe(true);
  const rawWorkspaces = Array.isArray(rootManifest.workspaces) ? rootManifest.workspaces : [];
  expect(rawWorkspaces.length).toBeGreaterThan(0);

  const workspaceManifests = new Set<string>();
  const nonWorkspaceDirs = new Set<string>();

  for (const pattern of rawWorkspaces) {
    expect(typeof pattern === "string" && supportedWorkspacePattern.test(pattern)).toBe(true);
    if (typeof pattern !== "string") continue;
    if (!pattern.endsWith("/*")) {
      const manifestRelative = `${pattern}/package.json`;
      expect(yield* fs.exists(path.join(repoRoot, manifestRelative))).toBe(true);
      workspaceManifests.add(manifestRelative);
      continue;
    }

    const parent = pattern.slice(0, -2);
    const parentDir = path.join(repoRoot, parent);
    const entries = (yield* fs.readDirectory(parentDir)).toSorted();
    for (const entry of entries) {
      if (entry.startsWith(".") || entry === "node_modules") continue;
      const entryDir = path.join(parentDir, entry);
      const entryStat = yield* fs.stat(entryDir).pipe(
        Effect.catchIf(
          (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      );
      if (entryStat === null || entryStat.type !== "Directory") continue;
      const manifestRelative = `${parent}/${entry}/package.json`;
      if (yield* fs.exists(path.join(repoRoot, manifestRelative))) {
        workspaceManifests.add(manifestRelative);
      } else {
        nonWorkspaceDirs.add(`${parent}/${entry}`);
      }
    }
  }

  return {
    rootManifestText,
    workspaceManifests: [...workspaceManifests].toSorted(),
    nonWorkspaceDirs: [...nonWorkspaceDirs].toSorted(),
  };
});

describe("staged Yarn inputs", () => {
  it("includes Yarn-generated scoped patch filenames with dotted versions", () => {
    const patch = ".yarn/patches/@legendapp-list-npm-3.0.0-beta.44-3d8b008deb.patch";
    expect(
      stagedYarnProjectFiles(
        `"patch:@legendapp/list@npm%3A3.0.0-beta.44#~/${patch}"`,
        `"patch:@legendapp/list@npm%3A3.0.0-beta.44#~/${patch}::version=3.0.0-beta.44&hash=00638d"`,
      ).filter((file) => file.endsWith(".patch")),
    ).toEqual([patch]);
  });

  it.each([
    ".yarn/patches/../secret.patch",
    ".yarn/patches/nested/secret.patch",
    ".yarn/patches/..\\secret.patch",
    ".yarn/patches/.hidden.patch",
  ])("rejects unsafe patch path %s", (patch) => {
    expect(() => stagedYarnProjectFiles(`"${patch}"`, "")).toThrow(
      "Invalid staged Yarn patch path",
    );
  });

  it("includes every patch referenced by either input and rejects traversal", () => {
    expect(
      stagedYarnProjectFiles(
        '"./.yarn/patches/effect.patch"',
        "effect#./.yarn/patches/effect-vitest.patch&hash=abc\nfuture#./.yarn/patches/future.patch",
      ),
    ).toEqual(
      expect.arrayContaining([
        ".yarn/patches/effect.patch",
        ".yarn/patches/effect-vitest.patch",
        ".yarn/patches/future.patch",
      ]),
    );
    expect(() => stagedYarnProjectFiles('".yarn/patches/../../secret.patch"', "")).toThrow(
      "Invalid staged Yarn patch path",
    );
  });

  it("fails before copying when a newly required patch is absent", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped();
          const output = path.join(root, "output");
          const manifest = '{"resolutions":{"x":"patch:x#./.yarn/patches/missing.patch"}}';
          for (const relative of stagedYarnProjectFiles(manifest, "")) {
            if (relative.endsWith(".patch")) continue;
            const file = path.join(root, relative);
            yield* fs.makeDirectory(path.dirname(file), { recursive: true });
            yield* fs.writeFileString(file, relative === "package.json" ? manifest : "");
          }
          const result = yield* Effect.exit(copyStagedYarnProject(root, output));
          expect(String(result)).toContain(
            "Missing required staged Yarn input: .yarn/patches/missing.patch",
          );
          expect(yield* fs.exists(output)).toBe(false);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    );
  });

  it("copies a scoped patch into the staged project with its exact contents", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped();
          const output = path.join(root, "output");
          const patch = ".yarn/patches/@legendapp-list-npm-3.0.0-beta.44-3d8b008deb.patch";
          const manifest = `{"dependencies":{"@legendapp/list":"patch:@legendapp/list@npm%3A3.0.0-beta.44#~/${patch}"}}`;
          const patchContents = "diff --git a/package.json b/package.json\n";
          for (const relative of stagedYarnProjectFiles(manifest, "")) {
            const file = path.join(root, relative);
            yield* fs.makeDirectory(path.dirname(file), { recursive: true });
            yield* fs.writeFileString(
              file,
              relative === "package.json" ? manifest : relative === patch ? patchContents : "",
            );
          }
          yield* copyStagedYarnProject(root, output);
          expect(yield* fs.readFileString(path.join(output, patch))).toBe(patchContents);
          expect(yield* fs.readFileString(path.join(output, "package.json"))).toBe(manifest);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    );
  });

  it("stages all declared root workspaces and preserves smoke version rewrite", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const repoRoot = yield* path.fromFileUrl(new URL("../..", import.meta.url));
          const tempDir = yield* fs.makeTempDirectoryScoped({
            prefix: "staged-yarn-root-workspaces-",
          });
          const output = path.join(tempDir, "staged");
          const lockfileText = yield* fs.readFileString(path.join(repoRoot, "yarn.lock"));
          const { rootManifestText, workspaceManifests, nonWorkspaceDirs } =
            yield* discoverDeclaredRootWorkspaces(repoRoot);

          expect(workspaceManifests.length).toBeGreaterThan(0);

          const planned = stagedYarnProjectFiles(rootManifestText, lockfileText);
          const stagedWorkspaceManifests = planned
            .filter((file) => file.endsWith("/package.json"))
            .toSorted();
          expect(stagedWorkspaceManifests).toEqual(workspaceManifests);

          yield* copyStagedYarnProject(repoRoot, output);

          for (const relative of [
            "package.json",
            "yarn.lock",
            ".yarnrc.yml",
            "scripts/ensure-desktop-runtime.ts",
            ...workspaceManifests,
            ...planned.filter((file) => file.endsWith(".patch")),
          ]) {
            expect(yield* fs.exists(path.join(output, relative))).toBe(true);
            expect(yield* fs.readFileString(path.join(output, relative))).toBe(
              yield* fs.readFileString(path.join(repoRoot, relative)),
            );
          }

          for (const nonWorkspaceDir of nonWorkspaceDirs) {
            expect(yield* fs.exists(path.join(output, nonWorkspaceDir))).toBe(false);
          }

          const stagedNames = new Set<string>();
          const stagedManifestObjects: Array<{
            readonly relative: string;
            readonly manifest: Readonly<Record<string, unknown>>;
          }> = [];
          for (const relative of ["package.json", ...workspaceManifests]) {
            const parsed = yield* decodeJsonObject(
              yield* fs.readFileString(path.join(output, relative)),
            );
            if (typeof parsed.name === "string") {
              stagedNames.add(parsed.name);
            }
            stagedManifestObjects.push({ relative, manifest: parsed });
          }

          const unresolvedWorkspaceDeps: string[] = [];
          for (const { relative, manifest } of stagedManifestObjects) {
            for (const dependency of collectWorkspaceDependencyNames(manifest)) {
              if (!stagedNames.has(dependency)) {
                unresolvedWorkspaceDeps.push(`${relative} -> ${dependency}`);
              }
            }
          }
          expect(unresolvedWorkspaceDeps).toEqual([]);

          const rewriteResult = yield* updateReleasePackageVersions("9.9.9-smoke.0", {
            rootDir: output,
          });
          expect(rewriteResult.changed).toBe(true);
          for (const releaseManifest of releasePackageFiles) {
            const parsed = yield* decodeJsonObject(
              yield* fs.readFileString(path.join(output, releaseManifest)),
            );
            expect(parsed.version).toBe("9.9.9-smoke.0");
          }
          expect(yield* fs.readFileString(path.join(output, "yarn.lock"))).toBe(lockfileText);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    );
  });

  it.each(["apps/relay/package.json", "packages/relay/package.json"])(
    "fails before copying when required workspace manifest %s is absent",
    async (omittedManifest) => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fs.makeTempDirectoryScoped();
            const output = path.join(root, "output");
            const manifest = '{"name":"@test/monorepo","private":true}';
            for (const relative of stagedYarnProjectFiles(manifest, "")) {
              if (relative === omittedManifest) continue;
              const file = path.join(root, relative);
              yield* fs.makeDirectory(path.dirname(file), { recursive: true });
              yield* fs.writeFileString(file, relative === "package.json" ? manifest : "");
            }
            const result = yield* Effect.exit(copyStagedYarnProject(root, output));
            expect(String(result)).toContain(
              `Missing required staged Yarn input: ${omittedManifest}`,
            );
            expect(yield* fs.exists(output)).toBe(false);
          }),
        ).pipe(Effect.provide(NodeServices.layer)),
      );
    },
  );
});
