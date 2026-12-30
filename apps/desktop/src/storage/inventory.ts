import { setImmediate as yieldToHost } from "node:timers/promises";
import * as DateTime from "effect/DateTime";
import type { StorageAction, StorageActionResult, StorageOverview } from "@cafecode/contracts";
import { readStandaloneDeviceIdentity } from "@cafecode/shared/standaloneFilesystemIdentity";
import { randomUUID } from "node:crypto";
// Native directory identity and no-follow checks are needed at the reveal boundary.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { constants, lstatSync, realpathSync } from "node:fs";
// Iterate attachment entries without retaining a profile-sized directory list.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { lstat, open, opendir, realpath, statfs } from "node:fs/promises";
// Resolve only application-owned profile children and the packaged worker.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { DesktopEnvironmentShape } from "../app/DesktopEnvironment.ts";
import type { DesktopIpcInvokeEvent } from "../ipc/DesktopIpc.ts";
import {
  databaseIdentity,
  emptyResult,
  withStorageDb,
  workspaceOwners,
  type DatabaseJob,
  type DatabasePlan,
  type WorkspaceRootIdentity,
} from "./database.ts";
import { logBudgetBytes, scanStorageFiles, type StorageFileActions } from "./files.ts";

type Environment = Pick<DesktopEnvironmentShape, "baseDir" | "dataProfile" | "dirname">;
type Files = Awaited<ReturnType<typeof scanStorageFiles>>;
interface Review {
  id: string;
  token: string;
  base: string;
  identity: string;
  deadline: number;
  files: Files;
  root: WorkspaceRootIdentity | null;
  plans: DatabasePlan[];
  directories: Map<string, string>;
}
interface Actions extends Omit<StorageFileActions, "owner"> {
  signal: AbortSignal;
  reveal: (path: string) => void;
  maintain: (plan: DatabasePlan) => Promise<boolean>;
}

const reviews = new WeakMap<object, Review>();
let occupied = false;

// Only the main process starts this worker. Wait for actual exit even after
// receiving the result, so a second review cannot overlap the previous owner.
function databaseWork(
  environment: Environment,
  identity: string,
  current: () => boolean,
  plan?: DatabasePlan,
  signal?: AbortSignal,
) {
  return new Promise<DatabasePlan[] | StorageActionResult | null>((resolve) => {
    const revoked = new Int32Array(new SharedArrayBuffer(4));
    const workerData: DatabaseJob = {
      base: environment.baseDir,
      identity,
      revoked,
      ...(plan ? { plan } : {}),
    };
    const worker = new Worker(join(environment.dirname, "storage-worker.cjs"), {
      workerData,
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    let reply: DatabasePlan[] | StorageActionResult | null = null;
    let failed = false;
    // Native SQL calls are synchronous in the worker. Revoke between batches
    // and before commit if navigation or profile replacement retires the owner.
    const revoke = () => {
      Atomics.store(revoked, 0, 1);
    };
    signal?.addEventListener("abort", revoke, { once: true });
    if (signal?.aborted || !current()) revoke();
    worker.once("message", (value) => {
      reply = value;
    });
    worker.once("error", () => {
      failed = true;
    });
    worker.once("exit", (code) => {
      signal?.removeEventListener("abort", revoke);
      resolve(failed || code !== 0 ? null : reply);
    });
  });
}

function active(event: DesktopIpcInvokeEvent, token: string) {
  try {
    const frame = event.sender?.mainFrame;
    return (
      !!token &&
      event.sender?.isDestroyed?.() === false &&
      frame?.detached === false &&
      event.senderFrame?.detached === false &&
      frame.frameToken === token &&
      event.senderFrame.frameToken === token
    );
  } catch {
    return false;
  }
}

// Observe the root before opening SQLite. On macOS hold the directory while
// resolving its persistent volume UUID. Check both sides of the native await
// against the same raw mount, inode and birth time. Windows retains the server's
// ordinary native-device identity without requiring a POSIX directory handle.
async function observeWorkspaceRoot(base: string): Promise<WorkspaceRootIdentity | null> {
  const path = join(base, "standalone-workspaces");
  try {
    const stat = await lstat(path, { bigint: true });
    if (
      !stat.isDirectory() ||
      stat.ino === 0n ||
      (process.getuid && stat.uid !== BigInt(process.getuid())) ||
      (await realpath(path)) !== path
    )
      return null;
    const same = (next: typeof stat) =>
      next.isDirectory() &&
      next.dev === stat.dev &&
      next.ino === stat.ino &&
      next.birthtimeNs === stat.birthtimeNs &&
      next.uid === stat.uid;
    const handle =
      process.platform === "darwin"
        ? await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        : undefined;
    try {
      if (handle && !same(await handle.stat({ bigint: true }))) return null;
      const directoryDevice = await readStandaloneDeviceIdentity(path, stat.dev);
      if (!same(await lstat(path, { bigint: true }))) return null;
      return {
        nativeDevice: stat.dev,
        directoryDevice,
        inode: stat.ino,
        birthtimeNs: stat.birthtimeNs,
      };
    } finally {
      await handle?.close();
    }
  } catch {
    // Missing or inconclusive volume evidence leaves usage visible, never actionable.
    return null;
  }
}

function folderIdentity(base: string, id: string) {
  if (!/^[^./\\:\p{Cc}][^/\\:\p{Cc}]*$/u.test(id)) return null;
  const root = join(base, "standalone-workspaces");
  const dir = join(root, id);
  const a = lstatSync(root, { bigint: true });
  const b = lstatSync(dir, { bigint: true });
  if (!a.isDirectory() || !b.isDirectory() || a.dev !== b.dev || realpathSync.native(dir) !== dir)
    return null;
  return [a.dev, a.ino, b.ino].join("/");
}

async function attachmentSize(path: string, current: () => boolean) {
  let seen = 0;
  let bytes = 0;
  const links = new Set<bigint>();
  const root = await lstat(path, { bigint: true }).catch(() => null);
  if (!root?.isDirectory()) return null;
  const device = root.dev;
  async function visit(dir: string, depth: number) {
    if (depth > 16 || (await realpath(dir)) !== dir)
      throw new Error("Attachment inventory incomplete");
    for await (const entry of await opendir(dir)) {
      if (++seen > 250000 || !current()) throw new Error("Attachment scan stopped");
      const child = join(dir, entry.name);
      const metadata = await lstat(child, { bigint: true });
      if (metadata.dev !== device || metadata.isSymbolicLink())
        throw new Error("Unexpected attachment file");
      if (metadata.isDirectory()) await visit(child, depth + 1);
      if (metadata.isFile()) {
        if (metadata.nlink > 1n) {
          if (links.has(metadata.ino)) continue;
          links.add(metadata.ino);
        }
        bytes += Number(metadata.size);
      }
    }
  }
  await visit(path, 0);
  return bytes;
}

export async function storageInventory(
  environment: Environment,
  event: DesktopIpcInvokeEvent,
  scan: StorageOverview["scan"],
): Promise<StorageOverview | null> {
  const token = event.senderFrame?.frameToken;
  const sender = event.sender;
  if (!sender || !token || !active(event, token)) return null;
  const base = environment.baseDir;
  const identity = databaseIdentity(base);
  const state = join(base, "userdata");
  const db = join(state, "state.sqlite");
  const disk = await statfs(base, { bigint: true }).catch(() => null);
  const quick: StorageOverview = {
    reviewId: "",
    profile: environment.dataProfile,
    scan,
    scannedAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
    databaseBytes: (await lstat(db)).size,
    walBytes: lstatSync(db + "-wal", { throwIfNoEntry: false })?.size ?? 0,
    attachmentBytes: null,
    logBytes: null,
    logBudgetBytes,
    freeBytes: disk ? Number(disk.bavail * disk.bsize) : null,
    volumeBytes: disk ? Number(disk.blocks * disk.bsize) : null,
    workspaces: [],
    candidates: [],
    maintenance: [],
    partial: !disk,
  };
  if (!active(event, token)) return null;
  if (scan === "quick") return quick;
  if (occupied) return null;
  occupied = true;
  reviews.delete(sender);
  try {
    const current = () => active(event, token);
    const root = await observeWorkspaceRoot(base);
    if (!current()) return null;
    const owners = withStorageDb(base, identity, false, (db) => workspaceOwners(db, base, root));
    const files = await scanStorageFiles({
      baseDir: base,
      owners,
      isCurrent: current,
      verifyDuplicates: scan === "duplicates",
    });
    if (!current()) return null;
    const attachmentBytes = await attachmentSize(join(state, "attachments"), current).catch(
      () => null,
    );
    if (!current()) return null;
    const result = await databaseWork(environment, identity, current).catch(() => null);
    const plans = Array.isArray(result) ? result : [];
    if (!current() || databaseIdentity(base) !== identity) return null;
    const directories = new Map<string, string>();
    for (const [index, workspace] of files.workspaces.entries()) {
      if (index % 32 === 0) {
        await yieldToHost();
        if (!current()) return null;
      }
      try {
        const value = folderIdentity(base, workspace.id);
        if (value) directories.set(workspace.id, value);
      } catch {
        /* A missing directory cannot be revealed. */
      }
    }
    const reviewId = randomUUID();
    reviews.set(sender, {
      id: reviewId,
      base,
      identity,
      token,
      files,
      root,
      plans,
      directories,
      deadline: performance.now() + 900000,
    });
    return {
      ...quick,
      reviewId,
      scannedAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
      attachmentBytes,
      logBytes: files.logBytes,
      partial:
        quick.partial ||
        files.partial ||
        (!root && files.workspaces.length > 0) ||
        attachmentBytes === null ||
        !Array.isArray(result),
      candidates: files.candidates,
      workspaces: files.workspaces,
      maintenance: plans.map(({ kind, count, bytes }) => ({ kind, count, bytes })),
    };
  } finally {
    occupied = false;
  }
}

export async function useStorageReview(
  environment: Environment,
  event: DesktopIpcInvokeEvent,
  action: StorageAction,
  actions: Actions,
): Promise<StorageActionResult> {
  const sender = event.sender;
  const review = sender && reviews.get(sender);
  if (!sender || !review || review.id !== action.reviewId || review.base !== environment.baseDir)
    return emptyResult("stale");
  if (occupied) return emptyResult("busy");
  const current = () => {
    try {
      return (
        actions.isCurrent() &&
        active(event, review.token) &&
        performance.now() < review.deadline &&
        databaseIdentity(review.base) === review.identity
      );
    } catch {
      return false;
    }
  };
  if (!current()) return emptyResult("stale");
  if (action.kind === "reveal") {
    const expected = review.directories.get(action.id);
    if (!expected || expected !== folderIdentity(review.base, action.id))
      return emptyResult("stale");
    actions.reveal(join(review.base, "standalone-workspaces", action.id));
    return emptyResult("done");
  }
  // Consume before presenting any dialog, even on cancellation, stale files or
  // native failure. A lost result is never a reason to repeat an operation.
  reviews.delete(sender);
  occupied = true;
  try {
    if (action.kind === "trash") {
      let changed = false;
      const outcome = await review.files.apply(action.id, {
        ...actions,
        isCurrent: current,
        owner: (id) =>
          withStorageDb(review.base, review.identity, false, (db) =>
            workspaceOwners(db, review.base, review.root, id).get(id),
          ),
        confirm: async (paths, bytes, kind, retain) => {
          if (!(await actions.confirm(paths, bytes, kind, retain))) return false;
          if (kind === "log") return true;
          // Refresh volume evidence once per approved workspace batch. Each file
          // still requires synchronous native identity and database ownership checks.
          const fresh = await observeWorkspaceRoot(review.base);
          const previous = review.root;
          changed =
            !fresh ||
            !previous ||
            fresh.directoryDevice !== previous.directoryDevice ||
            fresh.nativeDevice !== previous.nativeDevice ||
            fresh.inode !== previous.inode ||
            fresh.birthtimeNs !== previous.birthtimeNs;
          return !changed;
        },
      });
      return changed ? emptyResult("stale") : outcome;
    }
    const plan = review.plans.find((p) => p.kind === action.kind);
    if (!plan || action.id !== "") return emptyResult("stale");
    if (!(await actions.maintain(plan))) return emptyResult("cancelled");
    if (!current()) return emptyResult("stale");
    const result = await databaseWork(environment, review.identity, current, plan, actions.signal);
    return result && !Array.isArray(result) ? result : emptyResult("failed");
  } finally {
    occupied = false;
  }
}
