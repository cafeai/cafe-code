#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const serverDirectory = resolve(dirname(scriptPath), "..");
const crateDirectory = join(serverDirectory, "native", "cafe-process-monitor");
const manifestPath = join(crateDirectory, "Cargo.toml");
const lockfilePath = join(crateDirectory, "Cargo.lock");
const mainSourcePath = join(crateDirectory, "src", "main.rs");
const minimumMacOSVersion = "12.0";
const supportedMacArchitectures = new Set(["arm64", "x64", "universal"]);

export function nativeProcessMonitorBinaryName(platform = process.platform) {
  return platform === "win32" ? "cafe-process-monitor.exe" : "cafe-process-monitor";
}

export function defaultNativeProcessMonitorPath(platform = process.platform) {
  return join(serverDirectory, "dist", nativeProcessMonitorBinaryName(platform));
}

function isExecutableFile(candidate) {
  try {
    const info = statSync(candidate);
    if (!info.isFile()) return false;
    if (process.platform !== "win32") {
      accessSync(candidate, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function cargoCandidates() {
  const exe = process.platform === "win32" ? "cargo.exe" : "cargo";
  const candidates = [];
  if (process.env.CARGO) candidates.push(process.env.CARGO);
  if (process.env.CARGO_HOME) candidates.push(join(process.env.CARGO_HOME, "bin", exe));
  candidates.push(join(homedir(), ".cargo", "bin", exe));
  if (process.platform !== "win32") {
    candidates.push("/usr/bin/cargo", "/usr/local/bin/cargo", "/opt/homebrew/bin/cargo");
  }
  return candidates;
}

function findCargo() {
  for (const candidate of cargoCandidates()) {
    if (isExecutableFile(candidate)) return candidate;
  }
  const exe = process.platform === "win32" ? "cargo.exe" : "cargo";
  const probe = spawnSync(exe, ["--version"], {
    stdio: "ignore",
    shell: false,
    timeout: 10_000,
  });
  if (!probe.error && probe.status === 0) return exe;
  return null;
}

function findRustc(cargoBin) {
  const exe = process.platform === "win32" ? "rustc.exe" : "rustc";
  const sibling =
    cargoBin.includes("/") || cargoBin.includes("\\") ? join(dirname(cargoBin), exe) : undefined;
  if (sibling && isExecutableFile(sibling)) return sibling;
  return exe;
}

function macRustTarget(architecture) {
  return architecture === "x64" ? "x86_64-apple-darwin" : "aarch64-apple-darwin";
}

function hasRustTarget(rustcBin, targetTriple) {
  const probe = spawnSync(rustcBin, ["--print", "target-libdir", "--target", targetTriple], {
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    shell: false,
    timeout: 10_000,
  });
  if (probe.error || probe.status !== 0) return false;
  const libdir = probe.stdout?.trim();
  if (!libdir) return false;
  try {
    return statSync(libdir).isDirectory();
  } catch {
    return false;
  }
}

function hasMacToolchain(cargoBin, architecture) {
  const rustcBin = findRustc(cargoBin);
  if (architecture === "universal") {
    const lipo = spawnSync("xcrun", ["--find", "lipo"], {
      stdio: "ignore",
      shell: false,
      timeout: 10_000,
    });
    if (lipo.error || lipo.status !== 0) return false;
    return (
      hasRustTarget(rustcBin, macRustTarget("arm64")) &&
      hasRustTarget(rustcBin, macRustTarget("x64"))
    );
  }
  if (architecture === process.arch) return true;
  return hasRustTarget(rustcBin, macRustTarget(architecture));
}

function runCommand(command, args, label, extraEnv = {}) {
  const result = spawnSync(command, args, {
    cwd: crateDirectory,
    env: { ...process.env, ...extraEnv },
    stdio: "inherit",
    shell: false,
    timeout: 10 * 60_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`The native Cafe process monitor ${label} build failed.`);
  }
}

function buildCargoRelease(cargoBin, targetDir, targetTriple, binaryName, extraEnv = {}) {
  const args = [
    "build",
    "--release",
    "--locked",
    "--manifest-path",
    manifestPath,
    "--target-dir",
    targetDir,
  ];
  if (targetTriple) {
    args.push("--target", targetTriple);
  }
  runCommand(cargoBin, args, "cargo", extraEnv);
  return targetTriple
    ? join(targetDir, targetTriple, "release", binaryName)
    : join(targetDir, "release", binaryName);
}

function matchesMacBinaryArch(binaryPath, architecture) {
  let fd;
  try {
    fd = openSync(binaryPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const header = Buffer.alloc(8);
    if (readSync(fd, header, 0, 8, 0) !== 8) return false;
    const magic = header.readUInt32LE(0);
    if (
      magic === 0xbebafeca ||
      magic === 0xcafebabe ||
      magic === 0xbfbafeca ||
      magic === 0xcafebabf
    ) {
      return architecture === "universal";
    }
    if (magic !== 0xfeedfacf) return false;
    const cpuType = header.readUInt32LE(4);
    if (architecture === "arm64") return cpuType === 0x0100000c;
    if (architecture === "x64") return cpuType === 0x01000007;
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function latestInputMtimeMs() {
  const mtimes = [scriptPath, manifestPath, mainSourcePath].map((p) => statSync(p).mtimeMs);
  try {
    mtimes.push(statSync(lockfilePath).mtimeMs);
  } catch {
    // lockfile optional during initial bootstrap
  }
  return Math.max(...mtimes);
}

function isFreshExecutable(outputPath, platform, architecture) {
  if (platform === "darwin" && !matchesMacBinaryArch(outputPath, architecture)) return false;
  try {
    const output = lstatSync(outputPath);
    if (!output.isFile() || output.isSymbolicLink() || output.mtimeMs < latestInputMtimeMs()) {
      return false;
    }
    if (platform === "win32") return true;
    return (
      output.nlink === 1 &&
      output.uid === process.getuid() &&
      (output.mode & 0o7022) === 0 &&
      (output.mode & 0o111) !== 0
    );
  } catch {
    return false;
  }
}

/**
 * Compile the persistent cross-platform Rust process monitor helper into dist
 * or a desktop release stage. Atomic sibling publication avoids exposing
 * partial executable bytes. When optional=true, environments without Cargo /
 * target support return null so ProcessDiagnostics falls back to ps/PowerShell.
 */
export function ensureNativeProcessMonitor({
  architecture = process.arch,
  platform = process.platform,
  outputPath = defaultNativeProcessMonitorPath(platform),
  force = false,
  optional = true,
} = {}) {
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") return null;
  if (!isAbsolute(outputPath)) {
    throw new Error("Native Cafe process monitor output path must be absolute.");
  }
  if (platform === "darwin" && !supportedMacArchitectures.has(architecture)) {
    throw new Error("Unsupported macOS architecture for native Cafe process monitor.");
  }
  if (platform !== "darwin" && (platform !== process.platform || architecture !== process.arch)) {
    if (optional) return null;
    throw new Error(
      `Cross-target native Cafe process monitor builds (${platform}/${architecture}) are unsupported.`,
    );
  }
  if (!force && isFreshExecutable(outputPath, platform, architecture)) return outputPath;

  const cargoBin = findCargo();
  if (!cargoBin) {
    if (optional) return null;
    throw new Error("Rust toolchain (cargo/rustc) is required to build cafe-process-monitor.");
  }

  if (platform === "darwin" && !hasMacToolchain(cargoBin, architecture)) {
    if (optional) return null;
    throw new Error(
      `Rust macOS target support (${architecture}) and Apple lipo are required to build cafe-process-monitor.`,
    );
  }

  const binaryName = nativeProcessMonitorBinaryName(platform);
  mkdirSync(dirname(outputPath), { recursive: true });
  const targetDir = join(serverDirectory, "build", "cafe-process-monitor-target");
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "cafecode-native-process-monitor-"));
  try {
    const executable = join(temporaryDirectory, binaryName);
    if (platform === "darwin") {
      const macEnv = { MACOSX_DEPLOYMENT_TARGET: minimumMacOSVersion };
      if (architecture === "universal") {
        const arm64Bin = buildCargoRelease(
          cargoBin,
          targetDir,
          macRustTarget("arm64"),
          binaryName,
          macEnv,
        );
        const x64Bin = buildCargoRelease(
          cargoBin,
          targetDir,
          macRustTarget("x64"),
          binaryName,
          macEnv,
        );
        runCommand("xcrun", ["lipo", "-create", "-output", executable, arm64Bin, x64Bin], "lipo");
      } else {
        const targetTriple = architecture === process.arch ? null : macRustTarget(architecture);
        const built = buildCargoRelease(cargoBin, targetDir, targetTriple, binaryName, macEnv);
        copyFileSync(built, executable);
      }
    } else {
      const built = buildCargoRelease(cargoBin, targetDir, null, binaryName);
      copyFileSync(built, executable);
    }
    if (platform !== "win32") {
      chmodSync(executable, 0o755);
    }
    const siblingDirectory = mkdtempSync(join(dirname(outputPath), ".cafe-process-monitor-"));
    try {
      const siblingExecutable = join(siblingDirectory, binaryName);
      copyFileSync(executable, siblingExecutable);
      if (platform !== "win32") {
        chmodSync(siblingExecutable, 0o755);
      }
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
    values.output === undefined ? defaultNativeProcessMonitorPath() : resolve(values.output);
  ensureNativeProcessMonitor({
    architecture,
    outputPath,
    force: values.force ?? false,
    optional: !(values.required ?? false),
  });
}
