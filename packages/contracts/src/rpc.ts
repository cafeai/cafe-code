import { ProviderMcpInput, ProviderMcpResult } from "./providerMcp.ts";
import {
  BehaviorTerminalControl,
  BehaviorTerminalEvent,
  BehaviorTerminalOpen,
} from "./behaviorTerminal.ts";
import {
  BehaviorRequest,
  BehaviorResult,
  BehaviorSnapshot,
  BehaviorTarget,
  BehaviorLiveView,
  BehaviorInvocation,
  BehaviorInvocationResult,
} from "./behaviorPlugins.ts";
import {
  GlobalMcpCompleteOAuthInput,
  GlobalMcpDeleteInput,
  GlobalMcpDeleteResult,
  GlobalMcpDisconnectOAuthInput,
  GlobalMcpError,
  GlobalMcpListResult,
  GlobalMcpProbeInput,
  GlobalMcpProbeResult,
  GlobalMcpSaveInput,
  GlobalMcpServerSummary,
  GlobalMcpSetEnabledInput,
  GlobalMcpStartOAuthInput,
  GlobalMcpStartOAuthResult,
  GlobalMcpTestInput,
  GlobalMcpTestResult,
} from "./globalMcp.ts";
import {
  ThreadSecretsCapabilitiesInput,
  ThreadSecretsCapabilitiesResult,
  ThreadSecretsInput,
  ThreadSecretInput,
  ThreadSecretsPrepareInput,
  ThreadSecretsPrepareResult,
  ThreadSecretsListResult,
  ThreadSecretsSetInput,
  ThreadSecretsSetResult,
  ThreadSecretsRevealResult,
  ThreadSecretsRemoveResult,
  ThreadSecretsClearResult,
  ThreadSecretsError,
} from "./threadSecrets.ts";
import {
  ProviderSecurityInput,
  ProviderSecurityRefreshInput,
  ProviderSecurityResult,
} from "./providerSecurity.ts";
import * as Schema from "effect/Schema";
import {
  VisualizationApiError,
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
import {
  McpAppPrepareInput,
  McpAppPrepareResult,
  McpAppResolveInput,
  McpAppReply,
  McpAppConsentDetailsInput,
} from "./mcpApps.ts";
import { ProviderSkillsInput, ProviderSkillsResult } from "./providerSkills.ts";
import { ProviderCommandCatalog, ProviderCommandsInput } from "./providerCommands.ts";
import { ProviderSessionQuotaInput, ProviderSessionQuotaResult } from "./providerQuota.ts";
import {
  ScheduledFollowupListInput,
  ScheduledFollowupListResult,
  ScheduledFollowupSummaryInput,
  ScheduledFollowupSummaryResult,
  ScheduledFollowupSaveInput,
  ScheduledFollowupRecord,
  ScheduledFollowupSetStatusInput,
  ScheduledFollowupRunNowInput,
  ScheduledFollowupRun,
  ScheduledFollowupHistoryInput,
  ScheduledFollowupHistoryResult,
  ScheduledFollowupError,
} from "./scheduledFollowups.ts";
import { ThreadId, TurnId, SubagentRuntimeId } from "./baseSchemas.ts";
import {
  ProviderUsageResetError,
  ProviderUsageResetInput,
  ProviderUsageResetResult,
} from "./providerUsageReset.ts";
import * as Rpc from "effect/unstable/rpc/Rpc";
import * as RpcGroup from "effect/unstable/rpc/RpcGroup";
import {
  CafeMcpError,
  CafeMcpStatus,
  ComputerUseInput,
  ComputerUseClearInput,
  ComputerUseResult,
} from "./mcp.ts";
import {
  ProviderInteractionError,
  ProviderRespondToInteractionInput,
  ProviderResolveInteractionUrlInput,
} from "./providerInteraction.ts";

import { ExternalLauncherError, LaunchEditorInput, LaunchTerminalInput } from "./editor.ts";
import {
  DictationCreateClientSecretInput,
  DictationCredentialStatus,
  DictationError,
  DictationRealtimeClientSecret,
  DictationRewriteTextInput,
  DictationRewriteTextResult,
  DictationSetApiKeyInput,
} from "./dictation.ts";
import { AuthAccessStreamEvent } from "./auth.ts";
import {
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  FilesystemBrowseError,
} from "./filesystem.ts";
import { KeybindingsConfigError } from "./keybindings.ts";
import {
  ClientReportPresenceInput,
  NotificationError,
  OrchestrationMarkThreadReadInput,
  OrchestrationMarkThreadReadResult,
  ServerNotificationStreamEvent,
} from "./notifications.ts";
import {
  ClientOrchestrationCommand,
  ORCHESTRATION_WS_METHODS,
  OrchestrationDispatchCommandError,
  OrchestrationGetSnapshotError,
  OrchestrationReplayEventsError,
  OrchestrationReplayEventsInput,
  OrchestrationRpcSchemas,
} from "./orchestration.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ProjectWriteFileError, ProjectWriteFileInput, ProjectWriteFileResult } from "./project.ts";
import {
  ServerConfigStreamEvent,
  ServerConfig,
  ServerProviderLoginCodeInput,
  ServerProviderLoginError,
  ServerProviderLoginInput,
  ServerProviderDeviceLoginInput,
  ServerProviderLoginResult,
  ServerProviderDeviceLoginEvent,
  ServerProviderInstallError,
  ServerProviderInstallInput,
  ServerProviderUpdateError,
  ServerProviderUpdateInput,
  ServerProviderRuntimeRestartError,
  ServerProviderRuntimeRestartInput,
  ServerProviderRuntimeRestartResult,
  ServerLifecycleStreamEvent,
  ServerGetSystemPromptResult,
  ServerOpenSystemPromptFileResult,
  ServerSetSystemPromptInput,
  ServerRemoveKeybindingInput,
  ServerRemoveKeybindingResult,
  ServerProviderUpdatedPayload,
  ServerSystemPromptFileError,
  ServerTraceDiagnosticsResult,
  ServerProcessDiagnosticsResult,
  ServerProcessResourceHistoryInput,
  ServerProcessResourceHistoryResult,
  ServerRuntimeLayerDiagnosticsInput,
  ServerRuntimeLayerDiagnosticsResult,
  ServerSignalProcessInput,
  ServerSignalProcessResult,
  ServerUpsertKeybindingInput,
  ServerUpsertKeybindingResult,
} from "./server.ts";
import {
  ClientSettingsError,
  ClientSettingsPatch,
  ClientSettingsSchema,
  ServerSettings,
  ServerSettingsError,
  ServerSettingsPatch,
} from "./settings.ts";
import {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
  SourceControlDiscoveryResult,
  SourceControlRepositoryError,
  SourceControlRepositoryInfo,
  SourceControlRepositoryLookupInput,
} from "./sourceControl.ts";
import { UsageStatsGetResult, UsageStatsSnapshot } from "./usageStats.ts";
import {
  WorkspaceDismissErrorsInput,
  WorkspaceDismissProviderUpdateInput,
  WorkspaceSetModelPricingOverrideInput,
  WorkspaceSetProjectGroupingOverrideInput,
  WorkspaceSetProjectHiddenInput,
  WorkspaceSetProjectOrderInput,
  WorkspaceSetProviderModelPreferencesInput,
  WorkspaceStateError,
  WorkspaceStateSnapshot,
  WorkspaceToggleModelFavoriteInput,
  WorkspaceUpdateDeskInput,
  WorkspaceUpdatePreferencesInput,
} from "./workspaceState.ts";

export const WS_METHODS = {
  threadSecretsCapabilities: "threadSecrets.capabilities",
  threadSecretsPrepare: "threadSecrets.prepare",
  threadSecretsList: "threadSecrets.list",
  threadSecretsSet: "threadSecrets.set",
  threadSecretsReveal: "threadSecrets.reveal",
  threadSecretsRemove: "threadSecrets.remove",
  threadSecretsClear: "threadSecrets.clear",
  visualizationsList: "visualizations.list",
  visualizationsDetails: "visualizations.details",
  visualizationsInline: "visualizations.inline",
  visualizationsTouchInlineFrame: "visualizations.touchInlineFrame",
  visualizationsRetireInlineFrame: "visualizations.retireInlineFrame",
  visualizationsViewerTicket: "visualizations.viewerTicket",
  visualizationsDiscardViewerTicket: "visualizations.discardViewerTicket",
  visualizationsExportHtml: "visualizations.exportHtml",
  mcpAppsPrepare: "mcpApps.prepare",
  mcpAppsResolve: "mcpApps.resolve",
  mcpAppsDetails: "mcpApps.details",
  providerRespondToInteraction: "provider.respondToInteraction",
  providerResolveInteractionUrl: "provider.resolveInteractionUrl",
  // Project registry methods
  projectsWriteFile: "projects.writeFile",

  // Shell methods
  shellOpenInEditor: "shell.openInEditor",
  shellOpenTerminal: "shell.openTerminal",

  // Filesystem methods
  filesystemBrowse: "filesystem.browse",

  // Server meta
  serverGetConfig: "server.getConfig",
  serverOpenBehaviorTerminal: "server.openBehaviorTerminal",
  serverControlBehaviorTerminal: "server.controlBehaviorTerminal",
  serverManageBehaviorPlugins: "server.manageBehaviorPlugins",
  serverSubscribeBehaviorPlugins: "server.subscribeBehaviorPlugins",
  serverSubscribeBehaviorView: "server.subscribeBehaviorView",
  serverReadBehaviorView: "server.readBehaviorView",
  serverInvokeBehavior: "server.invokeBehavior",
  serverGetMcpStatus: "server.getMcpStatus",
  serverSubscribeComputerUse: "server.subscribeComputerUse",
  serverClearComputerUse: "server.clearComputerUse",
  globalMcpList: "globalMcp.list",
  globalMcpSave: "globalMcp.save",
  globalMcpDelete: "globalMcp.delete",
  globalMcpSetEnabled: "globalMcp.setEnabled",
  globalMcpTest: "globalMcp.test",
  globalMcpProbe: "globalMcp.probe",
  globalMcpStartOAuth: "globalMcp.startOAuth",
  globalMcpCompleteOAuth: "globalMcp.completeOAuth",
  globalMcpDisconnectOAuth: "globalMcp.disconnectOAuth",
  serverRefreshProviders: "server.refreshProviders",
  serverListProviderSkills: "server.listProviderSkills",
  serverSubscribeProviderCommands: "server.subscribeProviderCommands",
  serverSubscribeProviderSecurity: "server.subscribeProviderSecurity",
  serverManageProviderMcp: "server.manageProviderMcp",
  serverRefreshProviderSecurity: "server.refreshProviderSecurity",
  serverSubscribeProviderQuota: "server.subscribeProviderQuota",
  serverSubscribeGeminiQuotaRefresh: "server.subscribeGeminiQuotaRefresh",
  serverUsageReset: "server.usageReset",
  serverLoginProvider: "server.loginProvider",
  serverLoginProviderDeviceCode: "server.loginProviderDeviceCode",
  serverSubmitProviderLoginCode: "server.submitProviderLoginCode",
  serverInstallProvider: "server.installProvider",
  serverUpdateProvider: "server.updateProvider",
  serverRestartProviderRuntime: "server.restartProviderRuntime",
  serverOpenSystemPromptFile: "server.openSystemPromptFile",
  serverGetSystemPrompt: "server.getSystemPrompt",
  serverSetSystemPrompt: "server.setSystemPrompt",
  serverUpsertKeybinding: "server.upsertKeybinding",
  serverRemoveKeybinding: "server.removeKeybinding",
  serverGetSettings: "server.getSettings",
  serverUpdateSettings: "server.updateSettings",
  serverGetClientSettings: "server.getClientSettings",
  serverUpdateClientSettings: "server.updateClientSettings",
  workspaceGetState: "workspace.getState",
  workspaceUpdatePreferences: "workspace.updatePreferences",
  workspaceSetProjectOrder: "workspace.setProjectOrder",
  workspaceSetProjectHidden: "workspace.setProjectHidden",
  workspaceSetProjectGroupingOverride: "workspace.setProjectGroupingOverride",
  workspaceToggleModelFavorite: "workspace.toggleModelFavorite",
  workspaceSetProviderModelPreferences: "workspace.setProviderModelPreferences",
  workspaceSetModelPricingOverride: "workspace.setModelPricingOverride",
  workspaceDismissErrors: "workspace.dismissErrors",
  workspaceDismissProviderUpdate: "workspace.dismissProviderUpdate",
  workspaceUpdateDesk: "workspace.updateDesk",
  serverDiscoverSourceControl: "server.discoverSourceControl",
  serverGetTraceDiagnostics: "server.getTraceDiagnostics",
  serverGetProcessDiagnostics: "server.getProcessDiagnostics",
  serverGetProcessResourceHistory: "server.getProcessResourceHistory",
  serverGetRuntimeLayerDiagnostics: "server.getRuntimeLayerDiagnostics",
  serverSignalProcess: "server.signalProcess",

  // Opt-in OpenAI Realtime dictation. The permanent key is accepted only by
  // the dedicated set method and is never part of ServerSettings.
  dictationGetStatus: "dictation.getStatus",
  dictationSetApiKey: "dictation.setApiKey",
  dictationClearApiKey: "dictation.clearApiKey",
  dictationCreateClientSecret: "dictation.createClientSecret",
  dictationRewriteText: "dictation.rewriteText",

  // Usage stats
  usageStatsGet: "usageStats.get",
  scheduledFollowupsList: "scheduledFollowups.list",
  scheduledFollowupsSummary: "scheduledFollowups.summary",
  scheduledFollowupsSave: "scheduledFollowups.save",
  scheduledFollowupsSetStatus: "scheduledFollowups.setStatus",
  scheduledFollowupsRunNow: "scheduledFollowups.runNow",
  scheduledFollowupsHistory: "scheduledFollowups.history",
  scheduledFollowupsNotification: "scheduledFollowups.notification",

  // Source control methods
  sourceControlLookupRepository: "sourceControl.lookupRepository",
  sourceControlCloneRepository: "sourceControl.cloneRepository",

  // Streaming subscriptions
  subscribeServerConfig: "subscribeServerConfig",
  subscribeServerLifecycle: "subscribeServerLifecycle",
  subscribeAuthAccess: "subscribeAuthAccess",
  subscribeUsageStats: "subscribeUsageStats",
  clientReportPresence: "client.reportPresence",
  subscribeNotifications: "subscribeNotifications",
} as const;

export const WsServerUpsertKeybindingRpc = Rpc.make(WS_METHODS.serverUpsertKeybinding, {
  payload: ServerUpsertKeybindingInput,
  success: ServerUpsertKeybindingResult,
  error: KeybindingsConfigError,
});

export const WsServerRemoveKeybindingRpc = Rpc.make(WS_METHODS.serverRemoveKeybinding, {
  payload: ServerRemoveKeybindingInput,
  success: ServerRemoveKeybindingResult,
  error: KeybindingsConfigError,
});

export const WsServerGetConfigRpc = Rpc.make(WS_METHODS.serverGetConfig, {
  payload: Schema.Struct({}),
  success: ServerConfig,
  error: Schema.Union([ClientSettingsError, KeybindingsConfigError, ServerSettingsError]),
});

export const WsServerSubscribeComputerUseRpc = Rpc.make(WS_METHODS.serverSubscribeComputerUse, {
  payload: ComputerUseInput,
  success: ComputerUseResult,
  stream: true,
});
export const WsServerClearComputerUseRpc = Rpc.make(WS_METHODS.serverClearComputerUse, {
  payload: ComputerUseClearInput,
  success: ComputerUseResult,
  error: CafeMcpError,
});
export const WsServerGetMcpStatusRpc = Rpc.make(WS_METHODS.serverGetMcpStatus, {
  payload: Schema.Struct({}),
  success: CafeMcpStatus,
  error: CafeMcpError,
});

export const WsGlobalMcpListRpc = Rpc.make(WS_METHODS.globalMcpList, {
  payload: Schema.Struct({
    session: Schema.optional(
      Schema.Struct({
        threadId: ThreadId,
        runtimeId: SubagentRuntimeId,
        instanceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
      }),
    ),
  }),
  success: GlobalMcpListResult,
  error: GlobalMcpError,
});

export const WsGlobalMcpSaveRpc = Rpc.make(WS_METHODS.globalMcpSave, {
  payload: GlobalMcpSaveInput,
  success: GlobalMcpServerSummary,
  error: GlobalMcpError,
});

export const WsGlobalMcpDeleteRpc = Rpc.make(WS_METHODS.globalMcpDelete, {
  payload: GlobalMcpDeleteInput,
  success: GlobalMcpDeleteResult,
  error: GlobalMcpError,
});

export const WsGlobalMcpSetEnabledRpc = Rpc.make(WS_METHODS.globalMcpSetEnabled, {
  payload: GlobalMcpSetEnabledInput,
  success: GlobalMcpServerSummary,
  error: GlobalMcpError,
});

export const WsGlobalMcpTestRpc = Rpc.make(WS_METHODS.globalMcpTest, {
  payload: GlobalMcpTestInput,
  success: GlobalMcpTestResult,
  error: GlobalMcpError,
});

export const WsGlobalMcpProbeRpc = Rpc.make(WS_METHODS.globalMcpProbe, {
  payload: GlobalMcpProbeInput,
  success: GlobalMcpProbeResult,
  error: GlobalMcpError,
});

export const WsGlobalMcpStartOAuthRpc = Rpc.make(WS_METHODS.globalMcpStartOAuth, {
  payload: GlobalMcpStartOAuthInput,
  success: GlobalMcpStartOAuthResult,
  error: GlobalMcpError,
});

export const WsGlobalMcpCompleteOAuthRpc = Rpc.make(WS_METHODS.globalMcpCompleteOAuth, {
  payload: GlobalMcpCompleteOAuthInput,
  success: GlobalMcpServerSummary,
  error: GlobalMcpError,
});

export const WsGlobalMcpDisconnectOAuthRpc = Rpc.make(WS_METHODS.globalMcpDisconnectOAuth, {
  payload: GlobalMcpDisconnectOAuthInput,
  success: GlobalMcpServerSummary,
  error: GlobalMcpError,
});

export const WsServerRefreshProvidersRpc = Rpc.make(WS_METHODS.serverRefreshProviders, {
  payload: Schema.Struct({
    /**
     * When supplied, only refresh this specific provider instance. When
     * omitted, refresh all configured instances — the legacy `refresh()`
     * behaviour retained for transports that still dispatch untargeted
     * refreshes.
     */
    instanceId: Schema.optional(ProviderInstanceId),
    /**
     * `models` invokes only the provider's bounded model-catalogue path. The
     * default `full` behavior preserves the existing installation/auth/status
     * refresh contract.
     */
    scope: Schema.optional(Schema.Literals(["full", "models"])),
  }),
  success: ServerProviderUpdatedPayload,
});

export const WsServerListProviderSkillsRpc = Rpc.make(WS_METHODS.serverListProviderSkills, {
  payload: ProviderSkillsInput,
  success: ProviderSkillsResult,
});

export const WsServerSubscribeProviderCommandsRpc = Rpc.make(
  WS_METHODS.serverSubscribeProviderCommands,
  {
    payload: ProviderCommandsInput,
    success: ProviderCommandCatalog,
    stream: true,
  },
);

export const WsServerSubscribeProviderSecurityRpc = Rpc.make(
  WS_METHODS.serverSubscribeProviderSecurity,
  { payload: ProviderSecurityInput, success: ProviderSecurityResult, stream: true },
);
export const WsServerManageProviderMcpRpc = Rpc.make(WS_METHODS.serverManageProviderMcp, {
  payload: ProviderMcpInput,
  success: ProviderMcpResult,
  error: OrchestrationGetSnapshotError,
});
export const WsServerRefreshProviderSecurityRpc = Rpc.make(
  WS_METHODS.serverRefreshProviderSecurity,
  {
    payload: ProviderSecurityRefreshInput,
    success: ProviderSecurityResult,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsServerSubscribeProviderQuotaRpc = Rpc.make(WS_METHODS.serverSubscribeProviderQuota, {
  payload: ProviderSessionQuotaInput,
  success: ProviderSessionQuotaResult,
  stream: true,
});

export const WsServerSubscribeGeminiQuotaRefreshRpc = Rpc.make(
  WS_METHODS.serverSubscribeGeminiQuotaRefresh,
  {
    payload: Schema.Struct({ instanceId: ProviderInstanceId }),
    success: Schema.Boolean,
    stream: true,
  },
);

export const WsServerUsageResetRpc = Rpc.make(WS_METHODS.serverUsageReset, {
  payload: ProviderUsageResetInput,
  success: ProviderUsageResetResult,
  error: ProviderUsageResetError,
});

export const WsServerInstallProviderRpc = Rpc.make(WS_METHODS.serverInstallProvider, {
  payload: ServerProviderInstallInput,
  success: ServerProviderUpdatedPayload,
  error: ServerProviderInstallError,
});

export const WsServerUpdateProviderRpc = Rpc.make(WS_METHODS.serverUpdateProvider, {
  payload: ServerProviderUpdateInput,
  success: ServerProviderUpdatedPayload,
  error: ServerProviderUpdateError,
});

export const WsServerLoginProviderRpc = Rpc.make(WS_METHODS.serverLoginProvider, {
  payload: ServerProviderLoginInput,
  success: ServerProviderLoginResult,
  error: ServerProviderLoginError,
});

export const WsServerLoginProviderDeviceCodeRpc = Rpc.make(
  WS_METHODS.serverLoginProviderDeviceCode,
  {
    payload: ServerProviderDeviceLoginInput,
    success: ServerProviderDeviceLoginEvent,
    error: ServerProviderLoginError,
    stream: true,
  },
);

export const WsServerSubmitProviderLoginCodeRpc = Rpc.make(
  WS_METHODS.serverSubmitProviderLoginCode,
  {
    payload: ServerProviderLoginCodeInput,
    success: Schema.Void,
    error: ServerProviderLoginError,
  },
);

export const WsServerRestartProviderRuntimeRpc = Rpc.make(WS_METHODS.serverRestartProviderRuntime, {
  payload: ServerProviderRuntimeRestartInput,
  success: ServerProviderRuntimeRestartResult,
  error: ServerProviderRuntimeRestartError,
});

export const WsProviderRespondToInteractionRpc = Rpc.make(WS_METHODS.providerRespondToInteraction, {
  payload: ProviderRespondToInteractionInput,
  success: Schema.Void,
  error: ProviderInteractionError,
});
export const WsProviderResolveInteractionUrlRpc = Rpc.make(
  WS_METHODS.providerResolveInteractionUrl,
  {
    payload: ProviderResolveInteractionUrlInput,
    success: Schema.String.check(Schema.isMaxLength(8192)),
    error: ProviderInteractionError,
  },
);

export const WsServerOpenSystemPromptFileRpc = Rpc.make(WS_METHODS.serverOpenSystemPromptFile, {
  payload: Schema.Struct({}),
  success: ServerOpenSystemPromptFileResult,
  error: ServerSystemPromptFileError,
});

export const WsServerGetSystemPromptRpc = Rpc.make(WS_METHODS.serverGetSystemPrompt, {
  payload: Schema.Struct({}),
  success: ServerGetSystemPromptResult,
  error: ServerSystemPromptFileError,
});

export const WsServerSetSystemPromptRpc = Rpc.make(WS_METHODS.serverSetSystemPrompt, {
  payload: ServerSetSystemPromptInput,
  success: ServerGetSystemPromptResult,
  error: ServerSystemPromptFileError,
});

export const WsWorkspaceGetStateRpc = Rpc.make(WS_METHODS.workspaceGetState, {
  payload: Schema.Struct({}),
  success: WorkspaceStateSnapshot,
  error: WorkspaceStateError,
});

export const WsWorkspaceUpdatePreferencesRpc = Rpc.make(WS_METHODS.workspaceUpdatePreferences, {
  payload: WorkspaceUpdatePreferencesInput,
  success: WorkspaceStateSnapshot,
  error: WorkspaceStateError,
});

export const WsWorkspaceSetProjectOrderRpc = Rpc.make(WS_METHODS.workspaceSetProjectOrder, {
  payload: WorkspaceSetProjectOrderInput,
  success: WorkspaceStateSnapshot,
  error: WorkspaceStateError,
});

export const WsWorkspaceSetProjectHiddenRpc = Rpc.make(WS_METHODS.workspaceSetProjectHidden, {
  payload: WorkspaceSetProjectHiddenInput,
  success: WorkspaceStateSnapshot,
  error: WorkspaceStateError,
});

export const WsWorkspaceSetProjectGroupingOverrideRpc = Rpc.make(
  WS_METHODS.workspaceSetProjectGroupingOverride,
  {
    payload: WorkspaceSetProjectGroupingOverrideInput,
    success: WorkspaceStateSnapshot,
    error: WorkspaceStateError,
  },
);

export const WsWorkspaceToggleModelFavoriteRpc = Rpc.make(WS_METHODS.workspaceToggleModelFavorite, {
  payload: WorkspaceToggleModelFavoriteInput,
  success: WorkspaceStateSnapshot,
  error: WorkspaceStateError,
});

export const WsWorkspaceSetProviderModelPreferencesRpc = Rpc.make(
  WS_METHODS.workspaceSetProviderModelPreferences,
  {
    payload: WorkspaceSetProviderModelPreferencesInput,
    success: WorkspaceStateSnapshot,
    error: WorkspaceStateError,
  },
);

export const WsWorkspaceSetModelPricingOverrideRpc = Rpc.make(
  WS_METHODS.workspaceSetModelPricingOverride,
  {
    payload: WorkspaceSetModelPricingOverrideInput,
    success: WorkspaceStateSnapshot,
    error: WorkspaceStateError,
  },
);

export const WsWorkspaceDismissErrorsRpc = Rpc.make(WS_METHODS.workspaceDismissErrors, {
  payload: WorkspaceDismissErrorsInput,
  success: WorkspaceStateSnapshot,
  error: WorkspaceStateError,
});

export const WsWorkspaceDismissProviderUpdateRpc = Rpc.make(
  WS_METHODS.workspaceDismissProviderUpdate,
  {
    payload: WorkspaceDismissProviderUpdateInput,
    success: WorkspaceStateSnapshot,
    error: WorkspaceStateError,
  },
);

export const WsWorkspaceUpdateDeskRpc = Rpc.make(WS_METHODS.workspaceUpdateDesk, {
  payload: WorkspaceUpdateDeskInput,
  success: WorkspaceStateSnapshot,
  error: WorkspaceStateError,
});

export const WsServerGetSettingsRpc = Rpc.make(WS_METHODS.serverGetSettings, {
  payload: Schema.Struct({}),
  success: ServerSettings,
  error: ServerSettingsError,
});

export const WsServerUpdateSettingsRpc = Rpc.make(WS_METHODS.serverUpdateSettings, {
  payload: Schema.Struct({ patch: ServerSettingsPatch }),
  success: ServerSettings,
  error: ServerSettingsError,
});

export const WsServerGetClientSettingsRpc = Rpc.make(WS_METHODS.serverGetClientSettings, {
  payload: Schema.Struct({}),
  success: ClientSettingsSchema,
  error: ClientSettingsError,
});

export const WsServerUpdateClientSettingsRpc = Rpc.make(WS_METHODS.serverUpdateClientSettings, {
  payload: Schema.Struct({ patch: ClientSettingsPatch }),
  success: ClientSettingsSchema,
  error: ClientSettingsError,
});

export const WsDictationGetStatusRpc = Rpc.make(WS_METHODS.dictationGetStatus, {
  payload: Schema.Struct({}),
  success: DictationCredentialStatus,
  error: DictationError,
});

export const WsDictationSetApiKeyRpc = Rpc.make(WS_METHODS.dictationSetApiKey, {
  payload: DictationSetApiKeyInput,
  success: DictationCredentialStatus,
  error: DictationError,
});

export const WsDictationClearApiKeyRpc = Rpc.make(WS_METHODS.dictationClearApiKey, {
  payload: Schema.Struct({}),
  success: DictationCredentialStatus,
  error: DictationError,
});

export const WsDictationCreateClientSecretRpc = Rpc.make(WS_METHODS.dictationCreateClientSecret, {
  payload: DictationCreateClientSecretInput,
  success: DictationRealtimeClientSecret,
  error: DictationError,
});

export const WsDictationRewriteTextRpc = Rpc.make(WS_METHODS.dictationRewriteText, {
  payload: DictationRewriteTextInput,
  success: DictationRewriteTextResult,
  error: DictationError,
});

export const WsServerDiscoverSourceControlRpc = Rpc.make(WS_METHODS.serverDiscoverSourceControl, {
  payload: Schema.Struct({}),
  success: SourceControlDiscoveryResult,
});

export const WsServerGetTraceDiagnosticsRpc = Rpc.make(WS_METHODS.serverGetTraceDiagnostics, {
  payload: Schema.Struct({}),
  success: ServerTraceDiagnosticsResult,
});

export const WsServerGetProcessDiagnosticsRpc = Rpc.make(WS_METHODS.serverGetProcessDiagnostics, {
  payload: Schema.Struct({}),
  success: ServerProcessDiagnosticsResult,
});

export const WsServerGetProcessResourceHistoryRpc = Rpc.make(
  WS_METHODS.serverGetProcessResourceHistory,
  {
    payload: ServerProcessResourceHistoryInput,
    success: ServerProcessResourceHistoryResult,
  },
);

export const WsServerGetRuntimeLayerDiagnosticsRpc = Rpc.make(
  WS_METHODS.serverGetRuntimeLayerDiagnostics,
  {
    payload: ServerRuntimeLayerDiagnosticsInput,
    success: ServerRuntimeLayerDiagnosticsResult,
  },
);

export const WsServerSignalProcessRpc = Rpc.make(WS_METHODS.serverSignalProcess, {
  payload: ServerSignalProcessInput,
  success: ServerSignalProcessResult,
});

export const WsSourceControlLookupRepositoryRpc = Rpc.make(
  WS_METHODS.sourceControlLookupRepository,
  {
    payload: SourceControlRepositoryLookupInput,
    success: SourceControlRepositoryInfo,
    error: SourceControlRepositoryError,
  },
);

export const WsSourceControlCloneRepositoryRpc = Rpc.make(WS_METHODS.sourceControlCloneRepository, {
  payload: SourceControlCloneRepositoryInput,
  success: SourceControlCloneRepositoryResult,
  error: SourceControlRepositoryError,
});

export const WsProjectsWriteFileRpc = Rpc.make(WS_METHODS.projectsWriteFile, {
  payload: ProjectWriteFileInput,
  success: ProjectWriteFileResult,
  error: ProjectWriteFileError,
});

export const WsShellOpenInEditorRpc = Rpc.make(WS_METHODS.shellOpenInEditor, {
  payload: LaunchEditorInput,
  error: ExternalLauncherError,
});

export const WsShellOpenTerminalRpc = Rpc.make(WS_METHODS.shellOpenTerminal, {
  payload: LaunchTerminalInput,
  error: ExternalLauncherError,
});

export const WsFilesystemBrowseRpc = Rpc.make(WS_METHODS.filesystemBrowse, {
  payload: FilesystemBrowseInput,
  success: FilesystemBrowseResult,
  error: FilesystemBrowseError,
});

export const WsOrchestrationDispatchCommandRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.dispatchCommand,
  {
    payload: ClientOrchestrationCommand,
    success: OrchestrationRpcSchemas.dispatchCommand.output,
    error: OrchestrationDispatchCommandError,
  },
);

export const WsOrchestrationDispatchReviewedThreadGroupCommandRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.dispatchReviewedThreadGroupCommand,
  {
    payload: OrchestrationRpcSchemas.dispatchReviewedThreadGroupCommand.input,
    success: OrchestrationRpcSchemas.dispatchReviewedThreadGroupCommand.output,
    error: OrchestrationDispatchCommandError,
  },
);

export const WsOrchestrationReplayEventsRpc = Rpc.make(ORCHESTRATION_WS_METHODS.replayEvents, {
  payload: OrchestrationReplayEventsInput,
  success: OrchestrationRpcSchemas.replayEvents.output,
  error: OrchestrationReplayEventsError,
});

export const WsOrchestrationGetArchivedShellSnapshotRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot,
  {
    payload: OrchestrationRpcSchemas.getArchivedShellSnapshot.input,
    success: OrchestrationRpcSchemas.getArchivedShellSnapshot.output,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsOrchestrationGetDeletedShellSnapshotRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.getDeletedShellSnapshot,
  {
    payload: OrchestrationRpcSchemas.getDeletedShellSnapshot.input,
    success: OrchestrationRpcSchemas.getDeletedShellSnapshot.output,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsOrchestrationPreviewThreadGroupDeletionRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.previewThreadGroupDeletion,
  {
    payload: OrchestrationRpcSchemas.previewThreadGroupDeletion.input,
    success: OrchestrationRpcSchemas.previewThreadGroupDeletion.output,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsOrchestrationPreviewThreadDeletionRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.previewThreadDeletion,
  {
    payload: OrchestrationRpcSchemas.previewThreadDeletion.input,
    success: OrchestrationRpcSchemas.previewThreadDeletion.output,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsOrchestrationHardDeleteThreadRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.hardDeleteThread,
  {
    payload: OrchestrationRpcSchemas.hardDeleteThread.input,
    success: OrchestrationRpcSchemas.hardDeleteThread.output,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsOrchestrationHardDeleteReviewedThreadRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.hardDeleteReviewedThread,
  {
    payload: OrchestrationRpcSchemas.hardDeleteReviewedThread.input,
    success: OrchestrationRpcSchemas.hardDeleteReviewedThread.output,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsOrchestrationHardDeleteThreadKeepingWorkspaceRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.hardDeleteThreadKeepingWorkspace,
  {
    payload: OrchestrationRpcSchemas.hardDeleteThreadKeepingWorkspace.input,
    success: OrchestrationRpcSchemas.hardDeleteThreadKeepingWorkspace.output,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsOrchestrationAstreaDraftRpc = Rpc.make(ORCHESTRATION_WS_METHODS.astreaDraft, {
  payload: OrchestrationRpcSchemas.astreaDraft.input,
  success: OrchestrationRpcSchemas.astreaDraft.output,
  error: OrchestrationDispatchCommandError,
});
export const WsOrchestrationAstreaMigrationRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.astreaMigration,
  {
    payload: OrchestrationRpcSchemas.astreaMigration.input,
    success: OrchestrationRpcSchemas.astreaMigration.output,
    error: OrchestrationDispatchCommandError,
  },
);

export const WsOrchestrationSetFollowUpEditHoldRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.setFollowUpEditHold,
  {
    payload: OrchestrationRpcSchemas.setFollowUpEditHold.input,
    success: OrchestrationRpcSchemas.setFollowUpEditHold.output,
    error: OrchestrationDispatchCommandError,
  },
);

export const WsOrchestrationRepairAssistantMessageFromProviderJournalRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.repairAssistantMessageFromProviderJournal,
  {
    payload: OrchestrationRpcSchemas.repairAssistantMessageFromProviderJournal.input,
    success: OrchestrationRpcSchemas.repairAssistantMessageFromProviderJournal.output,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsOrchestrationRepairThreadAssistantMessagesRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.repairThreadAssistantMessages,
  {
    payload: OrchestrationRpcSchemas.repairThreadAssistantMessages.input,
    success: OrchestrationRpcSchemas.repairThreadAssistantMessages.output,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsOrchestrationGetThreadTurnActivityPageRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.getThreadTurnActivityPage,
  {
    payload: OrchestrationRpcSchemas.getThreadTurnActivityPage.input,
    success: OrchestrationRpcSchemas.getThreadTurnActivityPage.output,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsOrchestrationGetThreadTurnWorkLogPresenceRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.getThreadTurnWorkLogPresence,
  {
    payload: OrchestrationRpcSchemas.getThreadTurnWorkLogPresence.input,
    success: OrchestrationRpcSchemas.getThreadTurnWorkLogPresence.output,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsOrchestrationGetThreadActivityDiagnosticRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic,
  {
    payload: OrchestrationRpcSchemas.getThreadActivityDiagnostic.input,
    success: OrchestrationRpcSchemas.getThreadActivityDiagnostic.output,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsOrchestrationGetThreadTurnSubagentDetailRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.getThreadTurnSubagentDetail,
  {
    payload: OrchestrationRpcSchemas.getThreadTurnSubagentDetail.input,
    success: OrchestrationRpcSchemas.getThreadTurnSubagentDetail.output,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsOrchestrationControlTaskRpc = Rpc.make(ORCHESTRATION_WS_METHODS.controlTask, {
  payload: OrchestrationRpcSchemas.controlTask.input,
  success: OrchestrationRpcSchemas.controlTask.output,
  error: OrchestrationGetSnapshotError,
});

export const WsOrchestrationSubscribeShellRpc = Rpc.make(ORCHESTRATION_WS_METHODS.subscribeShell, {
  payload: OrchestrationRpcSchemas.subscribeShell.input,
  success: OrchestrationRpcSchemas.subscribeShell.output,
  error: OrchestrationGetSnapshotError,
  stream: true,
});

export const WsOrchestrationSubscribeThreadRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.subscribeThread,
  {
    payload: OrchestrationRpcSchemas.subscribeThread.input,
    success: OrchestrationRpcSchemas.subscribeThread.output,
    error: OrchestrationGetSnapshotError,
    stream: true,
  },
);

export const WsSubscribeServerConfigRpc = Rpc.make(WS_METHODS.subscribeServerConfig, {
  payload: Schema.Struct({}),
  success: ServerConfigStreamEvent,
  error: Schema.Union([ClientSettingsError, KeybindingsConfigError, ServerSettingsError]),
  stream: true,
});

export const WsSubscribeServerLifecycleRpc = Rpc.make(WS_METHODS.subscribeServerLifecycle, {
  payload: Schema.Struct({}),
  success: ServerLifecycleStreamEvent,
  stream: true,
});

export const WsSubscribeAuthAccessRpc = Rpc.make(WS_METHODS.subscribeAuthAccess, {
  payload: Schema.Struct({}),
  success: AuthAccessStreamEvent,
  stream: true,
});

export const WsUsageStatsGetRpc = Rpc.make(WS_METHODS.usageStatsGet, {
  payload: Schema.Struct({}),
  success: UsageStatsGetResult,
});

export const WsSubscribeUsageStatsRpc = Rpc.make(WS_METHODS.subscribeUsageStats, {
  payload: Schema.Struct({}),
  success: UsageStatsSnapshot,
  stream: true,
});

export const WsClientReportPresenceRpc = Rpc.make(WS_METHODS.clientReportPresence, {
  payload: ClientReportPresenceInput,
  success: Schema.Void,
  error: NotificationError,
});

export const WsSubscribeNotificationsRpc = Rpc.make(WS_METHODS.subscribeNotifications, {
  payload: Schema.Struct({}),
  success: ServerNotificationStreamEvent,
  error: NotificationError,
  stream: true,
});

export const WsOrchestrationMarkThreadReadRpc = Rpc.make(ORCHESTRATION_WS_METHODS.markThreadRead, {
  payload: OrchestrationMarkThreadReadInput,
  success: OrchestrationMarkThreadReadResult,
  error: NotificationError,
});

export const WsRpcGroup = RpcGroup.make(
  Rpc.make(WS_METHODS.serverOpenBehaviorTerminal, {
    payload: BehaviorTerminalOpen,
    success: BehaviorTerminalEvent,
    stream: true,
  }),
  Rpc.make(WS_METHODS.serverControlBehaviorTerminal, {
    payload: BehaviorTerminalControl,
    success: Schema.Boolean,
  }),
  Rpc.make(WS_METHODS.serverManageBehaviorPlugins, {
    payload: BehaviorRequest,
    success: BehaviorResult,
  }),
  Rpc.make(WS_METHODS.serverSubscribeBehaviorPlugins, {
    payload: Schema.Struct({ runtime: Schema.optionalKey(Schema.Literal(1)) }),
    success: BehaviorSnapshot,
    stream: true,
  }),
  Rpc.make(WS_METHODS.serverSubscribeBehaviorView, {
    payload: BehaviorTarget,
    success: Schema.NullOr(BehaviorLiveView),
    stream: true,
  }),
  Rpc.make(WS_METHODS.serverReadBehaviorView, {
    payload: BehaviorTarget,
    success: Schema.NullOr(BehaviorLiveView),
  }),
  Rpc.make(WS_METHODS.serverInvokeBehavior, {
    payload: BehaviorInvocation,
    success: BehaviorInvocationResult,
  }),
  Rpc.make(WS_METHODS.threadSecretsCapabilities, {
    payload: ThreadSecretsCapabilitiesInput,
    success: ThreadSecretsCapabilitiesResult,
    error: ThreadSecretsError,
  }),
  Rpc.make(WS_METHODS.threadSecretsPrepare, {
    payload: ThreadSecretsPrepareInput,
    success: ThreadSecretsPrepareResult,
    error: ThreadSecretsError,
  }),
  Rpc.make(WS_METHODS.threadSecretsList, {
    payload: ThreadSecretsInput,
    success: ThreadSecretsListResult,
    error: ThreadSecretsError,
  }),
  Rpc.make(WS_METHODS.threadSecretsSet, {
    payload: ThreadSecretsSetInput,
    success: ThreadSecretsSetResult,
    error: ThreadSecretsError,
  }),
  Rpc.make(WS_METHODS.threadSecretsReveal, {
    payload: ThreadSecretInput,
    success: ThreadSecretsRevealResult,
    error: ThreadSecretsError,
  }),
  Rpc.make(WS_METHODS.threadSecretsRemove, {
    payload: ThreadSecretInput,
    success: ThreadSecretsRemoveResult,
    error: ThreadSecretsError,
  }),
  Rpc.make(WS_METHODS.threadSecretsClear, {
    payload: ThreadSecretsInput,
    success: ThreadSecretsClearResult,
    error: ThreadSecretsError,
  }),
  Rpc.make(WS_METHODS.visualizationsList, {
    payload: VisualizationListInput,
    success: VisualizationListResult,
    error: VisualizationApiError,
  }),
  Rpc.make(WS_METHODS.visualizationsDetails, {
    payload: VisualizationDetailsInput,
    success: VisualizationDetailsResult,
    error: VisualizationApiError,
  }),
  Rpc.make(WS_METHODS.visualizationsInline, {
    payload: VisualizationInlineInput,
    success: VisualizationInlineResult,
    error: VisualizationApiError,
  }),
  Rpc.make(WS_METHODS.visualizationsTouchInlineFrame, {
    payload: VisualizationInlineFrameInput,
    success: VisualizationInlineFrameResult,
    error: VisualizationApiError,
  }),
  Rpc.make(WS_METHODS.visualizationsRetireInlineFrame, {
    payload: VisualizationInlineFrameInput,
    success: VisualizationInlineFrameRetireResult,
    error: VisualizationApiError,
  }),
  Rpc.make(WS_METHODS.visualizationsViewerTicket, {
    payload: VisualizationViewerInput,
    success: VisualizationViewerTicketResult,
    error: VisualizationApiError,
  }),
  Rpc.make(WS_METHODS.visualizationsDiscardViewerTicket, {
    payload: VisualizationDiscardViewerTicketInput,
    success: VisualizationDiscardViewerTicketResult,
    error: VisualizationApiError,
  }),
  Rpc.make(WS_METHODS.visualizationsExportHtml, {
    payload: VisualizationDetailsInput,
    success: VisualizationExportHtmlResult,
    error: VisualizationApiError,
  }),
  Rpc.make(WS_METHODS.mcpAppsPrepare, {
    payload: McpAppPrepareInput,
    success: McpAppPrepareResult,
    error: VisualizationApiError,
  }),
  Rpc.make(WS_METHODS.mcpAppsResolve, {
    payload: McpAppResolveInput,
    success: McpAppReply,
    error: VisualizationApiError,
  }),
  Rpc.make(WS_METHODS.mcpAppsDetails, {
    payload: McpAppConsentDetailsInput,
    success: McpAppReply,
    error: VisualizationApiError,
  }),
  Rpc.make(WS_METHODS.scheduledFollowupsList, {
    payload: ScheduledFollowupListInput,
    success: ScheduledFollowupListResult,
    error: ScheduledFollowupError,
  }),
  Rpc.make(WS_METHODS.scheduledFollowupsSummary, {
    payload: ScheduledFollowupSummaryInput,
    success: ScheduledFollowupSummaryResult,
    error: ScheduledFollowupError,
  }),
  Rpc.make(WS_METHODS.scheduledFollowupsSave, {
    payload: ScheduledFollowupSaveInput,
    success: ScheduledFollowupRecord,
    error: ScheduledFollowupError,
  }),
  Rpc.make(WS_METHODS.scheduledFollowupsSetStatus, {
    payload: ScheduledFollowupSetStatusInput,
    success: ScheduledFollowupRecord,
    error: ScheduledFollowupError,
  }),
  Rpc.make(WS_METHODS.scheduledFollowupsRunNow, {
    payload: ScheduledFollowupRunNowInput,
    success: ScheduledFollowupRun,
    error: ScheduledFollowupError,
  }),
  Rpc.make(WS_METHODS.scheduledFollowupsHistory, {
    payload: ScheduledFollowupHistoryInput,
    success: ScheduledFollowupHistoryResult,
    error: ScheduledFollowupError,
  }),
  Rpc.make(WS_METHODS.scheduledFollowupsNotification, {
    payload: Schema.Struct({ threadId: ThreadId, turnId: Schema.NullOr(TurnId) }),
    success: Schema.Struct({ notify: Schema.Boolean }),
    error: ScheduledFollowupError,
  }),
  WsServerGetConfigRpc,
  WsServerGetMcpStatusRpc,
  WsServerSubscribeComputerUseRpc,
  WsServerClearComputerUseRpc,
  WsGlobalMcpListRpc,
  WsGlobalMcpSaveRpc,
  WsGlobalMcpDeleteRpc,
  WsGlobalMcpSetEnabledRpc,
  WsGlobalMcpTestRpc,
  WsGlobalMcpProbeRpc,
  WsGlobalMcpStartOAuthRpc,
  WsGlobalMcpCompleteOAuthRpc,
  WsGlobalMcpDisconnectOAuthRpc,
  WsServerRefreshProvidersRpc,
  WsServerListProviderSkillsRpc,
  WsServerSubscribeProviderCommandsRpc,
  WsServerSubscribeProviderQuotaRpc,
  WsServerSubscribeGeminiQuotaRefreshRpc,
  WsServerSubscribeProviderSecurityRpc,
  WsServerManageProviderMcpRpc,
  WsServerRefreshProviderSecurityRpc,
  WsServerUsageResetRpc,
  WsServerLoginProviderRpc,
  WsServerLoginProviderDeviceCodeRpc,
  WsServerSubmitProviderLoginCodeRpc,
  WsServerInstallProviderRpc,
  WsServerUpdateProviderRpc,
  WsServerRestartProviderRuntimeRpc,
  WsProviderRespondToInteractionRpc,
  WsProviderResolveInteractionUrlRpc,
  WsServerOpenSystemPromptFileRpc,
  WsServerGetSystemPromptRpc,
  WsServerSetSystemPromptRpc,
  WsWorkspaceGetStateRpc,
  WsWorkspaceUpdatePreferencesRpc,
  WsWorkspaceSetProjectOrderRpc,
  WsWorkspaceSetProjectHiddenRpc,
  WsWorkspaceSetProjectGroupingOverrideRpc,
  WsWorkspaceToggleModelFavoriteRpc,
  WsWorkspaceSetProviderModelPreferencesRpc,
  WsWorkspaceSetModelPricingOverrideRpc,
  WsWorkspaceDismissErrorsRpc,
  WsWorkspaceDismissProviderUpdateRpc,
  WsWorkspaceUpdateDeskRpc,
  WsServerUpsertKeybindingRpc,
  WsServerRemoveKeybindingRpc,
  WsServerGetSettingsRpc,
  WsServerUpdateSettingsRpc,
  WsServerGetClientSettingsRpc,
  WsServerUpdateClientSettingsRpc,
  WsDictationGetStatusRpc,
  WsDictationSetApiKeyRpc,
  WsDictationClearApiKeyRpc,
  WsDictationCreateClientSecretRpc,
  WsDictationRewriteTextRpc,
  WsServerDiscoverSourceControlRpc,
  WsServerGetTraceDiagnosticsRpc,
  WsServerGetProcessDiagnosticsRpc,
  WsServerGetProcessResourceHistoryRpc,
  WsServerGetRuntimeLayerDiagnosticsRpc,
  WsServerSignalProcessRpc,
  WsSourceControlLookupRepositoryRpc,
  WsSourceControlCloneRepositoryRpc,
  WsProjectsWriteFileRpc,
  WsShellOpenInEditorRpc,
  WsShellOpenTerminalRpc,
  WsFilesystemBrowseRpc,
  WsSubscribeServerConfigRpc,
  WsSubscribeServerLifecycleRpc,
  WsSubscribeAuthAccessRpc,
  WsUsageStatsGetRpc,
  WsSubscribeUsageStatsRpc,
  WsClientReportPresenceRpc,
  WsSubscribeNotificationsRpc,
  WsOrchestrationDispatchCommandRpc,
  WsOrchestrationDispatchReviewedThreadGroupCommandRpc,
  WsOrchestrationReplayEventsRpc,
  WsOrchestrationGetArchivedShellSnapshotRpc,
  WsOrchestrationGetDeletedShellSnapshotRpc,
  WsOrchestrationPreviewThreadGroupDeletionRpc,
  WsOrchestrationPreviewThreadDeletionRpc,
  WsOrchestrationHardDeleteThreadRpc,
  WsOrchestrationHardDeleteReviewedThreadRpc,
  WsOrchestrationHardDeleteThreadKeepingWorkspaceRpc,
  WsOrchestrationAstreaDraftRpc,
  WsOrchestrationAstreaMigrationRpc,
  WsOrchestrationSetFollowUpEditHoldRpc,
  WsOrchestrationMarkThreadReadRpc,
  WsOrchestrationRepairAssistantMessageFromProviderJournalRpc,
  WsOrchestrationRepairThreadAssistantMessagesRpc,
  WsOrchestrationGetThreadTurnActivityPageRpc,
  WsOrchestrationGetThreadActivityDiagnosticRpc,
  WsOrchestrationGetThreadTurnWorkLogPresenceRpc,
  WsOrchestrationGetThreadTurnSubagentDetailRpc,
  WsOrchestrationControlTaskRpc,
  WsOrchestrationSubscribeShellRpc,
  WsOrchestrationSubscribeThreadRpc,
);
