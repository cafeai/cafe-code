import { PluginViews } from "../renderPlugins/PluginViews";
import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";
import { UiMessage } from "~/i18n";
import {
  ArchiveIcon,
  ArrowUpDownIcon,
  ChevronRightIcon,
  FolderPlusIcon,
  PencilIcon,
  HistoryIcon,
  PlusIcon,
  SearchIcon,
  SquarePenIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import { ChatPinIndicator } from "./ChatPinIndicator";
import { ThreadStatusDot, ThreadStatusLabelView } from "./ThreadStatusIndicators";
import { SegmentedControl } from "./ui/segmented-control";
import { ProjectFavicon } from "./ProjectFavicon";
import React, {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  memo,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useShallow } from "zustand/react/shallow";
import {
  DndContext,
  type DragCancelEvent,
  type CollisionDetection,
  MouseSensor,
  TouchSensor,
  type DragStartEvent,
  closestCorners,
  pointerWithin,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { CSS } from "@dnd-kit/utilities";
import {
  type ContextMenuItem,
  type DesktopUpdateState,
  type EnvironmentId,
  type ProviderThreadAssistantMessagesRepairResult,
  ProjectId,
  type ScopedThreadRef,
  type SidebarProjectGroupingMode,
} from "@cafecode/contracts";
import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@cafecode/client-runtime";
import { Link, useLocation, useNavigate, useParams, useRouter } from "@tanstack/react-router";
import {
  MAX_SIDEBAR_THREAD_PREVIEW_COUNT,
  MIN_SIDEBAR_THREAD_PREVIEW_COUNT,
  type SidebarProjectSortOrder,
  type SidebarThreadPreviewCount,
  type SidebarThreadSortOrder,
} from "@cafecode/contracts/settings";
import { useWorkspaceEnvironmentId, useIsSavedRemoteEnvironment } from "../environments/workspace";
import { useWorkspaceProjects, useWorkspaceSidebarThreads } from "../environments/workspaceData";
import { WorkspaceEnvironmentSelector } from "./WorkspaceEnvironmentSelector";
import { isElectron } from "../env";
import { getLocalShellCapabilities } from "../localCapabilities";
import { APP_VERSION } from "../branding";
import { CafeCodeWordmark, SidebarReleaseBadge } from "./CafeCodeWordmark";
import { useSidebarImage } from "../hooks/useSidebarImage";
import { useSidebarGlow } from "../sidebarGlow";
import { cn, isMacPlatform, newCommandId } from "../lib/utils";
import {
  selectBootstrapCompleteForEnvironment,
  selectSidebarThreadsForProjectRefs,
  useStore,
} from "../store";
import { useUiStateStore } from "../uiStateStore";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  shouldShowThreadJumpHintsForModifiers,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../keybindings";
import { useModelPickerOpen } from "../modelPickerOpenState";
import { useShortcutModifierState } from "../shortcutModifierState";
import { useDesktopDebugEnabled } from "../lib/desktopDebugState";
import { readLocalApi } from "../localApi";
import { useComposerDraftStore } from "../composerDraftStore";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useThreadActions } from "../hooks/useThreadActions";
import { canDuplicateThread, isThreadDuplicationPending } from "../lib/threadDuplication";
import { canMoveThread } from "../lib/threadMove";
import { openThreadMoveDialog } from "../threadMoveDialogStore";
import { ThreadMoveDialogHost } from "./ThreadMoveDialog";
import {
  buildThreadRouteParams,
  resolveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { copyThreadIdToClipboard } from "./threadClipboard";
import { formatRelativeTimeLabel } from "../timestampFormat";
import { SettingsSidebarNav } from "./settings/SettingsSidebarNav";
import { SidebarFooterNavigation } from "./SidebarFooterNavigation";
import { useTaskAtriumStore } from "./atrium/taskAtriumStore";
import { Kbd } from "./ui/kbd";
import {
  getArm64IntelBuildWarningDescription,
  getDesktopUpdateActionError,
  getDesktopUpdateInstallConfirmationMessage,
  getDesktopUpdateReleaseUrl,
  isDesktopUpdateButtonDisabled,
  resolveDesktopUpdateButtonAction,
  shouldShowArm64IntelBuildWarning,
  shouldToastDesktopUpdateActionResult,
  type DesktopUpdateButtonAction,
} from "./desktopUpdate.logic";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "./ui/alert";
import { Button } from "./ui/button";
import { ProgressBar } from "./ui/progress";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import {
  Menu,
  MenuGroup,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "./ui/menu";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "./ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import {
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarSeparator,
  useSidebar,
} from "./ui/sidebar";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { openThreadSecretsDialog } from "../cafeSecrets/threadSecretsDialogStore";
import {
  buildSidebarThreadContextMenuItems,
  threadTrashMenuLabel,
  collectVisibleSidebarThreads,
  computeVisibleSidebarThreadKeys,
  isProjectDeleteRequiresForceError,
  reconcileConfirmedMultiSelectTrashTargets,
  resolveAdjacentThreadId,
  resolveEffectiveSidebarMode,
  resolveMultiSelectTrashTargets,
  isContextMenuPointerDown,
  resolveProjectStatusIndicator,
  resolveThreadRowClassName,
  resolveThreadStatusPill,
  orderItemsByPreferredIds,
  shouldClearThreadSelectionOnMouseDown,
  sortProjectsForSidebar,
  summarizeHiddenThreadStatuses,
  threadStatusDisplayLabel,
  useThreadJumpHintVisibility,
  type HiddenThreadStatusSummary,
} from "./Sidebar.logic";
import { chatIsWorking } from "../lib/threadWork";
import {
  chatKey,
  EMPTY_PROJECT_CHATS,
  MIN_RECENT_PROJECT_CHATS,
  type ProjectChatList,
} from "./sidebar/projectChats";
import { useProjectChatLists } from "./sidebar/useProjectChatLists";
import { useNotificationRowRef } from "./sidebar/notificationReveal";
import { ProjectChatHistory } from "./sidebar/ProjectChatHistory";
import { SidebarUpdatePill } from "./sidebar/SidebarUpdatePill";
import { SidebarStatusBadge } from "./sidebar/SidebarStatusBadge";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { CommandDialogTrigger } from "./ui/command";
import { FirstRunHint } from "./FirstRunHint";
import {
  FIRST_RUN_HINT_KEYS,
  shouldShowAddProjectHint,
  withDismissedHint,
} from "../firstRunOnboarding";
import { readEnvironmentApi } from "../environmentApi";
import { getClientSettings, useSettings, useUpdateSettings } from "~/hooks/useSettings";
import { useDeviceKeybindings } from "../hooks/deviceKeybindingsState";
import {
  derivePhysicalProjectKey,
  deriveProjectGroupingOverrideKey,
  getProjectOrderKey,
  selectProjectGroupingSettings,
} from "../logicalProject";
import type { SidebarThreadSummary } from "../types";
import {
  buildPhysicalToLogicalProjectKeyMap,
  buildSidebarProjectSnapshots,
  type SidebarProjectGroupMember,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { SidebarProviderUpdatePill } from "./sidebar/SidebarProviderUpdatePill";
import { SidebarNewChatButton } from "./sidebar/SidebarNewChatButton";
import { SidebarThreadOverflowToggle } from "./sidebar/SidebarThreadOverflowToggle";
import { SidebarHiddenProjectsToggle } from "./sidebar/SidebarHiddenProjectsToggle";
import { SidebarSectionToggle } from "./sidebar/SidebarSectionToggle";
import { useHiddenThreadStatusSummary } from "./sidebar/useHiddenThreadStatusSummary";
import {
  clearHoveredThreadGroupOwner,
  setHoveredThreadGroupOwner,
  useThreadGroupOwnerHoverStore,
} from "./sidebar/threadGroupOwnerHover";
import {
  sidebarNestingIndentStyle,
  SidebarThreadGroupContext,
  SidebarThreadGroups,
  type SidebarThreadGroupContextValue,
} from "./sidebar/SidebarThreadGroups";
import {
  attachSidebarListAnimation,
  SIDEBAR_LIST_ANIMATION_MAX_ITEMS,
} from "./sidebar/sidebarListAnimation";
import {
  SidebarRowTooltipHost,
  SidebarRowTooltipHostContext,
} from "./sidebar/SidebarRowTooltipHost";
import {
  createExpandedThreadListsStore,
  type ExpandedThreadListsStore,
} from "./sidebar/expandedThreadListsStore";
import {
  buildSidebarThreadGroupIndex,
  collectSidebarThreadsWithGroupDescendants,
  collectVisibleThreadsFromRoots,
  sidebarRootThreadKey,
  type SidebarThreadGroupIndex,
} from "./sidebar/threadGroups.logic";
import { ThreadMetadataDialogHost, useThreadMetadataDialogStore } from "./ThreadMetadataDialog";
import {
  nextHiddenSidebarProjectKeys,
  partitionHiddenSidebarProjects,
  type HiddenSidebarProjectPruneScope,
} from "../sidebarHiddenProjects";
import { SidebarTriggerWithUnreadDot } from "./sidebar/unseenCompletions";
import { DeskSidebar } from "./desk/DeskSidebar";
import { subagentTabMenuItem, useOpenDeskSidebarChat } from "./desk/useOpenDeskSidebarChat";
import { useDeskStore } from "../deskStore";
import { deskTabKey } from "../deskModel";
import { renameThread } from "../threadRename";
import type { ThreadRouteTarget } from "../threadRoutes";
import {
  readScheduledFollowUpAtFrom,
  useScheduledFollowUpAt,
  useScheduledFollowupPresenceByEnvironment,
} from "./chat/scheduledFollowupPresence";
import { useHasOnScreenKeyboard } from "../hooks/useMediaQuery";
import { useLongPress } from "../hooks/useTouchGestures";
import { triggerHaptic } from "../lib/haptics";
import { SwipeableRow, type SwipeRowActionConfig } from "./ui/SwipeableRow";
import {
  buildStandaloneCatalog,
  type StandaloneCatalogEntry,
} from "./sidebar/standaloneNavigation.logic";

/** Projects and standalone chats share the same local tab commands. A
 * delayed native menu choice must still belong to the exact layout and a
 * current group member, even across an environment change or unmount. */
function useSubagentTabMenu(onOpen: (target: ThreadRouteTarget, preview?: boolean) => void) {
  const uiLocale = useUiLocale();
  const { index } = useContext(SidebarThreadGroupContext);
  const members = useRef<ReadonlySet<string> | null>(null);
  useLayoutEffect(() => {
    members.current = index.nestedThreadKeys;
    return () => {
      members.current = null;
    };
  }, [index.nestedThreadKeys]);
  return useCallback(
    (threadRef: ScopedThreadRef) => {
      const threadKey = scopedThreadKey(threadRef);
      if (!members.current?.has(threadKey)) return null;
      const { desk, openPolicy } = useDeskStore.getState();
      if (openPolicy !== "tabs" || threadRef.environmentId !== desk.environmentId) return null;
      const target = { kind: "server" as const, threadRef };
      const key = deskTabKey(target);
      const item = subagentTabMenuItem(desk, key, uiLocale);
      return {
        item,
        run: () => {
          const live = useDeskStore.getState();
          if (live.desk !== desk || live.openPolicy !== "tabs" || !members.current?.has(threadKey))
            return;
          if (item.id === "pin-tab") onOpen(target, false);
          else live.dispatch({ type: "unpinSubagent", key });
        },
      };
    },
    [onOpen, uiLocale],
  );
}

const SIDEBAR_SORT_LABELS: Record<SidebarProjectSortOrder, string> = {
  get updated_at() {
    return uiText("Last user message");
  },
  get created_at() {
    return uiText("Created at");
  },
  get manual() {
    return uiText("Manual");
  },
};
const SIDEBAR_THREAD_SORT_LABELS: Record<SidebarThreadSortOrder, string> = {
  get updated_at() {
    return uiText("Last user message");
  },
  get created_at() {
    return uiText("Created at");
  },
};
const EMPTY_THREAD_JUMP_LABELS = new Map<string, string>();
const ROW_BUTTON_RENDER = <div role="button" tabIndex={0} />;
const EMPTY_PROJECT_EXPANDED_BY_ID: Readonly<Record<string, boolean>> = {};
const EMPTY_EXPANDED_PROJECT_KEYS: ReadonlySet<string> = new Set();
const getEmptyExpandedProjectKeys = () => EMPTY_EXPANDED_PROJECT_KEYS;
const NOOP_SUBSCRIBE = () => () => {};
const DEFAULT_EXPANDED_THREAD_LISTS_STORE = createExpandedThreadListsStore();
const SidebarExpandedThreadListsContext = createContext<ExpandedThreadListsStore>(
  DEFAULT_EXPANDED_THREAD_LISTS_STORE,
);

type SidebarRowPresentation = Pick<
  typeof UI_PRESENTATION_SOURCES,
  "formatRelativeTimeLabel" | "threadStatusDisplayLabel"
>;

function useLastVisitedAtByThreadKeys(
  threadKeys: readonly string[],
): ReadonlyMap<string, string | null> {
  const cacheRef = useRef<{
    source: Readonly<Record<string, string>>;
    keys: readonly string[];
    result: ReadonlyMap<string, string | null>;
  } | null>(null);

  return useUiStateStore((state) => {
    const source = state.threadLastVisitedAtById;
    const cached = cacheRef.current;
    if (cached && cached.keys === threadKeys) {
      if (cached.source === source) {
        return cached.result;
      }
      let changed = false;
      for (const key of threadKeys) {
        if ((source[key] ?? null) !== (cached.result.get(key) ?? null)) {
          changed = true;
          break;
        }
      }
      if (!changed) {
        cacheRef.current = { source, keys: threadKeys, result: cached.result };
        return cached.result;
      }
    }
    const next = new Map<string, string | null>();
    for (const key of threadKeys) {
      next.set(key, source[key] ?? null);
    }
    cacheRef.current = { source, keys: threadKeys, result: next };
    return next;
  });
}
const PATH_SEPARATOR_REGEX = /[/\\]+/g;

function normalizePathForComparison(pathValue: string): string {
  return pathValue.trim().replace(PATH_SEPARATOR_REGEX, "/").replace(/\/+$/, "");
}

function pathContainsPath(parentPath: string, childPath: string): boolean {
  const parent = normalizePathForComparison(parentPath);
  const child = normalizePathForComparison(childPath);
  return child.startsWith(`${parent}/`);
}
const PROJECT_GROUPING_MODE_LABELS: Record<SidebarProjectGroupingMode, string> = {
  get repository() {
    return uiText("Group by repository");
  },
  get repository_path() {
    return uiText("Group by repository path");
  },
  get separate() {
    return uiText("Keep separate");
  },
};

function clampSidebarThreadPreviewCount(value: number): SidebarThreadPreviewCount {
  return Math.min(
    MAX_SIDEBAR_THREAD_PREVIEW_COUNT,
    Math.max(MIN_SIDEBAR_THREAD_PREVIEW_COUNT, value),
  ) as SidebarThreadPreviewCount;
}

function formatProjectMemberActionLabel(
  member: SidebarProjectGroupMember,
  groupedProjectCount: number,
): string {
  if (groupedProjectCount <= 1) {
    return member.name;
  }

  return member.environmentLabel
    ? uiText("{environment} — {path}", {
        environment: member.environmentLabel,
        path: member.cwd,
      })
    : member.cwd;
}

function projectGroupingModeDescription(mode: SidebarProjectGroupingMode): string {
  switch (mode) {
    case "repository":
      return uiText("Projects from the same repository share one sidebar row.");
    case "repository_path":
      return uiText("Projects group only when both the repository and repo-relative path match.");
    case "separate":
      return uiText("Every project path gets its own sidebar row.");
  }
}

function buildThreadJumpLabelMap(input: {
  keybindings: ReturnType<typeof useDeviceKeybindings>;
  platform: string;
  threadJumpCommandByKey: ReadonlyMap<
    string,
    NonNullable<ReturnType<typeof threadJumpCommandForIndex>>
  >;
}): ReadonlyMap<string, string> {
  if (input.threadJumpCommandByKey.size === 0) {
    return EMPTY_THREAD_JUMP_LABELS;
  }

  const shortcutLabelOptions = {
    platform: input.platform,
    context: {},
  } as const;
  const mapping = new Map<string, string>();
  for (const [threadKey, command] of input.threadJumpCommandByKey) {
    const label = shortcutLabelForCommand(input.keybindings, command, shortcutLabelOptions);
    if (label) {
      mapping.set(threadKey, label);
    }
  }
  return mapping.size > 0 ? mapping : EMPTY_THREAD_JUMP_LABELS;
}

interface SidebarThreadRowProps {
  thread: SidebarThreadSummary;
  notificationRowRef?: React.RefCallback<HTMLLIElement> | undefined;
  /** Rows inside an agent-created group are indented beneath their folder. */
  nestingDepth?: number;
  uiLocale: UiLocale;
  uiPresentation: SidebarRowPresentation;
  lastVisitedAt: string | null;
  scheduledFollowUpAt: string | null;
  isSelected: boolean;
  orderedProjectThreadKeys: readonly string[];
  isActive: boolean;
  jumpLabel: string | null;
  isRenaming: boolean;
  renamingTitle: string;
  setRenamingTitle: (title: string) => void;
  renamingInputRef: React.RefObject<HTMLInputElement | null>;
  renamingCommittedRef: React.RefObject<boolean>;
  handleThreadClick: (
    event: React.MouseEvent,
    threadRef: ScopedThreadRef,
    orderedProjectThreadKeys: readonly string[],
  ) => void;
  navigateToThread: (threadRef: ScopedThreadRef) => void;
  handleMultiSelectContextMenu: (position: { x: number; y: number }) => Promise<void>;
  handleThreadContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
  ) => Promise<void>;
  clearSelection: () => void;
  commitRename: (
    threadRef: ScopedThreadRef,
    newTitle: string,
    originalTitle: string,
  ) => Promise<void>;
  cancelRename: () => void;
  beginRename: (threadRef: ScopedThreadRef, title: string) => void;
  attemptArchiveThread: (threadRef: ScopedThreadRef) => Promise<void>;
}

type ThreadRepairDialogState =
  | {
      readonly phase: "running";
      readonly thread: SidebarThreadSummary;
    }
  | {
      readonly phase: "complete";
      readonly thread: SidebarThreadSummary;
      readonly result: ProviderThreadAssistantMessagesRepairResult;
    }
  | {
      readonly phase: "error";
      readonly thread: SidebarThreadSummary;
      readonly message: string;
    };

function repairDialogSkippedCount(result: ProviderThreadAssistantMessagesRepairResult): number {
  const counts = result.counts;
  return (
    counts.notEligible +
    counts.sourceNotFound +
    counts.ambiguousSource +
    counts.diverged +
    counts.upstreamUnavailable
  );
}

function RepairCountCell({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-border-subtle bg-muted px-3 py-2">
      <span className="block text-xs text-muted-foreground">{label}</span>
      <span className="font-medium tabular-nums">{value}</span>
    </div>
  );
}

function ThreadRepairProgressDialog({
  state,
  onClose,
}: {
  state: ThreadRepairDialogState | null;
  onClose: () => void;
}) {
  const uiLocale = useUiLocale();

  const running = state?.phase === "running";
  const result = state?.phase === "complete" ? state.result : null;
  const skipped = result ? repairDialogSkippedCount(result) : 0;

  return (
    <Dialog
      open={state !== null}
      onOpenChange={(open) => {
        if (!open && !running) {
          onClose();
        }
      }}
    >
      <DialogPopup className="max-w-md" showCloseButton={!running}>
        <DialogHeader>
          <DialogTitle>
            {uiText("Repair chat messages", undefined, undefined, uiLocale)}
          </DialogTitle>
          <DialogDescription>
            {state
              ? uiText('"{title}"', { title: state.thread.title }, undefined, uiLocale)
              : uiText("Repairing the selected chat.", undefined, undefined, uiLocale)}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-4">
          {running ? (
            <div className="space-y-3">
              <ProgressBar
                percent={null}
                aria-label={uiText("Repair progress", undefined, undefined, uiLocale)}
                className="h-2"
              />
              <p className="text-sm text-muted-foreground">
                {uiText("Checking saved and provider history…", undefined, undefined, uiLocale)}
              </p>
            </div>
          ) : null}

          {result ? (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2 text-sm">
                <RepairCountCell
                  label={uiText("Messages", undefined, undefined, uiLocale)}
                  value={result.counts.totalMessages}
                />
                <RepairCountCell
                  label={uiText("Repaired", undefined, undefined, uiLocale)}
                  value={result.counts.repaired}
                />
                <RepairCountCell
                  label={uiText("Already complete", undefined, undefined, uiLocale)}
                  value={result.counts.unchanged}
                />
                <RepairCountCell
                  label={uiText("Skipped", undefined, undefined, uiLocale)}
                  value={skipped}
                />
              </div>
              {/* Which history sources were consulted is diagnostic detail,
                  so it stays collapsed (docs/style-guide.md §10). */}
              <details className="group/repair-details text-xs text-muted-foreground">
                <summary className="focus-ring inline-flex cursor-pointer list-none items-center gap-1 rounded-sm select-none hover:text-foreground [&::-webkit-details-marker]:hidden">
                  <ChevronRightIcon className="size-3.5 transition-transform duration-(--duration-fast) group-open/repair-details:rotate-90" />
                  {uiText("Details", undefined, undefined, uiLocale)}
                </summary>
                <div className="mt-2 grid animate-enter-rise grid-cols-2 gap-2 text-sm">
                  <RepairCountCell
                    label={uiText("Local checks", undefined, undefined, uiLocale)}
                    value={result.counts.localAttempts}
                  />
                  <RepairCountCell
                    label={uiText("Upstream checks", undefined, undefined, uiLocale)}
                    value={result.counts.upstreamAttempts}
                  />
                </div>
              </details>
            </div>
          ) : null}

          {state?.phase === "error" ? (
            <Alert variant="error">
              <TriangleAlertIcon className="size-4" />
              <AlertTitle>
                {uiText("Could not repair chat", undefined, undefined, uiLocale)}
              </AlertTitle>
              <AlertDescription>{state.message}</AlertDescription>
            </Alert>
          ) : null}
        </DialogPanel>
        {!running ? (
          <DialogFooter>
            <Button onClick={onClose}>{uiText("Close", undefined, undefined, uiLocale)}</Button>
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

const SidebarThreadRenameInput = memo(function SidebarThreadRenameInput({
  threadRef,
  originalTitle,
  uiLocale,
  renamingTitle,
  setRenamingTitle,
  renamingInputRef,
  renamingCommittedRef,
  commitRename,
  cancelRename,
}: {
  threadRef: ScopedThreadRef;
  originalTitle: string;
  uiLocale: UiLocale;
  renamingTitle: string;
  setRenamingTitle: (title: string) => void;
  renamingInputRef: React.RefObject<HTMLInputElement | null>;
  renamingCommittedRef: React.RefObject<boolean>;
  commitRename: (
    threadRef: ScopedThreadRef,
    newTitle: string,
    originalTitle: string,
  ) => Promise<void>;
  cancelRename: () => void;
}) {
  const handleRenameInputRef = useCallback(
    (element: HTMLInputElement | null) => {
      if (element && renamingInputRef.current !== element) {
        renamingInputRef.current = element;
        element.focus();
        element.select();
      }
    },
    [renamingInputRef],
  );
  const handleRenameInputChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      setRenamingTitle(event.target.value);
    },
    [setRenamingTitle],
  );
  const handleRenameInputKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter") {
        event.preventDefault();
        renamingCommittedRef.current = true;
        void commitRename(threadRef, renamingTitle, originalTitle);
      } else if (event.key === "Escape") {
        event.preventDefault();
        renamingCommittedRef.current = true;
        cancelRename();
      }
    },
    [cancelRename, commitRename, originalTitle, renamingCommittedRef, renamingTitle, threadRef],
  );
  const handleRenameInputBlur = useCallback(() => {
    if (!renamingCommittedRef.current) {
      void commitRename(threadRef, renamingTitle, originalTitle);
    }
  }, [commitRename, originalTitle, renamingCommittedRef, renamingTitle, threadRef]);
  const handleRenameInputClick = useCallback((event: React.MouseEvent<HTMLInputElement>) => {
    event.stopPropagation();
  }, []);

  return (
    <input
      ref={handleRenameInputRef}
      aria-label={uiText("Chat title", undefined, undefined, uiLocale)}
      className="min-w-0 flex-1 truncate rounded-sm border border-ring bg-transparent px-0.5 text-base outline-none sm:text-ui"
      value={renamingTitle}
      onChange={handleRenameInputChange}
      onKeyDown={handleRenameInputKeyDown}
      onBlur={handleRenameInputBlur}
      onClick={handleRenameInputClick}
    />
  );
});

const SidebarThreadRowInner = memo(function SidebarThreadRowInner(
  props: SidebarThreadRowProps & {
    clusterHovered: boolean;
    ownsThreadGroups: boolean;
  },
) {
  const {
    orderedProjectThreadKeys,
    isActive,
    notificationRowRef,
    jumpLabel,
    uiLocale,
    uiPresentation,
    lastVisitedAt,
    scheduledFollowUpAt,
    isSelected,
    isRenaming,
    renamingTitle,
    setRenamingTitle,
    renamingInputRef,
    renamingCommittedRef,
    handleThreadClick,
    navigateToThread,
    handleMultiSelectContextMenu,
    handleThreadContextMenu,
    clearSelection,
    commitRename,
    cancelRename,
    beginRename,
    attemptArchiveThread,
    thread,
    nestingDepth = 0,
    clusterHovered,
    ownsThreadGroups,
  } = props;
  const threadRef = useMemo(
    () => scopeThreadRef(thread.environmentId, thread.id),
    [thread.environmentId, thread.id],
  );
  const threadKey = scopedThreadKey(threadRef);
  const isHighlighted = isActive || isSelected;
  const isThreadRunning = chatIsWorking(thread);
  const threadStatus = resolveThreadStatusPill({
    thread: {
      ...thread,
      ...(lastVisitedAt != null ? { lastVisitedAt } : {}),
      ...(scheduledFollowUpAt != null ? { scheduledFollowUpAt } : {}),
    },
  });
  const isTouchDevice = useHasOnScreenKeyboard();
  const threadMetaClassName = isTouchDevice
    ? "pointer-events-none transition-opacity duration-150"
    : "pointer-events-none transition-opacity duration-150 max-md:opacity-0 pointer-coarse:opacity-0 group-hover/menu-sub-item:opacity-0 group-focus-within/menu-sub-item:opacity-0";
  const handleMouseEnter = useCallback(() => {
    setHoveredThreadGroupOwner(threadKey);
  }, [threadKey]);
  const handleMouseLeave = useCallback(() => {
    clearHoveredThreadGroupOwner(threadKey);
  }, [threadKey]);
  const handleRowClick = useCallback(
    (event: React.MouseEvent) => {
      handleThreadClick(event, threadRef, orderedProjectThreadKeys);
    },
    [handleThreadClick, orderedProjectThreadKeys, threadRef],
  );
  const handleRowKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      // Nested actions own their native Enter/Space behavior.
      if (event.target !== event.currentTarget) return;
      if (event.key === "F2") {
        event.preventDefault();
        event.stopPropagation();
        beginRename(threadRef, thread.title);
        return;
      }
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      navigateToThread(threadRef);
    },
    [beginRename, navigateToThread, thread.title, threadRef],
  );
  const handleRowContextMenu = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault();
      const hasSelection = useThreadSelectionStore.getState().hasSelection();
      if (hasSelection && isSelected) {
        void handleMultiSelectContextMenu({
          x: event.clientX,
          y: event.clientY,
        });
        return;
      }

      if (hasSelection) {
        clearSelection();
      }
      void handleThreadContextMenu(threadRef, {
        x: event.clientX,
        y: event.clientY,
      });
    },
    [clearSelection, handleMultiSelectContextMenu, handleThreadContextMenu, isSelected, threadRef],
  );
  const handleBeginRenameClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      beginRename(threadRef, thread.title);
    },
    [beginRename, thread.title, threadRef],
  );
  const stopPropagationOnPointerDown = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      event.stopPropagation();
    },
    [],
  );
  const handleArchiveClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      void attemptArchiveThread(threadRef);
    },
    [attemptArchiveThread, threadRef],
  );

  const longPressHandlers = useLongPress({
    enabled: isTouchDevice && !isRenaming,
    onLongPress: (position) => {
      const hasSelection = useThreadSelectionStore.getState().hasSelection();
      if (hasSelection && isSelected) {
        void handleMultiSelectContextMenu(position);
        return;
      }
      if (hasSelection) {
        clearSelection();
      }
      void handleThreadContextMenu(threadRef, position);
    },
  });
  const swipeLeftAction = useMemo<SwipeRowActionConfig | undefined>(() => {
    if (!isTouchDevice || isRenaming) return undefined;
    if (!isThreadRunning) {
      return {
        label: uiText("Archive", undefined, undefined, uiLocale),
        icon: ArchiveIcon,
        tone: "primary",
        onTrigger: () => void attemptArchiveThread(threadRef),
        secondaryAction: {
          label: uiText("Rename", undefined, undefined, uiLocale),
          icon: PencilIcon,
          tone: "neutral",
          onTrigger: () => beginRename(threadRef, thread.title),
        },
      };
    }
    return {
      label: uiText("Rename", undefined, undefined, uiLocale),
      icon: PencilIcon,
      tone: "neutral",
      onTrigger: () => beginRename(threadRef, thread.title),
    };
  }, [
    attemptArchiveThread,
    beginRename,
    isRenaming,
    isThreadRunning,
    isTouchDevice,
    thread.title,
    threadRef,
    uiLocale,
  ]);

  return (
    <SidebarMenuSubItem
      ref={notificationRowRef}
      className="w-full"
      data-thread-item
      style={sidebarNestingIndentStyle(nestingDepth)}
      onMouseEnter={ownsThreadGroups ? handleMouseEnter : undefined}
      onMouseLeave={ownsThreadGroups ? handleMouseLeave : undefined}
    >
      <SwipeableRow disabled={!isTouchDevice || isRenaming} leftAction={swipeLeftAction}>
        <SidebarMenuSubButton
          render={ROW_BUTTON_RENDER}
          size="sm"
          isActive={isActive}
          data-thread-selected={isSelected ? "true" : undefined}
          data-cluster-hover={clusterHovered ? "true" : undefined}
          data-testid={`thread-row-${thread.id}`}
          className={`${resolveThreadRowClassName({
            isActive,
            isSelected,
          })} relative isolate`}
          onClick={handleRowClick}
          onKeyDown={handleRowKeyDown}
          onContextMenu={handleRowContextMenu}
          onTouchStart={longPressHandlers.onTouchStart}
          onTouchMove={longPressHandlers.onTouchMove}
          onTouchEnd={longPressHandlers.onTouchEnd}
          onTouchCancel={longPressHandlers.onTouchCancel}
          onClickCapture={longPressHandlers.onClickCapture}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
            <ThreadStatusLabelView
              status={threadStatus}
              displayLabel={
                threadStatus
                  ? uiPresentation.threadStatusDisplayLabel(threadStatus.label)
                  : undefined
              }
            />
            <ChatPinIndicator threadRef={threadRef} />
            {isRenaming ? (
              <SidebarThreadRenameInput
                threadRef={threadRef}
                originalTitle={thread.title}
                uiLocale={uiLocale}
                renamingTitle={renamingTitle}
                setRenamingTitle={setRenamingTitle}
                renamingInputRef={renamingInputRef}
                renamingCommittedRef={renamingCommittedRef}
                commitRename={commitRename}
                cancelRename={cancelRename}
              />
            ) : (
              <span
                className="min-w-0 flex-1 truncate text-ui"
                data-testid={`thread-title-${thread.id}`}
                data-sidebar-tooltip={thread.title}
                data-sidebar-tooltip-multiline="true"
              >
                {thread.title}
              </span>
            )}
          </div>
          {/* Keep row actions in one trailing cluster. The metadata reserves
            its normal width underneath, so revealing actions cannot move the
            title or leave the rename button stranded before the timestamp. */}
          <div
            className={cn(
              "ml-auto flex min-w-12 shrink-0 justify-end",
              !isTouchDevice && "max-md:min-w-20 pointer-coarse:min-w-20",
            )}
          >
            {!isTouchDevice ? (
              <div className="pointer-events-none absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-1 opacity-0 transition-opacity duration-150 max-md:pointer-events-auto max-md:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 group-hover/menu-sub-item:pointer-events-auto group-hover/menu-sub-item:opacity-100 group-focus-within/menu-sub-item:pointer-events-auto group-focus-within/menu-sub-item:opacity-100">
                {!isRenaming ? (
                  // The button stays a direct child of the action cluster;
                  // its own pointerdown guard still keeps row selection out.
                  <button
                    type="button"
                    data-thread-selection-safe
                    data-sidebar-tooltip={uiText("Rename (F2)", undefined, undefined, uiLocale)}
                    aria-label={uiText(
                      "Rename {value0}",
                      { value0: thread.title },
                      undefined,
                      uiLocale,
                    )}
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-subtle-foreground transition-colors duration-(--duration-fast) hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring max-md:size-8 pointer-coarse:size-8"
                    onPointerDown={stopPropagationOnPointerDown}
                    onClick={handleBeginRenameClick}
                  >
                    <PencilIcon className="size-3" />
                  </button>
                ) : null}
                {!isThreadRunning ? (
                  <button
                    type="button"
                    data-thread-selection-safe
                    data-testid={`thread-archive-${thread.id}`}
                    data-sidebar-tooltip={uiText("Archive", undefined, undefined, uiLocale)}
                    aria-label={uiText(
                      "Archive {value0}",
                      { value0: thread.title },
                      undefined,
                      uiLocale,
                    )}
                    className="inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-subtle-foreground transition-colors duration-(--duration-fast) hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring max-md:size-8 pointer-coarse:size-8"
                    onPointerDown={stopPropagationOnPointerDown}
                    onClick={handleArchiveClick}
                  >
                    <ArchiveIcon className="size-3.5" />
                  </button>
                ) : null}
              </div>
            ) : null}
            <span className={threadMetaClassName}>
              {jumpLabel ? (
                <span className="inline-flex h-5 items-center rounded-full border border-border bg-background px-1.5 font-mono text-2xs font-medium tracking-tight text-foreground shadow-sm">
                  {jumpLabel}
                </span>
              ) : (
                <span
                  className={`text-2xs tabular-nums ${
                    isHighlighted ? "text-muted-foreground" : "text-subtle-foreground"
                  }`}
                >
                  {uiPresentation.formatRelativeTimeLabel(
                    thread.latestUserMessageAt ?? thread.updatedAt ?? thread.createdAt,
                  )}
                </span>
              )}
            </span>
          </div>
        </SidebarMenuSubButton>
      </SwipeableRow>
    </SidebarMenuSubItem>
  );
});

const SidebarThreadRowGroupHover = memo(function SidebarThreadRowGroupHover(
  props: SidebarThreadRowProps,
) {
  const threadKey = scopedThreadKey(scopeThreadRef(props.thread.environmentId, props.thread.id));
  // A chat and its agent group rows are sibling list items, so CSS hover
  // cannot link them: hovering any of them marks the whole cluster.
  const clusterHovered = useThreadGroupOwnerHoverStore((state) => state.ownerKey === threadKey);
  useEffect(() => () => clearHoveredThreadGroupOwner(threadKey), [threadKey]);
  return <SidebarThreadRowInner {...props} clusterHovered={clusterHovered} ownsThreadGroups />;
});

const SidebarThreadRow = memo(function SidebarThreadRow(props: SidebarThreadRowProps) {
  if ((props.thread.ownedGroups?.length ?? 0) > 0) {
    return <SidebarThreadRowGroupHover {...props} />;
  }
  return <SidebarThreadRowInner {...props} clusterHovered={false} ownsThreadGroups={false} />;
});

const NestedSidebarThreadRow = memo(function NestedSidebarThreadRow(
  props: Omit<SidebarThreadRowProps, "lastVisitedAt" | "scheduledFollowUpAt">,
) {
  const threadKey = scopedThreadKey(scopeThreadRef(props.thread.environmentId, props.thread.id));
  const lastVisitedAt = useUiStateStore(
    (state) => state.threadLastVisitedAtById[threadKey] ?? null,
  );
  const scheduledFollowUpAt =
    useScheduledFollowUpAt(props.thread.environmentId, props.thread.id) ?? null;
  return (
    <SidebarThreadRow
      {...props}
      lastVisitedAt={lastVisitedAt}
      scheduledFollowUpAt={scheduledFollowUpAt}
    />
  );
});

const EMPTY_STANDALONE_ENTRIES: readonly StandaloneCatalogEntry[] = [];
const EMPTY_SIDEBAR_THREADS: readonly SidebarThreadSummary[] = [];

/**
 * Projectless saved chats share Projects' canonical row and mutation controls.
 * Local drafts stay in the composer/Desk until first send creates a canonical
 * thread. Closing a tab remains view-only.
 * This component intentionally receives shell metadata, not full chat history.
 */
/** Members nested in groups, keyed for context-menu and selection lookups. */
function groupMemberRows(index: SidebarThreadGroupIndex) {
  const rows: Array<readonly [string, SidebarThreadSummary]> = [];
  for (const nodes of index.groupsByOwnerKey.values()) {
    for (const node of nodes) {
      for (const member of node.members) {
        if (member.archivedAt !== null) continue;
        rows.push([scopedThreadKey(scopeThreadRef(member.environmentId, member.id)), member]);
      }
    }
  }
  return rows;
}

export const SidebarStandaloneChats = memo(function SidebarStandaloneChats({
  entries: allEntries,
  previewCount,
  expanded,
  sectionExpanded = true,
  activeTarget,
  jumpLabelByKey,
  onOpen,
  onExpansionChange,
  onSectionExpandedChange,
  onNewChat,
  newChatDisabled = false,
  onMultiSelectContextMenu,
}: {
  entries: readonly StandaloneCatalogEntry[];
  previewCount: number;
  expanded: boolean;
  /**
   * Whether the whole Chats section is open. Like a collapsed project, a
   * collapsed section still shows the chat you are viewing.
   */
  sectionExpanded?: boolean;
  onSectionExpandedChange?: (expanded: boolean) => void;
  activeTarget: ThreadRouteTarget | null;
  jumpLabelByKey: ReadonlyMap<string, string>;
  onOpen: (target: ThreadRouteTarget, preview?: boolean) => void;
  onExpansionChange: (expanded: boolean) => void;
  onNewChat: () => void;
  newChatDisabled?: boolean;
  /**
   * Optional workspace-scoped multi-select handler owned by `Sidebar`. When
   * omitted (e.g., standalone mounts), falls back to resolving only rows
   * currently visible inside this section.
   */
  onMultiSelectContextMenu?: (position: { x: number; y: number }) => Promise<void>;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const hasTooltipHost = useContext(SidebarRowTooltipHostContext);
  const { index: threadGroupIndex, notificationRowRef } = useContext(SidebarThreadGroupContext);
  // Group members render beneath their parent chat, not as top-level rows.
  const entries = useMemo(
    () => allEntries.filter((entry) => !threadGroupIndex.nestedThreadKeys.has(entry.key)),
    [allEntries, threadGroupIndex],
  );

  const [renamingThreadKey, setRenamingThreadKey] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState("");
  const renamingInputRef = useRef<HTMLInputElement | null>(null);
  const renamingCommittedRef = useRef(false);
  const { archiveThreadWithUndo, moveThreadToTrash, moveThreadsToTrash, duplicateThread } =
    useThreadActions();
  const deletingThreadKeysRef = useRef(new Set<string>());
  const selectedThreadKeys = useThreadSelectionStore((state) => state.selectedThreadKeys);
  const clearSelection = useThreadSelectionStore((state) => state.clearSelection);
  const toggleSelection = useThreadSelectionStore((state) => state.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((state) => state.rangeSelectTo);
  const removeFromSelection = useThreadSelectionStore((state) => state.removeFromSelection);
  const orderedKeys = useMemo(() => entries.map((entry) => entry.key), [entries]);
  const standaloneEnvironmentIds = useMemo(
    () => [...new Set(entries.map((entry) => entry.thread.environmentId))],
    [entries],
  );
  const scheduledPresence = useScheduledFollowupPresenceByEnvironment(standaloneEnvironmentIds);
  // Context-menu lookups also cover nested members rendered inside groups.
  const rowsByKey = useMemo(
    () =>
      new Map([
        ...allEntries.map((entry) => [entry.key, entry.thread] as const),
        ...groupMemberRows(threadGroupIndex),
      ]),
    [allEntries, threadGroupIndex],
  );
  const rowsByKeyRef = useRef(rowsByKey);
  const activeEntryKey =
    activeTarget?.kind === "server" ? scopedThreadKey(activeTarget.threadRef) : null;
  // A collapsed section still shows the open chat, via its top-level parent.
  const activeRootKey = sidebarRootThreadKey(threadGroupIndex, activeEntryKey);
  useLayoutEffect(() => {
    if (
      notificationRowRef &&
      sectionExpanded &&
      !expanded &&
      entries.findIndex((entry) => entry.key === activeRootKey) >= previewCount
    ) {
      onExpansionChange(true);
    }
  }, [
    notificationRowRef,
    sectionExpanded,
    expanded,
    entries,
    activeRootKey,
    previewCount,
    onExpansionChange,
  ]);
  const visibleEntries = useMemo(
    () =>
      !sectionExpanded
        ? entries.filter((entry) => entry.key === activeRootKey)
        : expanded
          ? entries
          : entries.slice(0, previewCount),
    [activeRootKey, entries, expanded, previewCount, sectionExpanded],
  );
  const localMultiSelectStateRef = useRef({
    visibleEntries,
    threadGroupIndex,
    activeEntryKey,
  });
  useLayoutEffect(() => {
    rowsByKeyRef.current = rowsByKey;
    localMultiSelectStateRef.current = { visibleEntries, threadGroupIndex, activeEntryKey };
  }, [rowsByKey, visibleEntries, threadGroupIndex, activeEntryKey]);
  const visibleEntryKeys = useMemo(
    () => visibleEntries.map((entry) => entry.key),
    [visibleEntries],
  );
  const lastVisitedAtByThreadKey = useLastVisitedAtByThreadKeys(visibleEntryKeys);
  const handleToggleOverflow = useCallback(
    () => onExpansionChange(!expanded),
    [expanded, onExpansionChange],
  );
  const hiddenEntryCount = Math.max(0, entries.length - previewCount);
  // Chats the summary describes: every chat while the section is collapsed
  // (shown on its header), otherwise those beyond the preview ("N more").
  const summarizedEntries = useMemo(
    () =>
      !sectionExpanded
        ? entries
        : expanded
          ? EMPTY_STANDALONE_ENTRIES
          : entries.slice(previewCount),
    [entries, expanded, previewCount, sectionExpanded],
  );
  const summarizedThreads = useMemo(
    () =>
      collectSidebarThreadsWithGroupDescendants(
        threadGroupIndex,
        summarizedEntries.map((entry) => entry.thread),
      ),
    [summarizedEntries, threadGroupIndex],
  );
  // Visible rows resolve their own status; only the summarized rows are read.
  const hiddenSummary = useHiddenThreadStatusSummary(
    summarizedThreads,
    summarizedThreads.length > 0,
  );
  const cancelRename = useCallback(() => {
    setRenamingThreadKey(null);
    renamingInputRef.current = null;
  }, []);
  const beginRename = useCallback((threadRef: ScopedThreadRef, title: string) => {
    setRenamingThreadKey(scopedThreadKey(threadRef));
    setRenamingTitle(title);
    renamingCommittedRef.current = false;
  }, []);
  const commitRename = useCallback(
    async (threadRef: ScopedThreadRef, title: string, originalTitle: string) => {
      const key = scopedThreadKey(threadRef);
      renamingCommittedRef.current = true;
      try {
        await renameThread(threadRef, title, originalTitle);
      } catch {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText("Could not rename chat", undefined, undefined, uiLocale),
            description: uiText(
              "Check the chat title and reconnect to its environment before trying again.",
              undefined,
              undefined,
              uiLocale,
            ),
          }),
        );
      } finally {
        setRenamingThreadKey((current) => (current === key ? null : current));
      }
    },
    [uiLocale],
  );
  const attemptArchiveThread = useCallback(
    async (threadRef: ScopedThreadRef) => {
      try {
        await archiveThreadWithUndo(threadRef);
        removeFromSelection([scopedThreadKey(threadRef)]);
      } catch {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText("Could not archive chat", undefined, undefined, uiLocale),
            description: uiText(
              "Check the chat's connection and current activity before trying again.",
              undefined,
              undefined,
              uiLocale,
            ),
          }),
        );
      }
    },
    [archiveThreadWithUndo, removeFromSelection, uiLocale],
  );
  const navigateToThread = useCallback(
    (threadRef: ScopedThreadRef) => onOpen({ kind: "server", threadRef }),
    [onOpen],
  );
  const attemptDeleteThread = useCallback(
    async (threadRef: ScopedThreadRef) => {
      const key = scopedThreadKey(threadRef);
      if (deletingThreadKeysRef.current.has(key)) return;
      deletingThreadKeysRef.current.add(key);
      try {
        await moveThreadToTrash(threadRef);
      } catch {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText("Could not delete chat", undefined, undefined, uiLocale),
            description: uiText(
              "Reconnect to the chat''s environment before trying again.",
              undefined,
              undefined,
              uiLocale,
            ),
          }),
        );
      } finally {
        deletingThreadKeysRef.current.delete(key);
      }
    },
    [moveThreadToTrash, uiLocale],
  );
  const handleThreadClick = useCallback(
    (event: React.MouseEvent, threadRef: ScopedThreadRef, keys: readonly string[]) => {
      const key = scopedThreadKey(threadRef);
      if (isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey) {
        event.preventDefault();
        toggleSelection(key);
      } else if (event.shiftKey) {
        event.preventDefault();
        rangeSelectTo(key, keys);
      } else {
        onOpen({ kind: "server", threadRef }, event.detail < 2);
      }
    },
    [onOpen, rangeSelectTo, toggleSelection],
  );
  const getTabMenu = useSubagentTabMenu(onOpen);
  const handleThreadContextMenu = useCallback(
    async (threadRef: ScopedThreadRef, position: { x: number; y: number }) => {
      const api = readLocalApi();
      const thread = rowsByKey.get(scopedThreadKey(threadRef));
      if (!api || !thread) return;
      const running = chatIsWorking(thread);
      const pinned = useUiStateStore.getState().pinnedThreadKeys.has(scopedThreadKey(threadRef));
      const tabMenu = getTabMenu(threadRef);
      const duplicateAvailable =
        canDuplicateThread(thread) && !isThreadDuplicationPending(threadRef);
      const action = await api.contextMenu.show(
        [
          {
            id: "copy-thread-id",
            label: uiText("Copy chat reference", undefined, undefined, uiLocale),
          },
          { id: "rename", label: uiText("Rename", undefined, undefined, uiLocale) },
          pinned
            ? { id: "unpin", label: uiText("Unpin chat", undefined, undefined, uiLocale) }
            : { id: "pin", label: uiText("Pin chat", undefined, undefined, uiLocale) },
          ...(tabMenu ? [tabMenu.item] : []),
          {
            id: "edit-metadata",
            label: uiText("Edit metadata…", undefined, undefined, uiLocale),
          },
          {
            id: "duplicate",
            label: uiText("Duplicate chat", undefined, undefined, uiLocale),
            disabled: !duplicateAvailable,
          },
          {
            id: "move",
            label: uiText("Move to project…", undefined, undefined, uiLocale),
            disabled: !canMoveThread(thread),
          },
          {
            id: "archive",
            label: uiText("Archive", undefined, undefined, uiLocale),
            disabled: running,
          },
          { id: "secrets", label: uiText("Secrets…", undefined, undefined, uiLocale) },
          {
            id: "delete",
            label: threadTrashMenuLabel(Boolean(thread.ownedGroups?.length), uiLocale),
            destructive: true,
          },
        ],
        position,
      );
      if (tabMenu && action === tabMenu.item.id) {
        tabMenu.run();
        return;
      }
      if (action === "pin" || action === "unpin") {
        const key = scopedThreadKey(threadRef);
        if (rowsByKeyRef.current.has(key))
          useUiStateStore.getState().setThreadPinned(key, action === "pin");
        return;
      }
      if (action === "rename") beginRename(threadRef, thread.title);
      else if (action === "edit-metadata")
        useThreadMetadataDialogStore.getState().open({ threadRef, title: thread.title });
      else if (action === "secrets") openThreadSecretsDialog(threadRef, thread.title);
      else if (action === "move") {
        const current = rowsByKeyRef.current.get(scopedThreadKey(threadRef));
        if (canMoveThread(current)) openThreadMoveDialog(threadRef);
      } else if (action === "copy-thread-id") {
        await copyThreadIdToClipboard(threadRef.threadId, uiLocale);
      } else if (
        action === "duplicate" &&
        duplicateAvailable &&
        canDuplicateThread(rowsByKeyRef.current.get(scopedThreadKey(threadRef)))
      )
        await duplicateThread(threadRef);
      else if (action === "archive" && !running) {
        await attemptArchiveThread(threadRef);
      } else if (action === "delete") {
        await attemptDeleteThread(threadRef);
      }
    },
    [
      attemptArchiveThread,
      attemptDeleteThread,
      beginRename,
      duplicateThread,
      getTabMenu,
      rowsByKey,
      uiLocale,
    ],
  );
  const handleLocalMultiSelectContextMenu = useCallback(
    async (position: { x: number; y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      const readVisibleStandaloneThreads = () => {
        const current = localMultiSelectStateRef.current;
        return collectVisibleThreadsFromRoots({
          roots: current.visibleEntries.map((entry) => entry.thread),
          threadGroupIndex: current.threadGroupIndex,
          expandedThreadGroupKeys: useUiStateStore.getState().expandedThreadGroupKeys,
          activeThreadKey: current.activeEntryKey,
        });
      };
      // Resolve opaque scoped keys through currently visible rows only, never
      // by splitting untrusted ids or leaking unrelated project groups.
      const initialPlan = resolveMultiSelectTrashTargets({
        selectedThreadKeys: useThreadSelectionStore.getState().selectedThreadKeys,
        visibleThreadsByKey: readVisibleStandaloneThreads(),
      });
      if (initialPlan.targets.length === 0) return;
      const action = await api.contextMenu.show(
        [
          {
            id: "delete",
            label: uiText(
              "Move to Trash ({value0})",
              { value0: initialPlan.targets.length },
              undefined,
              uiLocale,
            ),
            destructive: true,
          },
        ],
        position,
      );
      if (action !== "delete") return;
      const confirmed = reconcileConfirmedMultiSelectTrashTargets({
        initialTargets: initialPlan.targets,
        currentSelectedThreadKeys: useThreadSelectionStore.getState().selectedThreadKeys,
        visibleThreadsByKey: readVisibleStandaloneThreads(),
      });
      if (confirmed.targets.length === 0) return;
      try {
        // One batch, one Undo toast for every chat that was moved.
        await moveThreadsToTrash(confirmed.targets.map((target) => target.ref));
        removeFromSelection(confirmed.targets.map((target) => target.key));
      } catch {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText("Could not delete selected chats", undefined, undefined, uiLocale),
            description: uiText(
              "Some chats may remain. Reconnect before trying again.",
              undefined,
              undefined,
              uiLocale,
            ),
          }),
        );
      }
    },
    [moveThreadsToTrash, removeFromSelection, uiLocale],
  );
  const handleMultiSelectContextMenu =
    onMultiSelectContextMenu ?? handleLocalMultiSelectContextMenu;
  // One row renderer for top-level chats and for members nested in groups,
  // so every row keeps the same rename/archive/selection/menu behavior.
  const renderStandaloneRow = (thread: SidebarThreadSummary, nestingDepth: number) => {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const isRenaming = renamingThreadKey === key;
    const sharedProps = {
      thread,
      nestingDepth,
      uiLocale,
      uiPresentation,
      isSelected: selectedThreadKeys.size > 0 && selectedThreadKeys.has(key),
      orderedProjectThreadKeys: orderedKeys,
      isActive: activeEntryKey === key,
      notificationRowRef: activeEntryKey === key ? notificationRowRef : undefined,
      jumpLabel: nestingDepth === 0 ? (jumpLabelByKey.get(key) ?? null) : null,
      isRenaming,
      renamingTitle: isRenaming ? renamingTitle : "",
      setRenamingTitle,
      renamingInputRef,
      renamingCommittedRef,
      handleThreadClick,
      navigateToThread,
      handleMultiSelectContextMenu,
      handleThreadContextMenu,
      clearSelection,
      commitRename,
      cancelRename,
      beginRename,
      attemptArchiveThread,
    };

    if (nestingDepth > 0) {
      return (
        <NestedSidebarThreadRow
          key={JSON.stringify(["server", thread.environmentId, thread.id])}
          {...sharedProps}
        />
      );
    }

    return (
      <SidebarThreadRow
        key={JSON.stringify(["server", thread.environmentId, thread.id])}
        {...sharedProps}
        lastVisitedAt={lastVisitedAtByThreadKey.get(key) ?? null}
        scheduledFollowUpAt={
          readScheduledFollowUpAtFrom(scheduledPresence, thread.environmentId, thread.id) ?? null
        }
      />
    );
  };

  const content = (
    <SidebarGroup
      aria-label={uiText("Standalone chats", undefined, undefined, uiLocale)}
      className="px-2 pt-2 pb-0"
    >
      {/* Same pl-2/pr-1.5 and 20px icon buttons as the Projects heading, so
          both labels share one left edge and the trailing icons line up. */}
      <div className="flex items-center justify-between pl-2 pr-1.5">
        {onSectionExpandedChange ? (
          <SidebarSectionToggle
            label={uiText("Chats", undefined, undefined, uiLocale)}
            expanded={sectionExpanded}
            onExpandedChange={onSectionExpandedChange}
            summary={hiddenSummary}
            testId="sidebar-chats-section-toggle"
            statusTestId="sidebar-chats-section-status"
          />
        ) : (
          <span className="label-overline">{uiText("Chats", undefined, undefined, uiLocale)}</span>
        )}
        <SidebarNewChatButton variant="section" disabled={newChatDisabled} onClick={onNewChat} />
      </div>
      {/* The list owns the gap below the heading, so a collapsed, empty
          section adds no stray space above Projects. */}
      <SidebarMenuSub
        ref={
          visibleEntries.length <= SIDEBAR_LIST_ANIMATION_MAX_ITEMS
            ? attachSidebarListAnimation
            : undefined
        }
        className="mx-1 mt-1 mb-0 w-full translate-x-0 gap-0.5 overflow-hidden px-1.5 py-0 empty:mt-0"
      >
        {visibleEntries.map((entry) => (
          <Fragment key={JSON.stringify(["server", entry.thread.environmentId, entry.thread.id])}>
            {renderStandaloneRow(entry.thread, 0)}
            {threadGroupIndex.groupsByOwnerKey.has(entry.key) ? (
              <SidebarThreadGroups
                ownerThread={entry.thread}
                depth={0}
                renderRow={renderStandaloneRow}
              />
            ) : null}
          </Fragment>
        ))}
        {sectionExpanded && hiddenEntryCount > 0 ? (
          <SidebarThreadOverflowToggle
            expanded={expanded}
            hiddenCount={hiddenEntryCount}
            hiddenSummary={hiddenSummary}
            onToggle={handleToggleOverflow}
          />
        ) : null}
      </SidebarMenuSub>
      {sectionExpanded && entries.length === 0 ? (
        <p className="mt-1 px-3 py-1 text-xs text-subtle-foreground">
          {uiText("No chats yet", undefined, undefined, uiLocale)}
        </p>
      ) : null}
    </SidebarGroup>
  );

  return hasTooltipHost ? content : <SidebarRowTooltipHost>{content}</SidebarRowTooltipHost>;
});

interface SidebarProjectThreadListProps {
  primaryEnvironmentId: EnvironmentId;
  uiLocale: UiLocale;
  uiPresentation: SidebarRowPresentation;
  lastVisitedAtByThreadKey: ReadonlyMap<string, string | null>;
  scheduledPresence: ReturnType<typeof useScheduledFollowupPresenceByEnvironment>;
  memberCwdByScopedProjectKey: ReadonlyMap<string, string>;
  projectExpanded: boolean;
  hasOverflowingThreads: boolean;
  hiddenThreadCount: number;
  hiddenThreadSummary: HiddenThreadStatusSummary | null;
  orderedProjectThreadKeys: readonly string[];
  renderedThreads: readonly SidebarThreadSummary[];
  showEmptyThreadState: boolean;
  shouldShowThreadPanel: boolean;
  isThreadListExpanded: boolean;
  activeRouteThreadKey: string | null;
  threadJumpLabelByKey: ReadonlyMap<string, string>;
  renamingThreadKey: string | null;
  renamingTitle: string;
  setRenamingTitle: (title: string) => void;
  renamingInputRef: React.RefObject<HTMLInputElement | null>;
  renamingCommittedRef: React.RefObject<boolean>;
  handleThreadClick: (
    event: React.MouseEvent,
    threadRef: ScopedThreadRef,
    orderedProjectThreadKeys: readonly string[],
  ) => void;
  navigateToThread: (threadRef: ScopedThreadRef) => void;
  handleMultiSelectContextMenu: (position: { x: number; y: number }) => Promise<void>;
  handleThreadContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
  ) => Promise<void>;
  clearSelection: () => void;
  commitRename: (
    threadRef: ScopedThreadRef,
    newTitle: string,
    originalTitle: string,
  ) => Promise<void>;
  cancelRename: () => void;
  beginRename: (threadRef: ScopedThreadRef, title: string) => void;
  attemptArchiveThread: (threadRef: ScopedThreadRef) => Promise<void>;
  onToggleThreadListExpanded: () => void;
  onOpenHistory: (() => void) | null;
}

const SidebarProjectThreadList = memo(function SidebarProjectThreadList(
  props: SidebarProjectThreadListProps,
) {
  const {
    primaryEnvironmentId: _primaryEnvironmentId,
    uiLocale,
    uiPresentation,
    lastVisitedAtByThreadKey,
    scheduledPresence,
    memberCwdByScopedProjectKey: _memberCwdByScopedProjectKey,
    projectExpanded,
    hasOverflowingThreads,
    hiddenThreadCount,
    hiddenThreadSummary,
    orderedProjectThreadKeys,
    renderedThreads,
    showEmptyThreadState,
    shouldShowThreadPanel,
    isThreadListExpanded,
    activeRouteThreadKey,
    threadJumpLabelByKey,
    renamingThreadKey,
    renamingTitle,
    setRenamingTitle,
    renamingInputRef,
    renamingCommittedRef,
    handleThreadClick,
    navigateToThread,
    handleMultiSelectContextMenu,
    handleThreadContextMenu,
    clearSelection,
    commitRename,
    cancelRename,
    beginRename,
    attemptArchiveThread,
    onToggleThreadListExpanded,
    onOpenHistory,
  } = props;

  const { index: threadGroupIndex, notificationRowRef } = useContext(SidebarThreadGroupContext);
  const selectedThreadKeys = useThreadSelectionStore((state) => state.selectedThreadKeys);

  // Shared by top-level rows and members nested in agent-created groups.
  const renderProjectRow = (thread: SidebarThreadSummary, nestingDepth: number) => {
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const isRenaming = renamingThreadKey === threadKey;
    const baseProps = {
      thread,
      nestingDepth,
      uiLocale,
      uiPresentation,
      isSelected: selectedThreadKeys.size > 0 && selectedThreadKeys.has(threadKey),
      orderedProjectThreadKeys,
      isActive: activeRouteThreadKey === threadKey,
      notificationRowRef: activeRouteThreadKey === threadKey ? notificationRowRef : undefined,
      jumpLabel: nestingDepth === 0 ? (threadJumpLabelByKey.get(threadKey) ?? null) : null,
      isRenaming,
      renamingTitle: isRenaming ? renamingTitle : "",
      setRenamingTitle,
      renamingInputRef,
      renamingCommittedRef,
      handleThreadClick,
      navigateToThread,
      handleMultiSelectContextMenu,
      handleThreadContextMenu,
      clearSelection,
      commitRename,
      cancelRename,
      beginRename,
      attemptArchiveThread,
    };

    if (nestingDepth > 0) {
      return <NestedSidebarThreadRow key={threadKey} {...baseProps} />;
    }

    return (
      <SidebarThreadRow
        key={threadKey}
        {...baseProps}
        lastVisitedAt={lastVisitedAtByThreadKey.get(threadKey) ?? null}
        scheduledFollowUpAt={
          readScheduledFollowUpAtFrom(scheduledPresence, thread.environmentId, thread.id) ?? null
        }
      />
    );
  };

  return (
    <SidebarMenuSub
      ref={
        shouldShowThreadPanel && renderedThreads.length <= SIDEBAR_LIST_ANIMATION_MAX_ITEMS
          ? attachSidebarListAnimation
          : undefined
      }
      className="mx-1 my-0 w-full translate-x-0 gap-0.5 overflow-hidden px-1.5 py-0"
    >
      {shouldShowThreadPanel && showEmptyThreadState ? (
        <SidebarMenuSubItem className="w-full" data-thread-selection-safe>
          <div
            data-thread-selection-safe
            data-testid="sidebar-project-empty-chats"
            className="flex h-7 w-full translate-x-0 items-center px-2 text-left text-xs text-subtle-foreground"
          >
            <span>{uiText("No chats yet", undefined, undefined, uiLocale)}</span>
          </div>
        </SidebarMenuSubItem>
      ) : null}
      {shouldShowThreadPanel &&
        renderedThreads.map((thread) => {
          const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
          return (
            <Fragment key={threadKey}>
              {renderProjectRow(thread, 0)}
              {threadGroupIndex.groupsByOwnerKey.has(threadKey) ? (
                <SidebarThreadGroups ownerThread={thread} depth={0} renderRow={renderProjectRow} />
              ) : null}
            </Fragment>
          );
        })}

      {projectExpanded && hasOverflowingThreads ? (
        <SidebarThreadOverflowToggle
          expanded={isThreadListExpanded}
          hiddenCount={hiddenThreadCount}
          hiddenSummary={hiddenThreadSummary}
          onToggle={onToggleThreadListExpanded}
          recentCount={
            onOpenHistory && !isThreadListExpanded
              ? renderedThreads.length + hiddenThreadCount
              : undefined
          }
        />
      ) : null}
      {projectExpanded && onOpenHistory ? (
        <SidebarMenuSubItem className="w-full">
          <SidebarMenuSubButton
            render={<button type="button" />}
            size="sm"
            className="h-7 w-full translate-x-0 cursor-pointer gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
            data-testid="project-chat-history"
            onClick={onOpenHistory}
          >
            <HistoryIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-left">
              {uiText("Chat history", undefined, undefined, uiLocale)}
            </span>
            <ChevronRightIcon className="size-3.5 shrink-0" aria-hidden="true" />
          </SidebarMenuSubButton>
        </SidebarMenuSubItem>
      ) : null}
    </SidebarMenuSub>
  );
});

interface SidebarProjectItemProps {
  chats: ProjectChatList;
  project: SidebarProjectSnapshot;
  bootstrappedEnvironmentIds: ReadonlySet<string>;
  desktopDebugEnabled: boolean;
  activeRouteThreadKey: string | null;
  newThreadShortcutLabel: string | null;
  handleNewThread: ReturnType<typeof useNewThreadHandler>["handleNewThread"];
  archiveThreadWithUndo: ReturnType<typeof useThreadActions>["archiveThreadWithUndo"];
  moveThreadsToTrash: ReturnType<typeof useThreadActions>["moveThreadsToTrash"];
  duplicateThread: ReturnType<typeof useThreadActions>["duplicateThread"];
  onMultiSelectContextMenu: (position: { x: number; y: number }) => Promise<void>;
  threadJumpLabelByKey: ReadonlyMap<string, string>;
  dragInProgressRef: React.RefObject<boolean>;
  suppressProjectClickAfterDragRef: React.RefObject<boolean>;
  suppressProjectClickForContextMenuRef: React.RefObject<boolean>;
  isManualProjectSorting: boolean;
  dragHandleProps: SortableProjectHandleProps | null;
  /** Listed in the sidebar's Hidden group; its menu offers Show instead of Hide. */
  isHidden: boolean;
  /** View-only: never changes, stops or deletes the project or its chats. */
  onSetProjectHidden: (project: SidebarProjectSnapshot, hidden: boolean) => void;
}

const SidebarProjectItem = memo(function SidebarProjectItem(props: SidebarProjectItemProps) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const expandedThreadListsStore = useContext(SidebarExpandedThreadListsContext);

  const {
    project,
    bootstrappedEnvironmentIds,
    desktopDebugEnabled,
    activeRouteThreadKey,
    newThreadShortcutLabel,
    handleNewThread,
    archiveThreadWithUndo,
    moveThreadsToTrash,
    duplicateThread,
    onMultiSelectContextMenu,
    threadJumpLabelByKey,
    dragInProgressRef,
    suppressProjectClickAfterDragRef,
    suppressProjectClickForContextMenuRef,
    isManualProjectSorting,
    dragHandleProps,
    isHidden,
    onSetProjectHidden,
  } = props;
  const subscribeThreadListExpanded = useCallback(
    (listener: () => void) =>
      expandedThreadListsStore.subscribeProject(project.projectKey, listener),
    [expandedThreadListsStore, project.projectKey],
  );
  const getThreadListExpandedSnapshot = useCallback(
    () => expandedThreadListsStore.isExpanded(project.projectKey),
    [expandedThreadListsStore, project.projectKey],
  );
  const isThreadListExpanded = useSyncExternalStore(
    subscribeThreadListExpanded,
    getThreadListExpandedSnapshot,
    getThreadListExpandedSnapshot,
  );
  const handleToggleThreadListExpanded = useCallback(() => {
    if (expandedThreadListsStore.isExpanded(project.projectKey)) {
      expandedThreadListsStore.collapse(project.projectKey);
    } else {
      expandedThreadListsStore.expand(project.projectKey);
    }
  }, [expandedThreadListsStore, project.projectKey]);
  const [historyView, setHistoryView] = useState<"history" | "cleanup" | null>(null);
  const openHistory = useCallback(() => setHistoryView("history"), []);
  const projectGroupingSettings = useSettings(selectProjectGroupingSettings);
  const { updateSettings } = useUpdateSettings();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebar();
  const toggleProject = useUiStateStore((state) => state.toggleProject);
  const toggleThreadSelection = useThreadSelectionStore((state) => state.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((state) => state.rangeSelectTo);
  const clearSelection = useThreadSelectionStore((state) => state.clearSelection);
  const setSelectionAnchor = useThreadSelectionStore((state) => state.setAnchor);
  // Copying from a context menu has no inline anchor for a "copied"
  // confirmation, and a success toast for a trivial action is noise
  // (docs/style-guide.md §10). Only failures are reported.
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{
    path: string;
  }>({
    onError: (error) => {
      console.warn("Failed to copy path", { error });
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: uiText("Could not copy path", undefined, undefined, uiLocale),
        }),
      );
    },
  });
  const sidebarThreads = useStore(
    useShallow(
      useMemo(
        () => (state: import("../store").AppState) =>
          selectSidebarThreadsForProjectRefs(state, project.memberProjectRefs),
        [project.memberProjectRefs],
      ),
    ),
  );
  const { index: threadGroupIndex } = useContext(SidebarThreadGroupContext);
  // Context-menu lookups also cover group members, which can belong to any
  // project but are rendered beneath their parent chat here.
  const sidebarThreadByKey = useMemo(
    () =>
      new Map([
        ...sidebarThreads
          .filter((thread) => thread.archivedAt === null)
          .map(
            (thread) =>
              [scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread] as const,
          ),
        ...groupMemberRows(threadGroupIndex),
      ]),
    [sidebarThreads, threadGroupIndex],
  );
  // Keep a ref so callbacks can read the latest map without appearing in
  // dependency arrays (avoids invalidating every thread-row memo on each
  // thread-list change).
  const sidebarThreadByKeyRef = useRef(sidebarThreadByKey);
  sidebarThreadByKeyRef.current = sidebarThreadByKey;
  // Group members render beneath their parent chat, never as top-level rows.
  const projectThreads = useMemo(
    () =>
      threadGroupIndex.nestedThreadKeys.size === 0
        ? sidebarThreads
        : sidebarThreads.filter(
            (thread) =>
              !threadGroupIndex.nestedThreadKeys.has(
                scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
              ),
          ),
    [sidebarThreads, threadGroupIndex],
  );
  const projectEnvironmentIds = useMemo(
    () => project.memberProjects.map((member) => member.environmentId),
    [project.memberProjects],
  );
  const scheduledPresence = useScheduledFollowupPresenceByEnvironment(projectEnvironmentIds);
  const projectExpanded = useUiStateStore(
    (state) => state.projectExpandedById[project.projectKey] ?? true,
  );
  const projectThreadKeys = useMemo(
    () =>
      projectThreads.map((thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      ),
    [projectThreads],
  );
  const lastVisitedAtByThreadKey = useLastVisitedAtByThreadKeys(projectThreadKeys);
  const [renamingThreadKey, setRenamingThreadKey] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState("");
  const [projectRenameTarget, setProjectRenameTarget] = useState<SidebarProjectGroupMember | null>(
    null,
  );
  const [projectRenameTitle, setProjectRenameTitle] = useState("");
  const [projectGroupingTarget, setProjectGroupingTarget] =
    useState<SidebarProjectGroupMember | null>(null);
  const [projectGroupingSelection, setProjectGroupingSelection] = useState<
    SidebarProjectGroupingMode | "inherit"
  >("inherit");
  const [additionalDirectoriesTarget, setAdditionalDirectoriesTarget] =
    useState<SidebarProjectGroupMember | null>(null);
  const [additionalDirectoriesDraft, setAdditionalDirectoriesDraft] = useState<string[]>([]);
  const [additionalDirectoryInput, setAdditionalDirectoryInput] = useState("");
  const [additionalDirectoriesError, setAdditionalDirectoriesError] = useState<string | null>(null);
  const [additionalDirectoriesSubmitting, setAdditionalDirectoriesSubmitting] = useState(false);
  const [threadRepairDialog, setThreadRepairDialog] = useState<ThreadRepairDialogState | null>(
    null,
  );
  const renamingCommittedRef = useRef(false);
  const renamingInputRef = useRef<HTMLInputElement | null>(null);
  const memberProjectByScopedKey = useMemo(
    () =>
      new Map(
        project.memberProjects.map((member) => [
          scopedProjectKey(scopeProjectRef(member.environmentId, member.id)),
          member,
        ]),
      ),
    [project.memberProjects],
  );
  const memberCwdByScopedProjectKey = useMemo(
    () =>
      new Map(
        project.memberProjects.map((member) => [
          scopedProjectKey(scopeProjectRef(member.environmentId, member.id)),
          member.cwd,
        ]),
      ),
    [project.memberProjects],
  );
  const memberThreadCountByPhysicalKey = useMemo(() => {
    const counts = new Map<string, number>(
      project.memberProjects.map((member) => [member.physicalProjectKey, 0] as const),
    );
    for (const thread of projectThreads) {
      if (thread.projectId === null) continue;
      const member = memberProjectByScopedKey.get(
        scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
      );
      if (!member) {
        continue;
      }
      counts.set(member.physicalProjectKey, (counts.get(member.physicalProjectKey) ?? 0) + 1);
    }
    return counts;
  }, [memberProjectByScopedKey, project.memberProjects, projectThreads]);
  const projectBootstrapComplete = useMemo(
    () =>
      project.memberProjects.every((member) =>
        bootstrappedEnvironmentIds.has(member.environmentId),
      ),
    [bootstrappedEnvironmentIds, project.memberProjects],
  );

  const { recent: visibleProjectThreads, preview, older } = props.chats;
  const collapsedProjectThreads = useMemo(
    () =>
      projectExpanded
        ? EMPTY_SIDEBAR_THREADS
        : collectSidebarThreadsWithGroupDescendants(threadGroupIndex, visibleProjectThreads),
    [projectExpanded, threadGroupIndex, visibleProjectThreads],
  );
  const collapsedProjectThreadKeys = useMemo(
    () =>
      collapsedProjectThreads.map((thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      ),
    [collapsedProjectThreads],
  );
  const collapsedProjectLastVisitedAtByThreadKey = useLastVisitedAtByThreadKeys(
    collapsedProjectThreadKeys,
  );
  const projectStatus = useMemo(() => {
    if (projectExpanded) {
      return null;
    }
    return resolveProjectStatusIndicator(
      collapsedProjectThreads.map((thread) => {
        const lastVisitedAt = collapsedProjectLastVisitedAtByThreadKey.get(
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        );
        return resolveThreadStatusPill({
          thread: {
            ...thread,
            ...(lastVisitedAt !== null && lastVisitedAt !== undefined ? { lastVisitedAt } : {}),
            scheduledFollowUpAt: readScheduledFollowUpAtFrom(
              scheduledPresence,
              thread.environmentId,
              thread.id,
            ),
          },
        });
      }),
    );
  }, [
    collapsedProjectLastVisitedAtByThreadKey,
    collapsedProjectThreads,
    projectExpanded,
    scheduledPresence,
  ]);

  const pinnedCollapsedThread = useMemo(() => {
    // A chat open inside a group pins its top-level parent instead.
    const activeThreadKey =
      sidebarRootThreadKey(threadGroupIndex, activeRouteThreadKey ?? null) ?? undefined;
    if (!activeThreadKey || projectExpanded) {
      return null;
    }
    return (
      visibleProjectThreads.find(
        (thread) =>
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === activeThreadKey,
      ) ?? null
    );
  }, [activeRouteThreadKey, projectExpanded, threadGroupIndex, visibleProjectThreads]);

  const hiddenThreadCount = visibleProjectThreads.length - preview.length;
  const hasOverflowingThreads = hiddenThreadCount > 0;
  const shouldShowThreadPanel = projectExpanded || pinnedCollapsedThread !== null;
  const showEmptyThreadState =
    projectBootstrapComplete && projectExpanded && visibleProjectThreads.length === 0;
  const renderedThreads = useMemo(() => {
    if (!shouldShowThreadPanel) return EMPTY_SIDEBAR_THREADS;
    if (pinnedCollapsedThread) return [pinnedCollapsedThread];
    return isThreadListExpanded ? visibleProjectThreads : preview;
  }, [
    shouldShowThreadPanel,
    pinnedCollapsedThread,
    isThreadListExpanded,
    visibleProjectThreads,
    preview,
  ]);
  const orderedProjectThreadKeys = useMemo(() => renderedThreads.map(chatKey), [renderedThreads]);
  const overflowProjectThreads = useMemo(() => {
    if (!projectExpanded || !hasOverflowingThreads || isThreadListExpanded)
      return EMPTY_SIDEBAR_THREADS;
    const shown = new Set(preview);
    return collectSidebarThreadsWithGroupDescendants(
      threadGroupIndex,
      visibleProjectThreads.filter((thread) => !shown.has(thread)),
    );
  }, [
    hasOverflowingThreads,
    isThreadListExpanded,
    projectExpanded,
    preview,
    threadGroupIndex,
    visibleProjectThreads,
  ]);
  const hiddenThreadSummary = useHiddenThreadStatusSummary(
    overflowProjectThreads,
    overflowProjectThreads.length > 0,
  );

  const handleProjectButtonClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      if (suppressProjectClickForContextMenuRef.current) {
        suppressProjectClickForContextMenuRef.current = false;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (dragInProgressRef.current) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (suppressProjectClickAfterDragRef.current) {
        suppressProjectClickAfterDragRef.current = false;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (useThreadSelectionStore.getState().hasSelection()) {
        clearSelection();
      }
      toggleProject(project.projectKey);
    },
    [
      clearSelection,
      dragInProgressRef,
      project.projectKey,
      suppressProjectClickAfterDragRef,
      suppressProjectClickForContextMenuRef,
      toggleProject,
    ],
  );

  const handleProjectButtonKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      if (dragInProgressRef.current) {
        return;
      }
      toggleProject(project.projectKey);
    },
    [dragInProgressRef, project.projectKey, toggleProject],
  );

  const handleProjectButtonPointerDownCapture = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      suppressProjectClickForContextMenuRef.current = false;
      if (
        isContextMenuPointerDown({
          button: event.button,
          ctrlKey: event.ctrlKey,
          isMac: isMacPlatform(navigator.platform),
        })
      ) {
        event.stopPropagation();
      }

      suppressProjectClickAfterDragRef.current = false;
    },
    [suppressProjectClickAfterDragRef, suppressProjectClickForContextMenuRef],
  );

  const openProjectRenameDialog = useCallback((member: SidebarProjectGroupMember) => {
    setProjectRenameTarget(member);
    setProjectRenameTitle(member.name);
  }, []);

  const openAdditionalDirectoriesDialog = useCallback((member: SidebarProjectGroupMember) => {
    setAdditionalDirectoriesTarget(member);
    setAdditionalDirectoriesDraft([...(member.additionalWorkspaceRoots ?? [])]);
    setAdditionalDirectoryInput("");
    setAdditionalDirectoriesError(null);
  }, []);

  const openProjectGroupingDialog = useCallback(
    (member: SidebarProjectGroupMember) => {
      const overrideKey = deriveProjectGroupingOverrideKey(member);
      setProjectGroupingTarget(member);
      setProjectGroupingSelection(
        projectGroupingSettings.sidebarProjectGroupingOverrides?.[overrideKey] ?? "inherit",
      );
    },
    [projectGroupingSettings.sidebarProjectGroupingOverrides],
  );

  const removeProject = useCallback(
    async (member: SidebarProjectGroupMember, options: { force?: boolean } = {}): Promise<void> => {
      const projectApi = readEnvironmentApi(member.environmentId);
      if (!projectApi) {
        throw new Error("Project API unavailable.");
      }

      await projectApi.orchestration.dispatchCommand({
        type: "project.delete",
        commandId: newCommandId(),
        projectId: member.id,
        ...(options.force === true ? { force: true } : {}),
      });

      const memberProjectRef = scopeProjectRef(member.environmentId, member.id);
      const draftStore = useComposerDraftStore.getState();
      const projectDraftThread = draftStore.getDraftThreadByProjectRef(memberProjectRef);
      if (projectDraftThread) {
        draftStore.clearProjectDraftThreadById(memberProjectRef, projectDraftThread.draftId);
      }
      draftStore.clearProjectDraftThreadId(memberProjectRef);
    },
    [],
  );

  const confirmAndForceRemoveProject = useCallback(
    async (member: SidebarProjectGroupMember): Promise<void> => {
      const api = readLocalApi();
      if (!api) {
        return;
      }

      const memberProjectRef = scopeProjectRef(member.environmentId, member.id);
      const latestProjectThreads = selectSidebarThreadsForProjectRefs(useStore.getState(), [
        memberProjectRef,
      ]);
      const confirmed = await api.dialogs.confirm(
        latestProjectThreads.length > 0
          ? uiText(
              'Remove project "{name}" and delete its {count} {count, plural, one {chat} other {chats}}?\nPath: {path}\n{hasEnvironment, select, yes {Environment: {environment}\n} other {}}This permanently clears conversation history for those chats.\nThis removes only this project entry.\nThis action cannot be undone.',
              {
                name: member.name,
                count: latestProjectThreads.length,
                path: member.cwd,
                hasEnvironment: member.environmentLabel ? "yes" : "no",
                environment: member.environmentLabel ?? "",
              },
              undefined,
              uiLocale,
            )
          : uiText(
              'Force remove project "{name}"?\nPath: {path}\n{hasEnvironment, select, yes {Environment: {environment}\n} other {}}This project still has hidden or stale chats attached to it.\nThis removes the project entry and any chats still attached to it.\nThis action cannot be undone.',
              {
                name: member.name,
                path: member.cwd,
                hasEnvironment: member.environmentLabel ? "yes" : "no",
                environment: member.environmentLabel ?? "",
              },
              undefined,
              uiLocale,
            ),
      );
      if (!confirmed) {
        return;
      }

      await removeProject(member, { force: true });
    },
    [removeProject, uiLocale],
  );

  const showForceRemoveProjectToast = useCallback(
    (member: SidebarProjectGroupMember, description: string): void => {
      const forceToastId = toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: uiText(
            'Could not remove "{value0}"',
            { value0: member.name },
            undefined,
            uiLocale,
          ),
          description,
          actionVariant: "destructive",
          actionProps: {
            children: uiText("Force remove", undefined, undefined, uiLocale),
            onClick: () => {
              void (async () => {
                toastManager.close(forceToastId);
                await new Promise<void>((resolve) => {
                  window.setTimeout(resolve, 180);
                });
                await confirmAndForceRemoveProject(member);
              })().catch((forceError) => {
                const message =
                  forceError instanceof Error
                    ? forceError.message
                    : uiText(
                        "Unknown error force-removing project.",
                        undefined,
                        undefined,
                        uiLocale,
                      );
                console.error("Failed to force remove project", {
                  projectId: member.id,
                  environmentId: member.environmentId,
                  error: forceError,
                });
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: uiText(
                      'Failed to force remove "{value0}"',
                      { value0: member.name },
                      undefined,
                      uiLocale,
                    ),
                    description: message,
                  }),
                );
              });
            },
          },
        }),
      );
    },
    [confirmAndForceRemoveProject, uiLocale],
  );

  const handleRemoveProject = useCallback(
    async (member: SidebarProjectGroupMember) => {
      const api = readLocalApi();
      if (!api) {
        return;
      }

      const memberThreadCount = memberThreadCountByPhysicalKey.get(member.physicalProjectKey) ?? 0;
      if (memberThreadCount > 0) {
        const warningToastId = toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: uiText("Project is not empty", undefined, undefined, uiLocale),
            description: uiText(
              "Delete its chats first, or delete the project anyway.",
              undefined,
              undefined,
              uiLocale,
            ),
            actionVariant: "destructive",
            actionProps: {
              children: uiText("Delete anyway", undefined, undefined, uiLocale),
              onClick: () => {
                void (async () => {
                  toastManager.close(warningToastId);
                  await new Promise<void>((resolve) => {
                    window.setTimeout(resolve, 180);
                  });
                  await confirmAndForceRemoveProject(member);
                })().catch((error) => {
                  const message =
                    error instanceof Error
                      ? error.message
                      : uiText("Unknown error removing project.", undefined, undefined, uiLocale);
                  console.error("Failed to remove project", {
                    projectId: member.id,
                    environmentId: member.environmentId,
                    error,
                  });
                  toastManager.add(
                    stackedThreadToast({
                      type: "error",
                      title: uiText(
                        'Failed to remove "{value0}"',
                        { value0: member.name },
                        undefined,
                        uiLocale,
                      ),
                      description: message,
                    }),
                  );
                });
              },
            },
          }),
        );
        return;
      }

      const message = uiText(
        'Remove project "{name}"?\nPath: {path}\n{hasEnvironment, select, yes {Environment: {environment}\n} other {}}This removes only this project entry.',
        {
          name: member.name,
          path: member.cwd,
          hasEnvironment: member.environmentLabel ? "yes" : "no",
          environment: member.environmentLabel ?? "",
        },
        undefined,
        uiLocale,
      );
      const confirmed = await api.dialogs.confirm(message);
      if (!confirmed) {
        return;
      }

      try {
        await removeProject(member);
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : uiText("Unknown error removing project.", undefined, undefined, uiLocale);
        if (isProjectDeleteRequiresForceError(error)) {
          console.warn("Project removal requires force after backend invariant rejection", {
            projectId: member.id,
            environmentId: member.environmentId,
            error,
          });
          showForceRemoveProjectToast(
            member,
            uiText(
              "This project still has hidden or stale chats. Force remove clears them too.",
              undefined,
              undefined,
              uiLocale,
            ),
          );
          return;
        }
        console.error("Failed to remove project", {
          projectId: member.id,
          environmentId: member.environmentId,
          error,
        });
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText(
              'Failed to remove "{value0}"',
              { value0: member.name },
              undefined,
              uiLocale,
            ),
            description: message,
          }),
        );
      }
    },
    [
      confirmAndForceRemoveProject,
      memberThreadCountByPhysicalKey,
      removeProject,
      showForceRemoveProjectToast,
      uiLocale,
    ],
  );

  const handleProjectButtonContextMenu = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      suppressProjectClickForContextMenuRef.current = true;
      void (async () => {
        const api = readLocalApi();
        if (!api) return;

        const actionHandlers = new Map<string, () => Promise<void> | void>();
        const makeLeaf = (
          action: "rename" | "directories" | "grouping" | "copy-path" | "delete",
          member: SidebarProjectGroupMember,
          options?: {
            destructive?: boolean;
            disabled?: boolean;
          },
        ): ContextMenuItem<string> => {
          const id = `${action}:${member.physicalProjectKey}`;
          actionHandlers.set(id, () => {
            switch (action) {
              case "rename":
                openProjectRenameDialog(member);
                return;
              case "directories":
                openAdditionalDirectoriesDialog(member);
                return;
              case "grouping":
                openProjectGroupingDialog(member);
                return;
              case "copy-path":
                copyPathToClipboard(member.cwd, { path: member.cwd });
                return;
              case "delete":
                return handleRemoveProject(member);
            }
          });

          return {
            id,
            label: uiPresentation.formatProjectMemberActionLabel(
              member,
              project.groupedProjectCount,
            ),
            ...(options?.destructive ? { destructive: true } : {}),
            ...(options?.disabled ? { disabled: true } : {}),
          };
        };

        const buildTargetedItem = (
          action: "rename" | "directories" | "grouping" | "copy-path" | "delete",
          label: string,
          options?: {
            destructive?: boolean;
            isDisabled?: (member: SidebarProjectGroupMember) => boolean;
          },
        ): ContextMenuItem<string> => {
          if (project.memberProjects.length === 1) {
            const singleMember = project.memberProjects[0]!;
            return {
              ...makeLeaf(action, singleMember, {
                ...(options?.destructive ? { destructive: true } : {}),
                ...(options?.isDisabled?.(singleMember) ? { disabled: true } : {}),
              }),
              label,
            };
          }

          return {
            id: `${action}:submenu`,
            label,
            children: project.memberProjects.map((member) =>
              makeLeaf(action, member, {
                ...(options?.destructive ? { destructive: true } : {}),
                ...(options?.isDisabled?.(member) ? { disabled: true } : {}),
              }),
            ),
          };
        };

        const clicked = await api.contextMenu.show(
          [
            buildTargetedItem("rename", uiText("Rename project", undefined, undefined, uiLocale)),
            { id: "history", label: uiText("Chat history", undefined, undefined, uiLocale) },
            { id: "cleanup", label: uiText("Clean up chats…", undefined, undefined, uiLocale) },
            buildTargetedItem(
              "directories",
              uiText("Configure additional directories…", undefined, undefined, uiLocale),
            ),
            buildTargetedItem(
              "grouping",
              uiText("Project grouping…", undefined, undefined, uiLocale),
            ),
            buildTargetedItem(
              "copy-path",
              uiText("Copy Project Path", undefined, undefined, uiLocale),
            ),
            // One choice for the whole row: a grouped project hides or shows
            // all of its member folders together.
            {
              id: "visibility",
              label: isHidden
                ? uiText("Show project", undefined, undefined, uiLocale)
                : uiText("Hide project", undefined, undefined, uiLocale),
            },
            buildTargetedItem("delete", uiText("Remove project", undefined, undefined, uiLocale), {
              destructive: true,
            }),
          ],
          {
            x: event.clientX,
            y: event.clientY,
          },
        );

        if (!clicked) {
          return;
        }
        if (clicked === "history" || clicked === "cleanup") {
          setHistoryView(clicked);
          return;
        }
        if (clicked === "visibility") {
          onSetProjectHidden(project, !isHidden);
          return;
        }

        await actionHandlers.get(clicked)?.();
      })();
    },
    [
      copyPathToClipboard,
      handleRemoveProject,
      isHidden,
      onSetProjectHidden,
      openAdditionalDirectoriesDialog,
      openProjectGroupingDialog,
      openProjectRenameDialog,
      project,
      suppressProjectClickForContextMenuRef,
      uiLocale,
      uiPresentation,
    ],
  );

  const navigateToProjectTarget = useCallback(
    (target: ThreadRouteTarget) => {
      if (target.kind !== "server") return;
      const { threadRef } = target;
      if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
        clearSelection();
      }
      setSelectionAnchor(scopedThreadKey(threadRef));
      if (isMobile) {
        setOpenMobile(false);
      }
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      });
    },
    [clearSelection, isMobile, router, setOpenMobile, setSelectionAnchor],
  );
  const openSubagent = useOpenDeskSidebarChat(
    navigateToProjectTarget,
    threadGroupIndex.nestedThreadKeys,
  );
  const getTabMenu = useSubagentTabMenu(openSubagent);
  const navigateToThread = useCallback(
    (threadRef: ScopedThreadRef, preview = true) => {
      const target = { kind: "server" as const, threadRef };
      if (threadGroupIndex.nestedThreadKeys.has(scopedThreadKey(threadRef))) {
        openSubagent(target, preview);
        return;
      }
      if (!preview || getClientSettings().chatClickBehavior === "open")
        useDeskStore.getState().dispatch({ type: "open", target });
      navigateToProjectTarget(target);
    },
    [navigateToProjectTarget, openSubagent, threadGroupIndex.nestedThreadKeys],
  );

  const handleThreadClick = useCallback(
    (
      event: React.MouseEvent,
      threadRef: ScopedThreadRef,
      orderedProjectThreadKeys: readonly string[],
    ) => {
      const isMac = isMacPlatform(navigator.platform);
      const isModClick = isMac ? event.metaKey : event.ctrlKey;
      const isShiftClick = event.shiftKey;
      const threadKey = scopedThreadKey(threadRef);

      if (isModClick) {
        event.preventDefault();
        toggleThreadSelection(threadKey);
        return;
      }

      if (isShiftClick) {
        event.preventDefault();
        rangeSelectTo(threadKey, orderedProjectThreadKeys);
        return;
      }

      navigateToThread(threadRef, event.detail < 2);
    },
    [navigateToThread, rangeSelectTo, toggleThreadSelection],
  );

  const handleMultiSelectContextMenu = onMultiSelectContextMenu;

  const createThreadForProjectMember = useCallback(
    (member: SidebarProjectGroupMember) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      void handleNewThread(scopeProjectRef(member.environmentId, member.id));
    },
    [handleNewThread, isMobile, setOpenMobile],
  );

  const handleCreateThreadClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();

      if (project.memberProjects.length === 1) {
        createThreadForProjectMember(project.memberProjects[0]!);
        return;
      }

      void (async () => {
        const api = readLocalApi();
        if (!api) {
          return;
        }
        const clicked = await api.contextMenu.show(
          project.memberProjects.map((member) => ({
            id: member.physicalProjectKey,
            label: uiPresentation.formatProjectMemberActionLabel(
              member,
              project.groupedProjectCount,
            ),
          })),
          {
            x: event.clientX,
            y: event.clientY,
          },
        );
        if (!clicked) {
          return;
        }
        const targetMember = project.memberProjects.find(
          (member) => member.physicalProjectKey === clicked,
        );
        if (!targetMember) {
          return;
        }
        createThreadForProjectMember(targetMember);
      })();
    },
    [
      createThreadForProjectMember,
      project.groupedProjectCount,
      project.memberProjects,
      uiPresentation,
    ],
  );

  const attemptArchiveThread = useCallback(
    async (threadRef: ScopedThreadRef) => {
      try {
        await archiveThreadWithUndo(threadRef);
      } catch (error) {
        console.warn("Failed to archive chat", { error });
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText("Could not archive chat", undefined, undefined, uiLocale),
          }),
        );
      }
    },
    [archiveThreadWithUndo, uiLocale],
  );

  const cancelRename = useCallback(() => {
    setRenamingThreadKey(null);
    renamingInputRef.current = null;
  }, []);

  const beginRename = useCallback((threadRef: ScopedThreadRef, title: string) => {
    setRenamingThreadKey(scopedThreadKey(threadRef));
    setRenamingTitle(title);
    renamingCommittedRef.current = false;
  }, []);

  const commitRename = useCallback(
    async (threadRef: ScopedThreadRef, newTitle: string, originalTitle: string) => {
      const threadKey = scopedThreadKey(threadRef);
      const finishRename = () => {
        setRenamingThreadKey((current) => {
          if (current !== threadKey) return current;
          renamingInputRef.current = null;
          return null;
        });
      };

      const trimmed = newTitle.trim();
      if (trimmed.length === 0) {
        toastManager.add({
          type: "warning",
          title: uiText("Chat title can''t be empty", undefined, undefined, uiLocale),
        });
        finishRename();
        return;
      }
      if (trimmed === originalTitle) {
        finishRename();
        return;
      }
      try {
        await renameThread(threadRef, trimmed, originalTitle);
      } catch (error) {
        console.warn("Failed to rename chat", { error });
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText("Could not rename chat", undefined, undefined, uiLocale),
          }),
        );
      }
      finishRename();
    },
    [uiLocale],
  );

  const closeProjectRenameDialog = useCallback(() => {
    setProjectRenameTarget(null);
    setProjectRenameTitle("");
  }, []);

  const submitProjectRename = useCallback(async () => {
    if (!projectRenameTarget) {
      return;
    }

    const trimmed = projectRenameTitle.trim();
    if (trimmed.length === 0) {
      toastManager.add({
        type: "warning",
        title: uiText("Project title cannot be empty", undefined, undefined, uiLocale),
      });
      return;
    }

    if (trimmed === projectRenameTarget.name) {
      closeProjectRenameDialog();
      return;
    }

    const api = readEnvironmentApi(projectRenameTarget.environmentId);
    if (!api) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: uiText("Could not rename project", undefined, undefined, uiLocale),
          description: uiText(
            "Reconnect to the project''s environment and try again.",
            undefined,
            undefined,
            uiLocale,
          ),
        }),
      );
      return;
    }

    try {
      await api.orchestration.dispatchCommand({
        type: "project.meta.update",
        commandId: newCommandId(),
        projectId: projectRenameTarget.id,
        title: trimmed,
      });
      closeProjectRenameDialog();
    } catch (error) {
      console.warn("Failed to rename project", { error });
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: uiText("Could not rename project", undefined, undefined, uiLocale),
        }),
      );
    }
  }, [closeProjectRenameDialog, projectRenameTarget, projectRenameTitle, uiLocale]);

  const closeProjectGroupingDialog = useCallback(() => {
    setProjectGroupingTarget(null);
    setProjectGroupingSelection("inherit");
  }, []);

  const closeAdditionalDirectoriesDialog = useCallback(() => {
    if (additionalDirectoriesSubmitting) {
      return;
    }
    setAdditionalDirectoriesTarget(null);
    setAdditionalDirectoriesDraft([]);
    setAdditionalDirectoryInput("");
    setAdditionalDirectoriesError(null);
  }, [additionalDirectoriesSubmitting]);

  const addAdditionalDirectoryDraft = useCallback((pathValue: string) => {
    const trimmed = pathValue.trim();
    if (trimmed.length === 0) {
      return;
    }
    setAdditionalDirectoriesDraft((current) =>
      current.some(
        (entry) => normalizePathForComparison(entry) === normalizePathForComparison(trimmed),
      )
        ? current
        : [...current, trimmed],
    );
    setAdditionalDirectoryInput("");
    setAdditionalDirectoriesError(null);
  }, []);

  const canBrowseAdditionalDirectory = getLocalShellCapabilities(
    additionalDirectoriesTarget?.environmentId,
  ).canPickLocalFolder;

  const browseAdditionalDirectory = useCallback(async () => {
    if (!additionalDirectoriesTarget || !canBrowseAdditionalDirectory) {
      return;
    }
    const api = readLocalApi();
    if (!api) {
      return;
    }
    const selectedPath = await api.dialogs.pickFolder({
      initialPath: additionalDirectoriesTarget.cwd,
    });
    if (selectedPath) {
      addAdditionalDirectoryDraft(selectedPath);
    }
  }, [addAdditionalDirectoryDraft, additionalDirectoriesTarget, canBrowseAdditionalDirectory]);

  const removeAdditionalDirectoryDraft = useCallback((indexToRemove: number) => {
    setAdditionalDirectoriesDraft((current) =>
      current.filter((_, index) => index !== indexToRemove),
    );
  }, []);

  const submitAdditionalDirectories = useCallback(async () => {
    if (!additionalDirectoriesTarget) {
      return;
    }
    const api = readEnvironmentApi(additionalDirectoriesTarget.environmentId);
    if (!api) {
      setAdditionalDirectoriesError(
        uiText("Project API unavailable.", undefined, undefined, uiLocale),
      );
      return;
    }

    setAdditionalDirectoriesSubmitting(true);
    setAdditionalDirectoriesError(null);
    try {
      await api.orchestration.dispatchCommand({
        type: "project.meta.update",
        commandId: newCommandId(),
        projectId: additionalDirectoriesTarget.id,
        additionalWorkspaceRoots: additionalDirectoriesDraft,
      });
      setAdditionalDirectoriesTarget(null);
      setAdditionalDirectoriesDraft([]);
      setAdditionalDirectoryInput("");
    } catch (error) {
      setAdditionalDirectoriesError(
        error instanceof Error
          ? error.message
          : uiText("An error occurred.", undefined, undefined, uiLocale),
      );
    } finally {
      setAdditionalDirectoriesSubmitting(false);
    }
  }, [additionalDirectoriesDraft, additionalDirectoriesTarget, uiLocale]);

  const saveProjectGroupingPreference = useCallback(() => {
    if (!projectGroupingTarget) {
      return;
    }

    const overrideKey = deriveProjectGroupingOverrideKey(projectGroupingTarget);
    const nextOverrides = {
      ...projectGroupingSettings.sidebarProjectGroupingOverrides,
    };
    if (projectGroupingSelection === "inherit") {
      delete nextOverrides[overrideKey];
    } else {
      nextOverrides[overrideKey] = projectGroupingSelection;
    }
    updateSettings({
      sidebarProjectGroupingOverrides: nextOverrides,
    });
    closeProjectGroupingDialog();
  }, [
    closeProjectGroupingDialog,
    projectGroupingSelection,
    projectGroupingSettings.sidebarProjectGroupingOverrides,
    projectGroupingTarget,
    updateSettings,
  ]);

  const closeThreadRepairDialog = useCallback(() => {
    setThreadRepairDialog((current) => (current?.phase === "running" ? current : null));
  }, []);

  const startThreadRepair = useCallback(
    async (thread: SidebarThreadSummary) => {
      const api = readEnvironmentApi(thread.environmentId);
      if (!api) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText("Could not repair chat", undefined, undefined, uiLocale),
            description: uiText(
              "Reconnect to the chat''s environment and try again.",
              undefined,
              undefined,
              uiLocale,
            ),
          }),
        );
        return;
      }

      setThreadRepairDialog({ phase: "running", thread });
      try {
        const result = await api.orchestration.repairThreadAssistantMessages({
          threadId: thread.id,
          sourcePolicy: "local-then-upstream",
        });
        setThreadRepairDialog({ phase: "complete", thread, result });
      } catch (error) {
        setThreadRepairDialog({
          phase: "error",
          thread,
          message:
            error instanceof Error
              ? error.message
              : uiText("The repair request failed.", undefined, undefined, uiLocale),
        });
      }
    },
    [uiLocale],
  );

  const handleThreadContextMenu = useCallback(
    async (threadRef: ScopedThreadRef, position: { x: number; y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      const threadKey = scopedThreadKey(threadRef);
      const thread = sidebarThreadByKeyRef.current.get(threadKey) ?? null;
      if (!thread) return;
      const duplicateAvailable =
        canDuplicateThread(thread) && !isThreadDuplicationPending(threadRef);
      const tabMenu = getTabMenu(threadRef);
      const items = uiPresentation.buildSidebarThreadContextMenuItems({
        pinned: useUiStateStore.getState().pinnedThreadKeys.has(threadKey),
        ownsGroups: Boolean(thread.ownedGroups?.length),
        debugEnabled: desktopDebugEnabled,
        repairRunning: threadRepairDialog?.phase === "running",
        forkDisabled: !duplicateAvailable,
        moveDisabled: !canMoveThread(thread),
      });
      const clicked = await api.contextMenu.show(
        tabMenu ? [tabMenu.item, ...items] : items,
        position,
      );

      if (tabMenu && clicked === tabMenu.item.id) {
        tabMenu.run();
        return;
      }
      if (clicked === "pin" || clicked === "unpin") {
        if (sidebarThreadByKeyRef.current.has(threadKey))
          useUiStateStore.getState().setThreadPinned(threadKey, clicked === "pin");
        return;
      }
      if (clicked === "rename") {
        beginRename(threadRef, thread.title);
        return;
      }
      if (clicked === "edit-metadata") {
        useThreadMetadataDialogStore.getState().open({ threadRef, title: thread.title });
        return;
      }

      if (clicked === "fork") {
        // Keep the established menu ID while sharing the exact same native
        // duplication path as Desk and standalone chats. Recheck after choice.
        if (
          duplicateAvailable &&
          canDuplicateThread(sidebarThreadByKeyRef.current.get(threadKey))
        ) {
          await duplicateThread(threadRef);
        }
        return;
      }

      if (clicked === "move") {
        const current = sidebarThreadByKeyRef.current.get(threadKey);
        if (canMoveThread(current)) openThreadMoveDialog(threadRef);
        return;
      }
      if (clicked === "copy-thread-id") {
        await copyThreadIdToClipboard(threadRef.threadId, uiLocale);
        return;
      }
      if (clicked === "secrets") {
        openThreadSecretsDialog(threadRef, thread.title);
        return;
      }
      if (clicked === "repair-thread") {
        await startThreadRepair(thread);
        return;
      }
      if (clicked !== "delete") return;
      try {
        await moveThreadsToTrash([threadRef]);
      } catch {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText("Could not delete chat", undefined, undefined, uiLocale),
            description: uiText(
              "Reconnect to the chat''s environment before trying again.",
              undefined,
              undefined,
              uiLocale,
            ),
          }),
        );
      }
    },
    [
      beginRename,
      desktopDebugEnabled,
      duplicateThread,
      getTabMenu,
      moveThreadsToTrash,
      startThreadRepair,
      threadRepairDialog?.phase,
      uiLocale,
      uiPresentation,
    ],
  );

  const additionalDirectoryWarnings = additionalDirectoriesDraft.flatMap((candidate, index) =>
    additionalDirectoriesDraft.some(
      (other, otherIndex) => otherIndex !== index && pathContainsPath(other, candidate),
    )
      ? [
          uiText(
            "{path} is inside another configured directory.",
            { path: candidate },
            undefined,
            uiLocale,
          ),
        ]
      : [],
  );

  return (
    <>
      <div className="group/project-header relative">
        <SidebarMenuButton
          ref={isManualProjectSorting ? dragHandleProps?.setActivatorNodeRef : undefined}
          size="sm"
          className={`gap-2 px-2 py-1.5 pr-8 text-left hover:bg-accent group-hover/project-header:bg-accent group-hover/project-header:text-sidebar-accent-foreground max-md:pr-14 ${
            isManualProjectSorting ? "cursor-grab active:cursor-grabbing" : "cursor-pointer"
          }`}
          {...(isManualProjectSorting && dragHandleProps ? dragHandleProps.attributes : {})}
          {...(isManualProjectSorting && dragHandleProps ? dragHandleProps.listeners : {})}
          onPointerDownCapture={handleProjectButtonPointerDownCapture}
          onClick={handleProjectButtonClick}
          onKeyDown={handleProjectButtonKeyDown}
          onContextMenu={handleProjectButtonContextMenu}
        >
          {!projectExpanded && projectStatus ? (
            // A collapsed project shows its most urgent chat's state with the
            // same dot as the chat rows; hovering reveals the chevron.
            <span
              title={projectStatus.label}
              data-project-status={projectStatus.label}
              className={`-ml-0.5 relative inline-flex size-3.5 shrink-0 items-center justify-center ${projectStatus.colorClass}`}
            >
              <span className="absolute inset-0 flex items-center justify-center transition-opacity duration-(--duration-fast) group-hover/project-header:opacity-0">
                <ThreadStatusDot status={projectStatus} />
              </span>
              <span className="sr-only">{projectStatus.label}</span>
              <ChevronRightIcon
                aria-hidden="true"
                className="absolute inset-0 m-auto size-3.5 text-subtle-foreground opacity-0 transition-opacity duration-(--duration-fast) group-hover/project-header:opacity-100"
              />
            </span>
          ) : (
            <ChevronRightIcon
              className={`-ml-0.5 size-3.5 shrink-0 text-subtle-foreground transition-transform duration-(--duration-fast) ${
                projectExpanded ? "rotate-90" : ""
              }`}
            />
          )}
          <ProjectFavicon environmentId={project.environmentId} cwd={project.cwd} />
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span className="truncate text-ui font-medium text-foreground">
              {project.displayName}
            </span>
            {project.groupedProjectCount > 1 ? (
              <span className="shrink-0 text-2xs text-subtle-foreground">
                <UiMessage
                  message={"<slot1></slot1> projects"}
                  slots={{ slot1: project.groupedProjectCount }}
                />
              </span>
            ) : null}
          </span>
        </SidebarMenuButton>
        <Tooltip>
          <TooltipTrigger
            render={
              <div className="pointer-events-none absolute top-1 right-1.5 opacity-0 transition-opacity duration-150 max-md:pointer-events-auto max-md:opacity-100 group-hover/project-header:pointer-events-auto group-hover/project-header:opacity-100 group-focus-within/project-header:pointer-events-auto group-focus-within/project-header:opacity-100">
                <button
                  type="button"
                  aria-label={uiText(
                    "New chat in {value0}",
                    { value0: project.displayName },
                    undefined,
                    uiLocale,
                  )}
                  data-testid="new-thread-button"
                  className="inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-subtle-foreground transition-colors duration-(--duration-fast) hover:bg-secondary hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring max-md:size-8"
                  onClick={handleCreateThreadClick}
                >
                  <SquarePenIcon className="size-3.5" />
                </button>
              </div>
            }
          />
          <TooltipPopup side="top">
            {newThreadShortcutLabel
              ? uiText(
                  "New chat ({value0})",
                  { value0: newThreadShortcutLabel },
                  undefined,
                  uiLocale,
                )
              : uiText("New chat", undefined, undefined, uiLocale)}
          </TooltipPopup>
        </Tooltip>
      </div>

      <SidebarProjectThreadList
        primaryEnvironmentId={project.environmentId}
        uiLocale={uiLocale}
        uiPresentation={uiPresentation}
        lastVisitedAtByThreadKey={lastVisitedAtByThreadKey}
        scheduledPresence={scheduledPresence}
        memberCwdByScopedProjectKey={memberCwdByScopedProjectKey}
        projectExpanded={projectExpanded}
        hasOverflowingThreads={hasOverflowingThreads}
        hiddenThreadCount={hiddenThreadCount}
        hiddenThreadSummary={hiddenThreadSummary}
        orderedProjectThreadKeys={orderedProjectThreadKeys}
        renderedThreads={renderedThreads}
        showEmptyThreadState={showEmptyThreadState}
        shouldShowThreadPanel={shouldShowThreadPanel}
        isThreadListExpanded={isThreadListExpanded}
        activeRouteThreadKey={activeRouteThreadKey}
        threadJumpLabelByKey={threadJumpLabelByKey}
        renamingThreadKey={renamingThreadKey}
        renamingTitle={renamingTitle}
        setRenamingTitle={setRenamingTitle}
        renamingInputRef={renamingInputRef}
        renamingCommittedRef={renamingCommittedRef}
        handleThreadClick={handleThreadClick}
        navigateToThread={navigateToThread}
        handleMultiSelectContextMenu={handleMultiSelectContextMenu}
        handleThreadContextMenu={handleThreadContextMenu}
        clearSelection={clearSelection}
        commitRename={commitRename}
        cancelRename={cancelRename}
        beginRename={beginRename}
        attemptArchiveThread={attemptArchiveThread}
        onToggleThreadListExpanded={handleToggleThreadListExpanded}
        onOpenHistory={
          older.length > 0 || visibleProjectThreads.length >= MIN_RECENT_PROJECT_CHATS
            ? openHistory
            : null
        }
      />
      {historyView ? (
        <ProjectChatHistory
          key={project.environmentId}
          project={project}
          chats={props.chats}
          initialView={historyView}
          onClose={() => setHistoryView(null)}
          onOpen={navigateToThread}
        />
      ) : null}

      <ThreadRepairProgressDialog state={threadRepairDialog} onClose={closeThreadRepairDialog} />

      <Dialog
        open={projectRenameTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            closeProjectRenameDialog();
          }
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{uiText("Rename project", undefined, undefined, uiLocale)}</DialogTitle>
            <DialogDescription>
              {projectRenameTarget
                ? uiText(
                    "Update the title for {value0}.",
                    { value0: projectRenameTarget.cwd },
                    undefined,
                    uiLocale,
                  )
                : uiText("Update the project title.", undefined, undefined, uiLocale)}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            <div className="grid gap-1.5">
              <span className="text-xs font-medium text-foreground">
                {uiText("Project title", undefined, undefined, uiLocale)}
              </span>
              <Input
                aria-label={uiText("Project title", undefined, undefined, uiLocale)}
                value={projectRenameTitle}
                onChange={(event) => setProjectRenameTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void submitProjectRename();
                  }
                }}
              />
            </div>
            {projectRenameTarget?.environmentLabel ? (
              <p className="text-xs text-muted-foreground">
                <UiMessage
                  message={"Environment: <slot1></slot1>"}
                  slots={{ slot1: projectRenameTarget.environmentLabel }}
                />
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={closeProjectRenameDialog}>
              {uiText("Cancel", undefined, undefined, uiLocale)}
            </Button>
            <Button onClick={() => void submitProjectRename()}>
              {uiText("Save", undefined, undefined, uiLocale)}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={additionalDirectoriesTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            closeAdditionalDirectoriesDialog();
          }
        }}
      >
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {uiText("Additional directories", undefined, undefined, uiLocale)}
            </DialogTitle>
            <DialogDescription>
              {additionalDirectoriesTarget
                ? uiText(
                    "Configure directories available to agents for {value0}.",
                    {
                      value0: additionalDirectoriesTarget.cwd,
                    },
                    undefined,
                    uiLocale,
                  )
                : uiText(
                    "Configure directories available to agents.",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            <div className="grid gap-1.5">
              <span className="text-xs font-medium text-foreground">
                {uiText("Primary directory", undefined, undefined, uiLocale)}
              </span>
              <div className="min-h-9 overflow-hidden rounded-lg border bg-muted px-3 py-2 text-xs text-muted-foreground">
                <span className="block truncate">{additionalDirectoriesTarget?.cwd ?? ""}</span>
              </div>
            </div>

            <div className="grid gap-2">
              <span className="text-xs font-medium text-foreground">
                {uiText("Additional directories", undefined, undefined, uiLocale)}
              </span>
              {additionalDirectoriesDraft.length > 0 ? (
                <div className="grid gap-2">
                  {additionalDirectoriesDraft.map((directory, index) => (
                    <div key={directory} className="flex min-w-0 items-center gap-2">
                      <div className="min-w-0 flex-1 rounded-lg border bg-background px-3 py-2 text-xs">
                        <span className="block truncate">{directory}</span>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={uiText(
                          "Remove {value0}",
                          { value0: directory },
                          undefined,
                          uiLocale,
                        )}
                        onClick={() => removeAdditionalDirectoryDraft(index)}
                      >
                        <Trash2Icon className="size-4" />
                      </Button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="rounded-lg border border-dashed px-3 py-4 text-xs text-muted-foreground">
                  {uiText("No additional directories configured.", undefined, undefined, uiLocale)}
                </p>
              )}
            </div>

            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                aria-label={uiText("Additional directory path", undefined, undefined, uiLocale)}
                value={additionalDirectoryInput}
                placeholder={uiText("Absolute path", undefined, undefined, uiLocale)}
                onChange={(event) => setAdditionalDirectoryInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    addAdditionalDirectoryDraft(additionalDirectoryInput);
                  }
                }}
              />
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => addAdditionalDirectoryDraft(additionalDirectoryInput)}
                >
                  <PlusIcon className="size-4" />
                  {uiText("Add", undefined, undefined, uiLocale)}
                </Button>
                {canBrowseAdditionalDirectory ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void browseAdditionalDirectory()}
                  >
                    <FolderPlusIcon className="size-4" />
                    {uiText("Browse", undefined, undefined, uiLocale)}
                  </Button>
                ) : null}
              </div>
            </div>

            {additionalDirectoryWarnings.length > 0 ? (
              <Alert>
                <TriangleAlertIcon className="size-4" />
                <AlertTitle>
                  {uiText("Redundant directories", undefined, undefined, uiLocale)}
                </AlertTitle>
                <AlertDescription>{additionalDirectoryWarnings.join(" ")}</AlertDescription>
              </Alert>
            ) : null}

            {additionalDirectoriesError ? (
              <Alert variant="error">
                <TriangleAlertIcon className="size-4" />
                <AlertTitle>
                  {uiText("Unable to save directories", undefined, undefined, uiLocale)}
                </AlertTitle>
                <AlertDescription>{additionalDirectoriesError}</AlertDescription>
              </Alert>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={closeAdditionalDirectoriesDialog}
              disabled={additionalDirectoriesSubmitting}
            >
              {uiText("Cancel", undefined, undefined, uiLocale)}
            </Button>
            <Button
              onClick={() => void submitAdditionalDirectories()}
              disabled={additionalDirectoriesSubmitting}
            >
              {uiText("Save", undefined, undefined, uiLocale)}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={projectGroupingTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            closeProjectGroupingDialog();
          }
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{uiText("Project grouping", undefined, undefined, uiLocale)}</DialogTitle>
            <DialogDescription>
              {projectGroupingTarget
                ? uiText(
                    "Choose how {value0} should be grouped in the sidebar.",
                    {
                      value0: projectGroupingTarget.cwd,
                    },
                    undefined,
                    uiLocale,
                  )
                : uiText(
                    "Choose how this project should be grouped in the sidebar.",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            <div className="grid gap-1.5">
              <span className="text-xs font-medium text-foreground">
                {uiText("Grouping rule", undefined, undefined, uiLocale)}
              </span>
              <Select
                value={projectGroupingSelection}
                onValueChange={(value) => {
                  if (
                    value === "inherit" ||
                    value === "repository" ||
                    value === "repository_path" ||
                    value === "separate"
                  ) {
                    setProjectGroupingSelection(value);
                  }
                }}
              >
                <SelectTrigger
                  className="w-full"
                  aria-label={uiText("Project grouping rule", undefined, undefined, uiLocale)}
                >
                  <SelectValue>
                    {projectGroupingSelection === "inherit"
                      ? uiText(
                          "Use global default ({value0})",
                          {
                            value0:
                              uiPresentation.PROJECT_GROUPING_MODE_LABELS[
                                projectGroupingSettings.sidebarProjectGroupingMode
                              ],
                          },
                          undefined,
                          uiLocale,
                        )
                      : uiPresentation.PROJECT_GROUPING_MODE_LABELS[projectGroupingSelection]}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem hideIndicator value="inherit">
                    {uiText("Use global default", undefined, undefined, uiLocale)}
                  </SelectItem>
                  <SelectItem hideIndicator value="repository">
                    {uiPresentation.PROJECT_GROUPING_MODE_LABELS.repository}
                  </SelectItem>
                  <SelectItem hideIndicator value="repository_path">
                    {uiPresentation.PROJECT_GROUPING_MODE_LABELS.repository_path}
                  </SelectItem>
                  <SelectItem hideIndicator value="separate">
                    {uiPresentation.PROJECT_GROUPING_MODE_LABELS.separate}
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>
            <p className="text-xs text-muted-foreground">
              {projectGroupingSelection === "inherit"
                ? uiPresentation.projectGroupingModeDescription(
                    projectGroupingSettings.sidebarProjectGroupingMode,
                  )
                : uiPresentation.projectGroupingModeDescription(projectGroupingSelection)}
            </p>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={closeProjectGroupingDialog}>
              {uiText("Cancel", undefined, undefined, uiLocale)}
            </Button>
            <Button onClick={saveProjectGroupingPreference}>
              {uiText("Save", undefined, undefined, uiLocale)}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
});

const SidebarProjectListRow = memo(function SidebarProjectListRow(props: SidebarProjectItemProps) {
  return (
    <SidebarMenuItem className="rounded-md">
      <SidebarProjectItem {...props} />
    </SidebarMenuItem>
  );
});

type SortableProjectHandleProps = Pick<
  ReturnType<typeof useSortable>,
  "attributes" | "listeners" | "setActivatorNodeRef"
>;

function ProjectSortMenu({
  projectSortOrder,
  threadSortOrder,
  projectGroupingMode,
  threadPreviewCount,
  onProjectSortOrderChange,
  onThreadSortOrderChange,
  onProjectGroupingModeChange,
  onThreadPreviewCountChange,
}: {
  projectSortOrder: SidebarProjectSortOrder;
  threadSortOrder: SidebarThreadSortOrder;
  projectGroupingMode: SidebarProjectGroupingMode;
  threadPreviewCount: SidebarThreadPreviewCount;
  onProjectSortOrderChange: (sortOrder: SidebarProjectSortOrder) => void;
  onThreadSortOrderChange: (sortOrder: SidebarThreadSortOrder) => void;
  onProjectGroupingModeChange: (mode: SidebarProjectGroupingMode) => void;
  onThreadPreviewCountChange: (count: SidebarThreadPreviewCount) => void;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const handleThreadPreviewCountChange = useCallback(
    (nextValue: number | null) => {
      if (nextValue === null) {
        return;
      }

      const clampedValue = clampSidebarThreadPreviewCount(nextValue);
      if (clampedValue !== threadPreviewCount) {
        onThreadPreviewCountChange(clampedValue);
      }
    },
    [onThreadPreviewCountChange, threadPreviewCount],
  );

  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger className="inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-subtle-foreground transition-colors duration-(--duration-fast) hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring" />
          }
        >
          <ArrowUpDownIcon className="size-3.5" />
        </TooltipTrigger>
        <TooltipPopup side="right">
          {uiText("Sidebar options", undefined, undefined, uiLocale)}
        </TooltipPopup>
      </Tooltip>
      <MenuPopup align="end" side="bottom" className="min-w-52">
        <MenuGroup>
          <div className="px-2 py-1 sm:text-xs font-medium text-muted-foreground">
            {uiText("Sort projects", undefined, undefined, uiLocale)}
          </div>
          <MenuRadioGroup
            value={projectSortOrder}
            onValueChange={(value) => {
              onProjectSortOrderChange(value as SidebarProjectSortOrder);
            }}
          >
            {(
              Object.entries(uiPresentation.SIDEBAR_SORT_LABELS) as Array<
                [SidebarProjectSortOrder, string]
              >
            ).map(([value, label]) => (
              <MenuRadioItem key={value} value={value} className="min-h-7 py-1 sm:text-xs">
                {label}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
        <MenuGroup>
          <div className="px-2 pt-2 pb-1 sm:text-xs font-medium text-muted-foreground">
            {uiText("Sort chats", undefined, undefined, uiLocale)}
          </div>
          <MenuRadioGroup
            value={threadSortOrder}
            onValueChange={(value) => {
              onThreadSortOrderChange(value as SidebarThreadSortOrder);
            }}
          >
            {(
              Object.entries(uiPresentation.SIDEBAR_THREAD_SORT_LABELS) as Array<
                [SidebarThreadSortOrder, string]
              >
            ).map(([value, label]) => (
              <MenuRadioItem key={value} value={value} className="min-h-7 py-1 sm:text-xs">
                {label}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
        <MenuGroup>
          <div className="px-2 pt-2 pb-1 text-muted-foreground sm:text-xs font-medium">
            {uiText("Visible chats", undefined, undefined, uiLocale)}
          </div>
          <div className="px-2 py-1">
            <NumberField
              aria-label={uiText("Visible chat count", undefined, undefined, uiLocale)}
              className="w-28 gap-0"
              max={MAX_SIDEBAR_THREAD_PREVIEW_COUNT}
              min={MIN_SIDEBAR_THREAD_PREVIEW_COUNT}
              onValueChange={handleThreadPreviewCountChange}
              size="sm"
              step={1}
              value={threadPreviewCount}
            >
              <NumberFieldGroup className="h-7 rounded-md sm:h-6.5">
                <NumberFieldDecrement
                  aria-label={uiText("Decrease visible chat count", undefined, undefined, uiLocale)}
                  className="px-2 sm:px-2 [&_svg]:size-3.5"
                />
                <NumberFieldInput
                  aria-label={uiText("Visible chat count", undefined, undefined, uiLocale)}
                  className="h-7 w-9 grow-0 px-0 text-xs leading-7 sm:h-6.5 sm:leading-6.5"
                  inputMode="numeric"
                  onKeyDownCapture={(event) => {
                    event.stopPropagation();
                  }}
                />
                <NumberFieldIncrement
                  aria-label={uiText("Increase visible chat count", undefined, undefined, uiLocale)}
                  className="px-2 sm:px-2 [&_svg]:size-3.5"
                />
              </NumberFieldGroup>
            </NumberField>
          </div>
        </MenuGroup>
        <MenuSeparator />
        <MenuGroup>
          <div className="px-2 pt-2 pb-1 font-medium text-muted-foreground sm:text-xs">
            {uiText("Group projects", undefined, undefined, uiLocale)}
          </div>
          <MenuRadioGroup
            value={projectGroupingMode}
            onValueChange={(value) => {
              if (value === "repository" || value === "repository_path" || value === "separate") {
                onProjectGroupingModeChange(value);
              }
            }}
          >
            {(
              Object.entries(uiPresentation.PROJECT_GROUPING_MODE_LABELS) as Array<
                [SidebarProjectGroupingMode, string]
              >
            ).map(([value, label]) => (
              <MenuRadioItem key={value} value={value} className="min-h-7 py-1 sm:text-xs">
                {label}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

function SortableProjectItem({
  projectId,
  disabled = false,
  children,
}: {
  projectId: string;
  disabled?: boolean;
  children: (handleProps: SortableProjectHandleProps) => React.ReactNode;
}) {
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
    isDragging,
    isOver,
  } = useSortable({ id: projectId, disabled });
  const handleProps = useMemo(
    () => ({ attributes, listeners, setActivatorNodeRef }),
    [attributes, listeners, setActivatorNodeRef],
  );
  return (
    <li
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
      }}
      className={`group/menu-item relative rounded-md ${
        isDragging ? "z-20 opacity-80" : ""
      } ${isOver && !isDragging ? "ring-1 ring-primary/40" : ""}`}
      data-sidebar="menu-item"
      data-slot="sidebar-menu-item"
    >
      {children(handleProps)}
    </li>
  );
}

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
}: {
  isElectron: boolean;
}) {
  const uiLocale = useUiLocale();

  const { isMobile } = useSidebar();
  const isMacDesktop = isElectron && !isMobile && isMacPlatform(navigator.platform);
  const wordmark = (
    <div
      className={cn(
        "flex min-w-0 flex-1 items-center gap-2",
        isMacDesktop && "@container/sidebar-header",
      )}
    >
      <SidebarTriggerWithUnreadDot className={cn(isMacDesktop && "order-last ml-auto")} />
      <Tooltip>
        <TooltipTrigger
          render={
            // In Electron the wordmark shares the frameless title bar, so
            // keep it non-interactive: a <span> inherits the header's
            // `drag-region` (letting the whole title band drag the window),
            // whereas an <a>/<button> would opt out via `.drag-region a`.
            // On the web it stays a link back to the threads home.
            isElectron ? (
              <span
                className={cn(
                  "ml-1 flex min-w-0 items-center gap-1",
                  isMacDesktop && "ml-0 flex-1 overflow-hidden",
                )}
              >
                <CafeCodeWordmark className={cn(isMacDesktop && "min-w-0 shrink truncate")} />
                <SidebarReleaseBadge
                  className={cn(isMacDesktop && "shrink-0 @max-[150px]/sidebar-header:hidden")}
                />
              </span>
            ) : (
              <Link
                aria-label={uiText("Go to chats", undefined, undefined, uiLocale)}
                className="ml-1 flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md outline-hidden ring-ring transition-colors hover:text-foreground focus-visible:ring-2"
                to="/"
              >
                <CafeCodeWordmark />
                <SidebarReleaseBadge />
              </Link>
            )
          }
        />
        <TooltipPopup side="bottom" sideOffset={2}>
          <UiMessage message={"Version <slot1></slot1>"} slots={{ slot1: APP_VERSION }} />
        </TooltipPopup>
      </Tooltip>
    </div>
  );
  const persistentHeaderClassName = "relative z-30 transition-[padding] duration-200 ease-linear";

  return isElectron ? (
    <SidebarHeader
      data-mac-titlebar={isMacDesktop}
      className={cn(
        persistentHeaderClassName,
        "drag-region h-[max(var(--app-titlebar-height),2.75rem)] flex-row items-center gap-2 px-4 py-0 pl-(--app-mac-titlebar-leading-space) wco:h-[max(var(--app-titlebar-height),2.75rem,env(titlebar-area-height,40px))] wco:pl-[calc(env(titlebar-area-x)+1em)]",
      )}
    >
      {wordmark}
    </SidebarHeader>
  ) : (
    <SidebarHeader
      className={cn(persistentHeaderClassName, "gap-3 px-3 py-2 sm:gap-2.5 sm:px-4 sm:py-3")}
    >
      {wordmark}
    </SidebarHeader>
  );
});

const SidebarChromeFooter = memo(function SidebarChromeFooter() {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const { isMobile, setOpenMobile } = useSidebar();
  const atriumEnabled = useSettings((settings) => settings.ambianceAtriumEnabled);
  const atriumOpen = useTaskAtriumStore((state) => state.open);
  const setAtriumOpen = useTaskAtriumStore((state) => state.setOpen);
  const isOnSettingsFooter = pathname.startsWith("/settings");
  const handleAtriumClick = useCallback(() => {
    if (isMobile) {
      setOpenMobile(false);
    }
    setAtriumOpen(true);
  }, [isMobile, setAtriumOpen, setOpenMobile]);
  const handleSettingsClick = useCallback(() => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({ to: "/settings" });
  }, [isMobile, navigate, setOpenMobile]);

  return (
    <SidebarFooter className="p-2">
      <SidebarProviderUpdatePill />
      <SidebarUpdatePill />
      <SidebarFooterNavigation
        settingsTrailing={<SidebarStatusBadge />}
        atriumEnabled={atriumEnabled}
        atriumOpen={atriumOpen}
        settingsActive={isOnSettingsFooter}
        onOpenAtrium={handleAtriumClick}
        onOpenSettings={handleSettingsClick}
      />
    </SidebarFooter>
  );
});

interface SidebarProjectsContentProps {
  sidebarMode: "desk" | "projects";
  onSidebarModeChange: (mode: "desk" | "projects") => void;
  /** Off: no Desk/Projects switch; the sidebar is always Projects. */
  deskEnabled: boolean;
  hiddenProjects: readonly SidebarProjectSnapshot[];
  hiddenProjectsOpen: boolean;
  onHiddenProjectsOpenChange: (open: boolean) => void;
  hiddenProjectThreads: readonly SidebarThreadSummary[];
  setProjectHidden: (project: SidebarProjectSnapshot, hidden: boolean) => void;
  /** Whether the Projects section is open; presentation only, like Chats. */
  projectsSectionExpanded: boolean;
  onProjectsSectionExpandedChange: (expanded: boolean) => void;
  /** The open chat's project (shown or hidden), the only row while collapsed. */
  collapsedProjectsSectionProjects: readonly SidebarProjectSnapshot[];
  /** Chats of the projects a collapsed section omits, used only for its summary. */
  collapsedProjectsSectionThreads: readonly SidebarThreadSummary[];
  standaloneContent: React.ReactNode;
  deskContent: React.ReactNode;
  primaryEnvironmentBootstrapped: boolean;
  bootstrappedEnvironmentIds: ReadonlySet<string>;
  showArm64IntelBuildWarning: boolean;
  arm64IntelBuildWarningDescription: string | null;
  desktopUpdateButtonAction: DesktopUpdateButtonAction;
  desktopUpdateButtonDisabled: boolean;
  handleDesktopUpdateButtonClick: () => void;
  desktopDebugEnabled: boolean;
  projectChatLists: ReadonlyMap<string, ProjectChatList>;
  projectSortOrder: SidebarProjectSortOrder;
  threadSortOrder: SidebarThreadSortOrder;
  projectGroupingMode: SidebarProjectGroupingMode;
  threadPreviewCount: SidebarThreadPreviewCount;
  updateSettings: ReturnType<typeof useUpdateSettings>["updateSettings"];
  openAddProject: () => void;
  showAddProjectHint: boolean;
  onDismissAddProjectHint: () => void;
  isManualProjectSorting: boolean;
  projectDnDSensors: ReturnType<typeof useSensors>;
  projectCollisionDetection: CollisionDetection;
  handleProjectDragStart: (event: DragStartEvent) => void;
  handleProjectDragEnd: (event: DragEndEvent) => void;
  handleProjectDragCancel: (event: DragCancelEvent) => void;
  handleNewThread: ReturnType<typeof useNewThreadHandler>["handleNewThread"];
  archiveThreadWithUndo: ReturnType<typeof useThreadActions>["archiveThreadWithUndo"];
  moveThreadsToTrash: ReturnType<typeof useThreadActions>["moveThreadsToTrash"];
  duplicateThread: ReturnType<typeof useThreadActions>["duplicateThread"];
  onMultiSelectContextMenu: (position: { x: number; y: number }) => Promise<void>;
  sortedProjects: readonly SidebarProjectSnapshot[];
  activeRouteProjectKey: string | null;
  routeThreadKey: string | null;
  newThreadShortcutLabel: string | null;
  commandPaletteShortcutLabel: string | null;
  threadJumpLabelByKey: ReadonlyMap<string, string>;
  dragInProgressRef: React.RefObject<boolean>;
  suppressProjectClickAfterDragRef: React.RefObject<boolean>;
  suppressProjectClickForContextMenuRef: React.RefObject<boolean>;
  projectsLength: number;
  showSidebarSearch: boolean;
  showSidebarAttribution: boolean;
}

const SIDEBAR_MODE_OPTIONS = [
  {
    value: "desk",
    get label() {
      return uiText("Desk");
    },
  },
  {
    value: "projects",
    get label() {
      return uiText("Projects");
    },
  },
] as const;

const SidebarProjectsContent = memo(function SidebarProjectsContent(
  props: SidebarProjectsContentProps,
) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const {
    sidebarMode,
    onSidebarModeChange,
    deskEnabled,
    hiddenProjects,
    hiddenProjectsOpen,
    onHiddenProjectsOpenChange,
    hiddenProjectThreads,
    setProjectHidden,
    projectsSectionExpanded,
    onProjectsSectionExpandedChange,
    collapsedProjectsSectionProjects,
    collapsedProjectsSectionThreads,
    standaloneContent,
    deskContent,
    primaryEnvironmentBootstrapped,
    bootstrappedEnvironmentIds,
    showArm64IntelBuildWarning,
    arm64IntelBuildWarningDescription,
    desktopUpdateButtonAction,
    desktopUpdateButtonDisabled,
    handleDesktopUpdateButtonClick,
    desktopDebugEnabled,
    projectChatLists,
    projectSortOrder,
    threadSortOrder,
    projectGroupingMode,
    threadPreviewCount,
    updateSettings,
    openAddProject,
    showAddProjectHint,
    onDismissAddProjectHint,
    isManualProjectSorting,
    projectDnDSensors,
    projectCollisionDetection,
    handleProjectDragStart,
    handleProjectDragEnd,
    handleProjectDragCancel,
    handleNewThread,
    archiveThreadWithUndo,
    moveThreadsToTrash,
    duplicateThread,
    onMultiSelectContextMenu,
    sortedProjects,
    activeRouteProjectKey,
    routeThreadKey,
    newThreadShortcutLabel,
    commandPaletteShortcutLabel,
    threadJumpLabelByKey,
    dragInProgressRef,
    suppressProjectClickAfterDragRef,
    suppressProjectClickForContextMenuRef,
    projectsLength,
    showSidebarSearch,
    showSidebarAttribution,
  } = props;

  const addProjectHintAnchorRef = useRef<HTMLButtonElement>(null);
  const sidebarImage = useSidebarImage();
  // Tints the glow behind the picture toward the picture's own colour (index.css).
  useSidebarGlow(sidebarImage);

  const handleProjectSortOrderChange = useCallback(
    (sortOrder: SidebarProjectSortOrder) => {
      updateSettings({ sidebarProjectSortOrder: sortOrder });
    },
    [updateSettings],
  );
  const handleThreadSortOrderChange = useCallback(
    (sortOrder: SidebarThreadSortOrder) => {
      updateSettings({ sidebarThreadSortOrder: sortOrder });
    },
    [updateSettings],
  );
  const handleProjectGroupingModeChange = useCallback(
    (groupingMode: SidebarProjectGroupingMode) => {
      updateSettings({ sidebarProjectGroupingMode: groupingMode });
    },
    [updateSettings],
  );
  const handleThreadPreviewCountChange = useCallback(
    (count: SidebarThreadPreviewCount) => {
      updateSettings({ sidebarThreadPreviewCount: count });
    },
    [updateSettings],
  );
  const toggleHiddenProjects = useCallback(
    () => onHiddenProjectsOpenChange(!hiddenProjectsOpen),
    [hiddenProjectsOpen, onHiddenProjectsOpenChange],
  );
  const sortableProjectIds = useMemo(
    () => sortedProjects.map((project) => project.projectKey),
    [sortedProjects],
  );
  // Props every project row shares; the per-row values are added at each use.
  const projectRowProps = (project: SidebarProjectSnapshot) => ({
    chats: projectChatLists.get(project.projectKey) ?? EMPTY_PROJECT_CHATS,
    project,
    bootstrappedEnvironmentIds,
    desktopDebugEnabled,
    activeRouteThreadKey: activeRouteProjectKey === project.projectKey ? routeThreadKey : null,
    newThreadShortcutLabel,
    handleNewThread,
    archiveThreadWithUndo,
    moveThreadsToTrash,
    duplicateThread,
    onMultiSelectContextMenu,
    threadJumpLabelByKey,
    dragInProgressRef,
    suppressProjectClickAfterDragRef,
    suppressProjectClickForContextMenuRef,
    onSetProjectHidden: setProjectHidden,
  });
  const collapsedProjectsSectionSummary = useHiddenThreadStatusSummary(
    collapsedProjectsSectionThreads,
    !projectsSectionExpanded,
  );

  return (
    <SidebarContent className="min-h-full gap-0">
      {deskEnabled ? (
        <div className="mx-3 mt-2">
          {/* ToggleGroup keeps the existing group + pressed-button semantics. */}
          <SegmentedControl
            aria-label={uiText("Sidebar view", undefined, undefined, uiLocale)}
            size="sm"
            value={sidebarMode}
            onValueChange={onSidebarModeChange}
            options={uiPresentation.SIDEBAR_MODE_OPTIONS}
            className="w-full [&>[data-segment]]:flex-1"
          />
        </div>
      ) : null}
      {showSidebarSearch ? (
        <SidebarGroup className="px-2 pt-2 pb-1">
          <SidebarMenu>
            <SidebarMenuItem>
              <CommandDialogTrigger
                render={
                  <SidebarMenuButton
                    size="sm"
                    className="gap-2 px-2 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-0"
                    data-testid="command-palette-trigger"
                  />
                }
              >
                <SearchIcon className="size-3.5" />
                <span className="flex-1 truncate text-left text-ui">
                  {uiText("Search", undefined, undefined, uiLocale)}
                </span>
                {commandPaletteShortcutLabel ? (
                  <Kbd className="h-4 min-w-0 rounded-sm px-1.5 text-2xs">
                    {commandPaletteShortcutLabel}
                  </Kbd>
                ) : null}
              </CommandDialogTrigger>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>
      ) : null}
      {showArm64IntelBuildWarning && arm64IntelBuildWarningDescription ? (
        <SidebarGroup className="px-2 pt-2 pb-0">
          <Alert variant="warning" className="rounded-xl">
            <TriangleAlertIcon />
            <AlertTitle>
              {uiText("Intel build on Apple Silicon", undefined, undefined, uiLocale)}
            </AlertTitle>
            <AlertDescription>{arm64IntelBuildWarningDescription}</AlertDescription>
            {desktopUpdateButtonAction !== "none" ? (
              <AlertAction>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={desktopUpdateButtonDisabled}
                  onClick={handleDesktopUpdateButtonClick}
                >
                  {desktopUpdateButtonAction === "download"
                    ? uiText("Download ARM build", undefined, undefined, uiLocale)
                    : desktopUpdateButtonAction === "manual"
                      ? uiText("View ARM build", undefined, undefined, uiLocale)
                      : uiText("Install ARM build", undefined, undefined, uiLocale)}
                </Button>
              </AlertAction>
            ) : null}
          </Alert>
        </SidebarGroup>
      ) : null}
      {sidebarMode === "desk" ? (
        deskContent
      ) : (
        <>
          {standaloneContent}
          <SidebarGroup className="px-2 py-2">
            <div className="mb-1 flex items-center justify-between pl-2 pr-1.5">
              <SidebarSectionToggle
                label={uiText("Projects", undefined, undefined, uiLocale)}
                expanded={projectsSectionExpanded}
                onExpandedChange={onProjectsSectionExpandedChange}
                summary={collapsedProjectsSectionSummary}
                testId="sidebar-projects-section-toggle"
                statusTestId="sidebar-projects-section-status"
              />
              <div className="flex items-center gap-1">
                <ProjectSortMenu
                  projectSortOrder={projectSortOrder}
                  threadSortOrder={threadSortOrder}
                  projectGroupingMode={projectGroupingMode}
                  threadPreviewCount={threadPreviewCount}
                  onProjectSortOrderChange={handleProjectSortOrderChange}
                  onThreadSortOrderChange={handleThreadSortOrderChange}
                  onProjectGroupingModeChange={handleProjectGroupingModeChange}
                  onThreadPreviewCountChange={handleThreadPreviewCountChange}
                />
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        ref={addProjectHintAnchorRef}
                        type="button"
                        aria-label={uiText("Add project", undefined, undefined, uiLocale)}
                        data-testid="sidebar-add-project-trigger"
                        className="inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-subtle-foreground transition-colors duration-(--duration-fast) hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
                        onClick={openAddProject}
                      />
                    }
                  >
                    <FolderPlusIcon className="size-3.5" />
                  </TooltipTrigger>
                  <TooltipPopup side="right">
                    {uiText("Add project", undefined, undefined, uiLocale)}
                  </TooltipPopup>
                </Tooltip>
                <FirstRunHint
                  anchor={addProjectHintAnchorRef}
                  message={uiText(
                    "Start by adding your first project",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
                  onDismiss={onDismissAddProjectHint}
                  open={showAddProjectHint}
                  testId="add-project-hint"
                />
              </div>
            </div>

            {!projectsSectionExpanded ? (
              // Collapsed: only the open chat's project, without drag sorting,
              // the Hidden group or the empty-state text.
              collapsedProjectsSectionProjects.length > 0 ? (
                <SidebarMenu data-testid="sidebar-projects-section-active">
                  {collapsedProjectsSectionProjects.map((project) => (
                    <SidebarProjectListRow
                      key={project.projectKey}
                      {...projectRowProps(project)}
                      isHidden={hiddenProjects.some(
                        (hidden) => hidden.projectKey === project.projectKey,
                      )}
                      isManualProjectSorting={false}
                      dragHandleProps={null}
                    />
                  ))}
                </SidebarMenu>
              ) : null
            ) : isManualProjectSorting ? (
              <DndContext
                sensors={projectDnDSensors}
                collisionDetection={projectCollisionDetection}
                modifiers={[restrictToVerticalAxis, restrictToFirstScrollableAncestor]}
                onDragStart={handleProjectDragStart}
                onDragEnd={handleProjectDragEnd}
                onDragCancel={handleProjectDragCancel}
              >
                <SidebarMenu>
                  <SortableContext
                    items={sortableProjectIds}
                    strategy={verticalListSortingStrategy}
                  >
                    {sortedProjects.map((project) => (
                      <SortableProjectItem key={project.projectKey} projectId={project.projectKey}>
                        {(dragHandleProps) => (
                          <SidebarProjectItem
                            {...projectRowProps(project)}
                            isHidden={false}
                            isManualProjectSorting={isManualProjectSorting}
                            dragHandleProps={dragHandleProps}
                          />
                        )}
                      </SortableProjectItem>
                    ))}
                  </SortableContext>
                </SidebarMenu>
              </DndContext>
            ) : (
              <SidebarMenu
                ref={
                  sortedProjects.length <= SIDEBAR_LIST_ANIMATION_MAX_ITEMS
                    ? attachSidebarListAnimation
                    : undefined
                }
              >
                {sortedProjects.map((project) => (
                  <SidebarProjectListRow
                    key={project.projectKey}
                    {...projectRowProps(project)}
                    isHidden={false}
                    isManualProjectSorting={isManualProjectSorting}
                    dragHandleProps={null}
                  />
                ))}
              </SidebarMenu>
            )}

            {projectsSectionExpanded && hiddenProjects.length > 0 ? (
              // Hidden rows sit outside manual drag sorting; their saved order
              // is kept and applies again once they are shown.
              <SidebarMenu className="mt-1" data-testid="sidebar-hidden-projects">
                <SidebarHiddenProjectsToggle
                  hiddenCount={hiddenProjects.length}
                  open={hiddenProjectsOpen}
                  threads={hiddenProjectThreads}
                  onToggle={toggleHiddenProjects}
                >
                  {hiddenProjectsOpen
                    ? hiddenProjects.map((project) => (
                        <SidebarProjectListRow
                          key={project.projectKey}
                          {...projectRowProps(project)}
                          isHidden
                          isManualProjectSorting={false}
                          dragHandleProps={null}
                        />
                      ))
                    : null}
                </SidebarHiddenProjectsToggle>
              </SidebarMenu>
            ) : null}

            {projectsSectionExpanded && primaryEnvironmentBootstrapped && projectsLength === 0 && (
              <p className="px-3 py-1 text-xs text-subtle-foreground">
                {uiText("No projects yet", undefined, undefined, uiLocale)}
              </p>
            )}
          </SidebarGroup>
        </>
      )}
      {/* Grow spacer pushes the mascot to the bottom of the sidebar on all sizes. */}
      <div aria-hidden="true" className="min-h-6 flex-1" />
      {sidebarImage.mode !== "off" ? (
        <div className="flex shrink-0 flex-col items-center justify-center gap-2 px-4 pt-3 pb-4">
          <img
            alt=""
            aria-hidden="true"
            className="h-32 w-[6.4rem] select-none rounded-2xl object-cover ring-1 ring-border"
            draggable={false}
            height={128}
            sizes={sidebarImage.sizes}
            src={sidebarImage.src}
            srcSet={sidebarImage.srcSet}
            width={102}
          />
          {showSidebarAttribution ? (
            <a
              aria-label={uiText("Cafe Code on GitHub", undefined, undefined, uiLocale)}
              className="text-2xs font-medium text-disabled-foreground underline-offset-2 transition-colors duration-(--duration-fast) hover:text-muted-foreground hover:underline focus-visible:rounded-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              href="https://github.com/cafeai/cafe-code"
              rel="noreferrer"
              target="_blank"
            >
              {uiText("by cafeai ", undefined, undefined, uiLocale)}
              <span className="opacity-60">{uiText("♡", undefined, undefined, uiLocale)}</span>
            </a>
          ) : null}
        </div>
      ) : null}
    </SidebarContent>
  );
});

export default function Sidebar() {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const desk = useDeskStore((state) => state.desk);
  const deskDispatch = useDeskStore((state) => state.dispatch);
  const workspaceEnvironmentId = useWorkspaceEnvironmentId();
  const remoteWorkspace = useIsSavedRemoteEnvironment(workspaceEnvironmentId);
  const primaryEnvironmentBootstrapped = useStore((state) =>
    selectBootstrapCompleteForEnvironment(state, workspaceEnvironmentId),
  );
  const bootstrappedEnvironmentIds = useStore(
    useShallow((state) =>
      Object.entries(state.environmentStateById)
        .filter(([, environmentState]) => environmentState.bootstrapComplete)
        .map(([environmentId]) => environmentId),
    ),
  );
  const bootstrappedEnvironmentIdSet = useMemo(
    () => new Set(bootstrappedEnvironmentIds),
    [bootstrappedEnvironmentIds],
  );
  const projects = useWorkspaceProjects();
  const sidebarThreads = useWorkspaceSidebarThreads();
  const { showThreadJumpHints, updateThreadJumpHintsVisibility } = useThreadJumpHintVisibility();
  const [expandedThreadListsStore] = useState(() => createExpandedThreadListsStore());
  const subscribeJumpHintExpandedLists = useCallback(
    (listener: () => void) =>
      showThreadJumpHints ? expandedThreadListsStore.subscribe(listener) : NOOP_SUBSCRIBE,
    [expandedThreadListsStore, showThreadJumpHints],
  );
  const getJumpHintExpandedLists = useCallback(
    () =>
      showThreadJumpHints ? expandedThreadListsStore.getSnapshot() : EMPTY_EXPANDED_PROJECT_KEYS,
    [expandedThreadListsStore, showThreadJumpHints],
  );
  const expandedThreadListsForJumpHints = useSyncExternalStore(
    subscribeJumpHintExpandedLists,
    getJumpHintExpandedLists,
    getEmptyExpandedProjectKeys,
  );
  const projectExpandedByIdForJumpHints = useUiStateStore((store) =>
    showThreadJumpHints ? store.projectExpandedById : EMPTY_PROJECT_EXPANDED_BY_ID,
  );
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const reorderProjects = useUiStateStore((store) => store.reorderProjects);
  const navigate = useNavigate();
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const isOnSettings = pathname.startsWith("/settings");
  // Crossfade the sidebar body only when the user moves between chats and
  // settings, never on first mount (derived state, settled before commit).
  const [initialIsOnSettings] = useState(isOnSettings);
  const [hasSwappedSettingsNav, setHasSwappedSettingsNav] = useState(false);
  if (!hasSwappedSettingsNav && isOnSettings !== initialIsOnSettings) {
    setHasSwappedSettingsNav(true);
  }
  const navSwapClassName = hasSwappedSettingsNav ? "animate-enter-fade" : undefined;
  const sidebarThreadSortOrder = useSettings((s) => s.sidebarThreadSortOrder);
  const sidebarProjectSortOrder = useSettings((s) => s.sidebarProjectSortOrder);
  const sidebarProjectGroupingMode = useSettings((s) => s.sidebarProjectGroupingMode);
  const projectGroupingSettings = useSettings(selectProjectGroupingSettings);
  const sidebarThreadPreviewCount = useSettings((s) => s.sidebarThreadPreviewCount);
  const showSidebarSearch = useSettings((s) => s.showSidebarSearch);
  const showSidebarAttribution = useSettings((s) => s.showSidebarAttribution);
  const deskEnabled = useSettings((s) => s.deskEnabled);
  const hiddenSidebarProjectKeys = useSettings((s) => s.hiddenSidebarProjectKeys);
  // Turning Desk off is presentation only: the saved Desk choice is kept, so
  // turning it back on returns to whichever view the user last picked.
  const sidebarMode = resolveEffectiveSidebarMode(deskEnabled, desk.sidebarMode);
  const standaloneChatsExpanded = useUiStateStore((store) => store.standaloneChatsExpanded);
  const setStandaloneChatsExpanded = useUiStateStore((store) => store.setStandaloneChatsExpanded);
  const projectsSectionExpanded = useUiStateStore((store) => store.projectsSectionExpanded);
  const setProjectsSectionExpanded = useUiStateStore((store) => store.setProjectsSectionExpanded);
  const desktopDebugEnabled = useDesktopDebugEnabled();
  const { updateSettings } = useUpdateSettings();
  const { handleNewThread, handleNewStandaloneChat } = useNewThreadHandler();
  const {
    archiveThreadWithUndo,
    moveThreadsToTrash,
    duplicateThread,
    deleteThreadGroup,
    restoreThreadGroup,
    hardDeleteThread,
  } = useThreadActions();
  const { isMobile, setOpenMobile, open, setOpen } = useSidebar();
  const routeThreadRef = useParams({
    strict: false,
    select: (params) => resolveThreadRouteRef(params),
  });
  const routeTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;
  const notificationRowRef = useNotificationRowRef({
    route: routeThreadRef,
    workspace: workspaceEnvironmentId,
    // Desktop keeps offscreen rows mounted. Leave the mobile chat unobstructed
    // and let its row consume the request when the drawer opens.
    openSidebar: !isMobile && !open ? setOpen : undefined,
  });
  const keybindings = useDeviceKeybindings();
  const openAddProjectCommandPalette = useCommandPaletteStore((store) => store.openAddProject);

  const onboardingCompleted = useSettings((s) => s.onboardingCompleted);
  const dismissedFirstRunHints = useSettings((s) => s.dismissedFirstRunHints);
  const showAddProjectHint = shouldShowAddProjectHint({
    onboardingCompleted,
    dismissedHints: dismissedFirstRunHints,
    projectCount: projects.length,
  });
  const dismissAddProjectHint = useCallback(() => {
    updateSettings({
      dismissedFirstRunHints: withDismissedHint(
        dismissedFirstRunHints,
        FIRST_RUN_HINT_KEYS.addFirstProject,
      ),
    });
  }, [dismissedFirstRunHints, updateSettings]);
  const handleOpenAddProject = useCallback(() => {
    dismissAddProjectHint();
    openAddProjectCommandPalette();
  }, [dismissAddProjectHint, openAddProjectCommandPalette]);
  const dragInProgressRef = useRef(false);
  const suppressProjectClickAfterDragRef = useRef(false);
  const suppressProjectClickForContextMenuRef = useRef(false);
  const [desktopUpdateState, setDesktopUpdateState] = useState<DesktopUpdateState | null>(null);
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const setSelectionAnchor = useThreadSelectionStore((s) => s.setAnchor);
  const platform = navigator.platform;
  const shortcutModifiers = useShortcutModifierState();
  const modelPickerOpen = useModelPickerOpen();
  const orderedProjects = useMemo(() => {
    return orderItemsByPreferredIds({
      items: projects,
      preferredIds: projectOrder,
      getId: getProjectOrderKey,
    });
  }, [projectOrder, projects]);

  // Build a mapping from physical project key → logical project key for
  // cross-environment grouping.  Projects that share a repositoryIdentity
  // canonicalKey are treated as one logical project in the sidebar.
  const physicalToLogicalKey = useMemo(() => {
    return buildPhysicalToLogicalProjectKeyMap({
      projects: orderedProjects,
      settings: projectGroupingSettings,
    });
  }, [orderedProjects, projectGroupingSettings]);
  const projectPhysicalKeyByScopedRef = useMemo(
    () =>
      new Map(
        orderedProjects.map((project) => [
          scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
          derivePhysicalProjectKey(project),
        ]),
      ),
    [orderedProjects],
  );
  const visibleThreads = useMemo(
    () => sidebarThreads.filter((thread) => thread.archivedAt === null),
    [sidebarThreads],
  );
  // Agent-created groups nest active members beneath an active renderable
  // parent chat; archived parents/children never enter the index, and project
  // roots whose project is absent cannot strand active standalone members.
  const threadGroupIndex = useMemo(
    () =>
      buildSidebarThreadGroupIndex(
        visibleThreads,
        sidebarMode === "projects"
          ? {
              isTopLevelRootVisible: (thread) =>
                thread.projectId === null ||
                projectPhysicalKeyByScopedRef.has(
                  scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
                ),
            }
          : undefined,
      ),
    [projectPhysicalKeyByScopedRef, sidebarMode, visibleThreads],
  );
  // The sidebar outlives its individual rows. A successful deletion can remove
  // the row before the acknowledgement redirects an open child to its parent.
  const groupActions = useMemo(
    () => ({ deleteThreadGroup, restoreThreadGroup, hardDeleteThread }),
    [deleteThreadGroup, restoreThreadGroup, hardDeleteThread],
  );
  const threadGroupContext = useMemo<SidebarThreadGroupContextValue>(
    () => ({
      index: threadGroupIndex,
      activeThreadKey: routeThreadKey,
      notificationRowRef,
      groupActions,
    }),
    [routeThreadKey, threadGroupIndex, notificationRowRef, groupActions],
  );

  const sidebarProjects = useMemo<SidebarProjectSnapshot[]>(() => {
    return buildSidebarProjectSnapshots({
      projects: orderedProjects,
      settings: projectGroupingSettings,
      primaryEnvironmentId: workspaceEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });
  }, [orderedProjects, projectGroupingSettings, workspaceEnvironmentId]);

  const sidebarProjectByKey = useMemo(
    () => new Map(sidebarProjects.map((project) => [project.projectKey, project] as const)),
    [sidebarProjects],
  );
  const sidebarThreadByKey = useMemo(
    () =>
      new Map(
        sidebarThreads.map(
          (thread) =>
            [scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread] as const,
        ),
      ),
    [sidebarThreads],
  );
  // Resolve the active route's project key through its top-level group root so
  // nested standalone or cross-project members pin the project that renders them.
  const activeRouteProjectKey = useMemo(() => {
    const activeRootKey = sidebarRootThreadKey(threadGroupIndex, routeThreadKey);
    if (!activeRootKey) {
      return null;
    }
    const activeThread = sidebarThreadByKey.get(activeRootKey);
    if (!activeThread || activeThread.projectId === null) return null;
    const physicalKey =
      projectPhysicalKeyByScopedRef.get(
        scopedProjectKey(scopeProjectRef(activeThread.environmentId, activeThread.projectId)),
      ) ?? scopedProjectKey(scopeProjectRef(activeThread.environmentId, activeThread.projectId));
    return physicalToLogicalKey.get(physicalKey) ?? physicalKey;
  }, [
    physicalToLogicalKey,
    projectPhysicalKeyByScopedRef,
    routeThreadKey,
    sidebarThreadByKey,
    threadGroupIndex,
  ]);

  // Group threads by logical project key so all threads from grouped projects
  // are displayed together.
  const threadsByProjectKey = useMemo(() => {
    const next = new Map<string, SidebarThreadSummary[]>();
    for (const thread of sidebarThreads) {
      if (thread.projectId === null) continue;
      const physicalKey =
        projectPhysicalKeyByScopedRef.get(
          scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
        ) ?? scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId));
      const logicalKey = physicalToLogicalKey.get(physicalKey) ?? physicalKey;
      const existing = next.get(logicalKey);
      if (existing) {
        existing.push(thread);
      } else {
        next.set(logicalKey, [thread]);
      }
    }
    return next;
  }, [sidebarThreads, physicalToLogicalKey, projectPhysicalKeyByScopedRef]);
  const projectChatLists = useProjectChatLists({
    threadsByProjectKey,
    environmentId: workspaceEnvironmentId,
    groupIndex: threadGroupIndex,
    sortOrder: sidebarThreadSortOrder,
    previewCount: sidebarThreadPreviewCount,
    activeKey: routeThreadKey,
  });
  const getCurrentSidebarShortcutContext = useCallback(
    () => ({
      modelPickerOpen,
    }),
    [modelPickerOpen],
  );
  const newThreadShortcutLabelOptions = useMemo(
    () => ({
      platform,
      context: {},
    }),
    [platform],
  );
  const newThreadShortcutLabel =
    uiPresentation.shortcutLabelForCommand(
      keybindings,
      "chat.newLocal",
      newThreadShortcutLabelOptions,
    ) ??
    uiPresentation.shortcutLabelForCommand(keybindings, "chat.new", newThreadShortcutLabelOptions);

  const navigateToThread = useCallback(
    (threadRef: ScopedThreadRef) => {
      if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
        clearSelection();
      }
      setSelectionAnchor(scopedThreadKey(threadRef));
      if (isMobile) {
        setOpenMobile(false);
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      });
    },
    [clearSelection, isMobile, navigate, setOpenMobile, setSelectionAnchor],
  );

  const navigateToDeskTarget = useCallback(
    (target: ThreadRouteTarget) => {
      // Desk rows and shortcuts already select the target in the Desk store.
      // DeskWorkspace serializes the resulting route write, so issuing another
      // navigation here could let an older route echo steal a newer selection.
      // Keep only the Sidebar's selection/mobile presentation bookkeeping.
      clearSelection();
      if (target.kind === "server") {
        setSelectionAnchor(scopedThreadKey(target.threadRef));
      }
      if (isMobile) setOpenMobile(false);
    },
    [clearSelection, isMobile, setOpenMobile, setSelectionAnchor],
  );
  const changeSidebarMode = useCallback(
    (mode: "desk" | "projects") => {
      deskDispatch({ type: "sidebarMode", mode });
    },
    [deskDispatch],
  );
  const createStandaloneChat = useCallback(() => {
    // Capture and validate the local environment/group in the existing handler.
    // Never manufacture a project or start a provider during navigation.
    void handleNewStandaloneChat()
      .then(() => {
        clearSelection();
        if (isMobile) setOpenMobile(false);
      })
      .catch(() => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText("Could not create chat", undefined, undefined, uiLocale),
            description: remoteWorkspace
              ? uiText(
                  "Reconnect to a compatible Cafe server before trying again.",
                  undefined,
                  undefined,
                  uiLocale,
                )
              : uiText(
                  "Reconnect to a compatible local Cafe environment before trying again.",
                  undefined,
                  undefined,
                  uiLocale,
                ),
          }),
        );
      });
  }, [clearSelection, handleNewStandaloneChat, isMobile, setOpenMobile, remoteWorkspace, uiLocale]);
  const openStandaloneTarget = useOpenDeskSidebarChat(
    navigateToDeskTarget,
    threadGroupIndex.nestedThreadKeys,
  );

  const projectDnDSensors = useSensors(
    useSensor(MouseSensor, {
      activationConstraint: { distance: 6 },
    }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 250, tolerance: 8 },
    }),
  );
  const projectCollisionDetection = useCallback<CollisionDetection>((args) => {
    const pointerCollisions = pointerWithin(args);
    if (pointerCollisions.length > 0) {
      return pointerCollisions;
    }

    return closestCorners(args);
  }, []);

  const handleProjectDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (sidebarProjectSortOrder !== "manual") {
        dragInProgressRef.current = false;
        return;
      }
      dragInProgressRef.current = false;
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      const activeProject = sidebarProjects.find((project) => project.projectKey === active.id);
      const overProject = sidebarProjects.find((project) => project.projectKey === over.id);
      if (!activeProject || !overProject) return;
      const activeMemberKeys = activeProject.memberProjects.map(
        (member) => member.physicalProjectKey,
      );
      const overMemberKeys = overProject.memberProjects.map((member) => member.physicalProjectKey);
      reorderProjects(activeMemberKeys, overMemberKeys);
    },
    [sidebarProjectSortOrder, reorderProjects, sidebarProjects],
  );

  const handleProjectDragStart = useCallback(
    (_event: DragStartEvent) => {
      if (sidebarProjectSortOrder !== "manual") {
        return;
      }
      dragInProgressRef.current = true;
      suppressProjectClickAfterDragRef.current = true;
      triggerHaptic("longPress");
    },
    [sidebarProjectSortOrder],
  );

  const handleProjectDragCancel = useCallback((_event: DragCancelEvent) => {
    dragInProgressRef.current = false;
  }, []);

  const pins = useUiStateStore((s) => s.pinnedThreadKeys);
  const standaloneCatalog = useMemo(
    () =>
      buildStandaloneCatalog({
        threads: visibleThreads,
        sortOrder: sidebarThreadSortOrder,
        pins,
      }),
    [visibleThreads, sidebarThreadSortOrder, pins],
  );
  const standalonePreviewCount = useMemo(
    () =>
      Math.max(
        sidebarThreadPreviewCount,
        standaloneCatalog.filter(
          (entry) => pins.has(entry.key) && !threadGroupIndex.nestedThreadKeys.has(entry.key),
        ).length,
      ),
    [pins, sidebarThreadPreviewCount, standaloneCatalog, threadGroupIndex],
  );
  const [standaloneCatalogExpanded, setStandaloneCatalogExpanded] = useState(false);
  const sortedProjects = useMemo(() => {
    const sortableProjects = sidebarProjects.map((project) => ({
      ...project,
      id: project.projectKey,
    }));
    const sortableThreads = visibleThreads.flatMap((thread) => {
      if (thread.projectId === null) return [];
      const physicalKey =
        projectPhysicalKeyByScopedRef.get(
          scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
        ) ?? scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId));
      return [
        {
          ...thread,
          projectId: (physicalToLogicalKey.get(physicalKey) ?? physicalKey) as ProjectId,
        },
      ];
    });
    return sortProjectsForSidebar(
      sortableProjects,
      sortableThreads,
      sidebarProjectSortOrder,
    ).flatMap((project) => {
      const resolvedProject = sidebarProjectByKey.get(project.id);
      return resolvedProject ? [resolvedProject] : [];
    });
  }, [
    sidebarProjectSortOrder,
    physicalToLogicalKey,
    projectPhysicalKeyByScopedRef,
    sidebarProjectByKey,
    sidebarProjects,
    visibleThreads,
  ]);
  const isManualProjectSorting = sidebarProjectSortOrder === "manual";
  const hiddenProjectKeySet = useMemo(
    () => new Set(hiddenSidebarProjectKeys),
    [hiddenSidebarProjectKeys],
  );
  const { shown: shownProjects, hidden: hiddenProjects } = useMemo(
    () => partitionHiddenSidebarProjects(sortedProjects, hiddenProjectKeySet),
    [hiddenProjectKeySet, sortedProjects],
  );
  // Open the dropdown on navigation to a hidden chat, rather than placing its
  // project beneath a collapsed heading. An explicit collapse lasts until the
  // next hidden-chat navigation; streaming updates do not reopen it.
  const activeHiddenProjectKey =
    activeRouteProjectKey !== null &&
    hiddenProjects.some((project) => project.projectKey === activeRouteProjectKey)
      ? activeRouteProjectKey
      : null;
  const [hiddenProjectsView, setHiddenProjectsView] = useState({
    activeProjectKey: activeHiddenProjectKey,
    threadKey: routeThreadKey,
    open: activeHiddenProjectKey !== null,
  });
  if (
    hiddenProjectsView.activeProjectKey !== activeHiddenProjectKey ||
    hiddenProjectsView.threadKey !== routeThreadKey ||
    (notificationRowRef && activeHiddenProjectKey !== null && !hiddenProjectsView.open)
  ) {
    setHiddenProjectsView({
      activeProjectKey: activeHiddenProjectKey,
      threadKey: routeThreadKey,
      open: activeHiddenProjectKey !== null || hiddenProjectsView.open,
    });
  }
  const hiddenProjectsOpen = hiddenProjectsView.open;
  const setHiddenProjectsOpen = useCallback((open: boolean) => {
    setHiddenProjectsView((current) => ({ ...current, open }));
  }, []);
  const hiddenProjectThreads = useMemo(
    () =>
      collectSidebarThreadsWithGroupDescendants(
        threadGroupIndex,
        hiddenProjects.flatMap((project) =>
          (threadsByProjectKey.get(project.projectKey) ?? []).filter(
            (thread) =>
              thread.archivedAt === null &&
              !threadGroupIndex.nestedThreadKeys.has(
                scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
              ),
          ),
        ),
      ),
    [hiddenProjects, threadGroupIndex, threadsByProjectKey],
  );
  // A collapsed Projects section shows only the open chat's project, shown or
  // hidden, like the collapsed Chats section keeps its open chat.
  const collapsedProjectsSectionProjects = useMemo(
    () =>
      projectsSectionExpanded || activeRouteProjectKey === null
        ? []
        : [...shownProjects, ...hiddenProjects].filter(
            (project) => project.projectKey === activeRouteProjectKey,
          ),
    [activeRouteProjectKey, hiddenProjects, projectsSectionExpanded, shownProjects],
  );
  // Unarchived chats of every project the collapsed section is not showing,
  // summarized on its heading. Empty (no subscriptions) while open.
  const collapsedProjectsSectionThreads = useMemo(
    () =>
      projectsSectionExpanded
        ? EMPTY_SIDEBAR_THREADS
        : collectSidebarThreadsWithGroupDescendants(
            threadGroupIndex,
            [...shownProjects, ...hiddenProjects]
              .filter((project) => project.projectKey !== activeRouteProjectKey)
              .flatMap((project) =>
                (threadsByProjectKey.get(project.projectKey) ?? []).filter(
                  (thread) =>
                    thread.archivedAt === null &&
                    !threadGroupIndex.nestedThreadKeys.has(
                      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                    ),
                ),
              ),
          ),
    [
      activeRouteProjectKey,
      hiddenProjects,
      projectsSectionExpanded,
      shownProjects,
      threadGroupIndex,
      threadsByProjectKey,
    ],
  );
  const setProjectHidden = useCallback(
    (project: SidebarProjectSnapshot, hidden: boolean) => {
      // Prune removed projects only against this workspace's complete catalog.
      const prune: HiddenSidebarProjectPruneScope | null =
        primaryEnvironmentBootstrapped && workspaceEnvironmentId !== null
          ? {
              environmentId: workspaceEnvironmentId,
              knownKeys: new Set(
                projects
                  .filter((candidate) => candidate.environmentId === workspaceEnvironmentId)
                  .map((candidate) => derivePhysicalProjectKey(candidate)),
              ),
            }
          : null;
      const next = nextHiddenSidebarProjectKeys({
        current: hiddenSidebarProjectKeys,
        memberKeys: project.memberProjects.map((member) => member.physicalProjectKey),
        hidden,
        prune,
      });
      if (
        next.length === hiddenSidebarProjectKeys.length &&
        next.every((key, index) => key === hiddenSidebarProjectKeys[index])
      )
        return;
      updateSettings({ hiddenSidebarProjectKeys: next });
    },
    [
      hiddenSidebarProjectKeys,
      primaryEnvironmentBootstrapped,
      projects,
      updateSettings,
      workspaceEnvironmentId,
    ],
  );
  const sidebarShortcutContext = useMemo(
    () => ({
      modelPickerOpen,
    }),
    [modelPickerOpen],
  );
  const shouldShowThreadJumpHintsNow = shouldShowThreadJumpHintsForModifiers(
    shortcutModifiers,
    keybindings,
    {
      platform,
      context: sidebarShortcutContext,
    },
  );
  const visibleThreadJumpLabelByKey = useMemo(() => {
    if (!showThreadJumpHints) {
      return EMPTY_THREAD_JUMP_LABELS;
    }
    const visibleKeys = computeVisibleSidebarThreadKeys({
      workspaceEnvironmentId,
      standaloneChatsExpanded,
      standaloneCatalog,
      standaloneCatalogExpanded,
      routeThreadKey,
      sidebarThreadPreviewCount: standalonePreviewCount,
      projectsSectionExpanded,
      collapsedProjectsSectionProjects,
      shownProjects,
      hiddenProjectsOpen,
      hiddenProjects,
      projectChatLists,
      projectExpandedById: projectExpandedByIdForJumpHints,
      expandedThreadListsByProject: expandedThreadListsForJumpHints,
      threadGroupIndex,
    });
    const commandByKey = new Map<
      string,
      NonNullable<ReturnType<typeof threadJumpCommandForIndex>>
    >();
    for (const [visibleThreadIndex, threadKey] of visibleKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(visibleThreadIndex);
      if (!jumpCommand) {
        break;
      }
      commandByKey.set(threadKey, jumpCommand);
    }
    return uiPresentation.buildThreadJumpLabelMap({
      keybindings,
      platform,
      threadJumpCommandByKey: commandByKey,
    });
  }, [
    collapsedProjectsSectionProjects,
    expandedThreadListsForJumpHints,
    hiddenProjects,
    hiddenProjectsOpen,
    keybindings,
    platform,
    projectExpandedByIdForJumpHints,
    projectsSectionExpanded,
    routeThreadKey,
    showThreadJumpHints,
    shownProjects,
    standalonePreviewCount,
    standaloneCatalog,
    standaloneCatalogExpanded,
    standaloneChatsExpanded,
    threadGroupIndex,
    projectChatLists,
    uiPresentation,
    workspaceEnvironmentId,
  ]);
  const visibleSidebarInputsRef = useRef({
    workspaceEnvironmentId,
    sidebarMode,
    isOnSettings,
    standaloneChatsExpanded,
    standaloneCatalog,
    standaloneCatalogExpanded,
    routeThreadKey,
    sidebarThreadPreviewCount: standalonePreviewCount,
    projectsSectionExpanded,
    collapsedProjectsSectionProjects,
    shownProjects,
    hiddenProjectsOpen,
    hiddenProjects,
    projectChatLists,
    threadGroupIndex,
  });
  visibleSidebarInputsRef.current = {
    workspaceEnvironmentId,
    sidebarMode,
    isOnSettings,
    standaloneChatsExpanded,
    standaloneCatalog,
    standaloneCatalogExpanded,
    routeThreadKey,
    sidebarThreadPreviewCount: standalonePreviewCount,
    projectsSectionExpanded,
    collapsedProjectsSectionProjects,
    shownProjects,
    hiddenProjectsOpen,
    hiddenProjects,
    projectChatLists,
    threadGroupIndex,
  };

  const readCurrentVisibleSidebarThreads = useCallback(() => {
    const inputs = visibleSidebarInputsRef.current;
    if (inputs.isOnSettings || inputs.sidebarMode !== "projects") {
      return null;
    }
    const uiState = useUiStateStore.getState();
    return {
      environmentId: inputs.workspaceEnvironmentId,
      visibleThreadsByKey: collectVisibleSidebarThreads({
        workspaceEnvironmentId: inputs.workspaceEnvironmentId,
        standaloneChatsExpanded: inputs.standaloneChatsExpanded,
        standaloneCatalog: inputs.standaloneCatalog,
        standaloneCatalogExpanded: inputs.standaloneCatalogExpanded,
        routeThreadKey: inputs.routeThreadKey,
        sidebarThreadPreviewCount: inputs.sidebarThreadPreviewCount,
        projectsSectionExpanded: inputs.projectsSectionExpanded,
        collapsedProjectsSectionProjects: inputs.collapsedProjectsSectionProjects,
        shownProjects: inputs.shownProjects,
        hiddenProjectsOpen: inputs.hiddenProjectsOpen,
        hiddenProjects: inputs.hiddenProjects,
        projectChatLists: inputs.projectChatLists,
        projectExpandedById: uiState.projectExpandedById,
        expandedThreadListsByProject: expandedThreadListsStore.getSnapshot(),
        threadGroupIndex: inputs.threadGroupIndex,
        expandedThreadGroupKeys: uiState.expandedThreadGroupKeys,
      }),
    };
  }, [expandedThreadListsStore]);

  const handleMultiSelectContextMenu = useCallback(
    async (position: { x: number; y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      const openedSnapshot = readCurrentVisibleSidebarThreads();
      if (!openedSnapshot) return;
      const initialPlan = resolveMultiSelectTrashTargets({
        selectedThreadKeys: useThreadSelectionStore.getState().selectedThreadKeys,
        visibleThreadsByKey: openedSnapshot.visibleThreadsByKey,
        environmentId: openedSnapshot.environmentId,
      });
      if (initialPlan.targets.length === 0) return;

      const clicked = await api.contextMenu.show(
        [
          {
            id: "delete",
            label: uiText(
              "Move to Trash ({value0})",
              { value0: initialPlan.targets.length },
              undefined,
              uiLocale,
            ),
            destructive: true,
          },
        ],
        position,
      );
      if (clicked !== "delete") return;

      const confirmedSnapshot = readCurrentVisibleSidebarThreads();
      if (!confirmedSnapshot) return;
      const confirmed = reconcileConfirmedMultiSelectTrashTargets({
        initialTargets: initialPlan.targets,
        currentSelectedThreadKeys: useThreadSelectionStore.getState().selectedThreadKeys,
        visibleThreadsByKey: confirmedSnapshot.visibleThreadsByKey,
        openedEnvironmentId: openedSnapshot.environmentId,
        currentEnvironmentId: confirmedSnapshot.environmentId,
      });
      if (confirmed.targets.length === 0) return;

      try {
        // One batch, one Undo toast for every chat that was moved.
        await moveThreadsToTrash(confirmed.targets.map((target) => target.ref));
        removeFromSelection(confirmed.targets.map((target) => target.key));
      } catch {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: uiText("Could not delete selected chats", undefined, undefined, uiLocale),
            description: uiText(
              "Some chats may remain. Reconnect before trying again.",
              undefined,
              undefined,
              uiLocale,
            ),
          }),
        );
      }
    },
    [moveThreadsToTrash, readCurrentVisibleSidebarThreads, removeFromSelection, uiLocale],
  );

  useEffect(() => {
    updateThreadJumpHintsVisibility(shouldShowThreadJumpHintsNow);
  }, [shouldShowThreadJumpHintsNow, updateThreadJumpHintsVisibility]);

  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      const shortcutContext = getCurrentSidebarShortcutContext();

      if (event.defaultPrevented || event.repeat) {
        return;
      }

      const command = resolveShortcutCommand(event, keybindings, {
        platform,
        context: shortcutContext,
      });
      const traversalDirection = threadTraversalDirectionFromCommand(command);
      const jumpIndex = threadJumpIndexFromCommand(command ?? "");
      if (sidebarMode === "desk" && !isOnSettings) {
        if (
          useDeskStore.getState().focusedThread &&
          (traversalDirection !== null || jumpIndex !== null)
        ) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        // The visible Desk order, including unsent local drafts, is the
        // navigation authority here. Hidden project catalog ordering must
        // not unexpectedly replace the active pane when a shortcut is used.
        const group = desk.groups[desk.activeGroupId];
        const tabs = group?.tabs ?? [];
        const targetKey =
          traversalDirection !== null
            ? resolveAdjacentThreadId({
                threadIds: tabs,
                currentThreadId:
                  routeTarget && !group?.sidebarView
                    ? deskTabKey(routeTarget)
                    : (group?.activeTabKey ?? null),
                direction: traversalDirection,
              })
            : jumpIndex !== null
              ? tabs[jumpIndex]
              : null;
        if (traversalDirection !== null || jumpIndex !== null) {
          const target = targetKey ? desk.targets[targetKey] : null;
          if (target && targetKey) {
            event.preventDefault();
            event.stopPropagation();
            deskDispatch({ type: "select", tabKey: targetKey });
            navigateToDeskTarget(target);
          }
          return;
        }
      }
      if (traversalDirection !== null || jumpIndex !== null) {
        const visibleInputs = visibleSidebarInputsRef.current;
        const visibleKeys = computeVisibleSidebarThreadKeys({
          workspaceEnvironmentId: visibleInputs.workspaceEnvironmentId,
          standaloneChatsExpanded: visibleInputs.standaloneChatsExpanded,
          standaloneCatalog: visibleInputs.standaloneCatalog,
          standaloneCatalogExpanded: visibleInputs.standaloneCatalogExpanded,
          routeThreadKey: visibleInputs.routeThreadKey,
          sidebarThreadPreviewCount: visibleInputs.sidebarThreadPreviewCount,
          projectsSectionExpanded: visibleInputs.projectsSectionExpanded,
          collapsedProjectsSectionProjects: visibleInputs.collapsedProjectsSectionProjects,
          shownProjects: visibleInputs.shownProjects,
          hiddenProjectsOpen: visibleInputs.hiddenProjectsOpen,
          hiddenProjects: visibleInputs.hiddenProjects,
          projectChatLists: visibleInputs.projectChatLists,
          projectExpandedById: useUiStateStore.getState().projectExpandedById,
          expandedThreadListsByProject: expandedThreadListsStore.getSnapshot(),
          threadGroupIndex: visibleInputs.threadGroupIndex,
        });
        const activeRootKey = sidebarRootThreadKey(visibleInputs.threadGroupIndex, routeThreadKey);
        const targetThreadKey =
          traversalDirection !== null
            ? resolveAdjacentThreadId({
                threadIds: visibleKeys,
                currentThreadId: activeRootKey,
                direction: traversalDirection,
              })
            : jumpIndex !== null && threadJumpCommandForIndex(jumpIndex) !== null
              ? visibleKeys[jumpIndex]
              : undefined;
        if (!targetThreadKey) {
          return;
        }
        const targetThread = sidebarThreadByKey.get(targetThreadKey);
        if (!targetThread) {
          return;
        }

        event.preventDefault();
        event.stopPropagation();
        const threadRef = scopeThreadRef(targetThread.environmentId, targetThread.id);
        if (visibleInputs.threadGroupIndex.nestedThreadKeys.has(targetThreadKey)) {
          openStandaloneTarget({ kind: "server", threadRef });
        } else {
          navigateToThread(threadRef);
        }
        return;
      }
    };

    window.addEventListener("keydown", onWindowKeyDown);

    return () => {
      window.removeEventListener("keydown", onWindowKeyDown);
    };
  }, [
    desk,
    deskDispatch,
    expandedThreadListsStore,
    getCurrentSidebarShortcutContext,
    isOnSettings,
    keybindings,
    navigateToDeskTarget,
    navigateToThread,
    openStandaloneTarget,
    platform,
    routeThreadKey,
    routeTarget,
    sidebarMode,
    sidebarThreadByKey,
  ]);

  useEffect(() => {
    const onMouseDown = (event: globalThis.MouseEvent) => {
      if (!useThreadSelectionStore.getState().hasSelection()) return;
      const target = event.target instanceof Node ? event.target : null;
      if (!shouldClearThreadSelectionOnMouseDown(target)) return;
      clearSelection();
    };

    window.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
    };
  }, [clearSelection]);

  useEffect(() => {
    if (!isElectron) return;
    const bridge = window.desktopBridge;
    if (
      !bridge ||
      typeof bridge.getUpdateState !== "function" ||
      typeof bridge.onUpdateState !== "function"
    ) {
      return;
    }

    let disposed = false;
    let receivedSubscriptionUpdate = false;
    const unsubscribe = bridge.onUpdateState((nextState) => {
      if (disposed) return;
      receivedSubscriptionUpdate = true;
      setDesktopUpdateState(nextState);
    });

    void bridge
      .getUpdateState()
      .then((nextState) => {
        if (disposed || receivedSubscriptionUpdate) return;
        setDesktopUpdateState(nextState);
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  const desktopUpdateButtonDisabled = isDesktopUpdateButtonDisabled(desktopUpdateState);
  const desktopUpdateButtonAction = desktopUpdateState
    ? resolveDesktopUpdateButtonAction(desktopUpdateState)
    : "none";
  const showArm64IntelBuildWarning =
    isElectron && shouldShowArm64IntelBuildWarning(desktopUpdateState);
  const arm64IntelBuildWarningDescription =
    desktopUpdateState && showArm64IntelBuildWarning
      ? uiPresentation.getArm64IntelBuildWarningDescription(desktopUpdateState)
      : null;
  const commandPaletteShortcutLabel = uiPresentation.shortcutLabelForCommand(
    keybindings,
    "commandPalette.toggle",
    newThreadShortcutLabelOptions,
  );
  const handleDesktopUpdateButtonClick = useCallback(() => {
    const bridge = window.desktopBridge;
    if (!bridge || !desktopUpdateState) return;
    if (desktopUpdateButtonDisabled || desktopUpdateButtonAction === "none") return;

    if (desktopUpdateButtonAction === "manual") {
      void bridge
        .openExternal(getDesktopUpdateReleaseUrl(desktopUpdateState.availableVersion))
        .then((opened) => {
          if (opened) return;
          toastManager.add({
            type: "error",
            title: uiText("Could not open release", undefined, undefined, uiLocale),
            description: uiText(
              "Open the Cafe Code releases page in your browser to install the DMG.",
              undefined,
              undefined,
              uiLocale,
            ),
          });
        })
        .catch(() => {
          toastManager.add({
            type: "error",
            title: uiText("Could not open release", undefined, undefined, uiLocale),
            description: uiText(
              "Open the Cafe Code releases page in your browser to install the DMG.",
              undefined,
              undefined,
              uiLocale,
            ),
          });
        });
      return;
    }

    if (desktopUpdateButtonAction === "download") {
      void bridge
        .downloadUpdate()
        .then((result) => {
          if (result.completed) {
            toastManager.add({
              type: "success",
              title: uiText("Update downloaded", undefined, undefined, uiLocale),
              description: uiText(
                "Restart the app from the update button to install it.",
                undefined,
                undefined,
                uiLocale,
              ),
            });
          }
          if (!shouldToastDesktopUpdateActionResult(result)) return;
          const actionError = getDesktopUpdateActionError(result);
          if (!actionError) return;
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: uiText("Could not download update", undefined, undefined, uiLocale),
              description: actionError,
            }),
          );
        })
        .catch((error) => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: uiText("Could not start update download", undefined, undefined, uiLocale),
              description:
                error instanceof Error
                  ? error.message
                  : uiText("An unexpected error occurred.", undefined, undefined, uiLocale),
            }),
          );
        });
      return;
    }

    if (desktopUpdateButtonAction === "install") {
      const confirmed = window.confirm(
        uiPresentation.getDesktopUpdateInstallConfirmationMessage(desktopUpdateState),
      );
      if (!confirmed) return;
      void bridge
        .installUpdate()
        .then((result) => {
          if (!shouldToastDesktopUpdateActionResult(result)) return;
          const actionError = getDesktopUpdateActionError(result);
          if (!actionError) return;
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: uiText("Could not install update", undefined, undefined, uiLocale),
              description: actionError,
            }),
          );
        })
        .catch((error) => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: uiText("Could not install update", undefined, undefined, uiLocale),
              description:
                error instanceof Error
                  ? error.message
                  : uiText("An unexpected error occurred.", undefined, undefined, uiLocale),
            }),
          );
        });
    }
  }, [
    desktopUpdateButtonAction,
    desktopUpdateButtonDisabled,
    desktopUpdateState,
    uiLocale,
    uiPresentation,
  ]);

  return (
    <SidebarThreadGroupContext.Provider value={threadGroupContext}>
      <SidebarExpandedThreadListsContext.Provider value={expandedThreadListsStore}>
        <SidebarRowTooltipHost>
          <SidebarChromeHeader isElectron={isElectron} />
          <WorkspaceEnvironmentSelector />
          <ThreadMetadataDialogHost />
          <ThreadMoveDialogHost />

          {isOnSettings ? (
            <div className={cn("flex min-h-0 flex-1 flex-col", navSwapClassName)}>
              <SettingsSidebarNav pathname={pathname} />
            </div>
          ) : (
            <>
              <div className={cn("flex min-h-0 flex-1 flex-col", navSwapClassName)}>
                <SidebarProjectsContent
                  sidebarMode={sidebarMode}
                  onSidebarModeChange={changeSidebarMode}
                  deskEnabled={deskEnabled}
                  hiddenProjects={hiddenProjects}
                  hiddenProjectsOpen={hiddenProjectsOpen}
                  onHiddenProjectsOpenChange={setHiddenProjectsOpen}
                  hiddenProjectThreads={hiddenProjectThreads}
                  setProjectHidden={setProjectHidden}
                  projectsSectionExpanded={projectsSectionExpanded}
                  onProjectsSectionExpandedChange={setProjectsSectionExpanded}
                  collapsedProjectsSectionProjects={collapsedProjectsSectionProjects}
                  collapsedProjectsSectionThreads={collapsedProjectsSectionThreads}
                  standaloneContent={
                    <SidebarStandaloneChats
                      onNewChat={createStandaloneChat}
                      newChatDisabled={!primaryEnvironmentBootstrapped}
                      entries={standaloneCatalog}
                      previewCount={standalonePreviewCount}
                      expanded={standaloneCatalogExpanded}
                      sectionExpanded={standaloneChatsExpanded}
                      onSectionExpandedChange={setStandaloneChatsExpanded}
                      activeTarget={routeTarget ?? null}
                      jumpLabelByKey={visibleThreadJumpLabelByKey}
                      onOpen={openStandaloneTarget}
                      onExpansionChange={setStandaloneCatalogExpanded}
                      onMultiSelectContextMenu={handleMultiSelectContextMenu}
                    />
                  }
                  deskContent={
                    <DeskSidebar
                      onNavigate={navigateToDeskTarget}
                      onNewChat={createStandaloneChat}
                      newChatDisabled={!primaryEnvironmentBootstrapped}
                    />
                  }
                  primaryEnvironmentBootstrapped={primaryEnvironmentBootstrapped}
                  bootstrappedEnvironmentIds={bootstrappedEnvironmentIdSet}
                  showArm64IntelBuildWarning={showArm64IntelBuildWarning}
                  arm64IntelBuildWarningDescription={arm64IntelBuildWarningDescription}
                  desktopUpdateButtonAction={desktopUpdateButtonAction}
                  desktopUpdateButtonDisabled={desktopUpdateButtonDisabled}
                  handleDesktopUpdateButtonClick={handleDesktopUpdateButtonClick}
                  desktopDebugEnabled={desktopDebugEnabled}
                  projectChatLists={projectChatLists}
                  projectSortOrder={sidebarProjectSortOrder}
                  threadSortOrder={sidebarThreadSortOrder}
                  projectGroupingMode={sidebarProjectGroupingMode}
                  threadPreviewCount={sidebarThreadPreviewCount}
                  updateSettings={updateSettings}
                  openAddProject={handleOpenAddProject}
                  showAddProjectHint={showAddProjectHint}
                  onDismissAddProjectHint={dismissAddProjectHint}
                  isManualProjectSorting={isManualProjectSorting}
                  projectDnDSensors={projectDnDSensors}
                  projectCollisionDetection={projectCollisionDetection}
                  handleProjectDragStart={handleProjectDragStart}
                  handleProjectDragEnd={handleProjectDragEnd}
                  handleProjectDragCancel={handleProjectDragCancel}
                  handleNewThread={handleNewThread}
                  archiveThreadWithUndo={archiveThreadWithUndo}
                  moveThreadsToTrash={moveThreadsToTrash}
                  duplicateThread={duplicateThread}
                  onMultiSelectContextMenu={handleMultiSelectContextMenu}
                  sortedProjects={shownProjects}
                  activeRouteProjectKey={activeRouteProjectKey}
                  routeThreadKey={routeThreadKey}
                  newThreadShortcutLabel={newThreadShortcutLabel}
                  commandPaletteShortcutLabel={commandPaletteShortcutLabel}
                  threadJumpLabelByKey={visibleThreadJumpLabelByKey}
                  dragInProgressRef={dragInProgressRef}
                  suppressProjectClickAfterDragRef={suppressProjectClickAfterDragRef}
                  suppressProjectClickForContextMenuRef={suppressProjectClickForContextMenuRef}
                  projectsLength={projects.length}
                  showSidebarSearch={showSidebarSearch}
                  showSidebarAttribution={showSidebarAttribution}
                />

                <SidebarSeparator />
              </div>
              <PluginViews placement="sidebar" />
              <SidebarChromeFooter />
            </>
          )}
        </SidebarRowTooltipHost>
      </SidebarExpandedThreadListsContext.Provider>
    </SidebarThreadGroupContext.Provider>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = {
  PROJECT_GROUPING_MODE_LABELS,
  SIDEBAR_MODE_OPTIONS,
  SIDEBAR_SORT_LABELS,
  SIDEBAR_THREAD_SORT_LABELS,
  buildSidebarThreadContextMenuItems,
  buildThreadJumpLabelMap,
  formatProjectMemberActionLabel,
  formatRelativeTimeLabel,
  getArm64IntelBuildWarningDescription,
  getDesktopUpdateInstallConfirmationMessage,
  projectGroupingModeDescription,
  shortcutLabelForCommand,
  summarizeHiddenThreadStatuses,
  threadStatusDisplayLabel,
};
