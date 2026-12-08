import type { UsageStatsSnapshot } from "@cafecode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { makeUsageStatsStream } from "../ws.ts";

function makeSnapshot(overrides: Partial<UsageStatsSnapshot> = {}): UsageStatsSnapshot {
  return {
    totals: {
      generatingMs: 1_000,
      userMessages: 2,
      outputTokens: 100,
      inputTokens: 200,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      reasoningOutputTokens: 0,
    },
    today: {
      day: "2026-06-01",
      generatingMs: 500,
      userMessages: 1,
      outputTokens: 50,
      inputTokens: 100,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      reasoningOutputTokens: 0,
    },
    activeSessionCount: 0,
    collectionEnabled: true,
    asOfMs: 1_000,
    ...overrides,
  };
}

describe("makeUsageStatsStream", () => {
  it.effect(
    "suppresses duplicate idle frames and speeds up to 250ms while actively generating",
    () =>
      Effect.gen(function* () {
        let current = makeSnapshot({ asOfMs: 1_000, activeSessionCount: 0 });
        const received: UsageStatsSnapshot[] = [];

        const collector = yield* makeUsageStatsStream(
          Effect.sync(() => {
            current = { ...current, asOfMs: current.asOfMs + 100 };
            return current;
          }),
        ).pipe(
          Stream.take(4),
          Stream.runForEach((snapshot) =>
            Effect.sync(() => {
              received.push(snapshot);
            }),
          ),
          Effect.forkChild,
        );

        // Initial snapshot emits immediately.
        yield* Effect.yieldNow;
        expect(received).toHaveLength(1);

        // Staying idle for 3 seconds must not emit redundant frames even though asOfMs advances.
        yield* TestClock.adjust(Duration.seconds(3));
        expect(received).toHaveLength(1);

        // Transitioning to active emits on the next idle tick (1s), then ticks every 250ms.
        current = makeSnapshot({ asOfMs: 5_000, activeSessionCount: 1 });
        yield* TestClock.adjust(Duration.seconds(1));
        expect(received).toHaveLength(2);
        expect(received[1]?.activeSessionCount).toBe(1);

        yield* TestClock.adjust(Duration.millis(250));
        expect(received).toHaveLength(3);

        yield* TestClock.adjust(Duration.millis(250));
        expect(received).toHaveLength(4);

        yield* Fiber.join(collector);
      }),
  );
});
