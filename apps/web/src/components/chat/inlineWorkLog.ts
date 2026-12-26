import {
  WorkLogRange,
  WorkLogRangeSummary,
  WORK_LOG_PREVIEW_LIMIT,
  isToolLifecycleItemType,
  type TurnId,
  type ThreadId,
  type OrchestrationThreadTurnWorkLogPresenceResult,
  type WorkLogPreviewItem,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { readCafeMcpInvocation } from "../../cafeMcpPresentation";
import { finalizeCodexMcpAction, readCodexMcpInvocation } from "../../codexMcpPresentation";
import { computerUseCaption } from "@cafecode/shared/toolActivity";
import { messageTimelineTurnId, type WorkLogEntry } from "../../session-logic";
import { workLogAttemptLabel } from "../../workLogPresentation";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

type WorkRow = Extract<MessagesTimelineRow, { kind: "work" }>;
type SavedRow = Extract<MessagesTimelineRow, { kind: "historical-work" }>;

export type WorkSlot = {
  readonly turnId: TurnId;
  readonly workRange: WorkLogRange;
  /** The stable React owner is the preceding message, never an evictable tool. */
  readonly id: string;
  readonly key: string;
  readonly insertAt: number;
  readonly live: WorkRow | undefined;
  /** This interval starts at a public summary with its own row above the card. */
  readonly summaryAbove: boolean;
};

type TurnLayout = {
  readonly current: boolean;
  readonly saved: SavedRow | undefined;
  readonly slots: WorkSlot[];
};

const isRange = Schema.is(WorkLogRange);
const isSummary = Schema.is(WorkLogRangeSummary);

export function workAnchorTurnId(row: MessagesTimelineRow) {
  if (row.kind === "proposed-plan") return row.proposedPlan.turnId;
  if (row.kind === "visualization") return row.visualization.turnId;
  return row.kind === "message"
    ? messageTimelineTurnId(row.message)
    : row.kind === "historical-work" ||
        row.kind === "provider-summary" ||
        row.kind === "subagent-limit-warning" ||
        row.kind === "question-resolution"
      ? row.turnId
      : null;
}

/**
 * Partition the *displayed* transcript, after ACP fragment repair. The first
 * interval also owns work predating the first local user receipt (clock skew).
 * Ties follow the timeline's message-first ordering. With no reliable turn or
 * a noncanonical clock, leave the existing bounded cursor reader in place.
 */
export function planWorkSlots(
  rows: readonly MessagesTimelineRow[],
  windowTurn?: TurnId,
): TurnLayout[] {
  const groups = new Map<
    TurnId,
    {
      saved?: SavedRow;
      anchors: number[];
      live: number[];
      ambiguous?: boolean;
    }
  >();
  function group(id: TurnId) {
    let g = groups.get(id);
    if (!g) {
      g = { anchors: [], live: [] };
      groups.set(id, g);
    }
    return g;
  }
  for (const [i, row] of rows.entries()) {
    const turnId = workAnchorTurnId(row);
    if (row.kind === "historical-work") group(row.turnId).saved = row;
    else if (turnId) group(turnId).anchors.push(i);
    else if (row.kind === "work") {
      const ids = new Set(row.groupedEntries.map((entry) => entry.turnId));
      for (const id of ids) {
        if (!id) continue;
        if (ids.size > 1) group(id).ambiguous = true;
        else group(id).live.push(i);
      }
    }
  }
  const plans: TurnLayout[] = [];
  for (const [turnId, { saved, anchors, live, ambiguous }] of groups) {
    const currentTurn = turnId === windowTurn || saved?.summary.before !== undefined;
    if (ambiguous || !anchors.length || (!currentTurn && !saved && !live.length)) continue;
    const firstIndex = anchors[0]!;
    const first = rows[firstIndex]!;
    if (first.kind !== "message") continue;
    const hasUser = first.message.role === "user";
    // A historical turn can begin mid-reply at the retained message floor.
    // Without a user anchor its leading commands belong before that reply.
    const bounds = hasUser ? anchors.slice(1) : anchors;
    const slots: WorkSlot[] = [];
    let next = 0;
    for (let k = 0; k <= bounds.length; k++) {
      const left = k ? bounds[k - 1]! : hasUser ? firstIndex : firstIndex - 1;
      const right = bounds[k] ?? rows.length;
      const workRange = {
        startAt: k ? rows[left]!.createdAt : null,
        endAt: right < rows.length ? rows[right]!.createdAt : null,
      };
      if (!isRange(workRange)) break;
      const at = live[next];
      const row = at !== undefined && at < right ? rows[at] : undefined;
      const current = row?.kind === "work" ? row : undefined;
      if (current) {
        next++;
        // A visualization or proposal can also split a card. Never conflate
        // two existing cards or relocate entries across such a boundary.
        if (
          (live[next] ?? rows.length) < right ||
          current.groupedEntries.some(
            (entry) => !entry.subagent && !within(entry.createdAt, workRange),
          )
        )
          break;
      }
      const id = "work-block:" + JSON.stringify([turnId, k || hasUser ? rows[left]?.id : null]);
      slots.push({
        turnId,
        workRange,
        id,
        key: JSON.stringify([turnId, workRange.startAt, workRange.endAt]),
        insertAt: current ? at! : left + 1,
        live: current,
        summaryAbove: k > 0 && rows[left]!.kind === "provider-summary",
      });
    }
    if (slots.length === bounds.length + 1 && next === live.length)
      plans.push({ saved, slots, current: currentTurn });
  }
  return plans;
}

function within(time: string, range: WorkLogRange) {
  return (
    (range.startAt === null || time >= range.startAt) &&
    (range.endAt === null || time < range.endAt)
  );
}

/** Validate the complete ordered response before replacing any fallback row.
 * A saved older server may ignore additive inputs, so presence alone cannot
 * attest that it respected the requested thread, turn and message bounds. */
export function checkedWorkSummaries(
  response: OrchestrationThreadTurnWorkLogPresenceResult,
  threadId: ThreadId,
  requested: readonly Pick<WorkSlot, "turnId" | "workRange">[],
): readonly WorkLogRangeSummary[] | undefined {
  const summaries = response.workSummaries;
  if (
    response.workRangeVersion !== 1 ||
    response.threadId !== threadId ||
    !summaries ||
    summaries.length !== requested.length
  )
    return;
  const ids = new Set<string>();
  for (const [i, summary] of summaries.entries()) {
    const expected = requested[i]!;
    if (
      !isSummary(summary) ||
      summary.turnId !== expected.turnId ||
      summary.workRange.startAt !== expected.workRange.startAt ||
      summary.workRange.endAt !== expected.workRange.endAt ||
      !Number.isSafeInteger(summary.totalCount) ||
      summary.preview.length !== Math.min(summary.totalCount, WORK_LOG_PREVIEW_LIMIT)
    )
      return;
    let last = "";
    for (const item of summary.preview) {
      if (!within(item.createdAt, expected.workRange) || last > item.createdAt || ids.has(item.id))
        return;
      last = item.createdAt;
      ids.add(item.id);
    }
  }
  return summaries;
}

export function workEntryFailed(entry: WorkLogEntry) {
  return (
    entry.failed ||
    entry.tone === "error" ||
    entry.cafeMcp?.state === "failed" ||
    entry.webAction?.state === "failed" ||
    entry.codexMcp?.state === "failed" ||
    entry.commandInspection?.status === "failed" ||
    entry.providerDiagnostic?.summary.status === "error"
  );
}

// Fold only consecutive, successful calls with the same public description
// in one displayed turn. Preserve the individual receipts for paging, total
// counts, filters and the scroll reader. Never merge an in-flight action.
export function groupComputerUseEntries(entries: readonly WorkLogEntry[]) {
  const rows: { entry: WorkLogEntry; count: number }[] = [];
  for (const entry of entries) {
    const last = rows.at(-1);
    if (
      last &&
      entry.turnId &&
      last.entry.turnId === entry.turnId &&
      entry.codexMcp?.action === "computer_use" &&
      entry.codexMcp.state === "completed" &&
      last.entry.codexMcp?.action === "computer_use" &&
      last.entry.codexMcp.state === "completed" &&
      entry.codexMcp.preview === last.entry.codexMcp.preview &&
      !workEntryFailed(entry) &&
      !workEntryFailed(last.entry)
    ) {
      last.count++;
    } else {
      rows.push({ entry, count: 1 });
    }
  }
  return rows;
}

/** A live row can keep its first receipt's id while the server names the same
 * tool by its latest receipt. Match on the native tool or summary identity too,
 * so neither side mistakes one command for two. */
export function isSameWork(entry: WorkLogEntry, item: WorkLogPreviewItem): boolean {
  if (entry.id === item.id) return true;
  const id = item.operationId ?? item.toolCallId;
  return (
    id !== undefined &&
    entry.toolCallId === id &&
    (entry.publicSummary === undefined) === (item.operationId === undefined)
  );
}

/** Work outside the live window. A saved receipt names it but never grants
 * commands, detail actions, provider status, callbacks or replay authority. */
function savedWorkEntry(item: WorkLogPreviewItem, turnId: TurnId): WorkLogEntry {
  // A task's own text is its title, and a failed tool is still a tool, as in
  // a live row.
  const isTask = item.kind.startsWith("task.");
  const { itemType, toolName } = item;
  const cafeTool = readCafeMcpInvocation({ itemType, data: { toolName } })?.tool;
  const computer = readCodexMcpInvocation({ itemType, data: { toolName } });
  const caption = computer?.action === "computer_use" ? computerUseCaption(item.detail) : undefined;
  const state = item.failed ? "failed" : item.kind === "tool.completed" ? "completed" : "running";
  const attemptLabel = item.failed ? workLogAttemptLabel(item.kind) : undefined;
  return {
    id: item.id,
    turnId,
    createdAt: item.createdAt,
    label: (isTask && item.detail) || item.label,
    ...(attemptLabel ? { displayLabel: attemptLabel } : {}),
    ...(item.detail && !isTask ? { detail: item.detail } : {}),
    ...(itemType && isToolLifecycleItemType(itemType) ? { itemType } : {}),
    ...(itemType === "web_search" && item.webAction
      ? {
          webAction: {
            action: item.webAction,
            state,
            ...(item.detail ? { preview: item.detail } : {}),
          },
        }
      : {}),
    ...(cafeTool ? { cafeMcp: { tool: cafeTool, state } } : {}),
    ...(computer?.icon === "computer"
      ? {
          codexMcp: finalizeCodexMcpAction(
            { ...computer, ...(caption ? { preview: caption } : {}) },
            state,
          ),
        }
      : {}),
    ...(item.failed ? { failed: true } : {}),
    tone: item.kind.startsWith("tool.") ? "tool" : item.failed ? "error" : "info",
    savedPreview: true,
  };
}

/** The newest rows of one card: every live row, plus saved rows for work which
 * has left the live window or has not reached it yet. */
export function workPreview(
  summary: WorkLogRangeSummary | undefined,
  live: readonly WorkLogEntry[],
  primary: ReadonlySet<string>,
  summaryAbove = false,
) {
  if (!summary)
    return {
      entries: live.slice(-WORK_LOG_PREVIEW_LIMIT),
      total: live.length,
      failed: live.filter(workEntryFailed).length,
    };
  const saved = summary.preview.filter(
    ({ operationId }) =>
      operationId === undefined || !primary.has(JSON.stringify([summary.turnId, operationId])),
  );
  // While the next metadata read is in flight, the saved tail is a precise
  // join point. Older live receipts expiring must never decrement this total.
  const last = summary.preview.at(-1);
  const newer = last
    ? live
        .slice(live.findIndex((entry) => isSameWork(entry, last)) + 1)
        .filter(
          (entry) =>
            entry.createdAt >= last.createdAt &&
            !summary.preview.some((item) => isSameWork(entry, item)),
        )
    : live;
  // The server counts the summary above this card too, and in a longer card it
  // is older than the preview rows.
  const shownAbove = Math.max(summary.preview.length - saved.length, summaryAbove ? 1 : 0);
  const total = Math.max(live.length, summary.totalCount - shownAbove + newer.length);
  // An older server sends no tool identity, so its rows can look missing while
  // they are live. Never add more than the count leaves room for. Work leaves
  // the live window oldest first, so the oldest unmatched rows are the real gap.
  const missing = saved
    .filter((item) => !live.some((entry) => isSameWork(entry, item)))
    .slice(0, total - live.length);
  return {
    entries: (live.length >= WORK_LOG_PREVIEW_LIMIT
      ? live
      : [...missing.map((item) => savedWorkEntry(item, summary.turnId)), ...live].toSorted(
          (a, b) => (a.createdAt === b.createdAt ? 0 : a.createdAt < b.createdAt ? -1 : 1),
        )
    ).slice(-WORK_LOG_PREVIEW_LIMIT),
    total,
    failed: Math.max(
      live.filter(workEntryFailed).length,
      summary.failedCount + newer.filter(workEntryFailed).length,
    ),
  };
}

/** Replace a turn as a unit. A partially returned batch must never strand
 * the missing segments behind an already removed Earlier work disclosure. */
export function placeWorkSlots(
  rows: MessagesTimelineRow[],
  plans: readonly TurnLayout[],
  summaries: ReadonlyMap<string, WorkLogRangeSummary>,
): MessagesTimelineRow[] {
  const insertions = new Map<number, WorkRow[]>();
  const replaced = new Set<MessagesTimelineRow>();
  for (const { saved, slots, current } of plans) {
    const ready =
      (current || saved) &&
      slots.every((slot) => summaries.has(slot.key)) &&
      slots.some((slot) => summaries.get(slot.key)?.totalCount);
    if (ready && saved) {
      replaced.add(saved);
      // Historical subagents keep their own roster and authoritative state.
      if (saved.summary.subagentEntries?.length) {
        const index = rows.indexOf(saved);
        insertions.set(index, [
          ...(insertions.get(index) ?? []),
          {
            kind: "work",
            id: "work-roster:" + saved.turnId,
            createdAt: saved.createdAt,
            groupedEntries: [...saved.summary.subagentEntries],
          },
        ]);
      }
    }
    for (const slot of slots) {
      const summary = ready || current ? summaries.get(slot.key) : undefined;
      if (!slot.live && !summary?.totalCount) continue;
      if (slot.live) replaced.add(slot.live);
      const at = insertions.get(slot.insertAt) ?? [];
      at.push({
        kind: "work",
        id: slot.id,
        createdAt: slot.live?.createdAt ?? summary!.preview[0]!.createdAt,
        groupedEntries: slot.live?.groupedEntries ?? [],
        ...(summary ? { workSummary: summary } : {}),
        ...(slot.summaryAbove ? { summaryAbove: true } : {}),
      });
      insertions.set(slot.insertAt, at);
    }
  }
  if (!replaced.size && !insertions.size) return rows;
  const result: MessagesTimelineRow[] = [];
  for (const [i, row] of rows.entries()) {
    const add = insertions.get(i);
    if (add) result.push(...add);
    if (!replaced.has(row)) result.push(row);
  }
  result.push(...(insertions.get(rows.length) ?? []));
  return result;
}
