import { describe, expect, it } from "vitest";
import { randomOpaque } from "./bytes.ts";
import { createIdentity, deriveIdentityId } from "./crypto.ts";
import { signNetwork } from "./descriptor.ts";
import { DirectCircuit } from "./directCircuit.ts";
import { epochNow } from "./lifetime.ts";
import {
  P2pAcceptMetadata,
  P2pSignalMessage,
  RELAY_P2P_LIMITS,
  RELAY_P2P_PROTOCOL,
  RELAY_P2P_STUN_PORT,
  StunUrl,
  deriveStunUrls,
  readP2pSignals,
  writeP2pSignal,
} from "./p2p.ts";
import { canonicalBytes, readCanonical } from "./protocol.ts";
import { RelaySession } from "./session.ts";
import { relayResources } from "./wire.ts";

describe("relay P2P signaling schemas and framing", () => {
  it("validates STUN URLs, accept metadata, and strict signal messages", () => {
    expect(readCanonical(StunUrl, canonicalBytes("stun:relay-uk.cafecode.sh:3478"))).toBe(
      "stun:relay-uk.cafecode.sh:3478",
    );
    expect(readCanonical(StunUrl, canonicalBytes("stun:[2001:db8::1]:3478"))).toBe(
      "stun:[2001:db8::1]:3478",
    );
    expect(() => readCanonical(StunUrl, canonicalBytes("http://relay-uk.cafecode.sh"))).toThrow();
    expect(() =>
      readCanonical(StunUrl, canonicalBytes("stun:relay-uk.cafecode.sh:99999")),
    ).toThrow();

    const accept = readCanonical(
      P2pAcceptMetadata,
      canonicalBytes({
        protocol: RELAY_P2P_PROTOCOL,
        directNonce: randomOpaque(16),
        stunUrls: ["stun:relay-uk.cafecode.sh:3478"],
      }),
    );
    expect(accept.protocol).toBe("p2p-v1");

    expect(() =>
      readCanonical(
        P2pAcceptMetadata,
        canonicalBytes({
          protocol: RELAY_P2P_PROTOCOL,
          directNonce: randomOpaque(16),
          stunUrls: [],
          extra: true,
        }),
      ),
    ).toThrow();

    expect(() =>
      readCanonical(
        P2pSignalMessage,
        canonicalBytes({
          type: "offer",
          sdp: "v=0\r\n" + "a".repeat(RELAY_P2P_LIMITS.maxSdpBytes),
          viewerNonce: randomOpaque(16),
          admissionPublicKey: randomOpaque(32),
        }),
      ),
    ).toThrow();

    expect(() =>
      readCanonical(
        P2pSignalMessage,
        canonicalBytes({
          type: "candidate",
          candidate: "x".repeat(RELAY_P2P_LIMITS.maxCandidateBytes + 1),
          sdpMid: "0",
          sdpMLineIndex: 0,
        }),
      ),
    ).toThrow();
  });

  it("derives unique non-loopback STUN URLs from WSS relay nodes", async () => {
    const root = await createIdentity();
    const nodeA = await createIdentity();
    const nodeB = await createIdentity();
    const nodeC = await createIdentity();
    const nodeD = await createIdentity();
    const network = await signNetwork({
      root,
      revision: 1,
      expiresAt: epochNow() + 60_000,
      nodes: [
        {
          id: deriveIdentityId("node", nodeA.publicKey),
          publicKey: nodeA.publicKey,
          url: "ws://127.0.0.1:8443/v1/relay",
        },
        {
          id: deriveIdentityId("node", nodeB.publicKey),
          publicKey: nodeB.publicKey,
          url: "wss://relay-uk.cafecode.sh/v1/relay",
        },
        {
          id: deriveIdentityId("node", nodeC.publicKey),
          publicKey: nodeC.publicKey,
          url: "wss://relay-uk.cafecode.sh:8443/v1/relay",
        },
        {
          id: deriveIdentityId("node", nodeD.publicKey),
          publicKey: nodeD.publicKey,
          url: "wss://relay-ca.cafecode.sh:8443/v1/relay",
        },
      ],
    });
    expect(deriveStunUrls(network)).toEqual([
      `stun:relay-uk.cafecode.sh:${RELAY_P2P_STUN_PORT}`,
      `stun:relay-ca.cafecode.sh:${RELAY_P2P_STUN_PORT}`,
    ]);
  });

  it("serializes concurrent signal writes and parses NDJSON signals over RelayStream", async () => {
    const hostIdentity = await createIdentity();
    const viewerIdentity = await createIdentity();
    const networkId = randomOpaque(32);
    const offer = {
      locator: randomOpaque(32),
      registrationId: randomOpaque(16),
      viewerCircuitNonce: randomOpaque(16),
      admissionPublicKey: randomOpaque(32),
      recovery: false,
    };

    let toHost!: (bytes: Uint8Array) => void;
    let toViewer!: (bytes: Uint8Array) => void;
    let closeHost!: () => void;
    let closeViewer!: () => void;

    const viewerResources = relayResources();
    const hostResources = relayResources();
    const viewerCircuit = new DirectCircuit({
      channel: {
        bufferedAmount: 0,
        send: (bytes) => {
          const copy = bytes.slice();
          queueMicrotask(() => toHost(copy));
          return true;
        },
        onMessage: (listener) => {
          toViewer = listener;
        },
        onDrain: () => {},
        onClose: (listener) => {
          closeViewer = listener;
        },
        close: () => {
          queueMicrotask(() => {
            closeViewer?.();
            closeHost?.();
          });
        },
      },
      resources: viewerResources,
      networkId,
      offer,
      direction: "viewer",
    });
    const hostCircuit = new DirectCircuit({
      channel: {
        bufferedAmount: 0,
        send: (bytes) => {
          const copy = bytes.slice();
          queueMicrotask(() => toViewer(copy));
          return true;
        },
        onMessage: (listener) => {
          toHost = listener;
        },
        onDrain: () => {},
        onClose: (listener) => {
          closeHost = listener;
        },
        close: () => {
          queueMicrotask(() => {
            closeViewer?.();
            closeHost?.();
          });
        },
      },
      resources: hostResources,
      networkId,
      offer,
      direction: "host",
    });

    const hostReceived: Array<typeof P2pSignalMessage.Type> = [];
    const viewerReceived: Array<typeof P2pSignalMessage.Type> = [];
    const viewerNonce = randomOpaque(16);
    const admissionPublicKey = randomOpaque(32);

    const [viewerSession, hostSession] = await Promise.all([
      RelaySession.open({
        circuit: viewerCircuit,
        direction: "viewer",
        identity: viewerIdentity,
        expectedHostKey: hostIdentity.publicKey,
      }),
      RelaySession.open({
        circuit: hostCircuit,
        direction: "host",
        identity: hostIdentity,
        handlers: {
          authenticate: async () => ({
            environmentId: "env-sig",
            bearerToken: "tok",
            role: "owner",
            expiresAt: epochNow() + 60_000,
          }),
          open: async (stream) => {
            await stream.accept({
              protocol: RELAY_P2P_PROTOCOL,
              directNonce: randomOpaque(16),
              stunUrls: [],
            });
            await Promise.all([
              readP2pSignals(stream, (message) => {
                hostReceived.push(message);
              }),
              Promise.all([
                writeP2pSignal(stream, { type: "answer", sdp: "answer-sdp" }),
                writeP2pSignal(stream, {
                  type: "candidate",
                  candidate: "candidate:1 1 udp 1 192.168.1.2 5000 typ host",
                  sdpMid: "0",
                  sdpMLineIndex: 0,
                }),
                writeP2pSignal(stream, { type: "end" }, true),
              ]),
            ]);
          },
        },
      }),
    ]);

    try {
      await viewerSession.authenticate({
        environmentId: "env-sig",
        operation: "resume",
        credential: "tok",
      });
      const stream = await viewerSession.open("rpc", {
        method: "GET",
        path: "/_cafe_relay/p2p/v1",
        headers: [],
      });
      await stream.metadata;
      await Promise.all([
        readP2pSignals(stream, (message) => {
          viewerReceived.push(message);
        }),
        Promise.all([
          writeP2pSignal(stream, {
            type: "offer",
            sdp: "offer-sdp",
            viewerNonce,
            admissionPublicKey,
          }),
          writeP2pSignal(stream, { type: "end" }, true),
        ]),
      ]);
      expect(hostReceived).toEqual([
        { type: "offer", sdp: "offer-sdp", viewerNonce, admissionPublicKey },
        { type: "end" },
      ]);
      expect(viewerReceived).toEqual([
        { type: "answer", sdp: "answer-sdp" },
        {
          type: "candidate",
          candidate: "candidate:1 1 udp 1 192.168.1.2 5000 typ host",
          sdpMid: "0",
          sdpMLineIndex: 0,
        },
        { type: "end" },
      ]);
    } finally {
      await Promise.all([viewerSession.close(), hostSession.close()]);
      await Promise.all([viewerCircuit.close(), hostCircuit.close()]);
    }
  });
});
