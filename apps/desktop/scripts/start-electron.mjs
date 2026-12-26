import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { desktopDir, resolveElectronPath } from "./electron-launcher.mjs";
import { ensureMacDictationHelper } from "./build-mac-dictation-helper.mjs";
import { ensureMacKeepAwakeHelper } from "./build-mac-keep-awake-helper.mjs";
import { ensureMacNotificationsAddon } from "./build-mac-notifications-addon.mjs";
import { ensureMacProviderDaemonControlHelper } from "./build-mac-provider-daemon-control-helper.mjs";
import { linuxSafeStorageElectronArgs } from "./linux-safe-storage.mjs";
import { forwardChromiumStderr } from "./chromium-tls-log-filter.mjs";
import {
  DESKTOP_RESTART_EXISTING_FLAG,
  isPluginControlFlag,
} from "../src/app/DesktopProfileControl.ts";
import { assertSourceDebugDesktopBuilds } from "../../../packages/shared/src/sourceDebugBuild.ts";
import { buildDesktopChildEnv } from "./desktop-child-env.mjs";

export { buildDesktopChildEnv } from "./desktop-child-env.mjs";

const isolateChildProcessGroup = process.platform !== "win32";
const forcedShutdownTimeoutMs = 5_000;

const ELECTRON_ONLY_ARGS = new Set(["--cafe-debug", "--debug"]);

function hasServerModeArg(args) {
  return args.some(
    (arg, index) => arg === "--mode" || arg.startsWith("--mode=") || args[index - 1] === "--mode",
  );
}

export function hasDisplayServer(environment, platform = process.platform) {
  if (platform !== "linux") {
    return true;
  }

  return Boolean(environment.DISPLAY?.trim() || environment.WAYLAND_DISPLAY?.trim());
}

export function resolveHeadlessServerEntrypoint(
  runtimeDesktopDir = desktopDir,
  pathExists = existsSync,
) {
  const serverEntrypoint = resolve(runtimeDesktopDir, "../server/dist/bin.mjs");
  return pathExists(serverEntrypoint) ? serverEntrypoint : undefined;
}

export function resolveHeadlessServerArgs(args) {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const selected =
      argument === "--data-profile"
        ? args[index + 1]
        : argument.startsWith("--data-profile=")
          ? argument.slice("--data-profile=".length)
          : undefined;
    if (selected !== undefined && selected !== "debug")
      throw new Error(
        "Source launches require the Debug data profile. No headless backend was started.",
      );
  }
  const serverArgs = args.filter((arg) => !ELECTRON_ONLY_ARGS.has(arg));
  return ["serve", ...(hasServerModeArg(serverArgs) ? [] : ["--mode", "desktop"]), ...serverArgs];
}

export function resolveHeadlessServerCwd({ cwd, environment, runtimeDesktopDir = desktopDir }) {
  const initCwd = environment.INIT_CWD?.trim();
  if (initCwd && resolve(initCwd) === initCwd) {
    return initCwd;
  }

  return resolve(cwd) === resolve(runtimeDesktopDir) ? resolve(runtimeDesktopDir, "../..") : cwd;
}

export function resolveLaunchPlan({
  args,
  environment,
  platform = process.platform,
  runtimeDesktopDir = desktopDir,
  cwd = process.cwd(),
  electronPath = resolveElectronPath,
  serverEntrypoint = resolveHeadlessServerEntrypoint(runtimeDesktopDir),
}) {
  if (!hasDisplayServer(environment, platform)) {
    // This is a control request for Electron's existing userData-scoped owner,
    // not permission to start another writer when no desktop channel exists.
    if (args.some(isPluginControlFlag))
      throw new Error(
        "Plugin recovery requires a graphical desktop session. No headless backend was started.",
      );
    if (args.includes(DESKTOP_RESTART_EXISTING_FLAG)) {
      throw new Error(
        "A profile-specific desktop restart requires a graphical desktop session. No headless backend was started.",
      );
    }
    return {
      type: "headless-server",
      command: process.execPath,
      args:
        serverEntrypoint === undefined
          ? []
          : [serverEntrypoint, ...resolveHeadlessServerArgs(args)],
      cwd: resolveHeadlessServerCwd({ cwd, environment, runtimeDesktopDir }),
      serverEntrypoint,
    };
  }

  return {
    type: "electron",
    command: electronPath(),
    args: [...linuxSafeStorageElectronArgs(environment), "dist-electron/main.cjs", ...args],
    cwd: runtimeDesktopDir,
    serverEntrypoint: undefined,
  };
}

function spawnLaunchPlan(plan, childEnv) {
  if (plan.type === "headless-server") {
    if (plan.serverEntrypoint === undefined && plan.args.length === 0) {
      console.error(
        [
          "Cafe Code detected no Linux display server, but the headless server bundle is missing.",
          `Expected server entrypoint: ${resolve(desktopDir, "../server/dist/bin.mjs")}`,
          "Run yarn build:desktop first, or start the server directly with yarn start.",
        ].join("\n"),
      );
      process.exit(1);
    }

    console.error("No Linux display server detected; starting Cafe Code in headless server mode.");
  }

  return spawn(plan.command, plan.args, {
    stdio: plan.type === "electron" ? ["inherit", "inherit", "pipe"] : "inherit",
    cwd: plan.cwd,
    env: childEnv,
    detached: isolateChildProcessGroup,
  });
}

export async function runStartElectron({
  args = process.argv.slice(2),
  environment = process.env,
  cwd = process.cwd(),
} = {}) {
  assertSourceDebugDesktopBuilds(desktopDir);
  if (process.platform === "darwin") {
    // A stable, LaunchServices-owned native parent retains the ad hoc Local
    // Network identity while Electron and the JS build remain replaceable.
    const { runStartElectronLaunchServices } = await import("./start-electron-launchservices.mjs");
    await runStartElectronLaunchServices({ args, environment });
    return;
  }
  const childEnv = buildDesktopChildEnv(environment);
  const plan = resolveLaunchPlan({ args, environment: childEnv, cwd });
  if (plan.type === "electron") {
    ensureMacDictationHelper();
    ensureMacKeepAwakeHelper();
    ensureMacNotificationsAddon();
    ensureMacProviderDaemonControlHelper();
  }
  const child = spawnLaunchPlan(plan, childEnv);
  // Preserve stdout, stdin and headless-server diagnostics. Only the source
  // Electron child's native authority-handshake noise needs filtering. Pipeline
  // retains backpressure; close waits for buffered final stderr before exiting.
  const stderrDrained = child.stderr
    ? forwardChromiumStderr(child.stderr, process.stderr)
    : Promise.resolve(true);

  let shuttingDown = false;
  let forcedShutdownTimer = null;
  let requestedShutdownExitCode = 0;

  function killChildProcessGroup(signal) {
    if (!isolateChildProcessGroup || typeof child.pid !== "number") {
      child.kill(signal);
      return;
    }

    try {
      process.kill(-child.pid, signal);
    } catch {
      // Ignore races with child processes that already exited.
    }
  }

  function requestShutdown(signal, exitCode) {
    if (shuttingDown) {
      killChildProcessGroup("SIGKILL");
      return;
    }

    shuttingDown = true;
    requestedShutdownExitCode = exitCode;
    child.kill(signal);
    forcedShutdownTimer = setTimeout(() => {
      killChildProcessGroup("SIGKILL");
      process.exit(exitCode);
    }, forcedShutdownTimeoutMs);
  }

  child.on("close", async (code, signal) => {
    const outputDelivered = await stderrDrained;
    if (forcedShutdownTimer !== null) {
      clearTimeout(forcedShutdownTimer);
      forcedShutdownTimer = null;
    }
    if (shuttingDown) {
      process.exit(code ?? requestedShutdownExitCode);
    }
    if (signal) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code === 0 && !outputDelivered ? 1 : (code ?? 0));
  });

  process.on("SIGINT", () => {
    requestShutdown("SIGINT", 130);
  });
  process.on("SIGTERM", () => {
    requestShutdown("SIGTERM", 143);
  });
  process.on("SIGHUP", () => {
    requestShutdown("SIGHUP", 129);
  });
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runStartElectron();
}
