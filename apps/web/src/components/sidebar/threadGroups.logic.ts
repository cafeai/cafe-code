import {
  MAX_THREAD_GROUP_DEPTH,
  type EnvironmentId,
  type ThreadGroupId,
  type ThreadId,
} from "@cafecode/contracts";
import { scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";

import type { SidebarThreadSummary } from "../../types";

/**
 * Sidebar containment for agent-created groups: thread → group → member →
 * group …. Pure presentation derived from shell summaries; it never changes a
 * chat, a group or any provider state.
 */
export interface SidebarThreadGroupNode {
  /** Stable key for expansion state and React lists. */
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly groupId: ThreadGroupId;
  readonly title: string;
  readonly ownerKey: string;
  readonly ownerThreadId: ThreadId;
  /** Direct members, in creation order. */
  readonly members: readonly SidebarThreadSummary[];
}

export interface SidebarThreadGroupIndex {
  readonly groupsByOwnerKey: ReadonlyMap<string, readonly SidebarThreadGroupNode[]>;
  readonly parentGroupByMemberKey: ReadonlyMap<string, SidebarThreadGroupNode>;
  /**
   * Chats shown beneath a group and therefore omitted from top-level lists.
   * Only members reachable from a visible top-level parent are listed, so a
   * malformed cycle or an absent parent falls back to showing the chat at top
   * level instead of hiding it.
   */
  readonly nestedThreadKeys: ReadonlySet<string>;
}

export const EMPTY_SIDEBAR_THREAD_GROUP_INDEX: SidebarThreadGroupIndex = {
  groupsByOwnerKey: new Map(),
  parentGroupByMemberKey: new Map(),
  nestedThreadKeys: new Set(),
};

export function sidebarThreadGroupKey(environmentId: EnvironmentId, groupId: ThreadGroupId) {
  return JSON.stringify([environmentId, groupId]);
}

function threadKeyOf(thread: SidebarThreadSummary) {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

function compareMembers(left: SidebarThreadSummary, right: SidebarThreadSummary) {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export interface BuildSidebarThreadGroupIndexOptions {
  /**
   * Optional predicate identifying which unparented threads are rendered at
   * top level by the caller (e.g., excluding project threads whose project is
   * absent from the current sidebar). Unrenderable roots are pruned so their
   * active children fall back to top level instead of vanishing.
   */
  readonly isTopLevelRootVisible?: (thread: SidebarThreadSummary) => boolean;
}

export function buildSidebarThreadGroupIndex(
  threads: readonly SidebarThreadSummary[],
  options?: BuildSidebarThreadGroupIndexOptions,
): SidebarThreadGroupIndex {
  // Archived chats never render in the sidebar: they cannot own groups or
  // appear as group members, so archiving a child never exposes it under an
  // active parent and archiving a parent never strands active children.
  let eligibleThreads = threads.filter((thread) => thread.archivedAt === null);
  if (eligibleThreads.length === 0) return EMPTY_SIDEBAR_THREAD_GROUP_INDEX;

  if (options?.isTopLevelRootVisible) {
    const isTopLevelRootVisible = options.isTopLevelRootVisible;
    while (eligibleThreads.length > 0) {
      const ownedGroupOwnerKeys = new Map<string, string>();
      for (const thread of eligibleThreads) {
        for (const group of thread.ownedGroups ?? []) {
          ownedGroupOwnerKeys.set(
            sidebarThreadGroupKey(thread.environmentId, group.id),
            threadKeyOf(thread),
          );
        }
      }
      let removedAny = false;
      const nextEligible: SidebarThreadSummary[] = [];
      for (const thread of eligibleThreads) {
        const key = threadKeyOf(thread);
        const ownerKey = thread.groupId
          ? ownedGroupOwnerKeys.get(sidebarThreadGroupKey(thread.environmentId, thread.groupId))
          : undefined;
        const hasParent = ownerKey !== undefined && ownerKey !== key;
        if (!hasParent && !isTopLevelRootVisible(thread)) {
          removedAny = true;
          continue;
        }
        nextEligible.push(thread);
      }
      eligibleThreads = nextEligible;
      if (!removedAny) break;
    }
    if (eligibleThreads.length === 0) return EMPTY_SIDEBAR_THREAD_GROUP_INDEX;
  }

  const ownerKeyByGroupKey = new Map<string, string>();
  const ownerIdByGroupKey = new Map<string, ThreadId>();
  const titleByGroupKey = new Map<string, string>();
  const createdAtByGroupKey = new Map<string, string>();
  for (const thread of eligibleThreads) {
    for (const group of thread.ownedGroups ?? []) {
      const key = sidebarThreadGroupKey(thread.environmentId, group.id);
      ownerKeyByGroupKey.set(key, threadKeyOf(thread));
      ownerIdByGroupKey.set(key, thread.id);
      titleByGroupKey.set(key, group.title);
      createdAtByGroupKey.set(key, group.createdAt);
    }
  }
  if (ownerKeyByGroupKey.size === 0) return EMPTY_SIDEBAR_THREAD_GROUP_INDEX;

  const membersByGroupKey = new Map<string, SidebarThreadSummary[]>();
  const candidateKeys = new Set<string>();
  for (const thread of eligibleThreads) {
    if (!thread.groupId) continue;
    const groupKey = sidebarThreadGroupKey(thread.environmentId, thread.groupId);
    const ownerKey = ownerKeyByGroupKey.get(groupKey);
    if (ownerKey === undefined || ownerKey === threadKeyOf(thread)) continue;
    const members = membersByGroupKey.get(groupKey) ?? [];
    members.push(thread);
    membersByGroupKey.set(groupKey, members);
    candidateKeys.add(threadKeyOf(thread));
  }

  const nodesByOwnerKey = new Map<string, SidebarThreadGroupNode[]>();
  for (const [groupKey, members] of membersByGroupKey) {
    const ownerKey = ownerKeyByGroupKey.get(groupKey)!;
    const [environmentId, groupId] = JSON.parse(groupKey) as [EnvironmentId, ThreadGroupId];
    const nodes = nodesByOwnerKey.get(ownerKey) ?? [];
    nodes.push({
      key: groupKey,
      environmentId,
      groupId,
      title: titleByGroupKey.get(groupKey) ?? "",
      ownerKey,
      ownerThreadId: ownerIdByGroupKey.get(groupKey)!,
      members: members.toSorted(compareMembers),
    });
    nodesByOwnerKey.set(ownerKey, nodes);
  }

  // Walk downward from top-level parents (chats that are not candidates).
  const nestedThreadKeys = new Set<string>();
  let frontier = eligibleThreads.map(threadKeyOf).filter((key) => !candidateKeys.has(key));
  for (let depth = 0; depth < MAX_THREAD_GROUP_DEPTH && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const ownerKey of frontier) {
      for (const node of nodesByOwnerKey.get(ownerKey) ?? []) {
        for (const member of node.members) {
          const memberKey = threadKeyOf(member);
          if (nestedThreadKeys.has(memberKey)) continue;
          nestedThreadKeys.add(memberKey);
          next.push(memberKey);
        }
      }
    }
    frontier = next;
  }

  // Render only groups whose members were actually reached, in the owner's
  // group creation order. Map insertion order follows whichever member chat
  // appears first in the (recency-sorted) sidebar list, so sort explicitly:
  // otherwise sibling groups would reorder whenever one of their chats moves.
  const compareGroups = (left: SidebarThreadGroupNode, right: SidebarThreadGroupNode) => {
    const leftCreatedAt = createdAtByGroupKey.get(left.key) ?? "";
    const rightCreatedAt = createdAtByGroupKey.get(right.key) ?? "";
    if (leftCreatedAt !== rightCreatedAt) return leftCreatedAt < rightCreatedAt ? -1 : 1;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  };
  const groupsByOwnerKey = new Map<string, readonly SidebarThreadGroupNode[]>();
  const parentGroupByMemberKey = new Map<string, SidebarThreadGroupNode>();
  for (const [ownerKey, nodes] of nodesByOwnerKey) {
    const visible: SidebarThreadGroupNode[] = [];
    for (const node of nodes.toSorted(compareGroups)) {
      const members = node.members.filter((member) => nestedThreadKeys.has(threadKeyOf(member)));
      if (members.length === 0) continue;
      const visibleNode = { ...node, members };
      visible.push(visibleNode);
      for (const member of members) parentGroupByMemberKey.set(threadKeyOf(member), visibleNode);
    }
    if (visible.length > 0) groupsByOwnerKey.set(ownerKey, visible);
  }
  return { groupsByOwnerKey, parentGroupByMemberKey, nestedThreadKeys };
}

/** Every chat beneath a group, including nested groups (for status summaries). */
export function collectSidebarGroupDescendants(
  index: SidebarThreadGroupIndex,
  node: SidebarThreadGroupNode,
): SidebarThreadSummary[] {
  const result: SidebarThreadSummary[] = [];
  const seen = new Set<string>();
  const visit = (current: SidebarThreadGroupNode, depth: number) => {
    if (depth > MAX_THREAD_GROUP_DEPTH) return;
    for (const member of current.members) {
      if (member.archivedAt !== null) continue;
      const key = threadKeyOf(member);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(member);
      for (const child of index.groupsByOwnerKey.get(key) ?? []) visit(child, depth + 1);
    }
  };
  visit(node, 1);
  return result;
}

/**
 * Expand top-level sidebar rows with every unarchived chat nested beneath their
 * owned groups (including multi-level nested groups), preserving order and
 * deduplicating by scoped thread key. Used for collapsed and overflow status
 * summaries so nested group members are neither dropped nor double-counted.
 */
export function collectSidebarThreadsWithGroupDescendants(
  index: SidebarThreadGroupIndex,
  roots: readonly SidebarThreadSummary[],
): SidebarThreadSummary[] {
  const result: SidebarThreadSummary[] = [];
  const seen = new Set<string>();
  const visitNode = (node: SidebarThreadGroupNode, depth: number) => {
    if (depth > MAX_THREAD_GROUP_DEPTH) return;
    for (const member of node.members) {
      if (member.archivedAt !== null) continue;
      const key = threadKeyOf(member);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(member);
      for (const child of index.groupsByOwnerKey.get(key) ?? []) {
        visitNode(child, depth + 1);
      }
    }
  };
  for (const root of roots) {
    if (root.archivedAt !== null) continue;
    const key = threadKeyOf(root);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(root);
    for (const node of index.groupsByOwnerKey.get(key) ?? []) {
      visitNode(node, 1);
    }
  }
  return result;
}

/** Group keys on the path to the routed chat, so it is never hidden. */
export function sidebarGroupKeysContaining(
  index: SidebarThreadGroupIndex,
  threadKey: string | null,
): ReadonlySet<string> {
  const keys = new Set<string>();
  if (!threadKey || !index.nestedThreadKeys.has(threadKey)) return keys;
  let current: string | undefined = threadKey;
  for (let depth = 0; current && depth < MAX_THREAD_GROUP_DEPTH; depth += 1) {
    const node = index.parentGroupByMemberKey.get(current);
    if (!node || keys.has(node.key)) break;
    keys.add(node.key);
    current = node.ownerKey;
  }
  return keys;
}

/**
 * Members a collapsed group still shows: the routed chat itself, or the member
 * whose nested groups lead to it. Like a collapsed project, collapsing hides
 * the other members but never the open chat. `containingGroupKeys` comes from
 * `sidebarGroupKeysContaining` for the same routed chat.
 */
export function sidebarCollapsedGroupVisibleMembers(
  index: SidebarThreadGroupIndex,
  node: SidebarThreadGroupNode,
  activeThreadKey: string | null,
  containingGroupKeys: ReadonlySet<string>,
): readonly SidebarThreadSummary[] {
  if (!activeThreadKey || !containingGroupKeys.has(node.key)) return [];
  return node.members.filter((member) => {
    if (member.archivedAt !== null) return false;
    const key = threadKeyOf(member);
    return (
      key === activeThreadKey ||
      (index.groupsByOwnerKey.get(key) ?? []).some((child) => containingGroupKeys.has(child.key))
    );
  });
}

export interface SidebarThreadGroupRowLayout {
  readonly node: SidebarThreadGroupNode;
  readonly expanded: boolean;
  /** Member rows rendered beneath the group row (pinned path when collapsed). */
  readonly visibleMembers: readonly SidebarThreadSummary[];
  /**
   * The row directly follows its parent chat or an earlier sibling group that
   * shows no members, so it is drawn attached to the parent. A group after an
   * open sibling group keeps the ordinary gap so it does not appear to belong
   * to that group's last chat.
   */
  readonly attached: boolean;
}

/** Layout for one parent chat's group rows, in order. */
export function layoutSidebarThreadGroupRows(
  index: SidebarThreadGroupIndex,
  nodes: readonly SidebarThreadGroupNode[],
  expanded: readonly boolean[],
  activeThreadKey: string | null,
): SidebarThreadGroupRowLayout[] {
  const containingGroupKeys = sidebarGroupKeysContaining(index, activeThreadKey);
  let previousShowsMembers = false;
  return nodes.map((node, position) => {
    const isExpanded = expanded[position] === true;
    const visibleMembers = isExpanded
      ? node.members.filter((member) => member.archivedAt === null)
      : sidebarCollapsedGroupVisibleMembers(index, node, activeThreadKey, containingGroupKeys);
    const attached = !previousShowsMembers;
    previousShowsMembers = visibleMembers.length > 0;
    return { node, expanded: isExpanded, visibleMembers, attached };
  });
}

/**
 * Collect every active chat currently rendered from visible top-level roots,
 * including nested group members whose group is expanded or pinned along the
 * path to `activeThreadKey`. Mirrors `SidebarThreadGroups`.
 */
export function collectVisibleThreadsFromRoots(input: {
  readonly roots: readonly SidebarThreadSummary[];
  readonly threadGroupIndex: SidebarThreadGroupIndex;
  readonly expandedThreadGroupKeys: ReadonlySet<string> | readonly string[];
  readonly activeThreadKey: string | null;
  readonly environmentId?: EnvironmentId | null | undefined;
}): Map<string, SidebarThreadSummary> {
  const { activeThreadKey, environmentId, roots, threadGroupIndex } = input;
  const expandedGroupKeySet =
    input.expandedThreadGroupKeys instanceof Set
      ? input.expandedThreadGroupKeys
      : new Set(input.expandedThreadGroupKeys);
  const visibleByKey = new Map<string, SidebarThreadSummary>();

  const visitGroups = (ownerThread: SidebarThreadSummary, depth: number) => {
    if (depth >= MAX_THREAD_GROUP_DEPTH * 2) return;
    const ownerKey = threadKeyOf(ownerThread);
    const nodes = threadGroupIndex.groupsByOwnerKey.get(ownerKey);
    if (!nodes || nodes.length === 0) return;
    const expanded = nodes.map((node) => expandedGroupKeySet.has(node.key));
    const rows = layoutSidebarThreadGroupRows(threadGroupIndex, nodes, expanded, activeThreadKey);
    for (const row of rows) {
      for (const member of row.visibleMembers) {
        if (member.archivedAt !== null) continue;
        if (environmentId !== undefined && member.environmentId !== environmentId) continue;
        const memberKey = threadKeyOf(member);
        if (visibleByKey.has(memberKey)) continue;
        visibleByKey.set(memberKey, member);
        visitGroups(member, depth + 2);
      }
    }
  };

  for (const root of roots) {
    if (root.archivedAt !== null) continue;
    if (environmentId !== undefined && root.environmentId !== environmentId) continue;
    const rootKey = threadKeyOf(root);
    if (visibleByKey.has(rootKey)) continue;
    visibleByKey.set(rootKey, root);
    visitGroups(root, 0);
  }

  return visibleByKey;
}

/** Top-level chat whose group tree contains `threadKey` (itself when top level). */
export function sidebarRootThreadKey(
  index: SidebarThreadGroupIndex,
  threadKey: string | null,
): string | null {
  if (!threadKey || !index.nestedThreadKeys.has(threadKey)) return threadKey;
  let current = threadKey;
  for (let depth = 0; depth < MAX_THREAD_GROUP_DEPTH; depth += 1) {
    const owner = index.parentGroupByMemberKey.get(current)?.ownerKey;
    if (!owner) return current;
    current = owner;
  }
  return current;
}
