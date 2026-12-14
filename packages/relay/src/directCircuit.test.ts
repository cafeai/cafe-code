import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { randomOpaque } from "./bytes.ts";
import { createIdentity } from "./crypto.ts";
import {
  DirectCircuit,
  RELAY_DIRECT_CHUNK_BYTES,
  RELAY_DIRECT_HIGH_WATER_BYTES,
  type DirectDataChannel,
} from "./directCircuit.ts";
import { fetchRelayed, serveRelayedHttp } from "./http.ts";
import { epochNow, Lifetime } from "./lifetime.ts";
import {
  relayRpcHeaders,
  readRelayRpcProtocol,
  relayRpcProtocol,
  RelayRpcTransport,
} from "./rpc.ts";
import { RelaySession } from "./session.ts";
import { relayResources } from "./wire.ts";

function createPairedChannels(options?: { readonly pauseOnHighWater?: boolean }) {
  const sentToHost: Uint8Array[] = [];
  const sentToViewer: Uint8Array[] = [];
  let viewerMessage: ((bytes: Uint8Array) => void) | undefined;
  let hostMessage: ((bytes: Uint8Array) => void) | undefined;
  let viewerDrain: (() => void) | undefined;
  let hostDrain: (() => void) | undefined;
  let viewerClose: (() => void) | undefined;
  let hostClose: (() => void) | undefined;
  let viewerBuffered = 0;
  let hostBuffered = 0;
  let closed = false;
  let viewerHold = false;

  const closeBoth = () => {
    if (closed) return;
    closed = true;
    queueMicrotask(() => {
      viewerClose?.();
      hostClose?.();
    });
  };

  const viewer: DirectDataChannel = {
    get bufferedAmount() {
      return viewerBuffered;
    },
    send(bytes) {
      if (closed) return false;
      const copy = bytes.slice();
      sentToHost.push(copy);
      if (options?.pauseOnHighWater) {
        viewerBuffered += copy.byteLength;
        if (viewerHold) return true;
      }
      queueMicrotask(() => {
        if (options?.pauseOnHighWater && !viewerHold) {
          viewerBuffered = Math.max(0, viewerBuffered - copy.byteLength);
        }
        if (!closed) hostMessage?.(copy);
      });
      return true;
    },
    onMessage: (listener) => {
      viewerMessage = listener;
    },
    onDrain: (listener) => {
      viewerDrain = listener;
    },
    onClose: (listener) => {
      viewerClose = listener;
    },
    close: closeBoth,
  };

  const host: DirectDataChannel = {
    get bufferedAmount() {
      return hostBuffered;
    },
    send(bytes) {
      if (closed) return false;
      const copy = bytes.slice();
      sentToViewer.push(copy);
      queueMicrotask(() => {
        if (!closed) viewerMessage?.(copy);
      });
      return true;
    },
    onMessage: (listener) => {
      hostMessage = listener;
    },
    onDrain: (listener) => {
      hostDrain = listener;
    },
    onClose: (listener) => {
      hostClose = listener;
    },
    close: closeBoth,
  };

  return {
    viewer,
    host,
    sentToHost,
    sentToViewer,
    holdViewerWrites: (hold: boolean) => {
      viewerHold = hold;
    },
    drainViewerWrites: () => {
      viewerBuffered = 0;
      viewerDrain?.();
    },
    triggerHostDrain: () => hostDrain?.(),
  };
}

describe("DirectCircuit", () => {
  it("runs Noise XX, HTTP (>16 KiB chunked), and compressed RPC over a direct DataChannel", async () => {
    const hostIdentity = await createIdentity();
    const viewerIdentity = await createIdentity();
    const networkId = randomOpaque(32);
    const locator = randomOpaque(32);
    const directNonce = randomOpaque(16);
    const viewerCircuitNonce = randomOpaque(16);
    const admissionPublicKey = randomOpaque(32);
    const environmentId = "env-direct-test";
    const channels = createPairedChannels();
    const viewerResources = relayResources();
    const hostResources = relayResources();

    const offer = {
      locator,
      registrationId: directNonce,
      viewerCircuitNonce,
      admissionPublicKey,
      recovery: false,
    };

    const viewerCircuit = new DirectCircuit({
      channel: channels.viewer,
      resources: viewerResources,
      networkId,
      offer,
      direction: "viewer",
    });
    const hostCircuit = new DirectCircuit({
      channel: channels.host,
      resources: hostResources,
      networkId,
      offer,
      direction: "host",
    });

    const largePayload = randomBytes(72_000);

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
          authenticate: async (input, devicePublicKey) => {
            expect(input.operation).toBe("resume");
            expect(devicePublicKey).toBe(viewerIdentity.publicKey);
            return {
              environmentId,
              bearerToken: "bearer-direct",
              role: "owner",
              expiresAt: epochNow() + 60_000,
            };
          },
          open: async (stream, metadata) => {
            if (stream.kind === "rpc") {
              const proto = relayRpcProtocol(
                (metadata as { headers?: readonly (readonly [string, string])[] }).headers ?? [],
              );
              await stream.accept({ protocol: proto });
              const rpc = new RelayRpcTransport(stream, proto);
              const incoming = await rpc.read();
              expect(incoming).toBeTruthy();
              await rpc.write(incoming!);
              await rpc.finish();
              expect(await rpc.read()).toBeUndefined();
              await rpc.close();
              return;
            }
            await serveRelayedHttp(stream, metadata, async (request) => {
              expect(new URL(request.url).pathname).toBe("/api/large");
              return new Response(largePayload, {
                status: 200,
                headers: { "content-type": "application/octet-stream" },
              });
            });
          },
        },
      }),
    ]);

    try {
      const auth = await viewerSession.authenticate({
        environmentId,
        operation: "resume",
        credential: "bearer-direct",
      });
      expect(auth.role).toBe("owner");

      const response = await fetchRelayed(viewerSession, "/api/large");
      expect(response.status).toBe(200);
      const body = new Uint8Array(await response.arrayBuffer());
      // Compare every byte and the length in native code. Walking tens of
      // thousands of indexed properties through a generic deep matcher can
      // consume most of this test's deadline on a busy runner, before RPC.
      expect(largePayload.equals(body)).toBe(true);

      // Verify outgoing messages never exceeded 16 KiB SCTP chunk size even for >70 KiB responses.
      expect(channels.sentToViewer.length).toBeGreaterThan(4);
      for (const frame of channels.sentToViewer) {
        expect(frame.byteLength).toBeLessThanOrEqual(RELAY_DIRECT_CHUNK_BYTES);
      }

      const headers = relayRpcHeaders();
      const rpcStream = await viewerSession.open("rpc", { method: "GET", path: "/ws", headers });
      const rpcProto = readRelayRpcProtocol(await rpcStream.metadata, headers);
      const rpc = new RelayRpcTransport(rpcStream, rpcProto);
      const rpcMessage = new TextEncoder().encode(
        JSON.stringify({ ok: true, pad: "x".repeat(24_000) }) + "\n",
      );
      await rpc.write(rpcMessage);
      const echoed = await rpc.read();
      expect(echoed).toBeDefined();
      expect(Buffer.from(rpcMessage).equals(echoed!)).toBe(true);
      await rpc.finish();
      expect(await rpc.read()).toBeUndefined();
      await rpc.close();
    } finally {
      await Promise.all([viewerSession.close(), hostSession.close()]);
      await Promise.all([viewerCircuit.close(), hostCircuit.close()]);
    }

    expect(viewerResources.owners.current).toBe(0);
    expect(viewerResources.pending.current).toBe(0);
    expect(hostResources.owners.current).toBe(0);
    expect(hostResources.pending.current).toBe(0);
  });

  it("refuses host identity mismatch and pauses writes when bufferedAmount reaches high water", async () => {
    const hostIdentity = await createIdentity();
    const wrongIdentity = await createIdentity();
    const viewerIdentity = await createIdentity();
    const networkId = randomOpaque(32);
    const offer = {
      locator: randomOpaque(32),
      registrationId: randomOpaque(16),
      viewerCircuitNonce: randomOpaque(16),
      admissionPublicKey: randomOpaque(32),
      recovery: false,
    };

    const mismatchChannels = createPairedChannels();
    const vRes = relayResources();
    const hRes = relayResources();
    const vCircuit = new DirectCircuit({
      channel: mismatchChannels.viewer,
      resources: vRes,
      networkId,
      offer,
      direction: "viewer",
    });
    const hCircuit = new DirectCircuit({
      channel: mismatchChannels.host,
      resources: hRes,
      networkId,
      offer,
      direction: "host",
    });

    await expect(
      Promise.all([
        RelaySession.open({
          circuit: vCircuit,
          direction: "viewer",
          identity: viewerIdentity,
          expectedHostKey: wrongIdentity.publicKey,
        }),
        RelaySession.open({
          circuit: hCircuit,
          direction: "host",
          identity: hostIdentity,
        }).catch(() => undefined),
      ]),
    ).rejects.toMatchObject({ code: "HOST_IDENTITY_MISMATCH" });
    await Promise.all([vCircuit.close(), hCircuit.close()]);
    expect(vRes.owners.current).toBe(0);
    expect(vRes.pending.current).toBe(0);

    // Backpressure check on DirectDataChannel
    const bpChannels = createPairedChannels({ pauseOnHighWater: true });
    let buffered = RELAY_DIRECT_HIGH_WATER_BYTES;
    const manualChannel: DirectDataChannel = {
      get bufferedAmount() {
        return buffered;
      },
      send: (bytes) => bpChannels.viewer.send(bytes),
      onMessage: bpChannels.viewer.onMessage,
      onDrain: bpChannels.viewer.onDrain,
      onClose: bpChannels.viewer.onClose,
      close: bpChannels.viewer.close,
    };
    const bpRes = relayResources();
    const bpCircuit = new DirectCircuit({
      channel: manualChannel,
      resources: bpRes,
      networkId,
      offer,
      direction: "viewer",
    });
    const result = bpCircuit.raw.send(new Uint8Array([1, 2, 3, 4]));
    expect(result).toBe(false);
    expect(bpChannels.sentToHost.length).toBe(0);
    buffered = 0;
    bpChannels.drainViewerWrites();
    const waitLifetime = new Lifetime();
    await new Promise<void>((resolve) => {
      waitLifetime.later(10, resolve);
    });
    await waitLifetime.close();
    expect(bpChannels.sentToHost.length).toBe(1);
    await bpCircuit.close();
    expect(bpRes.owners.current).toBe(0);
    expect(bpRes.pending.current).toBe(0);
  });
});
