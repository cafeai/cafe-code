import * as React from "react";
import type { EnvironmentId, ScopedThreadRef } from "@cafecode/contracts";
import { scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";
import { isLiveWorkRuntimeCurrent } from "@cafecode/shared/liveWork";
import type { SidebarProjectSortOrder, SidebarThreadSortOrder } from "@cafecode/contracts/settings";
import {
  getThreadSortTimestamp,
  sortThreads,
  toSortableTimestamp,
  type ThreadSortInput,
} from "../lib/threadSort";
import type { SidebarThreadSummary, Thread } from "../types";
import { cn, isMacPlatform } from "../lib/utils";
import { isLatestTurnSettled } from "../session-logic";
import type { StandaloneCatalogEntry } from "./sidebar/standaloneNavigation.logic";
import {
  collectVisibleThreadsFromRoots,
  EMPTY_SIDEBAR_THREAD_GROUP_INDEX,
  sidebarRootThreadKey,
  type SidebarThreadGroupIndex,
} from "./sidebar/threadGroups.logic";

export const THREAD_SELECTION_SAFE_SELECTOR = "[data-thread-item], [data-thread-selection-safe]";
export const THREAD_JUMP_HINT_SHOW_DELAY_MS = 100;
const PROJECT_DELETE_REQUIRES_FORCE_MARKER = "cannot be deleted without force=true";

export function shouldInsetContentSidebarTrigger(input: {
  readonly isElectronHost: boolean;
  readonly isMobile: boolean;
  readonly platform: string;
}): boolean {
  return input.isElectronHost && !input.isMobile && isMacPlatform(input.platform);
}

/** With Desk turned off the sidebar is always Projects; the saved choice is kept. */
export function resolveEffectiveSidebarMode(
  deskEnabled: boolean,
  savedMode: "desk" | "projects",
): "desk" | "projects" {
  return deskEnabled ? savedMode : "projects";
}

type SidebarProject = {
  id: string;
  name: string;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
};

export type ThreadTraversalDirection = "previous" | "next";

export type SidebarThreadContextMenuAction =
  | "copy-thread-id"
  | "rename"
  | "edit-metadata"
  | "fork"
  | "move"
  | "secrets"
  | "repair-thread"
  | "delete";

export interface SidebarThreadContextMenuItem {
  readonly id: SidebarThreadContextMenuAction;
  readonly label: string;
  readonly disabled?: boolean;
  readonly destructive?: boolean;
}

/** Trash acts immediately. Show the scope before the click even when the
 * parent's groups are collapsed or their members have no open tab. */
export function threadTrashMenuLabel(ownsGroups: boolean, locale?: UiLocale): string {
  return ownsGroups
    ? uiText("Move chat and groups to Trash", undefined, undefined, locale)
    : uiText("Move to Trash", undefined, undefined, locale);
}

export function buildSidebarThreadContextMenuItems(input: {
  readonly ownsGroups?: boolean;
  readonly moveDisabled?: boolean;
  readonly debugEnabled: boolean;
  readonly repairRunning: boolean;
  readonly forkDisabled?: boolean;
}): ReadonlyArray<SidebarThreadContextMenuItem> {
  const items: SidebarThreadContextMenuItem[] = [
    { id: "copy-thread-id", label: uiText("Copy chat reference") },
    { id: "rename", label: uiText("Rename chat") },
    { id: "edit-metadata", label: uiText("Edit metadata…") },
    { id: "fork", label: uiText("Duplicate chat"), disabled: input.forkDisabled === true },
    { id: "move", label: uiText("Move to project…"), disabled: input.moveDisabled === true },
    { id: "secrets", label: uiText("Secrets…") },
  ];

  if (input.debugEnabled) {
    items.push({
      id: "repair-thread",
      label: uiText("Attempt repair from provider history"),
      disabled: input.repairRunning,
    });
  }

  items.push({
    id: "delete",
    label: threadTrashMenuLabel(input.ownsGroups === true),
    destructive: true,
  });
  return items;
}

/**
 * The single chat-status vocabulary (docs/style-guide.md §2). Sidebar rows,
 * project rows, Desk tabs, the Desk list and the command palette all render
 * this pill so "working", "needs you", "unread" and "idle" look identical
 * everywhere: running uses the accent colour, attention is amber, an unseen
 * completion is green, an unseen failure is red, and an idle chat has no dot.
 */
export interface ThreadStatusPill {
  label:
    | "Working"
    | "Background work"
    | "Connecting"
    | "Completed"
    | "Failed"
    | "Pending Approval"
    | "Awaiting Input"
    | "Plan Ready"
    | "Scheduled";
  colorClass: string;
  dotClass: string;
  pulse: boolean;
  /** Draws the animated clock instead of a dot or spinner. */
  clock?: true;
}

const THREAD_STATUS_PRIORITY: Record<ThreadStatusPill["label"], number> = {
  "Pending Approval": 7,
  "Awaiting Input": 6,
  Failed: 5,
  Working: 4,
  "Background work": 4,
  Connecting: 4,
  "Plan Ready": 3,
  Scheduled: 2,
  Completed: 1,
};

const RUNNING_STATUS_CLASSES = {
  colorClass: "text-primary",
  dotClass: "bg-status-running",
} as const;
const ATTENTION_STATUS_CLASSES = {
  colorClass: "text-status-attention-foreground",
  dotClass: "bg-status-attention",
} as const;

/**
 * One presentation for each status. Read/unread navigation derives the label
 * below; the Atrium also retains terminal work after it has been read, but
 * uses these same colours and pulse rather than maintaining its own palette.
 */
const THREAD_STATUS_PILLS: Record<ThreadStatusPill["label"], ThreadStatusPill> = {
  Working: { label: "Working", ...RUNNING_STATUS_CLASSES, pulse: true },
  "Background work": { label: "Background work", ...RUNNING_STATUS_CLASSES, pulse: true },
  Connecting: { label: "Connecting", ...RUNNING_STATUS_CLASSES, pulse: true },
  "Pending Approval": { label: "Pending Approval", ...ATTENTION_STATUS_CLASSES, pulse: false },
  "Awaiting Input": { label: "Awaiting Input", ...ATTENTION_STATUS_CLASSES, pulse: false },
  "Plan Ready": { label: "Plan Ready", ...ATTENTION_STATUS_CLASSES, pulse: false },
  // Waiting for the backend scheduler, not running: a muted animated clock so
  // it never reads as active work beside the accent-coloured spinner.
  Scheduled: {
    label: "Scheduled",
    colorClass: "text-muted-foreground",
    dotClass: "bg-muted-foreground",
    pulse: false,
    clock: true,
  },
  Completed: {
    label: "Completed",
    colorClass: "text-status-done-foreground",
    dotClass: "bg-status-done",
    pulse: false,
  },
  Failed: {
    label: "Failed",
    colorClass: "text-status-error-foreground",
    dotClass: "bg-status-error",
    pulse: false,
  },
};

export function getThreadStatusPill(label: ThreadStatusPill["label"]): ThreadStatusPill {
  return THREAD_STATUS_PILLS[label];
}

/** `label` is also a stable status/priority key and data attribute. Keep that
 * canonical English identity separate from the copy shown or announced. */
export function threadStatusDisplayLabel(label: ThreadStatusPill["label"]): string {
  switch (label) {
    case "Working":
      return uiText("Working");
    case "Background work":
      return uiText("Background work");
    case "Connecting":
      return uiText("Connecting");
    case "Completed":
      return uiText("Completed");
    case "Failed":
      return uiText("Failed");
    case "Pending Approval":
      return uiText("Pending Approval");
    case "Awaiting Input":
      return uiText("Awaiting Input");
    case "Plan Ready":
      return uiText("Plan Ready");
    case "Scheduled":
      return uiText("Follow-up scheduled");
  }
}

type ThreadStatusInput = Pick<
  SidebarThreadSummary,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "interactionMode"
  | "latestTurn"
  | "session"
  | "liveWork"
  | "origin"
  | "lastReadAt"
> & {
  lastVisitedAt?: string | undefined;
  /** Earliest upcoming enabled scheduled follow-up (navigation presence only). */
  scheduledFollowUpAt?: string | undefined;
};

export interface ThreadJumpHintVisibilityController {
  sync: (shouldShow: boolean) => void;
  dispose: () => void;
}

export function createThreadJumpHintVisibilityController(input: {
  delayMs: number;
  onVisibilityChange: (visible: boolean) => void;
  setTimeoutFn?: typeof globalThis.setTimeout;
  clearTimeoutFn?: typeof globalThis.clearTimeout;
}): ThreadJumpHintVisibilityController {
  const setTimeoutFn = input.setTimeoutFn ?? globalThis.setTimeout;
  const clearTimeoutFn = input.clearTimeoutFn ?? globalThis.clearTimeout;
  let isVisible = false;
  let timeoutId: NodeJS.Timeout | null = null;

  const clearPendingShow = () => {
    if (timeoutId === null) {
      return;
    }
    clearTimeoutFn(timeoutId);
    timeoutId = null;
  };

  return {
    sync: (shouldShow) => {
      if (!shouldShow) {
        clearPendingShow();
        if (isVisible) {
          isVisible = false;
          input.onVisibilityChange(false);
        }
        return;
      }

      if (isVisible || timeoutId !== null) {
        return;
      }

      timeoutId = setTimeoutFn(() => {
        timeoutId = null;
        isVisible = true;
        input.onVisibilityChange(true);
      }, input.delayMs);
    },
    dispose: () => {
      clearPendingShow();
    },
  };
}

export function isProjectDeleteRequiresForceError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const record = error as { readonly commandType?: unknown; readonly detail?: unknown };
    if (
      record.commandType === "project.delete" &&
      typeof record.detail === "string" &&
      record.detail.includes(PROJECT_DELETE_REQUIRES_FORCE_MARKER)
    ) {
      return true;
    }
  }

  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
  return (
    message.includes("Orchestration command invariant failed (project.delete)") &&
    message.includes(PROJECT_DELETE_REQUIRES_FORCE_MARKER)
  );
}

export function useThreadJumpHintVisibility(): {
  showThreadJumpHints: boolean;
  updateThreadJumpHintsVisibility: (shouldShow: boolean) => void;
} {
  const [showThreadJumpHints, setShowThreadJumpHints] = React.useState(false);
  const controllerRef = React.useRef<ThreadJumpHintVisibilityController | null>(null);

  React.useEffect(() => {
    const controller = createThreadJumpHintVisibilityController({
      delayMs: THREAD_JUMP_HINT_SHOW_DELAY_MS,
      onVisibilityChange: (visible) => {
        setShowThreadJumpHints(visible);
      },
      setTimeoutFn: window.setTimeout.bind(window),
      clearTimeoutFn: window.clearTimeout.bind(window),
    });
    controllerRef.current = controller;

    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  const updateThreadJumpHintsVisibility = React.useCallback((shouldShow: boolean) => {
    controllerRef.current?.sync(shouldShow);
  }, []);

  return {
    showThreadJumpHints,
    updateThreadJumpHintsVisibility,
  };
}

/**
 * Agent-created chats (origin labelled `agent`, which defaults from a Cafe
 * management-tool launch claim and stays user-editable) report to the agent
 * that started them. They never become unread completions or send desktop/push
 * notifications; their live sidebar states (working, waiting for approval or
 * input) still show. Presentation only: the label grants no authority and
 * never changes the chat.
 */
export function isAgentCreatedChat(thread: Pick<SidebarThreadSummary, "origin">): boolean {
  return thread.origin?.classification === "agent";
}

export function hasUnseenCompletion(thread: ThreadStatusInput): boolean {
  if (isAgentCreatedChat(thread)) return false;
  if (!thread.latestTurn?.completedAt) return false;
  const completedAt = Date.parse(thread.latestTurn.completedAt);
  if (Number.isNaN(completedAt)) return false;
  const effectiveReadAt =
    thread.lastReadAt !== undefined ? thread.lastReadAt : thread.lastVisitedAt;
  if (!effectiveReadAt) return true;

  const lastReadAtMs = Date.parse(effectiveReadAt);
  if (Number.isNaN(lastReadAtMs)) return true;
  return completedAt > lastReadAtMs;
}

export function shouldClearThreadSelectionOnMouseDown(target: Node | null): boolean {
  if (target && "closest" in target && typeof target.closest === "function") {
    return !target.closest(THREAD_SELECTION_SAFE_SELECTOR);
  }
  return !target?.parentElement?.closest(THREAD_SELECTION_SAFE_SELECTOR);
}

export function orderItemsByPreferredIds<TItem, TId>(input: {
  items: readonly TItem[];
  preferredIds: readonly TId[];
  getId: (item: TItem) => TId;
}): TItem[] {
  const { getId, items, preferredIds } = input;
  if (preferredIds.length === 0) {
    return [...items];
  }

  const itemsById = new Map(items.map((item) => [getId(item), item] as const));
  const preferredIdSet = new Set(preferredIds);
  const emittedPreferredIds = new Set<TId>();
  const ordered = preferredIds.flatMap((id) => {
    if (emittedPreferredIds.has(id)) {
      return [];
    }
    const item = itemsById.get(id);
    if (!item) {
      return [];
    }
    emittedPreferredIds.add(id);
    return [item];
  });
  const remaining = items.filter((item) => !preferredIdSet.has(getId(item)));
  return [...ordered, ...remaining];
}

export function resolveAdjacentThreadId<T>(input: {
  threadIds: readonly T[];
  currentThreadId: T | null;
  direction: ThreadTraversalDirection;
}): T | null {
  const { currentThreadId, direction, threadIds } = input;

  if (threadIds.length === 0) {
    return null;
  }

  if (currentThreadId === null) {
    return direction === "previous" ? (threadIds.at(-1) ?? null) : (threadIds[0] ?? null);
  }

  const currentIndex = threadIds.indexOf(currentThreadId);
  if (currentIndex === -1) {
    return null;
  }

  if (direction === "previous") {
    return currentIndex > 0 ? (threadIds[currentIndex - 1] ?? null) : null;
  }

  return currentIndex < threadIds.length - 1 ? (threadIds[currentIndex + 1] ?? null) : null;
}

export function isContextMenuPointerDown(input: {
  button: number;
  ctrlKey: boolean;
  isMac: boolean;
}): boolean {
  if (input.button === 2) return true;
  return input.isMac && input.button === 0 && input.ctrlKey;
}

const THREAD_ROW_BASE_CLASS_NAME =
  "h-7 w-full translate-x-0 cursor-pointer justify-start px-2 text-left select-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";

const THREAD_ROW_CLASS_NAME_SELECTED_ACTIVE = cn(
  THREAD_ROW_BASE_CLASS_NAME,
  "bg-primary/22 text-foreground font-medium hover:bg-primary/26 hover:text-foreground dark:bg-primary/30 dark:hover:bg-primary/36",
);
const THREAD_ROW_CLASS_NAME_SELECTED = cn(
  THREAD_ROW_BASE_CLASS_NAME,
  "bg-primary/15 text-foreground hover:bg-primary/19 hover:text-foreground dark:bg-primary/22 dark:hover:bg-primary/28",
);
const THREAD_ROW_CLASS_NAME_ACTIVE = cn(
  THREAD_ROW_BASE_CLASS_NAME,
  // The sidebar stylesheet adds the shared accent wash for the open chat in
  // both themes (index.css, `.cafe-thread-sidebar ... [data-active]`).
  "bg-sidebar-accent text-foreground font-medium hover:bg-sidebar-accent hover:text-foreground",
);
const THREAD_ROW_CLASS_NAME_DEFAULT = cn(
  THREAD_ROW_BASE_CLASS_NAME,
  "text-muted-foreground hover:bg-accent hover:text-foreground",
);

export function resolveThreadRowClassName(input: {
  isActive: boolean;
  isSelected: boolean;
}): string {
  if (input.isSelected && input.isActive) {
    return THREAD_ROW_CLASS_NAME_SELECTED_ACTIVE;
  }

  if (input.isSelected) {
    return THREAD_ROW_CLASS_NAME_SELECTED;
  }

  if (input.isActive) {
    return THREAD_ROW_CLASS_NAME_ACTIVE;
  }

  return THREAD_ROW_CLASS_NAME_DEFAULT;
}

export function resolveThreadStatusPill(input: {
  thread: ThreadStatusInput;
}): ThreadStatusPill | null {
  const { thread } = input;

  if (thread.hasPendingApprovals) {
    return getThreadStatusPill("Pending Approval");
  }

  if (thread.hasPendingUserInput) {
    return getThreadStatusPill("Awaiting Input");
  }

  if (thread.session?.status === "running") {
    return getThreadStatusPill("Working");
  }

  if (thread.session?.status === "connecting") {
    return getThreadStatusPill("Connecting");
  }

  if (
    thread.liveWork &&
    isLiveWorkRuntimeCurrent(thread.liveWork.runtimeId, thread.session) &&
    thread.liveWork.taskCount + thread.liveWork.agentCount > 0
  ) {
    return getThreadStatusPill("Background work");
  }

  const hasPlanReadyPrompt =
    !thread.hasPendingUserInput &&
    thread.interactionMode === "plan" &&
    isLatestTurnSettled(thread.latestTurn, thread.session) &&
    thread.hasActionableProposedPlan;
  if (hasPlanReadyPrompt) {
    return getThreadStatusPill("Plan Ready");
  }

  // Restart reconciliation closes an orphaned turn as interrupted and retains
  // its failure in lastError. It still needs the unread failure indicator; an
  // ordinary interruption without an error keeps its existing presentation.
  // Only inspect error presence, never diagnostic prose.
  const unseenCompletion = hasUnseenCompletion(thread);
  const unseenFailure =
    unseenCompletion &&
    (thread.latestTurn?.state === "error" ||
      (thread.latestTurn?.state === "interrupted" && Boolean(thread.session?.lastError)));

  // A chat waiting for its next scheduled follow-up is not finished: show the
  // clock instead of the completed/idle state. An unseen failure still wins so
  // the error is not hidden behind the schedule.
  if (thread.scheduledFollowUpAt !== undefined && !unseenFailure) {
    return getThreadStatusPill("Scheduled");
  }

  if (unseenCompletion) {
    return getThreadStatusPill(unseenFailure ? "Failed" : "Completed");
  }

  return null;
}

export function resolveProjectStatusIndicator(
  statuses: ReadonlyArray<ThreadStatusPill | null>,
): ThreadStatusPill | null {
  let highestPriorityStatus: ThreadStatusPill | null = null;

  for (const status of statuses) {
    if (status === null) continue;
    if (
      highestPriorityStatus === null ||
      THREAD_STATUS_PRIORITY[status.label] > THREAD_STATUS_PRIORITY[highestPriorityStatus.label]
    ) {
      highestPriorityStatus = status;
    }
  }

  return highestPriorityStatus;
}

/**
 * Short, count-aware phrases for the collapsed overflow toggle. The full
 * status label stays available through each row once the list is expanded.
 */
function hiddenThreadStatusCountLabel(status: ThreadStatusPill["label"], count: number): string {
  switch (status) {
    case "Pending Approval":
      return uiText("{count, plural, one {# needs approval} other {# need approval}}", { count });
    case "Awaiting Input":
      return uiText("{count, plural, one {# needs input} other {# need input}}", { count });
    case "Working":
      return uiText("{count} working", { count });
    case "Background work":
      return uiText("{count} running background work", { count });
    case "Connecting":
      return uiText("{count} connecting", { count });
    case "Plan Ready":
      return uiText("{count, plural, one {# plan ready} other {# plans ready}}", { count });
    case "Failed":
      return uiText("{count} failed", { count });
    case "Scheduled":
      return uiText("{count} scheduled", { count });
    case "Completed":
      return uiText("{count} unread", { count });
  }
}

export interface HiddenThreadStatusSummary {
  /** Pill whose dot/color represents the summarized group. */
  readonly status: ThreadStatusPill;
  readonly count: number;
  /** Visible summary text, e.g. "1 needs approval" or "2 working". */
  readonly text: string;
}

/**
 * Summarizes chats hidden behind a collapsed sidebar list by their most
 * urgent status, using the same priority as the collapsed-project dot.
 *
 * The "updated" sort follows each chat's latest user message rather than
 * provider activity, so a long-running turn, or a later approval/input
 * request, can sink below the preview count. Working and Connecting share a
 * priority and are counted together; the group is presented as working when
 * any member is actually running.
 */
export function summarizeHiddenThreadStatuses(
  statuses: ReadonlyArray<ThreadStatusPill | null>,
): HiddenThreadStatusSummary | null {
  const highestPriorityStatus = resolveProjectStatusIndicator(statuses);
  if (highestPriorityStatus === null) {
    return null;
  }
  const priority = THREAD_STATUS_PRIORITY[highestPriorityStatus.label];
  const group = statuses.filter(
    (status): status is ThreadStatusPill =>
      status !== null && THREAD_STATUS_PRIORITY[status.label] === priority,
  );
  const status = group.find((member) => member.label === "Working") ?? highestPriorityStatus;
  return {
    status,
    count: group.length,
    text: hiddenThreadStatusCountLabel(status.label, group.length),
  };
}

export function getFallbackThreadIdAfterDelete<
  T extends Pick<Thread, "id" | "projectId" | "createdAt" | "updatedAt"> & ThreadSortInput,
>(input: {
  threads: readonly T[];
  deletedThreadId: T["id"];
  sortOrder: SidebarThreadSortOrder;
  deletedThreadIds?: ReadonlySet<T["id"]>;
}): T["id"] | null {
  const { deletedThreadId, deletedThreadIds, sortOrder, threads } = input;
  const deletedThread = threads.find((thread) => thread.id === deletedThreadId);
  if (!deletedThread) {
    return null;
  }

  return (
    sortThreads(
      threads.filter(
        (thread) =>
          thread.projectId === deletedThread.projectId &&
          thread.id !== deletedThreadId &&
          !deletedThreadIds?.has(thread.id),
      ),
      sortOrder,
    )[0]?.id ?? null
  );
}
export function getProjectSortTimestamp(
  project: SidebarProject,
  projectThreads: readonly ThreadSortInput[],
  sortOrder: Exclude<SidebarProjectSortOrder, "manual">,
): number {
  if (projectThreads.length > 0) {
    return projectThreads.reduce(
      (latest, thread) => Math.max(latest, getThreadSortTimestamp(thread, sortOrder)),
      Number.NEGATIVE_INFINITY,
    );
  }

  if (sortOrder === "created_at") {
    return toSortableTimestamp(project.createdAt) ?? Number.NEGATIVE_INFINITY;
  }
  return toSortableTimestamp(project.updatedAt ?? project.createdAt) ?? Number.NEGATIVE_INFINITY;
}

export function sortProjectsForSidebar<
  TProject extends SidebarProject,
  TThread extends Pick<Thread, "projectId" | "createdAt" | "updatedAt"> & ThreadSortInput,
>(
  projects: readonly TProject[],
  threads: readonly TThread[],
  sortOrder: SidebarProjectSortOrder,
): TProject[] {
  if (sortOrder === "manual") {
    return [...projects];
  }

  const threadsByProjectId = new Map<string, TThread[]>();
  for (const thread of threads) {
    // Standalone chats are catalog entries, never synthetic project members.
    if (thread.projectId === null) continue;
    const existing = threadsByProjectId.get(thread.projectId) ?? [];
    existing.push(thread);
    threadsByProjectId.set(thread.projectId, existing);
  }

  return [...projects].toSorted((left, right) => {
    const rightTimestamp = getProjectSortTimestamp(
      right,
      threadsByProjectId.get(right.id) ?? [],
      sortOrder,
    );
    const leftTimestamp = getProjectSortTimestamp(
      left,
      threadsByProjectId.get(left.id) ?? [],
      sortOrder,
    );
    const byTimestamp =
      rightTimestamp === leftTimestamp ? 0 : rightTimestamp > leftTimestamp ? 1 : -1;
    if (byTimestamp !== 0) return byTimestamp;
    return left.name.localeCompare(right.name) || left.id.localeCompare(right.id);
  });
}

export interface VisibleSidebarTopLevelInput {
  readonly workspaceEnvironmentId?: EnvironmentId | null | undefined;
  readonly standaloneChatsExpanded: boolean;
  readonly standaloneCatalog: readonly StandaloneCatalogEntry[];
  readonly standaloneCatalogExpanded: boolean;
  readonly routeThreadKey: string | null;
  readonly sidebarThreadPreviewCount: number;
  readonly projectsSectionExpanded: boolean;
  readonly collapsedProjectsSectionProjects: readonly { readonly projectKey: string }[];
  readonly shownProjects: readonly { readonly projectKey: string }[];
  readonly hiddenProjectsOpen: boolean;
  readonly hiddenProjects: readonly { readonly projectKey: string }[];
  readonly threadsByProjectKey: ReadonlyMap<string, readonly SidebarThreadSummary[]>;
  readonly sidebarThreadSortOrder: SidebarThreadSortOrder;
  readonly projectExpandedById: Readonly<Record<string, boolean>>;
  readonly expandedThreadListsByProject: ReadonlySet<string>;
  readonly threadGroupIndex?: SidebarThreadGroupIndex | undefined;
}

/**
 * Collect the exact visible top-level rows in sidebar order, excluding nested
 * group members and archived or out-of-scope chats before applying preview
 * limits. Mirrors `SidebarStandaloneChats` and `SidebarProjectItem`.
 */
export function collectVisibleSidebarTopLevelThreads(
  input: VisibleSidebarTopLevelInput,
): SidebarThreadSummary[] {
  const {
    collapsedProjectsSectionProjects,
    expandedThreadListsByProject,
    hiddenProjects,
    hiddenProjectsOpen,
    projectExpandedById,
    projectsSectionExpanded,
    routeThreadKey,
    shownProjects,
    sidebarThreadPreviewCount,
    sidebarThreadSortOrder,
    standaloneCatalog,
    standaloneCatalogExpanded,
    standaloneChatsExpanded,
    threadsByProjectKey,
    workspaceEnvironmentId,
  } = input;
  const threadGroupIndex = input.threadGroupIndex ?? EMPTY_SIDEBAR_THREAD_GROUP_INDEX;
  const nestedThreadKeys = threadGroupIndex.nestedThreadKeys;
  const activeRootKey = sidebarRootThreadKey(threadGroupIndex, routeThreadKey);
  const matchesEnvironment = (thread: SidebarThreadSummary) =>
    workspaceEnvironmentId === undefined || thread.environmentId === workspaceEnvironmentId;

  const topLevelStandalone = standaloneCatalog.filter(
    (entry) =>
      entry.thread.archivedAt === null &&
      matchesEnvironment(entry.thread) &&
      !nestedThreadKeys.has(entry.key),
  );
  const visibleStandalone = (
    !standaloneChatsExpanded
      ? topLevelStandalone.filter((entry) => entry.key === activeRootKey)
      : standaloneCatalogExpanded
        ? topLevelStandalone
        : topLevelStandalone.slice(0, sidebarThreadPreviewCount)
  ).map((entry) => entry.thread);

  const visibleProjects = !projectsSectionExpanded
    ? collapsedProjectsSectionProjects
    : [...shownProjects, ...(hiddenProjectsOpen ? hiddenProjects : [])];
  const visibleProjectThreads = visibleProjects.flatMap((project) => {
    const projectThreads = sortThreads(
      (threadsByProjectKey.get(project.projectKey) ?? []).filter(
        (thread) =>
          thread.archivedAt === null &&
          matchesEnvironment(thread) &&
          !nestedThreadKeys.has(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))),
      ),
      sidebarThreadSortOrder,
    );
    const projectExpanded = projectExpandedById[project.projectKey] ?? true;
    const pinnedCollapsedThread =
      !projectExpanded && activeRootKey
        ? (projectThreads.find(
            (thread) =>
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === activeRootKey,
          ) ?? null)
        : null;
    const shouldShowThreadPanel = projectExpanded || pinnedCollapsedThread !== null;
    if (!shouldShowThreadPanel) {
      return [];
    }
    const isThreadListExpanded = expandedThreadListsByProject.has(project.projectKey);
    const hasOverflowingThreads = projectThreads.length > sidebarThreadPreviewCount;
    const previewThreads =
      isThreadListExpanded || !hasOverflowingThreads
        ? projectThreads
        : projectThreads.slice(0, sidebarThreadPreviewCount);
    return pinnedCollapsedThread ? [pinnedCollapsedThread] : previewThreads;
  });

  return [...visibleStandalone, ...visibleProjectThreads];
}

/**
 * Visible top-level thread keys in exact keyboard-jump (`Cmd+1..9`) and
 * adjacent-chat traversal order. Nested group children never consume top-level
 * jump slots, whether their group is expanded or collapsed.
 */
export function computeVisibleSidebarThreadKeys(input: VisibleSidebarTopLevelInput): string[] {
  return collectVisibleSidebarTopLevelThreads(input).map((thread) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
  );
}

export interface VisibleSidebarThreadsInput extends VisibleSidebarTopLevelInput {
  readonly expandedThreadGroupKeys: ReadonlySet<string> | readonly string[];
}

/**
 * Collect every chat currently visible in the Projects sidebar: visible
 * top-level standalone/project rows plus rendered nested group members
 * (expanded groups and the pinned path to `routeThreadKey`).
 */
export function collectVisibleSidebarThreads(
  input: VisibleSidebarThreadsInput,
): Map<string, SidebarThreadSummary> {
  const threadGroupIndex = input.threadGroupIndex ?? EMPTY_SIDEBAR_THREAD_GROUP_INDEX;
  const roots = collectVisibleSidebarTopLevelThreads(input);
  return collectVisibleThreadsFromRoots({
    roots,
    threadGroupIndex,
    expandedThreadGroupKeys: input.expandedThreadGroupKeys,
    activeThreadKey: input.routeThreadKey,
    ...(input.workspaceEnvironmentId !== undefined
      ? { environmentId: input.workspaceEnvironmentId }
      : {}),
  });
}

export interface MultiSelectTrashTarget {
  readonly key: string;
  readonly ref: ScopedThreadRef;
}

export interface MultiSelectTrashResolution {
  readonly targets: readonly MultiSelectTrashTarget[];
  readonly unresolvedKeys: readonly string[];
}

/**
 * Resolve selected sidebar keys against the exact map of currently visible,
 * unarchived chats in scope. Keys outside the active environment, archived
 * chats, hidden/collapsed rows, or mismatched keys are never admitted as trash
 * targets and are returned separately so callers never report them as trashed
 * or silently clear them from selection.
 */
export function resolveMultiSelectTrashTargets(input: {
  readonly selectedThreadKeys: Iterable<string>;
  readonly visibleThreadsByKey: ReadonlyMap<string, SidebarThreadSummary>;
  readonly environmentId?: EnvironmentId | null | undefined;
}): MultiSelectTrashResolution {
  const { environmentId, selectedThreadKeys, visibleThreadsByKey } = input;
  const targets: MultiSelectTrashTarget[] = [];
  const unresolvedKeys: string[] = [];
  const seen = new Set<string>();

  for (const key of selectedThreadKeys) {
    if (seen.has(key)) continue;
    seen.add(key);

    if (environmentId === null) {
      unresolvedKeys.push(key);
      continue;
    }

    const thread = visibleThreadsByKey.get(key);
    if (!thread || thread.archivedAt !== null) {
      unresolvedKeys.push(key);
      continue;
    }
    if (environmentId !== undefined && thread.environmentId !== environmentId) {
      unresolvedKeys.push(key);
      continue;
    }
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    if (scopedThreadKey(ref) !== key) {
      unresolvedKeys.push(key);
      continue;
    }
    targets.push({ key, ref });
  }

  return { targets, unresolvedKeys };
}

export interface ReconciledMultiSelectTrashResolution {
  readonly targets: readonly MultiSelectTrashTarget[];
  readonly deselectedKeys: readonly string[];
  readonly droppedKeys: readonly string[];
}

/**
 * Re-verify confirmed multi-select Trash targets after the context menu
 * resolves. Never adds keys selected after menu open, never trashes keys
 * deselected while the menu was open, aborts if the workspace environment
 * changed, and rechecks visibility, archive state, and exact thread identity.
 */
export function reconcileConfirmedMultiSelectTrashTargets(input: {
  readonly initialTargets: readonly MultiSelectTrashTarget[];
  readonly currentSelectedThreadKeys: ReadonlySet<string>;
  readonly visibleThreadsByKey: ReadonlyMap<string, SidebarThreadSummary>;
  readonly openedEnvironmentId?: EnvironmentId | null | undefined;
  readonly currentEnvironmentId?: EnvironmentId | null | undefined;
}): ReconciledMultiSelectTrashResolution {
  const {
    currentEnvironmentId,
    currentSelectedThreadKeys,
    initialTargets,
    openedEnvironmentId,
    visibleThreadsByKey,
  } = input;

  if (openedEnvironmentId !== currentEnvironmentId || currentEnvironmentId === null) {
    return {
      targets: [],
      deselectedKeys: [],
      droppedKeys: initialTargets.map((target) => target.key),
    };
  }

  const targets: MultiSelectTrashTarget[] = [];
  const deselectedKeys: string[] = [];
  const droppedKeys: string[] = [];
  const seen = new Set<string>();

  for (const initial of initialTargets) {
    if (seen.has(initial.key)) continue;
    seen.add(initial.key);

    if (!currentSelectedThreadKeys.has(initial.key)) {
      deselectedKeys.push(initial.key);
      continue;
    }
    const thread = visibleThreadsByKey.get(initial.key);
    if (
      !thread ||
      thread.archivedAt !== null ||
      thread.environmentId !== initial.ref.environmentId ||
      thread.id !== initial.ref.threadId ||
      (currentEnvironmentId !== undefined && thread.environmentId !== currentEnvironmentId) ||
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) !== initial.key
    ) {
      droppedKeys.push(initial.key);
      continue;
    }
    targets.push(initial);
  }

  return { targets, deselectedKeys, droppedKeys };
}
