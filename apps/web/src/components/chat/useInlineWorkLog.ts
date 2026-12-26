import {
  WORK_LOG_RANGE_MAX_COUNT,
  type EnvironmentId,
  type ThreadId,
  type TurnId,
  type WorkLogRangeSummary,
} from "@cafecode/contracts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { readEnvironmentApi } from "../../environmentApi";
import type { WorkLogBookmark } from "./useWorkLogRangeReader";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import {
  checkedWorkSummaries,
  isSameWork,
  placeWorkSlots,
  planWorkSlots,
  workAnchorTurnId,
  type WorkSlot,
} from "./inlineWorkLog";

// Read newest first, still one bounded RPC at a time. Returning to a long
// turn shouldn't require a list re-layout between every pair of quick reads.
const MAX_PAGES_PER_PUBLICATION = 4;
const SUMMARY_HOLD_MS = 64;

async function readSummaryPage(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  batch: readonly WorkSlot[],
) {
  try {
    const api = readEnvironmentApi(environmentId);
    if (!api) return;
    const response = await api.orchestration.getThreadTurnWorkLogPresence({
      threadId,
      turnIds: [...new Set(batch.map((slot) => slot.turnId))],
      workRanges: batch.map(({ turnId, workRange }) => ({ turnId, workRange })),
    });
    return checkedWorkSummaries(response, threadId, batch);
  } catch {
    // Keep the cursor fallback for just this page on a transport error.
    return undefined;
  }
}

/** Per-mounted-chat memory only. Never attach fetched history to the live store. */
function newOwner(environmentId: EnvironmentId, threadId: ThreadId | null) {
  let pending = false;
  let mounted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelPublication = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    environmentId,
    threadId,
    mount: () => {
      mounted = true;
      return () => {
        mounted = false;
        cancelPublication();
      };
    },
    active: () => mounted,
    startRead: () => {
      if (pending) return false;
      pending = true;
      return true;
    },
    finishRead: () => {
      cancelPublication();
      pending = false;
    },
    schedulePublication: (publish: () => void) => {
      timer ??= setTimeout(publish, SUMMARY_HOLD_MS);
    },
    visited: new Set<TurnId>(),
    expanded: new Map<string, WorkLogBookmark>(),
    summaries: new Map<string, WorkLogRangeSummary>(),
    unresolved: new Set<string>(),
    refreshedThrough: new Map<string, string>(),
  };
}
export function useInlineWorkLog(input: {
  rows: MessagesTimelineRow[];
  environmentId: EnvironmentId;
  threadId: ThreadId | null;
  rangeSupport: boolean | undefined;
  windowTurn: TurnId | undefined;
}) {
  const { rows, environmentId, threadId, rangeSupport, windowTurn } = input;
  const owner = useMemo(() => newOwner(environmentId, threadId), [environmentId, threadId]);
  useLayoutEffect(() => owner.mount(), [owner]);
  // Render only immutable, scoped snapshots. A late server result may settle
  // a retired request, but it must never update a replacement chat's cards.
  const [receipt, publish] = useState(() => ({ owner, summaries: new Map(owner.summaries) }));
  const [visits, setVisits] = useState(() => ({ owner, ids: new Set<TurnId>() }));
  const plans = useMemo(() => planWorkSlots(rows, windowTurn), [rows, windowTurn]);
  const visit = useCallback(
    (turnId: TurnId) => {
      if (owner.visited.has(turnId)) return;
      owner.visited.add(turnId);
      setVisits({ owner, ids: new Set(owner.visited) });
    },
    [owner],
  );

  // Closed message bounds are stable. For an open group, keep appending
  // live rows to a known receipt. Refresh well before losing the join point.
  useEffect(() => {
    const retained = new Set<string>();
    const retainedTurns = new Set<TurnId>();
    const retainedIds = new Set<string>();
    const requests: WorkSlot[] = [];
    for (const row of rows) {
      const id = workAnchorTurnId(row);
      if (id) retainedTurns.add(id);
    }
    for (const { saved, slots, current } of plans) {
      for (const slot of slots) {
        retainedTurns.add(slot.turnId);
        retained.add(slot.key);
        retainedIds.add(slot.id);
        if ((!saved && !current) || rangeSupport === false || owner.unresolved.has(slot.key))
          continue;
        if (current) {
          if (!rangeSupport) continue;
        } else if (
          visits.owner !== owner ||
          !visits.ids.has(slot.turnId) ||
          saved?.summary.isHistoricalTurn === false
        )
          continue;
        const cached = receipt.owner === owner ? receipt.summaries.get(slot.key) : undefined;
        if (cached) {
          if (slot.workRange.endAt !== null || !current) continue;
          const tail = cached.preview.at(-1);
          const live = slot.live?.groupedEntries.filter((entry) => !entry.subagent);
          if (!live?.length) continue;
          const last = live.at(-1)!;
          if (owner.refreshedThrough.get(slot.key) === last.id) continue;
          if (
            tail &&
            (last.createdAt <= tail.createdAt ||
              live.slice(-32).some((entry) => isSameWork(entry, tail)))
          )
            continue;
        }
        requests.push(slot);
      }
    }
    for (const key of owner.summaries.keys()) if (!retained.has(key)) owner.summaries.delete(key);
    for (const key of owner.unresolved) if (!retained.has(key)) owner.unresolved.delete(key);
    for (const id of owner.visited) if (!retainedTurns.has(id)) owner.visited.delete(id);
    for (const id of owner.expanded.keys()) if (!retainedIds.has(id)) owner.expanded.delete(id);
    for (const key of owner.refreshedThrough.keys())
      if (!retained.has(key)) owner.refreshedThrough.delete(key);
    if (!owner.threadId || !requests.length || !owner.startRead()) return;
    const target = owner.threadId;

    let stale = false;
    const publishVerified = () => {
      if (owner.active()) publish({ owner, summaries: new Map(owner.summaries) });
    };
    void (async () => {
      try {
        for (let page = 0; page < MAX_PAGES_PER_PUBLICATION; page++) {
          if (stale || !owner.active()) return;
          const batch = requests.splice(Math.max(0, requests.length - WORK_LOG_RANGE_MAX_COUNT));
          for (const slot of batch) {
            const tail = slot.live?.groupedEntries.findLast((entry) => !entry.subagent);
            if (tail) owner.refreshedThrough.set(slot.key, tail.id);
          }
          const verified = await readSummaryPage(owner.environmentId, target, batch);
          if (!owner.active()) return;
          if (!verified) {
            // A failed page cannot invalidate its already verified neighbors.
            for (const slot of batch) owner.unresolved.add(slot.key);
            return;
          }
          for (const [index, slot] of batch.entries())
            owner.summaries.set(slot.key, verified[index]!);
          if (!requests.length || stale) return;
          // Don't hide a fast first page behind a slow or stalled second one.
          // New arrivals do not postpone this deadline or admit another reader.
          owner.schedulePublication(publishVerified);
        }
      } finally {
        owner.finishRead();
        publishVerified();
      }
    })();
    return () => {
      // A changed layout may finish its one outstanding read. Derive any
      // further requests from the latest committed slots, never the old plan.
      stale = true;
    };
  }, [owner, plans, rows, rangeSupport, visits, receipt]);
  return {
    rows: useMemo(
      () => placeWorkSlots(rows, plans, receipt.owner === owner ? receipt.summaries : new Map()),
      [rows, plans, owner, receipt],
    ),
    visit,
    expanded: owner.expanded,
  };
}
