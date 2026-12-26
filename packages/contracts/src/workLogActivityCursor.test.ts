import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";

import {
  OrchestrationThreadActivityCursor,
  OrchestrationThreadTurnActivityPage,
  OrchestrationThreadTurnActivityPageInput,
  OrchestrationThreadTurnWorkLogPresenceInput,
  THREAD_DETAIL_ACTIVITY_WINDOW_LIMIT,
  THREAD_TURN_ACTIVITY_PAGE_MAX_LIMIT,
  WORK_LOG_PREVIEW_DETAIL_MAX_LENGTH,
  WorkLogPreviewItem,
} from "./orchestration.ts";

const before = {
  sequence: 501,
  createdAt: "2026-10-11T00:00:00.000Z",
  activityId: "activity-boundary",
};
const request = { threadId: "thread", turnId: "turn", offset: 0, limit: 50 };
const decodePageInput = Schema.decodeUnknownSync(OrchestrationThreadTurnActivityPageInput);
const decodePage = Schema.decodeUnknownSync(OrchestrationThreadTurnActivityPage);
const decodeCursor = Schema.decodeUnknownSync(OrchestrationThreadActivityCursor);
const decodePresence = Schema.decodeUnknownSync(OrchestrationThreadTurnWorkLogPresenceInput);

describe("bounded earlier work-log contracts", () => {
  it("restricts start-receipt exclusions to cursor reads and preserves the explicit echo", () => {
    for (const excludeTurnStartAck of [true, false]) {
      const input = decodePageInput({ ...request, before, excludeTurnStartAck });
      expect(decodePage({ ...input, totalCount: 0, activities: [] }).excludeTurnStartAck).toBe(
        excludeTurnStartAck,
      );
      expect(
        decodePresence({ threadId: "thread", turnIds: ["turn"], before, excludeTurnStartAck })
          .excludeTurnStartAck,
      ).toBe(excludeTurnStartAck);
      expect(() => decodePageInput({ ...request, excludeTurnStartAck })).toThrow();
      expect(() =>
        decodePresence({ threadId: "thread", turnIds: ["turn"], excludeTurnStartAck }),
      ).toThrow();
    }
    expect(() => decodePageInput({ ...request, before, excludeTurnStartAck: "true" })).toThrow();
  });

  it("preserves offset readers and admits an echoed exclusive ordering cursor", () => {
    expect(decodePageInput(request)).toEqual(request);
    const input = decodePageInput({
      ...request,
      before,
    });
    expect(input.before).toEqual(before);
    expect(
      decodePage({
        ...input,
        totalCount: 500,
        activities: [],
      }).before,
    ).toEqual(before);
    expect(THREAD_DETAIL_ACTIVITY_WINDOW_LIMIT).toBe(500);
  });

  it("allows null legacy sequence and rejects offset arithmetic in keyset mode", () => {
    expect(decodeCursor({ ...before, sequence: null })).toEqual({ ...before, sequence: null });
    expect(() =>
      decodePageInput({
        ...request,
        before,
        offset: 1,
      }),
    ).toThrow();
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects an unsafe cursor sequence %s",
    (sequence) => {
      expect(() => decodeCursor({ ...before, sequence })).toThrow();
    },
  );

  it.each([
    { createdAt: "" },
    { createdAt: "x".repeat(129) },
    { createdAt: "2026-10-11\u0000" },
    { activityId: "" },
    { activityId: "x".repeat(4_097) },
    { activityId: "activity\u202Eother" },
    { sequence: undefined },
  ])("rejects malformed bounded tuple %j", (malformed) => {
    expect(() => decodeCursor({ ...before, ...malformed })).toThrow();
  });

  it("keeps presence batches unbounded by a cursor and cursor presence singleton-only", () => {
    expect(decodePresence({ threadId: "thread", turnIds: ["turn", "older"] }).turnIds).toHaveLength(
      2,
    );
    expect(decodePresence({ threadId: "thread", turnIds: ["turn"], before }).before).toEqual(
      before,
    );
    expect(() =>
      decodePresence({ threadId: "thread", turnIds: ["turn", "older"], before }),
    ).toThrow();
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects malformed remaining count %s",
    (totalCount) => {
      expect(() =>
        decodePage({
          ...request,
          before,
          totalCount,
          activities: [],
        }),
      ).toThrow();
    },
  );

  it("retains the existing page cap in either mode", () => {
    for (const bound of [undefined, before]) {
      expect(() =>
        decodePageInput({
          ...request,
          ...(bound === undefined ? {} : { before: bound }),
          limit: THREAD_TURN_ACTIVITY_PAGE_MAX_LIMIT + 1,
        }),
      ).toThrow();
    }
  });

  it("bounds retained-inline exclusions to exact cursor reads and echoes them on pages", () => {
    const excludeActivityIds = ["retained-settings", "retained-live-work"];
    const input = decodePageInput({ ...request, before, excludeActivityIds });
    expect(input.excludeActivityIds).toEqual(excludeActivityIds);
    expect(decodePage({ ...input, totalCount: 0, activities: [] }).excludeActivityIds).toEqual(
      excludeActivityIds,
    );
    expect(
      decodePresence({ threadId: "thread", turnIds: ["turn"], before, excludeActivityIds })
        .excludeActivityIds,
    ).toEqual(excludeActivityIds);
    for (const invalidIds of [
      [""],
      ["bad\u0000id"],
      Array(THREAD_TURN_ACTIVITY_PAGE_MAX_LIMIT + 1).fill("id"),
    ]) {
      expect(() =>
        decodePageInput({ ...request, before, excludeActivityIds: invalidIds }),
      ).toThrow();
      expect(() =>
        decodePresence({
          threadId: "thread",
          turnIds: ["turn"],
          before,
          excludeActivityIds: invalidIds,
        }),
      ).toThrow();
    }
    expect(() => decodePageInput({ ...request, excludeActivityIds })).toThrow();
    expect(() =>
      decodePresence({ threadId: "thread", turnIds: ["turn"], excludeActivityIds }),
    ).toThrow();
  });

  it("bounds operation exclusions to exact earlier-turn reads and echoes their complete identity", () => {
    const excludeOperations = [
      { kind: "tool", id: "native-tool" },
      { kind: "summary", id: "native-tool" },
    ];
    const input = decodePageInput({ ...request, before, excludeOperations });
    expect(decodePage({ ...input, totalCount: 0, activities: [] }).excludeOperations).toEqual(
      excludeOperations,
    );
    expect(
      decodePresence({ threadId: "thread", turnIds: ["turn"], before, excludeOperations })
        .excludeOperations,
    ).toEqual(excludeOperations);
    for (const invalid of [
      [{ kind: "unknown", id: "native-tool" }],
      [{ kind: "tool", id: "" }],
      [{ kind: "tool", id: "bad\u0000id" }],
      [{ kind: "tool", id: "x".repeat(4_097) }],
      Array(THREAD_TURN_ACTIVITY_PAGE_MAX_LIMIT + 1).fill({ kind: "tool", id: "native-tool" }),
    ]) {
      expect(() => decodePageInput({ ...request, before, excludeOperations: invalid })).toThrow();
      expect(() =>
        decodePresence({
          threadId: "thread",
          turnIds: ["turn"],
          before,
          excludeOperations: invalid,
        }),
      ).toThrow();
    }
    expect(() => decodePageInput({ ...request, excludeOperations })).toThrow();
    expect(() =>
      decodePresence({ threadId: "thread", turnIds: ["turn"], excludeOperations }),
    ).toThrow();
    expect(() =>
      decodePresence({ threadId: "thread", turnIds: ["turn", "other"], before, excludeOperations }),
    ).toThrow();
  });
});

describe("message-bounded work-log requests", () => {
  const workRange = { startAt: before.createdAt, endAt: "2026-10-11T00:00:02.000Z" };
  const range = { turnId: request.turnId, workRange };
  const batch = { threadId: request.threadId, turnIds: [request.turnId], workRanges: [range] };

  it("keeps offset and range echoes independent of sequence cursors and exclusions", () => {
    const input = decodePageInput({ ...request, offset: 5, workRange });
    const page = { ...input, totalCount: 5, failedCount: 2, activities: [] };
    expect(decodePage(page)).toEqual(page);
    expect(() => decodePage({ ...page, failedCount: 6 })).toThrow();
    expect(decodePresence(batch)).toEqual(batch);
    for (const mixed of [
      { before },
      { excludeOperations: [] },
      { excludeActivityIds: [] },
      { excludeTurnStartAck: false },
    ]) {
      expect(() => decodePageInput({ ...request, workRange, ...mixed })).toThrow();
      expect(() => decodePresence({ ...batch, ...mixed })).toThrow();
    }
  });

  it("restricts failedOnly to workRange pages and bounds returned rows to failedCount", () => {
    const activity = {
      id: "failed-row-1",
      tone: "error" as const,
      kind: "tool.completed",
      summary: "Command failed",
      payload: {},
      turnId: request.turnId,
      sequence: 1,
      createdAt: before.createdAt,
    };
    const input = decodePageInput({ ...request, workRange, failedOnly: true });
    expect(input.failedOnly).toBe(true);
    expect(
      decodePage({ ...input, totalCount: 5, failedCount: 1, activities: [activity] }),
    ).toMatchObject({ failedOnly: true, failedCount: 1 });
    expect(
      decodePage({
        ...input,
        failedOnly: false,
        totalCount: 5,
        failedCount: 0,
        activities: [activity],
      }).failedOnly,
    ).toBe(false);
    expect(() =>
      decodePage({
        ...input,
        totalCount: 5,
        failedCount: 1,
        activities: [activity, { ...activity, id: "failed-row-2", sequence: 2 }],
      }),
    ).toThrow();
    expect(() => decodePageInput({ ...request, failedOnly: true })).toThrow();
    expect(() => decodePageInput({ ...request, before, failedOnly: true })).toThrow();
    expect(() =>
      decodePage({ ...request, totalCount: 1, activities: [], failedOnly: true }),
    ).toThrow();
  });

  it("lets a preview row name its work in one bounded, inert line", () => {
    const isPreviewItem = Schema.is(WorkLogPreviewItem);
    const older = {
      id: "completed-receipt",
      createdAt: before.createdAt,
      kind: "tool.completed",
      failed: false,
      label: "Command run",
    };
    const named = {
      ...older,
      toolCallId: "toolu_1",
      itemType: "command_execution",
      toolName: "Bash",
      detail: "git status --short",
    };
    for (const item of [older, named, { ...named, itemType: "added_by_a_newer_server" }])
      expect(isPreviewItem(item), JSON.stringify(item)).toBe(true);
    const web = { ...older, itemType: "web_search", webAction: "findInPage" };
    expect(isPreviewItem(web)).toBe(true);
    expect(isPreviewItem({ ...web, webAction: "unrecognized" })).toBe(false);
    expect(isPreviewItem({ ...web, kind: "task.completed" })).toBe(false);
    for (const unsafe of [
      { webAction: "openPage" },
      { detail: "first line\nsecond line" },
      { detail: "safe\u202Eunsafe" },
      { detail: "x".repeat(WORK_LOG_PREVIEW_DETAIL_MAX_LENGTH + 1) },
      { toolName: "not a tool name" },
      // Each identity belongs to one kind of work only.
      { kind: "reasoning.summary" },
      { operationId: "toolu_1" },
    ])
      expect(isPreviewItem({ ...named, ...unsafe }), JSON.stringify(unsafe)).toBe(false);
  });

  it("rejects invalid range dates, oversized batches and undeclared turns", () => {
    for (const startAt of [
      "2026-02-30T00:00:00.000Z",
      "2026-10-11",
      workRange.endAt,
      "2026-10-12T00:00:00.000Z",
    ]) {
      expect(() => decodePageInput({ ...request, workRange: { ...workRange, startAt } })).toThrow();
    }
    expect(() => decodePresence({ ...batch, turnIds: ["other"] })).toThrow();
    expect(() => decodePresence({ ...batch, workRanges: [] })).toThrow();
    expect(() => decodePresence({ ...batch, workRanges: Array(25).fill(range) })).toThrow();
    expect(decodePresence({ ...batch, workRanges: Array(24).fill(range) }).workRanges).toHaveLength(
      24,
    );
  });
});
