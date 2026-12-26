import { usePluginLayout } from "../renderPlugins/useRenderSlot";
import { useIsMobile } from "../hooks/useMediaQuery";
import { useEffect, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";

import { BehaviorWorkspaceArea } from "../behaviorPlugins/BehaviorWorkspaceArea";
import ThreadSidebar from "./Sidebar";
import { Sidebar, SidebarProvider, SidebarRail } from "./ui/sidebar";
import {
  clearShortcutModifierState,
  syncShortcutModifierStateFromKeyboardEvent,
} from "../shortcutModifierState";
import { useDeskStore } from "../deskStore";
import { useUiStateStore } from "../uiStateStore";
import { useSettings } from "../hooks/useSettings";
import { useDesktopAppIconSync } from "../appIconState";
import { cn } from "../lib/utils";

const THREAD_SIDEBAR_WIDTH_STORAGE_KEY = "chat_thread_sidebar_width";
const THREAD_SIDEBAR_MIN_WIDTH = 13 * 16;
const THREAD_MAIN_CONTENT_MIN_WIDTH = 40 * 16;
export function AppSidebarLayout({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const layout = usePluginLayout();
  const side = useIsMobile() ? "left" : (layout.sidebar ?? "left");
  const focused = useDeskStore((state) => state.focusedThread !== null);
  const hideOnFocus = useSettings((settings) => settings.focusHideSidebar);
  const navigationSidebarOpen = useUiStateStore((state) => state.navigationSidebarOpen);
  const setNavigationSidebarOpen = useUiStateStore((state) => state.setNavigationSidebarOpen);

  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      syncShortcutModifierStateFromKeyboardEvent(event);
    };
    const onWindowKeyUp = (event: KeyboardEvent) => {
      syncShortcutModifierStateFromKeyboardEvent(event);
    };
    const onWindowBlur = () => {
      clearShortcutModifierState();
    };

    window.addEventListener("keydown", onWindowKeyDown, true);
    window.addEventListener("keyup", onWindowKeyUp, true);
    window.addEventListener("blur", onWindowBlur);

    return () => {
      window.removeEventListener("keydown", onWindowKeyDown, true);
      window.removeEventListener("keyup", onWindowKeyUp, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, []);

  useEffect(() => {
    const onMenuAction = window.desktopBridge?.onMenuAction;
    if (typeof onMenuAction !== "function") {
      return;
    }

    const unsubscribe = onMenuAction((action) => {
      if (action === "open-settings") {
        void navigate({ to: "/settings" });
      }
    });

    return () => {
      unsubscribe?.();
    };
  }, [navigate]);

  // Seats the sidebar picture in a soft glow of its own colour (index.css, sidebarGlow.ts).
  const showSidebarImage = useSettings((settings) => settings.showSidebarMascot);
  // Desktop only: recolor the Dock/taskbar icon with the accent color and theme.
  useDesktopAppIconSync();

  return (
    <SidebarProvider
      className="h-[var(--app-dvh,100dvh)]! min-h-0!"
      temporary={focused}
      open={focused && hideOnFocus ? false : navigationSidebarOpen}
      onOpenChange={setNavigationSidebarOpen}
    >
      <Sidebar
        side={side}
        collapsible="offcanvas"
        className={cn(
          "cafe-thread-sidebar border-border bg-card text-foreground",
          side === "right" ? "border-l" : "border-r",
          showSidebarImage && "cafe-thread-sidebar--image",
        )}
        resizable={{
          minWidth: THREAD_SIDEBAR_MIN_WIDTH,
          shouldAcceptWidth: ({ nextWidth, wrapper }) =>
            wrapper.clientWidth - nextWidth >= THREAD_MAIN_CONTENT_MIN_WIDTH,
          storageKey: THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
        }}
      >
        <ThreadSidebar />
        <SidebarRail />
      </Sidebar>
      <BehaviorWorkspaceArea>{children}</BehaviorWorkspaceArea>
    </SidebarProvider>
  );
}
