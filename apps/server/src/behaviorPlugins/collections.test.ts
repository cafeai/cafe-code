import * as Schema from "effect/Schema";
import { expect, it } from "vitest";
import {
  CollectionSimulation,
  emptyCollection,
  reduceCollection,
  simulateCollection,
} from "./collections.ts";

const collection = {
  api: 1,
  id: "review",
  limit: 2,
  on: { completed: "upsert", interrupted: "ignore", error: "drop" },
  dismiss: "reviewed",
} as const;
const settle = (sequence: number, threadId = "alpha", turnId = "one") =>
  ({
    type: "turn.settled",
    sequence,
    threadId,
    turnId,
    outcome: "completed",
  }) as const;
const dismiss = {
  type: "command",
  id: "reviewed",
  threadId: "alpha",
  turnId: "one",
  rowSequence: 1,
} as const;

it("dismisses only the exact observed row, even when a recovered turn settles twice", () => {
  const first = reduceCollection(collection, emptyCollection, settle(1));
  const running = reduceCollection(collection, first, {
    type: "turn.reopened",
    sequence: 2,
    threadId: "alpha",
    turnId: "one",
  });
  expect(running.rows).toEqual([]);
  const recovered = reduceCollection(collection, running, settle(3));
  expect(reduceCollection(collection, recovered, dismiss)).toBe(recovered);
  expect(reduceCollection(collection, recovered, settle(1))).toBe(recovered);
  expect(reduceCollection(collection, recovered, { ...dismiss, rowSequence: 3, id: "other" })).toBe(
    recovered,
  );
  const applied = reduceCollection(collection, recovered, { ...dismiss, rowSequence: 3 });
  expect(applied).toMatchObject({ rows: [], cursor: 3 });
  expect(reduceCollection(collection, applied, settle(3))).toBe(applied);
  expect(first.rows[0]?.sequence).toBe(1);
});

it("uses the author's disposition for each outcome and counts evictions, gaps and replays separately", () => {
  const summary = simulateCollection({
    collection,
    inputs: [
      settle(1),
      settle(2, "beta"),
      settle(3, "alpha", "two"),
      { type: "turn.reopened", sequence: 4, threadId: "alpha", turnId: "one" },
      settle(6, "gamma"),
      { ...settle(7, "alpha"), outcome: "interrupted" },
      { ...settle(8, "gamma"), outcome: "error" },
      settle(8, "gamma"),
      dismiss,
    ],
  });
  expect(summary).toEqual({
    collection: "review",
    cursor: 8,
    rows: [{ threadId: "alpha", turnId: "two", sequence: 3, outcome: "completed" }],
    evictions: 1,
    gaps: 0,
    replays: 1,
    staleCommands: 1,
  });
  expect(
    simulateCollection({
      collection,
      inputs: [settle(1), { type: "gap", sequence: 6 }, settle(5)],
    }),
  ).toMatchObject({ cursor: 6, gaps: 1, rows: [], replays: 1 });
  expect(
    simulateCollection({
      collection: { ...collection, on: { ...collection.on, error: "upsert", completed: "drop" } },
      inputs: [settle(1), { ...settle(3, "beta"), outcome: "error" }],
    }).rows,
  ).toMatchObject([{ threadId: "beta", outcome: "error" }]);
});

it("bounds state across an extended stream without retaining old inputs", () => {
  const inputs = Array.from({ length: 1024 }, (_, i) => settle(i + 1, "thread-" + i));
  const result = simulateCollection({ collection: { ...collection, limit: 64 }, inputs });
  expect(result.evictions).toBe(960);
  expect(result.rows).toHaveLength(64);
  expect(result.rows[0]?.sequence).toBe(1024);
  expect(result.rows[63]?.sequence).toBe(961);
});

it("rejects unbounded rules, excess data, unknown commands and invalid cursors", () => {
  const decode = Schema.decodeUnknownSync(CollectionSimulation);
  for (const fixture of [
    { collection: { ...collection, limit: 65 }, inputs: [settle(1)] },
    { collection: { ...collection, limit: 0 }, inputs: [settle(1)] },
    { collection, inputs: [{ ...settle(1), prompt: "private" }] },
    { collection, inputs: [{ ...dismiss, id: "other" }] },
    { collection, inputs: [settle(0)] },
    { collection, inputs: [settle(Number.MAX_SAFE_INTEGER + 1)] },
    { collection, inputs: [settle(1, "\n")] },
    { collection, inputs: Array.from({ length: 1025 }, () => settle(1)) },
  ])
    expect(() => decode(fixture, { onExcessProperty: "error" })).toThrow();
});
