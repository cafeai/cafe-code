import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useUiStateStore } from "../../uiStateStore";
import { useScheduledFollowupPresenceByEnvironment } from "../chat/scheduledFollowupPresence";
import { buildProjectChatLists, hasUnsentContent } from "./projectChats";

/** One projection and one expiry timer for rows, keyboard navigation and
 * selection. No timers per chat, and no subscription to transcript data. */
export function useProjectChatLists({
  threadsByProjectKey,
  environmentId,
  groupIndex,
  previewCount,
  sortOrder,
  activeKey,
}: Omit<Parameters<typeof buildProjectChatLists>[0], "navigation" | "now"> & {
  activeKey: string | null;
}) {
  const pins = useUiStateStore((s) => s.pinnedThreadKeys);
  const opened = useUiStateStore((s) => s.threadLastOpenedAtById);
  const visits = useUiStateStore((s) => s.threadLastVisitedAtById);
  const draftKeys = useComposerDraftStore(
    useShallow((s) =>
      Object.keys(s.draftsByThreadKey).filter((key) => hasUnsentContent(s.draftsByThreadKey[key])),
    ),
  );
  const scheduled = useScheduledFollowupPresenceByEnvironment(environmentId ? [environmentId] : []);
  const [now, setNow] = useState(Date.now);
  const { lists, nextExpiry } = useMemo(() => {
    return buildProjectChatLists({
      threadsByProjectKey,
      environmentId,
      groupIndex,
      previewCount,
      sortOrder,
      now,
      navigation: { pins, opened, visits, drafts: new Set(draftKeys), scheduled, activeKey },
    });
  }, [
    threadsByProjectKey,
    environmentId,
    groupIndex,
    previewCount,
    sortOrder,
    pins,
    opened,
    visits,
    draftKeys,
    scheduled,
    activeKey,
    now,
  ]);
  useEffect(() => {
    if (!Number.isFinite(nextExpiry) || nextExpiry <= now) return;
    const refresh = () => setNow(Date.now());
    const onResume = () => {
      if (!document.hidden && Date.now() >= nextExpiry) refresh();
    };
    // Clamp for skewed server clocks and re-evaluate after a sleeping laptop resumes.
    const handle = window.setTimeout(
      refresh,
      Math.max(1, Math.min(2_147_483_647, nextExpiry - Date.now())),
    );
    document.addEventListener("visibilitychange", onResume);
    return () => {
      window.clearTimeout(handle);
      document.removeEventListener("visibilitychange", onResume);
    };
  }, [nextExpiry, now]);
  return lists;
}
