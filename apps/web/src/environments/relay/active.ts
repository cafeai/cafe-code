import { connectViewer } from "@cafecode/relay/client";
import { connectBrowser } from "@cafecode/relay/browserWire";
import { discoverNetwork, fetchCanonical } from "@cafecode/relay/discovery";
import { fetchRelayed } from "@cafecode/relay/http";
import { RelayError } from "@cafecode/relay/errors";
import { epochNow, Lifetime, monotonicMillis } from "@cafecode/relay/lifetime";
import { relayHttpEndpoint, type NetworkDescriptor } from "@cafecode/relay/descriptor";
import { privateIdentityBytes, restoreIdentity, type RelayIdentity } from "@cafecode/relay/crypto";
import { opaque, unopaqueBounded } from "@cafecode/relay/bytes";
import { RELAY_LIMITS } from "@cafecode/relay/limits";
import { saveRelayTarget } from "./storage";
import { readAndroidBridge } from "../android/bridge";
import type { RelaySession, ResumeTicket } from "@cafecode/relay/session";
import * as Schema from "effect/Schema";
import { upgradeSessionToP2p, type P2pDialer, type P2pUpgradeResult } from "./p2p";
import { RelayWebSocket } from "./socket";

const LatencyReply = Schema.Struct({ version: Schema.Literal(1) });

export interface SavedRelayTarget {
  readonly id: string;
  readonly networkId: string;
  readonly rootPublicKey: string;
  readonly bootstrapUrls: readonly string[];
  readonly minimumRevision: number;
  readonly hostPublicKey: string;
  readonly environmentId: string;
  readonly locator: string;
  readonly preferredNodeId: string;
  readonly bearerToken: string;
  readonly tickets?: readonly SavedRelayTicket[];
}
export interface SavedRelayTicket {
  readonly nodeId: string;
  readonly registrationId: string;
  readonly token: string;
  readonly expiresAt: number;
  readonly admissionPrivateKey: string;
}
export function savedTransportTickets(
  connection: Awaited<ReturnType<typeof connectViewer>>,
  tickets: readonly ResumeTicket[] = connection.session.latestTickets,
): readonly SavedRelayTicket[] {
  return tickets.slice(0, 8).map((ticket) => {
    if (
      ticket.admissionPublicKey !== connection.admissionIdentity.publicKey ||
      ticket.expiresAt <= epochNow() ||
      ticket.expiresAt > epochNow() + RELAY_LIMITS.ticketMs + RELAY_LIMITS.clockSkewMs
    )
      throw new RelayError("PROTOCOL_ERROR");
    return {
      nodeId: ticket.nodeId,
      registrationId: ticket.registrationId,
      token: ticket.token,
      expiresAt: ticket.expiresAt,
      admissionPrivateKey: opaque(privateIdentityBytes(connection.admissionIdentity)),
    };
  });
}
export type RelayTransportMode = "relayed" | "direct";

export type BrowserRelay = Pick<
  ActiveRelay,
  "environmentId" | "httpBaseUrl" | "wsBaseUrl" | "request" | "socket" | "close"
> & {
  readonly transportMode?: RelayTransportMode;
  readonly onTransportChange?: (listener: (mode: RelayTransportMode) => void) => () => void;
};
let primary: BrowserRelay | undefined;
const saved = new Map<string, ActiveRelay>();
const suffix = ".cafecode-relay.invalid";
export function savedRelayUrls(id: string) {
  return {
    httpBaseUrl: "https://" + id.toLowerCase() + suffix + "/",
    wsBaseUrl: "wss://" + id.toLowerCase() + suffix + "/",
  };
}
export class ActiveRelay {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  private record: SavedRelayTarget;
  private readonly identity: RelayIdentity;
  private readonly lifetime = new Lifetime();
  private current: Awaited<ReturnType<typeof connectViewer>> | undefined;
  private acquiring: Promise<RelaySession> | undefined;
  private closing: Promise<void> | undefined;
  private readonly initialLifetime: Lifetime | undefined;
  private cachedNetwork:
    | { readonly descriptor: NetworkDescriptor; readonly fetchedAt: number }
    | undefined;
  private readonly viewerRtts = new Map<string, number>();
  private lastRttProbeAt = 0;
  private unlistenTickets: (() => void) | undefined;
  private persistQueue: Promise<void> = Promise.resolve();
  private transport: RelayTransportMode = "relayed";
  private readonly transportListeners = new Set<(mode: RelayTransportMode) => void>();
  private readonly activeSockets = new Set<RelayWebSocket>();
  private readonly superseded = new Set<{ readonly close: () => Promise<void> }>();
  private upgrading: Promise<void> | undefined;
  private upgradeAttempt = 0;
  private p2pFailures = 0;
  private p2pBackoffUntil = 0;
  private readonly removeNetworkListeners: () => void;

  constructor(
    record: SavedRelayTarget,
    identity: RelayIdentity,
    initial?: Awaited<ReturnType<typeof connectViewer>>,
    initialLifetime?: Lifetime,
    private readonly persist = saveRelayTarget,
    initialNetwork?: NetworkDescriptor,
    private readonly p2pDialer: P2pDialer = upgradeSessionToP2p,
  ) {
    this.record = record;
    this.identity = identity;
    this.current = initial;
    this.initialLifetime = initialLifetime;
    if (initialNetwork) {
      this.cachedNetwork = { descriptor: initialNetwork, fetchedAt: epochNow() };
    }
    const urls = savedRelayUrls(record.id);
    this.httpBaseUrl = urls.httpBaseUrl;
    this.wsBaseUrl = urls.wsBaseUrl;
    if (initial) {
      this.bindTickets(initial);
      this.scheduleP2pUpgrade(initial);
    }
    this.removeNetworkListeners = this.installNetworkListeners();
  }

  get transportMode(): RelayTransportMode {
    return this.transport;
  }

  onTransportChange(listener: (mode: RelayTransportMode) => void): () => void {
    this.transportListeners.add(listener);
    return () => {
      this.transportListeners.delete(listener);
    };
  }

  private setTransport(mode: RelayTransportMode): void {
    if (this.transport === mode) return;
    this.transport = mode;
    for (const listener of [...this.transportListeners]) {
      try {
        listener(mode);
      } catch {
        /* Listener errors must never disrupt relay transport transitions. */
      }
    }
  }

  private installNetworkListeners(): () => void {
    if (typeof window === "undefined") return () => {};
    const probe = () => {
      if (!this.lifetime.active) return;
      this.current?.session.probeLiveness(5_000);
    };
    const onNetworkChange = () => {
      if (!this.lifetime.active) return;
      this.p2pFailures = 0;
      this.p2pBackoffUntil = 0;
      probe();
      if (this.current?.session.active && this.transport === "relayed") {
        this.scheduleP2pUpgrade(this.current);
      }
    };
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") probe();
    };
    window.addEventListener("online", onNetworkChange);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    const connection = (navigator as Navigator & { connection?: EventTarget }).connection;
    connection?.addEventListener?.("change", onNetworkChange);
    const unsubAndroid = readAndroidBridge()?.onNativeEvent((event) => {
      if (event.type === "resume") probe();
      else if (event.type === "network-available") onNetworkChange();
    });
    return () => {
      window.removeEventListener("online", onNetworkChange);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      connection?.removeEventListener?.("change", onNetworkChange);
      unsubAndroid?.();
    };
  }

  private scheduleP2pUpgrade(relayed: Awaited<ReturnType<typeof connectViewer>>): void {
    if (
      !this.lifetime.active ||
      !relayed.session.active ||
      this.current !== relayed ||
      this.transport === "direct" ||
      this.upgrading
    ) {
      return;
    }
    if (this.p2pFailures > 0 && monotonicMillis() < this.p2pBackoffUntil) {
      return;
    }

    const attempt = ++this.upgradeAttempt;
    const attemptController = new AbortController();
    const onLifetimeAbort = () => attemptController.abort(new RelayError("UNAVAILABLE"));
    this.lifetime.signal.addEventListener("abort", onLifetimeAbort, { once: true });

    let job!: Promise<void>;
    job = (async () => {
      let direct: P2pUpgradeResult | undefined;
      try {
        await relayed.session.authorized;
        if (
          !this.lifetime.active ||
          this.current !== relayed ||
          attempt !== this.upgradeAttempt ||
          attemptController.signal.aborted
        ) {
          return;
        }
        direct = await this.p2pDialer({
          session: relayed.session,
          target: {
            networkId: this.record.networkId,
            hostPublicKey: this.record.hostPublicKey,
            environmentId: this.record.environmentId,
            locator: this.record.locator,
            preferredNodeId: this.record.preferredNodeId,
            bearerToken: this.record.bearerToken,
          },
          identity: this.identity,
          admissionIdentity: relayed.admissionIdentity,
          signal: attemptController.signal,
        });
        if (
          !this.lifetime.active ||
          this.current !== relayed ||
          !direct.session.active ||
          attempt !== this.upgradeAttempt
        ) {
          await direct.close().catch(() => {});
          return;
        }

        this.p2pFailures = 0;
        this.p2pBackoffUntil = 0;

        try {
          const pushedTickets = savedTransportTickets(direct);
          if (pushedTickets.length > 0) {
            this.record = { ...this.record, tickets: pushedTickets };
            void this.persistSerialized(this.record).catch(() => {});
          }
        } catch {
          /* Ignore non-usable ticket batches without preventing P2P promotion. */
        }

        const promoted = direct;
        this.current = promoted;
        this.bindTickets(promoted);
        this.setTransport("direct");

        // Hand over active /ws sockets before draining the superseded relay circuit
        // so long-lived RPC streams reconnect directly without deadlocking close.
        for (const ws of [...this.activeSockets]) {
          ws.handover();
        }

        void promoted.session.closed.then(() => {
          if (this.current === promoted && this.lifetime.active) {
            this.current = undefined;
            this.setTransport("relayed");
          }
        });

        const supersededOwner = { close: () => relayed.close() };
        this.superseded.add(supersededOwner);
        this.lifetime.later(2_000, () => {
          if (!this.superseded.delete(supersededOwner)) return;
          void supersededOwner.close().catch(() => {});
        });
      } catch {
        await direct?.close().catch(() => {});
        if (this.lifetime.active && this.current === relayed && attempt === this.upgradeAttempt) {
          this.p2pFailures += 1;
          const delayMs = Math.min(300_000, 30_000 * 2 ** (this.p2pFailures - 1));
          this.p2pBackoffUntil = monotonicMillis() + delayMs;
        }
      } finally {
        this.lifetime.signal.removeEventListener("abort", onLifetimeAbort);
        if (this.upgrading === job) this.upgrading = undefined;
      }
    })();

    this.upgrading = job;
  }

  private recordViewerRtt(nodeId: string, rttMs: number): void {
    if (!Number.isFinite(rttMs) || rttMs < 0) return;
    const old = this.viewerRtts.get(nodeId);
    this.viewerRtts.set(nodeId, old === undefined ? rttMs : old * 0.7 + rttMs * 0.3);
  }

  private probePeerRtts(network: NetworkDescriptor): void {
    const now = epochNow();
    if (!this.lifetime.active || now - this.lastRttProbeAt < 60_000) return;
    this.lastRttProbeAt = now;
    for (const node of network.nodes) {
      void (async () => {
        try {
          const started = monotonicMillis();
          await fetchCanonical(
            fetch,
            this.lifetime,
            relayHttpEndpoint(node, "/v1/latency"),
            LatencyReply,
            1024,
            undefined,
            RELAY_LIMITS.lookupMs,
          );
          this.recordViewerRtt(node.id, Math.max(0, monotonicMillis() - started));
        } catch {
          /* Best-effort viewer RTT sampling never fails an active session. */
        }
      })();
    }
  }

  private persistSerialized(record: SavedRelayTarget): Promise<void> {
    const job = this.persistQueue
      .catch(() => {})
      .then(async () => {
        if (!this.lifetime.active) return;
        await this.persist(record, this.identity, this.lifetime.signal);
      });
    this.persistQueue = job;
    return job;
  }

  private bindTickets(connection: Awaited<ReturnType<typeof connectViewer>>): void {
    this.unlistenTickets?.();
    this.unlistenTickets = connection.session.onTickets((tickets) => {
      if (!this.lifetime.active || (this.current && this.current !== connection)) return;
      try {
        const saved = savedTransportTickets(connection, tickets);
        if (!saved.length) return;
        this.record = { ...this.record, tickets: saved };
        void this.persistSerialized(this.record).catch(() => {});
      } catch {
        /* Ignore malformed pushed ticket batches without disrupting the live session. */
      }
    });
  }

  private async resolveNetwork(forceFresh = false): Promise<NetworkDescriptor> {
    const now = epochNow();
    if (
      !forceFresh &&
      this.cachedNetwork &&
      this.cachedNetwork.descriptor.expiresAt > now + 60_000
    ) {
      if (now - this.cachedNetwork.fetchedAt > 300_000) {
        void discoverNetwork({
          bootstrapUrls: this.record.bootstrapUrls,
          rootPublicKey: this.record.rootPublicKey,
          minimumRevision: this.record.minimumRevision,
          lifetime: this.lifetime,
        })
          .then((descriptor) => {
            if (this.lifetime.active) {
              this.cachedNetwork = { descriptor, fetchedAt: epochNow() };
            }
          })
          .catch(() => {});
      }
      return this.cachedNetwork.descriptor;
    }
    const descriptor = await discoverNetwork({
      bootstrapUrls: this.record.bootstrapUrls,
      rootPublicKey: this.record.rootPublicKey,
      minimumRevision: this.record.minimumRevision,
      lifetime: this.lifetime,
    });
    this.cachedNetwork = { descriptor, fetchedAt: epochNow() };
    return descriptor;
  }
  session(): Promise<RelaySession> {
    if (!this.lifetime.active) return Promise.reject(new RelayError("UNAVAILABLE"));
    if (this.current?.session.active) return Promise.resolve(this.current.session);
    if (this.acquiring) return this.acquiring;
    const job = this.resume();
    this.acquiring = job;
    void job.then(
      () => {
        if (this.acquiring === job) this.acquiring = undefined;
      },
      () => {
        if (this.acquiring === job) this.acquiring = undefined;
      },
    );
    return job;
  }
  private async resume(): Promise<RelaySession> {
    this.upgradeAttempt++;
    this.setTransport("relayed");
    await this.current?.close();
    const hadCache = this.cachedNetwork !== undefined;
    let network = await this.resolveNetwork(false);
    const tickets = (this.record.tickets ?? [])
      .filter((ticket) => ticket.expiresAt > epochNow())
      .map((ticket) => ({
        ...ticket,
        admissionIdentity: restoreIdentity(unopaqueBounded(ticket.admissionPrivateKey, 128)),
      }));
    // Reserve local one-use capacity before dialing. A lost outer response may
    // use bounded recovery, while the saved application credential stays fixed.
    this.record = {
      ...this.record,
      tickets: [],
      minimumRevision: Math.max(this.record.minimumRevision, network.revision),
    };
    await this.persistSerialized(this.record);
    const dialTarget = (descriptor: NetworkDescriptor) =>
      connectViewer({
        target: {
          network: descriptor,
          hostPublicKey: this.record.hostPublicKey,
          environmentId: this.record.environmentId,
          locator: this.record.locator,
          preferredNodeId: this.record.preferredNodeId,
          deviceIdentity: this.identity,
          tickets,
          paired: true,
        },
        dial: (node, resources) => connectBrowser(node.url, resources),
        viewerRtts: this.viewerRtts,
        onNodeRtt: (nodeId, rttMs) => this.recordViewerRtt(nodeId, rttMs),
        lifetime: this.lifetime,
      });
    let connection: Awaited<ReturnType<typeof connectViewer>>;
    try {
      connection = await dialTarget(network);
    } catch (error) {
      if (!hadCache || !this.lifetime.active) throw error;
      this.cachedNetwork = undefined;
      network = await this.resolveNetwork(true);
      connection = await dialTarget(network);
    }
    try {
      const auth = await connection.session.authenticate({
        environmentId: this.record.environmentId,
        operation: "resume",
        credential: this.record.bearerToken,
      });
      if (!this.lifetime.active || auth.environmentId !== this.record.environmentId)
        throw new RelayError("ENVIRONMENT_MISMATCH");
      this.record = {
        ...this.record,
        preferredNodeId: connection.nodeId,
        tickets: savedTransportTickets(connection),
      };
      await this.persistSerialized(this.record);
      if (!this.lifetime.active) throw new RelayError("UNAVAILABLE");
      this.current = connection;
      this.bindTickets(connection);
      this.probePeerRtts(network);
      this.scheduleP2pUpgrade(connection);
      return connection.session;
    } catch (error) {
      await connection.close();
      throw error;
    }
  }
  async request(path: string, init?: RequestInit): Promise<Response> {
    return fetchRelayed(await this.session(), path, init);
  }
  socket(url: string): WebSocket {
    const ws = new RelayWebSocket(url, () => this.session());
    this.activeSockets.add(ws);
    ws.addEventListener("close", () => this.activeSockets.delete(ws), { once: true });
    return ws;
  }
  retire(): void {
    const hostname = new URL(this.httpBaseUrl).hostname;
    if (saved.get(hostname) === this) saved.delete(hostname);
    this.upgradeAttempt++;
    this.unlistenTickets?.();
    this.unlistenTickets = undefined;
    this.removeNetworkListeners();
    this.lifetime.retire();
    this.initialLifetime?.retire();
  }
  close(): Promise<void> {
    this.retire();
    this.transportListeners.clear();
    return (this.closing ??= (async () => {
      await Promise.allSettled([
        this.current?.close(),
        this.acquiring,
        this.upgrading,
        ...[...this.superseded].map((entry) => entry.close().catch(() => {})),
      ]);
      this.superseded.clear();
      await Promise.all([this.lifetime.close(), this.initialLifetime?.close()]);
    })());
  }
  get environmentId(): string {
    return this.record.environmentId;
  }
  matches(record: SavedRelayTarget, identity: RelayIdentity): boolean {
    return (
      this.lifetime.active &&
      this.identity.publicKey === identity.publicKey &&
      this.record.id === record.id &&
      this.record.networkId === record.networkId &&
      this.record.environmentId === record.environmentId &&
      this.record.rootPublicKey === record.rootPublicKey &&
      this.record.hostPublicKey === record.hostPublicKey &&
      this.record.locator === record.locator &&
      this.record.bearerToken === record.bearerToken
    );
  }
}
export function readSavedRelay(url: string): ActiveRelay | undefined {
  return saved.get(new URL(url).hostname);
}
export function installSavedRelay(relay: ActiveRelay): void {
  const hostname = new URL(relay.httpBaseUrl).hostname;
  if (saved.get(hostname) === relay) return;
  if (saved.has(hostname) || saved.size >= 64) throw new RelayError("BUSY");
  saved.set(hostname, relay);
}
export async function installPrimaryRelay(relay: BrowserRelay): Promise<void> {
  const previous = primary;
  primary = relay;
  if (previous && previous !== relay) await previous.close();
}
export async function closePrimaryRelay(): Promise<void> {
  const previous = primary;
  primary = undefined;
  if (previous) await previous.close();
}
export function readPrimaryRelay(): BrowserRelay | undefined {
  return primary;
}
export function relayForUrl(input: string | URL): BrowserRelay | undefined {
  const url = new URL(input);
  if (!url.hostname.endsWith(suffix)) return undefined;
  const relay =
    primary && new URL(primary.httpBaseUrl).hostname === url.hostname
      ? primary
      : saved.get(url.hostname);
  if (!relay || url.username || url.password) throw new RelayError("UNAVAILABLE");
  return relay;
}
/** Explicit target dependency injection; never patches global fetch/WebSocket. */
export const fetchAppResource: typeof globalThis.fetch = async (input, init) => {
  if (!primary) {
    const absolute = input instanceof Request ? input.url : input.toString();
    if (URL.canParse(absolute) && new URL(absolute).hostname.endsWith(suffix)) {
      if (input instanceof Request) throw new RelayError("PROTOCOL_ERROR");
      const url = new URL(absolute);
      return relayForUrl(url)!.request(url.pathname + url.search, init);
    }
    return init === undefined ? fetch(input) : fetch(input, init);
  }
  const url =
    input instanceof Request
      ? new URL(input.url)
      : new URL(input, typeof window === "undefined" ? undefined : window.location?.origin);
  if (
    primary &&
    typeof input === "string" &&
    input.startsWith("/") &&
    !input.startsWith("//") &&
    (url.pathname.startsWith("/api/") ||
      url.pathname.startsWith("/attachments/") ||
      url.pathname === "/.well-known/cafe-code/environment")
  )
    return primary.request(url.pathname + url.search, init);
  const relay = relayForUrl(url);
  if (!relay) return init === undefined ? fetch(input) : fetch(input, init);
  if (input instanceof Request) throw new RelayError("PROTOCOL_ERROR");
  return relay.request(url.pathname + url.search, init);
};
export function makeAppWebSocket(url: string | URL, protocols?: string | string[]): WebSocket {
  return relayForUrl(url)?.socket(url.toString()) ?? new WebSocket(url, protocols);
}
