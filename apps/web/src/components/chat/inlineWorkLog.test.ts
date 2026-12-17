import {
  EventId,
  MessageId,
  ThreadId,
  TurnId,
  type WorkLogRangeSummary,
} from "@cafecode/contracts";
import { describe, expect, it } from "vitest";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import {
  checkedWorkSummaries,
  placeWorkSlots,
  planWorkSlots,
  workEntryFailed,
  workPreview,
} from "./inlineWorkLog";

const turnId = TurnId.make("bounded-turn");
const threadId = ThreadId.make("bounded-thread");
const time = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
function message(n: number): MessagesTimelineRow {
  const id = MessageId.make("msg-" + n);
  return {
    kind: "message",
    id,
    createdAt: time(n),
    message: {
      id,
      turnId,
      role: n === 0 ? "user" : "assistant",
      text: "Progress",
      createdAt: time(n),
      streaming: false,
    },
    durationStart: time(n),
    completionSummary: null,
    showAssistantCopyButton: false,
  };
}
function summary(start: number | null, end: number | null, n: number): WorkLogRangeSummary {
  return {
    turnId,
    workRange: {
      startAt: start === null ? null : time(start),
      endAt: end === null ? null : time(end),
    },
    totalCount: 1,
    failedCount: 0,
    preview: [
      {
        id: EventId.make("op-" + n),
        createdAt: time(n),
        kind: "tool.completed",
        label: "Checked status",
        failed: false,
      },
    ],
  };
}
const past: MessagesTimelineRow = {
  kind: "historical-work",
  id: "older",
  turnId,
  createdAt: time(0),
  summary: { turnId, isHistoricalTurn: true, snapshotEntryCount: 0, previewEntries: [] },
};
describe("chronological history", () => {
  it("replaces a historical disclosure only after the whole turn is covered, preserving empty gaps", () => {
    const rows = [message(0), past, message(5), message(10), message(15)];
    const plans = planWorkSlots(rows);
    const slots = plans[0]!.slots;
    const receipts = new Map([[slots[0]!.key, summary(null, 5, 1)]]);
    expect(placeWorkSlots(rows, plans, receipts)).toEqual(rows);
    receipts.set(slots[1]!.key, { ...summary(5, 10, 6), totalCount: 0, preview: [] });
    receipts.set(slots[2]!.key, summary(10, 15, 10));
    receipts.set(slots[3]!.key, summary(15, null, 18));
    expect(
      placeWorkSlots(rows, plans, receipts).map((row) =>
        row.kind === "work" ? row.workSummary?.preview[0]?.id : row.id,
      ),
    ).toEqual(["msg-0", "op-1", "msg-5", "msg-10", "op-10", "msg-15", "op-18"]);
  });
  it("retains verified cards while a new boundary is awaiting a presence check", () => {
    const rows = [message(0), message(5), message(10)];
    const plans = planWorkSlots(rows, turnId);
    const receipts = new Map([[plans[0]!.slots[0]!.key, summary(null, 5, 2)]]);
    expect(placeWorkSlots(rows, plans, receipts).map((row) => row.kind)).toEqual([
      "message",
      "work",
      "message",
      "message",
    ]);
  });
  it("rejects a foreign or malformed preview instead of reusing its count or details", () => {
    const first = summary(null, 5, 2);
    const receipt = {
      threadId,
      turnIdsWithWorkLog: [turnId],
      workRangeVersion: 1 as const,
      workSummaries: [first],
    };
    expect(checkedWorkSummaries(receipt, threadId, [first])).toEqual([first]);
    for (const value of [
      { ...receipt, threadId: ThreadId.make("other") },
      { ...receipt, workSummaries: [{ ...first, turnId: TurnId.make("other") }] },
      { ...receipt, workSummaries: [summary(null, 5, 5)] },
      { ...receipt, workSummaries: [summary(null, 6, 2)] },
      { ...receipt, workSummaries: [{ ...first, totalCount: 3 }] },
    ])
      expect(checkedWorkSummaries(value, threadId, [first])).toBeUndefined();
  });
  it("counts newly received commands once while the older prefix leaves the live store", () => {
    const before = summary(null, null, 42);
    const live = (n: number) => ({
      id: "op-" + n,
      turnId,
      label: "Command",
      tone: "tool" as const,
      createdAt: time(n),
    });
    const current = [live(42), { ...live(43), failed: true }];
    const receipt = { ...before, totalCount: 91 };
    const primary = new Set<string>();
    expect(workPreview(receipt, current, primary)).toMatchObject({ total: 92, failed: 1 });
    expect(workPreview(receipt, current.slice(1), primary)).toMatchObject({ total: 92, failed: 1 });
    expect(workPreview(receipt, current, primary).entries.map((row) => row.id)).toEqual([
      "op-42",
      "op-43",
    ]);
  });
  it("keeps the legacy reader when message order cannot define safe half-open intervals", () => {
    expect(planWorkSlots([message(0), past, message(10), message(5)])).toEqual([]);
  });
  it("counts failed Codex MCP actions as failed work entries", () => {
    expect(
      workEntryFailed({
        id: "video-failed",
        turnId,
        label: "MCP tool call",
        tone: "tool",
        createdAt: time(1),
        codexMcp: { action: "video_audio", icon: "audio", state: "failed" },
      }),
    ).toBe(true);
    expect(
      workEntryFailed({
        id: "video-ok",
        turnId,
        label: "MCP tool call",
        tone: "tool",
        createdAt: time(2),
        codexMcp: { action: "video_audio", icon: "audio", state: "completed" },
      }),
    ).toBe(false);
  });
});
