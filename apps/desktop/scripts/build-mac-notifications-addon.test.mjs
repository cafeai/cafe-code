import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, it } from "vitest";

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

  it.skipIf(process.platform !== "darwin")(
    "compiles and loads cleanly in Node without crashing when no app bundle exists",
    async () => {
      const builtPath = ensureMacNotificationsAddon({ platform: "darwin" });
      assert.ok(builtPath && existsSync(builtPath));
      const mod = { exports: {} };
      process.dlopen(mod, builtPath);
      assert.equal(typeof mod.exports.getDiagnostics, "function");
      assert.equal(typeof mod.exports.requestAuthorization, "function");
      const diagnostics = await mod.exports.getDiagnostics();
      assert.equal(diagnostics.centerAvailable, false);
      assert.equal(diagnostics.authorizationStatus, "unknown");
      assert.equal(diagnostics.deliveredCount, null);
    },
  );
});
