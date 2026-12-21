import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { createHash } from "node:crypto";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  APPLICATION_BUILD_VERSION_MANIFEST_FILENAME,
  publishApplicationBuildVersionManifest,
} from "@cafecode/shared/applicationBuildVersion";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import {
  createDesktopApplicationBuildCommand,
  desktopArtifactListSatisfiesTarget,
  extractManagedWindowsNodeArchive,
  resolveBuildOptions,
  resolveDesktopRuntimeDependencies,
  resolveMacDesktopBuildConfig,
  resolveManagedWindowsNodeArchive,
  shouldOmitStagedNativeMcpBridge,
  shouldStageWindowsManagedRuntime,
  verifyDesktopApplicationBuildVersions,
} from "./build-desktop-artifact.ts";
import { getDefaultBuildArch, resolveHostProcessArch } from "./lib/build-target-arch.ts";

const windowsArchiveInvocationPrefix = String.raw`$ErrorActionPreference = 'Stop'; $env:PSModulePath = $PSHOME + '\Modules'; Import-Module -Name ($PSHOME + '\Modules\Microsoft.PowerShell.Archive\Microsoft.PowerShell.Archive.psd1'); Microsoft.PowerShell.Archive\Expand-Archive `;

// The extractor is replaced at the process service boundary. These fixtures
// exercise the production byte verification, private snapshot, resource scope
// and staging reads without downloading an archive or launching any process.
function extractionPaths(
  command: ChildProcess.Command,
  platform: NodeJS.Platform = process.platform,
) {
  if (!ChildProcess.isStandardCommand(command)) throw new Error("Expected one extraction command.");
  if (platform !== "win32") {
    assert.equal(command.command, "unzip");
    assert.equal(command.args[0], "-q");
    assert.equal(command.args[2], "-d");
    return { archivePath: command.args[1]!, destination: command.args[3]! };
  }
  assert.match(
    command.command,
    /^(?:[a-z]:\\|\\\\).+\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/iu,
  );
  assert.deepEqual(command.args.slice(0, 5), [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
  ]);
  assert.lengthOf(command.args, 6);
  const invocation = command.args[5]!;
  // This fixture admits precisely the production invocation, not PowerShell
  // syntax in general. A word boundary before '-LiteralPath' is impossible
  // after the preceding space: both the space and '-' are non-word characters.
  // An anchored command prefix validates it directly and stays fail-closed.
  assert.isTrue(invocation.startsWith(windowsArchiveInvocationPrefix));
  const archiveArguments = invocation.slice(windowsArchiveInvocationPrefix.length);
  const literals = /^-LiteralPath '((?:[^']|'')*)' -DestinationPath '((?:[^']|'')*)' -Force$/u.exec(
    archiveArguments,
  );
  assert.isNotNull(literals);
  assert.equal(literals![0], archiveArguments);
  return {
    archivePath: literals![1]!.replaceAll("''", "'"),
    destination: literals![2]!.replaceAll("''", "'"),
  };
}

function completedExtractionHandle() {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

it.layer(NodeServices.layer)("build-desktop-artifact", (it) => {
  it("passes the exact release version to the build child without rewriting source metadata", () => {
    for (const version of ["9.8.7", "9.8.7-nightly.20261019.42"]) {
      const command = createDesktopApplicationBuildCommand("fixture-repo", version, false);
      assert.isTrue(ChildProcess.isStandardCommand(command));
      if (!ChildProcess.isStandardCommand(command)) throw new Error("Expected build command.");
      assert.equal(command.command, "corepack");
      assert.deepEqual(command.args, ["yarn", "build:desktop"]);
      assert.equal(command.options.cwd, "fixture-repo");
      assert.deepEqual(command.options.env, { APP_VERSION: version });
      assert.equal(command.options.extendEnv, true);
      assert.equal(command.options.shell, process.platform === "win32");
    }
    assert.throws(() =>
      createDesktopApplicationBuildCommand("fixture-repo", "not-a-version", false),
    );
  });

  it.effect(
    "refuses mixed or changed renderer/backend builds before packaging and requalifies copied output",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-artifact-version-" });
        const server = path.join(fixture, "server");
        const web = path.join(server, "client");
        yield* fs.makeDirectory(web, { recursive: true });
        const version = "9.8.7";
        const serverFiles = {
          "bin.mjs": "export const v='9.8.7';",
          "launcher.mjs": "export const v='9.8.7';",
        };
        const webFiles = {
          "index.html": "<script src='app.js'></script>",
          "app.js": "globalThis.v='9.8.7';",
        };
        for (const [name, code] of Object.entries(serverFiles))
          yield* fs.writeFileString(path.join(server, name), code);
        for (const [name, code] of Object.entries(webFiles))
          yield* fs.writeFileString(path.join(web, name), code);
        publishApplicationBuildVersionManifest(server, "server", version, serverFiles);
        // A coherent but older renderer is not qualified by the backend's newer
        // identity or the outer artifact filename.
        publishApplicationBuildVersionManifest(web, "web", "0.2.1", webFiles);
        assert.throws(() => verifyDesktopApplicationBuildVersions(server, version));
        publishApplicationBuildVersionManifest(web, "web", version, webFiles);
        assert.doesNotThrow(() => verifyDesktopApplicationBuildVersions(server, version));

        const copied = path.join(fixture, "stage/server");
        yield* fs.copy(server, copied);
        assert.doesNotThrow(() => verifyDesktopApplicationBuildVersions(copied, version));
        // Same-length changes require hash verification rather than size-only
        // evidence, and mutating the stage cannot qualify from the source copy.
        yield* fs.writeFileString(
          path.join(copied, "client/app.js"),
          webFiles["app.js"].replace("9.8.7", "8.7.6"),
        );
        assert.throws(() => verifyDesktopApplicationBuildVersions(copied, version));
        assert.doesNotThrow(() => verifyDesktopApplicationBuildVersions(server, version));
        yield* fs.remove(path.join(web, APPLICATION_BUILD_VERSION_MANIFEST_FILENAME));
        assert.throws(() => verifyDesktopApplicationBuildVersions(server, version));
      }),
  );

  it("stages managed runtimes only for Windows NSIS installers", () => {
    assert.equal(shouldStageWindowsManagedRuntime("win", "nsis"), true);
    assert.equal(shouldStageWindowsManagedRuntime("win", "nsis-web"), true);
    assert.equal(shouldStageWindowsManagedRuntime("win", "portable"), false);
    assert.equal(shouldStageWindowsManagedRuntime("mac", "dmg"), false);
    assert.equal(shouldStageWindowsManagedRuntime("linux", "AppImage"), false);
  });

  it("omits staged native MCP bridge on Windows, cross-OS Linux, and cross-arch Linux", () => {
    assert.equal(
      shouldOmitStagedNativeMcpBridge({
        targetPlatform: "win",
        targetArch: "x64",
        hostPlatform: "win32",
        hostArch: "x64",
      }),
      true,
    );
    assert.equal(
      shouldOmitStagedNativeMcpBridge({
        targetPlatform: "linux",
        targetArch: "arm64",
        hostPlatform: "darwin",
        hostArch: "arm64",
      }),
      true,
    );
    assert.equal(
      shouldOmitStagedNativeMcpBridge({
        targetPlatform: "linux",
        targetArch: "x64",
        hostPlatform: "darwin",
        hostArch: "x64",
      }),
      true,
    );
    assert.equal(
      shouldOmitStagedNativeMcpBridge({
        targetPlatform: "linux",
        targetArch: "arm64",
        hostPlatform: "linux",
        hostArch: "x64",
      }),
      true,
    );
    assert.equal(
      shouldOmitStagedNativeMcpBridge({
        targetPlatform: "linux",
        targetArch: "x64",
        hostPlatform: "linux",
        hostArch: "x64",
      }),
      false,
    );
    assert.equal(
      shouldOmitStagedNativeMcpBridge({
        targetPlatform: "mac",
        targetArch: "universal",
        hostPlatform: "darwin",
        hostArch: "arm64",
      }),
      false,
    );
  });

  it("materializes catalog protocols before embedding the desktop package manifest", () => {
    assert.deepStrictEqual(
      resolveDesktopRuntimeDependencies(
        {
          effect: "catalog:",
          "@effect/platform-node": "catalog:",
          "node-pty": "^1.1.0",
        },
        {
          effect: "4.0.0-beta.59",
          "@effect/platform-node": "4.0.0-beta.59",
        },
      ),
      {
        effect: "4.0.0-beta.59",
        "@effect/platform-node": "4.0.0-beta.59",
        "node-pty": "^1.1.0",
      },
    );
  });

  it("requires a Windows NSIS exe artifact instead of accepting intermediate files", () => {
    assert.equal(
      desktopArtifactListSatisfiesTarget("win", "nsis", [
        "release/builder-debug.yml",
        "release/cafe-code-0.0.51-x64.nsis.7z",
      ]),
      false,
    );
    assert.equal(
      desktopArtifactListSatisfiesTarget("win", "nsis", [
        "release/Cafe-Code-0.0.51-x64.exe",
        "release/cafe-code-0.0.51-x64.nsis.7z",
      ]),
      true,
    );
    assert.equal(desktopArtifactListSatisfiesTarget("mac", "dmg", ["release/Cafe.dmg"]), true);
  });

  it("requires signing, hardened runtime and notarization for signed macOS builds", () => {
    const config = resolveMacDesktopBuildConfig("dmg", true);
    assert.deepEqual(config.extraMetadata, { cafeCodeMacInAppUpdates: true });
    assert.isTrue(config.forceCodeSigning);
    assert.deepInclude(config.mac, {
      hardenedRuntime: true,
      notarize: true,
      entitlements: "apps/desktop/resources/entitlements.mac.plist",
      entitlementsInherit: "apps/desktop/resources/entitlements.mac.plist",
    });
    assert.notProperty(config.mac, "identity");
  });

  it("requires a Debian artifact instead of accepting builder metadata alone", () => {
    assert.equal(
      desktopArtifactListSatisfiesTarget("linux", "deb", ["release/builder-debug.yml"]),
      false,
    );
    assert.equal(
      desktopArtifactListSatisfiesTarget("linux", "deb", [
        "release/builder-debug.yml",
        "release/Cafe-Code-0.0.51-amd64.deb",
      ]),
      true,
    );
  });

  it("rejects unreviewed Windows managed Node archive versions or ranges", () => {
    assert.equal(resolveManagedWindowsNodeArchive("universal"), null);
    // A future canonical pin needs a newly reviewed archive tuple; constructing
    // a new download URL while silently keeping an old hash cannot pass.
    assert.throws(
      () => resolveManagedWindowsNodeArchive("x64", "999.0.0"),
      /no reviewed Windows archive hashes/,
    );
    assert.throws(() => resolveManagedWindowsNodeArchive("x64", "lts/*"), /one exact stable Node/);
  });

  it.effect(
    "stages a fresh verified extraction without trusting or deleting the old extracted cache",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixtureRoot = yield* fs.makeTempDirectoryScoped({ prefix: "cafecode-managed-node-" });
        const cacheDir = path.join(fixtureRoot, "cache with spaces and ' quotes");
        const verifiedBytes = new TextEncoder().encode("synthetic verified archive contents");
        const archive = {
          ...resolveManagedWindowsNodeArchive("x64")!,
          sha256: createHash("sha256").update(verifiedBytes).digest("hex"),
        };
        const archivePath = path.join(cacheDir, archive.fileName);
        const oldExtractedRoot = path.join(cacheDir, archive.sourceDirectoryName);
        yield* fs.makeDirectory(oldExtractedRoot, { recursive: true });
        yield* fs.writeFile(archivePath, verifiedBytes);
        yield* fs.writeFileString(
          path.join(oldExtractedRoot, "node.exe"),
          "modified cached executable",
        );
        yield* fs.writeFileString(path.join(oldExtractedRoot, "npm.cmd"), "modified cached shim");
        const stagedRoot = path.join(fixtureRoot, "stage");
        let extractCount = 0;
        let privateRoot: string | undefined;
        const extractor = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            extractCount += 1;
            const invocation = extractionPaths(command);
            privateRoot = invocation.destination;
            assert.equal(path.dirname(privateRoot), cacheDir);
            assert.notEqual(privateRoot, cacheDir);
            assert.equal(path.dirname(invocation.archivePath), privateRoot);
            // Replacing the shared ZIP after admission cannot change the bytes
            // handed to the extractor: it receives only the private snapshot.
            yield* fs.writeFileString(archivePath, "concurrent shared cache replacement");
            assert.deepEqual(yield* fs.readFile(invocation.archivePath), verifiedBytes);
            const extractedRoot = path.join(privateRoot, archive.sourceDirectoryName);
            yield* fs.makeDirectory(extractedRoot, { recursive: true });
            yield* fs.writeFileString(path.join(extractedRoot, "node.exe"), "verified executable");
            yield* fs.writeFileString(path.join(extractedRoot, "npm.cmd"), "verified shim");
            yield* fs.writeFileString(
              path.join(extractedRoot, "runtime-extra.txt"),
              "verified extra file",
            );
            return completedExtractionHandle();
          }),
        );
        const extractedRoot = yield* Effect.scoped(
          Effect.gen(function* () {
            const freshRoot = yield* extractManagedWindowsNodeArchive(
              archive,
              archivePath,
              cacheDir,
              false,
            );
            assert.notEqual(freshRoot, oldExtractedRoot);
            yield* fs.copy(freshRoot, stagedRoot);
            return freshRoot;
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, extractor)),
        );
        assert.equal(extractCount, 1);
        assert.equal(yield* fs.exists(extractedRoot), false);
        assert.equal(yield* fs.exists(privateRoot!), false);
        assert.equal(
          yield* fs.readFileString(path.join(stagedRoot, "node.exe")),
          "verified executable",
        );
        assert.equal(
          yield* fs.readFileString(path.join(stagedRoot, "runtime-extra.txt")),
          "verified extra file",
        );
        assert.equal(
          yield* fs.readFileString(path.join(oldExtractedRoot, "node.exe")),
          "modified cached executable",
        );
        assert.equal(
          yield* fs.readFileString(path.join(oldExtractedRoot, "npm.cmd")),
          "modified cached shim",
        );
      }),
  );

  it.effect.skipIf(process.platform !== "win32")(
    "extracts the verified archive even with a competing inherited PowerShell Archive module",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-native-archive-" });
        const cache = path.join(root, "cache with spaces and ' quotes");
        const foreignModules = path.join(root, "foreign-modules");
        const foreignArchive = path.join(foreignModules, "Microsoft.PowerShell.Archive");
        yield* fs.makeDirectory(foreignArchive, { recursive: true });
        yield* fs.writeFileString(
          path.join(foreignArchive, "Microsoft.PowerShell.Archive.psm1"),
          "function Expand-Archive { throw 'The foreign Archive module was executed.' }\n" +
            "Export-ModuleMember -Function Expand-Archive\n",
        );
        // This ZIP contains exactly test-node/node.exe and test-node/npm.cmd,
        // with inert text bytes. The real extractor needs no network or process mock.
        const zip = Buffer.from(
          "UEsDBBQAAAAAAAAAIQAItxexFgAAABYAAAASAAAAdGVzdC1ub2RlL25vZGUuZXhlaW5lcnQgZXhlY3V0YW" +
            "JsZSBieXRlc1BLAwQUAAAAAAAAACEAOrLdexAAAAAQAAAAEQAAAHRlc3Qtbm9kZS9ucG0uY21kaW5lcnQg" +
            "c2hpbSBieXRlc1BLAQIUAxQAAAAAAAAAIQAItxexFgAAABYAAAASAAAAAAAAAAAAAACAAQAAAAB0ZXN0LW" +
            "5vZGUvbm9kZS5leGVQSwECFAMUAAAAAAAAACEAOrLdexAAAAAQAAAAEQAAAAAAAAAAAAAAgAFGAAAAdGVz" +
            "dC1ub2RlL25wbS5jbWRQSwUGAAAAAAIAAgB/AAAAhQAAAAAA",
          "base64",
        );
        const archive = {
          ...resolveManagedWindowsNodeArchive("x64")!,
          fileName: "test-node.zip",
          sourceDirectoryName: "test-node",
          sha256: createHash("sha256").update(zip).digest("hex"),
        };
        const archivePath = path.join(cache, archive.fileName);
        yield* fs.makeDirectory(cache);
        yield* fs.writeFile(archivePath, zip);
        // Mirror the runner's inherited foreign module directory. The original
        // command autoloads from here, while the production child must use inbox
        // Windows PowerShell. Restore the worker environment on exit or timeout.
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const saved = {
              PSModulePath: process.env.PSModulePath,
              PSModuleAnalysisCachePath: process.env.PSModuleAnalysisCachePath,
            };
            process.env.PSModulePath = foreignModules;
            process.env.PSModuleAnalysisCachePath = path.join(root, "foreign-module-analysis");
            return saved;
          }),
          (saved) =>
            Effect.sync(() => {
              for (const [key, value] of Object.entries(saved)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
              }
            }),
        );
        const extractedRoot = yield* extractManagedWindowsNodeArchive(
          archive,
          archivePath,
          cache,
          false,
        ).pipe(Effect.timeout("30 seconds"), TestClock.withLive);
        assert.equal(
          yield* fs.readFileString(path.join(extractedRoot, "node.exe")),
          "inert executable bytes",
        );
        assert.equal(
          yield* fs.readFileString(path.join(extractedRoot, "npm.cmd")),
          "inert shim bytes",
        );
      }),
    35_000,
  );

  it.effect("rejects a replaced ZIP before the extractor can stage any files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fs.makeTempDirectoryScoped({
        prefix: "cafecode-managed-node-mismatch-",
      });
      const archive = resolveManagedWindowsNodeArchive("x64")!;
      const archivePath = path.join(cacheDir, archive.fileName);
      yield* fs.writeFileString(archivePath, "unverified ZIP");
      let extractCount = 0;
      const extractor = ChildProcessSpawner.make(() =>
        Effect.sync(() => {
          extractCount += 1;
          return completedExtractionHandle();
        }),
      );
      const error = yield* extractManagedWindowsNodeArchive(
        archive,
        archivePath,
        cacheDir,
        false,
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, extractor),
        Effect.scoped,
        Effect.flip,
      );
      assert.equal(error._tag, "BuildScriptError");
      assert.match(error.message, /hash mismatch before extraction/);
      assert.equal(extractCount, 0);
      assert.deepEqual(yield* fs.readDirectory(cacheDir), [archive.fileName]);
    }),
  );

  it.effect(
    "cleans the scoped extraction when a verified archive omits its expected runtime files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cacheDir = yield* fs.makeTempDirectoryScoped({
          prefix: "cafecode-managed-node-incomplete-",
        });
        const bytes = new TextEncoder().encode("synthetic incomplete archive");
        const archive = {
          ...resolveManagedWindowsNodeArchive("x64")!,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        };
        const archivePath = path.join(cacheDir, archive.fileName);
        yield* fs.writeFile(archivePath, bytes);
        let privateRoot: string | undefined;
        const extractor = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            privateRoot = extractionPaths(command).destination;
            return completedExtractionHandle();
          }),
        );
        const error = yield* extractManagedWindowsNodeArchive(
          archive,
          archivePath,
          cacheDir,
          false,
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, extractor),
          Effect.scoped,
          Effect.flip,
        );
        assert.equal(error._tag, "BuildScriptError");
        assert.match(error.message, /did not extract node.exe\/npm.cmd/);
        assert.equal(yield* fs.exists(privateRoot!), false);
        assert.equal(yield* fs.exists(archivePath), true);
      }),
  );

  it.effect("preserves explicit false boolean flags over true env defaults", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveBuildOptions({
        platform: Option.some("mac"),
        target: Option.none(),
        arch: Option.some("arm64"),
        buildVersion: Option.none(),
        outputDir: Option.some("release-test"),
        skipBuild: Option.some(false),
        keepStage: Option.some(false),
        signed: Option.some(false),
        verbose: Option.some(false),
        mockUpdates: Option.some(false),
        mockUpdateServerPort: Option.none(),
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                CAFE_CODE_DESKTOP_SKIP_BUILD: "true",
                CAFE_CODE_DESKTOP_KEEP_STAGE: "true",
                CAFE_CODE_DESKTOP_SIGNED: "true",
                CAFE_CODE_DESKTOP_VERBOSE: "true",
                CAFE_CODE_DESKTOP_MOCK_UPDATES: "true",
              },
            }),
          ),
        ),
      );

      assert.equal(resolved.skipBuild, false);
      assert.equal(resolved.keepStage, false);
      assert.equal(resolved.signed, false);
      assert.equal(resolved.verbose, false);
      assert.equal(resolved.mockUpdates, false);
    }),
  );
});

describe("build-target-arch", () => {
  it("prefers arm64 for Windows-on-Arm hosts running x64 emulation", () => {
    const hostArch = resolveHostProcessArch("win32", "x64", {
      PROCESSOR_ARCHITECTURE: "AMD64",
      PROCESSOR_ARCHITEW6432: "ARM64",
    });

    assert.equal(hostArch, "arm64");
  });

  it("falls back to x64 for native x64 Windows hosts", () => {
    const hostArch = resolveHostProcessArch("win32", "x64", {
      PROCESSOR_ARCHITECTURE: "AMD64",
    });

    assert.equal(hostArch, "x64");
  });

  it("keeps arm64 when the current process is already native arm64", () => {
    const hostArch = resolveHostProcessArch("win32", "arm64", {});

    assert.equal(hostArch, "arm64");
  });

  it("uses the resolved host arch when selecting the default Windows build arch", () => {
    const arch = getDefaultBuildArch(
      "win",
      "x64",
      {
        PROCESSOR_ARCHITECTURE: "AMD64",
        PROCESSOR_ARCHITEW6432: "ARM64",
      },
      { archChoices: ["x64", "arm64"] },
    );

    assert.equal(arch, "arm64");
  });

  it("does not apply Windows host env heuristics for non-Windows targets", () => {
    const arch = getDefaultBuildArch(
      "linux",
      "x64",
      {
        PROCESSOR_ARCHITECTURE: "AMD64",
        PROCESSOR_ARCHITEW6432: "ARM64",
      },
      { archChoices: ["x64", "arm64"] },
    );

    assert.equal(arch, "x64");
  });
});
