// @effect-diagnostics nodeBuiltinImport:off
import { constants, type BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { readMcpFile, writeMcpFile } from "./privateFiles.ts";

/** A server-minted temporary capability directory avoids writing into provider
 * homes or weakening the external installer's deliberately strict ancestor
 * policy. Only the backend chooses the parent and the OS mints each leaf. */
export interface SessionMcpConnectionFile {
  readonly connectionPath: string;
  readonly replaceToken: (token: string) => Promise<void>;
  readonly remove: () => Promise<void>;
}

export interface SessionMcpFiles extends SessionMcpConnectionFile {
  readonly bridgePath: string;
}

const sameFile = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const MAX_BRIDGE_BYTES = 4 * 1024 * 1024;
const MAX_CONNECTION_BYTES = 16 * 1024;

export type SessionMcpFilesFailureReason = "temp-storage-full" | "unavailable";

export class SessionMcpFilesError extends Error {
  readonly reason: SessionMcpFilesFailureReason;

  constructor(reason: SessionMcpFilesFailureReason) {
    super(
      reason === "temp-storage-full"
        ? "The server temporary directory is full or over its disk quota."
        : "The private MCP session files are unavailable.",
    );
    this.name = "SessionMcpFilesError";
    this.reason = reason;
  }
}

const unavailable = () => new SessionMcpFilesError("unavailable");

/**
 * Detect disk-full / disk-quota OS failures (`ENOSPC`, `EDQUOT`), including
 * raw Linux `errno: -122` (`Unknown system error -122` when Node does not map
 * `EDQUOT` on tmpfs user quotas) and macOS `EDQUOT` (`-69`).
 */
export function isTempStorageFullError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === "object"; depth += 1) {
    if (current instanceof SessionMcpFilesError && current.reason === "temp-storage-full") {
      return true;
    }
    const codeDesc = Object.getOwnPropertyDescriptor(current, "code");
    const code = codeDesc && "value" in codeDesc ? codeDesc.value : undefined;
    if (code === "ENOSPC" || code === "EDQUOT") {
      return true;
    }
    const errnoDesc = Object.getOwnPropertyDescriptor(current, "errno");
    const errno = errnoDesc && "value" in errnoDesc ? errnoDesc.value : undefined;
    if (errno === -28 || errno === -122 || errno === -69) {
      return true;
    }
    const causeDesc = Object.getOwnPropertyDescriptor(current, "cause");
    current = causeDesc && "value" in causeDesc ? causeDesc.value : undefined;
  }
  return false;
}

export function isSessionMcpTempStorageFullError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === "object"; depth += 1) {
    if (current instanceof SessionMcpFilesError && current.reason === "temp-storage-full") {
      return true;
    }
    const causeDesc = Object.getOwnPropertyDescriptor(current, "cause");
    current = causeDesc && "value" in causeDesc ? causeDesc.value : undefined;
  }
  return false;
}

function hasCode(error: unknown, code: string): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === code;
}

/**
 * A detached provider can outlive OS sweeps of the temporary directory.
 * Both bridges reread connection.json on every call, even after a successful
 * initialize. Give POSIX providers a private temporary namespace inside their
 * own profile for the entire grant lifetime. Never recreate a missing token or
 * silently fall back to another profile. Windows retains its user temp ACL.
 * Standalone fixtures without a backend profile keep their isolated temp root.
 */
async function sessionParent(stateDir: string | undefined): Promise<string> {
  if (stateDir === undefined || process.platform === "win32") return fs.realpath(os.tmpdir());
  if (!path.isAbsolute(stateDir)) throw unavailable();
  const state = await fs.lstat(stateDir, { bigint: true });
  const uid = BigInt(process.getuid!());
  if (!state.isDirectory() || state.uid !== uid || (state.mode & 0o022n) !== 0n)
    throw unavailable();
  const profile = await fs.realpath(stateDir);
  const parent = path.join(profile, "mcp-sessions");
  try {
    await fs.mkdir(parent, { mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  // Other live sessions and draining daemons can share the parent. A link,
  // a foreign directory, or a public namespace is never a usable substitute.
  const info = await fs.lstat(parent, { bigint: true });
  if (
    !info.isDirectory() ||
    info.uid !== uid ||
    (info.mode & 0o077n) !== 0n ||
    !sameFile(state, await fs.lstat(profile, { bigint: true }))
  )
    throw unavailable();
  return parent;
}

/** Only absence is a completed removal. Never swallow a changed inode, a
 * permission error, or a non-empty directory containing an unknown file. */
async function allowAbsent(cleanup: () => Promise<void>): Promise<void> {
  try {
    await cleanup();
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

async function makePrivateSessionMcpDir(input: {
  readonly bridgeSource?: string;
  readonly bridgeName?: string;
  readonly bridgeMode?: number;
  readonly stateDir?: string | undefined;
  readonly port: number;
  readonly token: string;
  readonly audience?: "cafe-code" | "cafe-scheduling" | "cafe-visualizations";
}): Promise<{
  readonly bridgePath: string | undefined;
  readonly connectionPath: string;
  readonly replaceToken: (token: string) => Promise<void>;
  readonly remove: () => Promise<void>;
}> {
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) throw unavailable();
  let source: Buffer | undefined;
  if (input.bridgeSource !== undefined) {
    // Keep the bundled-asset filesystem semantics used by Electron's ASAR reader
    // and root-owned application installs. This is not a private-config read.
    // Refuse a known oversized/non-file source before readFile allocates it, then
    // recheck the accepted bytes. A trusted asset mutated during that read is not
    // a hard RSS bound; this guards the published payload and ordinary allocation.
    const sourceInfo = await fs.stat(input.bridgeSource);
    if (!sourceInfo.isFile() || sourceInfo.size > MAX_BRIDGE_BYTES) throw unavailable();
    source = await fs.readFile(input.bridgeSource);
    if (source.length > MAX_BRIDGE_BYTES) throw unavailable();
  }
  const connection = (token: string) => {
    // The private reader already has this finite connection-file allowance.
    // Bound serialization before admission instead of charging an arbitrarily
    // large token or relying on a later reader to reject the written file.
    if (typeof token !== "string" || token.length > MAX_CONNECTION_BYTES) throw unavailable();
    const contents = JSON.stringify({
      audience: input.audience ?? "cafe-scheduling",
      url: `http://127.0.0.1:${input.port}${input.audience === "cafe-code" ? "/mcp" : input.audience === "cafe-visualizations" ? "/mcp/visualizations" : "/mcp/scheduling"}`,
      token,
    });
    const bytes = Buffer.byteLength(contents, "utf8");
    if (bytes > MAX_CONNECTION_BYTES) throw unavailable();
    return contents;
  };
  const initialConnection = connection(input.token);
  let remove: (() => Promise<void>) | undefined;
  try {
    const parent = await sessionParent(input.stateDir);
    const root = await fs.mkdtemp(path.join(parent, "cafe-mcp-"));
    const rootIdentity = await fs.lstat(root, { bigint: true });
    if (
      !rootIdentity.isDirectory() ||
      rootIdentity.isSymbolicLink() ||
      (process.platform !== "win32" &&
        (rootIdentity.uid !== BigInt(process.getuid!()) || (rootIdentity.mode & 0o077n) !== 0n))
    )
      throw unavailable();
    const files = new Map<string, BigIntStats>();
    const assertRoot = async () => {
      const current = await fs.lstat(root, { bigint: true });
      if (!current.isDirectory() || current.isSymbolicLink() || !sameFile(current, rootIdentity))
        throw unavailable();
    };
    let removed = false;
    let removalAdmitted = false;
    let removing: Promise<void> | undefined;
    // A token renewal owns its native write through its final namespace check.
    // Normalize only the queue tail, not the caller's result: a failed renewal
    // stays observable while an independently admitted later renewal may run.
    let rotationTail: Promise<void> = Promise.resolve();
    const removeOwned = async () => {
      // Removal fences new renewals synchronously before joining every admitted
      // one. Otherwise writeMcpFile's recursive mkdir/rename could recreate a
      // namespace after the exact owner retired it.
      await rotationTail;
      // Never recursively remove a path that might now name someone else's
      // directory. Only exact files created here may be removed; replacements,
      // unexpected children, and renamed namespaces are preserved for inspection.
      for (const [filePath, identity] of files) {
        await allowAbsent(async () => {
          await assertRoot();
          const current = await fs.lstat(filePath, { bigint: true });
          if (!current.isFile() || current.nlink !== 1n || !sameFile(current, identity))
            throw unavailable();
          await fs.unlink(filePath);
        });
        files.delete(filePath);
      }
      await allowAbsent(async () => {
        await assertRoot();
        await fs.rmdir(root);
      });
      removed = true;
    };
    remove = () => {
      removalAdmitted = true;
      if (removed) return Promise.resolve();
      // Dispose and shutdown may meet at the same exact owner. Join removal,
      // and permit a later explicit cleanup attempt after a refused namespace.
      removing ??= removeOwned().finally(() => {
        removing = undefined;
      });
      return removing;
    };
    const publish = async (name: string, contents: string | Uint8Array, mode = 0o600) => {
      await assertRoot();
      const filePath = path.join(root, name);
      const file = await fs.open(
        filePath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
        mode,
      );
      try {
        const identity = await file.stat({ bigint: true });
        if (!identity.isFile() || identity.nlink !== 1n) throw unavailable();
        files.set(filePath, identity);
        // Validate the minted directory again before writing the token through
        // the held file handle, including on hosts with different rename rules.
        await assertRoot();
        await file.writeFile(contents);
        await file.sync();
        await assertRoot();
        return filePath;
      } finally {
        await file.close();
      }
    };
    const bridgePath =
      source !== undefined
        ? await publish(input.bridgeName ?? "bridge.mjs", source, input.bridgeMode ?? 0o600)
        : undefined;
    const connectionPath = await publish("connection.json", initialConnection);
    const replaceToken = async (token: string) => {
      if (removalAdmitted || removed) throw unavailable();
      const next = connection(token);
      // Own the queued write before removal can join it.
      const rotation = rotationTail.then(async () => {
        await assertRoot();
        const current = await fs.lstat(connectionPath, { bigint: true });
        if (
          !sameFile(current, files.get(connectionPath)!) ||
          !current.isFile() ||
          current.isSymbolicLink()
        )
          throw unavailable();
        const previous = await readMcpFile(connectionPath, {
          private: true,
          maxBytes: MAX_CONNECTION_BYTES,
        });
        await writeMcpFile(connectionPath, next, previous);
        await assertRoot();
        files.set(connectionPath, await fs.lstat(connectionPath, { bigint: true }));
      });
      rotationTail = rotation.catch(() => undefined);
      await rotation;
    };
    return { bridgePath, connectionPath, replaceToken, remove };
  } catch (error) {
    await remove?.().catch(() => undefined);
    throw new SessionMcpFilesError(
      isTempStorageFullError(error) ? "temp-storage-full" : "unavailable",
    );
  }
}

export async function makeSessionMcpConnectionFile(input: {
  readonly stateDir?: string | undefined;
  readonly port: number;
  readonly token: string;
  readonly audience?: "cafe-code" | "cafe-scheduling" | "cafe-visualizations";
}): Promise<SessionMcpConnectionFile> {
  const { connectionPath, replaceToken, remove } = await makePrivateSessionMcpDir(input);
  return { connectionPath, replaceToken, remove };
}

/** Private durable copy of the native bridge binary beside connection.json for
 * transient AppImage mounts that can disappear when the GUI exits ("Leave Running"). */
export async function makeSessionMcpNativeFiles(input: {
  readonly nativeBridgeSource: string;
  readonly stateDir?: string | undefined;
  readonly port: number;
  readonly token: string;
  readonly audience?: "cafe-code" | "cafe-scheduling" | "cafe-visualizations";
}): Promise<SessionMcpFiles> {
  const { bridgePath, connectionPath, replaceToken, remove } = await makePrivateSessionMcpDir({
    stateDir: input.stateDir,
    bridgeSource: input.nativeBridgeSource,
    bridgeName: "cafe-mcp-bridge",
    bridgeMode: 0o700,
    port: input.port,
    token: input.token,
    ...(input.audience ? { audience: input.audience } : {}),
  });
  if (!bridgePath) throw unavailable();
  return { bridgePath, connectionPath, replaceToken, remove };
}

export async function makeSessionMcpFiles(input: {
  readonly bridgeSource: string;
  readonly stateDir?: string | undefined;
  readonly port: number;
  readonly token: string;
  readonly audience?: "cafe-code" | "cafe-scheduling" | "cafe-visualizations";
}): Promise<SessionMcpFiles> {
  const { bridgePath, connectionPath, replaceToken, remove } =
    await makePrivateSessionMcpDir(input);
  if (!bridgePath) throw unavailable();
  return { bridgePath, connectionPath, replaceToken, remove };
}
