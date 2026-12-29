import { MAX_THREAD_GROUP_DEPTH } from "@cafecode/contracts";
import { scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";
import { uiText } from "@cafecode/shared/i18n";
import { BotIcon, ChevronRightIcon, EllipsisIcon } from "lucide-react";
import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useMemo,
  type ReactNode,
  type RefCallback,
} from "react";
import { useShallow } from "zustand/react/shallow";

import { useUiLocale } from "~/i18n";
import {
  useThreadGroupMenu,
  type SidebarMenuOwnership,
  type ThreadGroupActions,
} from "./useThreadGroupMenu";
export type { SidebarMenuOwnership } from "./useThreadGroupMenu";
import { cn } from "../../lib/utils";
import type { SidebarThreadSummary } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import { resolveThreadStatusPill } from "../Sidebar.logic";
import { SidebarMenuSubItem } from "../ui/sidebar";
import {
  clearHoveredThreadGroupOwner,
  setHoveredThreadGroupOwner,
  useThreadGroupOwnerHoverStore,
} from "./threadGroupOwnerHover";
import {
  collectSidebarGroupDescendants,
  EMPTY_SIDEBAR_THREAD_GROUP_INDEX,
  layoutSidebarThreadGroupRows,
  type SidebarThreadGroupIndex,
  type SidebarThreadGroupNode,
  type SidebarThreadGroupRowLayout,
} from "./threadGroups.logic";

/**
 * Agent-created thread groups, rendered as indented agent rows directly
 * beneath their parent chat. People browse, expand/collapse and delete whole
 * groups here; there is deliberately no "New group" or "Add to group" action
 * (groups are created through Cafe's management tool). Presentation and
 * explicit delete only: browsing never changes a chat or group.
 */
export interface SidebarThreadGroupContextValue {
  readonly index: SidebarThreadGroupIndex;
  readonly groupActions?: ThreadGroupActions;
  readonly activeThreadKey: string | null;
  readonly notificationRowRef?: RefCallback<HTMLLIElement> | undefined;
}

export const SidebarThreadGroupContext = createContext<SidebarThreadGroupContextValue>({
  index: EMPTY_SIDEBAR_THREAD_GROUP_INDEX,
  activeThreadKey: null,
});

/** Visual indentation stops growing after four levels; order is preserved. */
export function sidebarNestingIndentStyle(depth: number) {
  return depth > 0 ? { paddingInlineStart: `${Math.min(depth, 4) * 0.75}rem` } : undefined;
}

export function SidebarThreadGroupButton({
  node,
  count,
  expanded,
  working,
  clusterHovered,
  onToggle,
  menuOwnership,
}: {
  node: SidebarThreadGroupNode;
  count: number;
  expanded: boolean;
  working: boolean;
  clusterHovered?: boolean;
  onToggle: () => void;
  menuOwnership?: SidebarMenuOwnership;
}) {
  const uiLocale = useUiLocale();
  const { groupActions } = useContext(SidebarThreadGroupContext);
  const { open, show } = useThreadGroupMenu(node, groupActions, menuOwnership);
  const { title } = node;
  const openAtButton = (element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    void show({ x: rect.left, y: rect.bottom }, expanded, onToggle);
  };
  // Sibling buttons keep the disclosure hit target separate from the menu.
  // The reserved trailing slot never changes the width of a chat title.
  return (
    <div
      data-thread-selection-safe
      className="group/agent flex w-full min-w-0 items-center rounded-md hover:bg-accent focus-within:bg-accent"
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        void show({ x: event.clientX, y: event.clientY }, expanded, onToggle);
      }}
      onKeyDown={(event) => {
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          event.preventDefault();
          event.stopPropagation();
          openAtButton(event.target as HTMLElement);
        }
      }}
    >
      <button
        type="button"
        aria-expanded={expanded}
        data-thread-selection-safe
        data-thread-group-button
        data-cluster-hover={clusterHovered ? "true" : undefined}
        className="focus-ring flex h-6 flex-1 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-left text-xs text-muted-foreground transition-colors duration-(--duration-fast) hover:bg-accent hover:text-foreground"
        onClick={onToggle}
      >
        <ChevronRightIcon
          aria-hidden="true"
          className={`size-3 shrink-0 transition-transform duration-(--duration-fast) motion-reduce:transition-none ${
            expanded ? "rotate-90" : ""
          }`}
        />
        {/* While a chat in the group works, an accent copy of the icon fades in
          and out over the muted one. Fading opacity on an HTML wrapper runs on
          the GPU; animating the icon's colour would recalculate styles on
          every display refresh. Reduced motion shows the accent icon still. */}
        <span aria-hidden="true" className="relative inline-flex size-3.5 shrink-0">
          <BotIcon className={cn("size-full", working && "motion-reduce:text-primary")} />
          {working ? (
            <span className="absolute inset-0 animate-thread-group-pulse text-primary motion-reduce:hidden">
              <BotIcon className="size-full" />
            </span>
          ) : null}
        </span>
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span className="shrink-0 text-subtle-foreground tabular-nums">
          {uiText("{count, plural, one {# chat} other {# chats}}", { count }, undefined, uiLocale)}
        </span>
      </button>
      <button
        type="button"
        data-thread-selection-safe
        className={cn(
          "focus-ring inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:text-foreground [@media(pointer:coarse)]:size-9",
          !open &&
            "[@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover/agent:opacity-100 group-focus-within/agent:opacity-100",
        )}
        aria-label={uiText("Group actions for {title}", { title }, undefined, uiLocale)}
        aria-haspopup="menu"
        onClick={(event) => {
          event.stopPropagation();
          openAtButton(event.currentTarget);
        }}
      >
        <EllipsisIcon aria-hidden="true" className="size-4" />
      </button>
    </div>
  );
}

export type SidebarThreadGroupRowRenderer = (
  thread: SidebarThreadSummary,
  nestingDepth: number,
) => ReactNode;

export function SidebarThreadGroups({
  ownerThread,
  depth,
  renderRow,
}: {
  ownerThread: SidebarThreadSummary;
  /** Nesting depth of the owner row (0 for top-level rows). */
  depth: number;
  renderRow: SidebarThreadGroupRowRenderer;
}) {
  const { index, activeThreadKey } = useContext(SidebarThreadGroupContext);
  const nodes =
    depth >= MAX_THREAD_GROUP_DEPTH * 2
      ? undefined
      : index.groupsByOwnerKey.get(
          scopedThreadKey(scopeThreadRef(ownerThread.environmentId, ownerThread.id)),
        );
  // Shallow-compared per-owner flags: only this parent's groups re-render when
  // one of them is expanded or collapsed.
  const expanded = useUiStateStore(
    useShallow((state) =>
      nodes ? nodes.map((node) => state.expandedThreadGroupKeys.includes(node.key)) : NO_FLAGS,
    ),
  );
  // Collapsing always works, even from inside a group. Like a collapsed
  // project, a collapsed group keeps only the routed chat (or the path to it
  // through nested groups) visible, so the open chat is never hidden.
  const rows = useMemo(
    () => (nodes ? layoutSidebarThreadGroupRows(index, nodes, expanded, activeThreadKey) : []),
    [activeThreadKey, expanded, index, nodes],
  );
  return rows.map((row) => (
    <SidebarThreadGroupRow key={row.node.key} row={row} depth={depth + 1} renderRow={renderRow} />
  ));
}

const NO_FLAGS: readonly boolean[] = [];

function SidebarThreadGroupRow({
  row,
  depth,
  renderRow,
}: {
  row: SidebarThreadGroupRowLayout;
  depth: number;
  renderRow: SidebarThreadGroupRowRenderer;
}) {
  const { node, expanded, visibleMembers, attached } = row;
  const { index } = useContext(SidebarThreadGroupContext);
  // The parent chat and its group rows are sibling list items, so hovering
  // any of them marks the whole cluster (see threadGroupOwnerHover).
  const clusterHovered = useThreadGroupOwnerHoverStore((state) => state.ownerKey === node.ownerKey);
  const handleMouseEnter = useCallback(
    () => setHoveredThreadGroupOwner(node.ownerKey),
    [node.ownerKey],
  );
  const handleMouseLeave = useCallback(
    () => clearHoveredThreadGroupOwner(node.ownerKey),
    [node.ownerKey],
  );
  const activeMemberCount = useMemo(
    () => node.members.filter((member) => member.archivedAt === null).length,
    [node.members],
  );
  const activeVisibleMembers = useMemo(
    () => visibleMembers.filter((member) => member.archivedAt === null),
    [visibleMembers],
  );
  const setThreadGroupExpanded = useUiStateStore((state) => state.setThreadGroupExpanded);
  const descendants = useMemo(() => collectSidebarGroupDescendants(index, node), [index, node]);
  // Keep collapsed/nested work visible with the same live-work and attention
  // precedence as the individual chat rows.
  const isWorking = descendants.some((thread) => resolveThreadStatusPill({ thread })?.pulse);

  const toggle = useCallback(() => {
    setThreadGroupExpanded(node.key, !expanded);
  }, [expanded, node.key, setThreadGroupExpanded]);

  if (activeMemberCount === 0) return null;

  return (
    <>
      {/* Group rows read as attached to their parent chat: the row is one
          step shorter (h-6) than a chat row and, when it directly follows the
          parent, -mt-0.5 cancels the sidebar list's gap-0.5 without
          overlapping either row's click area. The group icon reflects work
          across its descendants, including chats hidden by collapse. */}
      <SidebarMenuSubItem
        className={attached ? "-mt-0.5 w-full" : "w-full"}
        style={sidebarNestingIndentStyle(depth)}
        data-thread-selection-safe
        data-testid={`thread-group-row-${node.groupId}`}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      >
        <SidebarThreadGroupButton
          node={node}
          count={activeMemberCount}
          expanded={expanded}
          working={isWorking}
          clusterHovered={clusterHovered}
          onToggle={toggle}
        />
      </SidebarMenuSubItem>
      {activeVisibleMembers.map((member) => (
        <Fragment key={scopedThreadKey(scopeThreadRef(member.environmentId, member.id))}>
          {renderRow(member, depth + 1)}
          <SidebarThreadGroups ownerThread={member} depth={depth + 1} renderRow={renderRow} />
        </Fragment>
      ))}
    </>
  );
}
