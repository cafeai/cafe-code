import { spawn, spawnSync } from "node:child_process";
import { watch } from "node:fs";
import { join } from "node:path";

import { desktopDir, resolveElectronPath } from "./electron-launcher.mjs";
import { ensureMacDictationHelper } from "./build-mac-dictation-helper.mjs";
import { ensureMacKeepAwakeHelper } from "./build-mac-keep-awake-helper.mjs";
import { ensureMacNotificationsAddon } from "./build-mac-notifications-addon.mjs";
import { ensureMacProviderDaemonControlHelper } from "./build-mac-provider-daemon-control-helper.mjs";
import { terminateDesktopDevApps } from "./dev-process-cleanup.mjs";
import { linuxSafeStorageElectronArgs } from "./linux-safe-storage.mjs";
import { waitForResources } from "./wait-for-resources.mjs";
import { assertSourceDebugDesktopBuilds } from "../../../packages/shared/src/sourceDebugBuild.ts";

const devServerUrl = process.env.VITE_DEV_SERVER_URL?.trim();
if (!devServerUrl) {
  throw new Error("VITE_DEV_SERVER_URL is required for desktop development.");
}

const devServer = new URL(devServerUrl);
const port = Number.parseInt(devServer.port, 10);
if (!Number.isInteger(port) || port <= 0) {
  throw new Error(`VITE_DEV_SERVER_URL must include an explicit port: ${devServerUrl}`);
}

// This child is also exposed as a direct workspace script. Ensure that path
// has the same native prerequisite as the combined development supervisor.
ensureMacDictationHelper();
ensureMacKeepAwakeHelper();
ensureMacNotificationsAddon();
ensureMacProviderDaemonControlHelper();

const requiredFiles = [
  "dist-electron/main.cjs",
  "dist-electron/preload.cjs",
  "../server/dist/bin.mjs",
  "dist-electron/main.cjs.debug-profile.json",
  "../server/dist/bin.mjs.debug-profile.json",
];
const watchedDirectories = [
  { directory: "dist-electron", files: new Set(["main.cjs.debug-profile.json", "preload.cjs"]) },
  { directory: "../server/dist", files: new Set(["bin.mjs.debug-profile.json"]) },
];
const forcedShutdownTimeoutMs = 1_500;
const restartDebounceMs = 120;
const childTreeGracePeriodMs = 1_200;
const isolateAppProcessGroup = process.platform !== "win32";
const electronLaunchArgs = linuxSafeStorageElectronArgs(process.env);

await waitForResources({
  baseDir: desktopDir,
  files: requiredFiles,
  tcpHost: devServer.hostname,
  tcpPort: port,
});

const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;
childEnv.CAFE_CODE_DESKTOP_DEV = "true";
childEnv.CAFE_CODE_DATA_PROFILE = "debug";

let shuttingDown = false;
let restartTimer = null;
let currentApp = null;
let stoppingApp = null;
let restartQueue = Promise.resolve();
const expectedExits = new WeakSet();
const watchers = [];

function killChildTreeByPid(pid, signal) {
  if (process.platform === "win32" || typeof pid !== "number") {
    return;
  }

  if (isolateAppProcessGroup) {
    try {
      process.kill(-pid, signal);
    } catch {
      // Ignore races with processes that already exited.
    }
  }
  spawnSync("pkill", [`-${signal}`, "-P", String(pid)], { stdio: "ignore" });
}

function startApp() {
  if (shuttingDown || currentApp !== null) {
    return;
  }
  try {
    assertSourceDebugDesktopBuilds(desktopDir);
  } catch (error) {
    // Watch writes precede their atomic successful-build receipt. Wait for the
    // next receipt event instead of executing inconsistent or legacy code.
    console.error(error instanceof Error ? error.message : "Rebuild using yarn build:desktop.");
    return;
  }

  const app = spawn(
    resolveElectronPath(),
    [...electronLaunchArgs, `--cafecode-dev-root=${desktopDir}`, "dist-electron/main.cjs"],
    {
      cwd: desktopDir,
      env: childEnv,
      detached: isolateAppProcessGroup,
      stdio: "inherit",
    },
  );

  currentApp = app;

  app.once("error", () => {
    if (currentApp === app) {
      currentApp = null;
    }

    if (!shuttingDown) {
      scheduleRestart();
    }
  });

  app.once("exit", (code, signal) => {
    if (currentApp === app) {
      currentApp = null;
    }

    const exitedAbnormally = signal !== null || code !== 0;
    if (!shuttingDown && !expectedExits.has(app) && exitedAbnormally) {
      scheduleRestart();
    }
  });
}

async function stopApp() {
  const app = currentApp;
  if (!app) {
    return;
  }

  currentApp = null;
  stoppingApp = app;
  expectedExits.add(app);

  await new Promise((resolve) => {
    let settled = false;

    const finish = () => {
      if (settled) {
        return;
      }

      settled = true;
      if (stoppingApp === app) {
        stoppingApp = null;
      }
      resolve();
    };

    app.once("exit", finish);
    app.kill("SIGTERM");

    setTimeout(() => {
      if (settled) {
        return;
      }

      app.kill("SIGKILL");
      killChildTreeByPid(app.pid, "KILL");
      finish();
    }, forcedShutdownTimeoutMs).unref();
  });
}

function scheduleRestart() {
  if (shuttingDown) {
    return;
  }

  if (restartTimer) {
    clearTimeout(restartTimer);
  }

  restartTimer = setTimeout(() => {
    restartTimer = null;
    restartQueue = restartQueue
      .catch(() => undefined)
      .then(async () => {
        await stopApp();
        if (!shuttingDown) {
          startApp();
        }
      });
  }, restartDebounceMs);
}

function startWatchers() {
  for (const { directory, files } of watchedDirectories) {
    const watcher = watch(
      join(desktopDir, directory),
      { persistent: true },
      (_eventType, filename) => {
        if (typeof filename !== "string" || !files.has(filename)) {
          return;
        }

        scheduleRestart();
      },
    );

    watchers.push(watcher);
  }
}

function killChildTree(signal) {
  if (process.platform === "win32") {
    return;
  }

  // Kill direct children as a final fallback in case normal shutdown leaves stragglers.
  spawnSync("pkill", [`-${signal}`, "-P", String(process.pid)], { stdio: "ignore" });
}

function forceShutdown(exitCode) {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }

  for (const watcher of watchers) {
    watcher.close();
  }

  if (currentApp) {
    killChildTreeByPid(currentApp.pid, "KILL");
    currentApp.kill("SIGKILL");
  }
  if (stoppingApp) {
    killChildTreeByPid(stoppingApp.pid, "KILL");
    stoppingApp.kill("SIGKILL");
  }

  killChildTree("KILL");
  process.exit(exitCode);
}

async function shutdown(exitCode) {
  if (shuttingDown) {
    forceShutdown(exitCode);
    return;
  }

  shuttingDown = true;

  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }

  for (const watcher of watchers) {
    watcher.close();
  }

  await stopApp();
  killChildTree("TERM");
  await new Promise((resolve) => {
    setTimeout(resolve, childTreeGracePeriodMs);
  });
  killChildTree("KILL");

  process.exit(exitCode);
}

startWatchers();
assertSourceDebugDesktopBuilds(desktopDir);
terminateDesktopDevApps({ force: true });
startApp();

process.on("SIGINT", () => {
  void shutdown(130);
});
process.on("SIGTERM", () => {
  void shutdown(143);
});
process.on("SIGHUP", () => {
  void shutdown(129);
});
