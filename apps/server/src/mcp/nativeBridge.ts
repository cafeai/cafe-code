// Native executable boundary retains exact host lstat/access/probe ownership checks.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BridgeTarget } from "./localBridge.ts";
import {
  isSessionMcpTempStorageFullError,
  makeSessionMcpConnectionFile,
  makeSessionMcpNativeFiles,
  type SessionMcpConnectionFile,
} from "./sessionFiles.ts";

const MAX_NATIVE_BRIDGE_BYTES = 8 * 1024 * 1024;
const MAX_SOURCE_RECEIPT_BYTES = 64 * 1024;
const MAX_PROBE_CACHE_ENTRIES = 64;
const PROBE_EXPECTED_STDOUT = "cafe-mcp-bridge-v1\n";
const PROBE_TIMEOUT_MS = 2_000;
const ASAR_SEGMENT = /\.asar([/\\])/;
const SOURCE_DEBUG_RECEIPT_NAME = "bin.mjs.debug-profile.json";

const probeCache = new Map<string, boolean>();

function rememberProbeResult(key: string, value: boolean): boolean {
  if (probeCache.size >= MAX_PROBE_CACHE_ENTRIES && !probeCache.has(key)) {
    const oldest = probeCache.keys().next().value;
    if (oldest !== undefined) probeCache.delete(oldest);
  }
  probeCache.set(key, value);
  return value;
}

function sameRegularFile(before: BigIntStats, after: BigIntStats): boolean {
  return (
    after.isFile() &&
    !after.isSymbolicLink() &&
    after.nlink === 1n &&
    after.dev === before.dev &&
    after.ino === before.ino &&
    after.size === before.size &&
    after.mtimeNs === before.mtimeNs &&
    after.ctimeNs === before.ctimeNs
  );
}

function readBoundedNoFollowFile(filePath: string, expected: BigIntStats): Buffer | null {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    if (!sameRegularFile(expected, fstatSync(fd, { bigint: true }))) return null;
    const expectedBytes = Number(expected.size);
    const buffer = Buffer.allocUnsafe(expectedBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (
      offset !== expectedBytes ||
      !sameRegularFile(expected, fstatSync(fd, { bigint: true })) ||
      !sameRegularFile(expected, lstatSync(filePath, { bigint: true }))
    ) {
      return null;
    }
    return buffer.subarray(0, offset);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * When a sibling source-debug receipt (`bin.mjs.debug-profile.json`) is present
 * next to the candidate, require the candidate's exact size and SHA-256 to match
 * that receipt before executing `--probe`. Portable installs whose receipt omits
 * `cafe-mcp-bridge` fail closed here rather than admitting a stray binary.
 */
function verifySiblingSourceReceipt(
  candidate: string,
  candidateInfo: BigIntStats,
): { readonly ok: true; readonly receiptKey: string } | { readonly ok: false } {
  const receiptPath = join(dirname(candidate), SOURCE_DEBUG_RECEIPT_NAME);
  let receiptInfo: BigIntStats;
  try {
    receiptInfo = lstatSync(receiptPath, { bigint: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { ok: true, receiptKey: "none" };
    }
    return { ok: false };
  }
  const uid = process.getuid?.();
  if (
    !receiptInfo.isFile() ||
    receiptInfo.isSymbolicLink() ||
    receiptInfo.nlink !== 1n ||
    receiptInfo.size <= 0n ||
    receiptInfo.size > BigInt(MAX_SOURCE_RECEIPT_BYTES) ||
    (uid !== undefined && receiptInfo.uid !== BigInt(uid) && receiptInfo.uid !== 0n) ||
    (receiptInfo.mode & 0o022n) !== 0n
  ) {
    return { ok: false };
  }
  const receiptBytes = readBoundedNoFollowFile(receiptPath, receiptInfo);
  if (!receiptBytes) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(receiptBytes.toString("utf8"));
  } catch {
    return { ok: false };
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as { version?: unknown }).version !== 1 ||
    (parsed as { role?: unknown }).role !== "server" ||
    (parsed as { entry?: unknown }).entry !== "bin.mjs" ||
    !("files" in parsed) ||
    !Array.isArray((parsed as { files: unknown }).files)
  ) {
    return { ok: false };
  }
  const expectedName = basename(candidate);
  const entry = (parsed as { files: unknown[] }).files.find(
    (item): item is { file: string; bytes: number; sha256: string } =>
      typeof item === "object" &&
      item !== null &&
      "file" in item &&
      (item as { file: unknown }).file === expectedName &&
      "bytes" in item &&
      typeof (item as { bytes: unknown }).bytes === "number" &&
      Number.isSafeInteger((item as { bytes: number }).bytes) &&
      "sha256" in item &&
      typeof (item as { sha256: unknown }).sha256 === "string" &&
      /^[a-f0-9]{64}$/u.test((item as { sha256: string }).sha256),
  );
  if (!entry || BigInt(entry.bytes) !== candidateInfo.size) return { ok: false };
  const candidateBytes = readBoundedNoFollowFile(candidate, candidateInfo);
  if (!candidateBytes) return { ok: false };
  const digest = createHash("sha256").update(candidateBytes).digest("hex");
  if (digest !== entry.sha256) return { ok: false };
  return {
    ok: true,
    receiptKey: `${receiptInfo.dev}:${receiptInfo.ino}:${receiptInfo.size}:${receiptInfo.mtimeNs}:${receiptInfo.ctimeNs}`,
  };
}

/**
 * Verify filesystem safety (regular file, single link, root or current-user
 * owner, non-setuid/setgid, non-group/world-writable, executable, outside
 * .asar), exact sibling source-build receipt digest when present, AND actual
 * host launchability via `--probe` with hard SIGKILL timeout. Any wrong-arch,
 * missing-glibc, tampered, hung, or `noexec`-mounted binary fails verification
 * so callers fall back cleanly to JS.
 */
export function isVerifiedNativeMcpBridgeBinary(
  candidate: string,
  options?: { readonly probeTimeoutMs?: number },
): boolean {
  if (process.platform !== "linux" && process.platform !== "darwin") return false;
  if (!candidate || ASAR_SEGMENT.test(candidate)) return false;
  let info: BigIntStats;
  let baseKey: string;
  try {
    info = lstatSync(candidate, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) return false;
    if (info.size <= 0n || info.size > BigInt(MAX_NATIVE_BRIDGE_BYTES)) return false;
    const uid = process.getuid?.();
    if (uid !== undefined && info.uid !== BigInt(uid) && info.uid !== 0n) return false;
    if ((info.mode & 0o6022n) !== 0n || (info.mode & 0o111n) === 0n) return false;
    accessSync(candidate, constants.X_OK);
    baseKey = `${candidate}\0${info.dev}:${info.ino}:${info.mode}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return false;
  }
  const receiptCheck = verifySiblingSourceReceipt(candidate, info);
  if (!receiptCheck.ok) return false;
  const cacheKey = `${baseKey}\0${receiptCheck.receiptKey}`;
  const cached = probeCache.get(cacheKey);
  if (cached !== undefined) return cached;
  try {
    const result = spawnSync(candidate, ["--probe"], {
      env: {},
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: options?.probeTimeoutMs ?? PROBE_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 1024,
      shell: false,
    });
    return rememberProbeResult(
      cacheKey,
      !result.error &&
        result.signal === null &&
        result.status === 0 &&
        result.stdout === PROBE_EXPECTED_STDOUT,
    );
  } catch {
    return rememberProbeResult(cacheKey, false);
  }
}

export function resolveNativeMcpBridgeBinary(options?: {
  readonly moduleUrl?: string;
}): string | undefined {
  if (process.platform !== "linux" && process.platform !== "darwin") return undefined;
  const baseUrl = options?.moduleUrl ?? import.meta.url;
  const relativePath = baseUrl.endsWith(".ts") ? "../../dist/cafe-mcp-bridge" : "./cafe-mcp-bridge";
  let resolved: string;
  try {
    resolved = fileURLToPath(new URL(relativePath, baseUrl));
  } catch {
    return undefined;
  }
  const candidates = ASAR_SEGMENT.test(resolved)
    ? [resolved.replace(ASAR_SEGMENT, ".asar.unpacked$1")]
    : [resolved];
  for (const candidate of candidates) {
    if (isVerifiedNativeMcpBridgeBinary(candidate)) return candidate;
  }
  return undefined;
}

export interface PreparedNativeMcpBridgeLaunch {
  readonly files: SessionMcpConnectionFile;
  readonly launch: {
    readonly command: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
  };
}

/**
 * Prepare a verified native bridge launch. On Linux AppImage, copies the small
 * binary into the session's private directory so detached provider sessions
 * survive AppImage GUI exit ("Leave Running"), and probes the copied path so a
 * `noexec` temporary filesystem falls back cleanly to the JS bridge.
 */
export async function prepareNativeMcpBridgeLaunch(input: {
  readonly nativeBridgeBinary: string | undefined;
  readonly audience: BridgeTarget;
  readonly port: number;
  readonly token: string;
  readonly isAppImage?: boolean;
  readonly stateDir?: string | undefined;
}): Promise<PreparedNativeMcpBridgeLaunch | undefined> {
  if (!input.nativeBridgeBinary || !isVerifiedNativeMcpBridgeBinary(input.nativeBridgeBinary)) {
    return undefined;
  }
  const copyForAppImage =
    input.isAppImage ?? (process.platform === "linux" && Boolean(process.env.APPIMAGE));
  if (copyForAppImage) {
    let copied: Awaited<ReturnType<typeof makeSessionMcpNativeFiles>>;
    try {
      copied = await makeSessionMcpNativeFiles({
        stateDir: input.stateDir,
        nativeBridgeSource: input.nativeBridgeBinary,
        port: input.port,
        token: input.token,
        audience: input.audience,
      });
    } catch (error) {
      if (isSessionMcpTempStorageFullError(error)) {
        throw error;
      }
      return undefined;
    }
    if (!isVerifiedNativeMcpBridgeBinary(copied.bridgePath)) {
      await copied.remove().catch(() => undefined);
      return undefined;
    }
    return {
      files: copied,
      launch: {
        command: copied.bridgePath,
        args: [input.audience, copied.connectionPath],
        env: {},
      },
    };
  }
  const files = await makeSessionMcpConnectionFile({
    stateDir: input.stateDir,
    port: input.port,
    token: input.token,
    audience: input.audience,
  });
  return {
    files,
    launch: {
      command: input.nativeBridgeBinary,
      args: [input.audience, files.connectionPath],
      env: {},
    },
  };
}
