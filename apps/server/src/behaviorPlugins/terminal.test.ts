import { fileURLToPath } from "node:url";
import {
  BEHAVIOR_TERMINAL_INPUT_LIMIT,
  BEHAVIOR_TERMINAL_OUTPUT_LIMIT,
  BehaviorTerminalControl,
  BehaviorTerminalEvent,
  BehaviorTerminalOpen,
  EnvironmentId,
  type BehaviorCatalog,
} from "@cafecode/contracts";
import { pluginZip } from "@cafecode/shared/test/pluginZip";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import { readBehaviorPackage } from "./package.ts";
import { createBehaviorTerminals } from "./terminal.ts";
import { connect, entry, openTerminal } from "./terminal.test.fixture.ts";
import { terminalEnvironment, type SpawnTerminal, type TerminalProcess } from "./terminalPty.ts";

const validOpen = Schema.is(BehaviorTerminalOpen);
const validControl = Schema.is(BehaviorTerminalControl);
const validEvent = Schema.is(BehaviorTerminalEvent);

it("validates the published Hatch ZIP and rejects extra native instructions or a workspace terminal", async () => {
  const bytes = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* fs.readFile(
        fileURLToPath(new URL("../../../../docs/examples/hatch.cafe-plugin.zip", import.meta.url)),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
  const {
    revision: { plugin },
  } = await readBehaviorPackage(bytes);
  expect(plugin.id).toBe("hatch");
  expect(plugin.capabilities).toEqual(entry.plugin.capabilities);
  const panel = plugin.panels[0]!;
  expect(panel.blocks).toEqual([{ type: "terminal" }]);
  const archive = (scope: string, blocks: readonly unknown[], capabilities = plugin.capabilities) =>
    pluginZip({
      "manifest.json": {
        format: 3,
        hostApi: 1,
        id: plugin.id,
        name: plugin.name,
        version: plugin.version,
        capabilities,
        contributes: {
          commands: { api: 1, file: "commands.json" },
          panels: { api: 1, file: "panels.json" },
        },
      },
      "commands.json": plugin.commands,
      "panels.json": [{ ...panel, scope, blocks }],
    });
  expect((await readBehaviorPackage(archive("chat", panel.blocks))).revision.plugin.panels).toEqual(
    plugin.panels,
  );
  for (const invalid of [
    archive("workspace", panel.blocks),
    archive("chat", [...panel.blocks, ...panel.blocks]),
    archive("chat", [{ type: "terminal", command: "test" }]),
    archive("chat", [{ type: "terminal", cwd: "/elsewhere" }]),
    archive("chat", panel.blocks, ["commands.register", "panels.open"]),
  ])
    await expect(readBehaviorPackage(invalid)).rejects.toThrow("Invalid behavior plugin package");
});

function fixture() {
  return Effect.gen(function* () {
    const events = yield* PubSub.sliding<BehaviorCatalog>({ capacity: 1, replay: 1 });
    const access = { owner: true, cwd: "/workspace", catalog: { generation: 1, entries: [entry] } };
    const plugins = { current: () => access.catalog, stream: Stream.fromPubSub(events) };
    let data: Parameters<TerminalProcess["onData"]>[0] | undefined;
    let exit: Parameters<TerminalProcess["onExit"]>[0] | undefined;
    const child = {
      send: vi.fn<TerminalProcess["send"]>(() => Effect.succeed(true)),
      pause: vi.fn(),
      resume: vi.fn(),
      resize: vi.fn(),
      terminate: vi.fn(),
      onData: (listener) => {
        data = listener;
        return {
          dispose: () => {
            data = undefined;
          },
        };
      },
      onExit: (listener) => {
        exit = listener;
        return {
          dispose: () => {
            exit = undefined;
          },
        };
      },
    } satisfies TerminalProcess;
    const spawn = vi.fn<SpawnTerminal>(() => child);
    const options = {
      plugins,
      checkOwner: Effect.sync(() => access.owner),
      environmentId: Effect.succeed(openTerminal.environmentId),
      workspace: vi.fn(() => Effect.succeed(access.cwd)),
      load: Effect.succeed(spawn),
    };
    const broker = createBehaviorTerminals(options);
    return {
      broker,
      access,
      options,
      child,
      spawn,
      emit: (value: string) => data?.(value),
      exit: () => exit?.({ exitCode: 0 }),
      publish: () => PubSub.publish(events, access.catalog),
    };
  });
}

it("admits bounded host messages and rejects executable parameters and oversized payloads", () => {
  expect(validOpen(openTerminal)).toBe(true);
  for (const addition of [
    { command: "test" },
    { args: [] },
    { env: {} },
    { cwd: "/elsewhere" },
    { cols: 1 },
    { rows: 121 },
    { activationId: "invalid" },
  ]) {
    expect(validOpen({ ...openTerminal, ...addition })).toBe(false);
  }
  expect(
    validControl({
      sessionId: openTerminal.activationId,
      sequence: 1,
      command: { kind: "input", data: "x".repeat(BEHAVIOR_TERMINAL_INPUT_LIMIT + 1) },
    }),
  ).toBe(false);
  expect(
    validEvent({
      kind: "output",
      sequence: 1,
      data: "x".repeat(BEHAVIOR_TERMINAL_OUTPUT_LIMIT + 1),
    }),
  ).toBe(false);
  const env = terminalEnvironment({
    NODE_OPTIONS: "private",
    CAFE_CODE_AUTH_TOKEN: "private",
    OPENAI_API_KEY: "private",
    BASH_ENV: "private",
    PROMPT_COMMAND: "private",
    USER: "user",
  });
  expect(Object.values(env)).not.toContain("private");
  expect(env.HISTFILE).toBe("/dev/null");
});

it.effect(
  "rejects foreign, unauthorized, stale and disabled starts before workspace or process access",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const rejected = [
        { id: "other" },
        { panelId: "other" },
        { digest: "d".repeat(64) },
        { activationId: "a4f78f51-2769-41b1-8328-87c0df93fe13" },
        { environmentId: EnvironmentId.make("other") },
      ];
      const denied = [{ kind: "closed", reason: "revoked" }];
      for (const other of rejected) {
        expect(yield* Stream.runCollect(f.broker.open({ ...openTerminal, ...other }))).toEqual(
          denied,
        );
      }
      f.access.owner = false;
      expect(yield* Stream.runCollect(f.broker.open(openTerminal))).toEqual(denied);
      f.access.owner = true;
      f.access.catalog.entries = [{ ...entry, enabled: false }];
      expect(yield* Stream.runCollect(f.broker.open(openTerminal))).toEqual(denied);
      expect(f.options.workspace).not.toHaveBeenCalled();
      f.access.catalog.entries = [entry];
      f.options.workspace.mockImplementationOnce(() => {
        f.access.owner = false;
        return Effect.succeed("/workspace");
      });
      expect(yield* Stream.runCollect(f.broker.open(openTerminal))).toEqual(denied);
      expect(f.spawn).not.toHaveBeenCalled();
    }),
);

it.effect(
  "binds ordered input to one connection and rechecks workspace and owner before every write",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const client = yield* connect(f.broker);
      expect(f.spawn).toHaveBeenCalledExactlyOnceWith({ cwd: "/workspace", cols: 80, rows: 24 });
      const other = createBehaviorTerminals(f.options);
      const command = { kind: "input", data: "x" } satisfies BehaviorTerminalControl["command"];
      const request = { sessionId: client.sessionId, sequence: 1, command };
      expect(yield* other.control(request)).toBe(false);
      expect(yield* f.broker.control({ ...request, sequence: 2 })).toBe(false);
      expect(yield* client.send(command)).toBe(true);
      expect(yield* f.broker.control(request)).toBe(false);
      expect(yield* client.send({ kind: "resize", cols: 120, rows: 42 })).toBe(true);
      expect(f.child.resize).toHaveBeenCalledExactlyOnceWith(120, 42);
      f.access.cwd = "/changed";
      expect(yield* client.send(command)).toBe(false);
      expect(yield* client.next).toEqual({ kind: "closed", reason: "revoked" });
      expect(f.child.send).toHaveBeenCalledExactlyOnceWith("x");
      const second = yield* connect(f.broker);
      expect(second.sessionId).not.toBe(client.sessionId);
      f.access.owner = false;
      expect(yield* second.send(command)).toBe(false);
      expect(f.child.send).toHaveBeenCalledOnce();
      expect(f.child.terminate).toHaveBeenCalledTimes(2);
    }),
);

it.effect(
  "keeps one output frame in flight and closes a stalled consumer without blocking Stop",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const client = yield* connect(f.broker);
      const first = "x".repeat(BEHAVIOR_TERMINAL_OUTPUT_LIMIT - 1);
      f.emit(first + "𐐀");
      expect(yield* client.next).toEqual({ kind: "output", sequence: 1, data: first });
      expect(f.child.pause).toHaveBeenCalledOnce();
      expect(
        yield* f.broker.control({
          sessionId: client.sessionId,
          sequence: 1,
          command: { kind: "ack", output: 2 },
        }),
      ).toBe(false);
      expect(yield* client.send({ kind: "ack", output: 1 })).toBe(true);
      expect(yield* client.next).toEqual({ kind: "output", sequence: 2, data: "𐐀" });
      expect(f.child.resume).toHaveBeenCalledOnce();
      expect(yield* client.send({ kind: "ack", output: 2 })).toBe(true);
      expect(f.child.resume).toHaveBeenCalledTimes(2);
      f.emit("last");
      expect(yield* client.next).toEqual({ kind: "output", sequence: 3, data: "last" });
      yield* TestClock.adjust("21 seconds");
      expect(yield* client.next).toEqual({ kind: "closed", reason: "limit" });
      expect(f.child.terminate).toHaveBeenCalledOnce();
      const fresh = yield* connect(f.broker);
      f.emit("x".repeat(128 * 1024 + 1));
      expect(yield* fresh.next).toEqual({ kind: "closed", reason: "limit" });
      expect(f.child.terminate).toHaveBeenCalledTimes(2);
    }),
);

it.effect(
  "retains a peer edit and independently retires an idle, coalesced same-byte reactivation",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const client = yield* connect(f.broker);
      f.access.catalog = { generation: 2, entries: [entry] };
      yield* f.publish();
      yield* TestClock.adjust("5 seconds");
      expect(f.child.terminate).not.toHaveBeenCalled();
      f.access.catalog = {
        generation: 4,
        entries: [{ ...entry, activationId: "8969e275-858e-4b27-a585-f02d12311ad2" }],
      };
      yield* f.publish();
      expect(yield* client.next).toEqual({ kind: "closed", reason: "revoked" });
      expect(f.child.terminate).toHaveBeenCalledOnce();
      expect(yield* client.send({ kind: "keepAlive" })).toBe(false);
    }),
);

it.effect(
  "caps concurrent starts and cleans up canceled streams, explicit stop and transport loss once",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const first = yield* connect(f.broker);
      const second = yield* connect(f.broker);
      expect(yield* Stream.runCollect(f.broker.open(openTerminal))).toEqual([
        { kind: "closed", reason: "limit" },
      ]);
      yield* Fiber.interrupt(first.consume);
      expect(f.child.terminate).toHaveBeenCalledOnce();
      expect(yield* second.send({ kind: "stop" })).toBe(true);
      expect(yield* second.send({ kind: "stop" })).toBe(false);
      expect(f.child.terminate).toHaveBeenCalledTimes(2);
      const third = yield* connect(f.broker);
      yield* f.broker.disconnect;
      expect(yield* third.next).toEqual({ kind: "closed", reason: "ended" });
      yield* f.broker.disconnect;
      expect(f.child.terminate).toHaveBeenCalledTimes(3);
      expect(yield* Stream.runCollect(f.broker.open(openTerminal))).toEqual([
        { kind: "closed", reason: "revoked" },
      ]);
      expect(f.spawn).toHaveBeenCalledTimes(3);
    }),
);

it.effect(
  "keeps Stop responsive while input is blocked and expires an abandoned or stalled session",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      f.child.send.mockReturnValue(Effect.never);
      const client = yield* connect(f.broker);
      const write = yield* client
        .send({ kind: "input", data: "a" })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      expect(f.child.send).toHaveBeenCalledOnce();
      expect(yield* client.send({ kind: "stop" })).toBe(true);
      expect(f.child.terminate).toHaveBeenCalledOnce();
      yield* Fiber.interrupt(write);
      const second = yield* connect(f.broker);
      const blocked = yield* second.send({ kind: "input", data: "b" }).pipe(Effect.forkScoped());
      yield* TestClock.adjust("4 seconds");
      expect(yield* Fiber.join(blocked)).toBe(false);
      expect(yield* second.next).toEqual({ kind: "closed", reason: "unavailable" });
      const third = yield* connect(f.broker);
      yield* TestClock.adjust("36 seconds");
      expect(yield* third.next).toEqual({ kind: "closed", reason: "limit" });
      expect(f.child.terminate).toHaveBeenCalledTimes(3);
    }),
);

it.effect(
  "contains native failures, recovers reservations, and never signals a process after exit",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      f.spawn.mockImplementationOnce(() => {
        throw new Error("private path");
      });
      expect(yield* Stream.runCollect(f.broker.open(openTerminal))).toEqual([
        { kind: "closed", reason: "unavailable" },
      ]);
      f.child.resize.mockImplementationOnce(() => {
        throw new Error("private path");
      });
      const client = yield* connect(f.broker);
      expect(yield* client.send({ kind: "resize", cols: 45, rows: 30 })).toBe(false);
      expect(yield* client.next).toEqual({ kind: "closed", reason: "unavailable" });
      expect(f.child.terminate).toHaveBeenCalledOnce();
      const second = yield* connect(f.broker);
      f.exit();
      expect(yield* second.next).toEqual({ kind: "closed", reason: "ended" });
      yield* f.broker.disconnect;
      expect(f.child.terminate).toHaveBeenCalledOnce();
    }),
);
