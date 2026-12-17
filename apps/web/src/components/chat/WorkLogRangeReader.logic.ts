import {
  OrchestrationThreadActivityCursor,
  OrchestrationThreadTurnActivityPage,
  THREAD_TURN_ACTIVITY_PAGE_MAX_LIMIT,
  WorkLogPreviewItem,
  type OrchestrationThreadActivity,
  type ThreadId,
  type TurnId,
  type WorkLogRange,
} from "@cafecode/contracts";
import {
  readWorkLogOperationId,
  readWorkLogOperationIdentity,
} from "@cafecode/shared/providerWorkLog";
import * as Schema from "effect/Schema";
import { activityCursor, compareActivityWindowOrder } from "../../activityOrder";
import type { WorkLogEntry } from "../../session-logic";

export const WORK_LOG_BATCH = 50;
export const WORK_LOG_RETAINED_LIMIT = THREAD_TURN_ACTIVITY_PAGE_MAX_LIMIT;

const isPage = Schema.is(OrchestrationThreadTurnActivityPage);
const isCursor = Schema.is(OrchestrationThreadActivityCursor);
const isTimestamp = Schema.is(WorkLogPreviewItem.fields.createdAt);

export interface WorkLogRangeRequest {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly workRange: WorkLogRange;
  readonly offset: number;
  readonly limit: number;
  readonly failedOnly?: boolean;
}

/** Match the range query's timestamp-first order. For simultaneous receipts
 * the ordinary nullable sequence and SQLite BINARY id comparison break ties. */
function compareRangeRows(left: OrchestrationThreadActivity, right: OrchestrationThreadActivity) {
  return left.createdAt === right.createdAt
    ? compareActivityWindowOrder(left, right)
    : left.createdAt < right.createdAt
      ? -1
      : 1;
}

/** A saved server may ignore an additive field. Require the exact filter and a
 * complete, bounded chronological page before deriving any private details. */
export function validateWorkLogRangePage(
  page: OrchestrationThreadTurnActivityPage,
  request: WorkLogRangeRequest,
): void {
  const { threadId, turnId, workRange, limit, offset } = request;
  const expectedFailedOnly = request.failedOnly === undefined ? undefined : request.failedOnly;
  const expectedTotal = request.failedOnly ? page?.failedCount : page?.totalCount;
  if (
    !Number.isSafeInteger(offset) ||
    limit > WORK_LOG_BATCH ||
    !page ||
    !Array.isArray(page.activities) ||
    page.activities.length > limit ||
    !isPage(page) ||
    page.threadId !== threadId ||
    page.turnId !== turnId ||
    page.workRange?.startAt !== workRange.startAt ||
    page.workRange.endAt !== workRange.endAt ||
    page.offset !== offset ||
    page.limit !== limit ||
    page.failedOnly !== expectedFailedOnly ||
    !Number.isSafeInteger(page.totalCount) ||
    !Number.isSafeInteger(page.failedCount) ||
    expectedTotal === undefined ||
    page.activities.length !== Math.min(limit, Math.max(0, expectedTotal - offset))
  )
    throw new Error("Invalid work range page");

  let previous: OrchestrationThreadActivity | undefined;
  const ids = new Set<string>();
  const operations = new Set<string>();
  for (const activity of page.activities) {
    const operation = readWorkLogOperationIdentity(activity);
    const key = operation && JSON.stringify([operation.kind, operation.id]);
    if (
      activity.turnId !== turnId ||
      !isCursor(activityCursor(activity)) ||
      !isTimestamp(activity.createdAt) ||
      (workRange.startAt !== null && activity.createdAt < workRange.startAt) ||
      (workRange.endAt !== null && activity.createdAt >= workRange.endAt) ||
      ids.has(activity.id) ||
      (key !== undefined && operations.has(key)) ||
      (previous && compareRangeRows(previous, activity) >= 0)
    )
      throw new Error("Invalid work range order");
    if (key !== undefined) operations.add(key);
    ids.add(activity.id);
    previous = activity;
  }
}

/** Keep one dense interval in oldest-first coordinates. Appending recent
 * commands changes newest-first offsets but leaves earlier positions intact.
 * This cache belongs to one disclosure and never feeds the thread store. */
export interface WorkLogRangeHistory {
  readonly start: number;
  readonly rows: ReadonlyArray<OrchestrationThreadActivity>;
  readonly total: number;
  readonly summaryCount: number | undefined;
}

/** A live window can still contain an old page after a concurrent SQL
 * insert. Count only its suffix past the last saved row. If a timestamp tie
 * has lost its join id, reread the ambiguous boundary instead of skipping it. */
export function workLogLiveSuffix(
  history: WorkLogRangeHistory | null,
  live: readonly WorkLogEntry[],
): number {
  const last = history?.rows.at(-1);
  if (!last) return live.length;
  const join = live.findIndex((entry) => entry.id === last.id);
  if (join >= 0) return live.length - join - 1;
  const newer = live.findIndex((entry) => entry.createdAt > last.createdAt);
  return newer < 0 ? 0 : live.length - newer;
}

/** Locate the next missing batch. The live projection supplies the suffix.
 * When it ages out, fill the resulting gap next to the saved interval. A
 * single expansion reads at most the newest 50. Expand all uses the same
 * planner and issues one bounded request at a time until the interval closes. */
export function nextWorkLogRangeBatch(
  history: WorkLogRangeHistory | null,
  total: number,
  start: number,
  liveCount: number,
): { offset: number; limit: number } | null {
  const end = Math.min(total, start + WORK_LOG_RETAINED_LIMIT);
  const savedEnd = history ? history.start + history.rows.length : 0;
  const liveStart = Math.max(0, total - liveCount);
  if (start >= liveStart) return null;
  if (history && history.start <= start && savedEnd >= Math.min(end, liveStart)) return null;
  if (history && history.start <= start && savedEnd >= start) {
    // The saved prefix is intact, but intervening recent work has been
    // evicted. Backfill only the gap, without rereading every older page.
    const nextEnd = Math.min(end, liveStart, savedEnd + WORK_LOG_BATCH);
    return { offset: total - nextEnd, limit: nextEnd - savedEnd };
  }
  // A partial live batch may include retention exceptions. Read the entire
  // newest batch to establish a real page boundary before loading earlier.
  const nextEnd = history
    ? history.start
    : total - Math.floor(liveCount / WORK_LOG_BATCH) * WORK_LOG_BATCH;
  // An intervening append may leave only part of a batch before the
  // requested anchor. Never move the cache below it, or its retention cap
  // could repeatedly discard a suffix which we were still trying to fill.
  const limit = start === 0 ? WORK_LOG_BATCH : Math.min(WORK_LOG_BATCH, nextEnd - start);
  return { offset: total - nextEnd, limit };
}

/** The response total is from the same SQLite snapshot as its rows. Reject
 * discontinuities instead of treating a changed count as evidence of rows
 * we never read. Once full, advancing earlier releases the newest batch. */
export function appendWorkLogRangePage(
  history: WorkLogRangeHistory | null,
  page: OrchestrationThreadTurnActivityPage,
  summaryCount: number | undefined,
): WorkLogRangeHistory {
  const pageTotal = page.failedOnly ? page.failedCount! : page.totalCount;
  const end = Math.max(0, pageTotal - page.offset);
  const start = end - page.activities.length;
  if (!history) return { start, rows: page.activities, total: pageTotal, summaryCount };
  const savedEnd = history.start + history.rows.length;
  if (pageTotal < history.total || (end !== history.start && start !== savedEnd))
    throw new Error("Work range changed while paging");
  const rows =
    end === history.start
      ? [...page.activities, ...history.rows]
      : [...history.rows, ...page.activities];
  return {
    start: Math.min(start, history.start),
    rows: rows.slice(0, WORK_LOG_RETAINED_LIMIT),
    total: pageTotal,
    summaryCount,
  };
}

/** Current projections replace saved snapshots by activity or by admitted
 * operation id, never by description or label. Preserve the separately
 * scoped summary namespace and chronological order on timestamp ties. */
export function mergeWorkLogRangeEntries(
  saved: readonly WorkLogEntry[],
  live: readonly WorkLogEntry[],
  turnId: TurnId,
): WorkLogEntry[] {
  const ids = new Set<string>();
  const operations = new Set<string>();
  const entries: WorkLogEntry[] = [];
  for (const entry of saved.concat(live).toReversed()) {
    if (entry.turnId !== turnId || entry.subagent) continue;
    const id = readWorkLogOperationId(entry.toolCallId);
    const key = id && JSON.stringify([entry.publicSummary ? "summary" : "tool", id]);
    if (ids.has(entry.id) || (key !== undefined && operations.has(key))) continue;
    ids.add(entry.id);
    if (key !== undefined) operations.add(key);
    entries.push(entry);
  }
  return entries
    .toReversed()
    .toSorted((a, b) => (a.createdAt === b.createdAt ? 0 : a.createdAt < b.createdAt ? -1 : 1));
}

/** The SQL read and its count are atomic, but the previous page may be older.
 * Rebase a shifted offset once against the returned count. If work continues
 * to move the boundary, keep the existing interval and offer a local retry. */
export async function readWorkLogRangeBatch(
  request: WorkLogRangeRequest,
  expectedEnd: number | null,
  read: (input: WorkLogRangeRequest) => Promise<OrchestrationThreadTurnActivityPage>,
  ownsRead: () => boolean,
): Promise<OrchestrationThreadTurnActivityPage | null> {
  const page = await read(request);
  if (!ownsRead()) return null;
  validateWorkLogRangePage(page, request);
  const pageTotal = request.failedOnly ? page.failedCount! : page.totalCount;
  if (expectedEnd === null || pageTotal - page.offset === expectedEnd) return page;
  if (pageTotal < expectedEnd) throw new Error("Work range shrank while paging");
  const adjusted = { ...request, offset: pageTotal - expectedEnd };
  const corrected = await read(adjusted);
  if (!ownsRead()) return null;
  validateWorkLogRangePage(corrected, adjusted);
  const correctedTotal = request.failedOnly ? corrected.failedCount! : corrected.totalCount;
  if (correctedTotal !== pageTotal) throw new Error("Work range moved while paging");
  return corrected;
}
