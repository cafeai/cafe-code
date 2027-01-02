import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@cafecode/contracts/settings";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";
import * as Equal from "effect/Equal";

/** Only controls owned by this page participate. Account configuration, secrets,
 * connections and destructive history actions never belong to a defaults reset. */
export function getSettingsPageReset(
  pathname: string,
  settings: UnifiedSettings,
  capabilities: { desktop: boolean; macKeepAwake?: boolean; devBadge?: boolean },
  locale?: UiLocale,
) {
  // Labels are the visible row titles, so the confirmation names what the
  // user can see on the page.
  const general = {
    timestampFormat: uiText("Time format", undefined, undefined, locale),
    addProjectBaseDirectory: uiText("Project folder", undefined, undefined, locale),
    previewChatFiles: uiText("Cafe Code preview", undefined, undefined, locale),
    defaultEditor: uiText("Open file links in", undefined, undefined, locale),
    ...(capabilities.desktop
      ? { powerSaveBlockerMode: uiText("Keep awake", undefined, undefined, locale) }
      : {}),
    ...(capabilities.macKeepAwake
      ? { keepAwakeWithLidClosed: uiText("Work with the lid closed", undefined, undefined, locale) }
      : {}),
  };
  const appearance = {
    interfaceScalePercent: uiText("Interface size", undefined, undefined, locale),
    appAccentColor: uiText("Accent", undefined, "accent color", locale),
    celestialMode: uiText("Celestial mode", undefined, undefined, locale),
    geminiCelestialMode: uiText("Twin Suns for Gemini", undefined, undefined, locale),
    claudePaperSun: uiText("Paper Sun for Claude", undefined, undefined, locale),
    grokEventHorizon: uiText("Event Horizon for Grok Build", undefined, undefined, locale),
    continueBackgroundAnimations: uiText("Animate while unfocused", undefined, undefined, locale),
    showSidebarMascot: uiText("Image", undefined, "sidebar image", locale),
    sidebarImageSource: uiText("Image", undefined, "sidebar image", locale),
    sidebarBrandImage: uiText("Image", undefined, "sidebar image", locale),
    sidebarBrandImageDataUrl: uiText("Image", undefined, "sidebar image", locale),
    showSidebarAttribution: uiText("Show image credit", undefined, undefined, locale),
    brandWordmarkPrefix: uiText("Name", undefined, "sidebar wordmark", locale),
    showSidebarSearch: uiText("Search button", undefined, undefined, locale),
    ...(capabilities.devBadge
      ? { showSidebarDevBadge: uiText("Dev badge", undefined, undefined, locale) }
      : {}),
    sidebarStarMotion: uiText("Sidebar stars", undefined, undefined, locale),
    // The star speed control was removed; resetting the stars also restores
    // any speed saved by an older version.
    sidebarStarSpeed: uiText("Sidebar stars", undefined, undefined, locale),
    ambianceEnabled: uiText("Background effects", undefined, undefined, locale),
    ambianceEffect: uiText("Style", undefined, "background effect", locale),
    ambianceIntensity: uiText("Strength", undefined, "background effect", locale),
    ambianceOpacity: uiText("Strength", undefined, "background effect", locale),
    ambianceReactMode: uiText("React to chat activity", undefined, undefined, locale),
    ambianceSurfaceSidebar: uiText("Show on", undefined, "effect surfaces", locale),
    ambianceSurfaceThread: uiText("Show on", undefined, "effect surfaces", locale),
    ambianceSurfaceComposer: uiText("Show on", undefined, "effect surfaces", locale),
  };
  const chats = {
    deskEnabled: uiText("Desk", undefined, undefined, locale),
    focusHideSidebar: uiText("Hide sidebar in Focus", undefined, undefined, locale),
    showDeskTabs: uiText("Tab bar", undefined, undefined, locale),
    chatClickBehavior: uiText("Clicking a chat", undefined, undefined, locale),
    subagentTabBehavior: uiText("Subagent tab behavior", undefined, undefined, locale),
    ambianceAtriumEnabled: uiText("Atrium button", undefined, undefined, locale),
    enableAssistantStreaming: uiText(
      "Show replies as they're written",
      undefined,
      undefined,
      locale,
    ),
    autoOpenPlanSidebar: uiText(
      "Open finished plans in the side panel",
      undefined,
      undefined,
      locale,
    ),
    chatCopyFormat: uiText("Copy selected text as", undefined, undefined, locale),
  };
  const entries: Partial<Record<keyof UnifiedSettings, string>> =
    pathname === "/settings/general"
      ? general
      : pathname === "/settings/appearance"
        ? appearance
        : pathname === "/settings/plugins"
          ? { enabledRenderPlugins: uiText("Enabled plugins", undefined, undefined, locale) }
          : pathname === "/settings/chat-threads"
            ? chats
            : pathname === "/settings/providers"
              ? {
                  textGenerationModelSelection: uiText(
                    "Chat & branch names",
                    undefined,
                    undefined,
                    locale,
                  ),
                }
              : {};
  const patch: Partial<UnifiedSettings> = {};
  const labels = new Set<string>();
  for (const key of Object.keys(entries) as Array<keyof UnifiedSettings>) {
    if (Equal.equals(settings[key], DEFAULT_UNIFIED_SETTINGS[key])) continue;
    Object.assign(patch, { [key]: DEFAULT_UNIFIED_SETTINGS[key] });
    labels.add(entries[key]!);
  }
  return { patch, labels: [...labels] };
}
