import {
  EventId,
  ThreadId,
  TurnId,
  type OrchestrationThreadActivity,
  type OrchestrationThreadTurnActivityPage,
} from "@cafecode/contracts";
import { describe, expect, it } from "vitest";
import { deriveWorkLogEntries, type WorkLogEntry } from "../../session-logic";
import {
  appendWorkLogRangePage,
  mergeWorkLogRangeEntries,
  nextWorkLogRangeBatch,
  readWorkLogRangeBatch,
  validateWorkLogRangePage,
  workLogLiveSuffix,
  type WorkLogRangeHistory,
  type WorkLogRangeRequest,
} from "./WorkLogRangeReader.logic";

const threadId = ThreadId.make("thread");
const turnId = TurnId.make("turn");
const time = (i: number) => new Date(Date.UTC(2026, 1, 1, 0, 0, i)).toISOString();

function activity(
  i: number,
  overrides: Partial<OrchestrationThreadActivity> = {},
): OrchestrationThreadActivity {
  return {
    id: EventId.make(`row-${i}`),
    turnId,
    sequence: i,
    createdAt: time(i),
    tone: "tool",
    kind: "tool.completed",
    summary: "Same label",
    payload: {},
    ...overrides,
  };
}

const request: WorkLogRangeRequest = {
  threadId,
  turnId,
  workRange: { startAt: time(0), endAt: null },
  offset: 0,
  limit: 50,
};

// The server takes newest-first offsets but returns each batch in chronological
// order. Its total comes from the same read transaction as the selected rows.
function page(totalCount: number, input = request): OrchestrationThreadTurnActivityPage {
  const end = Math.max(0, totalCount - input.offset);
  const start = Math.max(0, end - input.limit);
  return {
    ...input,
    totalCount,
    failedCount: 0,
    activities: Array.from({ length: end - start }, (_, i) => activity(i + start)),
  };
}

describe("work card range binding", () => {
  it("requires the exact owner, echo, count, constraints and full expected page", () => {
    const result = page(83);
    expect(() => validateWorkLogRangePage(result, request)).not.toThrow();
    for (const invalid of [
      { threadId: ThreadId.make("other") },
      { turnId: TurnId.make("other") },
      { offset: 1 },
      { limit: 100 },
      { totalCount: Number.MAX_SAFE_INTEGER + 1 },
      { failedCount: 84 },
      { failedCount: undefined },
      { workRange: undefined },
      { workRange: { ...request.workRange, startAt: null } },
      { workRange: { ...request.workRange, endAt: time(100) } },
      { excludeActivityIds: [] },
      { excludeTurnStartAck: true },
      { failedOnly: true },
      { activities: result.activities.slice(1) },
      { activities: [...result.activities, activity(83)] },
    ]) {
      expect(() => validateWorkLogRangePage({ ...result, ...invalid }, request)).toThrow();
    }
  });

  it("enforces failedOnly echo and bounds page lengths against failedCount", () => {
    const failedRequest: WorkLogRangeRequest = {
      ...request,
      offset: 1,
      limit: 2,
      failedOnly: true,
    };
    const validFailedPage: OrchestrationThreadTurnActivityPage = {
      ...failedRequest,
      totalCount: 10,
      failedCount: 3,
      activities: [activity(1, { tone: "error" }), activity(2, { tone: "error" })],
    };
    expect(() => validateWorkLogRangePage(validFailedPage, failedRequest)).not.toThrow();
    for (const invalid of [
      { failedOnly: undefined },
      { failedOnly: false },
      { failedCount: 2 },
      { activities: [activity(1, { tone: "error" })] },
      {
        activities: [
          activity(1, { tone: "error" }),
          activity(2, { tone: "error" }),
          activity(3, { tone: "error" }),
        ],
      },
    ]) {
      expect(() =>
        validateWorkLogRangePage({ ...validFailedPage, ...invalid }, failedRequest),
      ).toThrow();
    }
  });

  it("enforces half-open times, unique operations, safe order and exact turn on every row", () => {
    const input = { ...request, workRange: { startAt: time(1), endAt: time(3) } };
    const check = (activities: OrchestrationThreadActivity[]) =>
      validateWorkLogRangePage({ ...page(activities.length, input), activities }, input);
    const command = { payload: { itemId: "command" } };
    expect(() => check([activity(1), activity(2)])).not.toThrow();
    expect(() => check([activity(1, { sequence: 20 }), activity(2)])).not.toThrow();
    for (const invalid of [
      [activity(0)],
      [activity(3)],
      [activity(1, { turnId: null })],
      [activity(1, { sequence: Number.MAX_SAFE_INTEGER + 1 })],
      [activity(1, { createdAt: time(1) + "!" })],
      [activity(1), activity(2, { id: activity(1).id })],
      [activity(2), activity(1)],
      [activity(1, command), activity(2, command)],
    ])
      expect(() => check(invalid)).toThrow();
  });

  it("orders tied legacy receipts before modern sequences with SQLite binary ids", () => {
    const { sequence: _sequence, ...legacy } = activity(1);
    const rows = ["a", "\uE000", "\u{10000}"].map((id) => ({ ...legacy, id: EventId.make(id) }));
    const result = { ...page(4), activities: [...rows, activity(1)] };
    expect(() => validateWorkLogRangePage(result, request)).not.toThrow();
    expect(() =>
      validateWorkLogRangePage(
        { ...result, activities: [...rows.reverse(), activity(1)] },
        request,
      ),
    ).toThrow();
  });
});

describe("rolling work card pages", () => {
  it("uses a sufficient live suffix locally and backfills a gap after eviction", () => {
    expect(nextWorkLogRangeBatch(null, 240, 190, 50)).toBeNull();
    expect(nextWorkLogRangeBatch(null, 240, 190, 49)).toEqual({ offset: 0, limit: 50 });
    const first = nextWorkLogRangeBatch(null, 240, 140, 80)!;
    expect(first).toEqual({ offset: 50, limit: 50 });
    const loaded = appendWorkLogRangePage(null, page(240, { ...request, ...first }), 240);
    expect(nextWorkLogRangeBatch(loaded, 245, 140, 55)).toBeNull();
    const backfill = nextWorkLogRangeBatch(loaded, 245, 140, 35)!;
    expect(backfill).toEqual({ offset: 35, limit: 20 });
    const filled = appendWorkLogRangePage(loaded, page(245, { ...request, ...backfill }), 245);
    expect(filled.rows.map((row) => row.sequence)).toEqual(
      Array.from({ length: 70 }, (_, i) => i + 140),
    );
    expect(nextWorkLogRangeBatch(filled, 245, 140, 35)).toBeNull();
  });

  it("fills only the remaining prefix after a live-to-saved transition between batches", () => {
    const recent = appendWorkLogRangePage(null, page(205, { ...request, offset: 50 }), 205);
    const prefix = nextWorkLogRangeBatch(recent, 205, 100, 50)!;
    expect(prefix).toEqual({ offset: 100, limit: 5 });
    const merged = appendWorkLogRangePage(recent, page(205, { ...request, ...prefix }), 205);
    expect(merged.start).toBe(100);
    expect(nextWorkLogRangeBatch(merged, 205, 100, 50)).toBeNull();
  });

  it("does not use a stale overlapping projection to fill newly observed rows", () => {
    const history = appendWorkLogRangePage(null, page(95), 95);
    const stale = deriveWorkLogEntries(page(95).activities, turnId);
    const current = deriveWorkLogEntries(page(98).activities, turnId);
    expect(workLogLiveSuffix(history, stale)).toBe(0);
    expect(workLogLiveSuffix(history, current)).toBe(3);
    expect(nextWorkLogRangeBatch(history, 98, 45, workLogLiveSuffix(history, stale))).toEqual({
      limit: 3,
      offset: 0,
    });
  });

  it("reaches the beginning past 1000 without skipping older rows or keeping an unbounded tail", () => {
    let history: WorkLogRangeHistory | null = null;
    const total = 1_131;
    for (let offset = 0; offset < total; offset += 50) {
      const start = Math.max(0, total - offset - 50);
      const batch = nextWorkLogRangeBatch(history, total, start, 0)!;
      expect(batch).toEqual({ offset, limit: 50 });
      history = appendWorkLogRangePage(history, page(total, { ...request, ...batch }), total);
      expect(history.rows.length).toBeLessThanOrEqual(1_000);
      expect(history.rows[0]?.sequence).toBe(start);
      expect(nextWorkLogRangeBatch(history, total, start, 0)).toBeNull();
    }
    expect(history?.rows.at(-1)?.sequence).toBe(999);
  });

  it("corrects for newer arrivals using the absolute earlier boundary, then stops on repeated drift", async () => {
    const earlier = { ...request, offset: 50 };
    const offsets: number[] = [];
    const result = await readWorkLogRangeBatch(
      earlier,
      60,
      async (input) => {
        offsets.push(input.offset);
        return page(115, input);
      },
      () => true,
    );
    expect(offsets).toEqual([50, 55]);
    expect(result?.activities[0]?.sequence).toBe(10);
    expect(result?.activities.at(-1)?.sequence).toBe(59);
    let count = 110;
    await expect(
      readWorkLogRangeBatch(
        earlier,
        60,
        async (input) => page(++count, input),
        () => true,
      ),
    ).rejects.toThrow();
    expect(count).toBe(112);
  });

  it("retires a late read before publication or offset correction", async () => {
    let active = true;
    let calls = 0;
    const result = await readWorkLogRangeBatch(
      { ...request, offset: 50 },
      50,
      async (input) => {
        calls++;
        active = false;
        return page(120, input);
      },
      () => active,
    );
    expect(result).toBeNull();
    expect(calls).toBe(1);
  });

  it("prefers live replacements by id or operation and keeps unrelated legacy rows with matching labels", () => {
    const saved = deriveWorkLogEntries(
      [activity(1), activity(2, { payload: { itemId: "operation" } }), activity(3), activity(4)],
      turnId,
    );
    const live: WorkLogEntry[] = [
      { ...saved[0]!, label: "Updated" },
      { ...saved[1]!, id: "replacement", createdAt: time(5), label: "Final" },
      { ...saved[3]!, turnId: TurnId.make("other"), label: "Other turn" },
    ];
    expect(mergeWorkLogRangeEntries(saved, live, turnId)).toEqual([
      live[0],
      saved[2],
      saved[3],
      live[1],
    ]);
  });

  it("pages and rebases offsets against failedCount in failedOnly mode", async () => {
    const failedPage = (
      failedCount: number,
      input: WorkLogRangeRequest,
    ): OrchestrationThreadTurnActivityPage => {
      const end = Math.max(0, failedCount - input.offset);
      const start = Math.max(0, end - input.limit);
      return {
        ...input,
        totalCount: 100,
        failedCount,
        failedOnly: true,
        activities: Array.from({ length: end - start }, (_, i) =>
          activity(i + start, { tone: "error" }),
        ),
      };
    };
    const firstReq: WorkLogRangeRequest = { ...request, offset: 0, limit: 2, failedOnly: true };
    const first = appendWorkLogRangePage(null, failedPage(5, firstReq), 5);
    expect(first.total).toBe(5);
    expect(first.start).toBe(3);
    expect(first.rows.map((row) => row.sequence)).toEqual([3, 4]);

    const earlierReq: WorkLogRangeRequest = { ...request, offset: 2, limit: 3, failedOnly: true };
    const offsets: number[] = [];
    const rebased = await readWorkLogRangeBatch(
      earlierReq,
      3,
      async (input) => {
        offsets.push(input.offset);
        return failedPage(6, input);
      },
      () => true,
    );
    expect(offsets).toEqual([2, 3]);
    expect(rebased?.activities.map((row) => row.sequence)).toEqual([0, 1, 2]);
  });
});
