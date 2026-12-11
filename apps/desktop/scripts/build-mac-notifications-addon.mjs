#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const desktopDirectory = resolve(dirname(scriptPath), "..");
const sourcePath = join(desktopDirectory, "native", "mac-notifications.m");
const addonName = "mac-notifications.node";
const minimumMacOSVersion = "12.0";
const supportedArchitectures = new Set(["arm64", "x64", "universal"]);

export function sourceMacNotificationsAddonPath(architecture = process.arch) {
  return join(desktopDirectory, "native", "build", architecture, addonName);
}

export function resolveNodeApiIncludeDirectory(environment = process.env) {
  const configured = environment.CAFE_CODE_NODE_INCLUDE_DIR?.trim();
  const candidate = configured
    ? resolve(configured)
    : resolve(dirname(process.execPath), "..", "include", "node");
  if (
    !existsSync(join(candidate, "node_api.h")) ||
    !existsSync(join(candidate, "js_native_api.h"))
  ) {
    throw new Error(
      `Node-API headers (node_api.h / js_native_api.h) were not found at ${candidate}.`,
    );
  }
  return candidate;
}

function runNativeCompiler(command, args) {
  // Compile only the checked-in Objective-C source with the Apple toolchain.
  // No shell, downloaded binary, or user-selected compiler is used.
  const result = spawnSync("xcrun", [command, ...args], {
    cwd: desktopDirectory,
    stdio: "inherit",
    shell: false,
    timeout: 5 * 60_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`The macOS notifications addon ${command} build failed.`);
  }
}

function compileArchitecture(architecture, nodeIncludeDir, outputPath) {
  const target = architecture === "x64" ? "x86_64" : "arm64";
  runNativeCompiler("clang", [
    "-fobjc-arc",
    "-O2",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-target",
    `${target}-apple-macosx${minimumMacOSVersion}`,
    "-bundle",
    "-undefined",
    "dynamic_lookup",
    "-I",
    nodeIncludeDir,
    "-framework",
    "Foundation",
    "-framework",
    "UserNotifications",
    "-framework",
    "Security",
    sourcePath,
    "-o",
    outputPath,
  ]);
}

function isFreshAddon(outputPath, architecture, nodeIncludeDir) {
  if (architecture === "universal") return false;
  try {
    const output = lstatSync(outputPath);
    const headerMtimeMs = nodeIncludeDir ? statSync(join(nodeIncludeDir, "node_api.h")).mtimeMs : 0;
    return (
      output.isFile() &&
      !output.isSymbolicLink() &&
      output.nlink === 1 &&
      output.uid === process.getuid() &&
      (output.mode & 0o7022) === 0 &&
      (output.mode & 0o111) !== 0 &&
      output.mtimeMs >=
        Math.max(statSync(sourcePath).mtimeMs, statSync(scriptPath).mtimeMs, headerMtimeMs)
    );
  } catch {
    return false;
  }
}

/**
 * Build the fixed Objective-C Node-API addon into its source build location or
 * a private release stage. Atomic sibling publication ensures a killed compile
 * never leaves partial module bytes.
 */
export function ensureMacNotificationsAddon({
  architecture = process.arch,
  outputPath = sourceMacNotificationsAddonPath(architecture),
  platform = process.platform,
  force = false,
} = {}) {
  if (platform !== "darwin") return null;
  if (!supportedArchitectures.has(architecture) || !isAbsolute(outputPath)) {
    throw new Error("Unsupported macOS notifications addon build target.");
  }
  const nodeIncludeDir = resolveNodeApiIncludeDirectory();
  if (!force && isFreshAddon(outputPath, architecture, nodeIncludeDir)) return outputPath;

  mkdirSync(dirname(outputPath), { recursive: true });
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "cafecode-mac-notifications-addon-"));
  try {
    const outputModule = join(temporaryDirectory, addonName);
    if (architecture === "universal") {
      const arm64 = join(temporaryDirectory, "arm64.node");
      const x64 = join(temporaryDirectory, "x64.node");
      compileArchitecture("arm64", nodeIncludeDir, arm64);
      compileArchitecture("x64", nodeIncludeDir, x64);
      runNativeCompiler("lipo", ["-create", "-output", outputModule, arm64, x64]);
    } else {
      compileArchitecture(architecture, nodeIncludeDir, outputModule);
    }
    chmodSync(outputModule, 0o755);
    const siblingDirectory = mkdtempSync(join(dirname(outputPath), ".mac-notifications-"));
    try {
      const siblingModule = join(siblingDirectory, addonName);
      copyFileSync(outputModule, siblingModule);
      chmodSync(siblingModule, 0o755);
      renameSync(siblingModule, outputPath);
    } finally {
      rmSync(siblingDirectory, { recursive: true, force: true });
    }
    return outputPath;
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === scriptPath) {
  const { values } = parseArgs({
    options: {
      arch: { type: "string" },
      output: { type: "string" },
      force: { type: "boolean" },
    },
  });
  const architecture = values.arch ?? process.arch;
  const outputPath =
    values.output === undefined
      ? sourceMacNotificationsAddonPath(architecture)
      : resolve(values.output);
  ensureMacNotificationsAddon({ architecture, outputPath, force: values.force ?? false });
}
