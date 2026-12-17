import { describe, expect, it, vi, type TestContext } from "vitest";
import { selfServiceHostLocator } from "./admission.ts";
import { RelayBroker, admissionProof } from "./broker.ts";
import { randomOpaque } from "./bytes.ts";
import { createIdentity, deriveIdentityId, signBytes, type RelayIdentity } from "./crypto.ts";
import { signNetwork, type NetworkDescriptor } from "./descriptor.ts";
import { RelayError } from "./errors.ts";
import { RelayHost } from "./host.ts";
import type {
  HostReservation,
  HostReservationAuthority,
  HostReservationCredential,
  HostWorkClient,
} from "./hostWork.ts";
import { RelayLeg, type EndpointCircuit } from "./leg.ts";
import { epochNow, Lifetime } from "./lifetime.ts";
import { RELAY_LIMITS } from "./limits.ts";
import { OUTER, ZERO_CIRCUIT } from "./protocol.ts";
import {
  RelaySession,
  type ResumeTicket,
  type SessionAuth,
  type SessionAuthResult,
} from "./session.ts";
import {
  PacketConnection,
  relayResources,
  type RelayResources,
  type WireCallbacks,
} from "./wire.ts";

interface DuplexEndpoint {
  readonly endpoint: PacketConnection;
  readonly broker: PacketConnection;
}

function createDuplex(
  endpointResources: RelayResources,
  brokerResources: RelayResources,
): DuplexEndpoint {
  let endpointCallbacks: WireCallbacks | undefined;
  let brokerCallbacks: WireCallbacks | undefined;
  let endpointClosed = false;
  let brokerClosed = false;

  const closeBoth = (initiator: "endpoint" | "broker") => {
    queueMicrotask(() => {
      if (initiator === "endpoint") {
        if (!endpointClosed) {
          endpointClosed = true;
          endpointCallbacks?.close();
        }
        if (!brokerClosed) {
          brokerClosed = true;
          brokerCallbacks?.close();
        }
      } else {
        if (!brokerClosed) {
          brokerClosed = true;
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

  return { endpoint, broker };
}

function makeReservations(
  networkId: string,
  nodeId: string,
  now: () => number,
  bootId: string,
): HostReservationAuthority {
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
        networkId,
        nodeId,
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

function waitUntil(predicate: () => boolean, lifetime: Lifetime, timeoutMs = 4_000): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    let cancelPoll: (() => void) | undefined;
    const cancelTimeout = lifetime.later(timeoutMs, () => {
      if (settled) return;
      settled = true;
      cancelPoll?.();
      lifetime.signal.removeEventListener("abort", onAbort);
      reject(new RelayError("UNAVAILABLE"));
    });
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cancelPoll?.();
      cancelTimeout();
      reject(new RelayError("UNAVAILABLE"));
    };
    lifetime.signal.addEventListener("abort", onAbort, { once: true });
    const poll = () => {
      if (settled) return;
      if (predicate()) {
        settled = true;
        cancelTimeout();
        lifetime.signal.removeEventListener("abort", onAbort);
        resolve();
        return;
      }
      if (!lifetime.active) return;
      cancelPoll = lifetime.later(5, poll);
    };
    cancelPoll = lifetime.later(5, poll);
  });
}

async function hostFixture(
  test: TestContext,
  options?: {
    readonly authenticate?: (
      input: SessionAuth,
      devicePublicKey: string,
    ) => Promise<SessionAuthResult>;
  },
) {
  const lifetime = new Lifetime();
  const hostResources = relayResources();
  const brokerResources = relayResources();
  const viewerResources = relayResources();
  const hosts = new Set<RelayHost>();
  const brokers = new Map<string, RelayBroker>();
  const connections = new Set<PacketConnection>();
  const hostConnections = new Map<string, PacketConnection>();
  const blockedNodes = new Set<string>();
  const viewerSessions = new Set<RelaySession>();
  const restores: Array<() => void> = [];
  const environmentId = "relay-handshake-capacity-env";

  const retireAll = () => {
    lifetime.retire();
    for (const session of viewerSessions) session.retire();
    for (const host of hosts) host.retire();
    for (const connection of connections) connection.retire();
    for (const broker of brokers.values()) broker.retire();
  };
  test.signal.addEventListener("abort", retireAll, { once: true });
  test.onTestFinished(async () => {
    retireAll();
    await Promise.all([...viewerSessions].map((session) => session.close()));
    await Promise.all([...hosts].map((host) => host.close()));
    await Promise.all([...connections].map((connection) => connection.close()));
    await Promise.all([...brokers.values()].map((broker) => broker.close()));
    await lifetime.close();
    for (const restore of restores.splice(0).toReversed()) restore();
    expect(hostResources.owners.current).toBe(0);
    expect(hostResources.pending.current).toBe(0);
    expect(brokerResources.owners.current).toBe(0);
    expect(brokerResources.pending.current).toBe(0);
    expect(viewerResources.owners.current).toBe(0);
    expect(viewerResources.pending.current).toBe(0);
  });

  const now = epochNow;
  const [root, nodeAKey, nodeBKey, hostIdentity, hostAdmission, viewerAdmission, viewerDevice] =
    await Promise.all([
      createIdentity(),
      createIdentity(),
      createIdentity(),
      createIdentity(),
      createIdentity(),
      createIdentity(),
      createIdentity(),
    ]);
  const nodeAId = deriveIdentityId("node", nodeAKey.publicKey);
  const nodeBId = deriveIdentityId("node", nodeBKey.publicKey);
  const network: NetworkDescriptor = await signNetwork({
    root,
    revision: 1,
    expiresAt: now() + 3_600_000,
    nodes: [
      { id: nodeAId, publicKey: nodeAKey.publicKey, url: "wss://relay-a.example/v1/relay" },
      { id: nodeBId, publicKey: nodeBKey.publicKey, url: "wss://relay-b.example/v1/relay" },
    ],
  });
  const locator = selfServiceHostLocator(network.networkId, hostAdmission.publicKey);

  const authorities = new Map<string, HostReservationAuthority>([
    [nodeAId, makeReservations(network.networkId, nodeAId, now, randomOpaque(16))],
    [nodeBId, makeReservations(network.networkId, nodeBId, now, randomOpaque(16))],
  ]);
  for (const nodeId of [nodeAId, nodeBId]) {
    brokers.set(
      nodeId,
      new RelayBroker({
        network,
        nodeId,
        grants: [],
        selfService: true,
        reservations: authorities.get(nodeId)!,
        resources: brokerResources,
        now,
      }),
    );
  }

  const work: HostWorkClient = {
    async acquire(scope, _lifetime, previous) {
      return authorities
        .get(scope.node.id)!
        .authorize(scope.locator, scope.admissionIdentity.publicKey, previous?.credential);
    },
    async release() {},
  };

  const defaultAuthenticate = async (input: SessionAuth): Promise<SessionAuthResult> => {
    if (input.credential !== "valid-credential") throw new RelayError("AUTH_REJECTED");
    return {
      environmentId: input.environmentId,
      bearerToken: "bearer-token-ok",
      role: "client",
      expiresAt: now() + 3_600_000,
    };
  };

  const host = new RelayHost({
    network,
    identity: hostIdentity,
    credentials: [nodeAId, nodeBId].map((nodeId) => ({
      nodeId,
      locator,
      token: null,
      admissionIdentity: hostAdmission,
    })),
    dial: (node, resources) => {
      if (blockedNodes.has(node.id)) throw new RelayError("UNAVAILABLE");
      const duplex = createDuplex(resources, brokerResources);
      connections.add(duplex.endpoint);
      connections.add(duplex.broker);
      hostConnections.set(node.id, duplex.endpoint);
      void duplex.broker.opened.then(
        () => {
          brokers.get(node.id)!.accept(duplex.broker);
        },
        () => {},
      );
      return duplex.endpoint;
    },
    handlers: {
      authenticate: options?.authenticate ?? defaultAuthenticate,
    },
    work,
    resources: hostResources,
    measureLatency: async (node) => (node.id === nodeAId ? 5 : 15),
  });
  hosts.add(host);
  await host.start();
  expect(host.stats().servingNodes).toEqual([nodeAId, nodeBId]);

  const ticketPool = new Map<string, ResumeTicket[]>();
  const mintTickets = async (nodeId: string, count: number): Promise<ResumeTicket[]> => {
    const collected: ResumeTicket[] = [];
    const pooled = ticketPool.get(nodeId);
    if (pooled && pooled.length > 0) {
      collected.push(...pooled.splice(0, count));
    }
    while (collected.length < count) {
      const batch = await host.mintResumeTickets(viewerAdmission.publicKey);
      for (const ticket of batch) {
        if (ticket.nodeId === nodeId && collected.length < count) {
          collected.push(ticket);
        } else {
          const bucket = ticketPool.get(ticket.nodeId) ?? [];
          bucket.push(ticket);
          ticketPool.set(ticket.nodeId, bucket);
        }
      }
      if (batch.every((ticket) => ticket.nodeId !== nodeId)) break;
    }
    expect(collected).toHaveLength(count);
    return collected;
  };

  const attachViewer = async (ticket: ResumeTicket) => {
    const duplex = createDuplex(viewerResources, brokerResources);
    connections.add(duplex.endpoint);
    connections.add(duplex.broker);
    const leg = new RelayLeg(duplex.endpoint, viewerResources, network.networkId, ticket.nodeId);
    await Promise.all([duplex.endpoint.opened, duplex.broker.opened]);
    brokers.get(ticket.nodeId)!.accept(duplex.broker);
    const offered = Promise.withResolvers<EndpointCircuit>();
    leg.onOffer((id, offer) => offered.resolve(leg.circuit(id, offer, "viewer")));
    const hello = await leg.hello;
    const unsigned = {
      locator,
      registrationId: ticket.registrationId,
      viewerCircuitNonce: randomOpaque(16),
      admissionPublicKey: viewerAdmission.publicKey,
      ticket: ticket.token,
      recovery: false,
    };
    leg.send(OUTER.ATTACH, ZERO_CIRCUIT, {
      ...unsigned,
      signature: await signBytes(viewerAdmission, admissionProof(hello, unsigned)),
    });
    const circuit = await offered.promise;
    return { leg, duplex, circuit };
  };

  const openViewerSession = async (
    circuit: EndpointCircuit,
    device: RelayIdentity = viewerDevice,
  ) => {
    const session = await RelaySession.open({
      circuit,
      direction: "viewer",
      identity: device,
      expectedHostKey: hostIdentity.publicKey,
    });
    viewerSessions.add(session);
    return session;
  };

  const spyOnSessionOpen = (
    implementation: (
      original: typeof RelaySession.open,
      input: Parameters<typeof RelaySession.open>[0],
    ) => ReturnType<typeof RelaySession.open>,
  ) => {
    const original = RelaySession.open.bind(RelaySession);
    const spy = vi
      .spyOn(RelaySession, "open")
      .mockImplementation((input) => implementation(original, input));
    restores.push(() => spy.mockRestore());
    return spy;
  };

  return {
    lifetime,
    host,
    nodeAId,
    nodeBId,
    hostResources,
    brokerResources,
    viewerResources,
    hostConnections,
    environmentId,
    mintTickets,
    blockNodeDial: (nodeId: string) => {
      blockedNodes.add(nodeId);
    },
    attachViewer,
    openViewerSession,
    spyOnSessionOpen,
  };
}

describe("RelayHost handshake capacity ownership", () => {
  it(
    "releases pending handshake slots on early return when a leg closes after RelaySession.open resolves, preserving full capacity on surviving legs",
    { timeout: 15_000 },
    async (test) => {
      const f = await hostFixture(test);
      const limit = RELAY_LIMITS.hostPendingHandshakes;
      const nodeBTickets = await f.mintTickets(f.nodeBId, limit);
      const nodeATickets = await f.mintTickets(f.nodeAId, limit + 1);

      const capturedHostSessions: RelaySession[] = [];
      const allOpened = Promise.withResolvers<void>();
      const releaseHostOpen = Promise.withResolvers<void>();
      let interceptHostOpen = true;

      f.spyOnSessionOpen(async (original, input) => {
        const opened = await original(input);
        if (input.direction === "host" && interceptHostOpen) {
          capturedHostSessions.push(opened);
          if (capturedHostSessions.length === limit) allOpened.resolve();
          await releaseHostOpen.promise;
        }
        return opened;
      });

      const nodeBViewers = await Promise.all(
        nodeBTickets.map(async (ticket) => {
          const attached = await f.attachViewer(ticket);
          void f.openViewerSession(attached.circuit).catch(() => {});
          return attached;
        }),
      );

      await allOpened.promise;
      expect(f.host.stats().pendingHandshakes).toBe(limit);
      expect(f.host.stats().sessions).toBe(0);

      // Retire only node B's leg before RelayHost's .then() runs for the 8 already-opened sessions.
      // Prevent background reconcile ticks from re-dialing node B while verifying surviving node A.
      f.blockNodeDial(f.nodeBId);
      const connB = f.hostConnections.get(f.nodeBId)!;
      connB.retire();
      releaseHostOpen.resolve();

      await connB.closed;
      await Promise.all(capturedHostSessions.map((session) => session.closed));
      await Promise.all(nodeBViewers.map((attached) => attached.duplex.endpoint.closed));
      // Once only node A's PacketConnection holds an owner in hostResources, every opening's finally has finished.
      await waitUntil(() => f.hostResources.owners.current === 1, f.lifetime);

      expect(f.host.active).toBe(true);
      expect(f.host.stats().servingNodes).toEqual([f.nodeAId]);
      expect(f.host.stats().pendingHandshakes).toBe(0);
      expect(f.host.stats().sessions).toBe(0);
      expect(capturedHostSessions.every((session) => !session.active)).toBe(true);

      // Confirm the surviving node A leg still has the full hostPendingHandshakes capacity.
      interceptHostOpen = false;
      const nodeASessions = await Promise.all(
        nodeATickets.slice(0, limit).map(async (ticket) => {
          const attached = await f.attachViewer(ticket);
          const session = await f.openViewerSession(attached.circuit);
          return {
            session,
            close: async () => {
              await session.close();
              await attached.duplex.endpoint.close();
            },
          };
        }),
      );
      await waitUntil(() => f.host.stats().sessions === limit, f.lifetime);
      expect(f.host.stats().pendingHandshakes).toBe(limit);

      // A 9th concurrent pre-auth offer must be rejected immediately with OUTER.CLOSE.
      const ninth = await f.attachViewer(nodeATickets[limit]!);
      await ninth.duplex.endpoint.closed;
      expect(f.host.stats().pendingHandshakes).toBe(limit);

      // Authorizing one viewer frees exactly one pending slot while keeping all 8 sessions live.
      await nodeASessions[0]!.session.authenticate({
        environmentId: f.environmentId,
        operation: "resume",
        credential: "valid-credential",
      });
      await waitUntil(() => f.host.stats().pendingHandshakes === limit - 1, f.lifetime);
      expect(f.host.stats().sessions).toBe(limit);

      await Promise.all(nodeASessions.map((entry) => entry.close()));
      await waitUntil(
        () => f.host.stats().pendingHandshakes === 0 && f.host.stats().sessions === 0,
        f.lifetime,
      );
    },
  );

  it("releases pending handshake capacity exactly once on promotion and never double-decrements a sibling handshake on close", async (test) => {
    const f = await hostFixture(test);
    const tickets = await f.mintTickets(f.nodeAId, 3);

    const first = await f.attachViewer(tickets[0]!);
    const firstSession = await f.openViewerSession(first.circuit);
    const sibling = await f.attachViewer(tickets[1]!);
    const siblingSession = await f.openViewerSession(sibling.circuit);

    await waitUntil(() => f.host.stats().sessions === 2, f.lifetime);
    expect(f.host.stats().pendingHandshakes).toBe(2);

    // Normal promotion releases first's pending handshake slot once.
    await firstSession.authenticate({
      environmentId: f.environmentId,
      operation: "resume",
      credential: "valid-credential",
    });
    await waitUntil(() => f.host.stats().pendingHandshakes === 1, f.lifetime);
    expect(f.host.stats().sessions).toBe(2);

    // Closing the already-promoted session must not decrement sibling's pending handshake slot.
    await firstSession.close();
    await first.duplex.endpoint.close();
    await waitUntil(() => f.host.stats().sessions === 1, f.lifetime);
    expect(f.host.stats().pendingHandshakes).toBe(1);

    // Racing promotion (authorized) and immediate close must release only the third session's slot.
    const third = await f.attachViewer(tickets[2]!);
    const thirdSession = await f.openViewerSession(third.circuit);
    await waitUntil(() => f.host.stats().sessions === 2, f.lifetime);
    expect(f.host.stats().pendingHandshakes).toBe(2);

    await thirdSession.authenticate({
      environmentId: f.environmentId,
      operation: "resume",
      credential: "valid-credential",
    });
    thirdSession.retire();
    third.duplex.endpoint.retire();
    await thirdSession.close();
    await third.duplex.endpoint.close();
    await waitUntil(() => f.host.stats().sessions === 1, f.lifetime);
    expect(f.host.stats().pendingHandshakes).toBe(1);

    // Closing the unauthenticated sibling releases its single slot cleanly.
    await siblingSession.close();
    await sibling.duplex.endpoint.close();
    await waitUntil(
      () => f.host.stats().sessions === 0 && f.host.stats().pendingHandshakes === 0,
      f.lifetime,
    );
  });

  it("releases pending handshake capacity across Noise failure, pre-auth close, circuit close before adoption, and synchronous admission failures", async (test) => {
    const f = await hostFixture(test);
    const nodeATickets = await f.mintTickets(f.nodeAId, 4);
    const nodeBTickets = await f.mintTickets(f.nodeBId, 1);

    // 1. Corrupt Noise handshake rejects RelaySession.open -> releases preauth and jobOwner.
    const badNoise = await f.attachViewer(nodeATickets[0]!);
    await badNoise.circuit.accepted;
    badNoise.circuit.raw.send(new Uint8Array([0x00, 0x10, ...new Uint8Array(16).fill(0xaa)]));
    await badNoise.duplex.endpoint.closed;
    await waitUntil(
      () => f.host.stats().pendingHandshakes === 0 && f.hostResources.owners.current === 2,
      f.lifetime,
    );
    expect(f.host.stats().sessions).toBe(0);

    // 2. Adopted session fails auth and closes without ever authorizing -> releases once on close.
    const denied = await f.attachViewer(nodeATickets[1]!);
    const deniedSession = await f.openViewerSession(denied.circuit);
    await waitUntil(() => f.host.stats().sessions === 1, f.lifetime);
    expect(f.host.stats().pendingHandshakes).toBe(1);
    await expect(
      deniedSession.authenticate({
        environmentId: f.environmentId,
        operation: "resume",
        credential: "wrong-credential",
      }),
    ).rejects.toMatchObject({ code: "AUTH_REJECTED" });
    expect(f.host.stats().pendingHandshakes).toBe(1);
    await deniedSession.close();
    await denied.duplex.endpoint.close();
    await waitUntil(
      () =>
        f.host.stats().pendingHandshakes === 0 &&
        f.host.stats().sessions === 0 &&
        f.hostResources.owners.current === 2,
      f.lifetime,
    );

    // 3. Circuit closes via OUTER.CLOSE between RelaySession.open resolving and RelayHost adopting it
    //    while the host leg connection remains active.
    const hostOpened = Promise.withResolvers<RelaySession>();
    const releaseAdopt = Promise.withResolvers<void>();
    let interceptCircuitRace = true;
    f.spyOnSessionOpen(async (original, input) => {
      const opened = await original(input);
      if (input.direction === "host" && interceptCircuitRace) {
        interceptCircuitRace = false;
        hostOpened.resolve(opened);
        await releaseAdopt.promise;
      }
      return opened;
    });
    const circuitRace = await f.attachViewer(nodeATickets[2]!);
    const viewerRaceSessionPromise = f.openViewerSession(circuitRace.circuit);
    void viewerRaceSessionPromise.catch(() => {});
    const raceHostSession = await hostOpened.promise;
    expect(f.host.stats().pendingHandshakes).toBe(1);

    circuitRace.circuit.retire();
    await waitUntil(() => !raceHostSession.circuit.isActive, f.lifetime);
    releaseAdopt.resolve();

    await raceHostSession.closed;
    await circuitRace.duplex.endpoint.closed;
    await waitUntil(
      () => f.hostResources.owners.current === 2 && f.host.stats().pendingHandshakes === 0,
      f.lifetime,
    );
    expect(f.host.stats().sessions).toBe(0);
    expect(f.host.stats().servingNodes).toEqual([f.nodeAId, f.nodeBId]);

    // 4. Synchronous jobOwner exhaustion (owners has 1 slot left: circuit takes it, jobOwner fails).
    const reserveOwners = f.hostResources.owners.reserve(f.hostResources.owners.available - 1);
    expect(reserveOwners).toBeDefined();
    try {
      const ownerExhausted = await f.attachViewer(nodeATickets[3]!);
      await ownerExhausted.duplex.endpoint.closed;
    } finally {
      reserveOwners!();
    }
    await waitUntil(
      () => f.host.stats().pendingHandshakes === 0 && f.hostResources.owners.current === 2,
      f.lifetime,
    );
    expect(f.host.stats().servingNodes).toEqual([f.nodeAId, f.nodeBId]);

    // 5. Synchronous circuit.accept() failure (pending has exact ownerPendingBytes left, so leg.send
    //    for OUTER.ACCEPT throws BUSY after circuit and jobOwner were reserved).
    const reservePending = f.hostResources.pending.reserve(
      f.hostResources.pending.available - RELAY_LIMITS.ownerPendingBytes,
    );
    expect(reservePending).toBeDefined();
    const connB = f.hostConnections.get(f.nodeBId)!;
    try {
      const acceptFailed = await f.attachViewer(nodeBTickets[0]!);
      await Promise.all([connB.closed, acceptFailed.duplex.endpoint.closed]);
    } finally {
      reservePending!();
    }
    await waitUntil(() => f.hostResources.owners.current === 1, f.lifetime);
    expect(f.host.stats().pendingHandshakes).toBe(0);
    expect(f.host.stats().sessions).toBe(0);
    expect(f.hostResources.pending.current).toBe(0);
    expect(f.host.active).toBe(true);
    expect(f.host.stats().servingNodes).toEqual([f.nodeAId]);
  });

  it("releases pending handshake capacity on late RelaySession.open completion after leg close", async (test) => {
    const f = await hostFixture(test);
    const [nodeBTicket] = await f.mintTickets(f.nodeBId, 1);
    const [nodeATicket] = await f.mintTickets(f.nodeAId, 1);

    const captured = Promise.withResolvers<RelaySession>();
    const releaseLate = Promise.withResolvers<void>();
    let intercept = true;
    f.spyOnSessionOpen(async (original, input) => {
      const opened = await original(input);
      if (input.direction === "host" && intercept) {
        intercept = false;
        captured.resolve(opened);
        await releaseLate.promise;
      }
      return opened;
    });

    const lateViewer = await f.attachViewer(nodeBTicket!);
    const lateViewerSession = f.openViewerSession(lateViewer.circuit);
    void lateViewerSession.catch(() => {});
    const hostSession = await captured.promise;

    // Fully close node B's leg while RelaySession.open has not returned to RelayHost yet.
    const connB = f.hostConnections.get(f.nodeBId)!;
    await connB.close();
    await lateViewer.duplex.endpoint.closed;
    expect(f.host.stats().pendingHandshakes).toBe(1);

    // Late completion after leg close closes the orphaned session and releases both slot and jobOwner.
    releaseLate.resolve();
    await hostSession.closed;
    await waitUntil(() => f.hostResources.owners.current === 1, f.lifetime);
    expect(hostSession.active).toBe(false);
    expect(f.host.stats().pendingHandshakes).toBe(0);
    expect(f.host.stats().sessions).toBe(0);

    // Surviving node A leg still completes a normal viewer handshake and authentication.
    const healthy = await f.attachViewer(nodeATicket!);
    const healthySession = await f.openViewerSession(healthy.circuit);
    const auth = await healthySession.authenticate({
      environmentId: f.environmentId,
      operation: "resume",
      credential: "valid-credential",
    });
    expect(auth.bearerToken).toBe("bearer-token-ok");
    await waitUntil(() => f.host.stats().pendingHandshakes === 0, f.lifetime);
    expect(f.host.stats().sessions).toBe(1);
  });

  it("joins late opening completion and in-flight adopted pre-auth cleanup before RelayHost.close resolves", async (test) => {
    const authStarted = Promise.withResolvers<void>();
    const releaseAuth = Promise.withResolvers<void>();
    const f = await hostFixture(test, {
      authenticate: async (input) => {
        authStarted.resolve();
        await releaseAuth.promise;
        return {
          environmentId: input.environmentId,
          bearerToken: "late-bearer",
          role: "client",
          expiresAt: epochNow() + 3_600_000,
        };
      },
    });
    const tickets = await f.mintTickets(f.nodeAId, 2);

    // Viewer 1: adopted into sessions, with an in-flight authenticate handler.
    const adoptedViewer = await f.attachViewer(tickets[0]!);
    const adoptedSession = await f.openViewerSession(adoptedViewer.circuit);
    await waitUntil(() => f.host.stats().sessions === 1, f.lifetime);
    const authPromise = adoptedSession.authenticate({
      environmentId: f.environmentId,
      operation: "resume",
      credential: "valid-credential",
    });
    void authPromise.catch(() => {});
    await authStarted.promise;

    // Viewer 2: RelaySession.open held so it completes late after host.retire().
    const lateOpened = Promise.withResolvers<RelaySession>();
    const releaseLateOpen = Promise.withResolvers<void>();
    let intercept = true;
    f.spyOnSessionOpen(async (original, input) => {
      const opened = await original(input);
      if (input.direction === "host" && intercept) {
        intercept = false;
        lateOpened.resolve(opened);
        await releaseLateOpen.promise;
      }
      return opened;
    });

    const lateViewer = await f.attachViewer(tickets[1]!);
    const lateViewerSession = f.openViewerSession(lateViewer.circuit);
    void lateViewerSession.catch(() => {});
    const lateHostSession = await lateOpened.promise;

    expect(f.host.stats().pendingHandshakes).toBe(2);
    expect(f.host.stats().sessions).toBe(1);

    // Begin host.close(), wait until leg connections close so host.close() is parked on
    // openings + session cleanup, then unblock both the late open completion and in-flight auth.
    const connA = f.hostConnections.get(f.nodeAId)!;
    const connB = f.hostConnections.get(f.nodeBId)!;
    const closing = f.host.close();
    expect(f.host.active).toBe(false);
    await Promise.all([connA.closed, connB.closed]);
    expect(f.host.stats().pendingHandshakes).toBe(2);
    expect(f.host.stats().sessions).toBe(1);

    releaseLateOpen.resolve();
    releaseAuth.resolve();
    await closing;

    // Immediately upon host.close() resolution (no extra ticks), every slot and owner must be released.
    expect(lateHostSession.active).toBe(false);
    expect(f.host.stats().pendingHandshakes).toBe(0);
    expect(f.host.stats().sessions).toBe(0);
    expect(f.hostResources.owners.current).toBe(0);
    expect(f.hostResources.pending.current).toBe(0);
  });
});
