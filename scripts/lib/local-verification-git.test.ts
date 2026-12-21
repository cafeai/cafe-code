// Native Git is fully local: exact held children, structured argv and fixture-
// owned configuration qualify environment behavior without a real profile.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawn } from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { dirname, join } from "node:path";
import { describe, expect, it, type TestContext } from "vitest";
import {
  localVerificationGitConfiguration,
  localVerificationGitEnvironment,
  prepareLocalNodeVerificationEnvironment,
} from "./local-verification-environment.ts";

interface GitResult {
  readonly code: number;
  readonly stdout: string;
}

function fixture(context: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cafe-local-git-")));
  const home = join(root, "external-home");
  const xdg = join(root, "external-xdg");
  const global = join(home, ".gitconfig");
  const xdgConfig = join(xdg, "git/config");
  const system = join(root, "external-system.gitconfig");
  const attributes = join(xdg, "git/attributes");
  const ignore = join(xdg, "git/ignore");
  const template = join(root, "external-template");
  const hooks = join(root, "external-hooks");
  const hookLog = join(root, "owned-hook-observations");
  const pending: Promise<unknown>[] = [];
  const children = new Set<ReturnType<typeof spawn>>();
  let retired = false;
  const retire = () => {
    retired = true;
    for (const child of children) child.kill("SIGTERM");
  };
  context.signal.addEventListener("abort", retire, { once: true });
  context.onTestFinished(async () => {
    retire();
    await Promise.allSettled(pending);
    context.signal.removeEventListener("abort", retire);
    rmSync(root, { recursive: true, force: true });
  });
  const put = (path: string, bytes: string, mode = 0o600) => {
    if (retired || context.signal.aborted) throw new Error("Synthetic Git fixture retired");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, bytes, { mode });
  };
  for (const path of [
    home,
    join(xdg, "git"),
    template,
    hooks,
    join(root, "scripts/fixtures/local-verification-git-template"),
  ])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  put(
    join(root, "scripts/fixtures/local-verification-git.config"),
    localVerificationGitConfiguration,
  );
  put(join(root, "scripts/fixtures/local-verification-git-template/.gitkeep"), "");
  // No ambient GIT_* selectors, loader hooks or real HOME/XDG configuration
  // enter preparation. Only the same host tool PATH is inherited.
  const original = Object.freeze({
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    LANG: "C",
    LC_ALL: "C",
    CAFE_TEST_HOOK_LOG: hookLog,
  });
  const prepared = prepareLocalNodeVerificationEnvironment(root, "apps/server", original, true);
  expect(prepared).not.toBe(original);
  expect(prepared).toMatchObject(localVerificationGitEnvironment(root));
  // This deliberate baseline uses ONLY the fixture's system/global/XDG files.
  // It is never passed as conflicting input to the preparation API.
  const external = Object.freeze({
    ...original,
    GIT_CONFIG_SYSTEM: system,
    GIT_ATTR_NOSYSTEM: "1",
  });
  const git = (
    args: readonly string[],
    environment: Readonly<NodeJS.ProcessEnv> = prepared,
    cwd = root,
    expectedCode = 0,
  ): Promise<string> => {
    if (retired || context.signal.aborted) throw new Error("Synthetic Git fixture retired");
    const child = spawn("git", args, {
      cwd,
      env: environment,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    let stdout = "";
    let bytes = 0;
    let failed = false;
    const collect = (chunk: Buffer, retain: boolean) => {
      bytes += chunk.length;
      if (bytes > 65_536) {
        failed = true;
        child.kill("SIGTERM");
      } else if (retain) stdout += chunk.toString("utf8");
    };
    child.stdout.on("data", (chunk: Buffer) => collect(chunk, true));
    child.stderr.on("data", (chunk: Buffer) => collect(chunk, false));
    const closed = new Promise<GitResult>((resolve, reject) => {
      child.once("error", () => {
        failed = true;
      });
      child.once("close", (code, signal) => {
        children.delete(child);
        if (failed || retired || context.signal.aborted || signal !== null || code === null)
          reject(new Error("Synthetic Git command did not close normally"));
        else resolve({ code, stdout });
      });
    });
    const result = closed.then((value) => {
      expect(value.code).toBe(expectedCode);
      return value.stdout.trim();
    });
    pending.push(result);
    void result.catch(() => {}); // Original caller retains the actual failure.
    if (context.signal.aborted) child.kill("SIGTERM");
    return result;
  };
  const initRepository = async (name: string, environment = prepared) => {
    const path = join(root, name);
    await git(["init", path], environment);
    return path;
  };
  const repository = async (name: string, environment = prepared) => {
    const path = await initRepository(name, environment);
    // Only commit fixtures need an identity. Query/template fixtures retain
    // actual native initialization without unrelated configuration children.
    await git(["config", "user.name", "Synthetic Verification"], environment, path);
    await git(["config", "user.email", "synthetic@example.invalid"], environment, path);
    return path;
  };
  return {
    root,
    home,
    xdg,
    global,
    xdgConfig,
    system,
    attributes,
    ignore,
    template,
    hooks,
    hookLog,
    prepared,
    external,
    put,
    git,
    initRepository,
    repository,
  };
}

// Windows uses the original environment: POSIX /dev/null, mode and /bin/sh
// controls here do not borrow authority for an unqualified Windows equivalent.
describe.skipIf(process.platform === "win32")("native local-verification Git environment", () => {
  it("isolates external global/xdg/system config, attributes, ignore, template and hooks while keeping explicit overrides and repo-local policy effective", async (context) => {
    const f = fixture(context);
    const configPath = (path: string) => path.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    const hook = (label: string) =>
      `#!/bin/sh\nprintf '%s\\n' '${label}' >> "$CAFE_TEST_HOOK_LOG"\n`;
    f.put(
      f.global,
      `[verification]\n\thome = home-ext\n[init]\n\ttemplateDir = "${configPath(f.template)}"\n[core]\n\thooksPath = "${configPath(f.hooks)}"\n`,
    );
    f.put(f.xdgConfig, `[verification]\n\txdg = xdg-ext\n`);
    f.put(f.system, `[verification]\n\tsystem = system-ext\n`);
    f.put(f.attributes, "*.txt verification-attribute=external\n");
    f.put(f.ignore, "external-only.tmp\n");
    f.put(join(f.template, "external-template-marker"), "template-marker\n");
    f.put(join(f.hooks, "pre-commit"), hook("external"), 0o700);

    const baseline = await f.repository("baseline-repository", f.external);
    f.put(join(baseline, "payload.txt"), "inert bytes\n");
    expect(
      (await f.git(["config", "--get-regexp", "^verification\\."], f.external)).split("\n").sort(),
    ).toEqual([
      "verification.home home-ext",
      "verification.system system-ext",
      "verification.xdg xdg-ext",
    ]);
    expect(readFileSync(join(baseline, ".git/external-template-marker"), "utf8")).toBe(
      "template-marker\n",
    );
    expect(
      await f.git(
        ["check-attr", "verification-attribute", "--", "payload.txt"],
        f.external,
        baseline,
      ),
    ).toBe("payload.txt: verification-attribute: external");
    expect(await f.git(["check-ignore", "external-only.tmp"], f.external, baseline)).toBe(
      "external-only.tmp",
    );
    await f.git(["commit", "--allow-empty", "-m", "synthetic baseline"], f.external, baseline);
    expect(readFileSync(f.hookLog, "utf8")).toBe("external\n");

    const isolated = await f.repository("isolated-repository");
    f.put(join(isolated, "payload.txt"), "inert bytes\n");
    expect(
      await f.git(["config", "--get-regexp", "^verification\\."], f.prepared, isolated, 1),
    ).toBe("");
    expect(existsSync(join(isolated, ".git/external-template-marker"))).toBe(false);
    expect(existsSync(join(isolated, ".git/.gitkeep"))).toBe(false);
    expect(
      await f.git(
        ["check-attr", "verification-attribute", "--", "payload.txt"],
        f.prepared,
        isolated,
      ),
    ).toBe("payload.txt: verification-attribute: unspecified");
    expect(await f.git(["check-ignore", "external-only.tmp"], f.prepared, isolated, 1)).toBe("");
    await f.git(["commit", "--allow-empty", "-m", "synthetic isolated"], f.prepared, isolated);
    expect(readFileSync(f.hookLog, "utf8")).toBe("external\n");

    // Explicit per-case overrides and repository-local policy remain effective.
    expect(
      await f.git(["config", "--get", "verification.home"], {
        ...f.prepared,
        GIT_CONFIG_GLOBAL: f.global,
      }),
    ).toBe("home-ext");
    const explicitTemplate = join(f.root, "explicit-template");
    f.put(join(explicitTemplate, "explicit-template-marker"), "deliberately selected\n");
    const explicitRepo = join(f.root, "explicit-template-repository");
    await f.git(["init", `--template=${explicitTemplate}`, explicitRepo]);
    expect(readFileSync(join(explicitRepo, ".git/explicit-template-marker"), "utf8")).toBe(
      "deliberately selected\n",
    );

    await f.git(["config", "verification.local", "repository-value"], f.prepared, isolated);
    f.put(join(isolated, ".gitattributes"), "*.txt verification-attribute=repository-value\n");
    f.put(join(isolated, ".gitignore"), "repository-only.tmp\n");
    f.put(join(isolated, ".git/hooks/pre-commit"), hook("repository-local"), 0o700);
    expect(
      await f.git(["config", "--local", "--get", "verification.local"], f.prepared, isolated),
    ).toBe("repository-value");
    expect(
      await f.git(
        ["check-attr", "verification-attribute", "--", "payload.txt"],
        f.prepared,
        isolated,
      ),
    ).toBe("payload.txt: verification-attribute: repository-value");
    expect(await f.git(["check-ignore", "repository-only.tmp"], f.prepared, isolated)).toBe(
      "repository-only.tmp",
    );
    await f.git(["commit", "--allow-empty", "-m", "synthetic local hook"], f.prepared, isolated);
    expect(readFileSync(f.hookLog, "utf8")).toBe("external\nrepository-local\n");

    const selectedAttributes = join(f.root, "selected-local-attributes");
    const selectedIgnore = join(f.root, "selected-local-ignore");
    f.put(selectedAttributes, "*.bin selected-attribute=local-config\n");
    f.put(selectedIgnore, "selected-local-config.tmp\n");
    f.put(join(isolated, "payload.bin"), "inert selected bytes\n");
    await f.git(["config", "core.attributesFile", selectedAttributes], f.prepared, isolated);
    await f.git(["config", "core.excludesFile", selectedIgnore], f.prepared, isolated);
    expect(
      await f.git(["check-attr", "selected-attribute", "--", "payload.bin"], f.prepared, isolated),
    ).toBe("payload.bin: selected-attribute: local-config");
    expect(await f.git(["check-ignore", "selected-local-config.tmp"], f.prepared, isolated)).toBe(
      "selected-local-config.tmp",
    );
  });
});
