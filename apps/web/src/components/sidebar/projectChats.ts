import { scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";
import type { EnvironmentId } from "@cafecode/contracts";
import type { SidebarThreadSortOrder } from "@cafecode/contracts/settings";
import { chatIsWorking } from "../../lib/threadWork";
import type { ComposerThreadDraftState } from "../../composerDraftStore";
import { sortThreads } from "../../lib/threadSort";
import type { SidebarThreadSummary } from "../../types";
import type { ScheduledFollowupPresenceByEnvironment } from "../chat/scheduledFollowupPresence";
import { hasUnseenCompletion } from "../Sidebar.logic";
import {
  collectSidebarThreadsWithGroupDescendants,
  type SidebarThreadGroupIndex,
} from "./threadGroups.logic";

export const DAY_MS = 86_400_000;
export const MIN_RECENT_PROJECT_CHATS = 20;
export const RECENT_CHAT_HOURS = 48;
const RECENT_MS = RECENT_CHAT_HOURS * 3_600_000;

export function chatKey(thread: Pick<SidebarThreadSummary, "environmentId" | "id">) {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

export function chatNeedsAttention(
  thread: SidebarThreadSummary,
  lastVisitedAt: string | undefined,
) {
  return (
    thread.hasPendingUserInput ||
    thread.hasPendingApprovals ||
    thread.hasActionableProposedPlan ||
    (!!thread.latestTurn?.completedAt && hasUnseenCompletion({ ...thread, lastVisitedAt }))
  );
}

export function hasUnsentContent(draft: ComposerThreadDraftState | undefined) {
  return (
    !!draft &&
    (draft.prompt.length > 0 ||
      draft.images.length > 0 ||
      draft.files.length > 0 ||
      draft.persistedAttachments.length > 0 ||
      draft.queueEditingItemId !== undefined ||
      draft.axiomCommand !== undefined)
  );
}

export function lastChatUse(thread: SidebarThreadSummary, openedAt?: string): number {
  // Metadata churn, including renaming or archiving, is not a user interaction.
  const turn = thread.latestTurn;
  let at = Date.parse(thread.createdAt);
  for (const timestamp of [
    thread.latestUserMessageAt,
    turn?.requestedAt,
    turn?.startedAt,
    turn?.completedAt,
    openedAt,
  ]) {
    if (timestamp) at = Math.max(at, Date.parse(timestamp));
  }
  return Number.isFinite(at) ? at : Infinity;
}

interface NavigationState {
  readonly pins: ReadonlySet<string>;
  readonly opened: Readonly<Record<string, string>>;
  readonly visits: Readonly<Record<string, string>>;
  readonly drafts: ReadonlySet<string>;
  readonly scheduled: ScheduledFollowupPresenceByEnvironment;
  readonly activeKey: string | null;
}

export interface OlderChat {
  readonly thread: SidebarThreadSummary;
  readonly key: string;
  readonly lastUsed: number;
}

export interface ProjectChatList {
  readonly recent: readonly SidebarThreadSummary[];
  readonly preview: readonly SidebarThreadSummary[];
  readonly older: readonly OlderChat[];
}
export const EMPTY_PROJECT_CHATS: ProjectChatList = { recent: [], preview: [], older: [] };

export function buildProjectChatLists(input: {
  readonly threadsByProjectKey: ReadonlyMap<string, readonly SidebarThreadSummary[]>;
  readonly environmentId: EnvironmentId | null;
  readonly groupIndex: SidebarThreadGroupIndex;
  readonly previewCount: number;
  readonly sortOrder: SidebarThreadSortOrder;
  readonly now: number;
  readonly navigation: NavigationState;
}) {
  const { navigation, groupIndex } = input;
  const lists = new Map<string, ProjectChatList>();
  let nextExpiry = Infinity;
  for (const [project, threads] of input.threadsByProjectKey) {
    const roots: OlderChat[] = [];
    const protectedKeys = new Set<string>();
    const pinned = new Set<string>();
    const priority = new Set<string>();
    for (const thread of threads) {
      const key = chatKey(thread);
      if (
        thread.archivedAt !== null ||
        thread.environmentId !== input.environmentId ||
        groupIndex.nestedThreadKeys.has(key)
      )
        continue;
      // A group travels with its owner. Check every descendant, including workers
      // belonging to a different folder, before hiding the top-level row.
      const family = groupIndex.groupsByOwnerKey.has(key)
        ? collectSidebarThreadsWithGroupDescendants(groupIndex, [thread])
        : [thread];
      let lastUsed = -Infinity;
      for (const member of family) {
        const memberKey = chatKey(member);
        lastUsed = Math.max(lastUsed, lastChatUse(member, navigation.opened[memberKey]));
        if (navigation.pins.has(memberKey)) pinned.add(key);
        const working = chatIsWorking(member);
        if ((member === thread && working) || navigation.activeKey === memberKey) priority.add(key);
        if (
          working ||
          navigation.activeKey === memberKey ||
          chatNeedsAttention(member, navigation.visits[memberKey]) ||
          navigation.scheduled[member.environmentId]?.[member.id] !== undefined ||
          navigation.drafts.has(memberKey)
        )
          protectedKeys.add(key);
      }
      roots.push({ key, thread, lastUsed });
    }
    // Rank by actual use before display ordering. Old pins and long-running
    // agents never displace any of the most recent twenty chats.
    roots.sort((a, b) => b.lastUsed - a.lastUsed || b.key.localeCompare(a.key));
    const older: OlderChat[] = [];
    const recentThreads: SidebarThreadSummary[] = [];
    for (const [index, row] of roots.entries()) {
      if (
        index >= MIN_RECENT_PROJECT_CHATS &&
        !protectedKeys.has(row.key) &&
        !pinned.has(row.key)
      ) {
        const expires = row.lastUsed + RECENT_MS + 1;
        if (expires <= input.now) {
          older.push(row);
          continue;
        }
        nextExpiry = Math.min(nextExpiry, expires);
      }
      recentThreads.push(row.thread);
    }
    const sorted = sortThreads(recentThreads, input.sortOrder);
    const first: SidebarThreadSummary[] = [],
      working: SidebarThreadSummary[] = [],
      rest: SidebarThreadSummary[] = [];
    for (const thread of sorted) {
      const key = chatKey(thread);
      if (pinned.has(key)) first.push(thread);
      else if (chatIsWorking(thread)) working.push(thread);
      else rest.push(thread);
    }
    const recent = [...first, ...working, ...rest];
    const required = new Set([...pinned, ...priority]);
    for (const thread of recent) {
      if (required.size >= input.previewCount) break;
      required.add(chatKey(thread));
    }
    const preview = recent.filter((thread) => required.has(chatKey(thread)));
    lists.set(project, { recent, preview, older });
  }
  return { lists, nextExpiry };
}

export function canCleanUpChat(row: OlderChat, cutoff: number) {
  const { thread } = row;
  // Explicit archive on a group cascades. Never offer one checkbox for a
  // subtree, or for a member whose owner may be absent from this snapshot.
  return (
    row.lastUsed <= cutoff &&
    !thread.groupId &&
    !thread.ownedGroups?.length &&
    thread.latestTurn?.state === "completed" &&
    !!thread.latestTurn.completedAt
  );
}
