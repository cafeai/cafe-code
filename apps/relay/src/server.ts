// @effect-diagnostics nodeBuiltinImport:off
// This module owns native HTTP/TLS/WS descriptors. Error listeners precede
// asynchronous admission and remain installed after upgrade/finish/close.
import * as http from "node:http";
import * as https from "node:https";
import type { Socket } from "node:net";
import { WebSocketServer } from "ws";
import { AdmissionLimiter, Budget } from "@cafecode/relay";
import { RelayBroker, type HostCapacityGrant } from "@cafecode/relay/broker";
import { canonicalBytes, readCanonical } from "@cafecode/relay/protocol";
import { Lookup } from "@cafecode/relay/controls";
import { verifyNetwork, type NetworkDescriptor } from "@cafecode/relay/descriptor";
import type { RelayIdentity } from "@cafecode/relay/crypto";
import { RelayMesh } from "@cafecode/relay/mesh";
import { RelayError, requireRelay } from "@cafecode/relay/errors";
import { deferred } from "@cafecode/relay/deferred";
import { epochNow, Lifetime } from "@cafecode/relay/lifetime";
import { HostReservations } from "./reservations.ts";
import {
  HOST_WORK,
  HostWorkRequest,
  HostWorkClaim,
  HostWorkRelease,
} from "@cafecode/relay/hostWork";
import { RELAY_LIMITS } from "@cafecode/relay/limits";
import { nativeDriver } from "@cafecode/relay/nativeWire";
import { PacketConnection, relayResources } from "@cafecode/relay/wire";
import { PeerAttribution, peerPrefix } from "./peer.ts";
import { startStunServer, type StunServer } from "./stun.ts";

export { peerPrefix } from "./peer.ts";

export interface RelayServerOptions {
  readonly network: NetworkDescriptor;
  readonly nodeId: string;
  readonly grants: readonly HostCapacityGrant[];
  readonly host: string;
  readonly port: number;
  readonly stunListen?: { readonly host: string; readonly port: number };
  readonly tls?: { readonly key: string; readonly cert: string };
  readonly allowLoopbackTest?: boolean;
  readonly nodeIdentity?: RelayIdentity;
  readonly meshListen?: { readonly host: string; readonly port: number };
  readonly meshPeerUrls?: ReadonlyMap<string, string>;
  readonly manualMeshSync?: boolean;
  readonly forwardedIpKeys?: readonly string[];
  readonly hostWork?: {
    readonly enabled?: boolean;
    readonly difficulty: number;
    readonly reservationMs: number;
  };
  readonly selfService?: boolean;
}

export async function startRelayServer(options: RelayServerOptions) {
  requireRelay(
    options.tls || (options.allowLoopbackTest && ["127.0.0.1", "::1"].includes(options.host)),
  );
  const resources = relayResources(),
    lifetime = new Lifetime();
  const admission = new AdmissionLimiter(epochNow(), "native"),
    requests = new AdmissionLimiter(epochNow(), "native");
  const anonymous = new AdmissionLimiter(epochNow());
  const pending = new Budget(RELAY_LIMITS.pendingTls);
  const meshSockets = new Budget(RELAY_LIMITS.meshSockets);
  const peers = new PeerAttribution(options.forwardedIpKeys);
  requireRelay(
    options.allowLoopbackTest ||
      !options.hostWork ||
      (options.hostWork.difficulty >= HOST_WORK.minimumDifficulty &&
        options.hostWork.reservationMs >= RELAY_LIMITS.leaseMs),
  );
  const reservations = new HostReservations({
    networkId: options.network.networkId,
    nodeId: options.nodeId,
    grants: options.grants,
    now: epochNow,
    selfService: options.selfService === true,
    ...options.hostWork,
  });
  // The HTTP server's close callback can precede a socket's close listeners.
  // Retain each admitted native close separately so shutdown joins the exact
  // event that releases its budgets. `pendingTls` bounds ONLY in-progress TLS
  // or initial HTTP handshakes, not established WebSockets or WireGuard mesh.
  const sockets = new Map<Socket, Promise<void>>();
  const pendingBySocket = new WeakMap<Socket, () => void>();
  const pendingByPeer = new Map<string, () => void>();
  const releasePending = (socket: Socket) => {
    const bySocket = pendingBySocket.get(socket);
    if (bySocket) {
      pendingBySocket.delete(socket);
      bySocket();
    }
    if (socket.remoteAddress !== undefined && socket.remotePort !== undefined) {
      const key = `${socket.remoteAddress}:${socket.remotePort}`;
      const byPeer = pendingByPeer.get(key);
      if (byPeer) {
        pendingByPeer.delete(key);
        byPeer();
      }
    }
  };
  const requestsHeld = new Set<Promise<void>>();
  const broker = new RelayBroker({
    network: options.network,
    nodeId: options.nodeId,
    grants: options.grants,
    resources,
    selfService: options.selfService === true,
    reservations,
  });
  const mesh = options.nodeIdentity
    ? new RelayMesh({
        network: options.network,
        nodeId: options.nodeId,
        bootId: broker.bootId,
        identity: options.nodeIdentity,
        directory: broker.directory,
        snapshot: () => broker.snapshot(),
        ...(options.meshPeerUrls ? { peerUrls: options.meshPeerUrls } : {}),
        ...(options.allowLoopbackTest ? { allowLoopbackTest: true } : {}),
      })
    : undefined;
  const serverOptions: http.ServerOptions = {
    maxHeaderSize: RELAY_LIMITS.metadataBytes,
    requestTimeout: RELAY_LIMITS.handshakeMs,
    headersTimeout: RELAY_LIMITS.handshakeMs,
    keepAliveTimeout: 5_000,
    connectionsCheckingInterval: 1_000,
  };
  const server = options.tls
    ? https.createServer({
        ...serverOptions,
        ...options.tls,
        handshakeTimeout: RELAY_LIMITS.handshakeMs,
      })
    : http.createServer(serverOptions);
  const meshServer = options.meshListen ? http.createServer(serverOptions) : undefined;
  let stun: StunServer | undefined;
  const webSockets = new WebSocketServer({
    noServer: true,
    maxPayload: RELAY_LIMITS.outerBytes,
    perMessageDeflate: false,
    handleProtocols: (protocols) => (protocols.has("cafe-relay.v1") ? "cafe-relay.v1" : false),
  });
  // Server-level errors have fixed categories; raw OS/TLS errors are never logged.
  server.on("error", () => {});
  meshServer?.on("error", () => {});
  webSockets.on("error", () => {});
  server.maxConnections = RELAY_LIMITS.owners;
  const acceptSocket = (isMesh: boolean) => (socket: Socket) => {
    socket.on("error", () => socket.destroy());
    let owner: (() => void) | undefined;
    let laneOwner: (() => void) | undefined;
    try {
      if (!lifetime.active || socket.destroyed || socket.closed) {
        socket.destroy();
        return;
      }
      const prefix = isMesh ? undefined : peerPrefix(socket.remoteAddress);
      owner = resources.owners.reserve();
      laneOwner = isMesh ? meshSockets.reserve() : pending.reserve();
      if (!owner || !laneOwner || (prefix !== undefined && !admission.admit(prefix, epochNow()))) {
        owner?.();
        laneOwner?.();
        socket.destroy();
        return;
      }
      const peerKey =
        !isMesh && socket.remoteAddress !== undefined && socket.remotePort !== undefined
          ? `${socket.remoteAddress}:${socket.remotePort}`
          : undefined;
      const releaseHandshake = () => {
        if (peerKey && pendingByPeer.get(peerKey) === releaseHandshake)
          pendingByPeer.delete(peerKey);
        laneOwner?.();
      };
      if (!isMesh) {
        pendingBySocket.set(socket, releaseHandshake);
        if (peerKey) pendingByPeer.set(peerKey, releaseHandshake);
      }
      const closed = deferred<void>();
      sockets.set(socket, closed.promise);
      socket.once("close", () => {
        sockets.delete(socket);
        owner?.();
        releaseHandshake();
        closed.resolve();
      });
    } catch {
      owner?.();
      laneOwner?.();
      socket.destroy();
    }
  };
  server.on("connection", acceptSocket(false));
  if (server instanceof https.Server) {
    server.on("secureConnection", (tlsSocket) => releasePending(tlsSocket));
  }
  meshServer?.on("connection", acceptSocket(true));
  const respond = (
    response: http.ServerResponse,
    status: number,
    value: unknown,
    cacheControl = "no-store",
  ) => {
    if (response.destroyed) return;
    const bytes = canonicalBytes(value, RELAY_LIMITS.descriptorBytes);
    response.writeHead(status, {
      "content-type": "application/json",
      "content-length": bytes.byteLength,
      "cache-control": cacheControl,
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "access-control-allow-origin": "*",
      "x-content-type-options": "nosniff",
    });
    response.end(bytes);
  };
  const handleRequest =
    (meshOnly: boolean) => (request: http.IncomingMessage, response: http.ServerResponse) => {
      if (!meshOnly) releasePending(request.socket);
      request.on("error", () => request.destroy());
      response.on("error", () => response.destroy());
      const controller = new AbortController();
      const retire = () => controller.abort();
      request.once("aborted", retire);
      response.once("close", retire);
      const cancel = lifetime.later(RELAY_LIMITS.handshakeMs, () => {
        retire();
        request.destroy();
        response.destroy();
      });
      response.once("close", cancel);
      const task = (async () => {
        try {
          const isMesh =
            request.method === "POST" &&
            request.url === "/v1/mesh" &&
            mesh &&
            (meshOnly || !meshServer);
          requireRelay(
            lifetime.active &&
              (isMesh ||
                requests.admit(
                  peers.prefix(request.headers, request.socket.remoteAddress),
                  epochNow(),
                )),
            "BUSY",
          );
          requireRelay(
            !request.headers["content-encoding"] &&
              !request.headers["authorization"] &&
              !request.headers.cookie,
          );
          requireRelay(!meshOnly || isMesh, "NOT_FOUND");
          if (request.method === "OPTIONS" && request.url === "/v1/lookup") {
            response.writeHead(204, {
              "access-control-allow-origin": "*",
              "access-control-allow-methods": "POST",
              "access-control-allow-headers": "content-type",
              "access-control-max-age": "86400",
            });
            response.end();
            return;
          }
          if (request.method === "GET" && request.url === "/v1/network") {
            respond(response, 200, broker.network, "public, max-age=60");
            return;
          }
          if (request.method === "GET" && request.url === "/v1/latency") {
            respond(response, 200, { version: 1 });
            return;
          }
          if (request.method === "GET" && request.url === "/healthz") {
            respond(response, 200, { version: 1, ready: lifetime.active });
            return;
          }
          const workPath =
            request.method === "POST" &&
            ["/v1/host/challenge", "/v1/host/claim", "/v1/host/release"].includes(
              request.url ?? "",
            );
          requireRelay(
            isMesh || workPath || (request.method === "POST" && request.url === "/v1/lookup"),
            "NOT_FOUND",
          );
          const chunks: Uint8Array[] = [];
          let length = 0;
          for await (const chunk of request) {
            requireRelay(!controller.signal.aborted && chunk instanceof Uint8Array);
            length += chunk.byteLength;
            requireRelay(
              length <= (isMesh || workPath ? RELAY_LIMITS.controlBytes : RELAY_LIMITS.lookupBytes),
            );
            chunks.push(chunk);
          }
          const body = new Uint8Array(length);
          let offset = 0;
          for (const chunk of chunks) {
            body.set(chunk, offset);
            offset += chunk.byteLength;
          }
          if (isMesh) {
            const answer = await mesh.answer(body);
            requireRelay(!controller.signal.aborted && lifetime.active, "UNAVAILABLE");
            response.writeHead(200, {
              "content-type": "application/json",
              "content-length": answer.byteLength,
              "cache-control": "no-store",
            });
            response.end(answer);
            return;
          }
          if (workPath) {
            requireRelay(!controller.signal.aborted && lifetime.active, "UNAVAILABLE");
            if (request.url === "/v1/host/challenge")
              respond(
                response,
                200,
                reservations.challenge(
                  readCanonical(HostWorkRequest, body, 4096),
                  request.headers["x-cafe-host-work-zero"] === "1",
                ),
              );
            else if (request.url === "/v1/host/claim") {
              const result = await reservations.claim(readCanonical(HostWorkClaim, body, 4096));
              requireRelay(!controller.signal.aborted && lifetime.active, "UNAVAILABLE");
              respond(response, 200, result);
            } else {
              await reservations.release(readCanonical(HostWorkRelease, body, 4096));
              requireRelay(!controller.signal.aborted && lifetime.active, "UNAVAILABLE");
              respond(response, 200, { version: 1 });
            }
            return;
          }
          const lookup = readCanonical(Lookup, body, RELAY_LIMITS.lookupBytes);
          requireRelay(lookup.networkId === options.network.networkId, "NETWORK_MISMATCH");
          requireRelay(!controller.signal.aborted && lifetime.active, "UNAVAILABLE");
          let result = broker.directory.lookup(lookup.locator, epochNow());
          if (!result.candidates.length && mesh) {
            await mesh.refresh();
            result = broker.directory.lookup(lookup.locator, epochNow());
          }
          requireRelay(!controller.signal.aborted && lifetime.active, "UNAVAILABLE");
          respond(response, 200, result);
        } catch (error) {
          if (controller.signal.aborted) return;
          const code = error instanceof RelayError ? error.code : "PROTOCOL_ERROR";
          respond(response, code === "BUSY" ? 429 : code === "NOT_FOUND" ? 404 : 400, { code });
        } finally {
          cancel();
        }
      })();
      requestsHeld.add(task);
      void task.then(
        () => requestsHeld.delete(task),
        () => {
          requestsHeld.delete(task);
          response.destroy();
        },
      );
    };
  server.on("request", handleRequest(false));
  meshServer?.on("request", handleRequest(true));
  server.on("upgrade", (request, socket, head) => {
    releasePending(request.socket);
    socket.on("error", () => socket.destroy());
    try {
      requireRelay(lifetime.active && request.method === "GET" && request.url === "/v1/relay");
      requireRelay(
        anonymous.admit(peers.prefix(request.headers, request.socket.remoteAddress), epochNow()),
        "BUSY",
      );
      requireRelay(request.headers["sec-websocket-protocol"] === "cafe-relay.v1");
      // Browsers always offer compression. The no-compression server declines
      // that offer; rejecting the header would reject ordinary browser clients.
      requireRelay(
        !request.headers.authorization &&
          !request.headers.cookie &&
          head.byteLength <= RELAY_LIMITS.outerBytes,
      );
      webSockets.handleUpgrade(request, socket, head, (socket) => {
        // The TCP listener already owns this exact socket until native close.
        const connection = new PacketConnection(nativeDriver(socket), resources, () => {});
        broker.accept(connection);
      });
    } catch {
      socket.destroy();
    }
  });
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closing) return closing;
    // Publish the shared join before retiring any owner: synchronous retirement
    // callbacks and concurrent callers must join this complete shutdown rather
    // than treating an already-closing listener as an already-closed server.
    const closed = deferred<void>();
    closing = closed.promise;
    void (async () => {
      lifetime.retire();
      broker.retire();
      mesh?.retire();
      // Stop both acceptors before awaiting application cleanup. A connection
      // callback already queued during retirement is refused by acceptSocket.
      const listenersClosed = [server, meshServer].map(
        (listener) =>
          new Promise<void>((resolve) => {
            if (listener?.listening) listener.close(() => resolve());
            else resolve();
          }),
      );
      for (const socket of sockets.keys()) socket.destroy();
      webSockets.close();
      await broker.close();
      await Promise.all(listenersClosed);
      // No acceptor can add another admitted owner now. Entries already removed
      // have released their budgets; every remaining exact socket must emit its
      // native close before any close caller may observe completed retirement.
      await Promise.all(sockets.values());
      await mesh?.close();
      await stun?.close();
      await Promise.allSettled([...requestsHeld]);
      await lifetime.close();
    })().then(closed.resolve, closed.reject);
    return closed.promise;
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const error = () => {
        server.off("listening", listening);
        reject(new RelayError("UNAVAILABLE"));
      };
      const listening = () => {
        server.off("error", error);
        resolve();
      };
      server.once("error", error);
      server.once("listening", listening);
      server.listen(options.port, options.host);
    });
    const address = server.address();
    requireRelay(address && typeof address !== "string");
    if (meshServer && options.meshListen)
      await new Promise<void>((resolve, reject) => {
        meshServer.once("error", () => reject(new RelayError("UNAVAILABLE")));
        meshServer.listen(options.meshListen!.port, options.meshListen!.host, () => resolve());
      });
    if (options.stunListen) {
      stun = await startStunServer(options.stunListen);
    }
    if (mesh && !options.manualMeshSync) mesh.start();
    const updateNetwork = async (bytes: Uint8Array, peerUrls?: ReadonlyMap<string, string>) => {
      const network = await verifyNetwork(bytes, {
        rootPublicKey: broker.network.rootPublicKey,
        now: epochNow(),
        minimumRevision: broker.network.revision + 1,
        ...(options.allowLoopbackTest ? { allowLoopbackTest: true } : {}),
      });
      requireRelay(lifetime.active, "UNAVAILABLE");
      broker.updateNetwork(network);
      mesh?.update(network, peerUrls);
    };
    const updateTls = (tls: { readonly key: string; readonly cert: string }) => {
      requireRelay(lifetime.active && server instanceof https.Server);
      server.setSecureContext(tls);
    };
    const meshAddress = meshServer?.address();
    return {
      port: address.port,
      meshPort: meshAddress && typeof meshAddress !== "string" ? meshAddress.port : undefined,
      stunPort: stun?.port,
      broker,
      mesh,
      updateNetwork,
      updateTls,
      resources,
      close,
      stats: () => ({
        ...broker.stats(),
        hostReservations: reservations.stats(),
        owners: resources.owners.current,
        pendingBytes: resources.pending.current,
        nativeSockets: sockets.size,
        pendingTls: pending.current,
        ...(stun ? { stun: stun.stats() } : {}),
      }),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
