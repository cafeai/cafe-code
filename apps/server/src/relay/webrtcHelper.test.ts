// Test fixture creates real executable scripts, symlinks, and chmod modes on local tmpfs.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  clearWebRtcHelperProbeCacheForTests,
  resolveVerifiedWebRtcHelperPath,
  WebRtcHelperClient,
} from "./webrtcHelper.ts";

// Windows cannot execute a shebang directly. Supply its interpreter only
// for the exact test scripts registered below. Keep real process handles,
// pipes, probe results, arguments and shutdown behavior. In particular, the
// compiled native helper must still pass its own unmodified executable probe.
const fixtureScripts = vi.hoisted(() => new Set<string>());
vi.mock("node:child_process", async (importOriginal) => {
  const native = await importOriginal<typeof import("node:child_process")>();
  if (process.platform !== "win32") return native;

  function launch(command: string, args: readonly string[]): [string, readonly string[]] {
    return fixtureScripts.has(command) ? [process.execPath, [command, ...args]] : [command, args];
  }
  return {
    ...native,
    spawnSync: (
      command: string,
      args: readonly string[],
      options: import("node:child_process").SpawnSyncOptions,
    ) => native.spawnSync(...launch(command, args), options),
    spawn: (
      command: string,
      args: readonly string[],
      options: import("node:child_process").SpawnOptions,
    ) => native.spawn(...launch(command, args), options),
  };
});

function writeExecutableScript(dir: string, name: string, source: string): string {
  const filePath = join(dir, process.platform === "win32" ? name + ".cjs" : name);
  writeFileSync(filePath, `#!${process.execPath}\n${source}`, { mode: 0o755 });
  chmodSync(filePath, 0o755);
  if (process.platform === "win32") fixtureScripts.add(filePath);
  return filePath;
}

describe("WebRtcHelperClient", () => {
  const tempDirs: string[] = [];
  const clients: WebRtcHelperClient[] = [];
  let nativeHelperRoot: string | undefined;
  let compiledBinary: string | null = null;

  // A cold release build with LTO can exceed two minutes even on macOS.
  // Let the native builder enforce its own ten-minute Cargo limit and allow
  // setup time for toolchain discovery and publication. Keep the individual
  // probe, IPC and shutdown test deadlines independent of compilation.
  const buildSetupTimeoutMs = 10 * 60_000 + 30_000;
  beforeAll(async () => {
    nativeHelperRoot = mkdtempSync(join(tmpdir(), "cafe-webrtc-helper-test-"));
    const outputPath = join(
      nativeHelperRoot,
      process.platform === "win32" ? "cafe-webrtc-helper.exe" : "cafe-webrtc-helper",
    );
    const { ensureNativeWebRtcHelper } =
      await import("../../scripts/build-native-webrtc-helper.mjs");
    compiledBinary = ensureNativeWebRtcHelper({ outputPath, optional: false });
  }, buildSetupTimeoutMs);

  afterAll(() => {
    clearWebRtcHelperProbeCacheForTests();
    if (nativeHelperRoot) {
      rmSync(nativeHelperRoot, { recursive: true, force: true });
      nativeHelperRoot = undefined;
    }
  });

  afterEach(async () => {
    clearWebRtcHelperProbeCacheForTests();
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    fixtureScripts.clear();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies executable identity, probe stdout, and rejects symlinks or bad modes", () => {
    const dir = mkdtempSync(join(tmpdir(), "cafe-webrtc-probe-"));
    tempDirs.push(dir);

    const goodPath = writeExecutableScript(
      dir,
      "good-helper",
      `if (process.argv.includes("--probe")) { process.stdout.write("cafe-webrtc-helper-v1\\n"); process.exit(0); }\nsetTimeout(() => {}, 1000);\n`,
    );
    expect(resolveVerifiedWebRtcHelperPath({ candidatePath: goodPath })).toBe(goodPath);

    if (process.platform !== "win32") {
      const linkPath = join(dir, "link-helper");
      symlinkSync(goodPath, linkPath);
      expect(resolveVerifiedWebRtcHelperPath({ candidatePath: linkPath })).toBeNull();

      chmodSync(goodPath, 0o777);
      clearWebRtcHelperProbeCacheForTests();
      expect(resolveVerifiedWebRtcHelperPath({ candidatePath: goodPath })).toBeNull();
    }

    const badProbe = writeExecutableScript(
      dir,
      "bad-probe",
      `process.stdout.write("wrong-version\\n");`,
    );
    expect(resolveVerifiedWebRtcHelperPath({ candidatePath: badProbe })).toBeNull();
  });

  it("probes the built native cafe-webrtc-helper binary and cleanly rejects invalid SDP", async () => {
    expect(compiledBinary).not.toBeNull();
    const verified = resolveVerifiedWebRtcHelperPath({ candidatePath: compiledBinary! });
    if (!verified) {
      throw new Error("Expected compiled cafe-webrtc-helper binary to verify cleanly.");
    }

    const client = new WebRtcHelperClient({ candidatePath: verified });
    clients.push(client);
    expect(client.hasVerifiedBinary()).toBe(true);

    const peer = client.createPeer({
      stunUrls: [],
      offerSdp: "v=0\r\ninvalid-sdp\r\n",
    });
    await expect(peer.answerSdp).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await client.close();
  });

  it("buffers early data until onMessage attaches and clears bufferedAmount on OP_DC_DRAIN", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cafe-webrtc-ipc-"));
    tempDirs.push(dir);

    const script = writeExecutableScript(
      dir,
      "mock-helper",
      `
if (process.argv.includes("--probe")) {
  process.stdout.write("cafe-webrtc-helper-v1\\n");
  process.exit(0);
}
function enc(opcode, peerId, payload) {
  const b = Buffer.allocUnsafe(9 + payload.byteLength);
  b.writeUInt32BE(payload.byteLength >>> 0, 0);
  b[4] = opcode;
  b.writeUInt32BE(peerId >>> 0, 5);
  b.set(payload, 9);
  return b;
}
let buf = Buffer.alloc(0);
let sentEcho = false;
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.byteLength >= 9) {
    const len = buf.readUInt32BE(0);
    if (buf.byteLength < 9 + len) break;
    const op = buf[4];
    const peerId = buf.readUInt32BE(5);
    const payload = buf.subarray(9, 9 + len);
    buf = buf.subarray(9 + len);
    if (op === 1) {
      const answer = Buffer.from(JSON.stringify({ answerSdp: "v=0\\r\\na=mid:0\\r\\n" }));
      const cand = Buffer.from(JSON.stringify({ candidate: "candidate:1 1 udp 1 127.0.0.1 9999 typ host", sdpMid: "0", sdpMLineIndex: 0 }));
      const early = Buffer.from([1, 2, 3, 4]);
      process.stdout.write(Buffer.concat([
        enc(2, peerId, answer),
        enc(4, peerId, cand),
        enc(5, peerId, Buffer.alloc(0)),
        enc(6, peerId, Buffer.alloc(0)),
        enc(7, peerId, early),
      ]));
    } else if (op === 7 && !sentEcho) {
      sentEcho = true;
      process.stdout.write(enc(7, peerId, Buffer.from([payload[0] ^ 0xff])));
      process.stdout.write(enc(8, peerId, Buffer.alloc(0)));
    } else if (op === 9) {
      process.stdout.write(enc(9, peerId, Buffer.alloc(0)));
    }
  }
});
`,
    );

    const client = new WebRtcHelperClient({ candidatePath: script, idleShutdownMs: 5_000 });
    clients.push(client);

    const candidates: string[] = [];
    let gatheringDone = false;
    const peer = client.createPeer({
      stunUrls: ["stun:relay.example:3478"],
      offerSdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\n",
    });
    peer.onLocalCandidate((c) => candidates.push(c.candidate));
    peer.onLocalGatheringComplete(() => {
      gatheringDone = true;
    });

    expect(await peer.answerSdp).toContain("a=mid:0");
    await peer.opened;
    expect(candidates).toHaveLength(1);
    expect(gatheringDone).toBe(true);

    // Yield a macrotask to confirm OP_DC_DATA arrived before onMessage was registered.
    await delay(10);
    const received: Uint8Array[] = [];
    let drained = false;
    peer.channel.onDrain(() => {
      drained = true;
    });
    peer.channel.onMessage((bytes) => {
      received.push(bytes);
    });
    expect(received).toHaveLength(1);
    expect([...received[0]!]).toEqual([1, 2, 3, 4]);

    expect(peer.channel.send(new Uint8Array([0x42]))).toBe(true);
    expect(peer.channel.bufferedAmount).toBe(1);
    await expect
      .poll(() => ({ count: received.length, drained, buffered: peer.channel.bufferedAmount }))
      .toEqual({ count: 2, drained: true, buffered: 0 });
    expect([...received[1]!]).toEqual([0x42 ^ 0xff]);

    await client.close();
  });

  it("applies crash cooldown on unexpected exit and bypasses cooldown on clean idle shutdown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cafe-webrtc-lifecycle-"));
    tempDirs.push(dir);

    const crashScript = writeExecutableScript(
      dir,
      "crash-helper",
      `
if (process.argv.includes("--probe")) {
  process.stdout.write("cafe-webrtc-helper-v1\\n");
  process.exit(0);
}
process.exit(1);
`,
    );

    const crashing = new WebRtcHelperClient({
      candidatePath: crashScript,
      restartCooldownMs: 120,
      idleShutdownMs: 5_000,
    });
    clients.push(crashing);

    const first = crashing.createPeer({ stunUrls: [], offerSdp: "v=0\r\n" });
    await expect(first.answerSdp).rejects.toMatchObject({ code: "UNAVAILABLE" });
    // Wait briefly so close handler marks crash cooldown.
    await delay(30);
    expect(() => crashing.createPeer({ stunUrls: [], offerSdp: "v=0\r\n" })).toThrow();

    await delay(130);
    const afterCooldown = crashing.createPeer({ stunUrls: [], offerSdp: "v=0\r\n" });
    await expect(afterCooldown.answerSdp).rejects.toMatchObject({ code: "UNAVAILABLE" });

    const idleScript = writeExecutableScript(
      dir,
      "idle-helper",
      `
if (process.argv.includes("--probe")) {
  process.stdout.write("cafe-webrtc-helper-v1\\n");
  process.exit(0);
}
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.byteLength >= 9) {
    const len = buf.readUInt32BE(0);
    if (buf.byteLength < 9 + len) break;
    const op = buf[4];
    const peerId = buf.readUInt32BE(5);
    buf = buf.subarray(9 + len);
    if (op === 1) {
      const b = Buffer.from(JSON.stringify({ answerSdp: "v=0\\r\\n" }));
      const f = Buffer.allocUnsafe(9 + b.byteLength);
      f.writeUInt32BE(b.byteLength, 0);
      f[4] = 2;
      f.writeUInt32BE(peerId, 5);
      f.set(b, 9);
      process.stdout.write(f);
    }
  }
});
`,
    );

    const idleClient = new WebRtcHelperClient({
      candidatePath: idleScript,
      restartCooldownMs: 5_000,
      idleShutdownMs: 40,
    });
    clients.push(idleClient);

    const p1 = idleClient.createPeer({ stunUrls: [], offerSdp: "v=0\r\n" });
    expect(await p1.answerSdp).toBe("v=0\r\n");
    p1.close();
    // Wait longer than idleShutdownMs (40ms), well below restartCooldownMs (5000ms).
    await delay(90);
    const p2 = idleClient.createPeer({ stunUrls: [], offerSdp: "v=0\r\n" });
    expect(await p2.answerSdp).toBe("v=0\r\n");
    await idleClient.close();
  });
});
