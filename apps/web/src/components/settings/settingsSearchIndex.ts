import { uiText, type UiLocale } from "@cafecode/shared/i18n";

import type { SettingsSearchEntry } from "./settingsSearchMatching";

/**
 * Finite index for the Settings sidebar search.
 *
 * Each `id` matches a `searchId` on the row, section or card that renders the
 * setting, so opening a result can scroll to it. Titles and section names
 * reuse the exact copy shown on the page. Keywords are short comma-separated
 * synonyms in the `settings search keywords` context; translators may use
 * either "," or "、" between them.
 *
 * When you add a Settings row worth finding, add an entry here and pass the
 * same id as its `searchId`. A missing anchor still navigates to the page.
 */

export interface SettingsSearchAvailability {
  /** Electron preload with the power-save blocker API (Keep awake). */
  readonly keepAwake: boolean;
  /** Any desktop bridge (HTTPS listener controls). */
  readonly desktop: boolean;
  /** Mac desktop app (global dictation). */
  readonly macDesktop: boolean;
  /** Codex and the signed Computer Use helper run on the selected server. */
  readonly computerUseHost?: boolean;
  /** Desktop shell that can change this computer's app icon. */
  readonly appIcon?: boolean;
  /** Source desktop build that renders the sidebar Dev badge. */
  readonly devBadge?: boolean;
  readonly macKeepAwake?: boolean;
}

interface IndexedEntry extends SettingsSearchEntry {
  readonly available?: (availability: SettingsSearchAvailability) => boolean;
}

const section = {
  languageRegion: (locale: UiLocale) => uiText("Language & region", undefined, undefined, locale),
  newChats: (locale: UiLocale) => uiText("New chats", undefined, undefined, locale),
  thisComputer: (locale: UiLocale) => uiText("This computer", undefined, undefined, locale),
  about: (locale: UiLocale) => uiText("About", undefined, undefined, locale),
  theme: (locale: UiLocale) => uiText("Theme", undefined, undefined, locale),
  sidebar: (locale: UiLocale) => uiText("Sidebar", undefined, undefined, locale),
  effects: (locale: UiLocale) => uiText("Effects", undefined, undefined, locale),
  layout: (locale: UiLocale) => uiText("Layout", undefined, undefined, locale),
  replies: (locale: UiLocale) => uiText("Replies", undefined, undefined, locale),
  defaults: (locale: UiLocale) => uiText("Defaults", undefined, undefined, locale),
  agentAccess: (locale: UiLocale) => uiText("Agent access", undefined, undefined, locale),
  globalDictation: (locale: UiLocale) => uiText("Global dictation", undefined, undefined, locale),
  signInSecurity: (locale: UiLocale) => uiText("Sign-in security", undefined, undefined, locale),
  dataCollection: (locale: UiLocale) => uiText("Data collection", undefined, undefined, locale),
  history: (locale: UiLocale) => uiText("Chat history", undefined, undefined, locale),
} as const;

const SETTINGS_SEARCH_INDEX: readonly IndexedEntry[] = [
  // General
  {
    id: "page:general",
    path: "/settings/general",
    kind: "page",
    title: (locale) => uiText("General", undefined, undefined, locale),
  },
  {
    id: "general.language",
    path: "/settings/general",
    kind: "setting",
    title: (locale) => uiText("Language", undefined, undefined, locale),
    section: section.languageRegion,
    keywords: (locale) =>
      uiText(
        "interface language, translation, Japanese, Korean, English",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "general.timeFormat",
    path: "/settings/general",
    kind: "setting",
    title: (locale) => uiText("Time format", undefined, undefined, locale),
    section: section.languageRegion,
    keywords: (locale) =>
      uiText("clock, timestamp, 12-hour, 24-hour", undefined, "settings search keywords", locale),
  },
  {
    id: "general.defaultProjectFolder",
    path: "/settings/general",
    kind: "setting",
    title: (locale) => uiText("Project folder", undefined, undefined, locale),
    section: section.newChats,
    keywords: (locale) =>
      uiText(
        "directory, path, workspace, default project folder",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "general.defaultEditor",
    path: "/settings/general",
    kind: "setting",
    title: (locale) => uiText("Open file links in", undefined, undefined, locale),
    section: section.newChats,
    keywords: (locale) =>
      uiText(
        "default editor, VS Code, IDE, open files, preview, drawer",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "general.keepAwake",
    path: "/settings/general",
    kind: "setting",
    title: (locale) => uiText("Keep awake", undefined, undefined, locale),
    section: section.thisComputer,
    keywords: (locale) =>
      uiText("sleep, power, screen, caffeinate", undefined, "settings search keywords", locale),
    available: (availability) => availability.keepAwake,
  },
  {
    id: "general.closedLid",
    path: "/settings/general",
    kind: "setting",
    title: (locale) => uiText("Work with the lid closed", undefined, undefined, locale),
    section: section.thisComputer,
    keywords: (locale) =>
      uiText("lid, sleep, Mac, background, awake", undefined, "settings search keywords", locale),
    available: (availability) => availability.macKeepAwake === true,
  },
  {
    id: "general.version",
    path: "/settings/general",
    kind: "setting",
    title: (locale) => uiText("Version", undefined, undefined, locale),
    section: section.about,
    keywords: (locale) =>
      uiText("update, about, release, build", undefined, "settings search keywords", locale),
  },
  {
    id: "general.diagnostics",
    path: "/settings/general",
    kind: "setting",
    title: (locale) => uiText("Diagnostics", undefined, undefined, locale),
    section: section.about,
    keywords: (locale) =>
      uiText(
        "logs, traces, processes, health, debug",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "general.dataDirectory",
    path: "/settings/general",
    kind: "setting",
    title: (locale) => uiText("Data folder", undefined, undefined, locale),
    section: section.about,
    keywords: (locale) =>
      uiText(
        "data directory, database, storage, path, debug, production, profile",
        undefined,
        "settings search keywords",
        locale,
      ),
  },

  // Appearance (including the former Ambiance page)
  {
    id: "page:appearance",
    path: "/settings/appearance",
    kind: "page",
    title: (locale) => uiText("Appearance", undefined, undefined, locale),
  },
  {
    id: "appearance.theme",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Theme", undefined, undefined, locale),
    section: section.theme,
    keywords: (locale) =>
      uiText(
        "dark mode, light mode, color scheme, night",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "appearance.accentColor",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Accent", undefined, "accent color", locale),
    section: section.theme,
    keywords: (locale) =>
      uiText(
        "accent color, colour, highlight, tint, sidebar, stars, glow",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "appearance.interfaceSize",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Interface size", undefined, undefined, locale),
    section: section.theme,
    keywords: (locale) =>
      uiText("zoom, font size, text size, scale", undefined, "settings search keywords", locale),
  },
  {
    id: "appearance.sidebarImage",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Image", undefined, "sidebar image", locale),
    section: section.sidebar,
    keywords: (locale) =>
      uiText(
        "sidebar image, background, wallpaper, picture",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "appearance.sidebarAttribution",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Show image credit", undefined, undefined, locale),
    section: section.sidebar,
    keywords: (locale) =>
      uiText("attribution, credit, artist", undefined, "settings search keywords", locale),
  },
  {
    id: "appearance.brandingPrefix",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Name", undefined, "sidebar wordmark", locale),
    section: section.sidebar,
    keywords: (locale) =>
      uiText("branding prefix, wordmark, logo", undefined, "settings search keywords", locale),
  },
  {
    id: "appearance.sidebarSearch",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Search button", undefined, undefined, locale),
    section: section.sidebar,
    keywords: (locale) =>
      uiText("sidebar search, command palette", undefined, "settings search keywords", locale),
  },
  {
    id: "appearance.sidebarDevBadge",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Dev badge", undefined, undefined, locale),
    section: section.sidebar,
    keywords: (locale) =>
      uiText(
        "dev badge, development build, sidebar footer",
        undefined,
        "settings search keywords",
        locale,
      ),
    available: (availability) => availability.devBadge === true,
  },
  {
    id: "appearance.appIcon",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("App icon", undefined, undefined, locale),
    section: section.sidebar,
    keywords: (locale) =>
      uiText("dock, taskbar, logo, icon", undefined, "settings search keywords", locale),
    available: (availability) => availability.appIcon === true,
  },
  {
    id: "appearance.weatherLayer",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Background effects", undefined, undefined, locale),
    section: section.effects,
    keywords: (locale) =>
      uiText(
        "ambiance, weather, rain, snow, animation",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "appearance.weatherEffect",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Style", undefined, "background effect", locale),
    section: section.effects,
    keywords: (locale) =>
      uiText(
        "ambiance, weather, rain, snow, aurora, effect",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "appearance.weatherIntensity",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Strength", undefined, "background effect", locale),
    section: section.effects,
    keywords: (locale) =>
      uiText("ambiance, intensity, opacity, amount", undefined, "settings search keywords", locale),
  },
  {
    id: "appearance.weatherReact",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("React to chat activity", undefined, undefined, locale),
    section: section.effects,
    keywords: (locale) =>
      uiText("ambiance, activity, weather", undefined, "settings search keywords", locale),
  },
  {
    id: "appearance.weatherSurfaces",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Show on", undefined, "effect surfaces", locale),
    section: section.effects,
    keywords: (locale) =>
      uiText(
        "ambiance, surfaces, sidebar, chat, composer",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "appearance.sidebarStarMotion",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Sidebar stars", undefined, undefined, locale),
    section: section.effects,
    keywords: (locale) =>
      uiText(
        "stars, drift, still, off, battery, power",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "appearance.celestialMode",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Celestial mode", undefined, undefined, locale),
    section: section.effects,
    keywords: (locale) =>
      uiText(
        "Codex, model picker, reasoning effort, slider, planets, galaxy",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "appearance.geminiCelestialMode",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Twin Suns for Gemini", undefined, undefined, locale),
    section: section.effects,
    keywords: (locale) =>
      uiText(
        "Gemini, Celestial mode, model picker, thinking, reasoning effort, slider",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "appearance.claudePaperSun",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Paper Sun for Claude", undefined, undefined, locale),
    section: section.effects,
    keywords: (locale) =>
      uiText(
        "Claude, Paper Sun, Celestial mode, model picker, reasoning effort, slider, landscape",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "appearance.grokEventHorizon",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Event Horizon for Grok Build", undefined, undefined, locale),
    section: section.effects,
    keywords: (locale) =>
      uiText(
        "Grok, xAI, Celestial mode, model picker, reasoning effort, slider, black hole",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "appearance.animateWhileUnfocused",
    path: "/settings/appearance",
    kind: "setting",
    title: (locale) => uiText("Animate while unfocused", undefined, undefined, locale),
    section: section.effects,
    keywords: (locale) =>
      uiText("background animation, pause, battery", undefined, "settings search keywords", locale),
  },

  {
    id: "page:plugins",
    path: "/settings/plugins",
    kind: "page",
    title: (locale) => uiText("Plugins", undefined, undefined, locale),
  },
  {
    id: "plugins.import",
    path: "/settings/plugins",
    kind: "setting",
    title: (locale) => uiText("Import plugin ZIP", undefined, undefined, locale),
    section: (locale) => uiText("On this device", undefined, undefined, locale),
    keywords: (locale) =>
      uiText(
        "install, themes, wallpaper, effects, progress bars, sliders, animation, ZIP, visual plugins",
        undefined,
        "settings search keywords",
        locale,
      ),
  },

  {
    id: "plugins.git",
    path: "/settings/plugins",
    kind: "setting",
    available: (availability) => availability.desktop,
    title: (locale) => uiText("Import from Git", undefined, undefined, locale),
    section: (locale) => uiText("On this device", undefined, undefined, locale),
    keywords: (locale) =>
      uiText(
        "repository, URL, GitHub, GitLab, Codeberg, auto-update, check for updates",
        undefined,
        "settings search keywords",
        locale,
      ),
  },

  {
    id: "plugins.server",
    path: "/settings/plugins",
    kind: "setting",
    title: (locale) => uiText("On this server", undefined, undefined, locale),
    section: (locale) => uiText("Plugins", undefined, undefined, locale),
    keywords: (locale) =>
      uiText(
        "server plugins, ZIP, policies, block prompts, quota, commands, panels, disable all",
        undefined,
        "settings search keywords",
        locale,
      ),
  },

  // Chats & tabs
  {
    id: "page:chats",
    path: "/settings/chat-threads",
    kind: "page",
    title: (locale) => uiText("Chats & tabs", undefined, undefined, locale),
  },
  {
    id: "appearance.desk",
    path: "/settings/chat-threads",
    kind: "setting",
    title: (locale) => uiText("Desk", undefined, undefined, locale),
    section: section.layout,
    keywords: (locale) =>
      uiText("open chats, sidebar view, projects", undefined, "settings search keywords", locale),
  },
  {
    id: "chats.tabs",
    path: "/settings/chat-threads",
    kind: "setting",
    title: (locale) => uiText("Tab bar", undefined, undefined, locale),
    section: section.layout,
    keywords: (locale) =>
      uiText("chat tabs, tabs, desk", undefined, "settings search keywords", locale),
  },
  {
    id: "chats.focus",
    path: "/settings/chat-threads",
    kind: "setting",
    title: (locale) => uiText("Hide sidebar in Focus", undefined, undefined, locale),
    section: section.layout,
    keywords: (locale) => uiText("Focus this chat", undefined, undefined, locale),
  },
  {
    id: "chats.clickBehavior",
    path: "/settings/chat-threads",
    kind: "setting",
    title: (locale) => uiText("Clicking a chat", undefined, undefined, locale),
    section: section.layout,
    keywords: (locale) =>
      uiText(
        "preview, open, single click, double click",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "chats.subagentTabBehavior",
    path: "/settings/chat-threads",
    kind: "setting",
    title: (locale) => uiText("Subagent tab behavior", undefined, undefined, locale),
    section: section.layout,
    keywords: (locale) =>
      uiText(
        "subagent, agent group, sidebar only, preview tab, pin, desk",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "chats.taskAtrium",
    path: "/settings/chat-threads",
    kind: "setting",
    title: (locale) => uiText("Atrium button", undefined, undefined, locale),
    section: section.layout,
    keywords: (locale) =>
      uiText("task atrium, tasks, agents, overview", undefined, "settings search keywords", locale),
  },
  {
    id: "chats.assistantOutput",
    path: "/settings/chat-threads",
    kind: "setting",
    title: (locale) => uiText("Show replies as they're written", undefined, undefined, locale),
    section: section.replies,
    keywords: (locale) =>
      uiText(
        "streaming, live replies, assistant output",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "chats.autoOpenPlan",
    path: "/settings/chat-threads",
    kind: "setting",
    title: (locale) =>
      uiText("Open finished plans in the side panel", undefined, undefined, locale),
    section: section.replies,
    keywords: (locale) =>
      uiText("plan, side panel, auto-open", undefined, "settings search keywords", locale),
  },
  {
    id: "chats.selectionCopy",
    path: "/settings/chat-threads",
    kind: "setting",
    title: (locale) => uiText("Copy selected text as", undefined, undefined, locale),
    section: section.replies,
    keywords: (locale) =>
      uiText(
        "copy, Markdown, plain text, clipboard",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "providers.customInstructions",
    path: "/settings/providers",
    kind: "setting",
    title: (locale) => uiText("Custom instructions", undefined, undefined, locale),
    section: section.defaults,
    keywords: (locale) =>
      uiText("system prompt, instructions, prompt", undefined, "settings search keywords", locale),
  },

  // Notifications and keybindings
  {
    id: "page:notifications",
    path: "/settings/notifications",
    kind: "page",
    title: (locale) => uiText("Notifications", undefined, undefined, locale),
  },
  {
    id: "notifications.chatCompletion",
    path: "/settings/notifications",
    kind: "setting",
    title: (locale) => uiText("Chat completion notifications", undefined, undefined, locale),
    keywords: (locale) =>
      uiText(
        "alert, desktop notification, push, done",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "notifications.userInput",
    path: "/settings/notifications",
    kind: "setting",
    title: (locale) => uiText("User input notifications", undefined, undefined, locale),
    keywords: (locale) =>
      uiText(
        "alert, desktop notification, push, question, response",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "page:keybindings",
    path: "/settings/keybindings",
    kind: "page",
    title: (locale) => uiText("Keyboard", undefined, undefined, locale),
    keywords: (locale) =>
      uiText("keybindings, shortcuts, hotkeys", undefined, "settings search keywords", locale),
  },

  // Providers (accounts are added from the live provider list)
  {
    id: "page:providers",
    path: "/settings/providers",
    kind: "page",
    title: (locale) => uiText("Agents", undefined, undefined, locale),
    keywords: (locale) =>
      uiText(
        "providers, accounts, Codex, Claude, models",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "providers.namingModel",
    path: "/settings/providers",
    kind: "setting",
    title: (locale) => uiText("Automatic naming model", undefined, undefined, locale),
    section: section.defaults,
    keywords: (locale) =>
      uiText(
        "chat title, branch name, text generation",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "providers.accounts",
    path: "/settings/providers",
    kind: "setting",
    title: (locale) => uiText("Add account", undefined, undefined, locale),
    keywords: (locale) =>
      uiText(
        "new account, add account, add provider instance, Muse Code, muse login, AstreaAI, astrea, axiomcli",
        undefined,
        "settings search keywords",
        locale,
      ),
  },

  // Global MCP servers
  {
    id: "page:mcp",
    path: "/settings/mcp",
    kind: "page",
    title: (locale) => uiText("MCP servers", undefined, undefined, locale),
    keywords: (locale) =>
      uiText(
        "MCP, model context protocol, remote, stdio, OAuth, tools",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "mcp.globalServers",
    path: "/settings/mcp",
    kind: "setting",
    title: (locale) => uiText("Configured servers", undefined, undefined, locale),
    keywords: (locale) =>
      uiText(
        "global MCP, add server, OAuth, remote HTTP, local stdio",
        undefined,
        "settings search keywords",
        locale,
      ),
  },

  // Cafe tools
  {
    id: "mcp.managementTools",
    path: "/settings/providers",
    kind: "setting",
    title: (locale) => uiText("Let agents manage Cafe", undefined, undefined, locale),
    section: section.agentAccess,
    keywords: (locale) =>
      uiText(
        "MCP, Cafe tools, management tools, agent access",
        undefined,
        "settings search keywords",
        locale,
      ),
  },

  {
    id: "mcp.computerUse",
    path: "/settings/providers",
    kind: "setting",
    title: (locale) => uiText("Computer Use with Codex", undefined, undefined, locale),
    section: section.agentAccess,
    available: (availability) => availability.computerUseHost === true,
    keywords: (locale) =>
      uiText(
        "OpenAI, ChatGPT, control apps, screenshots, accessibility, cua_repl",
        undefined,
        "settings search keywords",
        locale,
      ),
  },

  // Dictation
  {
    id: "page:dictation",
    path: "/settings/dictation",
    kind: "page",
    title: (locale) => uiText("Voice", undefined, undefined, locale),
    keywords: (locale) =>
      uiText(
        "dictation, speech, microphone, transcription",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "dictation.apiKey",
    path: "/settings/dictation",
    kind: "setting",
    title: (locale) => uiText("OpenAI API key", undefined, undefined, locale),
    keywords: (locale) =>
      uiText("realtime, transcription", undefined, "settings search keywords", locale),
  },
  {
    id: "dictation.global",
    path: "/settings/dictation",
    kind: "setting",
    title: (locale) => uiText("Dictate in any app", undefined, undefined, locale),
    keywords: (locale) =>
      uiText("any app, system-wide, voice", undefined, "settings search keywords", locale),
    available: (availability) => availability.macDesktop,
  },
  {
    id: "dictation.shortcut",
    path: "/settings/dictation",
    kind: "setting",
    title: (locale) => uiText("Shortcut", undefined, undefined, locale),
    section: section.globalDictation,
    keywords: (locale) => uiText("hotkey, keyboard", undefined, "settings search keywords", locale),
    available: (availability) => availability.macDesktop,
  },

  // Source control
  {
    id: "page:sourceControl",
    path: "/settings/source-control",
    kind: "page",
    title: (locale) => uiText("Git", undefined, undefined, locale),
    keywords: (locale) =>
      uiText(
        "source control, GitHub, version control",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "sourceControl.versionControl",
    path: "/settings/source-control",
    kind: "setting",
    title: (locale) => uiText("Version control", undefined, undefined, locale),
    keywords: (locale) =>
      uiText("git, version control", undefined, "settings search keywords", locale),
  },
  {
    id: "sourceControl.providers",
    path: "/settings/source-control",
    kind: "setting",
    title: (locale) => uiText("Source control providers", undefined, undefined, locale),
    keywords: (locale) =>
      uiText("GitHub, GitLab, Bitbucket, CLI", undefined, "settings search keywords", locale),
  },

  // Connections
  {
    id: "page:connections",
    path: "/settings/connections",
    kind: "page",
    title: (locale) => uiText("Remote access", undefined, undefined, locale),
    keywords: (locale) =>
      uiText(
        "connections, remote, pairing, network",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "connections.savedEnvironments",
    path: "/settings/connections",
    kind: "setting",
    title: (locale) => uiText("Servers you connect to", undefined, undefined, locale),
    keywords: (locale) =>
      uiText(
        "saved environments, remote servers, add server",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "connections.relay",
    path: "/settings/connections",
    kind: "setting",
    title: (locale) => uiText("Relay", undefined, undefined, locale),
    section: section.thisComputer,
    keywords: (locale) =>
      uiText(
        "relay, mesh, tunnel, remote invitation",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "connections.networkAccess",
    path: "/settings/connections",
    kind: "setting",
    title: (locale) => uiText("Allow other devices to connect", undefined, undefined, locale),
    section: section.thisComputer,
    keywords: (locale) =>
      uiText(
        "network access, LAN, remote access, port",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "connections.https",
    path: "/settings/connections",
    kind: "setting",
    title: (locale) => uiText("HTTPS", undefined, undefined, locale),
    section: section.thisComputer,
    keywords: (locale) =>
      uiText("TLS, SSL, certificate", undefined, "settings search keywords", locale),
    available: (availability) => availability.desktop,
  },
  {
    id: "connections.httpsCertificateAddresses",
    path: "/settings/connections",
    kind: "setting",
    title: (locale) => uiText("HTTPS certificate addresses", undefined, undefined, locale),
    section: section.signInSecurity,
    keywords: (locale) =>
      uiText(
        "TLS, SSL, IP, hostname, DNS, wildcard, SAN",
        undefined,
        "settings search keywords",
        locale,
      ),
  },
  {
    id: "connections.adminPassword",
    path: "/settings/connections",
    kind: "setting",
    title: (locale) => uiText("Admin password", undefined, undefined, locale),
    section: section.signInSecurity,
    keywords: (locale) =>
      uiText("password, sign in", undefined, "settings search keywords", locale),
  },
  {
    id: "connections.twoFactor",
    path: "/settings/connections",
    kind: "setting",
    title: (locale) => uiText("Two-factor authentication", undefined, undefined, locale),
    section: section.signInSecurity,
    keywords: (locale) =>
      uiText("2FA, TOTP, authenticator, MFA", undefined, "settings search keywords", locale),
  },
  {
    id: "connections.pairedDevices",
    path: "/settings/connections",
    kind: "setting",
    title: (locale) => uiText("Paired devices", undefined, undefined, locale),
    keywords: (locale) =>
      uiText("pairing, devices, sessions", undefined, "settings search keywords", locale),
  },

  // Usage
  {
    id: "page:usage",
    path: "/settings/stats",
    kind: "page",
    title: (locale) => uiText("Usage", undefined, undefined, locale),
    keywords: (locale) =>
      uiText("tokens, cost, statistics, spend", undefined, "settings search keywords", locale),
  },
  {
    id: "usage.cost",
    path: "/settings/stats",
    kind: "setting",
    title: (locale) => uiText("Cost (USD)", undefined, undefined, locale),
    keywords: (locale) =>
      uiText("price, spend, money", undefined, "settings search keywords", locale),
  },
  {
    id: "usage.activity",
    path: "/settings/stats",
    kind: "setting",
    title: (locale) => uiText("Activity", undefined, undefined, locale),
    keywords: (locale) =>
      uiText("history, calendar", undefined, "settings search keywords", locale),
  },
  {
    id: "usage.collect",
    path: "/settings/stats",
    kind: "setting",
    title: (locale) => uiText("Collect usage statistics", undefined, undefined, locale),
    section: section.dataCollection,
    keywords: (locale) =>
      uiText("privacy, tracking", undefined, "settings search keywords", locale),
  },

  // History
  {
    id: "page:archived",
    path: "/settings/archived",
    kind: "page",
    title: (locale) => uiText("Archive", undefined, undefined, locale),
    section: section.history,
    keywords: (locale) =>
      uiText("archived chats, unarchive", undefined, "settings search keywords", locale),
  },
  {
    id: "page:recentlyDeleted",
    path: "/settings/recently-deleted",
    kind: "page",
    title: (locale) => uiText("Trash", undefined, undefined, locale),
    section: section.history,
    keywords: (locale) =>
      uiText(
        "recently deleted, recycle bin, deleted chats",
        undefined,
        "settings search keywords",
        locale,
      ),
  },

  // Diagnostics
  {
    id: "page:diagnostics",
    path: "/settings/diagnostics",
    kind: "page",
    title: (locale) => uiText("Diagnostics", undefined, undefined, locale),
    keywords: (locale) =>
      uiText("logs, debug, processes, health", undefined, "settings search keywords", locale),
  },
  {
    id: "diagnostics.runtimeOverview",
    path: "/settings/diagnostics",
    kind: "setting",
    title: (locale) => uiText("Runtime overview", undefined, undefined, locale),
    keywords: (locale) => uiText("status, health", undefined, "settings search keywords", locale),
  },
  {
    id: "diagnostics.providerDaemon",
    path: "/settings/diagnostics",
    kind: "setting",
    title: (locale) => uiText("Provider daemon", undefined, undefined, locale),
    keywords: (locale) =>
      uiText("sessions, runtime", undefined, "settings search keywords", locale),
  },
  {
    id: "diagnostics.liveProcesses",
    path: "/settings/diagnostics",
    kind: "setting",
    title: (locale) => uiText("Live processes", undefined, undefined, locale),
    keywords: (locale) =>
      uiText("CPU, memory, kill", undefined, "settings search keywords", locale),
  },
  {
    id: "diagnostics.resourceHistory",
    path: "/settings/diagnostics",
    kind: "setting",
    title: (locale) => uiText("Resource history", undefined, undefined, locale),
    keywords: (locale) =>
      uiText("CPU, memory, chart", undefined, "settings search keywords", locale),
  },
  {
    id: "diagnostics.traces",
    path: "/settings/diagnostics",
    kind: "setting",
    title: (locale) => uiText("Traces", undefined, undefined, locale),
    keywords: (locale) =>
      uiText("tracing, spans, OpenTelemetry", undefined, "settings search keywords", locale),
  },
  {
    id: "diagnostics.latestFailures",
    path: "/settings/diagnostics",
    kind: "setting",
    title: (locale) => uiText("Latest failures", undefined, undefined, locale),
    keywords: (locale) => uiText("errors, crashes", undefined, "settings search keywords", locale),
  },
];

export function settingsSearchStaticEntries(
  availability: SettingsSearchAvailability,
): readonly SettingsSearchEntry[] {
  return SETTINGS_SEARCH_INDEX.filter((entry) => entry.available?.(availability) ?? true);
}

export interface SettingsSearchProviderAccount {
  readonly instanceId: string;
  /** User-chosen account name, or the driver label for an unnamed account. */
  readonly name: string;
  /** Product name of the provider driver, e.g. Codex. Not translated. */
  readonly driverLabel: string;
}

/** Provider accounts are searchable by their (untranslated) name and driver. */
export function settingsSearchProviderEntries(
  accounts: readonly SettingsSearchProviderAccount[],
): readonly SettingsSearchEntry[] {
  return accounts.map((account) => ({
    id: settingsSearchProviderAnchorId(account.instanceId),
    path: "/settings/providers",
    kind: "setting",
    title: () => account.name,
    section:
      account.name === account.driverLabel
        ? (locale: UiLocale) => uiText("Account", undefined, undefined, locale)
        : () => account.driverLabel,
    keywords: () => account.driverLabel,
  }));
}

export function settingsSearchProviderAnchorId(instanceId: string): string {
  return `provider:${instanceId}`;
}
