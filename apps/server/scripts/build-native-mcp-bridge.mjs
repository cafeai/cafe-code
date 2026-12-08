#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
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
const serverDirectory = resolve(dirname(scriptPath), "..");
const sourcePath = join(serverDirectory, "native", "cafe-mcp-bridge.c");
const binaryName = "cafe-mcp-bridge";
const minimumMacOSVersion = "12.0";
const supportedMacArchitectures = new Set(["arm64", "x64", "universal"]);

export function defaultNativeMcpBridgePath() {
  return join(serverDirectory, "dist", binaryName);
}

function isExecutableFile(candidate) {
  try {
    const info = statSync(candidate);
    if (!info.isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findLinuxCompiler() {
  for (const candidate of [
    "/usr/bin/cc",
    "/usr/bin/clang",
    "/usr/bin/gcc",
    "/usr/local/bin/cc",
    "/usr/local/bin/clang",
    "/usr/local/bin/gcc",
  ]) {
    if (isExecutableFile(candidate)) return candidate;
  }
  for (const fallback of ["cc", "clang", "gcc"]) {
    const probe = spawnSync(fallback, ["--version"], {
      stdio: "ignore",
      shell: false,
      timeout: 10_000,
    });
    if (!probe.error && probe.status === 0) return fallback;
  }
  return null;
}

function hasMacCompiler(architecture) {
  const clang = spawnSync("xcrun", ["--find", "clang"], {
    stdio: "ignore",
    shell: false,
    timeout: 10_000,
  });
  if (clang.error || clang.status !== 0) return false;
  if (architecture !== "universal") return true;
  const lipo = spawnSync("xcrun", ["--find", "lipo"], {
    stdio: "ignore",
    shell: false,
    timeout: 10_000,
  });
  return !lipo.error && lipo.status === 0;
}

function runCommand(command, args, label) {
  const result = spawnSync(command, args, {
    cwd: serverDirectory,
    stdio: "inherit",
    shell: false,
    timeout: 5 * 60_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`The native Cafe MCP bridge ${label} build failed.`);
  }
}

function compileMacArchitecture(architecture, outputPath) {
  const target = architecture === "x64" ? "x86_64" : "arm64";
  runCommand(
    "xcrun",
    [
      "clang",
      "-std=c11",
      "-O2",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-target",
      `${target}-apple-macosx${minimumMacOSVersion}`,
      sourcePath,
      "-o",
      outputPath,
    ],
    "clang",
  );
}

function isFreshExecutable(outputPath, platform, architecture) {
  if (platform === "darwin" && architecture !== process.arch) return false;
  try {
    const output = lstatSync(outputPath);
    return (
      output.isFile() &&
      !output.isSymbolicLink() &&
      output.nlink === 1 &&
      output.uid === process.getuid() &&
      (output.mode & 0o7022) === 0 &&
      (output.mode & 0o111) !== 0 &&
      output.mtimeMs >= Math.max(statSync(sourcePath).mtimeMs, statSync(scriptPath).mtimeMs)
    );
  } catch {
    return false;
  }
}

/**
 * Compile the lightweight C11 POSIX loopback MCP bridge into dist or a private
 * desktop release stage. Atomic sibling publication avoids exposing partial
 * executable bytes. When optional=true (default for source builds), unsupported
 * hosts or environments without a system C compiler return null so Cafe falls
 * back cleanly to its standalone JS bridge bundles.
 */
export function ensureNativeMcpBridge({
  architecture = process.arch,
  outputPath = defaultNativeMcpBridgePath(),
  platform = process.platform,
  force = false,
  optional = true,
} = {}) {
  if (platform !== "linux" && platform !== "darwin") return null;
  if (!isAbsolute(outputPath)) {
    throw new Error("Native Cafe MCP bridge output path must be absolute.");
  }
  if (platform === "darwin" && !supportedMacArchitectures.has(architecture)) {
    throw new Error("Unsupported macOS architecture for native Cafe MCP bridge.");
  }
  if (platform === "linux" && architecture !== process.arch) {
    if (optional) return null;
    throw new Error("Cross-architecture Linux native Cafe MCP bridge builds are unsupported.");
  }
  if (!force && isFreshExecutable(outputPath, platform, architecture)) return outputPath;

  let linuxCompiler = null;
  if (platform === "darwin") {
    if (!hasMacCompiler(architecture)) {
      if (optional) return null;
      throw new Error(
        "Apple Command Line Tools (xcrun clang/lipo) are required to build cafe-mcp-bridge.",
      );
    }
  } else if (platform === "linux") {
    linuxCompiler = findLinuxCompiler();
    if (!linuxCompiler) {
      if (optional) return null;
      throw new Error(
        "No POSIX C compiler (cc, clang, or gcc) was found to build cafe-mcp-bridge.",
      );
    }
  }

  mkdirSync(dirname(outputPath), { recursive: true });
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "cafecode-native-mcp-bridge-"));
  try {
    const executable = join(temporaryDirectory, binaryName);
    if (platform === "darwin") {
      if (architecture === "universal") {
        const arm64 = join(temporaryDirectory, "arm64");
        const x64 = join(temporaryDirectory, "x64");
        compileMacArchitecture("arm64", arm64);
        compileMacArchitecture("x64", x64);
        runCommand("xcrun", ["lipo", "-create", "-output", executable, arm64, x64], "lipo");
      } else {
        compileMacArchitecture(architecture, executable);
      }
    } else {
      runCommand(
        linuxCompiler,
        ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", sourcePath, "-o", executable],
        "cc",
      );
    }
    chmodSync(executable, 0o755);
    const siblingDirectory = mkdtempSync(join(dirname(outputPath), ".cafe-mcp-bridge-"));
    try {
      const siblingExecutable = join(siblingDirectory, binaryName);
      copyFileSync(executable, siblingExecutable);
      chmodSync(siblingExecutable, 0o755);
      renameSync(siblingExecutable, outputPath);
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
      required: { type: "boolean" },
    },
  });
  const architecture = values.arch ?? process.arch;
  const outputPath =
    values.output === undefined ? defaultNativeMcpBridgePath() : resolve(values.output);
  ensureNativeMcpBridge({
    architecture,
    outputPath,
    force: values.force ?? false,
    optional: !(values.required ?? false),
  });
}
