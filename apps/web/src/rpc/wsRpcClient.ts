import {
  type BehaviorTerminalEvent,
  type BehaviorTerminalOpen,
  type LocalApi,
  ORCHESTRATION_WS_METHODS,
  type ClientSettingsPatch,
  type ServerSettingsPatch,
  WS_METHODS,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as References from "effect/References";
import * as Stream from "effect/Stream";

import { dispatchIdempotentCommandWithTransportRetry } from "./idempotentDispatch";
import { type WsRpcProtocolClient } from "./protocol";
import { WsTransport, type WsTransportOpenEvent } from "./wsTransport";

type RpcTag = keyof WsRpcProtocolClient & string;
type RpcMethod<TTag extends RpcTag> = WsRpcProtocolClient[TTag];
type RpcInput<TTag extends RpcTag> = Parameters<RpcMethod<TTag>>[0];

interface StreamSubscriptionOptions {
  readonly onResubscribe?: () => void;
  readonly retryNonTransportErrors?: boolean;
}

type RpcUnaryMethod<TTag extends RpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Effect.Effect<infer TSuccess, any, any>
    ? (input: RpcInput<TTag>) => Promise<TSuccess>
    : never;

type RpcUnaryNoArgMethod<TTag extends RpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Effect.Effect<infer TSuccess, any, any>
    ? () => Promise<TSuccess>
    : never;

type RpcStreamMethod<TTag extends RpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Stream.Stream<infer TEvent, any, any>
    ? (listener: (event: TEvent) => void, options?: StreamSubscriptionOptions) => () => void
    : never;

type RpcInputStreamMethod<TTag extends RpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Stream.Stream<infer TEvent, any, any>
    ? (
        input: RpcInput<TTag>,
        listener: (event: TEvent) => void,
        options?: StreamSubscriptionOptions,
      ) => () => void
    : never;

export interface WsRpcClient {
  readonly threadSecrets: import("@cafecode/contracts").ThreadSecretsApi;
  readonly mcpApps: {
    readonly prepare: RpcUnaryMethod<typeof WS_METHODS.mcpAppsPrepare>;
    readonly resolve: RpcUnaryMethod<typeof WS_METHODS.mcpAppsResolve>;
    readonly details: RpcUnaryMethod<typeof WS_METHODS.mcpAppsDetails>;
  };
  readonly visualizations: {
    readonly list: RpcUnaryMethod<typeof WS_METHODS.visualizationsList>;
    readonly details: RpcUnaryMethod<typeof WS_METHODS.visualizationsDetails>;
    readonly inline: RpcUnaryMethod<typeof WS_METHODS.visualizationsInline>;
    readonly touchInlineFrame: RpcUnaryMethod<typeof WS_METHODS.visualizationsTouchInlineFrame>;
    readonly retireInlineFrame: RpcUnaryMethod<typeof WS_METHODS.visualizationsRetireInlineFrame>;
    readonly viewerTicket: RpcUnaryMethod<typeof WS_METHODS.visualizationsViewerTicket>;
    readonly discardViewerTicket: RpcUnaryMethod<
      typeof WS_METHODS.visualizationsDiscardViewerTicket
    >;
    readonly exportHtml: RpcUnaryMethod<typeof WS_METHODS.visualizationsExportHtml>;
  };
  readonly dispose: () => Promise<void>;
  readonly reconnect: () => Promise<void>;
  readonly isHeartbeatFresh: () => boolean;
  readonly subscribeConnectionOpened: (
    listener: (event: WsTransportOpenEvent) => void,
  ) => () => void;
  readonly projects: {
    readonly writeFile: RpcUnaryMethod<typeof WS_METHODS.projectsWriteFile>;
  };
  readonly filesystem: {
    readonly browse: RpcUnaryMethod<typeof WS_METHODS.filesystemBrowse>;
  };
  readonly sourceControl: {
    readonly lookupRepository: RpcUnaryMethod<typeof WS_METHODS.sourceControlLookupRepository>;
    readonly cloneRepository: RpcUnaryMethod<typeof WS_METHODS.sourceControlCloneRepository>;
  };
  readonly shell: {
    readonly openInEditor: (input: {
      readonly cwd: Parameters<LocalApi["shell"]["openInEditor"]>[0];
      readonly editor: Parameters<LocalApi["shell"]["openInEditor"]>[1];
    }) => ReturnType<LocalApi["shell"]["openInEditor"]>;
    readonly openTerminal: (input: {
      readonly cwd: Parameters<LocalApi["shell"]["openTerminal"]>[0];
    }) => ReturnType<LocalApi["shell"]["openTerminal"]>;
  };
  readonly dictation: {
    readonly getStatus: RpcUnaryNoArgMethod<typeof WS_METHODS.dictationGetStatus>;
    readonly setApiKey: RpcUnaryMethod<typeof WS_METHODS.dictationSetApiKey>;
    readonly clearApiKey: RpcUnaryNoArgMethod<typeof WS_METHODS.dictationClearApiKey>;
    readonly createClientSecret: (
      input?: RpcInput<typeof WS_METHODS.dictationCreateClientSecret>,
    ) => ReturnType<RpcUnaryMethod<typeof WS_METHODS.dictationCreateClientSecret>>;
    readonly rewriteText: RpcUnaryMethod<typeof WS_METHODS.dictationRewriteText>;
  };
  readonly server: {
    readonly usageReset: RpcUnaryMethod<typeof WS_METHODS.serverUsageReset>;
    readonly getMcpStatus: RpcUnaryNoArgMethod<typeof WS_METHODS.serverGetMcpStatus>;
    readonly subscribeComputerUse: RpcInputStreamMethod<
      typeof WS_METHODS.serverSubscribeComputerUse
    >;
    readonly clearComputerUse: RpcUnaryMethod<typeof WS_METHODS.serverClearComputerUse>;
    readonly listGlobalMcp: (
      input?: Parameters<RpcUnaryMethod<typeof WS_METHODS.globalMcpList>>[0],
    ) => ReturnType<RpcUnaryMethod<typeof WS_METHODS.globalMcpList>>;
    readonly saveGlobalMcp: RpcUnaryMethod<typeof WS_METHODS.globalMcpSave>;
    readonly deleteGlobalMcp: RpcUnaryMethod<typeof WS_METHODS.globalMcpDelete>;
    readonly setGlobalMcpEnabled: RpcUnaryMethod<typeof WS_METHODS.globalMcpSetEnabled>;
    readonly testGlobalMcp: RpcUnaryMethod<typeof WS_METHODS.globalMcpTest>;
    readonly probeGlobalMcp: RpcUnaryMethod<typeof WS_METHODS.globalMcpProbe>;
    readonly startGlobalMcpOAuth: RpcUnaryMethod<typeof WS_METHODS.globalMcpStartOAuth>;
    readonly completeGlobalMcpOAuth: RpcUnaryMethod<typeof WS_METHODS.globalMcpCompleteOAuth>;
    readonly disconnectGlobalMcpOAuth: RpcUnaryMethod<typeof WS_METHODS.globalMcpDisconnectOAuth>;
    readonly respondToInteraction: RpcUnaryMethod<typeof WS_METHODS.providerRespondToInteraction>;
    readonly resolveInteractionUrl: RpcUnaryMethod<typeof WS_METHODS.providerResolveInteractionUrl>;
    readonly getConfig: RpcUnaryNoArgMethod<typeof WS_METHODS.serverGetConfig>;
    readonly openBehaviorTerminal: (
      input: BehaviorTerminalOpen,
      onEvent: (event: BehaviorTerminalEvent) => void,
      onDisconnect: () => void,
    ) => () => void;
    readonly controlBehaviorTerminal: RpcUnaryMethod<
      typeof WS_METHODS.serverControlBehaviorTerminal
    >;
    readonly manageBehaviorPlugins: RpcUnaryMethod<typeof WS_METHODS.serverManageBehaviorPlugins>;
    readonly readBehaviorView: RpcUnaryMethod<typeof WS_METHODS.serverReadBehaviorView>;
    readonly invokeBehavior: RpcUnaryMethod<typeof WS_METHODS.serverInvokeBehavior>;
    readonly subscribeBehaviorView: RpcInputStreamMethod<
      typeof WS_METHODS.serverSubscribeBehaviorView
    >;
    readonly subscribeBehaviorPlugins: RpcStreamMethod<
      typeof WS_METHODS.serverSubscribeBehaviorPlugins
    >;
    /**
     * Refresh provider snapshots. Pass `{ instanceId }` to refresh a single
     * configured instance; pass no argument (or `{}`) to refresh all.
     */
    readonly refreshProviders: (
      input?: RpcInput<typeof WS_METHODS.serverRefreshProviders>,
    ) => ReturnType<RpcUnaryMethod<typeof WS_METHODS.serverRefreshProviders>>;
    readonly listProviderSkills: RpcUnaryMethod<typeof WS_METHODS.serverListProviderSkills>;
    readonly subscribeProviderCommands: RpcInputStreamMethod<
      typeof WS_METHODS.serverSubscribeProviderCommands
    >;
    readonly subscribeProviderSecurity: RpcInputStreamMethod<
      typeof WS_METHODS.serverSubscribeProviderSecurity
    >;
    readonly manageProviderMcp: RpcUnaryMethod<typeof WS_METHODS.serverManageProviderMcp>;
    readonly refreshProviderSecurity: RpcUnaryMethod<
      typeof WS_METHODS.serverRefreshProviderSecurity
    >;
    readonly subscribeProviderQuota: RpcInputStreamMethod<
      typeof WS_METHODS.serverSubscribeProviderQuota
    >;
    readonly subscribeGeminiQuotaRefresh: RpcInputStreamMethod<
      typeof WS_METHODS.serverSubscribeGeminiQuotaRefresh
    >;
    readonly loginProvider: RpcUnaryMethod<typeof WS_METHODS.serverLoginProvider>;
    readonly subscribeProviderDeviceLogin: LocalApi["server"]["subscribeProviderDeviceLogin"];
    readonly submitProviderLoginCode: RpcUnaryMethod<
      typeof WS_METHODS.serverSubmitProviderLoginCode
    >;
    readonly installProvider: RpcUnaryMethod<typeof WS_METHODS.serverInstallProvider>;
    readonly updateProvider: RpcUnaryMethod<typeof WS_METHODS.serverUpdateProvider>;
    readonly restartProviderRuntime: RpcUnaryMethod<typeof WS_METHODS.serverRestartProviderRuntime>;
    readonly openSystemPromptFile: RpcUnaryNoArgMethod<
      typeof WS_METHODS.serverOpenSystemPromptFile
    >;
    readonly getSystemPrompt: RpcUnaryNoArgMethod<typeof WS_METHODS.serverGetSystemPrompt>;
    readonly setSystemPrompt: RpcUnaryMethod<typeof WS_METHODS.serverSetSystemPrompt>;
    readonly upsertKeybinding: RpcUnaryMethod<typeof WS_METHODS.serverUpsertKeybinding>;
    readonly removeKeybinding: RpcUnaryMethod<typeof WS_METHODS.serverRemoveKeybinding>;
    readonly getSettings: RpcUnaryNoArgMethod<typeof WS_METHODS.serverGetSettings>;
    readonly updateSettings: (
      patch: ServerSettingsPatch,
    ) => ReturnType<RpcUnaryMethod<typeof WS_METHODS.serverUpdateSettings>>;
    readonly getClientSettings: RpcUnaryNoArgMethod<typeof WS_METHODS.serverGetClientSettings>;
    readonly updateClientSettings: (
      patch: ClientSettingsPatch,
    ) => ReturnType<RpcUnaryMethod<typeof WS_METHODS.serverUpdateClientSettings>>;
    readonly discoverSourceControl: RpcUnaryNoArgMethod<
      typeof WS_METHODS.serverDiscoverSourceControl
    >;
    readonly getTraceDiagnostics: RpcUnaryNoArgMethod<typeof WS_METHODS.serverGetTraceDiagnostics>;
    readonly getProcessDiagnostics: RpcUnaryNoArgMethod<
      typeof WS_METHODS.serverGetProcessDiagnostics
    >;
    readonly getProcessResourceHistory: RpcUnaryMethod<
      typeof WS_METHODS.serverGetProcessResourceHistory
    >;
    readonly getRuntimeLayerDiagnostics: RpcUnaryMethod<
      typeof WS_METHODS.serverGetRuntimeLayerDiagnostics
    >;
    readonly signalProcess: RpcUnaryMethod<typeof WS_METHODS.serverSignalProcess>;
    readonly subscribeConfig: RpcStreamMethod<typeof WS_METHODS.subscribeServerConfig>;
    readonly subscribeLifecycle: RpcStreamMethod<typeof WS_METHODS.subscribeServerLifecycle>;
    readonly subscribeAuthAccess: RpcStreamMethod<typeof WS_METHODS.subscribeAuthAccess>;
    readonly getUsageStats: RpcUnaryNoArgMethod<typeof WS_METHODS.usageStatsGet>;
    readonly subscribeUsageStats: RpcStreamMethod<typeof WS_METHODS.subscribeUsageStats>;
  };
  readonly orchestration: {
    readonly dispatchCommand: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.dispatchCommand>;
    readonly getArchivedShellSnapshot: RpcUnaryNoArgMethod<
      typeof ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot
    >;
    readonly getDeletedShellSnapshot: RpcUnaryNoArgMethod<
      typeof ORCHESTRATION_WS_METHODS.getDeletedShellSnapshot
    >;
    readonly getThreadTurnActivityPage: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.getThreadTurnActivityPage
    >;
    readonly getThreadActivityDiagnostic: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic
    >;
    readonly getThreadTurnSubagentDetail: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.getThreadTurnSubagentDetail
    >;
    readonly controlTask: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.controlTask>;
    readonly getThreadTurnWorkLogPresence: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.getThreadTurnWorkLogPresence
    >;
    readonly previewThreadGroupDeletion: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.previewThreadGroupDeletion
    >;
    readonly previewThreadDeletion: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.previewThreadDeletion
    >;
    readonly hardDeleteThread: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.hardDeleteThread>;
    readonly astreaDraft: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.astreaDraft>;
    readonly astreaMigration: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.astreaMigration>;
    readonly setFollowUpEditHold: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.setFollowUpEditHold
    >;
    readonly markThreadRead: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.markThreadRead>;
    readonly repairAssistantMessageFromProviderJournal: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.repairAssistantMessageFromProviderJournal
    >;
    readonly repairThreadAssistantMessages: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.repairThreadAssistantMessages
    >;
    readonly subscribeShell: RpcStreamMethod<typeof ORCHESTRATION_WS_METHODS.subscribeShell>;
    readonly subscribeThread: RpcInputStreamMethod<typeof ORCHESTRATION_WS_METHODS.subscribeThread>;
  };
  readonly scheduledFollowups: {
    readonly list: RpcUnaryMethod<typeof WS_METHODS.scheduledFollowupsList>;
    readonly summary: RpcUnaryMethod<typeof WS_METHODS.scheduledFollowupsSummary>;
    readonly save: RpcUnaryMethod<typeof WS_METHODS.scheduledFollowupsSave>;
    readonly setStatus: RpcUnaryMethod<typeof WS_METHODS.scheduledFollowupsSetStatus>;
    readonly runNow: RpcUnaryMethod<typeof WS_METHODS.scheduledFollowupsRunNow>;
    readonly history: RpcUnaryMethod<typeof WS_METHODS.scheduledFollowupsHistory>;
    readonly notification: RpcUnaryMethod<typeof WS_METHODS.scheduledFollowupsNotification>;
  };
  readonly workspace: {
    readonly getState: RpcUnaryNoArgMethod<typeof WS_METHODS.workspaceGetState>;
    readonly updatePreferences: RpcUnaryMethod<typeof WS_METHODS.workspaceUpdatePreferences>;
    readonly setProjectOrder: RpcUnaryMethod<typeof WS_METHODS.workspaceSetProjectOrder>;
    readonly setProjectHidden: RpcUnaryMethod<typeof WS_METHODS.workspaceSetProjectHidden>;
    readonly setProjectGroupingOverride: RpcUnaryMethod<
      typeof WS_METHODS.workspaceSetProjectGroupingOverride
    >;
    readonly toggleModelFavorite: RpcUnaryMethod<typeof WS_METHODS.workspaceToggleModelFavorite>;
    readonly setProviderModelPreferences: RpcUnaryMethod<
      typeof WS_METHODS.workspaceSetProviderModelPreferences
    >;
    readonly setModelPricingOverride: RpcUnaryMethod<
      typeof WS_METHODS.workspaceSetModelPricingOverride
    >;
    readonly dismissErrors: RpcUnaryMethod<typeof WS_METHODS.workspaceDismissErrors>;
    readonly dismissProviderUpdate: RpcUnaryMethod<
      typeof WS_METHODS.workspaceDismissProviderUpdate
    >;
    readonly updateDesk: RpcUnaryMethod<typeof WS_METHODS.workspaceUpdateDesk>;
  };
  readonly presence: {
    readonly report: RpcUnaryMethod<typeof WS_METHODS.clientReportPresence>;
  };
  readonly notifications: {
    readonly subscribe: RpcStreamMethod<typeof WS_METHODS.subscribeNotifications>;
  };
}

export function createWsRpcClient(transport: WsTransport): WsRpcClient {
  return {
    dispose: () => transport.dispose(),
    reconnect: async () => {
      transport.resetReconnectBackoff();
      await transport.reconnect();
    },
    isHeartbeatFresh: () => transport.isHeartbeatFresh(),
    subscribeConnectionOpened: (listener) => transport.subscribeConnectionOpened(listener),
    projects: {
      writeFile: (input) =>
        transport.request((client) => client[WS_METHODS.projectsWriteFile](input)),
    },
    filesystem: {
      browse: (input) => transport.request((client) => client[WS_METHODS.filesystemBrowse](input)),
    },
    sourceControl: {
      lookupRepository: (input) =>
        transport.request((client) => client[WS_METHODS.sourceControlLookupRepository](input)),
      cloneRepository: (input) =>
        transport.request((client) => client[WS_METHODS.sourceControlCloneRepository](input)),
    },
    shell: {
      openInEditor: (input) =>
        transport.request((client) => client[WS_METHODS.shellOpenInEditor](input)),
      openTerminal: (input) =>
        transport.request((client) => client[WS_METHODS.shellOpenTerminal](input)),
    },
    dictation: {
      getStatus: () =>
        transport.request((client) =>
          client[WS_METHODS.dictationGetStatus]({}).pipe(Effect.withTracerEnabled(false)),
        ),
      setApiKey: (input) =>
        transport.request((client) =>
          client[WS_METHODS.dictationSetApiKey](input).pipe(Effect.withTracerEnabled(false)),
        ),
      clearApiKey: () =>
        transport.request((client) =>
          client[WS_METHODS.dictationClearApiKey]({}).pipe(Effect.withTracerEnabled(false)),
        ),
      createClientSecret: (input = {}) =>
        transport.request((client) =>
          client[WS_METHODS.dictationCreateClientSecret](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      rewriteText: (input) =>
        transport.request((client) =>
          // Original transcript content crosses this separately consented RPC.
          // Never attach a text-bearing request to ordinary client traces.
          client[WS_METHODS.dictationRewriteText](input).pipe(Effect.withTracerEnabled(false)),
        ),
    },
    server: {
      usageReset: (input) =>
        transport.request((client) => client[WS_METHODS.serverUsageReset](input)),
      respondToInteraction: (input) =>
        transport.request((client) => client[WS_METHODS.providerRespondToInteraction](input)),
      resolveInteractionUrl: (input) =>
        transport.request((client) => client[WS_METHODS.providerResolveInteractionUrl](input)),
      getConfig: () => transport.request((client) => client[WS_METHODS.serverGetConfig]({})),
      getMcpStatus: () => transport.request((client) => client[WS_METHODS.serverGetMcpStatus]({})),
      subscribeComputerUse: (input, listener, options) =>
        transport.subscribe(
          (client) => client[WS_METHODS.serverSubscribeComputerUse](input),
          listener,
          { ...options, tag: WS_METHODS.serverSubscribeComputerUse },
        ),
      clearComputerUse: (input) =>
        transport.request((client) => client[WS_METHODS.serverClearComputerUse](input)),
      listGlobalMcp: (input = {}) =>
        transport.request((client) => client[WS_METHODS.globalMcpList](input)),
      saveGlobalMcp: (input) =>
        transport.request((client) => client[WS_METHODS.globalMcpSave](input)),
      deleteGlobalMcp: (input) =>
        transport.request((client) => client[WS_METHODS.globalMcpDelete](input)),
      setGlobalMcpEnabled: (input) =>
        transport.request((client) => client[WS_METHODS.globalMcpSetEnabled](input)),
      testGlobalMcp: (input) =>
        transport.request((client) => client[WS_METHODS.globalMcpTest](input)),
      probeGlobalMcp: (input) =>
        transport.request((client) => client[WS_METHODS.globalMcpProbe](input)),
      startGlobalMcpOAuth: (input) =>
        transport.request((client) => client[WS_METHODS.globalMcpStartOAuth](input)),
      completeGlobalMcpOAuth: (input) =>
        transport.request((client) => client[WS_METHODS.globalMcpCompleteOAuth](input)),
      disconnectGlobalMcpOAuth: (input) =>
        transport.request((client) => client[WS_METHODS.globalMcpDisconnectOAuth](input)),
      refreshProviders: (input) =>
        transport.request((client) => client[WS_METHODS.serverRefreshProviders](input ?? {})),
      listProviderSkills: (input) =>
        transport.request((client) => client[WS_METHODS.serverListProviderSkills](input)),
      subscribeProviderCommands: (input, listener, options) =>
        transport.subscribe(
          (client) => client[WS_METHODS.serverSubscribeProviderCommands](input),
          listener,
          { ...options, tag: WS_METHODS.serverSubscribeProviderCommands },
        ),
      subscribeProviderSecurity: (input, listener, options) =>
        transport.subscribe(
          (client) => client[WS_METHODS.serverSubscribeProviderSecurity](input),
          listener,
          { ...options, tag: WS_METHODS.serverSubscribeProviderSecurity },
        ),
      manageProviderMcp: (input) =>
        transport.request((client) => client[WS_METHODS.serverManageProviderMcp](input)),
      refreshProviderSecurity: (input) =>
        transport.request((client) => client[WS_METHODS.serverRefreshProviderSecurity](input)),
      subscribeProviderQuota: (input, listener, options) =>
        transport.subscribe(
          (client) => client[WS_METHODS.serverSubscribeProviderQuota](input),
          listener,
          { ...options, tag: WS_METHODS.serverSubscribeProviderQuota },
        ),
      subscribeGeminiQuotaRefresh: (input, listener, options) =>
        transport.subscribe(
          (client) => client[WS_METHODS.serverSubscribeGeminiQuotaRefresh](input),
          listener,
          { ...options, tag: WS_METHODS.serverSubscribeGeminiQuotaRefresh },
        ),
      loginProvider: (input) =>
        transport.request((client) => client[WS_METHODS.serverLoginProvider](input)),
      subscribeProviderDeviceLogin: (input, listener, onError) => {
        let settled = false;
        return transport.subscribeOnce(
          (client) =>
            client[WS_METHODS.serverLoginProviderDeviceCode](input).pipe(
              Stream.provideService(References.TracerEnabled, false),
            ),
          (event) => {
            settled ||=
              event.type === "authenticated" ||
              event.type === "signed-out" ||
              event.type === "verification-required";
            listener(event);
          },
          onError,
          () => {
            if (!settled) onError(new Error("Provider sign-in did not complete."));
          },
        );
      },
      submitProviderLoginCode: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverSubmitProviderLoginCode](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      installProvider: (input) =>
        transport.request((client) => client[WS_METHODS.serverInstallProvider](input)),
      updateProvider: (input) =>
        transport.request((client) => client[WS_METHODS.serverUpdateProvider](input)),
      restartProviderRuntime: (input) =>
        transport.request((client) => client[WS_METHODS.serverRestartProviderRuntime](input)),
      openSystemPromptFile: () =>
        transport.request((client) => client[WS_METHODS.serverOpenSystemPromptFile]({})),
      getSystemPrompt: () =>
        transport.request((client) => client[WS_METHODS.serverGetSystemPrompt]({})),
      setSystemPrompt: (input) =>
        transport.request((client) => client[WS_METHODS.serverSetSystemPrompt](input)),
      upsertKeybinding: (input) =>
        transport.request((client) => client[WS_METHODS.serverUpsertKeybinding](input)),
      removeKeybinding: (input) =>
        transport.request((client) => client[WS_METHODS.serverRemoveKeybinding](input)),
      getSettings: () => transport.request((client) => client[WS_METHODS.serverGetSettings]({})),
      updateSettings: (patch) =>
        transport.request((client) => client[WS_METHODS.serverUpdateSettings]({ patch })),
      getClientSettings: () =>
        transport.request((client) => client[WS_METHODS.serverGetClientSettings]({})),
      updateClientSettings: (patch) =>
        transport.request((client) => client[WS_METHODS.serverUpdateClientSettings]({ patch })),
      discoverSourceControl: () =>
        transport.request((client) => client[WS_METHODS.serverDiscoverSourceControl]({})),
      getTraceDiagnostics: () =>
        transport.request((client) =>
          client[WS_METHODS.serverGetTraceDiagnostics]({}).pipe(Effect.withTracerEnabled(false)),
        ),
      getProcessDiagnostics: () =>
        transport.request((client) =>
          client[WS_METHODS.serverGetProcessDiagnostics]({}).pipe(Effect.withTracerEnabled(false)),
        ),
      getProcessResourceHistory: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverGetProcessResourceHistory](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      getRuntimeLayerDiagnostics: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverGetRuntimeLayerDiagnostics](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      signalProcess: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverSignalProcess](input).pipe(Effect.withTracerEnabled(false)),
        ),
      // The click owns exactly one stream. Reconnecting must never spawn
      // another shell or replay the user's input on a replacement socket.
      openBehaviorTerminal: (input, onEvent, onDisconnect) =>
        transport.subscribeOnce(
          (client) =>
            client[WS_METHODS.serverOpenBehaviorTerminal](input).pipe(
              Stream.provideService(References.TracerEnabled, false),
            ),
          onEvent,
          onDisconnect,
          onDisconnect,
        ),
      controlBehaviorTerminal: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverControlBehaviorTerminal](input).pipe(
            Effect.withTracerEnabled(false),
            Effect.timeout("5 seconds"),
          ),
        ),
      manageBehaviorPlugins: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverManageBehaviorPlugins](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      readBehaviorView: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverReadBehaviorView](input).pipe(Effect.withTracerEnabled(false)),
        ),
      invokeBehavior: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverInvokeBehavior](input).pipe(Effect.withTracerEnabled(false)),
        ),
      subscribeBehaviorView: (input, listener, options) =>
        transport.subscribe(
          (client) =>
            client[WS_METHODS.serverSubscribeBehaviorView](input).pipe(
              Stream.provideService(References.TracerEnabled, false),
            ),
          listener,
          { ...options, tag: WS_METHODS.serverSubscribeBehaviorView },
        ),
      subscribeBehaviorPlugins: (listener, options) =>
        transport.subscribe(
          (client) => client[WS_METHODS.serverSubscribeBehaviorPlugins]({ runtime: 1 }),
          listener,
          {
            ...options,
            tag: WS_METHODS.serverSubscribeBehaviorPlugins,
          },
        ),
      subscribeConfig: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeServerConfig]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeServerConfig,
        }),
      subscribeLifecycle: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeServerLifecycle]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeServerLifecycle,
        }),
      subscribeAuthAccess: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeAuthAccess]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeAuthAccess,
        }),
      getUsageStats: () => transport.request((client) => client[WS_METHODS.usageStatsGet]({})),
      subscribeUsageStats: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeUsageStats]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeUsageStats,
        }),
    },
    threadSecrets: {
      capabilities: (input) =>
        transport.request((client) =>
          client[WS_METHODS.threadSecretsCapabilities](input).pipe(Effect.withTracerEnabled(false)),
        ),
      prepare: (input) =>
        transport.request((client) =>
          client[WS_METHODS.threadSecretsPrepare](input).pipe(Effect.withTracerEnabled(false)),
        ),
      list: (input) =>
        transport.request((client) =>
          client[WS_METHODS.threadSecretsList](input).pipe(Effect.withTracerEnabled(false)),
        ),
      set: (input) =>
        transport.request((client) =>
          client[WS_METHODS.threadSecretsSet](input).pipe(Effect.withTracerEnabled(false)),
        ),
      reveal: (input) =>
        transport.request((client) =>
          client[WS_METHODS.threadSecretsReveal](input).pipe(Effect.withTracerEnabled(false)),
        ),
      remove: (input) =>
        transport.request((client) =>
          client[WS_METHODS.threadSecretsRemove](input).pipe(Effect.withTracerEnabled(false)),
        ),
      clear: (input) =>
        transport.request((client) =>
          client[WS_METHODS.threadSecretsClear](input).pipe(Effect.withTracerEnabled(false)),
        ),
    },
    visualizations: {
      list: (input) => transport.request((client) => client[WS_METHODS.visualizationsList](input)),
      details: (input) =>
        transport.request((client) => client[WS_METHODS.visualizationsDetails](input)),
      inline: (input) =>
        transport.request((client) => client[WS_METHODS.visualizationsInline](input)),
      touchInlineFrame: (input) =>
        transport.request((client) => client[WS_METHODS.visualizationsTouchInlineFrame](input)),
      retireInlineFrame: (input) =>
        transport.request((client) => client[WS_METHODS.visualizationsRetireInlineFrame](input)),
      viewerTicket: (input) =>
        transport.request((client) => client[WS_METHODS.visualizationsViewerTicket](input)),
      discardViewerTicket: (input) =>
        transport.request((client) => client[WS_METHODS.visualizationsDiscardViewerTicket](input)),
      exportHtml: (input) =>
        transport.request((client) => client[WS_METHODS.visualizationsExportHtml](input)),
    },
    mcpApps: {
      prepare: (input) => transport.request((client) => client[WS_METHODS.mcpAppsPrepare](input)),
      resolve: (input) => transport.request((client) => client[WS_METHODS.mcpAppsResolve](input)),
      details: (input) => transport.request((client) => client[WS_METHODS.mcpAppsDetails](input)),
    },
    scheduledFollowups: {
      list: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledFollowupsList](input)),
      summary: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledFollowupsSummary](input)),
      save: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledFollowupsSave](input)),
      setStatus: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledFollowupsSetStatus](input)),
      runNow: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledFollowupsRunNow](input)),
      history: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledFollowupsHistory](input)),
      notification: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledFollowupsNotification](input)),
    },
    workspace: {
      getState: () => transport.request((client) => client[WS_METHODS.workspaceGetState]({})),
      updatePreferences: (input) =>
        transport.request((client) => client[WS_METHODS.workspaceUpdatePreferences](input)),
      setProjectOrder: (input) =>
        transport.request((client) => client[WS_METHODS.workspaceSetProjectOrder](input)),
      setProjectHidden: (input) =>
        transport.request((client) => client[WS_METHODS.workspaceSetProjectHidden](input)),
      setProjectGroupingOverride: (input) =>
        transport.request((client) =>
          client[WS_METHODS.workspaceSetProjectGroupingOverride](input),
        ),
      toggleModelFavorite: (input) =>
        transport.request((client) => client[WS_METHODS.workspaceToggleModelFavorite](input)),
      setProviderModelPreferences: (input) =>
        transport.request((client) =>
          client[WS_METHODS.workspaceSetProviderModelPreferences](input),
        ),
      setModelPricingOverride: (input) =>
        transport.request((client) => client[WS_METHODS.workspaceSetModelPricingOverride](input)),
      dismissErrors: (input) =>
        transport.request((client) => client[WS_METHODS.workspaceDismissErrors](input)),
      dismissProviderUpdate: (input) =>
        transport.request((client) => client[WS_METHODS.workspaceDismissProviderUpdate](input)),
      updateDesk: (input) =>
        transport.request((client) => client[WS_METHODS.workspaceUpdateDesk](input)),
    },
    presence: {
      report: (input) =>
        transport.request((client) => client[WS_METHODS.clientReportPresence](input)),
    },
    notifications: {
      subscribe: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeNotifications]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeNotifications,
        }),
    },
    orchestration: {
      dispatchCommand: (input) => {
        // Never queue a reviewed deletion or Undo for a later connection. A lost
        // ACK leaves the outcome uncertain and the user must inspect Trash.
        // Separate guarded RPCs also make an older backend refuse the operation
        // instead of silently stripping the membership or deletion precondition.
        if (input.type === "thread.group.delete" && input.expectedMembership !== undefined) {
          const reviewed = { ...input, expectedMembership: input.expectedMembership };
          return transport.request((client) =>
            client[ORCHESTRATION_WS_METHODS.dispatchReviewedThreadGroupCommand](reviewed),
          );
        }
        if (input.type === "thread.group.restore" && input.expectedDeletionId !== undefined) {
          const reviewed = { ...input, expectedDeletionId: input.expectedDeletionId };
          return transport.request((client) =>
            client[ORCHESTRATION_WS_METHODS.dispatchReviewedThreadGroupCommand](reviewed),
          );
        }
        const dispatch = () =>
          transport.request((client) => client[ORCHESTRATION_WS_METHODS.dispatchCommand](input));
        if (input.type === "thread.group.purge") return dispatch();
        // Ordinary commands keep the durable command ID through reconnect.
        return dispatchIdempotentCommandWithTransportRetry(dispatch);
      },
      getArchivedShellSnapshot: () =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot]({
            includeStandaloneChats: true,
          }),
        ),
      getDeletedShellSnapshot: () =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.getDeletedShellSnapshot]({
            includeStandaloneChats: true,
          }),
        ),
      getThreadTurnActivityPage: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.getThreadTurnActivityPage](input),
        ),
      getThreadActivityDiagnostic: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic](input),
        ),
      getThreadTurnSubagentDetail: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.getThreadTurnSubagentDetail](input),
        ),
      controlTask: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.controlTask](input)),
      getThreadTurnWorkLogPresence: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.getThreadTurnWorkLogPresence](input),
        ),
      previewThreadGroupDeletion: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.previewThreadGroupDeletion](input),
        ),
      previewThreadDeletion: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.previewThreadDeletion](input),
        ),
      // Never fall back to a purge RPC on a host that predates workspace
      // retention. Even local-only deletion on such hosts can erase files.
      hardDeleteThread: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.hardDeleteThreadKeepingWorkspace]({
            ...input,
            expectedDeletionId: input.expectedDeletionId ?? null,
          }),
        ),
      astreaDraft: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.astreaDraft](input)),
      astreaMigration: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.astreaMigration](input)),
      setFollowUpEditHold: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.setFollowUpEditHold](input)),
      markThreadRead: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.markThreadRead](input)),
      repairAssistantMessageFromProviderJournal: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.repairAssistantMessageFromProviderJournal](input),
        ),
      repairThreadAssistantMessages: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.repairThreadAssistantMessages](input),
        ),
      subscribeShell: (listener, options) =>
        transport.subscribe(
          // Null associations are a wire capability, not a fake project. This
          // opt-in leaves old clients on the server's project-only view.
          (client) =>
            client[ORCHESTRATION_WS_METHODS.subscribeShell]({ includeStandaloneChats: true }),
          listener,
          { ...options, tag: ORCHESTRATION_WS_METHODS.subscribeShell },
        ),
      subscribeThread: (input, listener, options) =>
        transport.subscribe(
          (client) =>
            client[ORCHESTRATION_WS_METHODS.subscribeThread]({
              ...input,
              includeStandaloneChats: true,
            }),
          listener,
          { ...options, tag: ORCHESTRATION_WS_METHODS.subscribeThread },
        ),
    },
  };
}
