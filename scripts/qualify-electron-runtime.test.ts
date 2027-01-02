// Host-native path spelling must agree with the existing native file and tool boundary.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  electronQualificationEnvironment,
  isElectronQualificationEntryPoint,
  resolveElectronQualificationExecutable,
  validateElectronRebuildAbi,
  validateElectronRuntimeReport,
} from "./qualify-electron-runtime.ts";

// The default graph deliberately tests pure boundaries only. Actual installed
// Electron execution belongs to the explicitly selected standalone command in
// CI, not an ambient process/native-runtime assumption in a unit fixture.
const validReport = {
  electron: "45.8.3",
  node: "24.24.0",
  modules: "150",
  undici: "7.30.4",
  brotliBlockSwitch: -17,
  moduleHooks: true,
};
const isolatedRoot = join(tmpdir(), "cafe-electron-pure-environment-fixture");

describe("installed Electron qualification validation", () => {
  it("requires the packager to recognize the exact target before accepting a native build", () => {
    validateElectronRebuildAbi((version) =>
      version === validReport.electron ? validReport.modules : undefined,
    );
    for (const abi of ["148", "149", undefined, 150]) {
      expect(() => validateElectronRebuildAbi(() => abi)).toThrow(/packaging/u);
    }
    expect(() =>
      validateElectronRebuildAbi(() => {
        throw new Error("untrusted path");
      }),
    ).toThrow(/^Desktop packaging cannot resolve the reviewed Electron ABI\.$/u);
  });

  it("verifies actual Electron, bundled Node floor and native ABI rather than standalone Node", () => {
    expect(validateElectronRuntimeReport(JSON.stringify(validReport))).toEqual(validReport);
    expect(
      validateElectronRuntimeReport(JSON.stringify({ ...validReport, node: "24.24.1" })).node,
    ).toBe("24.24.1");
    expect(() =>
      validateElectronRuntimeReport(JSON.stringify({ ...validReport, electron: "43.10.1" })),
    ).toThrow(/Installed Electron/u);
    expect(() =>
      validateElectronRuntimeReport(JSON.stringify({ ...validReport, modules: "148" })),
    ).toThrow(/unqualified native addon ABI/u);
    expect(() =>
      validateElectronRuntimeReport(JSON.stringify({ ...validReport, moduleHooks: false })),
    ).toThrow();
    for (const node of [
      "24.22.1",
      "24.23.0",
      "25.0.0",
      "24.19.0-beta.1",
      "v24.19.0",
      "not a version",
    ]) {
      expect(() => validateElectronRuntimeReport(JSON.stringify({ ...validReport, node }))).toThrow(
        /Bundled Node/u,
      );
    }
  });

  it("rejects unqualified bundled Undici and missing or incorrect Brotli fix markers", () => {
    for (const undici of ["7.30.1", "8.12.2", undefined]) {
      expect(() =>
        validateElectronRuntimeReport(JSON.stringify({ ...validReport, undici })),
      ).toThrow();
    }
    for (const brotliBlockSwitch of [undefined, -16, "-17"]) {
      expect(() =>
        validateElectronRuntimeReport(JSON.stringify({ ...validReport, brotliBlockSwitch })),
      ).toThrow();
    }
  });

  it("rejects malformed, noisy, overlarge or extra-field native reports without echoing their content", () => {
    for (const invalid of [
      "",
      "not JSON",
      JSON.stringify(validReport) + "\nextra output",
      "x".repeat(4097),
      "null",
      "[]",
      "{}",
      JSON.stringify({ ...validReport, modules: 148 }),
      JSON.stringify({ ...validReport, extra: "private path" }),
    ]) {
      expect(() => validateElectronRuntimeReport(invalid)).toThrow();
      try {
        validateElectronRuntimeReport(invalid);
      } catch (error) {
        expect(String(error)).not.toContain("private path");
        expect(String(error)).not.toContain("not JSON");
      }
    }
  });
});

describe("isolated Electron qualification environment", () => {
  const inherited: NodeJS.ProcessEnv = {
    HOME: "real profile",
    USERPROFILE: "real profile",
    PATH: "provider and user commands",
    NODE_OPTIONS: "--import=user-hook",
    NODE_PATH: "user module search",
    CODEX_HOME: "provider credentials",
    CLAUDE_CONFIG_DIR: "provider credentials",
    ANTHROPIC_API_KEY: "private credential",
    CAFE_CODE_BOOTSTRAP_TOKEN: "private capability",
    ELECTRON_RUN_AS_NODE: "0",
    ELECTRON_EXTRA_LAUNCH_ARGS: "--no-sandbox",
    LD_PRELOAD: "untrusted loader",
    DYLD_INSERT_LIBRARIES: "untrusted loader",
    SystemRoot: "system directory",
    WINDIR: "system directory",
  };

  it.each(["darwin", "linux"] as const)(
    "does not inherit credentials, profiles, loader overrides or Windows variables on %s",
    (platform) => {
      const environment = electronQualificationEnvironment(inherited, isolatedRoot, platform);
      expect(environment).toEqual({
        ELECTRON_RUN_AS_NODE: "1",
        HOME: join(isolatedRoot, "home"),
        USERPROFILE: join(isolatedRoot, "home"),
        APPDATA: join(isolatedRoot, "config"),
        LOCALAPPDATA: join(isolatedRoot, "local"),
        XDG_CONFIG_HOME: join(isolatedRoot, "config"),
        XDG_CACHE_HOME: join(isolatedRoot, "cache"),
        XDG_DATA_HOME: join(isolatedRoot, "data"),
        TMP: join(isolatedRoot, "temp"),
        TEMP: join(isolatedRoot, "temp"),
        TMPDIR: join(isolatedRoot, "temp"),
      });
      expect(inherited.HOME).toBe("real profile");
    },
  );

  it("retains only case-insensitive Windows system-directory entries, never PATH or Node hooks", () => {
    const environment = electronQualificationEnvironment(
      {
        ...inherited,
        SystemRoot: undefined,
        WINDIR: undefined,
        SYSTEMROOT: "system root",
        windir: "windows directory",
        Path: "untrusted path",
        node_options: "--import=user-hook",
      },
      isolatedRoot,
      "win32",
    );
    expect(environment).toEqual({
      ...electronQualificationEnvironment({}, isolatedRoot, "linux"),
      SystemRoot: "system root",
      WINDIR: "windows directory",
    });
    expect(electronQualificationEnvironment({}, isolatedRoot, "win32")).not.toHaveProperty(
      "SystemRoot",
    );
  });

  it("rejects a relative temporary scope", () => {
    expect(() => electronQualificationEnvironment({}, "relative", "linux")).toThrow(
      /absolute temporary root/u,
    );
  });
});

describe("portable opt-in entrypoint", () => {
  it("runs only for the actual script and handles URL-escaped native paths", () => {
    const script = resolve(isolatedRoot, "directory with spaces", "qualify-electron-runtime.ts");
    const url = pathToFileURL(script).href;
    expect(isElectronQualificationEntryPoint(url, script)).toBe(true);
    expect(isElectronQualificationEntryPoint(url, undefined)).toBe(false);
    expect(isElectronQualificationEntryPoint(url, resolve(isolatedRoot, "unit.test.ts"))).toBe(
      false,
    );
  });

  it("admits only the installed host-native executable metadata without loader overrides or download", () => {
    for (const [platform, nativeRelativePath] of [
      ["darwin", "Electron.app/Contents/MacOS/Electron"],
      ["win32", "electron.exe"],
      ["linux", "electron"],
    ] as const) {
      expect(
        resolveElectronQualificationExecutable(isolatedRoot, nativeRelativePath, platform),
      ).toBe(join(isolatedRoot, "dist", nativeRelativePath));
      for (const invalid of [
        "",
        "../external-executable",
        "/external-executable",
        "C:\\external.exe",
        nativeRelativePath + "\n",
        "other-executable",
      ]) {
        expect(() =>
          resolveElectronQualificationExecutable(isolatedRoot, invalid, platform),
        ).toThrow(/metadata is not qualified/u);
      }
    }
    expect(() => resolveElectronQualificationExecutable("relative", "electron", "linux")).toThrow();
    expect(() =>
      resolveElectronQualificationExecutable(isolatedRoot, "electron", "freebsd"),
    ).toThrow();
  });
});
