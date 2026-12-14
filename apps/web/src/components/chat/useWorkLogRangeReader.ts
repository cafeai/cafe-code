import type { EnvironmentId, ThreadId, TurnId, WorkLogRange } from "@cafecode/contracts";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useUiPresentation } from "~/i18n";
import { readEnvironmentApi } from "../../environmentApi";
import { deriveWorkLogEntries, type WorkLogEntry } from "../../session-logic";
import {
  appendWorkLogRangePage,
  mergeWorkLogRangeEntries,
  nextWorkLogRangeBatch,
  readWorkLogRangeBatch,
  WORK_LOG_BATCH,
  WORK_LOG_RETAINED_LIMIT,
  workLogLiveSuffix,
  type WorkLogRangeHistory,
  type WorkLogRangeRequest,
} from "./WorkLogRangeReader.logic";

// Virtualized cards can unmount at any time. Keep only the reader's intent
// and the visible command's offset in the mounted timeline, never command
// payloads or a pending request. A remount revalidates data against the server.
export function createWorkLogBookmark() {
  let page: Pick<ReaderState, "scope" | "start" | "localDepth" | "error"> | undefined;
  let position: { id: string; top: number } | null = null;
  return {
    readPage: () => page,
    readPosition: () => position,
    savePage: (state: ReaderState) => {
      const { scope, start, localDepth, error } = state;
      page = { scope, start, localDepth, error };
    },
    savePosition: (next: typeof position) => {
      position = next;
    },
  };
}
export type WorkLogBookmark = ReturnType<typeof createWorkLogBookmark>;

interface WorkLogRangeReaderInput {
  readonly bookmark: WorkLogBookmark;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly turnId: TurnId | undefined;
  readonly range: WorkLogRange | undefined;
  readonly liveEntries: ReadonlyArray<WorkLogEntry>;
  readonly summaryCount: number | undefined;
  readonly expanded: boolean;
  readonly owner: string;
}

interface RangeRead {
  readonly input: WorkLogRangeRequest;
  readonly expectedEnd: number | null;
  readonly summaryCount: number | undefined;
}

interface ReaderState {
  readonly scope: string;
  readonly history: WorkLogRangeHistory | null;
  /** Anchor earlier requests to their ordinal from the start of the range.
   * Before any durable count is available, reveal only a local suffix. */
  readonly start: number | null;
  readonly localDepth: number;
  readonly pending: RangeRead | null;
  readonly error: boolean;
}

function recent(scope: string): ReaderState {
  return {
    scope,
    history: null,
    start: null,
    localDepth: WORK_LOG_BATCH,
    pending: null,
    error: false,
  };
}

/** Explicit disclosure owns a bounded, read-only projection. No history row
 * changes live thread state, marks a turn complete or authorizes a callback. */
export function useWorkLogRangeReader({
  environmentId,
  threadId,
  turnId,
  range,
  liveEntries,
  summaryCount,
  expanded,
  owner,
  bookmark,
}: WorkLogRangeReaderInput) {
  const scope = JSON.stringify([
    owner,
    environmentId,
    threadId,
    turnId,
    range ? [range.startAt, range.endAt] : null,
  ]);
  const [state, setState] = useState(() => {
    const page = bookmark.readPage();
    return page?.scope === scope ? { ...recent(scope), ...page } : recent(scope);
  });
  // Never render the last chat's private details while waiting for cleanup.
  // A smaller durable summary also invalidates the saved ordinals. Dismiss
  // that cache before paint, even for a repaired range with unchanged times.
  const shrank =
    state.history?.summaryCount !== undefined &&
    summaryCount !== undefined &&
    summaryCount < state.history.summaryCount;
  const current = state.scope === scope && !shrank ? state : recent(scope);
  const { history, pending } = current;
  useLayoutEffect(() => {
    if (!expanded) return;
    bookmark.savePage(current);
  }, [bookmark, expanded, current]);
  const deriveEntries = useUiPresentation(deriveWorkLogEntries);
  const saved = useMemo(
    () => (history ? deriveEntries(history.rows, turnId) : []),
    [history, deriveEntries, turnId],
  );
  const live = useMemo(
    () =>
      range && turnId
        ? mergeWorkLogRangeEntries([], liveEntries, turnId).filter(
            (entry) =>
              (range.startAt === null || entry.createdAt >= range.startAt) &&
              (range.endAt === null || entry.createdAt < range.endAt),
          )
        : liveEntries,
    [liveEntries, turnId, range],
  );
  // A page count supersedes the summary which triggered that exact read. A
  // later summary can expose new work beyond the compact projection again.
  const remoteCount = history
    ? Math.max(history.total, history.summaryCount === summaryCount ? 0 : (summaryCount ?? 0))
    : summaryCount;
  const canRead =
    turnId !== undefined && range !== undefined && threadId !== null && remoteCount !== undefined;
  const total = Math.max(live.length, canRead ? remoteCount : 0);
  const localStart = Math.max(0, total - current.localDepth);
  const start = Math.min(total, current.start ?? Math.min(history?.start ?? total, localStart));
  const batch =
    expanded && canRead && !current.error
      ? nextWorkLogRangeBatch(history, total, start, workLogLiveSuffix(history, live))
      : null;
  const offset = batch?.offset;
  const limit = batch?.limit;

  // Freeze just one planned read. Token renders and live-window changes
  // neither cancel it nor start another one before it has settled.
  useEffect(() => {
    if (current !== state) {
      setState((previous) => (previous === state ? current : previous));
      return;
    }
    if (!expanded) {
      if (pending)
        setState((previous) =>
          previous.pending === pending ? { ...previous, pending: null } : previous,
        );
      return;
    }
    if (
      pending ||
      offset === undefined ||
      limit === undefined ||
      !range ||
      !turnId ||
      threadId === null
    )
      return;
    const read: RangeRead = {
      input: { threadId, turnId, workRange: range, offset, limit },
      expectedEnd: !history && current.start === null && offset === 0 ? null : total - offset,
      summaryCount,
    };
    setState((previous) => (previous === state ? { ...previous, pending: read } : previous));
  }, [
    state,
    current,
    expanded,
    pending,
    offset,
    limit,
    range,
    threadId,
    turnId,
    history,
    total,
    summaryCount,
  ]);

  useLayoutEffect(() => {
    if (!expanded || !pending) return;
    let active = true;
    const load = async () => {
      try {
        const api = readEnvironmentApi(environmentId);
        if (!api) throw new Error("Work history unavailable");
        const page = await readWorkLogRangeBatch(
          pending.input,
          pending.expectedEnd,
          (input) => api.orchestration.getThreadTurnActivityPage(input),
          () => active,
        );
        if (!active || !page) return;
        const next = appendWorkLogRangePage(history, page, pending.summaryCount);
        setState((previous) =>
          previous.pending === pending ? { ...previous, history: next, pending: null } : previous,
        );
      } catch {
        // Keep accepted rows on a transient failure. The user can retry this
        // disclosure without exposing server error text or replaying work.
        if (active)
          setState((previous) =>
            previous.pending === pending ? { ...previous, pending: null, error: true } : previous,
          );
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [environmentId, expanded, history, pending]);

  const visible = useMemo(() => {
    const entries = history && turnId ? mergeWorkLogRangeEntries(saved, live, turnId) : live;
    // A live append may precede the summary count. Keep already loaded rows
    // in view while excluding older retention exceptions outside this batch.
    const first = history?.rows[0];
    const anchor = first ? entries.findIndex((entry) => entry.createdAt >= first.createdAt) : -1;
    const depth = Math.max(total - start, anchor < 0 ? 0 : entries.length - anchor);
    const from = Math.max(0, entries.length - depth);
    return {
      entries: entries.slice(from, from + WORK_LOG_RETAINED_LIMIT),
      truncated: depth > WORK_LOG_RETAINED_LIMIT,
    };
  }, [saved, live, turnId, total, start, history]);
  const loading = expanded && (pending !== null || batch !== null);
  const hasOlder = start > 0;
  const canExpandAll = hasOlder && total <= WORK_LOG_RETAINED_LIMIT;
  const reveal = (nextStart: number) => {
    if (!expanded || loading || current.error) return;
    setState((previous) =>
      previous === state
        ? {
            ...current,
            start: canRead ? nextStart : null,
            localDepth: total - nextStart,
          }
        : previous,
    );
  };

  return {
    entries: visible.entries,
    loading,
    error: current.error,
    hasOlder,
    canExpandAll,
    truncated: visible.truncated,
    loadEarlier: () => {
      if (hasOlder) reveal(Math.max(0, start - WORK_LOG_BATCH));
    },
    expandAll: () => {
      if (canExpandAll) reveal(0);
    },
    retry: () =>
      setState((previous) => (previous === state ? { ...current, error: false } : previous)),
    showRecent: () => setState((previous) => (previous === state ? recent(scope) : previous)),
  };
}
