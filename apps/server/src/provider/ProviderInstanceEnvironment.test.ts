import { ProviderDriverKind, ProviderInstanceId } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";
import {
  describeCodexSqliteHomeEnvironment,
  withCodexHomeLayoutEnvironment,
} from "./Drivers/CodexHomeLayout.ts";
import { resolveProviderProfileAdmission } from "./debugProviderProfile.ts";
import { CAFE_CODE_MANAGED_RUNTIME_ROOT_ENV } from "./managedProviderRuntime.ts";
import { mergeProviderInstanceEnvironment } from "./ProviderInstanceEnvironment.ts";
import { resolveWindowsExecutablePath, WindowsCommandError } from "./windowsCommand.ts";

describe("mergeProviderInstanceEnvironment", () => {
  it("replaces inherited Windows case variants so lowercase path overrides inherited Path", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      Path: "C:\\Inherited",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      APPDATA: "C:\\Users\\Inherited\\AppData\\Roaming",
    };

    for (const overrideName of ["PATH", "Path", "path"] as const) {
      const merged = mergeProviderInstanceEnvironment(
        [{ name: overrideName, value: "D:\\Instance", sensitive: false }],
        baseEnv,
        "win32",
      );
      expect(Object.keys(merged).filter((key) => key.toUpperCase() === "PATH")).toEqual([
        overrideName,
      ]);
      expect(merged[overrideName]).toBe("D:\\Instance");

      const selected = resolveWindowsExecutablePath("claude", {
        env: merged,
        probeFile: (candidate) =>
          candidate.toLowerCase() === "d:\\instance\\claude.exe" ||
          candidate.toLowerCase() === "c:\\inherited\\claude.exe",
      });
      expect(selected).toBe("D:\\Instance\\claude.EXE");
    }

    // Explicit empty override must clear the inherited Windows variant rather
    // than letting an earlier-sorted key win.
    const cleared = mergeProviderInstanceEnvironment(
      [{ name: "path", value: "", sensitive: false }],
      baseEnv,
      "win32",
    );
    expect(Object.keys(cleared).filter((key) => key.toUpperCase() === "PATH")).toEqual(["path"]);
    expect(cleared.path).toBe("");
  });

  it("preserves case-sensitive distinct keys on POSIX", () => {
    const merged = mergeProviderInstanceEnvironment(
      [{ name: "path", value: "/custom/bin", sensitive: false }],
      { Path: "/inherited/bin", PATH: "/usr/bin" },
      "darwin",
    );
    expect(merged).toEqual({
      Path: "/inherited/bin",
      PATH: "/usr/bin",
      path: "/custom/bin",
    });
  });

  it("applies case-insensitive Windows overrides across Production-private and Debug-private profile admission", () => {
    const baseEnvironment: NodeJS.ProcessEnv = {
      Path: "C:\\Inherited",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      LocalAppData: "C:\\Users\\Amy\\AppData\\Local",
      OPENAI_API_KEY: "sk-parent",
    };

    for (const scenario of [
      {
        label: "production-private",
        profile: { dataProfile: "production" as const, baseDir: "/tmp/cafe-prod" },
        nativeHomeMode: "private" as const,
      },
      {
        label: "debug-private",
        profile: { dataProfile: "debug" as const, baseDir: "/tmp/cafe-debug" },
        nativeHomeMode: undefined,
      },
    ]) {
      const admitted = resolveProviderProfileAdmission({
        profile: scenario.profile,
        instanceId: ProviderInstanceId.make("claude-work"),
        entry: {
          driver: ProviderDriverKind.make("claudeAgent"),
          ...(scenario.nativeHomeMode ? { nativeHomeMode: scenario.nativeHomeMode } : {}),
          environment: [{ name: "path", value: "D:\\Instance", sensitive: false }],
        },
        config: {},
        enabled: true,
        baseEnvironment,
        platform: "win32",
      });
      expect(admitted.kind, scenario.label).toBe("admitted");
      if (admitted.kind !== "admitted") continue;

      expect(
        Object.keys(admitted.processEnvironment).filter((key) => key.toUpperCase() === "PATH"),
        scenario.label,
      ).toEqual(["path"]);
      expect(admitted.processEnvironment.path).toBe("D:\\Instance");
      expect(admitted.processEnvironment.OPENAI_API_KEY).toBeUndefined();
      expect(Object.hasOwn(admitted.processEnvironment, "OPENAI_API_KEY")).toBe(true);
      expect(admitted.processEnvironment[CAFE_CODE_MANAGED_RUNTIME_ROOT_ENV]).toBe(
        "C:\\Users\\Amy\\AppData\\Local\\CafeCode\\managed",
      );
      expect(
        Object.keys(admitted.processEnvironment).filter(
          (key) => key.toUpperCase() === "LOCALAPPDATA",
        ),
      ).toEqual(["LOCALAPPDATA"]);

      const selectedClaude = resolveWindowsExecutablePath("claude", {
        env: admitted.processEnvironment,
        probeFile: (candidate) =>
          candidate.toLowerCase() === "d:\\instance\\claude.exe" ||
          candidate.toLowerCase() === "c:\\inherited\\claude.exe",
      });
      expect(selectedClaude, scenario.label).toBe("D:\\Instance\\claude.EXE");

      const selectedNpm = resolveWindowsExecutablePath("npm", {
        env: admitted.processEnvironment,
        probeFile: (candidate) =>
          candidate.toLowerCase() === "d:\\instance\\npm.cmd" ||
          candidate.toLowerCase() === "c:\\inherited\\npm.cmd",
      });
      expect(selectedNpm, scenario.label).toBe("D:\\Instance\\npm.CMD");

      const cleared = resolveProviderProfileAdmission({
        profile: scenario.profile,
        instanceId: ProviderInstanceId.make("claude-work"),
        entry: {
          driver: ProviderDriverKind.make("claudeAgent"),
          ...(scenario.nativeHomeMode ? { nativeHomeMode: scenario.nativeHomeMode } : {}),
          environment: [{ name: "path", value: "", sensitive: false }],
        },
        config: {},
        enabled: true,
        baseEnvironment,
        platform: "win32",
      });
      expect(cleared.kind, `${scenario.label}:cleared`).toBe("admitted");
      if (cleared.kind !== "admitted") continue;
      expect(
        Object.keys(cleared.processEnvironment).filter((key) => key.toUpperCase() === "PATH"),
        `${scenario.label}:cleared`,
      ).toEqual(["path"]);
      expect(cleared.processEnvironment.path).toBe("");
      expect(
        () =>
          resolveWindowsExecutablePath("claude", {
            env: cleared.processEnvironment,
            probeFile: (candidate) => candidate.toLowerCase() === "c:\\inherited\\claude.exe",
          }),
        `${scenario.label}:cleared`,
      ).toThrow(WindowsCommandError);
    }
  });

  it("preserves case-insensitive CODEX_SQLITE_HOME overrides in Windows authOverlay layout", () => {
    const layout = {
      mode: "authOverlay" as const,
      sharedHomePath: "C:\\Users\\Amy\\.codex",
      effectiveHomePath: "C:\\Users\\Amy\\.codex-shadow",
      continuationKey: "codex:shared",
    };
    for (const keyName of ["CODEX_SQLITE_HOME", "codex_sqlite_home", "Codex_Sqlite_Home"]) {
      const explicit = withCodexHomeLayoutEnvironment(
        layout,
        { [keyName]: "D:\\CustomSqlite" },
        "win32",
      );
      expect(explicit).toEqual({ [keyName]: "D:\\CustomSqlite" });
      expect(
        describeCodexSqliteHomeEnvironment(layout, { [keyName]: "D:\\CustomSqlite" }, "win32"),
      ).toBe("preserved");
    }

    const defaulted = withCodexHomeLayoutEnvironment(layout, { PATH: "C:\\Tools" }, "win32");
    expect(defaulted.CODEX_SQLITE_HOME).toBe("C:\\Users\\Amy\\.codex");
    expect(describeCodexSqliteHomeEnvironment(layout, { PATH: "C:\\Tools" }, "win32")).toBe(
      "shared-home-default",
    );
  });
});
