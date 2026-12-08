import { createHash } from "node:crypto";
// Electron's packaged static directory is a native archive path boundary.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { basename, join, resolve } from "node:path";
import { gzip, gzipSync } from "node:zlib";
import { Budget } from "@cafecode/relay/budget";
import { readApplicationOutputFile } from "@cafecode/shared/applicationBuildVersion";
import {
  RELAY_VIEWER_MANIFEST,
  RELAY_VIEWER_MAX_ASSET,
  RELAY_VIEWER_MAX_MANIFEST,
  RELAY_VIEWER_PATH,
  readRelayViewerManifest,
} from "@cafecode/relay/viewerBundle";

declare const __CAFE_RELAY_VIEWER_MANIFEST_DIGEST__: string | undefined;
export const RELAY_VIEWER_BUILD_DIGEST =
  typeof __CAFE_RELAY_VIEWER_MANIFEST_DIGEST__ === "string"
    ? __CAFE_RELAY_VIEWER_MANIFEST_DIGEST__
    : undefined;

const ALREADY_COMPRESSED_EXT = /\.(?:woff2|png|jpe?g|webp|gif|ico)$/i;
const MAX_COMPRESSED_CACHE_BYTES = 24 * 1024 * 1024;

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function openRelayViewerBundle(
  staticDir: string | undefined,
  buildDigest: string | undefined,
) {
  if (!staticDir || !buildDigest) return undefined;
  // ASAR virtual paths synthesize stat metadata. The installer puts this exact
  // directory on disk beside the archive for the same native file checks.
  const archive = resolve(staticDir, "../../../..");
  const client = ["apps", "server", "dist", "client"];
  const root =
    process.versions.electron &&
    basename(archive) === "app.asar" &&
    join(archive, ...client) === staticDir
      ? join(archive + ".unpacked", ...client)
      : staticDir;
  try {
    const manifest = readApplicationOutputFile(
      root,
      RELAY_VIEWER_MANIFEST,
      RELAY_VIEWER_MAX_MANIFEST,
    );
    if (digest(manifest) !== buildDigest) return undefined;
    const { files } = readRelayViewerManifest(manifest);
    const compressedManifest = gzipSync(manifest, { level: 6 });
    const memory = new Budget(64 * 1024 * 1024);
    const compressedCache = new Map<string, Buffer<ArrayBuffer>>();
    let compressedCacheBytes = 0;
    const putCompressed = (key: string, value: Buffer<ArrayBuffer>) => {
      if (value.byteLength > MAX_COMPRESSED_CACHE_BYTES) return;
      const existing = compressedCache.get(key);
      if (existing) {
        compressedCache.delete(key);
        compressedCacheBytes -= existing.byteLength;
      }
      while (compressedCacheBytes + value.byteLength > MAX_COMPRESSED_CACHE_BYTES) {
        const oldest = compressedCache.entries().next().value;
        if (!oldest) break;
        compressedCache.delete(oldest[0]);
        compressedCacheBytes -= oldest[1].byteLength;
      }
      compressedCache.set(key, value);
      compressedCacheBytes += value.byteLength;
    };
    return async (
      path: string,
      signal: AbortSignal,
      hold: (release: () => void) => void,
      acceptEncoding?: string | null,
    ): Promise<Response> => {
      if (path === RELAY_VIEWER_PATH + "/manifest") {
        if (acceptEncoding?.includes("gzip")) {
          return new Response(compressedManifest, {
            headers: {
              "content-type": "application/gzip",
              "content-length": String(compressedManifest.byteLength),
            },
          });
        }
        return new Response(manifest, {
          headers: {
            "content-type": "application/json",
            "content-length": String(manifest.byteLength),
          },
        });
      }
      const prefix = RELAY_VIEWER_PATH + "/asset/" + buildDigest + "/";
      const file = path.startsWith(prefix) ? files.get(path.slice(prefix.length)) : undefined;
      if (!file) return new Response(null, { status: 404 });
      const release = memory.reserve(file.bytes * 3 + 65_536);
      if (!release) return new Response(null, { status: 503 });
      hold(release);
      try {
        signal.throwIfAborted();
        const bytes = readApplicationOutputFile(
          root,
          file.file,
          RELAY_VIEWER_MAX_ASSET,
          file.bytes,
        );
        if (digest(bytes) !== file.sha256) return new Response(null, { status: 409 });
        const cacheKey = `${file.file}:${file.sha256}`;
        let compressed = compressedCache.get(cacheKey);
        if (compressed) {
          compressedCache.delete(cacheKey);
          compressedCache.set(cacheKey, compressed);
        } else {
          // This is an application gzip representation inside Noise. Already-compressed
          // fonts/images use level 0 (stored) to avoid burning CPU expanding them.
          const level = ALREADY_COMPRESSED_EXT.test(file.file) ? 0 : 6;
          compressed = await new Promise<Buffer<ArrayBuffer>>((resolve, reject) =>
            gzip(bytes, { level }, (error, result) => (error ? reject(error) : resolve(result))),
          );
          signal.throwIfAborted();
          putCompressed(cacheKey, compressed);
        }
        signal.throwIfAborted();
        return new Response(compressed, {
          headers: {
            "content-type": "application/gzip",
            "content-length": String(compressed.byteLength),
          },
        });
      } catch {
        return new Response(null, { status: 409 });
      }
    };
  } catch {
    return undefined;
  }
}
