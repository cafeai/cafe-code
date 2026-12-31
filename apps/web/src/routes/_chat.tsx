import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";
import { useEffect } from "react";

import { getClientSettings } from "~/hooks/useSettings";
import { useDeskStore } from "../deskStore";
import { deskVisibleTarget } from "../deskModel";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { startNewLocalThreadFromContext } from "../lib/chatThreadActions";
import { resolveShortcutCommand } from "../keybindings";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useDeviceKeybindings } from "~/hooks/deviceKeybindingsState";
import DeskWorkspace from "../components/desk/DeskWorkspace";
import { ChatPaneRuntimeProvider } from "../chatPaneContext";
import { VisualizationViewerProvider } from "../components/visualizations/VisualizationViewerProvider";

function ChatRouteGlobalShortcuts() {
  const clearSelection = useThreadSelectionStore((state) => state.clearSelection);
  const selectedThreadKeysSize = useThreadSelectionStore((state) => state.selectedThreadKeys.size);
  const {
    activeDraftThread,
    activeThread,
    defaultProjectRef,
    handleNewThread,
    handleNewStandaloneChat,
  } = useHandleNewThread();
  const keybindings = useDeviceKeybindings();

  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const command = resolveShortcutCommand(event, keybindings, {
        context: {},
      });

      if (useCommandPaletteStore.getState().open) {
        return;
      }

      if (event.key === "Escape" && selectedThreadKeysSize > 0) {
        event.preventDefault();
        clearSelection();
        return;
      }

      if (command === "chat.focus" && !event.isComposing && getClientSettings().deskEnabled) {
        const { desk, focusedThread, focusThread, activeDraftId } = useDeskStore.getState();
        const target = deskVisibleTarget(desk, desk.groups[desk.activeGroupId]);
        if (
          desk.sidebarMode !== "desk" ||
          (!focusedThread && (activeDraftId || target?.kind !== "server"))
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat)
          focusThread(!focusedThread && target?.kind === "server" ? target.threadRef : null);
        return;
      }

      if (command === "chat.newLocal") {
        event.preventDefault();
        event.stopPropagation();
        void startNewLocalThreadFromContext({
          activeDraftThread,
          activeThread,
          defaultProjectRef,
          handleNewThread,
        });
        return;
      }

      if (command === "chat.new") {
        event.preventDefault();
        event.stopPropagation();
        void handleNewStandaloneChat();
      }
    };

    window.addEventListener("keydown", onWindowKeyDown);
    return () => {
      window.removeEventListener("keydown", onWindowKeyDown);
    };
  }, [
    activeDraftThread,
    activeThread,
    clearSelection,
    handleNewThread,
    handleNewStandaloneChat,
    keybindings,
    defaultProjectRef,
    selectedThreadKeysSize,
  ]);

  return null;
}

function ChatRouteLayout() {
  return (
    <ChatPaneRuntimeProvider>
      <VisualizationViewerProvider>
        <ChatRouteGlobalShortcuts />
        <Outlet />
        <DeskWorkspace />
      </VisualizationViewerProvider>
    </ChatPaneRuntimeProvider>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: async ({ context }) => {
    if (context.authGateState.status !== "authenticated") {
      throw redirect({ to: "/pair", replace: true });
    }
  },
  component: ChatRouteLayout,
});
