import { describe, expect, it } from "vitest";

import { selectMacArtifacts } from "./macos-native-artifact-smoke.ts";
import {
  desktopSmokeChromiumSwitches,
  hasWindowsProviderOwnershipEvidence,
  isReadyDesktopDebugSnapshot,
  parseRuntimeSmokeArgs,
  readDebugUrl,
  resolvePackagedResourcesPath,
  summarizeDesktopDebugReadiness,
  summarizeRuntimeSelfTestFailure,
} from "./native-desktop-runtime-smoke.ts";

describe("native desktop runtime smoke", () => {
  it("retains only fixed runtime failure checks and bounded child stderr", () => {
    const failure = summarizeRuntimeSelfTestFailure(
      {
        exitCode: 1,
        signal: null,
        stdout: [
          "private-output",
          "CAFE_CODE_RUNTIME_SELF_TEST_PHASE=ready:start",
          "CAFE_CODE_RUNTIME_SELF_TEST_PHASE=ready:complete",
          "CAFE_CODE_RUNTIME_SELF_TEST_PHASE=safeStorage:start",
          "CAFE_CODE_RUNTIME_SELF_TEST_PHASE=private-output:start",
        ].join("\n"),
        stderr: "x".repeat(5_000),
      },
      {
        checks: { safeStorage: false, sqlite: true, pty: "unknown", other: "private-check" },
        failedChecks: ["safeStorage", "bootstrap", "private-check"],
        other: "private-metadata",
      },
    );
    expect(failure).toEqual({
      exitCode: 1,
      signal: null,
      checks: {
        safeStorage: false,
        sqlite: true,
        pty: null,
        packagedResources: null,
        packagedArtifactAudit: null,
        updateMetadata: null,
        managedRuntime: null,
      },
      failedChecks: ["safeStorage", "bootstrap"],
      phases: [
        "CAFE_CODE_RUNTIME_SELF_TEST_PHASE=ready:start",
        "CAFE_CODE_RUNTIME_SELF_TEST_PHASE=ready:complete",
        "CAFE_CODE_RUNTIME_SELF_TEST_PHASE=safeStorage:start",
      ],
      stderr: "x".repeat(4_096),
    });
    const missing = summarizeRuntimeSelfTestFailure(
      { exitCode: null, signal: "SIGTRAP", stdout: "", stderr: "native startup failure" },
      undefined,
    );
    expect(missing.signal).toBe("SIGTRAP");
    expect(missing.stderr).toBe("native startup failure");
    expect(missing.failedChecks).toEqual([]);
    expect(missing.phases).toEqual([]);
    expect(Object.values(missing.checks)).toEqual(Array(7).fill(null));
    const repeated = summarizeRuntimeSelfTestFailure(
      {
        exitCode: 1,
        signal: null,
        stdout: "CAFE_CODE_RUNTIME_SELF_TEST_PHASE=ready:start\n".repeat(30),
        stderr: "",
      },
      undefined,
    );
    expect(repeated.phases.length).toBe(16);
  });

  it("requires exact authenticated Windows identity plus generation for new Windows artifact readiness", () => {
    const health = {
      ok: true,
      pid: 27,
      windowsProcessIdentity: { pid: 27, creationTime100ns: "134348901321234567" },
      windowsOwnershipId: "9a90b48d-868f-4614-ae9c-66d50293d52b",
    };
    expect(hasWindowsProviderOwnershipEvidence({ providerDaemon: { lastHealth: health } })).toBe(
      true,
    );
    for (const invalid of [
      {},
      { ...health, windowsOwnershipId: undefined },
      { ...health, windowsOwnershipId: "not-a-generation" },
      { ...health, windowsProcessIdentity: undefined },
      { ...health, windowsProcessIdentity: { pid: 28, creationTime100ns: "134348901321234567" } },
      {
        ...health,
        windowsProcessIdentity: { pid: 27, creationTime100ns: Number("134348901321234567") },
      },
      { ...health, windowsProcessIdentity: { pid: 27, creationTime100ns: "18446744073709551616" } },
    ])
      expect(hasWindowsProviderOwnershipEvidence({ providerDaemon: { lastHealth: invalid } })).toBe(
        false,
      );
  });

  it("reads the actual full debug wrappers without relaxing packaged Windows readiness", () => {
    const health = {
      ok: true,
      pid: 27,
      windowsProcessIdentity: { pid: 27, creationTime100ns: "134348901321234567" },
      windowsOwnershipId: "9a90b48d-868f-4614-ae9c-66d50293d52b",
    };
    const full = {
      schemaVersion: 1,
      debug: { detail: "full" },
      providerDaemon: {
        available: true,
        snapshot: { status: "running", lastHealth: health },
      },
      renderer: {
        available: true,
        snapshot: {
          diagnostics: { localApi: { available: true } },
          connection: { connected: true },
        },
        history: [],
      },
    };
    expect(summarizeDesktopDebugReadiness(full)).toEqual({
      providerAvailable: true,
      providerStatus: "running",
      providerHealthOk: true,
      rendererAvailable: true,
      rendererLocalApiAvailable: true,
      rendererWebSocketConnected: true,
    });
    expect(isReadyDesktopDebugSnapshot(full)).toBe(true);
    expect(hasWindowsProviderOwnershipEvidence(full)).toBe(true);
    expect(
      isReadyDesktopDebugSnapshot({
        ...full,
        renderer: { ...full.renderer, available: false },
      }),
    ).toBe(false);
    expect(
      isReadyDesktopDebugSnapshot({
        ...full,
        renderer: {
          ...full.renderer,
          snapshot: { ...full.renderer.snapshot, connection: { connected: false } },
        },
      }),
    ).toBe(false);
    for (const invalidHealth of [
      { ...health, ok: false },
      { ...health, windowsOwnershipId: undefined },
      { ...health, windowsProcessIdentity: { ...health.windowsProcessIdentity, pid: 28 } },
    ])
      expect(
        hasWindowsProviderOwnershipEvidence({
          ...full,
          providerDaemon: {
            ...full.providerDaemon,
            snapshot: { ...full.providerDaemon.snapshot, lastHealth: invalidHealth },
          },
        }),
      ).toBe(false);
  });

  it("does not substitute compact fields for a malformed full snapshot", () => {
    const invalidFull = {
      providerDaemon: { available: true, snapshot: null, lastHealth: { ok: true } },
      renderer: {
        available: true,
        snapshot: [],
        diagnostics: { localApi: { available: true } },
        connection: { connected: true },
      },
    };
    expect(isReadyDesktopDebugSnapshot(invalidFull)).toBe(false);
    expect(hasWindowsProviderOwnershipEvidence(invalidFull)).toBe(false);
    expect(summarizeDesktopDebugReadiness(invalidFull)).toEqual({
      providerAvailable: true,
      providerStatus: null,
      providerHealthOk: false,
      rendererAvailable: true,
      rendererLocalApiAvailable: false,
      rendererWebSocketConnected: false,
    });
  });

  it("parses explicit app and resource paths", () => {
    const options = parseRuntimeSmokeArgs(["--app", "./Cafe Code", "--resources", "./Resources"]);
    expect(options.appPath).toMatch(/Cafe Code$/);
    expect(options.resourcesPath ?? "").toMatch(/Resources$/);
  });

  it("derives native packaged resource locations", () => {
    expect(resolvePackagedResourcesPath("C:\\Cafe\\Cafe Code.exe", "win32")).toBe(
      "C:\\Cafe\\resources",
    );
    expect(
      resolvePackagedResourcesPath(
        "/Applications/Cafe Code.app/Contents/MacOS/Cafe Code",
        "darwin",
      ),
    ).toBe("/Applications/Cafe Code.app/Contents/Resources");
  });

  it("extracts only a loopback desktop debug endpoint", () => {
    expect(readDebugUrl("noise [Cafe Code debug] http://127.0.0.1:4567/debug more")).toBe(
      "http://127.0.0.1:4567/debug",
    );
    expect(readDebugUrl("[Cafe Code debug] http://192.0.2.1:4567/debug")).toBeUndefined();
  });

  it("disables Chromium sandboxing only for an explicit container smoke", () => {
    expect(desktopSmokeChromiumSwitches({})).toEqual([]);
    expect(
      desktopSmokeChromiumSwitches({ CAFE_CODE_NATIVE_SMOKE_DISABLE_CHROMIUM_SANDBOX: "1" }),
    ).toEqual(["--no-sandbox"]);
  });

  it("requires provider health and a hydrated renderer IPC surface", () => {
    expect(
      isReadyDesktopDebugSnapshot({
        providerDaemon: { available: true, lastHealth: { ok: true } },
        renderer: {
          available: true,
          diagnostics: { localApi: { available: true } },
          connection: { connected: true },
        },
      }),
    ).toBe(true);
    expect(
      isReadyDesktopDebugSnapshot({
        providerDaemon: { available: true, lastHealth: { ok: true } },
        renderer: {
          available: true,
          diagnostics: { localApi: { available: true } },
          connection: { connected: false },
        },
      }),
    ).toBe(false);
    expect(
      isReadyDesktopDebugSnapshot({
        providerDaemon: { available: true, lastHealth: { ok: true } },
        renderer: { available: false },
      }),
    ).toBe(false);
    expect(
      summarizeDesktopDebugReadiness({
        providerDaemon: { available: true, status: "running", lastHealth: { ok: false } },
        renderer: { available: false },
      }),
    ).toEqual({
      providerAvailable: true,
      providerStatus: "running",
      providerHealthOk: false,
      rendererAvailable: false,
      rendererLocalApiAvailable: false,
      rendererWebSocketConnected: false,
    });
  });
});

describe("macOS native artifact smoke", () => {
  it("selects architecture-matched DMG and ZIP artifacts", () => {
    expect(
      selectMacArtifacts(
        [
          "Cafe-Code-0.0.51-arm64.dmg",
          "Cafe-Code-0.0.51-arm64.zip",
          "Cafe-Code-0.0.51-x64.dmg",
          "Cafe-Code-0.0.51-x64.zip",
        ],
        "arm64",
      ),
    ).toEqual({
      dmg: "Cafe-Code-0.0.51-arm64.dmg",
      zip: "Cafe-Code-0.0.51-arm64.zip",
    });
  });

  it("rejects incomplete architecture pairs", () => {
    expect(() => selectMacArtifacts(["Cafe-Code-0.0.51-x64.dmg"], "x64")).toThrow(
      /one x64 DMG and ZIP/,
    );
  });
});
