import { afterEach, expect, it, vi } from "vitest";
import { createIdentity } from "@cafecode/relay/crypto";
import { signNetwork } from "@cafecode/relay/descriptor";
import { RelayError } from "@cafecode/relay/errors";
import { epochNow, Lifetime } from "@cafecode/relay/lifetime";
import {
  ActiveRelay,
  fetchAppResource,
  savedTransportTickets,
  type SavedRelayTarget,
} from "./active";
import type { P2pDialer, P2pUpgradeResult } from "./p2p";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function makeRecord(overrides: Partial<SavedRelayTarget> = {}): SavedRelayTarget {
  return {
    id: "relay-test-id",
    networkId: "0".repeat(43),
    rootPublicKey: "A".repeat(43),
    bootstrapUrls: ["https://relay.example/v1/network"],
    minimumRevision: 1,
    hostPublicKey: "B".repeat(43),
    environmentId: "env-test",
    locator: "C".repeat(43),
    preferredNodeId: "node-primary",
    bearerToken: "bearer-token",
    ...overrides,
  };
}

function makeFakeRpcStream() {
  const controller = new AbortController();
  let closeRead!: (value: undefined) => void;
  const readDone = new Promise<undefined>((resolve) => {
    closeRead = resolve;
  });
  return {
    id: 1,
    kind: "rpc" as const,
    active: true,
    signal: controller.signal,
    metadata: Promise.resolve({ protocol: "ndjson" }),
    read: () => readDone,
    write: vi.fn(async () => {}),
    retire: vi.fn(() => {
      controller.abort();
      closeRead(undefined);
    }),
  };
}

async function makeFakeConnection(options?: {
  readonly authorized?: Promise<unknown>;
  readonly tickets?: Array<{
    nodeId: string;
    registrationId: string;
    token: string;
    expiresAt: number;
    admissionPublicKey: string;
  }>;
  readonly admissionIdentity?: Awaited<ReturnType<typeof createIdentity>>;
}) {
  const admissionIdentity = options?.admissionIdentity ?? (await createIdentity());
  const ticketListeners = new Set<(tickets: NonNullable<typeof options>["tickets"]) => void>();
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const rpcStream = makeFakeRpcStream();
  const session = {
    active: true,
    authorized: options?.authorized ?? Promise.resolve({ environmentId: "env-test" }),
    closed,
    latestTickets: options?.tickets ?? [],
    onTickets: (listener: (tickets: NonNullable<typeof options>["tickets"]) => void) => {
      ticketListeners.add(listener);
      return () => ticketListeners.delete(listener);
    },
    probeLiveness: vi.fn(),
    open: vi.fn(async () => rpcStream),
    close: vi.fn(async () => {
      session.active = false;
      resolveClosed();
    }),
  };
  const close = vi.fn(async () => {
    await session.close();
  });
  return {
    connection: {
      session,
      close,
      nodeId: "node-primary",
      registrationId: "reg-primary",
      admissionIdentity,
    } as unknown as P2pUpgradeResult,
    session,
    close,
    rpcStream,
    drop: () => {
      session.active = false;
      resolveClosed();
    },
  };
}

it("refuses an unbound relay target before any native fetch or DNS request", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected-fetch"));
  await expect(
    fetchAppResource("https://unbound.cafecode-relay.invalid/api/auth/session"),
  ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(fetch).not.toHaveBeenCalled();
});

it("retains multi-node primary and standby transport tickets for fast failover", async () => {
  const admissionIdentity = await createIdentity();
  const expiresAt = epochNow() + 60_000;
  const tickets = [
    {
      nodeId: "node-primary",
      registrationId: "reg-primary",
      token: "tok-1",
      expiresAt,
      admissionPublicKey: admissionIdentity.publicKey,
    },
    {
      nodeId: "node-standby",
      registrationId: "reg-standby",
      token: "tok-2",
      expiresAt,
      admissionPublicKey: admissionIdentity.publicKey,
    },
  ];
  const saved = savedTransportTickets(
    {
      admissionIdentity,
      node: { id: "node-primary" },
      session: { latestTickets: tickets },
    } as never,
    tickets,
  );
  expect(saved.map((entry) => [entry.nodeId, entry.registrationId, entry.token])).toEqual([
    ["node-primary", "reg-primary", "tok-1"],
    ["node-standby", "reg-standby", "tok-2"],
  ]);
});

it("promotes an active session to WebRTC direct, hands over sockets with 1001, persists tickets, and drains the relay circuit", async () => {
  vi.useFakeTimers();
  const deviceIdentity = await createIdentity();
  const relayed = await makeFakeConnection();
  const persisted: SavedRelayTarget[] = [];
  let resolveDial!: (result: P2pUpgradeResult) => void;
  const dialPromise = new Promise<P2pUpgradeResult>((resolve) => {
    resolveDial = resolve;
  });
  const dialer = vi.fn<P2pDialer>(() => dialPromise);
  const modes: string[] = [];

  const active = new ActiveRelay(
    makeRecord(),
    deviceIdentity,
    relayed.connection,
    new Lifetime(),
    async (record) => {
      persisted.push(record);
    },
    undefined,
    dialer,
  );
  active.onTransportChange((mode) => modes.push(mode));
  expect(active.transportMode).toBe("relayed");

  const ws = active.socket(active.wsBaseUrl + "ws?wsToken=tok");
  const wsEvents: Array<{ type: string; code?: number; wasClean?: boolean }> = [];
  ws.addEventListener("open", () => wsEvents.push({ type: "open" }));
  ws.addEventListener("error", () => wsEvents.push({ type: "error" }));
  ws.addEventListener("close", (event) =>
    wsEvents.push({
      type: "close",
      code: (event as CloseEvent).code,
      wasClean: (event as CloseEvent).wasClean,
    }),
  );

  await expect.poll(() => ws.readyState).toBe(ws.OPEN);
  await expect.poll(() => dialer.mock.calls.length).toBe(1);

  const direct = await makeFakeConnection({
    admissionIdentity: dialer.mock.calls[0]![0].admissionIdentity,
    tickets: [
      {
        nodeId: "node-primary",
        registrationId: "reg-direct",
        token: "direct-resume-tok",
        expiresAt: epochNow() + 60_000,
        admissionPublicKey: dialer.mock.calls[0]![0].admissionIdentity.publicKey,
      },
    ],
  });
  resolveDial(direct.connection);

  await expect.poll(() => active.transportMode).toBe("direct");
  expect(modes).toEqual(["direct"]);
  expect(wsEvents).toEqual([{ type: "open" }, { type: "close", code: 1001, wasClean: true }]);
  expect(persisted.at(-1)?.tickets?.[0]?.token).toBe("direct-resume-tok");
  expect(relayed.close).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(2_100);
  expect(relayed.close).toHaveBeenCalledTimes(1);
  await active.close();
});

it("stays silently on relayed transport when host P2P upgrade is unavailable", async () => {
  const deviceIdentity = await createIdentity();
  const relayed = await makeFakeConnection();
  const dialer = vi.fn<P2pDialer>(async () => {
    throw new RelayError("UNAVAILABLE");
  });
  const onTransport = vi.fn();

  const active = new ActiveRelay(
    makeRecord(),
    deviceIdentity,
    relayed.connection,
    new Lifetime(),
    async () => {},
    undefined,
    dialer,
  );
  active.onTransportChange(onTransport);

  await expect.poll(() => dialer.mock.calls.length).toBe(1);
  expect(active.transportMode).toBe("relayed");
  expect(onTransport).not.toHaveBeenCalled();
  expect(await active.session()).toBe(relayed.session);
  expect(relayed.close).not.toHaveBeenCalled();
  await active.close();
});

it("backs off after a failed P2P upgrade and retries cleanly when the network comes back online", async () => {
  const fakeWindow = new EventTarget();
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("navigator", {});

  const deviceIdentity = await createIdentity();
  const relayed = await makeFakeConnection();
  const direct = await makeFakeConnection({
    admissionIdentity: relayed.connection.admissionIdentity,
  });
  let attempts = 0;
  const dialer = vi.fn<P2pDialer>(async () => {
    attempts += 1;
    if (attempts === 1) throw new RelayError("UNAVAILABLE");
    return direct.connection;
  });

  const active = new ActiveRelay(
    makeRecord(),
    deviceIdentity,
    relayed.connection,
    new Lifetime(),
    async () => {},
    undefined,
    dialer,
  );

  await expect.poll(() => attempts).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 15));
  expect(active.transportMode).toBe("relayed");
  expect(attempts).toBe(1);

  fakeWindow.dispatchEvent(new Event("online"));
  await expect.poll(() => active.transportMode).toBe("direct");
  expect(attempts).toBe(2);
  await active.close();
});

it("falls back to relayed state on mid-session direct drop and triggers relay resume on next session()", async () => {
  const [deviceIdentity, rootIdentity, nodeIdentity] = await Promise.all([
    createIdentity(),
    createIdentity(),
    createIdentity(),
  ]);
  const network = await signNetwork({
    root: rootIdentity,
    revision: 1,
    expiresAt: epochNow() + 600_000,
    nodes: [
      {
        id: "node-primary",
        publicKey: nodeIdentity.publicKey,
        url: "wss://relay.example/v1/relay",
      },
    ],
  });
  const relayed = await makeFakeConnection();
  const direct = await makeFakeConnection({
    admissionIdentity: relayed.connection.admissionIdentity,
  });
  const persisted: SavedRelayTarget[] = [];
  const modes: string[] = [];
  const dialer = vi.fn<P2pDialer>(async () => direct.connection);

  const active = new ActiveRelay(
    makeRecord({
      networkId: network.networkId,
      rootPublicKey: network.rootPublicKey,
    }),
    deviceIdentity,
    relayed.connection,
    new Lifetime(),
    async (record) => {
      persisted.push(record);
    },
    network,
    dialer,
  );
  active.onTransportChange((mode) => modes.push(mode));
  await expect.poll(() => active.transportMode).toBe("direct");

  direct.drop();
  await expect.poll(() => active.transportMode).toBe("relayed");
  expect(modes).toEqual(["direct", "relayed"]);

  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline-resume-probe"));
  await expect(active.session()).rejects.toThrow();
  expect(persisted.some((entry) => entry.tickets?.length === 0)).toBe(true);
  await active.close();
});
