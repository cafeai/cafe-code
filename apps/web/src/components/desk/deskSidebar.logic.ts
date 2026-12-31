import { scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";
import { MAX_THREAD_GROUP_DEPTH, type ScopedThreadRef, type ThreadId } from "@cafecode/contracts";

import type { DraftSessionState } from "../../composerDraftStore";
import type { DeskGroup, DeskState } from "../../deskModel";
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

type DeskSidebarView = {
  readonly kind: "view";
  readonly target: NonNullable<DeskGroup["sidebarView"]>;
  readonly threadKey: string;
};

export type DeskSidebarEntry = DeskSidebarTab | DeskSidebarView | DeskSidebarThreadGroup;

/** Open tabs anchor the catalog tree in each pane. Only find the roots here;
 * the renderer can expand catalog members without creating tabs for them. */
export function buildDeskSidebarEntries(
  pane: DeskGroup,
  targets: DeskState["targets"],
  drafts: DraftSessions,
  index: SidebarThreadGroupIndex,
): {
  readonly group: DeskGroup;
  readonly roots: readonly DeskSidebarEntry[];
  readonly tabsByThreadKey: ReadonlyMap<string, DeskSidebarTab>;
  readonly activeThreadKey: string | null;
} {
  const tabsByThreadKey = new Map<string, DeskSidebarTab>();
  let activeThreadKey: string | null = null;
  const anchors: (DeskSidebarTab | DeskSidebarView)[] = pane.tabs.flatMap((tabKey) => {
    const target = targets[tabKey];
    if (!target) return [];
    const ref = target.kind === "server" ? target.threadRef : drafts[target.draftId]?.promotedTo;
    const threadKey = ref ? scopedThreadKey(ref) : undefined;
    const tab: DeskSidebarTab = { kind: "tab", tabKey, target, threadKey };
    if (threadKey) tabsByThreadKey.set(threadKey, tab);
    if (pane.activeTabKey === tabKey) activeThreadKey = threadKey ?? null;
    return [tab];
  });

  // A temporary child keeps its group discoverable even if its parent's
  // tab closes. Never invent a tab key, close action or persisted tab for it.
  if (pane.sidebarView) {
    activeThreadKey = scopedThreadKey(pane.sidebarView.threadRef);
    if (!tabsByThreadKey.has(activeThreadKey)) {
      anchors.push({ kind: "view", target: pane.sidebarView, threadKey: activeThreadKey });
    }
  }

  const roots: DeskSidebarEntry[] = [];
  const detachedGroupKeys = new Set<string>();
  for (const tab of anchors) {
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
  return { group: pane, roots, tabsByThreadKey, activeThreadKey };
}

export type DeskStatusFilter = "all" | "attention" | "running" | "failed";

/** Exactly one pane owns a status, even when two trees expose the same chat. */
export type DeskStatusCandidate = {
  readonly threadRef: ScopedThreadRef;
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
export function buildDeskStatusCandidates(
  environmentId: DeskState["environmentId"],
  panes: readonly ReturnType<typeof buildDeskSidebarEntries>[],
  drafts: DraftSessions,
  index: SidebarThreadGroupIndex,
): DeskStatusCandidate[] {
  const candidates: DeskStatusCandidate[] = [];
  const visited = new Set<string>();
  const collect = (groupId: string, target: ThreadRouteTarget, tabKey?: string) => {
    const ref = target.kind === "server" ? target.threadRef : drafts[target.draftId]?.promotedTo;
    if (!ref || ref.environmentId !== environmentId) return;
    const threadKey = scopedThreadKey(ref);
    if (visited.has(threadKey)) return;
    visited.add(threadKey);
    candidates.push({ groupId, target, threadRef: ref, threadKey, ...(tabKey ? { tabKey } : {}) });
  };
  const anchoredGroups = new Map<SidebarThreadGroupNode, string>();
  for (const { group, roots, tabsByThreadKey } of panes) {
    const groupId = group.id;
    for (const tab of tabsByThreadKey.values()) collect(groupId, tab.target, tab.tabKey);
    if (group.sidebarView) collect(groupId, group.sidebarView);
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
  return candidates;
}

// Structural membership is independent of live status. A shell change can
// update indicators or a filter without traversing the catalog tree again.
export function buildDeskStatusMatches(
  candidates: readonly DeskStatusCandidate[],
  shells: Readonly<Record<ThreadId, SidebarThreadSummary>>,
) {
  const matches: Record<Exclude<DeskStatusFilter, "all">, DeskStatusCandidate[]> = {
    attention: [],
    running: [],
    failed: [],
  };
  for (const candidate of candidates) {
    const ref = candidate.threadRef;
    const thread = shells[ref.threadId];
    if (!thread || thread.id !== ref.threadId || thread.environmentId !== ref.environmentId)
      continue;
    const status = deskStatus(thread);
    if (status) matches[status].push(candidate);
  }
  return matches;
}
