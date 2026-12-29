/**
 * Pure group/containment traversal for the orchestration decider.
 *
 * Hierarchy: thread → owned group → member thread → owned group → …
 * Traversal is bounded by MAX_THREAD_GROUP_DEPTH and a visited set, so a
 * corrupted cycle can never loop. These helpers decide organisation only;
 * they never grant permission, native ownership or retry authority.
 */
import {
  MAX_THREAD_GROUP_DEPTH,
  type CommandId,
  type OrchestrationReadModel,
  type OrchestrationThread,
  type OrchestrationThreadGroup,
  type ThreadGroupId,
  type ThreadId,
} from "@cafecode/contracts";

export function threadGroups(readModel: OrchestrationReadModel) {
  return readModel.threadGroups ?? [];
}

export function findThreadGroup(
  readModel: OrchestrationReadModel,
  groupId: ThreadGroupId,
): OrchestrationThreadGroup | undefined {
  return threadGroups(readModel).find((group) => group.id === groupId);
}

export function liveGroupsOwnedBy(readModel: OrchestrationReadModel, ownerThreadId: ThreadId) {
  return threadGroups(readModel).filter(
    (group) => group.ownerThreadId === ownerThreadId && group.deletedAt === null,
  );
}

/**
 * Validate a prospective group or membership against the complete live path.
 * Depth starts at one for a top-level owner. A missing or archived ancestor
 * cannot be treated as the root of a new tree, even for a late launch call.
 */
export function activeThreadGroupDepth(
  readModel: OrchestrationReadModel,
  group: OrchestrationThreadGroup,
): number | null {
  const visited = new Set<string>();
  let depth = 1;
  let current = group;
  while (depth <= MAX_THREAD_GROUP_DEPTH) {
    if (current.deletedAt !== null || visited.has(current.id)) return null;
    visited.add(current.id);
    const owner = readModel.threads.find((thread) => thread.id === current.ownerThreadId);
    if (!owner || owner.deletedAt !== null || owner.archivedAt !== null) return null;
    if (!owner.groupId) return depth;
    const parent = findThreadGroup(readModel, owner.groupId);
    if (!parent) return null;
    current = parent;
    depth += 1;
  }
  return depth;
}

/**
 * Validate a membership edit against the serialized command model. Include
 * retained deleted/archived descendants in the height check: restoring them
 * later must not introduce a cycle or exceed the traversal bound. A move does
 * not change any group's owner, any descendant's membership or execution state.
 */
export function threadGroupMoveError(
  readModel: OrchestrationReadModel,
  thread: OrchestrationThread,
  groupId: ThreadGroupId | null,
): string | undefined {
  if (thread.deletedAt !== null || thread.archivedAt !== null) {
    return "Restore and unarchive this chat before changing its group.";
  }
  const groups = threadGroups(readModel);
  const groupsById = new Map(groups.map((group) => [group.id, group]));
  const threadsById = new Map(readModel.threads.map((entry) => [entry.id, entry]));
  const depthError = `Groups can be nested at most ${MAX_THREAD_GROUP_DEPTH} levels deep.`;
  const cycleError = "A chat cannot move into its own group or a descendant's group.";
  const seenAncestors = new Set<ThreadGroupId>();
  let destinationDepth = 0;
  let ancestorId = groupId;
  while (ancestorId !== null) {
    if (seenAncestors.has(ancestorId)) return "The destination group has cyclic containment.";
    seenAncestors.add(ancestorId);
    const ancestor = groupsById.get(ancestorId);
    const owner = ancestor ? threadsById.get(ancestor.ownerThreadId) : undefined;
    if (!ancestor || ancestor.deletedAt !== null || !owner || owner.deletedAt !== null) {
      return "The destination group or its parent is unavailable; restore the parent/group first.";
    }
    if (owner.archivedAt !== null) return "Unarchive the destination's parent chats first.";
    if (owner.id === thread.id) return cycleError;
    destinationDepth += 1;
    if (destinationDepth > MAX_THREAD_GROUP_DEPTH) return depthError;
    ancestorId = owner.groupId ?? null;
  }

  const ownedGroups = new Map<ThreadId, OrchestrationThreadGroup[]>();
  const members = new Map<ThreadGroupId, OrchestrationThread[]>();
  for (const group of groups) {
    const owned = ownedGroups.get(group.ownerThreadId) ?? [];
    owned.push(group);
    ownedGroups.set(group.ownerThreadId, owned);
  }
  for (const member of readModel.threads) {
    // This is the proposed tree: the moving thread leaves its old group.
    if (member.id === thread.id || !member.groupId) continue;
    const entries = members.get(member.groupId) ?? [];
    entries.push(member);
    members.set(member.groupId, entries);
  }
  const seenGroups = new Set<ThreadGroupId>();
  const seenThreads = new Set<ThreadId>([thread.id]);
  let frontier = [thread.id];
  let depth = destinationDepth;
  while (frontier.length > 0) {
    depth += 1;
    const next: ThreadId[] = [];
    for (const ownerId of frontier) {
      for (const group of ownedGroups.get(ownerId) ?? []) {
        if (seenGroups.has(group.id)) return cycleError;
        seenGroups.add(group.id);
        if (depth > MAX_THREAD_GROUP_DEPTH) return depthError;
        for (const member of members.get(group.id) ?? []) {
          if (seenThreads.has(member.id)) return cycleError;
          seenThreads.add(member.id);
          next.push(member.id);
        }
      }
    }
    frontier = next;
  }
  return undefined;
}

export interface ContainmentClosure {
  readonly groups: ReadonlyArray<OrchestrationThreadGroup>;
  readonly threads: ReadonlyArray<OrchestrationThread>;
}

/**
 * Every live group reachable downward from the roots, and every member of
 * those groups selected by `includeThread`. Members' own live groups join the
 * closure, so nested delegation is covered. Roots themselves are included.
 */
function collectDownward(
  readModel: OrchestrationReadModel,
  rootGroups: ReadonlyArray<OrchestrationThreadGroup>,
  includeGroup: (group: OrchestrationThreadGroup) => boolean,
  includeThread: (thread: OrchestrationThread) => boolean,
): ContainmentClosure {
  const groups: OrchestrationThreadGroup[] = [];
  const threads: OrchestrationThread[] = [];
  const seenGroups = new Set<string>();
  const seenThreads = new Set<string>();
  let frontier = rootGroups.filter(includeGroup);
  if (frontier.length === 0) return { groups, threads };
  // Sidebar reviews can run repeatedly. Index each model once per traversal
  // instead of scanning every chat for every group and vice versa. Map.groupBy
  // preserves model order within each bucket, including the parent-first
  // ordering that callers reverse for child-first permanent deletion.
  const members = Map.groupBy(readModel.threads, (thread) => thread.groupId);
  const ownedGroups = Map.groupBy(threadGroups(readModel), (group) => group.ownerThreadId);
  for (let level = 0; level < MAX_THREAD_GROUP_DEPTH + 1 && frontier.length > 0; level += 1) {
    const next: OrchestrationThreadGroup[] = [];
    for (const group of frontier) {
      if (seenGroups.has(group.id)) continue;
      seenGroups.add(group.id);
      groups.push(group);
      for (const thread of members.get(group.id) ?? []) {
        if (seenThreads.has(thread.id)) continue;
        if (!includeThread(thread)) continue;
        seenThreads.add(thread.id);
        threads.push(thread);
        for (const owned of ownedGroups.get(thread.id) ?? []) {
          if (includeGroup(owned)) next.push(owned);
        }
      }
    }
    frontier = next;
  }
  return { groups, threads };
}

/** Live groups and non-deleted members beneath the given live roots. */
export function collectDeletionClosure(
  readModel: OrchestrationReadModel,
  rootGroups: ReadonlyArray<OrchestrationThreadGroup>,
): ContainmentClosure {
  return collectDownward(
    readModel,
    rootGroups,
    (group) => group.deletedAt === null,
    (thread) => thread.deletedAt === null,
  );
}

/**
 * A permanent group purge removes only a deleted shell. An attached member
 * must already be independently in Trash to survive as a top-level chat.
 * Match the group as well as the batch: a parent cascade can assign sibling
 * groups and their members the very same deletion ID.
 */
export function purgableThreadGroup(
  readModel: OrchestrationReadModel,
  groupId: ThreadGroupId,
  deletionId: CommandId,
): OrchestrationThreadGroup | undefined {
  const group = findThreadGroup(readModel, groupId);
  if (!group || group.deletedAt === null || group.deletionId !== deletionId) return undefined;
  for (const member of readModel.threads) {
    if (member.groupId !== groupId) continue;
    if (
      member.id === group.ownerThreadId ||
      member.deletedAt === null ||
      !member.deletionId ||
      member.deletionId === deletionId
    )
      return undefined;
  }
  return group;
}

/**
 * Restore is bounded twice: only rows reachable downward from the chosen
 * roots, and only rows still carrying the exact deletion incarnation. A
 * sibling group deleted by the same parent cascade is not reachable from a
 * different root; a member restored and then deleted again later carries a
 * newer deletion ID.
 */
export function collectRestoreClosure(
  readModel: OrchestrationReadModel,
  rootGroups: ReadonlyArray<OrchestrationThreadGroup>,
  deletionId: CommandId,
): ContainmentClosure {
  return collectDownward(
    readModel,
    rootGroups,
    (group) => group.deletedAt !== null && group.deletionId === deletionId,
    (thread) => thread.deletedAt !== null && thread.deletionId === deletionId,
  );
}

/** Non-archived members beneath an owner's live groups (archive cascade). */
export function collectArchiveClosure(
  readModel: OrchestrationReadModel,
  ownerThreadId: ThreadId,
): ContainmentClosure {
  return collectDownward(
    readModel,
    liveGroupsOwnedBy(readModel, ownerThreadId),
    (group) => group.deletedAt === null,
    (thread) => thread.deletedAt === null,
  );
}

export function normalizedGroupTitle(title: string) {
  return title.trim().toLocaleLowerCase("en-US");
}
