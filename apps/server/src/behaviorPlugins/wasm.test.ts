// Verify the installable ZIP and the exact module distributed with the source.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { readFileSync } from "node:fs";
import type { Worker } from "node:worker_threads";
import * as Schema from "effect/Schema";
import { expect, it } from "vitest";

import { readBehaviorPackage } from "./package.ts";
import { behaviorWasmFixture } from "./wasm.test.fixture.ts";
import { runBehaviorModule, validateBehaviorModule } from "./wasm.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const initialize = { state: "", input: { type: "initialize" } };
const settled = {
  type: "turn.settled",
  sequence: 1,
  threadId: "opaque-thread",
  turnId: "opaque-turn",
  outcome: "completed",
};
const success = { state: "ok", view: [{ type: "text", text: "OK" }] };

it("reviews without launching the program and executes the shipped counter across fresh workers", async () => {
  const zip = readFileSync(
    new URL("../../../../docs/examples/turn-counter.cafe-plugin.zip", import.meta.url),
  );
  const source = readFileSync(
    new URL("../../../../docs/examples/turn-counter/program.wasm", import.meta.url),
  );
  let spawned = 0;
  function observe(worker: Worker) {
    if (worker.threadName === "cafe-behavior") spawned++;
  }
  process.on("worker", observe);
  try {
    const { module, revision } = await readBehaviorPackage(zip);
    expect(revision.plugin.program?.events).toEqual(["turn.settled"]);
    if (!module) throw new Error("Missing example module");
    expect(source.equals(module)).toBe(true);
    expect(spawned).toBe(0);
    let state = "";
    async function step(input: unknown, count: string) {
      const result = await runBehaviorModule(source, { state, input });
      expect(result).toEqual({
        state: count,
        view: [
          { type: "heading", text: "Settlements since reset" },
          { type: "text", text: count },
        ],
      });
      state = result.state;
    }
    await step(initialize.input, "0");
    await step(settled, "1");
    await step({ type: "migrate", fromVersion: 1 }, "1");
    await step({ ...settled, sequence: 2, outcome: "error" }, "2");
    await step({ type: "gap", sequence: 10 }, "0");
    await step({ ...settled, sequence: 11, outcome: "interrupted" }, "1");
    await step({ type: "command", id: "reset" }, "0");
    expect(spawned).toBe(7);
  } finally {
    process.off("worker", observe);
  }
});

it.each([
  ["host imports", { 2: [1, 1, 97, 1, 98, 3, 0x7f, 0] }],
  ["a start function", { 8: [2] }],
  ["an unbounded memory", { 5: [1, 0, 2] }],
  ["an oversized memory maximum", { 5: [1, 1, 2, 17] }],
  ["a shared memory", { 5: [1, 3, 2, 4] }],
  ["a 64-bit memory", { 5: [1, 5, 2, 4] }],
  ["multiple memories", { 5: [2, 1, 2, 4, 1, 2, 4] }],
  ["an unbounded table", { 4: [1, 0x70, 0, 0] }],
  ["an oversized table", { 4: [1, 0x70, 1, 0, 0x81, 2] }],
  ["a malformed or overflowing page count", { 5: [1, 1, 2, 0x84, 0x80, 0x80, 0x80, 16] }],
  ["a trailing byte in a memory declaration", { 5: [1, 1, 2, 4, 0] }],
  ["an unexpected alloc signature", { 3: [3, 1, 1, 2] }],
  ["a missing reduce export", { 7: [0] }],
  ["a huge local vector", { 10: [3, 6, 1, 0x81, 2, 0x7f, 0, 0x0b, 3, 0, 0, 0x0b, 3, 0, 0, 0x0b] }],
] as const)("rejects %s at preflight", (_reason, sections) => {
  expect(() => validateBehaviorModule(behaviorWasmFixture({ sections }))).toThrow(
    "Invalid behavior program",
  );
});

it("checks binary size, instructions and section boundaries without executing user code", () => {
  const trap = behaviorWasmFixture({ mode: "trap" });
  validateBehaviorModule(trap);
  validateBehaviorModule(behaviorWasmFixture({ mode: "loop", sections: { 5: [1, 1, 2, 16] } }));
  const malformed = [
    new Uint8Array(128 * 1024 + 1),
    trap.slice(0, -1),
    new Uint8Array([...trap, 0, 0x80, 0x80, 0x80, 0x80, 0x80, 0]),
    behaviorWasmFixture({ sections: { 10: [3, 3, 0, 0xff, 0x0b, 3, 0, 0, 0x0b, 3, 0, 0, 0x0b] } }),
  ];
  for (const bytes of malformed) {
    expect(() => validateBehaviorModule(bytes)).toThrow("Invalid behavior program");
  }
});

it.each([
  ["a trap", { mode: "trap" }],
  ["an out-of-bounds allocation", { inputAddress: 131071 }],
  ["an out-of-bounds result", { outputAddress: 131071 }],
  ["a signed result pointer", { outputAddress: 0xffff_ffff }],
  ["an oversized result", { outputLength: 65537 }],
  ["an empty result", { outputLength: 0 }],
  ["invalid UTF-8", { output: new Uint8Array([0xff, 0xfe]) }],
  ["a duplicate escaped key", { output: '{"state":"hidden","\\u0073tate":"ok","view":[]}' }],
  ["a surplus key", { output: encode({ ...success, private: "hidden" }) }],
  ["unpaired surrogates", { output: encode({ ...success, state: "\ud800" }) }],
  ["bidirectional controls", { output: encode({ ...success, state: "\u202a" }) }],
  ["a state over 8192 UTF-8 bytes", { output: encode({ ...success, state: "é".repeat(4097) }) }],
  ["too many blocks", { output: encode({ ...success, view: Array(17).fill(success.view[0]) }) }],
  [
    "an interactive block",
    { output: encode({ ...success, view: [{ type: "command", commandId: "reset" }] }) },
  ],
  [
    "a multiline heading",
    { output: encode({ ...success, view: [{ type: "heading", text: "hidden\nmessage" }] }) },
  ],
  [
    "a block over 512 characters",
    { output: encode({ ...success, view: [{ type: "text", text: "a".repeat(513) }] }) },
  ],
] as const)("discards %s without exposing plugin output", async (_reason, options) => {
  await expect(runBehaviorModule(behaviorWasmFixture(options), initialize)).rejects.toThrow(
    /^Behavior program failed$/u,
  );
});

it("accepts maximal valid state and blocks after a memory growth", async () => {
  const state = "é".repeat(4096);
  const view = Array.from({ length: 16 }, () => ({ type: "text", text: "猫".repeat(512) }));
  const bytes = behaviorWasmFixture({ mode: "grow", output: encode({ state, view }) });
  await expect(runBehaviorModule(bytes, { state, input: settled })).resolves.toEqual({
    state,
    view,
  });
});

it("rejects invalid states and unexpected data at the host input boundary", async () => {
  const bytes = behaviorWasmFixture();
  for (const request of [
    { ...initialize, state: "é".repeat(4097) },
    { ...initialize, state: "bad\u0000state" },
    { ...initialize, input: { ...settled, title: "hidden" } },
    { ...initialize, input: { ...settled, threadId: "invalid/path" } },
    { ...initialize, input: { type: "command", id: "bad id" } },
    { ...initialize, input: { type: "migrate", fromVersion: 0 } },
    { ...initialize, input: { type: "prompt" } },
  ]) {
    await expect(runBehaviorModule(bytes, request)).rejects.toThrow(/^Behavior program failed$/u);
  }
});

it("terminates runaway alloc and reduce calls, keeping a slot available for a neighbor", async () => {
  const exited: number[] = [];
  function observe(worker: Worker) {
    if (worker.threadName === "cafe-behavior") worker.once("exit", (code) => exited.push(code));
  }
  process.on("worker", observe);
  try {
    for (const mode of ["alloc-loop", "loop"] as const) {
      exited.length = 0;
      const runaway = expect(
        runBehaviorModule(behaviorWasmFixture({ mode }), initialize),
      ).rejects.toThrow("timed out");
      await expect(runBehaviorModule(behaviorWasmFixture(), initialize)).resolves.toEqual(success);
      await runaway;
      expect(exited).toEqual([0, 1]);
    }
  } finally {
    process.off("worker", observe);
  }
});

it("recovers when the exact worker dies before sending a response", async () => {
  const started = Promise.withResolvers<Worker>();
  function observe(worker: Worker) {
    if (worker.threadName === "cafe-behavior") worker.once("online", () => started.resolve(worker));
  }
  process.on("worker", observe);
  try {
    const killed = expect(
      runBehaviorModule(behaviorWasmFixture({ mode: "loop" }), initialize),
    ).rejects.toThrow("Behavior program failed");
    const worker = await started.promise;
    await worker.terminate();
    await killed;
    expect(worker.threadId).toBe(-1);
    await expect(runBehaviorModule(behaviorWasmFixture(), initialize)).resolves.toEqual(success);
  } finally {
    process.off("worker", observe);
  }
});

it("bounds the queue, cancels pending and active jobs, and gives the first waiter the next slot", async () => {
  const busy = [new AbortController(), new AbortController()] as const;
  const pending = Array.from({ length: 63 }, () => new AbortController());
  const loop = behaviorWasmFixture({ mode: "loop" });
  const good = behaviorWasmFixture();
  const order: string[] = [];
  let active = 0;
  let peak = 0;
  let started = 0;
  const occupied = Promise.withResolvers<void>();
  function observe(worker: Worker) {
    if (worker.threadName !== "cafe-behavior") return;
    started++;
    if (started === 2) occupied.resolve();
    peak = Math.max(peak, ++active);
    worker.once("exit", () => active--);
  }
  process.on("worker", observe);
  try {
    const running = Promise.all(
      busy.map(({ signal }) =>
        expect(runBehaviorModule(loop, initialize, signal)).rejects.toThrow("cancelled"),
      ),
    );
    const earlier = runBehaviorModule(good, initialize).then((result) => {
      order.push("first");
      return result;
    });
    good.fill(0); // A queued invocation owns the validated bytes.
    const cancelled = Promise.all(
      pending.map(({ signal }) =>
        expect(runBehaviorModule(loop, initialize, signal)).rejects.toThrow("cancelled"),
      ),
    );
    await expect(runBehaviorModule(loop, initialize)).rejects.toThrow("queue full");
    for (const controller of pending) controller.abort();
    await cancelled;
    await occupied.promise;
    expect(started).toBe(2);
    const later = runBehaviorModule(behaviorWasmFixture(), initialize).then(() =>
      order.push("later"),
    );
    busy[0].abort();
    await expect(earlier).resolves.toEqual(success);
    await later;
    busy[1].abort();
    await running;
    await expect(runBehaviorModule(loop, initialize, busy[1].signal)).rejects.toThrow("cancelled");
    expect(order).toEqual(["first", "later"]);
    expect({ started, peak, active }).toEqual({ started: 4, peak: 2, active: 0 });
  } finally {
    process.off("worker", observe);
    for (const controller of [...busy, ...pending]) controller.abort();
  }
});
