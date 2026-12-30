import { randomUUID } from "node:crypto";
// Check host support for mandatory no-follow archive reads.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { constants } from "node:fs";
// Native fixtures exercise real inode changes, hard links and path substitution.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
// Native paths must match the platform's actual Trash arguments.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  logBudgetBytes,
  scanStorageFiles,
  type StorageFileActions,
  type StorageOwner,
} from "./files.ts";

async function put(path: string, content = "abc") {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function fixture() {
  const baseDir = await realpath(await mkdtemp(join(tmpdir(), "cafe-storage-test-")));
  const workspaces = join(baseDir, "standalone-workspaces");
  const logs = join(baseDir, "userdata", "logs");
  const owners = new Map<string, StorageOwner>();
  const trashed: string[] = [];
  const actions: StorageFileActions = {
    isCurrent: () => true,
    owner: (id) => owners.get(id),
    confirm: async () => true,
    trash: async (path) => {
      trashed.push(path);
    },
  };
  async function add(status: StorageOwner["status"] = "current") {
    const id = randomUUID();
    const dir = join(workspaces, id);
    await mkdir(dir, { recursive: true });
    const inode = (await lstat(dir, { bigint: true })).ino.toString();
    owners.set(id, { status, inode, title: status });
    return { dir, id };
  }
  return {
    add,
    owners,
    baseDir,
    logs,
    actions,
    trashed,
    scan: (verifyDuplicates = false, isCurrent = actions.isCurrent) =>
      scanStorageFiles({ baseDir, owners, isCurrent, verifyDuplicates }),
    // No OS Trash calls, no real profile. Only dispose this test's own temporary tree.
    [Symbol.asyncDispose]: () => rm(baseDir, { recursive: true, force: true }),
  };
}

describe("desktop storage inventory", () => {
  it("counts protected and unrecognized workspaces, never offers files from them", async () => {
    await using f = await fixture();
    for (const status of ["current", "archived", "trash", "busy", "retained", "unknown"] as const) {
      const { dir } = await f.add(status);
      await put(join(dir, "target/debug/deps/liba.rlib"));
      await put(join(dir, "target/debug/deps/readme.md"));
      await put(join(dir, "file.olean"));
      await put(join(dir, ".git/target/debug/deps/liba.rlib"));
    }
    const replaced = await f.add();
    f.owners.set(replaced.id, { inode: "0", status: "current", title: "old workspace" });
    await put(join(replaced.dir, "target/debug/deps/liba.rlib"));
    const result = await f.scan();
    expect(result.partial).toBe(false);
    expect(result.workspaces).toHaveLength(7);
    expect(result.workspaces.find((w) => w.id === replaced.id)?.status).toBe("unknown");
    expect(result.workspaces.find((w) => w.status === "retained")).toMatchObject({
      files: 4,
      bytes: 12,
    });
    expect(result.candidates.map((c) => f.owners.get(c.workspaceId!)?.status).toSorted()).toEqual([
      "archived",
      "current",
      "trash",
    ]);
    expect(f.trashed).toEqual([]);
  });

  it("counts hard links once and leaves symlinks and redirected log roots alone", async () => {
    await using f = await fixture();
    const { dir } = await f.add();
    const linked = join(dir, "target/debug/deps/liba.rlib");
    await put(linked);
    await link(linked, join(dir, "second.zip"));
    await put(join(f.baseDir, "other", "libb.rlib"));
    await symlink(join(f.baseDir, "other"), join(dir, "target/release"), "junction");
    await symlink(join(f.baseDir, "other"), join(f.baseDir, "userdata"), "junction");
    const result = await f.scan(true);
    expect(result.partial).toBe(true);
    expect(result.workspaces[0]).toMatchObject({ bytes: 3, files: 1 });
    expect(result.logBytes).toBe(0);
    expect(result.candidates).toEqual([]);
  });

  it("only suggests numbered rotations when over the diagnostic budget", async () => {
    await using f = await fixture();
    const current = join(f.logs, "server.log");
    const rotated = join(f.logs, "provider", "thread.log.1");
    await put(current);
    await put(rotated);
    await put(join(f.logs, "notes.log.1"));
    expect((await f.scan()).candidates).toEqual([]);
    // A sparse fixture exercises the logical threshold with no large data write.
    await truncate(current, logBudgetBytes);
    const result = await f.scan();
    expect(result.logBytes).toBe(logBudgetBytes + 6);
    expect(result.candidates).toHaveLength(1);
    const candidate = result.candidates[0]!;
    expect(candidate).toMatchObject({ workspaceId: null, kind: "log", bytes: 3, files: 1 });
    expect((await result.apply(candidate.id, f.actions)).status).toBe("done");
    expect(f.trashed).toEqual([rotated]);
  });

  it("reports retirement as partial and never accepts a path as an action ID", async () => {
    await using f = await fixture();
    const { dir } = await f.add();
    await put(join(dir, "target/debug/deps/liba.rlib"));
    const result = await f.scan(false, () => false);
    expect(result.partial).toBe(true);
    expect(result.candidates).toEqual([]);
    expect((await result.apply(dir, f.actions)).status).toBe("stale");
    expect(f.trashed).toEqual([]);
  });
});

describe("explicitly approved storage moves", () => {
  it("consumes an approval request exactly once even on cancellation", async () => {
    await using f = await fixture();
    const { dir } = await f.add();
    const path = join(dir, ".lake/build/lib/lean/Demo.olean");
    await put(path);
    const result = await f.scan();
    const id = result.candidates[0]!.id;
    const answer = await result.apply(id, {
      ...f.actions,
      confirm: async (paths, bytes, kind) => {
        expect(paths).toEqual([path]);
        expect(bytes).toBe(3);
        expect(kind).toBe("artifact");
        expect(f.trashed).toEqual([]);
        expect((await result.apply(id, f.actions)).status).toBe("stale");
        return false;
      },
    });
    expect(answer.status).toBe("cancelled");
    expect(f.trashed).toEqual([]);
  });

  it("rejects a newly active chat and a swapped directory after approval", async () => {
    await using f = await fixture();
    const { dir, id } = await f.add();
    const target = join(dir, "target");
    await put(join(target, "release/deps/liba.rlib"));
    const inventory = await f.scan();
    const original = f.owners.get(id)!;
    const busy = await inventory.apply(inventory.candidates[0]!.id, {
      ...f.actions,
      confirm: async () => {
        f.owners.set(id, { ...original, status: "busy" });
        return true;
      },
    });
    expect(busy.status).toBe("busy");
    f.owners.set(id, original);
    const next = await f.scan();
    const stale = await next.apply(next.candidates[0]!.id, {
      ...f.actions,
      confirm: async () => {
        // Same leaf inode, but the path now runs through a junction.
        const other = join(dir, "replaced");
        await rename(target, other);
        await symlink(other, target, "junction");
        return true;
      },
    });
    expect(stale.status).toBe("stale");
    expect(f.trashed).toEqual([]);
  });

  it("moves bounded batches of exact files and reports a partial native failure without retrying", async () => {
    await using f = await fixture();
    const { dir } = await f.add();
    const output = join(dir, "target/debug/deps");
    for (let i = 1; i <= 9; i++) await put(join(output, i + ".rlib"), "x".repeat(i));
    const inventory = await f.scan();
    expect(inventory.candidates.map((c) => c.files)).toEqual([8, 1]);
    const answer = await inventory.apply(inventory.candidates[0]!.id, {
      ...f.actions,
      trash: async (path) => {
        if (f.trashed.length) throw new Error("synthetic native failure");
        await f.actions.trash(path);
      },
    });
    expect(answer).toEqual({ status: "partial", bytes: 9, count: 1 });
    expect(f.trashed).toEqual([join(output, "9.rlib")]);
  });

  it("hashes only on request, keeps an independent copy and refuses a changed survivor", async () => {
    await using f = await fixture();
    const current = await f.add();
    const archive = await f.add("archived");
    const survivor = join(current.dir, "original.zip");
    await put(survivor);
    await put(join(current.dir, "different.zip"), "def");
    await put(join(archive.dir, "copy.tar.gz"));
    await put(join(archive.dir, "another.zip"));
    expect((await f.scan()).candidates).toEqual([]);
    const inventory = await f.scan(true);
    // No safe no-follow reads on hosts without the native open flag.
    if (typeof constants.O_NOFOLLOW !== "number") {
      expect(inventory.partial).toBe(true);
      expect(inventory.candidates).toEqual([]);
      return;
    }
    expect(inventory.candidates).toHaveLength(2);
    for (const c of inventory.candidates)
      expect(c).toMatchObject({ kind: "duplicate", workspaceId: archive.id });
    const first = await inventory.apply(inventory.candidates[0]!.id, {
      ...f.actions,
      confirm: async (paths, _bytes, _kind, keep) => {
        expect(keep).toBe(survivor);
        expect(paths).not.toContain(survivor);
        return true;
      },
    });
    expect(first).toEqual({ status: "done", bytes: 3, count: 1 });
    const changed = await inventory.apply(inventory.candidates[1]!.id, {
      ...f.actions,
      confirm: async () => {
        await put(survivor, "new");
        return true;
      },
    });
    expect(changed.status).toBe("stale");
    expect(f.trashed).toHaveLength(1);
  });
});
