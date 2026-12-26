import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@cafecode/client-runtime";
import type { ScopedThreadRef } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { ArchiveIcon, ArchiveRestoreIcon, PinIcon, ShieldCheckIcon } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useUiLocale, useUiPresentation } from "~/i18n";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useThreadActions } from "../../hooks/useThreadActions";
import { chatIsWorking } from "../../lib/threadWork";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { selectSidebarThreadSummaryByRef, useStore } from "../../store";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { useUiStateStore } from "../../uiStateStore";
import { readScheduledFollowUpAt } from "../chat/scheduledFollowupPresence";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { SegmentedControl } from "../ui/segmented-control";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import {
  DAY_MS,
  MIN_RECENT_PROJECT_CHATS,
  RECENT_CHAT_HOURS,
  canCleanUpChat,
  chatKey,
  chatNeedsAttention,
  hasUnsentContent,
  lastChatUse,
  type OlderChat,
  type ProjectChatList,
} from "./projectChats";

const PAGE_SIZE = 50;
const SOURCES = { formatRelativeTimeLabel };
type View = "history" | "cleanup";
type Age = "3" | "7" | "14" | "30";
interface Props {
  project: SidebarProjectSnapshot;
  chats: ProjectChatList;
  initialView: View;
  onOpen: (ref: ScopedThreadRef) => void;
  onClose: () => void;
}

export function ProjectChatHistory({ project, chats, initialView, onOpen, onClose }: Props) {
  const locale = useUiLocale();
  const presentation = useUiPresentation(SOURCES);
  const [view, setView] = useState<View>(initialView);
  const [tab, setTab] = useState<"older" | "archived">("older");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const { unarchiveThread } = useThreadActions();
  const environments = useMemo(
    () => [...new Set(project.memberProjects.map((member) => member.environmentId))],
    [project.memberProjects],
  );
  // Only an open history panel subscribes to archived shell snapshots. Never
  // load transcripts, or match a folder on another server by title or path.
  const archive = useArchivedThreadSnapshots(environments);
  const archived = useMemo(() => {
    const members = new Set(project.memberProjectRefs.map(scopedProjectKey));
    return archive.snapshots
      .flatMap(({ environmentId, snapshot }) =>
        snapshot.threads.flatMap((thread) => {
          if (
            !thread.projectId ||
            !thread.archivedAt ||
            thread.deletedAt ||
            !members.has(scopedProjectKey(scopeProjectRef(environmentId, thread.projectId)))
          )
            return [];
          return [{ ...thread, environmentId }];
        }),
      )
      .toSorted((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? ""));
  }, [archive.snapshots, project.memberProjectRefs]);
  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matches = (thread: { title: string; branch: string | null }) =>
      !needle ||
      thread.title.toLowerCase().includes(needle) ||
      thread.branch?.toLowerCase().includes(needle);
    if (tab === "archived")
      return archived
        .filter(matches)
        .map((thread) => ({ thread, time: thread.archivedAt ?? thread.createdAt }));
    return chats.older
      .filter((row) => matches(row.thread))
      .map((row) => ({ thread: row.thread, time: new Date(row.lastUsed).toISOString() }));
  }, [archived, tab, chats.older, query]);
  const restore = async (ref: ScopedThreadRef) => {
    if (restoring) return;
    const key = scopedThreadKey(ref);
    setRestoring(key);
    setRestoreFailed(false);
    try {
      await unarchiveThread(ref);
      useUiStateStore.getState().markThreadOpened(key);
    } catch {
      setRestoreFailed(true);
    } finally {
      setRestoring(null);
    }
  };
  const pending = tab === "archived" && archive.isLoading && !archived.length;
  const failure = tab === "archived" && (restoreFailed || archive.error);
  const pinLabel = uiText("Pin chat", undefined, undefined, locale);
  const search = uiText("Search chat history", undefined, undefined, locale);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup
        className="h-[min(38rem,82dvh)] max-w-xl overflow-hidden"
        data-testid="project-history-dialog"
      >
        {view === "cleanup" ? (
          <Cleanup
            project={project}
            chats={chats}
            onCancel={() => setView("history")}
            onClose={onClose}
          />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 px-4 pt-4 pe-12 pb-3">
              <DialogTitle className="min-w-0 flex-1 truncate max-sm:basis-full max-sm:text-base">
                {uiText(
                  "{project} chat history",
                  { project: project.displayName },
                  undefined,
                  locale,
                )}
              </DialogTitle>
              <Button size="sm" variant="outline" onClick={() => setView("cleanup")}>
                <ArchiveIcon className="size-3.5" />
                {uiText("Clean up…", undefined, undefined, locale)}
              </Button>
            </div>
            <div className="flex flex-col gap-3 border-b border-border pb-3 px-4">
              <Input
                type="search"
                aria-label={search}
                placeholder={search}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setLimit(PAGE_SIZE);
                }}
              />
              <SegmentedControl<"older" | "archived">
                className="self-start max-w-full"
                aria-label={uiText("Chat history", undefined, undefined, locale)}
                value={tab}
                onValueChange={(value) => {
                  setTab(value);
                  setLimit(PAGE_SIZE);
                  setRestoreFailed(false);
                }}
                options={[
                  {
                    value: "older",
                    label: uiText(
                      "Older chats ({count})",
                      { count: chats.older.length },
                      undefined,
                      locale,
                    ),
                  },
                  {
                    value: "archived",
                    label: uiText(
                      "Archived ({count})",
                      { count: archived.length },
                      undefined,
                      locale,
                    ),
                  },
                ]}
              />
            </div>
            <div key={tab + query} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              {failure ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center gap-2 px-4 py-3 text-ui text-destructive-foreground"
                >
                  {restoreFailed
                    ? uiText("Could not unarchive chat", undefined, undefined, locale)
                    : uiText("Could not load archived chats", undefined, undefined, locale)}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setRestoreFailed(false);
                      archive.refresh();
                    }}
                  >
                    {uiText("Refresh", undefined, undefined, locale)}
                  </Button>
                </div>
              ) : null}
              {pending ? (
                <Spinner className="mx-auto mt-8" />
              ) : !failure && !rows.length ? (
                <p className="p-6 text-center text-sm text-muted-foreground">
                  {query.trim()
                    ? uiText("No matching chats", undefined, undefined, locale)
                    : tab === "older"
                      ? uiText("No older chats", undefined, undefined, locale)
                      : uiText("No archived chats", undefined, undefined, locale)}
                </p>
              ) : null}
              {rows.slice(0, limit).map(({ thread, time }) => {
                const key = chatKey(thread);
                const ref = scopeThreadRef(thread.environmentId, thread.id);
                return (
                  <div
                    key={key}
                    className="flex items-center gap-2 border-b border-border-subtle px-4 py-1 text-ui last:border-b-0 hover:bg-accent"
                  >
                    {tab === "older" ? (
                      <button
                        type="button"
                        className="focus-ring min-w-0 flex-1 cursor-pointer truncate rounded-sm py-1.5 text-left"
                        onClick={() => {
                          onClose();
                          onOpen(ref);
                        }}
                      >
                        {thread.title}
                      </button>
                    ) : (
                      <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                    )}
                    <time
                      dateTime={time}
                      className="shrink-0 text-xs tabular-nums text-subtle-foreground"
                    >
                      {presentation.formatRelativeTimeLabel(time)}
                    </time>
                    {tab === "older" ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              aria-label={uiText(
                                "Pin {title}",
                                { title: thread.title },
                                undefined,
                                locale,
                              )}
                              variant="ghost"
                              size="icon-sm"
                              className="text-muted-foreground hover:text-foreground"
                              onClick={() => useUiStateStore.getState().setThreadPinned(key, true)}
                            >
                              <PinIcon className="size-3.5" />
                            </Button>
                          }
                        />
                        <TooltipPopup>{pinLabel}</TooltipPopup>
                      </Tooltip>
                    ) : (
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={!!restoring}
                        onClick={() => void restore(ref)}
                      >
                        {restoring === key ? (
                          <Spinner />
                        ) : (
                          <ArchiveRestoreIcon className="size-3.5" />
                        )}
                        {uiText("Restore", undefined, undefined, locale)}
                      </Button>
                    )}
                  </div>
                );
              })}
              {rows.length > limit ? (
                <Button
                  variant="ghost"
                  className="w-full"
                  onClick={() => setLimit(limit + PAGE_SIZE)}
                >
                  {uiText("Show more", undefined, undefined, locale)}
                </Button>
              ) : null}
            </div>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}

function Cleanup({
  project,
  chats,
  onCancel,
  onClose,
}: Pick<Props, "project" | "chats" | "onClose"> & { onCancel: () => void }) {
  const locale = useUiLocale();
  const presentation = useUiPresentation(SOURCES);
  const { archiveOlderChats } = useThreadActions();
  const [age, setAge] = useState<Age>("7");
  // Freeze the review pool. A chat can drop out when it becomes unsafe,
  // but nothing new gets selected while the person is reading the list.
  const [review] = useState(() => {
    const at = Date.now();
    const pool = new Map(
      chats.older.filter((row) => canCleanUpChat(row, at)).map((row) => [row.key, row]),
    );
    return { at, pool };
  });
  const [showKept, setShowKept] = useState(false);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const busy = useRef(false);
  const cutoff = review.at - Number(age) * DAY_MS;
  const candidates = useMemo(
    () =>
      chats.older
        .filter((row) => {
          const initial = review.pool.get(row.key);
          return (
            initial &&
            initial.thread.projectId === row.thread.projectId &&
            initial.thread.latestTurn?.turnId === row.thread.latestTurn?.turnId &&
            initial.thread.latestTurn?.completedAt === row.thread.latestTurn?.completedAt &&
            initial.lastUsed === row.lastUsed &&
            canCleanUpChat(row, cutoff)
          );
        })
        .toReversed(),
    [chats.older, cutoff, review],
  );
  const selected = candidates.filter((row) => !excluded.has(row.key));
  const candidatesByKey = useMemo(
    () => new Map(candidates.map((row) => [row.key, row])),
    [candidates],
  );
  const live = useRef(candidatesByKey);
  useLayoutEffect(() => {
    live.current = candidatesByKey;
  }, [candidatesByKey]);
  const submit = async () => {
    if (busy.current || !selected.length) return;
    busy.current = true;
    setProgress({ done: 0, total: selected.length });
    try {
      await archiveOlderChats(
        selected.map(({ thread }) => scopeThreadRef(thread.environmentId, thread.id)),
        (ref) => reviewTarget(ref, live.current.get(scopedThreadKey(ref)), cutoff),
        (done) => setProgress({ done, total: selected.length }),
      );
      // The success toast (including one batch Undo) belongs to the workspace.
      onClose();
    } finally {
      busy.current = false;
      setProgress(null);
    }
  };
  const all = selected.length === candidates.length && selected.length > 0;
  const kept = chats.recent.length + chats.older.length - selected.length;
  if (showKept)
    return (
      <>
        <DialogTitle className="px-4 pt-4 pe-12">
          {uiText("Chats you’re keeping", undefined, undefined, locale)}
        </DialogTitle>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <dl className="divide-y divide-border rounded-lg border border-border px-3 text-ui">
            <div className="flex items-center justify-between gap-3 py-3">
              <dt>{uiText("Recent chats in the sidebar", undefined, undefined, locale)}</dt>
              <dd>{chats.recent.length}</dd>
            </div>
            <div className="flex items-center justify-between gap-3 py-3">
              <dt>{uiText("Other chats staying in history", undefined, undefined, locale)}</dt>
              <dd>{chats.older.length - candidates.length}</dd>
            </div>
            <div className="flex items-center justify-between gap-3 py-3">
              <dt>{uiText("Unchecked chats", undefined, undefined, locale)}</dt>
              <dd>{candidates.length - selected.length}</dd>
            </div>
          </dl>
          <p className="mt-4 text-ui leading-relaxed text-muted-foreground">
            {uiText(
              "The sidebar keeps your last {count} chats, all chats used in the past {hours} hours, pinned chats and running work.",
              { count: MIN_RECENT_PROJECT_CHATS, hours: RECENT_CHAT_HOURS },
              undefined,
              locale,
            )}
          </p>
          <p className="mt-3 text-ui leading-relaxed text-muted-foreground">
            {uiText(
              "Cleanup only archives finished chats you’ve read. It skips groups, drafts and scheduled follow-ups.",
              undefined,
              undefined,
              locale,
            )}
          </p>
        </div>
        <div className="flex justify-end border-t border-border px-4 py-3">
          <Button size="sm" variant="outline" onClick={() => setShowKept(false)}>
            {uiText("Back to cleanup", undefined, undefined, locale)}
          </Button>
        </div>
      </>
    );
  return (
    <>
      <div className="flex flex-col gap-3 border-b border-border px-4 pb-3 pt-4">
        <DialogTitle className="truncate pe-8 max-sm:text-base">
          {uiText("Clean up {project}", { project: project.displayName }, undefined, locale)}
        </DialogTitle>
        <p className="text-xs text-muted-foreground">
          {uiText(
            "Archive finished chats from history. You can restore them anytime.",
            undefined,
            undefined,
            locale,
          )}
        </p>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-ui">
            {uiText("Inactive for at least", undefined, undefined, locale)}
          </span>
          <SegmentedControl<Age>
            aria-label={uiText("Inactive for at least", undefined, undefined, locale)}
            value={age}
            size="xs"
            onValueChange={(value) => {
              setAge(value);
              setLimit(PAGE_SIZE);
            }}
            options={snapshotAges.map((value) => ({
              value,
              disabled: progress !== null,
              label: uiText("{count} days", { count: Number(value) }, undefined, locale),
            }))}
          />
        </div>
      </div>
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
        <label className="flex cursor-pointer items-center gap-2">
          <Checkbox
            disabled={!candidates.length || !!progress}
            checked={all}
            indeterminate={!all && selected.length > 0}
            onCheckedChange={(checked) => {
              const next = new Set(excluded);
              for (const row of candidates) {
                if (checked) next.delete(row.key);
                else next.add(row.key);
              }
              setExcluded(next);
            }}
          />
          {uiText("{count} selected", { count: selected.length }, undefined, locale)}
        </label>
        <span>{uiText("Last activity", undefined, undefined, locale)}</span>
      </div>
      <div key={age} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {candidates.length === 0 ? (
          <p className="px-4 py-6 text-center text-ui text-muted-foreground">
            {uiText("No chats to archive", undefined, undefined, locale)}
          </p>
        ) : null}
        {candidates.slice(0, limit).map((row) => (
          <label
            key={row.key}
            className="flex cursor-pointer items-center gap-2 border-b border-border-subtle px-4 py-2 text-ui hover:bg-accent"
          >
            <Checkbox
              checked={!excluded.has(row.key)}
              disabled={!!progress}
              onCheckedChange={(checked) => {
                const next = new Set(excluded);
                if (checked) next.delete(row.key);
                else next.add(row.key);
                setExcluded(next);
              }}
            />
            <span className="min-w-0 flex-1 truncate">{row.thread.title}</span>
            <span className="shrink-0 text-xs text-subtle-foreground">
              {presentation.formatRelativeTimeLabel(new Date(row.lastUsed).toISOString())}
            </span>
          </label>
        ))}
        {candidates.length > limit ? (
          <Button variant="ghost" className="w-full" onClick={() => setLimit(limit + PAGE_SIZE)}>
            {uiText("Show more", undefined, undefined, locale)}
          </Button>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-3">
        <Button
          size="xs"
          variant="ghost"
          disabled={!!progress}
          onClick={() => setShowKept(true)}
          className="mr-auto -ms-1.5 text-xs text-muted-foreground"
        >
          <ShieldCheckIcon className="size-3.5" />
          {uiText(
            "{count, plural, one {# chat kept} other {# chats kept}}",
            { count: kept },
            undefined,
            locale,
          )}
        </Button>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={!!progress} onClick={onCancel}>
            {uiText("Cancel", undefined, undefined, locale)}
          </Button>
          <Button size="sm" disabled={!selected.length || !!progress} onClick={() => void submit()}>
            {progress ? (
              <>
                <Spinner />
                {uiText(
                  "Archiving {done} of {total}",
                  { done: progress.done, total: progress.total },
                  undefined,
                  locale,
                )}
              </>
            ) : (
              <>
                <ArchiveIcon className="size-3.5" />
                {uiText("Archive {count}", { count: selected.length }, undefined, locale)}
              </>
            )}
          </Button>
        </div>
      </div>
    </>
  );
}

const snapshotAges: readonly Age[] = ["3", "7", "14", "30"];

function reviewTarget(ref: ScopedThreadRef, row: OlderChat | undefined, cutoff: number) {
  const thread = selectSidebarThreadSummaryByRef(useStore.getState(), ref);
  const key = scopedThreadKey(ref);
  const ui = useUiStateStore.getState();
  if (
    !row ||
    !thread ||
    !thread.projectId ||
    thread.projectId !== row.thread.projectId ||
    thread.archivedAt ||
    !thread.latestTurn?.completedAt ||
    thread.latestTurn.turnId !== row.thread.latestTurn?.turnId ||
    thread.latestTurn.completedAt !== row.thread.latestTurn.completedAt ||
    chatIsWorking(thread) ||
    chatNeedsAttention(thread, ui.threadLastVisitedAtById[key]) ||
    ui.pinnedThreadKeys.has(key) ||
    hasUnsentContent(useComposerDraftStore.getState().draftsByThreadKey[key]) ||
    readScheduledFollowUpAt(ref.environmentId, ref.threadId) ||
    !canCleanUpChat(
      { thread, key, lastUsed: lastChatUse(thread, ui.threadLastOpenedAtById[key]) },
      cutoff,
    )
  )
    return null;
  return {
    projectId: thread.projectId,
    turnId: thread.latestTurn.turnId,
    completedAt: thread.latestTurn.completedAt,
  };
}
