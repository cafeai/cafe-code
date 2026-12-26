import { TurnId } from "@cafecode/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vitest";
import { makeGeminiWorkflowMonitor, type GeminiWorkflowChange } from "./GeminiWorkflowMonitor.ts";
import * as Records from "./GeminiWorkflowRecords.ts";
import type { GeminiWorkflowRecord } from "./GeminiWorkflowRecords.ts";

const makeRecord = (
  callId: string,
  overrides: Partial<GeminiWorkflowRecord> = {},
): GeminiWorkflowRecord => ({
  callId,
  stepIndex: 1,
  name: "Workflow " + callId,
  status: "running",
  phases: [{ index: 1, title: "Discovery" }],
  agents: [{ index: 1, phaseIndex: 1, label: "auditor", status: "running" }],
  truncated: false,
  ...overrides,
});

it.effect(
  "emits start, suppresses identical polls, publishes snapshot deltas, and retires on terminal DB status",
  () =>
    Effect.gen(function* () {
      const monitor = makeGeminiWorkflowMonitor({
        geminiDir: "fixture",
        sessionId: "fixture-parent",
        readPermit: Semaphore.makeUnsafe(1),
      });
      const turn = TurnId.make("turn-1");
      let currentRecord: GeminiWorkflowRecord = makeRecord("call-1");
      let polls = 0;

      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(Records, "readGeminiWorkflowRecords").mockImplementation(async (request) => {
            polls += 1;
            if (
              request.pendingCallIds.includes("call-1") ||
              request.knownWorkflows.some((k) => k.callId === "call-1")
            ) {
              return [currentRecord];
            }
            return [];
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );

      const changes: GeminiWorkflowChange[] = [];
      const fiber = yield* monitor
        .run(
          () => true,
          (change) =>
            Effect.sync(() => {
              changes.push(change);
            }),
        )
        .pipe(Effect.forkScoped());

      monitor.observeTool("call-1", turn, true, false);
      assert.isTrue(monitor.mayHaveWork());
      assert.isFalse(monitor.hasPublished("call-1"));
      assert.isFalse(yield* monitor.confirmIdle(() => true));

      yield* TestClock.adjust("1 millis");
      assert.equal(changes.length, 1);
      assert.equal(changes[0]?.first, true);
      assert.isUndefined(changes[0]?.terminalStatus);
      assert.isTrue(monitor.hasPublished("call-1"));
      assert.equal(polls, 1);

      // Identical snapshot produces no extra progress event.
      yield* TestClock.adjust("1500 millis");
      assert.equal(polls, 2);
      assert.equal(changes.length, 1);

      // Updated agent status emits progress.
      currentRecord = makeRecord("call-1", {
        agents: [{ index: 1, phaseIndex: 1, label: "auditor", status: "completed" }],
      });
      yield* TestClock.adjust("1500 millis");
      assert.equal(changes.length, 2);
      assert.equal(changes[1]?.first, false);
      assert.isUndefined(changes[1]?.terminalStatus);
      assert.isTrue(monitor.mayHaveWork());

      // Terminal SQLite record retires workflow.
      currentRecord = makeRecord("call-1", {
        status: "completed",
        agents: [{ index: 1, phaseIndex: 1, label: "auditor", status: "completed" }],
      });
      yield* TestClock.adjust("1500 millis");
      assert.equal(changes.length, 3);
      assert.equal(changes[2]?.first, false);
      assert.equal(changes[2]?.terminalStatus, "completed");
      assert.isFalse(monitor.mayHaveWork());
      assert.isFalse(monitor.blocksAutomaticReap());
      assert.isTrue(yield* monitor.confirmIdle(() => true));

      // Retired callId must not resurrect even if observeTool fires again.
      monitor.observeTool("call-1", turn, true, false);
      assert.isFalse(monitor.mayHaveWork());
      yield* Fiber.interrupt(fiber);
    }),
);

it.effect(
  "publishes both start and terminal edges when a fast workflow is already finished on first poll",
  () =>
    Effect.gen(function* () {
      const monitor = makeGeminiWorkflowMonitor({
        geminiDir: "fixture",
        sessionId: "fixture-parent",
        readPermit: Semaphore.makeUnsafe(1),
      });
      const turn = TurnId.make("turn-1");

      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi
            .spyOn(Records, "readGeminiWorkflowRecords")
            .mockResolvedValue([makeRecord("fast-1", { status: "failed" })]),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );

      const changes: GeminiWorkflowChange[] = [];
      const fiber = yield* monitor
        .run(
          () => true,
          (change) =>
            Effect.sync(() => {
              changes.push(change);
            }),
        )
        .pipe(Effect.forkScoped());

      monitor.observeTool("fast-1", turn, true, true, true);
      yield* TestClock.adjust("1 millis");
      assert.deepEqual(
        changes.map((c) => [c.first, c.terminalStatus ?? null]),
        [
          [true, null],
          [false, "failed"],
        ],
      );
      assert.isFalse(monitor.mayHaveWork());
      assert.isTrue(yield* monitor.confirmIdle(() => true));
      yield* Fiber.interrupt(fiber);
    }),
);

it.effect(
  "settles via ACP terminal grace countdown and retires unresolved terminal pending calls",
  () =>
    Effect.gen(function* () {
      const monitor = makeGeminiWorkflowMonitor({
        geminiDir: "fixture",
        sessionId: "fixture-parent",
        readPermit: Semaphore.makeUnsafe(1),
      });
      const turn = TurnId.make("turn-1");

      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(Records, "readGeminiWorkflowRecords").mockImplementation(async (request) => {
            if (
              request.pendingCallIds.includes("stuck-1") ||
              request.knownWorkflows.some((k) => k.callId === "stuck-1")
            ) {
              return [makeRecord("stuck-1", { status: "running" })];
            }
            return [];
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );

      const changes: GeminiWorkflowChange[] = [];
      const fiber = yield* monitor
        .run(
          () => true,
          (change) =>
            Effect.sync(() => {
              changes.push(change);
            }),
        )
        .pipe(Effect.forkScoped());

      monitor.observeTool("stuck-1", turn, true, false);
      monitor.observeTool("never-recorded", turn, true, true, true);
      yield* TestClock.adjust("1 millis");
      assert.equal(changes.length, 1);
      assert.isTrue(monitor.mayHaveWork());

      // ACP completes (failed: true) while DB status remains stuck at running.
      // observeTool wakes immediately for the 1st of the 20 settle reads;
      // 18 interval ticks bring total settle reads to 19 before the 20th completes settlement.
      monitor.observeTool("stuck-1", turn, false, true, true);
      yield* TestClock.adjust("1 millis");
      for (let tick = 0; tick < 18; tick++) {
        yield* TestClock.adjust("1500 millis");
      }
      assert.isTrue(monitor.mayHaveWork());
      assert.equal(changes.length, 1);

      // 20th poll finishes grace countdown and retires both workflows cleanly.
      yield* TestClock.adjust("1500 millis");
      assert.equal(changes.length, 2);
      assert.equal(changes[1]?.terminalStatus, "failed");
      assert.equal(changes[1]?.record.phases.length, 1);
      assert.isFalse(monitor.mayHaveWork());
      assert.isFalse(monitor.blocksAutomaticReap());
      assert.isTrue(yield* monitor.confirmIdle(() => true));
      yield* Fiber.interrupt(fiber);
    }),
);

it.effect("blocks automatic idle reap when more than 32 concurrent workflows are launched", () =>
  Effect.gen(function* () {
    const monitor = makeGeminiWorkflowMonitor({
      geminiDir: "fixture",
      sessionId: "fixture-parent",
      readPermit: Semaphore.makeUnsafe(1),
    });
    const turn = TurnId.make("turn-1");

    yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi
          .spyOn(Records, "readGeminiWorkflowRecords")
          .mockImplementation(async (request) =>
            request.pendingCallIds.map((id) => makeRecord(id, { status: "completed" })),
          ),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );

    for (let i = 0; i < 33; i++) {
      monitor.observeTool(`wf-${i}`, turn, true, true);
    }

    const fiber = yield* monitor
      .run(
        () => true,
        () => Effect.void,
      )
      .pipe(Effect.forkScoped());
    yield* TestClock.adjust("1 millis");

    assert.isFalse(monitor.mayHaveWork());
    assert.isTrue(monitor.blocksAutomaticReap());
    assert.isFalse(yield* monitor.confirmIdle(() => true));
    yield* Fiber.interrupt(fiber);
  }),
);
