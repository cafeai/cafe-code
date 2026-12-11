// @effect-diagnostics nodeBuiltinImport:off
// Stateless RFC 5389 UDP STUN Binding responder with bounded per-prefix admission.
import * as dgram from "node:dgram";
import { isIP, SocketAddress } from "node:net";
import { AdmissionLimiter } from "@cafecode/relay";
import { deferred } from "@cafecode/relay/deferred";
import { RelayError, requireRelay } from "@cafecode/relay/errors";
import { epochNow } from "@cafecode/relay/lifetime";
import { peerPrefix } from "./peer.ts";

const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_SUCCESS = 0x0101;
const STUN_MAGIC_COOKIE = 0x2112a442;
const ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const MAX_STUN_REQUEST_BYTES = 576;

function parseRemoteAddressBytes(address: string): Uint8Array | undefined {
  if (!address || address.length > 64 || address.includes("%")) return undefined;
  const family = isIP(address);
  if (family !== 4 && family !== 6) return undefined;
  let canonical: string;
  try {
    canonical = new SocketAddress({
      address,
      port: 0,
      family: family === 6 ? "ipv6" : "ipv4",
    }).address;
  } catch {
    return undefined;
  }
  const normalized = canonical.startsWith("::ffff:") ? canonical.slice(7) : canonical;
  const normalizedFamily = isIP(normalized);
  if (normalizedFamily === 4) {
    const parts = normalized.split(".");
    if (parts.length !== 4) return undefined;
    const out = new Uint8Array(4);
    for (let i = 0; i < 4; i++) {
      const n = Number(parts[i]);
      if (!Number.isInteger(n) || n < 0 || n > 255) return undefined;
      out[i] = n;
    }
    return out;
  }
  if (normalizedFamily === 6) {
    const halves = normalized.split("::");
    if (halves.length > 2) return undefined;
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
    if (missing < 0 || left.length + missing + right.length !== 8) return undefined;
    const words =
      halves.length === 2 ? [...left, ...Array<string>(missing).fill("0"), ...right] : left;
    const out = new Uint8Array(16);
    const view = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) {
      const value = Number.parseInt(words[i]!, 16);
      if (!Number.isInteger(value) || value < 0 || value > 0xffff) return undefined;
      view.setUint16(i * 2, value);
    }
    return out;
  }
  return undefined;
}

export function handleStunBinding(
  packet: Uint8Array,
  remoteAddress: string,
  remotePort: number,
): Uint8Array | undefined {
  if (packet.byteLength < 20 || packet.byteLength > MAX_STUN_REQUEST_BYTES) return undefined;
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65_535) return undefined;
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const messageType = view.getUint16(0);
  const messageLength = view.getUint16(2);
  const cookie = view.getUint32(4);
  if (
    messageType !== STUN_BINDING_REQUEST ||
    cookie !== STUN_MAGIC_COOKIE ||
    messageLength % 4 !== 0 ||
    20 + messageLength !== packet.byteLength
  ) {
    return undefined;
  }
  const addrBytes = parseRemoteAddressBytes(remoteAddress);
  if (!addrBytes) return undefined;

  const isIpv4 = addrBytes.byteLength === 4;
  const attrPayloadLen = isIpv4 ? 8 : 20;
  const response = new Uint8Array(20 + 4 + attrPayloadLen);
  const out = new DataView(response.buffer);
  out.setUint16(0, STUN_BINDING_SUCCESS);
  out.setUint16(2, 4 + attrPayloadLen);
  out.setUint32(4, STUN_MAGIC_COOKIE);
  response.set(packet.subarray(8, 20), 8);

  out.setUint16(20, ATTR_XOR_MAPPED_ADDRESS);
  out.setUint16(22, attrPayloadLen);
  response[24] = 0;
  response[25] = isIpv4 ? 0x01 : 0x02;
  out.setUint16(26, remotePort ^ (STUN_MAGIC_COOKIE >>> 16));
  for (let i = 0; i < addrBytes.byteLength; i++) {
    response[28 + i] = addrBytes[i]! ^ response[4 + i]!;
  }
  return response;
}

export interface StunServerOptions {
  readonly host: string;
  readonly port: number;
  readonly now?: () => number;
}

export interface StunServer {
  readonly port: number;
  readonly close: () => Promise<void>;
  readonly stats: () => {
    readonly responded: number;
    readonly droppedMalformed: number;
    readonly droppedRateLimit: number;
  };
}

export async function startStunServer(options: StunServerOptions): Promise<StunServer> {
  const family = isIP(options.host);
  requireRelay(family === 4 || family === 6);
  requireRelay(Number.isInteger(options.port) && options.port >= 0 && options.port <= 65_535);
  const now = options.now ?? epochNow;
  const limiter = new AdmissionLimiter(now(), "native");
  const socket = dgram.createSocket(
    options.host === "::"
      ? { type: "udp6", ipv6Only: false }
      : family === 6
        ? { type: "udp6", ipv6Only: true }
        : { type: "udp4" },
  );

  const closedDeferred = deferred<void>();
  let nativeClosed = false;
  let closing: Promise<void> | undefined;
  let active = true;
  let responded = 0;
  let droppedMalformed = 0;
  let droppedRateLimit = 0;

  socket.on("error", () => {});
  socket.once("close", () => {
    nativeClosed = true;
    closedDeferred.resolve();
  });

  socket.on("message", (msg, rinfo) => {
    if (!active) return;
    let prefix: string;
    try {
      prefix = peerPrefix(rinfo.address);
    } catch {
      droppedMalformed++;
      return;
    }
    if (!limiter.admit(prefix, now())) {
      droppedRateLimit++;
      return;
    }
    const reply = handleStunBinding(msg, rinfo.address, rinfo.port);
    if (!reply) {
      droppedMalformed++;
      return;
    }
    try {
      socket.send(reply, rinfo.port, rinfo.address, (error) => {
        if (!error) responded++;
      });
    } catch {
      /* Ignore transient send errors on a closing socket. */
    }
  });

  const close = (): Promise<void> => {
    if (closing) return closing;
    active = false;
    closing = (async () => {
      if (!nativeClosed) {
        try {
          socket.close();
        } catch {
          // If bind() failed before running, Node never emits "close".
          nativeClosed = true;
          closedDeferred.resolve();
        }
      }
      await closedDeferred.promise;
    })();
    return closing;
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = () => {
        socket.off("listening", onListening);
        reject(new RelayError("UNAVAILABLE"));
      };
      const onListening = () => {
        socket.off("error", onError);
        resolve();
      };
      socket.once("error", onError);
      socket.once("listening", onListening);
      socket.bind(options.port, options.host);
    });
    const address = socket.address();
    return {
      port: address.port,
      close,
      stats: () => ({ responded, droppedMalformed, droppedRateLimit }),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
