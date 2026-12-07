// Native executable boundary retains exact host lstat/access/probe ownership checks.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { accessSync, constants, lstatSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { BridgeTarget } from "./localBridge.ts";
import {
  makeSessionMcpConnectionFile,
  makeSessionMcpNativeFiles,
  type SessionMcpConnectionFile,
} from "./sessionFiles.ts";

const MAX_NATIVE_BRIDGE_BYTES = 4 * 1024 * 1024;
const MAX_PROBE_CACHE_ENTRIES = 64;
const PROBE_EXPECTED_STDOUT = "cafe-mcp-bridge-v1\n";
const PROBE_TIMEOUT_MS = 2_000;
const ASAR_SEGMENT = /\.asar([/\\])/;

const probeCache = new Map<string, boolean>();

function rememberProbeResult(key: string, value: boolean): boolean {
  if (probeCache.size >= MAX_PROBE_CACHE_ENTRIES && !probeCache.has(key)) {
    const oldest = probeCache.keys().next().value;
    if (oldest !== undefined) probeCache.delete(oldest);
  }
  probeCache.set(key, value);
  return value;
}

/**
 * Verify both filesystem safety (regular file, single link, root or current-user
 * owner, non-group/world-writable, executable, outside .asar) AND actual host
 * launchability via `--probe`. Any wrong-architecture, missing-glibc, corrupted,
 * or `noexec`-mounted binary fails verification so callers fall back to JS.
 */
export function isVerifiedNativeMcpBridgeBinary(candidate: string): boolean {
  if (process.platform !== "linux" && process.platform !== "darwin") return false;
  if (!candidate || ASAR_SEGMENT.test(candidate)) return false;
  let cacheKey: string;
  try {
    const info = lstatSync(candidate, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) return false;
    if (info.size <= 0n || info.size > BigInt(MAX_NATIVE_BRIDGE_BYTES)) return false;
    const uid = process.getuid?.();
    if (uid !== undefined && info.uid !== BigInt(uid) && info.uid !== 0n) return false;
    if ((info.mode & 0o6022n) !== 0n || (info.mode & 0o111n) === 0n) return false;
    accessSync(candidate, constants.X_OK);
    cacheKey = `${candidate}\0${info.dev}:${info.ino}:${info.mode}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return false;
  }
  const cached = probeCache.get(cacheKey);
  if (cached !== undefined) return cached;
  try {
    const result = spawnSync(candidate, ["--probe"], {
      env: {},
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      shell: false,
    });
    return rememberProbeResult(
      cacheKey,
      !result.error && result.status === 0 && result.stdout === PROBE_EXPECTED_STDOUT,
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
        nativeBridgeSource: input.nativeBridgeBinary,
        port: input.port,
        token: input.token,
        audience: input.audience,
      });
    } catch {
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
