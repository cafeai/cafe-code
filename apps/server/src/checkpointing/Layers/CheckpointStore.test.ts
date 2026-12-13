// @effect-diagnostics nodeBuiltinImport:off
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import { describe, expect } from "vitest";

import { checkpointRefForThreadTurn } from "../Utils.ts";
import { CheckpointStoreLive } from "./CheckpointStore.ts";
import { CheckpointStore } from "../Services/CheckpointStore.ts";
import type * as VcsDriver from "../../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import type { VcsError } from "@cafecode/contracts";
import { ServerConfig } from "../../config.ts";
import { ThreadId } from "@cafecode/contracts";

const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-checkpoint-store-test-",
});
const VcsProcessTestLayer = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
const VcsDriverTestLayer = VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcessTestLayer));
const CheckpointStoreTestLayer = CheckpointStoreLive.pipe(
  Layer.provideMerge(VcsDriverTestLayer),
  Layer.provideMerge(NodeServices.layer),
);
const TestLayer = CheckpointStoreTestLayer.pipe(
  Layer.provideMerge(VcsProcessTestLayer),
  Layer.provideMerge(VcsDriverTestLayer),
  Layer.provideMerge(ServerConfigLayer),
  Layer.provideMerge(NodeServices.layer),
);

function makeTmpDir(
  prefix = "checkpoint-store-test-",
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.makeTempDirectoryScoped({ prefix });
  });
}

function writeTextFile(
  filePath: string,
  contents: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.writeFileString(filePath, contents);
  });
}

function git(
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.Effect<string, VcsError, VcsProcess.VcsProcess> {
  return Effect.gen(function* () {
    const process = yield* VcsProcess.VcsProcess;
    const result = yield* process.run({
      operation: "CheckpointStore.test.git",
      command: "git",
      cwd,
      args,
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });
}

function initRepoWithCommit(
  cwd: string,
): Effect.Effect<
  void,
  VcsError | PlatformError.PlatformError,
  VcsProcess.VcsProcess | FileSystem.FileSystem
> {
  return Effect.gen(function* () {
    yield* git(cwd, ["init"]);
    yield* git(cwd, ["config", "user.email", "test@test.com"]);
    yield* git(cwd, ["config", "user.name", "Test"]);
    yield* writeTextFile(path.join(cwd, "README.md"), "# test\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "initial commit"]);
  });
}

function buildLargeText(lineCount = 5_000): string {
  return Array.from({ length: lineCount }, (_, index) => `line ${String(index).padStart(5, "0")}`)
    .join("\n")
    .concat("\n");
}

it.layer(TestLayer)("CheckpointStoreLive", (it) => {
  describe("restoreCheckpoint", () => {
    for (const eol of ["lf", "crlf"] as const) {
      it.effect(
        `reverts and compensates only checkpoint changes without cleaning files or resetting staging (${eol})`,
        () =>
          Effect.gen(function* () {
            const cwd = yield* makeTmpDir();
            yield* initRepoWithCommit(cwd);
            const store = yield* CheckpointStore;
            const fs = yield* FileSystem.FileSystem;
            const thread = ThreadId.make("safe-restore");
            const ref = (turn: number) => checkpointRefForThreadTurn(thread, turn);
            const save = (turn: number) =>
              store.captureCheckpoint({ cwd, checkpointRef: ref(turn) });
            const read = (name: string) => fs.readFileString(path.join(cwd, name));
            const write = (name: string, content: string) =>
              writeTextFile(path.join(cwd, name), content);
            // Exercise both native checkout policies without changing the user's
            // Git configuration or normalizing the bytes in our assertions.
            const newline = eol === "lf" ? "\n" : "\r\n";
            yield* write(".gitattributes", `README.md text eol=${eol}\n`);
            yield* write("README.md", `# test${newline}`);
            yield* write("other", "original");
            yield* git(cwd, ["add", "other", ".gitattributes"]);
            yield* git(cwd, ["commit", "-m", "other tracked file"]);
            yield* save(0);
            yield* write("README.md", `turn edit${newline}`);
            yield* save(1);
            yield* write("other", "later edit");
            yield* write("draft.txt", "never tracked");
            yield* write("staged.txt", "index content");
            yield* git(cwd, ["add", "staged.txt"]);
            yield* write("staged.txt", "separate working copy");
            const index = yield* git(cwd, ["write-tree"]);
            yield* save(2);
            const writes: VcsDriver.CheckpointRestoreReceipt[] = [];
            const verify = Effect.gen(function* () {
              expect(yield* read("other")).toBe("later edit");
              expect(yield* read("draft.txt")).toBe("never tracked");
              expect(yield* read("staged.txt")).toBe("separate working copy");
              expect(yield* git(cwd, ["write-tree"])).toBe(index);
            });
            expect(
              yield* store.restoreCheckpoint({
                cwd,
                checkpointRef: ref(0),
                change: {
                  mode: "restore",
                  fromCheckpointRef: ref(1),
                  recoveryCheckpointRef: ref(2),
                  beforeWrite: (receipt) => writes.push(receipt),
                },
              }),
            ).toBe(true);
            expect(yield* read("README.md")).toBe(`# test${newline}`);
            yield* verify;
            const [receipt] = writes;
            if (!receipt) return yield* Effect.die("missing write receipt");
            expect(
              yield* store.restoreCheckpoint({
                cwd,
                checkpointRef: ref(2),
                change: { mode: "compensate", receipt },
              }),
            ).toBe(true);
            expect(yield* read("README.md")).toBe(`turn edit${newline}`);
            yield* verify;
          }),
      );
    }
    it.effect(
      "refuses missing snapshots, overlapping edits and untracked obstacles before any write",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const store = yield* CheckpointStore;
          const fs = yield* FileSystem.FileSystem;
          const file = path.join(cwd, "README.md");
          const thread = ThreadId.make("conflict");
          const ref = (turn: number) => checkpointRefForThreadTurn(thread, turn);
          const save = (turn: number) => store.captureCheckpoint({ cwd, checkpointRef: ref(turn) });
          let writes = 0;
          const restore = (target: number) =>
            store.restoreCheckpoint({
              cwd,
              checkpointRef: ref(target),
              change: {
                mode: "restore",
                fromCheckpointRef: ref(1),
                recoveryCheckpointRef: ref(2),
                beforeWrite: () => {
                  writes++;
                },
              },
            });
          yield* save(0);
          yield* writeTextFile(file, "provider edit");
          yield* save(1);
          yield* save(2);
          expect(yield* restore(3)).toBe(false);
          yield* writeTextFile(file, "newer work");
          expect(yield* restore(0)).toBe(false);
          expect(yield* fs.readFileString(file)).toBe("newer work");
          yield* fs.remove(file);
          yield* git(cwd, ["commit", "-am", "delete original"]);
          yield* save(1);
          yield* save(2);
          yield* writeTextFile(file, "untracked replacement");
          expect(yield* restore(0)).toBe(false);
          expect(yield* fs.readFileString(file)).toBe("untracked replacement");
          expect(writes).toBe(0);
        }),
    );
  });

  describe("diffCheckpoints", () => {
    it.effect("returns full oversized checkpoint diffs without truncation", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-checkpoint-store");
        const fromCheckpointRef = checkpointRefForThreadTurn(threadId, 0);
        const toCheckpointRef = checkpointRefForThreadTurn(threadId, 1);

        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: fromCheckpointRef,
        });
        yield* writeTextFile(path.join(tmp, "README.md"), buildLargeText());
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: toCheckpointRef,
        });

        const diff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef,
          toCheckpointRef,
          ignoreWhitespace: true,
        });

        expect(diff).toContain("diff --git");
        expect(diff).not.toContain("[truncated]");
        expect(diff).toContain("+line 04999");
      }),
    );

    it.effect("can hide indentation churn when changes wrap existing lines", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-checkpoint-store-whitespace");
        const fromCheckpointRef = checkpointRefForThreadTurn(threadId, 0);
        const toCheckpointRef = checkpointRefForThreadTurn(threadId, 1);

        const componentPath = path.join(tmp, "Component.tsx");
        yield* writeTextFile(
          componentPath,
          [
            "export function View() {",
            "  return (",
            "    <section>",
            "      <h1>Title</h1>",
            "      <p>Body</p>",
            "    </section>",
            "  );",
            "}",
            "",
          ].join("\n"),
        );
        yield* git(tmp, ["add", "Component.tsx"]);
        yield* git(tmp, ["commit", "-m", "add component"]);
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: fromCheckpointRef,
        });
        yield* writeTextFile(
          componentPath,
          [
            "export function View() {",
            "  return (",
            "    <section>",
            "      {isReady ? (",
            "        <div>",
            "          <h1>Title</h1>",
            "          <p>Body</p>",
            "        </div>",
            "      ) : null}",
            "    </section>",
            "  );",
            "}",
            "",
          ].join("\n"),
        );
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: toCheckpointRef,
        });

        const normalDiff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef,
          toCheckpointRef,
          ignoreWhitespace: false,
        });
        const whitespaceIgnoredDiff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef,
          toCheckpointRef,
          ignoreWhitespace: true,
        });

        expect(normalDiff).toContain("diff --git");
        expect(normalDiff).toContain("-      <h1>Title</h1>");
        expect(normalDiff).toContain("+          <h1>Title</h1>");
        expect(whitespaceIgnoredDiff).toContain("diff --git");
        expect(whitespaceIgnoredDiff).toContain("+      {isReady ? (");
        expect(whitespaceIgnoredDiff).toContain("+        <div>");
        expect(whitespaceIgnoredDiff).not.toContain("-      <h1>Title</h1>");
        expect(whitespaceIgnoredDiff).not.toContain("+          <h1>Title</h1>");
      }),
    );

    it.effect("does not capture untracked files into hidden checkpoint refs", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-checkpoint-store-untracked");
        const fromCheckpointRef = checkpointRefForThreadTurn(threadId, 0);
        const toCheckpointRef = checkpointRefForThreadTurn(threadId, 1);

        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: fromCheckpointRef,
        });
        yield* writeTextFile(path.join(tmp, "README.md"), "# test\n\ntracked change\n");
        yield* writeTextFile(path.join(tmp, "UNTRACKED_SECRET.txt"), "super secret token\n");
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: toCheckpointRef,
        });

        const diff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef,
          toCheckpointRef,
          ignoreWhitespace: false,
        });

        expect(diff).toContain("diff --git a/README.md b/README.md");
        expect(diff).toContain("+tracked change");
        expect(diff).not.toContain("UNTRACKED_SECRET");
        expect(diff).not.toContain("super secret token");
      }),
    );

    it.effect("captures tracked deletions in hidden checkpoint refs", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const fileSystem = yield* FileSystem.FileSystem;
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-checkpoint-store-deletion");
        const fromCheckpointRef = checkpointRefForThreadTurn(threadId, 0);
        const toCheckpointRef = checkpointRefForThreadTurn(threadId, 1);

        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: fromCheckpointRef,
        });
        yield* fileSystem.remove(path.join(tmp, "README.md"));
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: toCheckpointRef,
        });

        const diff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef,
          toCheckpointRef,
          ignoreWhitespace: false,
        });

        expect(diff).toContain("diff --git a/README.md b/README.md");
        expect(diff).toContain("deleted file mode");
        expect(diff).toContain("-# test");
      }),
    );

    it.effect("does not capture paths that were only added to the user's index", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-checkpoint-store-staged-addition");
        const fromCheckpointRef = checkpointRefForThreadTurn(threadId, 0);
        const toCheckpointRef = checkpointRefForThreadTurn(threadId, 1);

        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: fromCheckpointRef,
        });
        yield* writeTextFile(path.join(tmp, "STAGED_SECRET.txt"), "super secret token\n");
        yield* git(tmp, ["add", "STAGED_SECRET.txt"]);
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: toCheckpointRef,
        });

        const diff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef,
          toCheckpointRef,
          ignoreWhitespace: false,
        });

        expect(diff).not.toContain("STAGED_SECRET");
        expect(diff).not.toContain("super secret token");
      }),
    );

    it.effect("captures an empty checkpoint for repositories with only untracked files", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* git(tmp, ["init"]);
        yield* writeTextFile(path.join(tmp, "UNTRACKED_SECRET.txt"), "super secret token\n");
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-checkpoint-store-empty-untracked");
        const checkpointRef = checkpointRefForThreadTurn(threadId, 0);

        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef,
        });

        const commitOid = yield* git(tmp, ["rev-parse", "--verify", `${checkpointRef}^{commit}`]);
        const checkpointTree = yield* git(tmp, [
          "show",
          "--pretty=format:",
          "--name-only",
          commitOid,
        ]);

        expect(commitOid).toMatch(/^[0-9a-f]{40}$/u);
        expect(checkpointTree).toBe("");
      }),
    );
  });
});
