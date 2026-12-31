import { useUiLocale } from "~/i18n";
import { scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";
import { uiFormatNumber, uiText } from "@cafecode/shared/i18n";
import type { ContextMenuItem, EnvironmentId, ScopedThreadRef } from "@cafecode/contracts";
import {
  ChevronRightIcon,
  ListFilterIcon,
  PanelsTopLeftIcon,
  PencilIcon,
  XIcon,
} from "lucide-react";
import {
  Fragment,
  memo,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefCallback,
} from "react";
import { useShallow } from "zustand/react/shallow";

import { isChatSendInFlight } from "../../chatPaneContext";
import { useComposerDraftStore } from "../../composerDraftStore";
import {
  DESK_LIMITS,
  deskGroupForTab,
  deskGroupForView,
  deskGroupIds,
  deskTabKey,
  deskVisibleTarget,
  type DeskGroup,
  type DeskState,
} from "../../deskModel";
import { useDeskStore } from "../../deskStore";
import { renameThread } from "../../threadRename";
import { readLocalApi } from "../../localApi";
import { selectEnvironmentState, selectSidebarThreadSummaryByRef, useStore } from "../../store";
import type { ThreadRouteTarget } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { useUiStateStore } from "../../uiStateStore";
import {
  resolveProjectStatusIndicator,
  resolveThreadRowClassName,
  resolveThreadStatusPill,
} from "../Sidebar.logic";
import { useScheduledFollowupPresence } from "../chat/scheduledFollowupPresence";
import { ChatPinIndicator } from "../ChatPinIndicator";
import { ThreadStatusLabel } from "../ThreadStatusLabel";
import { SidebarNewChatButton } from "../sidebar/SidebarNewChatButton";
import {
  SidebarThreadGroupButton,
  SidebarThreadGroupContext,
  type SidebarMenuOwnership,
  sidebarNestingIndentStyle,
} from "../sidebar/SidebarThreadGroups";
import {
  collectSidebarGroupDescendants,
  sidebarCollapsedGroupVisibleMembers,
  sidebarGroupKeysContaining,
  type SidebarThreadGroupNode,
} from "../sidebar/threadGroups.logic";
import {
  attachSidebarListAnimation,
  SIDEBAR_LIST_ANIMATION_MAX_ITEMS,
} from "../sidebar/sidebarListAnimation";
import { Button } from "../ui/button";
import { Menu, MenuTrigger, MenuPopup, MenuRadioGroup, MenuRadioItem } from "../ui/menu";
import { SidebarMenuSub, SidebarMenuSubButton, SidebarMenuSubItem } from "../ui/sidebar";
import { SwipeableRow, type SwipeRowActionConfig } from "../ui/SwipeableRow";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useHasOnScreenKeyboard } from "../../hooks/useMediaQuery";
import { useLongPress } from "../../hooks/useTouchGestures";
import {
  buildDeskSidebarEntries,
  buildDeskStatusCandidates,
  buildDeskStatusMatches,
  type DeskStatusCandidate,
  hasDeskTargetWork,
  type DeskStatusFilter,
} from "./deskSidebar.logic";
import { useDeskTabMetadata } from "./useDeskTabMetadata";
import { useDeskChatActions, useDeskDeletionLabel } from "./useDeskChatActions";
import { subagentTabMenuItem, useOpenDeskSidebarChat } from "./useOpenDeskSidebarChat";

const DESK_ROW_ACTION_CLASS_NAME =
  "inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-subtle-foreground transition-colors duration-(--duration-fast) hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring max-md:size-8";

const DeskSidebarRow = memo(function DeskSidebarRow({
  target,
  depth,
  selected,
  subagent,
  notificationRowRef,
  preview,
  onActivate,
  onKeepOpen,
  onClose,
  chatActions,
  deskSnapshot,
  menuOwnership,
}: {
  target: ThreadRouteTarget;
  depth: number;
  selected: boolean;
  subagent: boolean;
  notificationRowRef?: RefCallback<HTMLLIElement> | undefined;
  preview: boolean;
  onActivate: () => void;
  onKeepOpen: () => void;
  onClose?: () => void;
  chatActions: ReturnType<typeof useDeskChatActions>;
  deskSnapshot: DeskState;
  menuOwnership: SidebarMenuOwnership;
}) {
  const uiLocale = useUiLocale();

  const metadata = useDeskTabMetadata(target);
  const deletionLabel = useDeskDeletionLabel(metadata.threadRef);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const renameRef = useRef<{
    ref: ScopedThreadRef;
    originalTitle: string;
    value: string;
  } | null>(null);
  const savingRef = useRef(false);
  const focusFrameRef = useRef<number | null>(null);
  const rowMenuOwner = useRef<symbol | null>(null);

  const revokeMenu = () => {
    // Another row can replace this menu before this row is removed. Its
    // cleanup must revoke only its own choice, never the successor's token.
    menuOwnership.revoke(rowMenuOwner.current);
    rowMenuOwner.current = null;
  };

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);
  useLayoutEffect(
    () => () => {
      // A late response belongs to this row's original edit, never a reopened
      // row or a chat selected after it was closed or moved to another group.
      renameRef.current = null;
      menuOwnership.revoke(rowMenuOwner.current);
      rowMenuOwner.current = null;
      if (focusFrameRef.current !== null) cancelAnimationFrame(focusFrameRef.current);
    },
    [menuOwnership],
  );

  const restoreRowFocus = () => {
    focusFrameRef.current = requestAnimationFrame(() => {
      focusFrameRef.current = null;
      // Saving after blur must not take focus away from the control the user
      // just selected. Only restore focus lost when this input was removed.
      if (document.activeElement === document.body) buttonRef.current?.focus();
    });
  };
  const beginRename = () => {
    if (!metadata.threadRef || !metadata.exists || savingRef.current) return;
    revokeMenu();
    renameRef.current = {
      ref: metadata.threadRef,
      originalTitle: metadata.title,
      value: metadata.title,
    };
    setTitle(metadata.title);
    setError(null);
    setEditing(true);
  };
  const cancelRename = () => {
    if (savingRef.current) return;
    // Clear synchronously: removing the input can fire blur, which must not
    // save an edit cancelled with Escape.
    renameRef.current = null;
    setEditing(false);
    setError(null);
    restoreRowFocus();
  };
  const saveRename = async () => {
    const edit = renameRef.current;
    if (!edit || savingRef.current) return;
    if (!edit.value.trim() || edit.value.trim() === edit.originalTitle) {
      cancelRename();
      return;
    }
    // Enter followed by blur is one user action, not two rename commands.
    // Keep the identity and original title captured at the start of editing.
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      await renameThread(edit.ref, edit.value, edit.originalTitle);
      if (renameRef.current !== edit) return;
      renameRef.current = null;
      setEditing(false);
      restoreRowFocus();
    } catch {
      if (renameRef.current === edit) {
        // Do not render raw transport errors; retain the draft for an explicit
        // retry without exposing backend diagnostic details in the sidebar.
        setError(
          uiText(
            "Could not rename this chat. Check the connection and press Enter to retry.",
            undefined,
            undefined,
            uiLocale,
          ),
        );
      }
    } finally {
      savingRef.current = false;
      if (renameRef.current === edit || renameRef.current === null) setSaving(false);
    }
  };
  const showMenu = async (position: { x: number; y: number }) => {
    if (editing || savingRef.current || useDeskStore.getState().desk !== deskSnapshot) return;
    const focused = useDeskStore.getState().focusedThread;
    const owner = menuOwnership.claim();
    rowMenuOwner.current = owner;
    const items: ContextMenuItem[] = [];
    const key = deskTabKey(target);
    const tabItem =
      subagent && metadata.exists && useDeskStore.getState().openPolicy === "tabs"
        ? subagentTabMenuItem(deskSnapshot, key, uiLocale)
        : null;
    if (tabItem) items.push(tabItem);
    if (metadata.threadRef && metadata.exists) {
      items.push({ id: "rename", label: uiText("Rename chat…", undefined, undefined, uiLocale) });
    }
    if (target.kind === "server" && metadata.exists) {
      items.push({
        id: "focus-chat",
        label: focused
          ? uiText("Exit Focus", undefined, undefined, uiLocale)
          : uiText("Focus this chat", undefined, undefined, uiLocale),
      });
    }
    chatActions.addItems(target, items);
    if (onClose) {
      items.push({ id: "close", label: uiText("Close tab", undefined, undefined, uiLocale) });
    }
    const action = await readLocalApi()?.contextMenu.show(items, position);
    if (!menuOwnership.owns(owner) || rowMenuOwner.current !== owner) return;
    revokeMenu();
    if (action === "pin-tab" || action === "unpin-tab") {
      const live = useDeskStore.getState();
      if (tabItem?.id !== action || live.desk !== deskSnapshot || live.openPolicy !== "tabs")
        return;
      if (action === "pin-tab") onKeepOpen();
      else live.dispatch({ type: "unpinSubagent", key });
      return;
    }
    if (action === "focus-chat" && target.kind === "server" && metadata.exists) {
      const live = useDeskStore.getState();
      if (live.desk !== deskSnapshot || live.focusedThread !== focused) return;
      // Focus accepts a live sidebar view. If this row is only a catalog
      // link, admit it with its normal subagent behavior before focusing.
      if (!focused && !deskGroupForView(deskSnapshot, key)) {
        if (subagent) onActivate();
        else live.dispatch({ type: "open", target, activate: false });
      }
      live.focusThread(focused ? null : target.threadRef);
      return;
    }
    if (action === "rename" || action === "close") {
      // Reopened tabs and restored layouts can reuse the same chat/group IDs.
      // Local intent belongs to this immutable snapshot, not its successor.
      if (useDeskStore.getState().desk !== deskSnapshot) return;
      if (action === "rename") beginRename();
      else onClose?.();
    } else if (action) {
      // Server actions retain the exact captured chat and the existing
      // confirmation/admission boundary, independent of current selection.
      await chatActions.run(action, target);
    }
  };
  const isTouchDevice = useHasOnScreenKeyboard();
  const deskLongPressHandlers = useLongPress({
    enabled: isTouchDevice && !editing,
    onLongPress: (position) => {
      void showMenu(position);
    },
  });
  const canRename = Boolean(metadata.threadRef && metadata.exists);
  const swipeLeftAction = useMemo<SwipeRowActionConfig | undefined>(() => {
    if (!isTouchDevice || editing) return undefined;
    if (onClose) {
      return {
        label: uiText("Close", undefined, undefined, uiLocale),
        icon: XIcon,
        tone: "neutral",
        onTrigger: onClose,
        ...(canRename
          ? {
              secondaryAction: {
                label: uiText("Rename", undefined, undefined, uiLocale),
                icon: PencilIcon,
                tone: "primary",
                onTrigger: beginRename,
              },
            }
          : {}),
      };
    }
    if (canRename) {
      return {
        label: uiText("Rename", undefined, undefined, uiLocale),
        icon: PencilIcon,
        tone: "primary",
        onTrigger: beginRename,
      };
    }
    return undefined;
  }, [beginRename, canRename, editing, isTouchDevice, onClose, uiLocale]);

  return (
    <SidebarMenuSubItem
      ref={notificationRowRef}
      className="group/desk-row w-full"
      data-desk-chat-row
      style={sidebarNestingIndentStyle(depth)}
      onContextMenu={(event) => {
        if (editing) return;
        event.preventDefault();
        event.stopPropagation();
        void showMenu({ x: event.clientX, y: event.clientY });
      }}
    >
      {/* Use Projects' row primitive and state classes, including its full-width
          selected background. Time and actions share one reserved trailing slot;
          hovering swaps them without shifting or retruncating the title. */}
      <SwipeableRow
        disabled={!isTouchDevice || editing || !swipeLeftAction}
        leftAction={swipeLeftAction}
      >
        <SidebarMenuSubButton
          size="sm"
          isActive={selected}
          className={`${resolveThreadRowClassName({ isActive: selected, isSelected: false })} relative isolate group-hover/desk-row:bg-accent group-hover/desk-row:text-foreground ${selected ? "dark:group-hover/desk-row:bg-accent/70" : ""}`}
          onTouchStart={deskLongPressHandlers.onTouchStart}
          onTouchMove={deskLongPressHandlers.onTouchMove}
          onTouchEnd={deskLongPressHandlers.onTouchEnd}
          onTouchCancel={deskLongPressHandlers.onTouchCancel}
          onClickCapture={deskLongPressHandlers.onClickCapture}
          render={
            editing ? (
              <div />
            ) : (
              <button
                ref={buttonRef}
                type="button"
                aria-label={metadata.title}
                aria-description={deletionLabel}
                aria-busy={deletionLabel ? true : undefined}
                aria-current={selected ? "page" : undefined}
                onClick={onActivate}
                onDoubleClick={onKeepOpen}
                onKeyDown={(event) => {
                  if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                    event.preventDefault();
                    event.stopPropagation();
                    const rect = event.currentTarget.getBoundingClientRect();
                    void showMenu({ x: rect.left, y: rect.bottom });
                    return;
                  }
                  if (event.key === "F2" && metadata.threadRef && metadata.exists) {
                    event.preventDefault();
                    beginRename();
                  }
                }}
              />
            )
          }
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
            <ThreadStatusLabel status={metadata.status} />
            {metadata.threadRef ? <ChatPinIndicator threadRef={metadata.threadRef} /> : null}
            {editing ? (
              <input
                ref={inputRef}
                aria-label={uiText("Chat title", undefined, undefined, uiLocale)}
                aria-invalid={error !== null}
                aria-busy={saving}
                className="min-w-0 flex-1 truncate rounded-sm border border-ring bg-transparent px-0.5 text-base outline-none sm:text-ui"
                value={title}
                readOnly={saving}
                onChange={(event) => {
                  setTitle(event.target.value);
                  if (renameRef.current) renameRef.current.value = event.target.value;
                  setError(null);
                }}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void saveRename();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    cancelRename();
                  }
                }}
                onBlur={() => void saveRename()}
              />
            ) : (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      data-desk-row-title
                      className={`min-w-0 flex-1 truncate text-ui ${preview ? "italic" : ""}`}
                    >
                      {metadata.title}
                    </span>
                  }
                />
                {/* The project is context, so it lives in the tooltip, not the row. */}
                <TooltipPopup side="top" className="max-w-80 whitespace-normal leading-tight">
                  {metadata.projectName
                    ? `${metadata.title} · ${metadata.projectName}`
                    : metadata.title}
                </TooltipPopup>
              </Tooltip>
            )}
            {/* Keep progress visible when hover swaps the time for row actions. */}
            {deletionLabel ? (
              <span role="status" className="shrink-0 text-2xs text-muted-foreground">
                {deletionLabel}
              </span>
            ) : null}
          </div>
          <div
            className={`ml-auto flex min-w-12 shrink-0 justify-end ${!isTouchDevice ? "max-md:min-w-20" : ""}`}
          >
            <span
              data-desk-row-meta
              className={`pointer-events-none text-2xs tabular-nums transition-opacity duration-(--duration-fast) ${!isTouchDevice ? "group-hover/desk-row:opacity-0 group-has-focus-visible/desk-row:opacity-0 [@media(hover:none)_and_(pointer:coarse)]:opacity-0" : ""} ${editing ? "opacity-0" : ""} ${selected ? "text-muted-foreground" : "text-subtle-foreground"}`}
            >
              {!deletionLabel && metadata.activityAt
                ? formatRelativeTimeLabel(metadata.activityAt)
                : null}
            </span>
          </div>
        </SidebarMenuSubButton>
        {!editing && !isTouchDevice ? (
          <div
            data-desk-row-actions
            className="pointer-events-none absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-1 opacity-0 transition-opacity duration-150 group-hover/desk-row:pointer-events-auto group-hover/desk-row:opacity-100 group-has-focus-visible/desk-row:pointer-events-auto group-has-focus-visible/desk-row:opacity-100 [@media(hover:none)_and_(pointer:coarse)]:pointer-events-auto [@media(hover:none)_and_(pointer:coarse)]:opacity-100"
          >
            {metadata.threadRef && metadata.exists ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={uiText(
                        "Rename {value0}",
                        { value0: metadata.title },
                        undefined,
                        uiLocale,
                      )}
                      className={DESK_ROW_ACTION_CLASS_NAME}
                      onClick={beginRename}
                    >
                      <PencilIcon className="size-3" />
                    </button>
                  }
                />
                <TooltipPopup side="top">
                  {uiText("Rename (F2)", undefined, undefined, uiLocale)}
                </TooltipPopup>
              </Tooltip>
            ) : null}
            {onClose ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={uiText(
                        "Close tab {value0}",
                        { value0: metadata.title },
                        undefined,
                        uiLocale,
                      )}
                      className={DESK_ROW_ACTION_CLASS_NAME}
                      onClick={onClose}
                    >
                      <XIcon className="size-3" />
                    </button>
                  }
                />
                <TooltipPopup side="top">
                  {uiText("Close tab (chat keeps running)", undefined, undefined, uiLocale)}
                </TooltipPopup>
              </Tooltip>
            ) : null}
          </div>
        ) : null}
      </SwipeableRow>
      {error ? (
        <p role="alert" className="px-2 py-1 text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </SidebarMenuSubItem>
  );
});

/**
 * Only a folded pane needs a rollup. Its rows are unmounted, so use the same
 * shell, local read markers and shared schedule presence as the rows. A new
 * status updates just this indicator and never opens a chat or marks it read.
 */
function CollapsedDeskGroupStatus({
  environmentId,
  groupId,
  candidates,
}: {
  environmentId: EnvironmentId;
  groupId: string;
  candidates: readonly DeskStatusCandidate[];
}) {
  const members = useMemo(
    () => candidates.filter((entry) => entry.groupId === groupId),
    [candidates, groupId],
  );
  const shells = useStore(
    (state) => selectEnvironmentState(state, environmentId).sidebarThreadSummaryById,
  );
  const visits = useUiStateStore((state) => state.threadLastVisitedAtById);
  const scheduled = useScheduledFollowupPresence(environmentId);
  const status = useMemo(
    () =>
      resolveProjectStatusIndicator(
        members.map(({ threadRef, threadKey }) => {
          const thread = shells[threadRef.threadId];
          if (!thread || thread.id !== threadRef.threadId || thread.environmentId !== environmentId)
            return null;
          return resolveThreadStatusPill({
            thread: {
              ...thread,
              lastVisitedAt: visits[threadKey],
              scheduledFollowUpAt: scheduled[thread.id],
            },
          });
        }),
      ),
    [environmentId, members, shells, visits, scheduled],
  );
  return status ? <ThreadStatusLabel status={status} /> : null;
}

/** Group names are local layout metadata. Keep editing separate from the
 * activation button so renaming an inactive group never switches its chat. */
const DeskSidebarGroupHeading = memo(function DeskSidebarGroupHeading({
  group,
  environmentId,
  candidates,
  selected,
  onToggle,
  onActivate,
  onRename,
}: {
  group: DeskGroup;
  environmentId: EnvironmentId | null;
  candidates: readonly DeskStatusCandidate[];
  selected: boolean;
  onToggle: () => void;
  onActivate: () => void;
  onRename: (name: string) => void;
}) {
  const uiLocale = useUiLocale();

  const name = group.name;
  const viewCount = group.tabs.length + (group.sidebarView ? 1 : 0);
  const collapsed = viewCount > 0 && group.sidebarCollapsed === true;
  const summaryId = useId();
  const disclosureLabel = collapsed
    ? uiText("Expand {value0}", { value0: name }, undefined, uiLocale)
    : uiText("Collapse {value0}", { value0: name }, undefined, uiLocale);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const editRef = useRef<{
    originalName: string;
    value: string;
    group: DeskGroup;
    environmentId: EnvironmentId | null;
    onRename: (name: string) => void;
  } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const focusFrameRef = useRef<number | null>(null);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);
  useLayoutEffect(
    () => () => {
      editRef.current = null;
      if (focusFrameRef.current !== null) cancelAnimationFrame(focusFrameRef.current);
    },
    [],
  );

  const beginRename = () => {
    const current = useDeskStore.getState().desk;
    // Resolve at the gesture, including when a store update precedes React's
    // next render. A stale heading cannot start editing a replacement group.
    if (current.environmentId !== environmentId || current.groups[group.id] !== group) return;
    editRef.current = { originalName: name, value: name, group, environmentId, onRename };
    setValue(name);
    setEditing(true);
  };
  const finishRename = (commit: boolean) => {
    const edit = editRef.current;
    if (!edit) return;
    // Enter/Escape can remove the input and trigger blur. Retire this exact
    // edit first so blur neither repeats a commit nor saves a cancelled name.
    editRef.current = null;
    const nextName = edit.value.trim();
    const current = useDeskStore.getState().desk;
    const ownsGroup =
      current.environmentId === edit.environmentId && current.groups[edit.group.id] === edit.group;
    // Unrelated pane activation may change the Desk snapshot before blur.
    // Keep that ordinary save, but never cross a replaced group incarnation.
    if (commit && ownsGroup && nextName && nextName !== edit.originalName) edit.onRename(nextName);
    setEditing(false);
    if (!ownsGroup) return;
    focusFrameRef.current = requestAnimationFrame(() => {
      focusFrameRef.current = null;
      // A blur commit must leave focus on the control the user just selected.
      if (document.activeElement === document.body) buttonRef.current?.focus();
    });
  };

  return (
    <div data-desk-group-heading className="group/desk-group relative flex min-w-0 items-center">
      {editing ? (
        <div className="flex h-7 w-full items-center px-2 pr-9">
          <input
            ref={inputRef}
            aria-label={uiText("Group name", undefined, undefined, uiLocale)}
            className="min-w-0 flex-1 truncate rounded-sm border border-ring bg-transparent px-0.5 text-base outline-none sm:text-xs"
            maxLength={DESK_LIMITS.nameLength}
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              if (editRef.current) editRef.current.value = event.target.value;
            }}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter" || event.key === "Escape") {
                event.preventDefault();
                finishRename(event.key === "Enter");
              }
            }}
            onBlur={() => finishRename(true)}
          />
        </div>
      ) : (
        <>
          {/* Keep disclosure separate from activation. An empty Desk has
              nothing to fold, so its first tab stop remains the group name. */}
          {viewCount > 0 ? (
            <button
              type="button"
              aria-label={disclosureLabel}
              title={disclosureLabel}
              aria-expanded={!collapsed}
              aria-describedby={summaryId}
              onClick={onToggle}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-subtle-foreground transition-colors duration-(--duration-fast) hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring max-md:size-8"
            >
              <ChevronRightIcon
                aria-hidden="true"
                className={`size-3.5 transition-transform duration-(--duration-fast) motion-reduce:transition-none ${collapsed ? "" : "rotate-90"}`}
              />
            </button>
          ) : null}
          <button
            ref={buttonRef}
            type="button"
            aria-describedby={summaryId}
            aria-label={uiText("Activate group {value0}", { value0: name }, undefined, uiLocale)}
            aria-pressed={selected}
            className={`flex h-7 min-w-0 flex-1 items-center gap-2 rounded-lg pl-1 text-left text-xs font-medium text-muted-foreground transition-colors duration-(--duration-fast) group-hover/desk-group:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:text-foreground ${collapsed ? "pr-9 max-md:pr-11" : "pr-2"}`}
            onClick={onActivate}
            onKeyDown={(event) => {
              if (event.key === "F2") {
                event.preventDefault();
                event.stopPropagation();
                beginRename();
              }
            }}
          >
            <span data-desk-group-name className="min-w-0 flex-1 truncate">
              {name}
            </span>
            <span id={summaryId} className="inline-flex shrink-0 items-center gap-1.5">
              {collapsed && environmentId !== null ? (
                <CollapsedDeskGroupStatus
                  environmentId={environmentId}
                  groupId={group.id}
                  candidates={candidates}
                />
              ) : null}
              <span className="sr-only">
                {uiText(
                  "{count, plural, one {# chat} other {# chats}}",
                  { count: viewCount },
                  undefined,
                  uiLocale,
                )}
              </span>
              <span
                aria-hidden="true"
                data-desk-group-count
                className={`pointer-events-none min-w-5 shrink-0 text-right text-2xs font-normal tabular-nums text-subtle-foreground transition-opacity duration-(--duration-fast) ${collapsed ? "" : "group-hover/desk-group:opacity-0 group-has-focus-visible/desk-group:opacity-0 [@media(hover:none)_and_(pointer:coarse)]:opacity-0"}`}
              >
                {uiFormatNumber(viewCount, undefined, uiLocale)}
              </span>
            </span>
          </button>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={uiText(
                    "Rename group {value0}",
                    { value0: name },
                    undefined,
                    uiLocale,
                  )}
                  className="pointer-events-none absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-sm text-subtle-foreground opacity-0 transition-[opacity,color] duration-(--duration-fast) hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring max-md:size-8 group-hover/desk-group:pointer-events-auto group-hover/desk-group:opacity-100 group-has-focus-visible/desk-group:pointer-events-auto group-has-focus-visible/desk-group:opacity-100 [@media(hover:none)_and_(pointer:coarse)]:pointer-events-auto [@media(hover:none)_and_(pointer:coarse)]:opacity-100"
                  onClick={beginRename}
                >
                  <PencilIcon className="size-3" />
                </button>
              }
            />
            <TooltipPopup side="top">
              {uiText("Rename group (F2)", undefined, undefined, uiLocale)}
            </TooltipPopup>
          </Tooltip>
        </>
      )}
    </div>
  );
});

/** The Desk lists open views, not a second chat catalog. All chat mutations
 * continue through existing APIs; closing a view only updates local layout.
 */
export function DeskSidebar({
  onNavigate,
  onNewChat,
  newChatDisabled = false,
}: {
  onNavigate: (target: ThreadRouteTarget) => void;
  onNewChat: () => void;
  newChatDisabled?: boolean;
}) {
  const uiLocale = useUiLocale();

  const desk = useDeskStore((state) => state.desk);
  const activeDraftId = useDeskStore((state) => state.activeDraftId);
  const focused = useDeskStore((state) => state.focusedThread);
  const dispatch = useDeskStore((state) => state.dispatch);
  const drafts = useComposerDraftStore((state) => state.draftThreadsByThreadKey);
  const {
    index: threadGroupIndex,
    activeThreadKey: routeKey,
    notificationRowRef,
  } = useContext(SidebarThreadGroupContext);
  const openChat = useOpenDeskSidebarChat(onNavigate, threadGroupIndex.nestedThreadKeys);
  const expandedGroupKeys = useUiStateStore((state) => state.expandedThreadGroupKeys);
  const setThreadGroupExpanded = useUiStateStore((state) => state.setThreadGroupExpanded);
  const panes = useMemo(
    () =>
      deskGroupIds(desk.layout).flatMap((id) => {
        const group = desk.groups[id];
        return group
          ? [buildDeskSidebarEntries(group, desk.targets, drafts, threadGroupIndex)]
          : [];
      }),
    [desk.groups, desk.layout, desk.targets, drafts, threadGroupIndex],
  );
  const tabKeys = useMemo(() => panes.flatMap(({ group }) => group.tabs), [panes]);
  const hasViews = panes.some(({ roots }) => roots.length > 0);
  // Keep the filter transient and local to the current environment. Scan
  // only while the user is choosing or using a filter. The normal sidebar
  // should not rerender on every shell update in a large workspace.
  const [filterOpen, setFilterOpen] = useState(false);
  const [selection, setSelection] = useState<{
    environmentId: EnvironmentId | null;
    status: DeskStatusFilter;
  } | null>(null);
  const filter = selection?.environmentId === desk.environmentId ? selection.status : "all";
  const shells = useStore((state) =>
    filterOpen || filter !== "all"
      ? selectEnvironmentState(state, desk.environmentId).sidebarThreadSummaryById
      : null,
  );
  // A filter temporarily exposes matches even in a collapsed pane. Keep
  // discovery shared with the badges, independent of the saved disclosure.
  const needCandidates = shells !== null || panes.some(({ group }) => group.sidebarCollapsed);
  const candidates = useMemo(
    () =>
      needCandidates
        ? buildDeskStatusCandidates(desk.environmentId, panes, drafts, threadGroupIndex)
        : [],
    [needCandidates, desk.environmentId, panes, drafts, threadGroupIndex],
  );
  const matches = useMemo(
    () => shells && buildDeskStatusMatches(candidates, shells),
    [candidates, shells],
  );
  const filtered = filter === "all" ? null : (matches?.[filter] ?? []);
  // Route sync can select an existing tab in another pane or open a new
  // preview. Wait for its actual owner before changing a disclosure.
  const revealPane =
    notificationRowRef && !focused
      ? panes.find(
          ({ group, activeThreadKey }) =>
            group.id === desk.activeGroupId && activeThreadKey === routeKey,
        )?.group
      : undefined;
  if (revealPane && filtered && !filtered.some((match) => match.threadKey === routeKey)) {
    setSelection(null);
  }
  const expandPane = !filtered && revealPane?.sidebarCollapsed ? revealPane : null;
  useLayoutEffect(() => {
    if (expandPane && useDeskStore.getState().desk === desk) {
      dispatch({ type: "toggleSidebarGroup", groupId: expandPane.id });
    }
  }, [expandPane, desk, dispatch]);
  const filterLabels = {
    all: uiText("All Desk chats", undefined, undefined, uiLocale),
    attention: uiText("Needs you", undefined, undefined, uiLocale),
    running: uiText("Running", undefined, undefined, uiLocale),
    failed: uiText("Failed", undefined, undefined, uiLocale),
  };
  const busyTabs = useStore(
    useShallow((state) =>
      tabKeys.filter((key) => hasDeskTargetWork(state, drafts, desk.targets[key])),
    ),
  );
  const editor = activeDraftId ? { kind: "draft" as const, draftId: activeDraftId } : undefined;
  const editorHasWork = useStore((state) => hasDeskTargetWork(state, drafts, editor));
  const hasIdleViews = busyTabs.length < tabKeys.length || (editor !== undefined && !editorHasWork);
  const clearIdleViews = () => {
    const current = useDeskStore.getState();
    if (current.desk !== desk || current.activeDraftId !== activeDraftId) return;
    // A turn can start after this button renders. Read the latest shell and
    // exact local send gate at the click, including an editor's first send.
    const state = useStore.getState();
    const latestDrafts = useComposerDraftStore.getState().draftThreadsByThreadKey;
    const idleTabs = tabKeys.filter(
      (key) => !hasDeskTargetWork(state, latestDrafts, desk.targets[key], isChatSendInFlight),
    );
    const dismissActiveDraft =
      editor !== undefined && !hasDeskTargetWork(state, latestDrafts, editor, isChatSendInFlight);
    if (idleTabs.length > 0 || dismissActiveDraft) {
      current.dispatch({ type: "clearIdle", tabKeys: idleTabs, dismissActiveDraft });
    }
  };
  const chatActions = useDeskChatActions();
  const menuOwner = useRef<symbol | null>(null);
  // The sidebar owns the shared token. Rows receive stable operations rather
  // than a mutable ref prop, and retiring one row cannot revoke its successor.
  const menuOwnership = useMemo<SidebarMenuOwnership>(
    () => ({
      claim: () => {
        const owner = Symbol();
        menuOwner.current = owner;
        return owner;
      },
      owns: (owner) => owner !== null && menuOwner.current === owner,
      revoke: (owner) => {
        if (owner !== null && menuOwner.current === owner) menuOwner.current = null;
      },
    }),
    [],
  );
  useLayoutEffect(
    () => () => {
      menuOwner.current = null;
    },
    [],
  );
  // A collapsed group or filter must never hide the one focused chat.
  // Leave the filter, expansion state and unread bookkeeping untouched.
  if (focused) {
    const target = { kind: "server" as const, threadRef: focused };
    const key = deskTabKey(target);
    const group = deskGroupForView(desk, key);
    const subagent = threadGroupIndex.nestedThreadKeys.has(scopedThreadKey(focused));
    return (
      <section
        aria-label={uiText("Desk open chats", undefined, undefined, uiLocale)}
        className="px-2 py-2"
      >
        <div className="mb-1 flex items-center gap-2 px-2 text-xs font-medium">
          <span className="text-primary">{uiText("Focus", undefined, undefined, uiLocale)}</span>
          <span className="truncate text-muted-foreground">{group?.name}</span>
        </div>
        <DeskSidebarRow
          key={key}
          target={target}
          depth={0}
          selected
          subagent={subagent}
          notificationRowRef={
            scopedThreadKey(focused) === routeKey ? notificationRowRef : undefined
          }
          preview={group?.previewTabKey === key}
          chatActions={chatActions}
          deskSnapshot={desk}
          menuOwnership={menuOwnership}
          onActivate={() => onNavigate(target)}
          onKeepOpen={() => {
            if (subagent) openChat(target, false, group?.id);
            else dispatch({ type: "keepOpen", tabKey: key });
          }}
        />
      </section>
    );
  }
  return (
    <section
      aria-label={uiText("Desk open chats", undefined, undefined, uiLocale)}
      className="px-2 py-2"
    >
      <div className="mb-1 flex min-w-0 items-center gap-1 pl-2 pr-1.5">
        {/* An icon keeps the heading compact; the section's accessible name
            and this tooltip still say what the list is. */}
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                role="img"
                aria-label={uiText("Open chats", undefined, undefined, uiLocale)}
                data-testid="desk-open-chats-icon"
                className="inline-flex h-7 shrink-0 items-center text-subtle-foreground max-md:h-8"
              >
                <PanelsTopLeftIcon aria-hidden="true" className="size-3.5" />
              </span>
            }
          />
          <TooltipPopup side="right">
            {uiText("Open chats", undefined, undefined, uiLocale)}
          </TooltipPopup>
        </Tooltip>
        {/* Reuse Projects' pending-editor entrypoint. This heading owns no
            environment, draft, provider or first-send lifecycle of its own. */}
        <SidebarNewChatButton
          label={uiText("New chat in active tab group", undefined, undefined, uiLocale)}
          disabled={newChatDisabled}
          onClick={() => {
            setSelection(null);
            onNewChat();
          }}
        />
        {hasViews || filtered ? (
          <Menu open={filterOpen} onOpenChange={setFilterOpen}>
            <MenuTrigger
              render={
                <Button
                  variant={filtered ? "secondary" : "ghost"}
                  size="xs"
                  className="ml-auto min-w-0 shrink text-muted-foreground"
                />
              }
              aria-label={uiText("Filter Desk chats by status", undefined, undefined, uiLocale)}
            >
              <ListFilterIcon aria-hidden="true" />
              <span className="truncate">
                {filtered ? filterLabels[filter] : uiText("Filter", undefined, undefined, uiLocale)}
              </span>
              {filtered ? (
                <span className="tabular-nums">
                  {uiFormatNumber(filtered.length, undefined, uiLocale)}
                </span>
              ) : null}
            </MenuTrigger>
            <MenuPopup align="end" className="min-w-44">
              <MenuRadioGroup
                value={filter}
                onValueChange={(status) => {
                  if (
                    status === "all" ||
                    status === "attention" ||
                    status === "running" ||
                    status === "failed"
                  ) {
                    setSelection({ environmentId: desk.environmentId, status });
                  }
                }}
              >
                {(["all", "attention", "running", "failed"] as const).map((status) => (
                  <MenuRadioItem key={status} value={status} closeOnClick>
                    <span className="flex items-center justify-between gap-4">
                      {filterLabels[status]}
                      {status !== "all" && matches ? (
                        <span className="text-xs tabular-nums text-subtle-foreground">
                          {uiFormatNumber(matches[status].length, undefined, uiLocale)}
                        </span>
                      ) : null}
                    </span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        ) : null}
        {/* Clear closes tabs across every pane. Do not put it beside a filter
            where it could be mistaken for a reset or close unseen tabs. */}
        {filtered ? (
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={() => setSelection(null)}
            aria-label={uiText("Clear Desk filter", undefined, undefined, uiLocale)}
          >
            <XIcon aria-hidden="true" />
          </Button>
        ) : (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="outline"
                  size="xs"
                  className={!hasViews ? "ml-auto" : undefined}
                  aria-label={uiText("Clear desk", undefined, undefined, uiLocale)}
                  disabled={!hasIdleViews}
                  onClick={clearIdleViews}
                >
                  {uiText("Clear", undefined, undefined, uiLocale)}
                </Button>
              }
            />
            <TooltipPopup side="bottom">
              {uiText("Close idle chats", undefined, undefined, uiLocale)}
            </TooltipPopup>
          </Tooltip>
        )}
      </div>
      {filtered?.length === 0 ? (
        <p className="px-3 py-1 text-xs text-subtle-foreground" role="status">
          {uiText("No matching chats", undefined, undefined, uiLocale)}
        </p>
      ) : null}
      {panes.map(({ group, roots, tabsByThreadKey, activeThreadKey }) => {
        const groupId = group.id;
        const paneMatches = filtered?.filter((match) => match.groupId === groupId);
        if (paneMatches?.length === 0) return null;
        const collapsed = !paneMatches && roots.length > 0 && group.sidebarCollapsed === true;
        const activeGroupKeys = sidebarGroupKeysContaining(threadGroupIndex, activeThreadKey);
        const openMember = (target: ThreadRouteTarget, preview: boolean) => {
          // A closed row is a catalog link. Check that its captured pane and
          // chat still exist before admitting a tab into the current layout.
          if (
            useDeskStore.getState().desk !== desk ||
            target.kind !== "server" ||
            !selectSidebarThreadSummaryByRef(useStore.getState(), target.threadRef)
          ) {
            return;
          }
          // A project draft can still own the chat after its catalog row
          // appears. Find that exact open tab before admitting its server alias.
          const currentDrafts = useComposerDraftStore.getState().draftThreadsByThreadKey;
          const memberKey = scopedThreadKey(target.threadRef);
          const draftTabKey = tabKeys.find((key) => {
            const openTarget = desk.targets[key];
            const promoted =
              openTarget?.kind === "draft"
                ? currentDrafts[openTarget.draftId]?.promotedTo
                : undefined;
            return promoted ? scopedThreadKey(promoted) === memberKey : false;
          });
          const tabKey = draftTabKey ?? deskTabKey(target);
          const openTarget = desk.targets[tabKey];
          if (
            openTarget &&
            deskGroupForTab(desk, tabKey) &&
            (draftTabKey || !threadGroupIndex.nestedThreadKeys.has(memberKey))
          ) {
            if (!preview) dispatch({ type: "keepOpen", tabKey });
            dispatch({ type: "select", tabKey });
            onNavigate(openTarget);
          } else {
            openChat(target, preview, groupId);
          }
        };

        const renderChat = (
          entry: {
            target: ThreadRouteTarget;
            threadKey: string | undefined;
            tabKey?: string;
          },
          depth: number,
          activePathOnly: boolean,
        ): ReactNode => {
          const { target, threadKey, tabKey } = entry;
          const subagent =
            target.kind === "server" &&
            threadKey !== undefined &&
            threadGroupIndex.nestedThreadKeys.has(threadKey);
          const selected =
            desk.activeGroupId === groupId &&
            (group.sidebarView
              ? activeThreadKey === threadKey
              : tabKey !== undefined && group.activeTabKey === tabKey);
          const groups =
            !filtered && threadKey ? threadGroupIndex.groupsByOwnerKey.get(threadKey) : undefined;
          return (
            <Fragment key={threadKey ?? tabKey}>
              <DeskSidebarRow
                target={target}
                depth={depth}
                chatActions={chatActions}
                deskSnapshot={desk}
                menuOwnership={menuOwnership}
                selected={selected}
                subagent={subagent}
                notificationRowRef={
                  selected && threadKey === routeKey ? notificationRowRef : undefined
                }
                preview={tabKey !== undefined && group.previewTabKey === tabKey}
                onActivate={() => {
                  if (tabKey && !subagent) {
                    dispatch({ type: "select", tabKey });
                    onNavigate(target);
                  } else {
                    openMember(target, true);
                  }
                }}
                {...(tabKey ? { onClose: () => dispatch({ type: "close", tabKey }) } : {})}
                onKeepOpen={() => {
                  if (tabKey && !subagent) dispatch({ type: "keepOpen", tabKey });
                  else openMember(target, false);
                }}
              />
              {groups?.map((node) => renderGroup(node, depth + 1, activePathOnly))}
            </Fragment>
          );
        };

        function renderGroup(
          node: SidebarThreadGroupNode,
          depth: number,
          activePathOnly: boolean,
        ): ReactNode {
          if (activePathOnly && !activeGroupKeys.has(node.key)) return null;
          const expanded = expandedGroupKeys.includes(node.key);
          const visibleMembers = expanded
            ? node.members
            : sidebarCollapsedGroupVisibleMembers(
                threadGroupIndex,
                node,
                activeThreadKey,
                activeGroupKeys,
              );
          return (
            <Fragment key={node.key}>
              <SidebarMenuSubItem className="w-full" style={sidebarNestingIndentStyle(depth)}>
                <SidebarThreadGroupButton
                  node={node}
                  menuOwnership={menuOwnership}
                  count={node.members.length}
                  expanded={expanded}
                  working={collectSidebarGroupDescendants(threadGroupIndex, node).some(
                    (thread) => resolveThreadStatusPill({ thread })?.pulse,
                  )}
                  onToggle={() => setThreadGroupExpanded(node.key, !expanded)}
                />
              </SidebarMenuSubItem>
              {visibleMembers.map((member) => {
                const threadRef = scopeThreadRef(member.environmentId, member.id);
                const threadKey = scopedThreadKey(threadRef);
                return renderChat(
                  tabsByThreadKey.get(threadKey) ?? {
                    target: { kind: "server", threadRef },
                    threadKey,
                  },
                  depth + 1,
                  !expanded,
                );
              })}
            </Fragment>
          );
        }
        return (
          <section
            // Group IDs repeat across local environment layouts. Remount the
            // editor on a namespace change instead of carrying its draft over.
            key={JSON.stringify([desk.environmentId, groupId])}
            aria-label={uiText("{value0} tab group", { value0: group.name }, undefined, uiLocale)}
            className="mb-2"
          >
            {/* Group activation normally jumps back to the active tab, which can
                be hidden by the filter. Keep only matching chats actionable. */}
            {paneMatches ? (
              <h3 className="flex h-7 items-center gap-2 px-2 text-xs font-medium text-muted-foreground">
                <span className="min-w-0 flex-1 truncate">{group.name}</span>
                <span className="text-2xs font-normal tabular-nums text-subtle-foreground">
                  {uiFormatNumber(paneMatches.length, undefined, uiLocale)}
                </span>
              </h3>
            ) : (
              <DeskSidebarGroupHeading
                group={group}
                environmentId={desk.environmentId}
                candidates={candidates}
                onToggle={() => {
                  // An old heading must not toggle a different server's group
                  // with the same local ID after a namespace switch.
                  const current = useDeskStore.getState().desk;
                  if (
                    current.environmentId !== desk.environmentId ||
                    current.groups[groupId] !== group
                  )
                    return;
                  dispatch({ type: "toggleSidebarGroup", groupId });
                }}
                selected={desk.activeGroupId === groupId}
                onActivate={() => {
                  dispatch({ type: "activateGroup", groupId });
                  const active = deskVisibleTarget(desk, group);
                  if (active) onNavigate(active);
                }}
                onRename={(name) => {
                  // A namespace switch may precede React's unmount/blur work.
                  // The captured group can only mutate its original local Desk.
                  if (useDeskStore.getState().desk.environmentId !== desk.environmentId) return;
                  dispatch({ type: "renameGroup", groupId, name });
                }}
              />
            )}
            {!collapsed ? (
              <SidebarMenuSub
                ref={
                  (paneMatches?.length ?? roots.length) <= SIDEBAR_LIST_ANIMATION_MAX_ITEMS
                    ? attachSidebarListAnimation
                    : undefined
                }
                className="mx-1 my-0 w-full translate-x-0 gap-0.5 overflow-hidden px-1.5 py-0"
              >
                {paneMatches
                  ? paneMatches.map((entry) => renderChat(entry, 0, false))
                  : roots.map((entry) =>
                      entry.kind === "group"
                        ? renderGroup(entry.node, 0, false)
                        : renderChat(entry, 0, false),
                    )}
              </SidebarMenuSub>
            ) : null}
            {!collapsed && roots.length === 0 ? (
              <p className="px-3 py-1 text-xs text-subtle-foreground">
                {uiText("No open chats", undefined, undefined, uiLocale)}
              </p>
            ) : null}
          </section>
        );
      })}
    </section>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
