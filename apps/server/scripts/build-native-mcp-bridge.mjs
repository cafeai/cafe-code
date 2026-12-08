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
const crateDirectory = join(serverDirectory, "native", "cafe-mcp-bridge");
const manifestPath = join(crateDirectory, "Cargo.toml");
const lockfilePath = join(crateDirectory, "Cargo.lock");
const mainSourcePath = join(crateDirectory, "src", "main.rs");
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

function cargoCandidates() {
  const candidates = [];
  if (process.env.CARGO) candidates.push(process.env.CARGO);
  if (process.env.CARGO_HOME) candidates.push(join(process.env.CARGO_HOME, "bin", "cargo"));
  candidates.push(join(homedir(), ".cargo", "bin", "cargo"));
  candidates.push("/usr/bin/cargo", "/usr/local/bin/cargo", "/opt/homebrew/bin/cargo");
  return candidates;
}

function findCargo() {
  for (const candidate of cargoCandidates()) {
    if (isExecutableFile(candidate)) return candidate;
  }
  const probe = spawnSync("cargo", ["--version"], {
    stdio: "ignore",
    shell: false,
    timeout: 10_000,
  });
  if (!probe.error && probe.status === 0) return "cargo";
  return null;
}

function findRustc(cargoBin) {
  const sibling =
    cargoBin.includes("/") || cargoBin.includes("\\")
      ? join(dirname(cargoBin), "rustc")
      : undefined;
  if (sibling && isExecutableFile(sibling)) return sibling;
  return "rustc";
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
    throw new Error(`The native Cafe MCP bridge ${label} build failed.`);
  }
}

function buildCargoRelease(cargoBin, targetDir, targetTriple, extraEnv = {}) {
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
    // Universal Mach-O fat magic (0xcafebabe / 0xbebafeca / 64-bit variants)
    if (
      magic === 0xbebafeca ||
      magic === 0xcafebabe ||
      magic === 0xbfbafeca ||
      magic === 0xcafebabf
    ) {
      return architecture === "universal";
    }
    // 64-bit little-endian Mach-O (MH_MAGIC_64 = 0xfeedfacf)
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
    return (
      output.isFile() &&
      !output.isSymbolicLink() &&
      output.nlink === 1 &&
      output.uid === process.getuid() &&
      (output.mode & 0o7022) === 0 &&
      (output.mode & 0o111) !== 0 &&
      output.mtimeMs >= latestInputMtimeMs()
    );
  } catch {
    return false;
  }
}

/**
 * Compile the lightweight Rust POSIX loopback MCP bridge into dist or a private
 * desktop release stage. Atomic sibling publication avoids exposing partial
 * executable bytes. When optional=true (default for source builds), unsupported
 * hosts or environments without Cargo / target support return null so Cafe
 * falls back cleanly to its standalone JS bridge bundles.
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

  const cargoBin = findCargo();
  if (!cargoBin) {
    if (optional) return null;
    throw new Error("Rust toolchain (cargo/rustc) is required to build cafe-mcp-bridge.");
  }

  if (platform === "darwin" && !hasMacToolchain(cargoBin, architecture)) {
    if (optional) return null;
    throw new Error(
      `Rust macOS target support (${architecture}) and Apple lipo are required to build cafe-mcp-bridge.`,
    );
  }

  mkdirSync(dirname(outputPath), { recursive: true });
  const targetDir = join(serverDirectory, "build", "cafe-mcp-bridge-target");
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "cafecode-native-mcp-bridge-"));
  try {
    const executable = join(temporaryDirectory, binaryName);
    if (platform === "darwin") {
      const macEnv = { MACOSX_DEPLOYMENT_TARGET: minimumMacOSVersion };
      if (architecture === "universal") {
        const arm64Bin = buildCargoRelease(cargoBin, targetDir, macRustTarget("arm64"), macEnv);
        const x64Bin = buildCargoRelease(cargoBin, targetDir, macRustTarget("x64"), macEnv);
        runCommand("xcrun", ["lipo", "-create", "-output", executable, arm64Bin, x64Bin], "lipo");
      } else {
        const targetTriple = architecture === process.arch ? null : macRustTarget(architecture);
        const built = buildCargoRelease(cargoBin, targetDir, targetTriple, macEnv);
        copyFileSync(built, executable);
      }
    } else {
      const built = buildCargoRelease(cargoBin, targetDir, null);
      copyFileSync(built, executable);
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
