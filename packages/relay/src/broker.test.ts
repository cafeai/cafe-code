import { describe, expect, it, type TestContext } from "vitest";
import { selfServiceHostLocator } from "./admission.ts";
import { RelayBroker, admissionProof } from "./broker.ts";
import { randomOpaque, utf8 } from "./bytes.ts";
import { createIdentity, deriveIdentityId, signBytes } from "./crypto.ts";
import { signNetwork, type NetworkDescriptor } from "./descriptor.ts";
import type {
  HostReservation,
  HostReservationAuthority,
  HostReservationCredential,
} from "./hostWork.ts";
import { EndpointCircuit, RelayLeg } from "./leg.ts";
import { epochNow } from "./lifetime.ts";
import { RELAY_LIMITS } from "./limits.ts";
import { OUTER, ZERO_CIRCUIT } from "./protocol.ts";
import {
  PacketConnection,
  relayResources,
  type RelayResources,
  type WireCallbacks,
} from "./wire.ts";

interface DuplexEndpoint {
  readonly endpoint: PacketConnection;
  readonly broker: PacketConnection;
  setBrokerBackpressure: (paused: boolean) => void;
}

function createDuplex(
  endpointResources: RelayResources,
  brokerResources: RelayResources,
): DuplexEndpoint {
  let endpointCallbacks: WireCallbacks | undefined;
  let brokerCallbacks: WireCallbacks | undefined;
  let endpointClosed = false;
  let brokerClosed = false;
  let brokerPaused = false;
  const brokerQueue: Array<{ readonly copy: Uint8Array; readonly flushed: (ok: boolean) => void }> =
    [];

  const closeBoth = (initiator: "endpoint" | "broker") => {
    queueMicrotask(() => {
      if (initiator === "endpoint") {
        if (!endpointClosed) {
          endpointClosed = true;
          endpointCallbacks?.close();
        }
        if (!brokerClosed) {
          brokerClosed = true;
          for (const item of brokerQueue.splice(0)) item.flushed(false);
          brokerCallbacks?.close();
        }
      } else {
        if (!brokerClosed) {
          brokerClosed = true;
          for (const item of brokerQueue.splice(0)) item.flushed(false);
          brokerCallbacks?.close();
        }
        if (!endpointClosed) {
          endpointClosed = true;
          endpointCallbacks?.close();
        }
      }
    });
  };

  const endpoint = new PacketConnection(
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
          if (!brokerClosed) brokerCallbacks?.message(copy);
        });
      },
      terminate: () => closeBoth("endpoint"),
    },
    endpointResources,
  );

  const broker = new PacketConnection(
    {
      install(callbacks) {
        brokerCallbacks = callbacks;
        queueMicrotask(() => {
          if (!brokerClosed) callbacks.open();
        });
      },
      send(bytes, flushed) {
        const copy = bytes.slice();
        if (brokerPaused) {
          brokerQueue.push({ copy, flushed });
          return;
        }
        queueMicrotask(() => {
          if (brokerClosed) {
            flushed(false);
            return;
          }
          flushed(true);
          if (!endpointClosed) endpointCallbacks?.message(copy);
        });
      },
      terminate: () => closeBoth("broker"),
    },
    brokerResources,
  );

  return {
    endpoint,
    broker,
    setBrokerBackpressure(paused) {
      brokerPaused = paused;
      if (!paused) {
        for (const item of brokerQueue.splice(0)) {
          queueMicrotask(() => {
            if (brokerClosed) {
              item.flushed(false);
              return;
            }
            item.flushed(true);
            if (!endpointClosed) endpointCallbacks?.message(item.copy);
          });
        }
      }
    },
  };
}

function makeReservations(now: () => number, bootId: string): HostReservationAuthority {
  const credentials = new Map<string, { readonly id: string; readonly expiresAt: number }>();
  return {
    bootId,
    authorize(locator, key, credential): HostReservation {
      const issuedAt = now();
      const expiresAt = issuedAt + 600_000;
      const held: HostReservationCredential = credential ?? {
        id: randomOpaque(16),
        token: randomOpaque(),
      };
      credentials.set(`${locator}:${held.id}`, { id: held.id, expiresAt });
      return {
        version: 1,
        networkId: randomOpaque(),
        nodeId: randomOpaque(),
        bootId,
        locator,
        admissionPublicKey: key,
        claimId: randomOpaque(16),
        credential: held,
        expiresAt,
        renewAt: issuedAt + 480_000,
      };
    },
    expiry(locator, id) {
      return credentials.get(`${locator}:${id}`)?.expiresAt ?? 0;
    },
    retire() {
      credentials.clear();
    },
  };
}

async function brokerFixture(test: TestContext) {
  let currentNow = epochNow();
  const [root, node, admission] = await Promise.all([
    createIdentity(),
    createIdentity(),
    createIdentity(),
  ]);
  const nodeId = deriveIdentityId("node", node!.publicKey);
  const network: NetworkDescriptor = await signNetwork({
    root: root!,
    revision: 1,
    expiresAt: currentNow + 3_600_000,
    nodes: [{ id: nodeId, publicKey: node!.publicKey, url: "wss://relay.example/v1/relay" }],
  });
  const locator = selfServiceHostLocator(network.networkId, admission!.publicKey);
  const brokerResources = relayResources();
  const endpointResources = relayResources();
  const connections = new Set<PacketConnection>();
  const broker = new RelayBroker({
    network,
    nodeId,
    grants: [],
    selfService: true,
    reservations: makeReservations(() => currentNow, randomOpaque(16)),
    resources: brokerResources,
    now: () => currentNow,
  });

  const retire = () => {
    for (const connection of connections) connection.retire();
    broker.retire();
  };
  test.signal.addEventListener("abort", retire, { once: true });
  test.onTestFinished(async () => {
    retire();
    await Promise.all([...connections].map((connection) => connection.close()));
    await broker.close();
    expect(brokerResources.owners.current).toBe(0);
    expect(brokerResources.pending.current).toBe(0);
    expect(endpointResources.owners.current).toBe(0);
    expect(endpointResources.pending.current).toBe(0);
  });

  const connect = async () => {
    const duplex = createDuplex(endpointResources, brokerResources);
    connections.add(duplex.endpoint);
    connections.add(duplex.broker);
    const leg = new RelayLeg(duplex.endpoint, endpointResources, network.networkId, nodeId);
    await Promise.all([duplex.endpoint.opened, duplex.broker.opened]);
    broker.accept(duplex.broker);
    return { leg, duplex };
  };

  const attachViewer = async (registrationId: string, ticketToken: string) => {
    const { leg, duplex } = await connect();
    const viewerAdmission = await createIdentity();
    const offered = Promise.withResolvers<EndpointCircuit>();
    leg.onOffer((id, offer) => offered.resolve(leg.circuit(id, offer, "viewer")));
    const hello = await leg.hello;
    const unsigned = {
      locator,
      registrationId,
      viewerCircuitNonce: randomOpaque(16),
      admissionPublicKey: viewerAdmission.publicKey,
      ticket: ticketToken,
      recovery: false,
    };
    leg.send(OUTER.ATTACH, ZERO_CIRCUIT, {
      ...unsigned,
      signature: await signBytes(viewerAdmission, admissionProof(hello, unsigned)),
    });
    const circuit = await offered.promise;
    return { leg, duplex, circuit, viewerAdmission };
  };

  return {
    broker,
    locator,
    admission: admission!,
    brokerResources,
    endpointResources,
    connect,
    attachViewer,
    advanceNow(ms: number) {
      currentNow += ms;
    },
  };
}

function lengthPrefixedRecord(text: string): Uint8Array {
  const body = utf8.encode(text);
  const record = new Uint8Array(2 + body.byteLength);
  new DataView(record.buffer).setUint16(0, body.byteLength);
  record.set(body, 2);
  return record;
}

function saturatePending(duplex: DuplexEndpoint): void {
  duplex.setBrokerBackpressure(true);
  const fullChunks = Math.floor(RELAY_LIMITS.ownerPendingBytes / 65_536);
  for (let i = 0; i < fullChunks; i++) {
    expect(duplex.broker.send(new Uint8Array(65_536), true)).toBe(true);
  }
  const remainder = RELAY_LIMITS.ownerPendingBytes - fullChunks * 65_536;
  if (remainder > 0) expect(duplex.broker.send(new Uint8Array(remainder), true)).toBe(true);
  expect(duplex.broker.pendingBytes).toBe(RELAY_LIMITS.ownerPendingBytes);
}

function trackHostOffers(hostLeg: RelayLeg, autoAccept: boolean) {
  const pendingOffers: Array<ReturnType<typeof Promise.withResolvers<EndpointCircuit>>> = [];
  hostLeg.onOffer((id, offer) => {
    const circuit = hostLeg.circuit(id, offer, "host");
    if (autoAccept) circuit.accept();
    pendingOffers.shift()?.resolve(circuit);
  });
  return () => {
    const next = Promise.withResolvers<EndpointCircuit>();
    pendingOffers.push(next);
    return next.promise;
  };
}

describe("RelayBroker circuit isolation and ticket ownership", () => {
  it("closes only the affected viewer circuit on OUTER.ACCEPT when a viewer is backpressured or disconnected", async (test) => {
    const f = await brokerFixture(test);
    const { leg: hostLeg } = await f.connect();
    const waitOffer = trackHostOffers(hostLeg, false);

    const registration = await hostLeg.register(f.locator, null, f.admission);
    const tickets = (await hostLeg.mintTickets(registration.registrationId, "invite", null, 3))
      .tickets;
    expect(tickets).toHaveLength(3);

    // 1. Healthy sibling viewer completes accept and remains active.
    const healthyOffer = waitOffer();
    const healthy = await f.attachViewer(registration.registrationId, tickets[0]!.token);
    const hostHealthy = await healthyOffer;
    hostHealthy.accept();
    await healthy.circuit.accepted;

    // 2. Backpressured viewer has its broker-side pending buffer saturated before ACCEPT.
    const backpressuredOffer = waitOffer();
    const backpressured = await f.attachViewer(registration.registrationId, tickets[1]!.token);
    const hostBackpressured = await backpressuredOffer;
    saturatePending(backpressured.duplex);

    hostBackpressured.accept();
    await backpressured.duplex.broker.closed;
    await backpressured.leg.connection.closed;
    expect(hostLeg.connection.active).toBe(true);
    expect(healthy.leg.connection.active).toBe(true);
    expect(f.broker.stats().circuits).toBe(1);

    // 3. Disconnected viewer (retired before native close settles) on ACCEPT also closes only its circuit.
    const disconnectedOffer = waitOffer();
    const disconnected = await f.attachViewer(registration.registrationId, tickets[2]!.token);
    const hostDisconnected = await disconnectedOffer;
    hostDisconnected.accept();
    disconnected.duplex.broker.retire();
    await disconnected.duplex.broker.closed;
    await disconnected.leg.connection.closed;

    expect(hostLeg.connection.active).toBe(true);
    expect(healthy.leg.connection.active).toBe(true);
    expect(f.broker.stats().circuits).toBe(1);

    // Healthy sibling circuit still passes framed records between host and viewer.
    const received = Promise.withResolvers<Uint8Array>();
    healthy.circuit.raw.addEventListener(
      "message",
      (event) => received.resolve(event.data.subarray()),
      { once: true },
    );
    const record = lengthPrefixedRecord("healthy-after-accept-failures!!!");
    hostHealthy.raw.send(record);
    expect(await received.promise).toEqual(record);
  });

  it("closes only the affected viewer circuit on OUTER.WINDOW when a viewer is backpressured or disconnected", async (test) => {
    const f = await brokerFixture(test);
    const { leg: hostLeg } = await f.connect();
    const waitOffer = trackHostOffers(hostLeg, true);

    const registration = await hostLeg.register(f.locator, null, f.admission);
    const tickets = (await hostLeg.mintTickets(registration.registrationId, "invite", null, 3))
      .tickets;

    const healthyOffer = waitOffer();
    const healthy = await f.attachViewer(registration.registrationId, tickets[0]!.token);
    const hostHealthy = await healthyOffer;
    await healthy.circuit.accepted;

    // Backpressured viewer on OUTER.WINDOW.
    const backpressuredOffer = waitOffer();
    const backpressured = await f.attachViewer(registration.registrationId, tickets[1]!.token);
    const hostBackpressured = await backpressuredOffer;
    await backpressured.circuit.accepted;
    saturatePending(backpressured.duplex);
    hostLeg.send(OUTER.WINDOW, hostBackpressured.id, {
      ceiling: RELAY_LIMITS.outerChannelWindowBytes,
    });
    await backpressured.duplex.broker.closed;
    await backpressured.leg.connection.closed;
    expect(hostLeg.connection.active).toBe(true);
    expect(healthy.leg.connection.active).toBe(true);
    expect(f.broker.stats().circuits).toBe(1);

    // Disconnected viewer on OUTER.WINDOW.
    const disconnectedOffer = waitOffer();
    const disconnected = await f.attachViewer(registration.registrationId, tickets[2]!.token);
    const hostDisconnected = await disconnectedOffer;
    await disconnected.circuit.accepted;
    hostLeg.send(OUTER.WINDOW, hostDisconnected.id, {
      ceiling: RELAY_LIMITS.outerChannelWindowBytes,
    });
    disconnected.duplex.broker.retire();
    await disconnected.duplex.broker.closed;
    await disconnected.leg.connection.closed;

    expect(hostLeg.connection.active).toBe(true);
    expect(healthy.leg.connection.active).toBe(true);
    expect(f.broker.stats().circuits).toBe(1);

    // Healthy sibling circuit remains functional for WINDOW and DATA.
    const received = Promise.withResolvers<Uint8Array>();
    healthy.circuit.raw.addEventListener(
      "message",
      (event) => received.resolve(event.data.subarray()),
      { once: true },
    );
    hostLeg.send(OUTER.WINDOW, hostHealthy.id, {
      ceiling: RELAY_LIMITS.outerChannelWindowBytes,
    });
    const record = lengthPrefixedRecord("healthy-after-window-failures!!!");
    hostHealthy.raw.send(record);
    expect(await received.promise).toEqual(record);
  });

  it("revokes the prior registration's tickets immediately on host replacement so repeated re-registrations cannot exhaust TicketStore", async (test) => {
    const f = await brokerFixture(test);
    let previous = (await f.connect()).leg;
    const firstReg = await previous.register(f.locator, null, f.admission);
    const minted = await previous.mintTickets(firstReg.registrationId, "invite", null, 4);
    expect(minted.tickets).toHaveLength(4);
    expect(f.broker.stats().tickets).toBe(4);

    // Re-registering immediately revokes the prior registration's tickets before async close.
    const replacement = (await f.connect()).leg;
    const secondReg = await replacement.register(f.locator, null, f.admission);
    expect(secondReg.registrationId).not.toBe(firstReg.registrationId);
    expect(f.broker.stats().tickets).toBe(0);
    await previous.connection.closed;
    previous = replacement;

    // A revoked ticket from the replaced registration cannot be attached.
    const staleViewer = (await f.connect()).leg;
    const staleAdmission = await createIdentity();
    const hello = await staleViewer.hello;
    const staleAttach = {
      locator: f.locator,
      registrationId: secondReg.registrationId,
      viewerCircuitNonce: randomOpaque(16),
      admissionPublicKey: staleAdmission.publicKey,
      ticket: minted.tickets[0]!.token,
      recovery: false,
    };
    staleViewer.send(OUTER.ATTACH, ZERO_CIRCUIT, {
      ...staleAttach,
      signature: await signBytes(staleAdmission, admissionProof(hello, staleAttach)),
    });
    await staleViewer.connection.closed;
    expect(f.broker.stats().circuits).toBe(0);

    // Mint max per-registration tickets (32) across 35 replacements (> 1024 global cap).
    // If replaced registrations leaked tickets, TicketStore (cap 1024) would exhaust.
    for (let iteration = 0; iteration < 35; iteration++) {
      f.advanceNow(100);
      const next = (await f.connect()).leg;
      const reg = await next.register(f.locator, null, f.admission);
      expect(f.broker.stats().tickets).toBe(0);
      await previous.connection.closed;
      for (let batch = 0; batch < 8; batch++) {
        const res = await next.mintTickets(reg.registrationId, "invite", null, 4);
        expect(res.tickets).toHaveLength(4);
      }
      expect(f.broker.stats().tickets).toBe(RELAY_LIMITS.ticketsPerRegistration);
      previous = next;
    }

    // Confirm a final mint on a fresh replacement still gets full capacity.
    f.advanceNow(100);
    const finalHost = (await f.connect()).leg;
    const finalReg = await finalHost.register(f.locator, null, f.admission);
    expect(f.broker.stats().tickets).toBe(0);
    await previous.connection.closed;
    const finalBatch = await finalHost.mintTickets(finalReg.registrationId, "invite", null, 4);
    expect(finalBatch.tickets).toHaveLength(4);
    expect(f.broker.stats().tickets).toBe(4);
  });

  it("upgrades a registered host leg pending budget beyond a single viewer circuit", async (test) => {
    const f = await brokerFixture(test);
    const { leg: hostLeg, duplex: hostDuplex } = await f.connect();
    await hostLeg.register(f.locator, null, f.admission, 0, undefined, 25);
    expect(f.broker.snapshot().records[0]?.hostRttMs).toBe(25);
    hostDuplex.setBrokerBackpressure(true);
    const chunks = Math.floor((RELAY_LIMITS.ownerPendingBytes + 262_144) / 65_536);
    for (let i = 0; i < chunks; i++) {
      expect(hostDuplex.broker.send(new Uint8Array(65_536), true)).toBe(true);
    }
    expect(hostDuplex.broker.pendingBytes).toBeGreaterThan(RELAY_LIMITS.ownerPendingBytes);
    hostDuplex.setBrokerBackpressure(false);
  });
});
