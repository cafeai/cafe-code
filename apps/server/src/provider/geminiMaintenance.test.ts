import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
// Native POSIX symlink test fixture setup inside a test-owned temp directory.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";

import {
  GEMINI_HOMEBREW_CASK_API_URL,
  GEMINI_RELEASE_MANIFEST_BASE_URL,
  fetchGeminiHomebrewCaskLatestVersion,
  fetchGeminiManifestLatestVersion,
  isGeminiNativeCommandPath,
  observedGeminiHomebrewCask,
  parseGeminiHomebrewCaskVersion,
  parseGeminiManifestVersion,
  resolveGeminiMaintenanceCapabilities,
  resolveGeminiMaintenanceCapabilitiesEffect,
  resolveGeminiManifestPlatform,
} from "./geminiMaintenance.ts";
import {
  clearLatestProviderVersionCacheForTests,
  getProviderMaintenanceExecutionBinding,
  resolveLatestProviderVersion,
} from "./providerMaintenance.ts";

afterEach(() => {
  clearLatestProviderVersionCacheForTests();
});

const httpClientFromHandler = (handler: (url: string) => Response) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, handler(request.url))),
    ),
  );

describe("geminiMaintenance", () => {
  it("maps supported host platforms and musl builds to official Antigravity manifest names", () => {
    expect(resolveGeminiManifestPlatform({ platform: "darwin", arch: "arm64" })).toBe(
      "darwin_arm64",
    );
    expect(resolveGeminiManifestPlatform({ platform: "darwin", arch: "x64" })).toBe("darwin_amd64");
    expect(resolveGeminiManifestPlatform({ platform: "win32", arch: "x64" })).toBe("windows_amd64");
    expect(resolveGeminiManifestPlatform({ platform: "win32", arch: "arm64" })).toBe(
      "windows_arm64",
    );
    expect(resolveGeminiManifestPlatform({ platform: "linux", arch: "x64", isMusl: false })).toBe(
      "linux_amd64",
    );
    expect(resolveGeminiManifestPlatform({ platform: "linux", arch: "x64", isMusl: true })).toBe(
      "linux_amd64_musl",
    );
    expect(resolveGeminiManifestPlatform({ platform: "linux", arch: "arm64", isMusl: false })).toBe(
      "linux_arm64",
    );
    expect(resolveGeminiManifestPlatform({ platform: "linux", arch: "arm64", isMusl: true })).toBe(
      "linux_arm64_musl",
    );
    expect(resolveGeminiManifestPlatform({ platform: "freebsd", arch: "x64" })).toBeNull();
    expect(resolveGeminiManifestPlatform({ platform: "darwin", arch: "ia32" })).toBeNull();
  });

  it("parses only strict semver manifest versions and Homebrew cask versions", () => {
    expect(parseGeminiManifestVersion("1.6.1")).toBe("1.6.1");
    expect(parseGeminiManifestVersion(" 1.6.1 ")).toBe("1.6.1");
    expect(parseGeminiManifestVersion("v1.6.1")).toBeNull();
    expect(parseGeminiManifestVersion("1.6.1,5833254750781440")).toBeNull();
    expect(parseGeminiManifestVersion("1.6.1-beta.1")).toBeNull();
    expect(parseGeminiManifestVersion("not-a-version")).toBeNull();

    expect(parseGeminiHomebrewCaskVersion("1.6.1,5833254750781440")).toBe("1.6.1");
    expect(parseGeminiHomebrewCaskVersion("1.6.1")).toBe("1.6.1");
    expect(parseGeminiHomebrewCaskVersion("1.6.1,bad/build")).toBeNull();
    expect(parseGeminiHomebrewCaskVersion("latest")).toBeNull();
  });

  it("qualifies standalone POSIX native installs and strips AGY_CLI_DISABLE_AUTO_UPDATE on update", () => {
    const capabilities = resolveGeminiMaintenanceCapabilities({
      binaryPath: "/Users/alice/.local/bin/agy",
      realCommandPath: "/Users/alice/.local/bin/agy",
      platform: "darwin",
      arch: "arm64",
      env: {
        HOME: "/Users/alice",
        PATH: "/Users/alice/.local/bin:/usr/bin",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        agy_cli_disable_auto_update: "1",
      },
    });

    expect(capabilities).toEqual({
      provider: "gemini",
      packageName: null,
      update: {
        command: "agy update",
        executable: "agy",
        args: ["update"],
        lockKey: "gemini-native",
      },
    });
    const binding = getProviderMaintenanceExecutionBinding(capabilities.update!);
    expect(binding?.executable).toBe("/Users/alice/.local/bin/agy");
    expect(binding?.env?.HOME).toBe("/Users/alice");
    expect(binding?.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBeUndefined();
    expect(binding?.env?.agy_cli_disable_auto_update).toBeUndefined();
  });

  it("keeps unresolved and lookalike standalone installations manual-only", () => {
    const binaryPath = "/Users/alice/.local/bin/agy";
    for (const realCommandPath of [
      null,
      "/Users/bob/.local/bin/agy",
      "/Users/alice/project/.local/bin/agy",
      "/Users/alice/.LOCAL/bin/agy",
      "/Users/alice/.local\\bin\\agy",
      "/Users/alice/project/../.local/bin/agy",
    ]) {
      const capabilities = resolveGeminiMaintenanceCapabilities({
        binaryPath,
        platform: "darwin",
        env: { HOME: "/Users/alice" },
        realCommandPath,
      });
      expect(capabilities.update).toBeNull();
    }
  });

  it("qualifies standalone Windows native installs and rejects .cmd wrappers and unverified paths", () => {
    const nativeExe = "C:\\Users\\Alice\\AppData\\Local\\agy\\bin\\agy.exe";
    const batchShim = "C:\\Users\\Alice\\AppData\\Local\\agy\\bin\\agy.cmd";
    const files = new Set([nativeExe.toLowerCase(), batchShim.toLowerCase()]);

    const qualified = resolveGeminiMaintenanceCapabilities({
      binaryPath: "agy",
      platform: "win32",
      arch: "x64",
      env: {
        LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
        PATH: "C:\\Users\\Alice\\AppData\\Local\\agy\\bin",
        PATHEXT: ".CMD;.EXE",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      },
      probeFile: (candidate) => files.has(candidate.toLowerCase()),
      resolveRealPath: (candidate) => (files.has(candidate.toLowerCase()) ? candidate : null),
    });

    expect(qualified.update).toEqual({
      command: "agy update",
      executable: "agy",
      args: ["update"],
      lockKey: "gemini-native",
    });
    const binding = getProviderMaintenanceExecutionBinding(qualified.update!);
    expect(binding?.executable).toBe(nativeExe);
    expect(binding?.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBeUndefined();

    // Explicit `.cmd` wrapper must remain manual-only.
    const shimOnly = resolveGeminiMaintenanceCapabilities({
      binaryPath: batchShim,
      platform: "win32",
      arch: "x64",
      env: { PATH: "C:\\Users\\Alice\\AppData\\Local\\agy\\bin" },
      probeFile: (candidate) => candidate.toLowerCase() === batchShim.toLowerCase(),
      resolveRealPath: () => batchShim,
    });
    expect(shimOnly.update).toBeNull();

    // Missing canonical realPath observation must fail closed on Windows.
    const unverified = resolveGeminiMaintenanceCapabilities({
      binaryPath: nativeExe,
      platform: "win32",
      arch: "x64",
      env: { PATH: "C:\\Users\\Alice\\AppData\\Local\\agy\\bin" },
      probeFile: (candidate) => candidate.toLowerCase() === nativeExe.toLowerCase(),
      resolveRealPath: () => null,
    });
    expect(unverified.update).toBeNull();
    const foreign = resolveGeminiMaintenanceCapabilities({
      binaryPath: nativeExe,
      platform: "win32",
      env: { LocalAppData: "C:\\Users\\Bob\\AppData\\Local" },
      probeFile: (candidate) => files.has(candidate.toLowerCase()),
      realCommandPath: nativeExe,
    });
    expect(foreign.update).toBeNull();
  });

  it("qualifies canonical macOS and Linux Homebrew antigravity-cli casks and fails closed on unknown or unverified Homebrew paths", () => {
    for (const sample of [
      {
        platform: "darwin" as const,
        binaryPath: "/opt/homebrew/bin/agy",
        realCommandPath:
          "/opt/homebrew/Caskroom/antigravity-cli/1.6.1,5833254750781440/.homebrew-command-wrappers/agy",
      },
      {
        platform: "darwin" as const,
        binaryPath: "/usr/local/bin/agy",
        realCommandPath: "/usr/local/Caskroom/antigravity-cli/1.6.1,5833254750781440/antigravity",
      },
      {
        platform: "linux" as const,
        binaryPath: "/home/linuxbrew/.linuxbrew/bin/agy",
        realCommandPath:
          "/home/linuxbrew/.linuxbrew/Caskroom/antigravity-cli/1.6.1,5833254750781440/.homebrew-command-wrappers/agy",
      },
    ]) {
      expect(observedGeminiHomebrewCask(sample.realCommandPath, sample.platform)).toBe(
        "antigravity-cli",
      );
      const capabilities = resolveGeminiMaintenanceCapabilities({
        binaryPath: sample.binaryPath,
        realCommandPath: sample.realCommandPath,
        platform: sample.platform,
        arch: "arm64",
      });
      expect(capabilities.update).toEqual({
        command: "brew upgrade --cask antigravity-cli",
        executable: "brew",
        args: ["upgrade", "--cask", "antigravity-cli"],
        lockKey: "homebrew",
      });
    }

    // A `~/.local/bin/agy` symlink resolving into Homebrew Caskroom is owned by Homebrew.
    const symlinkIntoCaskroom = resolveGeminiMaintenanceCapabilities({
      binaryPath: "/Users/alice/.local/bin/agy",
      realCommandPath:
        "/opt/homebrew/Caskroom/antigravity-cli/1.6.1,5833254750781440/.homebrew-command-wrappers/agy",
      platform: "darwin",
      arch: "arm64",
    });
    expect(symlinkIntoCaskroom.update?.command).toBe("brew upgrade --cask antigravity-cli");

    // Unknown or malformed Caskroom paths fail closed to manual-only (no fallthrough to `agy update`).
    for (const invalidRealPath of [
      "/opt/homebrew/Caskroom/antigravity-cli-beta/1.6.1,1/.homebrew-command-wrappers/agy",
      "/opt/homebrew/Caskroom/antigravity-cli/1.6.1..2/.homebrew-command-wrappers/agy",
      "/opt/homebrew/Caskroom/antigravity-cli/../../Users/alice/.local/bin/agy",
      "/opt/homebrew/Caskroom/antigravity-cli/1.6.1/other-binary",
    ]) {
      const capabilities = resolveGeminiMaintenanceCapabilities({
        binaryPath: "/Users/alice/.local/bin/agy",
        realCommandPath: invalidRealPath,
        platform: "darwin",
        arch: "arm64",
      });
      expect(capabilities.update).toBeNull();
    }

    // Unverified `/opt/homebrew/bin/agy` without realPath observation stays manual-only.
    const unverifiedBrewBin = resolveGeminiMaintenanceCapabilities({
      binaryPath: "/opt/homebrew/bin/agy",
      realCommandPath: null,
      platform: "darwin",
      arch: "arm64",
    });
    expect(unverifiedBrewBin.update).toBeNull();

    // Custom standalone path stays manual-only.
    expect(isGeminiNativeCommandPath("/opt/custom/bin/agy", "darwin")).toBe(false);
    expect(isGeminiNativeCommandPath("/Users/alice/.local/bin/agy", "darwin")).toBe(true);
    expect(
      resolveGeminiMaintenanceCapabilities({
        binaryPath: "/opt/custom/bin/agy",
        realCommandPath: "/opt/custom/bin/agy",
        platform: "darwin",
        arch: "arm64",
      }).update,
    ).toBeNull();
  });

  it.effect(
    "resolves latest versions from the official platform manifest for standalone and manual installs, and Homebrew API for cask installs",
    () =>
      Effect.gen(function* () {
        const requests: string[] = [];
        const nativeCaps = resolveGeminiMaintenanceCapabilities({
          binaryPath: "/Users/alice/.local/bin/agy",
          realCommandPath: "/Users/alice/.local/bin/agy",
          platform: "darwin",
          env: { HOME: "/Users/alice" },
          arch: "arm64",
        });
        const manualCaps = resolveGeminiMaintenanceCapabilities({
          binaryPath: "/opt/custom/bin/agy",
          realCommandPath: "/opt/custom/bin/agy",
          platform: "darwin",
          arch: "arm64",
        });
        const brewCaps = resolveGeminiMaintenanceCapabilities({
          binaryPath: "/opt/homebrew/bin/agy",
          realCommandPath:
            "/opt/homebrew/Caskroom/antigravity-cli/1.5.28,123/.homebrew-command-wrappers/agy",
          platform: "darwin",
          arch: "arm64",
        });

        const httpLayer = httpClientFromHandler((url) => {
          requests.push(url);
          if (url === `${GEMINI_RELEASE_MANIFEST_BASE_URL}/darwin_arm64.json`) {
            return Response.json({ version: "1.6.1", url: "https://example.invalid/agy.tar.gz" });
          }
          if (url === GEMINI_HOMEBREW_CASK_API_URL) {
            return Response.json({
              token: "antigravity-cli",
              version: "1.6.0,5833254750781440",
            });
          }
          return new Response("Not found", { status: 404 });
        });

        const [nativeLatest, manualLatest, brewLatest] = yield* Effect.all([
          resolveLatestProviderVersion(nativeCaps),
          resolveLatestProviderVersion(manualCaps),
          resolveLatestProviderVersion(brewCaps),
        ]).pipe(Effect.provide(httpLayer));

        expect(nativeLatest).toBe("1.6.1");
        expect(manualLatest).toBe("1.6.1");
        expect(brewLatest).toBe("1.6.0");
        // Native and manual share the darwin_arm64 manifest cache entry; Homebrew uses its own key.
        expect(requests).toEqual([
          `${GEMINI_RELEASE_MANIFEST_BASE_URL}/darwin_arm64.json`,
          GEMINI_HOMEBREW_CASK_API_URL,
        ]);
      }),
  );

  it.effect(
    "returns null for malformed, wrong-token, or non-2xx Antigravity version responses",
    () =>
      Effect.gen(function* () {
        const nativeCaps = resolveGeminiMaintenanceCapabilities({
          binaryPath: "/Users/alice/.local/bin/agy",
          realCommandPath: "/Users/alice/.local/bin/agy",
          platform: "linux",
          arch: "x64",
          isMusl: false,
        });
        const brewCaps = resolveGeminiMaintenanceCapabilities({
          binaryPath: "/opt/homebrew/bin/agy",
          realCommandPath:
            "/opt/homebrew/Caskroom/antigravity-cli/1.5.28,1/.homebrew-command-wrappers/agy",
          platform: "darwin",
          arch: "arm64",
        });

        const badLayer = httpClientFromHandler((url) => {
          if (url.endsWith("/linux_amd64.json")) {
            return Response.json({ version: "not-semver" });
          }
          return Response.json({ token: "some-other-cask", version: "1.6.1,1" });
        });

        const [manifestVersion, brewVersion] = yield* Effect.all([
          resolveLatestProviderVersion(nativeCaps),
          resolveLatestProviderVersion(brewCaps),
        ]).pipe(Effect.provide(badLayer));

        expect(manifestVersion).toBeNull();
        expect(brewVersion).toBeNull();
      }),
  );

  it.effect("rejects oversized update responses even without a content length", () =>
    Effect.gen(function* () {
      const oversized = httpClientFromHandler(() =>
        Response.json({ version: "1.6.1", padding: "x".repeat(64 * 1024) }),
      );
      const versions = yield* Effect.all([
        fetchGeminiManifestLatestVersion("darwin_arm64"),
        fetchGeminiHomebrewCaskLatestVersion(),
      ]).pipe(Effect.provide(oversized));
      expect(versions).toEqual([null, null]);
    }),
  );

  if (process.platform !== "win32") {
    it.effect(
      "resolves realPath symlinks through resolveGeminiMaintenanceCapabilitiesEffect on POSIX",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "cafecode-gemini-maint-",
          });
          const localBin = join(tempRoot, ".local", "bin");
          const otherDir = join(tempRoot, "other");
          yield* fs.makeDirectory(localBin, { recursive: true });
          yield* fs.makeDirectory(otherDir, { recursive: true });

          const standalonePath = join(localBin, "agy");
          const env = { HOME: tempRoot, PATH: localBin, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
          const missing = yield* resolveGeminiMaintenanceCapabilitiesEffect({
            binaryPath: standalonePath,
            env,
          });
          expect(missing.update).toBeNull();
          yield* fs.writeFileString(standalonePath, "#!/bin/sh\nexit 0\n");
          yield* fs.chmod(standalonePath, 0o600);
          const nonExecutable = yield* resolveGeminiMaintenanceCapabilitiesEffect({
            binaryPath: standalonePath,
            env,
          });
          expect(nonExecutable.update).toBeNull();
          yield* fs.chmod(standalonePath, 0o755);

          const standaloneCaps = yield* resolveGeminiMaintenanceCapabilitiesEffect({
            binaryPath: standalonePath,
            env,
          });
          expect(standaloneCaps.update?.command).toBe("agy update");
          expect(getProviderMaintenanceExecutionBinding(standaloneCaps.update!)?.executable).toBe(
            yield* fs.realPath(standalonePath),
          );

          // A symlink inside `.local/bin/agy` pointing outside `.local/bin` must stay manual-only.
          const realExternal = join(otherDir, "custom-agy");
          yield* fs.writeFileString(realExternal, "#!/bin/sh\nexit 0\n");
          yield* fs.chmod(realExternal, 0o755);
          yield* fs.remove(standalonePath);
          yield* fs.symlink(realExternal, standalonePath);

          const redirectedCaps = yield* resolveGeminiMaintenanceCapabilitiesEffect({
            binaryPath: standalonePath,
            env,
          });
          expect(redirectedCaps.update).toBeNull();
        }).pipe(Effect.provide(NodeServices.layer)),
    );
  }
});
