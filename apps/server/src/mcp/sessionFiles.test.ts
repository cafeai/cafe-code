// Native fixture owns actual private files, no-follow handles and host identity.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as fs from "node:fs/promises";
import * as os from "node:os";
// Native fixture retains exact host path and temporary-directory semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as path from "node:path";
import { describe, expect, it, vi, type TestContext } from "vitest";
import {
  isTempStorageFullError,
  makeSessionMcpFiles,
  SessionMcpFilesError,
  type SessionMcpFiles,
} from "./sessionFiles.ts";

// Native ESM namespace descriptors cannot be replaced by a scoped spy. Expose
// a mutable module facade while delegating every filesystem operation to the
// real implementation; only each test's exact failure/held-write boundary is
// temporarily observed below. No in-memory filesystem supplies our assertions.
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
}));

/** Retire before the first native acquisition and join admitted operations
 * before restoring filesystem mocks or removing their exact synthetic roots. */
async function withFiles(
  context: TestContext,
  body: (fixture: {
    readonly source: string;
    readonly roots: Set<string>;
    readonly ownRetire: (retire: () => void) => void;
    readonly ownRestore: (restore: () => void) => void;
    readonly run: <T>(operation: () => Promise<T>) => Promise<T>;
    readonly create: (stateDir?: string) => Promise<SessionMcpFiles>;
  }) => Promise<void>,
) {
  let retired = false;
  let acquisition: Promise<string> | undefined;
  let cleanup: Promise<void> | undefined;
  const roots = new Set<string>();
  const files = new Set<SessionMcpFiles>();
  const pending = new Set<Promise<unknown>>();
  const retirements: (() => void)[] = [];
  const restores: (() => void)[] = [];
  const retire = () => {
    if (!retired) {
      retired = true;
      // Gates for exact admitted native operations must retire before joining
      // those operations, including when the enclosing test times out.
      for (const release of retirements) release();
    }
    cleanup ??= (async () => {
      await acquisition?.catch(() => undefined);
      await Promise.allSettled([...pending]);
      await Promise.allSettled([...files].map((owned) => owned.remove()));
      for (const restore of restores.reverse()) restore();
      // These paths are returned by this fixture's own mkdtemp/publication,
      // never provider homes or an arbitrary path from a failing native error.
      for (const root of roots) await fs.rm(root, { recursive: true, force: true });
    })();
    return cleanup;
  };
  const onAbort = () => {
    void retire().catch(() => undefined);
  };
  context.signal.addEventListener("abort", onAbort, { once: true });
  context.onTestFinished(async () => {
    context.signal.removeEventListener("abort", onAbort);
    await retire();
  });
  const run = async <T>(operation: () => Promise<T>): Promise<T> => {
    if (retired) throw new Error("The private-file fixture has retired.");
    const work = operation();
    pending.add(work);
    try {
      const result = await work;
      if (retired) throw new Error("The private-file fixture has retired.");
      return result;
    } finally {
      pending.delete(work);
    }
  };
  try {
    if (context.signal.aborted) return;
    acquisition = fs.mkdtemp(path.join(os.tmpdir(), "cafe-session-files-fixture-")).then((root) => {
      roots.add(root);
      return root;
    });
    const root = await acquisition;
    if (retired) return;
    const source = path.join(root, "source.mjs");
    await run(() => fs.writeFile(source, "// Trusted inert bridge: λ🌸\n"));
    await body({
      source,
      roots,
      ownRetire: (release) => retirements.push(release),
      ownRestore: (restore) => restores.push(restore),
      run,
      create: (stateDir) =>
        run(async () => {
          const owned = await makeSessionMcpFiles({
            stateDir,
            bridgeSource: source,
            port: 12345,
            token: "a".repeat(64),
            audience: "cafe-code",
          });
          files.add(owned);
          roots.add(path.dirname(owned.bridgePath));
          return owned;
        }),
    });
  } finally {
    await retire();
  }
}

describe("private MCP session files", () => {
  it.skipIf(process.platform === "win32")(
    "keeps live files under their own private profile and refuses a redirected parent",
    async (context) => {
      await withFiles(context, async (f) => {
        const state = path.dirname(f.source);
        const base = path.join(state, "mcp-sessions");
        const first = await f.create(state);
        const other = await f.create(state);
        const parent = path.dirname(path.dirname(first.connectionPath));
        expect(parent).toBe(await f.run(() => fs.realpath(base)));
        expect((await f.run(() => fs.lstat(parent))).mode & 0o077).toBe(0);
        await f.run(first.remove);
        // Each session retains its own live file, including during a rotation.
        await f.run(() => other.replaceToken("b".repeat(64)));
        await f.run(other.remove);
        await f.run(() => fs.rmdir(base));
        await f.run(() => fs.symlink(state, base));
        await expect(f.create(state)).rejects.toBeInstanceOf(SessionMcpFilesError);
        await f.run(() => fs.unlink(base));
      });
    },
  );

  it.for(["file", "directory"])(
    "retires after external removal of the %s without recreating credentials",
    async (mode, context) => {
      await withFiles(context, async (f) => {
        const owned = await f.create();
        const root = path.dirname(owned.connectionPath);
        await f.run(() => fs.unlink(owned.connectionPath));
        if (mode === "directory") {
          await f.run(() => fs.unlink(owned.bridgePath));
          await f.run(() => fs.rmdir(root));
        }
        await expect(f.run(() => owned.replaceToken("c".repeat(64)))).rejects.toThrow();
        await f.run(() => Promise.all([owned.remove(), owned.remove()]));
        await expect(f.run(() => fs.lstat(root))).rejects.toMatchObject({ code: "ENOENT" });
      });
    },
  );

  it("applies concurrent token renewals in order before removing the exact namespace", async (context) => {
    await withFiles(context, async (f) => {
      const owned = await f.create();
      await f.run(() =>
        Promise.all([owned.replaceToken("d".repeat(65)), owned.replaceToken("e".repeat(66))]),
      );
      expect(JSON.parse(await f.run(() => fs.readFile(owned.connectionPath, "utf8"))).token).toBe(
        "e".repeat(66),
      );
      await f.run(() => Promise.all([owned.remove(), owned.remove()]));
      await f.run(() => owned.remove());
      await expect(f.run(() => fs.lstat(path.dirname(owned.bridgePath)))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  });

  it("preserves a replacement file and can clean up after the exact file returns", async (context) => {
    await withFiles(context, async (f) => {
      const owned = await f.create();
      const saved = path.join(path.dirname(f.source), "saved-connection.json");
      await f.run(() => fs.rename(owned.connectionPath, saved));
      await f.run(() => fs.writeFile(owned.connectionPath, "foreign replacement"));
      await expect(f.run(() => owned.remove())).rejects.toThrow(
        "The private MCP session files are unavailable.",
      );
      expect(await f.run(() => fs.readFile(owned.connectionPath, "utf8"))).toBe(
        "foreign replacement",
      );
      await f.run(() => fs.unlink(owned.connectionPath));
      await f.run(() => fs.rename(saved, owned.connectionPath));
      await f.run(() => owned.remove());
    });
  });

  it("refuses a known oversized trusted source before reading or allocating private files", async (context) => {
    await withFiles(context, async (f) => {
      await f.run(() => fs.truncate(f.source, 4 * 1024 * 1024 + 1));
      const read = vi.spyOn(fs, "readFile");
      f.ownRestore(() => read.mockRestore());
      const allocate = vi.spyOn(fs, "mkdtemp");
      f.ownRestore(() => allocate.mockRestore());
      await expect(f.create()).rejects.toThrow("The private MCP session files are unavailable.");
      expect(read).not.toHaveBeenCalled();
      expect(allocate).not.toHaveBeenCalled();
    });
  });

  it("drains admitted native token writes before removal and refuses later renewals", async (context) => {
    await withFiles(context, async (f) => {
      const owned = await f.create();
      let releaseWrite!: () => void;
      const heldWrite = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      f.ownRetire(releaseWrite);
      let enteredWrite!: () => void;
      const writeEntered = new Promise<void>((resolve) => {
        enteredWrite = resolve;
      });
      const open = fs.open;
      let writes = 0;
      const heldNativeWrite = vi
        .spyOn(fs, "open")
        .mockImplementation(async (filePath, flags, mode) => {
          const handle = await open(filePath, flags, mode);
          if (
            typeof filePath === "string" &&
            path.dirname(filePath) === path.dirname(owned.connectionPath) &&
            path.basename(filePath).startsWith(".cafe-mcp-")
          ) {
            const writeFile = handle.writeFile.bind(handle);
            const hold = vi.spyOn(handle, "writeFile").mockImplementation(async (data, options) => {
              writes++;
              if (writes === 1) {
                // This is a real opened private replacement file. Hold only its
                // original native write, then execute it once after release.
                enteredWrite();
                await heldWrite;
              }
              await writeFile(data, options);
            });
            f.ownRestore(() => hold.mockRestore());
          }
          return handle;
        });
      f.ownRestore(() => heldNativeWrite.mockRestore());
      const first = f.run(() => owned.replaceToken("b".repeat(64)));
      void first.catch(() => undefined);
      await f.run(() => writeEntered);
      const second = f.run(() => owned.replaceToken("c".repeat(64)));
      void second.catch(() => undefined);
      const removal = f.run(() => owned.remove());
      void removal.catch(() => undefined);
      await expect(f.run(() => owned.replaceToken("d".repeat(64)))).rejects.toThrow(
        "The private MCP session files are unavailable.",
      );
      expect(writes).toBe(1);
      releaseWrite();
      await f.run(() => Promise.all([first, second, removal]));
      expect(writes).toBe(2);
      await expect(f.run(() => fs.lstat(path.dirname(owned.bridgePath)))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(f.run(() => owned.replaceToken("e".repeat(64)))).rejects.toThrow(
        "The private MCP session files are unavailable.",
      );
    });
  });

  it.for([false, true])(
    "preserves partially published files only when exact cleanup is refused: %s",
    async (uncertain, context) => {
      await withFiles(context, async (f) => {
        const open = fs.open;
        const unlink = fs.unlink;
        let partialRoot: string | undefined;
        const openFailure = vi.spyOn(fs, "open").mockImplementation((filePath, flags, mode) => {
          if (typeof filePath === "string" && path.basename(filePath) === "connection.json") {
            partialRoot = path.dirname(filePath);
            f.roots.add(partialRoot);
            return Promise.reject(new Error("Synthetic connection publication failure."));
          }
          return open(filePath, flags, mode);
        });
        f.ownRestore(() => openFailure.mockRestore());
        const cleanupFailure = vi.spyOn(fs, "unlink").mockImplementation((filePath) => {
          if (
            uncertain &&
            typeof filePath === "string" &&
            path.basename(filePath) === "bridge.mjs"
          ) {
            return Promise.reject(new Error("Synthetic exact-owner cleanup failure."));
          }
          return unlink(filePath);
        });
        f.ownRestore(() => cleanupFailure.mockRestore());
        await expect(f.create()).rejects.toThrow("The private MCP session files are unavailable.");
        expect(partialRoot).toBeDefined();
        if (uncertain) {
          expect(
            await f.run(() => fs.readFile(path.join(partialRoot!, "bridge.mjs"), "utf8")),
          ).toBe("// Trusted inert bridge: λ🌸\n");
        } else {
          await expect(f.run(() => fs.lstat(partialRoot!))).rejects.toMatchObject({
            code: "ENOENT",
          });
        }
      });
    },
  );

  it("classifies ENOSPC, EDQUOT, and Linux errno -122 as temp-storage-full without leaking paths", async (context) => {
    expect(isTempStorageFullError(Object.assign(new Error("no space"), { code: "ENOSPC" }))).toBe(
      true,
    );
    expect(isTempStorageFullError(Object.assign(new Error("quota"), { code: "EDQUOT" }))).toBe(
      true,
    );
    expect(
      isTempStorageFullError(
        Object.assign(new Error("Unknown system error -122"), {
          code: "Unknown system error -122",
          errno: -122,
        }),
      ),
    ).toBe(true);
    expect(
      isTempStorageFullError(
        new Error("wrapped", { cause: Object.assign(new Error("mac quota"), { errno: -69 }) }),
      ),
    ).toBe(true);
    expect(isTempStorageFullError(Object.assign(new Error("denied"), { code: "EACCES" }))).toBe(
      false,
    );

    await withFiles(context, async (f) => {
      const open = fs.open;
      const quotaError = Object.assign(new Error("Unknown system error -122, write /private/tmp"), {
        code: "Unknown system error -122",
        errno: -122,
      });
      const openFailure = vi.spyOn(fs, "open").mockImplementation((filePath, flags, mode) => {
        if (typeof filePath === "string" && path.basename(filePath) === "connection.json") {
          f.roots.add(path.dirname(filePath));
          return Promise.reject(quotaError);
        }
        return open(filePath, flags, mode);
      });
      f.ownRestore(() => openFailure.mockRestore());

      const caught = await f.create().catch((error: unknown) => error);
      expect(caught).toBeInstanceOf(SessionMcpFilesError);
      expect((caught as SessionMcpFilesError).reason).toBe("temp-storage-full");
      expect((caught as SessionMcpFilesError).message).not.toContain("/private/");
    });
  });
});
