import {
  EventId,
  MessageId,
  ThreadId,
  TurnId,
  type OrchestrationThreadActivity,
  type WorkLogPreviewItem,
  type WorkLogRangeSummary,
} from "@cafecode/contracts";
import { describe, expect, it } from "vitest";
import { deriveWorkLogEntries, workLogDisplayToolTitle } from "../../session-logic";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import {
  checkedWorkSummaries,
  groupComputerUseEntries,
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
  it("names saved native web actions without guessing from old labels or punctuation", () => {
    const receipt = summary(0, 10, 1);
    const cases = [
      { webAction: "findInPage", detail: "1G+1U" },
      { webAction: "openPage", detail: "https://example.com/guide" },
      { webAction: "browse" },
      { webAction: "search", detail: "'quoted query'" },
      { webAction: "findInPage", failed: true },
      { detail: "'older server'" },
    ] satisfies Partial<WorkLogPreviewItem>[];
    const preview: WorkLogPreviewItem[] = [];
    for (const [index, fields] of cases.entries()) {
      preview.push({
        ...receipt.preview[0]!,
        id: EventId.make(`web-${index}`),
        createdAt: time(index + 1),
        itemType: "web_search",
        label: "Web search",
        ...fields,
      });
    }
    const { entries } = workPreview(
      { ...receipt, totalCount: preview.length, failedCount: 1, preview },
      [],
      new Set(),
    );
    expect(entries.map((entry) => workLogDisplayToolTitle(entry) ?? entry.label)).toEqual([
      "Searched the page",
      "Opened web page",
      "Browsed the web",
      "Searched the web",
      "Find in page",
      "Web search",
    ]);
    expect(entries[0]?.webAction?.preview).toBe("1G+1U");
  });

  it("folds adjacent, identical computer calls at display time without swallowing failures or turn boundaries", () => {
    const item = {
      ...summary(0, 10, 1).preview[0]!,
      itemType: "mcp_tool_call",
      toolName: "cua_repl.js",
      detail: "Inspecting the window",
    };
    const saved = workPreview({ ...summary(0, 10, 1), preview: [item] }, [], new Set());
    const entry = saved.entries[0]!;
    expect(entry.codexMcp).toMatchObject({
      action: "computer_use",
      state: "completed",
      preview: item.detail,
    });
    const entries = [
      entry,
      { ...entry, id: "second" },
      { ...entry, failed: true },
      entry,
      { ...entry, turnId: TurnId.make("elsewhere") },
      { ...entry, codexMcp: { ...entry.codexMcp!, state: "running" as const } },
    ];
    expect(groupComputerUseEntries(entries).map((row) => row.count)).toEqual([2, 1, 1, 1, 1]);
    expect(entries).toHaveLength(6);
    const old = workPreview(
      { ...summary(0, 10, 1), preview: [{ ...item, detail: "cua_repl.js" }] },
      [],
      new Set(),
    );
    expect(old.entries[0]?.codexMcp?.preview).toBeUndefined();
  });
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
  it("counts a public summary shown above its card only once, however long the card is", () => {
    const summaryRow = {
      kind: "provider-summary",
      id: "provider-summary:above",
      createdAt: time(5),
      turnId,
      operationKey: JSON.stringify([turnId, "above"]),
      summary: {
        provider: "claudeAgent",
        text: "Comparing",
        status: "completed",
        truncated: false,
      },
    } satisfies MessagesTimelineRow;
    const rows = [message(0), summaryRow];
    const plans = planWorkSlots(rows, turnId);
    const above: WorkLogPreviewItem = {
      id: EventId.make("above-receipt"),
      createdAt: time(5),
      kind: "reasoning.summary",
      operationId: "above",
      label: "Claude summary",
      failed: false,
    };
    const tools = Array.from({ length: 9 }, (_, n) => summary(5, null, 6 + n).preview[0]!);
    for (const count of [3, 6, 9]) {
      const receipt = {
        ...summary(5, null, 6),
        totalCount: count + 1,
        preview: [above, ...tools.slice(0, count)].slice(-6),
      };
      const card = placeWorkSlots(rows, plans, new Map([[plans[0]!.slots[1]!.key, receipt]])).find(
        (row) => row.kind === "work",
      )!;
      const shown = workPreview(
        card.workSummary,
        [],
        new Set([summaryRow.operationKey]),
        card.summaryAbove,
      );
      expect(shown.total).toBe(count);
      expect(shown.entries).toHaveLength(Math.min(count, 6));
    }
  });
  it("keeps the legacy reader when message order cannot define safe half-open intervals", () => {
    expect(planWorkSlots([message(0), past, message(10), message(5)])).toEqual([]);
  });
  it("uses neutral titles on saved diagnostic and task rows without losing failure evidence", () => {
    const receipt = summary(null, null, 1);
    const preview = [
      { ...receipt.preview[0]!, kind: "runtime.error", label: "Provider error", failed: true },
      {
        ...receipt.preview[0]!,
        id: EventId.make("task"),
        kind: "task.completed",
        label: "Task failed",
        detail: "Command failed",
        failed: true,
      },
    ];
    const saved = workPreview(
      { ...receipt, preview, totalCount: 2, failedCount: 2 },
      [],
      new Set(),
    );
    expect(saved.entries.map((entry) => entry.displayLabel)).toEqual([
      "Provider diagnostic",
      "Ran task",
    ]);
    expect(saved.entries.every(workEntryFailed)).toBe(true);
    expect(saved.failed).toBe(2);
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

/** The first and the last receipt Claude saves for one command. */
function claudeCommand(n: number): [OrchestrationThreadActivity, OrchestrationThreadActivity] {
  const receipt = (kind: "tool.started" | "tool.completed", at: number) => ({
    id: EventId.make(`${kind}-${n}`),
    turnId,
    sequence: at,
    createdAt: time(at),
    tone: "tool" as const,
    kind,
    summary: kind === "tool.started" ? "Command run started" : "Command run",
    payload: {
      itemId: `toolu_${n}`,
      itemType: "command_execution",
      status: kind === "tool.started" ? "inProgress" : "completed",
      data: {
        toolName: "Bash",
        commandInspectionVersion: 1,
        inspectionProvider: "claudeAgent",
        input: { command: `echo ${n}`, description: `Print ${n}` },
      },
    },
  });
  return [receipt("tool.started", n * 2), receipt("tool.completed", n * 2 + 1)];
}
/** The server names a command by its newest receipt. */
const savedCommand = (n: number, extra: Partial<WorkLogPreviewItem> = {}): WorkLogPreviewItem => ({
  id: EventId.make(`tool.completed-${n}`),
  createdAt: time(n * 2 + 1),
  kind: "tool.completed",
  label: "Command run",
  failed: false,
  toolCallId: `toolu_${n}`,
  itemType: "command_execution",
  toolName: "Bash",
  detail: `Print ${n}`,
  ...extra,
});
const cardSummary = (totalCount: number, preview: readonly WorkLogPreviewItem[]) => ({
  ...summary(null, null, 0),
  totalCount,
  preview,
});
const liveCommands = (numbers: readonly number[]) =>
  deriveWorkLogEntries(numbers.flatMap(claudeCommand), turnId);
/** Servers from before saved rows had text send only these fields. */
const fromOlderServer = ({ id, createdAt, kind, label, failed }: WorkLogPreviewItem) => ({
  id,
  createdAt,
  kind,
  label,
  failed,
});

describe("collapsed card rows", () => {
  const none = new Set<string>();

  it("keeps a live Claude command instead of replacing it with its completed receipt", () => {
    const live = liveCommands([1, 2]);
    const shown = workPreview(cardSummary(2, [savedCommand(1), savedCommand(2)]), live, none);
    expect(shown.entries).toEqual(live);
    expect(shown.entries.map((entry) => entry.commandInspection?.command)).toEqual([
      "echo 1",
      "echo 2",
    ]);
    expect(shown.total).toBe(2);
  });

  it("names commands which left the live window beside those still in it", () => {
    const shown = workPreview(
      cardSummary(
        9,
        [4, 5, 6, 7, 8, 9].map((n) => savedCommand(n)),
      ),
      liveCommands([9]),
      none,
    );
    expect(
      shown.entries.map((entry) => entry.commandInspection?.description ?? entry.detail),
    ).toEqual(["Print 4", "Print 5", "Print 6", "Print 7", "Print 8", "Print 9"]);
    expect(shown.total).toBe(9);
    expect(shown.entries[0]).toEqual({
      id: "tool.completed-4",
      turnId,
      createdAt: time(9),
      label: "Command run",
      detail: "Print 4",
      itemType: "command_execution",
      tone: "tool",
      savedPreview: true,
    });
    expect(shown.entries.at(-1)?.savedPreview).toBeUndefined();
  });

  it("does not repeat live commands when an older server sends no tool identity", () => {
    const live = liveCommands([1, 2, 3]);
    const items = [1, 2, 3].map((n) => fromOlderServer(savedCommand(n)));
    expect(workPreview(cardSummary(3, items), live, none).entries).toEqual(live);
    // One command left the window. Only the oldest row can be that one.
    const shown = workPreview(cardSummary(3, items), live.slice(1), none);
    expect(shown.entries.map((entry) => entry.id)).toEqual([
      "tool.completed-1",
      "tool.started-2",
      "tool.started-3",
    ]);
  });

  it("names other saved work the way its live row does", () => {
    const [cafe, failed, task] = workPreview(
      cardSummary(3, [
        savedCommand(1, {
          itemType: "mcp_tool_call",
          label: "MCP tool call",
          toolName: "mcp__cafe-code-802e6dc8cf484d81__get_thread",
          detail: 'mcp__cafe-code-802e6dc8cf484d81__get_thread: {"threadId":"a"}',
        }),
        savedCommand(2, { failed: true }),
        savedCommand(3, { kind: "task.completed", label: "Task completed", itemType: undefined }),
      ]),
      [],
      none,
    ).entries;
    expect(cafe?.cafeMcp).toEqual({ tool: "get_thread", state: "completed" });
    expect(failed).toMatchObject({ failed: true, tone: "tool", detail: "Print 2" });
    expect(workEntryFailed(failed!)).toBe(true);
    // A task's own words are its title, so they never repeat as its detail.
    expect(task).toMatchObject({ label: "Print 3", tone: "info" });
    expect(task?.detail).toBeUndefined();
  });
});
