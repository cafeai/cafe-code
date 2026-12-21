import { readBoundedResponse } from "@cafecode/relay/discovery";
import { RelayError, requireRelay } from "@cafecode/relay/errors";
import { fetchRelayed } from "@cafecode/relay/http";
import type { Lifetime } from "@cafecode/relay/lifetime";
import type { RelaySession } from "@cafecode/relay/session";
import * as Schema from "effect/Schema";
import {
  RELAY_VIEWER_MAX_MANIFEST,
  RELAY_VIEWER_PATH,
  RELAY_VIEWER_PROBE_ACCEPT,
  RELAY_VIEWER_PROBE_PATH,
  readRelayViewerManifest,
  relayViewerAssetType,
} from "@cafecode/relay/viewerBundle";
import type { ActiveRelay, BrowserRelay } from "./active";
import { RelayWebSocket } from "./socket";

const ASSET_CACHE_NAME = "cafe-relay-viewer-assets-v1";
const MAX_CACHED_ENTRIES = 256;

async function digest(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice()));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function cacheUrl(kind: "manifest" | "asset", sha256: string): string | undefined {
  if (typeof location === "undefined" || !/^https?:$/.test(location.protocol)) return undefined;
  return new URL(`/_relay_cache/${kind}/${sha256}`, location.origin).href;
}

async function openAssetCache(): Promise<Cache | undefined> {
  if (typeof caches === "undefined") return undefined;
  try {
    return await caches.open(ASSET_CACHE_NAME);
  } catch {
    return undefined;
  }
}

async function readCachedVerified(
  kind: "manifest" | "asset",
  sha256: string,
  expectedBytes?: number,
): Promise<Uint8Array | undefined> {
  const key = cacheUrl(kind, sha256);
  if (!key) return undefined;
  const cache = await openAssetCache();
  if (!cache) return undefined;
  try {
    const match = await cache.match(key);
    if (!match) return undefined;
    const bytes = new Uint8Array(await match.arrayBuffer());
    if (
      (expectedBytes !== undefined && bytes.byteLength !== expectedBytes) ||
      (await digest(bytes)) !== sha256
    ) {
      await cache.delete(key).catch(() => {});
      return undefined;
    }
    return bytes;
  } catch {
    return undefined;
  }
}

async function writeCachedVerified(
  kind: "manifest" | "asset",
  sha256: string,
  bytes: Uint8Array,
): Promise<void> {
  const key = cacheUrl(kind, sha256);
  if (!key) return;
  const cache = await openAssetCache();
  if (!cache) return;
  try {
    const keys = await cache.keys();
    if (keys.length >= MAX_CACHED_ENTRIES) {
      for (const oldest of keys.slice(0, keys.length - MAX_CACHED_ENTRIES + 1)) {
        await cache.delete(oldest).catch(() => {});
      }
    }
    await cache.put(
      key,
      new Response(bytes.slice(), {
        headers: { "content-type": "application/octet-stream" },
      }),
    );
  } catch {
    /* Cache storage quota or private-browsing refusal never breaks asset loading. */
  }
}

const manifestPath = RELAY_VIEWER_PATH + "/manifest";
const readJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

async function advertisedBuild(session: RelaySession, signal: AbortSignal) {
  if (session.auth?.viewerBuildDigest) return session.auth.viewerBuildDigest;
  const response = await fetchRelayed(session, RELAY_VIEWER_PROBE_PATH, {
    headers: { accept: RELAY_VIEWER_PROBE_ACCEPT },
    signal,
  });
  const bytes = await readBoundedResponse(response, 8192);
  const data = readJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  // Older hosts return the ordinary environment descriptor to this request.
  const value =
    data && typeof data === "object" && "relayViewerBuildDigest" in data
      ? data.relayViewerBuildDigest
      : undefined;
  if (typeof value === "string" && /^[0-9a-f]{64}$/.test(value)) return value;
  return undefined;
}

async function readManifest(response: Response): Promise<Uint8Array> {
  if (response.status === 404) throw new RelayError("NOT_FOUND");
  if (response.headers.get("content-type") === "application/gzip") {
    requireRelay(response.ok && response.body);
    const decoded = response.body.pipeThrough(new DecompressionStream("gzip"));
    return readBoundedResponse(new Response(decoded), RELAY_VIEWER_MAX_MANIFEST);
  }
  return readBoundedResponse(response, RELAY_VIEWER_MAX_MANIFEST);
}

/** A reconnect can reach an upgraded process under the same host pin. Qualify
 * the exact new native session before it can carry any old renderer RPC. */
export async function pinViewerTransport(
  relay: Pick<ActiveRelay, "session" | "close" | "environmentId" | "httpBaseUrl" | "wsBaseUrl">,
  lifetime: Lifetime,
  startup: AbortSignal,
  changed: () => void,
) {
  const initial = await relay.session();
  const expected = await advertisedBuild(initial, startup);
  requireRelay(expected, "NOT_FOUND");
  const cachedManifest = await readCachedVerified("manifest", expected);
  const manifest =
    cachedManifest ??
    (await readManifest(
      await fetchRelayed(initial, manifestPath, {
        headers: { "accept-encoding": "gzip" },
        signal: startup,
      }),
    ));
  requireRelay((await digest(manifest)) === expected);
  if (!cachedManifest) void writeCachedVerified("manifest", expected, manifest);
  startup.throwIfAborted();
  let admitted: { session: RelaySession; check: Promise<void> } | undefined = {
    session: initial,
    check: Promise.resolve(),
  };
  const verify = async (session: RelaySession) => {
    const deadline = lifetime.deadline(30_000);
    try {
      const observed = await advertisedBuild(session, deadline.signal);
      requireRelay(
        lifetime.active && admitted?.session === session && session.active,
        "UNAVAILABLE",
      );
      if (observed !== expected) {
        changed();
        throw new RelayError("UNAVAILABLE");
      }
    } finally {
      deadline.cancel();
    }
  };
  const acquire = async () => {
    const session = await relay.session();
    requireRelay(lifetime.active && session.active, "UNAVAILABLE");
    if (admitted?.session !== session) admitted = { session, check: verify(session) };
    const owner = admitted;
    try {
      await owner.check;
    } catch (error) {
      if (admitted === owner) admitted = undefined;
      throw error;
    }
    requireRelay(lifetime.active && admitted === owner && session.active, "UNAVAILABLE");
    return session;
  };
  const transport: BrowserRelay = {
    environmentId: relay.environmentId,
    httpBaseUrl: relay.httpBaseUrl,
    wsBaseUrl: relay.wsBaseUrl,
    request: async (path, init) => fetchRelayed(await acquire(), path, init),
    socket: (url) => new RelayWebSocket(url, acquire),
    close: () => relay.close(),
  };
  return { transport, manifest };
}

export async function openViewerAssets(
  relay: BrowserRelay,
  signal: AbortSignal,
  pinnedManifest?: Uint8Array,
) {
  const manifest =
    pinnedManifest ??
    (await readManifest(
      await relay.request(manifestPath, { headers: { "accept-encoding": "gzip" }, signal }),
    ));
  const { files } = readRelayViewerManifest(manifest);
  const prefix = RELAY_VIEWER_PATH + "/asset/" + (await digest(manifest)) + "/";
  const inFlight = new Map<
    string,
    { promise: Promise<Uint8Array>; waiters: number; controller: AbortController }
  >();
  signal.throwIfAborted();
  return async (file: string, requestSignal: AbortSignal) => {
    const entry = files.get(file);
    if (!entry) return undefined;
    const contentType = relayViewerAssetType(file)!;
    const cached = await readCachedVerified("asset", entry.sha256, entry.bytes);
    requestSignal.throwIfAborted();
    if (cached) return { body: cached.slice().buffer, contentType };
    let loading = inFlight.get(entry.sha256);
    if (!loading) {
      const controller = new AbortController();
      const promise = (async () => {
        const reply = await relay.request(prefix + file, { signal: controller.signal });
        requireRelay(
          reply.ok && reply.body && reply.headers.get("content-type") === "application/gzip",
        );
        const decoded = reply.body.pipeThrough(new DecompressionStream("gzip"));
        const bytes = await readBoundedResponse(new Response(decoded), entry.bytes);
        requireRelay(bytes.byteLength === entry.bytes && (await digest(bytes)) === entry.sha256);
        void writeCachedVerified("asset", entry.sha256, bytes);
        return bytes;
      })();
      loading = { promise, waiters: 0, controller };
      inFlight.set(entry.sha256, loading);
      const cleanup = () => {
        if (inFlight.get(entry.sha256) === loading) inFlight.delete(entry.sha256);
      };
      void promise.then(cleanup, cleanup);
    }
    const active = loading;
    active.waiters++;
    const bytes = await new Promise<Uint8Array>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        active.waiters--;
        if (active.waiters === 0) active.controller.abort();
        reject(requestSignal.reason ?? new RelayError("UNAVAILABLE"));
      };
      if (requestSignal.aborted) {
        onAbort();
        return;
      }
      requestSignal.addEventListener("abort", onAbort, { once: true });
      void active.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          requestSignal.removeEventListener("abort", onAbort);
          active.waiters--;
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          requestSignal.removeEventListener("abort", onAbort);
          active.waiters--;
          reject(error);
        },
      );
    });
    requestSignal.throwIfAborted();
    return { body: bytes.slice().buffer, contentType };
  };
}
