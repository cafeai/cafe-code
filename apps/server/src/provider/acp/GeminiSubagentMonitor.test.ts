import { TurnId } from "@cafecode/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vitest";
import { makeGeminiSubagentMonitor } from "./GeminiSubagentMonitor.ts";
import * as Records from "./GeminiSubagentRecords.ts";

it.effect("keeps an untracked launch from granting idle reap after the tracked batch settles", () =>
  Effect.gen(function* () {
    const monitor = makeGeminiSubagentMonitor({
      geminiDir: "fixture",
      sessionId: "fixture-parent",
      readPermit: Semaphore.makeUnsafe(1),
    });
    const turn = TurnId.make("fixture-turn");
    for (let index = 0; index < 65; index++) {
      monitor.observeTool(String(index), turn, true, true);
    }
    const reconciled = yield* Deferred.make<void>();
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi.spyOn(Records, "readGeminiSubagentRecords").mockImplementation(async (request) => {
          if (request.knownChildIds.length === 64 && !request.pendingSpawnCallIds.length) {
            Effect.runSync(Deferred.succeed(reconciled, undefined));
            return request.knownChildIds.map((childId) => ({
              childId,
              role: "Reviewer",
              status: "idle" as const,
            }));
          }
          return request.pendingSpawnCallIds.map((id) => ({
            childId: "child-" + id,
            spawnCallId: id,
            role: "Reviewer",
            status: "idle" as const,
          }));
        }),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    const batch = yield* Deferred.make<void>();
    let starts = 0;
    yield* monitor
      .run(
        () => true,
        () => {
          starts++;
          return starts === 64
            ? Deferred.succeed(batch, undefined).pipe(Effect.asVoid)
            : Effect.void;
        },
      )
      .pipe(Effect.forkScoped());
    yield* Deferred.await(batch);
    yield* TestClock.adjust("4 seconds");
    yield* Deferred.await(reconciled);
    // The explicit starts yielded 64 distinct idle children. The 65th native
    // operation is unconfirmed for this lifetime even though the work count is zero.
    assert.isFalse(monitor.mayHaveWork());
    assert.isTrue(monitor.blocksAutomaticReap());
    assert.isFalse(yield* monitor.confirmIdle(() => true));
  }),
);
