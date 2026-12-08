import { afterEach, describe, expect, it, vi } from "vitest";
import { Lifetime } from "@cafecode/relay/lifetime";
import { fetchRelayed } from "@cafecode/relay/http";
import type { RelaySession } from "@cafecode/relay/session";
import {
  RELAY_VIEWER_PATH,
  RELAY_VIEWER_PROBE_ACCEPT,
  RELAY_VIEWER_PROBE_PATH,
} from "@cafecode/relay/viewerBundle";
import { canonicalBytes } from "@cafecode/relay/protocol";
import { openViewerAssets, pinViewerTransport } from "./viewerAssets";

vi.mock("@cafecode/relay/http", () => ({ fetchRelayed: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
});

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice())), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Response(bytes.slice()).body!.pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function memoryCaches() {
  const stores = new Map<string, Map<string, Uint8Array>>();
  const cachesStub = {
    open: async (name: string) => {
      let bucket = stores.get(name);
      if (!bucket) {
        bucket = new Map();
        stores.set(name, bucket);
      }
      return {
        match: async (key: string) => {
          const hit = bucket.get(key);
          return hit ? new Response(hit.slice()) : undefined;
        },
        put: async (key: string, response: Response) => {
          bucket.set(key, new Uint8Array(await response.arrayBuffer()));
        },
        delete: async (key: string) => bucket.delete(key),
        keys: async () => Array.from(bucket.keys()),
      };
    },
  };
  return { stores, cachesStub };
}

describe("hosted viewer session identity", () => {
  function fixture() {
    const lifetime = new Lifetime();
    const changed = vi.fn();
    const first = { active: true } as RelaySession;
    const relay = {
      environmentId: "fixture",
      httpBaseUrl: "https://fixture.cafecode-relay.invalid/",
      wsBaseUrl: "wss://fixture.cafecode-relay.invalid/",
      session: vi.fn().mockResolvedValue(first),
      close: vi.fn(),
    };
    const request = vi.mocked(fetchRelayed);
    request.mockReset();
    return { lifetime, changed, first, relay, request };
  }

  it("detects a legacy server through its existing environment route without opening a code stream", async () => {
    const { lifetime, changed, relay, request, first } = fixture();
    request.mockResolvedValueOnce(Response.json({ environmentId: "legacy-host" }));
    try {
      await expect(
        pinViewerTransport(relay, lifetime, lifetime.signal, changed),
      ).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(request).toHaveBeenCalledExactlyOnceWith(first, RELAY_VIEWER_PROBE_PATH, {
        headers: { accept: RELAY_VIEWER_PROBE_ACCEPT },
        signal: lifetime.signal,
      });
      expect(changed).not.toHaveBeenCalled();
    } finally {
      await lifetime.close();
    }
  });

  it("blocks application requests on a replacement session advertising different build bytes", async () => {
    const { lifetime, changed, relay, request, first } = fixture();
    const bytes = new TextEncoder().encode("fixture manifest");
    const digest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    const second = { active: true } as RelaySession;
    const upgraded = { active: true } as RelaySession;
    request.mockImplementation(async (session, path) => {
      if (path === RELAY_VIEWER_PROBE_PATH) {
        return Response.json({
          relayViewerBuildDigest: session === upgraded ? "f".repeat(64) : digest,
        });
      }
      if (path === RELAY_VIEWER_PATH + "/manifest") return new Response(bytes);
      return new Response("fixture reply");
    });
    try {
      const { transport } = await pinViewerTransport(relay, lifetime, lifetime.signal, changed);
      expect(request.mock.calls.map(([session, path]) => [session, path])).toEqual([
        [first, RELAY_VIEWER_PROBE_PATH],
        [first, RELAY_VIEWER_PATH + "/manifest"],
      ]);
      request.mockClear();
      relay.session.mockResolvedValue(second);
      await Promise.all([transport.request("/api/one"), transport.request("/api/two")]);
      expect(
        request.mock.calls.filter(([, path]) => path === RELAY_VIEWER_PROBE_PATH),
      ).toHaveLength(1);
      expect(request.mock.calls.every(([session]) => session === second)).toBe(true);
      request.mockClear();
      relay.session.mockResolvedValue(upgraded);
      await expect(transport.request("/api/three")).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(changed).toHaveBeenCalledTimes(1);
      expect(request.mock.calls.map(([session, path]) => [session, path])).toEqual([
        [upgraded, RELAY_VIEWER_PROBE_PATH],
      ]);
    } finally {
      await lifetime.close();
    }
  });

  it("uses viewerBuildDigest from AUTH_OK without HTTP probe and decodes gzipped manifests", async () => {
    const { lifetime, changed, relay, request } = fixture();
    const manifestBytes = new TextEncoder().encode('{"version":1,"files":[]}');
    const manifestDigest = await sha256Hex(manifestBytes);
    const compressedManifest = await gzipBytes(manifestBytes);
    const first = {
      active: true,
      auth: { viewerBuildDigest: manifestDigest },
    } as unknown as RelaySession;
    const second = {
      active: true,
      auth: { viewerBuildDigest: manifestDigest },
    } as unknown as RelaySession;
    const upgraded = {
      active: true,
      auth: { viewerBuildDigest: "e".repeat(64) },
    } as unknown as RelaySession;
    relay.session.mockResolvedValue(first);
    request.mockImplementation(async (_session, path) => {
      if (path === RELAY_VIEWER_PATH + "/manifest") {
        return new Response(compressedManifest.slice(), {
          headers: { "content-type": "application/gzip" },
        });
      }
      return new Response("ok");
    });
    try {
      const { transport, manifest } = await pinViewerTransport(
        relay,
        lifetime,
        lifetime.signal,
        changed,
      );
      expect(manifest).toEqual(manifestBytes);
      // Zero calls to RELAY_VIEWER_PROBE_PATH!
      expect(request.mock.calls.map(([, path]) => path)).toEqual([RELAY_VIEWER_PATH + "/manifest"]);
      request.mockClear();
      relay.session.mockResolvedValue(second);
      await transport.request("/api/one");
      expect(request.mock.calls.map(([session, path]) => [session, path])).toEqual([
        [second, "/api/one"],
      ]);
      request.mockClear();
      relay.session.mockResolvedValue(upgraded);
      await expect(transport.request("/api/two")).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(changed).toHaveBeenCalledTimes(1);
      expect(request).not.toHaveBeenCalled();
    } finally {
      await lifetime.close();
    }
  });

  it("caches verified assets in CacheStorage, rejects tampered cache entries, and deduplicates concurrent loads", async () => {
    const { stores, cachesStub } = memoryCaches();
    vi.stubGlobal("location", new URL("https://relay.cafecode.sh/relay/connect"));
    vi.stubGlobal("caches", cachesStub);

    const indexHtml = new TextEncoder().encode("<!doctype html>");
    const indexDigest = await sha256Hex(indexHtml);
    const payload = new TextEncoder().encode("console.log('cafe-viewer');");
    const payloadDigest = await sha256Hex(payload);
    const compressedPayload = await gzipBytes(payload);
    const manifestBytes = canonicalBytes({
      version: 1,
      applicationVersion: "0.0.1-test",
      files: [
        { file: "index.html", bytes: indexHtml.byteLength, sha256: indexDigest },
        { file: "assets/app.js", bytes: payload.byteLength, sha256: payloadDigest },
      ],
    });
    const manifestDigest = await sha256Hex(manifestBytes);
    const expectedPath = `${RELAY_VIEWER_PATH}/asset/${manifestDigest}/assets/app.js`;

    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstRequestStarted = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    let calls = 0;
    const relay = {
      environmentId: "fixture",
      httpBaseUrl: "https://fixture.cafecode-relay.invalid/",
      wsBaseUrl: "wss://fixture.cafecode-relay.invalid/",
      close: vi.fn(),
      socket: vi.fn(),
      request: vi.fn(async (path: string, init?: RequestInit) => {
        calls++;
        expect(path).toBe(expectedPath);
        if (calls === 1) {
          firstStarted();
          await new Promise<void>((resolve, reject) => {
            releaseFirst = resolve;
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          });
        }
        return new Response(compressedPayload.slice(), {
          headers: { "content-type": "application/gzip" },
        });
      }),
    };

    const lifetime = new Lifetime();
    try {
      const readAsset = await openViewerAssets(relay as never, lifetime.signal, manifestBytes);

      // Two concurrent callers deduplicate into one relay request; aborting the first keeps the second alive.
      const firstCaller = new AbortController();
      const firstPromise = readAsset("assets/app.js", firstCaller.signal);
      const secondPromise = readAsset("assets/app.js", lifetime.signal);
      await firstRequestStarted;
      // Allow both callers' async cache checks to settle onto the shared in-flight waiter set.
      await new Promise((resolve) => setTimeout(resolve, 5));
      firstCaller.abort();
      await expect(firstPromise).rejects.toThrow(/abort/i);
      releaseFirst();
      const secondResult = await secondPromise;
      expect(secondResult?.contentType).toBe("text/javascript; charset=utf-8");
      expect(new Uint8Array(secondResult!.body)).toEqual(payload);
      expect(calls).toBe(1);

      // Allow async CacheStorage write to settle, then verify cache hit makes 0 relay requests.
      await new Promise((resolve) => setTimeout(resolve, 10));
      const cached = await readAsset("assets/app.js", lifetime.signal);
      expect(new Uint8Array(cached!.body)).toEqual(payload);
      expect(calls).toBe(1);

      // Tamper the cached bytes: SHA-256 check must evict and refetch from the relay.
      const bucket = stores.get("cafe-relay-viewer-assets-v1")!;
      for (const key of bucket.keys()) {
        if (key.includes(payloadDigest)) {
          bucket.set(key, new TextEncoder().encode("tampered-bytes-of-different"));
        }
      }
      const refetched = await readAsset("assets/app.js", lifetime.signal);
      expect(new Uint8Array(refetched!.body)).toEqual(payload);
      expect(calls).toBe(2);
    } finally {
      await lifetime.close();
    }
  });
});
