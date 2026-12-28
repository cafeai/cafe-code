import { createHash } from "node:crypto";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  readRelayViewerManifest,
  RELAY_VIEWER_MANIFEST,
  RELAY_VIEWER_MAX_ASSET,
  RELAY_VIEWER_MAX_MANIFEST,
} from "@cafecode/relay/viewerBundle";
import { readApplicationOutputFile } from "@cafecode/shared/applicationBuildVersion";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { ServerConfigShape } from "./config.ts";
import { RELAY_VIEWER_BUILD_DIGEST } from "./relay/viewerBundle.ts";

export class DebugRendererBuildError extends Data.TaggedError("DebugRendererBuildError")<{}> {
  override get message() {
    return "Could not prepare the Debug renderer. Check free space and rebuild the desktop bundle.";
  }
}

function checkedOutput(root: string, file: string, limit: number, digest: string, size?: number) {
  // The shared output reader bounds allocation, rejects links and verifies
  // opened file identity across the read. Write only the bytes we hashed.
  const bytes = readApplicationOutputFile(root, file, limit, size);
  if (createHash("sha256").update(bytes).digest("hex") !== digest)
    throw new DebugRendererBuildError();
  return bytes;
}

function matchingSidecar(root: string, file: string, raw: Buffer, encoding: "br" | "gz") {
  // Sidecars are optional and are not themselves in the renderer manifest.
  // A missing, stale or unsafe encoding must never displace verified bytes.
  try {
    const compressed = readApplicationOutputFile(root, file + "." + encoding, raw.length + 1024);
    const decode = encoding === "br" ? brotliDecompressSync : gunzipSync;
    return decode(compressed, { maxOutputLength: Math.max(1, raw.length) }).equals(raw)
      ? compressed
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A source rebuild empties dist/client while existing windows still import
 * chunks by their original names. Pin one shell and its lazy dependency graph
 * for exactly this backend's lifetime. Never merge generations, guess a new
 * hash, or reload a window that might contain an unsaved draft.
 *
 * Reuse the build-time digest and bounded manifest already emitted for the
 * relay viewer. Only retain the shell and Vite assets, never a recursive copy
 * of arbitrary files in the checkout. Keep the snapshot outside dist and
 * release it after the HTTP server stops. Packaged builds and Vite are live
 * on their existing paths and need no extra copy.
 */
export const pinDebugRenderer = Effect.fn("pinDebugRenderer")(
  function* (
    config: Pick<ServerConfigShape, "staticDir" | "dataProfile" | "devUrl">,
    buildDigest = RELAY_VIEWER_BUILD_DIGEST,
  ) {
    const root = config.staticDir;
    if (config.dataProfile !== "debug" || config.devUrl || !root || !buildDigest) return undefined;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { files } = yield* Effect.try({
      try: () =>
        readRelayViewerManifest(
          checkedOutput(root, RELAY_VIEWER_MANIFEST, RELAY_VIEWER_MAX_MANIFEST, buildDigest),
        ),
      catch: () => new DebugRendererBuildError(),
    });
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "cafecode-debug-renderer-" });
    const directories = new Set([directory]);
    const options = { flag: "wx", mode: 0o600 } as const;
    // Read and write serially so only one asset and its bounded encoding
    // need to be in memory at a time, including during a cold desktop launch.
    for (const { file, bytes, sha256 } of files.values()) {
      if (file !== "index.html" && !file.startsWith("assets/")) continue;
      const destination = path.join(directory, file);
      const parent = path.dirname(destination);
      if (!directories.has(parent)) {
        yield* fs.makeDirectory(parent, { recursive: true, mode: 0o700 });
        directories.add(parent);
      }
      const raw = yield* Effect.try({
        try: () => checkedOutput(root, file, RELAY_VIEWER_MAX_ASSET, sha256, bytes),
        catch: () => new DebugRendererBuildError(),
      });
      yield* fs.writeFile(destination, raw, options);
      for (const encoding of ["br", "gz"] as const) {
        const compressed = matchingSidecar(root, file, raw, encoding);
        if (compressed) yield* fs.writeFile(destination + "." + encoding, compressed, options);
      }
    }
    return directory;
  },
  Effect.mapError(() => new DebugRendererBuildError()),
);
