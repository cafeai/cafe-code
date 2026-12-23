import * as Effect from "effect/Effect";
import { createHash } from "node:crypto";
// The backend and session daemon need process-exit release. SQLite owns
// all descriptors for the empty lock file, including concurrent readers.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { DatabaseSync } from "node:sqlite";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { lstat, mkdir } from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { MuseTransportError } from "./transport.ts";

const busy = () => new MuseTransportError({ reason: "busy" });
const absent = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
const inspect = async (path: string) => {
  const state = await lstat(path, { bigint: true });
  if (
    state.isSymbolicLink() ||
    (process.platform !== "win32" && state.uid !== BigInt(process.getuid!()))
  )
    throw busy();
  return state;
};
const checkFile = async (path: string) => {
  const file = await inspect(path);
  if (!file.isFile() || file.nlink !== 1n || file.size !== 0n) throw busy();
  return file;
};

// A remote listSessions result can't exclude a daemon opening a new chat
// during browser approval. Hold one read transaction per chat and one
// exclusive transaction per account change, through the native child's close.
// No tables, application data, journal writes, stale-file deletion or polling.
export function holdMuseAccount(
  baseDir: string,
  nativeHome: string | undefined,
  action: "chat" | "change",
) {
  const directory = join(baseDir, "muse-account-guards");
  const key =
    nativeHome === undefined ? "shared" : createHash("sha256").update(nativeHome).digest("hex");
  const file = join(directory, key + ".sqlite");
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
          if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        });
        const root = await inspect(directory);
        if (!root.isDirectory() || (process.platform !== "win32" && (root.mode & 0o077n) !== 0n))
          throw busy();
        const before = await checkFile(file).catch((error: unknown) => {
          if (!absent(error)) throw error;
          return undefined;
        });
        for (const suffix of ["-journal", "-wal", "-shm"]) {
          const sidecar = await lstat(file + suffix).catch((error: unknown) => {
            if (!absent(error)) throw error;
          });
          if (sidecar) throw busy();
        }
        const db = new DatabaseSync(file, { timeout: 0, allowExtension: false });
        try {
          // BEGIN alone is deferred. Read the empty schema to acquire SHARED.
          db.exec(
            action === "change" ? "BEGIN EXCLUSIVE" : "BEGIN; SELECT count(*) FROM sqlite_schema",
          );
          const after = await checkFile(file);
          const parent = await inspect(directory);
          if (
            parent.ino !== root.ino ||
            parent.dev !== root.dev ||
            (before && (after.ino !== before.ino || after.dev !== before.dev))
          )
            throw busy();
          return db;
        } catch (error) {
          db.close();
          throw error;
        }
      },
      catch: busy,
    }),
    (db) => Effect.sync(() => db.close()),
  ).pipe(Effect.asVoid);
}
