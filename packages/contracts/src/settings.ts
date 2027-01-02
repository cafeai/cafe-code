import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  EnvironmentId,
  IsoDateTime,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
  TurnId,
} from "./baseSchemas.ts";
import {
  DEFAULT_GIT_TEXT_GENERATION_MODEL,
  DEFAULT_GIT_TEXT_GENERATION_REASONING_EFFORT,
  ProviderOptionSelections,
} from "./model.ts";
import { ModelSelection } from "./orchestration.ts";
import {
  ProviderDriverKind,
  ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  ProviderInstanceId,
} from "./providerInstance.ts";
import { EditorId } from "./editor.ts";

// ── Client Settings (local-only) ───────────────────────────────

// Presentation-only. Missing legacy preferences follow the primary system
// language; an explicit English selection must remain distinct from default.
export const UiLanguagePreference = Schema.Literals(["system", "en", "ja", "ko"]);
export type UiLanguagePreference = typeof UiLanguagePreference.Type;
export const DEFAULT_UI_LANGUAGE_PREFERENCE: UiLanguagePreference = "system";

export const TimestampFormat = Schema.Literals(["locale", "12-hour", "24-hour"]);
export type TimestampFormat = typeof TimestampFormat.Type;
export const DEFAULT_TIMESTAMP_FORMAT: TimestampFormat = "locale";

export const ChatCopyFormat = Schema.Literals(["markdown", "plainText"]);
export type ChatCopyFormat = typeof ChatCopyFormat.Type;
export const DEFAULT_CHAT_COPY_FORMAT: ChatCopyFormat = "markdown";

// One presentation preference for every PDF. Manual zoom, page coordinates,
// file identifiers and search history have no representation in this schema.
export const PdfSizingMode = Schema.Literals(["fit-width", "actual-size", "fit-window"]);
export type PdfSizingMode = typeof PdfSizingMode.Type;
export const DEFAULT_PDF_SIZING_MODE: PdfSizingMode = "fit-width";

export const DefaultEditorSelection = Schema.Union([Schema.Literal("system-default"), EditorId]);
export type DefaultEditorSelection = typeof DefaultEditorSelection.Type;
export const DEFAULT_DEFAULT_EDITOR: DefaultEditorSelection = "system-default";

export const PowerSaveBlockerMode = Schema.Literals(["off", "during-chats", "always"]);
export type PowerSaveBlockerMode = typeof PowerSaveBlockerMode.Type;
export const DEFAULT_POWER_SAVE_BLOCKER_MODE: PowerSaveBlockerMode = "off";

export const DEFAULT_CONTINUE_BACKGROUND_ANIMATIONS = false;
export const DEFAULT_CELESTIAL_MODE = false;
export const DEFAULT_GEMINI_CELESTIAL_MODE = false;
export const DEFAULT_CLAUDE_PAPER_SUN = false;
export const DEFAULT_GROK_EVENT_HORIZON = false;
export const DEFAULT_SHOW_SIDEBAR_SEARCH = true;
export const DEFAULT_SHOW_SIDEBAR_DEV_BADGE = true;
export const DEFAULT_SHOW_SIDEBAR_MASCOT = false;
export const DEFAULT_SHOW_SIDEBAR_ATTRIBUTION = true;
export const DEFAULT_DESK_ENABLED = true;
// Hidden sidebar projects are identified by the same physical key as manual
// order and grouping overrides (`<environmentId>:<normalized cwd>`). Keys are
// opaque presentation references, never paths the server acts on. Both bounds
// keep a corrupt or hostile settings file from growing renderer work; writers
// prune stale keys and drop the oldest entries before reaching the limit.
export const MAX_HIDDEN_SIDEBAR_PROJECT_KEYS = 512;
export const MAX_HIDDEN_SIDEBAR_PROJECT_KEY_LENGTH = 4096;
export const DEFAULT_BRAND_WORDMARK_PREFIX = "Cafe";
export const DEFAULT_SIDEBAR_BRAND_IMAGE_DATA_URL = "";
export const DEFAULT_SIDEBAR_BRAND_IMAGE = null;
export const DEFAULT_APP_ACCENT_COLOR = "";
export const DEFAULT_THEME_ACCENT_COLOR = "";
export const MIN_INTERFACE_SCALE_PERCENT = 80;
export const MAX_INTERFACE_SCALE_PERCENT = 130;
export const DEFAULT_INTERFACE_SCALE_PERCENT = 100;
export const MIN_SIDEBAR_STAR_SPEED = 0.25;
export const MAX_SIDEBAR_STAR_SPEED = 4;
export const DEFAULT_SIDEBAR_STAR_SPEED = 1;
export const MAX_BRAND_WORDMARK_PREFIX_LENGTH = 64;
export const MAX_SIDEBAR_BRAND_IMAGE_FILE_BYTES = 1_000_000;
export const MAX_SIDEBAR_BRAND_IMAGE_DATA_URL_LENGTH =
  Math.ceil((MAX_SIDEBAR_BRAND_IMAGE_FILE_BYTES * 4) / 3) + 128;
export const MAX_SIDEBAR_BRAND_IMAGE_DIMENSION = 4096;
export const MAX_SIDEBAR_BRAND_IMAGE_PIXEL_COUNT = 16_777_216;
export const MAX_SIDEBAR_BRAND_IMAGE_ID_LENGTH = 96;
export const MAX_SIDEBAR_BRAND_IMAGE_URL_LENGTH = 256;
export const SidebarBrandImageId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MAX_SIDEBAR_BRAND_IMAGE_ID_LENGTH),
  Schema.isPattern(/^sha256-[a-f0-9]{64}\.(?:gif|jpe?g|png|webp)$/),
);
export type SidebarBrandImageId = typeof SidebarBrandImageId.Type;
export const SidebarBrandImageMimeType = Schema.Literals([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
export type SidebarBrandImageMimeType = typeof SidebarBrandImageMimeType.Type;
export const SidebarBrandImageAsset = Schema.Struct({
  id: SidebarBrandImageId,
  url: TrimmedNonEmptyString.check(
    Schema.isMaxLength(MAX_SIDEBAR_BRAND_IMAGE_URL_LENGTH),
    Schema.isPattern(
      /^\/api\/branding\/sidebar-image\/sha256-[a-f0-9]{64}\.(?:gif|jpe?g|png|webp)$/,
    ),
  ),
  mimeType: SidebarBrandImageMimeType,
  width: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MAX_SIDEBAR_BRAND_IMAGE_DIMENSION }),
  ),
  height: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MAX_SIDEBAR_BRAND_IMAGE_DIMENSION }),
  ),
  sizeBytes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MAX_SIDEBAR_BRAND_IMAGE_FILE_BYTES }),
  ),
});
export type SidebarBrandImageAsset = typeof SidebarBrandImageAsset.Type;
/**
 * Which picture the sidebar shows while `showSidebarMascot` is on.
 * - `match`: the built-in mascot scene closest to the sidebar color.
 * - `custom`: the uploaded `sidebarBrandImage` (falls back to `match` until one exists).
 * - `auto`: settings saved before this choice existed; `custom` when an image
 *   was uploaded, otherwise `match`. New writes always store `match` or `custom`.
 */
export const SidebarImageSource = Schema.Literals(["auto", "match", "custom"]);
export type SidebarImageSource = typeof SidebarImageSource.Type;
export const DEFAULT_SIDEBAR_IMAGE_SOURCE: SidebarImageSource = "auto";
/**
 * Whether the decorative stars behind the sidebar drift.
 * - `drift`: always.
 * - `plugged-in`: only while this device reports external power. A device that
 *   cannot report its power source counts as plugged in.
 * - `still`: never. A still star field lets an idle window stop drawing.
 * - `off`: no star field at all.
 */
export const SidebarStarMotion = Schema.Literals(["drift", "plugged-in", "still", "off"]);
export type SidebarStarMotion = typeof SidebarStarMotion.Type;
export const DEFAULT_SIDEBAR_STAR_MOTION: SidebarStarMotion = "plugged-in";
export const SidebarStarSpeed = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_SIDEBAR_STAR_SPEED,
    maximum: MAX_SIDEBAR_STAR_SPEED,
  }),
);
export type SidebarStarSpeed = typeof SidebarStarSpeed.Type;
export const InterfaceScalePercent = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_INTERFACE_SCALE_PERCENT,
    maximum: MAX_INTERFACE_SCALE_PERCENT,
  }),
);
export type InterfaceScalePercent = typeof InterfaceScalePercent.Type;

// ── Model pricing (Usage page) ─────────────────────────────────────
//
// Cost on the Usage page is computed client-side from recorded token counters.
// A bundled rate table ships with the app so the page works out of the box;
// these overrides win over it, keyed by model id or by a prefix covering a
// family. Rates are USD per million tokens, matching provider price sheets.
// Models matched by neither are reported as unpriced rather than free.
export const MAX_MODEL_PRICING_OVERRIDES = 200;
export const MAX_MODEL_RATE_USD_PER_MILLION = 10_000;

const ModelRateValue = Schema.Number.check(
  Schema.isBetween({ minimum: 0, maximum: MAX_MODEL_RATE_USD_PER_MILLION }),
);

export const ModelRateOverride = Schema.Struct({
  input: ModelRateValue,
  cachedInput: ModelRateValue,
  cacheWrite: ModelRateValue,
  output: ModelRateValue,
});
export type ModelRateOverride = typeof ModelRateOverride.Type;

export const ModelPricingOverrides = Schema.Record(TrimmedNonEmptyString, ModelRateOverride);
export type ModelPricingOverrides = typeof ModelPricingOverrides.Type;
export const DEFAULT_MODEL_PRICING_OVERRIDES: ModelPricingOverrides = {};

// ── Ambiance (decorative weather layer) ────────────────────────────
//
// Purely cosmetic renderer state: an animated weather canvas drawn over the
// app chrome. Off by default so fresh installs keep the plain sidebar stars.
// All values are client settings so every connected renderer (Electron and
// browser) shares the same ambiance once the backend syncs client settings.
// Effects are split by rendering backend. The first five plus the canvas-2D
// additions draw on a 2D context; the rest are fullscreen-quad fragment
// shaders on a WebGL context. A canvas can only ever hold one context type, so
// the renderer mounts one canvas or the other for the selected effect — see
// `ambianceEffects.ts` for the backend/cost table the settings picker reads.
export const AmbianceEffect = Schema.Literals([
  // canvas 2D
  "stars",
  "rain",
  "snow",
  "matrix",
  "fire",
  "glass",
  "lattice",
  "blossom",
  // WebGL fullscreen quad
  "aurora",
  "grid",
  "horizon",
  "resonance",
  "converge",
  "beam",
  "terminal",
  "core",
]);
export type AmbianceEffect = typeof AmbianceEffect.Type;
export const DEFAULT_AMBIANCE_ENABLED = false;
export const DEFAULT_AMBIANCE_EFFECT: AmbianceEffect = "rain";
export const MIN_AMBIANCE_INTENSITY = 0;
export const MAX_AMBIANCE_INTENSITY = 1;
export const DEFAULT_AMBIANCE_INTENSITY = 0.55;
export const AmbianceIntensity = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_AMBIANCE_INTENSITY,
    maximum: MAX_AMBIANCE_INTENSITY,
  }),
);
export type AmbianceIntensity = typeof AmbianceIntensity.Type;
// Overall opacity of the weather layer, applied to the whole canvas. Intensity
// controls how *busy* the sky is; this controls how *strong* it reads, which
// matters because the catalog now ranges from a faint dot lattice to shaders
// that cover the viewport.
export const MIN_AMBIANCE_OPACITY = 0.05;
export const MAX_AMBIANCE_OPACITY = 1;
export const DEFAULT_AMBIANCE_OPACITY = 1;
export const AmbianceOpacity = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_AMBIANCE_OPACITY,
    maximum: MAX_AMBIANCE_OPACITY,
  }),
);
export type AmbianceOpacity = typeof AmbianceOpacity.Type;
// How much of the thread run the weather is allowed to react to:
// "off" ignores thread state entirely, "session" follows session lifecycle
// (starting/running/error/...), and "live" adds activity signals such as tool
// bursts, approval holds, and completion clears.
export const AmbianceReactMode = Schema.Literals(["off", "session", "live"]);
export type AmbianceReactMode = typeof AmbianceReactMode.Type;
export const DEFAULT_AMBIANCE_REACT_MODE: AmbianceReactMode = "live";
export const DEFAULT_AMBIANCE_SURFACE_SIDEBAR = true;
export const DEFAULT_AMBIANCE_SURFACE_THREAD = true;
export const DEFAULT_AMBIANCE_SURFACE_COMPOSER = true;
// Empty string means "follow the accent color configured in Appearance".
export const DEFAULT_AMBIANCE_COLOR = "";

// Task Atrium: a decorative read-only view of everything currently running,
// opened explicitly from the chat header and dismissed with Escape. It never
// appears on its own — no idle takeover, no taking over the empty pane — so the
// only thing the enabled setting controls is whether the button exists. Like
// the weather layer it never dispatches orchestration. Presentation-only error
// dismissals are persisted separately so a historical provider failure does
// not reappear after every restart.
export const DEFAULT_AMBIANCE_ATRIUM_ENABLED = false;
// Empty string means "follow the ambiance weather color", which itself falls
// back to the Appearance accent. An explicit value tints only the Atrium.
export const DEFAULT_AMBIANCE_ATRIUM_COLOR = "";

/**
 * Maximum number of historical Task Atrium failure occurrences retained in
 * client settings. The records are also compacted to one per scoped thread by
 * the renderer before each write. The schema bound is the final defensive
 * limit for imported or concurrently written settings files.
 */
export const MAX_TASK_ATRIUM_ERROR_DISMISSALS = 2_000;

/**
 * Identity of one dismissed Task Atrium error occurrence.
 *
 * Deliberately exclude provider error text, prompts, output, paths, and account
 * data. A turn id identifies turn-bound failures; the observed timestamp
 * distinguishes turnless session failures on the same thread. Neither path
 * persists potentially sensitive diagnostics.
 */
export const TaskAtriumErrorDismissal = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  turnId: Schema.NullOr(TurnId),
  observedAt: IsoDateTime,
});
export type TaskAtriumErrorDismissal = typeof TaskAtriumErrorDismissal.Type;

const TaskAtriumErrorDismissals = Schema.Array(TaskAtriumErrorDismissal).check(
  Schema.isMaxLength(MAX_TASK_ATRIUM_ERROR_DISMISSALS),
);

// Not trimmed: the key embeds a normalized path, and trimming could make it
// stop matching a project whose folder name ends in whitespace.
export const HiddenSidebarProjectKeys = Schema.Array(
  Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(MAX_HIDDEN_SIDEBAR_PROJECT_KEY_LENGTH),
  ),
).check(Schema.isMaxLength(MAX_HIDDEN_SIDEBAR_PROJECT_KEYS));
export type HiddenSidebarProjectKeys = typeof HiddenSidebarProjectKeys.Type;

export const SidebarProjectSortOrder = Schema.Literals(["updated_at", "created_at", "manual"]);
export type SidebarProjectSortOrder = typeof SidebarProjectSortOrder.Type;
export const DEFAULT_SIDEBAR_PROJECT_SORT_ORDER: SidebarProjectSortOrder = "updated_at";

export const SidebarThreadSortOrder = Schema.Literals(["updated_at", "created_at"]);
export type SidebarThreadSortOrder = typeof SidebarThreadSortOrder.Type;
export const DEFAULT_SIDEBAR_THREAD_SORT_ORDER: SidebarThreadSortOrder = "updated_at";

export const SidebarProjectGroupingMode = Schema.Literals([
  "repository",
  "repository_path",
  "separate",
]);
export type SidebarProjectGroupingMode = typeof SidebarProjectGroupingMode.Type;
export const DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE: SidebarProjectGroupingMode = "repository";
export const MIN_SIDEBAR_THREAD_PREVIEW_COUNT = 1;
export const MAX_SIDEBAR_THREAD_PREVIEW_COUNT = 15;
export const SidebarThreadPreviewCount = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_SIDEBAR_THREAD_PREVIEW_COUNT,
    maximum: MAX_SIDEBAR_THREAD_PREVIEW_COUNT,
  }),
);
export type SidebarThreadPreviewCount = typeof SidebarThreadPreviewCount.Type;
export const DEFAULT_SIDEBAR_THREAD_PREVIEW_COUNT: SidebarThreadPreviewCount = 6;

export const ChatClickBehavior = Schema.Literals(["preview", "open"]);
export type ChatClickBehavior = typeof ChatClickBehavior.Type;
export const DEFAULT_CHAT_CLICK_BEHAVIOR: ChatClickBehavior = "preview";

// Grouped chats have their own device-local opening policy. Keeping this out
// of ClientSettingsSchema prevents legacy server settings from selecting it.
export const SubagentTabBehavior = Schema.Literals(["sidebar", "preview", "open"]);
export type SubagentTabBehavior = typeof SubagentTabBehavior.Type;
export const DEFAULT_SUBAGENT_TAB_BEHAVIOR: SubagentTabBehavior = "sidebar";

export const ClientSettingsSchema = Schema.Struct({
  languagePreference: UiLanguagePreference.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_UI_LANGUAGE_PREFERENCE)),
  ),
  chatClickBehavior: ChatClickBehavior.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CHAT_CLICK_BEHAVIOR)),
  ),
  // Desk shows open chats as tabs in the top bar. When off, wide layouts keep
  // that bar (window controls, drag area, group actions) but show the active
  // chat's full header instead of the tab strip, so its name stays visible.
  // Presentation only: saved tabs, previews and splits are unchanged.
  showDeskTabs: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  focusHideSidebar: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Desk is the sidebar's open-chats view. When off, the sidebar always shows
  // Projects and hides the Desk/Projects switch. Presentation only: the saved
  // Desk layout and sidebar choice are kept, so turning it back on restores them.
  deskEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DESK_ENABLED)),
  ),
  // Projects the user moved into the sidebar's Hidden group. View-only: hiding
  // never changes, stops or deletes the project or its chats.
  hiddenSidebarProjectKeys: HiddenSidebarProjectKeys.pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  // The persisted key predates the composer task-progress control. It now
  // applies only to completed authored-plan documents. Runtime checklists
  // stay in the composer popover unless the user docks the separate session
  // rail; that placement is a local UI preference and must not follow this
  // auto-open setting.
  autoOpenPlanSidebar: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Per-device first-run flow. `onboardingCompleted` gates the full-screen
  // onboarding surface so it only appears on a fresh install (and never loops
  // back to itself once finished or skipped). `dismissedFirstRunHints` holds
  // the keys of the small post-onboarding nudges (e.g. "add your first
  // project") the user has dismissed — mirrors the
  // `dismissedProviderUpdateNotificationKeys` pattern so hints never resurface.
  onboardingCompleted: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  dismissedFirstRunHints: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  // Per-device: surface system notifications when a thread finishes running
  // (native notifications in the desktop app, Web Push in browsers). Off by
  // default; enabling may prompt for OS-level notification permission.
  notificationsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Independent opt-in for questions awaiting a response from this device.
  userInputNotificationsEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  confirmThreadArchive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  confirmThreadDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  dismissedProviderUpdateNotificationKeys: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  // Client-wide across visited servers; remote workspace settings never choose its size.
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
  showSidebarMascot: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SHOW_SIDEBAR_MASCOT)),
  ),
  showSidebarAttribution: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SHOW_SIDEBAR_ATTRIBUTION)),
  ),
  brandWordmarkPrefix: TrimmedString.check(
    Schema.isMaxLength(MAX_BRAND_WORDMARK_PREFIX_LENGTH),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_BRAND_WORDMARK_PREFIX))),
  sidebarBrandImage: Schema.NullOr(SidebarBrandImageAsset).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_BRAND_IMAGE)),
  ),
  sidebarImageSource: SidebarImageSource.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_IMAGE_SOURCE)),
  ),
  // Legacy migration input only. New upload flows store `sidebarBrandImage`
  // metadata while image bytes live in the authenticated server asset store.
  sidebarBrandImageDataUrl: TrimmedString.check(
    Schema.isMaxLength(MAX_SIDEBAR_BRAND_IMAGE_DATA_URL_LENGTH),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_BRAND_IMAGE_DATA_URL))),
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
  modelPricingOverrides: ModelPricingOverrides.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_MODEL_PRICING_OVERRIDES)),
  ),
  ambianceAtriumColor: TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AMBIANCE_ATRIUM_COLOR)),
  ),
  dismissedTaskAtriumErrors: TaskAtriumErrorDismissals.pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  themeAccentColor: TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_THEME_ACCENT_COLOR)),
  ),
  appAccentColor: TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_APP_ACCENT_COLOR)),
  ),
  defaultEditor: DefaultEditorSelection.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DEFAULT_EDITOR)),
  ),
  // Model favorites. Historically keyed by provider kind, now
  // widened to `ProviderInstanceId` so users can favorite a specific model
  // on a custom provider instance (e.g. "Codex Personal · gpt-5") without
  // the UI collapsing it into the same bucket as the default Codex. The
  // widening is backward-compatible by construction: prior provider-kind
  // strings satisfy the `ProviderInstanceId` slug schema, so previously
  // persisted favorites decode unchanged and continue to point at the
  // default instance for their kind (because `defaultInstanceIdForDriver(kind)`
  // uses the same slug). The field name is kept as `provider` for storage
  // stability; new call sites should treat the value as an instance id.
  favorites: Schema.Array(
    Schema.Struct({
      provider: ProviderInstanceId,
      model: TrimmedNonEmptyString,
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  providerModelPreferences: Schema.Record(
    ProviderInstanceId,
    Schema.Struct({
      hiddenModels: Schema.Array(Schema.String).pipe(
        Schema.withDecodingDefault(Effect.succeed([])),
      ),
      modelOrder: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  powerSaveBlockerMode: PowerSaveBlockerMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_POWER_SAVE_BLOCKER_MODE)),
  ),
  keepAwakeWithLidClosed: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  sidebarProjectGroupingMode: SidebarProjectGroupingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE)),
  ),
  sidebarProjectGroupingOverrides: Schema.Record(
    TrimmedNonEmptyString,
    SidebarProjectGroupingMode,
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  sidebarProjectSortOrder: SidebarProjectSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_SORT_ORDER)),
  ),
  sidebarThreadSortOrder: SidebarThreadSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_SORT_ORDER)),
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
  chatFileWordWrap: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  pdfSizingMode: PdfSizingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PDF_SIZING_MODE)),
  ),
  chatCopyFormat: ChatCopyFormat.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CHAT_COPY_FORMAT)),
  ),
});
export type ClientSettings = typeof ClientSettingsSchema.Type;

export const DEFAULT_CLIENT_SETTINGS: ClientSettings = Schema.decodeSync(ClientSettingsSchema)({});

export type ClientSettingsKey = keyof ClientSettings;

export class ClientSettingsError extends Schema.TaggedErrorClass<ClientSettingsError>()(
  "ClientSettingsError",
  {
    settingsPath: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Client settings error at ${this.settingsPath}: ${this.detail}`;
  }
}

// ── Server Settings (server-authoritative) ────────────────────

const makeBinaryPathSetting = (fallback: string) =>
  TrimmedString.pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transformOrFail({
        decode: (value) => Effect.succeed(value || fallback),
        encode: (value) => Effect.succeed(value),
      }),
    ),
    Schema.withDecodingDefault(Effect.succeed(fallback)),
  );

export const ProviderCliRuntimeSource = Schema.Literals(["system", "bundled", "managed"]);
export type ProviderCliRuntimeSource = typeof ProviderCliRuntimeSource.Type;

const ProviderCliRuntimeSourceOptions = [
  {
    value: "system",
    label: "System CLI",
    description: "Use the provider CLI from PATH or the configured binary path.",
  },
  {
    value: "managed",
    label: "Cafe-managed",
    description: "Installed and updated directly by Cafe Code.",
  },
  {
    value: "bundled",
    label: "Bundled runtime",
    description: "Use Cafe Code's managed Windows runtime and provider install.",
  },
] as const;

const ProviderCliRuntimeSourceSetting = ProviderCliRuntimeSource.pipe(
  Schema.withDecodingDefault(Effect.succeed("system" as const)),
);

export type ProviderSettingsFormControl =
  | "text"
  | "password"
  | "textarea"
  | "switch"
  | "select"
  | "number";

export interface ProviderSettingsFormOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string | undefined;
}

export interface ProviderSettingsFormAnnotation {
  readonly control?: ProviderSettingsFormControl | undefined;
  readonly options?: ReadonlyArray<ProviderSettingsFormOption> | undefined;
  readonly placeholder?: string | undefined;
  readonly hidden?: boolean | undefined;
  readonly clearWhenEmpty?: "omit" | "persist" | undefined;
  // Step increment for `control: "number"` fields. Defaults to `1` in the
  // renderer when omitted.
  readonly step?: number | undefined;
  // Lower bound for `control: "number"` fields, enforced by the renderer's
  // validation and used as the input's `min` attribute. Omit for no lower
  // bound.
  readonly minimum?: number | undefined;
  // Upper bound for `control: "number"` fields, enforced by the renderer's
  // validation and used as the input's `max` attribute. Omit for no upper
  // bound.
  readonly maximum?: number | undefined;
  // Whether `control: "number"` fields reject non-integer input. Defaults to
  // allowing fractional values when omitted.
  readonly integerOnly?: boolean | undefined;
}

export interface ProviderSettingsFormSchemaAnnotation {
  readonly order?: readonly string[] | undefined;
}

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      readonly providerSettingsForm?: ProviderSettingsFormAnnotation | undefined;
      readonly providerSettingsFormSchema?: ProviderSettingsFormSchemaAnnotation | undefined;
    }
  }
}

export type ProviderSettingsOrder<Fields extends Schema.Struct.Fields> = readonly Extract<
  keyof Fields,
  string
>[];

export function makeProviderSettingsSchema<const Fields extends Schema.Struct.Fields>(
  fields: Fields,
  options?: {
    readonly order?: ProviderSettingsOrder<Fields> | undefined;
  },
): Schema.Struct<Fields> {
  return Schema.Struct(fields).pipe(
    Schema.annotate({
      providerSettingsFormSchema:
        options?.order === undefined ? undefined : { order: options.order },
    }),
  );
}

export const CodexAutoCompactTokenLimit = Schema.Int.check(Schema.isGreaterThan(0));
export type CodexAutoCompactTokenLimit = typeof CodexAutoCompactTokenLimit.Type;

// Codex counts only spawned agent threads against this limit; the primary
// thread is separate. The provider default is model/backend-specific, so Cafe
// leaves this setting absent unless the user explicitly overrides it. The
// rust-v0.154.0 config audit confirms that upstream accepts positive usize
// values without this upper bound; 64 is Cafe's own resource safety ceiling,
// not a provider default (codex-rs/config/src/config_toml.rs, AgentsToml).
export const CODEX_MAX_CONCURRENT_SUBAGENTS = 64;
export const CodexMaxConcurrentSubagents = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: CODEX_MAX_CONCURRENT_SUBAGENTS }),
);
export type CodexMaxConcurrentSubagents = typeof CodexMaxConcurrentSubagents.Type;

export const CodexSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("codex").pipe(
      Schema.annotateKey({
        title: "Binary path",
        providerSettingsForm: { placeholder: "codex", clearWhenEmpty: "omit" },
      }),
    ),
    runtimeSource: ProviderCliRuntimeSourceSetting.pipe(
      Schema.annotateKey({
        title: "Runtime",
        providerSettingsForm: {
          control: "select",
          options: ProviderCliRuntimeSourceOptions,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Codex home folder",
        documentation: "Sets CODEX_HOME, the folder for Codex config, sign-in and history.",
        providerSettingsForm: {
          placeholder: "~/.codex",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    shadowHomePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Shadow home folder",
        description: "Separate sign-in that shares this home's history and config.",
        documentation:
          "Sign-in is kept in a private file; config, history and the history database stay shared. Use a different Codex home folder for separate history.",
        providerSettingsForm: {
          placeholder: "~/.codex-cafecode/personal",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    maxConcurrentSubagents: Schema.optionalKey(CodexMaxConcurrentSubagents).pipe(
      Schema.annotateKey({
        title: "Maximum concurrent subagents",
        description:
          "Spawned agents open at once (1–64; main agent excluded). Blank: Codex default.",
        documentation:
          "Blank uses the model, backend and config defaults: without an override, V2 models allow 3 spawned agents and V1 models allow 6.",
        providerSettingsForm: {
          control: "number",
          step: 1,
          minimum: 1,
          maximum: CODEX_MAX_CONCURRENT_SUBAGENTS,
          integerOnly: true,
          placeholder: "Provider default",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    autoCompactTokenLimit: Schema.optionalKey(CodexAutoCompactTokenLimit).pipe(
      Schema.annotateKey({
        title: "Auto-compact override",
        description: "Requested compaction threshold. An explicit value takes precedence.",
        documentation:
          "Blank follows an active context-window override; otherwise Codex configuration and model defaults apply. Native limits still apply.",
        providerSettingsForm: {
          control: "number",
          step: 1_000,
          minimum: 1,
          integerOnly: true,
          clearWhenEmpty: "omit",
        },
      }),
    ),
  },
  {
    order: [
      "runtimeSource",
      "binaryPath",
      "homePath",
      "shadowHomePath",
      "maxConcurrentSubagents",
      "autoCompactTokenLimit",
    ],
  },
);
export type CodexSettings = typeof CodexSettings.Type;

// Claude Code exposes this through CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS,
// not an Agent SDK query option. Upstream defaults to 20 and accepts positive
// whole numbers; 64 is Cafe's resource safety ceiling. This governs Agent-tool
// admission only: resumes, manual forks, workflows/teams and ultracode have
// different semantics, so it must not be presented as a total-work hard cap.
// https://code.claude.com/docs/en/sub-agents#concurrent-subagent-limit
export const CLAUDE_MAX_CONCURRENT_SUBAGENTS = 64;
export const ClaudeMaxConcurrentSubagents = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: CLAUDE_MAX_CONCURRENT_SUBAGENTS }),
);
export type ClaudeMaxConcurrentSubagents = typeof ClaudeMaxConcurrentSubagents.Type;

// Claude Code owns the model-specific output ceiling and clamps a configured
// CLAUDE_CODE_MAX_OUTPUT_TOKENS above it. Cafe bounds its explicit preference
// separately at its supported 128,000-token range, not a universal upstream
// maximum (gateway capabilities can differ). Malformed/unbounded persisted
// numbers cannot reach a child environment. Omission retains native policy.
// https://code.claude.com/docs/en/env-vars#claude_code_max_output_tokens
export const CLAUDE_MAX_OUTPUT_TOKENS = 128_000;
export const ClaudeMaxOutputTokens = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: CLAUDE_MAX_OUTPUT_TOKENS }),
);
export type ClaudeMaxOutputTokens = typeof ClaudeMaxOutputTokens.Type;

export const ClaudeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("claude").pipe(
      Schema.annotateKey({
        title: "Binary path",
        providerSettingsForm: { placeholder: "claude", clearWhenEmpty: "omit" },
      }),
    ),
    runtimeSource: ProviderCliRuntimeSourceSetting.pipe(
      Schema.annotateKey({
        title: "Runtime",
        providerSettingsForm: {
          control: "select",
          options: ProviderCliRuntimeSourceOptions,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Claude home folder",
        description: "Keeps this account's Claude sign-in and settings separate.",
        documentation: "Sets HOME when running Claude, so its .claude.json and .claude live here.",
        providerSettingsForm: { placeholder: "~", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    maxConcurrentSubagents: Schema.optionalKey(ClaudeMaxConcurrentSubagents).pipe(
      Schema.annotateKey({
        title: "Agent-tool concurrency limit",
        description:
          "Max Agent-tool subagents, 1–64. Blank: inherited or 20. Change between sessions.",
        documentation:
          "Sets CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS (Claude Code 2.1.217+). Saving reloads this account. Limits Agent-tool spawning, not all running work: resumes and manual forks can exceed it, ultracode is exempt, and workflows/teams use separate limits.",
        providerSettingsForm: {
          control: "number",
          step: 1,
          minimum: 1,
          maximum: CLAUDE_MAX_CONCURRENT_SUBAGENTS,
          integerOnly: true,
          placeholder: "Inherited / provider default",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    maxOutputTokens: Schema.optionalKey(ClaudeMaxOutputTokens).pipe(
      Schema.annotateKey({
        title: "Maximum response tokens",
        description: "Cafe supports 1–128,000 response tokens. Blank: inherited or model default.",
        documentation:
          "Sets CLAUDE_CODE_MAX_OUTPUT_TOKENS for new chat queries, subject to the model's ceiling. Larger budgets can increase output cost and reduce context room before compaction. Saving reloads this account: change between sessions. Metadata helpers and login/health checks keep their existing output policy.",
        providerSettingsForm: {
          control: "number",
          step: 1,
          minimum: 1,
          maximum: CLAUDE_MAX_OUTPUT_TOKENS,
          integerOnly: true,
          placeholder: "Inherited / model default",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    launchArgs: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Additional CLI arguments passed on session start.",
        providerSettingsForm: {
          placeholder: "e.g. --chrome",
          clearWhenEmpty: "omit",
        },
      }),
    ),
  },
  {
    order: [
      "runtimeSource",
      "binaryPath",
      "homePath",
      "maxConcurrentSubagents",
      "maxOutputTokens",
      "launchArgs",
    ],
  },
);
export type ClaudeSettings = typeof ClaudeSettings.Type;

export const AxiomSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    // Empty selects automatic discovery. A saved executable name is always an explicit choice.
    binaryPath: makeBinaryPathSetting("").pipe(
      Schema.annotateKey({
        title: "Binary path",
        providerSettingsForm: { placeholder: "astreaai", clearWhenEmpty: "omit" },
      }),
    ),
  },
  { order: ["binaryPath"] },
);
export type AxiomSettings = typeof AxiomSettings.Type;

export const GrokSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    // This records explicit consent to qualify the provider for Full access
    // when a protected health probe cannot start. Absence is deliberately not
    // consent, and the thread's existing access controls remain authoritative
    // for every actual session; this is never a runtime permission default.
    allowUnsandboxedProbe: Schema.optionalKey(Schema.Boolean).pipe(
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("grok").pipe(
      Schema.annotateKey({
        title: "Binary path",
        providerSettingsForm: { placeholder: "grok", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Grok home folder",
        description: "Blank reuses your existing grok login.",
        documentation: "Sets GROK_HOME for this account.",
        providerSettingsForm: { placeholder: "Default Grok home", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["binaryPath", "homePath"] },
);
export type GrokSettings = typeof GrokSettings.Type;

/** Explicit providerInstances entry for Google's standalone Antigravity CLI. */
export const GeminiSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    runtimeSource: ProviderCliRuntimeSourceSetting.pipe(
      Schema.annotateKey({
        title: "Runtime",
        providerSettingsForm: {
          control: "select",
          options: ProviderCliRuntimeSourceOptions,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    binaryPath: makeBinaryPathSetting("agy").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the standalone Google Antigravity CLI.",
        providerSettingsForm: { placeholder: "agy", clearWhenEmpty: "omit" },
      }),
    ),
  },
  { order: ["runtimeSource", "binaryPath"] },
);
export type GeminiSettings = typeof GeminiSettings.Type;

/** Muse is opt-in and uses the backend's native subscription login. */
export const MuseSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("muse").pipe(
      Schema.annotateKey({
        title: "Binary path",
        providerSettingsForm: { placeholder: "muse", clearWhenEmpty: "omit" },
      }),
    ),
  },
  { order: ["binaryPath"] },
);
export type MuseSettings = typeof MuseSettings.Type;

export const OpenCodeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    runtimeSource: ProviderCliRuntimeSourceSetting.pipe(
      Schema.annotateKey({
        title: "Runtime",
        providerSettingsForm: {
          control: "select",
          options: ProviderCliRuntimeSourceOptions,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    binaryPath: makeBinaryPathSetting("opencode").pipe(
      Schema.annotateKey({
        title: "Binary path",
        providerSettingsForm: { placeholder: "opencode", clearWhenEmpty: "omit" },
      }),
    ),
    serverUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server URL",
        description: "Blank: Cafe Code starts a local OpenCode server.",
        providerSettingsForm: {
          placeholder: "http://127.0.0.1:4096",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverPassword: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server password",
        description: "Only needed for an external server.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Optional",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverPasswordRedacted: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["runtimeSource", "binaryPath", "serverUrl", "serverPassword"],
  },
);
export type OpenCodeSettings = typeof OpenCodeSettings.Type;

export const ObservabilitySettings = Schema.Struct({
  otlpTracesUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  otlpMetricsUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type ObservabilitySettings = typeof ObservabilitySettings.Type;

/** Built-in accounts without a legacy providers.<driver> settings bucket.
 * Saved entries replace the whole default envelope, including disabled or
 * custom-driver entries. No provider profile or credentials are written.
 */
export const DEFAULT_PROVIDER_INSTANCES: ProviderInstanceConfigMap = {
  [ProviderInstanceId.make("axiom")]: { driver: ProviderDriverKind.make("axiom"), enabled: true },
};

const ProviderInstances = Schema.Record(ProviderInstanceId, ProviderInstanceConfig);

export const RelayNetworkSettings = Schema.Struct({
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  rootPublicKey: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/)),
  bootstrapUrls: Schema.Array(Schema.String.check(Schema.isMaxLength(256))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(3),
  ),
  minimumRevision: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
  viewerOrigin: Schema.String.check(Schema.isMaxLength(256)),
});
export type RelayNetworkSettings = typeof RelayNetworkSettings.Type;

export const MAX_HTTPS_CERTIFICATE_NAMES = 32;

/** Accept only DNS names and exact IP literals for a certificate's SAN list. */
export function normalizeHttpsCertificateName(input: string): string | null {
  const value = input.trim().toLowerCase();
  if (value.includes(":")) {
    const literal = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
    if (!/^[0-9a-f:.]+$/.test(literal)) return null;
    try {
      return new URL(`http://[${literal}]`).hostname.slice(1, -1);
    } catch {
      return null;
    }
  }

  const name = value.replace(/\.$/, "");
  if (/^[0-9.]+$/.test(name)) {
    const octets = name.split(".");
    return value === name &&
      octets.length === 4 &&
      octets.every((octet) => /^(0|[1-9][0-9]{0,2})$/.test(octet) && Number(octet) <= 255)
      ? name
      : null;
  }

  const wildcard = name.startsWith("*.");
  const labels = (wildcard ? name.slice(2) : name).split(".");
  if (name.length > 253 || (wildcard && labels.length < 2)) return null;
  if (/^(?:[0-9]+|0x[0-9a-f]*)$/.test(labels.at(-1) ?? "")) return null;
  return labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    ? name
    : null;
}

const HttpsCertificateNames = Schema.Array(
  Schema.String.check(Schema.makeFilter((value) => normalizeHttpsCertificateName(value) === value)),
).check(Schema.isMaxLength(MAX_HTTPS_CERTIFICATE_NAMES));

export const ServerSettings = Schema.Struct({
  deleteProviderHistory: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Null preserves already provisioned private-pilot profiles on upgrade.
  relayEnabled: Schema.NullOr(Schema.Boolean).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  relayP2pEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  relayNetworks: Schema.Array(RelayNetworkSettings)
    .check(Schema.isMaxLength(4))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  httpsCertificateNames: HttpsCertificateNames.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  // Cafe management MCP only; preserve its existing endpoint on upgrade.
  mcpEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Separate owner opt-in for new Codex sessions on the provider host.
  codexComputerUseEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  enableAssistantStreaming: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  addProjectBaseDirectory: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  textGenerationModelSelection: ModelSelection.pipe(
    Schema.withDecodingDefault(
      Effect.succeed({
        instanceId: ProviderInstanceId.make("codex"),
        model: DEFAULT_GIT_TEXT_GENERATION_MODEL,
        options: [{ id: "reasoningEffort", value: DEFAULT_GIT_TEXT_GENERATION_REASONING_EFFORT }],
      }),
    ),
  ),

  // Legacy single-instance-per-driver settings. Continues to be the source
  // of truth until `providerInstances` (below) lands per-driver migration
  // shims and the server starts hydrating instances from it. Driver-specific
  // schemas live here for the duration of the migration; once each driver
  // owns its config in its own package, this struct shrinks to nothing and
  // is removed entirely.
  providers: Schema.Struct({
    codex: CodexSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    claudeAgent: ClaudeSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    grok: GrokSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    opencode: OpenCodeSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  // New driver-agnostic instance map. Keyed by `ProviderInstanceId`; values
  // are `ProviderInstanceConfig` envelopes. The driver-specific config blob
  // is `Schema.Unknown` at this layer so envelopes with unknown drivers
  // (forks, downgrades, in-flight PR branches) round-trip without loss.
  // See providerInstance.ts for the forward/backward compatibility invariant.
  providerInstances: ProviderInstances.pipe(
    Schema.decodeTo(
      Schema.toType(ProviderInstances),
      SchemaTransformation.transformOrFail({
        decode: (instances) => Effect.succeed({ ...DEFAULT_PROVIDER_INSTANCES, ...instances }),
        encode: (instances) => Effect.succeed(instances),
      }),
    ),
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  // The provider instance new chats start on. `null` keeps the historical
  // behavior (sticky last-used selection, then the project default). The
  // referenced instance may be missing or disabled after settings churn;
  // consumers must treat that as unset rather than failing.
  defaultProviderInstanceId: Schema.NullOr(ProviderInstanceId).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  observability: ObservabilitySettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  usageStatsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type ServerSettings = typeof ServerSettings.Type;

export const DEFAULT_SERVER_SETTINGS: ServerSettings = Schema.decodeSync(ServerSettings)({});

export class ServerSettingsError extends Schema.TaggedErrorClass<ServerSettingsError>()(
  "ServerSettingsError",
  {
    settingsPath: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Server settings error at ${this.settingsPath}: ${this.detail}`;
  }
}

// ── Unified type ─────────────────────────────────────────────────────

// New device-only preferences have no legacy server-side settings to migrate.
// Keep the IDs opaque here so an older client can read a newer device file.
export const RenderPluginId = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z][a-z0-9-]*$/),
);
export const EnabledRenderPlugins = Schema.Array(RenderPluginId).check(Schema.isMaxLength(64));

export type UnifiedSettings = ServerSettings &
  ClientSettings & {
    readonly celestialMode: boolean;
    readonly geminiCelestialMode: boolean;
    readonly claudePaperSun: boolean;
    readonly grokEventHorizon: boolean;
    readonly subagentTabBehavior: SubagentTabBehavior;
    readonly enabledRenderPlugins: typeof EnabledRenderPlugins.Type;
  };
export const DEFAULT_UNIFIED_SETTINGS: UnifiedSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  ...DEFAULT_CLIENT_SETTINGS,
  celestialMode: DEFAULT_CELESTIAL_MODE,
  geminiCelestialMode: DEFAULT_GEMINI_CELESTIAL_MODE,
  claudePaperSun: DEFAULT_CLAUDE_PAPER_SUN,
  grokEventHorizon: DEFAULT_GROK_EVENT_HORIZON,
  subagentTabBehavior: DEFAULT_SUBAGENT_TAB_BEHAVIOR,
  enabledRenderPlugins: [],
};

// ── Server Settings Patch (replace with a Schema.deepPartial if available) ──────────────────────────────────────────

const ModelSelectionPatch = Schema.Struct({
  instanceId: Schema.optionalKey(ProviderInstanceId),
  model: Schema.optionalKey(TrimmedNonEmptyString),
  options: Schema.optionalKey(ProviderOptionSelections),
});

const CodexSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  runtimeSource: Schema.optionalKey(ProviderCliRuntimeSource),
  homePath: Schema.optionalKey(TrimmedString),
  shadowHomePath: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
  maxConcurrentSubagents: Schema.optionalKey(CodexMaxConcurrentSubagents),
  autoCompactTokenLimit: Schema.optionalKey(CodexAutoCompactTokenLimit),
});

const ClaudeSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  runtimeSource: Schema.optionalKey(ProviderCliRuntimeSource),
  homePath: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
  maxConcurrentSubagents: Schema.optionalKey(ClaudeMaxConcurrentSubagents),
  maxOutputTokens: Schema.optionalKey(ClaudeMaxOutputTokens),
  launchArgs: Schema.optionalKey(TrimmedString),
});

const GrokSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  allowUnsandboxedProbe: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  homePath: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

const OpenCodeSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  runtimeSource: Schema.optionalKey(ProviderCliRuntimeSource),
  serverUrl: Schema.optionalKey(TrimmedString),
  serverPassword: Schema.optionalKey(TrimmedString),
  serverPasswordRedacted: Schema.optionalKey(Schema.Boolean),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

export const ServerSettingsPatch = Schema.Struct({
  deleteProviderHistory: Schema.optionalKey(Schema.Boolean),
  relayEnabled: Schema.optionalKey(Schema.Boolean),
  relayP2pEnabled: Schema.optionalKey(Schema.Boolean),
  relayNetworks: Schema.optionalKey(
    Schema.Array(RelayNetworkSettings).check(Schema.isMaxLength(4)),
  ),
  httpsCertificateNames: Schema.optionalKey(HttpsCertificateNames),
  mcpEnabled: Schema.optionalKey(Schema.Boolean),
  codexComputerUseEnabled: Schema.optionalKey(Schema.Boolean),
  // Server settings
  enableAssistantStreaming: Schema.optionalKey(Schema.Boolean),
  addProjectBaseDirectory: Schema.optionalKey(TrimmedString),
  textGenerationModelSelection: Schema.optionalKey(ModelSelectionPatch),
  observability: Schema.optionalKey(
    Schema.Struct({
      otlpTracesUrl: Schema.optionalKey(TrimmedString),
      otlpMetricsUrl: Schema.optionalKey(TrimmedString),
    }),
  ),
  providers: Schema.optionalKey(
    Schema.Struct({
      codex: Schema.optionalKey(CodexSettingsPatch),
      claudeAgent: Schema.optionalKey(ClaudeSettingsPatch),
      grok: Schema.optionalKey(GrokSettingsPatch),
      opencode: Schema.optionalKey(OpenCodeSettingsPatch),
    }),
  ),
  // Whole-map replacement for the new instance config. Patching individual
  // entries is intentionally out of scope: the map is small, and partial
  // patches risk leaving driver-specific config in a half-merged state.
  // The web UI sends a fully-formed map every time it edits this field.
  providerInstances: Schema.optionalKey(Schema.Record(ProviderInstanceId, ProviderInstanceConfig)),
  defaultProviderInstanceId: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
  usageStatsEnabled: Schema.optionalKey(Schema.Boolean),
});
export type ServerSettingsPatch = typeof ServerSettingsPatch.Type;

export const ClientSettingsPatch = Schema.Struct({
  languagePreference: Schema.optionalKey(UiLanguagePreference),
  chatClickBehavior: Schema.optionalKey(ChatClickBehavior),
  showDeskTabs: Schema.optionalKey(Schema.Boolean),
  focusHideSidebar: Schema.optionalKey(Schema.Boolean),
  deskEnabled: Schema.optionalKey(Schema.Boolean),
  hiddenSidebarProjectKeys: Schema.optionalKey(HiddenSidebarProjectKeys),
  autoOpenPlanSidebar: Schema.optionalKey(Schema.Boolean),
  onboardingCompleted: Schema.optionalKey(Schema.Boolean),
  dismissedFirstRunHints: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  notificationsEnabled: Schema.optionalKey(Schema.Boolean),
  userInputNotificationsEnabled: Schema.optionalKey(Schema.Boolean),
  confirmThreadArchive: Schema.optionalKey(Schema.Boolean),
  confirmThreadDelete: Schema.optionalKey(Schema.Boolean),
  dismissedProviderUpdateNotificationKeys: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  interfaceScalePercent: Schema.optionalKey(InterfaceScalePercent),
  continueBackgroundAnimations: Schema.optionalKey(Schema.Boolean),
  showSidebarSearch: Schema.optionalKey(Schema.Boolean),
  showSidebarDevBadge: Schema.optionalKey(Schema.Boolean),
  showSidebarMascot: Schema.optionalKey(Schema.Boolean),
  showSidebarAttribution: Schema.optionalKey(Schema.Boolean),
  brandWordmarkPrefix: Schema.optionalKey(
    TrimmedString.check(Schema.isMaxLength(MAX_BRAND_WORDMARK_PREFIX_LENGTH)),
  ),
  sidebarBrandImageDataUrl: Schema.optionalKey(
    TrimmedString.check(Schema.isMaxLength(MAX_SIDEBAR_BRAND_IMAGE_DATA_URL_LENGTH)),
  ),
  sidebarBrandImage: Schema.optionalKey(Schema.NullOr(SidebarBrandImageAsset)),
  sidebarImageSource: Schema.optionalKey(SidebarImageSource),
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
  modelPricingOverrides: Schema.optionalKey(ModelPricingOverrides),
  dismissedTaskAtriumErrors: Schema.optionalKey(TaskAtriumErrorDismissals),
  themeAccentColor: Schema.optionalKey(TrimmedString),
  appAccentColor: Schema.optionalKey(TrimmedString),
  defaultEditor: Schema.optionalKey(DefaultEditorSelection),
  favorites: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        provider: ProviderInstanceId,
        model: TrimmedNonEmptyString,
      }),
    ),
  ),
  providerModelPreferences: Schema.optionalKey(
    Schema.Record(
      ProviderInstanceId,
      Schema.Struct({
        hiddenModels: Schema.Array(Schema.String).pipe(
          Schema.withDecodingDefault(Effect.succeed([])),
        ),
        modelOrder: Schema.Array(Schema.String).pipe(
          Schema.withDecodingDefault(Effect.succeed([])),
        ),
      }),
    ),
  ),
  powerSaveBlockerMode: Schema.optionalKey(PowerSaveBlockerMode),
  keepAwakeWithLidClosed: Schema.optionalKey(Schema.Boolean),
  sidebarProjectGroupingMode: Schema.optionalKey(SidebarProjectGroupingMode),
  sidebarProjectGroupingOverrides: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, SidebarProjectGroupingMode),
  ),
  sidebarProjectSortOrder: Schema.optionalKey(SidebarProjectSortOrder),
  sidebarThreadSortOrder: Schema.optionalKey(SidebarThreadSortOrder),
  sidebarThreadPreviewCount: Schema.optionalKey(SidebarThreadPreviewCount),
  timestampFormat: Schema.optionalKey(TimestampFormat),
  previewChatFiles: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  chatFileWordWrap: Schema.optionalKey(Schema.Boolean),
  pdfSizingMode: Schema.optionalKey(PdfSizingMode),
  chatCopyFormat: Schema.optionalKey(ChatCopyFormat),
});
export type ClientSettingsPatch = typeof ClientSettingsPatch.Type;
