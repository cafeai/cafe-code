// Native executable boundary retains exact host lstat/access/probe and child-close ownership.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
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
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { ProcessRow } from "./ProcessDiagnostics.ts";

const MAX_NATIVE_MONITOR_BYTES = 8 * 1024 * 1024;
const MAX_SOURCE_RECEIPT_BYTES = 64 * 1024;
const MAX_PROBE_CACHE_ENTRIES = 64;
const MAX_RESPONSE_LINE_BYTES = 2 * 1024 * 1024;
const PROBE_EXPECTED_STDOUT = "cafe-process-monitor-v1\n";
const PROBE_TIMEOUT_MS = 2_000;
const SAMPLE_TIMEOUT_MS = 5_000;
const RESTART_COOLDOWN_MS = 30_000;
const ASAR_SEGMENT = /\.asar([/\\])/;
const SOURCE_DEBUG_RECEIPT_NAME = "bin.mjs.debug-profile.json";

const probeCache = new Map<string, boolean>();

const ProcessRowSchema = Schema.Struct({
  pid: Schema.Number,
  ppid: Schema.Number,
  pgid: Schema.NullOr(Schema.Number),
  status: Schema.String,
  cpuPercent: Schema.Number,
  rssBytes: Schema.Number,
  elapsed: Schema.String,
  command: Schema.String,
});

const SampleResponseSchema = Schema.Struct({
  rows: Schema.Array(ProcessRowSchema),
});

const decodeSampleResponse = Schema.decodeUnknownSync(Schema.fromJsonString(SampleResponseSchema));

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
    const flags =
      process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;
    fd = openSync(filePath, flags);
  } catch {
    return null;
  }
  try {
    if (
      process.platform !== "win32" &&
      !sameRegularFile(expected, fstatSync(fd, { bigint: true }))
    ) {
      return null;
    }
    const expectedBytes = Number(expected.size);
    const buffer = Buffer.allocUnsafe(expectedBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== expectedBytes) return null;
    if (
      process.platform !== "win32" &&
      (!sameRegularFile(expected, fstatSync(fd, { bigint: true })) ||
        !sameRegularFile(expected, lstatSync(filePath, { bigint: true })))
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
    receiptInfo.size <= 0n ||
    receiptInfo.size > BigInt(MAX_SOURCE_RECEIPT_BYTES) ||
    (process.platform !== "win32" &&
      (receiptInfo.nlink !== 1n ||
        (uid !== undefined && receiptInfo.uid !== BigInt(uid) && receiptInfo.uid !== 0n) ||
        (receiptInfo.mode & 0o022n) !== 0n))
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
    !Array.isArray((parsed as { files?: unknown }).files)
  ) {
    return { ok: false };
  }
  const candidateName = basename(candidate);
  const matching = (parsed as { files: ReadonlyArray<unknown> }).files.find(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as { file?: unknown }).file === candidateName,
  ) as { bytes?: unknown; sha256?: unknown } | undefined;
  if (
    !matching ||
    typeof matching.bytes !== "number" ||
    !Number.isSafeInteger(matching.bytes) ||
    matching.bytes <= 0 ||
    matching.bytes > MAX_NATIVE_MONITOR_BYTES ||
    BigInt(matching.bytes) !== candidateInfo.size ||
    typeof matching.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(matching.sha256)
  ) {
    return { ok: false };
  }
  const candidateBytes = readBoundedNoFollowFile(candidate, candidateInfo);
  if (!candidateBytes) return { ok: false };
  const digest = createHash("sha256").update(candidateBytes).digest("hex");
  if (digest !== matching.sha256) return { ok: false };
  return {
    ok: true,
    receiptKey: `${receiptInfo.dev}:${receiptInfo.ino}:${receiptInfo.size}:${receiptInfo.mtimeNs}:${matching.sha256}`,
  };
}

function executableName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "cafe-process-monitor.exe" : "cafe-process-monitor";
}

function defaultNativeProcessMonitorCandidate(
  baseUrl = import.meta.url,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") return null;
  const binName = executableName(platform);
  const relativePath = baseUrl.endsWith(".ts") ? `../../dist/${binName}` : `./${binName}`;
  const resolved = fileURLToPath(new URL(relativePath, baseUrl));
  if (!ASAR_SEGMENT.test(resolved)) return resolved;
  return resolved.replace(ASAR_SEGMENT, ".asar.unpacked$1");
}

export function clearNativeProcessMonitorProbeCacheForTests(): void {
  probeCache.clear();
}

export function resolveVerifiedNativeProcessMonitorPath(options?: {
  readonly candidatePath?: string;
  readonly platform?: NodeJS.Platform;
}): string | null {
  const platform = options?.platform ?? process.platform;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") return null;
  const candidate =
    options?.candidatePath ?? defaultNativeProcessMonitorCandidate(import.meta.url, platform);
  if (!candidate || ASAR_SEGMENT.test(candidate)) return null;

  let info: BigIntStats;
  try {
    info = lstatSync(candidate, { bigint: true });
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.size <= 0n ||
      info.size > BigInt(MAX_NATIVE_MONITOR_BYTES)
    ) {
      return null;
    }
    if (platform !== "win32") {
      const uid = process.getuid?.();
      if (
        info.nlink !== 1n ||
        (uid !== undefined && info.uid !== BigInt(uid) && info.uid !== 0n) ||
        (info.mode & 0o022n) !== 0n ||
        (info.mode & 0o111n) === 0n
      ) {
        return null;
      }
      accessSync(candidate, constants.X_OK);
    }
  } catch {
    return null;
  }

  const receipt = verifySiblingSourceReceipt(candidate, info);
  if (!receipt.ok) return null;

  const cacheKey = `${candidate}:${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${receipt.receiptKey}`;
  const cached = probeCache.get(cacheKey);
  if (cached !== undefined) return cached ? candidate : null;

  const probe = spawnSync(candidate, ["--probe"], {
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: 1024,
  });
  const ok =
    !probe.error &&
    probe.status === 0 &&
    probe.signal === null &&
    probe.stdout === PROBE_EXPECTED_STDOUT;
  return rememberProbeResult(cacheKey, ok) ? candidate : null;
}

export interface NativeProcessMonitorShape {
  readonly sampleRows: (rootPid: number) => Effect.Effect<Option.Option<ReadonlyArray<ProcessRow>>>;
}

export class NativeProcessMonitor extends Context.Service<
  NativeProcessMonitor,
  NativeProcessMonitorShape
>()("cafecode/diagnostics/NativeProcessMonitor") {}

export interface NativeProcessMonitorOptions {
  readonly candidatePath?: string;
  readonly sampleTimeoutMs?: number;
  readonly restartCooldownMs?: number;
}

interface PendingSample {
  readonly resolve: (rows: ReadonlyArray<ProcessRow> | null) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface LiveMonitorChild {
  readonly child: ChildProcessByStdio<Writable, Readable, null>;
  readonly closed: Promise<void>;
  dead: boolean;
  buffer: string;
  pending: PendingSample | null;
}

function normalizeRows(
  rows: ReadonlyArray<Schema.Schema.Type<typeof ProcessRowSchema>>,
): ProcessRow[] {
  const valid: ProcessRow[] = [];
  for (const row of rows) {
    if (
      !Number.isInteger(row.pid) ||
      row.pid <= 0 ||
      !Number.isInteger(row.ppid) ||
      row.ppid < 0 ||
      (row.pgid !== null && !Number.isInteger(row.pgid)) ||
      !Number.isFinite(row.cpuPercent) ||
      row.cpuPercent < 0 ||
      !Number.isFinite(row.rssBytes) ||
      row.rssBytes < 0
    ) {
      continue;
    }
    valid.push({
      pid: row.pid,
      ppid: row.ppid,
      pgid: row.pgid,
      status: row.status || "S",
      cpuPercent: row.cpuPercent,
      rssBytes: Math.round(row.rssBytes),
      elapsed: row.elapsed || "n/a",
      command: row.command || "n/a",
    });
  }
  return valid;
}

function retireLiveChild(live: LiveMonitorChild): Promise<void> {
  if (live.pending) {
    const pending = live.pending;
    live.pending = null;
    clearTimeout(pending.timer);
    pending.resolve(null);
  }
  if (!live.dead) {
    live.dead = true;
    try {
      live.child.stdin.end();
    } catch {
      // ignore
    }
    try {
      live.child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };
    // Synchronous native child SIGKILL deadline outside Effect runtime.
    // @effect-diagnostics-next-line globalTimers:off
    const killTimer = setTimeout(() => {
      try {
        live.child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish();
    }, 1_000);
    killTimer.unref?.();
    void live.closed.then(finish);
  });
}

export const make = Effect.fn("makeNativeProcessMonitor")(function* (
  options?: NativeProcessMonitorOptions,
) {
  const sampleTimeoutMs = Math.max(100, options?.sampleTimeoutMs ?? SAMPLE_TIMEOUT_MS);
  const restartCooldownMs = Math.max(0, options?.restartCooldownMs ?? RESTART_COOLDOWN_MS);
  const semaphore = yield* Semaphore.make(1);

  let binaryPath: string | null | undefined;
  let liveChild: LiveMonitorChild | null = null;
  let retryAfterMs = 0;
  let closed = false;

  const ensureChild = (): LiveMonitorChild | null => {
    if (closed) return null;
    if (liveChild && !liveChild.dead) return liveChild;
    // Synchronous cooldown wall-clock read inside native child spawner.
    // @effect-diagnostics-next-line globalDate:off
    const now = Date.now();
    if (now < retryAfterMs) return null;

    if (binaryPath === undefined) {
      binaryPath = resolveVerifiedNativeProcessMonitorPath(
        options?.candidatePath !== undefined ? { candidatePath: options.candidatePath } : undefined,
      );
    }
    if (!binaryPath) return null;

    let child: ChildProcessByStdio<Writable, Readable, null>;
    try {
      child = spawn(binaryPath, [], {
        stdio: ["pipe", "pipe", "ignore"],
        shell: false,
        windowsHide: true,
      });
    } catch {
      // Synchronous cooldown wall-clock read inside native child spawn catch.
      // @effect-diagnostics-next-line globalDate:off
      retryAfterMs = Date.now() + restartCooldownMs;
      return null;
    }

    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const live: LiveMonitorChild = {
      child,
      closed: closedPromise,
      dead: false,
      buffer: "",
      pending: null,
    };

    const failLive = () => {
      live.dead = true;
      if (liveChild === live) {
        liveChild = null;
        // Synchronous cooldown wall-clock read inside native child lifecycle callback.
        // @effect-diagnostics-next-line globalDate:off
        retryAfterMs = Date.now() + restartCooldownMs;
      }
      if (live.pending) {
        const pending = live.pending;
        live.pending = null;
        clearTimeout(pending.timer);
        pending.resolve(null);
      }
    };

    child.once("error", failLive);
    child.once("close", () => {
      failLive();
      resolveClosed();
    });
    child.stdin.on("error", failLive);
    child.stdout.setEncoding("utf8");
    child.stdout.on("error", failLive);
    child.stdout.on("data", (chunk: string) => {
      if (live.dead) return;
      live.buffer += chunk;
      if (Buffer.byteLength(live.buffer, "utf8") > MAX_RESPONSE_LINE_BYTES) {
        void retireLiveChild(live);
        failLive();
        return;
      }
      const nlIndex = live.buffer.indexOf("\n");
      if (nlIndex < 0) return;
      const line = live.buffer.slice(0, nlIndex).trim();
      live.buffer = live.buffer.slice(nlIndex + 1);
      const pending = live.pending;
      if (!pending) return;
      live.pending = null;
      clearTimeout(pending.timer);
      try {
        const parsed = decodeSampleResponse(line);
        pending.resolve(normalizeRows(parsed.rows));
      } catch {
        void retireLiveChild(live);
        failLive();
        pending.resolve(null);
      }
    });

    liveChild = live;
    return live;
  };

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      closed = true;
      const current = liveChild;
      liveChild = null;
      if (current) {
        await retireLiveChild(current);
      }
    }),
  );

  const sampleRows: NativeProcessMonitorShape["sampleRows"] = (rootPid) =>
    semaphore.withPermits(1)(
      Effect.promise(async () => {
        const live = ensureChild();
        if (!live) return Option.none();
        const rows = await new Promise<ReadonlyArray<ProcessRow> | null>((resolve) => {
          // Native child IPC response timeout bounded to this single sample request.
          // @effect-diagnostics-next-line globalTimers:off
          const timer = setTimeout(() => {
            if (live.pending) {
              live.pending = null;
            }
            if (liveChild === live) {
              liveChild = null;
              // Synchronous cooldown wall-clock read inside native sample timeout callback.
              // @effect-diagnostics-next-line globalDate:off
              retryAfterMs = Date.now() + restartCooldownMs;
            }
            void retireLiveChild(live);
            resolve(null);
          }, sampleTimeoutMs);
          timer.unref?.();
          live.pending = { resolve, timer };
          try {
            live.child.stdin.write(`${JSON.stringify({ rootPid })}\n`);
          } catch {
            if (live.pending) {
              clearTimeout(live.pending.timer);
              live.pending = null;
            }
            if (liveChild === live) {
              liveChild = null;
              // Synchronous cooldown wall-clock read inside native sample write failure handler.
              // @effect-diagnostics-next-line globalDate:off
              retryAfterMs = Date.now() + restartCooldownMs;
            }
            void retireLiveChild(live);
            resolve(null);
          }
        });
        return rows === null ? Option.none() : Option.some(rows);
      }),
    );

  return NativeProcessMonitor.of({ sampleRows });
});

export const layer = Layer.effect(NativeProcessMonitor, make());
