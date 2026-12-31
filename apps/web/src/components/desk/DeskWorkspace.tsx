import { useUiLocale } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { scopedThreadKey } from "@cafecode/client-runtime";
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useNavigate, useParams } from "@tanstack/react-router";
import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragMoveEvent,
} from "@dnd-kit/core";
import {
  ArrowLeft,
  GripVertical,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Pin,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import type { ContextMenuItem } from "@cafecode/contracts";
import { useShallow } from "zustand/react/shallow";
import ChatView from "../ChatView";
import { NoActiveThreadState } from "../NoActiveThreadState";
import { ChatPinIndicator } from "../ChatPinIndicator";
import { ThreadStatusLabel } from "../ThreadStatusLabel";
import { usePluginLayout } from "~/renderPlugins/useRenderSlot";
import { SidebarInset } from "../ui/sidebar";
import { DeskFocusButton } from "./DeskFocusButton";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle, DialogDescription } from "../ui/dialog";
import { Input } from "../ui/input";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ChatPaneContext, isChatSendInFlight } from "../../chatPaneContext";
import { useDeskStore } from "../../deskStore";
import {
  canSplitDeskGroup,
  deskGroupIds,
  deskGroupForTab,
  deskGroupForView,
  deskVisibleTarget,
  deskTabKey,
  resolveDeskOpenPolicy,
  type DeskAction,
  type DeskGroup,
  type DeskLayout,
  type DeskState,
} from "../../deskModel";
import { useWorkspaceEnvironmentId } from "~/environments/workspace";
import { useWorkspaceSidebarThreads } from "~/environments/workspaceData";
import {
  buildSidebarThreadGroupIndex,
  EMPTY_SIDEBAR_THREAD_GROUP_INDEX,
  type SidebarThreadGroupNode,
} from "../sidebar/threadGroups.logic";
import { useSettings } from "../../hooks/useSettings";
import { useDevicePreferencesHydrated } from "../../hooks/devicePreferencesState";
import { useIsMobile } from "../../hooks/useMediaQuery";
import {
  DraftId,
  finalizePromotedDraftThreadByRef,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { selectEnvironmentState, selectThreadByRef, useStore } from "../../store";
import { threadHasStarted } from "../ChatView.logic";
import {
  buildDraftThreadRouteParams,
  buildThreadRouteParams,
  resolveThreadRouteTarget,
  type ThreadRouteTarget,
} from "../../threadRoutes";
import { useCommandPaletteStore } from "../../commandPaletteStore";
import { useUiStateStore } from "../../uiStateStore";
import { readLocalApi } from "../../localApi";
import { useRenameChat } from "../../hooks/useRenameChat";
import { isMacPlatform } from "../../lib/utils";
import { isElectron } from "../../env";
import { useMacDesktopTitlebar } from "../../hooks/useMacDesktopTitlebar";
import { useDeskTabMetadata, readDeskTabMetadata } from "./useDeskTabMetadata";
import { useDeskChatActions, useDeskDeletionLabel } from "./useDeskChatActions";
import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import { Spinner } from "../ui/spinner";
import { useDeskOpenActions } from "./useDeskOpenActions";
import {
  deskDropEdge,
  deskInsertionIndex,
  deskResizeBounds,
  fitDeskViewport,
  projectDeskLayout,
  type DeskRect,
  type DeskSize,
} from "./deskLayout";
import { deskCollisionDetection } from "./deskDrag";
import "./desk.css";

type DragData =
  | { kind: "tab"; tabKey: string; groupId: string; index: number }
  | { kind: "group" | "pane" | "strip"; groupId: string };
// A tab-strip insertion is not a pane-center drop. Keep its boundary index
// before removing the dragged tab so preview and commit share one intention,
// including when the pointer crosses a tab midpoint without changing target.
type DropHint =
  | { kind: "insert"; groupId: string; index: number }
  | { kind: "pane"; groupId: string; edge: ReturnType<typeof deskDropEdge> }
  | null;
// Width of the edge fade on an overflowing tab strip. It is passed to desk.css
// as --desk-strip-fade and also keeps a revealed tab clear of the fade.
const TAB_STRIP_FADE_REM = 1.5;
const tabStripStyle = { "--desk-strip-fade": `${TAB_STRIP_FADE_REM}rem` } as CSSProperties;
const rectStyle = (r: DeskRect): CSSProperties => ({
  left: `${r.x * 100}%`,
  top: `${r.y * 100}%`,
  width: `${r.width * 100}%`,
  height: `${r.height * 100}%`,
});

function isTabContextMenuGesture(event: { button: number; ctrlKey: boolean }): boolean {
  // macOS presents Control-primary-click as a secondary menu gesture while
  // retaining button=0. Other hosts keep their ordinary primary-click policy.
  return (
    event.button === 2 || (event.button === 0 && event.ctrlKey && isMacPlatform(navigator.platform))
  );
}

function focusTabAfterSelection(tabKey: string) {
  // Selected chats have stable identity keys, so changing tabs replaces their
  // strip along with the view. Restore keyboard focus after that React commit,
  // comparing opaque keys as data rather than interpolating them into selectors.
  requestAnimationFrame(() => {
    const current = useDeskStore.getState().desk;
    if (current.groups[current.activeGroupId]?.activeTabKey !== tabKey) return;
    for (const tab of document.querySelectorAll<HTMLButtonElement>("[data-desk-tab-key]")) {
      if (tab.dataset.deskTabKey === tabKey) {
        tab.focus({ preventScroll: true });
        break;
      }
    }
  });
}

/** Route identity remains the source for external navigation/deep links. Desk
 * commands update that route only after applying a local layout transition.
 * A route echo must never reopen a tab the user has just closed. */
function useDeskRouteSync() {
  const navigate = useNavigate();
  const chatClickBehavior = useSettings((settings) => settings.chatClickBehavior);
  const behavior = useSettings((s) => s.subagentTabBehavior);
  const preferencesReady = useDevicePreferencesHydrated();
  const threads = useWorkspaceSidebarThreads();
  const index = useMemo(() => buildSidebarThreadGroupIndex(threads), [threads]);
  const environmentId = useWorkspaceEnvironmentId();
  const target = useParams({ strict: false, select: resolveThreadRouteTarget });
  const routeKey = target ? deskTabKey(target) : "";
  const desk = useDeskStore((s) => s.desk);
  const activeDraftId = useDeskStore((s) => s.activeDraftId);
  const focusedThread = useDeskStore((s) => s.focusedThread);
  const bindEnvironment = useDeskStore((s) => s.bindEnvironment);
  const dispatch = useDeskStore((s) => s.dispatch);
  const bootstrapped = useStore((s) => selectEnvironmentState(s, environmentId).bootstrapComplete);
  const shells = useStore((s) => selectEnvironmentState(s, environmentId).threadShellById);
  const drafts = useComposerDraftStore((s) => s.draftThreadsByThreadKey);
  const readyDrafts = useStore(
    useShallow((s) =>
      Object.entries(drafts)
        .filter(
          ([, draft]) =>
            draft.environmentId === environmentId &&
            draft.promotedTo &&
            threadHasStarted(selectThreadByRef(s, draft.promotedTo)),
        )
        .map(([id]) => id),
    ),
  );
  const openTabCount = Object.values(desk.groups).reduce(
    (count, group) => count + group.tabs.length,
    0,
  );
  const lastRoute = useRef<string | null>(null);
  const expectedRoute = useRef<string | null>(null);
  useEffect(() => {
    lastRoute.current = null;
    expectedRoute.current = null;
    bindEnvironment(environmentId);
  }, [environmentId, bindEnvironment]);

  useEffect(() => {
    const currentDesk = useDeskStore.getState().desk;
    if (!environmentId || !bootstrapped || currentDesk.environmentId !== environmentId) return;
    // Never prune against an empty reconnect snapshot: bootstrapComplete marks
    // an authoritative catalog, while disconnected cached catalogs stay valid.
    const available: ThreadRouteTarget[] = Object.values(shells)
      .filter((s) => s.archivedAt === null)
      .map((s) => ({ kind: "server", threadRef: { environmentId, threadId: s.id } }));
    for (const [id, draft] of Object.entries(drafts)) {
      if (draft.environmentId !== environmentId) continue;
      const promoted = draft.promotedTo;
      if (promoted && promoted.environmentId === environmentId && readyDrafts.includes(id)) {
        const view = useDeskStore.getState();
        if (view.draftEditors[id]) {
          if (!view.promoteDraftEditor(DraftId.make(id), promoted)) continue;
        } else dispatch({ type: "promoteDraft", draftId: DraftId.make(id), threadRef: promoted });
        // Transfer Desk ownership before removing the draft identity. This also
        // handles a send completing in a nonfocused group without duplicate tabs.
        finalizePromotedDraftThreadByRef(promoted);
      } else {
        if (draft.projectId === null) {
          // Older builds saved standalone draft tabs. Retire those view rows
          // without deleting their independently persisted input/attachments.
          const group = deskGroupForTab(
            currentDesk,
            deskTabKey({ kind: "draft", draftId: DraftId.make(id) }),
          );
          if (group) useDeskStore.getState().showDraftEditor(DraftId.make(id), group.id, false);
          if (promoted) {
            const alias = available.findIndex(
              (entry) => entry.kind === "server" && entry.threadRef.threadId === promoted.threadId,
            );
            if (alias >= 0) available.splice(alias, 1);
          }
          continue;
        }
        available.push({ kind: "draft", draftId: DraftId.make(id) });
        if (promoted?.environmentId === environmentId) {
          // The server shell can appear before the first accepted turn. Keep
          // one draft owner until initialization is ready, even if a deep link
          // or persisted Desk exposes the new server identity in another group.
          dispatch({ type: "retainDraft", draftId: DraftId.make(id), threadRef: promoted });
        }
      }
    }
    useDeskStore
      .getState()
      .reconcileDraftEditors(
        Object.entries(drafts).flatMap(([id, draft]) =>
          draft.environmentId === environmentId && draft.projectId === null
            ? [DraftId.make(id)]
            : [],
        ),
      );
    dispatch({ type: "reconcile", targets: available });
  }, [
    environmentId,
    bootstrapped,
    shells,
    drafts,
    readyDrafts,
    desk.environmentId,
    desk.targets,
    openTabCount,
    dispatch,
  ]);

  // Apply the same classification to old layouts, remote snapshots and
  // chat opens outside the sidebar. Ignore unresolved or archived families.
  // The desktop preference read may settle after the server's catalog.
  // Never retire tabs using an interim default during that interval.
  useLayoutEffect(() => {
    if (
      !preferencesReady ||
      !environmentId ||
      !bootstrapped ||
      desk.environmentId !== environmentId ||
      behavior !== "sidebar"
    )
      return;
    const keys = new Set<string>();
    for (const group of Object.values(desk.groups)) {
      for (const key of group.tabs) {
        const tab = desk.targets[key];
        if (
          tab?.kind === "server" &&
          index.nestedThreadKeys.has(scopedThreadKey(tab.threadRef)) &&
          !desk.pinnedSubagentKeys?.includes(key)
        )
          keys.add(key);
      }
    }
    if (keys.size && useDeskStore.getState().desk === desk)
      dispatch({ type: "syncSubagents", keys });
  }, [preferencesReady, bootstrapped, environmentId, desk, behavior, index, dispatch]);

  useEffect(() => {
    if (!environmentId || !bootstrapped || desk.environmentId !== environmentId) return;
    if (lastRoute.current !== routeKey) {
      if (
        !preferencesReady &&
        target?.kind === "server" &&
        index.nestedThreadKeys.has(scopedThreadKey(target.threadRef))
      )
        return;
      lastRoute.current = routeKey;
      const isRouteEcho = expectedRoute.current === routeKey;
      expectedRoute.current = null;
      if (target && !isRouteEcho) {
        // Older navigation and draft bootstrap can still use /env/thread before
        // its server shell exists. Resolve that exact locally registered draft,
        // not an arbitrary orphan, and move navigation to its explicit draft URL.
        const pending =
          target.kind === "server"
            ? Object.entries(drafts).find(
                ([id, draft]) =>
                  !readyDrafts.includes(id) &&
                  draft.environmentId === target.threadRef.environmentId &&
                  (draft.promotedTo
                    ? draft.promotedTo.environmentId === target.threadRef.environmentId &&
                      draft.promotedTo.threadId === target.threadRef.threadId
                    : draft.threadId === target.threadRef.threadId),
              )
            : null;
        const admitted =
          target.kind === "server"
            ? target.threadRef.environmentId === environmentId &&
              (shells[target.threadRef.threadId]?.archivedAt === null || Boolean(pending))
            : drafts[target.draftId]?.environmentId === environmentId;
        if (admitted) {
          const draftId = pending
            ? DraftId.make(pending[0])
            : target.kind === "draft"
              ? target.draftId
              : null;
          if (draftId && drafts[draftId]?.projectId === null) {
            useDeskStore.getState().showDraftEditor(draftId);
            return;
          }
          dispatch({
            type: "open",
            target: pending ? { kind: "draft", draftId: DraftId.make(pending[0]) } : target,
            // A current URL can restore a preview, but must never pin it on reload.
            // Existing kept tabs retain their permanent state when selected here.
            preview: !pending && target.kind === "server" && chatClickBehavior === "preview",
            ...(!pending &&
            target.kind === "server" &&
            index.nestedThreadKeys.has(scopedThreadKey(target.threadRef))
              ? { subagent: behavior }
              : {}),
          });
          return;
        }
      }
    }
    const latest = useDeskStore.getState().desk;
    // Follow the temporary view through the same serialized route writer.
    // Reading the live store also covers a cleanup earlier in this commit.
    const focused = useDeskStore.getState().focusedThread;
    const currentEditor = focused ? null : useDeskStore.getState().activeDraftId;
    const next: ThreadRouteTarget | undefined = focused
      ? { kind: "server", threadRef: focused }
      : currentEditor
        ? { kind: "draft", draftId: currentEditor }
        : deskVisibleTarget(latest, latest.groups[latest.activeGroupId]);
    const activeKey = next ? deskTabKey(next) : "";
    // Preserve the existing no-project empty route behavior. Its route guard,
    // not the layout, decides whether an unknown deep link should redirect.
    if (
      !activeKey &&
      target?.kind === "server" &&
      Object.keys(shells).length === 0 &&
      Object.keys(drafts).length === 0
    )
      return;
    // Serialize route writes. A rapid B→C selection must not treat the delayed
    // B route commit as external navigation and steal focus back from C.
    if (activeKey === routeKey || expectedRoute.current !== null) return;
    expectedRoute.current = activeKey;
    const navigation =
      next?.kind === "server"
        ? navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(next.threadRef),
          })
        : next?.kind === "draft"
          ? navigate({ to: "/draft/$draftId", params: buildDraftThreadRouteParams(next.draftId) })
          : navigate({ to: "/" });
    void navigation.catch(() => {
      expectedRoute.current = null;
    });
  }, [
    desk,
    activeDraftId,
    focusedThread,
    environmentId,
    bootstrapped,
    routeKey,
    target,
    shells,
    drafts,
    readyDrafts,
    chatClickBehavior,
    preferencesReady,
    behavior,
    index,
    dispatch,
    navigate,
  ]);
  return index;
}

const DeskThreadGroups = createContext(EMPTY_SIDEBAR_THREAD_GROUP_INDEX);

/** Keep navigation in the existing themed chrome. The parent may itself be
 * a subagent, so walking back one level must also respect the user's mode. */
function SubagentBreadcrumb({
  node,
  target,
  groupId,
  canPin,
}: {
  node: SidebarThreadGroupNode;
  target: Extract<ThreadRouteTarget, { kind: "server" }>;
  groupId: string;
  canPin: boolean;
}) {
  const locale = useUiLocale();
  const index = useContext(DeskThreadGroups);
  const dispatch = useDeskStore((s) => s.dispatch);
  const behavior = useSettings((s) => s.subagentTabBehavior);
  const parent = {
    kind: "server" as const,
    threadRef: { environmentId: node.environmentId, threadId: node.ownerThreadId },
  };
  const owner = useDeskTabMetadata(parent);
  const child = useDeskTabMetadata(target);
  const pin = uiText("Pin to tab bar", undefined, undefined, locale);
  return (
    <div
      className="no-drag flex min-w-0 shrink-0 items-center gap-1.5 border-b border-border bg-muted/30 px-2 py-1 text-xs text-muted-foreground"
      data-cafe-window-no-drag="true"
    >
      <Button
        variant="ghost"
        size="xs"
        className="min-w-0 max-w-[40%]"
        title={owner.title}
        onClick={() =>
          dispatch({
            type: "open",
            target: parent,
            groupId,
            preview: true,
            ...(index.nestedThreadKeys.has(node.ownerKey) ? { subagent: behavior } : {}),
          })
        }
      >
        <ArrowLeft aria-hidden="true" />
        <span className="truncate">{owner.title}</span>
      </Button>
      <span aria-hidden="true">/</span>
      <span className="truncate" title={node.title}>
        {node.title}
      </span>
      <span aria-hidden="true">/</span>
      <span className="truncate font-medium text-foreground" title={child.title}>
        {child.title}
      </span>
      {canPin && (
        <Button
          variant="ghost"
          size="xs"
          aria-label={pin}
          title={pin}
          className="ml-auto shrink-0"
          onClick={() => dispatch({ type: "open", target, groupId, subagent: "pin" })}
        >
          <Pin aria-hidden="true" />
          <span className="hidden sm:inline">{pin}</span>
        </Button>
      )}
    </div>
  );
}

function GroupGrip({ group }: { group: DeskGroup }) {
  const uiLocale = useUiLocale();

  const drag = useDraggable({
    id: `group:${group.id}`,
    data: { kind: "group", groupId: group.id } satisfies DragData,
  });
  return (
    <button
      className="desk-icon desk-group-grip"
      ref={drag.setNodeRef}
      {...drag.listeners}
      {...drag.attributes}
      aria-label={uiText("Move {value0} group", { value0: group.name }, undefined, uiLocale)}
      title={uiText("Move {value0} group", { value0: group.name }, undefined, uiLocale)}
    >
      <GripVertical size={12} />
    </button>
  );
}

function ChatTab({
  target,
  tabKey,
  group,
  index,
  onMenu,
  onRename,
}: {
  target: ThreadRouteTarget;
  tabKey: string;
  group: DeskGroup;
  index: number;
  onMenu: (key: string, position: { x: number; y: number }) => void;
  onRename: (target: ThreadRouteTarget) => void;
}) {
  const uiLocale = useUiLocale();

  const meta = useDeskTabMetadata(target);
  const indexByThread = useContext(DeskThreadGroups);
  const isSubagent =
    target.kind === "server" &&
    indexByThread.nestedThreadKeys.has(scopedThreadKey(target.threadRef));
  const tabPinned = useDeskStore((s) => s.desk.pinnedSubagentKeys?.includes(tabKey));
  const deletionLabel = useDeskDeletionLabel(meta.threadRef);
  const showDeleting = useDelayedFlag(Boolean(deletionLabel));
  const dispatch = useDeskStore((s) => s.dispatch);
  const selected = group.activeTabKey === tabKey;
  const drag = useDraggable({
    id: `tab:${tabKey}`,
    data: { kind: "tab", tabKey, groupId: group.id, index } satisfies DragData,
  });
  const drop = useDroppable({
    id: `target:${tabKey}`,
    data: { kind: "tab", tabKey, groupId: group.id, index } satisfies DragData,
  });
  return (
    <div
      ref={drop.setNodeRef}
      className="desk-tab-cell"
      data-selected={selected}
      data-dragging={drag.isDragging}
      onPointerDownCapture={(event) => {
        // A native secondary click can focus its button before contextmenu.
        // Keep the existing composer/tab focus so Pane's ordinary keyboard
        // focus activation cannot select this menu's otherwise inactive group.
        // Cancelling pointerdown does not cancel the subsequent contextmenu.
        if (isTabContextMenuGesture(event)) event.preventDefault();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(tabKey, { x: event.clientX, y: event.clientY });
      }}
    >
      <button
        ref={drag.setNodeRef}
        {...drag.listeners}
        {...drag.attributes}
        className="desk-tab"
        role="tab"
        aria-description={deletionLabel}
        aria-busy={deletionLabel ? true : undefined}
        aria-selected={selected}
        tabIndex={selected || (group.activeTabKey === null && index === 0) ? 0 : -1}
        data-desk-tab-key={tabKey}
        data-preview={group.previewTabKey === tabKey}
        title={`${meta.title}${meta.projectName ? ` · ${meta.projectName}` : ""}${deletionLabel ? ` · ${deletionLabel}` : ""}`}
        onClick={() => {
          dispatch({ type: "select", tabKey });
          focusTabAfterSelection(tabKey);
        }}
        onDoubleClick={() =>
          dispatch(
            isSubagent ? { type: "open", target, subagent: "pin" } : { type: "keepOpen", tabKey },
          )
        }
        onKeyDown={(event) => {
          // Once a keyboard drag is active, its sensor owns arrow/Space/Escape.
          if (drag.isDragging) return;
          if (event.key === "F2") {
            event.preventDefault();
            onRename(target);
            return;
          }
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            const r = event.currentTarget.getBoundingClientRect();
            onMenu(tabKey, { x: r.left, y: r.bottom });
            return;
          }
          const direction = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
          if (direction || event.key === "Home" || event.key === "End") {
            event.preventDefault();
            const nextIndex =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? group.tabs.length - 1
                  : (index + direction + group.tabs.length) % group.tabs.length;
            const key = group.tabs[nextIndex];
            if (key) {
              dispatch({ type: "select", tabKey: key });
              focusTabAfterSelection(key);
            }
          } else drag.listeners?.onKeyDown?.(event);
        }}
      >
        {/* Same status vocabulary as the sidebar rows and project rows. */}
        {deletionLabel && showDeleting ? (
          <Spinner aria-hidden="true" className="size-3.5" />
        ) : (
          <ThreadStatusLabel status={meta.status} />
        )}
        {tabPinned ? (
          <Pin aria-hidden="true" className="size-3 shrink-0 text-primary" />
        ) : meta.threadRef ? (
          <ChatPinIndicator threadRef={meta.threadRef} />
        ) : null}
        <span className="desk-tab-title">{meta.title}</span>
      </button>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              className="desk-tab-action"
              aria-label={uiText("Close tab {value0}", { value0: meta.title }, undefined, uiLocale)}
              onClick={() => dispatch({ type: "close", tabKey })}
            >
              <X size={12} />
            </button>
          }
        />
        <TooltipPopup side="bottom">
          {uiText("Close tab (chat keeps running)", undefined, undefined, uiLocale)}
        </TooltipPopup>
      </Tooltip>
    </div>
  );
}

function TabStrip({
  group,
  hint,
  pendingEditor,
  onMenu,
  onRename,
}: {
  group: DeskGroup;
  hint: DropHint;
  pendingEditor: boolean;
  onMenu: (key: string | null, position: { x: number; y: number }) => void;
  onRename: (target: ThreadRouteTarget) => void;
}) {
  const uiLocale = useUiLocale();

  const desk = useDeskStore((s) => s.desk);
  const strip = useRef<HTMLDivElement>(null);
  const insertionIndex = hint?.kind === "insert" && hint.groupId === group.id ? hint.index : null;
  const drop = useDroppable({
    id: `strip:${group.id}`,
    data: { kind: "strip", groupId: group.id } satisfies DragData,
  });
  useLayoutEffect(() => {
    const element = strip.current;
    if (!element) return;
    // Mark each edge that has tabs scrolled beyond it; desk.css fades only
    // those edges. Observing the cells as well as the strip catches title and
    // interface-size changes that alter scrollWidth without resizing the strip;
    // the mutation observer follows tabs as they open and close.
    const update = () => {
      const max = element.scrollWidth - element.clientWidth;
      // One pixel of slack absorbs fractional widths at non-100% scales.
      element.dataset.overflowStart = String(element.scrollLeft > 1);
      element.dataset.overflowEnd = String(element.scrollLeft < max - 1);
    };
    update();
    const sizes = new ResizeObserver(update);
    sizes.observe(element);
    for (const cell of element.children) sizes.observe(cell);
    const cells = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.removedNodes) if (node instanceof Element) sizes.unobserve(node);
        for (const node of record.addedNodes) if (node instanceof Element) sizes.observe(node);
      }
      update();
    });
    cells.observe(element, { childList: true });
    element.addEventListener("scroll", update, { passive: true });
    return () => {
      cells.disconnect();
      sizes.disconnect();
      element.removeEventListener("scroll", update);
    };
  }, []);
  useEffect(() => {
    const bar = strip.current;
    const reveal = () => {
      // Reveal the whole selected cell, including its always-visible sibling
      // close button. Measuring only the title button can leave X clipped just
      // beyond the right edge of an overflowing tab strip.
      const tab = bar
        ?.querySelector<HTMLElement>('[aria-selected="true"]')
        ?.closest<HTMLElement>(".desk-tab-cell");
      if (!bar || !tab) return;
      const a = tab.getBoundingClientRect(),
        b = bar.getBoundingClientRect();
      // Also keep the cell clear of an edge fade. At either scroll end there is
      // no fade there and scrollLeft clamps, so the margin costs nothing. When
      // the cell cannot fit between both fades, keep its title start visible.
      const fade =
        TAB_STRIP_FADE_REM * parseFloat(getComputedStyle(document.documentElement).fontSize);
      if (a.left < b.left + fade) bar.scrollLeft -= b.left + fade - a.left;
      else if (a.right > b.right - fade)
        bar.scrollLeft += Math.min(a.right - (b.right - fade), a.left - (b.left + fade));
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    if (bar) observer.observe(bar);
    return () => observer.disconnect();
  }, [group.activeTabKey, group.tabs]);
  return (
    <div
      ref={(element) => {
        strip.current = element;
        drop.setNodeRef(element);
      }}
      className="desk-tab-strip"
      style={tabStripStyle}
      role="tablist"
      aria-label={uiText("{value0} tabs", { value0: group.name }, undefined, uiLocale)}
    >
      {group.tabs.map((key, index) => {
        const target = desk.targets[key];
        return target ? (
          <Fragment key={key}>
            {insertionIndex === index && (
              <span className="desk-tab-insertion" data-desk-insertion-index={index} aria-hidden />
            )}
            <ChatTab
              target={target}
              tabKey={key}
              group={pendingEditor ? { ...group, activeTabKey: null } : group}
              index={index}
              onMenu={onMenu}
              onRename={onRename}
            />
          </Fragment>
        ) : null;
      })}
      {insertionIndex === group.tabs.length && (
        <span
          className="desk-tab-insertion"
          data-desk-insertion-index={group.tabs.length}
          aria-hidden
        />
      )}
    </div>
  );
}

function GroupTabs({
  group,
  hint,
  restoreGroups,
  canRestoreGroups,
  focusControl,
  showFocusToggle,
  onToggleFocus,
  onMenu,
  onRename,
  onRenameGroup,
  pendingEditor = false,
  showTabs,
  preview,
  controls,
  rect,
}: {
  group: DeskGroup;
  hint: DropHint;
  restoreGroups: boolean;
  canRestoreGroups: boolean;
  /** Focus/restore has a visible effect only with several groups or an active focus. */
  focusControl: ReactNode;
  showFocusToggle: boolean;
  onToggleFocus: () => void;
  onMenu: (key: string | null, position: { x: number; y: number }) => void;
  onRename: (target: ThreadRouteTarget) => void;
  onRenameGroup: () => void;
  pendingEditor?: boolean;
  /** Settings → Chats → Chat tabs. Off keeps this bar but shows the chat header. */
  showTabs: boolean;
  /** The displayed chat is a visible temporary preview (italic, like its tab); omitted when Desk and tabs are both off. */
  preview: boolean;
  controls: ReactNode;
  rect: DeskRect;
}) {
  const uiLocale = useUiLocale();

  const titlebar = useRef<HTMLDivElement>(null);
  const { sidebar } = usePluginLayout();
  const isMacDesktopTitlebar = useMacDesktopTitlebar({ includeNarrowDesktop: true });
  useLayoutEffect(() => {
    const bar = titlebar.current;
    if (!bar || !isElectron || rect.y !== 0) return;
    const measure = () => {
      const bounds = bar.getBoundingClientRect();
      bar.style.setProperty("--desk-window-left-gap", `${bounds.left}px`);
      bar.style.setProperty("--desk-window-right-gap", `${window.innerWidth - bounds.right}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [rect.x, rect.y, rect.width, sidebar]);
  return (
    <div
      ref={titlebar}
      className={`desk-group-bar${isElectron && rect.y === 0 ? " drag-region" : ""}`}
      data-desktop-titlebar={isElectron && rect.y === 0}
      data-mac-titlebar={isMacDesktopTitlebar && rect.y === 0}
      data-window-left={rect.x === 0}
      data-window-top={rect.y === 0}
      data-window-right={rect.x + rect.width >= 0.999}
      data-tabs={showTabs ? "shown" : "hidden"}
    >
      {showTabs ? (
        <>
          <div className="desk-header-controls">{controls}</div>
          <div className="desk-group-identity">
            <GroupGrip group={group} />
            <Tooltip>
              <TooltipTrigger
                render={
                  <button className="desk-group-name" onClick={onRenameGroup}>
                    {group.name}
                  </button>
                }
              />
              <TooltipPopup side="bottom">
                {uiText("Rename group", undefined, undefined, uiLocale)}
              </TooltipPopup>
            </Tooltip>
          </div>
          <TabStrip
            group={group}
            hint={hint}
            pendingEditor={pendingEditor}
            onMenu={onMenu}
            onRename={onRename}
          />
        </>
      ) : (
        // Hidden tabs keep this bar's native window geometry, drag area and
        // focus control. ChatView supplies its full header, so the visible
        // title (and project/Open-in controls) replaces the tab strip.
        <div className="desk-title-header" data-preview={preview}>
          {controls}
        </div>
      )}
      {focusControl}
      {showFocusToggle && (
        <button
          className="desk-icon"
          aria-label={
            restoreGroups
              ? uiText("Restore all groups", undefined, undefined, uiLocale)
              : uiText("Maximize {value0}", { value0: group.name }, undefined, uiLocale)
          }
          title={
            restoreGroups
              ? canRestoreGroups
                ? uiText("Restore all groups", undefined, undefined, uiLocale)
                : uiText("Enlarge the window to restore all groups", undefined, undefined, uiLocale)
              : uiText("Maximize group", undefined, undefined, uiLocale)
          }
          disabled={restoreGroups && !canRestoreGroups}
          onClick={onToggleFocus}
        >
          {restoreGroups ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        </button>
      )}
      {showTabs && (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                className="desk-icon"
                aria-label={uiText(
                  "{value0} tab actions",
                  { value0: group.name },
                  undefined,
                  uiLocale,
                )}
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  onMenu(null, { x: r.left, y: r.bottom });
                }}
              >
                <MoreHorizontal size={15} />
              </button>
            }
          />
          <TooltipPopup side="bottom">
            {uiText("Tab actions", undefined, undefined, uiLocale)}
          </TooltipPopup>
        </Tooltip>
      )}
    </div>
  );
}

function Pane({
  group,
  rect,
  active,
  children,
  hint,
}: {
  group: DeskGroup;
  rect: DeskRect;
  active: boolean;
  children: ReactNode;
  hint: DropHint;
}) {
  const uiLocale = useUiLocale();

  const dispatch = useDeskStore((s) => s.dispatch);
  const drop = useDroppable({
    id: `pane:${group.id}`,
    data: { kind: "pane", groupId: group.id } satisfies DragData,
  });
  return (
    <section
      ref={drop.setNodeRef}
      className="desk-pane"
      style={rectStyle(rect)}
      aria-label={uiText("{value0} chat group", { value0: group.name }, undefined, uiLocale)}
      data-active={active}
      onPointerDownCapture={(event) => {
        // Only a primary gesture selects the pane. Opening a tab's secondary
        // menu must retain the active chat, route and composer ownership.
        if (
          !useDeskStore.getState().focusedThread &&
          !(event.target instanceof Element && event.target.closest("[data-desk-focus]")) &&
          event.button === 0 &&
          !isTabContextMenuGesture(event)
        )
          dispatch({ type: "activateGroup", groupId: group.id });
      }}
      onFocusCapture={(event) => {
        if (!useDeskStore.getState().focusedThread && !event.target.closest("[data-desk-focus]"))
          dispatch({ type: "activateGroup", groupId: group.id });
      }}
    >
      {children}
      {hint?.kind === "pane" && hint.groupId === group.id && (
        <div className="desk-drop-hint" data-edge={hint.edge ?? "center"} aria-hidden />
      )}
    </section>
  );
}

function ResizeDivider({
  node,
  rect,
  area,
}: {
  node: Extract<DeskLayout, { kind: "split" }>;
  rect: DeskRect;
  area: DeskSize;
}) {
  const uiLocale = useUiLocale();

  const dispatch = useDeskStore((s) => s.dispatch);
  const x = node.axis === "x";
  const limits = deskResizeBounds(node, {
    width: rect.width * area.width,
    height: rect.height * area.height,
  });
  const style: CSSProperties = x
    ? {
        left: `${(rect.x + rect.width * node.ratio) * 100}%`,
        top: `${rect.y * 100}%`,
        height: `${rect.height * 100}%`,
      }
    : {
        top: `${(rect.y + rect.height * node.ratio) * 100}%`,
        left: `${rect.x * 100}%`,
        width: `${rect.width * 100}%`,
      };
  return (
    <div
      role="separator"
      tabIndex={0}
      className="desk-divider"
      data-axis={node.axis}
      aria-label={uiText("Resize chat groups", undefined, undefined, uiLocale)}
      aria-orientation={x ? "vertical" : "horizontal"}
      aria-valuenow={Math.round(node.ratio * 100)}
      aria-valuemin={Math.round((limits?.min ?? node.ratio) * 100)}
      aria-valuemax={Math.round((limits?.max ?? node.ratio) * 100)}
      style={style}
      onPointerDown={(e) => {
        if (e.button !== 0 || !limits) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const bounds = e.currentTarget.parentElement?.getBoundingClientRect();
        if (!bounds) return;
        // Derive the bound from the current host, not a stale pointer-down
        // width. Descendant panes also need their minimum sizes: clamping only
        // this split's immediate percentage can strand a nested divider.
        const currentLimits = deskResizeBounds(node, {
          width: rect.width * bounds.width,
          height: rect.height * bounds.height,
        });
        if (!currentLimits) return;
        const ratio = x
          ? ((e.clientX - bounds.left) / bounds.width - rect.x) / rect.width
          : ((e.clientY - bounds.top) / bounds.height - rect.y) / rect.height;
        dispatch({
          type: "resize",
          splitId: node.id,
          ratio: Math.max(currentLimits.min, Math.min(currentLimits.max, ratio)),
        });
      }}
      onPointerUp={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId))
          e.currentTarget.releasePointerCapture(e.pointerId);
        useDeskStore.getState().flushPersistence();
      }}
      onPointerCancel={() => useDeskStore.getState().flushPersistence()}
      onKeyDown={(e) => {
        const delta = x
          ? e.key === "ArrowLeft"
            ? -0.05
            : e.key === "ArrowRight"
              ? 0.05
              : 0
          : e.key === "ArrowUp"
            ? -0.05
            : e.key === "ArrowDown"
              ? 0.05
              : 0;
        if (delta && limits) {
          e.preventDefault();
          dispatch({
            type: "resize",
            splitId: node.id,
            ratio: Math.max(limits.min, Math.min(limits.max, node.ratio + delta)),
          });
        }
      }}
    />
  );
}

export default function DeskWorkspace() {
  const uiLocale = useUiLocale();

  const threadGroups = useDeskRouteSync();
  const isMobile = useIsMobile();
  // Narrow web clients use the chat's own header with no Desk bar at all. The
  // Chat tabs setting is separate: it keeps the Desk bar (and its splits and
  // window geometry) but swaps the tab strip for the chat's visible title.
  const compactNavigation = !isElectron && isMobile;
  const deskEnabled = useSettings((s) => s.deskEnabled);
  const showDeskTabs = useSettings((s) => s.showDeskTabs);
  const deskOpenPolicy = resolveDeskOpenPolicy({ deskEnabled, showDeskTabs });
  const desk = useDeskStore((s) => s.desk);
  const draftEditors = useDeskStore((s) => s.draftEditors);
  const activeDraftId = useDeskStore((s) => s.activeDraftId);
  const focusedThread = useDeskStore((s) => s.focusedThread);
  const dispatch = useDeskStore((s) => s.dispatch);
  const defaultDocked = useUiStateStore((s) => s.sessionRailDocked);
  const { openRenameChat, renameChatDialog } = useRenameChat();
  const [renameGroup, setRenameGroup] = useState<{
    groupId: string;
    desk: DeskState;
  } | null>(null);
  const menuOwner = useRef<symbol | null>(null);
  const [groupName, setGroupName] = useState("");
  const [overflow, setOverflow] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [hint, setHint] = useState<DropHint>(null);
  const dragPointer = useRef<{ x: number; y: number } | null>(null);
  const [area, setArea] = useState({ width: 0, height: 0 });
  const root = useRef<HTMLDivElement>(null);
  const lastTarget = useRef<ThreadRouteTarget | null>(null);
  const drafts = useComposerDraftStore((s) => s.draftThreadsByThreadKey);
  const primaryEnvironmentId = useWorkspaceEnvironmentId();
  const shells = useStore((s) => selectEnvironmentState(s, primaryEnvironmentId).threadShellById);
  const bootstrapped = useStore(
    (s) => selectEnvironmentState(s, primaryEnvironmentId).bootstrapComplete,
  );
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor),
  );
  useLayoutEffect(
    () => () => {
      // A native menu may answer after its workspace has unmounted. Revoking
      // during the unmount commit prevents that answer from affecting a new
      // mount even before passive effects have been flushed.
      menuOwner.current = null;
      useDeskStore.getState().focusThread(null);
    },
    [],
  );
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const observer = new ResizeObserver(() =>
      setArea((previous) =>
        previous.width === el.clientWidth && previous.height === el.clientHeight
          ? previous
          : { width: el.clientWidth, height: el.clientHeight },
      ),
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const container = root.current;
    const focused = document.activeElement;
    if (!container || !(focused instanceof HTMLElement) || !container.contains(focused)) return;
    const pane = focused.closest<HTMLElement>(".desk-pane");
    if (pane && pane.dataset.active === "false") {
      focused.blur();
    }
  }, [desk.activeGroupId]);
  // Fit the saved preferences to the current viewport without rewriting them.
  // Old extreme ratios and temporarily smaller windows must not turn a usable
  // split into automatic focus mode and remove its only resize handle.
  const fittedLayout = useMemo(() => fitDeskViewport(desk.layout, area), [desk.layout, area]);
  const geometry = useMemo(
    () => projectDeskLayout(fittedLayout ?? desk.layout),
    [fittedLayout, desk.layout],
  );
  const groupIds = deskGroupIds(desk.layout);
  // Never squeeze unchanged composers into unusable quarter-width slivers.
  // Collapse only when the layout cannot fit at ANY admissible ratios, not
  // because one user-selected ratio made an otherwise viable pane too small.
  // A vertical stack can fit even when there isn't room for two columns.
  // Narrow web navigation remains independent of native Desk geometry.
  const narrow = area.width > 0 && fittedLayout === null;
  // Project a single chat without rewriting the layout, preview, draft or
  // maximized group underneath it. Navigation and removal retire this view.
  const canFocus = deskEnabled && desk.sidebarMode === "desk";
  const focusKey = focusedThread ? deskTabKey({ kind: "server", threadRef: focusedThread }) : null;
  const focusGroup = focusKey ? deskGroupForView(desk, focusKey) : undefined;
  const inFocus = !!focusGroup;
  useLayoutEffect(() => {
    menuOwner.current = null;
    if (!canFocus) useDeskStore.getState().focusThread(null);
  }, [focusedThread, canFocus]);
  const isolated =
    focusGroup?.id ??
    (compactNavigation
      ? desk.activeGroupId
      : (desk.focusedGroupId ?? (narrow ? desk.activeGroupId : null)));
  const restoreGroups = desk.focusedGroupId !== null || (narrow && groupIds.length > 1);
  const canRestoreGroups = groupIds.length < 2 || !narrow;
  // With one group and nothing focused, Focus/Restore would change nothing on
  // screen, so the bar hides that button. A focus left over from a merge stays
  // reachable so the user can always restore it; the menu item is unchanged.
  const showFocusToggle = groupIds.length > 1 || desk.focusedGroupId !== null;
  const toggleGroupFocus = (groupId: string) => {
    if (restoreGroups && groupIds.length > 1) {
      // A native menu can stay open across window or sidebar resizes that
      // leave the immutable Desk snapshot unchanged. Check both the offered
      // action and the live viewport before releasing explicit focus.
      const el = root.current;
      if (
        !canRestoreGroups ||
        !el ||
        !fitDeskViewport(desk.layout, { width: el.clientWidth, height: el.clientHeight })
      )
        return;
    }
    dispatch({ type: "focus", groupId: restoreGroups ? null : groupId });
  };
  const panes = isolated
    ? [{ groupId: isolated, rect: { x: 0, y: 0, width: 1, height: 1 } }]
    : geometry.panes;
  const activeEditor =
    !inFocus && activeDraftId && drafts[activeDraftId]?.environmentId === primaryEnvironmentId
      ? draftEditors[activeDraftId]
      : null;
  const editorGroupId =
    activeEditor && desk.groups[activeEditor.groupId] ? activeEditor.groupId : desk.activeGroupId;
  const editorTarget: ThreadRouteTarget | null = activeEditor
    ? { kind: "draft", draftId: activeEditor.draftId }
    : null;
  const focusTarget: ThreadRouteTarget | null =
    inFocus && focusedThread ? { kind: "server", threadRef: focusedThread } : null;
  const selectedTarget =
    editorTarget ?? focusTarget ?? deskVisibleTarget(desk, desk.groups[desk.activeGroupId]);
  const hasTabs = Object.values(desk.groups).some((g) => g.tabs.length > 0);
  const hasVisibleChat =
    hasTabs || editorTarget !== null || Object.values(desk.groups).some((g) => g.sidebarView);
  const admitted = (target: ThreadRouteTarget) =>
    target.kind === "server"
      ? target.threadRef.environmentId === primaryEnvironmentId &&
        shells[target.threadRef.threadId]?.archivedAt === null
      : drafts[target.draftId]?.environmentId === primaryEnvironmentId;
  const queueHostTarget = (target: ThreadRouteTarget | null): ThreadRouteTarget | null => {
    if (!target || !admitted(target)) return null;
    if (target.kind === "draft") return target;
    // A newly created server shell is not necessarily a renderable chat yet:
    // renderChat deliberately suppresses it while its exact draft owner still
    // exists. Normalize hidden hosts through the same ownership boundary, so
    // an empty Desk never silently loses every queue dispatcher after reload.
    const draft = Object.entries(drafts).find(
      ([, value]) =>
        value.environmentId === primaryEnvironmentId &&
        value.promotedTo?.environmentId === target.threadRef.environmentId &&
        value.promotedTo.threadId === target.threadRef.threadId,
    );
    return draft ? { kind: "draft", draftId: DraftId.make(draft[0]) } : target;
  };
  // A hidden queue owner must never survive deletion or cross the primary
  // environment boundary. On reload an empty Desk still hosts existing queues.
  lastTarget.current = queueHostTarget(lastTarget.current);
  const selectedHost = queueHostTarget(selectedTarget ?? null);
  if (selectedHost) lastTarget.current = selectedHost;
  const fallbackShell = !hasTabs
    ? Object.values(shells).find((shell) => shell.archivedAt === null)
    : null;
  const emptyQueueHost = queueHostTarget(
    lastTarget.current ??
      (primaryEnvironmentId && fallbackShell
        ? {
            kind: "server" as const,
            threadRef: { environmentId: primaryEnvironmentId, threadId: fallbackShell.id },
          }
        : null),
  );
  const rename = (target: ThreadRouteTarget) => {
    const meta = readDeskTabMetadata(target);
    if (meta.threadRef) openRenameChat(meta.threadRef, meta.title);
  };
  const chatActions = useDeskChatActions();
  const getOpenActions = useDeskOpenActions();

  const showMenu = async (
    groupId: string,
    tabKey: string | null,
    position: { x: number; y: number },
  ) => {
    const current = useDeskStore.getState().desk;
    const group = current.groups[groupId];
    if (!group || current.environmentId !== primaryEnvironmentId) return;
    const editorMenu = tabKey === null && groupId === editorGroupId && editorTarget !== null;
    const sidebarTarget = !editorMenu && !tabKey ? group.sidebarView : undefined;
    const key = editorMenu || sidebarTarget ? null : (tabKey ?? group.activeTabKey);
    if (key && !group.tabs.includes(key)) return;
    const target = editorMenu ? editorTarget : key ? current.targets[key] : sidebarTarget;
    const openActions = target ? getOpenActions(target) : null;
    const owner = Symbol();
    menuOwner.current = owner;
    const items: ContextMenuItem[] = [];
    items.push(...(openActions?.items ?? []));
    const actions = new Map<string, DeskAction>();
    const item = (id: string, label: string, action: DeskAction, disabled = false) => {
      items.push({ id, label, disabled });
      actions.set(id, action);
    };
    const agent =
      target?.kind === "server" &&
      threadGroups.nestedThreadKeys.has(scopedThreadKey(target.threadRef));
    if (key && current.pinnedSubagentKeys?.includes(key)) {
      item("unpin-tab", uiText("Unpin from tab bar", undefined, undefined, uiLocale), {
        type: "unpinSubagent",
        key,
      });
    } else if (agent && target && deskOpenPolicy === "tabs") {
      item("pin-tab", uiText("Pin to tab bar", undefined, undefined, uiLocale), {
        type: "open",
        target,
        groupId,
        subagent: "pin",
      });
    }
    if ((key || sidebarTarget) && target) {
      if (key && !agent && group.previewTabKey === key)
        item("keep-open", uiText("Keep open", undefined, undefined, uiLocale), {
          type: "keepOpen",
          tabKey: key,
        });
      items.push({
        id: "rename-chat",
        label: uiText("Rename chat…", undefined, undefined, uiLocale),
        disabled: !readDeskTabMetadata(target).threadRef,
      });
      if (canFocus && target.kind === "server" && readDeskTabMetadata(target).exists) {
        items.push({
          id: "focus-chat",
          label: uiText("Focus this chat", undefined, undefined, uiLocale),
        });
      }
      chatActions.addItems(target, items);
    }
    if (key && target) {
      item("close", uiText("Close tab", undefined, undefined, uiLocale), {
        type: "close",
        tabKey: key,
      });
      item(
        "others",
        uiText("Close other tabs", undefined, undefined, uiLocale),
        { type: "closeOthers", tabKey: key },
        group.tabs.length < 2,
      );
      item(
        "right",
        uiText("Close tabs to the right", undefined, undefined, uiLocale),
        { type: "closeRight", tabKey: key },
        group.tabs.at(-1) === key,
      );
      const canSplit = canSplitDeskGroup(current, group);
      for (const edge of ["right", "bottom"] as const)
        item(
          `split-${edge}`,
          edge === "right"
            ? uiText("Split right", undefined, undefined, uiLocale)
            : uiText("Split below", undefined, undefined, uiLocale),
          { type: "split", tabKey: key, targetGroupId: groupId, edge },
          !canSplit,
        );
      item(
        "move-right-new-group",
        uiText("New group from tabs to the right", undefined, undefined, uiLocale),
        { type: "moveRightToNewGroup", tabKey: key },
        !canSplit || group.tabs.at(-1) === key,
      );
      for (const otherId of groupIds)
        if (otherId !== groupId)
          item(
            `move-${otherId}`,
            uiText(
              "Move tab to {group}",
              { group: current.groups[otherId]!.name },
              undefined,
              uiLocale,
            ),
            {
              type: "move",
              tabKey: key,
              groupId: otherId,
              index: current.groups[otherId]!.tabs.length,
            },
          );
    }
    item(
      "close-group",
      uiText("Close all tabs in group", undefined, undefined, uiLocale),
      { type: "closeGroup", groupId },
      !group.tabs.length && !group.sidebarView,
    );
    item(
      "close-all",
      uiText("Close all tabs", undefined, undefined, uiLocale),
      { type: "closeAll" },
      !hasTabs && !Object.values(current.groups).some((pane) => pane.sidebarView),
    );
    item(
      "reopen",
      uiText("Reopen closed tab", undefined, undefined, uiLocale),
      { type: "reopen" },
      !current.closed.length,
    );
    items.push({
      id: "all-tabs",
      label: uiText("Search open tabs…", undefined, undefined, uiLocale),
    });
    items.push({
      id: "rename-group",
      label: uiText("Rename group…", undefined, undefined, uiLocale),
    });
    for (const otherId of groupIds)
      if (otherId !== groupId) {
        item(
          `merge-${otherId}`,
          uiText(
            "Merge into {group}",
            { group: current.groups[otherId]!.name },
            undefined,
            uiLocale,
          ),
          {
            type: "merge",
            sourceGroupId: groupId,
            targetGroupId: otherId,
          },
        );
        item(
          `swap-${otherId}`,
          uiText(
            "Swap with {group}",
            { group: current.groups[otherId]!.name },
            undefined,
            uiLocale,
          ),
          {
            type: "swapGroups",
            firstGroupId: groupId,
            secondGroupId: otherId,
          },
        );
      }
    item(
      "focus",
      restoreGroups
        ? uiText("Restore all groups", undefined, undefined, uiLocale)
        : uiText("Maximize group", undefined, undefined, uiLocale),
      { type: "focus", groupId: restoreGroups ? null : groupId },
      restoreGroups && !canRestoreGroups,
    );
    const railDocked = group.sessionRailDocked ?? defaultDocked;
    item(
      "session-rail",
      railDocked
        ? uiText("Unpin session information", undefined, undefined, uiLocale)
        : uiText("Pin session information", undefined, undefined, uiLocale),
      {
        type: "sessionRail",
        groupId,
        docked: !railDocked,
      },
    );
    const clicked = await readLocalApi()?.contextMenu.show(items, position);
    if (!clicked || menuOwner.current !== owner) return;
    if (clicked === "focus-chat") {
      const live = useDeskStore.getState();
      if (
        canFocus &&
        live.desk === current &&
        !live.focusedThread &&
        target?.kind === "server" &&
        readDeskTabMetadata(target).exists
      )
        live.focusThread(target.threadRef);
      return;
    }
    // Chat mutations retain their captured environment/chat authority and
    // perform their existing metadata/confirmation checks independently of
    // navigation. Never resolve them from whichever tab is now active.
    if (target && (await chatActions.run(clicked, target))) return;
    // Local actions contain reusable group IDs and relative tab/layout intent.
    // Bind that consent to the exact immutable Desk snapshot, not its IDs or
    // environment string: a reset/reload can replace both under the same names.
    // Recheck after the awaited chat-action discriminator as well as the menu.
    if (menuOwner.current !== owner || useDeskStore.getState().desk !== current) return;
    if (openActions?.run(clicked)) return;
    if (clicked === "all-tabs") {
      setFilter("");
      setOverflow(groupId);
    } else if (clicked === "rename-chat" && target) rename(target);
    else if (clicked === "rename-group") {
      setGroupName(group.name);
      setRenameGroup({ groupId, desk: current });
    } else if (clicked === "focus") {
      if (desk === current) toggleGroupFocus(groupId);
    } else if (clicked && actions.has(clicked)) dispatch(actions.get(clicked)!);
  };

  const getDragPoint = (event: DragMoveEvent) => {
    // dnd-kit PointerSensor reports viewport coordinates to collisionDetection.
    // Its move/end delta also includes scroll adjustment; adding that delta to
    // pointerdown drifts away from the cursor after the tab strip autoscrolls.
    // Use the exact collision point for pointer gestures and the translated
    // draggable center only for keyboard gestures, which have no pointer.
    if ("clientX" in event.activatorEvent) return dragPointer.current;
    const rect = event.active.rect.current.translated;
    return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null;
  };
  const getHint = (event: DragMoveEvent): DropHint => {
    const data = event.over?.data.current as DragData | undefined;
    if (!data) return null;
    // Dnd-kit can emit movement before committing a new `over`. A containing
    // pane still contains the pointer when a tab has become the first hit, so
    // bounds alone cannot prevent a stale split preview above the tab strip.
    if (event.collisions?.[0]?.id !== event.over?.id) return null;
    const point = getDragPoint(event);
    const rect = event.over!.rect;
    // onDragMove can precede onDragOver when crossing target IDs. Do not flash
    // the old pane's center preview while the pointer is already outside it.
    if (
      "clientX" in event.activatorEvent &&
      (!point ||
        point.x < rect.left ||
        point.x > rect.left + rect.width ||
        point.y < rect.top ||
        point.y > rect.top + rect.height)
    )
      return null;
    const source = event.active.data.current as DragData | undefined;
    if (source?.kind !== "tab") return { kind: "pane", groupId: data.groupId, edge: null };
    const group = useDeskStore.getState().desk.groups[data.groupId];
    if (!group) return null;
    if (data.kind === "tab") {
      const index = group.tabs.indexOf(data.tabKey);
      if (index < 0) return null;
      return {
        kind: "insert",
        groupId: data.groupId,
        index: index + (point && point.x > rect.left + rect.width / 2 ? 1 : 0),
      };
    }
    if (data.kind === "strip") {
      return { kind: "insert", groupId: data.groupId, index: group.tabs.length };
    }
    return { kind: "pane", groupId: data.groupId, edge: point ? deskDropEdge(point, rect) : null };
  };
  const updateHint = (event: DragMoveEvent) => {
    const next = getHint(event);
    // onDragOver is target-ID based in dnd-kit, not position based. Also listen
    // to moves to update center/edge previews inside one pane, but avoid a Desk
    // rerender for every pixel when the visible destination hasn't changed.
    setHint((previous) => {
      if (!previous || !next || previous.groupId !== next.groupId) return next;
      if (previous.kind === "insert" && next.kind === "insert" && previous.index === next.index)
        return previous;
      if (previous.kind === "pane" && next.kind === "pane" && previous.edge === next.edge)
        return previous;
      return next;
    });
  };
  const endDrag = (event: DragEndEvent) => {
    const source = event.active.data.current as DragData | undefined;
    const over = event.over?.data.current as DragData | undefined;
    const destination = getHint(event);
    setHint(null);
    dragPointer.current = null;
    if (!source || !over || !destination) return;
    if (source.kind === "group") {
      dispatch({ type: "swapGroups", firstGroupId: source.groupId, secondGroupId: over.groupId });
      return;
    }
    if (source.kind !== "tab") return;
    if (destination.kind === "insert") {
      const current = useDeskStore.getState().desk;
      const old = current.groups[destination.groupId]?.tabs.indexOf(source.tabKey) ?? -1;
      const index = deskInsertionIndex(old, destination.index, false);
      dispatch({ type: "move", tabKey: source.tabKey, groupId: destination.groupId, index });
    } else if (destination.edge) {
      dispatch({
        type: "split",
        tabKey: source.tabKey,
        targetGroupId: over.groupId,
        edge: destination.edge,
      });
    } else {
      const tabs = useDeskStore.getState().desk.groups[over.groupId]?.tabs ?? [];
      dispatch({
        type: "move",
        tabKey: source.tabKey,
        groupId: over.groupId,
        index: tabs.length - (tabs.includes(source.tabKey) ? 1 : 0),
      });
    }
  };

  function renderChat(
    target: ThreadRouteTarget,
    navigationSlot?: (controls: ReactNode) => ReactNode,
  ) {
    if (!bootstrapped) return null;
    if (target.kind === "server") {
      // Promotion reconciliation runs after commit. Suppress the canonical
      // alias during that boundary so React never mounts two owners for one
      // provider thread while its draft is still completing initialization.
      const pending = Object.values(drafts).some(
        (draft) =>
          draft.promotedTo?.environmentId === target.threadRef.environmentId &&
          draft.promotedTo.threadId === target.threadRef.threadId,
      );
      if (pending) return null;
      return target.threadRef.environmentId === primaryEnvironmentId &&
        shells[target.threadRef.threadId]?.archivedAt === null ? (
        <ChatView
          environmentId={target.threadRef.environmentId}
          threadId={target.threadRef.threadId}
          routeKind="server"
          navigationSlot={navigationSlot}
          navigationShowsTitle={inFocus || !showDeskTabs}
        />
      ) : null;
    }
    const draft = drafts[target.draftId];
    if (!draft || draft.environmentId !== primaryEnvironmentId) return null;
    return (
      <ChatView
        environmentId={draft.environmentId}
        threadId={draft.threadId}
        draftId={target.draftId}
        routeKind="draft"
        navigationSlot={navigationSlot}
        navigationShowsTitle={inFocus || !showDeskTabs}
      />
    );
  }

  return (
    <SidebarInset className="h-[var(--app-dvh,100dvh)] min-h-0 min-w-0 overflow-hidden bg-background text-foreground">
      <DndContext
        sensors={sensors}
        collisionDetection={(args) => {
          dragPointer.current = args.pointerCoordinates;
          return deskCollisionDetection(args);
        }}
        onDragStart={() => {
          dragPointer.current = null;
          setHint(null);
        }}
        onDragMove={updateHint}
        onDragOver={updateHint}
        onDragEnd={endDrag}
        onDragCancel={() => {
          dragPointer.current = null;
          setHint(null);
        }}
      >
        <div className="desk-workspace" data-focus-mode={inFocus || undefined} ref={root}>
          {!hasVisibleChat ? (
            <NoActiveThreadState
              secondaryActions={
                <>
                  <Button
                    variant="outline"
                    onClick={() => useCommandPaletteStore.getState().setOpen(true)}
                  >
                    <Search />
                    {uiText("Open a chat", undefined, undefined, uiLocale)}
                  </Button>
                  {desk.closed.length > 0 ? (
                    <Button variant="ghost" onClick={() => dispatch({ type: "reopen" })}>
                      <RotateCcw />
                      {uiText("Reopen closed tab", undefined, undefined, uiLocale)}
                    </Button>
                  ) : null}
                </>
              }
            />
          ) : (
            panes.map(({ groupId, rect }) => {
              const group = desk.groups[groupId];
              const pendingEditor = editorTarget !== null && groupId === editorGroupId;
              const target = pendingEditor
                ? editorTarget
                : (focusTarget ?? deskVisibleTarget(desk, group));
              if (!group || !target || desk.environmentId !== primaryEnvironmentId) return null;
              const key = deskTabKey(target);
              const sidebarView =
                group.sidebarView && deskTabKey(group.sidebarView) === key
                  ? group.sidebarView
                  : null;
              const parent =
                sidebarView &&
                threadGroups.parentGroupByMemberKey.get(scopedThreadKey(sidebarView.threadRef));
              const breadcrumb =
                sidebarView && parent && !inFocus ? (
                  <SubagentBreadcrumb
                    node={parent}
                    target={sidebarView}
                    groupId={groupId}
                    canPin={deskOpenPolicy === "tabs"}
                  />
                ) : null;
              const active = inFocus || groupId === desk.activeGroupId;
              return (
                <Pane
                  key={deskTabKey(target)}
                  group={group}
                  rect={rect}
                  active={active}
                  hint={hint}
                >
                  <ChatPaneContext
                    value={{
                      active,
                      visible: true,
                      ...(canFocus ? { focusMode: inFocus } : {}),
                      autoFocusComposer: target.kind === "draft",
                      sessionRailDocked: group.sessionRailDocked ?? defaultDocked,
                      onSessionRailDockedChange: (docked) =>
                        dispatch({ type: "sessionRail", groupId, docked }),
                    }}
                  >
                    <DeskThreadGroups value={threadGroups}>
                      {compactNavigation && breadcrumb}
                      {renderChat(
                        target,
                        compactNavigation
                          ? undefined
                          : (controls) => (
                              <>
                                <GroupTabs
                                  controls={controls}
                                  rect={rect}
                                  group={group}
                                  pendingEditor={pendingEditor || !!sidebarView}
                                  showTabs={showDeskTabs && !inFocus}
                                  focusControl={
                                    canFocus && target.kind === "server" ? (
                                      <DeskFocusButton threadRef={target.threadRef} />
                                    ) : null
                                  }
                                  preview={
                                    deskOpenPolicy === "tabs" &&
                                    !pendingEditor &&
                                    group.previewTabKey !== undefined &&
                                    group.previewTabKey === key
                                  }
                                  hint={hint}
                                  restoreGroups={restoreGroups}
                                  canRestoreGroups={canRestoreGroups}
                                  showFocusToggle={showFocusToggle && !inFocus}
                                  onToggleFocus={() => toggleGroupFocus(groupId)}
                                  onMenu={(key, pos) => {
                                    void showMenu(groupId, key, pos);
                                  }}
                                  onRename={rename}
                                  onRenameGroup={() => {
                                    setGroupName(group.name);
                                    setRenameGroup({ groupId, desk: useDeskStore.getState().desk });
                                  }}
                                />
                                {!inFocus && isolated && groupIds.length > 1 && (
                                  <div
                                    className="desk-group-switcher"
                                    role="group"
                                    aria-label={uiText(
                                      "Chat groups",
                                      undefined,
                                      undefined,
                                      uiLocale,
                                    )}
                                  >
                                    {groupIds.map((id) => (
                                      <button
                                        key={id}
                                        aria-pressed={id === isolated}
                                        onClick={() => {
                                          dispatch({ type: "activateGroup", groupId: id });
                                          if (desk.focusedGroupId)
                                            dispatch({ type: "focus", groupId: id });
                                        }}
                                      >
                                        {desk.groups[id]!.name}
                                      </button>
                                    ))}
                                    {desk.focusedGroupId && (
                                      <button
                                        disabled={!canRestoreGroups}
                                        title={
                                          canRestoreGroups
                                            ? undefined
                                            : uiText(
                                                "Enlarge the window to restore all groups",
                                                undefined,
                                                undefined,
                                                uiLocale,
                                              )
                                        }
                                        onClick={() => toggleGroupFocus(groupId)}
                                      >
                                        {uiText("Restore layout", undefined, undefined, uiLocale)}
                                      </button>
                                    )}
                                    {!canRestoreGroups && (
                                      <span className="self-center px-2 whitespace-nowrap text-muted-foreground">
                                        {uiText(
                                          "Enlarge the window to restore all groups",
                                          undefined,
                                          undefined,
                                          uiLocale,
                                        )}
                                      </span>
                                    )}
                                  </div>
                                )}
                                {breadcrumb}
                              </>
                            ),
                      )}
                    </DeskThreadGroups>
                  </ChatPaneContext>
                </Pane>
              );
            })
          )}
          {!isolated &&
            hasVisibleChat &&
            geometry.dividers.map(({ node, rect }) => (
              <ResizeDivider key={node.id} node={node} rect={rect} area={area} />
            ))}
          {Object.values(draftEditors).map((editor) => {
            const session = drafts[editor.draftId];
            // Keep pending sends mounted in the background without mounting
            // idle recovered drafts or introducing a second provider owner.
            return (inFocus || editor.draftId !== activeDraftId) &&
              session?.environmentId === primaryEnvironmentId &&
              (session.promotedTo ||
                isChatSendInFlight(session.environmentId, session.threadId)) ? (
              <div key={editor.draftId} hidden aria-hidden inert>
                <ChatPaneContext value={{ active: false, visible: false }}>
                  {renderChat({ kind: "draft", draftId: editor.draftId })}
                </ChatPaneContext>
              </div>
            ) : null;
          })}
          {!hasVisibleChat &&
            emptyQueueHost &&
            !(emptyQueueHost.kind === "draft" && draftEditors[emptyQueueHost.draftId]) &&
            desk.environmentId === primaryEnvironmentId && (
              <div hidden aria-hidden inert>
                <ChatPaneContext value={{ active: false, visible: false }}>
                  {renderChat(emptyQueueHost)}
                </ChatPaneContext>
              </div>
            )}
        </div>
      </DndContext>
      {renameChatDialog}
      <Dialog
        open={renameGroup !== null}
        onOpenChange={(open) => {
          if (!open) setRenameGroup(null);
        }}
      >
        <DialogPopup>
          <div className="p-5 space-y-3">
            <DialogTitle>{uiText("Rename tab group", undefined, undefined, uiLocale)}</DialogTitle>
            <DialogDescription>
              {uiText(
                "Groups organize open chats without moving their projects.",
                undefined,
                undefined,
                uiLocale,
              )}
            </DialogDescription>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (renameGroup && groupName.trim()) {
                  // The dialog is another asynchronous consent boundary: a
                  // recycled group ID cannot inherit an earlier rename form.
                  if (useDeskStore.getState().desk === renameGroup.desk)
                    dispatch({
                      type: "renameGroup",
                      groupId: renameGroup.groupId,
                      name: groupName,
                    });
                  setRenameGroup(null);
                }
              }}
            >
              <Input
                aria-label={uiText("Group name", undefined, undefined, uiLocale)}
                maxLength={80}
                value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
              />
              <Button type="submit" className="mt-3" disabled={!groupName.trim()}>
                {uiText("Save", undefined, undefined, uiLocale)}
              </Button>
            </form>
          </div>
        </DialogPopup>
      </Dialog>
      <Dialog
        open={overflow !== null}
        onOpenChange={(open) => {
          if (!open) setOverflow(null);
        }}
      >
        <DialogPopup>
          <div className="p-5 space-y-3">
            <DialogTitle>{uiText("Open tabs", undefined, undefined, uiLocale)}</DialogTitle>
            <DialogDescription>
              {uiText("Select a chat in this group.", undefined, undefined, uiLocale)}
            </DialogDescription>
            <Input
              type="search"
              aria-label={uiText("Search open tabs", undefined, undefined, uiLocale)}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <div className="max-h-80 overflow-y-auto">
              {(overflow ? desk.groups[overflow]?.tabs : [])?.map((key) => {
                const target = desk.targets[key];
                if (!target) return null;
                const meta = readDeskTabMetadata(target);
                if (
                  !`${meta.title} ${meta.projectName}`.toLowerCase().includes(filter.toLowerCase())
                )
                  return null;
                return (
                  <button
                    key={key}
                    className="desk-overflow-row"
                    onClick={() => {
                      dispatch({ type: "select", tabKey: key });
                      setOverflow(null);
                    }}
                  >
                    <span>{meta.title}</span>
                    <small>{meta.projectName}</small>
                  </button>
                );
              })}
            </div>
          </div>
        </DialogPopup>
      </Dialog>
    </SidebarInset>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
