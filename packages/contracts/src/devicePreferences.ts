import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import {
  AmbianceEffect,
  AmbianceIntensity,
  AmbianceOpacity,
  AmbianceReactMode,
  ChatClickBehavior,
  ChatCopyFormat,
  type ClientSettings,
  type ClientSettingsKey,
  DEFAULT_AMBIANCE_ATRIUM_COLOR,
  DEFAULT_AMBIANCE_ATRIUM_ENABLED,
  DEFAULT_AMBIANCE_COLOR,
  DEFAULT_AMBIANCE_EFFECT,
  DEFAULT_AMBIANCE_ENABLED,
  DEFAULT_AMBIANCE_INTENSITY,
  DEFAULT_AMBIANCE_OPACITY,
  DEFAULT_AMBIANCE_REACT_MODE,
  DEFAULT_AMBIANCE_SURFACE_COMPOSER,
  DEFAULT_AMBIANCE_SURFACE_SIDEBAR,
  DEFAULT_AMBIANCE_SURFACE_THREAD,
  DEFAULT_CELESTIAL_MODE,
  DEFAULT_CHAT_CLICK_BEHAVIOR,
  DEFAULT_CHAT_COPY_FORMAT,
  DEFAULT_CLAUDE_PAPER_SUN,
  DEFAULT_CONTINUE_BACKGROUND_ANIMATIONS,
  DEFAULT_DEFAULT_EDITOR,
  DEFAULT_DESK_ENABLED,
  DEFAULT_GEMINI_CELESTIAL_MODE,
  DEFAULT_GROK_EVENT_HORIZON,
  DEFAULT_INTERFACE_SCALE_PERCENT,
  DEFAULT_PDF_SIZING_MODE,
  DEFAULT_POWER_SAVE_BLOCKER_MODE,
  DEFAULT_SHOW_SIDEBAR_DEV_BADGE,
  DEFAULT_SHOW_SIDEBAR_SEARCH,
  DEFAULT_SIDEBAR_STAR_MOTION,
  DEFAULT_SIDEBAR_STAR_SPEED,
  DEFAULT_SIDEBAR_THREAD_PREVIEW_COUNT,
  DEFAULT_SUBAGENT_TAB_BEHAVIOR,
  DEFAULT_TIMESTAMP_FORMAT,
  DEFAULT_UI_LANGUAGE_PREFERENCE,
  DefaultEditorSelection,
  EnabledRenderPlugins,
  InterfaceScalePercent,
  PdfSizingMode,
  PowerSaveBlockerMode,
  SidebarStarMotion,
  SidebarStarSpeed,
  SidebarThreadPreviewCount,
  SubagentTabBehavior,
  TimestampFormat,
  UiLanguagePreference,
} from "./settings.ts";

// ── Tier 1: Machine-local Desktop settings (this computer only) ─────────────

export const MachineSettingsSchema = Schema.Struct({
  defaultEditor: DefaultEditorSelection.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DEFAULT_EDITOR)),
  ),
  powerSaveBlockerMode: PowerSaveBlockerMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_POWER_SAVE_BLOCKER_MODE)),
  ),
  keepAwakeWithLidClosed: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type MachineSettings = typeof MachineSettingsSchema.Type;

export const MachineSettingsPatch = Schema.Struct({
  defaultEditor: Schema.optionalKey(DefaultEditorSelection),
  powerSaveBlockerMode: Schema.optionalKey(PowerSaveBlockerMode),
  keepAwakeWithLidClosed: Schema.optionalKey(Schema.Boolean),
});
export type MachineSettingsPatch = typeof MachineSettingsPatch.Type;

export const DEFAULT_MACHINE_SETTINGS: MachineSettings = Schema.decodeSync(MachineSettingsSchema)(
  {},
);

export type MachineSettingsKey = keyof MachineSettings;

export const MACHINE_SETTINGS_KEYS = [
  "defaultEditor",
  "powerSaveBlockerMode",
  "keepAwakeWithLidClosed",
] as const satisfies ReadonlyArray<MachineSettingsKey>;

const MACHINE_SETTINGS_KEY_SET = new Set<string>(MACHINE_SETTINGS_KEYS);

export function isMachineSettingsKey(value: string): value is MachineSettingsKey {
  return MACHINE_SETTINGS_KEY_SET.has(value);
}

// ── Tier 2: Device-local preferences (this client/device only) ──────────────

// File imports can be much larger than the validated drawing. Keep snapshots,
// preference writes and inline desktop management commands independently bounded.
export const MAX_INSTALLED_RENDER_PLUGINS = 16;
export const MAX_RENDER_PLUGIN_BYTES = 128 * 1024 * 1024;
export const MAX_INLINE_RENDER_PLUGIN_BYTES = 1024 * 1024;
export const InlineRenderPluginSource = Schema.String.check(
  Schema.isMaxLength(MAX_INLINE_RENDER_PLUGIN_BYTES),
  Schema.makeFilter(
    (text) =>
      text.length * 3 <= MAX_INLINE_RENDER_PLUGIN_BYTES ||
      new TextEncoder().encode(text).byteLength <= MAX_INLINE_RENDER_PLUGIN_BYTES,
  ),
);

// The desktop fetches only public repository archives. Accept browser and
// clone URLs, but never pass a user-supplied URL directly to a transport.
export function pluginRepositoryUrl(input: string): string | null {
  if (input.length > 300) return null;
  const match = /^https:\/\/(github\.com|gitlab\.com|codeberg\.org)\/([a-z0-9._/-]+)$/iu.exec(
    input.trim(),
  );
  if (!match) return null;
  const host = match[1]!.toLowerCase();
  const path = match[2]!.replace(/\/$/u, "").replace(/\.git$/iu, "");
  const names = path.split("/");
  if (
    names.length < 2 ||
    names.length > (host === "gitlab.com" ? 6 : 2) ||
    !names.every((name) => /^[a-z0-9][a-z0-9._-]{0,99}$/iu.test(name)) ||
    /\.git$/iu.test(path)
  )
    return null;
  return `https://${host}/${path}`;
}

export const RenderPluginVersion = Schema.String.check(
  Schema.isPattern(/^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/u),
);
const gitObjectId = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u));
export const GitPluginRevision = Schema.Struct({
  url: Schema.String.check(Schema.makeFilter((url) => pluginRepositoryUrl(url) === url)),
  // Annotated tags have their own object ID as well as the peeled commit.
  tagVersion: Schema.NullOr(RenderPluginVersion),
  objectId: gitObjectId,
  commit: gitObjectId,
});
export type GitPluginRevision = typeof GitPluginRevision.Type;
export const GitPluginRequest = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("import"),
    url: Schema.String.check(Schema.isMaxLength(300)),
  }),
  Schema.Struct({ kind: Schema.Literal("check"), revision: GitPluginRevision }),
]);
export type GitPluginRequest = typeof GitPluginRequest.Type;
export const GitPluginResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("review"),
    revision: GitPluginRevision,
    source: InlineRenderPluginSource,
  }),
  Schema.Struct({
    kind: Schema.Literals(["current", "address", "unavailable", "oversize", "invalid", "moved"]),
  }),
]);
export type GitPluginResult = typeof GitPluginResult.Type;

// An unsupported version must remain removable without invalidating its neighbors.
const InstalledRenderPlugins = Schema.Array(InlineRenderPluginSource).check(
  Schema.isMaxLength(MAX_INSTALLED_RENDER_PLUGINS),
);

export const RenderPluginPreferences = Schema.Struct({
  installedRenderPlugins: InstalledRenderPlugins,
  enabledRenderPlugins: EnabledRenderPlugins,
});
export type RenderPluginPreferences = typeof RenderPluginPreferences.Type;

export const DevicePreferencesSchema = Schema.Struct({
  installedRenderPlugins: InstalledRenderPlugins.pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  enabledRenderPlugins: EnabledRenderPlugins.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  // Each visual picker is opt-in on this device. Older preferences can
  // enable a particular picker without opting in any new providers.
  celestialMode: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CELESTIAL_MODE)),
  ),
  geminiCelestialMode: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_GEMINI_CELESTIAL_MODE)),
  ),
  claudePaperSun: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CLAUDE_PAPER_SUN)),
  ),
  grokEventHorizon: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_GROK_EVENT_HORIZON)),
  ),
  languagePreference: UiLanguagePreference.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_UI_LANGUAGE_PREFERENCE)),
  ),
  chatClickBehavior: ChatClickBehavior.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CHAT_CLICK_BEHAVIOR)),
  ),
  subagentTabBehavior: SubagentTabBehavior.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SUBAGENT_TAB_BEHAVIOR)),
  ),
  showDeskTabs: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  focusHideSidebar: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  deskEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DESK_ENABLED)),
  ),
  autoOpenPlanSidebar: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  dismissedFirstRunHints: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  notificationsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  userInputNotificationsEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  confirmThreadArchive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  confirmThreadDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  interfaceScalePercent: InterfaceScalePercent.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_INTERFACE_SCALE_PERCENT)),
  ),
  continueBackgroundAnimations: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CONTINUE_BACKGROUND_ANIMATIONS)),
  ),
  showSidebarSearch: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SHOW_SIDEBAR_SEARCH)),
  ),
  showSidebarDevBadge: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SHOW_SIDEBAR_DEV_BADGE)),
  ),
  sidebarStarSpeed: SidebarStarSpeed.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_STAR_SPEED)),
  ),
  sidebarStarMotion: SidebarStarMotion.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_STAR_MOTION)),
  ),
  ambianceEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_ENABLED)),
  ),
  ambianceEffect: AmbianceEffect.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_EFFECT)),
  ),
  ambianceIntensity: AmbianceIntensity.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_INTENSITY)),
  ),
  ambianceOpacity: AmbianceOpacity.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_OPACITY)),
  ),
  ambianceReactMode: AmbianceReactMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_REACT_MODE)),
  ),
  ambianceSurfaceSidebar: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_SURFACE_SIDEBAR)),
  ),
  ambianceSurfaceThread: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_SURFACE_THREAD)),
  ),
  ambianceSurfaceComposer: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_SURFACE_COMPOSER)),
  ),
  ambianceColor: TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_COLOR)),
  ),
  ambianceAtriumEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_ATRIUM_ENABLED)),
  ),
  ambianceAtriumColor: TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_ATRIUM_COLOR)),
  ),
  sidebarThreadPreviewCount: SidebarThreadPreviewCount.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_PREVIEW_COUNT)),
  ),
  timestampFormat: TimestampFormat.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TIMESTAMP_FORMAT)),
  ),
  // Unset means preview in Cafe. Only false opts into external opening.
  previewChatFiles: Schema.NullOr(Schema.Boolean).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  // The viewer's layout belongs to the device, independent of the chat,
  // workspace or file. Existing devices start with wrapping enabled.
  chatFileWordWrap: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  pdfSizingMode: PdfSizingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PDF_SIZING_MODE)),
  ),
  chatCopyFormat: ChatCopyFormat.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CHAT_COPY_FORMAT)),
  ),
});
export type DevicePreferences = typeof DevicePreferencesSchema.Type;

export const DevicePreferencesPatch = Schema.Struct({
  installedRenderPlugins: Schema.optionalKey(InstalledRenderPlugins),
  enabledRenderPlugins: Schema.optionalKey(EnabledRenderPlugins),
  celestialMode: Schema.optionalKey(Schema.Boolean),
  geminiCelestialMode: Schema.optionalKey(Schema.Boolean),
  claudePaperSun: Schema.optionalKey(Schema.Boolean),
  grokEventHorizon: Schema.optionalKey(Schema.Boolean),
  languagePreference: Schema.optionalKey(UiLanguagePreference),
  chatClickBehavior: Schema.optionalKey(ChatClickBehavior),
  subagentTabBehavior: Schema.optionalKey(SubagentTabBehavior),
  showDeskTabs: Schema.optionalKey(Schema.Boolean),
  focusHideSidebar: Schema.optionalKey(Schema.Boolean),
  deskEnabled: Schema.optionalKey(Schema.Boolean),
  autoOpenPlanSidebar: Schema.optionalKey(Schema.Boolean),
  dismissedFirstRunHints: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  notificationsEnabled: Schema.optionalKey(Schema.Boolean),
  userInputNotificationsEnabled: Schema.optionalKey(Schema.Boolean),
  confirmThreadArchive: Schema.optionalKey(Schema.Boolean),
  confirmThreadDelete: Schema.optionalKey(Schema.Boolean),
  interfaceScalePercent: Schema.optionalKey(InterfaceScalePercent),
  continueBackgroundAnimations: Schema.optionalKey(Schema.Boolean),
  showSidebarSearch: Schema.optionalKey(Schema.Boolean),
  showSidebarDevBadge: Schema.optionalKey(Schema.Boolean),
  sidebarStarSpeed: Schema.optionalKey(SidebarStarSpeed),
  sidebarStarMotion: Schema.optionalKey(SidebarStarMotion),
  ambianceEnabled: Schema.optionalKey(Schema.Boolean),
  ambianceEffect: Schema.optionalKey(AmbianceEffect),
  ambianceIntensity: Schema.optionalKey(AmbianceIntensity),
  ambianceOpacity: Schema.optionalKey(AmbianceOpacity),
  ambianceReactMode: Schema.optionalKey(AmbianceReactMode),
  ambianceSurfaceSidebar: Schema.optionalKey(Schema.Boolean),
  ambianceSurfaceThread: Schema.optionalKey(Schema.Boolean),
  ambianceSurfaceComposer: Schema.optionalKey(Schema.Boolean),
  ambianceColor: Schema.optionalKey(TrimmedString),
  ambianceAtriumEnabled: Schema.optionalKey(Schema.Boolean),
  ambianceAtriumColor: Schema.optionalKey(TrimmedString),
  sidebarThreadPreviewCount: Schema.optionalKey(SidebarThreadPreviewCount),
  timestampFormat: Schema.optionalKey(TimestampFormat),
  previewChatFiles: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  chatFileWordWrap: Schema.optionalKey(Schema.Boolean),
  pdfSizingMode: Schema.optionalKey(PdfSizingMode),
  chatCopyFormat: Schema.optionalKey(ChatCopyFormat),
});
export type DevicePreferencesPatch = typeof DevicePreferencesPatch.Type;

export const DEFAULT_DEVICE_PREFERENCES: DevicePreferences = Schema.decodeSync(
  DevicePreferencesSchema,
)({});

export type DevicePreferencesKey = keyof DevicePreferences;

export const DEVICE_PREFERENCES_KEYS = Object.keys(
  DevicePreferencesSchema.fields,
) as ReadonlyArray<DevicePreferencesKey>;

const DEVICE_PREFERENCES_KEY_SET = new Set<string>(DEVICE_PREFERENCES_KEYS);

export function isDevicePreferencesKey(value: string): value is DevicePreferencesKey {
  return DEVICE_PREFERENCES_KEY_SET.has(value);
}

export function extractDevicePreferences(
  source: Pick<
    ClientSettings,
    Exclude<
      DevicePreferencesKey,
      | "enabledRenderPlugins"
      | "installedRenderPlugins"
      | "celestialMode"
      | "geminiCelestialMode"
      | "claudePaperSun"
      | "grokEventHorizon"
      | "subagentTabBehavior"
    >
  >,
  options?: { readonly includeNotifications?: boolean },
): DevicePreferences {
  const includeNotifications = options?.includeNotifications ?? true;
  return {
    // A legacy snapshot (including the server seed on first write) can never
    // opt this device into a renderer plugin or a visual model picker.
    installedRenderPlugins: [],
    enabledRenderPlugins: [],
    celestialMode: DEFAULT_CELESTIAL_MODE,
    geminiCelestialMode: DEFAULT_GEMINI_CELESTIAL_MODE,
    claudePaperSun: DEFAULT_CLAUDE_PAPER_SUN,
    grokEventHorizon: DEFAULT_GROK_EVENT_HORIZON,
    languagePreference: source.languagePreference,
    chatClickBehavior: source.chatClickBehavior,
    // Existing users may keep all ordinary chats open. Do not infer a
    // matching preference for subagents from that independent setting.
    subagentTabBehavior: DEFAULT_SUBAGENT_TAB_BEHAVIOR,
    showDeskTabs: source.showDeskTabs,
    focusHideSidebar: source.focusHideSidebar,
    deskEnabled: source.deskEnabled,
    autoOpenPlanSidebar: source.autoOpenPlanSidebar,
    dismissedFirstRunHints: [...source.dismissedFirstRunHints],
    notificationsEnabled: includeNotifications ? source.notificationsEnabled : false,
    userInputNotificationsEnabled: includeNotifications
      ? source.userInputNotificationsEnabled
      : false,
    confirmThreadArchive: source.confirmThreadArchive,
    confirmThreadDelete: source.confirmThreadDelete,
    interfaceScalePercent: source.interfaceScalePercent,
    continueBackgroundAnimations: source.continueBackgroundAnimations,
    showSidebarSearch: source.showSidebarSearch,
    showSidebarDevBadge: source.showSidebarDevBadge,
    sidebarStarSpeed: source.sidebarStarSpeed,
    sidebarStarMotion: source.sidebarStarMotion,
    ambianceEnabled: source.ambianceEnabled,
    ambianceEffect: source.ambianceEffect,
    ambianceIntensity: source.ambianceIntensity,
    ambianceOpacity: source.ambianceOpacity,
    ambianceReactMode: source.ambianceReactMode,
    ambianceSurfaceSidebar: source.ambianceSurfaceSidebar,
    ambianceSurfaceThread: source.ambianceSurfaceThread,
    ambianceSurfaceComposer: source.ambianceSurfaceComposer,
    ambianceColor: source.ambianceColor,
    ambianceAtriumEnabled: source.ambianceAtriumEnabled,
    ambianceAtriumColor: source.ambianceAtriumColor,
    sidebarThreadPreviewCount: source.sidebarThreadPreviewCount,
    timestampFormat: source.timestampFormat,
    previewChatFiles: source.previewChatFiles,
    chatFileWordWrap: source.chatFileWordWrap,
    pdfSizingMode: source.pdfSizingMode,
    chatCopyFormat: source.chatCopyFormat,
  };
}

// ── Tier 3A & 3B key classifications (for clean routing & reset scoping) ────

export const SERVER_BRANDING_SETTING_KEYS = [
  "onboardingCompleted",
  "showSidebarMascot",
  "showSidebarAttribution",
  "brandWordmarkPrefix",
  "sidebarBrandImage",
  "sidebarImageSource",
  "sidebarBrandImageDataUrl",
  "appAccentColor",
  "themeAccentColor",
] as const satisfies ReadonlyArray<ClientSettingsKey>;

const SERVER_BRANDING_SETTING_KEY_SET = new Set<string>(SERVER_BRANDING_SETTING_KEYS);

export function isServerBrandingSettingKey(
  value: string,
): value is (typeof SERVER_BRANDING_SETTING_KEYS)[number] {
  return SERVER_BRANDING_SETTING_KEY_SET.has(value);
}

export const WORKSPACE_STATE_SETTING_KEYS = [
  "hiddenSidebarProjectKeys",
  "dismissedProviderUpdateNotificationKeys",
  "modelPricingOverrides",
  "dismissedTaskAtriumErrors",
  "favorites",
  "providerModelPreferences",
  "sidebarProjectGroupingMode",
  "sidebarProjectGroupingOverrides",
  "sidebarProjectSortOrder",
  "sidebarThreadSortOrder",
] as const satisfies ReadonlyArray<ClientSettingsKey>;

const WORKSPACE_STATE_SETTING_KEY_SET = new Set<string>(WORKSPACE_STATE_SETTING_KEYS);

export function isWorkspaceStateSettingKey(
  value: string,
): value is (typeof WORKSPACE_STATE_SETTING_KEYS)[number] {
  return WORKSPACE_STATE_SETTING_KEY_SET.has(value);
}
