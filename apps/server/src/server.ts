import { httpSecurityLayer } from "./httpSecurity.ts";
import { ManagementSessionRuntimeLive } from "./mcp/sessionRuntime.ts";
import { GlobalMcpProxyRuntimeLive } from "./mcp/remoteMcpProxy.ts";
import { GlobalMcpServiceLive } from "./mcp/GlobalMcpService.ts";
import { globalMcpOAuthCallbackRouteLayer } from "./mcp/globalMcpOAuthHttp.ts";
import { SchedulingSessionRuntimeLive } from "./scheduledFollowups/sessionRuntime.ts";
import { VisualizationSessionRuntimeLive } from "./visualizations/sessionRuntime.ts";
import { VisualizationArtifactsLive } from "./visualizations/service.ts";
import {
  visualizationMcpRouteLayer,
  visualizationPosterRouteLayer,
} from "./visualizations/http.ts";
import { schedulingMcpRouteLayer } from "./scheduledFollowups/http.ts";
import { startSchedulingLoopbackServer } from "./scheduledFollowups/loopbackServer.ts";
// The HTTP/WebSocket owner shares this exact native server and its close event;
// replacing the constructor would alter upgrade and runtime teardown ownership.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient, HttpRouter, HttpServer, HttpServerResponse } from "effect/unstable/http";
import { RelayRuntime, RelayRuntimeLive } from "./relay/runtime.ts";
import { relayRoutesLayer } from "./relay/http.ts";
// The public HttpRouter API deliberately erases registered route errors to
// unknown. This one adapter discards them into a fixed response before the
// relay obtains an infallible handler; no opaque cause is logged or exposed.
// @effect-diagnostics-next-line anyUnknownInErrorContext:off
const relayHandler = (router: HttpRouter.HttpRouter) =>
  router
    .asHttpEffect()
    .pipe(Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 500 }))));
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "./config.ts";
import { startDesktopPowerState } from "./desktopPowerState.ts";
import { DesktopPluginsLive } from "./desktopPlugins.ts";
import { DesktopRestartLive } from "./desktopRestart.ts";
import { fileAttachmentRouteLayer } from "./fileAttachmentHttp.ts";
import { ChatImagesLive } from "./chatImages/service.ts";
import { ChatImagePublicationLive } from "./chatImages/reactor.ts";
import { chatImageRouteLayer } from "./chatImages/http.ts";
import {
  attachmentsRouteLayer,
  brandingSidebarImageServeRouteLayer,
  brandingAppIconRouteLayer,
  brandingSidebarImageUploadRouteLayer,
  clientDebugLogRouteLayer,
  httpsCertificateRouteLayer,
  otlpTracesProxyRouteLayer,
  webPushPublicKeyRouteLayer,
  webPushSubscribeRouteLayer,
  webPushLocaleRouteLayer,
  webPushUnsubscribeRouteLayer,
  nativePushStatusRouteLayer,
  nativePushRegisterRouteLayer,
  nativePushUnregisterRouteLayer,
  projectFaviconRouteLayer,
  serverEnvironmentRouteLayer,
  staticAndDevRouteLayer,
  browserApiCorsLayer,
} from "./http.ts";
import { fixPath } from "./os-jank.ts";
import { websocketRpcRouteLayer } from "./ws.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import { layerConfig as SqlitePersistenceLayerLive } from "./persistence/Layers/Sqlite.ts";
import { ServerLifecycleEventsLive } from "./serverLifecycleEvents.ts";
import { ProviderSessionDirectoryLive } from "./provider/Layers/ProviderSessionDirectory.ts";
import { ProviderSessionRuntimeRepositoryLive } from "./persistence/Layers/ProviderSessionRuntime.ts";
import { ProviderAdapterRegistryLive } from "./provider/Layers/ProviderAdapterRegistry.ts";
import {
  ProviderEventLoggersLive,
  type ProviderEventLoggers,
} from "./provider/Layers/ProviderEventLoggers.ts";
import { ProviderAccountRateLimitsReactorLive } from "./provider/Layers/ProviderAccountRateLimitsReactor.ts";
import { ProviderServiceLive } from "./provider/Layers/ProviderService.ts";
import { ProviderSessionReaperLive } from "./provider/Layers/ProviderSessionReaper.ts";
import { OpenCodeRuntimeLive } from "./provider/opencodeRuntime.ts";
import { CheckpointStoreLive } from "./checkpointing/Layers/CheckpointStore.ts";
import * as AzureDevOpsCli from "./sourceControl/AzureDevOpsCli.ts";
import * as BitbucketApi from "./sourceControl/BitbucketApi.ts";
import * as GitHubCli from "./sourceControl/GitHubCli.ts";
import * as GitLabCli from "./sourceControl/GitLabCli.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";
import { ProviderInstanceRegistryHydrationLive } from "./provider/Layers/ProviderInstanceRegistryHydration.ts";
import type { ProviderValidationError } from "./provider/Errors.ts";
import type { ProviderInstanceRegistry } from "./provider/Services/ProviderInstanceRegistry.ts";
import type { ProviderService } from "./provider/Services/ProviderService.ts";
import * as GitManager from "./git/GitManager.ts";
import { KeybindingsLive } from "./keybindings.ts";
import { ServerRuntimeStartup, ServerRuntimeStartupLive } from "./serverRuntimeStartup.ts";
import { OrchestrationReactorLive } from "./orchestration/Layers/OrchestrationReactor.ts";
import { ThreadDetailSubscriptionRegistryLive } from "./orchestration/Layers/ThreadDetailSubscriptionRegistry.ts";
import { RuntimeReceiptBusLive } from "./orchestration/Layers/RuntimeReceiptBus.ts";
import { ProviderRuntimeIngestionLive } from "./orchestration/Layers/ProviderRuntimeIngestion.ts";
import { ProviderCommandReactorLive } from "./orchestration/Layers/ProviderCommandReactor.ts";
import { CheckpointReactorLive } from "./orchestration/Layers/CheckpointReactor.ts";
import { WebPushNotificationsLive } from "./notifications/WebPushNotifications.ts";
import { ThreadReadStateLive } from "./notifications/ThreadReadState.ts";
import { ClientPresenceRegistryLive } from "./notifications/ClientPresenceRegistry.ts";
import { FcmPushTransportLive } from "./notifications/FcmPushTransport.ts";
import { NativePushRegistryLive } from "./notifications/NativePushRegistry.ts";
import { NotificationCoordinatorLive } from "./notifications/NotificationCoordinator.ts";
import { ThreadDeletionReactorLive } from "./orchestration/Layers/ThreadDeletionReactor.ts";
import { FollowUpQueueReactorLive } from "./orchestration/Layers/FollowUpQueueReactor.ts";
import { UsageStatsRepositoryLive } from "./persistence/Layers/UsageStats.ts";
import { UsageStatsServiceLive } from "./usageStats/Layers/UsageStatsService.ts";
import { AuxiliaryUsageLive } from "./usageStats/Services/AuxiliaryUsage.ts";
import { ProviderRegistryLive } from "./provider/Layers/ProviderRegistry.ts";
import { ServerSettingsLive } from "./serverSettings.ts";
import { ServerClientSettingsLive } from "./serverClientSettings.ts";
import { WorkspaceStateLive } from "./workspaceState.ts";
import { BrandingImageStoreLive } from "./branding/BrandingImageStore.ts";
import { ProjectFaviconResolverLive } from "./project/Layers/ProjectFaviconResolver.ts";
import { RepositoryIdentityResolverLive } from "./project/Layers/RepositoryIdentityResolver.ts";
import { WorkspaceEntriesLive } from "./workspace/Layers/WorkspaceEntries.ts";
import { WorkspaceFileSystemLive } from "./workspace/Layers/WorkspaceFileSystem.ts";
import { WorkspacePathsLive } from "./workspace/Layers/WorkspacePaths.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import { ProjectSetupScriptRunnerLive } from "./project/Layers/ProjectSetupScriptRunner.ts";
import { ObservabilityLive } from "./observability/Layers/Observability.ts";
import { ServerEnvironmentLive } from "./environment/Layers/ServerEnvironment.ts";
import { authTwoFactorRouteLayer } from "./auth/twoFactorHttp.ts";
import {
  authAdminPasswordClearRouteLayer,
  authAdminPasswordSetRouteLayer,
  authAdminPasswordStatusRouteLayer,
  authBearerBootstrapRouteLayer,
  authBootstrapRouteLayer,
  authPasswordBearerBootstrapRouteLayer,
  authPasswordBootstrapRouteLayer,
  authClientsRevokeOthersRouteLayer,
  authClientsRevokeRouteLayer,
  authClientsRoleRouteLayer,
  authClientsRouteLayer,
  authPairingLinksRevokeRouteLayer,
  authPairingLinksRouteLayer,
  authPairingCredentialRouteLayer,
  authRenewSavedSessionRouteLayer,
  authSessionRouteLayer,
  authWebSocketTokenRouteLayer,
} from "./auth/http.ts";
import { ServerSecretStoreLive } from "./auth/Layers/ServerSecretStore.ts";
import { OpenAiRealtimeDictationLive } from "./dictation/Layers/OpenAiRealtimeDictation.ts";
import { ServerAuthLive } from "./auth/Layers/ServerAuth.ts";
import * as NativeProcessMonitor from "./diagnostics/NativeProcessMonitor.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as RuntimeLayerDiagnostics from "./diagnostics/RuntimeLayerDiagnostics.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import { OrchestrationLayerLive } from "./orchestration/runtimeLayer.ts";
import { RemoteProviderServiceLive } from "./providerDaemon/RemoteProviderService.ts";
import {
  clearPersistedServerRuntimeState,
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "./serverRuntimeState.ts";
import { startHttpsSiblingServer } from "./httpsSiblingServer.ts";
import {
  orchestrationDispatchRouteLayer,
  orchestrationSnapshotRouteLayer,
} from "./orchestration/http.ts";
import * as NetService from "@cafecode/shared/Net";
import * as NodeHttpServerCompression from "./nodeHttpServerCompression.ts";
import { cafeMcpRouteLayer } from "./mcp/http.ts";
import { ScheduledFollowupsLive } from "./scheduledFollowups/service.ts";

const HttpServerLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return NodeHttpServerCompression.layer(NodeHttp.createServer, {
      host: config.host,
      port: config.port,
    });
  }),
);

const PlatformServicesLive = NodeServices.layer;

const ReactorLayerLive = Layer.empty.pipe(
  Layer.provideMerge(ChatImagePublicationLive),
  Layer.provideMerge(OrchestrationReactorLive),
  Layer.provideMerge(CheckpointReactorLive),
  Layer.provideMerge(ProviderRuntimeIngestionLive),
  Layer.provideMerge(ProviderCommandReactorLive),
  Layer.provideMerge(ThreadDeletionReactorLive),
  Layer.provideMerge(NotificationCoordinatorLive),
  Layer.provideMerge(NativePushRegistryLive),
  Layer.provideMerge(FcmPushTransportLive),
  Layer.provideMerge(ClientPresenceRegistryLive),
  Layer.provideMerge(ThreadReadStateLive),
  Layer.provideMerge(WebPushNotificationsLive),
  Layer.provideMerge(ScheduledFollowupsLive),
  // The scheduler and orchestration share the same queue worker and holds.
  Layer.provideMerge(FollowUpQueueReactorLive),
  Layer.provideMerge(RuntimeReceiptBusLive),
  // Self-starting daemon: forks a consumer of ProviderService.streamEvents that merges
  // Claude's `rate_limit_event`-sourced usage windows into the provider snapshot.
  // ProviderService + ProviderRegistry are supplied by RuntimeCoreDependenciesLive.
  Layer.provideMerge(ProviderAccountRateLimitsReactorLive),
  // Self-starting daemon: accumulates lifetime usage counters (tokens, chats,
  // generating time) from the domain and provider event streams, flushing
  // per-day deltas to SQLite every few seconds. Exposed to the ws layer for
  // the settings Usage page.
  Layer.provideMerge(UsageStatsServiceLive.pipe(Layer.provide(UsageStatsRepositoryLive))),
);

const ProviderSessionDirectoryLayerLive = ProviderSessionDirectoryLive.pipe(
  Layer.provide(ProviderSessionRuntimeRepositoryLive),
);

// `ProviderAdapterRegistryLive` is now a facade that resolves kind → adapter
// by looking up the default `ProviderInstance` per driver in the instance
// registry. Adapter construction itself moved inside each driver's
// `create()`; `ProviderEventLoggersLive` owns the shared native/canonical
// NDJSON writers and is provided at the outer runtime layer so both
// `ProviderService` and the per-instance drivers read the same logger pair.
const InProcessProviderLayerLive = ProviderServiceLive.pipe(
  Layer.provide(ProviderAdapterRegistryLive),
  Layer.provide(ProviderSessionDirectoryLayerLive),
);

type ProviderLayerRequirements =
  | ServerConfig
  | ProviderEventLoggers
  | ProviderInstanceRegistry
  | SqlClient.SqlClient;

type ProviderLayer = Layer.Layer<
  ProviderService,
  ProviderValidationError,
  ProviderLayerRequirements
>;

const ProviderLayerLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return (
      config.providerDaemon === undefined ? InProcessProviderLayerLive : RemoteProviderServiceLive
    ) as ProviderLayer;
  }),
);

const PersistenceLayerLive = Layer.empty.pipe(Layer.provideMerge(SqlitePersistenceLayerLive));

const VcsDriverRegistryLayerLive = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProjectConfig.layer),
);

const SourceControlProviderRegistryLayerLive = SourceControlProviderRegistry.layer.pipe(
  Layer.provide(
    Layer.mergeAll(AzureDevOpsCli.layer, BitbucketApi.layer, GitHubCli.layer, GitLabCli.layer),
  ),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsDriverRegistryLayerLive),
);

const GitManagerLayerLive = GitManager.layer.pipe(
  Layer.provideMerge(ProjectSetupScriptRunnerLive),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(SourceControlProviderRegistryLayerLive),
  Layer.provideMerge(TextGeneration.layer),
);

const GitLayerLive = Layer.empty.pipe(
  Layer.provideMerge(GitManagerLayerLive),
  Layer.provideMerge(GitVcsDriver.layer),
);

const GitWorkflowLayerLive = GitWorkflowService.layer.pipe(
  Layer.provideMerge(VcsDriverRegistryLayerLive),
  Layer.provideMerge(GitLayerLive),
);

const SourceControlRepositoryServiceLayerLive = SourceControlRepositoryService.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(SourceControlProviderRegistryLayerLive),
);

const VcsLayerLive = Layer.empty.pipe(
  Layer.provideMerge(VcsProjectConfig.layer),
  Layer.provideMerge(VcsDriverRegistryLayerLive),
  Layer.provideMerge(VcsProvisioningService.layer.pipe(Layer.provide(VcsDriverRegistryLayerLive))),
  Layer.provideMerge(GitWorkflowLayerLive),
  Layer.provideMerge(SourceControlRepositoryServiceLayerLive),
  Layer.provideMerge(VcsStatusBroadcaster.layer.pipe(Layer.provide(GitWorkflowLayerLive))),
);

const CheckpointingLayerLive = Layer.empty.pipe(
  Layer.provideMerge(CheckpointStoreLive.pipe(Layer.provide(VcsDriverRegistryLayerLive))),
);

const WorkspaceEntriesLayerLive = WorkspaceEntriesLive.pipe(
  Layer.provide(WorkspacePathsLive),
  Layer.provideMerge(VcsDriverRegistryLayerLive),
);

const WorkspaceFileSystemLayerLive = WorkspaceFileSystemLive.pipe(
  Layer.provide(WorkspacePathsLive),
  Layer.provide(WorkspaceEntriesLayerLive),
);

const WorkspaceLayerLive = Layer.mergeAll(
  WorkspacePathsLive,
  WorkspaceEntriesLayerLive,
  WorkspaceFileSystemLayerLive,
);

const AuthLayerLive = ServerAuthLive.pipe(
  Layer.provideMerge(PersistenceLayerLive),
  Layer.provide(ServerSecretStoreLive),
);

const DictationLayerLive = OpenAiRealtimeDictationLive.pipe(Layer.provide(ServerSecretStoreLive));

const ProviderRuntimeLayerLive = ProviderSessionReaperLive.pipe(
  Layer.provideMerge(ProviderLayerLive),
  Layer.provideMerge(ProviderSessionDirectoryLayerLive),
  Layer.provideMerge(OrchestrationLayerLive),
);

const ServerClientSettingsLayerLive = ServerClientSettingsLive.pipe(
  Layer.provide(BrandingImageStoreLive),
);

const RuntimeCoreDependenciesLive = ReactorLayerLive.pipe(
  // Core Services
  Layer.provideMerge(Layer.mergeAll(ChatImagesLive, ThreadDetailSubscriptionRegistryLive)),
  Layer.provideMerge(CheckpointingLayerLive),
  Layer.provideMerge(SourceControlProviderRegistryLayerLive),
  Layer.provideMerge(GitLayerLive),
  Layer.provideMerge(VcsLayerLive),
  Layer.provideMerge(ProviderRuntimeLayerLive),
  Layer.provideMerge(
    Layer.mergeAll(
      ManagementSessionRuntimeLive,
      GlobalMcpProxyRuntimeLive,
      SchedulingSessionRuntimeLive,
      VisualizationSessionRuntimeLive,
    ),
  ),
  Layer.provideMerge(PersistenceLayerLive),
  Layer.provideMerge(KeybindingsLive),
  Layer.provideMerge(ProviderRegistryLive),
  // The instance registry is the new routing keystone — text generation,
  // adapter lookup, and runtime ingestion all resolve `ProviderInstanceId`
  // through this layer. Built-in drivers come from `BUILT_IN_DRIVERS`;
  // `providerInstances` hydration merges `settings.providers.<kind>`
  // with explicit `providerInstances` entries on boot.
  Layer.provideMerge(ProviderInstanceRegistryHydrationLive),
  // Shared native/canonical NDJSON writers used by both the per-instance
  // drivers (native stream, written from inside each `<X>Adapter`) and
  // `ProviderService` (canonical stream, written after event normalization).
  // Provided once at the runtime level so every consumer sees the same
  // logger instances.
  Layer.provideMerge(ProviderEventLoggersLive),
  // OpenCode drivers share one runtime service for CLI process ownership and
  // authenticated SDK client construction across registry and adapter layers.
  Layer.provideMerge(OpenCodeRuntimeLive),
  Layer.provideMerge(ServerSettingsLive),
  Layer.provideMerge(BrandingImageStoreLive),
  Layer.provideMerge(ServerClientSettingsLayerLive),
).pipe(
  Layer.provideMerge(WorkspaceStateLive),
  Layer.provideMerge(WorkspaceLayerLive),
  Layer.provideMerge(ProjectFaviconResolverLive),
  Layer.provideMerge(RepositoryIdentityResolverLive),
  Layer.provideMerge(VisualizationArtifactsLive.pipe(Layer.provideMerge(ServerEnvironmentLive))),
  Layer.provideMerge(AuthLayerLive),
  // One scoped bridge is visible both while provider factories are built and
  // when the usage accumulator later installs its hydrated ledger callback.
  Layer.provideMerge(AuxiliaryUsageLive),
);

const RuntimeCoreWithDiagnosticsLive = RuntimeLayerDiagnostics.layer.pipe(
  Layer.provideMerge(RuntimeCoreDependenciesLive),
);

const ProcessDiagnosticsStackLive = Layer.mergeAll(
  ProcessDiagnostics.layer,
  ProcessResourceMonitor.layer,
).pipe(Layer.provide(NativeProcessMonitor.layer));

const RuntimeDependenciesLive = RuntimeCoreWithDiagnosticsLive.pipe(
  // Misc.
  Layer.provideMerge(ProcessDiagnosticsStackLive),
  Layer.provideMerge(TraceDiagnostics.layer),
  Layer.provideMerge(ExternalLauncher.layer),
  Layer.provideMerge(ServerLifecycleEventsLive),
  Layer.provide(NetService.layer),
);

const RuntimeServicesLive = ServerRuntimeStartupLive.pipe(
  Layer.provideMerge(RuntimeDependenciesLive),
);

export const makeRoutesLayer = Layer.mergeAll(
  relayRoutesLayer,
  authTwoFactorRouteLayer,
  authAdminPasswordClearRouteLayer,
  authAdminPasswordSetRouteLayer,
  authAdminPasswordStatusRouteLayer,
  authBearerBootstrapRouteLayer,
  authBootstrapRouteLayer,
  authPasswordBearerBootstrapRouteLayer,
  authPasswordBootstrapRouteLayer,
  authClientsRevokeOthersRouteLayer,
  authClientsRevokeRouteLayer,
  authClientsRoleRouteLayer,
  authClientsRouteLayer,
  authPairingLinksRevokeRouteLayer,
  authPairingLinksRouteLayer,
  authPairingCredentialRouteLayer,
  authRenewSavedSessionRouteLayer,
  authSessionRouteLayer,
  authWebSocketTokenRouteLayer,
  attachmentsRouteLayer,
  fileAttachmentRouteLayer,
  chatImageRouteLayer,
  visualizationPosterRouteLayer,
  brandingSidebarImageServeRouteLayer,
  brandingAppIconRouteLayer,
  brandingSidebarImageUploadRouteLayer,
  clientDebugLogRouteLayer,
  cafeMcpRouteLayer,
  globalMcpOAuthCallbackRouteLayer,
  schedulingMcpRouteLayer,
  visualizationMcpRouteLayer,
  orchestrationDispatchRouteLayer,
  orchestrationSnapshotRouteLayer,
  otlpTracesProxyRouteLayer,
  httpsCertificateRouteLayer,
  projectFaviconRouteLayer,
  serverEnvironmentRouteLayer,
  staticAndDevRouteLayer,
  webPushPublicKeyRouteLayer,
  webPushSubscribeRouteLayer,
  webPushLocaleRouteLayer,
  webPushUnsubscribeRouteLayer,
  nativePushStatusRouteLayer,
  nativePushRegisterRouteLayer,
  nativePushUnregisterRouteLayer,
  websocketRpcRouteLayer.pipe(Layer.provide(DictationLayerLive)),
).pipe(
  Layer.provide(GlobalMcpServiceLive),
  Layer.provide(httpSecurityLayer),
  Layer.provide(browserApiCorsLayer),
);

export const makeServerLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;

    fixPath();

    const httpListeningLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* HttpServer.HttpServer;
        const startup = yield* ServerRuntimeStartup;
        // Required session MCP must be reachable before queued turns are
        // released. A specific-interface bind needs its narrow loopback socket
        // admitted first, not concurrently with provider startup readiness.
        yield* startSchedulingLoopbackServer;
        yield* startup.markHttpListening;
      }),
    );
    const runtimeStateLayer = Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.gen(function* () {
          const server = yield* HttpServer.HttpServer;
          const address = server.address;
          if (typeof address === "string" || !("port" in address)) {
            return;
          }

          const state = yield* makePersistedServerRuntimeState({
            config,
            port: address.port,
            httpsPort: config.httpsEnabled ? config.httpsPort : undefined,
          });
          yield* persistServerRuntimeState({
            path: config.serverRuntimeStatePath,
            state,
          });
        }),
        () => clearPersistedServerRuntimeState(config.serverRuntimeStatePath),
      ),
    );
    const httpsSiblingLayer = Layer.effectDiscard(startHttpsSiblingServer);
    const relayListening = Layer.effectDiscard(
      Effect.gen(function* () {
        const router = yield* HttpRouter.HttpRouter;
        const relay = yield* RelayRuntime;
        yield* relay.start(relayHandler(router));
      }),
    ).pipe(Layer.provideMerge(makeRoutesLayer));
    const serverApplicationLayer = Layer.mergeAll(
      Layer.effectDiscard(startDesktopPowerState),
      HttpRouter.serve(relayListening, { disableLogger: !config.logWebSocketEvents }),
      httpListeningLayer,
      httpsSiblingLayer,
      runtimeStateLayer,
    );

    return serverApplicationLayer.pipe(
      Layer.provide(Layer.merge(DesktopPluginsLive, DesktopRestartLive)),
      Layer.provideMerge(RelayRuntimeLive),
      Layer.provideMerge(RuntimeServicesLive),
      Layer.provideMerge(BrandingImageStoreLive),
      Layer.provideMerge(ThreadDetailSubscriptionRegistryLive),
      Layer.provideMerge(HttpServerLive),
      Layer.provide(ObservabilityLive),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provideMerge(VcsProcess.layer),
      Layer.provideMerge(PlatformServicesLive),
    );
  }),
);

// Important: Only `ServerConfig` should be provided by the CLI layer!!! Don't let other requirements leak into the launch layer.
export const runServer = Layer.launch(makeServerLayer);
