import { describe, expect, it, type TestContext } from "vitest";
import { selfServiceHostLocator } from "./admission.ts";
import { RelayBroker, admissionProof } from "./broker.ts";
import { randomOpaque } from "./bytes.ts";
import { createIdentity, deriveIdentityId, signBytes } from "./crypto.ts";
import { signNetwork } from "./descriptor.ts";
import {
  checkedHeaders,
  fetchRelayed,
  relativeAppPath,
  relayHttpBodyLimits,
  serveRelayedHttp,
} from "./http.ts";
import type { HostReservation, HostReservationAuthority } from "./hostWork.ts";
import { EndpointCircuit, RelayLeg } from "./leg.ts";
import { epochNow, Lifetime } from "./lifetime.ts";
import { OUTER, ZERO_CIRCUIT } from "./protocol.ts";
import { RelaySession, type SessionHandlers } from "./session.ts";
import {
  PacketConnection,
  relayResources,
  type RelayResources,
  type WireCallbacks,
} from "./wire.ts";

function createDuplex(
  endpointResources: RelayResources,
  brokerResources: RelayResources,
  oneWayDelayMs = 0,
): { readonly endpoint: PacketConnection; readonly broker: PacketConnection } {
  let endpointCallbacks: WireCallbacks | undefined;
  let brokerCallbacks: WireCallbacks | undefined;
  let endpointClosed = false;
  let brokerClosed = false;
  const delayLifetime = new Lifetime();
  const schedule = (fn: () => void) => {
    if (oneWayDelayMs <= 0) {
      queueMicrotask(fn);
      return;
    }
    if (delayLifetime.active) delayLifetime.later(oneWayDelayMs, fn);
  };
  const closeBoth = () => {
    delayLifetime.retire();
    queueMicrotask(() => {
      if (!endpointClosed) {
        endpointClosed = true;
        endpointCallbacks?.close();
      }
      if (!brokerClosed) {
        brokerClosed = true;
        brokerCallbacks?.close();
      }
    });
  };
  return {
    endpoint: new PacketConnection(
      {
        install(callbacks) {
          endpointCallbacks = callbacks;
          queueMicrotask(() => {
            if (!endpointClosed) callbacks.open();
          });
        },
        send(bytes, flushed) {
          const copy = bytes.slice();
          queueMicrotask(() => {
            if (endpointClosed) {
              flushed(false);
              return;
            }
            flushed(true);
            schedule(() => {
              if (!brokerClosed) brokerCallbacks?.message(copy);
            });
          });
        },
        terminate: closeBoth,
      },
      endpointResources,
    ),
    broker: new PacketConnection(
      {
        install(callbacks) {
          brokerCallbacks = callbacks;
          queueMicrotask(() => {
            if (!brokerClosed) callbacks.open();
          });
        },
        send(bytes, flushed) {
          const copy = bytes.slice();
          queueMicrotask(() => {
            if (brokerClosed) {
              flushed(false);
              return;
            }
            flushed(true);
            schedule(() => {
              if (!endpointClosed) endpointCallbacks?.message(copy);
            });
          });
        },
        terminate: closeBoth,
      },
      brokerResources,
    ),
  };
}

function makeReservations(bootId: string): HostReservationAuthority {
  return {
    bootId,
    authorize(locator, key, credential): HostReservation {
      const now = epochNow();
      return {
        version: 1,
        networkId: randomOpaque(),
        nodeId: randomOpaque(),
        bootId,
        locator,
        admissionPublicKey: key,
        claimId: randomOpaque(16),
        credential: credential ?? { id: randomOpaque(16), token: randomOpaque() },
        expiresAt: now + 600_000,
        renewAt: now + 480_000,
      };
    },
    expiry: () => epochNow() + 600_000,
    retire: () => {},
  };
}

async function httpSessionFixture(
  test: TestContext,
  handler: (request: Request) => Promise<Response>,
  oneWayDelayMs = 0,
) {
  const [root, node, admission, hostIdentity, viewerIdentity, viewerAdmission] = await Promise.all(
    Array.from({ length: 6 }, () => createIdentity()),
  );
  const nodeId = deriveIdentityId("node", node!.publicKey);
  const network = await signNetwork({
    root: root!,
    revision: 1,
    expiresAt: epochNow() + 3_600_000,
    nodes: [{ id: nodeId, publicKey: node!.publicKey, url: "wss://relay.example/v1/relay" }],
  });
  const locator = selfServiceHostLocator(network.networkId, admission!.publicKey);
  const brokerResources = relayResources();
  const endpointResources = relayResources();
  const broker = new RelayBroker({
    network,
    nodeId,
    grants: [],
    selfService: true,
    reservations: makeReservations(randomOpaque(16)),
    resources: brokerResources,
  });

  const held = new Set<PacketConnection>();
  let hostSession: RelaySession | undefined;
  let viewerSession: RelaySession | undefined;
  const retire = () => {
    hostSession?.retire();
    viewerSession?.retire();
    for (const connection of held) connection.retire();
    broker.retire();
  };
  test.signal.addEventListener("abort", retire, { once: true });
  test.onTestFinished(async () => {
    retire();
    await hostSession?.close();
    await viewerSession?.close();
    await Promise.all([...held].map((connection) => connection.close()));
    await broker.close();
    expect(brokerResources.owners.current).toBe(0);
    expect(brokerResources.pending.current).toBe(0);
    expect(endpointResources.owners.current).toBe(0);
    expect(endpointResources.pending.current).toBe(0);
  });

  const connect = async (delay = 0) => {
    const duplex = createDuplex(endpointResources, brokerResources, delay);
    held.add(duplex.endpoint);
    held.add(duplex.broker);
    const leg = new RelayLeg(duplex.endpoint, endpointResources, network.networkId, nodeId);
    await Promise.all([duplex.endpoint.opened, duplex.broker.opened]);
    broker.accept(duplex.broker);
    return leg;
  };

  const hostLeg = await connect(0);
  const hostOffered = Promise.withResolvers<EndpointCircuit>();
  hostLeg.onOffer((id, offer) => {
    const circuit = hostLeg.circuit(id, offer, "host");
    circuit.accept();
    hostOffered.resolve(circuit);
  });
  const reg = await hostLeg.register(locator, null, admission!);
  const ticket = (await hostLeg.mintTickets(reg.registrationId, "invite", null)).tickets[0]!;

  const viewerLeg = await connect(oneWayDelayMs);
  const viewerOffered = Promise.withResolvers<EndpointCircuit>();
  viewerLeg.onOffer((id, offer) => viewerOffered.resolve(viewerLeg.circuit(id, offer, "viewer")));
  const hello = await viewerLeg.hello;
  const attach = {
    locator,
    registrationId: reg.registrationId,
    viewerCircuitNonce: randomOpaque(16),
    admissionPublicKey: viewerAdmission!.publicKey,
    ticket: ticket.token,
    recovery: false,
  };
  viewerLeg.send(OUTER.ATTACH, ZERO_CIRCUIT, {
    ...attach,
    signature: await signBytes(viewerAdmission!, admissionProof(hello, attach)),
  });
  const [hostCircuit, viewerCircuit] = await Promise.all([
    hostOffered.promise,
    viewerOffered.promise,
  ]);
  const handlers: SessionHandlers = {
    authenticate: async (input) => ({
      environmentId: input.environmentId,
      bearerToken: "synthetic-http-304-bearer",
      role: "client",
      expiresAt: epochNow() + 60_000,
    }),
    open: async (stream, metadata) => serveRelayedHttp(stream, metadata, handler),
  };
  [hostSession, viewerSession] = await Promise.all([
    RelaySession.open({
      circuit: hostCircuit,
      direction: "host",
      identity: hostIdentity!,
      handlers,
    }),
    RelaySession.open({
      circuit: viewerCircuit,
      direction: "viewer",
      identity: viewerIdentity!,
      expectedHostKey: hostIdentity!.publicKey,
    }),
  ]);
  await viewerSession.authenticate({
    environmentId: "synthetic-http-env",
    operation: "pair",
    credential: randomOpaque(),
  });
  return { hostSession, viewerSession };
}

describe("relayed HTTP status handling", () => {
  it("permits larger bodies only on the ordinary attachment transfer directions", () => {
    const mib = 1024 * 1024;
    const upload = relayHttpBodyLimits("POST", relativeAppPath("/api/attachments"));
    const download = relayHttpBodyLimits("GET", relativeAppPath("/api/attachments/thread-1"));
    expect(upload).toEqual({ request: 100 * mib, response: 25 * mib });
    expect(download).toEqual({ request: 25 * mib, response: 100 * mib });
    for (const [method, path] of [
      ["GET", "/api/attachments/thread-1?preview=text"],
      ["POST", "/api/attachments/thread-1/retain"],
      ["POST", "/api/astrea-attachments"],
      ["POST", "/api/attachments-other"],
      ["GET", "/api/attachments"],
    ] as const) {
      expect(relayHttpBodyLimits(method, relativeAppPath(path))).toEqual({
        request: 25 * mib,
        response: 25 * mib,
      });
    }
    const length = (bytes: number) =>
      checkedHeaders([["content-length", String(bytes)]], "request", upload.request);
    expect(length(100 * mib).get("content-length")).toBe(String(100 * mib));
    expect(() => length(100 * mib + 1)).toThrow();
  });

  it("preserves the encrypted attachment upload route, provider and account scope", async (test) => {
    const { viewerSession } = await httpSessionFixture(test, async (request) => {
      const valid =
        request.method === "POST" &&
        new URL(request.url).pathname === "/api/astrea-attachments" &&
        request.headers.get("x-cafe-provider-instance") === "private-account" &&
        request.headers.get("x-cafe-content-scope") === "a".repeat(64) &&
        request.headers.get("x-cafe-thread-id") === "fixture-thread" &&
        (await request.text()) === "test payload";
      return new Response(null, {
        status: valid ? 204 : 400,
        headers: { "x-cafe-attachment-lifecycle": "provisional-v1" },
      });
    });
    const result = await fetchRelayed(viewerSession, "/api/astrea-attachments", {
      method: "POST",
      body: "test payload",
      headers: {
        "x-cafe-provider-instance": "private-account",
        "x-cafe-content-scope": "a".repeat(64),
        "x-cafe-thread-id": "fixture-thread",
      },
    });
    expect(result.status).toBe(204);
    expect(result.headers.get("x-cafe-attachment-lifecycle")).toBe("provisional-v1");
  });

  it("passes 304 Not Modified through cleanly with If-None-Match and ETag without breaking the session", async (test) => {
    const etag = '"synthetic-etag-v1"';
    const seenIfNoneMatch: Array<string | null> = [];
    const { hostSession, viewerSession } = await httpSessionFixture(test, async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/redirect") {
        return new Response(null, { status: 302, headers: { "cache-control": "no-store" } });
      }
      const match = request.headers.get("if-none-match");
      seenIfNoneMatch.push(match);
      if (match === etag) {
        return new Response(null, {
          status: 304,
          headers: { etag, "cache-control": "max-age=60" },
        });
      }
      return new Response("fresh-resource-body", {
        status: 200,
        headers: { etag, "content-type": "text/plain" },
      });
    });

    const initial = await fetchRelayed(viewerSession, "/api/resource");
    expect(initial.status).toBe(200);
    expect(initial.headers.get("etag")).toBe(etag);
    expect(await initial.text()).toBe("fresh-resource-body");

    const notModified = await fetchRelayed(viewerSession, "/api/resource", {
      headers: { "if-none-match": etag },
    });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("etag")).toBe(etag);
    expect(notModified.headers.get("cache-control")).toBe("max-age=60");
    expect(notModified.body).toBeNull();
    expect((await notModified.arrayBuffer()).byteLength).toBe(0);
    expect(seenIfNoneMatch).toEqual([null, etag]);

    // Redirect statuses (other 3xx) remain rejected.
    await expect(fetchRelayed(viewerSession, "/api/redirect")).rejects.toMatchObject({
      code: "PROTOCOL_ERROR",
    });

    // Session stays healthy for subsequent requests after both 304 and rejected 302.
    const followUp = await fetchRelayed(viewerSession, "/api/resource");
    expect(followUp.status).toBe(200);
    expect(await followUp.text()).toBe("fresh-resource-body");
    expect(viewerSession.active).toBe(true);
    expect(hostSession.active).toBe(true);
  });

  it("fills the 512 KiB stream window on high-RTT links without mid-record stalls", async (test) => {
    const payload = new Uint8Array(600_000).map((_, index) => index % 251);
    // 60 ms one-way = 120 ms E2E RTT. Old 32 KiB window needed ~19 RTTs (~2.3 s);
    // 512 KiB window + pipelined writes completes in ~2 RTTs (~240-400 ms).
    const { viewerSession } = await httpSessionFixture(
      test,
      async () =>
        new Response(payload, {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(payload.byteLength),
          },
        }),
      60,
    );
    const started = performance.now();
    const response = await fetchRelayed(viewerSession, "/api/large-rtt-test");
    const received = new Uint8Array(await response.arrayBuffer());
    const elapsedMs = performance.now() - started;
    expect(received.byteLength).toBe(payload.byteLength);
    expect(received[0]).toBe(payload[0]);
    expect(received[received.byteLength - 1]).toBe(payload[payload.byteLength - 1]);
    // 2-3 RTTs at 120 ms is ~240-360 ms; give generous CI headroom (< 1200 ms),
    // which is still strictly impossible under the old 32 KiB (~2300 ms) ceiling.
    expect(elapsedMs).toBeLessThan(1_200);
  });
});
