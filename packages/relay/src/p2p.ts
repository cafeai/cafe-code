import * as Schema from "effect/Schema";
import { concatenate, decodeUtf8, utf8 } from "./bytes.ts";
import { isLoopbackHost, type NetworkDescriptor } from "./descriptor.ts";
import { parseRelayUrl, RelayError, requireRelay } from "./errors.ts";
import { RELAY_LIMITS } from "./limits.ts";
import { Id16, Id32, SafeCounter, canonicalBytes, readCanonical } from "./protocol.ts";
import type { RelayStream } from "./session.ts";

export const RELAY_P2P_SIGNAL_PATH = "/_cafe_relay/p2p/v1";
export const RELAY_P2P_PROTOCOL = "p2p-v1";
export const RELAY_P2P_CHANNEL_LABEL = "cafe-noise-v1";
export const RELAY_P2P_STUN_PORT = 3478;

export const RELAY_P2P_LIMITS = Object.freeze({
  handshakeMs: 10_000,
  maxSdpBytes: 16_384,
  maxCandidateBytes: 1_024,
  maxCandidates: 32,
  maxStunUrls: 6,
  maxSignalMessageBytes: 20_480,
});

export const StunUrl = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^stun:(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$/),
  Schema.makeFilter((value) => {
    const colon = value.lastIndexOf(":");
    const bracket = value.lastIndexOf("]");
    if (colon <= 4 || colon < bracket) return true;
    const port = Number(value.slice(colon + 1));
    return Number.isInteger(port) && port >= 1 && port <= 65_535;
  }),
);
export type StunUrl = typeof StunUrl.Type;

export const P2pAcceptMetadata = Schema.Struct({
  protocol: Schema.Literal(RELAY_P2P_PROTOCOL),
  directNonce: Id16,
  stunUrls: Schema.Array(StunUrl).check(Schema.isMaxLength(RELAY_P2P_LIMITS.maxStunUrls)),
});
export type P2pAcceptMetadata = typeof P2pAcceptMetadata.Type;

export const P2pOfferMessage = Schema.Struct({
  type: Schema.Literal("offer"),
  sdp: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(RELAY_P2P_LIMITS.maxSdpBytes)),
  viewerNonce: Id16,
  admissionPublicKey: Id32,
});
export type P2pOfferMessage = typeof P2pOfferMessage.Type;

export const P2pAnswerMessage = Schema.Struct({
  type: Schema.Literal("answer"),
  sdp: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(RELAY_P2P_LIMITS.maxSdpBytes)),
});
export type P2pAnswerMessage = typeof P2pAnswerMessage.Type;

export const P2pCandidateMessage = Schema.Struct({
  type: Schema.Literal("candidate"),
  candidate: Schema.String.check(Schema.isMaxLength(RELAY_P2P_LIMITS.maxCandidateBytes)),
  sdpMid: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  sdpMLineIndex: Schema.NullOr(SafeCounter.check(Schema.isLessThanOrEqualTo(16))),
});
export type P2pCandidateMessage = typeof P2pCandidateMessage.Type;

export const P2pEndMessage = Schema.Struct({
  type: Schema.Literal("end"),
});
export type P2pEndMessage = typeof P2pEndMessage.Type;

export const P2pAbortMessage = Schema.Struct({
  type: Schema.Literal("abort"),
  reason: Schema.Literals(["UNAVAILABLE", "TIMEOUT", "FAILED"]),
});
export type P2pAbortMessage = typeof P2pAbortMessage.Type;

export const P2pSignalMessage = Schema.Union([
  P2pOfferMessage,
  P2pAnswerMessage,
  P2pCandidateMessage,
  P2pEndMessage,
  P2pAbortMessage,
]);
export type P2pSignalMessage = typeof P2pSignalMessage.Type;

export function deriveStunUrls(
  network: NetworkDescriptor,
  stunPort = RELAY_P2P_STUN_PORT,
): readonly string[] {
  requireRelay(Number.isInteger(stunPort) && stunPort >= 1 && stunPort <= 65_535);
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const node of network.nodes) {
    try {
      const url = parseRelayUrl(node.url);
      if (url.protocol !== "wss:" || isLoopbackHost(url.hostname)) continue;
      const candidate = `stun:${url.hostname}:${stunPort}`;
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      urls.push(candidate);
      if (urls.length >= 3) break;
    } catch {
      /* Ignore non-standard node URLs when deriving optional STUN endpoints. */
    }
  }
  return urls;
}

const newline = new Uint8Array([0x0a]);
const writeChains = new WeakMap<RelayStream, Promise<void>>();

export function writeP2pSignal(
  stream: RelayStream,
  message: P2pSignalMessage,
  fin = false,
): Promise<void> {
  const encoded = canonicalBytes(message, RELAY_P2P_LIMITS.maxSignalMessageBytes - 1);
  const line = concatenate(encoded, newline);
  requireRelay(
    line.byteLength <= RELAY_P2P_LIMITS.maxSignalMessageBytes &&
      line.byteLength <= RELAY_LIMITS.dataBytes,
  );
  const previous = writeChains.get(stream) ?? Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(async () => {
      if (!stream.active) throw new RelayError("INCOMPLETE");
      await stream.write(line, fin);
    });
  writeChains.set(stream, next);
  return next;
}

export async function readP2pSignals(
  stream: RelayStream,
  onMessage: (message: P2pSignalMessage) => Promise<void> | void,
  signal?: AbortSignal,
): Promise<void> {
  let buffer: Uint8Array = new Uint8Array(0);
  const abort = () => stream.retire(new RelayError("INCOMPLETE"));
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) throw new RelayError("UNAVAILABLE");
      const chunk = await stream.read();
      if (!chunk) {
        requireRelay(buffer.byteLength === 0, "PROTOCOL_ERROR");
        return;
      }
      requireRelay(buffer.byteLength + chunk.byteLength <= RELAY_P2P_LIMITS.maxSignalMessageBytes);
      const combined = new Uint8Array(buffer.byteLength + chunk.byteLength);
      combined.set(buffer, 0);
      combined.set(chunk, buffer.byteLength);
      let start = 0;
      for (;;) {
        const index = combined.indexOf(0x0a, start);
        if (index === -1) break;
        const line = combined.subarray(start, index);
        requireRelay(
          line.byteLength > 0 && line.byteLength <= RELAY_P2P_LIMITS.maxSignalMessageBytes,
        );
        // Validate canonical UTF-8 before strict canonical JSON schema decoding.
        decodeUtf8(line);
        const decoded = readCanonical(
          P2pSignalMessage,
          line,
          RELAY_P2P_LIMITS.maxSignalMessageBytes,
        );
        await onMessage(decoded);
        start = index + 1;
      }
      buffer = combined.slice(start);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
