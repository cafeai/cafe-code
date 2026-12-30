import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import {
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
} from "react";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  BarChart3Icon,
  BellIcon,
  BotIcon,
  GitBranchIcon,
  GlobeIcon,
  HardDriveIcon,
  InfoIcon,
  KeyboardIcon,
  MessagesSquareIcon,
  MicIcon,
  PaletteIcon,
  PlugIcon,
  PuzzleIcon,
  Settings2Icon,
} from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "../../lib/utils";
import { useSettingsBackNavigation } from "../../hooks/useSettingsBackNavigation";
import {
  SettingsSearchField,
  SettingsSearchResults,
  useSettingsSearchController,
} from "./SettingsSearch";

import {
  SidebarContent,
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarSeparator,
  useSidebar,
} from "../ui/sidebar";

export type SettingsSectionPath =
  | "/settings/appearance"
  | "/settings/plugins"
  | "/settings/ambiance"
  | "/settings/chat-threads"
  | "/settings/files"
  | "/settings/general"
  | "/settings/keybindings"
  | "/settings/notifications"
  | "/settings/providers"
  | "/settings/mcp"
  | "/settings/source-control"
  | "/settings/connections"
  | "/settings/dictation"
  | "/settings/stats"
  | "/settings/storage"
  | "/settings/archived"
  | "/settings/recently-deleted"
  | "/settings/system"
  | "/settings/diagnostics";

export type SettingsNavItem = {
  label: string;
  to: SettingsSectionPath;
  icon: ComponentType<{ className?: string }>;
  /** Legacy or sub-pages that highlight this item. */
  activePaths?: ReadonlyArray<string>;
  /** Detail pages beneath this item, such as one agent account. */
  activePrefixes?: ReadonlyArray<string>;
};

type SettingsNavGroup = {
  label: string;
  items: ReadonlyArray<SettingsNavItem>;
};

/**
 * Settings pages, grouped by what they configure (docs/settings-layout.md).
 * Usage and About & diagnostics are reachable but not listed here: see
 * `SETTINGS_USAGE_ITEM` and `SETTINGS_FOOTER_ITEMS`.
 */
export const SETTINGS_NAV_GROUPS: ReadonlyArray<SettingsNavGroup> = [
  {
    get label() {
      return uiText("App");
    },
    items: [
      {
        get label() {
          return uiText("General");
        },
        to: "/settings/general",
        icon: Settings2Icon,
        activePaths: ["/settings/files", "/settings/system"],
      },
      {
        get label() {
          return uiText("Appearance");
        },
        to: "/settings/appearance",
        icon: PaletteIcon,
        activePaths: ["/settings/ambiance"],
      },
      {
        get label() {
          return uiText("Plugins");
        },
        to: "/settings/plugins",
        icon: PuzzleIcon,
      },
      {
        get label() {
          return uiText("Chats & tabs");
        },
        to: "/settings/chat-threads",
        icon: MessagesSquareIcon,
      },
      {
        // Archive and Trash share one page with two tabs; each tab keeps its
        // own URL so existing links and search results still land correctly.
        get label() {
          return uiText("Chat history");
        },
        to: "/settings/archived",
        icon: ArchiveIcon,
        activePaths: ["/settings/recently-deleted"],
      },
      {
        get label() {
          return uiText("Storage");
        },
        to: "/settings/storage",
        icon: HardDriveIcon,
      },
      {
        get label() {
          return uiText("Notifications");
        },
        to: "/settings/notifications",
        icon: BellIcon,
      },
      {
        get label() {
          return uiText("Keyboard");
        },
        to: "/settings/keybindings",
        icon: KeyboardIcon,
      },
    ],
  },
  {
    get label() {
      return uiText("Agents", undefined, "settings nav group");
    },
    items: [
      {
        get label() {
          return uiText("Agents");
        },
        to: "/settings/providers",
        icon: BotIcon,
        activePrefixes: ["/settings/providers/"],
      },
      {
        get label() {
          return uiText("MCP servers");
        },
        to: "/settings/mcp",
        icon: PlugIcon,
      },
      {
        get label() {
          return uiText("Voice");
        },
        to: "/settings/dictation",
        icon: MicIcon,
      },
      {
        get label() {
          return uiText("Git");
        },
        to: "/settings/source-control",
        icon: GitBranchIcon,
      },
    ],
  },
  {
    get label() {
      return uiText("Access");
    },
    items: [
      {
        get label() {
          return uiText("Remote access");
        },
        to: "/settings/connections",
        icon: GlobeIcon,
      },
    ],
  },
];

/** Usage is a dashboard, not a setting: pinned below the groups on its own. */
export const SETTINGS_USAGE_ITEM: SettingsNavItem = {
  get label() {
    return uiText("Usage");
  },
  to: "/settings/stats",
  icon: BarChart3Icon,
};

export const SETTINGS_FOOTER_ITEMS: ReadonlyArray<SettingsNavItem> = [
  {
    get label() {
      return uiText("About & diagnostics");
    },
    to: "/settings/diagnostics",
    icon: InfoIcon,
  },
];

export function isSettingsNavItemActive(item: SettingsNavItem, pathname: string): boolean {
  return (
    pathname === item.to ||
    (item.activePaths?.includes(pathname) ?? false) ||
    (item.activePrefixes?.some((prefix) => pathname.startsWith(prefix)) ?? false)
  );
}

export function SettingsSidebarNav({ pathname }: { pathname: string }) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const navigate = useNavigate();
  const navigateBackWithinApp = useSettingsBackNavigation();
  const { isMobile, setOpenMobile } = useSidebar();
  const handleSectionClick = useCallback(
    (to: SettingsSectionPath) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      void navigate({
        to,
        replace: true,
        viewTransition:
          !isMobile &&
          to !== pathname &&
          CSS.supports("selector(:active-view-transition-type(settings))") &&
          !window.matchMedia("(prefers-reduced-motion: reduce)").matches
            ? { types: ["settings"] }
            : false,
      });
    },
    [isMobile, navigate, pathname, setOpenMobile],
  );
  const handleBackClick = useCallback(() => {
    if (isMobile) {
      setOpenMobile(false);
    }
    navigateBackWithinApp();
  }, [isMobile, navigateBackWithinApp, setOpenMobile]);
  // Storage only ever describes this desktop. A browser connected to the
  // same server has no native review surface or file management authority.
  const groups = useMemo(
    () =>
      typeof window !== "undefined" && window.desktopBridge?.getStorageOverview
        ? uiPresentation.SETTINGS_NAV_GROUPS
        : uiPresentation.SETTINGS_NAV_GROUPS.map((group) => ({
            ...group,
            items: group.items.filter((item) => item.to !== "/settings/storage"),
          })),
    [uiPresentation],
  );
  // Search can land on any page, including Usage and the footer items, so it
  // sees every item.
  const navItems = useMemo(
    () => [
      ...groups.flatMap((group) => group.items),
      uiPresentation.SETTINGS_USAGE_ITEM,
      ...uiPresentation.SETTINGS_FOOTER_ITEMS,
    ],
    [groups, uiPresentation],
  );
  const search = useSettingsSearchController({ navItems });
  const listboxId = useId();

  return (
    <>
      <SettingsSearchField search={search} listboxId={listboxId} />
      <SidebarContent className="overflow-x-hidden">
        {search.active ? (
          <SettingsSearchResults search={search} listboxId={listboxId} navItems={navItems} />
        ) : (
          <SettingsNavGroups
            pathname={pathname}
            groups={groups}
            usageItem={uiPresentation.SETTINGS_USAGE_ITEM}
            // Returning from results fades the menu back in; the first render does not animate.
            className={search.hasSearched ? "animate-enter-fade" : undefined}
            onSectionClick={handleSectionClick}
          />
        )}
      </SidebarContent>

      <SidebarSeparator />
      <SidebarFooter className="gap-0.5 p-2">
        <SidebarMenu>
          {uiPresentation.SETTINGS_FOOTER_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = isSettingsNavItemActive(item, pathname);
            return (
              <SidebarMenuItem key={item.to}>
                <SidebarMenuButton
                  size="sm"
                  isActive={isActive}
                  className={cn(
                    "gap-2 px-2.5 py-2 text-(length:--text-ui) max-md:min-h-11",
                    isActive
                      ? "text-foreground"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                  onClick={() => handleSectionClick(item.to)}
                >
                  <Icon className="size-4" />
                  <span>{item.label}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            );
          })}
          <SidebarMenuItem>
            <SidebarMenuButton
              size="sm"
              className="gap-2 px-2.5 py-2 text-(length:--text-ui) text-muted-foreground hover:bg-accent hover:text-foreground max-md:min-h-11"
              onClick={handleBackClick}
            >
              <ArrowLeftIcon className="size-4" />
              <span className="flex-1">
                {uiText("Back to chats", undefined, undefined, uiLocale)}
              </span>
              <kbd
                aria-hidden="true"
                className="rounded-sm bg-muted px-1 font-sans text-2xs text-muted-foreground max-md:hidden"
              >
                {uiText("Esc", undefined, undefined, uiLocale)}
              </kbd>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </>
  );
}

function SettingsNavGroups({
  pathname,
  groups,
  usageItem,
  className,
  onSectionClick,
}: {
  readonly pathname: string;
  readonly groups: ReadonlyArray<SettingsNavGroup>;
  readonly usageItem: SettingsNavItem;
  readonly className: string | undefined;
  readonly onSectionClick: (to: SettingsSectionPath) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  // One highlight slides between items with `transform` instead of each item
  // painting its own background, so changing page reads as one movement.
  const [indicator, setIndicator] = useState<{ top: number; height: number } | null>(null);
  const [hasPlacedIndicator, setHasPlacedIndicator] = useState(false);

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const active = container.querySelector<HTMLElement>(
      "[data-settings-nav-item][data-active=true]",
    );
    if (!active) {
      setIndicator(null);
      return;
    }
    const top =
      active.getBoundingClientRect().top -
      container.getBoundingClientRect().top +
      container.scrollTop;
    const height = active.offsetHeight;
    setIndicator((previous) =>
      previous?.top === top && previous.height === height ? previous : { top, height },
    );
  }, []);

  useLayoutEffect(() => {
    measure();
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(container);
    return () => observer.disconnect();
  }, [measure, pathname, groups]);

  useLayoutEffect(() => {
    if (indicator && !hasPlacedIndicator) {
      const frame = requestAnimationFrame(() => setHasPlacedIndicator(true));
      return () => cancelAnimationFrame(frame);
    }
    return undefined;
  }, [indicator, hasPlacedIndicator]);

  const renderItem = (item: SettingsNavItem) => {
    const Icon = item.icon;
    const isActive = isSettingsNavItemActive(item, pathname);
    return (
      <SidebarMenuItem key={item.to}>
        <SidebarMenuButton
          size="sm"
          isActive={isActive}
          data-settings-nav-item=""
          // text-(length:--text-ui): `cn` would treat a bare `text-ui` as a
          // colour and drop it beside the colour. The shared indicator paints
          // the active background, so the item itself stays transparent.
          className={cn(
            "relative z-10 gap-2.5 px-2.5 py-2 text-left text-(length:--text-ui) max-md:min-h-11 data-[active=true]:bg-transparent data-[active=true]:hover:bg-transparent",
            isActive
              ? "font-medium text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
          onClick={() => onSectionClick(item.to)}
        >
          <Icon
            className={cn(
              "size-4 shrink-0 transition-colors duration-(--duration-fast)",
              isActive ? "text-primary" : "text-subtle-foreground",
            )}
          />
          <span className="truncate">{item.label}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    );
  };

  return (
    <div
      ref={containerRef}
      className={cn("relative flex w-full min-w-0 flex-col gap-3 px-2 pt-3 pb-2", className)}
    >
      {indicator ? (
        <span
          aria-hidden="true"
          data-slot="settings-nav-indicator"
          className={cn(
            "pointer-events-none absolute inset-x-2 top-0 z-0 rounded-lg bg-sidebar-accent",
            hasPlacedIndicator &&
              "transition-[translate,height] duration-(--duration-slow) ease-(--ease-out)",
          )}
          style={{ height: indicator.height, translate: `0 ${indicator.top}px` }}
        >
          <span className="absolute top-1.5 bottom-1.5 left-0 w-0.5 rounded-full bg-primary" />
        </span>
      ) : null}
      {groups.map((group) => (
        <div key={group.label} className="relative min-w-0">
          {/* Same section-label treatment as the sidebar's Chats/Projects
                headings; size and colour are explicit so they win over the
                primitive's text-xs/text-sidebar-foreground. */}
          <div className="label-overline flex h-6 items-center px-2.5 text-2xs text-subtle-foreground">
            {group.label}
          </div>
          <SidebarMenu>{group.items.map(renderItem)}</SidebarMenu>
        </div>
      ))}
      <div className="relative border-t border-border-subtle pt-3">
        <SidebarMenu>{renderItem(usageItem)}</SidebarMenu>
      </div>
    </div>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = {
  SETTINGS_NAV_GROUPS,
  SETTINGS_USAGE_ITEM,
  SETTINGS_FOOTER_ITEMS,
};
