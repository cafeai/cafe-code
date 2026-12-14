import { useUiPresentation } from "~/i18n";
import { scopeThreadRef, scopedThreadKey } from "@cafecode/client-runtime";
import { useScheduledFollowUpAt } from "./chat/scheduledFollowupPresence";
import { resolveThreadStatusPill } from "./Sidebar.logic";
import type { SidebarThreadSummary } from "../types";
import { ThreadStatusLabel } from "./ThreadStatusLabel";
import { useUiStateStore } from "../uiStateStore";

// The shared status dot and label live in a dependency-light module; they are
// re-exported here for existing callers.
export { ThreadStatusDot, ThreadStatusLabel, ThreadStatusLabelView } from "./ThreadStatusLabel";

/**
 * Non-interactive leading status icon for a thread row in compact contexts
 * like the command palette. Matches the sidebar's leading status dot.
 */
export function ThreadRowLeadingStatus({ thread }: { thread: SidebarThreadSummary }) {
  useUiPresentation(UI_PRESENTATION_SOURCES);
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const lastVisitedAt = useUiStateStore(
    (state) => state.threadLastVisitedAtById[scopedThreadKey(threadRef)],
  );
  const scheduledFollowUpAt = useScheduledFollowUpAt(thread.environmentId, thread.id);
  const threadStatus = resolveThreadStatusPill({
    thread: {
      ...thread,
      lastVisitedAt,
      scheduledFollowUpAt,
    },
  });

  if (!threadStatus) {
    return null;
  }

  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      <ThreadStatusLabel status={threadStatus} />
    </span>
  );
}

export function ThreadRowTrailingStatus(_props: { thread: SidebarThreadSummary }) {
  return null;
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = {};
