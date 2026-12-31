import { scopedThreadKey } from "@cafecode/client-runtime";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";
import { useCallback } from "react";
import { getClientSettings, useSettings } from "~/hooks/useSettings";
import { useUiLocale } from "~/i18n";

import { deskTabKey, deskVisibleTarget, type DeskState } from "../../deskModel";
import { useDeskStore } from "../../deskStore";
import type { ThreadRouteTarget } from "../../threadRoutes";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Tab pins belong to the local layout. The existing Pin chat action remains
 * an independent favorite, including when a child has no layout entry. */
export function subagentTabMenuItem(desk: DeskState, key: string, uiLocale: UiLocale) {
  return desk.pinnedSubagentKeys?.includes(key)
    ? { id: "unpin-tab", label: uiText("Unpin from tab bar", undefined, undefined, uiLocale) }
    : { id: "pin-tab", label: uiText("Pin to tab bar", undefined, undefined, uiLocale) };
}

export function useOpenDeskSidebarChat(
  onNavigate: (target: ThreadRouteTarget) => void,
  nestedThreadKeys: ReadonlySet<string>,
) {
  const uiLocale = useUiLocale();
  const behavior = useSettings((settings) => settings.subagentTabBehavior);
  return useCallback(
    (target: ThreadRouteTarget, preview = true, groupId?: string) => {
      const store = useDeskStore.getState();
      const subagent =
        target.kind === "server" && nestedThreadKeys.has(scopedThreadKey(target.threadRef));
      const pin = subagent && !preview && store.openPolicy === "tabs";
      store.dispatch({
        type: "open",
        target,
        ...(subagent
          ? { subagent: pin ? "pin" : behavior }
          : { preview: preview && getClientSettings().chatClickBehavior === "preview" }),
        ...(groupId !== undefined ? { groupId } : {}),
      });
      const desk = useDeskStore.getState().desk;
      const visible = deskVisibleTarget(desk, desk.groups[desk.activeGroupId]);
      const key = deskTabKey(target);
      if (
        !visible ||
        deskTabKey(visible) !== key ||
        (pin && !desk.pinnedSubagentKeys?.includes(key))
      ) {
        // The reducer owns pane selection and admission. A refused open must
        // not move focus or let a sidebar route write bypass that decision.
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: uiText("Could not open chat", undefined, undefined, uiLocale),
            description: uiText("Close an open tab and try again.", undefined, undefined, uiLocale),
          }),
        );
        return;
      }
      onNavigate(target);
    },
    [behavior, nestedThreadKeys, onNavigate, uiLocale],
  );
}
