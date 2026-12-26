import type { EnvironmentId, ScopedThreadRef } from "@cafecode/contracts";
import { useMemo, type RefCallback } from "react";
import { create } from "zustand";
import { deskTabKey } from "../../deskModel";

// A tap can precede route commit, Desk selection, or mounting the mobile drawer.
// Keep only the latest request in memory. A second tap on the same chat is new.
const usePendingReveal = create<{ target: ScopedThreadRef | null }>(() => ({ target: null }));

export function requestNotificationReveal(threadRef: ScopedThreadRef) {
  usePendingReveal.setState({ target: { ...threadRef } });
}

export function cancelOtherNotificationReveals(activeRouteKey: string | null) {
  const { target } = usePendingReveal.getState();
  if (target && deskTabKey({ kind: "server", threadRef: target }) !== activeRouteKey) {
    usePendingReveal.setState({ target: null });
  }
}

export function useNotificationRowRef({
  route,
  workspace,
  openSidebar,
}: {
  route: ScopedThreadRef | null;
  workspace: EnvironmentId | null;
  openSidebar: ((open: boolean) => void) | undefined;
}): RefCallback<HTMLLIElement> | undefined {
  const target = usePendingReveal((state) =>
    state.target &&
    state.target.environmentId === workspace &&
    state.target.environmentId === route?.environmentId &&
    state.target.threadId === route.threadId
      ? state.target
      : null,
  );
  return useMemo(() => {
    if (!target) return undefined;
    return (row: HTMLLIElement | null) => {
      if (!row || usePendingReveal.getState().target !== target) return;
      const viewport = row.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
      if (!viewport) return;
      // Scroll only the chat list. The browser clamps at either end without
      // moving the outer page, changing keyboard focus or animating the jump.
      const item = row.getBoundingClientRect();
      const bounds = viewport.getBoundingClientRect();
      viewport.scrollTop += (item.top + item.bottom - bounds.top - bounds.bottom) / 2;
      usePendingReveal.setState({ target: null });
      openSidebar?.(true);
    };
  }, [target, openSidebar]);
}
