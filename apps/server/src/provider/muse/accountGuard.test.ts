import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { holdMuseAccount } from "./accountGuard.ts";

// Ask a separate process for a real SQLite lock. A second in-process map
// or semaphore would not test the backend ↔ daemon boundary.
const peer = `
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1], { timeout: 0 });
  try {
    db.exec(process.argv[2] === "chat" ? "BEGIN; SELECT count(*) FROM sqlite_schema" : "BEGIN EXCLUSIVE");
    process.stdout.write("ok");
  } catch (error) {
    if (error.errcode !== 5) throw error;
    process.stdout.write("busy");
  } finally {
    db.close();
  }
`;

it.live("excludes sign-in across daemon chats and releases each exact profile on close", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "muse-account-guard-" });
    const lock = path.join(root, "muse-account-guards", "shared.sqlite");
    const remote = (mode: "chat" | "change") =>
      spawner.string(
        ChildProcess.make(process.execPath, ["--no-warnings", "-e", peer, lock, mode]),
      );
    const chat = holdMuseAccount(root, undefined, "chat");
    const login = holdMuseAccount(root, undefined, "change");
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* chat;
        yield* Effect.scoped(chat);
        assert.equal((yield* Effect.flip(login)).reason, "busy");
        assert.equal(yield* remote("chat"), "ok");
        assert.equal(yield* remote("change"), "busy");
        yield* holdMuseAccount(root, path.join(root, "different"), "change");
      }),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* login;
        assert.equal((yield* Effect.flip(chat)).reason, "busy");
        assert.equal(yield* remote("chat"), "busy");
        assert.equal(yield* remote("change"), "busy");
      }),
    );
    assert.equal(yield* remote("change"), "ok");
    assert.equal((yield* fs.stat(lock)).size, 0n);
    yield* fs.writeFileString(lock, "unrecognized");
    assert.equal((yield* Effect.flip(chat)).reason, "busy");
    assert.equal(yield* fs.readFileString(lock), "unrecognized");
  }).pipe(Effect.provide(NodeServices.layer)),
);
