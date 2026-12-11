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
import {
  RELAY_DIRECT_HIGH_WATER_BYTES,
  type DirectDataChannel,
} from "@cafecode/relay/directCircuit";
import { RelayError } from "@cafecode/relay/errors";
import { RELAY_P2P_LIMITS } from "@cafecode/relay/p2p";
import * as Schema from "effect/Schema";

const MAX_WEBRTC_HELPER_BYTES = 32 * 1024 * 1024;
const MAX_SOURCE_RECEIPT_BYTES = 64 * 1024;
const MAX_PROBE_CACHE_ENTRIES = 64;
const MAX_FRAME_PAYLOAD = 24_576;
const MAX_STDOUT_BUFFER_BYTES = 512 * 1024;
const MAX_DC_PAYLOAD_BYTES = 16_384;
const MAX_PEERS = 16;
const MAX_EARLY_DC_CHUNKS = 64;
const MAX_EARLY_DC_BYTES = 512 * 1024;
const FRAME_HEADER_BYTES = 9;

const OP_CREATE_PEER = 1;
const OP_ANSWER_SDP = 2;
const OP_ADD_ICE = 3;
const OP_LOCAL_ICE = 4;
const OP_LOCAL_ICE_DONE = 5;
const OP_PEER_OPEN = 6;
const OP_DC_DATA = 7;
const OP_DC_DRAIN = 8;
const OP_CLOSE_PEER = 9;

const PROBE_EXPECTED_STDOUT = "cafe-webrtc-helper-v1\n";
const PROBE_TIMEOUT_MS = 2_000;
const DEFAULT_RESTART_COOLDOWN_MS = 30_000;
const DEFAULT_IDLE_SHUTDOWN_MS = 60_000;
const ASAR_SEGMENT = /\.asar([/\\])/;
const SOURCE_DEBUG_RECEIPT_NAME = "bin.mjs.debug-profile.json";

const probeCache = new Map<string, boolean>();

const AnswerSdpSchema = Schema.Struct({
  answerSdp: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(RELAY_P2P_LIMITS.maxSdpBytes),
  ),
});
const decodeAnswerSdp = Schema.decodeUnknownSync(Schema.fromJsonString(AnswerSdpSchema));

const IceCandidateSchema = Schema.Struct({
  candidate: Schema.String.check(Schema.isMaxLength(RELAY_P2P_LIMITS.maxCandidateBytes)),
  sdpMid: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  sdpMLineIndex: Schema.NullOr(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(16),
    ),
  ),
});
const decodeIceCandidate = Schema.decodeUnknownSync(Schema.fromJsonString(IceCandidateSchema));

export interface WebRtcCandidateInit {
  readonly candidate: string;
  readonly sdpMid: string | null;
  readonly sdpMLineIndex: number | null;
}

export interface WebRtcPeerRequest {
  readonly stunUrls: readonly string[];
  readonly offerSdp: string;
}

export interface WebRtcPeerSession {
  readonly peerId: number;
  readonly answerSdp: Promise<string>;
  readonly channel: DirectDataChannel;
  readonly opened: Promise<void>;
  onLocalCandidate(listener: (candidate: WebRtcCandidateInit) => void): void;
  onLocalGatheringComplete(listener: () => void): void;
  addRemoteCandidate(candidate: WebRtcCandidateInit): void;
  close(): void;
}

export interface WebRtcHelperClientOptions {
  readonly candidatePath?: string;
  readonly restartCooldownMs?: number;
  readonly idleShutdownMs?: number;
}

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
    matching.bytes > MAX_WEBRTC_HELPER_BYTES ||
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
  return platform === "win32" ? "cafe-webrtc-helper.exe" : "cafe-webrtc-helper";
}

function defaultWebRtcHelperCandidate(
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

export function clearWebRtcHelperProbeCacheForTests(): void {
  probeCache.clear();
}

export function resolveVerifiedWebRtcHelperPath(options?: {
  readonly candidatePath?: string;
  readonly platform?: NodeJS.Platform;
}): string | null {
  const platform = options?.platform ?? process.platform;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") return null;
  const candidate =
    options?.candidatePath ?? defaultWebRtcHelperCandidate(import.meta.url, platform);
  if (!candidate || ASAR_SEGMENT.test(candidate)) return null;

  let info: BigIntStats;
  try {
    info = lstatSync(candidate, { bigint: true });
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.size <= 0n ||
      info.size > BigInt(MAX_WEBRTC_HELPER_BYTES)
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

function encodeFrame(opcode: number, peerId: number, payload: Uint8Array): Buffer {
  if (payload.byteLength > MAX_FRAME_PAYLOAD) {
    throw new RelayError("PROTOCOL_ERROR");
  }
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.byteLength);
  frame.writeUInt32BE(payload.byteLength >>> 0, 0);
  frame[4] = opcode & 0xff;
  frame.writeUInt32BE(peerId >>> 0, 5);
  if (payload.byteLength > 0) {
    frame.set(payload, FRAME_HEADER_BYTES);
  }
  return frame;
}

function retireLiveChild(live: LiveHelperChild, expectedExit: boolean): Promise<void> {
  if (!live.dead) {
    live.dead = true;
    live.expectedExit = expectedExit;
    try {
      live.child.stdin.end();
    } catch {
      /* Stdin close may already be complete. */
    }
    try {
      live.child.kill("SIGTERM");
    } catch {
      /* Child may already have exited. */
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
        /* Child may already have exited. */
      }
      finish();
    }, 1_000);
    killTimer.unref?.();
    void live.closed.then(finish);
  });
}

interface LiveHelperChild {
  readonly child: ChildProcessByStdio<Writable, Readable, null>;
  readonly closed: Promise<void>;
  dead: boolean;
  expectedExit: boolean;
  rxBuffer: Buffer;
}

interface PeerState {
  readonly peerId: number;
  readonly answerSdp: Promise<string>;
  readonly resolveAnswer: (sdp: string) => void;
  readonly rejectAnswer: (err: Error) => void;
  readonly opened: Promise<void>;
  readonly resolveOpened: () => void;
  readonly rejectOpened: (err: Error) => void;
  readonly channel: DirectDataChannel;
  readonly bufferedCandidates: WebRtcCandidateInit[];
  readonly earlyData: Uint8Array[];
  earlyDataBytes: number;
  answered: boolean;
  isOpen: boolean;
  closed: boolean;
  closeNotified: boolean;
  gatheringDone: boolean;
  bufferedAmount: number;
  remoteCandidates: number;
  localCandidates: number;
  candidateListener: ((candidate: WebRtcCandidateInit) => void) | undefined;
  gatheringListener: (() => void) | undefined;
  messageListener: ((bytes: Uint8Array) => void) | undefined;
  drainListener: (() => void) | undefined;
  closeListener: (() => void) | undefined;
}

/**
 * Owns at most one verified native `cafe-webrtc-helper` child process,
 * multiplexed across up to 16 peers over stdin/stdout binary frames.
 */
export class WebRtcHelperClient {
  private readonly candidatePath: string | undefined;
  private readonly restartCooldownMs: number;
  private readonly idleShutdownMs: number;
  private readonly peers = new Map<number, PeerState>();
  private liveChild: LiveHelperChild | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private nextPeerId = 1;
  private retryAfterMs = 0;
  private closed = false;
  private closing: Promise<void> | undefined;

  constructor(options?: WebRtcHelperClientOptions) {
    this.candidatePath = options?.candidatePath;
    this.restartCooldownMs = Math.max(0, options?.restartCooldownMs ?? DEFAULT_RESTART_COOLDOWN_MS);
    this.idleShutdownMs = Math.max(0, options?.idleShutdownMs ?? DEFAULT_IDLE_SHUTDOWN_MS);
  }

  hasVerifiedBinary(): boolean {
    if (this.closed) return false;
    return (
      resolveVerifiedWebRtcHelperPath(
        this.candidatePath !== undefined ? { candidatePath: this.candidatePath } : undefined,
      ) !== null
    );
  }

  createPeer(request: WebRtcPeerRequest): WebRtcPeerSession {
    if (this.closed) throw new RelayError("UNAVAILABLE");
    if (
      request.offerSdp.length === 0 ||
      request.offerSdp.length > RELAY_P2P_LIMITS.maxSdpBytes ||
      request.stunUrls.length > RELAY_P2P_LIMITS.maxStunUrls
    ) {
      throw new RelayError("PROTOCOL_ERROR");
    }
    if (this.peers.size >= MAX_PEERS) {
      throw new RelayError("BUSY");
    }

    const createPayload = Buffer.from(
      JSON.stringify({
        stunUrls: [...request.stunUrls],
        offerSdp: request.offerSdp,
      }),
      "utf8",
    );
    if (createPayload.byteLength > MAX_FRAME_PAYLOAD) {
      throw new RelayError("PROTOCOL_ERROR");
    }

    const live = this.ensureChild();
    this.clearIdleTimer();
    const peerId = this.allocatePeerId();

    let resolveAnswer!: (sdp: string) => void;
    let rejectAnswer!: (err: Error) => void;
    const answerSdp = new Promise<string>((resolve, reject) => {
      resolveAnswer = resolve;
      rejectAnswer = reject;
    });
    void answerSdp.catch(() => {});

    let resolveOpened!: () => void;
    let rejectOpened!: (err: Error) => void;
    const opened = new Promise<void>((resolve, reject) => {
      resolveOpened = resolve;
      rejectOpened = reject;
    });
    void opened.catch(() => {});

    const sendChannelBytes = (bytes: Uint8Array): boolean => {
      if (
        peer.closed ||
        !peer.isOpen ||
        bytes.byteLength === 0 ||
        bytes.byteLength > MAX_DC_PAYLOAD_BYTES ||
        peer.bufferedAmount >= RELAY_DIRECT_HIGH_WATER_BYTES
      ) {
        return false;
      }
      if (!this.sendFrame(live, OP_DC_DATA, peerId, bytes)) {
        this.teardownPeer(peerId, false);
        return false;
      }
      peer.bufferedAmount += bytes.byteLength;
      return true;
    };

    const peer: PeerState = {
      peerId,
      answerSdp,
      resolveAnswer,
      rejectAnswer,
      opened,
      resolveOpened,
      rejectOpened,
      bufferedCandidates: [],
      earlyData: [],
      earlyDataBytes: 0,
      answered: false,
      isOpen: false,
      closed: false,
      closeNotified: false,
      gatheringDone: false,
      bufferedAmount: 0,
      remoteCandidates: 0,
      localCandidates: 0,
      candidateListener: undefined,
      gatheringListener: undefined,
      messageListener: undefined,
      drainListener: undefined,
      closeListener: undefined,
      channel: {
        get bufferedAmount() {
          return peer.bufferedAmount;
        },
        send: sendChannelBytes,
        onMessage: (listener) => {
          peer.messageListener = listener;
          if (peer.earlyData.length > 0 && !peer.closed) {
            const queued = peer.earlyData.splice(0);
            peer.earlyDataBytes = 0;
            for (const chunk of queued) {
              if (peer.closed) break;
              listener(chunk);
            }
          }
        },
        onDrain: (listener) => {
          peer.drainListener = listener;
        },
        onClose: (listener) => {
          peer.closeListener = listener;
          if (peer.closed && !peer.closeNotified) {
            peer.closeNotified = true;
            queueMicrotask(() => listener());
          }
        },
        close: () => {
          this.teardownPeer(peerId, true);
        },
      },
    };

    this.peers.set(peerId, peer);
    if (!this.sendFrame(live, OP_CREATE_PEER, peerId, createPayload)) {
      this.teardownPeer(peerId, false);
      throw new RelayError("UNAVAILABLE");
    }

    return {
      peerId,
      answerSdp,
      channel: peer.channel,
      opened,
      onLocalCandidate: (listener) => {
        peer.candidateListener = listener;
        if (peer.bufferedCandidates.length > 0 && !peer.closed) {
          const queued = peer.bufferedCandidates.splice(0);
          for (const candidate of queued) {
            if (peer.closed) break;
            listener(candidate);
          }
        }
      },
      onLocalGatheringComplete: (listener) => {
        peer.gatheringListener = listener;
        if (peer.gatheringDone && !peer.closed) {
          queueMicrotask(() => {
            if (!peer.closed) listener();
          });
        }
      },
      addRemoteCandidate: (candidate) => {
        if (peer.closed) return;
        if (
          candidate.candidate.length > RELAY_P2P_LIMITS.maxCandidateBytes ||
          peer.remoteCandidates >= RELAY_P2P_LIMITS.maxCandidates
        ) {
          this.teardownPeer(peerId, true);
          return;
        }
        peer.remoteCandidates += 1;
        const payload = Buffer.from(
          JSON.stringify({
            candidate: candidate.candidate,
            sdpMid: candidate.sdpMid,
            sdpMLineIndex: candidate.sdpMLineIndex,
          }),
          "utf8",
        );
        if (!this.sendFrame(live, OP_ADD_ICE, peerId, payload)) {
          this.teardownPeer(peerId, false);
        }
      },
      close: () => {
        this.teardownPeer(peerId, true);
      },
    };
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.clearIdleTimer();
    const job = (async () => {
      for (const peerId of [...this.peers.keys()]) {
        this.teardownPeer(peerId, false);
      }
      const live = this.liveChild;
      this.liveChild = null;
      if (live) {
        await retireLiveChild(live, true);
      }
    })();
    this.closing = job;
    return job;
  }

  private allocatePeerId(): number {
    for (let attempt = 0; attempt < 65_536; attempt++) {
      const id = this.nextPeerId;
      this.nextPeerId = id >= 0x7fff_fffe ? 1 : id + 1;
      if (!this.peers.has(id)) return id;
    }
    throw new RelayError("BUSY");
  }

  private ensureChild(): LiveHelperChild {
    if (this.closed) throw new RelayError("UNAVAILABLE");
    if (this.liveChild && !this.liveChild.dead) return this.liveChild;

    // Synchronous cooldown wall-clock read inside native child spawner.
    // @effect-diagnostics-next-line globalDate:off
    const now = Date.now();
    if (now < this.retryAfterMs) {
      throw new RelayError("UNAVAILABLE");
    }

    const binaryPath = resolveVerifiedWebRtcHelperPath(
      this.candidatePath !== undefined ? { candidatePath: this.candidatePath } : undefined,
    );
    if (!binaryPath) {
      throw new RelayError("UNAVAILABLE");
    }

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
      this.retryAfterMs = Date.now() + this.restartCooldownMs;
      throw new RelayError("UNAVAILABLE");
    }

    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const live: LiveHelperChild = {
      child,
      closed: closedPromise,
      dead: false,
      expectedExit: false,
      rxBuffer: Buffer.alloc(0),
    };

    const failLive = () => {
      const wasExpected = live.expectedExit;
      live.dead = true;
      live.rxBuffer = Buffer.alloc(0);
      if (this.liveChild === live) {
        this.liveChild = null;
        if (!wasExpected) {
          // Synchronous cooldown wall-clock read inside native child lifecycle callback.
          // @effect-diagnostics-next-line globalDate:off
          this.retryAfterMs = Date.now() + this.restartCooldownMs;
        }
      }
      this.clearIdleTimer();
      for (const peerId of [...this.peers.keys()]) {
        this.teardownPeer(peerId, false);
      }
    };

    child.once("error", failLive);
    child.once("close", () => {
      failLive();
      resolveClosed();
    });
    child.stdin.on("error", failLive);
    child.stdout.on("error", failLive);
    child.stdout.on("data", (chunk: Buffer) => {
      if (live.dead) return;
      if (live.rxBuffer.byteLength + chunk.byteLength > MAX_STDOUT_BUFFER_BYTES) {
        void retireLiveChild(live, false);
        failLive();
        return;
      }
      live.rxBuffer =
        live.rxBuffer.byteLength === 0 ? chunk : Buffer.concat([live.rxBuffer, chunk]);
      try {
        while (live.rxBuffer.byteLength >= FRAME_HEADER_BYTES && !live.dead) {
          const payloadLen = live.rxBuffer.readUInt32BE(0);
          if (payloadLen > MAX_FRAME_PAYLOAD) {
            throw new RelayError("PROTOCOL_ERROR");
          }
          const totalLen = FRAME_HEADER_BYTES + payloadLen;
          if (live.rxBuffer.byteLength < totalLen) break;
          const opcode = live.rxBuffer[4]!;
          const peerId = live.rxBuffer.readUInt32BE(5);
          const payload = live.rxBuffer.subarray(FRAME_HEADER_BYTES, totalLen);
          live.rxBuffer =
            live.rxBuffer.byteLength === totalLen
              ? Buffer.alloc(0)
              : Buffer.from(live.rxBuffer.subarray(totalLen));
          this.handleFrame(opcode, peerId, payload);
        }
      } catch {
        void retireLiveChild(live, false);
        failLive();
      }
    });

    this.liveChild = live;
    return live;
  }

  private handleFrame(opcode: number, peerId: number, payload: Buffer): void {
    const peer = this.peers.get(peerId);
    if (!peer || peer.closed) return;

    switch (opcode) {
      case OP_ANSWER_SDP: {
        if (peer.answered) {
          this.teardownPeer(peerId, true);
          return;
        }
        try {
          const parsed = decodeAnswerSdp(payload.toString("utf8"));
          peer.answered = true;
          peer.resolveAnswer(parsed.answerSdp);
        } catch {
          this.teardownPeer(peerId, true);
        }
        return;
      }
      case OP_LOCAL_ICE: {
        if (peer.localCandidates >= RELAY_P2P_LIMITS.maxCandidates) {
          this.teardownPeer(peerId, true);
          return;
        }
        try {
          const parsed = decodeIceCandidate(payload.toString("utf8"));
          peer.localCandidates += 1;
          if (peer.candidateListener) {
            peer.candidateListener(parsed);
          } else {
            peer.bufferedCandidates.push(parsed);
          }
        } catch {
          this.teardownPeer(peerId, true);
        }
        return;
      }
      case OP_LOCAL_ICE_DONE: {
        if (payload.byteLength !== 0) {
          this.teardownPeer(peerId, true);
          return;
        }
        peer.gatheringDone = true;
        peer.gatheringListener?.();
        return;
      }
      case OP_PEER_OPEN: {
        if (payload.byteLength !== 0) {
          this.teardownPeer(peerId, true);
          return;
        }
        if (!peer.isOpen) {
          peer.isOpen = true;
          peer.resolveOpened();
        }
        return;
      }
      case OP_DC_DATA: {
        if (!peer.isOpen || payload.byteLength === 0 || payload.byteLength > MAX_DC_PAYLOAD_BYTES) {
          this.teardownPeer(peerId, true);
          return;
        }
        const copy = new Uint8Array(payload);
        if (peer.messageListener) {
          peer.messageListener(copy);
        } else {
          if (
            peer.earlyData.length >= MAX_EARLY_DC_CHUNKS ||
            peer.earlyDataBytes + copy.byteLength > MAX_EARLY_DC_BYTES
          ) {
            this.teardownPeer(peerId, true);
            return;
          }
          peer.earlyData.push(copy);
          peer.earlyDataBytes += copy.byteLength;
        }
        return;
      }
      case OP_DC_DRAIN: {
        if (payload.byteLength !== 0) {
          this.teardownPeer(peerId, true);
          return;
        }
        peer.bufferedAmount = 0;
        peer.drainListener?.();
        return;
      }
      case OP_CLOSE_PEER: {
        this.teardownPeer(peerId, false);
        return;
      }
      default: {
        throw new RelayError("PROTOCOL_ERROR");
      }
    }
  }

  private sendFrame(
    live: LiveHelperChild,
    opcode: number,
    peerId: number,
    payload: Uint8Array,
  ): boolean {
    if (live.dead || live.child.stdin.destroyed || !live.child.stdin.writable) {
      return false;
    }
    try {
      const frame = encodeFrame(opcode, peerId, payload);
      live.child.stdin.write(frame);
      return true;
    } catch {
      return false;
    }
  }

  private teardownPeer(peerId: number, notifyHelper: boolean): void {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    this.peers.delete(peerId);
    if (!peer.closed) {
      peer.closed = true;
      peer.isOpen = false;
      peer.earlyData.length = 0;
      peer.earlyDataBytes = 0;
      peer.bufferedCandidates.length = 0;
      peer.rejectAnswer(new RelayError("UNAVAILABLE"));
      peer.rejectOpened(new RelayError("UNAVAILABLE"));
      if (notifyHelper && this.liveChild && !this.liveChild.dead) {
        this.sendFrame(this.liveChild, OP_CLOSE_PEER, peerId, Buffer.alloc(0));
      }
      if (peer.closeListener && !peer.closeNotified) {
        peer.closeNotified = true;
        peer.closeListener();
      }
    }
    if (!this.closed && this.peers.size === 0 && this.liveChild && !this.liveChild.dead) {
      this.scheduleIdleShutdown();
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleShutdown(): void {
    if (
      this.idleShutdownMs <= 0 ||
      this.idleTimer !== null ||
      !this.liveChild ||
      this.liveChild.dead
    ) {
      return;
    }
    // Synchronous idle helper shutdown deadline outside Effect runtime.
    // @effect-diagnostics-next-line globalTimers:off
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.peers.size === 0 && this.liveChild && !this.liveChild.dead) {
        const live = this.liveChild;
        this.liveChild = null;
        void retireLiveChild(live, true);
      }
    }, this.idleShutdownMs);
    this.idleTimer.unref?.();
  }
}
