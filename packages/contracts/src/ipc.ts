import type {
  ProviderTaskControlInput,
  ProviderTaskControlResult,
} from "./providerTaskControls.ts";
import type {
  ProviderRespondToInteractionInput,
  ProviderResolveInteractionUrlInput,
} from "./providerInteraction.ts";
import type {
  VcsSwitchRefInput,
  VcsSwitchRefResult,
  VcsCreateRefInput,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  GitPullRequestRefInput,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsInitInput,
  VcsListRefsInput,
  VcsListRefsResult,
  VcsPullInput,
  VcsPullResult,
  VcsRemoveWorktreeInput,
  GitResolvePullRequestResult,
  VcsStatusInput,
  VcsStatusResult,
  VcsCreateRefResult,
} from "./git.ts";
import type { FilesystemBrowseInput, FilesystemBrowseResult } from "./filesystem.ts";
import type { SavePngInput, SavePngResult } from "./imageExport.ts";
import type { DesktopAppIconState, SetDesktopAppIconInput } from "./appIcon.ts";
import type {
  DesktopNotificationDiagnostics,
  DesktopNotificationInput,
  DesktopNotificationPermissionResult,
  DesktopNotificationResult,
} from "./desktopNotifications.ts";
import type {
  ClientReportPresenceInput,
  OrchestrationMarkThreadReadInput,
  OrchestrationMarkThreadReadResult,
  ServerNotificationStreamEvent,
} from "./notifications.ts";
import type { VisualizationDesktopBridge } from "./visualizationHost.ts";
import type {
  VisualizationListInput,
  VisualizationListResult,
  VisualizationDetailsInput,
  VisualizationDetailsResult,
  VisualizationInlineInput,
  VisualizationInlineResult,
  VisualizationInlineFrameInput,
  VisualizationInlineFrameResult,
  VisualizationInlineFrameRetireResult,
  VisualizationViewerInput,
  VisualizationViewerTicketResult,
  VisualizationDiscardViewerTicketInput,
  VisualizationDiscardViewerTicketResult,
  VisualizationExportHtmlResult,
} from "./visualizationApi.ts";
import type {
  McpAppPrepareInput,
  McpAppPrepareResult,
  McpAppResolveInput,
  McpAppReply,
  McpAppConsentDetailsInput,
} from "./mcpApps.ts";
import type {
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "./project.ts";
import type { ProviderInstanceId } from "./providerInstance.ts";
import type { ProviderSkillsInput, ProviderSkillsResult } from "./providerSkills.ts";
import type { ProviderUsageResetInput, ProviderUsageResetResult } from "./providerUsageReset.ts";
import type {
  ServerConfig,
  ServerConfigIssue,
  ServerGetSystemPromptResult,
  ServerOpenSystemPromptFileResult,
  ServerProcessDiagnosticsResult,
  ServerProcessResourceHistoryInput,
  ServerProcessResourceHistoryResult,
  ServerProviderLoginCodeInput,
  ServerProviderLoginInput,
  ServerProviderLoginResult,
  ServerProviderDeviceLoginEvent,
  ServerProviderUpdateInput,
  ServerProviderRuntimeRestartInput,
  ServerProviderRuntimeRestartResult,
  ServerProviderUpdatedPayload,
  ServerRemoveKeybindingResult,
  ServerRuntimeLayerDiagnosticsInput,
  ServerRuntimeLayerDiagnosticsResult,
  ServerSetSystemPromptInput,
  ServerSignalProcessInput,
  ServerSignalProcessResult,
  ServerTraceDiagnosticsResult,
  ServerUpsertKeybindingResult,
} from "./server.ts";
import type { ServerRemoveKeybindingInput, ServerUpsertKeybindingInput } from "./server.ts";
import type { ResolvedKeybindingsConfig } from "./keybindings.ts";
import type {
  DevicePreferences,
  GitPluginRequest,
  GitPluginResult,
  RenderPluginPreferences,
  MachineSettings,
  MachineSettingsPatch,
} from "./devicePreferences.ts";
import type {
  WorkspaceDismissErrorsInput,
  WorkspaceDismissProviderUpdateInput,
  WorkspaceSetModelPricingOverrideInput,
  WorkspaceSetProjectGroupingOverrideInput,
  WorkspaceSetProjectHiddenInput,
  WorkspaceSetProjectOrderInput,
  WorkspaceSetProviderModelPreferencesInput,
  WorkspaceStateSnapshot,
  WorkspaceToggleModelFavoriteInput,
  WorkspaceUpdateDeskInput,
  WorkspaceUpdatePreferencesInput,
} from "./workspaceState.ts";
import * as Schema from "effect/Schema";
import type {
  ClientOrchestrationCommand,
  FollowUpEditHoldInput,
  OrchestrationShellSnapshot,
  OrchestrationShellStreamItem,
  OrchestrationThreadTurnActivityPage,
  OrchestrationThreadTurnActivityPageInput,
  OrchestrationThreadActivityDiagnosticInput,
  OrchestrationThreadActivityDiagnosticResult,
  OrchestrationThreadTurnSubagentDetail,
  OrchestrationThreadTurnSubagentDetailInput,
  OrchestrationThreadTurnWorkLogPresenceInput,
  OrchestrationThreadTurnWorkLogPresenceResult,
  ProviderJournalMessageRepairInput,
  ProviderJournalMessageRepairResult,
  ProviderThreadAssistantMessagesRepairInput,
  ProviderThreadAssistantMessagesRepairResult,
  ThreadHardDeleteInput,
  ThreadHardDeleteResult,
  OrchestrationSubscribeThreadInput,
  OrchestrationThreadStreamItem,
} from "./orchestration.ts";
import { AdvertisedEndpoint } from "./remoteAccess.ts";
import { EditorId } from "./editor.ts";
import type {
  ClientSettings,
  ClientSettingsPatch,
  ServerSettings,
  ServerSettingsPatch,
} from "./settings.ts";
import { PowerSaveBlockerMode } from "./settings.ts";
import type {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
  SourceControlDiscoveryResult,
  SourceControlRepositoryInfo,
  SourceControlRepositoryLookupInput,
} from "./sourceControl.ts";
import { EnvironmentId } from "./baseSchemas.ts";

export interface ContextMenuItem<T extends string = string> {
  id: T;
  label: string;
  destructive?: boolean;
  disabled?: boolean;
  children?: readonly ContextMenuItem<T>[];
}

export interface ContextMenuItemSchemaType {
  readonly id: string;
  readonly label: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly children?: readonly ContextMenuItemSchemaType[];
}

export const ContextMenuItemSchema: Schema.Codec<ContextMenuItemSchemaType> = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  destructive: Schema.optionalKey(Schema.Boolean),
  disabled: Schema.optionalKey(Schema.Boolean),
  children: Schema.optionalKey(
    Schema.Array(
      Schema.suspend((): Schema.Codec<ContextMenuItemSchemaType> => ContextMenuItemSchema),
    ),
  ),
});

export type DesktopUpdateStatus =
  | "disabled"
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "downloaded"
  | "error";

export type DesktopRuntimeArch = "arm64" | "x64" | "other";
export type DesktopTheme = "light" | "dark" | "system";
export type DesktopUpdateChannel = "latest" | "nightly";
export type DesktopUpdateInstallMode = "in-app" | "manual";
export type DesktopAppStageLabel = "Alpha" | "Dev" | "Nightly";

export const DesktopUpdateStatusSchema = Schema.Literals([
  "disabled",
  "idle",
  "checking",
  "up-to-date",
  "available",
  "downloading",
  "downloaded",
  "error",
]);
export const DesktopRuntimeArchSchema = Schema.Literals(["arm64", "x64", "other"]);
export const DesktopThemeSchema = Schema.Literals(["light", "dark", "system"]);
export const DesktopUpdateChannelSchema = Schema.Literals(["latest", "nightly"]);
export const DesktopUpdateInstallModeSchema = Schema.Literals(["in-app", "manual"]);
export const DesktopAppStageLabelSchema = Schema.Literals(["Alpha", "Dev", "Nightly"]);

export interface DesktopAppBranding {
  baseName: string;
  stageLabel: DesktopAppStageLabel;
  displayName: string;
}

export const DesktopAppBrandingSchema = Schema.Struct({
  baseName: Schema.String,
  stageLabel: DesktopAppStageLabelSchema,
  displayName: Schema.String,
});

export interface DesktopRuntimeInfo {
  hostArch: DesktopRuntimeArch;
  appArch: DesktopRuntimeArch;
  runningUnderArm64Translation: boolean;
}

export const DesktopRuntimeInfoSchema = Schema.Struct({
  hostArch: DesktopRuntimeArchSchema,
  appArch: DesktopRuntimeArchSchema,
  runningUnderArm64Translation: Schema.Boolean,
});

export interface DesktopUpdateState {
  /** Main-process packaging identity; legacy omission is unknown, not source. */
  runtimeKind?: "source" | "packaged";
  enabled: boolean;
  status: DesktopUpdateStatus;
  channel: DesktopUpdateChannel;
  installMode: DesktopUpdateInstallMode;
  currentVersion: string;
  hostArch: DesktopRuntimeArch;
  appArch: DesktopRuntimeArch;
  runningUnderArm64Translation: boolean;
  availableVersion: string | null;
  downloadedVersion: string | null;
  downloadPercent: number | null;
  checkedAt: string | null;
  message: string | null;
  errorContext: "check" | "download" | "install" | null;
  canRetry: boolean;
}

export const DesktopUpdateStateSchema = Schema.Struct({
  runtimeKind: Schema.optionalKey(Schema.Literals(["source", "packaged"])),
  enabled: Schema.Boolean,
  status: DesktopUpdateStatusSchema,
  channel: DesktopUpdateChannelSchema,
  installMode: DesktopUpdateInstallModeSchema,
  currentVersion: Schema.String,
  hostArch: DesktopRuntimeArchSchema,
  appArch: DesktopRuntimeArchSchema,
  runningUnderArm64Translation: Schema.Boolean,
  availableVersion: Schema.NullOr(Schema.String),
  downloadedVersion: Schema.NullOr(Schema.String),
  downloadPercent: Schema.NullOr(Schema.Number),
  checkedAt: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
  errorContext: Schema.NullOr(Schema.Literals(["check", "download", "install"])),
  canRetry: Schema.Boolean,
});

export interface DesktopUpdateActionResult {
  accepted: boolean;
  completed: boolean;
  state: DesktopUpdateState;
}

export const DesktopUpdateActionResultSchema = Schema.Struct({
  accepted: Schema.Boolean,
  completed: Schema.Boolean,
  state: DesktopUpdateStateSchema,
});

export interface DesktopUpdateCheckResult {
  checked: boolean;
  state: DesktopUpdateState;
}

export const DesktopUpdateCheckResultSchema = Schema.Struct({
  checked: Schema.Boolean,
  state: DesktopUpdateStateSchema,
});

export type DesktopSourceUpdateStatus =
  | "idle"
  | "checking"
  | "current"
  | "behind"
  | "ahead"
  | "diverged"
  | "ignored"
  | "unavailable"
  | "error";

export type DesktopSourceUpdateTrackedBranch = "main" | "dev";

export const DesktopSourceUpdateStatusSchema = Schema.Literals([
  "idle",
  "checking",
  "current",
  "behind",
  "ahead",
  "diverged",
  "ignored",
  "unavailable",
  "error",
]);
export const DesktopSourceUpdateTrackedBranchSchema = Schema.Literals(["main", "dev"]);

export interface DesktopSourceUpdateState {
  /** Display-only observation, scoped to this desktop’s current Debug daemon. */
  daemonBuild?: { readonly version: string; readonly revision: string | null };
  status: DesktopSourceUpdateStatus;
  branch: string | null;
  trackedBranch: DesktopSourceUpdateTrackedBranch | null;
  runtimeHash: string | null;
  localHash: string | null;
  remoteHash: string | null;
  mergeBaseHash: string | null;
  dirty: boolean | null;
  checkedAt: string | null;
  message: string | null;
}

export const DesktopSourceUpdateStateSchema = Schema.Struct({
  daemonBuild: Schema.optionalKey(
    Schema.Struct({
      version: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9.+-]{1,128}$/u)),
      revision: Schema.NullOr(
        Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)),
      ),
    }),
  ),
  status: DesktopSourceUpdateStatusSchema,
  branch: Schema.NullOr(Schema.String),
  trackedBranch: Schema.NullOr(DesktopSourceUpdateTrackedBranchSchema),
  runtimeHash: Schema.NullOr(Schema.String),
  localHash: Schema.NullOr(Schema.String),
  remoteHash: Schema.NullOr(Schema.String),
  mergeBaseHash: Schema.NullOr(Schema.String),
  dirty: Schema.NullOr(Schema.Boolean),
  checkedAt: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
});

export interface DesktopEnvironmentBootstrap {
  label: string;
  httpBaseUrl: string | null;
  wsBaseUrl: string | null;
  bootstrapToken?: string;
}

export const DesktopEnvironmentBootstrapSchema = Schema.Struct({
  label: Schema.String,
  httpBaseUrl: Schema.NullOr(Schema.String),
  wsBaseUrl: Schema.NullOr(Schema.String),
  bootstrapToken: Schema.optionalKey(Schema.String),
});

export type DesktopServerExposureMode = "local-only" | "network-accessible";

export const DesktopServerExposureModeSchema = Schema.Literals([
  "local-only",
  "network-accessible",
]);

export interface DesktopServerExposureState {
  mode: DesktopServerExposureMode;
  httpsEnabled: boolean;
  endpointUrl: string | null;
  advertisedHost: string | null;
}

export const DesktopServerExposureStateSchema = Schema.Struct({
  mode: DesktopServerExposureModeSchema,
  httpsEnabled: Schema.Boolean,
  endpointUrl: Schema.NullOr(Schema.String),
  advertisedHost: Schema.NullOr(Schema.String),
});

export interface PickFolderOptions {
  initialPath?: string | null;
}

export const PickFolderOptionsSchema = Schema.Struct({
  initialPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export const DesktopPowerSaveBlockerStateSchema = Schema.Struct({
  mode: PowerSaveBlockerMode,
  chatsRunning: Schema.Boolean,
});
export type DesktopPowerSaveBlockerState = typeof DesktopPowerSaveBlockerStateSchema.Type;

export const MacKeepAwakeStateSchema = Schema.Struct({
  phase: Schema.Literals([
    "off",
    "idle",
    "starting",
    "active",
    "stopping",
    "paused",
    "unavailable",
  ]),
  reason: Schema.NullOr(
    Schema.Literals([
      "backend-unavailable",
      "native-unavailable",
      "native-protocol",
      "lease-busy",
      "battery-low",
      "unknown-power",
      "thermal-limit",
      "native-refused",
      "cleanup-failed",
    ]),
  ),
});
export type MacKeepAwakeState = typeof MacKeepAwakeStateSchema.Type;

export const PersistedSavedEnvironmentRecordSchema = Schema.Struct({
  transport: Schema.optionalKey(Schema.Literal("relay")),
  environmentId: EnvironmentId,
  label: Schema.String,
  wsBaseUrl: Schema.String,
  httpBaseUrl: Schema.String,
  createdAt: Schema.String,
  lastConnectedAt: Schema.NullOr(Schema.String),
});
export type PersistedSavedEnvironmentRecord = typeof PersistedSavedEnvironmentRecordSchema.Type;

export const RemoteCertificatePreparationSchema = Schema.Literals([
  "approved",
  "unchanged",
  "declined",
  "invalid-certificate",
  "unreachable",
  "storage-error",
]);
export type RemoteCertificatePreparation = typeof RemoteCertificatePreparationSchema.Type;

export const RemoteCertificateInspectionSchema = Schema.Literals([
  "unchanged",
  "changed",
  "untrusted",
  "invalid-certificate",
  "unreachable",
]);
export type RemoteCertificateInspection = typeof RemoteCertificateInspectionSchema.Type;

export const DesktopDebugEndpointStateSchema = Schema.Struct({
  enabled: Schema.Boolean,
  url: Schema.NullOr(Schema.String),
});
export type DesktopDebugEndpointState = typeof DesktopDebugEndpointStateSchema.Type;

export const DesktopRendererDebugSnapshotSchema = Schema.Record(Schema.String, Schema.Unknown);
export type DesktopRendererDebugSnapshot = typeof DesktopRendererDebugSnapshotSchema.Type;

/** Renderer-visible Mac dictation settings contain no microphone audio or draft text. */
export interface GlobalDictationSettingsState {
  readonly enabled: boolean;
  readonly shortcut: string;
  readonly registered: boolean;
  readonly error: string | null;
}

/** Selected by the native target capture, never supplied as insertion authority by a renderer. */
export type GlobalDictationInsertionMethod = "accessibility" | "paste";

/** Presentation guidance is finite and grants no target or insertion authority. */
export const GlobalDictationGuidanceSchema = Schema.Literals([
  "accessibility_permission_required",
  "target_unavailable",
]);
export type GlobalDictationGuidance = typeof GlobalDictationGuidanceSchema.Type;

export interface GlobalDictationEvent {
  readonly type: "start" | "stop" | "review" | "cancel";
  readonly sessionId: string;
  readonly insertAvailable?: boolean;
  /** Older desktop senders use the original direct Accessibility insertion path. */
  readonly insertionMethod?: GlobalDictationInsertionMethod;
  readonly guidance?: GlobalDictationGuidance;
  /** Legacy sanitized display text remains opaque; never parse it as a code. */
  readonly reason?: string;
}

export interface GlobalDictationAction {
  readonly sessionId: string;
  readonly action: "ready" | "stop" | "review" | "cancel" | "copy" | "save" | "insert";
  readonly text?: string;
}

export interface GlobalDictationActionResult {
  readonly ok: boolean;
  readonly reason?: string;
}

export interface DesktopBridge extends VisualizationDesktopBridge {
  /** Main-owned finite presentation data, not a settings-write capability. */
  readonly systemUiLocale?: "en" | "ja" | "ko";
  readonly initialUiLocale?: "en" | "ja" | "ko";
  readonly onUiLocaleChanged?: (listener: (locale: "en" | "ja" | "ko") => void) => () => void;
  /** Read-only native window presentation; independent of HTML fullscreen. */
  getWindowFullScreen?: () => boolean;
  onWindowFullScreenChanged?: (listener: (fullScreen: boolean) => void) => () => void;
  getAppBranding: () => DesktopAppBranding | null;
  getLocalEnvironmentBootstrap: () => DesktopEnvironmentBootstrap | null;
  getDebugEndpointState: () => Promise<DesktopDebugEndpointState>;
  publishDebugSnapshot: (snapshot: DesktopRendererDebugSnapshot) => Promise<void>;
  getClientSettings: () => Promise<ClientSettings | null>;
  setClientSettings: (settings: ClientSettings) => Promise<void>;
  /** Tier 1 machine-local settings persisted on this computer only. */
  getMachineSettings?: () => Promise<MachineSettings>;
  setMachineSettings?: (patch: MachineSettingsPatch) => Promise<MachineSettings>;
  /** Native OS idle time in seconds (`powerMonitor.getSystemIdleTime()`). */
  getSystemIdleSeconds?: () => Promise<number>;
  /** Tier 2 device-local preferences persisted on this device only. */
  getDevicePreferences?: () => Promise<DevicePreferences | null>;
  reviewGitPlugin?: (request: GitPluginRequest) => Promise<GitPluginResult>;
  setDevicePreferences?: (
    preferences: DevicePreferences & { expectedPlugins?: RenderPluginPreferences },
  ) => Promise<void>;
  onRenderPluginsChanged?: (listener: (plugins: RenderPluginPreferences) => void) => () => void;
  /** Device-local keybindings file (`device-keybindings.json`). */
  getDeviceKeybindings?: () => Promise<{
    readonly keybindings: ResolvedKeybindingsConfig;
    readonly issues: ReadonlyArray<ServerConfigIssue>;
    readonly configPath: string;
  }>;
  upsertDeviceKeybinding?: (
    rule: ServerUpsertKeybindingInput,
  ) => Promise<ServerUpsertKeybindingResult>;
  removeDeviceKeybinding?: (
    rule: ServerRemoveKeybindingInput,
  ) => Promise<ServerRemoveKeybindingResult>;
  onDeviceKeybindingsChanged?: (
    listener: (payload: {
      readonly keybindings: ResolvedKeybindingsConfig;
      readonly issues: ReadonlyArray<ServerConfigIssue>;
    }) => void,
  ) => () => void;
  setPowerSaveBlockerState: (state: DesktopPowerSaveBlockerState) => Promise<void>;
  /** Exposed only by the native macOS preload. Read-only current adoption. */
  getMacKeepAwakeState?: () => Promise<MacKeepAwakeState>;
  /** Revocation is immediate; enabling still requires fresh primary backend intent. */
  setMacKeepAwakeIntent?: (enabled: boolean) => Promise<void>;
  getSavedEnvironmentRegistry: () => Promise<readonly PersistedSavedEnvironmentRecord[]>;
  setSavedEnvironmentRegistry: (
    records: readonly PersistedSavedEnvironmentRecord[],
  ) => Promise<void>;
  getSavedEnvironmentSecret: (environmentId: EnvironmentId) => Promise<string | null>;
  setSavedEnvironmentSecret: (environmentId: EnvironmentId, secret: string) => Promise<boolean>;
  replaceSavedEnvironmentSecret?: (input: {
    readonly environmentId: EnvironmentId;
    readonly httpBaseUrl: string;
    readonly expectedSecret: string;
    readonly secret: string;
  }) => Promise<boolean>;
  removeSavedEnvironmentSecret: (environmentId: EnvironmentId) => Promise<void>;
  /** Read-only TLS inspection. Never grants trust or displays a dialog. */
  inspectRemoteCertificate?: (httpBaseUrl: string) => Promise<RemoteCertificateInspection>;
  /** Explicit enrollment or user-requested certificate recovery; never prompts in the background. */
  prepareRemoteCertificate?: (httpBaseUrl: string) => Promise<RemoteCertificatePreparation>;
  getServerExposureState: () => Promise<DesktopServerExposureState>;
  setServerExposureMode: (mode: DesktopServerExposureMode) => Promise<DesktopServerExposureState>;
  setServerHttpsEnabled: (enabled: boolean) => Promise<DesktopServerExposureState>;
  getGlobalDictationSettings: () => Promise<GlobalDictationSettingsState>;
  setGlobalDictationEnabled: (enabled: boolean) => Promise<GlobalDictationSettingsState>;
  setGlobalDictationShortcut: (shortcut: string) => Promise<GlobalDictationSettingsState>;
  onGlobalDictationEvent: (listener: (event: GlobalDictationEvent) => void) => () => void;
  globalDictationAction: (input: GlobalDictationAction) => Promise<GlobalDictationActionResult>;
  /** Per-capture lease; a late release from an older route cannot free a newer microphone claim. */
  claimComposerDictationCapture: () => Promise<string | null>;
  releaseComposerDictationCapture: (leaseId: string) => Promise<void>;
  getAdvertisedEndpoints: () => Promise<readonly AdvertisedEndpoint[]>;
  pickFolder: (options?: PickFolderOptions) => Promise<string | null>;
  confirm: (message: string) => Promise<boolean>;
  setTheme: (theme: DesktopTheme) => Promise<void>;
  showContextMenu: <T extends string>(
    items: readonly ContextMenuItem<T>[],
    position?: { x: number; y: number },
  ) => Promise<T | null>;
  openExternal: (url: string) => Promise<boolean>;
  openPath: (path: string) => Promise<boolean>;
  revealPath: (path: string) => Promise<boolean>;
  copyText: (text: string) => Promise<void>;
  /** Write-only image export; the main process independently admits PNG bytes. */
  copyPng: (png: Uint8Array) => Promise<void>;
  /** The renderer supplies bytes and a basename, never a filesystem destination. */
  savePng: (input: SavePngInput) => Promise<SavePngResult>;
  /** This computer's app icon. Optional for older desktop shells. */
  getAppIconState?: () => Promise<DesktopAppIconState>;
  /** Built-in choices or renderer-rendered PNG bytes only; never a filesystem path. */
  setAppIcon?: (input: SetDesktopAppIconInput) => Promise<DesktopAppIconState>;
  /** Optional for older desktop shells; never fall back to browser permission defaults. */
  showNotification?: (input: DesktopNotificationInput) => Promise<DesktopNotificationResult>;
  dismissNotification?: (tag: string) => Promise<void>;
  getNotificationDiagnostics?: () => Promise<DesktopNotificationDiagnostics>;
  requestNotificationPermission?: () => Promise<DesktopNotificationPermissionResult>;
  openNotificationSettings?: () => Promise<boolean>;
  onNotificationClick?: (listener: (tag: string) => void) => () => void;
  onMenuAction: (listener: (action: string) => void) => () => void;
  getUpdateState: () => Promise<DesktopUpdateState>;
  setUpdateChannel: (channel: DesktopUpdateChannel) => Promise<DesktopUpdateState>;
  checkForUpdate: () => Promise<DesktopUpdateCheckResult>;
  downloadUpdate: () => Promise<DesktopUpdateActionResult>;
  installUpdate: () => Promise<DesktopUpdateActionResult>;
  onUpdateState: (listener: (state: DesktopUpdateState) => void) => () => void;
  getSourceUpdateState: () => Promise<DesktopSourceUpdateState>;
  checkSourceUpdate: () => Promise<DesktopSourceUpdateState>;
  onSourceUpdateState: (listener: (state: DesktopSourceUpdateState) => void) => () => void;
}

/**
 * APIs bound to the local app shell, not to any particular backend environment.
 *
 * These capabilities describe the desktop/browser host that the user is
 * currently running: dialogs, editor/external-link opening, context menus, and
 * app-level settings/config access. They must not be used as a proxy for
 * "whatever environment the user is targeting", because in a multi-environment
 * world the local shell and a selected backend environment are distinct
 * concepts.
 */
export interface LocalApi {
  dialogs: {
    pickFolder: (options?: PickFolderOptions) => Promise<string | null>;
    confirm: (message: string) => Promise<boolean>;
  };
  shell: {
    openInEditor: (cwd: string, editor: EditorId) => Promise<void>;
    openTerminal: (cwd: string) => Promise<void>;
    openExternal: (url: string) => Promise<void>;
    openPath: (path: string) => Promise<void>;
    revealPath: (path: string) => Promise<void>;
  };
  contextMenu: {
    show: <T extends string>(
      items: readonly ContextMenuItem<T>[],
      position?: { x: number; y: number },
    ) => Promise<T | null>;
  };
  persistence: {
    getClientSettings: () => Promise<ClientSettings | null>;
    setClientSettings: (settings: ClientSettings) => Promise<void>;
    getSavedEnvironmentRegistry: () => Promise<readonly PersistedSavedEnvironmentRecord[]>;
    setSavedEnvironmentRegistry: (
      records: readonly PersistedSavedEnvironmentRecord[],
    ) => Promise<void>;
    getSavedEnvironmentSecret: (environmentId: EnvironmentId) => Promise<string | null>;
    setSavedEnvironmentSecret: (environmentId: EnvironmentId, secret: string) => Promise<boolean>;
    removeSavedEnvironmentSecret: (environmentId: EnvironmentId) => Promise<void>;
  };
  server: {
    usageReset: (input: ProviderUsageResetInput) => Promise<ProviderUsageResetResult>;
    getMcpStatus: () => Promise<CafeMcpStatus>;
    getConfig: () => Promise<ServerConfig>;
    /**
     * Refresh provider snapshots. When `input.instanceId` is supplied only that
     * configured instance is probed; otherwise every configured instance is
     * refreshed (legacy untargeted refresh).
     */
    refreshProviders: (input?: {
      readonly instanceId?: ProviderInstanceId;
      readonly scope?: "full" | "models";
    }) => Promise<ServerProviderUpdatedPayload>;
    listProviderSkills: (input: ProviderSkillsInput) => Promise<ProviderSkillsResult>;
    loginProvider: (input: ServerProviderLoginInput) => Promise<ServerProviderLoginResult>;
    /** One user gesture, no reconnect/replay; unsubscribe cancels native login. */
    subscribeProviderDeviceLogin: (
      input: ServerProviderLoginInput,
      listener: (event: ServerProviderDeviceLoginEvent) => void,
      onError: (error: unknown) => void,
    ) => () => void;
    submitProviderLoginCode: (input: ServerProviderLoginCodeInput) => Promise<void>;
    updateProvider: (input: ServerProviderUpdateInput) => Promise<ServerProviderUpdatedPayload>;
    restartProviderRuntime: (
      input: ServerProviderRuntimeRestartInput,
    ) => Promise<ServerProviderRuntimeRestartResult>;
    openSystemPromptFile: () => Promise<ServerOpenSystemPromptFileResult>;
    getSystemPrompt?: () => Promise<ServerGetSystemPromptResult>;
    setSystemPrompt?: (input: ServerSetSystemPromptInput) => Promise<ServerGetSystemPromptResult>;
    upsertKeybinding: (input: ServerUpsertKeybindingInput) => Promise<ServerUpsertKeybindingResult>;
    removeKeybinding: (input: ServerRemoveKeybindingInput) => Promise<ServerRemoveKeybindingResult>;
    getSettings: () => Promise<ServerSettings>;
    updateSettings: (patch: ServerSettingsPatch) => Promise<ServerSettings>;
    getClientSettings: () => Promise<ClientSettings>;
    updateClientSettings: (patch: ClientSettingsPatch) => Promise<ClientSettings>;
    discoverSourceControl: () => Promise<SourceControlDiscoveryResult>;
    getTraceDiagnostics: () => Promise<ServerTraceDiagnosticsResult>;
    getProcessDiagnostics: () => Promise<ServerProcessDiagnosticsResult>;
    getProcessResourceHistory: (
      input: ServerProcessResourceHistoryInput,
    ) => Promise<ServerProcessResourceHistoryResult>;
    getRuntimeLayerDiagnostics: (
      input?: ServerRuntimeLayerDiagnosticsInput,
    ) => Promise<ServerRuntimeLayerDiagnosticsResult>;
    signalProcess: (input: ServerSignalProcessInput) => Promise<ServerSignalProcessResult>;
  };
}

/**
 * APIs bound to a specific backend environment connection.
 *
 * These operations must always be routed with explicit environment context.
 * They represent remote stateful capabilities such as orchestration, project,
 * VCS, and provider operations. In multi-environment mode, each environment gets
 * its own instance of this surface, and callers should resolve it by
 * `environmentId` rather than reaching through the local desktop bridge.
 */
export interface EnvironmentApi {
  /** Missing on older backends; callers must refuse secret-bearing sends. */
  threadSecrets?: import("./threadSecrets.ts").ThreadSecretsApi;
  /** App actions retain fresh one-operation consent, separate from provider approvals. */
  mcpApps?: {
    prepare: (input: McpAppPrepareInput) => Promise<McpAppPrepareResult>;
    resolve: (input: McpAppResolveInput) => Promise<McpAppReply>;
    details: (input: McpAppConsentDetailsInput) => Promise<McpAppReply>;
  };
  /** Older backends may omit artifact support; absence never enables HTML execution. */
  visualizations?: {
    list: (input: VisualizationListInput) => Promise<VisualizationListResult>;
    details: (input: VisualizationDetailsInput) => Promise<VisualizationDetailsResult>;
    /** Missing on older backends; never emulate executable reads via Details. */
    inline?: (input: VisualizationInlineInput) => Promise<VisualizationInlineResult>;
    touchInlineFrame?: (
      input: VisualizationInlineFrameInput,
    ) => Promise<VisualizationInlineFrameResult>;
    retireInlineFrame?: (
      input: VisualizationInlineFrameInput,
    ) => Promise<VisualizationInlineFrameRetireResult>;
    viewerTicket: (input: VisualizationViewerInput) => Promise<VisualizationViewerTicketResult>;
    /** Old backends cannot safely emulate exact unused-ticket cancellation. */
    discardViewerTicket?: (
      input: VisualizationDiscardViewerTicketInput,
    ) => Promise<VisualizationDiscardViewerTicketResult>;
    exportHtml?: (input: VisualizationDetailsInput) => Promise<VisualizationExportHtmlResult>;
  };
  /** Absent on older backends; never emulate a scheduler in the renderer. */
  scheduledFollowups?: {
    list: (
      input: import("./scheduledFollowups.ts").ScheduledFollowupListInput,
    ) => Promise<import("./scheduledFollowups.ts").ScheduledFollowupListResult>;
    /** Navigation presence only; absent on older backends and fixtures. */
    summary?: (
      input: import("./scheduledFollowups.ts").ScheduledFollowupSummaryInput,
    ) => Promise<import("./scheduledFollowups.ts").ScheduledFollowupSummaryResult>;
    save: (
      input: import("./scheduledFollowups.ts").ScheduledFollowupSaveInput,
    ) => Promise<import("./scheduledFollowups.ts").ScheduledFollowupRecord>;
    setStatus: (
      input: import("./scheduledFollowups.ts").ScheduledFollowupSetStatusInput,
    ) => Promise<import("./scheduledFollowups.ts").ScheduledFollowupRecord>;
    runNow: (
      input: import("./scheduledFollowups.ts").ScheduledFollowupRunNowInput,
    ) => Promise<import("./scheduledFollowups.ts").ScheduledFollowupRun>;
    history: (
      input: import("./scheduledFollowups.ts").ScheduledFollowupHistoryInput,
    ) => Promise<import("./scheduledFollowups.ts").ScheduledFollowupHistoryResult>;
    notification: (input: {
      threadId: import("./baseSchemas.ts").ThreadId;
      turnId: import("./baseSchemas.ts").TurnId | null;
    }) => Promise<{ notify: boolean }>;
  };
  /** Private live callback transport. Optional only for older environment clients. */
  providerInteractions?: {
    respond: (input: ProviderRespondToInteractionInput) => Promise<void>;
    resolveUrl: (input: ProviderResolveInteractionUrlInput) => Promise<string>;
  };
  /** Normalized server-synced workspace state & Desk (optional for older backends). */
  workspace?: {
    getState: () => Promise<WorkspaceStateSnapshot>;
    updatePreferences: (input: WorkspaceUpdatePreferencesInput) => Promise<WorkspaceStateSnapshot>;
    setProjectOrder: (input: WorkspaceSetProjectOrderInput) => Promise<WorkspaceStateSnapshot>;
    setProjectHidden: (input: WorkspaceSetProjectHiddenInput) => Promise<WorkspaceStateSnapshot>;
    setProjectGroupingOverride: (
      input: WorkspaceSetProjectGroupingOverrideInput,
    ) => Promise<WorkspaceStateSnapshot>;
    toggleModelFavorite: (
      input: WorkspaceToggleModelFavoriteInput,
    ) => Promise<WorkspaceStateSnapshot>;
    setProviderModelPreferences: (
      input: WorkspaceSetProviderModelPreferencesInput,
    ) => Promise<WorkspaceStateSnapshot>;
    setModelPricingOverride: (
      input: WorkspaceSetModelPricingOverrideInput,
    ) => Promise<WorkspaceStateSnapshot>;
    dismissErrors: (input: WorkspaceDismissErrorsInput) => Promise<WorkspaceStateSnapshot>;
    dismissProviderUpdate: (
      input: WorkspaceDismissProviderUpdateInput,
    ) => Promise<WorkspaceStateSnapshot>;
    updateDesk: (input: WorkspaceUpdateDeskInput) => Promise<WorkspaceStateSnapshot>;
  };
  /** Client presence & cross-device notification stream (optional for older backends). */
  presence?: {
    report: (input: ClientReportPresenceInput) => Promise<void>;
  };
  notifications?: {
    subscribe: (
      callback: (event: ServerNotificationStreamEvent) => void,
      options?: {
        onResubscribe?: () => void;
      },
    ) => () => void;
  };
  projects: {
    searchEntries: (input: ProjectSearchEntriesInput) => Promise<ProjectSearchEntriesResult>;
    writeFile: (input: ProjectWriteFileInput) => Promise<ProjectWriteFileResult>;
  };
  filesystem: {
    browse: (input: FilesystemBrowseInput) => Promise<FilesystemBrowseResult>;
  };
  sourceControl: {
    lookupRepository: (
      input: SourceControlRepositoryLookupInput,
    ) => Promise<SourceControlRepositoryInfo>;
    cloneRepository: (
      input: SourceControlCloneRepositoryInput,
    ) => Promise<SourceControlCloneRepositoryResult>;
  };
  vcs: {
    listRefs: (input: VcsListRefsInput) => Promise<VcsListRefsResult>;
    createWorktree: (input: VcsCreateWorktreeInput) => Promise<VcsCreateWorktreeResult>;
    removeWorktree: (input: VcsRemoveWorktreeInput) => Promise<void>;
    createRef: (input: VcsCreateRefInput) => Promise<VcsCreateRefResult>;
    switchRef: (input: VcsSwitchRefInput) => Promise<VcsSwitchRefResult>;
    init: (input: VcsInitInput) => Promise<void>;
    pull: (input: VcsPullInput) => Promise<VcsPullResult>;
    refreshStatus: (input: VcsStatusInput) => Promise<VcsStatusResult>;
    onStatus: (
      input: VcsStatusInput,
      callback: (status: VcsStatusResult) => void,
      options?: {
        onResubscribe?: () => void;
      },
    ) => () => void;
  };
  git: {
    resolvePullRequest: (input: GitPullRequestRefInput) => Promise<GitResolvePullRequestResult>;
    preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
    ) => Promise<GitPreparePullRequestThreadResult>;
  };
  orchestration: {
    dispatchCommand: (command: ClientOrchestrationCommand) => Promise<{ sequence: number }>;
    getArchivedShellSnapshot: () => Promise<OrchestrationShellSnapshot>;
    getDeletedShellSnapshot: () => Promise<OrchestrationShellSnapshot>;
    getThreadTurnActivityPage: (
      input: OrchestrationThreadTurnActivityPageInput,
    ) => Promise<OrchestrationThreadTurnActivityPage>;
    getThreadActivityDiagnostic: (
      input: OrchestrationThreadActivityDiagnosticInput,
    ) => Promise<OrchestrationThreadActivityDiagnosticResult>;
    getThreadTurnSubagentDetail: (
      input: OrchestrationThreadTurnSubagentDetailInput,
    ) => Promise<OrchestrationThreadTurnSubagentDetail>;
    controlTask?: (input: ProviderTaskControlInput) => Promise<ProviderTaskControlResult>;
    getThreadTurnWorkLogPresence: (
      input: OrchestrationThreadTurnWorkLogPresenceInput,
    ) => Promise<OrchestrationThreadTurnWorkLogPresenceResult>;
    hardDeleteThread: (input: ThreadHardDeleteInput) => Promise<ThreadHardDeleteResult>;
    setFollowUpEditHold?: (input: FollowUpEditHoldInput) => Promise<void>;
    markThreadRead?: (
      input: OrchestrationMarkThreadReadInput,
    ) => Promise<OrchestrationMarkThreadReadResult>;
    repairAssistantMessageFromProviderJournal: (
      input: ProviderJournalMessageRepairInput,
    ) => Promise<ProviderJournalMessageRepairResult>;
    repairThreadAssistantMessages: (
      input: ProviderThreadAssistantMessagesRepairInput,
    ) => Promise<ProviderThreadAssistantMessagesRepairResult>;
    subscribeShell: (
      callback: (event: OrchestrationShellStreamItem) => void,
      options?: {
        onResubscribe?: () => void;
      },
    ) => () => void;
    subscribeThread: (
      input: OrchestrationSubscribeThreadInput,
      callback: (event: OrchestrationThreadStreamItem) => void,
      options?: {
        onResubscribe?: () => void;
      },
    ) => () => void;
  };
}
import type { CafeMcpStatus } from "./mcp.ts";
