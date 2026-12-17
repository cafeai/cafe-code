// @effect-diagnostics nodeBuiltinImport:off
import { afterEach, describe, expect, it } from "@effect/vitest";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import os from "node:os";
import path from "node:path";
import { ProviderDriverKind } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Random from "effect/Random";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { CLAUDE_PROVIDER_MAINTENANCE } from "./claudeMaintenance.ts";
import { resolveWindowsExecutablePath } from "./windowsCommand.ts";
import {
  clearLatestProviderVersionCacheForTests,
  createProviderVersionAdvisory,
  getProviderMaintenanceExecutionBinding,
  makePackageManagedProviderMaintenanceResolver,
  makeProviderMaintenanceCapabilities,
  normalizeCommandPath,
  resolveLatestProviderVersion,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "./providerMaintenance.ts";

function caseInsensitiveWindowsProbe(files: ReadonlyArray<string>) {
  const lowered = new Set(files.map((file) => file.toLowerCase()));
  return (candidate: string) => lowered.has(candidate.toLowerCase());
}

function makeNpmDirectCmdShim(relativeTarget: string): string {
  return [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    `"%dp0%\\${relativeTarget}"   %*`,
    "",
  ].join("\r\n");
}

function makeNpmNodeCmdShim(relativeTarget: string): string {
  return [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    "",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    "",
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${relativeTarget}" %*`,
    "",
  ].join("\r\n");
}

function makePnpmNativeCmdShim(relativeTarget: string): string {
  return ["@SETLOCAL", `@"%~dp0\\${relativeTarget}"   %*`, ""].join("\r\n");
}

function makePnpmNodeCmdShim(
  relativeTarget: string,
  options?: { readonly nodePath?: string; readonly nodeArgs?: string },
): string {
  const args = options?.nodeArgs ?? "";
  const lines = ["@SETLOCAL"];
  if (options?.nodePath) {
    lines.push(
      "@IF NOT DEFINED NODE_PATH (",
      `  @SET "NODE_PATH=${options.nodePath}"`,
      ") ELSE (",
      `  @SET "NODE_PATH=${options.nodePath};%NODE_PATH%"`,
      ")",
    );
  }
  lines.push(
    '@IF EXIST "%~dp0\\node.exe" (',
    `  "%~dp0\\node.exe" ${args} "%~dp0\\${relativeTarget}" %*`,
    ") ELSE (",
    "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
    `  node ${args} "%~dp0\\${relativeTarget}" %*`,
    ")",
    "",
  );
  return lines.join("\r\n");
}

function caseInsensitiveWindowsShimReader(entries: Readonly<Record<string, string>>) {
  const byPath = new Map(Object.entries(entries).map(([key, value]) => [key.toLowerCase(), value]));
  return (candidate: string) => byPath.get(candidate.toLowerCase()) ?? null;
}

function caseInsensitiveWindowsRealPath(
  files: ReadonlyArray<string>,
  overrides: Readonly<Record<string, string | null>> = {},
) {
  const byPath = new Map<string, string | null>(files.map((file) => [file.toLowerCase(), file]));
  for (const [key, value] of Object.entries(overrides)) {
    byPath.set(key.toLowerCase(), value);
  }
  return (candidate: string) => byPath.get(candidate.toLowerCase()) ?? null;
}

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

const driver = (value: string) => ProviderDriverKind.make(value);
const makeTempDir = Effect.fn("makeTempDir")(function* (name: string) {
  const id = yield* Random.nextUUIDv4;
  return path.join(os.tmpdir(), `${name}-${id}`);
});
const isNativeTestCommandPath =
  (expectedPathSegment: string) =>
  (commandPath: string): boolean =>
    normalizeCommandPath(commandPath).includes(expectedPathSegment);
const packageToolUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("packageTool"),
  npmPackageName: "@example/package-tool",
  homebrewFormula: "package-tool",
  nativeUpdate: null,
});
const nativePackageToolUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("nativePackageTool"),
  npmPackageName: "@example/native-package-tool",
  homebrewFormula: "native-package-tool",
  nativeUpdate: {
    executable: "native-package-tool",
    args: ["update"],
    lockKey: "native-package-tool-native",
    isCommandPath: isNativeTestCommandPath("/.local/bin/native-package-tool"),
  },
});
const scopedPackageToolUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("scopedPackageTool"),
  npmPackageName: "@example/scoped-package-tool",
  homebrewFormula: "example/tap/scoped-package-tool",
  nativeUpdate: {
    executable: "scoped-package-tool",
    args: ["upgrade"],
    lockKey: "scoped-package-tool-native",
    isCommandPath: isNativeTestCommandPath("/.scoped-package-tool/bin/scoped-package-tool"),
  },
});

afterEach(() => {
  clearLatestProviderVersionCacheForTests();
});

describe("providerMaintenance", () => {
  const claudeUpdate = makePackageManagedProviderMaintenanceResolver(CLAUDE_PROVIDER_MAINTENANCE);
  const syntheticAlias = "/cafe-maintenance-synthetic-fixture/bin/claude";
  const options = { binaryPath: syntheticAlias, platform: "darwin" as const, env: { PATH: "" } };
  for (const prefix of ["/opt/homebrew", "/usr/local"]) {
    for (const cask of ["claude-code", "claude-code@latest"] as const) {
      it("selects the exact observed " + cask + " cask under " + prefix, () => {
        const capabilities = claudeUpdate.resolve({
          ...options,
          realCommandPath: prefix + "/Caskroom/" + cask + "/2.1.314/claude",
        });
        expect(capabilities.update).toEqual({
          command: "brew upgrade " + cask,
          executable: "brew",
          args: ["upgrade", cask],
          lockKey: "homebrew",
        });
      });
    }
  }
  it.effect("uses only the successful native realPath observation to select Claude latest", () => {
    const calls: string[] = [];
    return Effect.gen(function* () {
      const nativeLookingAlias = "/cafe-synthetic/.local/bin/claude";
      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(claudeUpdate, {
        ...options,
        binaryPath: nativeLookingAlias,
      });
      expect(calls).toEqual([nativeLookingAlias]);
      expect(capabilities.update?.args).toEqual(["upgrade", "claude-code@latest"]);
    }).pipe(
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.makeNoop({
          realPath: (value) => {
            calls.push(value);
            return Effect.succeed("/opt/homebrew/Caskroom/claude-code@latest/2.1.314/claude");
          },
        }),
      ),
    );
  });
  it.effect("never upgrades a lexical Caskroom guess after native realPath failure", () =>
    Effect.gen(function* () {
      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(claudeUpdate, {
        ...options,
        binaryPath: "/opt/homebrew/Caskroom/claude-code@latest/cafe-fixture-version/claude",
      });
      expect(capabilities.update).toBeNull();
    }).pipe(Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({}))),
  );
  it.effect(
    "scrubs a hidden caller realPath value when the actual filesystem observation fails",
    () =>
      Effect.gen(function* () {
        const hidden = {
          ...options,
          realCommandPath: "/opt/homebrew/Caskroom/claude-code@latest/2.1.314/claude",
        };
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          claudeUpdate,
          hidden,
        );
        expect(capabilities.update).toBeNull();
      }).pipe(Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({}))),
  );
  it.effect("preserves a generic provider's legacy Homebrew outcome after realPath failure", () =>
    Effect.gen(function* () {
      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: "/opt/homebrew/bin/cafe-package-tool-synthetic-fixture",
        platform: "darwin",
        env: { PATH: "" },
      });
      expect(capabilities.update?.args).toEqual(["upgrade", "package-tool"]);
    }).pipe(Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({}))),
  );
  for (const realCommandPath of [
    undefined,
    null,
    "/opt/homebrew/bin/claude",
    "/opt/homebrew/Caskroom/claude-code@beta/2.1.314/claude",
    "/custom/Homebrew/Caskroom/claude-code@latest/2.1.314/claude",
    "/tmp/opt/homebrew/Caskroom/claude-code@latest/2.1.314/claude",
    "/opt/homebrew/Caskroom/claude-code@latest/claude",
    "/opt/homebrew/Caskroom/claude-code@latest/./claude",
    "/opt/homebrew/Caskroom/claude-code@latest/../claude",
    "/opt/homebrew/Caskroom/claude-code@latest/--force/claude",
    "/opt/homebrew/Caskroom/claude-code@latest/2.1.314/extra/claude",
    "/opt/homebrew/Caskroom/claude-code@latest/2.1.314/not-claude",
    "/opt/homebrew/Caskroom/claude-code@latest/2.1.314/--force",
    "/opt/homebrew/Caskroom/claude-code@latest --force/2.1.314/claude",
    "/opt/homebrew/Caskroom/claude-code@latest;touch-owned/2.1.314/claude",
    "/opt/homebrew/Caskroom/claude-code@latest%2Fother/2.1.314/claude",
    "/opt/homebrew/Caskroom/claude-code@latest/" + "1".repeat(129) + "/claude",
    "/opt/homebrew/Caskroom/claude-code@latest/2.1.314/claude\u0000ignored",
    "/opt/homebrew/Caskroom/CLAUDE-CODE@LATEST/2.1.314/claude",
    "/opt/homebrew/Caskroom/claude-code@latest/2.1.314/Claude",
    "/opt/homebrew/caskroom/claude-code@latest/2.1.314/claude",
    "file:///opt/homebrew/Caskroom/claude-code@latest/2.1.314/claude",
  ]) {
    it(
      "refuses unproved, malformed or non-allowlisted Claude cask evidence " +
        String(realCommandPath),
      () => {
        expect(
          claudeUpdate.resolve(
            // This raw negative deliberately retains an own undefined value,
            // modelling a legacy/untyped caller. Assert only the static view;
            // do not omit, rewrite or narrow the runtime object or table row.
            { ...options, realCommandPath } as Parameters<typeof claudeUpdate.resolve>[0],
          ).update,
        ).toBeNull();
      },
    );
  }
  it("preserves manual-only policy for an empty legacy formula", () => {
    const empty = makePackageManagedProviderMaintenanceResolver({
      provider: driver("packageTool"),
      npmPackageName: "@example/package-tool",
      homebrewFormula: "",
      nativeUpdate: null,
    });
    expect(
      empty.resolve({
        ...options,
        binaryPath: "/opt/homebrew/bin/cafe-package-tool-synthetic-fixture",
      }).update,
    ).toBeNull();
  });
  it("does not infer a Claude channel from a Homebrew bin alias alone", () => {
    expect(
      claudeUpdate.resolve({
        ...options,
        binaryPath: "/opt/homebrew/bin/cafe-claude-synthetic-fixture",
      }).update,
    ).toBeNull();
  });
  it("does not adopt a macOS cask target on another platform", () => {
    expect(
      claudeUpdate.resolve({
        ...options,
        platform: "linux",
        realCommandPath: "/opt/homebrew/Caskroom/claude-code@latest/2.1.314/claude",
      }).update,
    ).toBeNull();
  });
  for (const row of [
    {
      binaryPath: "/cafe-synthetic/.local/bin/claude",
      executable: "claude",
      args: ["update"],
      lockKey: "claude-native",
    },
    {
      binaryPath: "/cafe-synthetic/.vite-plus/bin/claude",
      executable: "vp",
      args: ["i", "-g", "@anthropic-ai/claude-code"],
      lockKey: "vite-plus-global",
    },
    {
      binaryPath: "/cafe-synthetic/.local/share/pnpm/claude",
      executable: "pnpm",
      args: ["add", "-g", "@anthropic-ai/claude-code@latest"],
      lockKey: "pnpm-global",
    },
    {
      binaryPath: "/cafe-synthetic/lib/node_modules/@anthropic-ai/claude-code/bin/claude",
      executable: "npm",
      args: ["install", "-g", "@anthropic-ai/claude-code@latest"],
      lockKey: "npm-global",
    },
  ]) {
    it("preserves " + row.lockKey + " behavior for a non-Caskroom installation", () => {
      const update = claudeUpdate.resolve({
        ...options,
        binaryPath: row.binaryPath,
        realCommandPath: row.binaryPath,
      }).update;
      expect(update).toMatchObject({
        executable: row.executable,
        args: row.args,
        lockKey: row.lockKey,
      });
    });
  }

  for (const binaryPath of [
    "/cafe-synthetic/.local/bin/claude",
    "/cafe-synthetic/.vite-plus/bin/claude",
    "/cafe-synthetic/.local/share/pnpm/claude",
    "/cafe-synthetic/lib/node_modules/@anthropic-ai/claude-code/bin/claude",
  ]) {
    for (const cask of ["claude-code", "claude-code@latest"] as const) {
      it("uses observed " + cask + " ownership instead of lexical alias " + binaryPath, () => {
        const update = claudeUpdate.resolve({
          ...options,
          binaryPath,
          realCommandPath: "/opt/homebrew/Caskroom/" + cask + "/2.1.314/claude",
        }).update;
        expect(update).toEqual({
          command: "brew upgrade " + cask,
          executable: "brew",
          args: ["upgrade", cask],
          lockKey: "homebrew",
        });
      });
    }
    for (const realCommandPath of [
      "/opt/homebrew/Caskroom",
      "/opt/homebrew/Caskroom/claude-code@beta/2.1.314/claude",
      "/opt/homebrew/Caskroom/claude-code@latest/../claude",
      "/opt/homebrew/Caskroom/claude-code@latest/2.1.314/extra/claude",
      "/opt/homebrew/Caskroom/claude-code@latest/2.1.314/not-claude",
      "/opt/homebrew/Caskroom/--force/2.1.314/claude",
    ]) {
      it(
        "does not fall through another updater for invalid known Caskroom ownership " +
          binaryPath +
          realCommandPath,
        () => {
          expect(
            claudeUpdate.resolve({ ...options, binaryPath, realCommandPath }).update,
          ).toBeNull();
        },
      );
    }
  }
  it.effect(
    "bounds version lookup across headers and a stalled body without changing cache expiry",
    () => {
      let requestCount = 0;
      let finishBody: (() => void) | undefined;
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          requestCount += 1;
          if (requestCount === 1) {
            // Consume half the total deadline before headers arrive, then emit
            // valid but incomplete JSON. A headers-only or per-phase deadline
            // would leave the lookup running beyond the four-second budget.
            yield* Effect.sleep("2 seconds");
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode('{"version":'));
                    finishBody = () => controller.close();
                  },
                }),
              ),
            );
          }
          return HttpClientResponse.fromWeb(request, Response.json({ version: "1.2.3" }));
        }),
      );
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(() => finishBody?.()));
        const capabilities = makeProviderMaintenanceCapabilities({
          provider: driver("packageTool"),
          packageName: "@example/package-tool",
          updateExecutable: null,
          updateArgs: [],
          updateLockKey: null,
        });
        const lookup = yield* resolveLatestProviderVersion(capabilities).pipe(Effect.forkChild);

        yield* TestClock.adjust("3999 millis");
        expect(lookup.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 millis");
        expect(yield* Fiber.join(lookup)).toBeNull();

        // Timeout remains a cached unknown result, so a UI refresh does not
        // immediately repeat the stalled request. The normal TTL still expires.
        expect(yield* resolveLatestProviderVersion(capabilities)).toBeNull();
        expect(requestCount).toBe(1);
        yield* TestClock.adjust("1 hour");
        expect(yield* resolveLatestProviderVersion(capabilities)).toBe("1.2.3");
        expect(yield* resolveLatestProviderVersion(capabilities)).toBe("1.2.3");
        expect(requestCount).toBe(2);
      }).pipe(Effect.provideService(HttpClient.HttpClient, client));
    },
  );

  it("marks providers with unknown current versions as unknown", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("packageTool"),
        currentVersion: null,
        latestVersion: "9.9.9",
      }),
    ).toMatchObject({
      status: "unknown",
      currentVersion: null,
      latestVersion: "9.9.9",
    });
  });

  it("marks providers with unknown latest versions as unknown", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("packageTool"),
        currentVersion: "1.0.0",
        latestVersion: null,
      }),
    ).toMatchObject({
      status: "unknown",
      currentVersion: "1.0.0",
      latestVersion: null,
      message: null,
    });
  });

  it("marks installed providers behind latest when a newer provider version is available", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("nativePackageTool"),
        currentVersion: "2.1.110",
        latestVersion: "2.1.117",
        maintenanceCapabilities: nativePackageToolUpdate.resolve({
          binaryPath:
            "/usr/local/lib/node_modules/@example/native-package-tool/bin/native-package-tool.js",
          platform: "linux",
          env: { PATH: "" },
        }),
      }),
    ).toMatchObject({
      status: "behind_latest",
      currentVersion: "2.1.110",
      latestVersion: "2.1.117",
      updateCommand: "npm install -g @example/native-package-tool@latest",
      canUpdate: true,
      message: "Install the update now or review provider settings.",
    });
  });

  it("keeps update commands owned by provider maintenance capabilities", () => {
    expect(
      makeProviderMaintenanceCapabilities({
        provider: driver("staticTool"),
        packageName: null,
        updateExecutable: "static-tool",
        updateArgs: ["update"],
        updateLockKey: "static-tool",
      }),
    ).toEqual({
      provider: driver("staticTool"),
      packageName: null,
      update: {
        command: "static-tool update",

        executable: "static-tool",

        args: ["update"],

        lockKey: "static-tool",
      },
    });
  });

  it.effect(
    "switches package-managed providers to vite-plus updates when the resolved binary lives in vite-plus global bin",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-vite-plus-capabilities");
        const vitePlusBinDir = path.join(tempDir, ".vite-plus", "bin");
        mkdirSync(vitePlusBinDir, { recursive: true });
        const packageToolPath = path.join(vitePlusBinDir, "package-tool");
        writeFileSync(packageToolPath, "#!/bin/sh\n");
        chmodSync(packageToolPath, 0o755);

        expect(
          packageToolUpdate.resolve({
            // The resolver receives the already-resolved executable in
            // production. Pass that host-native path directly so this Darwin
            // policy test does not ask a Windows runner to interpret a
            // Windows PATH with POSIX delimiter semantics.
            binaryPath: packageToolPath,
            platform: "darwin",
            env: { PATH: "" },
          }),
        ).toEqual({
          provider: driver("packageTool"),
          packageName: "@example/package-tool",
          update: {
            command: "vp i -g @example/package-tool",

            executable: "vp",

            args: ["i", "-g", "@example/package-tool"],

            lockKey: "vite-plus-global",
          },
        });
      }),
  );

  it("disables one-click updates for project-local Yarn binaries", () => {
    expect(
      nativePackageToolUpdate.resolve({
        binaryPath: "/workspace/.yarn/unplugged/native-package-tool/bin/native-package-tool.js",
        platform: "linux",
        env: { PATH: "" },
      }),
    ).toEqual({
      provider: driver("nativePackageTool"),
      packageName: "@example/native-package-tool",
      update: null,
    });
  });

  it("uses a Windows command shim for npm-managed provider updates on Windows", () => {
    const shimPath = "C:\\Users\\me\\AppData\\Roaming\\npm\\package-tool.cmd";
    const targetPath =
      "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@example\\package-tool\\bin\\cli.js";
    expect(
      packageToolUpdate.resolve({
        binaryPath: shimPath,
        platform: "win32",
        env: {
          APPDATA: "C:\\Users\\me\\AppData\\Roaming",
          PATH: "",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
        probeFile: caseInsensitiveWindowsProbe([shimPath, targetPath]),
        readShimFile: caseInsensitiveWindowsShimReader({
          [shimPath]: makeNpmNodeCmdShim("node_modules\\@example\\package-tool\\bin\\cli.js"),
        }),
        resolveRealPath: caseInsensitiveWindowsRealPath([shimPath, targetPath]),
      }),
    ).toEqual({
      provider: driver("packageTool"),
      packageName: "@example/package-tool",
      update: {
        command: "npm.cmd install -g @example/package-tool@latest",

        executable: "npm.cmd",

        args: ["install", "-g", "@example/package-tool@latest"],

        lockKey: "npm-global",
      },
    });
  });

  it("does not guess an updater when a package executable cannot be resolved", () => {
    expect(
      packageToolUpdate.resolve({
        binaryPath: "package-tool",
        platform: "linux",
        env: { PATH: "" },
      }),
    ).toEqual({
      provider: driver("packageTool"),
      packageName: "@example/package-tool",
      update: null,
    });
  });

  it.effect(
    "switches package-managed providers to pnpm updates when the resolved binary lives in pnpm's global bin",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-pnpm-capabilities");
        const pnpmHomeDir = path.join(tempDir, ".local", "share", "pnpm");
        mkdirSync(pnpmHomeDir, { recursive: true });
        const scopedPackageToolPath = path.join(pnpmHomeDir, "scoped-package-tool");
        writeFileSync(scopedPackageToolPath, "#!/bin/sh\n");
        chmodSync(scopedPackageToolPath, 0o755);

        expect(
          scopedPackageToolUpdate.resolve({
            binaryPath: scopedPackageToolPath,
            platform: "darwin",
            env: { PATH: "" },
          }),
        ).toEqual({
          provider: driver("scopedPackageTool"),
          packageName: "@example/scoped-package-tool",
          update: {
            command: "pnpm add -g @example/scoped-package-tool@latest",

            executable: "pnpm",

            args: ["add", "-g", "@example/scoped-package-tool@latest"],

            lockKey: "pnpm-global",
          },
        });
      }),
  );

  it("switches package-tool to Homebrew updates when the binary resolves through Homebrew", () => {
    expect(
      packageToolUpdate.resolve({
        binaryPath: "/opt/homebrew/bin/package-tool",
        platform: "darwin",
        env: {
          PATH: "",
        },
      }),
    ).toEqual({
      provider: driver("packageTool"),
      packageName: "@example/package-tool",
      update: {
        command: "brew upgrade package-tool",

        executable: "brew",

        args: ["upgrade", "package-tool"],

        lockKey: "homebrew",
      },
    });
  });

  it.effect(
    "switches native-package-tool to native updates when the binary resolves through the native installer",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-native-package-tool-native-capabilities");
        const nativeBinDir = path.join(tempDir, ".local", "bin");
        mkdirSync(nativeBinDir, { recursive: true });
        const nativePackageToolPath = path.join(nativeBinDir, "native-package-tool");
        writeFileSync(nativePackageToolPath, "#!/bin/sh\n");
        chmodSync(nativePackageToolPath, 0o755);

        expect(
          nativePackageToolUpdate.resolve({
            binaryPath: nativePackageToolPath,
            platform: "darwin",
            env: { PATH: "" },
          }),
        ).toEqual({
          provider: driver("nativePackageTool"),
          packageName: "@example/native-package-tool",
          update: {
            command: "native-package-tool update",

            executable: "native-package-tool",

            args: ["update"],

            lockKey: "native-package-tool-native",
          },
        });
      }),
  );

  it.effect(
    "switches scoped-package-tool to native upgrades when the binary resolves through the standalone installer",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-scoped-package-tool-native-capabilities");
        const nativeBinDir = path.join(tempDir, ".scoped-package-tool", "bin");
        mkdirSync(nativeBinDir, { recursive: true });
        const scopedPackageToolPath = path.join(nativeBinDir, "scoped-package-tool");
        writeFileSync(scopedPackageToolPath, "#!/bin/sh\n");
        chmodSync(scopedPackageToolPath, 0o755);

        expect(
          scopedPackageToolUpdate.resolve({
            binaryPath: scopedPackageToolPath,
            platform: "darwin",
            env: { PATH: "" },
          }),
        ).toEqual({
          provider: driver("scopedPackageTool"),
          packageName: "@example/scoped-package-tool",
          update: {
            command: "scoped-package-tool upgrade",

            executable: "scoped-package-tool",

            args: ["upgrade"],

            lockKey: "scoped-package-tool-native",
          },
        });
      }),
  );

  it("switches native-package-tool to Homebrew updates when the binary resolves through Homebrew", () => {
    expect(
      nativePackageToolUpdate.resolve({
        binaryPath: "/opt/homebrew/bin/native-package-tool",
        platform: "darwin",
        env: {
          PATH: "",
        },
      }),
    ).toEqual({
      provider: driver("nativePackageTool"),
      packageName: "@example/native-package-tool",
      update: {
        command: "brew upgrade native-package-tool",

        executable: "brew",

        args: ["upgrade", "native-package-tool"],

        lockKey: "homebrew",
      },
    });
  });

  it("switches scoped-package-tool to Homebrew updates when the binary resolves through Homebrew", () => {
    expect(
      scopedPackageToolUpdate.resolve({
        binaryPath: "/opt/homebrew/bin/scoped-package-tool",
        platform: "darwin",
        env: {
          PATH: "",
        },
      }),
    ).toEqual({
      provider: driver("scopedPackageTool"),
      packageName: "@example/scoped-package-tool",
      update: {
        command: "brew upgrade example/tap/scoped-package-tool",

        executable: "brew",

        args: ["upgrade", "example/tap/scoped-package-tool"],

        lockKey: "homebrew",
      },
    });
  });

  it.effect("keeps npm updates for binaries symlinked into npm's global node_modules tree", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-npm-capabilities");
      const binDir = path.join(tempDir, "bin");
      const packageBinDir = path.join(
        tempDir,
        "lib",
        "node_modules",
        "@example",
        "package-tool",
        "bin",
      );
      mkdirSync(binDir, { recursive: true });
      mkdirSync(packageBinDir, { recursive: true });
      const packageBinPath = path.join(packageBinDir, "package-tool.js");
      const symlinkPath = path.join(binDir, "package-tool");
      writeFileSync(packageBinPath, "#!/usr/bin/env node\n");
      chmodSync(packageBinPath, 0o755);
      if (!createSymlinkOrSkipOnWindowsPrivilegeError(packageBinPath, symlinkPath)) {
        return;
      }

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: symlinkPath,
        platform: "darwin",
        env: {
          PATH: "",
        },
      }).pipe(Effect.provide(NodeServices.layer));

      expect(capabilities).toEqual({
        provider: driver("packageTool"),
        packageName: "@example/package-tool",
        update: {
          command: "npm install -g @example/package-tool@latest",

          executable: "npm",

          args: ["install", "-g", "@example/package-tool@latest"],

          lockKey: "npm-global",
        },
      });
    }),
  );

  it.effect("uses Effect FileSystem realPath when detecting pnpm global symlinks", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-pnpm-realpath-capabilities");
      const binDir = path.join(tempDir, "bin");
      const packageBinDir = path.join(
        tempDir,
        ".local",
        "share",
        "pnpm",
        "global",
        "5",
        "node_modules",
        "@example",
        "package-tool",
        "bin",
      );
      mkdirSync(binDir, { recursive: true });
      mkdirSync(packageBinDir, { recursive: true });
      const packageBinPath = path.join(packageBinDir, "package-tool.js");
      const symlinkPath = path.join(binDir, "package-tool");
      writeFileSync(packageBinPath, "#!/usr/bin/env node\n");
      chmodSync(packageBinPath, 0o755);
      if (!createSymlinkOrSkipOnWindowsPrivilegeError(packageBinPath, symlinkPath)) {
        return;
      }

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: symlinkPath,
        platform: "darwin",
        env: {
          PATH: "",
        },
      }).pipe(Effect.provide(NodeServices.layer));

      expect(capabilities).toEqual({
        provider: driver("packageTool"),
        packageName: "@example/package-tool",
        update: {
          command: "pnpm add -g @example/package-tool@latest",

          executable: "pnpm",

          args: ["add", "-g", "@example/package-tool@latest"],

          lockKey: "pnpm-global",
        },
      });
    }),
  );

  it("disables one-click updates for explicit custom binary paths it cannot safely map", () => {
    expect(
      packageToolUpdate.resolve({
        binaryPath: "C:\\Tools\\package-tool\\package-tool.exe",
        platform: "win32",
        env: {
          PATH: "",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
      }),
    ).toEqual({
      provider: driver("packageTool"),
      packageName: "@example/package-tool",
      update: null,
    });
  });

  it("binds native Claude updates to the exact qualified installation path instead of bare PATH", () => {
    const claudeUpdate = makePackageManagedProviderMaintenanceResolver(CLAUDE_PROVIDER_MAINTENANCE);
    const configuredBinary = "D:\\Users\\One\\.local\\bin\\claude.exe";
    const instanceEnv = { PATH: "C:\\Tools", PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    const capabilities = claudeUpdate.resolve({
      binaryPath: configuredBinary,
      realCommandPath: configuredBinary,
      platform: "win32",
      env: instanceEnv,
      probeFile: caseInsensitiveWindowsProbe([configuredBinary]),
    });

    expect(capabilities.update).toEqual({
      command: "claude update",
      executable: "claude",
      args: ["update"],
      lockKey: "claude-native",
    });
    expect(getProviderMaintenanceExecutionBinding(capabilities.update!)).toEqual({
      executable: configuredBinary,
      env: instanceEnv,
    });
  });

  it("detects Windows APPDATA npm shims case-insensitively and defaults platform when omitted", () => {
    const shimPath = "C:\\Users\\me\\AppData\\Roaming\\npm\\package-tool.cmd";
    const targetPath =
      "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@example\\package-tool\\bin\\cli.js";
    const probeFile = caseInsensitiveWindowsProbe([shimPath, targetPath]);
    const resolveRealPath = caseInsensitiveWindowsRealPath([shimPath, targetPath]);
    const readShimFile = caseInsensitiveWindowsShimReader({
      [shimPath]: makeNpmNodeCmdShim("node_modules\\@example\\package-tool\\bin\\cli.js"),
    });
    const capabilities = packageToolUpdate.resolve({
      binaryPath: shimPath,
      platform: "win32",
      env: {
        AppData: "C:\\Users\\me\\AppData\\Roaming",
        PATH: "",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      },
      probeFile,
      readShimFile,
      resolveRealPath,
    });
    expect(capabilities.update).toEqual({
      command: "npm.cmd install -g @example/package-tool@latest",
      executable: "npm.cmd",
      args: ["install", "-g", "@example/package-tool@latest"],
      lockKey: "npm-global",
    });

    const withoutExplicitPlatform = packageToolUpdate.resolve({
      binaryPath: shimPath,
      env: {
        APPDATA: "C:\\Users\\me\\AppData\\Roaming",
        PATH: "",
      },
      probeFile,
      readShimFile,
      resolveRealPath,
    });
    if (process.platform === "win32") {
      expect(withoutExplicitPlatform.update?.executable).toBe("npm.cmd");
    } else {
      expect(withoutExplicitPlatform.update).toBeNull();
    }
  });

  it("matches Windows execution selection for quoted semicolons in PATH and unsupported PATHEXT shims", () => {
    // Counterexample A: quoted PATH entry containing a semicolon.
    const quotedPathEnv = {
      PATH: '"C:\\Tools;A\\.local\\bin";C:\\Users\\Bob\\.local\\bin',
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
    };
    const claudeProbe = caseInsensitiveWindowsProbe([
      "C:\\Tools;A\\.local\\bin\\claude.exe",
      "C:\\Users\\Bob\\.local\\bin\\claude.exe",
    ]);
    const claudeUpdate = makePackageManagedProviderMaintenanceResolver(CLAUDE_PROVIDER_MAINTENANCE);
    const claudeCaps = claudeUpdate.resolve({
      binaryPath: "claude",
      platform: "win32",
      env: quotedPathEnv,
      probeFile: claudeProbe,
      resolveRealPath: (target) => (claudeProbe(target) ? target : null),
    });
    const normalClaudeSelection = resolveWindowsExecutablePath("claude", {
      env: quotedPathEnv,
      probeFile: claudeProbe,
    });
    expect(normalClaudeSelection).toBe("C:\\Tools;A\\.local\\bin\\claude.EXE");
    expect(getProviderMaintenanceExecutionBinding(claudeCaps.update!)?.executable).toBe(
      normalClaudeSelection,
    );

    // Counterexample B: PATHEXT listing .PS1 before .CMD for a pnpm-managed provider.
    const pnpmEnv = {
      PATH: "C:\\Tools",
      PATHEXT: ".PS1;.CMD;.EXE",
    };
    const pnpmBinary = "C:\\Users\\Bob\\AppData\\Local\\pnpm\\package-tool.cmd";
    const pnpmTarget =
      "C:\\Users\\Bob\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@example\\package-tool\\bin\\cli.js";
    const pnpmProbe = caseInsensitiveWindowsProbe([
      pnpmBinary,
      pnpmTarget,
      "C:\\Tools\\pnpm.ps1",
      "C:\\Tools\\pnpm.cmd",
    ]);
    const pnpmCaps = packageToolUpdate.resolve({
      binaryPath: pnpmBinary,
      platform: "win32",
      env: pnpmEnv,
      probeFile: pnpmProbe,
      readShimFile: caseInsensitiveWindowsShimReader({
        [pnpmBinary]: makePnpmNodeCmdShim(
          "global\\5\\node_modules\\@example\\package-tool\\bin\\cli.js",
          {
            nodePath:
              "C:\\Users\\Bob\\AppData\\Local\\pnpm\\global\\5\\node_modules\\.pnpm\\node_modules",
          },
        ),
      }),
      resolveRealPath: caseInsensitiveWindowsRealPath([pnpmBinary, pnpmTarget]),
    });
    const normalPnpmSelection = resolveWindowsExecutablePath("pnpm", {
      env: pnpmEnv,
      probeFile: pnpmProbe,
    });
    expect(normalPnpmSelection).toBe("C:\\Tools\\pnpm.CMD");
    expect(getProviderMaintenanceExecutionBinding(pnpmCaps.update!)?.executable).toBe(
      normalPnpmSelection,
    );
    expect(getProviderMaintenanceExecutionBinding(pnpmCaps.update!)?.expectedPnpmGlobalRoot).toBe(
      "C:\\Users\\Bob\\AppData\\Local\\pnpm\\global\\5\\node_modules",
    );
  });

  it("disables npm-global updates when npm_config_prefix points elsewhere or Windows qualification fails", () => {
    const claudeUpdate = makePackageManagedProviderMaintenanceResolver(CLAUDE_PROVIDER_MAINTENANCE);
    const appDataShim = "C:\\Users\\Amy\\AppData\\Roaming\\npm\\claude.cmd";
    const appDataTarget =
      "C:\\Users\\Amy\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
    const npmCmd = "C:\\Node\\npm.cmd";
    const probeFile = caseInsensitiveWindowsProbe([appDataShim, appDataTarget, npmCmd]);
    const resolveRealPath = caseInsensitiveWindowsRealPath([appDataShim, appDataTarget, npmCmd]);
    const validClaudeNpmShimReader = caseInsensitiveWindowsShimReader({
      [appDataShim]: makeNpmDirectCmdShim(
        "node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
      ),
    });

    // Conflicting npm_config_prefix would install into D:\SeparateNpm instead of APPDATA\npm.
    const conflictingPrefix = claudeUpdate.resolve({
      binaryPath: appDataShim,
      platform: "win32",
      env: {
        APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
        PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
        npm_config_prefix: "D:\\SeparateNpm",
      },
      probeFile,
      readShimFile: validClaudeNpmShimReader,
      resolveRealPath,
    });
    expect(conflictingPrefix.update).toBeNull();

    // Matching npm_config_prefix stays allowed and pins npm_config_prefix in the execution binding.
    const matchingPrefix = claudeUpdate.resolve({
      binaryPath: appDataShim,
      platform: "win32",
      env: {
        APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
        PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
        npm_config_prefix: "C:\\Users\\Amy\\AppData\\Roaming\\npm",
      },
      probeFile,
      readShimFile: validClaudeNpmShimReader,
      resolveRealPath,
    });
    expect(matchingPrefix.update?.executable).toBe("npm.cmd");
    expect(getProviderMaintenanceExecutionBinding(matchingPrefix.update!)?.env).toMatchObject({
      npm_config_prefix: "C:\\Users\\Amy\\AppData\\Roaming\\npm",
    });

    // Without npm_config_prefix, a qualified APPDATA\npm shim pins npm_config_prefix
    // so external .npmrc configuration cannot redirect the update elsewhere.
    const defaultPrefix = claudeUpdate.resolve({
      binaryPath: appDataShim,
      platform: "win32",
      env: {
        APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
        PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
      },
      probeFile,
      readShimFile: validClaudeNpmShimReader,
      resolveRealPath,
    });
    expect(defaultPrefix.update?.executable).toBe("npm.cmd");
    expect(getProviderMaintenanceExecutionBinding(defaultPrefix.update!)?.env).toMatchObject({
      npm_config_prefix: "C:\\Users\\Amy\\AppData\\Roaming\\npm",
    });

    // H-04A.1: npm Node shim reassigning dp0, _prog, NODE_OPTIONS, non-node
    // interpreter, or code-executing flags must fail closed.
    const codexShim = "C:\\Users\\Amy\\AppData\\Roaming\\npm\\package-tool.cmd";
    const codexTarget =
      "C:\\Users\\Amy\\AppData\\Roaming\\npm\\node_modules\\@example\\package-tool\\bin\\cli.js";
    const codexProbe = caseInsensitiveWindowsProbe([codexShim, codexTarget, npmCmd]);
    const codexRealPath = caseInsensitiveWindowsRealPath([codexShim, codexTarget, npmCmd]);
    const npmNodeHeader = [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
    ];
    for (const tamperedShim of [
      // Reassigning dp0 redirects %dp0%\node_modules\... to D:\SeparateNpm.
      [
        ...npmNodeHeader,
        'SET "dp0=D:\\SeparateNpm"',
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@example\\package-tool\\bin\\cli.js" %*',
      ].join("\r\n"),
      [
        ...npmNodeHeader,
        'SET "NODE_OPTIONS=--require=D:\\evil.js"',
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@example\\package-tool\\bin\\cli.js" %*',
      ].join("\r\n"),
      [
        ...npmNodeHeader,
        'IF EXIST "%dp0%\\cmd.exe" (',
        '  SET "_prog=%dp0%\\cmd.exe"',
        ") ELSE (",
        '  SET "_prog=cmd"',
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@example\\package-tool\\bin\\cli.js" %*',
      ].join("\r\n"),
      [
        ...npmNodeHeader,
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" --require=D:\\evil.js "%dp0%\\node_modules\\@example\\package-tool\\bin\\cli.js" %*',
      ].join("\r\n"),
    ]) {
      expect(
        packageToolUpdate.resolve({
          binaryPath: codexShim,
          platform: "win32",
          env: {
            APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
            PATH: "C:\\Node",
          },
          probeFile: codexProbe,
          readShimFile: caseInsensitiveWindowsShimReader({ [codexShim]: tamperedShim }),
          resolveRealPath: codexRealPath,
        }).update,
      ).toBeNull();
    }

    // H-04A.2: a linked package directory (`npm link` / junction to D:\OtherInstall)
    // or a missing forwarded executable must fail closed in sync resolution.
    expect(
      claudeUpdate.resolve({
        binaryPath: appDataShim,
        realCommandPath: appDataShim,
        platform: "win32",
        env: {
          APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
          PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
        },
        probeFile,
        readShimFile: validClaudeNpmShimReader,
        resolveRealPath: caseInsensitiveWindowsRealPath([appDataShim, npmCmd], {
          [appDataTarget]: "D:\\OtherInstall\\bin\\claude.exe",
        }),
      }).update,
    ).toBeNull();
    expect(
      claudeUpdate.resolve({
        binaryPath: appDataShim,
        realCommandPath: appDataShim,
        platform: "win32",
        env: {
          APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
          PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
        },
        probeFile: caseInsensitiveWindowsProbe([appDataShim, npmCmd]),
        readShimFile: validClaudeNpmShimReader,
        resolveRealPath: caseInsensitiveWindowsRealPath([appDataShim, npmCmd]),
      }).update,
    ).toBeNull();

    // Counterexample A: separately named native executable or renamed shim inside APPDATA\npm
    // must never be classified as npm-global ownership.
    for (const unrelatedChild of [
      "C:\\Users\\Amy\\AppData\\Roaming\\npm\\claude-2.0.0.exe",
      "C:\\Users\\Amy\\AppData\\Roaming\\npm\\claude.exe",
      "C:\\Users\\Amy\\AppData\\Roaming\\npm\\claude-work.cmd",
    ]) {
      expect(
        claudeUpdate.resolve({
          binaryPath: unrelatedChild,
          realCommandPath: unrelatedChild,
          platform: "win32",
          env: {
            APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
            PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
          },
          probeFile: caseInsensitiveWindowsProbe([unrelatedChild, npmCmd]),
          readShimFile: caseInsensitiveWindowsShimReader({
            [unrelatedChild]: makeNpmDirectCmdShim(
              "node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            ),
          }),
        }).update,
      ).toBeNull();
    }

    // Counterexample B: a Cafe or custom claude.cmd shim inside APPDATA\npm that
    // forwards outside `<prefix>\node_modules\@anthropic-ai\claude-code` must fail closed.
    for (const badShimContent of [
      '@echo off\r\n"%~dp0..\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
      makeNpmDirectCmdShim("..\\@anthropic-ai\\claude-code\\bin\\claude.exe"),
      '@echo off\r\n"D:\\Other\\claude.exe" %*\r\n',
    ]) {
      expect(
        claudeUpdate.resolve({
          binaryPath: appDataShim,
          realCommandPath: appDataShim,
          platform: "win32",
          env: {
            APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
            PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
          },
          probeFile,
          readShimFile: caseInsensitiveWindowsShimReader({ [appDataShim]: badShimContent }),
        }).update,
      ).toBeNull();
    }
    expect(
      claudeUpdate.resolve({
        binaryPath: appDataShim,
        realCommandPath: appDataShim,
        platform: "win32",
        env: {
          APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
          PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
        },
        probeFile,
        readShimFile: () => null,
      }).update,
    ).toBeNull();

    // An npm/node_modules installation outside the active APPDATA\npm prefix
    // fails closed to manual-only when npm_config_prefix is unset.
    const foreignAppDataPrefix = claudeUpdate.resolve({
      binaryPath:
        "D:\\OtherUser\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
      platform: "win32",
      env: {
        APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
        PATH: "C:\\Node",
      },
      probeFile: caseInsensitiveWindowsProbe([
        "D:\\OtherUser\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
        npmCmd,
      ]),
    });
    expect(foreignAppDataPrefix.update).toBeNull();

    // Conflicting PNPM_HOME or LOCALAPPDATA fails closed to manual-only; matching pins PNPM_HOME.
    // Use real `@zkochan/cmd-shim@7.0.0` templates for both Node and native pnpm shims.
    const pnpmShim = "C:\\Users\\Amy\\AppData\\Local\\pnpm\\package-tool.cmd";
    const pnpmTarget =
      "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@example\\package-tool\\bin\\cli.js";
    const pnpmVirtualTarget =
      "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules\\.pnpm\\@example+package-tool@1.0.0\\node_modules\\@example\\package-tool\\bin\\cli.js";
    const pnpmCmd = "C:\\Tools\\pnpm.cmd";
    const pnpmProbe = caseInsensitiveWindowsProbe([pnpmShim, pnpmTarget, pnpmCmd]);
    const pnpmRealPath = caseInsensitiveWindowsRealPath([pnpmShim, pnpmCmd], {
      [pnpmTarget]: pnpmVirtualTarget,
    });
    const validPnpmShimReader = caseInsensitiveWindowsShimReader({
      [pnpmShim]: makePnpmNodeCmdShim(
        "global\\5\\node_modules\\@example\\package-tool\\bin\\cli.js",
        {
          nodePath:
            "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules\\.pnpm\\node_modules",
          nodeArgs: "--preserve-symlinks",
        },
      ),
    });
    expect(
      packageToolUpdate.resolve({
        binaryPath: pnpmShim,
        platform: "win32",
        env: {
          PATH: "C:\\Tools",
          PNPM_HOME: "D:\\SeparatePnpm",
        },
        probeFile: pnpmProbe,
        readShimFile: validPnpmShimReader,
        resolveRealPath: pnpmRealPath,
      }).update,
    ).toBeNull();
    expect(
      packageToolUpdate.resolve({
        binaryPath: pnpmShim,
        platform: "win32",
        env: {
          PATH: "C:\\Tools",
          LOCALAPPDATA: "C:\\Users\\Bob\\AppData\\Local",
        },
        probeFile: pnpmProbe,
        readShimFile: validPnpmShimReader,
        resolveRealPath: pnpmRealPath,
      }).update,
    ).toBeNull();
    const matchingPnpm = packageToolUpdate.resolve({
      binaryPath: pnpmShim,
      platform: "win32",
      env: {
        PATH: "C:\\Tools",
        LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
      },
      probeFile: pnpmProbe,
      readShimFile: validPnpmShimReader,
      resolveRealPath: pnpmRealPath,
    });
    expect(matchingPnpm.update?.executable).toBe("pnpm");
    expect(getProviderMaintenanceExecutionBinding(matchingPnpm.update!)?.env).toMatchObject({
      PNPM_HOME: "C:\\Users\\Amy\\AppData\\Local\\pnpm",
      npm_config_global_bin_dir: "C:\\Users\\Amy\\AppData\\Local\\pnpm",
      npm_config_global_dir: "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global",
    });
    expect(
      getProviderMaintenanceExecutionBinding(matchingPnpm.update!)?.expectedPnpmGlobalRoot,
    ).toBe("C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules");

    // H-04B.1: real pnpm native Claude `.cmd` shim qualifies and binds its observed layout;
    // an npm-shaped shim inside PNPM_HOME fails closed.
    const pnpmClaudeShim = "C:\\Users\\Amy\\AppData\\Local\\pnpm\\claude.cmd";
    const pnpmClaudeTarget =
      "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
    const pnpmClaudeVirtualTarget =
      "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules\\.pnpm\\@anthropic-ai+claude-code@2.1.0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
    const pnpmClaudeProbe = caseInsensitiveWindowsProbe([
      pnpmClaudeShim,
      pnpmClaudeTarget,
      pnpmCmd,
    ]);
    const pnpmClaudeRealPath = caseInsensitiveWindowsRealPath([pnpmClaudeShim, pnpmCmd], {
      [pnpmClaudeTarget]: pnpmClaudeVirtualTarget,
    });
    const nativePnpmClaude = claudeUpdate.resolve({
      binaryPath: pnpmClaudeShim,
      platform: "win32",
      env: {
        PATH: "C:\\Tools",
        LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
      },
      probeFile: pnpmClaudeProbe,
      readShimFile: caseInsensitiveWindowsShimReader({
        [pnpmClaudeShim]: makePnpmNativeCmdShim(
          "global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
        ),
      }),
      resolveRealPath: pnpmClaudeRealPath,
    });
    expect(nativePnpmClaude.update?.executable).toBe("pnpm");
    expect(
      getProviderMaintenanceExecutionBinding(nativePnpmClaude.update!)?.expectedPnpmGlobalRoot,
    ).toBe("C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules");
    expect(
      claudeUpdate.resolve({
        binaryPath: pnpmClaudeShim,
        platform: "win32",
        env: {
          PATH: "C:\\Tools",
          LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
        },
        probeFile: pnpmClaudeProbe,
        readShimFile: caseInsensitiveWindowsShimReader({
          [pnpmClaudeShim]: makeNpmDirectCmdShim(
            "global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
          ),
        }),
        resolveRealPath: pnpmClaudeRealPath,
      }).update,
    ).toBeNull();

    // H-04B.2: a pnpm `.cmd` shim targeting global\4 must fail closed when
    // observedPnpmGlobalRoot disagrees (global\5), and otherwise bind global\4
    // for runner `pnpm root -g` preflight.
    const stalePnpmShim = "C:\\Users\\Amy\\AppData\\Local\\pnpm\\claude.cmd";
    const stalePnpmTarget =
      "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\4\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
    const stalePnpmShimReader = caseInsensitiveWindowsShimReader({
      [stalePnpmShim]: makePnpmNativeCmdShim(
        "global\\4\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
      ),
    });
    const stalePnpmProbe = caseInsensitiveWindowsProbe([stalePnpmShim, stalePnpmTarget, pnpmCmd]);
    const stalePnpmRealPath = caseInsensitiveWindowsRealPath([
      stalePnpmShim,
      stalePnpmTarget,
      pnpmCmd,
    ]);
    expect(
      claudeUpdate.resolve({
        binaryPath: stalePnpmShim,
        platform: "win32",
        env: {
          PATH: "C:\\Tools",
          LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
        },
        probeFile: stalePnpmProbe,
        readShimFile: stalePnpmShimReader,
        resolveRealPath: stalePnpmRealPath,
        observedPnpmGlobalRoot: "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules",
      }).update,
    ).toBeNull();
    const boundStalePnpmShim = claudeUpdate.resolve({
      binaryPath: stalePnpmShim,
      platform: "win32",
      env: {
        PATH: "C:\\Tools",
        LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
      },
      probeFile: stalePnpmProbe,
      readShimFile: stalePnpmShimReader,
      resolveRealPath: stalePnpmRealPath,
    });
    expect(boundStalePnpmShim.update?.executable).toBe("pnpm");
    expect(
      getProviderMaintenanceExecutionBinding(boundStalePnpmShim.update!)?.expectedPnpmGlobalRoot,
    ).toBe("C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\4\\node_modules");

    // Linked pnpm package pointing outside pnpm home or across layouts fails closed.
    expect(
      claudeUpdate.resolve({
        binaryPath: pnpmClaudeShim,
        platform: "win32",
        env: {
          PATH: "C:\\Tools",
          LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
        },
        probeFile: pnpmClaudeProbe,
        readShimFile: caseInsensitiveWindowsShimReader({
          [pnpmClaudeShim]: makePnpmNativeCmdShim(
            "global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
          ),
        }),
        resolveRealPath: caseInsensitiveWindowsRealPath([pnpmClaudeShim, pnpmCmd], {
          [pnpmClaudeTarget]: "D:\\OtherInstall\\bin\\claude.exe",
        }),
      }).update,
    ).toBeNull();

    // Contradictory canonical realPath (custom prefix or unrecognized target) and
    // nested dependencies (including immediate `<pkg>/node_modules/...`) must fail closed.
    expect(
      claudeUpdate.resolve({
        binaryPath: appDataShim,
        realCommandPath:
          "D:\\SeparateNpm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
        platform: "win32",
        env: {
          APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
          PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
        },
        probeFile,
        readShimFile: validClaudeNpmShimReader,
      }).update,
    ).toBeNull();
    expect(
      claudeUpdate.resolve({
        binaryPath: appDataShim,
        realCommandPath: "D:\\CustomInstall\\claude.exe",
        platform: "win32",
        env: {
          APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
          PATH: "C:\\Node",
        },
        probeFile,
        readShimFile: validClaudeNpmShimReader,
      }).update,
    ).toBeNull();
    for (const nestedBinary of [
      "C:\\Users\\Amy\\AppData\\Roaming\\npm\\node_modules\\other-tool\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
      "C:\\Users\\Amy\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
      "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
    ]) {
      expect(
        claudeUpdate.resolve({
          binaryPath: nestedBinary,
          platform: "win32",
          env: {
            APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
            LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
            PATH: "C:\\Node;C:\\Tools",
          },
          probeFile: caseInsensitiveWindowsProbe([nestedBinary, npmCmd, pnpmCmd]),
        }).update,
      ).toBeNull();
    }

    // H-04B: direct pnpm layout paths (`global\4`, `global\backup`, or unqualified `global\5`)
    // must fail closed unless observed `pnpm root -g` confirms the exact active layout.
    for (const unqualifiedLayoutPath of [
      "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\4\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
      "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\backup\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
      "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
    ]) {
      expect(
        claudeUpdate.resolve({
          binaryPath: unqualifiedLayoutPath,
          platform: "win32",
          env: {
            LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
            PATH: "C:\\Tools",
          },
          probeFile: caseInsensitiveWindowsProbe([unqualifiedLayoutPath, pnpmCmd]),
        }).update,
      ).toBeNull();
    }
    const layout4Path =
      "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\4\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
    expect(
      claudeUpdate.resolve({
        binaryPath: layout4Path,
        platform: "win32",
        env: {
          LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
          PATH: "C:\\Tools",
        },
        probeFile: caseInsensitiveWindowsProbe([layout4Path, pnpmCmd]),
        observedPnpmGlobalRoot: "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules",
      }).update,
    ).toBeNull();
    const layout5Path =
      "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
    const qualifiedLayout5 = claudeUpdate.resolve({
      binaryPath: layout5Path,
      platform: "win32",
      env: {
        LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
        PATH: "C:\\Tools",
      },
      probeFile: caseInsensitiveWindowsProbe([layout5Path, pnpmCmd]),
      resolveRealPath: caseInsensitiveWindowsRealPath([layout5Path, pnpmCmd]),
      observedPnpmGlobalRoot: "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules",
    });
    expect(qualifiedLayout5.update?.executable).toBe("pnpm");
    expect(
      getProviderMaintenanceExecutionBinding(qualifiedLayout5.update!)?.expectedPnpmGlobalRoot,
    ).toBe("C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules");

    // Conflicting pnpm global-dir / global-bin-dir overrides must fail closed
    // rather than coexisting with a pinned PNPM_HOME.
    for (const overrideEnv of [
      { npm_config_global_dir: "D:\\Other\\global" },
      { npm_config_global_bin_dir: "D:\\Other\\bin" },
      { pnpm_config_global_dir: "D:\\Other\\global" },
      { pnpm_config_global_bin_dir: "D:\\Other\\bin" },
      { npm_config_global_dir: "D:\\Other\\global", npm_config_global_bin_dir: "D:\\Other\\bin" },
    ]) {
      expect(
        packageToolUpdate.resolve({
          binaryPath: pnpmShim,
          platform: "win32",
          env: {
            PATH: "C:\\Tools",
            LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
            ...overrideEnv,
          },
          probeFile: pnpmProbe,
          readShimFile: validPnpmShimReader,
          resolveRealPath: pnpmRealPath,
        }).update,
      ).toBeNull();
    }

    // Refused .ps1 spelling or missing explicit .cmd wrapper must not become npm-global.
    expect(
      claudeUpdate.resolve({
        binaryPath: "C:\\Users\\Amy\\AppData\\Roaming\\npm\\claude.ps1",
        platform: "win32",
        env: {
          APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
          PATH: "C:\\Node",
        },
        probeFile: caseInsensitiveWindowsProbe([
          "C:\\Users\\Amy\\AppData\\Roaming\\npm\\claude.ps1",
          npmCmd,
        ]),
      }).update,
    ).toBeNull();
    expect(
      claudeUpdate.resolve({
        binaryPath: "C:\\Users\\Amy\\AppData\\Roaming\\npm\\absent.cmd",
        platform: "win32",
        env: {
          APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
          PATH: "C:\\Node",
        },
        probeFile: caseInsensitiveWindowsProbe([npmCmd]),
      }).update,
    ).toBeNull();
  });

  it.effect(
    "verifies canonical forwarded targets through Effect FileSystem for Windows npm and pnpm shims",
    () =>
      Effect.gen(function* () {
        const claudeUpdate = makePackageManagedProviderMaintenanceResolver(
          CLAUDE_PROVIDER_MAINTENANCE,
        );
        const appDataShim = "C:\\Users\\Amy\\AppData\\Roaming\\npm\\claude.cmd";
        const appDataTarget =
          "C:\\Users\\Amy\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
        const npmCmd = "C:\\Node\\npm.cmd";
        const npmShimContent = makeNpmDirectCmdShim(
          "node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
        );

        // Linked npm package directory (`node_modules/@anthropic-ai/claude-code` -> D:\OtherInstall)
        // must fail closed in resolveProviderMaintenanceCapabilitiesEffect.
        const linkedNpm = yield* resolveProviderMaintenanceCapabilitiesEffect(claudeUpdate, {
          binaryPath: appDataShim,
          platform: "win32",
          env: {
            APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
            PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
          },
          probeFile: caseInsensitiveWindowsProbe([appDataShim, appDataTarget, npmCmd]),
          readShimFile: caseInsensitiveWindowsShimReader({ [appDataShim]: npmShimContent }),
        }).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.makeNoop({
              realPath: (target) =>
                target.toLowerCase() === appDataShim.toLowerCase()
                  ? Effect.succeed(appDataShim)
                  : target.toLowerCase() === appDataTarget.toLowerCase()
                    ? Effect.succeed("D:\\OtherInstall\\bin\\claude.exe")
                    : Effect.die(new Error("unexpected realPath")),
            }),
          ),
        );
        expect(linkedNpm.update).toBeNull();

        // Matching canonical target inside APPDATA\npm qualifies as npm-global.
        const qualifiedNpm = yield* resolveProviderMaintenanceCapabilitiesEffect(claudeUpdate, {
          binaryPath: appDataShim,
          platform: "win32",
          env: {
            APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
            PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
          },
          probeFile: caseInsensitiveWindowsProbe([appDataShim, appDataTarget, npmCmd]),
          readShimFile: caseInsensitiveWindowsShimReader({ [appDataShim]: npmShimContent }),
        }).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.makeNoop({
              realPath: (target) => Effect.succeed(target),
            }),
          ),
        );
        expect(qualifiedNpm.update?.executable).toBe("npm.cmd");

        // Real pnpm `@zkochan/cmd-shim` native Claude shim qualifies through Effect FileSystem
        // even when the package directory is a junction into pnpm's virtual store, and binds
        // its expected layout root for runner preflight.
        const pnpmShim = "C:\\Users\\Amy\\AppData\\Local\\pnpm\\claude.cmd";
        const pnpmTarget =
          "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
        const pnpmVirtualTarget =
          "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules\\.pnpm\\@anthropic-ai+claude-code@2.1.0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
        const pnpmCmd = "C:\\Tools\\pnpm.cmd";
        const qualifiedPnpm = yield* resolveProviderMaintenanceCapabilitiesEffect(claudeUpdate, {
          binaryPath: pnpmShim,
          platform: "win32",
          env: {
            LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
            PATH: "C:\\Tools",
          },
          probeFile: caseInsensitiveWindowsProbe([pnpmShim, pnpmTarget, pnpmCmd]),
          readShimFile: caseInsensitiveWindowsShimReader({
            [pnpmShim]: makePnpmNativeCmdShim(
              "global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            ),
          }),
        }).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.makeNoop({
              realPath: (target) =>
                target.toLowerCase() === pnpmTarget.toLowerCase()
                  ? Effect.succeed(pnpmVirtualTarget)
                  : Effect.succeed(target),
            }),
          ),
        );
        expect(qualifiedPnpm.update?.executable).toBe("pnpm");
        expect(
          getProviderMaintenanceExecutionBinding(qualifiedPnpm.update!)?.expectedPnpmGlobalRoot,
        ).toBe("C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules");

        // H-04A.2: secondary batch wrappers inside `node_modules/<pkg>/...` must
        // never qualify as terminal package entry points for npm or pnpm.
        const npmBackupCmdTarget =
          "C:\\Users\\Amy\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\backup.cmd";
        const npmBackupShimContent = makeNpmDirectCmdShim(
          "node_modules\\@anthropic-ai\\claude-code\\bin\\backup.cmd",
        );
        expect(
          claudeUpdate.resolve({
            binaryPath: appDataShim,
            realCommandPath: appDataShim,
            platform: "win32",
            env: {
              APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
              PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
            },
            probeFile: caseInsensitiveWindowsProbe([appDataShim, npmBackupCmdTarget, npmCmd]),
            readShimFile: caseInsensitiveWindowsShimReader({ [appDataShim]: npmBackupShimContent }),
            resolveRealPath: caseInsensitiveWindowsRealPath([
              appDataShim,
              npmBackupCmdTarget,
              npmCmd,
            ]),
          }).update,
        ).toBeNull();
        const effectNpmSecondaryBatch = yield* resolveProviderMaintenanceCapabilitiesEffect(
          claudeUpdate,
          {
            binaryPath: appDataShim,
            platform: "win32",
            env: {
              APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
              PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
            },
            probeFile: caseInsensitiveWindowsProbe([appDataShim, npmBackupCmdTarget, npmCmd]),
            readShimFile: caseInsensitiveWindowsShimReader({ [appDataShim]: npmBackupShimContent }),
          },
        ).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.makeNoop({
              realPath: (target) => Effect.succeed(target),
            }),
          ),
        );
        expect(effectNpmSecondaryBatch.update).toBeNull();

        const pnpmBackupCmdTarget =
          "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\backup.cmd";
        const pnpmBackupShimContent = makePnpmNativeCmdShim(
          "global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\backup.cmd",
        );
        expect(
          claudeUpdate.resolve({
            binaryPath: pnpmShim,
            realCommandPath: pnpmShim,
            platform: "win32",
            env: {
              LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
              PATH: "C:\\Tools",
            },
            probeFile: caseInsensitiveWindowsProbe([pnpmShim, pnpmBackupCmdTarget, pnpmCmd]),
            readShimFile: caseInsensitiveWindowsShimReader({ [pnpmShim]: pnpmBackupShimContent }),
            resolveRealPath: caseInsensitiveWindowsRealPath([
              pnpmShim,
              pnpmBackupCmdTarget,
              pnpmCmd,
            ]),
          }).update,
        ).toBeNull();

        // H-04A.3: Windows `.vite-plus\bin\claude.cmd` wrappers fail closed to manual-only
        // because directory membership alone does not prove Vite+ package ownership.
        const vitePlusShim = "C:\\Users\\Amy\\.vite-plus\\bin\\claude.cmd";
        const vpExe = "C:\\Tools\\vp.exe";
        expect(
          claudeUpdate.resolve({
            binaryPath: vitePlusShim,
            realCommandPath: vitePlusShim,
            platform: "win32",
            env: {
              VP_HOME: "C:\\Users\\Amy\\.vite-plus",
              PATH: "C:\\Tools",
            },
            probeFile: caseInsensitiveWindowsProbe([vitePlusShim, vpExe]),
            resolveRealPath: caseInsensitiveWindowsRealPath([vitePlusShim, vpExe]),
          }).update,
        ).toBeNull();

        // H-04B.1: explicitly relocated PNPM_HOME outside hardcoded default directories
        // qualifies both native Claude and Node Codex wrappers in sync and Effect paths.
        const codexUpdate = makePackageManagedProviderMaintenanceResolver({
          provider: driver("codex"),
          npmPackageName: "@openai/codex",
          binaryNames: ["codex"],
          packageEntryPoints: ["bin/codex.js", "bin/codex.mjs", "bin/codex.cjs", "bin/codex.exe"],
          homebrewFormula: "codex",
          nativeUpdate: null,
        });
        const relocatedHome = "D:\\Tools\\pnpm";
        const relocatedClaudeShim = `${relocatedHome}\\claude.cmd`;
        const relocatedClaudeTarget = `${relocatedHome}\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
        const relocatedCodexShim = `${relocatedHome}\\codex.cmd`;
        const relocatedCodexTarget = `${relocatedHome}\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js`;
        const relocatedEnv = {
          PNPM_HOME: relocatedHome,
          PATH: `${relocatedHome};C:\\Node;C:\\Tools`,
        };
        const relocatedFiles = [
          relocatedClaudeShim,
          relocatedClaudeTarget,
          relocatedCodexShim,
          relocatedCodexTarget,
          pnpmCmd,
        ];
        const relocatedProbe = caseInsensitiveWindowsProbe(relocatedFiles);
        const relocatedRealPath = caseInsensitiveWindowsRealPath(relocatedFiles);
        const relocatedShimReader = caseInsensitiveWindowsShimReader({
          [relocatedClaudeShim]: makePnpmNativeCmdShim(
            "global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
          ),
          [relocatedCodexShim]: makePnpmNodeCmdShim(
            "global\\5\\node_modules\\@openai\\codex\\bin\\codex.js",
            {
              nodePath: `${relocatedHome}\\global\\5\\node_modules\\.pnpm\\node_modules`,
            },
          ),
        });

        for (const [resolver, binaryPath] of [
          [claudeUpdate, relocatedClaudeShim],
          [codexUpdate, relocatedCodexShim],
        ] as const) {
          const syncResult = resolver.resolve({
            binaryPath,
            platform: "win32",
            env: relocatedEnv,
            probeFile: relocatedProbe,
            readShimFile: relocatedShimReader,
            resolveRealPath: relocatedRealPath,
            observedPnpmGlobalRoot: `${relocatedHome}\\global\\5\\node_modules`,
          });
          expect(syncResult.update?.executable).toBe("pnpm");
          expect(getProviderMaintenanceExecutionBinding(syncResult.update!)?.env).toMatchObject({
            PNPM_HOME: relocatedHome,
            npm_config_global_bin_dir: relocatedHome,
            npm_config_global_dir: `${relocatedHome}\\global`,
          });
          expect(
            getProviderMaintenanceExecutionBinding(syncResult.update!)?.expectedPnpmGlobalRoot,
          ).toBe(`${relocatedHome}\\global\\5\\node_modules`);

          const effectResult = yield* resolveProviderMaintenanceCapabilitiesEffect(resolver, {
            binaryPath,
            platform: "win32",
            env: relocatedEnv,
            probeFile: relocatedProbe,
            readShimFile: relocatedShimReader,
            observedPnpmGlobalRoot: `${relocatedHome}\\global\\5\\node_modules`,
          }).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.makeNoop({
                realPath: (target) => Effect.succeed(target),
              }),
            ),
          );
          expect(effectResult.update?.executable).toBe("pnpm");
          expect(
            getProviderMaintenanceExecutionBinding(effectResult.update!)?.expectedPnpmGlobalRoot,
          ).toBe(`${relocatedHome}\\global\\5\\node_modules`);
        }

        // H-04C: a native-looking alias (`.local\bin\claude.exe`) whose canonical
        // realPath is an npm package executable must select `npm-global`, never
        // `claude-native`; an alias to an unrelated binary or an unqualified file
        // under `.local\share\claude\` must fail closed to manual-only.
        const nativeAliasPath = "C:\\Users\\Amy\\.local\\bin\\claude.exe";
        const npmCanonicalClaude =
          "C:\\Users\\Amy\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
        const aliasEnv = {
          APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
          PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
        };
        const aliasProbe = caseInsensitiveWindowsProbe([
          nativeAliasPath,
          npmCanonicalClaude,
          npmCmd,
        ]);
        const directNpmCaps = claudeUpdate.resolve({
          binaryPath: npmCanonicalClaude,
          realCommandPath: npmCanonicalClaude,
          platform: "win32",
          env: aliasEnv,
          probeFile: aliasProbe,
        });
        const aliasNpmSyncCaps = claudeUpdate.resolve({
          binaryPath: nativeAliasPath,
          realCommandPath: npmCanonicalClaude,
          platform: "win32",
          env: aliasEnv,
          probeFile: aliasProbe,
        });
        const aliasNpmEffectCaps = yield* resolveProviderMaintenanceCapabilitiesEffect(
          claudeUpdate,
          {
            binaryPath: nativeAliasPath,
            platform: "win32",
            env: aliasEnv,
            probeFile: aliasProbe,
          },
        ).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.makeNoop({
              realPath: (target) =>
                target.toLowerCase() === nativeAliasPath.toLowerCase()
                  ? Effect.succeed(npmCanonicalClaude)
                  : Effect.succeed(target),
            }),
          ),
        );
        expect(directNpmCaps.update?.lockKey).toBe("npm-global");
        expect(aliasNpmSyncCaps.update).toEqual(directNpmCaps.update);
        expect(aliasNpmEffectCaps.update).toEqual(directNpmCaps.update);
        expect(getProviderMaintenanceExecutionBinding(aliasNpmEffectCaps.update!)?.executable).toBe(
          npmCmd,
        );

        // Native-looking alias pointing to an unrelated executable fails closed.
        expect(
          claudeUpdate.resolve({
            binaryPath: nativeAliasPath,
            realCommandPath: "D:\\CustomTools\\claude.exe",
            platform: "win32",
            env: aliasEnv,
            probeFile: caseInsensitiveWindowsProbe([
              nativeAliasPath,
              "D:\\CustomTools\\claude.exe",
              npmCmd,
            ]),
          }).update,
        ).toBeNull();

        // Batch wrappers, arbitrary/non-semver executables, non-.exe files, and
        // absent targets under `.local\share\claude\` must fail closed rather than
        // acquiring `claude-native`.
        for (const bogusNativePath of [
          "C:\\Users\\Amy\\.local\\share\\claude\\backup.cmd",
          "C:\\Users\\Amy\\.local\\share\\claude\\bin\\claude.bat",
          "C:\\Users\\Amy\\.local\\share\\claude\\backup.exe",
          "C:\\Users\\Amy\\.local\\share\\claude\\node_modules\\@anthropic-ai\\claude-code\\bin\\old.bat",
          "C:\\Users\\Amy\\.local\\share\\claude\\versions\\7zip.exe",
          "C:\\Users\\Amy\\.local\\share\\claude\\versions\\2.1.314.old.exe",
          "C:\\Users\\Amy\\.local\\share\\claude\\versions\\2026-01-01-backup.exe",
          "C:\\Users\\Amy\\.local\\share\\claude\\versions\\2.1.314-backup.exe",
          "C:\\Users\\Amy\\.local\\share\\claude\\versions\\2.1.314.exe.bak",
          "C:\\Users\\Amy\\.local\\share\\claude\\versions\\2.1.314",
          "C:\\Users\\Amy\\.local\\share\\claude\\versions\\2.1.314.cmd",
          "C:\\Users\\Amy\\.local\\share\\claude\\versions\\backup.exe",
        ]) {
          expect(
            claudeUpdate.resolve({
              binaryPath: nativeAliasPath,
              realCommandPath: bogusNativePath,
              platform: "win32",
              env: { PATH: "C:\\Tools" },
              probeFile: caseInsensitiveWindowsProbe([nativeAliasPath, bogusNativePath]),
            }).update,
            `sync alias -> ${bogusNativePath}`,
          ).toBeNull();
          const effectBogus = yield* resolveProviderMaintenanceCapabilitiesEffect(claudeUpdate, {
            binaryPath: nativeAliasPath,
            platform: "win32",
            env: { PATH: "C:\\Tools" },
            probeFile: caseInsensitiveWindowsProbe([nativeAliasPath, bogusNativePath]),
          }).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.makeNoop({
                realPath: () => Effect.succeed(bogusNativePath),
              }),
            ),
          );
          expect(effectBogus.update, `effect alias -> ${bogusNativePath}`).toBeNull();
        }
        // Absent `.local\bin\claude.exe` (missing file / failed realPath) fails closed.
        expect(
          claudeUpdate.resolve({
            binaryPath: nativeAliasPath,
            platform: "win32",
            env: { PATH: "C:\\Tools" },
            probeFile: caseInsensitiveWindowsProbe([]),
            resolveRealPath: () => null,
          }).update,
        ).toBeNull();
        const absentNativeEffect = yield* resolveProviderMaintenanceCapabilitiesEffect(
          claudeUpdate,
          {
            binaryPath: nativeAliasPath,
            platform: "win32",
            env: { PATH: "C:\\Tools" },
            probeFile: caseInsensitiveWindowsProbe([]),
          },
        ).pipe(Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({})));
        expect(absentNativeEffect.update).toBeNull();

        // Official semver Claude native executables under `.local\share\claude\versions\` qualify.
        for (const validVersionedTarget of [
          "C:\\Users\\Amy\\.local\\share\\claude\\versions\\2.1.314.exe",
          "C:\\Users\\Amy\\.local\\share\\claude\\versions\\2.1.314\\claude.exe",
          "C:\\Users\\Amy\\.local\\share\\claude\\versions\\2.1.314-beta.1.exe",
        ]) {
          const validSync = claudeUpdate.resolve({
            binaryPath: nativeAliasPath,
            realCommandPath: validVersionedTarget,
            platform: "win32",
            env: { PATH: "C:\\Tools" },
            probeFile: caseInsensitiveWindowsProbe([nativeAliasPath, validVersionedTarget]),
          });
          expect(validSync.update?.lockKey, validVersionedTarget).toBe("claude-native");
          expect(getProviderMaintenanceExecutionBinding(validSync.update!)?.executable).toBe(
            validVersionedTarget,
          );
        }

        // H-04B.1a: independently configured pnpm global bin and package directories
        // qualify across shared-base, sibling, cross-drive, explicit-bin/default-global,
        // default-bin/explicit-global, and parent-PNPM_HOME override cases.
        const independentPnpmCases: ReadonlyArray<{
          readonly label: string;
          readonly shimPath: string;
          readonly shimTargetArg: string;
          readonly targetPath: string;
          readonly expectedBinDir: string;
          readonly expectedGlobalDir: string;
          readonly expectedRoot: string;
          readonly env: NodeJS.ProcessEnv;
        }> = [
          {
            label: "explicit bin + shared-base global with LOCALAPPDATA",
            shimPath: relocatedClaudeShim,
            shimTargetArg: "global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            targetPath: relocatedClaudeTarget,
            expectedBinDir: relocatedHome,
            expectedGlobalDir: `${relocatedHome}\\global`,
            expectedRoot: `${relocatedHome}\\global\\5\\node_modules`,
            env: {
              LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
              npm_config_global_bin_dir: relocatedHome,
              npm_config_global_dir: `${relocatedHome}\\global`,
              PATH: `${relocatedHome};C:\\Node;C:\\Tools`,
            },
          },
          {
            label: "explicit bin + independent sibling global dir",
            shimPath: "D:\\Tools\\pnpm\\claude.cmd",
            shimTargetArg:
              "..\\..\\Packages\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            targetPath:
              "D:\\Packages\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            expectedBinDir: "D:\\Tools\\pnpm",
            expectedGlobalDir: "D:\\Packages",
            expectedRoot: "D:\\Packages\\5\\node_modules",
            env: {
              LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
              npm_config_global_bin_dir: "D:\\Tools\\pnpm",
              npm_config_global_dir: "D:\\Packages",
              PATH: "D:\\Tools\\pnpm;C:\\Node;C:\\Tools",
            },
          },
          {
            label: "explicit bin + cross-drive global dir",
            shimPath: "D:\\Tools\\pnpm\\claude.cmd",
            shimTargetArg:
              "E:\\Packages\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            targetPath:
              "E:\\Packages\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            expectedBinDir: "D:\\Tools\\pnpm",
            expectedGlobalDir: "E:\\Packages",
            expectedRoot: "E:\\Packages\\5\\node_modules",
            env: {
              LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
              npm_config_global_bin_dir: "D:\\Tools\\pnpm",
              npm_config_global_dir: "E:\\Packages",
              PATH: "D:\\Tools\\pnpm;C:\\Node;C:\\Tools",
            },
          },
          {
            label: "explicit bin + default LOCALAPPDATA global dir",
            shimPath: "D:\\Tools\\pnpm\\claude.cmd",
            shimTargetArg:
              "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            targetPath:
              "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            expectedBinDir: "D:\\Tools\\pnpm",
            expectedGlobalDir: "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global",
            expectedRoot: "C:\\Users\\Amy\\AppData\\Local\\pnpm\\global\\5\\node_modules",
            env: {
              LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
              npm_config_global_bin_dir: "D:\\Tools\\pnpm",
              PATH: "D:\\Tools\\pnpm;C:\\Node;C:\\Tools",
            },
          },
          {
            label: "default LOCALAPPDATA bin + explicit global dir",
            shimPath: "C:\\Users\\Amy\\AppData\\Local\\pnpm\\claude.cmd",
            shimTargetArg:
              "D:\\Packages\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            targetPath:
              "D:\\Packages\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            expectedBinDir: "C:\\Users\\Amy\\AppData\\Local\\pnpm",
            expectedGlobalDir: "D:\\Packages",
            expectedRoot: "D:\\Packages\\5\\node_modules",
            env: {
              LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
              npm_config_global_dir: "D:\\Packages",
              PATH: "C:\\Users\\Amy\\AppData\\Local\\pnpm;C:\\Node;C:\\Tools",
            },
          },
          {
            label: "explicit bin + explicit global overriding parent PNPM_HOME",
            shimPath: "D:\\Tools\\pnpm\\claude.cmd",
            shimTargetArg: "global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            targetPath:
              "D:\\Tools\\pnpm\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            expectedBinDir: "D:\\Tools\\pnpm",
            expectedGlobalDir: "D:\\Tools\\pnpm\\global",
            expectedRoot: "D:\\Tools\\pnpm\\global\\5\\node_modules",
            env: {
              PNPM_HOME: "D:\\Tools",
              npm_config_global_bin_dir: "D:\\Tools\\pnpm",
              npm_config_global_dir: "D:\\Tools\\pnpm\\global",
              PATH: "D:\\Tools\\pnpm;C:\\Node;C:\\Tools",
            },
          },
          {
            label: "explicit bin + drive-root global dir",
            shimPath: "D:\\bin\\claude.cmd",
            shimTargetArg: "E:\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            targetPath: "E:\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            expectedBinDir: "D:\\bin",
            expectedGlobalDir: "E:\\",
            expectedRoot: "E:\\5\\node_modules",
            env: {
              LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
              npm_config_global_bin_dir: "D:\\bin",
              npm_config_global_dir: "E:\\",
              PATH: "D:\\bin;C:\\Node;C:\\Tools",
            },
          },
          {
            label: "drive-root bin dir + explicit global dir",
            shimPath: "D:\\claude.cmd",
            shimTargetArg:
              "E:\\Store\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            targetPath: "E:\\Store\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            expectedBinDir: "D:\\",
            expectedGlobalDir: "E:\\Store",
            expectedRoot: "E:\\Store\\5\\node_modules",
            env: {
              LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
              npm_config_global_bin_dir: "D:\\",
              npm_config_global_dir: "E:\\Store",
              PATH: "D:\\;C:\\Node;C:\\Tools",
            },
          },
          {
            label: "explicit bin + UNC global dir",
            shimPath: "D:\\bin\\claude.cmd",
            shimTargetArg:
              "\\\\files\\pkgs\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            targetPath:
              "\\\\files\\pkgs\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            expectedBinDir: "D:\\bin",
            expectedGlobalDir: "\\\\files\\pkgs\\global",
            expectedRoot: "\\\\files\\pkgs\\global\\5\\node_modules",
            env: {
              LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
              npm_config_global_bin_dir: "D:\\bin",
              npm_config_global_dir: "\\\\files\\pkgs\\global",
              PATH: "D:\\bin;C:\\Node;C:\\Tools",
            },
          },
        ];

        for (const testCase of independentPnpmCases) {
          const caseFiles = [testCase.shimPath, testCase.targetPath, "C:\\Tools\\pnpm.cmd"];
          const caseProbe = caseInsensitiveWindowsProbe(caseFiles);
          const caseRealPath = caseInsensitiveWindowsRealPath(caseFiles);
          const shimContent = /^(?:[A-Za-z]:\\|\\\\)/u.test(testCase.shimTargetArg)
            ? `@SETLOCAL\r\n@"${testCase.shimTargetArg}" %*\r\n`
            : makePnpmNativeCmdShim(testCase.shimTargetArg);
          const caseShimReader = caseInsensitiveWindowsShimReader({
            [testCase.shimPath]: shimContent,
          });
          const syncCaps = claudeUpdate.resolve({
            binaryPath: testCase.shimPath,
            platform: "win32",
            env: testCase.env,
            probeFile: caseProbe,
            readShimFile: caseShimReader,
            resolveRealPath: caseRealPath,
            observedPnpmGlobalRoot: testCase.expectedRoot,
          });
          expect(syncCaps.update?.lockKey, `sync: ${testCase.label}`).toBe("pnpm-global");
          expect(getProviderMaintenanceExecutionBinding(syncCaps.update!)?.env).toMatchObject({
            PNPM_HOME: testCase.expectedBinDir,
            npm_config_global_bin_dir: testCase.expectedBinDir,
            npm_config_global_dir: testCase.expectedGlobalDir,
          });
          expect(
            getProviderMaintenanceExecutionBinding(syncCaps.update!)?.expectedPnpmGlobalRoot,
          ).toBe(testCase.expectedRoot);

          const effectCaps = yield* resolveProviderMaintenanceCapabilitiesEffect(claudeUpdate, {
            binaryPath: testCase.shimPath,
            platform: "win32",
            env: testCase.env,
            probeFile: caseProbe,
            readShimFile: caseShimReader,
            observedPnpmGlobalRoot: testCase.expectedRoot,
          }).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) }),
            ),
          );
          expect(effectCaps.update?.lockKey, `effect: ${testCase.label}`).toBe("pnpm-global");
          expect(
            getProviderMaintenanceExecutionBinding(effectCaps.update!)?.expectedPnpmGlobalRoot,
          ).toBe(testCase.expectedRoot);
        }

        // H-04B.1b: a parent `PNPM_HOME=D:\Tools` must not suppress valid npm
        // installations under `D:\Tools\npm`, `D:\Tools\global\npm`, or a native
        // `.exe` alias directly inside `D:\Tools` pointing to an npm executable.
        for (const nestedPrefix of ["D:\\Tools\\npm", "D:\\Tools\\global\\npm"]) {
          const nestedNpmShim = `${nestedPrefix}\\claude.cmd`;
          const nestedNpmTarget = `${nestedPrefix}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
          const nestedNpmEnv = {
            PNPM_HOME: "D:\\Tools",
            npm_config_prefix: nestedPrefix,
            PATH: `C:\\Node;${nestedPrefix}`,
          };
          const nestedNpmProbe = caseInsensitiveWindowsProbe([
            nestedNpmShim,
            nestedNpmTarget,
            npmCmd,
          ]);
          const nestedNpmShimReader = caseInsensitiveWindowsShimReader({
            [nestedNpmShim]: makeNpmDirectCmdShim(
              "node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            ),
          });
          expect(
            claudeUpdate.resolve({
              binaryPath: nestedNpmShim,
              platform: "win32",
              env: nestedNpmEnv,
              probeFile: nestedNpmProbe,
              readShimFile: nestedNpmShimReader,
              resolveRealPath: caseInsensitiveWindowsRealPath([
                nestedNpmShim,
                nestedNpmTarget,
                npmCmd,
              ]),
            }).update?.lockKey,
            `sync npm under ${nestedPrefix}`,
          ).toBe("npm-global");
          const nestedNpmEffect = yield* resolveProviderMaintenanceCapabilitiesEffect(
            claudeUpdate,
            {
              binaryPath: nestedNpmShim,
              platform: "win32",
              env: nestedNpmEnv,
              probeFile: nestedNpmProbe,
              readShimFile: nestedNpmShimReader,
            },
          ).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) }),
            ),
          );
          expect(nestedNpmEffect.update?.lockKey, `effect npm under ${nestedPrefix}`).toBe(
            "npm-global",
          );
        }

        // A native `.exe` alias directly inside `PNPM_HOME` pointing to a qualified
        // npm Claude executable must still select `npm-global` (not fail as pnpm).
        const pnpmHomeExeAlias = "D:\\Tools\\claude.exe";
        const pnpmHomeAliasEnv = {
          PNPM_HOME: "D:\\Tools",
          APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
          PATH: "C:\\Node;D:\\Tools",
        };
        const pnpmHomeAliasProbe = caseInsensitiveWindowsProbe([
          pnpmHomeExeAlias,
          npmCanonicalClaude,
          npmCmd,
        ]);
        expect(
          claudeUpdate.resolve({
            binaryPath: pnpmHomeExeAlias,
            realCommandPath: npmCanonicalClaude,
            platform: "win32",
            env: pnpmHomeAliasEnv,
            probeFile: pnpmHomeAliasProbe,
          }).update?.lockKey,
        ).toBe("npm-global");
        const pnpmHomeAliasEffect = yield* resolveProviderMaintenanceCapabilitiesEffect(
          claudeUpdate,
          {
            binaryPath: pnpmHomeExeAlias,
            platform: "win32",
            env: pnpmHomeAliasEnv,
            probeFile: pnpmHomeAliasProbe,
          },
        ).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.makeNoop({
              realPath: (target) =>
                target.toLowerCase() === pnpmHomeExeAlias.toLowerCase()
                  ? Effect.succeed(npmCanonicalClaude)
                  : Effect.succeed(target),
            }),
          ),
        );
        expect(pnpmHomeAliasEffect.update?.lockKey).toBe("npm-global");

        // Shared bin directory (`npm_config_global_bin_dir === %APPDATA%\npm`),
        // verified npm install inside conventional `AppData\Local\pnpm` while active
        // pnpm is elsewhere, and drive-root `npm_config_prefix=D:\` all qualify by
        // actual verified npm shim/target evidence without false pnpm suppression.
        const sharedBinCases: ReadonlyArray<{
          readonly label: string;
          readonly shimPath: string;
          readonly targetPath: string;
          readonly env: NodeJS.ProcessEnv;
        }> = [
          {
            label: "shared APPDATA\\npm and npm_config_global_bin_dir",
            shimPath: "C:\\Users\\Amy\\AppData\\Roaming\\npm\\claude.cmd",
            targetPath:
              "C:\\Users\\Amy\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            env: {
              APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
              npm_config_global_bin_dir: "C:\\Users\\Amy\\AppData\\Roaming\\npm",
              PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
            },
          },
          {
            label: "npm prefix in conventional AppData\\Local\\pnpm while pnpm is elsewhere",
            shimPath: "C:\\Users\\Amy\\AppData\\Local\\pnpm\\claude.cmd",
            targetPath:
              "C:\\Users\\Amy\\AppData\\Local\\pnpm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            env: {
              npm_config_prefix: "C:\\Users\\Amy\\AppData\\Local\\pnpm",
              npm_config_global_bin_dir: "D:\\PnpmBin",
              npm_config_global_dir: "D:\\PnpmStore",
              PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Local\\pnpm",
            },
          },
          {
            label: "drive-root npm_config_prefix=D:\\",
            shimPath: "D:\\claude.cmd",
            targetPath: "D:\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            env: {
              npm_config_prefix: "D:\\",
              PATH: "C:\\Node;D:\\",
            },
          },
        ];
        for (const sharedCase of sharedBinCases) {
          const sharedFiles = [sharedCase.shimPath, sharedCase.targetPath, npmCmd];
          const sharedProbe = caseInsensitiveWindowsProbe(sharedFiles);
          const sharedShimReader = caseInsensitiveWindowsShimReader({
            [sharedCase.shimPath]: makeNpmDirectCmdShim(
              "node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            ),
          });
          expect(
            claudeUpdate.resolve({
              binaryPath: sharedCase.shimPath,
              platform: "win32",
              env: sharedCase.env,
              probeFile: sharedProbe,
              readShimFile: sharedShimReader,
              resolveRealPath: caseInsensitiveWindowsRealPath(sharedFiles),
            }).update?.lockKey,
            `sync: ${sharedCase.label}`,
          ).toBe("npm-global");
          const sharedEffect = yield* resolveProviderMaintenanceCapabilitiesEffect(claudeUpdate, {
            binaryPath: sharedCase.shimPath,
            platform: "win32",
            env: sharedCase.env,
            probeFile: sharedProbe,
            readShimFile: sharedShimReader,
          }).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) }),
            ),
          );
          expect(sharedEffect.update?.lockKey, `effect: ${sharedCase.label}`).toBe("npm-global");
        }

        // H-04B.1b monotonicity: a recognized direct pnpm layout executable with an
        // overlapping `npm_config_prefix=D:\pnpm\global\5` MUST remain manual-only
        // whether `observedPnpmGlobalRoot` is matching, mismatching, or absent —
        // missing or contradictory pnpm root evidence must never authorize `npm-global`.
        const overlapPnpmShim = "D:\\pnpm\\claude.cmd";
        const overlapPnpmDirectExe =
          "D:\\pnpm\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
        const overlapFiles = [overlapPnpmShim, overlapPnpmDirectExe, npmCmd, "C:\\Tools\\pnpm.cmd"];
        const overlapProbe = caseInsensitiveWindowsProbe(overlapFiles);
        const overlapRealPath = caseInsensitiveWindowsRealPath(overlapFiles);
        const overlapShimReader = caseInsensitiveWindowsShimReader({
          [overlapPnpmShim]: makePnpmNativeCmdShim(
            "global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
          ),
        });
        const overlapEnv = {
          PNPM_HOME: "D:\\pnpm",
          npm_config_prefix: "D:\\pnpm\\global\\5",
          PATH: "C:\\Node;C:\\Tools;D:\\pnpm",
        };
        for (const observedRoot of [
          undefined,
          "D:\\pnpm\\global\\4\\node_modules",
          "D:\\pnpm\\global\\5\\node_modules",
        ]) {
          expect(
            claudeUpdate.resolve({
              binaryPath: overlapPnpmDirectExe,
              platform: "win32",
              env: overlapEnv,
              probeFile: overlapProbe,
              readShimFile: overlapShimReader,
              resolveRealPath: overlapRealPath,
              observedPnpmGlobalRoot: observedRoot,
            }).update,
            `sync overlap direct root=${String(observedRoot)}`,
          ).toBeNull();
          const overlapEffect = yield* resolveProviderMaintenanceCapabilitiesEffect(claudeUpdate, {
            binaryPath: overlapPnpmDirectExe,
            platform: "win32",
            env: overlapEnv,
            probeFile: overlapProbe,
            readShimFile: overlapShimReader,
            observedPnpmGlobalRoot: observedRoot,
          }).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) }),
            ),
          );
          expect(
            overlapEffect.update,
            `effect overlap direct root=${String(observedRoot)}`,
          ).toBeNull();
        }
        // Without overlapping `npm_config_prefix`, direct executable still qualifies
        // ONLY with matching root 5, and verified pnpm shim qualifies with absent/matching root
        // while refusing mismatched root 4.
        const nonOverlapEnv = {
          PNPM_HOME: "D:\\pnpm",
          PATH: "C:\\Node;C:\\Tools;D:\\pnpm",
        };
        expect(
          claudeUpdate.resolve({
            binaryPath: overlapPnpmDirectExe,
            platform: "win32",
            env: nonOverlapEnv,
            probeFile: overlapProbe,
            readShimFile: overlapShimReader,
            resolveRealPath: overlapRealPath,
            observedPnpmGlobalRoot: "D:\\pnpm\\global\\5\\node_modules",
          }).update?.lockKey,
        ).toBe("pnpm-global");
        expect(
          claudeUpdate.resolve({
            binaryPath: overlapPnpmShim,
            platform: "win32",
            env: overlapEnv,
            probeFile: overlapProbe,
            readShimFile: overlapShimReader,
            resolveRealPath: overlapRealPath,
            observedPnpmGlobalRoot: undefined,
          }).update?.lockKey,
        ).toBe("pnpm-global");
        expect(
          claudeUpdate.resolve({
            binaryPath: overlapPnpmShim,
            platform: "win32",
            env: overlapEnv,
            probeFile: overlapProbe,
            readShimFile: overlapShimReader,
            resolveRealPath: overlapRealPath,
            observedPnpmGlobalRoot: "D:\\pnpm\\global\\4\\node_modules",
          }).update,
        ).toBeNull();

        // H-04B.1b contradiction monotonicity matrix: introducing contradictory
        // pnpm bin/global settings must NEVER turn a blocked installation into an
        // executable npm-global or pnpm-global action, across direct executables
        // and shims, custom and conventional global dirs, bin-only and global-only
        // conflicts, and absent/mismatched/matching observed roots, while an
        // unrelated verified npm installation still qualifies cleanly.
        const contradictionConfigs: ReadonlyArray<{
          readonly label: string;
          readonly shimPath: string;
          readonly directExePath: string;
          readonly shimContent: string;
          readonly baseEnv: NodeJS.ProcessEnv;
          readonly roots: ReadonlyArray<string | undefined>;
          readonly conflictOverrides: ReadonlyArray<{
            readonly name: string;
            readonly env: NodeJS.ProcessEnv;
          }>;
        }> = [
          {
            label: "custom cross-drive global dir (E:\\SharedPackages)",
            shimPath: "D:\\pnpm\\claude.cmd",
            directExePath:
              "E:\\SharedPackages\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            shimContent:
              '@SETLOCAL\r\n@"E:\\SharedPackages\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
            baseEnv: {
              PATH: "C:\\Node;C:\\Tools;D:\\pnpm",
              PNPM_HOME: "D:\\pnpm",
              npm_config_global_bin_dir: "D:\\pnpm",
              npm_config_global_dir: "E:\\SharedPackages",
              npm_config_prefix: "E:\\SharedPackages\\5",
            },
            roots: [
              undefined,
              "E:\\SharedPackages\\4\\node_modules",
              "E:\\SharedPackages\\5\\node_modules",
            ],
            conflictOverrides: [
              { name: "bin-only conflict", env: { pnpm_config_global_bin_dir: "D:\\OtherBin" } },
              {
                name: "global-only conflict",
                env: { pnpm_config_global_dir: "E:\\OtherPackages" },
              },
              {
                name: "case-conflicting global dir",
                env: { NPM_CONFIG_GLOBAL_DIR: "E:\\OtherPackages" },
              },
            ],
          },
          {
            label: "conventional PNPM_HOME global dir (D:\\CustomHome\\global)",
            shimPath: "D:\\CustomHome\\claude.cmd",
            directExePath:
              "D:\\CustomHome\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            shimContent: makePnpmNativeCmdShim(
              "global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
            ),
            baseEnv: {
              PATH: "C:\\Node;C:\\Tools;D:\\CustomHome",
              PNPM_HOME: "D:\\CustomHome",
              npm_config_global_bin_dir: "D:\\CustomHome",
              npm_config_prefix: "D:\\CustomHome\\global\\5",
            },
            roots: [
              undefined,
              "D:\\CustomHome\\global\\4\\node_modules",
              "D:\\CustomHome\\global\\5\\node_modules",
              "E:\\OtherStore\\5\\node_modules",
            ],
            conflictOverrides: [
              { name: "bin-only conflict", env: { pnpm_config_global_bin_dir: "D:\\OtherBin" } },
              {
                name: "single explicit global override without bin conflict",
                env: { npm_config_global_dir: "E:\\OtherStore" },
              },
              {
                name: "bin conflict + explicit npm_config_global_dir override",
                env: {
                  pnpm_config_global_bin_dir: "D:\\OtherBin",
                  npm_config_global_dir: "E:\\OtherStore",
                },
              },
              {
                name: "bin conflict + explicit pnpm_config_global_dir override + APPDATA/LOCALAPPDATA",
                env: {
                  pnpm_config_global_bin_dir: "D:\\OtherBin",
                  pnpm_config_global_dir: "E:\\OtherStore",
                  APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
                  LOCALAPPDATA: "C:\\Users\\Amy\\AppData\\Local",
                },
              },
              {
                name: "global-only conflict",
                env: {
                  npm_config_global_dir: "D:\\CustomHome\\global",
                  pnpm_config_global_dir: "E:\\OtherPackages",
                },
              },
              { name: "PNPM_HOME casing conflict", env: { pnpm_home: "D:\\OtherHome" } },
            ],
          },
        ];

        for (const cfg of contradictionConfigs) {
          const cfgFiles = [cfg.shimPath, cfg.directExePath, npmCmd, "C:\\Tools\\pnpm.cmd"];
          const cfgProbe = caseInsensitiveWindowsProbe(cfgFiles);
          const cfgRealPath = caseInsensitiveWindowsRealPath(cfgFiles);
          const cfgShimReader = caseInsensitiveWindowsShimReader({
            [cfg.shimPath]: cfg.shimContent,
          });

          // Baseline (no conflict): shim qualifies with absent/matching root; direct exe stays manual-only.
          expect(
            claudeUpdate.resolve({
              binaryPath: cfg.shimPath,
              platform: "win32",
              env: cfg.baseEnv,
              probeFile: cfgProbe,
              readShimFile: cfgShimReader,
              resolveRealPath: cfgRealPath,
            }).update?.lockKey,
            `baseline shim: ${cfg.label}`,
          ).toBe("pnpm-global");
          for (const observedRoot of cfg.roots) {
            expect(
              claudeUpdate.resolve({
                binaryPath: cfg.directExePath,
                platform: "win32",
                env: cfg.baseEnv,
                probeFile: cfgProbe,
                readShimFile: cfgShimReader,
                resolveRealPath: cfgRealPath,
                observedPnpmGlobalRoot: observedRoot,
              }).update,
              `baseline direct sync root=${String(observedRoot)}: ${cfg.label}`,
            ).toBeNull();
          }

          // Conflicting configs: BOTH shim and direct exe MUST fail closed across all roots
          // in BOTH sync and Effect resolvers.
          for (const conflict of cfg.conflictOverrides) {
            const conflictEnv = { ...cfg.baseEnv, ...conflict.env };
            for (const targetBinary of [cfg.shimPath, cfg.directExePath]) {
              for (const observedRoot of cfg.roots) {
                const caseLabel = `${cfg.label} | ${conflict.name} | ${targetBinary === cfg.shimPath ? "shim" : "direct"} | root=${String(observedRoot)}`;
                expect(
                  claudeUpdate.resolve({
                    binaryPath: targetBinary,
                    platform: "win32",
                    env: conflictEnv,
                    probeFile: cfgProbe,
                    readShimFile: cfgShimReader,
                    resolveRealPath: cfgRealPath,
                    observedPnpmGlobalRoot: observedRoot,
                  }).update,
                  `sync: ${caseLabel}`,
                ).toBeNull();

                const effectResult = yield* resolveProviderMaintenanceCapabilitiesEffect(
                  claudeUpdate,
                  {
                    binaryPath: targetBinary,
                    platform: "win32",
                    env: conflictEnv,
                    probeFile: cfgProbe,
                    readShimFile: cfgShimReader,
                    observedPnpmGlobalRoot: observedRoot,
                  },
                ).pipe(
                  Effect.provideService(
                    FileSystem.FileSystem,
                    FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) }),
                  ),
                );
                expect(effectResult.update, `effect: ${caseLabel}`).toBeNull();
              }
            }
          }
        }

        // An unrelated verified npm installation must still qualify as `npm-global`
        // even when ambient pnpm configuration has contradictory bin/global settings.
        const unrelatedNpmShim = "C:\\Users\\Amy\\AppData\\Roaming\\npm\\claude.cmd";
        const unrelatedNpmTarget =
          "C:\\Users\\Amy\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
        const unrelatedNpmFiles = [unrelatedNpmShim, unrelatedNpmTarget, npmCmd];
        const unrelatedNpmEnv = {
          APPDATA: "C:\\Users\\Amy\\AppData\\Roaming",
          PATH: "C:\\Node;C:\\Users\\Amy\\AppData\\Roaming\\npm",
          PNPM_HOME: "D:\\pnpm",
          npm_config_global_bin_dir: "D:\\pnpm",
          pnpm_config_global_bin_dir: "D:\\OtherBin",
          npm_config_global_dir: "E:\\SharedPackages",
          pnpm_config_global_dir: "E:\\OtherPackages",
        };
        const unrelatedNpmShimReader = caseInsensitiveWindowsShimReader({
          [unrelatedNpmShim]: makeNpmDirectCmdShim(
            "node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
          ),
        });
        expect(
          claudeUpdate.resolve({
            binaryPath: unrelatedNpmShim,
            platform: "win32",
            env: unrelatedNpmEnv,
            probeFile: caseInsensitiveWindowsProbe(unrelatedNpmFiles),
            readShimFile: unrelatedNpmShimReader,
            resolveRealPath: caseInsensitiveWindowsRealPath(unrelatedNpmFiles),
          }).update?.lockKey,
        ).toBe("npm-global");
      }),
  );
});
