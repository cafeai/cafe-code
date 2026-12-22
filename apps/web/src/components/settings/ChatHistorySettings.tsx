import {
  collectDeletedThreadGroupEntries,
  type DeletedThreadGroupEntry,
} from "../../lib/deletedThreadGroups";
import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { useWorkspaceEnvironmentId } from "../../environments/workspace";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  FolderIcon,
  MessageSquareIcon,
  Trash2Icon,
} from "lucide-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ComponentType, type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { type IsoDateTime, type ScopedThreadRef } from "@cafecode/contracts";
import { scopeThreadRef, scopedThreadKey } from "@cafecode/client-runtime";
import { useBusyKeys } from "../../hooks/useBusyKeys";
import { useHasOnScreenKeyboard } from "../../hooks/useMediaQuery";
import { useHorizontalCanvasSwipe, usePullToRefresh } from "../../hooks/useTouchGestures";
import { Switch } from "../ui/switch";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { reportHistoryDeletion, reviewPermanentDeletion } from "../../lib/providerHistoryDeletion";
import type { ThreadHistoryOutcome } from "@cafecode/contracts";
import { useThreadActions } from "../../hooks/useThreadActions";
import { readWorkspaceApi } from "../../environments/workspaceApi";
import { groupThreadHistory } from "../sidebar/standaloneNavigation.logic";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { useDeletedThreadSnapshots } from "../../lib/deletedThreadsState";
import { triggerHaptic } from "../../lib/haptics";
import { cn } from "../../lib/utils";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import { SwipeableRow } from "../ui/SwipeableRow";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  buildEmptyRecycleBinConfirmationMessage,
  collectRecentlyDeletedThreadTargets,
} from "./SettingsPanels.logic";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { ProjectFavicon } from "../ProjectFavicon";

/*
 * Archive and Trash: the two chat-history pages. They are opened from the main
 * sidebar footer (not the Settings menu) and always show only the selected
 * server, so every action below is bound to the exact environment/chat of the
 * row it was started from. Errors use fixed Cafe copy: received server text is
 * never shown here.
 */

function useThreadHistoryEnvironmentIds() {
  const environmentId = useWorkspaceEnvironmentId();
  return useMemo(() => (environmentId ? [environmentId] : []), [environmentId]);
}

function showHistoryErrorToast(title: string, locale: ReturnType<typeof useUiLocale>) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: uiText("Check the connection and try again.", undefined, undefined, locale),
      data: { hideCopyButton: true },
    }),
  );
}

/** Layout-matching first-load placeholder for the Archive and Trash lists. */
function ThreadHistorySkeleton() {
  const uiLocale = useUiLocale();

  return (
    <SettingsSection
      aria-busy="true"
      aria-label={uiText("Loading chats", undefined, undefined, uiLocale)}
    >
      {[0, 1, 2].map((index) => (
        <div
          key={index}
          className="flex items-center justify-between gap-3 border-t border-border-subtle px-4 py-3.5 first:border-t-0 sm:px-5"
        >
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-3.5 w-48 max-w-full rounded-full" />
            <Skeleton className="h-3 w-32 max-w-full rounded-full" />
          </div>
          <Skeleton className="h-7 w-24 rounded-lg" />
        </div>
      ))}
    </SettingsSection>
  );
}

/** Shown only after the first load finishes with nothing to list (or an error). */
function ThreadHistoryEmpty({
  icon,
  title,
  description,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly description?: string | null;
}) {
  return (
    <SettingsSection>
      <Empty className="min-h-56 animate-enter-fade">
        <EmptyMedia variant="icon">{icon}</EmptyMedia>
        <EmptyHeader>
          <EmptyTitle className="text-base">{title}</EmptyTitle>
          {description ? (
            <EmptyDescription className="text-xs">{description}</EmptyDescription>
          ) : null}
        </EmptyHeader>
      </Empty>
    </SettingsSection>
  );
}

function historyNavigationItemClassName(current: boolean) {
  return cn(
    "inline-flex h-6 items-center rounded-md px-2.5 text-xs font-medium outline-none transition-colors duration-(--duration-fast) focus-visible:ring-2 focus-visible:ring-ring max-md:h-9",
    current
      ? "bg-background text-foreground shadow-xs/5"
      : "text-muted-foreground hover:text-foreground",
  );
}

/**
 * The two tabs of the Chat history page. They are links, so each tab keeps its
 * own URL (/settings/archived and /settings/recently-deleted).
 */
function HistorySettingsNavigation({ deleted }: { deleted: boolean }) {
  const uiLocale = useUiLocale();
  return (
    <nav
      aria-label={uiText("Chat history", undefined, undefined, uiLocale)}
      className="flex items-center gap-0.5 rounded-lg bg-muted p-0.5"
    >
      <Link
        to="/settings/archived"
        replace
        aria-current={deleted ? undefined : "page"}
        className={historyNavigationItemClassName(!deleted)}
      >
        {uiText("Archive", undefined, undefined, uiLocale)}
      </Link>
      <Link
        to="/settings/recently-deleted"
        replace
        aria-current={deleted ? "page" : undefined}
        className={historyNavigationItemClassName(deleted)}
      >
        {uiText("Trash", undefined, undefined, uiLocale)}
      </Link>
    </nav>
  );
}

function ProviderHistorySetting() {
  const locale = useUiLocale();
  const checked = useSettings((settings) => settings.deleteProviderHistory);
  const { updateSettings } = useUpdateSettings();
  const label = uiText("Also delete provider history", undefined, undefined, locale);
  return (
    <label className="flex items-center justify-between gap-5 rounded-xl border border-border bg-muted/25 px-4 py-3">
      <span className="min-w-0">
        <span className="block text-sm font-medium">{label}</span>
        <span className="mt-1 block max-w-prose text-sm leading-relaxed text-muted-foreground">
          {uiText(
            "When you permanently delete a chat, include sessions Cafe created on this server. You can change this at confirmation. Archiving and moving to Trash keep provider history.",
            undefined,
            undefined,
            locale,
          )}
        </span>
      </span>
      <Switch
        aria-label={label}
        checked={checked ?? true}
        onCheckedChange={(value) => updateSettings({ deleteProviderHistory: value })}
      />
    </label>
  );
}

function HistoryPullToRefreshIndicator({
  pullDistance,
  refreshing,
}: {
  readonly pullDistance: number;
  readonly refreshing: boolean;
}) {
  if (pullDistance <= 0 && !refreshing) return null;
  return (
    <div
      className="flex items-center justify-center overflow-hidden text-muted-foreground transition-all duration-150"
      style={{ height: refreshing ? 36 : Math.min(44, pullDistance * 0.55) }}
    >
      <Spinner className="size-4" />
    </div>
  );
}

/** A compact secondary row action: an icon with its name in a tooltip. */
function RowIconAction({
  label,
  icon: Icon,
  disabled,
  destructive,
  onClick,
}: {
  readonly label: string;
  readonly icon: ComponentType<{ className?: string }>;
  readonly disabled: boolean;
  readonly destructive?: boolean;
  readonly onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={label}
            disabled={disabled}
            className={cn(
              "text-muted-foreground",
              destructive ? "hover:text-destructive-foreground" : "hover:text-foreground",
            )}
            onClick={onClick}
          >
            <Icon className="size-3.5" />
          </Button>
        }
      />
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

function HistoryGroupIcon({
  project,
}: {
  readonly project: {
    readonly environmentId: ScopedThreadRef["environmentId"];
    readonly cwd: string;
  } | null;
}) {
  return project ? (
    <ProjectFavicon environmentId={project.environmentId} cwd={project.cwd} />
  ) : (
    <MessageSquareIcon className="size-3.5" />
  );
}

export function ArchivedThreadsPanel() {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const navigate = useNavigate();
  const isTouchDevice = useHasOnScreenKeyboard();
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  const environmentIds = useThreadHistoryEnvironmentIds();
  const { unarchiveThread, moveThreadToTrash } = useThreadActions();
  const { busyKeys, run } = useBusyKeys<string>();
  const {
    snapshots: archivedSnapshots,
    error: archiveError,
    isLoading: isLoadingArchive,
    refresh: refreshArchivedThreads,
  } = useArchivedThreadSnapshots(environmentIds);
  const pullState = usePullToRefresh({
    enabled: isTouchDevice,
    scrollerRef,
    onRefresh: () => refreshArchivedThreads(),
  });
  const tabSwipeHandlers = useHorizontalCanvasSwipe({
    enabled: isTouchDevice,
    onSwipeLeft: () => {
      triggerHaptic("tick");
      void navigate({ to: "/settings/recently-deleted", replace: true });
    },
  });

  const archivedGroups = useMemo(
    () => groupThreadHistory(archivedSnapshots, "archived"),
    [archivedSnapshots],
  );
  const showArchiveSkeleton = useDelayedFlag(isLoadingArchive && archivedGroups.length === 0);

  const unarchive = useCallback(
    (threadRef: ScopedThreadRef) =>
      run(scopedThreadKey(threadRef), async () => {
        try {
          await unarchiveThread(threadRef);
          refreshArchivedThreads();
        } catch {
          showHistoryErrorToast(
            uiText("Could not unarchive chat", undefined, undefined, uiLocale),
            uiLocale,
          );
        }
      }),
    [refreshArchivedThreads, run, unarchiveThread, uiLocale],
  );
  // Moving to Trash acts at once and offers Undo in a toast.
  const moveToTrash = useCallback(
    (threadRef: ScopedThreadRef) =>
      run(scopedThreadKey(threadRef), async () => {
        try {
          await moveThreadToTrash(threadRef);
        } catch {
          showHistoryErrorToast(
            uiText("Could not move chat to Trash", undefined, undefined, uiLocale),
            uiLocale,
          );
        } finally {
          refreshArchivedThreads();
        }
      }),
    [moveThreadToTrash, refreshArchivedThreads, run, uiLocale],
  );

  const handleArchivedThreadContextMenu = useCallback(
    async (threadRef: ScopedThreadRef, position: { x: number; y: number }) => {
      const api = readWorkspaceApi();
      if (!api) return;
      const clicked = await api.contextMenu.show(
        [
          { id: "unarchive", label: uiText("Unarchive", undefined, undefined, uiLocale) },
          {
            id: "delete",
            label: uiText("Move to Trash", undefined, undefined, uiLocale),
            destructive: true,
          },
        ],
        position,
      );
      if (clicked === "unarchive") await unarchive(threadRef);
      else if (clicked === "delete") await moveToTrash(threadRef);
    },
    [moveToTrash, unarchive, uiLocale],
  );

  return (
    <SettingsPageContainer
      scrollerRef={scrollerRef}
      beforeContent={
        <HistoryPullToRefreshIndicator
          pullDistance={pullState.pullDistance}
          refreshing={pullState.refreshing}
        />
      }
      title={uiText("Chat history", undefined, undefined, uiLocale)}
      actions={<HistorySettingsNavigation deleted={false} />}
    >
      <div
        className="flex flex-col gap-7"
        onTouchStart={tabSwipeHandlers.onTouchStart}
        onTouchMove={tabSwipeHandlers.onTouchMove}
        onTouchEnd={tabSwipeHandlers.onTouchEnd}
        onTouchCancel={tabSwipeHandlers.onTouchCancel}
      >
        <ProviderHistorySetting />
        {archivedGroups.length === 0 ? (
          isLoadingArchive || showArchiveSkeleton ? (
            showArchiveSkeleton ? (
              <ThreadHistorySkeleton />
            ) : null
          ) : (
            <ThreadHistoryEmpty
              icon={<ArchiveIcon />}
              title={
                archiveError
                  ? uiText("Could not load archived chats", undefined, undefined, uiLocale)
                  : uiText("No archived chats", undefined, undefined, uiLocale)
              }
              description={
                archiveError
                  ? uiText("Check the connection and try again.", undefined, undefined, uiLocale)
                  : null
              }
            />
          )
        ) : (
          archivedGroups.map(({ groupKey, project, threads: projectThreads }) => (
            <SettingsSection
              key={groupKey}
              title={project?.name ?? uiText("Chats", undefined, undefined, uiLocale)}
              icon={<HistoryGroupIcon project={project ?? null} />}
            >
              {projectThreads.map((thread) => {
                const threadRef = scopeThreadRef(thread.environmentId, thread.id);
                const busy = busyKeys.has(scopedThreadKey(threadRef));
                return (
                  <SwipeableRow
                    key={thread.id}
                    disabled={busy}
                    leftAction={{
                      label: uiText("Unarchive", undefined, undefined, uiLocale),
                      icon: ArchiveRestoreIcon,
                      tone: "primary",
                      onTrigger: () => void unarchive(threadRef),
                    }}
                    rightAction={{
                      label: uiText("Trash", undefined, undefined, uiLocale),
                      icon: Trash2Icon,
                      tone: "destructive",
                      onTrigger: () => void moveToTrash(threadRef),
                    }}
                  >
                    <SettingsRow
                      onContextMenu={(event) => {
                        event.preventDefault();
                        void handleArchivedThreadContextMenu(threadRef, {
                          x: event.clientX,
                          y: event.clientY,
                        });
                      }}
                      title={thread.title}
                      description={uiText(
                        "Archived {archived}",
                        {
                          archived: uiPresentation.formatRelativeTimeLabel(
                            thread.archivedAt ?? thread.createdAt,
                          ),
                        },
                        undefined,
                        uiLocale,
                      )}
                      control={
                        <div className="flex items-center gap-2 [@media(hover:none)_and_(pointer:coarse)]:hidden">
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={busy}
                            onClick={() => void unarchive(threadRef)}
                          >
                            <ArchiveRestoreIcon className="size-3.5" />
                            <span>{uiText("Unarchive", undefined, undefined, uiLocale)}</span>
                          </Button>
                          <RowIconAction
                            label={uiText("Move to Trash", undefined, undefined, uiLocale)}
                            icon={Trash2Icon}
                            disabled={busy}
                            destructive
                            onClick={() => void moveToTrash(threadRef)}
                          />
                        </div>
                      }
                    />
                  </SwipeableRow>
                );
              })}
            </SettingsSection>
          ))
        )}
      </div>
    </SettingsPageContainer>
  );
}

/**
 * Trash entries for deleted agent-created groups. Restore asks the server for
 * the exact subtree/incarnation; Delete forever asks first, then runs the
 * existing per-chat permanent delete for each chat, in order, without retrying.
 */
function DeletedThreadGroupsSection({
  entries,
  disabled,
  onBusyChange,
  onChanged,
}: {
  entries: readonly DeletedThreadGroupEntry[];
  disabled: boolean;
  onBusyChange: (busy: boolean) => void;
  onChanged: () => void;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const { restoreThreadGroup, hardDeleteThread } = useThreadActions();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  if (entries.length === 0) return null;
  const actionsDisabled = disabled || busyKey !== null;

  const restore = async (entry: DeletedThreadGroupEntry) => {
    if (actionsDisabled) return;
    setBusyKey(entry.group.id);
    onBusyChange(true);
    try {
      await restoreThreadGroup(entry.environmentId, entry.group.id);
      onChanged();
    } catch {
      showHistoryErrorToast(
        uiText("Could not restore group", undefined, undefined, uiLocale),
        uiLocale,
      );
    } finally {
      setBusyKey(null);
      onBusyChange(false);
    }
  };

  const deleteForever = async (entry: DeletedThreadGroupEntry) => {
    if (actionsDisabled) return;
    const api = readWorkspaceApi();
    if (!api) return;
    const tickets = await reviewPermanentDeletion(
      entry.threadIds.map((id) => scopeThreadRef(entry.environmentId, id)),
      uiText(
        'Permanently delete group "{title}" and its {count, plural, one {# chat} other {# chats}}? This cannot be undone.',
        { title: entry.group.title, count: entry.threadIds.length },
        undefined,
        uiLocale,
      ),
      uiLocale,
      api.dialogs.confirm,
    );
    if (!tickets) return;
    const outcomes: ThreadHistoryOutcome[] = [];
    setBusyKey(entry.group.id);
    onBusyChange(true);
    let deleted = 0;
    try {
      for (const threadId of entry.threadIds) {
        const ref = scopeThreadRef(entry.environmentId, threadId);
        const historyTicket = tickets.get(scopedThreadKey(ref));
        const result = await hardDeleteThread(ref, {
          expectedDeletedAt: entry.group.deletedAt,
          ...(historyTicket
            ? {
                historyTicket,
                collectHistory: (result: ThreadHistoryOutcome) => outcomes.push(result),
              }
            : {}),
          confirm: false,
          refresh: false,
        });
        if (result?.deleted === false && result.skippedReason === "restored") {
          continue;
        }
        deleted += 1;
      }
    } catch {
      // Stop at the first failure; the remaining chats stay in Trash with
      // their group hint. Nothing is replayed.
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: uiText("Could not delete group", undefined, undefined, uiLocale),
          description: uiText(
            "Deleted {deleted} of {count} {count, plural, one {chat} other {chats}}. Check the connection and try again.",
            { deleted, count: entry.threadIds.length },
            undefined,
            uiLocale,
          ),
          data: { hideCopyButton: true },
        }),
      );
    } finally {
      reportHistoryDeletion(outcomes, uiLocale);
      setBusyKey(null);
      onBusyChange(false);
      onChanged();
    }
  };

  return (
    <SettingsSection
      title={uiText("Groups", undefined, undefined, uiLocale)}
      icon={<FolderIcon className="size-3.5" />}
    >
      {entries.map((entry) => (
        <SwipeableRow
          key={`${entry.environmentId}:${entry.group.id}`}
          disabled={actionsDisabled}
          leftAction={{
            label: uiText("Restore", undefined, undefined, uiLocale),
            icon: ArchiveRestoreIcon,
            tone: "primary",
            onTrigger: () => void restore(entry),
          }}
          rightAction={{
            label: uiText("Delete", undefined, undefined, uiLocale),
            icon: Trash2Icon,
            tone: "destructive",
            onTrigger: () => void deleteForever(entry),
          }}
        >
          <SettingsRow
            title={uiText('Group "{title}"', { title: entry.group.title }, undefined, uiLocale)}
            description={uiText(
              "{count, plural, one {# chat} other {# chats}}{nested, plural, =0 {} one { · # nested group} other { · # nested groups}} · Deleted {deleted}",
              {
                count: entry.threadIds.length,
                nested: entry.nestedGroupCount,
                deleted: uiPresentation.formatRelativeTimeLabel(entry.group.deletedAt),
              },
              undefined,
              uiLocale,
            )}
            control={
              <div className="flex items-center gap-2 [@media(hover:none)_and_(pointer:coarse)]:hidden">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={actionsDisabled}
                  onClick={() => void restore(entry)}
                >
                  {uiText("Restore group", undefined, undefined, uiLocale)}
                </Button>
                <RowIconAction
                  label={uiText("Delete group forever", undefined, undefined, uiLocale)}
                  icon={Trash2Icon}
                  disabled={actionsDisabled}
                  destructive
                  onClick={() => void deleteForever(entry)}
                />
              </div>
            }
          />
        </SwipeableRow>
      ))}
    </SettingsSection>
  );
}

export function RecentlyDeletedThreadsPanel() {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const navigate = useNavigate();
  const isTouchDevice = useHasOnScreenKeyboard();
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  const environmentIds = useThreadHistoryEnvironmentIds();
  const { restoreThread, hardDeleteThread } = useThreadActions();
  const { busyKeys, run } = useBusyKeys<string>();
  const [isEmptyingTrash, setIsEmptyingTrash] = useState(false);
  const [isGroupActionBusy, setIsGroupActionBusy] = useState(false);
  const {
    snapshots: deletedSnapshots,
    error: deletedError,
    isLoading: isLoadingDeleted,
    refresh: refreshDeletedThreads,
  } = useDeletedThreadSnapshots(environmentIds);
  const pullState = usePullToRefresh({
    enabled: isTouchDevice,
    scrollerRef,
    onRefresh: () => refreshDeletedThreads(),
  });
  const tabSwipeHandlers = useHorizontalCanvasSwipe({
    enabled: isTouchDevice,
    onSwipeRight: () => {
      triggerHaptic("tick");
      void navigate({ to: "/settings/archived", replace: true });
    },
  });

  const deletedGroups = useMemo(
    () => groupThreadHistory(deletedSnapshots, "deleted"),
    [deletedSnapshots],
  );
  const deletedThreadGroupEntries = useMemo(
    () => collectDeletedThreadGroupEntries(deletedSnapshots),
    [deletedSnapshots],
  );
  // "From group …" hints for chats that were deleted with a group.
  const deletedGroupTitleByKey = useMemo(() => {
    const titles = new Map<string, string>();
    for (const { environmentId, snapshot } of deletedSnapshots) {
      for (const group of snapshot.deletedThreadGroups ?? []) {
        titles.set(`${environmentId}:${group.id}`, group.title);
      }
    }
    return titles;
  }, [deletedSnapshots]);
  const deletedThreadTargets = useMemo(
    () => collectRecentlyDeletedThreadTargets(deletedGroups),
    [deletedGroups],
  );
  const showDeletedSkeleton = useDelayedFlag(isLoadingDeleted && deletedGroups.length === 0);

  const restore = useCallback(
    (threadRef: ScopedThreadRef) =>
      run(scopedThreadKey(threadRef), async () => {
        try {
          await restoreThread(threadRef);
          refreshDeletedThreads();
        } catch {
          showHistoryErrorToast(
            uiText("Could not restore chat", undefined, undefined, uiLocale),
            uiLocale,
          );
        }
      }),
    [refreshDeletedThreads, restoreThread, run, uiLocale],
  );
  // Permanent deletion keeps its explicit confirmation (hardDeleteThread asks
  // by default): it is the one removal that cannot be undone.
  const deleteForever = useCallback(
    (threadRef: ScopedThreadRef, expectedDeletedAt: IsoDateTime | null) =>
      run(scopedThreadKey(threadRef), async () => {
        try {
          await hardDeleteThread(
            threadRef,
            expectedDeletedAt !== null ? { expectedDeletedAt } : undefined,
          );
          refreshDeletedThreads();
        } catch {
          showHistoryErrorToast(
            uiText("Could not delete chat", undefined, undefined, uiLocale),
            uiLocale,
          );
        }
      }),
    [hardDeleteThread, refreshDeletedThreads, run, uiLocale],
  );

  const handleDeletedThreadContextMenu = useCallback(
    async (
      threadRef: ScopedThreadRef,
      expectedDeletedAt: IsoDateTime | null,
      position: { x: number; y: number },
    ) => {
      if (isEmptyingTrash || isGroupActionBusy) return;
      const api = readWorkspaceApi();
      if (!api) return;
      const clicked = await api.contextMenu.show(
        [
          { id: "restore", label: uiText("Restore", undefined, undefined, uiLocale) },
          {
            id: "delete-forever",
            label: uiText("Delete forever", undefined, undefined, uiLocale),
            destructive: true,
          },
        ],
        position,
      );
      if (clicked === "restore") await restore(threadRef);
      else if (clicked === "delete-forever") await deleteForever(threadRef, expectedDeletedAt);
    },
    [deleteForever, isEmptyingTrash, isGroupActionBusy, restore, uiLocale],
  );
  const handleEmptyTrash = useCallback(async () => {
    if (deletedThreadTargets.length === 0 || isEmptyingTrash || isGroupActionBusy) {
      return;
    }

    const api = readWorkspaceApi();
    if (!api) return;

    const tickets = await reviewPermanentDeletion(
      deletedThreadTargets.map((entry) => entry.ref),
      uiPresentation.buildEmptyRecycleBinConfirmationMessage(deletedThreadTargets.length),
      uiLocale,
      api.dialogs.confirm,
    );
    if (!tickets) return;
    const outcomes: ThreadHistoryOutcome[] = [];
    setIsEmptyingTrash(true);
    let failedCount = 0;
    let deletedCount = 0;
    try {
      for (const { ref: threadRef, deletedAt } of deletedThreadTargets) {
        try {
          const historyTicket = tickets.get(scopedThreadKey(threadRef));
          const result = await hardDeleteThread(threadRef, {
            confirm: false,
            refresh: false,
            ...(deletedAt !== null ? { expectedDeletedAt: deletedAt } : {}),
            ...(historyTicket
              ? {
                  historyTicket,
                  collectHistory: (result: ThreadHistoryOutcome) => outcomes.push(result),
                }
              : {}),
          });
          if (result?.deleted === false && result.skippedReason === "restored") {
            continue;
          }
          deletedCount += 1;
        } catch {
          failedCount += 1;
        }
      }
      refreshDeletedThreads();
      if (failedCount > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText("Could not empty Trash", undefined, undefined, uiLocale),
            description: uiText(
              "Deleted {deleted} of {count} {count, plural, one {chat} other {chats}}. Check the connection and try again.",
              { deleted: deletedCount, count: deletedThreadTargets.length },
              undefined,
              uiLocale,
            ),
            data: { hideCopyButton: true },
          }),
        );
        return;
      }
      if (deletedCount > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: uiText("Trash emptied", undefined, undefined, uiLocale),
            description: uiText(
              "Deleted {count} {count, plural, one {chat} other {chats}} forever.",
              { count: deletedCount },
              undefined,
              uiLocale,
            ),
          }),
        );
      }
    } finally {
      reportHistoryDeletion(outcomes, uiLocale);
      setIsEmptyingTrash(false);
    }
  }, [
    deletedThreadTargets,
    hardDeleteThread,
    isEmptyingTrash,
    isGroupActionBusy,
    refreshDeletedThreads,
    uiLocale,
    uiPresentation,
  ]);
  const emptyTrashAction =
    deletedThreadTargets.length > 0 ? (
      <Button
        type="button"
        variant="destructive-outline"
        size="xs"
        className="gap-1.5"
        disabled={isLoadingDeleted || isEmptyingTrash || isGroupActionBusy}
        aria-busy={isEmptyingTrash || undefined}
        onClick={() => void handleEmptyTrash()}
      >
        {isEmptyingTrash ? (
          <Spinner aria-hidden="true" className="size-3.5" />
        ) : (
          <Trash2Icon className="size-3.5" />
        )}
        <span>{uiText("Empty Trash", undefined, undefined, uiLocale)}</span>
      </Button>
    ) : null;

  return (
    <SettingsPageContainer
      scrollerRef={scrollerRef}
      beforeContent={
        <HistoryPullToRefreshIndicator
          pullDistance={pullState.pullDistance}
          refreshing={pullState.refreshing}
        />
      }
      title={uiText("Chat history", undefined, undefined, uiLocale)}
      actions={<HistorySettingsNavigation deleted />}
    >
      <div
        className="flex flex-col gap-7"
        data-cafe-swipe-ignore={isTouchDevice ? "true" : undefined}
        onTouchStart={tabSwipeHandlers.onTouchStart}
        onTouchMove={tabSwipeHandlers.onTouchMove}
        onTouchEnd={tabSwipeHandlers.onTouchEnd}
        onTouchCancel={tabSwipeHandlers.onTouchCancel}
      >
        <ProviderHistorySetting />
        <DeletedThreadGroupsSection
          entries={deletedThreadGroupEntries}
          disabled={isEmptyingTrash}
          onBusyChange={setIsGroupActionBusy}
          onChanged={refreshDeletedThreads}
        />
        {deletedGroups.length === 0 ? (
          isLoadingDeleted || showDeletedSkeleton ? (
            showDeletedSkeleton ? (
              <ThreadHistorySkeleton />
            ) : null
          ) : (
            <ThreadHistoryEmpty
              icon={<Trash2Icon />}
              title={
                deletedError
                  ? uiText("Could not load deleted chats", undefined, undefined, uiLocale)
                  : uiText("Trash is empty", undefined, undefined, uiLocale)
              }
              description={
                deletedError
                  ? uiText("Check the connection and try again.", undefined, undefined, uiLocale)
                  : null
              }
            />
          )
        ) : (
          deletedGroups.map(({ groupKey, project, threads: projectThreads }, index) => (
            <SettingsSection
              key={groupKey}
              title={project?.name ?? uiText("Chats", undefined, undefined, uiLocale)}
              icon={<HistoryGroupIcon project={project ?? null} />}
              headerAction={index === 0 ? emptyTrashAction : null}
            >
              {projectThreads.map((thread) => {
                const threadRef = scopeThreadRef(thread.environmentId, thread.id);
                const busy =
                  isEmptyingTrash || isGroupActionBusy || busyKeys.has(scopedThreadKey(threadRef));
                const groupTitle = thread.groupId
                  ? deletedGroupTitleByKey.get(`${thread.environmentId}:${thread.groupId}`)
                  : undefined;
                const deleted = uiPresentation.formatRelativeTimeLabel(
                  thread.deletedAt ?? thread.updatedAt,
                );
                return (
                  <SwipeableRow
                    key={thread.id}
                    disabled={busy}
                    leftAction={{
                      label: uiText("Restore", undefined, undefined, uiLocale),
                      icon: ArchiveRestoreIcon,
                      tone: "primary",
                      onTrigger: () => void restore(threadRef),
                    }}
                    rightAction={{
                      label: uiText("Delete", undefined, undefined, uiLocale),
                      icon: Trash2Icon,
                      tone: "destructive",
                      onTrigger: () => void deleteForever(threadRef, thread.deletedAt),
                    }}
                  >
                    <SettingsRow
                      onContextMenu={(event) => {
                        event.preventDefault();
                        if (busy) return;
                        void handleDeletedThreadContextMenu(threadRef, thread.deletedAt, {
                          x: event.clientX,
                          y: event.clientY,
                        });
                      }}
                      title={thread.title}
                      description={
                        groupTitle === undefined
                          ? uiText("Deleted {deleted}", { deleted }, undefined, uiLocale)
                          : uiText(
                              'Deleted {deleted} · From group "{title}"',
                              { deleted, title: groupTitle },
                              undefined,
                              uiLocale,
                            )
                      }
                      control={
                        <div className="flex items-center gap-2 [@media(hover:none)_and_(pointer:coarse)]:hidden">
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={busy}
                            onClick={() => void restore(threadRef)}
                          >
                            <ArchiveRestoreIcon className="size-3.5" />
                            <span>{uiText("Restore", undefined, undefined, uiLocale)}</span>
                          </Button>
                          <RowIconAction
                            label={uiText("Delete forever", undefined, undefined, uiLocale)}
                            icon={Trash2Icon}
                            disabled={busy}
                            destructive
                            onClick={() => void deleteForever(threadRef, thread.deletedAt)}
                          />
                        </div>
                      }
                    />
                  </SwipeableRow>
                );
              })}
            </SettingsSection>
          ))
        )}
      </div>
    </SettingsPageContainer>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = {
  buildEmptyRecycleBinConfirmationMessage,
  formatRelativeTimeLabel,
};
