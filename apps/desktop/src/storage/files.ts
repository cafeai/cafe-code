import type { StorageActionResult, StorageCandidate, StorageWorkspace } from "@cafecode/contracts";
import { logBudgetBytes } from "@cafecode/shared/logging";
import { createHash, randomUUID } from "node:crypto";
// Native filesystem boundary. Admission must keep exact bigint identities through the last
// synchronous check before passing a path to the native Trash API.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { constants, lstatSync, type BigIntStats } from "node:fs";
// Native scans require bounded directory iteration and no-follow, descriptor-bound reads.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { lstat, open, opendir, realpath } from "node:fs/promises";
// Native path boundary. Use the host's separators, including for native confirmation.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { basename, isAbsolute, join, relative, sep } from "node:path";

export interface StorageOwner {
  readonly inode: string;
  readonly title: string;
  readonly status: StorageWorkspace["status"];
}

export interface StorageFileActions {
  readonly isCurrent: () => boolean;
  readonly owner: (workspaceId: string) => StorageOwner | undefined;
  readonly confirm: (
    paths: readonly string[],
    bytes: number,
    kind: StorageCandidate["kind"],
    retain?: string,
  ) => Promise<boolean>;
  readonly trash: (path: string) => Promise<void>;
}

interface ScanInput {
  readonly baseDir: string;
  readonly owners: ReadonlyMap<string, StorageOwner>;
  readonly isCurrent: () => boolean;
  readonly verifyDuplicates: boolean;
}

// Share the provider threshold. The scanner only suggests files for approval.
export { logBudgetBytes };
const maxEntries = 2_000_000;
const maxWorkspaces = 2048;
const maxDepth = 64;
const maxHardLinks = 65_536;
const maxArchiveFiles = 4096;
const maxHashBytes = 8 * 1024 ** 3;
const maxArtifacts = 1024;
const maxLogFiles = 512;
const maxDuplicates = 256;
const batchSize = 8;

interface Directory {
  readonly path: string;
  readonly stat: BigIntStats;
  readonly parent?: Directory;
}

interface Workspace {
  readonly id: string;
  readonly owner: StorageOwner;
  readonly path: string;
}

interface Entry {
  readonly path: string;
  readonly stat: BigIntStats;
  readonly parent: Directory;
  readonly workspace: Workspace | null;
}

interface Choice {
  readonly candidate: StorageCandidate;
  readonly entries: readonly Entry[];
  readonly keep?: Entry;
}

function eligible(owner: StorageOwner) {
  return owner.status === "current" || owner.status === "archived" || owner.status === "trash";
}

// Reject ambiguous names rather than display a misleading approval prompt or act on a
// replacement character introduced by a non-UTF8 name. Don't allow drive or ADS syntax.
function safeName(name: string) {
  return name !== "." && name !== ".." && !/[\\/:\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/u.test(name);
}

function sameIdentity(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function sameFile(entry: Entry, current: BigIntStats) {
  return (
    current.isFile() &&
    current.nlink === 1n &&
    sameIdentity(entry.stat, current) &&
    entry.stat.size === current.size &&
    entry.stat.mtimeNs === current.mtimeNs &&
    entry.stat.ctimeNs === current.ctimeNs
  );
}

// Directory timestamps naturally change during a batch. Their identities must stay
// fixed. A swapped ancestor (including a symlink to the original tree) invalidates it.
function currentFile(entry: Entry) {
  try {
    const parents: Directory[] = [];
    for (let d: Directory | undefined = entry.parent; d; d = d.parent) parents.push(d);
    for (const d of parents.toReversed()) {
      const now = lstatSync(d.path, { bigint: true });
      if (!now.isDirectory() || !sameIdentity(d.stat, now)) return false;
    }
    return sameFile(entry, lstatSync(entry.path, { bigint: true }));
  } catch {
    return false;
  }
}

// Only compare regular, single-link candidate archives. The caller has already bounded
// total hashing work by file length. A growing file cannot extend the read budget.
async function digest(entry: Entry, active: () => boolean) {
  if (!active() || !currentFile(entry) || typeof constants.O_NOFOLLOW !== "number") return null;
  const handle = await open(
    entry.path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!sameFile(entry, await handle.stat({ bigint: true })) || !currentFile(entry)) return null;
    const hash = createHash("sha256");
    let remaining = Number(entry.stat.size);
    const buffer = Buffer.allocUnsafe(Math.min(remaining, 256 * 1024));
    while (remaining > 0) {
      if (!active()) return null;
      const { bytesRead } = await handle.read(buffer, 0, Math.min(remaining, buffer.length));
      if (!bytesRead) return null;
      hash.update(buffer.subarray(0, bytesRead));
      remaining -= bytesRead;
    }
    return sameFile(entry, await handle.stat({ bigint: true })) && currentFile(entry) && active()
      ? hash.digest("hex")
      : null;
  } finally {
    await handle.close();
  }
}

async function moveReviewed(
  choice: Choice,
  actions: StorageFileActions,
): Promise<StorageActionResult> {
  const { entries, candidate, keep } = choice;
  let bytes = 0;
  let count = 0;
  const result = (status: StorageActionResult["status"]): StorageActionResult => ({
    status: count > 0 && status !== "done" ? "partial" : status,
    bytes,
    count,
  });
  const all = keep ? [...entries, keep] : entries;
  // An ownership lookup can require a new database snapshot. Check each distinct
  // workspace once per boundary, not once per file or hash chunk.
  const owners = new Set(all.map((f) => f.workspace));
  const valid = () => {
    if (!actions.isCurrent()) return false;
    for (const workspace of owners) {
      if (!workspace) continue;
      const { owner, id } = workspace;
      const now = actions.owner(id);
      if (!eligible(owner) || now?.inode !== owner.inode || now.status !== owner.status)
        return false;
    }
    return true;
  };
  try {
    if (!valid()) return result("busy");
    if (!all.every(currentFile)) return result("stale");
    if (
      !(await actions.confirm(
        entries.map((f) => f.path),
        candidate.bytes,
        candidate.kind,
        keep?.path,
      ))
    ) {
      return result("cancelled");
    }
    // Approval is for exactly these files, this owner and this snapshot. Verify
    // both members of a duplicate pair again after the unbounded native dialog.
    if (!valid()) return result("busy");
    if (!all.every(currentFile)) return result("stale");
    if (keep) {
      const copy = entries[0];
      if (!copy || entries.length !== 1 || sameIdentity(copy.stat, keep.stat))
        return result("stale");
      const retained = await digest(keep, actions.isCurrent);
      if (!retained || retained !== (await digest(copy, actions.isCurrent))) return result("stale");
    }
    for (const f of entries) {
      if (!valid()) return result("busy");
      // Electron accepts a path, not a descriptor. Never yield between this last
      // check and native admission, and never fall back to unlink on failure.
      if ((keep && !currentFile(keep)) || !currentFile(f)) return result("stale");
      await actions.trash(f.path);
      count++;
      bytes += Number(f.stat.size);
    }
    return result("done");
  } catch {
    return result("failed");
  }
}

// Recognize generated *files*, never an entire directory based on its name. A
// target directory can also contain source, user data or a checkout. Skip hidden
// trees (especially VCS metadata), except for Lean's explicit build namespace.
function classify(
  relativePath: string,
  verifyDuplicates: boolean,
): "artifact" | "duplicate" | undefined {
  const segments = relativePath.split("/");
  if (segments.some((s) => s.startsWith(".") && s !== ".lake")) return;
  if (
    /(?:^|\/)\.lake\/build\/lib\/lean\/.+\.(?:olean(?:\.private|\.server)?|ilean)$/.test(
      relativePath,
    ) ||
    /(?:^|\/)target\/(?:[^/]+\/)?(?:debug|release)\/(?:deps\/[^/]+\.(?:rlib|rmeta|o)|incremental\/.+\.o)$/.test(
      relativePath,
    ) ||
    /(?:^|\/)__pycache__\/[^/]+\.pyc$/.test(relativePath)
  )
    return "artifact";
  if (
    verifyDuplicates &&
    !segments.includes(".lake") &&
    /\.(?:zip|tar(?:\.(?:gz|bz2|xz|zst))?|tgz|tbz2|txz|tzst|7z|rar)$/i.test(relativePath)
  )
    return "duplicate";
}

// Current writers always own the unsuffixed path. Only review known, numbered
// rotation slots. Unknown log shapes still count toward the profile inventory.
function rotatedLog(path: string) {
  return /^(?:(?:desktop|server|provider-(?:daemon|supervisor)-[a-z0-9-]+)\.trace\.ndjson|server(?:-child)?\.log|provider\/[a-zA-Z0-9_-]+\.log)\.(?:[1-9]|10)$/.test(
    path,
  );
}

const largestFirst = (a: Entry, b: Entry) => Number(b.stat.size - a.stat.size);
const oldestFirst = (a: Entry, b: Entry) => Number(a.stat.mtimeNs - b.stat.mtimeNs);

// A large toolchain can produce hundreds of thousands of object files. Keep
// only the largest candidates, sorting in chunks instead of per filesystem entry.
function bound(entries: Entry[], limit: number, order: (a: Entry, b: Entry) => number) {
  if (entries.length <= limit) return false;
  entries.sort(order);
  entries.length = limit;
  return true;
}

async function duplicatePairs(archives: Entry[], active: () => boolean, omit: () => void) {
  // Hash only repeated logical lengths. Retain one full independent file per
  // verified digest. Prefer a current chat's copy, then the oldest snapshot.
  const groups = new Map<bigint, Entry[]>();
  for (const item of archives.toSorted(largestFirst)) {
    const group = groups.get(item.stat.size);
    if (group) group.push(item);
    else groups.set(item.stat.size, [item]);
  }
  const pairs: Array<{ copy: Entry; keep: Entry }> = [];
  let remaining = maxHashBytes;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    if (Number(group[0]!.stat.size) * 2 > remaining) {
      omit();
      continue;
    }
    const kept = new Map<string, Entry>();
    const rank = (file: Entry) =>
      file.workspace?.owner.status === "current"
        ? 0
        : file.workspace?.owner.status === "archived"
          ? 1
          : 2;
    for (const item of group.toSorted((a, b) => rank(a) - rank(b) || oldestFirst(a, b))) {
      if (!active() || pairs.length >= maxDuplicates) {
        omit();
        return pairs;
      }
      if (Number(item.stat.size) > remaining) {
        omit();
        break;
      }
      remaining -= Number(item.stat.size);
      const key = await digest(item, active).catch(() => null);
      if (!key) {
        omit();
        continue;
      }
      const keep = kept.get(key);
      if (!keep) kept.set(key, item);
      else if (!sameIdentity(keep.stat, item.stat)) pairs.push({ copy: item, keep });
    }
  }
  return pairs;
}

interface Totals {
  bytes: number;
  files: number;
  partial: boolean;
}

export async function scanStorageFiles(input: ScanInput) {
  const workspaces: StorageWorkspace[] = [];
  const logs: Totals = { bytes: 0, files: 0, partial: false };
  const choices = new Map<string, Choice>();
  const hardLinks = new Set<bigint>();
  const artifacts: Entry[] = [];
  const archives: Entry[] = [];
  const rotations: Entry[] = [];
  let partial = false;
  let remaining = maxEntries;
  const omit = () => {
    partial = true;
  };

  function record(entry: Entry, root: string, totals: Totals) {
    const { stat, workspace } = entry;
    if (stat.nlink > 1n) {
      // Cross-device entries are never admitted. A hard link counts once in
      // the whole profile and never qualifies as a reclaimable copy.
      if (hardLinks.has(stat.ino)) return;
      if (hardLinks.size >= maxHardLinks) {
        totals.partial = true;
        return;
      }
      hardLinks.add(stat.ino);
    }
    const size = Number(stat.size);
    if (size < 0 || !Number.isSafeInteger(totals.bytes + size)) {
      totals.partial = true;
      return;
    }
    totals.bytes += size;
    totals.files++;
    if (!size || stat.nlink !== 1n || (workspace && !eligible(workspace.owner))) return;
    const path = relative(root, entry.path).split(sep).join("/");
    if (!workspace) {
      if (rotatedLog(path)) {
        rotations.push(entry);
        if (rotations.length >= maxLogFiles * 2 && bound(rotations, maxLogFiles, oldestFirst))
          omit();
      }
      return;
    }
    const kind = classify(path, input.verifyDuplicates);
    if (kind === "artifact") {
      artifacts.push(entry);
      if (artifacts.length >= maxArtifacts * 2 && bound(artifacts, maxArtifacts, largestFirst))
        omit();
    } else if (kind === "duplicate") {
      if (archives.length >= maxArchiveFiles) omit();
      else archives.push(entry);
    }
  }

  // Hold only one directory per depth. Batch lstat calls but never dispatch an
  // unbounded Promise.all or recurse concurrently into sibling directories.
  async function walk(
    dir: Directory,
    root: string,
    workspace: Workspace | null,
    totals: Totals,
    depth: number,
  ): Promise<void> {
    const batch: string[] = [];
    async function flush() {
      const children = await Promise.all(
        batch.splice(0).map(async (path) => {
          try {
            return { path, stat: await lstat(path, { bigint: true }), parent: dir, workspace };
          } catch {
            totals.partial = true;
            return null;
          }
        }),
      );
      for (const entry of children) {
        if (!input.isCurrent()) {
          totals.partial = true;
          return;
        }
        if (!entry || entry.stat.isSymbolicLink()) continue;
        if (entry.stat.dev !== dir.stat.dev) {
          totals.partial = true;
        } else if (entry.stat.isFile()) {
          record(entry, root, totals);
        } else if (entry.stat.isDirectory()) {
          if (depth >= maxDepth || remaining <= 0) totals.partial = true;
          else await walk(entry, root, workspace, totals, depth + 1);
        }
      }
    }
    try {
      // A parent may have changed between enumeration and descent. Never
      // intentionally traverse a redirected path, even for metadata.
      const now = await lstat(dir.path, { bigint: true });
      if (
        !now.isDirectory() ||
        !sameIdentity(dir.stat, now) ||
        (await realpath(dir.path)) !== dir.path
      ) {
        totals.partial = true;
        return;
      }
      const stream = await opendir(dir.path);
      for await (const item of stream) {
        if (!input.isCurrent() || remaining <= 0) {
          totals.partial = true;
          return;
        }
        remaining--;
        if (item.isSymbolicLink()) continue;
        const child = join(dir.path, item.name);
        if (!safeName(item.name) || child.length > 2048) {
          totals.partial = true;
          continue;
        }
        batch.push(child);
        if (batch.length >= batchSize) await flush();
      }
      if (batch.length) await flush();
    } catch {
      totals.partial = true;
    }
  }

  // Only these profile-relative directories are ever sampled. An absent optional
  // root is empty. A link, changed profile or unreadable root is inconclusive.
  async function childDirectory(parent: Directory, name: string) {
    const path = join(parent.path, name);
    try {
      const stat = await lstat(path, { bigint: true });
      if (stat.isDirectory() && stat.dev === parent.stat.dev && (await realpath(path)) === path)
        return { path, stat, parent };
      omit();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") omit();
    }
    return null;
  }

  async function scanWorkspaces(root: Directory) {
    const stream = await opendir(root.path);
    for await (const item of stream) {
      if (workspaces.length >= maxWorkspaces || remaining <= 0 || !input.isCurrent()) {
        omit();
        return;
      }
      remaining--;
      if (!item.isDirectory()) continue;
      const id = item.name;
      if (!safeName(id) || id.length > 128) {
        omit();
        continue;
      }
      const dir = await childDirectory(root, id);
      if (!dir) {
        omit();
        continue;
      }
      const expected = input.owners.get(id);
      const inode = dir.stat.ino.toString();
      const owner: StorageOwner =
        expected?.inode === inode && dir.stat.ino > 0n
          ? { ...expected }
          : { status: "unknown", inode, title: id };
      const totals = { bytes: 0, files: 0, partial: false };
      await walk(dir, dir.path, { owner, id, path: dir.path }, totals, 0);
      workspaces.push({ id, title: owner.title, status: owner.status, ...totals });
      if (totals.partial) omit();
    }
  }

  async function scan() {
    if (!input.isCurrent() || !isAbsolute(input.baseDir)) return omit();
    const stat = await lstat(input.baseDir, { bigint: true });
    if (!stat.isDirectory()) return omit();
    const path = await realpath(input.baseDir);
    if (!sameIdentity(stat, await lstat(path, { bigint: true }))) return omit();
    const base = { path, stat };
    const userdata = await childDirectory(base, "userdata");
    const logRoot = userdata && (await childDirectory(userdata, "logs"));
    if (logRoot) await walk(logRoot, logRoot.path, null, logs, 0);
    const root = await childDirectory(base, "standalone-workspaces");
    if (root && input.isCurrent()) await scanWorkspaces(root);
  }

  await scan().catch(omit);
  if (logs.partial || !input.isCurrent()) omit();

  function offer(
    kind: StorageCandidate["kind"],
    entries: readonly Entry[],
    label: string,
    keep?: Entry,
  ) {
    const first = entries[0];
    if (!first || !input.isCurrent()) return;
    const candidate: StorageCandidate = {
      id: randomUUID(),
      kind,
      workspaceId: first.workspace?.id ?? null,
      label,
      bytes: entries.reduce((n, entry) => n + Number(entry.stat.size), 0),
      files: entries.length,
    };
    choices.set(candidate.id, { candidate, entries, ...(keep && { keep }) });
  }

  if (bound(rotations, maxLogFiles, oldestFirst)) omit();
  let excess = logs.bytes - logBudgetBytes;
  const overBudget: Entry[] = [];
  for (const f of rotations.toSorted(oldestFirst)) {
    if (excess <= 0) break;
    overBudget.push(f);
    excess -= Number(f.stat.size);
  }
  for (let i = 0; i < overBudget.length; i += batchSize) {
    const batch = overBudget.slice(i, i + batchSize);
    offer("log", batch, basename(batch[0]!.path));
  }

  if (bound(artifacts, maxArtifacts, largestFirst)) omit();
  const byFolder = new Map<string, Entry[]>();
  for (const f of artifacts.toSorted(largestFirst)) {
    const group = byFolder.get(f.parent.path);
    if (group) group.push(f);
    else byFolder.set(f.parent.path, [f]);
  }
  for (const group of byFolder.values()) {
    for (let i = 0; i < group.length; i += batchSize) {
      const batch = group.slice(i, i + batchSize);
      const first = batch[0]!;
      offer(
        "artifact",
        batch,
        relative(first.workspace!.path, batch.length > 1 ? first.parent.path : first.path),
      );
    }
  }

  for (const { copy, keep } of await duplicatePairs(archives, input.isCurrent, omit)) {
    offer("duplicate", [copy], relative(copy.workspace!.path, copy.path), keep);
  }

  // A review can stay open long after scanning. Release non-matching archives,
  // unneeded rotations and deduplication state now. Only approved choices need
  // identity chains; the renderer receives summaries only.
  archives.length = 0;
  rotations.length = 0;
  artifacts.length = 0;
  hardLinks.clear();

  // The renderer gets no path authority. Consume a private, opaque choice before
  // the first await; concurrent RPCs and even cancellation cannot replay a click.
  let applying = false;
  const apply = async (id: string, actions: StorageFileActions): Promise<StorageActionResult> => {
    const choice = choices.get(id);
    if (!choice) return { status: "stale", count: 0, bytes: 0 };
    if (applying) return { status: "busy", count: 0, bytes: 0 };
    choices.delete(id);
    applying = true;
    try {
      return await moveReviewed(choice, actions);
    } finally {
      applying = false;
    }
  };
  return {
    workspaces: workspaces.toSorted((a, b) => b.bytes - a.bytes),
    candidates: [...choices.values()]
      .map((choice) => choice.candidate)
      .toSorted((a, b) => b.bytes - a.bytes),
    logBytes: logs.bytes,
    partial,
    apply,
  };
}
