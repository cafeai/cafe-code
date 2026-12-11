import { useUiLocale } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { SettingsIcon } from "lucide-react";
import { memo, type ReactNode } from "react";

import unicornSilhouetteUrl from "../assets/twemoji-unicorn.svg";
import { cn } from "../lib/utils";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "./ui/sidebar";

interface SidebarFooterNavigationProps {
  readonly atriumEnabled: boolean;
  readonly atriumOpen: boolean;
  readonly settingsActive: boolean;
  readonly onOpenAtrium: () => void;
  readonly onOpenSettings: () => void;
  readonly settingsTrailing?: ReactNode;
}

/**
 * Keeps the app-level destinations together at the bottom of the sidebar.
 * Atrium deliberately precedes Settings so the work overview is available
 * without consuming the already crowded per-thread header. Archive and Trash
 * live in Settings → Chat history.
 */
export const SidebarFooterNavigation = memo(function SidebarFooterNavigation({
  atriumEnabled,
  atriumOpen,
  settingsActive,
  onOpenAtrium,
  onOpenSettings,
  settingsTrailing,
}: SidebarFooterNavigationProps) {
  const uiLocale = useUiLocale();

  const menuButtonClassName =
    "min-w-0 flex-1 select-none gap-2 px-2 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground";

  return (
    <SidebarMenu>
      {atriumEnabled && (
        <SidebarMenuItem className="flex w-full items-center gap-1">
          <SidebarMenuButton
            size="sm"
            className={cn(menuButtonClassName, atriumOpen && "bg-accent text-foreground")}
            aria-expanded={atriumOpen}
            aria-haspopup="dialog"
            data-cafe-task-atrium-sidebar-button="true"
            onClick={onOpenAtrium}
          >
            <span
              aria-hidden="true"
              className="size-3.5 shrink-0 bg-current"
              data-cafe-task-atrium-unicorn-icon="true"
              // The source graphic supplies only the alpha mask. Painting it
              // with currentColor keeps Atrium visually consistent with the
              // adjacent Lucide Settings glyph instead of showing a large,
              // platform-dependent full-color emoji.
              style={{
                maskImage: `url("${unicornSilhouetteUrl}")`,
                maskPosition: "center",
                maskRepeat: "no-repeat",
                maskSize: "contain",
                WebkitMaskImage: `url("${unicornSilhouetteUrl}")`,
                WebkitMaskPosition: "center",
                WebkitMaskRepeat: "no-repeat",
                WebkitMaskSize: "contain",
              }}
            />
            <span className="truncate text-ui">
              {uiText("Atrium", undefined, undefined, uiLocale)}
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      )}

      <SidebarMenuItem className="flex w-full items-center gap-1">
        <SidebarMenuButton
          size="sm"
          className={cn(menuButtonClassName, settingsActive && "bg-accent text-foreground")}
          onClick={onOpenSettings}
        >
          <SettingsIcon className="size-3.5" />
          <span className="truncate text-ui">
            {uiText("Settings", undefined, undefined, uiLocale)}
          </span>
        </SidebarMenuButton>
        {settingsTrailing}
      </SidebarMenuItem>
    </SidebarMenu>
  );
});
