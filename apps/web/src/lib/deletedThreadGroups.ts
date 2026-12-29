import {
  MAX_THREAD_GROUP_DEPTH,
  type EnvironmentId,
  type OrchestrationDeletedThreadGroup,
  type OrchestrationShellSnapshot,
  type OrchestrationThreadShell,
  type ThreadId,
} from "@cafecode/contracts";

// Give individual and group removals the same Undo window. Base UI pauses
// the timeout while the pointer is over the toast.
export const THREAD_REMOVAL_UNDO_TOAST_MS = 8_000;

/**
 * One Trash entry per deleted agent-created group. The server remains
 * authoritative for both restoration and permanent deletion.
 */
export interface DeletedThreadGroupEntry {
  readonly environmentId: EnvironmentId;
  readonly group: OrchestrationDeletedThreadGroup;
  /** Every chat in the group's deleted subtree, for permanent cleanup. */
  readonly threadIds: readonly ThreadId[];
  readonly nestedGroupCount: number;
}

/**
 * A restore and re-delete can share a timestamp. Every member and nested
 * group must match the original Trash command as well. Only older snapshots
 * with no command ID on either side fall back to comparing the time alone.
 */
function sameDeletionBatch(
  root: OrchestrationDeletedThreadGroup,
  candidate: Pick<OrchestrationThreadShell, "deletedAt" | "deletionId">,
) {
  return (
    candidate.deletedAt === root.deletedAt &&
    (candidate.deletionId ?? undefined) === root.deletionId
  );
}

export function collectDeletedThreadGroupEntries(
  snapshots: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly snapshot: OrchestrationShellSnapshot;
  }>,
): DeletedThreadGroupEntry[] {
  const entries: DeletedThreadGroupEntry[] = [];
  for (const { environmentId, snapshot } of snapshots) {
    const groups = snapshot.deletedThreadGroups ?? [];
    if (groups.length === 0) continue;
    const ownerOf = new Set(groups.map((group) => group.ownerThreadId));
    for (const root of groups) {
      // A group nested beneath another deleted group of the same batch is
      // reachable from that entry instead of being listed separately.
      const parentInBatch = snapshot.threads.some(
        (thread) =>
          thread.id === root.ownerThreadId &&
          sameDeletionBatch(root, thread) &&
          groups.some((group) => group.id === thread.groupId && sameDeletionBatch(root, group)),
      );
      if (parentInBatch) continue;
      const groupIds = new Set([root.id]);
      const threadIds: ThreadId[] = [];
      const seen = new Set<string>();
      let nestedGroupCount = 0;
      let frontier = [root.id] as string[];
      for (let depth = 0; depth <= MAX_THREAD_GROUP_DEPTH && frontier.length > 0; depth += 1) {
        const next: string[] = [];
        for (const thread of snapshot.threads) {
          if (
            !thread.groupId ||
            !frontier.includes(thread.groupId) ||
            !sameDeletionBatch(root, thread) ||
            seen.has(thread.id)
          )
            continue;
          seen.add(thread.id);
          threadIds.push(thread.id);
          if (!ownerOf.has(thread.id)) continue;
          for (const group of groups) {
            if (
              group.ownerThreadId === thread.id &&
              sameDeletionBatch(root, group) &&
              !groupIds.has(group.id)
            ) {
              groupIds.add(group.id);
              nestedGroupCount += 1;
              next.push(group.id);
            }
          }
        }
        frontier = next;
      }
      if (threadIds.length > 0)
        entries.push({ environmentId, group: root, threadIds, nestedGroupCount });
    }
  }
  return entries;
}
