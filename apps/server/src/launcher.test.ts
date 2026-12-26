// @effect-diagnostics nodeBuiltinImport:off
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { assert, describe, it } from "@effect/vitest";

import { buildDesktopLaunchEnv, isCliEntrypoint, resolveLaunchAction } from "./launcher.ts";

describe("launcher", () => {
  it("routes bare npx execution to the Electron desktop launcher", () => {
    assert.deepEqual(resolveLaunchAction([]), { type: "desktop", args: [] });
    assert.deepEqual(resolveLaunchAction(["--cafe-debug"]), {
      type: "desktop",
      args: ["--cafe-debug"],
    });
  });

  it("recognizes direct launcher execution without requiring symlink privileges", () => {
    const launcherPath = fileURLToPath(new URL("./launcher.ts", import.meta.url));
    const launcherUrl = pathToFileURL(realpathSync(launcherPath)).href;

    assert.equal(isCliEntrypoint(launcherPath, launcherUrl), true);
    assert.equal(isCliEntrypoint(undefined, launcherUrl), false);
    assert.equal(
      isCliEntrypoint(fileURLToPath(new URL("../package.json", import.meta.url)), launcherUrl),
      false,
    );
  });

  it("recognizes npm bin symlinks as direct launcher execution", (context) => {
    const launcherPath = fileURLToPath(new URL("./launcher.ts", import.meta.url));
    const testDir = mkdtempSync(join(tmpdir(), "cafe-code-launcher-"));
    const symlinkPath = join(testDir, "cafe-code");

    try {
      try {
        symlinkSync(launcherPath, symlinkPath);
      } catch (error) {
        // Windows file symlinks require Developer Mode or administrator
        // privileges. Skip only this fixture-dependent assertion when the OS
        // denies that privilege; direct-entrypoint coverage above still runs.
        // Other filesystem errors and every POSIX failure remain actionable.
        if (
          process.platform === "win32" &&
          error instanceof Error &&
          "code" in error &&
          error.code === "EPERM"
        ) {
          context.skip("Windows does not permit this file-symlink fixture.");
          return;
        }
        throw error;
      }
      assert.equal(
        isCliEntrypoint(symlinkPath, pathToFileURL(realpathSync(launcherPath)).href),
        true,
      );
    } finally {
      rmSync(testDir, { force: true, recursive: true });
    }
  });

  it("routes server-only usage explicitly", () => {
    assert.deepEqual(resolveLaunchAction(["--server", "serve", "--port", "3773"]), {
      type: "server",
      args: ["serve", "--port", "3773"],
    });
    assert.deepEqual(resolveLaunchAction(["serve", "--port", "3773"]), {
      type: "server",
      args: ["serve", "--port", "3773"],
    });
    assert.deepEqual(resolveLaunchAction(["auth", "pairing", "create"]), {
      type: "server",
      args: ["auth", "pairing", "create"],
    });
    assert.deepEqual(resolveLaunchAction(["killall"]), {
      type: "server",
      args: ["killall"],
    });
    assert.deepEqual(resolveLaunchAction(["plugins", "validate", "sample.zip"]), {
      type: "server",
      args: ["plugins", "validate", "sample.zip"],
    });
    const step = ["plugins", "run-step", "sample.zip", "input.json"];
    assert.deepEqual(resolveLaunchAction(step), { type: "server", args: step });
  });

  it("keeps help and version local to the launcher", () => {
    assert.deepEqual(resolveLaunchAction(["--help"]), { type: "help" });
    assert.deepEqual(resolveLaunchAction(["-h"]), { type: "help" });
    assert.deepEqual(resolveLaunchAction(["--version"]), { type: "version" });
    assert.deepEqual(resolveLaunchAction(["-v"]), { type: "version" });
  });

  it("strips environment variables that can make Electron behave like a web/dev runner", () => {
    const env = buildDesktopLaunchEnv({
      ELECTRON_RUN_AS_NODE: "1",
      CAFE_CODE_DESKTOP_DEV: "1",
      VITE_DEV_SERVER_URL: "http://127.0.0.1:5173",
      CAFE_CODE_DEV_URL: "http://127.0.0.1:5173",
      PATH: "/bin",
    });

    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(env.CAFE_CODE_DESKTOP_DEV, undefined);
    assert.equal(env.VITE_DEV_SERVER_URL, undefined);
    assert.equal(env.CAFE_CODE_DEV_URL, undefined);
    assert.equal(env.PATH, "/bin");
  });
});
