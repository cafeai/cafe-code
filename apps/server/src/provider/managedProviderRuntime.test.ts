// @effect-diagnostics nodeBuiltinImport:off
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 as win32Path } from "node:path";
import { describe, expect, it } from "vitest";
import { ProviderDriverKind } from "@cafecode/contracts";

import { mergePlatformEnvironment } from "effect-codex-app-server/command";
import {
  CAFE_CODE_BUNDLED_NODE_DIR_ENV,
  CAFE_CODE_BUNDLED_NPM_PATH_ENV,
  CAFE_CODE_MANAGED_RUNTIME_ROOT_ENV,
  resolveProviderRuntimeEnvironment,
} from "./managedProviderRuntime.ts";

const codexDriver = ProviderDriverKind.make("codex");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const codexMaintenance = {
  provider: codexDriver,
  npmPackageName: "@openai/codex",
  homebrewFormula: "codex",
  nativeUpdate: null,
} as const;
const claudeMaintenance = {
  provider: claudeDriver,
  npmPackageName: "@anthropic-ai/claude-code",
  homebrewFormula: "claude-code",
  nativeUpdate: null,
} as const;

describe("managedProviderRuntime", () => {
  it("resolves Windows bundled Codex to Cafe-managed provider and npm paths", () => {
    const runtime = resolveProviderRuntimeEnvironment({
      provider: codexDriver,
      runtimeSource: "bundled",
      systemBinaryPath: "codex",
      packageMaintenance: codexMaintenance,
      platform: "win32",
      baseEnv: {
        LOCALAPPDATA: "C:\\Users\\sshuser\\AppData\\Local",
        PATH: "C:\\Windows\\System32",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      },
    });

    expect(runtime.unavailableReason).toBeNull();
    expect(runtime.layout).toMatchObject({
      providerRoot: "C:\\Users\\sshuser\\AppData\\Local\\CafeCode\\managed\\providers\\codex",
      installRoot:
        "C:\\Users\\sshuser\\AppData\\Local\\CafeCode\\managed\\providers\\codex\\current",
      binaryDir:
        "C:\\Users\\sshuser\\AppData\\Local\\CafeCode\\managed\\providers\\codex\\current\\node_modules\\.bin",
      binaryPath:
        "C:\\Users\\sshuser\\AppData\\Local\\CafeCode\\managed\\providers\\codex\\current\\node_modules\\.bin\\codex.cmd",
      nodeDir: "C:\\Users\\sshuser\\AppData\\Local\\CafeCode\\managed\\node\\current",
      npmPath: "C:\\Users\\sshuser\\AppData\\Local\\CafeCode\\managed\\node\\current\\npm.cmd",
    });
    expect(runtime.binaryPath).toBe(runtime.layout!.binaryPath);
    expect(runtime.env.PATH?.split(";").slice(0, 3)).toEqual([
      runtime.layout!.binaryDir,
      runtime.layout!.nodeDir,
      "C:\\Windows\\System32",
    ]);
    expect(runtime.env.npm_config_prefix).toBe(runtime.layout!.npmPrefixDir);
    expect(runtime.env.npm_config_cache).toBe(runtime.layout!.npmCacheDir);
    expect(runtime.maintenanceCapabilities.update).toEqual({
      command: `${runtime.layout!.npmPath} install --prefix ${runtime.layout!.npmPrefixDir} --cache ${runtime.layout!.npmCacheDir} @openai/codex@latest`,
      executable: runtime.layout!.npmPath,
      args: [
        "install",
        "--prefix",
        runtime.layout!.npmPrefixDir,
        "--cache",
        runtime.layout!.npmCacheDir,
        "@openai/codex@latest",
      ],
      lockKey: "managed-npm:codex",
    });
  });

  it("honors explicit managed runtime path overrides on Windows", () => {
    const runtime = resolveProviderRuntimeEnvironment({
      provider: codexDriver,
      runtimeSource: "bundled",
      systemBinaryPath: "codex",
      packageMaintenance: codexMaintenance,
      platform: "win32",
      baseEnv: {
        [CAFE_CODE_MANAGED_RUNTIME_ROOT_ENV]: "D:\\CafeManaged",
        [CAFE_CODE_BUNDLED_NODE_DIR_ENV]: "D:\\CafeNode",
        [CAFE_CODE_BUNDLED_NPM_PATH_ENV]: "D:\\CafeNode\\npm.cmd",
        PATH: "C:\\Windows\\System32",
      },
    });

    expect(runtime.layout).toMatchObject({
      providerRoot: "D:\\CafeManaged\\providers\\codex",
      binaryPath: "D:\\CafeManaged\\providers\\codex\\current\\node_modules\\.bin\\codex.cmd",
      nodeDir: "D:\\CafeNode",
      npmPath: "D:\\CafeNode\\npm.cmd",
    });
  });

  it("resolves active-generation Windows bundled Claude directly to native claude.exe", () => {
    const managedRoot = mkdtempSync(join(tmpdir(), "cafecode-managed-runtime-"));
    const generation = "a".repeat(32);
    try {
      writeFileSync(
        join(managedRoot, "active-runtime.json"),
        JSON.stringify({ version: 1, generation }),
      );
      const claudeRuntime = resolveProviderRuntimeEnvironment({
        provider: claudeDriver,
        runtimeSource: "bundled",
        systemBinaryPath: "claude",
        packageMaintenance: claudeMaintenance,
        platform: "win32",
        baseEnv: {
          [CAFE_CODE_MANAGED_RUNTIME_ROOT_ENV]: managedRoot,
          PATH: "C:\\Windows\\System32",
        },
      });
      const codexRuntime = resolveProviderRuntimeEnvironment({
        provider: codexDriver,
        runtimeSource: "bundled",
        systemBinaryPath: "codex",
        packageMaintenance: codexMaintenance,
        platform: "win32",
        baseEnv: {
          [CAFE_CODE_MANAGED_RUNTIME_ROOT_ENV]: managedRoot,
          PATH: "C:\\Windows\\System32",
        },
      });

      expect(claudeRuntime.unavailableReason).toBeNull();
      expect(claudeRuntime.binaryPath).toBe(
        win32Path.join(
          managedRoot,
          "generations",
          generation,
          "providers",
          "claude",
          "node_modules",
          "@anthropic-ai",
          "claude-code",
          "bin",
          "claude.exe",
        ),
      );
      expect(claudeRuntime.layout?.binaryDir).toBe(
        win32Path.join(
          managedRoot,
          "generations",
          generation,
          "providers",
          "claude",
          "node_modules",
          ".bin",
        ),
      );
      expect(claudeRuntime.maintenanceCapabilities.update).toBeNull();
      expect(codexRuntime.binaryPath).toBe(
        win32Path.join(
          managedRoot,
          "generations",
          generation,
          "providers",
          "codex",
          "node_modules",
          ".bin",
          "codex.cmd",
        ),
      );
    } finally {
      rmSync(managedRoot, { recursive: true, force: true });
    }
  });

  it("does not fall back to a system command when bundled mode is selected off Windows", () => {
    const runtime = resolveProviderRuntimeEnvironment({
      provider: codexDriver,
      runtimeSource: "bundled",
      systemBinaryPath: "codex",
      packageMaintenance: codexMaintenance,
      platform: "linux",
      baseEnv: {
        PATH: "/usr/local/bin:/usr/bin",
      },
    });

    expect(runtime.layout).toBeNull();
    expect(runtime.binaryPath).toBe("/__cafecode_bundled_runtime_unavailable__/codex");
    expect(runtime.unavailableReason).toBe(
      "Cafe Code bundled provider runtimes are currently supported only on Windows.",
    );
    expect(runtime.maintenanceCapabilities.update).toBeNull();
  });

  it("emits a single effective Windows PATH across PATH/Path/path inputs and survives Codex env overlay", () => {
    for (const pathKey of ["PATH", "Path", "path"] as const) {
      const baseEnv: NodeJS.ProcessEnv = {
        LocalAppData: "C:\\Users\\Amy\\AppData\\Local",
        [pathKey]: "C:\\Inherited\\Tools",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        NPM_CONFIG_PREFIX: "C:\\OldNpmPrefix",
        OPENAI_API_KEY: undefined,
      };
      const runtime = resolveProviderRuntimeEnvironment({
        provider: codexDriver,
        runtimeSource: "bundled",
        systemBinaryPath: "codex",
        packageMaintenance: codexMaintenance,
        platform: "win32",
        baseEnv,
      });

      expect(runtime.unavailableReason).toBeNull();
      expect(Object.keys(runtime.env).filter((key) => key.toUpperCase() === "PATH")).toEqual([
        "PATH",
      ]);
      expect(Object.hasOwn(runtime.env, "Path")).toBe(false);
      expect(runtime.env.PATH).toBe(
        [runtime.layout!.binaryDir, runtime.layout!.nodeDir, "C:\\Inherited\\Tools"].join(";"),
      );
      expect(
        Object.keys(runtime.env).filter((key) => key.toUpperCase() === "NPM_CONFIG_PREFIX"),
      ).toEqual(["npm_config_prefix"]);
      expect(Object.hasOwn(runtime.env, "OPENAI_API_KEY")).toBe(true);
      expect(runtime.env.OPENAI_API_KEY).toBeUndefined();

      // Overlay onto a host environment with Path + OPENAI_API_KEY, matching
      // CodexClient.layerCommand's mergePlatformEnvironment(process.env, env).
      const overlaid = mergePlatformEnvironment(
        {
          Path: "C:\\Host\\System32",
          OPENAI_API_KEY: "sk-ambient",
        },
        runtime.env,
        "win32",
      );
      expect(Object.keys(overlaid).filter((key) => key.toUpperCase() === "PATH")).toEqual(["PATH"]);
      expect(overlaid.PATH).toBe(runtime.env.PATH);
      expect("OPENAI_API_KEY" in overlaid).toBe(false);
    }
  });

  it("fails closed without falling back to PATH when managed mode is selected before installation", () => {
    const emptyRoot = mkdtempSync(join(tmpdir(), "cafecode-managed-empty-"));
    try {
      const runtime = resolveProviderRuntimeEnvironment({
        provider: codexDriver,
        runtimeSource: "managed",
        systemBinaryPath: "codex",
        packageMaintenance: codexMaintenance,
        platform: "darwin",
        arch: "arm64",
        managedProvidersRoot: emptyRoot,
        baseEnv: { PATH: "/usr/local/bin:/usr/bin" },
      });

      expect(runtime.binaryPath).toBe("/__cafecode_managed_runtime_unavailable__/codex");
      expect(runtime.unavailableReason).toContain("not installed yet");
      expect(runtime.maintenanceCapabilities.update?.lockKey).toBe("managed-provider:codex");
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  });
});
