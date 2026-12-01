import { assert, describe, it } from "@effect/vitest";
// Qualify the real installed resource lookup with a fixture-owned tree.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
// Use the same host-native path API as the real packaged application.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";

import {
  collectDesktopRuntimeSelfTestResult,
  isDesktopRuntimeSelfTestEnabled,
  packagedWindowsManagedRuntimePresent,
  type DesktopRuntimeSelfTestDependencies,
} from "./DesktopRuntimeSelfTest.ts";

const makeDependencies = (
  overrides: Partial<DesktopRuntimeSelfTestDependencies> = {},
): DesktopRuntimeSelfTestDependencies => ({
  platform: "linux",
  arch: "x64",
  isPackaged: true,
  whenReady: async () => undefined,
  safeStorageRoundTrip: async () => true,
  sqliteRoundTrip: async () => true,
  ptyRoundTrip: async () => true,
  packagedResourcesPresent: async () => true,
  packagedArtifactAudit: async () => true,
  updateMetadataPresent: async () => true,
  managedRuntimePresent: async () => null,
  ...overrides,
});

describe("DesktopRuntimeSelfTest", () => {
  it("enables only for the explicit self-test switch", () => {
    assert.isFalse(isDesktopRuntimeSelfTestEnabled(["Cafe Code"]));
    assert.isTrue(isDesktopRuntimeSelfTestEnabled(["Cafe Code", "--cafe-runtime-self-test"]));
  });

  it("reports every successful runtime boundary", async () => {
    const result = await collectDesktopRuntimeSelfTestResult(makeDependencies());

    assert.isTrue(result.ok);
    assert.deepEqual(result.failedChecks, []);
    assert.deepEqual(result.checks, {
      safeStorage: true,
      sqlite: true,
      pty: true,
      packagedResources: true,
      packagedArtifactAudit: true,
      updateMetadata: true,
      managedRuntime: null,
    });
  });

  it.each(["x64", "arm64"])(
    "finds the sealed Windows %s runtime and requires its npm shim",
    (arch) => {
      const resources = mkdtempSync(join(tmpdir(), "cafe-packaged-runtime-"));
      try {
        const managedRoot = join(resources, "managed-runtime");
        const bundle = join(managedRoot, arch);
        const node = join(bundle, "content", "node");
        const npm = join(node, "npm.cmd");
        mkdirSync(node, { recursive: true });
        for (const file of [
          join(managedRoot, "install-managed-provider-runtime.ps1"),
          join(managedRoot, "install-runtime.mjs"),
          join(bundle, "inventory.json"),
          join(node, "node.exe"),
          npm,
        ]) {
          writeFileSync(file, "fixture");
        }
        assert.isTrue(packagedWindowsManagedRuntimePresent(resources, arch));
        rmSync(npm);
        assert.isFalse(packagedWindowsManagedRuntimePresent(resources, arch));
      } finally {
        rmSync(resources, { recursive: true, force: true });
      }
    },
  );

  it("fails closed with stable check names and no raw exception details", async () => {
    const result = await collectDesktopRuntimeSelfTestResult(
      makeDependencies({
        platform: "win32",
        safeStorageRoundTrip: async () => {
          throw new Error("private path and token must not escape");
        },
        ptyRoundTrip: async () => false,
        packagedArtifactAudit: async () => false,
        managedRuntimePresent: async () => false,
      }),
    );

    assert.isFalse(result.ok);
    assert.deepEqual(result.failedChecks, [
      "safeStorage",
      "pty",
      "packagedArtifactAudit",
      "managedRuntime",
    ]);
    assert.notInclude(JSON.stringify(result), "private path");
    assert.notInclude(JSON.stringify(result), "token must not escape");
  });
});
