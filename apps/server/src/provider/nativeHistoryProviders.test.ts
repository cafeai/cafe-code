// Use the SDK's native Windows path resolution as an independent check.
// Effect's two-argument symlink cannot request an unprivileged Windows junction.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { realpath, symlink } from "node:fs/promises";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Sink from "effect/Sink";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { deleteClaudeHistory } from "./claudeNativeHistory.ts";
import { claudeDiskHistoryCwd, claudeProjectDirectoryName } from "./Layers/ClaudeAdapter.ts";
import { removeIdleCodexThread } from "./Layers/CodexSessionRuntime.ts";
import { confirmAxiomHistoryDeletion } from "./Drivers/AxiomDriver.ts";
import { axiomAccountKey } from "./acp/AxiomAcpSupport.ts";
import { historyCommand, removeGeminiHistory, removeGrokHistory } from "./nativeHistoryCommands.ts";
import { deleteOpenCodeHistory } from "./openCodeNativeHistory.ts";
import { createOpenCodeV2Client } from "./opencodeV2Client.ts";

const id = "01922222-aaaa-4000-bbbb-123456781234";
it.effect("Codex deletes only the acknowledged, inactive thread and never substitutes an id", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const remove = ({ threadId }: { threadId: string }) => Effect.sync(() => calls.push(threadId));
    assert.equal(
      yield* removeIdleCodexThread(id, { id: "foreign", status: { type: "idle" } }, remove),
      "changed",
    );
    assert.equal(
      yield* removeIdleCodexThread(id, { id, status: { type: "active" } }, remove),
      "busy",
    );
    assert.equal(
      yield* removeIdleCodexThread(id, { id, status: { type: "notLoaded" } }, remove),
      "removed",
    );
    assert.deepEqual(calls, [id]);
  }),
);

// Exercise the real SDK in two test-owned profiles. The same id in another
// profile must survive, including its child transcript. Never use a real home.
it.effect("Claude SDK removes the exact profile's transcript and child history", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temp = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-history-" });
    // The Windows runner may expose a short temp path. Generate the fixture
    // from the SDK's native resolution, independently of Cafe's preflight.
    const nativePath = yield* Effect.promise(() => realpath(temp));
    const cwd = claudeDiskHistoryCwd(path, temp);
    assert.equal(cwd, process.platform === "darwin" ? nativePath.normalize("NFC") : nativePath);
    const project = claudeProjectDirectoryName(path, cwd);
    const root = path.join(cwd, "one");
    const other = path.join(cwd, "two");
    const directory = (base: string) => path.join(base, "projects", project);
    const file = (base: string) => path.join(directory(base), id + ".jsonl");
    const child = (base: string) => path.join(directory(base), id, "subagents", "agent.jsonl");
    for (const base of [root, other]) {
      yield* fs.makeDirectory(path.dirname(child(base)), { recursive: true });
      yield* fs.writeFileString(file(base), "{}\n");
      yield* fs.writeFileString(child(base), "{}\n");
    }
    assert.equal(yield* deleteClaudeHistory({ root, cwd, project, id }), "removed");
    assert.isFalse(yield* fs.exists(file(root)));
    assert.isFalse(yield* fs.exists(child(root)));
    assert.isTrue(yield* fs.exists(file(other)));
    assert.isTrue(yield* fs.exists(child(other)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Both ends of each link belong to the test's scoped temporary directory.
const linkWorkspace = (link: string, directory: string) =>
  Effect.promise(() => symlink(directory, link, process.platform === "win32" ? "junction" : "dir"));

it.effect("Claude never follows a redirected workspace to another project's same-id session", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temp = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-history-alias-" });
    const base = yield* Effect.promise(() => realpath(temp));
    const root = path.join(base, "profile");
    const alias = path.join(base, "alias");
    const original = path.join(base, "original");
    const other = path.join(base, "other");
    const file = (dir: string) =>
      path.join(root, "projects", claudeProjectDirectoryName(path, dir), id + ".jsonl");
    for (const workspace of [original, other]) {
      yield* fs.makeDirectory(workspace);
      yield* fs.makeDirectory(path.dirname(file(workspace)), { recursive: true });
      yield* fs.writeFileString(file(workspace), "{}\n");
    }
    yield* linkWorkspace(alias, original);
    const cwd = claudeDiskHistoryCwd(path, alias);
    assert.equal(cwd, original);
    yield* fs.remove(original, { recursive: true });
    yield* linkWorkspace(original, other);
    assert.equal(
      yield* deleteClaudeHistory({ root, cwd, project: claudeProjectDirectoryName(path, cwd), id }),
      "changed",
    );
    assert.isTrue(yield* fs.exists(file(original)));
    assert.isTrue(yield* fs.exists(file(other)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "Axiom validates the current account and a singleton preview before confirming its token",
  () =>
    Effect.gen(function* () {
      const confirmed: unknown[] = [];
      let threads = [{ threadId: id }, { threadId: "extra" }];
      const request = (method: string, params: Record<string, unknown>) =>
        Effect.sync(() => {
          if (method === "_axiom/account/status")
            return { status: { state: "valid", revision: 1, account: { id: "abc" } } };
          if (method === "_axiom/thread/delete_preview") {
            assert.deepEqual(params, { threadIds: [id] });
            return { threads, confirmationToken: "token" };
          }
          assert.equal(method, "_axiom/thread/delete_confirm");
          confirmed.push(params);
          return { deleted: 1 };
        });
      const target = { nativeId: id, account: axiomAccountKey("abc") };
      assert.equal(
        yield* confirmAxiomHistoryDeletion({ ...target, account: "other" }, request),
        "changed",
      );
      assert.equal(yield* confirmAxiomHistoryDeletion(target, request), "changed");
      threads = [{ threadId: id }];
      assert.equal(yield* confirmAxiomHistoryDeletion(target, request), "removed");
      assert.deepEqual(confirmed, [{ threadIds: [id], confirmationToken: "token" }]);
    }),
);

const makeSpawner = (respond: (args: readonly string[]) => string) =>
  ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected pipeline");
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(7392),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(respond(command.args))),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
it.effect("Grok needs the exact id receipt even on exit zero", () =>
  Effect.gen(function* () {
    const run = (message: string) =>
      historyCommand(
        makeSpawner((args) => {
          assert.deepEqual(args, ["--no-auto-update", "sessions", "delete", id]);
          return message;
        }),
        "grok",
        "/safe",
        {},
      );
    assert.equal(yield* removeGrokHistory(id, run("Session not found")), "unconfirmed");
    assert.equal(yield* removeGrokHistory(id, run("Deleted session " + id + "\n")), "removed");
  }),
);

it.effect("Gemini previews one full id, retains the home, and distinguishes a busy no-op", () =>
  Effect.gen(function* () {
    let ready = false;
    let exists = true;
    let busy = true;
    const commands: Array<readonly string[]> = [];
    const spawner = makeSpawner((args) => {
      commands.push(args);
      if (args.includes("--dry-run")) return ready ? id : "No matches";
      if (!busy) exists = false;
      return "";
    });
    const run = () =>
      removeGeminiHistory({
        id,
        spawner,
        cwd: "/temporary",
        binary: "agy",
        environment: {},
        nativeHome: "/private",
        exists: Effect.sync(() => exists),
      });
    assert.equal(yield* run(), "unavailable");
    assert.lengthOf(commands, 1);
    ready = true;
    assert.equal(yield* run(), "busy");
    busy = false;
    assert.equal(yield* run(), "removed");
    const base = ["--gemini_dir", "/private", "conversations", "clean"];
    assert.deepEqual(commands.slice(-2), [
      [...base, "--dry-run", id],
      [...base, "--yes", id],
    ]);
  }),
);

it.effect("OpenCode v2 protects child sessions and requires an observed 404 after DELETE", () =>
  Effect.gen(function* () {
    const nativeId = "ses_abcdefghijkl";
    const directory = "/project";
    let children = true;
    let missing = false;
    let deletes = 0;
    const session = { id: nativeId, location: { directory } };
    const client = createOpenCodeV2Client({
      baseUrl: "http://127.0.0.1",
      directory,
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/session/active") return Response.json({ data: {} });
        if (url.pathname === "/api/session") {
          assert.equal(url.searchParams.get("parentID"), nativeId);
          return Response.json({ data: children ? [{ ...session, id: "child" }] : [] });
        }
        assert.equal(url.pathname, "/api/session/" + nativeId);
        if (init?.method === "DELETE") {
          deletes++;
          missing = true;
          return new Response(null, { status: 204 });
        }
        return missing ? new Response(null, { status: 404 }) : Response.json({ data: session });
      },
    });
    const run = () =>
      deleteOpenCodeHistory(
        {
          connectToOpenCodeServer: () =>
            Effect.succeed({
              url: "http://127.0.0.1",
              external: true,
              exitCode: null,
              protocol: "v2" as const,
            }),
          createOpenCodeSdkClient: () => client,
        },
        { serverUrl: "http://127.0.0.1", binaryPath: "", serverPassword: "" },
        {},
        "v2",
        { nativeId, cwd: directory, scope: "", account: "" },
      );
    assert.equal(yield* run(), "shared");
    assert.equal(deletes, 0);
    children = false;
    assert.equal(yield* run(), "removed");
    assert.equal(deletes, 1);
  }),
);
