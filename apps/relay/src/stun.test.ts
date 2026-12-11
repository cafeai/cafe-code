// @effect-diagnostics nodeBuiltinImport:off
import * as dgram from "node:dgram";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { handleStunBinding, startStunServer } from "./stun.ts";

function buildBindingRequest(transactionId: Uint8Array): Uint8Array {
  const packet = new Uint8Array(20);
  const view = new DataView(packet.buffer);
  view.setUint16(0, 0x0001);
  view.setUint16(2, 0);
  view.setUint32(4, 0x2112a442);
  packet.set(transactionId.subarray(0, 12), 8);
  return packet;
}

function decodeXorMappedAddress(response: Uint8Array, expectedTx: Uint8Array) {
  const view = new DataView(response.buffer, response.byteOffset, response.byteLength);
  expect(view.getUint16(0)).toBe(0x0101);
  expect(view.getUint32(4)).toBe(0x2112a442);
  expect(response.subarray(8, 20)).toEqual(expectedTx);
  expect(view.getUint16(20)).toBe(0x0020);
  const family = response[25]!;
  const port = view.getUint16(26) ^ 0x2112;
  if (family === 0x01) {
    const octets = [0, 1, 2, 3].map((i) => response[28 + i]! ^ response[4 + i]!);
    return { family: 4 as const, address: octets.join("."), port };
  }
  expect(family).toBe(0x02);
  const addrBytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    addrBytes[i] = response[28 + i]! ^ response[4 + i]!;
  }
  const addrView = new DataView(addrBytes.buffer);
  const words: string[] = [];
  for (let i = 0; i < 8; i++) {
    words.push(addrView.getUint16(i * 2).toString(16));
  }
  return { family: 6 as const, address: words.join(":"), port };
}

describe("STUN Binding responder", () => {
  it("encodes valid IPv4, IPv4-mapped, and IPv6 XOR-MAPPED-ADDRESS replies and drops malformed inputs", () => {
    const tx = new Uint8Array(randomBytes(12));
    const req = buildBindingRequest(tx);

    const v4 = handleStunBinding(req, "192.0.2.44", 54321);
    expect(v4?.byteLength).toBe(32);
    expect(decodeXorMappedAddress(v4!, tx)).toEqual({
      family: 4,
      address: "192.0.2.44",
      port: 54321,
    });

    const v4Mapped = handleStunBinding(req, "::ffff:198.51.100.7", 40000);
    expect(v4Mapped?.byteLength).toBe(32);
    expect(decodeXorMappedAddress(v4Mapped!, tx)).toEqual({
      family: 4,
      address: "198.51.100.7",
      port: 40000,
    });

    const v6 = handleStunBinding(req, "2001:db8::1", 61234);
    expect(v6?.byteLength).toBe(44);
    expect(decodeXorMappedAddress(v6!, tx)).toEqual({
      family: 6,
      address: "2001:db8:0:0:0:0:0:1",
      port: 61234,
    });

    // Wrong magic cookie / truncated / non-binding / mismatched attribute length
    const badCookie = req.slice();
    badCookie[4] = 0x00;
    expect(handleStunBinding(badCookie, "127.0.0.1", 1234)).toBeUndefined();
    expect(handleStunBinding(req.subarray(0, 19), "127.0.0.1", 1234)).toBeUndefined();
    const badType = req.slice();
    badType[1] = 0x02;
    expect(handleStunBinding(badType, "127.0.0.1", 1234)).toBeUndefined();
    const badLength = req.slice();
    badLength[3] = 4;
    expect(handleStunBinding(badLength, "127.0.0.1", 1234)).toBeUndefined();
  });

  it("responds to real UDP Binding requests, enforces rate limits, and joins socket close", async () => {
    let fakeNow = 1_000_000;
    const stun = await startStunServer({
      host: "127.0.0.1",
      port: 0,
      now: () => fakeNow,
    });
    const client = dgram.createSocket("udp4");
    const clientClosed = new Promise<void>((resolve) => {
      client.once("close", resolve);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        client.once("error", reject);
        client.bind(0, "127.0.0.1", () => resolve());
      });
      const localPort = client.address().port;
      const tx = new Uint8Array(randomBytes(12));
      const req = buildBindingRequest(tx);

      const response = await new Promise<Uint8Array>((resolve, reject) => {
        client.once("message", (msg) => resolve(new Uint8Array(msg)));
        client.send(req, stun.port, "127.0.0.1", (error) => {
          if (error) reject(error);
        });
      });
      expect(decodeXorMappedAddress(response, tx)).toEqual({
        family: 4,
        address: "127.0.0.1",
        port: localPort,
      });

      // Send a malformed packet before exhausting the rate limit.
      await new Promise<void>((resolve, reject) => {
        client.send(new Uint8Array([1, 2, 3]), stun.port, "127.0.0.1", (error) =>
          error ? reject(error) : resolve(),
        );
      });
      for (let attempt = 0; attempt < 20; attempt++) {
        if (stun.stats().droppedMalformed === 1) break;
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(stun.stats().droppedMalformed).toBe(1);

      // Exceed per-prefix burst capacity (64 in native AdmissionLimiter) with frozen clock.
      let replies = 0;
      client.on("message", () => {
        replies++;
      });
      for (let i = 0; i < 80; i++) {
        await new Promise<void>((resolve, reject) => {
          client.send(req, stun.port, "127.0.0.1", (error) => (error ? reject(error) : resolve()));
        });
      }
      for (let attempt = 0; attempt < 20; attempt++) {
        const s = stun.stats();
        if (s.droppedRateLimit > 0) break;
        await new Promise((resolve) => setImmediate(resolve));
      }
      const stats = stun.stats();
      expect(stats.responded).toBeGreaterThanOrEqual(63);
      expect(stats.responded).toBeLessThanOrEqual(65);
      expect(stats.droppedRateLimit).toBeGreaterThan(0);
      expect(stats.droppedMalformed).toBe(1);
      expect(replies).toBeLessThan(80);
    } finally {
      client.close();
      await clientClosed;
      await stun.close();
      await stun.close(); // idempotent close
    }
  });

  it("rejects promptly without hanging when UDP bind fails on a busy port", async () => {
    const first = await startStunServer({ host: "127.0.0.1", port: 0 });
    try {
      await expect(startStunServer({ host: "127.0.0.1", port: first.port })).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
    } finally {
      await first.close();
    }
  });
});
