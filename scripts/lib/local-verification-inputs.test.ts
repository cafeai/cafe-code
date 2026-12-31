// Fixtures own inert temporary files and a bounded metadata-only macOS xcrun peer.
// They qualify input policy, not an ambient SDK; no compiler/browser/provider
// is launched, and the production developer-tool lookup remains unchanged.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
// Host-native temporary paths are the tested input boundary.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { delimiter, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi, type TestContext } from "vitest";
import {
  createLocalVerificationFingerprint,
  localVerificationNullDeviceIdentity,
} from "./local-verification-inputs.ts";
import {
  createLocalVerificationCache,
  type LocalVerificationCacheDiagnostic,
} from "./local-verification-cache.ts";
import {
  localVerificationGitConfiguration,
  localVerificationGitEnvironment,
  prepareLocalVerificationTaskEnvironment,
} from "./local-verification-environment.ts";
import type {
  LocalVerificationInputRefusal,
  LocalVerificationInputDiagnostic,
} from "./local-verification-inputs.ts";
import type {
  LocalVerificationFingerprint,
  LocalVerificationReceiptStore,
  LocalVerificationTask,
} from "./local-verification-cache-contract.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const fixtureGitMetadata = vi.hoisted(() => ({
  owner: undefined as
    | {
        readonly signal: AbortSignal;
        retired: boolean;
        developer: string;
        corepack: string;
        git: string;
        selection: string;
      }
    | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const native = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...native,
    async lstat(
      path: Parameters<typeof native.lstat>[0],
      options: Parameters<typeof native.lstat>[1],
    ) {
      const owner = fixtureGitMetadata.owner;
      if (
        process.platform === "darwin" &&
        path === "/var/db/xcode_select_link" &&
        owner &&
        !owner.retired &&
        !owner.signal.aborted &&
        owner.selection !== ""
      ) {
        const stat = await native.lstat(owner.selection, options);
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: 0n });
      }
      return native.lstat(path, options);
    },
    readlink(
      path: Parameters<typeof native.readlink>[0],
      options: Parameters<typeof native.readlink>[1],
    ) {
      const owner = fixtureGitMetadata.owner;
      return native.readlink(
        process.platform === "darwin" &&
          path === "/var/db/xcode_select_link" &&
          owner &&
          !owner.retired &&
          !owner.signal.aborted &&
          owner.selection !== ""
          ? owner.selection
          : path,
        options,
      );
    },
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const native = await importOriginal<typeof import("node:child_process")>();
  const { promisify, types } = await import("node:util");
  const execute = promisify(native.execFile);
  const ownValue = (value: unknown, key: string): unknown =>
    value !== null && typeof value === "object" && !types.isProxy(value)
      ? Object.getOwnPropertyDescriptor(value, key)?.value
      : undefined;
  const observedExecute = function (this: unknown, ...args: unknown[]) {
    const exactLookup =
      args.length === 3 &&
      args[0] === "/usr/bin/xcrun" &&
      Array.isArray(args[1]) &&
      args[1].length === 2 &&
      args[1][0] === "--find" &&
      args[1][1] === "git";
    const options = args[2];
    const environment = ownValue(options, "env");
    const candidate = fixtureGitMetadata.owner;
    const routedOwner =
      process.platform === "darwin" &&
      exactLookup &&
      candidate &&
      !candidate.retired &&
      !candidate.signal.aborted &&
      candidate.git !== "" &&
      ownValue(options, "signal") === candidate.signal &&
      ownValue(options, "encoding") === "utf8" &&
      ownValue(options, "shell") === false &&
      ownValue(options, "timeout") === 5_000 &&
      ownValue(options, "killSignal") === "SIGKILL" &&
      ownValue(options, "maxBuffer") === 4_096 &&
      ownValue(environment, "DEVELOPER_DIR") === candidate.developer &&
      ownValue(environment, "COREPACK_ROOT") === candidate.corepack
        ? candidate
        : undefined;
    const nativeArgs = routedOwner ? ["/usr/bin/printf", ["%s\n", routedOwner.git], options] : args;
    return Reflect.apply(execute, this, nativeArgs);
  };
  return {
    ...native,
    execFile: Object.assign(
      function (this: unknown, ...args: Parameters<typeof native.execFile>) {
        return Reflect.apply(native.execFile, this, args) as ReturnType<typeof native.execFile>;
      },
      { [promisify.custom]: observedExecute },
    ),
  };
});

async function fixture(context: TestContext) {
  if (fixtureGitMetadata.owner) throw new Error("Synthetic metadata fixture is still held");
  const metadataOwner: NonNullable<(typeof fixtureGitMetadata)["owner"]> = {
    signal: context.signal,
    retired: false,
    developer: "",
    corepack: "",
    git: "",
    selection: "",
  };
  fixtureGitMetadata.owner = metadataOwner;
  let retired = false;
  let ownedRoot: string | undefined;
  let acquisition: Promise<string> | undefined;
  const pending = new Set<Promise<unknown>>();
  const retire = () => {
    retired = true;
    metadataOwner.retired = true;
  };
  const assertActive = () => {
    if (retired || context.signal.aborted) throw new Error("Synthetic input fixture retired");
  };
  const own = <T>(start: () => Promise<T>): Promise<T> => {
    assertActive();
    const promise = start();
    pending.add(promise);
    void promise.then(
      () => {
        pending.delete(promise);
      },
      () => {
        pending.delete(promise);
      },
    );
    return promise;
  };
  context.signal.addEventListener("abort", retire, { once: true });
  context.onTestFinished(async () => {
    retire();
    try {
      if (acquisition) await Promise.allSettled([acquisition]);
      await Promise.allSettled([...pending]);
      try {
        if (fixtureGitMetadata.owner === metadataOwner) fixtureGitMetadata.owner = undefined;
      } finally {
        if (ownedRoot) await rm(ownedRoot, { recursive: true, force: true });
      }
    } finally {
      context.signal.removeEventListener("abort", retire);
    }
  });
  assertActive();
  acquisition = mkdtemp(join(tmpdir(), "cafe-inputs-")).then(async (created) => {
    ownedRoot = created;
    const canonical = await realpath(created);
    ownedRoot = canonical;
    return canonical;
  });
  const root = await acquisition;
  assertActive();
  const put = (name: string, value: string) =>
    own(async () => {
      const path = join(root, name);
      await mkdir(dirname(path), { recursive: true });
      assertActive();
      await writeFile(path, value, { mode: 0o600 });
      assertActive();
      return path;
    });
  const ownPreparation = <T>(operation: () => Promise<T>): Promise<T> =>
    own(async () => {
      const result = await operation();
      assertActive();
      return result;
    });
  await put(
    "package.json",
    encode({ packageManager: "yarn@4.17.1", workspaces: ["apps/*", "packages/*", "scripts"] }),
  );
  for (const [location, name] of [
    ["apps/server", "@cafeai/cafe-code"],
    ["apps/web", "@cafecode/web"],
    ["packages/shared", "@cafecode/shared"],
    ["scripts", "@cafecode/scripts"],
  ]) {
    await put(`${location}/package.json`, encode({ name }));
    await put(
      `${location}/tsconfig.json`,
      encode({
        extends: "../../tsconfig.base.json",
        compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" },
      }),
    );
  }
  await put("scripts/tsconfig.json", encode({ extends: "../tsconfig.base.json" }));
  await put("tsconfig.base.json", encode({ compilerOptions: { strict: true } }));
  await put("yarn.lock", "inert lock\n");
  await put("apps/server/src/value.ts", "export const value = 1;\n");
  await put("apps/server/src/entry.test.ts", 'import "./value.ts";\n');
  await put("apps/web/src/unused.browser.tsx", "export const unrelatedBrowserCase = 1;\n");
  await put("apps/web/src/index.css", "body { color: red; }\n");
  await put("apps/web/browser-test-policy.json", "{}\n");
  await put("packages/shared/src/value.ts", "export const sharedValue = 1;\n");
  await put("node_modules/inert/package.json", encode({ name: "inert", version: "1.0.0" }));
  await put("node_modules/inert/index.js", "export const dependency = 1;\n");
  await put(
    "node_modules/@typescript/native-preview/lib/tsgo",
    "// inert compiler bytes, never executed\n",
  );
  const yarn = await put("tools/yarn.cjs", "// inert selected Yarn, never executed\n");
  const corepack = join(root, "tools/corepack");
  await put("tools/corepack/package.json", encode({ name: "corepack", version: "inert" }));
  await put("tools/corepack/dist/yarn.js", "// inert Corepack, never executed\n");
  const developer = join(root, "tools/developer");
  const git =
    process.platform === "darwin"
      ? await put("tools/developer/git", "#!/bin/sh\nexit 0\n")
      : undefined;
  if (git !== undefined) {
    await ownPreparation(() => chmod(git, 0o700));
    metadataOwner.developer = developer;
    metadataOwner.corepack = corepack;
    metadataOwner.git = git;
    const selection = join(root, "tools/xcode-select-link");
    await ownPreparation(() => symlink(developer, selection));
    metadataOwner.selection = selection;
  }
  await put("scripts/fixtures/local-verification-git.config", localVerificationGitConfiguration);
  await put("scripts/fixtures/local-verification-git-template/.gitkeep", "");
  const store = {
    authenticateEnvironment: vi.fn((environment: Readonly<Record<string, string | undefined>>) =>
      createHash("sha256")
        .update(encode(Object.entries(environment).sort()))
        .digest("hex"),
    ),
    read: vi.fn(async () => false),
    publish: vi.fn(async () => true),
  } satisfies LocalVerificationReceiptStore;
  const environment = {
    PATH: [
      ...(git !== undefined ? [dirname(git)] : []),
      dirname(process.execPath),
      process.platform === "win32" ? (process.env.SystemRoot ?? "C:\\Windows") : "/usr/bin",
      process.platform === "win32"
        ? join(process.env.SystemRoot ?? "C:\\Windows", "System32")
        : "/bin",
      ...(process.env.PATH ?? "").split(delimiter),
    ].join(delimiter),
    COREPACK_ROOT: corepack,
    npm_execpath: yarn,
    NODE_OPTIONS: "--max-old-space-size=4096",
    ...(process.platform === "darwin" ? { DEVELOPER_DIR: developer } : {}),
    ...localVerificationGitEnvironment(root),
  };
  const task: LocalVerificationTask = {
    id: "server-node",
    cwd: root,
    args: ["test", "--filter=@cafeai/cafe-code", "--concurrency=1"],
    environment,
    scope: { kind: "node", workspace: "apps/server" },
  };
  const refusals: {
    reason: LocalVerificationInputRefusal;
    detail?: LocalVerificationInputDiagnostic;
  }[] = [];
  const createFingerprint = (
    receiptStore: LocalVerificationReceiptStore,
  ): LocalVerificationFingerprint => {
    const observe = createLocalVerificationFingerprint(root, receiptStore, (reason, detail) => {
      refusals.push({ reason, ...(detail ? { detail } : {}) });
    });
    return (task, signal) =>
      own(async () => {
        const result = await observe(task, signal);
        assertActive();
        return result;
      });
  };
  const fingerprint = createFingerprint(store);
  const createFileLink = (target: string, path: string) =>
    own(async () => {
      await symlink(target, path);
      assertActive();
    });
  return {
    root,
    put,
    store,
    task,
    fingerprint,
    createFingerprint,
    createFileLink,
    ownPreparation,
    refusals,
    snapshot: () => fingerprint(task, context.signal),
  };
}

// These checks exercise independent dependency sets. Keep each fixture's
// full inventory walks bounded even on a host with slow filesystem probes.
// An inconclusive fingerprint cannot prove that a key changed.
async function snapshotKey(f: Awaited<ReturnType<typeof fixture>>) {
  const snapshot = await f.snapshot();
  if (!snapshot) throw new Error("Expected a complete test input inventory.");
  return snapshot.key;
}

describe("local verification input evidence", () => {
  it("refuses unsupported runtime hooks and conflicting server Git profiles before inventory", async (context) => {
    const f = await fixture(context);
    for (const [name, value] of [
      ["NODE_PATH", "/synthetic/unread-module-hook"],
      ["NODE_OPTIONS", "--import=/synthetic/unread-module-hook.mjs"],
      ["BASH_ENV", "/synthetic/unread-shell-hook"],
      ["ENV", "/synthetic/unread-shell-hook"],
      ["GIT_CONFIG_GLOBAL", "/synthetic/unread-git-config"],
      ["GIT_TEMPLATE_DIR", "/synthetic/unread-template"],
      ["GIT_CONFIG_COUNT", "1"],
    ] as const) {
      const environment = { ...f.task.environment, [name]: value };
      const unsupported = { ...f.task, cwd: join(f.root, "not-created"), environment };
      expect(await f.fingerprint(unsupported, context.signal)).toBeUndefined();
      expect(f.refusals.at(-1)?.reason).toBe("environment");
    }
    const missing = { ...f.task.environment, GIT_CONFIG_GLOBAL: undefined };
    expect(
      await f.fingerprint({ ...f.task, environment: missing }, context.signal),
    ).toBeUndefined();
    expect(f.refusals.at(-1)?.reason).toBe("environment");
    expect(f.store.authenticateEnvironment).not.toHaveBeenCalled();
  });

  it("refuses external includes and nonempty controlled templates rather than admitting their unknown data", async (context) => {
    const f = await fixture(context);
    await f.put(
      "scripts/fixtures/local-verification-git.config",
      `${localVerificationGitConfiguration}[include]\npath=/synthetic/unread-config\n`,
    );
    expect(await f.snapshot()).toBeUndefined();
    expect(f.refusals.at(-1)?.reason).toBe("environment");
    await f.put(
      "scripts/fixtures/local-verification-git.config",
      localVerificationGitConfiguration,
    );
    await f.put(
      "scripts/fixtures/local-verification-git-template/hooks/commit-msg",
      "inert unexpected template bytes\n",
    );
    expect(await f.snapshot()).toBeUndefined();
    expect(f.refusals.at(-1)?.reason).toBe("environment");
    expect(f.store.authenticateEnvironment).not.toHaveBeenCalled();
  });

  it("binds every null-device identity scalar while ignoring only its payload-free timestamps", () => {
    const device = {
      dev: 1n,
      ino: 2n,
      mode: 0o20666n,
      nlink: 1n,
      uid: 0n,
      gid: 0n,
      rdev: 3n,
      mtimeNs: 4n,
      ctimeNs: 5n,
    };
    const identity = localVerificationNullDeviceIdentity(device);
    for (const variation of [
      { ...device, mtimeNs: device.mtimeNs + 1n },
      { ...device, ctimeNs: device.ctimeNs + 1n },
      { ...device, mtimeNs: device.mtimeNs + 1n, ctimeNs: device.ctimeNs + 1n },
    ]) {
      expect(localVerificationNullDeviceIdentity(variation)).toBe(identity);
    }
    for (const field of ["dev", "ino", "mode", "nlink", "uid", "gid", "rdev"] as const) {
      expect(
        localVerificationNullDeviceIdentity({ ...device, [field]: device[field] + 1n }),
      ).not.toBe(identity);
    }
  });

  it("ignores declared generated outputs and caches while still binding genuine same-name source files", async (context) => {
    const f = await fixture(context);
    await f.ownPreparation(() =>
      mkdir(join(f.root, "apps/server/node_modules"), { recursive: true }),
    );
    const receipts = new Set<string>();
    const store: LocalVerificationReceiptStore = {
      authenticateEnvironment: f.store.authenticateEnvironment,
      read: vi.fn(async (key: string) => receipts.has(key)),
      publish: vi.fn(async (key: string, signal: AbortSignal) => {
        if (signal.aborted) return false;
        receipts.add(key);
        return true;
      }),
    };
    const cache = createLocalVerificationCache({
      store,
      fingerprint: f.createFingerprint(store),
    });
    const observations: LocalVerificationCacheDiagnostic[] = [];
    const execute = vi.fn(async () => {
      await Promise.all([
        f.put("build/fixture/output.js", "first generated build bytes\n"),
        f.put("apps/web/.tanstack/tmp/01234567-fixture", "inert router temporary output\n"),
        f.put("apps/server/tsconfig.tsbuildinfo", "inert generated metadata\n"),
        f.put("node_modules/.vitest-cache/_metadata.json", encode({ lockfileHash: "first" })),
        f.put("node_modules/.vite-temp/generated", "inert generated output\n"),
      ]);
    });
    expect(
      (
        await cache.run(f.task, context.signal, execute, (diagnostic) =>
          observations.push(diagnostic),
        )
      ).status,
    ).toBe("fresh");
    expect(observations.at(-1)).toMatchObject({
      phase: "post-publication",
      outcome: "admitted",
      key: "same",
      fence: "same",
    });
    await f.put("node_modules/.vitest-cache/_metadata.json", encode({ lockfileHash: "rewritten" }));
    await f.put("build/fixture/nested/later.js", "later generated build bytes\n");
    expect(
      (
        await cache.run(f.task, context.signal, execute, (diagnostic) =>
          observations.push(diagnostic),
        )
      ).status,
    ).toBe("reused");
    expect(execute).toHaveBeenCalledOnce();
    expect(store.publish).toHaveBeenCalledOnce();

    const baseline = await f.snapshot();
    await f.put("apps/server/src/.vitest-cache/runtime.ts", "export const actualInput = 1;\n");
    expect((await f.snapshot())?.key).not.toBe(baseline?.key);
  }, 15_000);

  it("refuses type programs and workspace directory links that reach omitted output namespaces", async (context) => {
    const f = await fixture(context);
    const serverRoot = join(f.root, "apps/server");
    const task: LocalVerificationTask = {
      ...f.task,
      id: "workspace-output-types",
      cwd: serverRoot,
      scope: {
        kind: "typecheck",
        workspace: "apps/server",
        compiler: join(f.root, "node_modules/@typescript/native-preview/lib/tsgo"),
      },
    };
    await f.put("apps/server/dist/generated.ts", "export const actualCompilerInput = 1;\n");
    await f.put("apps/server/dist/index.d.ts", "declare const actualAmbientInput: 1;\n");
    await f.put(
      "apps/server/tsconfig.json",
      encode({ extends: "../../tsconfig.base.json", include: ["src"] }),
    );
    expect(await f.fingerprint(task, context.signal), encode(f.refusals)).toBeDefined();

    await f.put(
      "apps/server/tsconfig.json",
      encode({ extends: "../../tsconfig.base.json", include: ["."] }),
    );
    expect(await f.fingerprint(task, context.signal)).toBeUndefined();

    await f.put(
      "apps/server/tsconfig.json",
      encode({
        extends: "../../tsconfig.base.json",
        include: ["src"],
        compilerOptions: { typeRoots: ["."] },
      }),
    );
    expect(await f.fingerprint(task, context.signal)).toBeUndefined();

    if (process.platform !== "win32") {
      await f.put("packages/shared/dist/generated.bin", "reachable omitted output bytes\n");
      await f.createFileLink(
        join(f.root, "packages/shared"),
        join(f.root, "apps/server/linked-shared-workspace"),
      );
      expect(await f.snapshot()).toBeUndefined();
    }
  });

  it("reuses identical bytes but separates native edits from reusable content", async (context) => {
    const f = await fixture(context);
    const first = await f.snapshot();
    expect(first, encode(f.refusals)).toBeDefined();
    expect(await f.snapshot()).toEqual(first);
    const path = join(f.root, "apps/server/src/value.ts");
    const same = await f.ownPreparation(() => readFile(path));
    await f.ownPreparation(() => writeFile(path, same));
    const second = await f.snapshot();
    expect(second?.key).toBe(first?.key);
    expect(second?.fence).not.toBe(first?.fence);
    expect(f.store.read).not.toHaveBeenCalled();
    expect(f.store.publish).not.toHaveBeenCalled();
  });

  it("keys added and removed server files without invalidating for unrelated browser bodies", async (context) => {
    const f = await fixture(context);
    const first = await snapshotKey(f);
    await f.put("apps/web/src/unused.browser.tsx", "export const unrelatedBrowserCase = 2;\n");
    expect(await snapshotKey(f)).toBe(first);

    await f.put("apps/server/src/new-untracked.ts", "export const newInput = 1;\n");
    expect(await snapshotKey(f)).not.toBe(first);
    await f.ownPreparation(() => rm(join(f.root, "apps/server/src/new-untracked.ts")));
    expect(await snapshotKey(f)).toBe(first);
  });

  it("keys installed dependencies and cross-root stylesheet inputs independently", async (context) => {
    const f = await fixture(context);
    const first = await snapshotKey(f);
    await f.put("node_modules/inert/index.js", "export const dependency = 2;\n");
    const dependency = await snapshotKey(f);
    expect(dependency).not.toBe(first);
    await f.put("apps/web/src/index.css", "body { color: blue; }\n");
    expect(await snapshotKey(f)).not.toBe(dependency);
  });

  it("keys exact command and environment inputs while keeping stripped caller markers invariant", async (context) => {
    const f = await fixture(context);
    const prepare = (task: LocalVerificationTask): LocalVerificationTask => ({
      ...task,
      environment: prepareLocalVerificationTaskEnvironment(task, true, "linux"),
    });
    const firstTask: LocalVerificationTask = {
      ...f.task,
      environment: {
        ...f.task.environment,
        CODEX_TOOL_CALL_ID: "synthetic-first-caller",
        SYNTHETIC_INPUT: "unchanged-input",
      },
    };
    const first = await f.fingerprint(prepare(firstTask), context.signal);
    expect(first, encode(f.refusals)).toBeDefined();
    const second = await f.fingerprint(
      prepare({
        ...firstTask,
        environment: { ...firstTask.environment, CODEX_TOOL_CALL_ID: "synthetic-second-caller" },
      }),
      context.signal,
    );
    expect(second?.key).toBe(first?.key);
    expect(
      (
        await f.fingerprint(
          prepare({ ...firstTask, args: [...firstTask.args, "different"] }),
          context.signal,
        )
      )?.key,
    ).not.toBe(first?.key);
    expect(
      (
        await f.fingerprint(
          prepare({
            ...firstTask,
            environment: { ...firstTask.environment, SYNTHETIC_INPUT: "changed-input" },
          }),
          context.signal,
        )
      )?.key,
    ).not.toBe(first?.key);
    expect(firstTask.environment.CODEX_TOOL_CALL_ID).toBe("synthetic-first-caller");
  });

  // Exercise both consumers against the same dependency graph, each in a
  // fresh fixture. Five full inventories under one deadline exceeded the
  // Windows test budget. Keep the default deadline and all ownership checks.
  async function crossWorkspaceFixture(context: TestContext) {
    const f = await fixture(context);
    await f.put("apps/web/src/dependency.ts", "export const dependency = 1;\n");
    await f.put("apps/web/src/imported.ts", 'export { dependency } from "./dependency.ts";\n');
    await f.put(
      "apps/server/src/value.ts",
      'export { dependency } from "../../web/src/imported.ts";\n',
    );
    return f;
  }

  it("tracks changes to transitive cross-workspace Node imports", async (context) => {
    const f = await crossWorkspaceFixture(context);
    const nodeBefore = await snapshotKey(f);
    await f.put("apps/web/src/dependency.ts", "export const dependency = 2;\n");
    expect(await snapshotKey(f)).not.toBe(nodeBefore);
  });

  it("resolves transitive type includes and binds the exact compiler bytes", async (context) => {
    const f = await crossWorkspaceFixture(context);
    await f.put("apps/web/src/dependency.ts", "export const dependency = 2;\n");
    await f.put(
      "apps/server/tsconfig.json",
      encode({ extends: "../../tsconfig.base.json", include: ["src", "../web/src/imported.ts"] }),
    );
    const task: LocalVerificationTask = {
      ...f.task,
      id: "server-types",
      cwd: join(f.root, "apps/server"),
      scope: {
        kind: "typecheck",
        workspace: "apps/server",
        compiler: join(f.root, "node_modules/@typescript/native-preview/lib/tsgo"),
      },
    };
    const first = await f.fingerprint(task, context.signal);
    expect(first, encode(f.refusals)).toBeDefined();
    await f.put("node_modules/@typescript/native-preview/lib/tsgo", "// changed exact compiler\n");
    const changed = await f.fingerprint(task, context.signal);
    expect(changed, encode(f.refusals)).toBeDefined();
    expect(changed?.key).not.toBe(first?.key);
    expect(
      await f.fingerprint(
        {
          ...task,
          scope: {
            kind: "typecheck",
            workspace: "apps/server",
            compiler: join(f.root, "tools/yarn.cjs"),
          },
        },
        context.signal,
      ),
    ).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "normalizes exact qualified Yarn xfs-* shims and refuses changed or aliased forwarders",
    async (context) => {
      const f = await fixture(context);
      const one = join(f.root, "tools/xfs-11111111");
      const two = join(f.root, "tools/xfs-22222222");
      const node = `#!/bin/sh\nexec "${process.execPath}"  "$@"\n`;
      const yarn = `#!/bin/sh\nexec "${process.execPath}" '${join(f.root, "tools/corepack/dist/yarn.js")}' "$@"\n`;
      for (const [name, dir] of [
        ["xfs-11111111", one],
        ["xfs-22222222", two],
      ] as const) {
        await f.ownPreparation(() => mkdir(dir, { mode: 0o700 }));
        await f.put(`tools/${name}/node`, node);
        await f.put(`tools/${name}/yarn`, yarn);
        await f.ownPreparation(() => chmod(join(dir, "node"), 0o700));
        await f.ownPreparation(() => chmod(join(dir, "yarn"), 0o700));
      }
      const run = (overrides: Readonly<Record<string, string | undefined>> = {}) =>
        f.fingerprint(
          {
            ...f.task,
            environment: {
              ...f.task.environment,
              BERRY_BIN_FOLDER: one,
              PATH: [one, two, f.task.environment.PATH].join(delimiter),
              npm_execpath: join(one, "yarn"),
              npm_node_execpath: join(one, "node"),
              ...overrides,
            },
          },
          context.signal,
        );
      const first = await run();
      expect(first, encode(f.refusals)).toBeDefined();
      expect((await run({ npm_execpath: join(two, "yarn") }))?.key).toBe(first?.key);
      expect((await run({ npm_node_execpath: join(two, "node") }))?.key).toBe(first?.key);
      expect((await run({ npm_lifecycle_event: "changed-event" }))?.key).not.toBe(first?.key);

      const alias = join(f.root, "tools/external-yarn");
      await f.createFileLink(join(one, "yarn"), alias);
      const aliasedBase = await run();
      expect((await run({ npm_execpath: alias }))?.key).not.toBe(aliasedBase?.key);
      expect(await run({ npm_execpath: join(one, "missing-yarn") })).toBeUndefined();

      await f.put("tools/xfs-11111111/node", '#!/bin/sh\nexec "$(dirname "$0")/node" "$@"\n');
      expect(await run()).toBeUndefined();
    },
  );

  it("refuses aliases, unknown workspaces, loader hooks and retired observations without opening private environment files", async (context) => {
    const f = await fixture(context);
    expect(
      await f.fingerprint(
        { ...f.task, scope: { kind: "node", workspace: "unreviewed" } },
        context.signal,
      ),
    ).toBeUndefined();
    expect(
      await f.fingerprint(
        {
          ...f.task,
          environment: { ...f.task.environment, NODE_OPTIONS: "--import=unreviewed.mjs" },
        },
        context.signal,
      ),
    ).toBeUndefined();
    const abort = new AbortController();
    abort.abort();
    expect(await f.fingerprint(f.task, abort.signal)).toBeUndefined();
    await f.put(".env", "synthetic secret never authenticated\n");
    f.store.authenticateEnvironment.mockClear();
    expect(await f.snapshot()).toBeUndefined();
    expect(f.store.authenticateEnvironment).not.toHaveBeenCalled();
    await f.ownPreparation(() => rm(join(f.root, ".env")));
    await f.ownPreparation(() =>
      symlink(
        tmpdir(),
        join(f.root, "apps/server/outside"),
        process.platform === "win32" ? "junction" : "dir",
      ),
    );
    expect(await f.snapshot()).toBeUndefined();
  });

  it("binds scripts' repository-wide read contract rather than only their imports", async (context) => {
    const f = await fixture(context);
    const task: LocalVerificationTask = {
      ...f.task,
      scope: { kind: "node", workspace: "scripts" },
    };
    const first = await f.fingerprint(task, context.signal);
    expect(first).toBeDefined();
    await f.put("apps/web/src/unused.browser.tsx", "export const unrelatedBrowserCase = 3;\n");
    const changed = await f.fingerprint(task, context.signal);
    expect(changed?.key).not.toBe(first?.key);
    const path = join(f.root, "apps/server/src/value.ts");
    await f.ownPreparation(() => utimes(path, 1, 1));
    const touched = await f.fingerprint(task, context.signal);
    expect(touched?.key).toBe(changed?.key);
    expect(touched?.fence).not.toBe(changed?.fence);
    expect(touched?.fence).not.toBe(first?.fence);
  });
});
