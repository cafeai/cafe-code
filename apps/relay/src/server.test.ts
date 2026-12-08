import { deepStrictEqual } from "node:assert";
import * as net from "node:net";
import { describe, expect, it, type TestContext } from "vitest";
import { startRelayServer, peerPrefix } from "./server.ts";
import { createIdentity, deriveIdentityId, sha256, signBytes } from "@cafecode/relay/crypto";
import { opaque, randomOpaque, unopaque, utf8 } from "@cafecode/relay/bytes";
import { signNetwork } from "@cafecode/relay/descriptor";
import { connectNative } from "@cafecode/relay/nativeWire";
import { RelayLeg, type EndpointCircuit } from "@cafecode/relay/leg";
import { relayResources, type PacketConnection } from "@cafecode/relay/wire";
import { admissionProof } from "@cafecode/relay/broker";
import { RELAY_LIMITS } from "@cafecode/relay/limits";
import { OUTER, ZERO_CIRCUIT } from "@cafecode/relay/protocol";
import { epochNow, Lifetime } from "@cafecode/relay/lifetime";
import { NativeHostWorkClient } from "@cafecode/relay/nativeHostWork";
import type { HostReservation } from "@cafecode/relay/hostWork";
import { RelaySession, type SessionHandlers } from "@cafecode/relay/session";
import { RelayError } from "@cafecode/relay/errors";
import { fetchRelayed, serveRelayedHttp } from "@cafecode/relay/http";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";
import type * as Clock from "effect/Clock";
import WebSocket from "ws";

async function fixture(
  test: TestContext,
  clock?: Clock.Clock,
  beforeClose: () => void = () => {},
  forwardedIpKeys?: readonly string[],
  hostWorkEnabled = true,
) {
  let retired = false;
  const work = new NativeHostWorkClient(),
    workLifetime = new Lifetime();
  const held = new Set<PacketConnection>();
  let server: Awaited<ReturnType<typeof startRelayServer>> | undefined;
  const retire = () => {
    retired = true;
    workLifetime.retire();
    beforeClose();
    for (const connection of held) connection.retire();
    void server?.close();
  };
  test.signal.addEventListener("abort", retire, { once: true });
  const close = async () => {
    retire();
    await Promise.all([...held].map((connection) => connection.close()));
    await server?.close();
    await work.close();
    await workLifetime.close();
  };
  test.onTestFinished(close);
  const [root, node, admission, host, viewer, viewerAdmission] = await Promise.all(
    Array.from({ length: 6 }, () => createIdentity()),
  );
  const identities = {
    root: root!,
    node: node!,
    admission: admission!,
    host: host!,
    viewer: viewer!,
    viewerAdmission: viewerAdmission!,
  };
  const nodeId = deriveIdentityId("node", identities.node.publicKey),
    locator = randomOpaque(),
    token = randomOpaque();
  const network = await signNetwork({
    root: identities.root,
    revision: 1,
    expiresAt: epochNow() + 3_600_000,
    nodes: [{ id: nodeId, publicKey: identities.node.publicKey, url: "ws://127.0.0.1:1/v1/relay" }],
  });
  if (retired) throw new Error("fixture-retired");
  server = await startRelayServer({
    network,
    nodeId,
    grants: [
      {
        locator,
        admissionPublicKey: identities.admission.publicKey,
        tokenDigest: opaque(sha256(unopaque(token, 32))),
      },
    ],
    host: "127.0.0.1",
    port: 0,
    allowLoopbackTest: true,
    hostWork: { enabled: hostWorkEnabled, difficulty: 8, reservationMs: 600_000 },
    ...(forwardedIpKeys ? { forwardedIpKeys } : {}),
  });
  if (retired) {
    await server.close();
    throw new Error("fixture-retired");
  }
  const resources = relayResources(clock);
  const connect = () => {
    const connection = connectNative(`ws://127.0.0.1:${server!.port}/v1/relay`, resources);
    held.add(connection);
    if (retired) connection.retire();
    return new RelayLeg(connection, resources, network.networkId, nodeId);
  };
  const reserve = (previous?: HostReservation) =>
    work.acquire(
      {
        network,
        node: { ...network.nodes[0]!, url: `ws://127.0.0.1:${server!.port}/v1/relay` },
        locator,
        capacityToken: token,
        admissionIdentity: identities.admission,
        allowLoopbackTest: true,
      },
      workLifetime,
      previous,
    );
  return {
    ...identities,
    network,
    nodeId,
    locator,
    token,
    server,
    connect,
    resources,
    close,
    reserve,
  };
}

async function sessions(
  test: TestContext,
  handlers: SessionHandlers,
  clock?: Clock.Clock,
  beforeClose: () => void = () => {},
) {
  const f = await fixture(test, clock, beforeClose),
    hostLeg = f.connect();
  const hostOffered = Promise.withResolvers<EndpointCircuit>();
  hostLeg.onOffer((id, offer) => {
    const circuit = hostLeg.circuit(id, offer, "host");
    circuit.accept();
    hostOffered.resolve(circuit);
  });
  const paid = await f.reserve();
  const registration = await hostLeg.register(f.locator, f.token, f.admission, 0, paid.credential);
  const ticket = (await hostLeg.mintTickets(registration.registrationId, "invite", null))
    .tickets[0]!;
  const viewerLeg = f.connect(),
    viewerOffered = Promise.withResolvers<EndpointCircuit>();
  viewerLeg.onOffer((id, offer) => viewerOffered.resolve(viewerLeg.circuit(id, offer, "viewer")));
  const hello = await viewerLeg.hello;
  const request = {
    locator: f.locator,
    registrationId: registration.registrationId,
    viewerCircuitNonce: randomOpaque(16),
    admissionPublicKey: f.viewerAdmission.publicKey,
    ticket: ticket.token,
    recovery: false,
  };
  viewerLeg.send(OUTER.ATTACH, ZERO_CIRCUIT, {
    ...request,
    signature: await signBytes(f.viewerAdmission, admissionProof(hello, request)),
  });
  const [hostCircuit, viewerCircuit] = await Promise.all([
    hostOffered.promise,
    viewerOffered.promise,
  ]);
  const [host, viewer] = await Promise.all([
    RelaySession.open({ circuit: hostCircuit, direction: "host", identity: f.host, handlers }),
    RelaySession.open({
      circuit: viewerCircuit,
      direction: "viewer",
      identity: f.viewer,
      expectedHostKey: f.host.publicKey,
    }),
  ]);
  test.onTestFinished(async () => {
    beforeClose();
    await host.close();
    await viewer.close();
  });
  return { ...f, host, viewer, hostConnection: hostLeg.connection };
}

describe("native single-hop relay", () => {
  it("reserves and reclaims without a solver cooldown when host work is disabled", async (test) => {
    const f = await fixture(test, undefined, () => {}, undefined, false);
    const first = await f.reserve(),
      second = await f.reserve();
    expect(second.credential.id).not.toBe(first.credential.id);
    const leg = f.connect();
    await leg.register(f.locator, f.token, f.admission, 0, second.credential);
    expect(f.server.stats()).toMatchObject({
      registrations: 1,
      hostReservations: { reservations: 1, receipts: 2 },
    });
    await f.close();
  });

  it("lets a restarted desktop reclaim its slot with fresh work without accepting an old release", async (test) => {
    const client = new NativeHostWorkClient(),
      lifetime = new Lifetime();
    test.signal.addEventListener("abort", () => lifetime.retire(), { once: true });
    test.onTestFinished(async () => {
      lifetime.retire();
      await client.close();
      await lifetime.close();
    });
    const f = await fixture(test),
      previous = await f.reserve();
    const scope = {
      network: f.network,
      node: { ...f.network.nodes[0]!, url: `ws://127.0.0.1:${f.server.port}/v1/relay` },
      locator: f.locator,
      capacityToken: f.token,
      admissionIdentity: f.admission,
      allowLoopbackTest: true,
    };
    const replacement = await client.acquire(scope, lifetime);
    expect(replacement.credential.id).not.toBe(previous.credential.id);
    await client.release(scope, previous);
    const leg = f.connect();
    await leg.register(f.locator, f.token, f.admission, 0, replacement.credential);
    expect(f.server.stats()).toMatchObject({
      registrations: 1,
      hostReservations: { reservations: 1, receipts: 2 },
    });
    await f.close();
  });
  it("refuses an enrolled host that has not paid for a reservation", async (test) => {
    const f = await fixture(test),
      leg = f.connect();
    await expect(leg.register(f.locator, f.token, f.admission)).rejects.toThrow();
    await leg.connection.close();
    expect(f.server.stats()).toMatchObject({
      registrations: 0,
      hostReservations: { reservations: 0, receipts: 0 },
    });
    await f.close();
  });
  it("reuses one paid slot on reconnect and retires only its previous registration", async (test) => {
    const f = await fixture(test),
      paid = await f.reserve(),
      first = f.connect();
    const before = await first.register(f.locator, f.token, f.admission, 0, paid.credential);
    expect(await f.reserve(paid)).toEqual(paid);
    const second = f.connect(),
      after = await second.register(f.locator, f.token, f.admission, 0, paid.credential);
    expect(after.registrationId).not.toBe(before.registrationId);
    await first.connection.closed;
    expect(f.server.stats()).toMatchObject({
      registrations: 1,
      hostReservations: { reservations: 1, receipts: 1 },
    });
    await f.close();
    expect(f.server.stats()).toMatchObject({
      registrations: 0,
      nativeSockets: 0,
      hostReservations: { reservations: 0, checking: 0 },
    });
  });
  it("carries real Noise over native sockets and releases exact circuit/socket owners", async (test) => {
    const f = await fixture(test),
      hostLeg = f.connect();
    const offered = Promise.withResolvers<EndpointCircuit>();
    hostLeg.onOffer((id, offer) => {
      const circuit = hostLeg.circuit(id, offer, "host");
      circuit.accept();
      offered.resolve(circuit);
    });
    const paid = await f.reserve();
    const registration = await hostLeg.register(
      f.locator,
      f.token,
      f.admission,
      0,
      paid.credential,
    );
    const ticket = (await hostLeg.mintTickets(registration.registrationId, "invite", null))
      .tickets[0]!;
    const viewerLeg = f.connect(),
      viewerOffered = Promise.withResolvers<EndpointCircuit>();
    viewerLeg.onOffer((id, offer) => viewerOffered.resolve(viewerLeg.circuit(id, offer, "viewer")));
    const hello = await viewerLeg.hello;
    const request = {
      locator: f.locator,
      registrationId: registration.registrationId,
      viewerCircuitNonce: randomOpaque(16),
      admissionPublicKey: f.viewerAdmission.publicKey,
      ticket: ticket.token,
      recovery: false,
    };
    viewerLeg.send(OUTER.ATTACH, ZERO_CIRCUIT, {
      ...request,
      signature: await signBytes(f.viewerAdmission, admissionProof(hello, request)),
    });
    const [hostCircuit, viewerCircuit] = await Promise.all([
      offered.promise,
      viewerOffered.promise,
    ]);
    const [host, viewer] = await Promise.all([
      hostCircuit.secure(f.host),
      viewerCircuit.secure(f.viewer, f.host.publicKey),
    ]);
    expect(host.remotePublicKey).toBe(f.viewer.publicKey);
    expect(viewer.remotePublicKey).toBe(f.host.publicKey);
    const received = Promise.withResolvers<Uint8Array>();
    host.stream.addEventListener(
      "message",
      (event) => {
        const bytes = event.data.subarray();
        hostCircuit.consumedPlaintext(bytes.byteLength);
        received.resolve(bytes);
      },
      { once: true },
    );
    viewer.stream.send(utf8.encode("native-ciphertext-only-canary"));
    expect(await received.promise).toEqual(utf8.encode("native-ciphertext-only-canary"));
    hostCircuit.authorize();
    expect(f.server.stats().circuits).toBe(1);
    viewerCircuit.retire();
    // Both callers must join the same complete native shutdown while the
    // original connections are still admitted, including their raw sockets.
    const closing = f.server.close();
    await f.server.close();
    expect(f.server.stats()).toMatchObject({
      owners: 0,
      nativeSockets: 0,
      pendingBytes: 0,
      circuits: 0,
      registrations: 0,
    });
    await closing;
    await viewerLeg.connection.close();
    await hostLeg.connection.close();
    expect(f.resources.owners.current).toBe(0);
    expect(f.resources.pending.current).toBe(0);
  });
  it("groups native IPv6 aliases by /64", () => {
    expect(peerPrefix("2001:0db8:0:0:1:2:3:4")).toBe(peerPrefix("2001:db8::abcd"));
    expect(peerPrefix("::ffff:192.0.2.2")).toBe(peerPrefix("192.0.2.2"));
    expect(peerPrefix("2001:db8:0:1::1")).not.toBe(peerPrefix("2001:db8::1"));
    expect(() => peerPrefix(undefined)).toThrow();
  });

  it("charges real WebSocket upgrades to authenticated client addresses and rejects spoofed quota rotation", async (test) => {
    const key = randomOpaque(),
      held = new Set<WebSocket>(),
      closing = new Set<Promise<void>>();
    const retire = () => {
      for (const socket of held) socket.terminate();
    };
    test.signal.addEventListener("abort", retire, { once: true });
    test.onTestFinished(async () => {
      retire();
      await Promise.all(closing);
    });
    const f = await fixture(test, undefined, retire, [key]);
    const upgrade = (client: string, credential?: string) =>
      new Promise<boolean>((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${f.server.port}/v1/relay`, "cafe-relay.v1", {
          perMessageDeflate: false,
          headers: {
            "cf-connecting-ip": client,
            ...(credential ? { "x-cafe-relay-forward-key": credential } : {}),
          },
        });
        held.add(socket);
        let opened = false;
        const close = new Promise<void>((joined) =>
          socket.once("close", () => {
            held.delete(socket);
            joined();
            resolve(opened);
          }),
        );
        closing.add(close);
        socket.on("error", () => {});
        socket.once("open", () => {
          opened = true;
          socket.close();
        });
        if (test.signal.aborted) socket.terminate();
      });
    for (let index = 0; index < 4; index++) expect(await upgrade("203.0.113.1", key)).toBe(true);
    expect(await upgrade("203.0.113.1", key)).toBe(false);
    expect(await upgrade("203.0.113.2", key)).toBe(true);
    expect(await upgrade("203.0.113.3", randomOpaque())).toBe(false);
    for (let index = 0; index < 5; index++)
      expect(await upgrade(`192.0.2.${index}`)).toBe(index < 4);
    await f.close();
    expect(f.server.stats().nativeSockets).toBe(0);
  });

  it("binds the device, preserves explicit second-factor retry, and streams complete files", async (test) => {
    const secret = randomOpaque(),
      accepted = Promise.withResolvers<void>();
    let authCalls = 0,
      admittedDevice = "";
    const payload = new Uint8Array(102_403).map((_, index) => index % 251);
    const f = await sessions(test, {
      authenticate: async (input, device) => {
        authCalls++;
        admittedDevice = device;
        if (!input.secondFactor) throw new RelayError("SECOND_FACTOR_REQUIRED");
        if (
          input.credential !== secret ||
          input.secondFactor !== "123456" ||
          input.environmentId !== "synthetic-environment"
        )
          throw new RelayError("AUTH_REJECTED");
        return {
          environmentId: input.environmentId,
          bearerToken: "synthetic-session-canary",
          role: "client",
          expiresAt: epochNow() + 60_000,
        };
      },
      open: async (stream, metadata) => {
        expect(metadata).toEqual({ path: "/synthetic-file" });
        expect(await stream.read()).toBeUndefined();
        await stream.accept({ status: 200, length: payload.byteLength });
        accepted.resolve();
        for (let index = 0; index < payload.byteLength; index += 8192)
          await stream.write(payload.subarray(index, index + 8192));
        await stream.finish();
      },
    });
    await expect(
      f.viewer.authenticate({
        environmentId: "synthetic-environment",
        operation: "pair",
        credential: secret,
      }),
    ).rejects.toMatchObject({ code: "SECOND_FACTOR_REQUIRED" });
    expect(authCalls).toBe(1);
    const auth = await f.viewer.authenticate({
      environmentId: "synthetic-environment",
      operation: "pair",
      credential: secret,
      secondFactor: "123456",
    });
    expect(auth.bearerToken).toBe("synthetic-session-canary");
    expect(admittedDevice).toBe(
      f.viewer.remotePublicKey === f.host.remotePublicKey ? "invalid" : f.host.remotePublicKey,
    );
    const stream = await f.viewer.open("http", { path: "/synthetic-file" });
    await stream.finish();
    await accepted.promise;
    expect(await stream.metadata).toEqual({ status: 200, length: payload.byteLength });
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const chunk = await stream.read();
      if (!chunk) break;
      chunks.push(chunk);
      length += chunk.byteLength;
    }
    const actual = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      actual.set(chunk, offset);
      offset += chunk.byteLength;
    }
    expect(sha256(actual)).toEqual(sha256(payload));
    expect(length).toBe(payload.byteLength);
    expect(authCalls).toBe(2);
    await f.viewer.close();
    await f.host.close();
  });

  it("holds a verified second-factor challenge past the anonymous deadline without refreshing its fixed expiry", async (test) => {
    const clockScope = Effect.runSync(Scope.make());
    let f: Awaited<ReturnType<typeof sessions>> | undefined;
    test.onTestFinished(async () => {
      await f?.close();
      await Effect.runPromise(Scope.close(clockScope, Exit.void));
    });
    const clock = await Effect.runPromise(Scope.provide(TestClock.make(), clockScope));
    const scopedClock: Clock.Clock = {
      ...clock,
      sleep: (duration) => Scope.provide(clock.sleep(duration), clockScope),
    };
    let calls = 0;
    f = await sessions(
      test,
      {
        authenticate: async () => {
          calls++;
          throw new RelayError(calls === 1 ? "SECOND_FACTOR_REQUIRED" : "SECOND_FACTOR_REJECTED");
        },
      },
      scopedClock,
    );
    const input = {
      environmentId: "synthetic-environment",
      operation: "pair" as const,
      credential: randomOpaque(),
    };
    await expect(f.viewer.authenticate(input)).rejects.toMatchObject({
      code: "SECOND_FACTOR_REQUIRED",
    });
    await expect(f.viewer.open("http", {})).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await Effect.runPromise(Scope.provide(clock.adjust("10000 millis"), clockScope));
    expect(f.viewer.active).toBe(true);
    expect(f.host.active).toBe(true);
    await expect(
      f.viewer.authenticate({ ...input, secondFactor: "incorrect" }),
    ).rejects.toMatchObject({ code: "SECOND_FACTOR_REJECTED" });
    await Effect.runPromise(Scope.provide(clock.adjust("109999 millis"), clockScope));
    expect(f.viewer.active).toBe(true);
    expect(f.host.active).toBe(true);
    await Effect.runPromise(Scope.provide(clock.adjust("1 millis"), clockScope));
    await Promise.all([f.host.closed, f.viewer.closed]);
    expect(f.host.active).toBe(false);
    expect(f.viewer.active).toBe(false);
    expect(calls).toBe(2);
  });

  it("reports a missing authenticated FIN as incomplete", async (test) => {
    const written = Promise.withResolvers<void>();
    const f = await sessions(test, {
      authenticate: async (input) => ({
        environmentId: input.environmentId,
        bearerToken: "synthetic-bearer",
        role: "client",
        expiresAt: epochNow() + 60_000,
      }),
      open: async (stream) => {
        await stream.accept({ status: 200 });
        await stream.write(utf8.encode("partial"));
        written.resolve();
      },
    });
    await f.viewer.authenticate({
      environmentId: "synthetic-environment",
      operation: "pair",
      credential: randomOpaque(),
    });
    const stream = await f.viewer.open("http", {});
    await stream.finish();
    await written.promise;
    expect(await stream.read()).toEqual(utf8.encode("partial"));
    const finalRead = stream.read();
    await f.host.close();
    await expect(finalRead).rejects.toMatchObject({ code: "INCOMPLETE" });
  });
  it("keeps a large one-way download and its following request on the same authenticated channel", async (test) => {
    let phase = "acquiring",
      received = 0,
      comparisonStartedMs: number | null = null,
      comparisonFinishedMs: number | null = null;
    const startedAt = performance.now();
    const elapsedMs = () =>
      Math.min(60_000, Math.max(0, Math.round(performance.now() - startedAt)));
    const observe = () => ({
      phase,
      received,
      comparisonStartedMs,
      comparisonFinishedMs,
      elapsedMs: elapsedMs(),
    });
    let failure: ReturnType<typeof observe> | undefined;
    const freezeFailure = () => {
      failure ??= observe();
    };
    // Freeze fixed metadata before timeout cleanup can advance the pending
    // request. No payload, path or native error is included in this observation.
    test.signal.addEventListener("abort", freezeFailure, { once: true });
    test.onTestFailed(() => {
      freezeFailure();
      try {
        Effect.runSync(Effect.logError("relay-download-fixture", failure));
      } catch {
        // Passive diagnostics must not replace the original test failure.
      }
    });
    test.onTestFinished(() => test.signal.removeEventListener("abort", freezeFailure));
    const bytes = new Uint8Array(1_048_613).map((_, index) => index % 251);
    const f = await sessions(test, {
      authenticate: async (input) => ({
        environmentId: input.environmentId,
        bearerToken: "synthetic-download-bearer",
        role: "client",
        expiresAt: epochNow() + 60_000,
      }),
      open: async (stream, metadata) =>
        serveRelayedHttp(
          stream,
          metadata,
          async (request) =>
            new Response(request.url.endsWith("/large") ? bytes : "still-connected", {
              headers: { "content-type": "application/octet-stream" },
            }),
        ),
    });
    phase = "authenticating";
    await f.viewer.authenticate({
      environmentId: "synthetic-environment",
      operation: "pair",
      credential: randomOpaque(),
    });
    phase = "opening";
    const response = await fetchRelayed(f.viewer, "/large");
    phase = "reading";
    const reader = response.body!.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      received += next.value.byteLength;
      chunks.push(next.value);
    }
    reader.releaseLock();
    const actual = new Uint8Array(bytes.byteLength);
    let offset = 0;
    for (const chunk of chunks) {
      actual.set(chunk, offset);
      offset += chunk.byteLength;
    }
    phase = "comparing";
    comparisonStartedMs = elapsedMs();
    // Compare every byte without constructing generic property-entry arrays
    // for the two one-megabyte typed arrays.
    deepStrictEqual(actual, bytes);
    comparisonFinishedMs = elapsedMs();
    phase = "following-request";
    const next = await fetchRelayed(f.viewer, "/next");
    expect(await next.text()).toBe("still-connected");
    expect(f.viewer.active).toBe(true);
    expect(f.host.active).toBe(true);
    phase = "complete";
  });

  it("queues an extra HTTP request while bulk-stream slots remain held", async (test) => {
    const bulkLimit = RELAY_LIMITS.bulkStreams;
    const release = Promise.withResolvers<void>();
    const admitted = Promise.withResolvers<void>();
    let active = 0,
      maximum = 0,
      calls = 0;
    const f = await sessions(
      test,
      {
        authenticate: async (input) => ({
          environmentId: input.environmentId,
          bearerToken: "synthetic-queue-bearer",
          role: "client",
          expiresAt: epochNow() + 60_000,
        }),
        open: async (stream, metadata) =>
          serveRelayedHttp(stream, metadata, async () => {
            calls++;
            active++;
            maximum = Math.max(maximum, active);
            if (calls === bulkLimit) admitted.resolve();
            try {
              await release.promise;
              return new Response("queued-response");
            } finally {
              active--;
            }
          }),
      },
      undefined,
      () => release.resolve(),
    );
    await f.viewer.authenticate({
      environmentId: "synthetic-environment",
      operation: "pair",
      credential: randomOpaque(),
    });
    const pending = Promise.all(
      Array.from({ length: bulkLimit + 1 }, (_, index) =>
        fetchRelayed(f.viewer, `/queued-${index}`).then((response) => response.text()),
      ),
    );
    void pending.catch(() => {});
    try {
      await admitted.promise;
      expect(calls).toBe(bulkLimit);
      release.resolve();
      expect(await pending).toEqual(Array.from({ length: bulkLimit + 1 }, () => "queued-response"));
      expect(maximum).toBe(bulkLimit);
      expect(calls).toBe(bulkLimit + 1);
      expect(f.viewer.active).toBe(true);
    } finally {
      release.resolve();
      await Promise.allSettled([pending]);
    }
  });

  it("keeps a burst of small HTTP responses on one authenticated connection", async (test) => {
    const f = await sessions(test, {
      authenticate: async (input) => ({
        environmentId: input.environmentId,
        bearerToken: "synthetic-burst-bearer",
        role: "client",
        expiresAt: epochNow() + 60_000,
      }),
      open: (stream, metadata) =>
        serveRelayedHttp(stream, metadata, async () => new Response("ok")),
    });
    await f.viewer.authenticate({
      environmentId: "synthetic-environment",
      operation: "pair",
      credential: randomOpaque(),
    });
    const results = await Promise.all(
      Array.from({ length: 32 }, async () => {
        const response = await fetchRelayed(f.viewer, "/synthetic-burst");
        return response.text();
      }),
    );
    expect(results).toEqual(Array.from({ length: 32 }, () => "ok"));
    expect(f.viewer.active).toBe(true);
    expect(f.host.active).toBe(true);
  });

  it("bounds queued HTTP opens and withdraws cancelled requests before native admission", async (test) => {
    const bulkLimit = RELAY_LIMITS.bulkStreams;
    const queueLimit = RELAY_LIMITS.streams * 4;
    const gate = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>();
    let calls = 0;
    const f = await sessions(
      test,
      {
        authenticate: async (input) => ({
          environmentId: input.environmentId,
          bearerToken: "synthetic-queue-bearer",
          role: "client",
          expiresAt: epochNow() + 60_000,
        }),
        open: async () => {
          if (++calls === bulkLimit) entered.resolve();
          await gate.promise;
        },
      },
      undefined,
      () => gate.resolve(),
    );
    await f.viewer.authenticate({
      environmentId: "synthetic-environment",
      operation: "pair",
      credential: randomOpaque(),
    });
    await Promise.all(Array.from({ length: bulkLimit }, () => f.viewer.open("http", {})));
    await entered.promise;
    const cancellation = new AbortController();
    const cancelled = f.viewer.open("http", { path: "/cancelled" }, cancellation.signal);
    const cancelledCheck = expect(cancelled).rejects.toMatchObject({ code: "INCOMPLETE" });
    cancellation.abort();
    await cancelledCheck;
    const queued = Array.from({ length: queueLimit }, () =>
      f.viewer.open("http", {}).catch((error: unknown) => error),
    );
    await expect(f.viewer.open("http", {})).rejects.toMatchObject({ code: "BUSY" });
    expect(calls).toBe(bulkLimit);
    f.viewer.retire();
    const results = await Promise.all(queued);
    expect(results).toHaveLength(queueLimit);
    for (const result of results) expect(result).toMatchObject({ code: "INCOMPLETE" });
    expect(calls).toBe(bulkLimit);
    gate.resolve();
  });

  it(
    "streams a complete bounded HTTP upload and download with native pacing",
    // This is a test-only allowance for the existing complete native upload
    // and download. Payload, pacing and production deadlines stay unchanged.
    { timeout: 15_000 },
    async (test) => {
      let phase = "acquiring",
        receivedBytes: number | null = null,
        fixtureAcquiredMs: number | null = null,
        authenticatedMs: number | null = null,
        headersReceivedMs: number | null = null,
        bodyReadStartedMs: number | null = null,
        bodyReadFinishedMs: number | null = null,
        comparisonStartedMs: number | null = null,
        comparisonFinishedMs: number | null = null;
      const startedAt = performance.now();
      const elapsedMs = () => {
        const elapsed = performance.now() - startedAt;
        return Number.isFinite(elapsed) ? Math.min(60_000, Math.max(0, Math.round(elapsed))) : null;
      };
      const observe = () => ({
        phase,
        receivedBytes,
        fixtureAcquiredMs,
        authenticatedMs,
        headersReceivedMs,
        bodyReadStartedMs,
        bodyReadFinishedMs,
        comparisonStartedMs,
        comparisonFinishedMs,
        elapsedMs: elapsedMs(),
      });
      let failure: ReturnType<typeof observe> | undefined;
      const freezeFailure = () => {
        failure ??= observe();
      };
      // Register before sessions installs native retirement. A timeout records
      // the actual pending phase before cleanup can settle the original read.
      // Unknown partial delivery remains null; no body bytes enter diagnostics.
      test.signal.addEventListener("abort", freezeFailure, { once: true });
      test.onTestFailed(() => {
        freezeFailure();
        try {
          Effect.runSync(Effect.logError("relay-paced-http-fixture", failure));
        } catch {
          // Passive fixed metadata must not replace the original test failure.
        }
      });
      test.onTestFinished(() => {
        freezeFailure();
        test.signal.removeEventListener("abort", freezeFailure);
      });
      const f = await sessions(test, {
        authenticate: async (input) => ({
          environmentId: input.environmentId,
          bearerToken: "synthetic-http-bearer",
          role: "client",
          expiresAt: epochNow() + 60_000,
        }),
        open: async (stream, metadata) =>
          serveRelayedHttp(
            stream,
            metadata,
            async (request) =>
              new Response(request.body, {
                status: 200,
                headers: {
                  "content-type": "application/octet-stream",
                  "content-length": request.headers.get("content-length")!,
                },
              }),
          ),
      });
      fixtureAcquiredMs = elapsedMs();
      phase = "authenticating";
      await f.viewer.authenticate({
        environmentId: "synthetic-environment",
        operation: "pair",
        credential: randomOpaque(),
      });
      authenticatedMs = elapsedMs();
      const bytes = new Uint8Array(1_048_597).map((_, index) => index % 251);
      phase = "opening";
      const response = await fetchRelayed(f.viewer, "/api/attachments", {
        method: "POST",
        body: new Blob([bytes]),
        headers: { "content-type": "application/octet-stream" },
      });
      headersReceivedMs = elapsedMs();
      expect(response.status).toBe(200);
      phase = "reading";
      bodyReadStartedMs = elapsedMs();
      const received = new Uint8Array(await response.arrayBuffer());
      receivedBytes = received.byteLength;
      bodyReadFinishedMs = elapsedMs();
      expect(received.byteLength).toBe(bytes.byteLength);
      phase = "comparing";
      comparisonStartedMs = elapsedMs();
      // Compare the complete observed body directly, without two full-body
      // JavaScript hash passes. Length and native channel assertions stay exact.
      deepStrictEqual(received, bytes);
      comparisonFinishedMs = elapsedMs();
      phase = "circuit";
      expect(f.server.stats().circuits).toBe(1);
      phase = "complete";
    },
  );

  it("bounds cancelled-but-draining handlers while an admitted stream still makes progress", async (test) => {
    const gate = Promise.withResolvers<void>();
    let held = 0;
    const f = await sessions(
      test,
      {
        authenticate: async (input) => ({
          environmentId: input.environmentId,
          bearerToken: "synthetic-handler-capacity",
          role: "client",
          expiresAt: epochNow() + 60_000,
        }),
        open: async (stream, metadata) => {
          await stream.accept({});
          if (metadata === "held") {
            held++;
            await gate.promise;
            return;
          }
          for (;;) {
            const bytes = await stream.read();
            if (!bytes) break;
            await stream.write(bytes);
          }
          await stream.finish();
        },
      },
      undefined,
      () => gate.resolve(),
    );
    await f.viewer.authenticate({
      environmentId: "synthetic-environment",
      operation: "pair",
      credential: randomOpaque(),
    });
    const good = await f.viewer.open("rpc", "healthy");
    await good.metadata;
    const heldLimit = RELAY_LIMITS.streams - 1;
    for (let i = 0; i < heldLimit; i++) {
      const stream = await f.viewer.open("rpc", "held");
      await stream.metadata;
      stream.retire();
    }
    const excess = await f.viewer.open("rpc", "held");
    await expect(excess.metadata).rejects.toMatchObject({ code: "INCOMPLETE" });
    expect(held).toBe(heldLimit);
    await good.write(utf8.encode("healthy-admitted-canary"));
    expect(await good.read()).toEqual(utf8.encode("healthy-admitted-canary"));
    expect(f.host.active).toBe(true);
    expect(f.viewer.active).toBe(true);
    gate.resolve();
  });

  it("retains bulk admission through cancelled HTTP handlers while RPC still progresses", async (test) => {
    const gate = Promise.withResolvers<void>();
    let bulk = 0;
    const f = await sessions(
      test,
      {
        authenticate: async (input) => ({
          environmentId: input.environmentId,
          bearerToken: "synthetic-bulk-capacity",
          role: "client",
          expiresAt: epochNow() + 60_000,
        }),
        open: async (stream) => {
          await stream.accept({});
          if (stream.kind === "http") {
            bulk++;
            await gate.promise;
            return;
          }
          for (;;) {
            const bytes = await stream.read();
            if (!bytes) break;
            await stream.write(bytes);
          }
          await stream.finish();
        },
      },
      undefined,
      () => gate.resolve(),
    );
    await f.viewer.authenticate({
      environmentId: "synthetic-environment",
      operation: "pair",
      credential: randomOpaque(),
    });
    const good = await f.viewer.open("rpc", {});
    await good.metadata;
    for (let i = 0; i < RELAY_LIMITS.bulkStreams; i++) {
      const stream = await f.viewer.open("http", {});
      await stream.metadata;
      stream.retire();
    }
    const excess = await f.viewer.open("http", {});
    await expect(excess.metadata).rejects.toMatchObject({ code: "INCOMPLETE" });
    expect(bulk).toBe(RELAY_LIMITS.bulkStreams);
    await good.write(utf8.encode("healthy-rpc-canary"));
    expect(await good.read()).toEqual(utf8.encode("healthy-rpc-canary"));
    expect(f.host.active).toBe(true);
    gate.resolve();
  });

  it("joins an admitted application handler after transport retirement before releasing its owner", async (test) => {
    const gate = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>();
    let nativeFinished = false;
    const f = await sessions(
      test,
      {
        authenticate: async (input) => ({
          environmentId: input.environmentId,
          bearerToken: "synthetic-held-handler",
          role: "client",
          expiresAt: epochNow() + 60_000,
        }),
        open: async (stream) => {
          await stream.accept({});
          entered.resolve();
          await gate.promise;
          nativeFinished = true;
        },
      },
      undefined,
      () => gate.resolve(),
    );
    await f.viewer.authenticate({
      environmentId: "synthetic-environment",
      operation: "pair",
      credential: randomOpaque(),
    });
    const stream = await f.viewer.open("rpc", {});
    await stream.metadata;
    await entered.promise;
    const closing = f.host.close().then(() => {
      expect(nativeFinished).toBe(true);
    });
    void closing.catch(() => {});
    await f.hostConnection.close();
    expect(nativeFinished).toBe(false);
    gate.resolve();
    await closing;
  });

  it("retires an incomplete Noise record at its original deadline despite credit traffic", async (test) => {
    const clockScope = Effect.runSync(Scope.make());
    let f: Awaited<ReturnType<typeof sessions>> | undefined;
    test.onTestFinished(async () => {
      await f?.close();
      await Effect.runPromise(Scope.close(clockScope, Exit.void));
    });
    const clock = await Effect.runPromise(Scope.provide(TestClock.make(), clockScope));
    const scopedClock: Clock.Clock = {
      ...clock,
      sleep: (duration) => Scope.provide(clock.sleep(duration), clockScope),
    };
    f = await sessions(
      test,
      {
        authenticate: async (input) => ({
          environmentId: input.environmentId,
          bearerToken: "synthetic-partial-bearer",
          role: "client",
          expiresAt: epochNow() + 60_000,
        }),
      },
      scopedClock,
    );
    await f.viewer.authenticate({
      environmentId: "synthetic-environment",
      operation: "pair",
      credential: randomOpaque(),
    });
    // The pending small AUTH credit window will publish while this record is
    // incomplete. That unrelated control must not cancel/refresh its deadline.
    f.viewer.circuit.raw.send(new Uint8Array([0, 100, 1]));
    await expect.poll(() => f!.host.circuit.raw.pendingRecordBytes).toBe(102);
    await Effect.runPromise(Scope.provide(clock.adjust("9999 millis"), clockScope));
    expect(f.host.active).toBe(true);
    await Effect.runPromise(Scope.provide(clock.adjust("1 millis"), clockScope));
    await f.host.closed;
    expect(f.host.active).toBe(false);
    expect(f.server.stats().registrations).toBe(1);
  });

  it("releases handshake slots after upgrade so >8 live connections and cached HTTP metadata succeed", async (test) => {
    const key = randomOpaque();
    const f = await fixture(test, undefined, () => {}, [key], false);
    const sockets: WebSocket[] = [];
    test.onTestFinished(async () => {
      for (const socket of sockets) socket.terminate();
    });
    for (let i = 0; i < 12; i++) {
      const opened = await new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${f.server.port}/v1/relay`, "cafe-relay.v1", {
          perMessageDeflate: false,
          headers: {
            "cf-connecting-ip": `198.51.100.${i + 1}`,
            "x-cafe-relay-forward-key": key,
          },
        });
        ws.on("error", reject);
        ws.once("open", () => resolve(ws));
      });
      sockets.push(opened);
    }
    expect(f.server.stats().nativeSockets).toBe(12);
    const networkRes = await fetch(`http://127.0.0.1:${f.server.port}/v1/network`, {
      headers: { "cf-connecting-ip": "198.51.100.200", "x-cafe-relay-forward-key": key },
    });
    expect(networkRes.status).toBe(200);
    expect(networkRes.headers.get("cache-control")).toBe("public, max-age=60");
    const preflight = await fetch(`http://127.0.0.1:${f.server.port}/v1/lookup`, {
      method: "OPTIONS",
      headers: { "cf-connecting-ip": "198.51.100.201", "x-cafe-relay-forward-key": key },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-max-age")).toBe("86400");
    for (const socket of sockets) socket.terminate();
    await f.close();
    expect(f.server.stats()).toMatchObject({ owners: 0, nativeSockets: 0 });
  });

  it("delivers pushed resume tickets asynchronously after AUTH_OK and supports probeLiveness", async (test) => {
    const ticketGate = Promise.withResolvers<void>();
    const f = await sessions(
      test,
      {
        authenticate: async (input) => ({
          environmentId: input.environmentId,
          bearerToken: "synthetic-async-ticket-bearer",
          role: "client",
          expiresAt: epochNow() + 60_000,
          viewerBuildDigest: "a".repeat(64),
        }),
        tickets: async () => {
          await ticketGate.promise;
          return [
            {
              nodeId: f.nodeId,
              registrationId: randomOpaque(16),
              admissionPublicKey: f.viewerAdmission.publicKey,
              token: randomOpaque(),
              expiresAt: epochNow() + 60_000,
            },
          ];
        },
      },
      undefined,
      () => ticketGate.resolve(),
    );
    const receivedTickets = Promise.withResolvers<number>();
    f.viewer.onTickets((tickets) => receivedTickets.resolve(tickets.length));
    // AUTH_OK resolves immediately even while ticket minting is still pending!
    const auth = await f.viewer.authenticate({
      environmentId: "synthetic-environment",
      operation: "pair",
      credential: randomOpaque(),
    });
    expect(auth.viewerBuildDigest).toBe("a".repeat(64));
    ticketGate.resolve();
    expect(await receivedTickets.promise).toBe(1);
    // probeLiveness succeeds on a healthy connection and keeps the session alive.
    f.viewer.probeLiveness(1_000);
    await Effect.runPromise(Effect.sleep(100));
    expect(f.viewer.active).toBe(true);
  });

  it("never leaks owner or pendingTls budgets across >32 abrupt TCP resets", async (test) => {
    const f = await fixture(test);
    // Exceed RELAY_LIMITS.pendingTls (32) with immediate RSTs (like internet scanners
    // where remoteAddress can be undefined by the time Node fires "connection").
    for (let i = 0; i < 40; i++) {
      await new Promise<void>((resolve) => {
        const client = net.createConnection({ host: "127.0.0.1", port: f.server.port }, () => {
          client.resetAndDestroy();
        });
        client.on("error", () => {});
        client.once("close", () => resolve());
      });
    }
    // Wait briefly for server-side close callbacks to settle.
    await Effect.runPromise(Effect.sleep(100));
    expect(f.server.stats().pendingTls).toBe(0);
    expect(f.server.stats().owners).toBe(0);
    const res = await fetch(`http://127.0.0.1:${f.server.port}/v1/network`);
    expect(res.status).toBe(200);
  });
});
