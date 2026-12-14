import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, it } from "vitest";

import {
  ensureMacNotificationsAddon,
  sourceMacNotificationsAddonPath,
} from "./build-mac-notifications-addon.mjs";

const desktopDirectory = dirname(dirname(fileURLToPath(import.meta.url)));

describe("macOS notifications addon build", () => {
  it("resolves an architecture specific source module path", () => {
    assert.equal(
      sourceMacNotificationsAddonPath("arm64"),
      join(desktopDirectory, "native/build/arm64/mac-notifications.node"),
    );
    assert.equal(
      sourceMacNotificationsAddonPath("x64"),
      join(desktopDirectory, "native/build/x64/mac-notifications.node"),
    );
  });

  it("does not require the Apple compiler for other platforms", () => {
    assert.equal(ensureMacNotificationsAddon({ platform: "linux" }), null);
    assert.equal(ensureMacNotificationsAddon({ platform: "win32" }), null);
  });

  it("rejects an unsupported Mac release architecture before compiler invocation", () => {
    assert.throws(
      () => ensureMacNotificationsAddon({ platform: "darwin", architecture: "ppc" }),
      /Unsupported macOS notifications addon build target/,
    );
  });

  describe.skipIf(process.platform !== "darwin")("native addon", () => {
    let fixtureRoot;
    let builtPath;

    afterAll(() => {
      if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
    });

    // A cold Apple SDK build can take longer than the five-second test.
    // Compile a fresh private copy under the compiler's own bounded budget.
    // Loading it and querying diagnostics retain the normal test deadline.
    beforeAll(
      () => {
        fixtureRoot = mkdtempSync(join(tmpdir(), "cafe-notifications-test-"));
        builtPath = ensureMacNotificationsAddon({
          platform: "darwin",
          outputPath: join(fixtureRoot, "mac-notifications.node"),
          force: true,
        });
        assert.ok(builtPath && existsSync(builtPath));
      },
      5 * 60_000 + 10_000,
    );

    it("loads cleanly in Node without crashing when no app bundle exists", async () => {
      const mod = { exports: {} };
      process.dlopen(mod, builtPath);
      assert.equal(typeof mod.exports.getDiagnostics, "function");
      assert.equal(typeof mod.exports.requestAuthorization, "function");
      const diagnostics = await mod.exports.getDiagnostics();
      assert.equal(diagnostics.centerAvailable, false);
      assert.equal(diagnostics.authorizationStatus, "unknown");
      assert.equal(diagnostics.deliveredCount, null);
    });
  });
});
