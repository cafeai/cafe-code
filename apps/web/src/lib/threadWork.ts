import { isLiveWorkRuntimeCurrent } from "@cafecode/shared/liveWork";

import type { SidebarThreadSummary } from "../types";

/** Live shell evidence, including work that outlasts the root turn. */
export function hasActiveThreadWork(thread: SidebarThreadSummary | undefined): boolean {
  if (!thread) return false;
  return thread.hasPendingApprovals || thread.hasPendingUserInput || chatIsWorking(thread);
}

/** Running work can survive the root turn or begin before a turn ID is announced. */
export function chatIsWorking(
  thread: Pick<SidebarThreadSummary, "session" | "liveWork" | "latestTurn">,
): boolean {
  const { session, latestTurn, liveWork } = thread;
  return (
    session?.status === "running" ||
    session?.status === "connecting" ||
    session?.orchestrationStatus === "starting" ||
    session?.orchestrationStatus === "running" ||
    session?.activeTurnId != null ||
    latestTurn?.state === "running" ||
    Boolean(
      liveWork &&
      isLiveWorkRuntimeCurrent(liveWork.runtimeId, session) &&
      (liveWork.taskCount + liveWork.agentCount > 0 ||
        liveWork.unconfirmedAgentIds?.length ||
        liveWork.unconfirmedAgentIdsTruncated),
    )
  );
}
