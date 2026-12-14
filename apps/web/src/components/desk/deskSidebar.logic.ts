import { scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";
import { MAX_THREAD_GROUP_DEPTH, type ThreadId } from "@cafecode/contracts";

import type { DraftSessionState } from "../../composerDraftStore";
import { deskGroupIds, type DeskGroup, type DeskState } from "../../deskModel";
import { hasActiveThreadWork } from "../../lib/threadWork";
import { selectSidebarThreadSummaryByRef, type AppState } from "../../store";
import type { ThreadRouteTarget } from "../../threadRoutes";
import type { SidebarThreadSummary } from "../../types";
import { resolveThreadStatusPill } from "../Sidebar.logic";
import {
  collectSidebarGroupDescendants,
  type SidebarThreadGroupIndex,
  type SidebarThreadGroupNode,
} from "../sidebar/threadGroups.logic";

type DraftSessions = Readonly<Record<string, DraftSessionState>>;

export function hasDeskTargetWork(
  state: AppState,
  drafts: DraftSessions,
  target: ThreadRouteTarget | undefined,
  sendInFlight?: (environmentId: string, threadId: string) => boolean,
): boolean {
  const draft = target?.kind === "draft" ? drafts[target.draftId] : undefined;
  const ref = target?.kind === "server" ? target.threadRef : draft?.promotedTo;
  if (hasActiveThreadWork(selectSidebarThreadSummaryByRef(state, ref))) return true;
  if (!sendInFlight) return false;
  if (ref) return sendInFlight(ref.environmentId, ref.threadId);
  return draft !== undefined && sendInFlight(draft.environmentId, draft.threadId);
}

type DeskSidebarTab = {
  readonly kind: "tab";
  readonly tabKey: string;
  readonly target: ThreadRouteTarget;
  readonly threadKey: string | undefined;
};

type DeskSidebarThreadGroup = {
  readonly kind: "group";
  readonly node: SidebarThreadGroupNode;
};

export type DeskSidebarEntry = DeskSidebarTab | DeskSidebarThreadGroup;

/** Open tabs anchor the catalog tree in each pane. Only find the roots here;
 * the renderer can expand catalog members without creating tabs for them. */
export function buildDeskSidebarEntries(
  pane: DeskGroup,
  targets: DeskState["targets"],
  drafts: DraftSessions,
  index: SidebarThreadGroupIndex,
): {
  readonly roots: readonly DeskSidebarEntry[];
  readonly tabsByThreadKey: ReadonlyMap<string, DeskSidebarTab>;
  readonly activeThreadKey: string | null;
} {
  const tabsByThreadKey = new Map<string, DeskSidebarTab>();
  let activeThreadKey: string | null = null;
  const tabs = pane.tabs.flatMap((tabKey) => {
    const target = targets[tabKey];
    if (!target) return [];
    const ref = target.kind === "server" ? target.threadRef : drafts[target.draftId]?.promotedTo;
    const threadKey = ref ? scopedThreadKey(ref) : undefined;
    const tab: DeskSidebarTab = { kind: "tab", tabKey, target, threadKey };
    if (threadKey) tabsByThreadKey.set(threadKey, tab);
    if (pane.activeTabKey === tabKey) activeThreadKey = threadKey ?? null;
    return [tab];
  });

  const roots: DeskSidebarEntry[] = [];
  const detachedGroupKeys = new Set<string>();
  for (const tab of tabs) {
    let group = tab.threadKey ? index.parentGroupByMemberKey.get(tab.threadKey) : undefined;
    if (!group) {
      roots.push(tab);
      continue;
    }
    // An open ancestor exposes this group beneath its own row. Otherwise
    // retain one detached heading at the first open member's position.
    for (let depth = 0; group && depth < MAX_THREAD_GROUP_DEPTH; depth += 1) {
      if (tabsByThreadKey.has(group.ownerKey)) break;
      const parent = index.parentGroupByMemberKey.get(group.ownerKey);
      if (!parent) {
        if (!detachedGroupKeys.has(group.key)) {
          detachedGroupKeys.add(group.key);
          roots.push({ kind: "group", node: group });
        }
        break;
      }
      group = parent;
    }
  }
  return { roots, tabsByThreadKey, activeThreadKey };
}

export type DeskStatusFilter = "all" | "attention" | "running" | "failed";

type DeskMatch = {
  readonly groupId: string;
  readonly threadKey: string;
  readonly target: ThreadRouteTarget;
  readonly tabKey?: string;
};

/** Use exactly the same priority as the navigation indicators. Read state
 * hides an error dot, but opening a failed chat should not make the failure
 * disappear from a deliberately filtered list. A new turn supersedes it. */
function deskStatus(thread: SidebarThreadSummary): Exclude<DeskStatusFilter, "all"> | null {
  switch (resolveThreadStatusPill({ thread })?.label) {
    case "Pending Approval":
    case "Awaiting Input":
    case "Plan Ready":
      return "attention";
    case "Working":
    case "Connecting":
    case "Background work":
      return "running";
    default:
      return thread.latestTurn?.state === "error" ||
        (thread.latestTurn?.state === "interrupted" && thread.session?.lastError)
        ? "failed"
        : null;
  }
}

/**
 * Search the same trees as Desk, including collapsed groups and their
 * unopened children. An open tab (including an already promoted draft)
 * owns the result in its actual pane. Only then fill in catalog-only rows
 * under the first pane that exposes them. No detail subscriptions or changes
 * to expansion, tabs, read state, or provider work are involved.
 */
export function buildDeskStatusMatches(
  desk: DeskState,
  drafts: DraftSessions,
  index: SidebarThreadGroupIndex,
  shells: Readonly<Record<ThreadId, SidebarThreadSummary>>,
) {
  const matches: Record<Exclude<DeskStatusFilter, "all">, DeskMatch[]> = {
    attention: [],
    running: [],
    failed: [],
  };
  const visited = new Set<string>();
  const collect = (groupId: string, target: ThreadRouteTarget, tabKey?: string) => {
    const ref = target.kind === "server" ? target.threadRef : drafts[target.draftId]?.promotedTo;
    if (!ref || ref.environmentId !== desk.environmentId) return;
    const threadKey = scopedThreadKey(ref);
    if (visited.has(threadKey)) return;
    visited.add(threadKey);
    const thread = shells[ref.threadId];
    if (!thread || thread.id !== ref.threadId || thread.environmentId !== ref.environmentId) return;
    const status = deskStatus(thread);
    if (status) matches[status].push({ groupId, target, threadKey, ...(tabKey ? { tabKey } : {}) });
  };
  const anchoredGroups = new Map<SidebarThreadGroupNode, string>();
  for (const groupId of deskGroupIds(desk.layout)) {
    const pane = desk.groups[groupId];
    if (!pane) continue;
    const { roots, tabsByThreadKey } = buildDeskSidebarEntries(pane, desk.targets, drafts, index);
    for (const tab of tabsByThreadKey.values()) collect(groupId, tab.target, tab.tabKey);
    for (const root of roots) {
      const groups =
        root.kind === "group"
          ? [root.node]
          : root.threadKey
            ? index.groupsByOwnerKey.get(root.threadKey)
            : undefined;
      for (const node of groups ?? []) {
        if (!anchoredGroups.has(node)) anchoredGroups.set(node, groupId);
      }
    }
  }
  for (const [node, groupId] of anchoredGroups) {
    for (const member of collectSidebarGroupDescendants(index, node)) {
      collect(groupId, {
        kind: "server",
        threadRef: scopeThreadRef(member.environmentId, member.id),
      });
    }
  }
  return matches;
}
