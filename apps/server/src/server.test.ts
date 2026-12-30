import { startRelayServer } from "@cafecode/relay-server/server";
import {
  createIdentity as createRelayIdentity,
  deriveIdentityId as deriveRelayIdentityId,
  sha256 as relaySha256,
  privateIdentityBytes as privateRelayIdentityBytes,
} from "@cafecode/relay/crypto";
import { signNetwork as signRelayNetwork } from "@cafecode/relay/descriptor";
import {
  opaque as relayOpaque,
  unopaque as relayUnopaque,
  randomOpaque as randomRelayOpaque,
} from "@cafecode/relay/bytes";
import {
  canonicalBytes as relayCanonicalBytes,
  readCanonical as readRelayCanonical,
} from "@cafecode/relay/protocol";
import { Lifetime as RelayLifetime, epochNow as relayEpochNow } from "@cafecode/relay/lifetime";
import { connectNative as connectRelayNative } from "@cafecode/relay/nativeWire";
import { connectViewer as connectRelayViewer } from "@cafecode/relay/client";
import { parseInvitationUrl as parseRelayInvitation } from "@cafecode/relay/invitation";
import { DirectCircuit, type DirectDataChannel } from "@cafecode/relay/directCircuit";
import {
  P2pAcceptMetadata,
  RELAY_P2P_SIGNAL_PATH,
  readP2pSignals,
  writeP2pSignal,
} from "@cafecode/relay/p2p";
import { RelaySession } from "@cafecode/relay/session";
import { relayResources } from "@cafecode/relay/wire";
import { fetchRelayed as fetchRelayHttp } from "@cafecode/relay/http";
import { relayRpcHeaders, relayRpcProtocol, readRelayRpcProtocol } from "@cafecode/relay/rpc";
import { deferred as relayDeferred } from "@cafecode/relay/deferred";
import { relayEffectSocket } from "./relay/request.ts";
import { RELAY_VIEWER_MANIFEST } from "@cafecode/relay/viewerBundle";
import { pinDebugRenderer } from "./debugRenderer.ts";
import {
  RelayRuntime,
  RelayRuntimeLive,
  RelayRuntimeIO,
  RelayHostConfig,
  type RelayRuntimeIOShape,
} from "./relay/runtime.ts";
import { VisualizationArtifacts } from "./visualizations/service.ts";
import { readRelayPrivate } from "./relay/privateFiles.ts";
import { readProviderMcpCredentialIssuer } from "./auth/ProviderMcpCredentialBroker.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Relay fixtures must use the private reader's native canonical-path boundary.
import { realpath as nativeRealpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { webAppIconUrl, webAppManifestHref } from "@cafecode/shared/webAppBranding";
import type { ClientSettings, SidebarBrandImageAsset } from "@cafecode/contracts/settings";
import { parseImageHeader } from "@cafecode/shared/rasterImageHeader";
import {
  BACKEND_READINESS_CHALLENGE_HEADER,
  BACKEND_READINESS_PROOF_HEADER,
} from "@cafecode/shared/backendReadiness";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The compression test must construct the production Node HTTP server layer directly.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";

import {
  CheckpointRef,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type EditorId,
  type ServerSettings,
  EnvironmentId,
  EventId,
  ExternalLauncherError,
  FollowUpQueueItemId,
  IsoDateTime,
  KeybindingRule,
  MessageId,
  type OrchestrationThreadShell,
  type OrchestrationShellStreamItem,
  type OrchestrationThreadActivity,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationThreadActivityDiagnosticInput,
  type ProviderDiagnosticSnapshot,
  type ProviderRuntimeEvent,
  ORCHESTRATION_WS_METHODS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SubagentRuntimeId,
  ScheduledFollowupError,
  ScheduledFollowupId,
  ThreadGroupId,
  ThreadId,
  TurnId,
  VisualizationArtifactId,
  VisualizationRevisionId,
  WS_METHODS,
  WsRpcGroup,
  type AuthAccessStreamEvent,
  type RelayNetworkSettings,
  type ServerProvider,
  type ServerRuntimeLayerDiagnosticsInput,
  type ServerRuntimeLayerDiagnosticsResult,
  type UsageStatsSnapshot,
  DEFAULT_CLIENT_SETTINGS,
} from "@cafecode/contracts";
import { assert, describe, it } from "@effect/vitest";
import { assertFailure, assertInclude, assertTrue } from "@effect/vitest/utils";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpRouter,
  HttpServer,
  HttpServerResponse,
} from "effect/unstable/http";
import { OtlpSerialization, OtlpTracer } from "effect/unstable/observability";
import { RpcClient, RpcSerialization } from "effect/unstable/rpc";
import * as Socket from "effect/unstable/socket/Socket";
import { vi, expect, type TestContext } from "vitest";
import serverPackage from "../package.json" with { type: "json" };
import { deriveLiveWorkObservations } from "@cafecode/shared/liveWork";

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

import type { ServerConfigShape } from "./config.ts";
import { deriveServerPaths, ServerConfig } from "./config.ts";
import { DesktopPluginsLive } from "./desktopPlugins.ts";
import { DesktopRestartLive } from "./desktopRestart.ts";
import { makeRoutesLayer } from "./server.ts";
import {
  BehaviorPlugins,
  BehaviorPluginsLive,
  type BehaviorPluginsShape,
} from "./behaviorPlugins/BehaviorPlugins.ts";
import { OrchestrationLayerLive } from "./orchestration/runtimeLayer.ts";
import { pluginZip } from "@cafecode/shared/test/pluginZip";
import { makeUsageStatsStream } from "./ws.ts";
import { ChatImagesLive } from "./chatImages/service.ts";
import { ScheduledFollowups, type ScheduledFollowupsShape } from "./scheduledFollowups/service.ts";
import { WebPushNotificationsTest } from "./notifications/WebPushNotifications.ts";
import * as NodeHttpServerCompression from "./nodeHttpServerCompression.ts";
import { resolveAttachmentRelativePath } from "./attachmentPaths.ts";
import { computeAttachmentContentSha256 } from "./attachmentContentCommitment.ts";
import { storeFileAttachment } from "./fileAttachmentStore.ts";
import { Keybindings, type KeybindingsShape } from "./keybindings.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "./orchestration/Services/OrchestrationEngine.ts";
import {
  ProviderJournalMessageRepair,
  type ProviderJournalMessageRepairShape,
} from "./orchestration/Services/ProviderJournalMessageRepair.ts";
import {
  ProviderRuntimeIngestionService,
  type ProviderRuntimeIngestionShape,
} from "./orchestration/Services/ProviderRuntimeIngestion.ts";
import { OrchestrationListenerCallbackError } from "./orchestration/Errors.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  FollowUpQueueReactor,
  type FollowUpQueueReactorShape,
} from "./orchestration/Services/FollowUpQueueReactor.ts";
import { FollowUpQueueReactorLive } from "./orchestration/Layers/FollowUpQueueReactor.ts";
import { OrchestrationEngineLive } from "./orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "./persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "./persistence/Layers/OrchestrationEventStore.ts";
import { RepositoryIdentityResolverLive } from "./project/Layers/RepositoryIdentityResolver.ts";
import { ProviderInstanceRegistry } from "./provider/Services/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "./provider/ProviderDriver.ts";
import { ThreadDetailSubscriptionRegistryLive } from "./orchestration/Layers/ThreadDetailSubscriptionRegistry.ts";
import { SqlitePersistenceTest } from "./persistence/Sqlite.test.fixture.ts";
import { PersistenceSqlError } from "./persistence/Errors.ts";
import {
  ProviderRegistry,
  type ProviderRegistryShape,
} from "./provider/Services/ProviderRegistry.ts";
import { ProviderService, type ProviderServiceShape } from "./provider/Services/ProviderService.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "./provider/providerMaintenance.ts";
import { claudeCommandsConfigurationKey } from "./provider/claudeCommands.ts";
import { ServerLifecycleEvents, type ServerLifecycleEventsShape } from "./serverLifecycleEvents.ts";
import { ServerRuntimeStartup, type ServerRuntimeStartupShape } from "./serverRuntimeStartup.ts";
import { ServerSettingsService, type ServerSettingsShape } from "./serverSettings.ts";
import { applyServerSettingsPatch } from "@cafecode/shared/serverSettings";
import {
  ServerClientSettingsService,
  type ServerClientSettingsShape,
} from "./serverClientSettings.ts";
import {
  UsageStatsService,
  type UsageStatsServiceShape,
} from "./usageStats/Services/UsageStatsService.ts";
import { BrandingImageStoreLive } from "./branding/BrandingImageStore.ts";
import {
  BrowserTraceCollector,
  type BrowserTraceCollectorShape,
} from "./observability/Services/BrowserTraceCollector.ts";
import { ProjectFaviconResolverLive } from "./project/Layers/ProjectFaviconResolver.ts";
import {
  RepositoryIdentityResolver,
  type RepositoryIdentityResolverShape,
} from "./project/Services/RepositoryIdentityResolver.ts";
import {
  ServerEnvironment,
  type ServerEnvironmentShape,
} from "./environment/Services/ServerEnvironment.ts";
import { WorkspaceEntriesLive } from "./workspace/Layers/WorkspaceEntries.ts";
import { WorkspaceFileSystemLive } from "./workspace/Layers/WorkspaceFileSystem.ts";
import { WorkspacePathsLive } from "./workspace/Layers/WorkspacePaths.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import { ServerSecretStoreLive } from "./auth/Layers/ServerSecretStore.ts";
import { ServerAuthLive } from "./auth/Layers/ServerAuth.ts";
import { httpsProxyAuthority } from "./httpTransport.ts";
import { getThreadSecretsStore } from "./secrets/store.ts";
import { AdminPasswordServiceLive } from "./auth/Layers/AdminPasswordService.ts";
import { AdminPasswordService } from "./auth/Services/AdminPasswordService.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as RuntimeLayerDiagnostics from "./diagnostics/RuntimeLayerDiagnostics.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as Data from "effect/Data";
import * as Schema from "effect/Schema";

const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJsonText = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const defaultProjectId = ProjectId.make("project-default");
const defaultThreadId = ThreadId.make("thread-default");
const defaultDesktopBootstrapToken = "test-desktop-bootstrap-token";
const defaultModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5-codex",
} as const;
const testEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("environment-test"),
  label: "Test environment",
  platform: {
    os: "darwin" as const,
    arch: "arm64" as const,
  },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
  },
};
const tinyPngBytes = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
    "base64",
  ),
);
const makeDefaultOrchestrationReadModel = () => {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    snapshotSequence: 0,
    updatedAt: now,
    projects: [
      {
        id: defaultProjectId,
        title: "Default Project",
        workspaceRoot: "/tmp/default-project",
        defaultModelSelection,
        scripts: [],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    ],
    threads: [
      {
        id: defaultThreadId,
        projectId: defaultProjectId,
        title: "Default Thread",
        modelSelection: defaultModelSelection,
        interactionMode: "default" as const,
        runtimeMode: "full-access" as const,
        branch: null,
        worktreePath: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        latestTurn: null,
        messages: [],
        session: null,
        activities: [],
        proposedPlans: [],
        checkpoints: [],
        deletedAt: null,
      },
    ],
  };
};

const makeDefaultOrchestrationThreadShell = (
  overrides: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell => {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id: defaultThreadId,
    projectId: defaultProjectId,
    title: "Default Thread",
    modelSelection: defaultModelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    session: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  };
};

const makeEmptyRuntimeLayerDiagnosticsResult = (
  input: ServerRuntimeLayerDiagnosticsInput = {},
): ServerRuntimeLayerDiagnosticsResult => ({
  readAt: "1970-01-01T00:00:00.000Z",
  platform: "test",
  windowMs: input.windowMs ?? 300_000,
  bucketMs: input.bucketMs ?? 30_000,
  collectionSource: "test",
  partialFailure: false,
  runtimeLayers: [],
  orchestrator: {
    latestEventSequence: 0,
    projectionSequence: 0,
    projectionLag: 0,
    commandQueueDepth: 0,
    acceptedCommandCount: 0,
    rejectedCommandCount: 0,
    failedCommandCount: 0,
    projectCount: 0,
    threadCount: 0,
    pendingTurnCount: 0,
    runningTurnCount: 0,
    activeTurnCount: 0,
    recentEventTypeCounts: [],
    projectorCursors: [],
    providerRuntimeIngestion: {
      cursor: 0,
      daemonEventCursor: 0,
      lag: 0,
      updatedAt: null,
      lastDaemonEventAt: null,
      status: "online",
    },
    staleStateFlags: [],
  },
  subprocesses: [],
  providerDaemon: {
    available: false,
    reachable: false,
    status: "offline",
    pid: null,
    ppid: null,
    mode: null,
    transport: null,
    healthLatencyMs: null,
    startedAt: null,
    activeSessionCount: 0,
    activeStreamCount: 0,
    retainedEventCount: 0,
    eventCursor: 0,
    leaseCount: 0,
    commandCount: 0,
    runningCommandCount: 0,
    completedCommandCount: 0,
    failedCommandCount: 0,
    totalRpcCount: 0,
    failedRpcCount: 0,
    maxRpcDurationMs: 0,
    meanRpcDurationMs: null,
    sqliteBusyTimeoutMs: null,
    recentCommands: [],
    runtimeEventSummaries: [],
    error: null,
  },
  providerSupervisor: {
    configured: false,
    reachable: false,
    status: "offline",
    pid: null,
    ppid: null,
    transport: null,
    healthLatencyMs: null,
    activeSessionCount: 0,
    activeStreamCount: 0,
    retainedEventCount: 0,
    commandCount: 0,
    runningCommandCount: 0,
    completedCommandCount: 0,
    failedCommandCount: 0,
    sessionCounts: {},
    error: null,
  },
  resources: {
    sampleIntervalMs: 0,
    retainedSampleCount: 0,
    buckets: [],
    processes: [],
  },
  errors: [],
});

const browserOtlpTracingLayer = Layer.mergeAll(
  FetchHttpClient.layer,
  OtlpSerialization.layerJson,
  Layer.succeed(HttpClient.TracerDisabledWhen, () => true),
);

const makeAuthTestLayer = () =>
  ServerAuthLive.pipe(Layer.provide(SqlitePersistenceTest), Layer.provide(ServerSecretStoreLive));

const makeBrowserOtlpPayload = (spanName: string) =>
  Effect.gen(function* () {
    const collector = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const NodeHttp = await import("node:http");

        return await new Promise<{
          readonly close: () => Promise<void>;
          readonly firstRequest: Promise<{
            readonly body: string;
            readonly contentType: string | null;
          }>;
          readonly url: string;
        }>((resolve, reject) => {
          let resolveFirstRequest:
            | ((request: { readonly body: string; readonly contentType: string | null }) => void)
            | undefined;
          const firstRequest = new Promise<{
            readonly body: string;
            readonly contentType: string | null;
          }>((resolveRequest) => {
            resolveFirstRequest = resolveRequest;
          });

          const server = NodeHttp.createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on("data", (chunk) => {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            });
            request.on("end", () => {
              resolveFirstRequest?.({
                body: Buffer.concat(chunks).toString("utf8"),
                contentType: request.headers["content-type"] ?? null,
              });
              resolveFirstRequest = undefined;
              response.statusCode = 204;
              response.end();
            });
          });

          server.on("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (!address || typeof address === "string") {
              reject(new Error("Expected TCP collector address"));
              return;
            }

            resolve({
              url: `http://127.0.0.1:${address.port}/v1/traces`,
              firstRequest,
              close: () =>
                new Promise<void>((resolveClose, rejectClose) => {
                  server.close((error) => {
                    if (error) {
                      rejectClose(error);
                      return;
                    }
                    resolveClose();
                  });
                }),
            });
          });
        });
      }),
      ({ close }) => Effect.promise(close),
    );

    const runtime = ManagedRuntime.make(
      OtlpTracer.layer({
        url: collector.url,
        exportInterval: "10 millis",
        resource: {
          serviceName: "cafe-code-web",
          attributes: {
            "service.runtime": "cafe-code-web",
            "service.mode": "browser",
            "service.version": "test",
          },
        },
      }).pipe(Layer.provide(browserOtlpTracingLayer)),
    );

    try {
      yield* Effect.promise(() => runtime.runPromise(Effect.void.pipe(Effect.withSpan(spanName))));
    } finally {
      yield* Effect.promise(() => runtime.dispose());
    }

    const request = yield* Effect.raceFirst(
      Effect.promise(() => collector.firstRequest).pipe(Effect.orDie),
      Effect.sleep(Duration.seconds(1)).pipe(
        Effect.andThen(Effect.die(new Error("Timed out waiting for OTLP trace export"))),
      ),
    );
    // @effect-diagnostics-next-line preferSchemaOverJson:off
    return JSON.parse(request.body) as OtlpTracer.TraceData;
  });

const rendererDigest = (data: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

const buildAppUnderTest = (options?: {
  config?: Partial<ServerConfigShape>;
  relayConfig?: Uint8Array;
  relayIO?: RelayRuntimeIOShape;
  layers?: {
    sqlClient?: SqlClient.SqlClient;
    behaviorPlugins?: BehaviorPluginsShape;
    keybindings?: Partial<KeybindingsShape>;
    providerRegistry?: Partial<ProviderRegistryShape>;
    providerService?: Partial<ProviderServiceShape>;
    serverSettings?: Partial<ServerSettingsShape>;
    clientSettings?: Partial<ServerClientSettingsShape>;
    externalLauncher?: Partial<ExternalLauncher.ExternalLauncherShape>;
    sourceControlRepositoryService?: Partial<SourceControlRepositoryService.SourceControlRepositoryServiceShape>;
    orchestrationEngine?: Partial<OrchestrationEngineShape>;
    followUpQueueReactor?: FollowUpQueueReactorShape;
    providerRuntimeIngestion?: Partial<ProviderRuntimeIngestionShape>;
    providerJournalMessageRepair?: Partial<ProviderJournalMessageRepairShape>;
    projectionSnapshotQuery?: Partial<ProjectionSnapshotQueryShape>;
    browserTraceCollector?: Partial<BrowserTraceCollectorShape>;
    serverLifecycleEvents?: Partial<ServerLifecycleEventsShape>;
    serverRuntimeStartup?: Partial<ServerRuntimeStartupShape>;
    serverEnvironment?: Partial<ServerEnvironmentShape>;
    repositoryIdentityResolver?: Partial<RepositoryIdentityResolverShape>;
    usageStats?: Partial<UsageStatsServiceShape>;
    scheduledFollowups?: Partial<ScheduledFollowupsShape>;
    visualizations?: Partial<VisualizationArtifacts["Service"]>;
  };
}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const tempBaseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-router-test-" });
    // The native lookup is not cancellable. Join it before scoped retirement
    // may remove this same temporary directory, without masking the test body.
    const baseDir =
      options?.config?.baseDir ??
      (options?.relayConfig || options?.relayIO
        ? yield* Effect.promise(() => nativeRealpath(tempBaseDir)).pipe(Effect.uninterruptible)
        : tempBaseDir);
    const devUrl = options?.config?.devUrl;
    const derivedPaths = yield* deriveServerPaths(baseDir, devUrl);
    const config: ServerConfigShape = {
      logLevel: "Info",
      traceMinLevel: "Info",
      traceTimingEnabled: true,
      traceBatchWindowMs: 200,
      traceMaxBytes: 10 * 1024 * 1024,
      traceMaxFiles: 10,
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpExportIntervalMs: 10_000,
      otlpServiceName: "cafe-code-server",
      mode: "desktop",
      port: 0,
      httpsEnabled: false,
      httpsPort: undefined,
      host: "127.0.0.1",
      cwd: process.cwd(),
      baseDir,
      ...derivedPaths,
      staticDir: undefined,
      devUrl,
      noBrowser: true,
      startupPresentation: "browser",
      desktopBootstrapToken: defaultDesktopBootstrapToken,
      autoBootstrapProjectFromCwd: false,
      logWebSocketEvents: false,
      ...options?.config,
    };
    if (options?.relayConfig) {
      const path = yield* Path.Path;
      yield* fileSystem.makeDirectory(path.join(config.stateDir, "relay"), {
        recursive: true,
        mode: 0o700,
      });
      const bytes = options.relayConfig;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fileSystem.open(path.join(config.stateDir, "relay", "config.json"), {
            flag: "wx",
            mode: 0o600,
          });
          yield* file.writeAll(bytes);
          yield* file.sync;
        }),
      );
    }
    const layerConfig = Layer.succeed(ServerConfig, config);
    const workspaceAndProjectServicesLayer = Layer.mergeAll(
      WorkspacePathsLive,
      WorkspaceEntriesLive,
      WorkspaceFileSystemLive.pipe(Layer.provide(WorkspacePathsLive)),
      ProjectFaviconResolverLive,
    );

    const relayListening =
      options?.relayConfig || options?.relayIO
        ? Layer.effectDiscard(
            Effect.gen(function* () {
              const router = yield* HttpRouter.HttpRouter,
                relay = yield* RelayRuntime;
              // Same public opaque router boundary as the production HTTP adapter.
              // @effect-diagnostics-next-line anyUnknownInErrorContext:off
              const handler = router
                .asHttpEffect()
                .pipe(
                  Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 500 }))),
                );
              yield* relay.start(handler);
            }),
          ).pipe(Layer.provideMerge(makeRoutesLayer))
        : makeRoutesLayer;
    const relayLayer = RelayRuntimeLive;
    const servedRoutesLayer = HttpRouter.serve(relayListening, {
      disableListenLog: true,
      disableLogger: true,
    })
      .pipe(Layer.provideMerge(relayLayer))
      .pipe(
        Layer.provide(
          Layer.merge(DesktopPluginsLive, DesktopRestartLive).pipe(Layer.provide(layerConfig)),
        ),
        Layer.provide(
          Layer.mock(Keybindings)({
            loadConfigState: Effect.succeed({
              keybindings: [],
              issues: [],
            }),
            streamChanges: Stream.empty,
            ...options?.layers?.keybindings,
          }),
        ),
        // A desktop connection has both SQLite and a provider instance registry.
        // Omitting either skips history setup and masks owner handshake errors.
        Layer.provide(
          Layer.mock(ProviderInstanceRegistry)({
            getInstance: () => Effect.succeed(undefined),
          }),
        ),
        Layer.provide(
          Layer.mock(ProviderRegistry)({
            getProviders: Effect.succeed([]),
            readInstanceAccountQuota: () => Effect.succeed({ report: null }),
            refresh: () => Effect.succeed([]),
            refreshInstance: () => Effect.succeed([]),
            refreshInstanceAccountUsage: () => Effect.succeed([]),
            getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null }),
              ),
            setProviderMaintenanceActionState: () => Effect.succeed([]),
            streamChanges: Stream.empty,
            ...options?.layers?.providerRegistry,
          }),
        ),
        Layer.provide(
          Layer.mock(ProviderService)({
            startSession: () => Effect.die("unexpected startSession"),
            sendTurn: () => Effect.die("unexpected sendTurn"),
            steerTurn: () => Effect.die("unexpected steerTurn"),
            interruptTurn: () => Effect.die("unexpected interruptTurn"),
            respondToRequest: () => Effect.die("unexpected respondToRequest"),
            respondToUserInput: () => Effect.die("unexpected respondToUserInput"),
            stopSession: () => Effect.die("unexpected stopSession"),
            quiesceThreadForHardDelete: () => Effect.die("unexpected quiesceThreadForHardDelete"),
            restartProviderRuntime: (input) =>
              Effect.succeed({
                instanceId: input.instanceId,
                provider: ProviderDriverKind.make(String(input.instanceId)),
                stoppedSessionCount: 0,
              }),
            listSessions: () => Effect.succeed([]),
            getCapabilities: () => Effect.die("unexpected getCapabilities"),
            getInstanceInfo: (instanceId) =>
              Effect.succeed({
                instanceId,
                driverKind: ProviderDriverKind.make(String(instanceId)),
                displayName: undefined,
                enabled: true,
                continuationIdentity: {
                  driverKind: ProviderDriverKind.make(String(instanceId)),
                  continuationKey: `test:${String(instanceId)}`,
                },
              }),
            rollbackConversation: () => Effect.die("unexpected rollbackConversation"),
            readSubagentDetail: () => Effect.die("unexpected readSubagentDetail"),
            streamEvents: Stream.empty,
            ...options?.layers?.providerService,
          }),
        ),
        Layer.provide(
          Layer.mock(ServerSettingsService)({
            start: Effect.void,
            ready: Effect.void,
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
            updateSettings: () => Effect.succeed(DEFAULT_SERVER_SETTINGS),
            streamChanges: Stream.empty,
            ...options?.layers?.serverSettings,
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ServerClientSettingsService)({
              start: Effect.void,
              ready: Effect.void,
              getSettings: Effect.succeed(DEFAULT_CLIENT_SETTINGS),
              updateSettings: () => Effect.succeed(DEFAULT_CLIENT_SETTINGS),
              streamChanges: Stream.empty,
              ...options?.layers?.clientSettings,
            }),
            Layer.mock(ScheduledFollowups)({
              hasActiveForThread: () => Effect.succeed(false),
              list: () => Effect.succeed({ schedules: [], backendOnline: true as const }),
              notification: () => Effect.succeed({ notify: true }),
              ...options?.layers?.scheduledFollowups,
            }),
            Layer.mock(UsageStatsService)({
              recordAccounting: () => Effect.void,
              get: Effect.succeed({
                totals: {
                  generatingMs: 0,
                  outputTokens: 0,
                  userMessages: 0,
                  inputTokens: 0,
                  cachedInputTokens: 0,
                  cacheWriteInputTokens: 0,
                  reasoningOutputTokens: 0,
                },
                today: {
                  day: "1970-01-01",
                  generatingMs: 0,
                  outputTokens: 0,
                  userMessages: 0,
                  inputTokens: 0,
                  cachedInputTokens: 0,
                  cacheWriteInputTokens: 0,
                  reasoningOutputTokens: 0,
                },
                activeSessionCount: 0,
                collectionEnabled: true,
                asOfMs: 0,
                days: [],
                tokenBreakdown: [],
              }),
              snapshot: Effect.succeed({
                totals: {
                  generatingMs: 0,
                  outputTokens: 0,
                  userMessages: 0,
                  inputTokens: 0,
                  cachedInputTokens: 0,
                  cacheWriteInputTokens: 0,
                  reasoningOutputTokens: 0,
                },
                today: {
                  day: "1970-01-01",
                  generatingMs: 0,
                  outputTokens: 0,
                  userMessages: 0,
                  inputTokens: 0,
                  cachedInputTokens: 0,
                  cacheWriteInputTokens: 0,
                  reasoningOutputTokens: 0,
                },
                activeSessionCount: 0,
                collectionEnabled: true,
                asOfMs: 0,
              }),
              flush: Effect.void,
              ...options?.layers?.usageStats,
            }),
          ),
        ),
        Layer.provide(
          Layer.mock(ExternalLauncher.ExternalLauncher)({
            ...options?.layers?.externalLauncher,
          }),
        ),
        Layer.provide(
          Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({
            read: Effect.succeed({
              serverPid: process.pid,
              readAt: TEST_EPOCH,
              processCount: 0,
              totalRssBytes: 0,
              totalCpuPercent: 0,
              processes: [],
              error: Option.none(),
            }),
            signal: (input) =>
              Effect.succeed({
                pid: input.pid,
                signal: input.signal,
                signaled: true,
                message: Option.none(),
              }),
          }),
        ),
        Layer.provide(
          Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({
            readHistory: (input) =>
              Effect.succeed({
                readAt: TEST_EPOCH,
                windowMs: input.windowMs,
                bucketMs: input.bucketMs,
                sampleIntervalMs: 5_000,
                retainedSampleCount: 0,
                totalCpuSecondsApprox: 0,
                buckets: [],
                topProcesses: [],
                error: Option.none(),
              }),
          }),
        ),
        Layer.provide(
          Layer.mock(RuntimeLayerDiagnostics.RuntimeLayerDiagnostics)({
            read: (input) => Effect.succeed(makeEmptyRuntimeLayerDiagnosticsResult(input)),
          }),
        ),
        Layer.provide(
          Layer.mock(TraceDiagnostics.TraceDiagnostics)({
            read: () =>
              Effect.succeed({
                traceFilePath: "",
                scannedFilePaths: [],
                readAt: TEST_EPOCH,
                recordCount: 0,
                parseErrorCount: 0,
                firstSpanAt: Option.none(),
                lastSpanAt: Option.none(),
                failureCount: 0,
                interruptionCount: 0,
                slowSpanThresholdMs: 1_000,
                slowSpanCount: 0,
                logLevelCounts: {},
                topSpansByCount: [],
                slowestSpans: [],
                commonFailures: [],
                latestFailures: [],
                latestWarningAndErrorLogs: [],
                partialFailure: Option.none(),
                error: Option.none(),
              }),
          }),
        ),
        Layer.provide(
          Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
            ...options?.layers?.sourceControlRepositoryService,
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(OrchestrationEngineService)({
              readEvents: () => Stream.empty,
              dispatch: () => Effect.succeed({ sequence: 0 }),
              reserveThreadForHardDelete: () => Effect.void,
              retireThreadForHardDelete: () => Effect.void,
              purgeHardDeletedThread: () => Effect.succeed({ deleted: true as const }),
              streamDomainEvents: Stream.empty,
              ...options?.layers?.orchestrationEngine,
            }),
            Layer.mock(ProviderRuntimeIngestionService)({
              start: () => Effect.void,
              drain: Effect.void,
              retireThreadForHardDelete: () => Effect.void,
              completeThreadHardDelete: () => Effect.void,
              ...options?.layers?.providerRuntimeIngestion,
            }),
            Layer.mock(ProviderJournalMessageRepair)({
              repairAssistantMessage: (input) =>
                Effect.succeed({
                  status: "source-not-found",
                  threadId: input.threadId,
                  messageId: input.messageId,
                  reason: "test-default",
                }),
              repairThreadAssistantMessages: (input) =>
                Effect.succeed({
                  threadId: input.threadId,
                  sourcePolicy: input.sourcePolicy ?? "local-then-upstream",
                  counts: {
                    totalMessages: 0,
                    eligibleMessages: 0,
                    localAttempts: 0,
                    upstreamAttempts: 0,
                    repaired: 0,
                    unchanged: 0,
                    notEligible: 0,
                    sourceNotFound: 0,
                    ambiguousSource: 0,
                    diverged: 0,
                    upstreamUnavailable: 0,
                    failed: 0,
                  },
                  results: [],
                }),
              ...options?.layers?.providerJournalMessageRepair,
            }),
          ),
        ),
        Layer.provide(
          Layer.mock(ProjectionSnapshotQuery)({
            getCommandReadModel: () => Effect.succeed(makeDefaultOrchestrationReadModel()),
            getSnapshot: () => Effect.succeed(makeDefaultOrchestrationReadModel()),
            getShellSnapshot: () =>
              Effect.succeed({
                snapshotSequence: 0,
                projects: [],
                threads: [],
                updatedAt: "1970-01-01T00:00:00.000Z",
              }),
            getArchivedShellSnapshot: () =>
              Effect.succeed({
                snapshotSequence: 0,
                projects: [],
                threads: [],
                updatedAt: "1970-01-01T00:00:00.000Z",
              }),
            getDeletedShellSnapshot: () =>
              Effect.succeed({
                snapshotSequence: 0,
                projects: [],
                threads: [],
                updatedAt: "1970-01-01T00:00:00.000Z",
              }),
            getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 0 }),
            getThreadForkSourceVersion: () => Effect.succeed(0),
            hasPendingContextBootstrap: () => Effect.succeed(false),
            getThreadForkMessageCount: () => Effect.succeed(0),
            getProjectShellById: (projectId) => {
              const project = makeDefaultOrchestrationReadModel().projects.find(
                (project) => project.id === projectId,
              );
              return Effect.succeed(
                project
                  ? Option.some({
                      ...project,
                      additionalWorkspaceRoots: [],
                      repositoryIdentity: null,
                    })
                  : Option.none(),
              );
            },
            getThreadShellById: () => Effect.succeed(Option.none()),
            getPostTerminalStaleSteerCandidates: () => Effect.succeed([]),
            getThreadTurnActivityPage: () => Effect.die("unused"),
            getThreadActivityDiagnostic: () => Effect.die("unused"),
            getThreadTurnWorkLogPresence: () => Effect.die("unused"),
            hasThreadTurnSubagentActivity: () => Effect.die("unused"),
            getThreadWorkStatusById: () => Effect.die("unused management status read"),
            getThreadMessageTail: () => Effect.die("unused management message read"),
            getThreadDetailById: () => Effect.succeed(Option.none()),
            getThreadDetailSnapshotById: () => Effect.succeed(Option.none()),
            getCounts: () => Effect.succeed({ projectCount: 0, threadCount: 0 }),
            getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.none()),
            getFirstActiveThreadIdByProjectId: () => Effect.succeed(Option.none()),
            getThreadCheckpointContext: () => Effect.succeed(Option.none()),
            ...options?.layers?.projectionSnapshotQuery,
          }),
        ),
      )
      .pipe(
        Layer.provide(
          options?.relayIO ? Layer.succeed(RelayRuntimeIO, options.relayIO) : Layer.empty,
        ),
      );

    const appLayer = servedRoutesLayer.pipe(
      Layer.provide(
        Layer.mock(BrowserTraceCollector)({
          record: () => Effect.void,
          ...options?.layers?.browserTraceCollector,
        }),
      ),
      Layer.provide(
        Layer.mock(ServerLifecycleEvents)({
          publish: (event) => Effect.succeed({ ...(event as any), sequence: 1 }),
          snapshot: Effect.succeed({ sequence: 0, events: [] }),
          stream: Stream.empty,
          ...options?.layers?.serverLifecycleEvents,
        }),
      ),
      Layer.provide(
        Layer.mock(ServerRuntimeStartup)({
          awaitCommandReady: Effect.void,
          markHttpListening: Effect.void,
          enqueueCommand: (effect) => effect,
          ...options?.layers?.serverRuntimeStartup,
        }),
      ),
      Layer.provide(
        Layer.mock(ServerEnvironment)({
          getEnvironmentId: Effect.succeed(testEnvironmentDescriptor.environmentId),
          getDescriptor: Effect.succeed(testEnvironmentDescriptor),
          ...options?.layers?.serverEnvironment,
        }),
      ),
      Layer.provide(
        options?.layers?.followUpQueueReactor
          ? Layer.succeed(FollowUpQueueReactor, options.layers.followUpQueueReactor)
          : Layer.empty,
      ),
      Layer.provide(
        options?.layers?.visualizations
          ? Layer.mock(VisualizationArtifacts)({
              inlineFrameDeadline: () => undefined,
              list: () => Effect.succeed({ entries: [] }),
              ...options.layers.visualizations,
            })
          : Layer.empty,
      ),
      Layer.provide(
        Layer.mock(RepositoryIdentityResolver)({
          resolve: () => Effect.succeed(null),
          ...options?.layers?.repositoryIdentityResolver,
        }),
      ),
      Layer.provideMerge(makeAuthTestLayer()),
      Layer.provideMerge(
        options?.layers?.behaviorPlugins
          ? Layer.succeed(BehaviorPlugins, options.layers.behaviorPlugins)
          : BehaviorPluginsLive,
      ),
      Layer.provideMerge(WebPushNotificationsTest),
      Layer.provideMerge(Layer.mergeAll(ChatImagesLive, ThreadDetailSubscriptionRegistryLive)),
      Layer.provideMerge(
        options?.layers?.sqlClient
          ? Layer.succeed(SqlClient.SqlClient, options.layers.sqlClient)
          : SqlitePersistenceTest,
      ),
      Layer.provide(workspaceAndProjectServicesLayer),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provideMerge(BrandingImageStoreLive),
      Layer.provide(layerConfig),
    );

    yield* Layer.build(appLayer);
    return config;
  });

const parseSessionCookieFromWsUrl = (
  wsUrl: string,
): { readonly cookie: string | null; readonly url: string } => {
  const next = new URL(wsUrl);
  const cookie = next.hash.startsWith("#cookie=")
    ? decodeURIComponent(next.hash.slice("#cookie=".length))
    : null;
  next.hash = "";
  return {
    cookie,
    url: next.toString(),
  };
};

const wsRpcProtocolLayer = (wsUrl: string) => {
  const { cookie, url } = parseSessionCookieFromWsUrl(wsUrl);
  const webSocketConstructorLayer = Layer.succeed(
    Socket.WebSocketConstructor,
    (socketUrl, protocols) =>
      new NodeSocket.NodeWS.WebSocket(
        socketUrl,
        protocols,
        cookie ? { headers: { cookie } } : undefined,
      ) as unknown as globalThis.WebSocket,
  );

  return RpcClient.layerProtocolSocket().pipe(
    Layer.provide(Socket.layerWebSocket(url).pipe(Layer.provide(webSocketConstructorLayer))),
    Layer.provide(RpcSerialization.layerJson),
  );
};

const makeWsRpcClient = RpcClient.make(WsRpcGroup);
type WsRpcClient =
  typeof makeWsRpcClient extends Effect.Effect<infer Client, any, any> ? Client : never;

const withWsRpcClient = <A, E, R>(
  wsUrl: string,
  f: (client: WsRpcClient) => Effect.Effect<A, E, R>,
) => makeWsRpcClient.pipe(Effect.flatMap(f), Effect.provide(wsRpcProtocolLayer(wsUrl)));

/**
 * Keep the address that the kernel reserves identical to the address used by
 * the test client. The upstream NodeHttpServer.layerTest omits `host`, so Node
 * can reserve an IPv6/wildcard port. The Node adapter reports that wildcard as
 * 0.0.0.0, while Effect's test client and this file's raw URL helper both target
 * 127.0.0.1. On macOS, an unrelated process with a specific IPv4 listener can
 * then receive the request. Binding the inexpensive business-RPC fixture
 * directly to IPv4 loopback closes that address-family gap without changing
 * production behavior.
 */
const makeHttpServerTestLayer = () =>
  HttpServer.layerTestClient.pipe(
    Layer.provide(
      Layer.fresh(FetchHttpClient.layer).pipe(
        Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ keepalive: false })),
      ),
    ),
    Layer.provideMerge(
      NodeHttpServer.layer(NodeHttp.createServer, {
        host: "127.0.0.1",
        port: 0,
      }),
    ),
  );

/**
 * Transport-boundary tests use the production adapter so upgrades, compression,
 * and shutdown execute through the exact server implementation shipped by Cafe.
 */
const makeProductionHttpServerTestLayer = () =>
  HttpServer.layerTestClient.pipe(
    Layer.provide(
      Layer.fresh(FetchHttpClient.layer).pipe(
        Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ keepalive: false })),
      ),
    ),
    Layer.provideMerge(
      NodeHttpServerCompression.layer(NodeHttp.createServer, {
        host: "127.0.0.1",
        port: 0,
      }),
    ),
  );

const getWebSocketUpgradeResponseHeaders = (
  wsUrl: string,
  options?: { readonly offerPerMessageDeflate?: boolean },
) =>
  Effect.callback<Record<string, string>>((resume) => {
    const { cookie, url } = parseSessionCookieFromWsUrl(wsUrl);
    const parsedUrl = new URL(url);
    const socket = NodeNet.createConnection({
      host: parsedUrl.hostname,
      port: Number(parsedUrl.port),
    });
    let completed = false;
    let responseText = "";
    const complete = (effect: Effect.Effect<Record<string, string>>) => {
      if (completed) {
        return;
      }
      completed = true;
      socket.removeAllListeners();
      socket.destroy();
      resume(effect);
    };
    const key = NodeCrypto.randomBytes(16).toString("base64");
    const requestLines = [
      `GET ${parsedUrl.pathname}${parsedUrl.search} HTTP/1.1`,
      `Host: ${parsedUrl.host}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      cookie ? `Cookie: ${cookie}` : undefined,
      options?.offerPerMessageDeflate === false
        ? undefined
        : "Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits",
      "",
      "",
    ].filter((line) => line !== undefined);

    socket.once("connect", () => {
      socket.write(requestLines.join("\r\n"));
    });
    socket.on("data", (chunk) => {
      responseText += chunk.toString("latin1");
      if (!responseText.includes("\r\n\r\n")) {
        return;
      }
      const [head] = responseText.split("\r\n\r\n", 1);
      const headers: Record<string, string> = {};
      const responseLines = head?.split("\r\n") ?? [];
      headers[":status"] = responseLines[0] ?? "";
      for (const line of responseLines.slice(1)) {
        const separatorIndex = line.indexOf(":");
        if (separatorIndex <= 0) {
          continue;
        }
        headers[line.slice(0, separatorIndex).trim().toLowerCase()] = line
          .slice(separatorIndex + 1)
          .trim();
      }
      complete(Effect.succeed(headers));
    });
    socket.once("error", (error: Error) => {
      complete(Effect.die(error));
    });

    return Effect.sync(() => {
      socket.destroy();
    });
  });

const appendSessionCookieToWsUrl = (url: string, sessionCookieHeader: string) => {
  const isAbsoluteUrl = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(url);
  const next = new URL(url, "http://localhost");
  next.hash = `cookie=${encodeURIComponent(sessionCookieHeader)}`;
  return isAbsoluteUrl ? next.toString() : `${next.pathname}${next.search}${next.hash}`;
};

const getHttpServerUrl = (pathname = "") =>
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer;
    const address = server.address as HttpServer.TcpAddress;
    return `http://127.0.0.1:${address.port}${pathname}`;
  });

const bootstrapBrowserSession = (
  credential = defaultDesktopBootstrapToken,
  options?: {
    readonly headers?: Record<string, string>;
  },
) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.post("/api/auth/bootstrap", {
      headers: {
        "content-type": "application/json",
        ...options?.headers,
      },
      body: HttpBody.jsonUnsafe({
        credential,
      }),
    });
    const body = (yield* response.json) as {
      readonly authenticated: boolean;
      readonly sessionMethod: string;
      readonly expiresAt: string;
    };
    return {
      response,
      body,
      cookie: getHeader(response.headers, "set-cookie"),
    };
  });

const bootstrapBearerSession = (
  credential = defaultDesktopBootstrapToken,
  options?: {
    readonly headers?: Record<string, string>;
  },
) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.post("/api/auth/bootstrap/bearer", {
      headers: {
        "content-type": "application/json",
        ...options?.headers,
      },
      body: HttpBody.jsonUnsafe({
        credential,
      }),
    });
    const body = (yield* response.json) as {
      readonly authenticated: boolean;
      readonly sessionMethod: string;
      readonly expiresAt: string;
      readonly sessionToken?: string;
      readonly error?: string;
    };
    return {
      response,
      body,
    };
  });

const configureAdminPassword = (baseDir: string, password: string) =>
  Effect.gen(function* () {
    const adminPassword = yield* AdminPasswordService;
    yield* adminPassword.setPassword(password);
  }).pipe(
    Effect.provide(
      AdminPasswordServiceLive.pipe(
        Layer.provide(ServerSecretStoreLive),
        Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
      ),
    ),
  );

const bootstrapPasswordSession = (
  password: string,
  options?: {
    readonly username?: string;
    readonly headers?: Record<string, string>;
  },
) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.post("/api/auth/bootstrap/password", {
      headers: {
        "content-type": "application/json",
        ...options?.headers,
      },
      body: HttpBody.jsonUnsafe({
        ...(options?.username ? { username: options.username } : {}),
        password,
      }),
    });
    const body = (yield* response.json) as {
      readonly authenticated?: boolean;
      readonly sessionMethod?: string;
      readonly expiresAt?: string;
      readonly error?: string;
    };
    return {
      response,
      body,
      cookie: getHeader(response.headers, "set-cookie"),
    };
  });

const bootstrapPasswordBearerSession = (
  password: string,
  options?: {
    readonly username?: string;
    readonly headers?: Record<string, string>;
  },
) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.post("/api/auth/bootstrap/password/bearer", {
      headers: {
        "content-type": "application/json",
        ...options?.headers,
      },
      body: HttpBody.jsonUnsafe({
        ...(options?.username ? { username: options.username } : {}),
        password,
      }),
    });
    const body = (yield* response.json) as {
      readonly authenticated?: boolean;
      readonly sessionMethod?: string;
      readonly expiresAt?: string;
      readonly sessionToken?: string;
      readonly error?: string;
    };
    return {
      response,
      body,
    };
  });

class AuthenticationGetterError extends Data.TaggedError("AuthenticationGetterError")<{
  readonly message: string;
}> {}

class WebSocketDisconnectObservationError extends Data.TaggedError(
  "WebSocketDisconnectObservationError",
)<{}> {
  constructor() {
    super();
    this.name = "Error";
  }
  override get message() {
    return "WebSocket session did not become disconnected";
  }
}

const getAuthenticatedSessionCookieHeader = (credential = defaultDesktopBootstrapToken) =>
  Effect.gen(function* () {
    const { response, cookie } = yield* bootstrapBrowserSession(credential);
    if (response.status < 200 || response.status >= 300) {
      return yield* new AuthenticationGetterError({
        message: `Expected bootstrap session response to succeed, got ${response.status}`,
      });
    }

    if (!cookie) {
      return yield* new AuthenticationGetterError({
        message: "Expected bootstrap session response to set a cookie.",
      });
    }

    return cookie.split(";")[0] ?? cookie;
  });

const getAuthenticatedBearerSessionToken = (credential = defaultDesktopBootstrapToken) =>
  Effect.gen(function* () {
    const { response, body } = yield* bootstrapBearerSession(credential);
    if (response.status < 200 || response.status >= 300) {
      return yield* new AuthenticationGetterError({
        message: `Expected bearer bootstrap response to succeed, got ${response.status}`,
      });
    }

    if (!body.sessionToken) {
      return yield* new AuthenticationGetterError({
        message: "Expected bearer bootstrap response to include a session token.",
      });
    }

    return body.sessionToken;
  });

const extractSessionTokenFromSetCookie = (cookieHeader: string): string => {
  const [nameValue] = cookieHeader.split(";", 1);
  const token = nameValue?.split("=", 2)[1];
  if (!token) {
    throw new Error("Expected session cookie header to contain a token value.");
  }
  return token;
};

/**
 * Mint two independent owners inside the existing isolated auth fixture. The
 * second authenticates through the real password exchange because desktop
 * bootstrap credentials are intentionally single-use. It can revoke the
 * first owner's exact durable session while that owner's socket stays open.
 */
const makeRevocableDiagnosticOwnerSocket = () =>
  Effect.gen(function* () {
    const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
    const password = "synthetic-diagnostic-control-owner-password";
    const configured = yield* HttpClient.post("/api/auth/admin-password", {
      headers: { cookie: ownerCookie },
      body: HttpBody.jsonUnsafe({ password }),
    });
    assert.equal(configured.status, 200);
    const controlOwner = yield* bootstrapPasswordSession(password);
    assert.equal(controlOwner.response.status, 200);
    const controlCookie = controlOwner.cookie?.split(";")[0] ?? "";
    assert.isNotEmpty(controlCookie);
    const listed = yield* HttpClient.get("/api/auth/clients", {
      headers: { cookie: ownerCookie },
    });
    assert.equal(listed.status, 200);
    const clients = (yield* listed.json) as ReadonlyArray<{
      readonly sessionId: string;
      readonly current: boolean;
    }>;
    const owner = clients.find((entry) => entry.current);
    assert.isDefined(owner);
    const wsUrl = appendSessionCookieToWsUrl(
      yield* getWsServerUrl("/ws", { authenticated: false }),
      ownerCookie,
    );
    const revoke = () =>
      HttpClient.post("/api/auth/clients/revoke", {
        headers: { cookie: controlCookie },
        body: HttpBody.jsonUnsafe({ sessionId: owner!.sessionId }),
      }).pipe(Effect.tap((response) => Effect.sync(() => assert.equal(response.status, 200))));
    return { wsUrl, revoke };
  });

const splitHeaderTokens = (value: string | null) =>
  (value ?? "")
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
    .toSorted();

type HeaderBag = Headers | Record<string, string | ReadonlyArray<string> | undefined>;

const getHeader = (headers: HeaderBag, name: string): string | null => {
  if ("get" in headers && typeof headers.get === "function") {
    return headers.get(name);
  }

  const headerRecord = headers as Record<string, string | ReadonlyArray<string> | undefined>;
  const value =
    headerRecord[name] ??
    headerRecord[name.toLowerCase()] ??
    headerRecord[name.replace(/[A-Z]/g, (match) => `-${match.toLowerCase()}`)];
  if (typeof value === "string") {
    return value;
  }
  return value ? value.join(",") : null;
};

const assertBrowserApiCorsHeaders = (headers: HeaderBag) => {
  assert.equal(getHeader(headers, "access-control-allow-origin"), "*");
  assert.deepEqual(splitHeaderTokens(getHeader(headers, "access-control-allow-methods")), [
    "GET",
    "OPTIONS",
    "POST",
  ]);
  assert.deepEqual(splitHeaderTokens(getHeader(headers, "access-control-allow-headers")), [
    "authorization",
    "b3",
    "content-type",
    "mcp-protocol-version",
    "traceparent",
    "x-cafe-attachment-lifecycle",
    "x-cafe-attachment-name",
    "x-cafe-content-scope",
    "x-cafe-provider-instance",
    "x-cafe-thread-id",
  ]);
};
const crossOriginClientOrigin = "http://remote-client.test:3773";

const getWsServerUrl = (
  pathname = "",
  options?: { authenticated?: boolean; credential?: string },
) =>
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer;
    const address = server.address as HttpServer.TcpAddress;
    const baseUrl = `ws://127.0.0.1:${address.port}${pathname}`;
    if (options?.authenticated === false) {
      return baseUrl;
    }
    return appendSessionCookieToWsUrl(
      baseUrl,
      yield* getAuthenticatedSessionCookieHeader(options?.credential),
    );
  });

const qualifyRelayRouter = (
  test: TestContext,
  compiled = false,
  publicNetwork = false,
  selfService = false,
  p2p = false,
) => {
  let phase = "setup",
    failurePhase: string | undefined,
    retired = false;
  const freezeFailurePhase = () => {
    failurePhase ??= phase;
  };
  test.onTestFailed(() => {
    freezeFailurePhase();
    try {
      process.stdout.write("relay-router-phase: " + failurePhase + "\n");
    } catch {
      // Fixed passive phases must never replace the original test failure.
    }
  });
  const lifetime = new RelayLifetime();
  let relay: Awaited<ReturnType<typeof startRelayServer>> | undefined;
  let connection: Awaited<ReturnType<typeof connectRelayViewer>> | undefined;
  const extraOwners = new Set<NativeOwner>();
  type NativeOwner = { readonly close: () => Promise<void> };
  const acquisitions = new Set<Promise<unknown>>(),
    nativeCloses = new Map<NativeOwner, Promise<void>>();
  const assertActive = () => {
    if (retired || test.signal.aborted || !lifetime.active)
      throw new Error("relay-router-fixture-retired");
  };
  const closeNative = (owner: NativeOwner): Promise<void> => {
    const existing = nativeCloses.get(owner);
    if (existing) return existing;
    // Publish before calling native close, including synchronous reentry. The
    // rejection observer prevents an orphan during signal retirement; cleanup
    // still joins this original outcome and reports every failed native close.
    const closed = relayDeferred<void>();
    nativeCloses.set(owner, closed.promise);
    void closed.promise.catch(() => {});
    try {
      void owner.close().then(closed.resolve, closed.reject);
    } catch (error) {
      closed.reject(error);
    }
    return closed.promise;
  };
  const ownNative = <A extends NativeOwner>(
    start: () => Promise<A>,
    adopt: (owner: A) => void,
  ): Promise<A> => {
    assertActive();
    const original = start();
    // Retain both the original native operation and its exact adoption/late
    // close. Effect interruption may retire its caller before either settles.
    const adopted = original.then(async (owner) => {
      adopt(owner);
      if (retired || test.signal.aborted || !lifetime.active) {
        await closeNative(owner);
        throw new Error("relay-router-fixture-retired");
      }
      return owner;
    });
    for (const operation of [original, adopted]) {
      acquisitions.add(operation);
      void operation.then(
        () => acquisitions.delete(operation),
        () => acquisitions.delete(operation),
      );
    }
    return adopted;
  };
  const retire = () => {
    retired = true;
    lifetime.retire();
    if (connection) void closeNative(connection);
    for (const extra of extraOwners) void closeNative(extra);
    if (relay) void closeNative(relay);
  };
  const abort = () => {
    freezeFailurePhase();
    retire();
  };
  let cleaning: Promise<void> | undefined;
  const cleanup = (): Promise<void> => {
    if (cleaning) return cleaning;
    const closed = relayDeferred<void>();
    cleaning = closed.promise;
    void cleaning.catch(() => {});
    void (async () => {
      freezeFailurePhase();
      retire();
      test.signal.removeEventListener("abort", abort);
      // A listener/viewer resolving after retirement adopts inside its held
      // promise and joins its own native close before this drain can finish.
      // hostStarted is an application notification, never an acquisition join.
      while (acquisitions.size) await Promise.allSettled([...acquisitions]);
      const results = await Promise.allSettled([...nativeCloses.values()]);
      const failures: unknown[] = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      try {
        await lifetime.close();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1)
        throw new AggregateError(failures, "Relay router fixture cleanup failed.");
    })().then(closed.resolve, closed.reject);
    return closed.promise;
  };
  // Public retirement and its complete, memoized cleanup precede every native
  // acquisition. Late continuations cannot outlive this fixture's owner.
  test.signal.addEventListener("abort", abort, { once: true });
  test.onTestFinished(cleanup);
  if (test.signal.aborted) abort();
  return Effect.gen(function* () {
    assertActive();
    const fs = yield* FileSystem.FileSystem;
    const publicConfig = publicNetwork
      ? yield* Effect.promise(async () => {
          assertActive();
          const bytes = await readRelayPrivate(
            process.env.CAFE_RELAY_PUBLIC_STATE_ROOT!,
            "config.json",
            32_768,
          );
          assertActive();
          if (!bytes) throw new Error("public-relay-configuration-required");
          return readRelayCanonical(RelayHostConfig, bytes, 32_768);
        })
      : undefined;
    assertActive();
    const publicEntry = publicConfig?.networks[0];
    const tlsRoot = new URL("../../desktop/src/settings/__fixtures__/remote-tls/", import.meta.url);
    phase = "tls";
    const tls = {
      key: yield* fs.readFileString(
        compiled && !publicNetwork
          ? process.env.CAFE_RELAY_TLS_KEY!
          : fileURLToPath(new URL("test-only-key.pem", tlsRoot)),
      ),
      cert: yield* fs.readFileString(
        compiled && !publicNetwork
          ? process.env.CAFE_RELAY_TLS_CERT!
          : fileURLToPath(new URL("test-only-cert.pem", tlsRoot)),
      ),
    };
    assertActive();
    const hostname = publicEntry
      ? new URL(publicEntry.viewerOrigin).hostname
      : compiled
        ? "vps-692e150f.vps.ovh.net"
        : "127.0.0.1";
    const browser = compiled
      ? yield* Effect.promise(async () => {
          const { compiledRelayViewer } = await import("./relay/browserFixture.e2e.ts");
          return compiledRelayViewer(test, hostname, tls, publicEntry?.viewerOrigin);
        })
      : undefined;
    assertActive();
    const viewerOrigin = browser?.origin ?? "https://trusted-viewer.example";
    const descriptor = compiled
      ? { ...testEnvironmentDescriptor, serverVersion: serverPackage.version }
      : testEnvironmentDescriptor;
    let holdDescriptor = false;
    const descriptorEntered = yield* Deferred.make<void>();
    const descriptorRelease = yield* Deferred.make<void>();
    const descriptorInterrupted = yield* Deferred.make<void>();
    const heldDescriptor = Effect.gen(function* () {
      yield* Deferred.succeed(descriptorEntered, undefined);
      yield* Deferred.await(descriptorRelease);
      return descriptor;
    }).pipe(Effect.onInterrupt(() => Deferred.succeed(descriptorInterrupted, undefined)));
    let clientSettings = DEFAULT_CLIENT_SETTINGS;
    const hostWorkTls: RelayRuntimeIOShape["hostWorkTls"] = publicNetwork
      ? undefined
      : compiled
        ? {
            lookup: (host, options, callback) => {
              if (host !== hostname) {
                callback(new Error("fixture-host-refused"), "", 4);
                return;
              }
              if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
              else callback(null, "127.0.0.1", 4);
            },
          }
        : { ca: tls.cert };
    const dial: RelayRuntimeIOShape["dial"] = (member, resources) => {
      assertActive();
      return connectRelayNative(member.url, resources, hostWorkTls);
    };
    phase = "identities";
    const [root, node, admission, device, deviceAdmission] = yield* Effect.promise(() =>
      Promise.all(Array.from({ length: 5 }, () => createRelayIdentity())),
    );
    assertActive();
    const nodeId = deriveRelayIdentityId("node", node!.publicKey),
      locator = publicEntry?.locator ?? randomRelayOpaque(),
      capacity = randomRelayOpaque();
    let network =
      publicEntry?.descriptor ??
      (yield* Effect.promise(() =>
        signRelayNetwork({
          root: root!,
          revision: 1,
          expiresAt: relayEpochNow() + 3_600_000,
          nodes: [{ id: nodeId, publicKey: node!.publicKey, url: `wss://${hostname}:1/v1/relay` }],
        }),
      ));
    assertActive();
    if (!publicNetwork) {
      phase = "native-listen";
      yield* Effect.promise(() =>
        ownNative(
          () =>
            startRelayServer({
              network,
              nodeId,
              host: "127.0.0.1",
              port: 0,
              tls,
              grants: [
                {
                  locator,
                  admissionPublicKey: admission!.publicKey,
                  tokenDigest: relayOpaque(relaySha256(relayUnopaque(capacity, 32))),
                },
              ],
              selfService,
            }),
          (owner) => {
            relay = owner;
          },
        ),
      );
      assertActive();
      network = yield* Effect.promise(() =>
        signRelayNetwork({
          root: root!,
          revision: 2,
          expiresAt: relayEpochNow() + 3_600_000,
          nodes: [
            {
              id: nodeId,
              publicKey: node!.publicKey,
              url: `wss://${hostname}:${relay!.port}/v1/relay`,
            },
          ],
        }),
      );
      assertActive();
      yield* Effect.promise(() => relay!.updateNetwork(relayCanonicalBytes(network)));
      assertActive();
    }
    const hostStarted = Promise.withResolvers<{ networkId: string; serving: number }>();
    let relaySettings: ServerSettings = DEFAULT_SERVER_SETTINGS;
    phase = "private-config";
    const relayConfig = selfService
      ? undefined
      : relayCanonicalBytes({
          version: 1,
          networks: [
            publicEntry ?? {
              descriptor: network,
              viewerOrigin,
              locator,
              credentials: [
                {
                  nodeId,
                  token: capacity,
                  admissionPrivateKey: relayOpaque(privateRelayIdentityBytes(admission!)),
                },
              ],
            },
          ],
        });
    let p2pMockState:
      | {
          readonly viewerChannel: DirectDataChannel;
          readonly remoteCandidates: Array<{
            candidate: string;
            sdpMid: string | null;
            sdpMLineIndex: number | null;
          }>;
          readonly remoteCandidateDone: ReturnType<typeof relayDeferred<void>>;
          readonly resolveOpened: () => void;
        }
      | undefined;
    const createMockDirectPair = (): readonly [DirectDataChannel, DirectDataChannel] => {
      interface MockDirectHalf {
        readonly ch: DirectDataChannel;
        readonly deliver: (bytes: Uint8Array) => void;
        readonly closeRemote: () => void;
        readonly bind: (other: MockDirectHalf) => void;
        readonly drain: () => void;
      }
      const makeHalf = (): MockDirectHalf => {
        let onMsg: ((bytes: Uint8Array) => void) | undefined;
        let onDrn: (() => void) | undefined;
        let onCls: (() => void) | undefined;
        const early: Uint8Array[] = [];
        let closed = false;
        let peer!: MockDirectHalf;
        const ch: DirectDataChannel = {
          bufferedAmount: 0,
          send: (bytes) => {
            if (closed) return false;
            const copy = bytes.slice();
            queueMicrotask(() => peer.deliver(copy));
            return true;
          },
          onMessage: (listener) => {
            onMsg = listener;
            while (early.length > 0 && !closed) listener(early.shift()!);
          },
          onDrain: (listener) => {
            onDrn = listener;
          },
          onClose: (listener) => {
            onCls = listener;
            if (closed) queueMicrotask(() => listener());
          },
          close: () => {
            if (closed) return;
            closed = true;
            onCls?.();
            peer.closeRemote();
          },
        };
        const api: MockDirectHalf = {
          ch,
          deliver: (bytes: Uint8Array) => {
            if (closed) return;
            if (onMsg) onMsg(bytes);
            else early.push(bytes);
          },
          closeRemote: () => {
            if (closed) return;
            closed = true;
            onCls?.();
          },
          bind: (other: MockDirectHalf) => {
            peer = other;
          },
          drain: () => onDrn?.(),
        };
        return api;
      };
      const a = makeHalf();
      const b = makeHalf();
      a.bind(b);
      b.bind(a);
      return [a.ch, b.ch];
    };
    const p2pIO: Partial<RelayRuntimeIOShape> = p2p
      ? {
          stunUrls: ["stun:127.0.0.1:3478"],
          createWebRtcPeer: (request) => {
            assert.include(request.offerSdp, "m=application");
            const [viewerChannel, hostChannel] = createMockDirectPair();
            let candidateListener:
              | ((c: {
                  candidate: string;
                  sdpMid: string | null;
                  sdpMLineIndex: number | null;
                }) => void)
              | undefined;
            let gatheringListener: (() => void) | undefined;
            const opened = relayDeferred<void>();
            const remoteCandidateDone = relayDeferred<void>();
            const remoteCandidates: Array<{
              candidate: string;
              sdpMid: string | null;
              sdpMLineIndex: number | null;
            }> = [];
            p2pMockState = {
              viewerChannel,
              remoteCandidates,
              remoteCandidateDone,
              resolveOpened: () => opened.resolve(),
            };
            queueMicrotask(() => {
              candidateListener?.({
                candidate: "candidate:1 1 udp 2130706431 127.0.0.1 50000 typ host",
                sdpMid: "0",
                sdpMLineIndex: 0,
              });
              gatheringListener?.();
            });
            return {
              peerId: 1,
              answerSdp: Promise.resolve(
                "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\n",
              ),
              channel: hostChannel,
              opened: opened.promise,
              onLocalCandidate: (listener) => {
                candidateListener = listener;
              },
              onLocalGatheringComplete: (listener) => {
                gatheringListener = listener;
              },
              addRemoteCandidate: (candidate) => {
                remoteCandidates.push(candidate);
                remoteCandidateDone.resolve();
                opened.resolve();
              },
              close: () => {
                viewerChannel.close();
                hostChannel.close();
              },
            };
          },
        }
      : {};
    phase = "app-build";
    yield* buildAppUnderTest({
      layers: {
        ...(selfService
          ? {
              serverSettings: {
                getSettings: Effect.sync(() => relaySettings),
                updateSettingsWith: (update) =>
                  update(relaySettings).pipe(
                    Effect.map((patch) => {
                      relaySettings = applyServerSettingsPatch(relaySettings, patch);
                      return relaySettings;
                    }),
                  ),
              },
            }
          : {}),
        serverEnvironment: {
          getDescriptor: Effect.suspend(() =>
            holdDescriptor ? heldDescriptor : Effect.succeed(descriptor),
          ),
        },
        ...(compiled
          ? {
              clientSettings: {
                getSettings: Effect.sync(() => clientSettings),
                updateSettings: (patch) =>
                  Effect.sync(() => (clientSettings = { ...clientSettings, ...patch })),
              },
              projectionSnapshotQuery: {
                getShellSnapshot: () =>
                  Effect.succeed({
                    ...makeDefaultOrchestrationReadModel(),
                    threads: [makeDefaultOrchestrationThreadShell()],
                  }),
              },
            }
          : {}),
      },
      ...(relayConfig === undefined ? {} : { relayConfig }),
      relayIO: {
        dial,
        ...p2pIO,
        ...(selfService && !publicNetwork
          ? {
              defaultNetwork: {
                label: "Fixture relays",
                rootPublicKey: network.rootPublicKey,
                bootstrapUrls: [`https://${hostname}:${relay!.port}/v1/network`],
                minimumRevision: network.revision,
                viewerOrigin,
              },
              fetchNetwork: async (input) => {
                assertActive();
                assert.equal(input, `https://${hostname}:${relay!.port}/v1/network`);
                return new Response(relayCanonicalBytes(network).slice());
              },
            }
          : {}),
        ...(hostWorkTls ? { hostWorkTls } : {}),
        ...(publicNetwork ? {} : { measureLatency: async () => 1 }),
        onHostStarted: (networkId, serving) => hostStarted.resolve({ networkId, serving }),
      },
    });
    assertActive();
    if (browser) yield* Effect.addFinalizer(() => Effect.promise(() => browser.close()));
    phase = "owner-auth";
    const owner = yield* getAuthenticatedBearerSessionToken();
    assertActive();
    if (selfService) {
      phase = "toggle-on";
      const before = yield* HttpClient.get("/api/relay", {
        headers: { authorization: "Bearer " + owner },
      });
      assert.deepEqual((yield* before.json as Effect.Effect<{ enabled: boolean }>).enabled, false);
      assertActive();
      const enabled = yield* HttpClient.post("/api/relay", {
        headers: { authorization: "Bearer " + owner },
        body: HttpBody.jsonUnsafe({ enabled: true }),
      });
      assert.equal(enabled.status, 200);
      assert.equal(relaySettings.relayEnabled, true);
    }
    assertActive();
    phase = "host-start-await";
    const started = yield* Effect.promise(() => hostStarted.promise);
    assertActive();
    assert.equal(started.networkId, network.networkId);
    assert.isTrue(started.serving > 0);
    phase = "invitation";
    const issued = yield* HttpClient.post("/api/relay/invitations", {
      headers: { authorization: "Bearer " + owner },
      body: HttpBody.jsonUnsafe({ networkId: network.networkId, role: "owner" }),
    });
    assert.equal(issued.status, 200);
    const body = yield* issued.json;
    const decoded = yield* Schema.decodeUnknownEffect(Schema.Struct({ url: Schema.String }))(body);
    assertActive();
    const invitation = parseRelayInvitation(decoded.url, new Set([viewerOrigin]), relayEpochNow());
    phase = "viewer-connect";
    const ownedConnection = yield* Effect.promise(() =>
      ownNative(
        () =>
          connectRelayViewer({
            lifetime,
            target: {
              network,
              hostPublicKey: invitation.hostPublicKey,
              environmentId: invitation.environmentId,
              locator: invitation.locator,
              preferredNodeId: invitation.nodeId,
              deviceIdentity: device!,
              tickets: [
                {
                  nodeId: invitation.nodeId,
                  registrationId: invitation.registrationId,
                  token: invitation.inviteTicket,
                  expiresAt: invitation.expiresAt,
                  admissionIdentity: deviceAdmission!,
                },
              ],
              paired: false,
            },
            dial,
            // Discovery replication/native HTTP have their own tests. This seam keeps
            // this qualification on the real application auth/router/socket adapter.
            ...(publicNetwork
              ? {}
              : {
                  fetcher: async () => {
                    assertActive();
                    return new Response(
                      relayCanonicalBytes(
                        relay!.broker.directory.lookup(invitation.locator, relayEpochNow()),
                      ).slice(),
                    );
                  },
                }),
          }),
        (owner) => {
          connection = owner;
        },
      ),
    );
    assertActive();
    const session = ownedConnection.session;
    phase = "viewer-auth";
    const auth = yield* Effect.promise(() =>
      session.authenticate({
        environmentId: invitation.environmentId,
        operation: "pair",
        credential: invitation.pairingSecret,
      }),
    );
    assertActive();
    assert.equal(auth.role, "owner");
    yield* Effect.promise(async () => {
      assertActive();
      const headers = { authorization: "Bearer " + auth.bearerToken };
      phase = "descriptor";
      const descriptor = await fetchRelayHttp(session, "/.well-known/cafe-code/environment", {
        headers,
      });
      assert.equal(descriptor.status, 200);
      assert.deepEqual(
        await descriptor.json(),
        compiled
          ? { ...testEnvironmentDescriptor, serverVersion: serverPackage.version }
          : testEnvironmentDescriptor,
      );
      assertActive();
      const bytes = new Uint8Array(65_543).map((_, index) => index % 251);
      phase = "file-upload";
      const upload = await fetchRelayHttp(session, "/api/attachments", {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/octet-stream",
          "x-cafe-thread-id": "relay-draft-thread",
          "x-cafe-attachment-name": "relay-file.bin",
        },
        body: new Blob([bytes]),
      });
      assert.equal(upload.status, 201);
      const file = (await upload.json()) as { id: string };
      assertActive();
      phase = "file-download";
      const downloaded = await fetchRelayHttp(session, "/api/attachments/" + file.id, {
        headers,
      });
      assert.equal(downloaded.status, 200);
      assert.deepEqual(new Uint8Array(await downloaded.arrayBuffer()), bytes);
      assertActive();
      phase = "image-upload";
      const image = await fetchRelayHttp(session, "/api/branding/sidebar-image", {
        method: "POST",
        headers: { ...headers, "content-type": "image/png" },
        body: new Blob([tinyPngBytes]),
      });
      assert.equal(image.status, 200);
      const asset = (await image.json()) as { sidebarBrandImage: { url: string } };
      assertActive();
      phase = "image-download";
      const rendered = await fetchRelayHttp(session, asset.sidebarBrandImage.url, { headers });
      assert.equal(rendered.status, 200);
      assert.deepEqual(new Uint8Array(await rendered.arrayBuffer()), tinyPngBytes);
      assertActive();
      phase = "native-route-denial";
      await expect(
        fetchRelayHttp(session, "/api/auth/bootstrap/bearer", { method: "POST", body: "{}" }),
      ).rejects.toMatchObject({ code: "INCOMPLETE" });
    });
    assertActive();
    phase = "request-cancellation";
    const cancellation = new AbortController();
    let cancelledRequest: Promise<void> | undefined;
    yield* Effect.gen(function* () {
      assertActive();
      holdDescriptor = true;
      cancelledRequest = fetchRelayHttp(session, "/.well-known/cafe-code/environment", {
        signal: cancellation.signal,
      }).then(
        () => {
          throw new Error("held-relay-request-completed");
        },
        () => {},
      );
      yield* Deferred.await(descriptorEntered);
      assertActive();
      cancellation.abort();
      yield* Deferred.await(descriptorInterrupted);
      yield* Effect.promise(() => cancelledRequest!);
      assert.isTrue(session.active);
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          holdDescriptor = false;
          cancellation.abort();
          yield* Deferred.succeed(descriptorRelease, undefined);
          const pending = cancelledRequest;
          if (pending) yield* Effect.promise(() => pending);
        }),
      ),
    );
    assertActive();
    phase = "rpc";
    for (const headers of [[], relayRpcHeaders()]) {
      assertActive();
      const rpc = yield* Effect.promise(() =>
        session.open("rpc", { method: "GET", path: "/ws", headers }),
      );
      const mode = readRelayRpcProtocol(yield* Effect.promise(() => rpc.metadata), headers);
      assertActive();
      assert.equal(mode, relayRpcProtocol(headers));
      const protocol = RpcClient.layerProtocolSocket({ retryTransientErrors: false }).pipe(
        Layer.provide(RpcSerialization.layerNdjson),
        Layer.provide(Layer.effect(Socket.Socket, relayEffectSocket(rpc, mode))),
      );
      const result = yield* makeWsRpcClient.pipe(
        Effect.flatMap((client) => client[WS_METHODS.serverGetConfig]({})),
        Effect.provide(protocol),
      );
      assertActive();
      assert.isDefined(result);
      assert.isTrue(session.active);
    }
    if (p2p) {
      assertActive();
      phase = "p2p-status";
      const statusBefore = yield* HttpClient.get("/api/relay", {
        headers: { authorization: "Bearer " + owner },
      });
      const statusBeforeBody = (yield* statusBefore.json) as {
        enabled: boolean;
        p2pEnabled?: boolean;
        p2pAvailable?: boolean;
      };
      assert.equal(statusBeforeBody.enabled, true);
      assert.equal(statusBeforeBody.p2pEnabled, true);
      assert.equal(statusBeforeBody.p2pAvailable, true);

      phase = "p2p-upgrade";
      const signalStream = yield* Effect.promise(() =>
        session.open("rpc", { method: "GET", path: RELAY_P2P_SIGNAL_PATH, headers: [] }),
      );
      const acceptMeta = readRelayCanonical(
        P2pAcceptMetadata,
        relayCanonicalBytes(yield* Effect.promise(() => signalStream.metadata)),
      );
      assert.equal(acceptMeta.protocol, "p2p-v1");
      assert.deepEqual(acceptMeta.stunUrls, ["stun:127.0.0.1:3478"]);

      const viewerNonce = relayOpaque(NodeCrypto.randomBytes(16));
      let answerReceived = false;
      const hostIceCandidates: string[] = [];
      let hostGatherDone = false;
      const answerDone = relayDeferred<void>();
      void readP2pSignals(signalStream, (msg) => {
        if (msg.type === "answer") {
          assert.include(msg.sdp, "a=mid:0");
          answerReceived = true;
          answerDone.resolve();
        } else if (msg.type === "candidate") {
          hostIceCandidates.push(msg.candidate);
        } else if (msg.type === "end") {
          hostGatherDone = true;
        }
      }).catch(() => {});

      yield* Effect.promise(() =>
        writeP2pSignal(signalStream, {
          type: "offer",
          sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\n",
          viewerNonce,
          admissionPublicKey: deviceAdmission!.publicKey,
        }),
      );
      yield* Effect.promise(() => answerDone.promise);
      assert.isTrue(answerReceived);

      yield* Effect.promise(() =>
        writeP2pSignal(signalStream, {
          type: "candidate",
          candidate: "candidate:2 1 udp 2130706431 127.0.0.1 50001 typ host",
          sdpMid: "0",
          sdpMLineIndex: 0,
        }),
      );
      yield* Effect.promise(() => writeP2pSignal(signalStream, { type: "end" }, true));
      yield* Effect.promise(() => p2pMockState!.remoteCandidateDone.promise);
      assert.isAbove(hostIceCandidates.length, 0);
      assert.isTrue(hostGatherDone);
      assert.lengthOf(p2pMockState!.remoteCandidates, 1);

      const directCircuit = new DirectCircuit({
        channel: p2pMockState!.viewerChannel,
        resources: relayResources(),
        networkId: network.networkId,
        offer: {
          locator: invitation.locator,
          registrationId: acceptMeta.directNonce,
          viewerCircuitNonce: viewerNonce,
          admissionPublicKey: deviceAdmission!.publicKey,
          recovery: false,
        },
        direction: "viewer",
      });
      const directSession = yield* Effect.promise(() =>
        ownNative(
          () =>
            RelaySession.open({
              circuit: directCircuit,
              direction: "viewer",
              identity: device!,
              expectedHostKey: invitation.hostPublicKey,
            }),
          (opened) => {
            extraOwners.add(opened);
          },
        ),
      );
      const ticketsReady = relayDeferred<void>();
      directSession.onTickets((tickets) => {
        if (tickets.length > 0) ticketsReady.resolve();
      });
      const directAuth = yield* Effect.promise(() =>
        directSession.authenticate({
          environmentId: invitation.environmentId,
          operation: "resume",
          credential: auth.bearerToken,
        }),
      );
      assert.equal(directAuth.environmentId, invitation.environmentId);
      yield* Effect.promise(() => ticketsReady.promise);
      assert.isAbove(directSession.latestTickets.length, 0);

      // Verify HTTP & RPC traffic works over the upgraded DirectCircuit session.
      const directDescriptor = yield* Effect.promise(() =>
        fetchRelayHttp(directSession, "/.well-known/cafe-code/environment", {
          headers: { authorization: "Bearer " + directAuth.bearerToken },
        }),
      );
      assert.equal(directDescriptor.status, 200);

      const directRpc = yield* Effect.promise(() =>
        directSession.open("rpc", { method: "GET", path: "/ws", headers: [] }),
      );
      const directMode = readRelayRpcProtocol(yield* Effect.promise(() => directRpc.metadata), []);
      const directProtocol = RpcClient.layerProtocolSocket({ retryTransientErrors: false }).pipe(
        Layer.provide(RpcSerialization.layerNdjson),
        Layer.provide(Layer.effect(Socket.Socket, relayEffectSocket(directRpc, directMode))),
      );
      const directConfig = yield* makeWsRpcClient.pipe(
        Effect.flatMap((client) => client[WS_METHODS.serverGetConfig]({})),
        Effect.provide(directProtocol),
      );
      assert.isDefined(directConfig);

      // Verify non-owner client cannot toggle relayP2pEnabled over HTTP or WS.
      phase = "p2p-non-owner-denied";
      const clientIssued = yield* HttpClient.post("/api/relay/invitations", {
        headers: { authorization: "Bearer " + owner },
        body: HttpBody.jsonUnsafe({ networkId: network.networkId, role: "client" }),
      });
      assert.equal(clientIssued.status, 200);
      const clientInviteUrl = (yield* Schema.decodeUnknownEffect(
        Schema.Struct({ url: Schema.String }),
      )(yield* clientIssued.json)).url;
      const clientInvite = parseRelayInvitation(
        clientInviteUrl,
        new Set([viewerOrigin]),
        relayEpochNow(),
      );
      const [clientDevice, clientAdmission] = yield* Effect.promise(() =>
        Promise.all([createRelayIdentity(), createRelayIdentity()]),
      );
      const clientConn = yield* Effect.promise(() =>
        ownNative(
          () =>
            connectRelayViewer({
              lifetime,
              target: {
                network,
                hostPublicKey: clientInvite.hostPublicKey,
                environmentId: clientInvite.environmentId,
                locator: clientInvite.locator,
                preferredNodeId: clientInvite.nodeId,
                deviceIdentity: clientDevice!,
                tickets: [
                  {
                    nodeId: clientInvite.nodeId,
                    registrationId: clientInvite.registrationId,
                    token: clientInvite.inviteTicket,
                    expiresAt: clientInvite.expiresAt,
                    admissionIdentity: clientAdmission!,
                  },
                ],
                paired: false,
              },
              dial,
              fetcher: async () =>
                new Response(
                  relayCanonicalBytes(
                    relay!.broker.directory.lookup(clientInvite.locator, relayEpochNow()),
                  ).slice(),
                ),
            }),
          (ownerObj) => {
            extraOwners.add(ownerObj);
          },
        ),
      );
      const clientAuth = yield* Effect.promise(() =>
        clientConn.session.authenticate({
          environmentId: clientInvite.environmentId,
          operation: "pair",
          credential: clientInvite.pairingSecret,
        }),
      );
      assert.equal(clientAuth.role, "client");

      const deniedHttp = yield* HttpClient.post("/api/relay", {
        headers: { authorization: "Bearer " + clientAuth.bearerToken },
        body: HttpBody.jsonUnsafe({ p2pEnabled: false }),
      });
      assert.equal(deniedHttp.status, 403);

      const clientWs = yield* Effect.promise(() =>
        clientConn.session.open("rpc", { method: "GET", path: "/ws", headers: [] }),
      );
      const clientWsMode = readRelayRpcProtocol(yield* Effect.promise(() => clientWs.metadata), []);
      const clientWsProto = RpcClient.layerProtocolSocket({ retryTransientErrors: false }).pipe(
        Layer.provide(RpcSerialization.layerNdjson),
        Layer.provide(Layer.effect(Socket.Socket, relayEffectSocket(clientWs, clientWsMode))),
      );
      const wsExit = yield* makeWsRpcClient.pipe(
        Effect.flatMap((c) =>
          c[WS_METHODS.serverUpdateSettings]({ patch: { relayP2pEnabled: false } }),
        ),
        Effect.provide(clientWsProto),
        Effect.exit,
      );
      assert.isTrue(wsExit._tag === "Failure");
      assert.equal(relaySettings.relayP2pEnabled, true);
      assert.isTrue(directSession.active);

      // Owner toggles P2P off -> direct session retires while relayed session keeps working.
      phase = "p2p-toggle-off";
      const p2pOffRes = yield* HttpClient.post("/api/relay", {
        headers: { authorization: "Bearer " + owner },
        body: HttpBody.jsonUnsafe({ p2pEnabled: false }),
      });
      assert.equal(p2pOffRes.status, 200);
      assert.equal(relaySettings.relayP2pEnabled, false);
      yield* Effect.promise(() => directSession.closed);
      assert.isFalse(directSession.active);
      assert.isTrue(session.active);

      const relayedAfterP2pOff = yield* Effect.promise(() =>
        fetchRelayHttp(session, "/.well-known/cafe-code/environment", {
          headers: { authorization: "Bearer " + auth.bearerToken },
        }),
      );
      assert.equal(relayedAfterP2pOff.status, 200);

      const rejectedSignal = yield* Effect.promise(() =>
        session.open("rpc", { method: "GET", path: RELAY_P2P_SIGNAL_PATH, headers: [] }),
      );
      const rejectedExit = yield* Effect.exit(Effect.promise(() => rejectedSignal.metadata));
      assert.isTrue(rejectedExit._tag === "Failure");
    }
    if (browser) {
      assertActive();
      phase = "compiled-application";
      yield* Effect.promise(() => closeNative(ownedConnection));
      assertActive();
      const issued = yield* HttpClient.post("/api/relay/invitations", {
        headers: { authorization: "Bearer " + owner },
        body: HttpBody.jsonUnsafe({ networkId: network.networkId, role: "owner" }),
      });
      assert.equal(issued.status, 200);
      const invitation = yield* Schema.decodeUnknownEffect(Schema.Struct({ url: Schema.String }))(
        yield* issued.json,
      );
      assertActive();
      yield* Effect.promise(() => browser.qualify(invitation.url)).pipe(
        Effect.ensuring(
          Effect.promise(() => {
            phase = "browser-close";
            return browser.close();
          }),
        ),
      );
      phase = "backend-close";
    }
    if (selfService) {
      assertActive();
      phase = "toggle-off";
      const disabled = yield* HttpClient.post("/api/relay", {
        headers: { authorization: "Bearer " + owner },
        body: HttpBody.jsonUnsafe({ enabled: false }),
      });
      assert.equal(disabled.status, 200);
      assert.equal(relaySettings.relayEnabled, false);
      assertActive();
      // Off withdraws application admission synchronously; transport close is
      // joined by this fixture's exact runtime before its dependencies retire.
      yield* Effect.promise(() => closeNative(ownedConnection));
      assertActive();
      const unavailable = yield* HttpClient.post("/api/relay/invitations", {
        headers: { authorization: "Bearer " + owner },
        body: HttpBody.jsonUnsafe({ networkId: network.networkId, role: "client" }),
      });
      assert.equal(unavailable.status, 503);
    }
  }).pipe(Effect.provide(makeHttpServerTestLayer().pipe(Layer.provideMerge(NodeServices.layer))));
};

it.live(
  "serves the Cafe router and typed RPC through a pinned encrypted relay with durable auth",
  (test) => qualifyRelayRouter(test),
);
it.live(
  "enables a fresh default host with paid self-service admission and stops it through the owner toggle",
  (test) => qualifyRelayRouter(test, false, false, true),
);
it.live(
  "upgrades a relayed viewer session over WebRTC P2P signaling and enforces relayP2pEnabled",
  (test) => qualifyRelayRouter(test, false, false, true, true),
);
it.live.runIf(process.env.CAFE_RELAY_APP_E2E === "1")(
  "opens the compiled Cafe application through real pairing and encrypted HTTP/RPC",
  (test) => qualifyRelayRouter(test, true),
  60_000,
);
it.live.runIf(process.env.CAFE_RELAY_PUBLIC_E2E === "1")(
  "opens the public Cafe viewer through deployed encrypted relays with isolated application auth",
  (test) => qualifyRelayRouter(test, true, true, true),
  60_000,
);

it.layer(NodeServices.layer)("server router seam", (it) => {
  for (const driver of ["axiom", "codex"]) {
    it.effect(
      `routes ${driver} login through the backend snapshot owner with actual daemon inventory`,
      () =>
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make(driver);
          let loginCalls = 0;
          let inventoryReads = 0;
          yield* buildAppUnderTest({
            layers: {
              providerRegistry: {
                loginProvider: (input, sessions) =>
                  Effect.gen(function* () {
                    assert.equal(input.instanceId, instanceId);
                    assert.deepEqual(yield* sessions, []);
                    loginCalls++;
                    return {
                      instanceId,
                      provider: ProviderDriverKind.make(driver),
                      command: "fixture sign-in",
                      message: "Fixture browser opened",
                      outcome: "started" as const,
                    };
                  }),
              },
              providerService: {
                loginProvider: () =>
                  Effect.die("Login must not refresh the daemon's separate snapshot"),
                // A stray session left on this account by a provider switch is
                // omitted here, so the sign-in guard may not rely on it.
                listSessions: () => Effect.die("Login must read every live session"),
                listAllLiveSessions: () =>
                  Effect.sync(() => {
                    inventoryReads++;
                    return [];
                  }),
              },
            },
          });
          const wsUrl = yield* getWsServerUrl("/ws");
          const result = yield* Effect.scoped(
            withWsRpcClient(wsUrl, (client) =>
              client[WS_METHODS.serverLoginProvider]({ instanceId }),
            ),
          );
          assert.equal(result.outcome, "started");
          assert.equal(loginCalls, 1);
          assert.equal(inventoryReads, 1);
        }).pipe(Effect.provide(makeHttpServerTestLayer())),
    );
  }

  it.effect("requires an authenticated owner session for POST /mcp", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const response = yield* HttpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: HttpBody.jsonUnsafe({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "server-test", version: "1.0.0" },
          },
        }),
      });

      assert.equal(response.status, 401);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("rejects valid legacy installer credentials while preserving normal owner access", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();
      const issuer = readProviderMcpCredentialIssuer();
      assert.ok(issuer);
      const credential = yield* issuer.issue({
        subject: "cafe-mcp-local-bridge",
        role: "owner",
        method: "bearer-session-token",
      });
      const response = yield* HttpClient.post("/mcp", {
        headers: {
          authorization: `Bearer ${credential.token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: HttpBody.jsonUnsafe({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(response.status, 403);
      yield* issuer.revoke(credential.sessionId);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("serves the authenticated stateless Cafe Code MCP endpoint", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();
      const bearerToken = yield* getAuthenticatedBearerSessionToken();

      const response = yield* HttpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${bearerToken}`,
          "content-type": "application/json",
        },
        body: HttpBody.jsonUnsafe({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "server-test", version: "1.0.0" },
          },
        }),
      });
      const body = (yield* response.json) as {
        readonly result?: { readonly serverInfo?: { readonly name?: string } };
      };

      assert.equal(response.status, 200);
      assert.equal(body.result?.serverInfo?.name, "cafe-code");

      // Stateless mode creates a fresh transport for every authenticated
      // request, so verify a real follow-up MCP operation does not depend on
      // in-memory initialization state from the first request.
      const toolsResponse = yield* HttpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${bearerToken}`,
          "content-type": "application/json",
          "mcp-protocol-version": "2025-06-18",
        },
        body: HttpBody.jsonUnsafe({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        }),
      });
      const toolsBody = (yield* toolsResponse.json) as {
        readonly result?: { readonly tools?: ReadonlyArray<{ readonly name?: string }> };
      };

      assert.equal(toolsResponse.status, 200);
      assert.equal(
        toolsBody.result?.tools?.some((tool) => tool.name === "send_message"),
        true,
      );
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("blocks the next MCP request when disabled without restarting the server", () =>
    Effect.gen(function* () {
      let enabled = true;
      yield* buildAppUnderTest({
        layers: {
          serverSettings: {
            getSettings: Effect.sync(() => ({ ...DEFAULT_SERVER_SETTINGS, mcpEnabled: enabled })),
          },
        },
      });
      const token = yield* getAuthenticatedBearerSessionToken();
      const request = () =>
        HttpClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "mcp-protocol-version": "2025-06-18",
          },
          body: HttpBody.jsonUnsafe({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
      assert.equal((yield* request()).status, 200);
      enabled = false;
      const blocked = yield* request();
      assert.equal(blocked.status, 403);
      assert.deepEqual(yield* blocked.json, { error: "Cafe Code MCP is off." });
      enabled = true;
      assert.equal((yield* request()).status, 200);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  const debugRendererFixture = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-rebuild-" });
    const assets = path.join(staticDir, "assets");
    yield* fs.makeDirectory(assets);
    const config = { dataProfile: "debug", staticDir, devUrl: undefined } as const;
    const shell = '<script type="module" src="/assets/chat-original.js"></script>';
    const pdf = "export default 'original viewer'";
    const worker = "self.name = 'original worker'";
    const files = [
      ["index.html", shell],
      ["assets/chat-original.js", "import('./ChatFilePdf-original.js')"],
      ["assets/ChatFilePdf-original.js", pdf],
      ["assets/pdf.worker-original.mjs", worker],
    ] as const;
    for (const [file, contents] of files)
      yield* fs.writeFileString(path.join(staticDir, file), contents);
    const manifest = relayCanonicalBytes({
      version: 1,
      applicationVersion: "1.0.0",
      files: files.map(([file, text]) => {
        const bytes = Buffer.from(text);
        return { file, bytes: bytes.length, sha256: rendererDigest(bytes) };
      }),
    });
    yield* fs.writeFile(path.join(staticDir, RELAY_VIEWER_MANIFEST), manifest);
    const pdfPath = path.join(assets, "ChatFilePdf-original.js");
    return { config, buildDigest: rendererDigest(manifest), shell, assets, pdf, pdfPath, worker };
  });

  it.effect("pins only the verified Debug build and releases it with its owning scope", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { config, buildDigest, pdfPath, pdf } = yield* debugRendererFixture;
      const retired = yield* Effect.scoped(pinDebugRenderer(config, buildDigest));
      assert.isDefined(retired);
      assert.isFalse(yield* fs.exists(retired));
      assert.isUndefined(
        yield* pinDebugRenderer({ ...config, dataProfile: "production" }, buildDigest),
      );
      assert.isUndefined(
        yield* pinDebugRenderer(
          { ...config, devUrl: new URL("http://localhost:5733") },
          buildDigest,
        ),
      );
      const wrongBuild = yield* Effect.flip(pinDebugRenderer(config, "0".repeat(64)));
      assert.equal(wrongBuild._tag, "DebugRendererBuildError");
      // Same length, same path, different bytes. Never publish this file
      // alongside the original shell even if a rebuild races startup.
      yield* fs.writeFileString(pdfPath, "x".repeat(pdf.length));
      const mixed = yield* Effect.flip(pinDebugRenderer(config, buildDigest));
      assert.equal(mixed._tag, "DebugRendererBuildError");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the Debug shell and lazy PDF assets together across a desktop rebuild", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { config, buildDigest, shell, assets, pdf, pdfPath, worker } =
        yield* debugRendererFixture;
      const { staticDir } = config;
      yield* fs.writeFile(pdfPath + ".gz", gzipSync(pdf));
      yield* fs.writeFile(pdfPath + ".br", brotliCompressSync("wrong viewer"));

      const debugRendererDir = yield* pinDebugRenderer(config, buildDigest);
      assert.isDefined(debugRendererDir);
      assert.isFalse(
        yield* fs.exists(path.join(debugRendererDir, "assets/ChatFilePdf-original.js.br")),
      );
      assert.isTrue(
        yield* fs.exists(path.join(debugRendererDir, "assets/ChatFilePdf-original.js.gz")),
      );
      yield* buildAppUnderTest({ config: { ...config, debugRendererDir } });
      assert.equal(yield* (yield* HttpClient.get("/")).text, shell);

      // Vite and tsdown clean their output. The first PDF click can be hours
      // later, when the old module, worker and index are no longer on disk.
      yield* fs.remove(staticDir, { recursive: true });
      const firstClick = yield* HttpClient.get("/assets/ChatFilePdf-original.js", {
        headers: { "accept-encoding": "identity" },
      });
      assert.equal(firstClick.status, 200);
      assert.include(firstClick.headers["content-type"] ?? "", "javascript");
      assert.equal(yield* firstClick.text, pdf);
      yield* fs.makeDirectory(assets, { recursive: true });
      yield* fs.writeFileString(path.join(staticDir, "index.html"), "replacement shell");
      yield* fs.writeFileString(path.join(assets, "ChatFilePdf-new.js"), "other generation");
      yield* fs.writeFileString(path.join(assets, "pdf.worker-original.mjs"), "replacement");
      assert.equal(yield* (yield* HttpClient.get("/assets/pdf.worker-original.mjs")).text, worker);
      for (const url of ["/", "/index.html", "/chat/example"]) {
        assert.equal(yield* (yield* HttpClient.get(url)).text, shell);
      }
      for (const url of ["/assets/ChatFilePdf-new.js", "/assets//ChatFilePdf-new.js"]) {
        const other = yield* HttpClient.get(url);
        assert.equal(other.status, 404);
        assert.equal(other.headers["cache-control"], "no-store");
      }
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "serves static index, compressed sidecars, raw fallback, uncached HTML/404s, and PWA control files",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const staticDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-router-static-",
        });
        const indexPath = path.join(staticDir, "index.html");
        yield* fileSystem.writeFileString(indexPath, "<html>router-static-ok</html>");
        yield* fileSystem.writeFile(
          `${indexPath}.br`,
          brotliCompressSync(Buffer.from("<html>router-static-ok</html>")),
        );

        const assetsDir = path.join(staticDir, "assets");
        yield* fileSystem.makeDirectory(assetsDir, { recursive: true });
        const jsPath = path.join(assetsDir, "app-test.js");
        yield* fileSystem.writeFileString(jsPath, "console.log('raw');");
        yield* fileSystem.writeFile(
          `${jsPath}.br`,
          brotliCompressSync(Buffer.from("console.log('brotli');"), {
            params: {
              [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY,
            },
          }),
        );
        yield* fileSystem.writeFile(`${jsPath}.gz`, gzipSync(Buffer.from("console.log('gzip');")));

        const cssPath = path.join(assetsDir, "app-test.css");
        yield* fileSystem.writeFileString(cssPath, "body { color: red; }");
        yield* fileSystem.writeFile(
          `${cssPath}.br`,
          brotliCompressSync(Buffer.from("body { color: blue; }")),
        );
        yield* fileSystem.writeFile(`${cssPath}.gz`, gzipSync(Buffer.from("body { color: red; }")));

        yield* fileSystem.writeFileString(path.join(assetsDir, "app-raw.js"), "raw-ok");
        // A directory with a module-looking name is not an admissible asset.
        yield* fileSystem.makeDirectory(path.join(assetsDir, "not-a-module.js"));
        yield* fileSystem.makeDirectory(path.join(assetsDir, "existing-directory"));

        yield* fileSystem.writeFileString(
          path.join(staticDir, "sw.js"),
          "self.addEventListener('fetch', () => {});",
        );
        yield* fileSystem.writeFileString(
          path.join(staticDir, "manifest.webmanifest"),
          '{"name":"Cafe Code","start_url":"/","display":"standalone"}',
        );

        yield* buildAppUnderTest({ config: { staticDir } });

        const rootResponse = yield* HttpClient.get("/");
        assert.equal(rootResponse.status, 200);
        assert.include(yield* rootResponse.text, "router-static-ok");

        const brUrl = yield* getHttpServerUrl("/assets/app-test.js");
        const brResponse = yield* Effect.promise(() =>
          fetch(brUrl, { headers: { "accept-encoding": "gzip, br" } }),
        );
        assert.equal(brResponse.status, 200);
        assert.equal(brResponse.headers.get("content-encoding"), "br");
        assert.equal(brResponse.headers.get("vary"), "Accept-Encoding");
        assert.equal(
          brResponse.headers.get("cache-control"),
          "public, max-age=31536000, immutable",
        );
        assert.include(brResponse.headers.get("content-type") ?? "", "javascript");

        const gzipUrl = yield* getHttpServerUrl("/assets/app-test.css");
        const gzipResponse = yield* Effect.promise(() =>
          fetch(gzipUrl, { headers: { "accept-encoding": "gzip" } }),
        );
        assert.equal(gzipResponse.status, 200);
        assert.equal(gzipResponse.headers.get("content-encoding"), "gzip");
        assert.equal(gzipResponse.headers.get("vary"), "Accept-Encoding");
        assert.equal(
          gzipResponse.headers.get("cache-control"),
          "public, max-age=31536000, immutable",
        );
        assert.include(gzipResponse.headers.get("content-type") ?? "", "text/css");

        const rawUrl = yield* getHttpServerUrl("/assets/app-raw.js");
        const rawResponse = yield* Effect.promise(() =>
          fetch(rawUrl, { headers: { "accept-encoding": "br;q=0, gzip;q=0" } }),
        );
        assert.equal(rawResponse.status, 200);
        assert.equal(rawResponse.headers.get("content-encoding"), null);
        assert.equal(rawResponse.headers.get("vary"), "Accept-Encoding");
        assert.equal(
          rawResponse.headers.get("cache-control"),
          "public, max-age=31536000, immutable",
        );
        assert.equal(yield* Effect.promise(() => rawResponse.text()), "raw-ok");

        // Deep application routes, including routes whose final segment contains a dot,
        // still resolve to the uncached, compression-aware app entrypoint.
        for (const requestPath of ["/", "/deep/link", "/deep/link/with.dots"]) {
          const url = yield* getHttpServerUrl(requestPath);
          const response = yield* Effect.promise(() =>
            fetch(url, { headers: { "accept-encoding": "br" } }),
          );

          assert.equal(response.status, 200, requestPath);
          assert.equal(response.headers.get("content-encoding"), "br", requestPath);
          assert.equal(response.headers.get("cache-control"), "no-store", requestPath);
          assert.equal(response.headers.get("vary"), "Accept-Encoding", requestPath);
          assert.include(response.headers.get("content-type") ?? "", "text/html", requestPath);
          assert.equal(
            yield* Effect.promise(() => response.text()),
            "<html>router-static-ok</html>",
          );
        }

        // The assets namespace rejects missing paths and directories instead of falling back to HTML.
        for (const requestPath of [
          "/assets/SubagentDetailView-retired.js",
          "/assets/retired.css",
          "/assets/missing",
          "/assets/not-a-module.js",
          "/assets/existing-directory",
          "/assets/existing-directory/",
          "/assets",
          "/assets/",
        ]) {
          const url = yield* getHttpServerUrl(requestPath);
          const response = yield* Effect.promise(() =>
            fetch(url, { headers: { "accept-encoding": "br, gzip" } }),
          );

          assert.equal(response.status, 404, requestPath);
          assert.equal(response.headers.get("cache-control"), "no-store", requestPath);
          assert.equal(response.headers.get("content-encoding"), null, requestPath);
          assert.include(response.headers.get("content-type") ?? "", "text/plain", requestPath);
          assert.equal(yield* Effect.promise(() => response.text()), "Not Found", requestPath);
        }

        const serverUrl = yield* getHttpServerUrl();
        const serviceWorkerResponse = yield* Effect.promise(() => fetch(`${serverUrl}/sw.js`));
        const manifestResponse = yield* Effect.promise(() =>
          fetch(`${serverUrl}/manifest.webmanifest`),
        );
        const serviceWorkerBody = yield* Effect.promise(() => serviceWorkerResponse.text());
        const manifestBody = yield* Effect.promise(() => manifestResponse.text());

        assert.equal(serviceWorkerResponse.status, 200, serviceWorkerBody);
        assert.equal(serviceWorkerBody, "self.addEventListener('fetch', () => {});");
        assert.equal(serviceWorkerResponse.headers.get("cache-control"), "no-cache");
        assert.include(serviceWorkerResponse.headers.get("content-type") ?? "", "javascript");
        assert.equal(manifestResponse.status, 200, manifestBody);
        assert.deepEqual(decodeJsonText(manifestBody), {
          name: "Cafe Code",
          start_url: "/",
          display: "standalone",
        });
        assert.equal(manifestResponse.headers.get("cache-control"), "no-cache");
        assert.include(manifestResponse.headers.get("content-type") ?? "", "manifest+json");
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "uses private custom artwork from the first shell through Android install metadata",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const staticDir = yield* fs.makeTempDirectoryScoped({
          prefix: "cafe-custom-web-branding-",
        });
        const sourceHtml = yield* fs.readFileString(
          fileURLToPath(new URL("../../web/index.html", import.meta.url)),
        );
        yield* fs.writeFileString(path.join(staticDir, "index.html"), sourceHtml);
        yield* fs.writeFile(
          path.join(staticDir, "index.html.br"),
          brotliCompressSync(Buffer.from("stale bundled artwork")),
        );
        for (const locale of ["en", "ja", "ko"] as const) {
          const basename =
            locale === "en" ? "manifest.webmanifest" : `manifest.${locale}.webmanifest`;
          const source = yield* fs.readFileString(
            fileURLToPath(new URL(`../../web/public/${basename}`, import.meta.url)),
          );
          yield* fs.writeFileString(path.join(staticDir, basename), source);
          yield* fs.writeFile(
            path.join(staticDir, `${basename}.br`),
            brotliCompressSync(Buffer.from("stale manifest")),
          );
        }
        let settings: ClientSettings = DEFAULT_CLIENT_SETTINGS;
        yield* buildAppUnderTest({
          config: { staticDir },
          layers: { clientSettings: { getSettings: Effect.sync(() => settings) } },
        });
        const cookie = yield* getAuthenticatedSessionCookieHeader();
        const imageBytes = yield* fs.readFile(
          fileURLToPath(
            new URL("../../web/public/app-branding/neutral-v1/favicon-32.png", import.meta.url),
          ),
        );
        const upload = yield* HttpClient.post("/api/branding/sidebar-image", {
          headers: { cookie, "content-type": "image/png" },
          body: HttpBody.uint8Array(imageBytes, "image/png"),
        });
        assert.equal(upload.status, 200);
        const asset = ((yield* upload.json) as { sidebarBrandImage: SidebarBrandImageAsset })
          .sidebarBrandImage;
        settings = {
          ...settings,
          showSidebarMascot: true,
          sidebarImageSource: "custom",
          sidebarBrandImage: asset,
        };
        const branding = `custom:${asset.id}` as const;

        const anonymous = yield* HttpClient.get("/");
        const anonymousHtml = yield* anonymous.text;
        assert.include(anonymousHtml, 'content="neutral"');
        assert.isFalse(anonymousHtml.includes(asset.id));
        const shell = yield* HttpClient.get("/deep/link", {
          headers: { cookie, "accept-encoding": "br" },
        });
        const html = yield* shell.text;
        assert.equal(shell.status, 200);
        assert.equal(getHeader(shell.headers, "cache-control"), "no-store");
        assert.equal(getHeader(shell.headers, "content-encoding"), undefined);
        assert.equal(getHeader(shell.headers, "vary"), "Cookie, Authorization, Accept-Encoding");
        assert.include(html, `content="${branding}"`);
        assert.include(html, `src="${webAppIconUrl(branding, "touch-180")}"`);
        assert.include(html, `href="${webAppManifestHref("en", branding)}"`);

        for (const locale of ["en", "ja", "ko"] as const) {
          const response = yield* HttpClient.get(webAppManifestHref(locale, branding), {
            headers: { cookie, "accept-encoding": "br" },
          });
          const body = (yield* response.json) as {
            id: string;
            start_url: string;
            scope: string;
            lang: string;
            icons: Array<{ src: string; sizes: string; purpose: string }>;
          };
          assert.equal(response.status, 200);
          assert.equal(body.id, "/");
          assert.equal(body.start_url, "/");
          assert.equal(body.scope, "/");
          assert.equal(body.lang, locale);
          assert.equal(getHeader(response.headers, "cache-control"), "private, no-cache");
          assert.equal(getHeader(response.headers, "content-encoding"), undefined);
          assert.equal(body.icons.length, 3);
          for (const icon of body.icons) {
            assert.isTrue(icon.src.startsWith("data:image/png;base64,"));
            const pixels = parseImageHeader(
              Buffer.from(icon.src.slice("data:image/png;base64,".length), "base64"),
            );
            assert.equal(`${pixels?.width}x${pixels?.height}`, icon.sizes);
          }
          assert.equal(body.icons[2]?.purpose, "maskable");
        }
        const anonymousManifest = yield* HttpClient.get(webAppManifestHref("en", branding));
        const anonymousManifestText = yield* anonymousManifest.text;
        assert.include(anonymousManifestText, "/app-branding/neutral-v1/app-192.png");
        assert.isFalse(anonymousManifestText.includes("data:image"));
        assert.isFalse(anonymousManifestText.includes(asset.id));

        const iconPath = webAppIconUrl(branding, "app-192");
        const unauthorized = yield* HttpClient.get(iconPath);
        assert.equal(unauthorized.status, 401);
        const icon = yield* HttpClient.get(iconPath, { headers: { cookie } });
        assert.equal(icon.status, 200);
        assert.equal(
          getHeader(icon.headers, "cache-control"),
          "private, max-age=31536000, immutable",
        );
        assert.equal(getHeader(icon.headers, "vary"), "Cookie, Authorization");
        assert.deepEqual(parseImageHeader(new Uint8Array(yield* icon.arrayBuffer)), {
          mimeType: "image/png",
          width: 192,
          height: 192,
        });
        settings = { ...settings, showSidebarMascot: false };
        const retired = yield* HttpClient.get(iconPath, { headers: { cookie } });
        assert.equal(retired.status, 404);
        const hidden = yield* HttpClient.get("/", { headers: { cookie } });
        const hiddenHtml = yield* hidden.text;
        assert.include(hiddenHtml, 'content="neutral"');
        assert.isFalse(hiddenHtml.includes(asset.id));
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("redirects to dev URL when configured", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: { devUrl: new URL("http://127.0.0.1:5173") },
      });

      const url = yield* getHttpServerUrl("/foo/bar?token=test-token");
      const response = yield* Effect.promise(() => fetch(url, { redirect: "manual" }));

      assert.equal(response.status, 302);
      assert.equal(
        response.headers.get("location"),
        "http://127.0.0.1:5173/foo/bar?token=test-token",
      );
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("serves project favicon requests before the dev URL redirect", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const projectDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-router-project-favicon-",
      });
      yield* fileSystem.writeFileString(
        path.join(projectDir, "favicon.svg"),
        "<svg>router-project-favicon</svg>",
      );

      yield* buildAppUnderTest({
        config: { devUrl: new URL("http://127.0.0.1:5173") },
      });

      const response = yield* HttpClient.get(
        `/api/project-favicon?cwd=${encodeURIComponent(projectDir)}`,
        {
          headers: {
            cookie: yield* getAuthenticatedSessionCookieHeader(),
            connection: "close",
          },
        },
      );

      assert.equal(response.status, 200);
      assert.equal(yield* response.text, "<svg>router-project-favicon</svg>");
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("serves the fallback project favicon when no icon exists", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const projectDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-router-project-favicon-fallback-",
      });

      yield* buildAppUnderTest({
        config: { devUrl: new URL("http://127.0.0.1:5173") },
      });

      const response = yield* HttpClient.get(
        `/api/project-favicon?cwd=${encodeURIComponent(projectDir)}`,
        {
          headers: {
            cookie: yield* getAuthenticatedSessionCookieHeader(),
          },
        },
      );

      assert.equal(response.status, 200);
      assert.include(yield* response.text, 'data-fallback="project-favicon"');
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "enforces symlink boundaries on /api/project-favicon and restricts client sessions to known workspaces",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const expectedCsp = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

        const outsideDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cafe-favicon-outside-",
        });
        const outsideSecret = path.join(outsideDir, "secret.svg");
        yield* fileSystem.writeFileString(outsideSecret, "<svg>outside-secret</svg>");

        const escapedLinkProject = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cafe-favicon-escaped-",
        });
        yield* fileSystem.symlink(outsideSecret, path.join(escapedLinkProject, "favicon.svg"));

        const internalLinkProject = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cafe-favicon-internal-",
        });
        yield* fileSystem.makeDirectory(path.join(internalLinkProject, "assets"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(internalLinkProject, "assets", "brand.svg"),
          "<svg>internal-link-icon</svg>",
        );
        yield* fileSystem.symlink(
          path.join(internalLinkProject, "assets", "brand.svg"),
          path.join(internalLinkProject, "favicon.svg"),
        );

        const symlinkHolder = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cafe-favicon-holder-",
        });
        const linkedProjectPath = path.join(symlinkHolder, "linked-project");
        yield* fileSystem.symlink(internalLinkProject, linkedProjectPath);

        const unregisteredDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cafe-favicon-unregistered-",
        });
        yield* fileSystem.writeFileString(
          path.join(unregisteredDir, "favicon.svg"),
          "<svg>owner-only-unregistered</svg>",
        );

        const sql = yield* SqlClient.SqlClient;
        yield* buildAppUnderTest({
          config: { host: "0.0.0.0" },
          layers: {
            sqlClient: sql,
          },
        });

        yield* sql`
          INSERT INTO projection_projects (
            project_id,
            title,
            workspace_root,
            additional_workspace_roots_json,
            scripts_json,
            created_at,
            updated_at
          )
          VALUES (
            'proj-favicon-known',
            'Known Project',
            ${internalLinkProject},
            '[]',
            '[]',
            '2026-10-03T00:00:00.000Z',
            '2026-10-03T00:00:00.000Z'
          )
        `;

        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie },
        });
        assert.equal(pairingResponse.status, 200);
        const pairingBody = (yield* pairingResponse.json) as { readonly credential: string };
        const clientCookie = yield* getAuthenticatedSessionCookieHeader(pairingBody.credential);

        // Symlink pointing outside the project is refused even for an owner.
        const escapedResp = yield* HttpClient.get(
          `/api/project-favicon?cwd=${encodeURIComponent(escapedLinkProject)}`,
          { headers: { cookie: ownerCookie } },
        );
        assert.equal(escapedResp.status, 200);
        assert.include(yield* escapedResp.text, 'data-fallback="project-favicon"');
        assert.equal(escapedResp.headers["content-security-policy"], expectedCsp);

        // Symlink staying inside a known project works for a client, including via symlinked cwd.
        const knownClientResp = yield* HttpClient.get(
          `/api/project-favicon?cwd=${encodeURIComponent(linkedProjectPath)}`,
          { headers: { cookie: clientCookie } },
        );
        assert.equal(knownClientResp.status, 200);
        assert.equal(knownClientResp.headers["content-type"], "image/svg+xml");
        assert.equal(knownClientResp.headers["content-security-policy"], expectedCsp);
        assert.equal(yield* knownClientResp.text, "<svg>internal-link-icon</svg>");

        // Unknown folder requested by a client returns the fallback icon without leaking existence.
        const unknownClientResp = yield* HttpClient.get(
          `/api/project-favicon?cwd=${encodeURIComponent(unregisteredDir)}`,
          { headers: { cookie: clientCookie } },
        );
        assert.equal(unknownClientResp.status, 200);
        assert.equal(unknownClientResp.headers["content-type"], "image/svg+xml");
        assert.equal(unknownClientResp.headers["content-security-policy"], expectedCsp);
        assert.include(yield* unknownClientResp.text, 'data-fallback="project-favicon"');

        // The same unknown folder works for an owner session.
        const unknownOwnerResp = yield* HttpClient.get(
          `/api/project-favicon?cwd=${encodeURIComponent(unregisteredDir)}`,
          { headers: { cookie: ownerCookie } },
        );
        assert.equal(unknownOwnerResp.status, 200);
        assert.equal(unknownOwnerResp.headers["content-type"], "image/svg+xml");
        assert.equal(yield* unknownOwnerResp.text, "<svg>owner-only-unregistered</svg>");
      }).pipe(Effect.provide(Layer.merge(makeHttpServerTestLayer(), SqlitePersistenceTest))),
  );

  it.effect(
    "sandboxes project favicon responses, blocks non-image targets, and preserves image types",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const expectedCsp = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

        const svgDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-router-project-favicon-svg-",
        });
        const scriptedSvg =
          '<svg xmlns="http://www.w3.org/2000/svg"><style>path{fill:red}</style><script>alert(1)</script></svg>';
        yield* fileSystem.writeFileString(path.join(svgDir, "favicon.svg"), scriptedSvg);

        const htmlDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-router-project-favicon-html-",
        });
        yield* fileSystem.writeFileString(
          path.join(htmlDir, "index.html"),
          '<link rel="icon" href="/evil.html">',
        );
        yield* fileSystem.writeFileString(
          path.join(htmlDir, "evil.html"),
          "<!doctype html><script>alert(1)</script>",
        );

        const pngDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-router-project-favicon-png-",
        });
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        yield* fileSystem.writeFile(path.join(pngDir, "favicon.png"), pngBytes);

        const icoDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-router-project-favicon-ico-",
        });
        yield* fileSystem.writeFile(
          path.join(icoDir, "favicon.ico"),
          new Uint8Array([0x00, 0x00, 0x01, 0x00]),
        );

        const formatFixtures = [
          { ext: ".jpg", mime: "image/jpeg", bytes: new Uint8Array([0xff, 0xd8, 0xff]) },
          { ext: ".webp", mime: "image/webp", bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46]) },
          { ext: ".gif", mime: "image/gif", bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38]) },
        ] as const;
        const formatDirs: Array<{ readonly dir: string; readonly mime: string }> = [];
        for (const fixture of formatFixtures) {
          const dir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: `t3-router-project-favicon-${fixture.ext.slice(1)}-`,
          });
          yield* fileSystem.writeFileString(
            path.join(dir, "index.html"),
            `<link rel="icon" href="/icon${fixture.ext}">`,
          );
          yield* fileSystem.writeFile(path.join(dir, `icon${fixture.ext}`), fixture.bytes);
          formatDirs.push({ dir, mime: fixture.mime });
        }

        const emptyDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-router-project-favicon-empty-",
        });

        yield* buildAppUnderTest();
        const cookie = yield* getAuthenticatedSessionCookieHeader();

        const svgResponse = yield* HttpClient.get(
          `/api/project-favicon?cwd=${encodeURIComponent(svgDir)}`,
          { headers: { cookie } },
        );
        assert.equal(svgResponse.status, 200);
        assert.equal(svgResponse.headers["content-type"], "image/svg+xml");
        assert.equal(svgResponse.headers["x-content-type-options"], "nosniff");
        assert.equal(svgResponse.headers["content-security-policy"], expectedCsp);
        assert.equal(svgResponse.headers["cache-control"], "public, max-age=3600");
        assert.equal(yield* svgResponse.text, scriptedSvg);

        const htmlResponse = yield* HttpClient.get(
          `/api/project-favicon?cwd=${encodeURIComponent(htmlDir)}`,
          { headers: { cookie } },
        );
        assert.equal(htmlResponse.status, 200);
        assert.equal(htmlResponse.headers["content-type"], "image/svg+xml");
        assert.equal(htmlResponse.headers["x-content-type-options"], "nosniff");
        assert.equal(htmlResponse.headers["content-security-policy"], expectedCsp);
        assert.equal(htmlResponse.headers["cache-control"], "public, max-age=3600");
        const htmlBody = yield* htmlResponse.text;
        assert.include(htmlBody, 'data-fallback="project-favicon"');
        assert.notInclude(htmlBody, "<script>");

        const pngResponse = yield* HttpClient.get(
          `/api/project-favicon?cwd=${encodeURIComponent(pngDir)}`,
          { headers: { cookie } },
        );
        assert.equal(pngResponse.status, 200);
        assert.equal(pngResponse.headers["content-type"], "image/png");
        assert.equal(pngResponse.headers["x-content-type-options"], "nosniff");
        assert.equal(pngResponse.headers["content-security-policy"], expectedCsp);
        assert.equal(pngResponse.headers["cache-control"], "public, max-age=3600");
        assert.deepEqual(new Uint8Array(yield* pngResponse.arrayBuffer), pngBytes);

        const icoResponse = yield* HttpClient.get(
          `/api/project-favicon?cwd=${encodeURIComponent(icoDir)}`,
          { headers: { cookie } },
        );
        assert.equal(icoResponse.status, 200);
        assert.equal(icoResponse.headers["content-type"], "image/x-icon");
        assert.equal(icoResponse.headers["x-content-type-options"], "nosniff");
        assert.equal(icoResponse.headers["content-security-policy"], expectedCsp);

        for (const { dir, mime } of formatDirs) {
          const response = yield* HttpClient.get(
            `/api/project-favicon?cwd=${encodeURIComponent(dir)}`,
            { headers: { cookie } },
          );
          assert.equal(response.status, 200);
          assert.equal(response.headers["content-type"], mime);
          assert.equal(response.headers["x-content-type-options"], "nosniff");
          assert.equal(response.headers["content-security-policy"], expectedCsp);
          assert.equal(response.headers["cache-control"], "public, max-age=3600");
        }

        const fallbackResponse = yield* HttpClient.get(
          `/api/project-favicon?cwd=${encodeURIComponent(emptyDir)}`,
          { headers: { cookie } },
        );
        assert.equal(fallbackResponse.status, 200);
        assert.equal(fallbackResponse.headers["content-type"], "image/svg+xml");
        assert.equal(fallbackResponse.headers["x-content-type-options"], "nosniff");
        assert.equal(fallbackResponse.headers["content-security-policy"], expectedCsp);

        const missingCwdResponse = yield* HttpClient.get("/api/project-favicon", {
          headers: { cookie },
        });
        assert.equal(missingCwdResponse.status, 400);
        assert.equal(missingCwdResponse.headers["x-content-type-options"], "nosniff");
        assert.equal(missingCwdResponse.headers["content-security-policy"], expectedCsp);

        const unauthenticatedResponse = yield* HttpClient.get(
          `/api/project-favicon?cwd=${encodeURIComponent(pngDir)}`,
        );
        assert.equal(unauthenticatedResponse.status, 401);
        assert.equal(unauthenticatedResponse.headers["x-content-type-options"], "nosniff");
        assert.equal(unauthenticatedResponse.headers["content-security-policy"], expectedCsp);
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("serves the public environment descriptor without requiring auth", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const url = yield* getHttpServerUrl("/.well-known/cafe-code/environment");
      const response = yield* Effect.promise(() => fetch(url));
      const body = (yield* Effect.promise(() =>
        response.json(),
      )) as typeof testEnvironmentDescriptor;

      assert.equal(response.status, 200);
      assert.isNull(response.headers.get(BACKEND_READINESS_PROOF_HEADER));
      assert.deepEqual(body, testEnvironmentDescriptor);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("includes CORS headers on public environment descriptor responses", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const url = yield* getHttpServerUrl("/.well-known/cafe-code/environment");
      const response = yield* Effect.promise(() =>
        fetch(url, {
          headers: {
            origin: crossOriginClientOrigin,
          },
        }),
      );
      const body = (yield* Effect.promise(() =>
        response.json(),
      )) as typeof testEnvironmentDescriptor;

      assert.equal(response.status, 200);
      assertBrowserApiCorsHeaders(response.headers);
      assert.deepEqual(body, testEnvironmentDescriptor);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "proves exact desktop child readiness without changing or disclosing the public descriptor",
    () =>
      Effect.gen(function* () {
        const desktopReadinessToken = "ab".repeat(32);
        yield* buildAppUnderTest({ config: { desktopReadinessToken } });
        const url = yield* getHttpServerUrl("/.well-known/cafe-code/environment");
        const proofs: string[] = [];
        for (const challenge of ["cd".repeat(32), "ef".repeat(32)]) {
          const response = yield* Effect.promise(() =>
            fetch(url, {
              headers: {
                origin: crossOriginClientOrigin,
                [BACKEND_READINESS_CHALLENGE_HEADER]: challenge,
              },
            }),
          );
          const proof = response.headers.get(BACKEND_READINESS_PROOF_HEADER);
          const expected = NodeCrypto.createHmac(
            "sha256",
            Buffer.from(desktopReadinessToken, "hex"),
          )
            .update("cafecode.backend-readiness.v1\0", "utf8")
            .update(challenge, "ascii")
            .digest("hex");
          assert.equal(response.status, 200);
          assert.equal(proof, expected);
          assert.notEqual(proof, desktopReadinessToken);
          assertBrowserApiCorsHeaders(response.headers);
          assert.isNull(response.headers.get("access-control-expose-headers"));
          assert.notInclude(
            response.headers.get("access-control-allow-headers") ?? "",
            BACKEND_READINESS_CHALLENGE_HEADER,
          );
          assert.deepEqual(yield* Effect.promise(() => response.json()), testEnvironmentDescriptor);
          proofs.push(expected);
        }
        assert.notEqual(proofs[0], proofs[1]);
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("omits readiness proof for absent or malformed desktop challenges", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({ config: { desktopReadinessToken: "ab".repeat(32) } });
      const url = yield* getHttpServerUrl("/.well-known/cafe-code/environment");
      for (const challenge of [
        undefined,
        "",
        "a".repeat(63),
        "a".repeat(65),
        "A".repeat(64),
        "g".repeat(64),
        `${"ab".repeat(32)}, ${"cd".repeat(32)}`,
        "a".repeat(4096),
      ]) {
        const response = yield* Effect.promise(() =>
          fetch(url, {
            headers:
              challenge === undefined ? {} : { [BACKEND_READINESS_CHALLENGE_HEADER]: challenge },
          }),
        );
        assert.equal(response.status, 200);
        assert.isNull(response.headers.get(BACKEND_READINESS_PROOF_HEADER));
        assert.deepEqual(yield* Effect.promise(() => response.json()), testEnvironmentDescriptor);
      }
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  for (const [name, config] of [
    ["legacy desktop without a private key", {}],
    ["desktop with a malformed key", { desktopReadinessToken: "not-a-private-key" }],
    ["web mode even with a private key", { mode: "web", desktopReadinessToken: "ab".repeat(32) }],
  ] satisfies ReadonlyArray<readonly [string, Partial<ServerConfigShape>]>) {
    it.effect(`keeps public environment behavior without readiness proof for ${name}`, () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest({ config });
        const url = yield* getHttpServerUrl("/.well-known/cafe-code/environment");
        const response = yield* Effect.promise(() =>
          fetch(url, { headers: { [BACKEND_READINESS_CHALLENGE_HEADER]: "cd".repeat(32) } }),
        );
        assert.equal(response.status, 200);
        assert.isNull(response.headers.get(BACKEND_READINESS_PROOF_HEADER));
        assert.deepEqual(yield* Effect.promise(() => response.json()), testEnvironmentDescriptor);
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
    );
  }

  it.effect(
    "keeps client debug log ingestion disabled unless server debug logging is enabled",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const url = yield* getHttpServerUrl("/api/client-debug-log");
        const response = yield* Effect.promise(() =>
          fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ event: "test" }),
          }),
        );

        assert.equal(response.status, 404);
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("requires an authenticated session for bounded debug ingestion", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({ config: { logLevel: "Debug" } });
      const url = yield* getHttpServerUrl("/api/client-debug-log");
      const send = (headers: Record<string, string>, body: string) =>
        Effect.promise(() =>
          fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body,
          }),
        );
      assert.equal((yield* send({}, encodeJsonText({ event: "init", seq: 1 }))).status, 401);
      const { cookie } = yield* bootstrapBrowserSession();
      const headers = { cookie: cookie! };
      assert.equal(
        (yield* send(
          headers,
          encodeJsonText({ event: "init", seq: 1, secret: "must-not-be-logged" }),
        )).status,
        204,
      );
      assert.equal(
        (yield* send(headers, encodeJsonText({ event: "private-prompt", seq: 2 }))).status,
        400,
      );
      assert.equal((yield* send(headers, "x".repeat(8193))).status, 413);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("reports unauthenticated session state without requiring auth", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const url = yield* getHttpServerUrl("/api/auth/session");
      const response = yield* Effect.promise(() => fetch(url));
      const body = (yield* Effect.promise(() => response.json())) as {
        readonly authenticated: boolean;
        readonly auth: {
          readonly policy: string;
          readonly bootstrapMethods: ReadonlyArray<string>;
          readonly sessionMethods: ReadonlyArray<string>;
          readonly sessionCookieName: string;
        };
      };

      assert.equal(response.status, 200);
      assert.equal(body.authenticated, false);
      assert.equal(body.auth.policy, "desktop-managed-local");
      assert.deepEqual(body.auth.bootstrapMethods, ["desktop-bootstrap"]);
      assert.deepEqual(body.auth.sessionMethods, [
        "browser-session-cookie",
        "bearer-session-token",
      ]);
      assert.isTrue(body.auth.sessionCookieName.startsWith("t3_session_"));
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("advertises password bootstrap when an admin password is configured", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-router-password-descriptor-test-",
      });
      yield* configureAdminPassword(baseDir, "correct horse battery staple");
      yield* buildAppUnderTest({ config: { baseDir } });

      const url = yield* getHttpServerUrl("/api/auth/session");
      const response = yield* Effect.promise(() => fetch(url));
      const body = (yield* Effect.promise(() => response.json())) as {
        readonly authenticated: boolean;
        readonly auth: {
          readonly bootstrapMethods: ReadonlyArray<string>;
        };
      };

      assert.equal(response.status, 200);
      assert.equal(body.authenticated, false);
      assert.deepEqual(body.auth.bootstrapMethods, ["desktop-bootstrap", "password"]);
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      assert.equal(JSON.stringify(body.auth).includes("correct horse battery staple"), false);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("bootstraps a browser session and authenticates the session endpoint via cookie", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const {
        response: bootstrapResponse,
        body: bootstrapBody,
        cookie: setCookie,
      } = yield* bootstrapBrowserSession();

      assert.equal(bootstrapResponse.status, 200);
      assert.equal(bootstrapBody.authenticated, true);
      assert.equal(bootstrapBody.sessionMethod, "browser-session-cookie");
      assert.isUndefined((bootstrapBody as { readonly sessionToken?: string }).sessionToken);
      assert.isDefined(setCookie);

      const sessionUrl = yield* getHttpServerUrl("/api/auth/session");
      const sessionResponse = yield* Effect.promise(() =>
        fetch(sessionUrl, {
          headers: {
            cookie: setCookie?.split(";")[0] ?? "",
          },
        }),
      );
      const sessionBody = (yield* Effect.promise(() => sessionResponse.json())) as {
        readonly authenticated: boolean;
        readonly sessionMethod?: string;
      };

      assert.equal(sessionResponse.status, 200);
      assert.equal(sessionBody.authenticated, true);
      assert.equal(sessionBody.sessionMethod, "browser-session-cookie");
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("bootstraps a browser session with the admin password", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-router-password-bootstrap-test-",
      });
      yield* configureAdminPassword(baseDir, "correct horse battery staple");
      yield* buildAppUnderTest({ config: { baseDir } });

      const {
        response: bootstrapResponse,
        body: bootstrapBody,
        cookie: setCookie,
      } = yield* bootstrapPasswordSession("correct horse battery staple", {
        username: "admin",
      });

      assert.equal(bootstrapResponse.status, 200);
      assert.equal(bootstrapBody.authenticated, true);
      assert.equal(bootstrapBody.sessionMethod, "browser-session-cookie");
      assert.isDefined(setCookie);

      const sessionUrl = yield* getHttpServerUrl("/api/auth/session");
      const sessionResponse = yield* Effect.promise(() =>
        fetch(sessionUrl, {
          headers: {
            cookie: setCookie?.split(";")[0] ?? "",
          },
        }),
      );
      const sessionBody = (yield* Effect.promise(() => sessionResponse.json())) as {
        readonly authenticated: boolean;
        readonly role?: string;
        readonly sessionMethod?: string;
      };

      assert.equal(sessionResponse.status, 200);
      assert.equal(sessionBody.authenticated, true);
      assert.equal(sessionBody.role, "owner");
      assert.equal(sessionBody.sessionMethod, "browser-session-cookie");
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("rejects wrong admin passwords and throttles repeated failures", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-router-password-reject-test-",
      });
      yield* configureAdminPassword(baseDir, "correct horse battery staple");
      yield* buildAppUnderTest({ config: { baseDir } });

      for (let index = 0; index < 5; index += 1) {
        const { response, body } = yield* bootstrapPasswordSession("wrong password");
        assert.equal(response.status, 401);
        assert.equal(body.error, "Invalid password credential.");
      }

      const throttled = yield* bootstrapPasswordSession("wrong password");
      assert.equal(throttled.response.status, 401);
      assert.equal(throttled.body.error, "Too many password attempts. Try again later.");
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "bootstraps a bearer session and authenticates the session endpoint via authorization header",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const { response: bootstrapResponse, body: bootstrapBody } =
          yield* bootstrapBearerSession();

        assert.equal(bootstrapResponse.status, 200);
        assert.equal(bootstrapBody.authenticated, true);
        assert.equal(bootstrapBody.sessionMethod, "bearer-session-token");
        assert.equal(typeof bootstrapBody.sessionToken, "string");
        assert.isTrue((bootstrapBody.sessionToken?.length ?? 0) > 0);

        const sessionUrl = yield* getHttpServerUrl("/api/auth/session");
        const sessionResponse = yield* Effect.promise(() =>
          fetch(sessionUrl, {
            headers: {
              authorization: `Bearer ${bootstrapBody.sessionToken ?? ""}`,
            },
          }),
        );
        const sessionBody = (yield* Effect.promise(() => sessionResponse.json())) as {
          readonly authenticated: boolean;
          readonly sessionMethod?: string;
        };

        assert.equal(sessionResponse.status, 200);
        assert.equal(sessionBody.authenticated, true);
        assert.equal(sessionBody.sessionMethod, "bearer-session-token");
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("bootstraps a bearer session with the admin password", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-router-password-bearer-test-",
      });
      yield* configureAdminPassword(baseDir, "correct horse battery staple");
      yield* buildAppUnderTest({ config: { baseDir } });

      const { response: bootstrapResponse, body: bootstrapBody } =
        yield* bootstrapPasswordBearerSession("correct horse battery staple");

      assert.equal(bootstrapResponse.status, 200);
      assert.equal(bootstrapBody.authenticated, true);
      assert.equal(bootstrapBody.sessionMethod, "bearer-session-token");
      assert.equal(typeof bootstrapBody.sessionToken, "string");
      assert.isTrue((bootstrapBody.sessionToken?.length ?? 0) > 0);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("lets owner sessions inspect, set, and clear admin password auth", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const statusBeforeResponse = yield* HttpClient.get("/api/auth/admin-password", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const statusBefore = (yield* statusBeforeResponse.json) as {
        readonly configured: boolean;
      };

      const shortPasswordResponse = yield* HttpClient.post("/api/auth/admin-password", {
        headers: {
          cookie: ownerCookie,
          "content-type": "application/json",
        },
        body: HttpBody.jsonUnsafe({
          password: "short",
        }),
      });
      const shortPasswordBody = (yield* shortPasswordResponse.json) as {
        readonly error: string;
      };

      const setResponse = yield* HttpClient.post("/api/auth/admin-password", {
        headers: {
          cookie: ownerCookie,
          "content-type": "application/json",
        },
        body: HttpBody.jsonUnsafe({
          password: "correct horse battery staple",
        }),
      });
      const setBody = (yield* setResponse.json) as {
        readonly configured: boolean;
      };

      const statusAfterSetResponse = yield* HttpClient.get("/api/auth/admin-password", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const statusAfterSet = (yield* statusAfterSetResponse.json) as {
        readonly configured: boolean;
      };

      const clearResponse = yield* HttpClient.post("/api/auth/admin-password/clear", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const clearBody = (yield* clearResponse.json) as {
        readonly configured: boolean;
      };

      const statusAfterClearResponse = yield* HttpClient.get("/api/auth/admin-password", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const statusAfterClear = (yield* statusAfterClearResponse.json) as {
        readonly configured: boolean;
      };

      assert.equal(statusBeforeResponse.status, 200);
      assert.equal(statusBefore.configured, false);
      assert.equal(shortPasswordResponse.status, 400);
      assert.equal(shortPasswordBody.error, "Admin password must be at least 8 characters.");
      assert.equal(setResponse.status, 200);
      assert.equal(setBody.configured, true);
      assert.equal(statusAfterSet.configured, true);
      assert.equal(clearResponse.status, 200);
      assert.equal(clearBody.configured, false);
      assert.equal(statusAfterClear.configured, false);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("rejects admin password management from non-owner paired sessions", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const ownerResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: yield* getAuthenticatedSessionCookieHeader(),
        },
      });
      const ownerBody = (yield* ownerResponse.json) as {
        readonly credential: string;
      };
      const pairedSessionCookie = yield* getAuthenticatedSessionCookieHeader(ownerBody.credential);

      const statusResponse = yield* HttpClient.get("/api/auth/admin-password", {
        headers: {
          cookie: pairedSessionCookie,
        },
      });
      const statusBody = (yield* statusResponse.json) as {
        readonly error: string;
      };
      const setResponse = yield* HttpClient.post("/api/auth/admin-password", {
        headers: {
          cookie: pairedSessionCookie,
          "content-type": "application/json",
        },
        body: HttpBody.jsonUnsafe({
          password: "correct horse battery staple",
        }),
      });

      assert.equal(statusResponse.status, 403);
      assert.equal(statusBody.error, "Only owner sessions can manage local backend access.");
      assert.equal(setResponse.status, 403);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("issues short-lived websocket tokens for authenticated bearer sessions", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const bearerToken = yield* getAuthenticatedBearerSessionToken();
      const wsTokenUrl = yield* getHttpServerUrl("/api/auth/ws-token");
      const wsTokenResponse = yield* Effect.promise(() =>
        fetch(wsTokenUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${bearerToken}`,
          },
        }),
      );
      const wsTokenBody = (yield* Effect.promise(() => wsTokenResponse.json())) as {
        readonly token: string;
        readonly expiresAt: string;
      };

      assert.equal(wsTokenResponse.status, 200);
      assert.equal(typeof wsTokenBody.token, "string");
      assert.isTrue(wsTokenBody.token.length > 0);
      assert.equal(typeof wsTokenBody.expiresAt, "string");
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("includes CORS headers on remote auth success responses", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const origin = crossOriginClientOrigin;
      const { response: bootstrapResponse, body: bootstrapBody } = yield* bootstrapBearerSession(
        defaultDesktopBootstrapToken,
        {
          headers: { origin },
        },
      );

      assert.equal(bootstrapResponse.status, 200);
      assertBrowserApiCorsHeaders(bootstrapResponse.headers);
      assert.equal(bootstrapBody.authenticated, true);
      assert.equal(typeof bootstrapBody.sessionToken, "string");

      const sessionUrl = yield* getHttpServerUrl("/api/auth/session");
      const sessionResponse = yield* Effect.promise(() =>
        fetch(sessionUrl, {
          headers: {
            authorization: `Bearer ${bootstrapBody.sessionToken ?? ""}`,
            origin,
          },
        }),
      );
      const sessionBody = (yield* Effect.promise(() => sessionResponse.json())) as {
        readonly authenticated: boolean;
        readonly sessionMethod?: string;
      };

      assert.equal(sessionResponse.status, 200);
      assertBrowserApiCorsHeaders(sessionResponse.headers);
      assert.equal(sessionBody.authenticated, true);
      assert.equal(sessionBody.sessionMethod, "bearer-session-token");

      const wsTokenUrl = yield* getHttpServerUrl("/api/auth/ws-token");
      const wsTokenResponse = yield* Effect.promise(() =>
        fetch(wsTokenUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${bootstrapBody.sessionToken ?? ""}`,
            origin,
          },
        }),
      );
      const wsTokenBody = (yield* Effect.promise(() => wsTokenResponse.json())) as {
        readonly token: string;
      };

      assert.equal(wsTokenResponse.status, 200);
      assertBrowserApiCorsHeaders(wsTokenResponse.headers);
      assert.equal(typeof wsTokenBody.token, "string");
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "responds to remote auth websocket-token preflight requests with authorization CORS headers",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const wsTokenUrl = yield* getHttpServerUrl("/api/auth/ws-token");
        const response = yield* Effect.promise(() =>
          fetch(wsTokenUrl, {
            method: "OPTIONS",
            headers: {
              origin: crossOriginClientOrigin,
              "access-control-request-method": "POST",
              "access-control-request-headers": "authorization",
            },
          }),
        );

        assert.equal(response.status, 204);
        assertBrowserApiCorsHeaders(response.headers);
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("includes CORS headers on remote websocket-token auth failures", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const wsTokenUrl = yield* getHttpServerUrl("/api/auth/ws-token");
      const response = yield* Effect.promise(() =>
        fetch(wsTokenUrl, {
          method: "POST",
          headers: {
            origin: crossOriginClientOrigin,
          },
        }),
      );
      const body = (yield* Effect.promise(() => response.json())) as {
        readonly error?: string;
      };

      assert.equal(response.status, 401);
      assertBrowserApiCorsHeaders(response.headers);
      assert.equal(body.error, "Authentication required.");
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("issues authenticated one-time pairing credentials for additional clients", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const response = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: yield* getAuthenticatedSessionCookieHeader(),
        },
      });
      const body = (yield* response.json) as {
        readonly credential: string;
        readonly expiresAt: string;
      };

      assert.equal(response.status, 200);
      assert.equal(typeof body.credential, "string");
      assert.isTrue(body.credential.length > 0);
      assert.equal(typeof body.expiresAt, "string");

      const bootstrapResult = yield* bootstrapBrowserSession(body.credential);
      assert.equal(bootstrapResult.response.status, 200);

      const reusedResult = yield* bootstrapBrowserSession(body.credential);
      assert.equal(reusedResult.response.status, 401);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("rejects unauthenticated pairing credential requests", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const response = yield* HttpClient.post("/api/auth/pairing-token");
      assert.equal(response.status, 401);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("lists and revokes pairing links for owner sessions", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
      });

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const createdResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const createdBody = (yield* createdResponse.json) as {
        readonly id: string;
        readonly credential: string;
      };

      const listResponse = yield* HttpClient.get("/api/auth/pairing-links", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const listedLinks = (yield* listResponse.json) as ReadonlyArray<{
        readonly id: string;
        readonly credential: string;
      }>;

      const revokeUrl = yield* getHttpServerUrl("/api/auth/pairing-links/revoke");
      const revokeResponse = yield* Effect.promise(() =>
        fetch(revokeUrl, {
          method: "POST",
          headers: {
            cookie: ownerCookie,
            "content-type": "application/json",
          },
          body: JSON.stringify({ id: createdBody.id }),
        }),
      );
      const revokedBootstrap = yield* bootstrapBrowserSession(createdBody.credential);

      assert.equal(createdResponse.status, 200);
      assert.equal(listResponse.status, 200);
      assert.isTrue(listedLinks.some((entry) => entry.id === createdBody.id));
      assert.equal(revokeResponse.status, 200);
      assert.equal(revokedBootstrap.response.status, 401);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("rejects pairing credential requests from non-owner paired sessions", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
      });

      const ownerResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: yield* getAuthenticatedSessionCookieHeader(),
        },
      });
      const ownerBody = (yield* ownerResponse.json) as {
        readonly credential: string;
      };
      assert.equal(ownerResponse.status, 200);

      const pairedSessionCookie = yield* getAuthenticatedSessionCookieHeader(ownerBody.credential);
      const pairedResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: pairedSessionCookie,
        },
      });
      const pairedBody = (yield* pairedResponse.json) as {
        readonly error: string;
      };

      assert.equal(pairedResponse.status, 403);
      assert.equal(pairedBody.error, "Only owner sessions can create pairing credentials.");
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("lists paired clients and revokes other sessions while keeping the owner", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
      });

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const pairingTokenUrl = yield* getHttpServerUrl("/api/auth/pairing-token");
      const ownerPairingResponse = yield* Effect.promise(() =>
        fetch(pairingTokenUrl, {
          method: "POST",
          headers: {
            cookie: ownerCookie,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            label: "Julius iPhone",
          }),
        }),
      );
      const ownerPairingBody = (yield* Effect.promise(() => ownerPairingResponse.json())) as {
        readonly credential: string;
        readonly label?: string;
      };
      assert.equal(ownerPairingResponse.status, 200);
      const pairedSessionBootstrap = yield* bootstrapBrowserSession(ownerPairingBody.credential, {
        headers: {
          "user-agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
        },
      });
      const pairedSessionCookie = pairedSessionBootstrap.cookie?.split(";")[0];
      assert.isDefined(pairedSessionCookie);

      const pairedSessionCookieHeader = pairedSessionCookie ?? "";
      const listClientsUrl = yield* getHttpServerUrl("/api/auth/clients");
      const listBeforeResponse = yield* Effect.promise(() =>
        fetch(listClientsUrl, {
          headers: {
            cookie: ownerCookie,
          },
        }),
      );
      const clientsBefore = (yield* Effect.promise(() =>
        listBeforeResponse.json(),
      )) as ReadonlyArray<{
        readonly sessionId: string;
        readonly current: boolean;
        readonly client: {
          readonly label?: string;
          readonly deviceType: string;
          readonly ipAddress?: string;
          readonly os?: string;
          readonly browser?: string;
        };
      }>;
      const pairedClientBefore = clientsBefore.find((entry) => !entry.current);
      const pairedSessionId = clientsBefore.find((entry) => !entry.current)?.sessionId;

      const revokeOthersResponse = yield* HttpClient.post("/api/auth/clients/revoke-others", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const revokeOthersBody = (yield* revokeOthersResponse.json) as {
        readonly revokedCount: number;
      };

      const listAfterResponse = yield* HttpClient.get("/api/auth/clients", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const clientsAfter = (yield* listAfterResponse.json) as ReadonlyArray<{
        readonly sessionId: string;
        readonly current: boolean;
      }>;

      const pairedClientPairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: pairedSessionCookieHeader,
        },
      });
      const pairedClientPairingBody = (yield* pairedClientPairingResponse.json) as {
        readonly error: string;
      };

      assert.equal(listBeforeResponse.status, 200);
      assert.equal(ownerPairingBody.label, "Julius iPhone");
      assert.lengthOf(clientsBefore, 2);
      assert.isDefined(pairedSessionId);
      assert.isDefined(pairedClientBefore);
      assert.deepInclude(pairedClientBefore?.client, {
        label: "Julius iPhone",
        deviceType: "mobile",
        os: "iOS",
        browser: "Safari",
        ipAddress: "127.0.0.1",
      });
      assert.equal(revokeOthersResponse.status, 200);
      assert.equal(revokeOthersBody.revokedCount, 1);
      assert.equal(listAfterResponse.status, 200);
      assert.lengthOf(clientsAfter, 1);
      assert.equal(clientsAfter[0]?.current, true);
      assert.equal(pairedClientPairingResponse.status, 401);
      assert.equal(pairedClientPairingBody.error, "Unauthorized request.");
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("revokes an individual paired client session", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
      });

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const pairingBody = (yield* pairingResponse.json) as {
        readonly credential: string;
      };
      const pairedSessionCookie = yield* getAuthenticatedSessionCookieHeader(
        pairingBody.credential,
      );

      const clientsResponse = yield* HttpClient.get("/api/auth/clients", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const clients = (yield* clientsResponse.json) as ReadonlyArray<{
        readonly sessionId: string;
        readonly current: boolean;
      }>;
      const pairedSessionId = clients.find((entry) => !entry.current)?.sessionId;
      assert.isDefined(pairedSessionId);

      const revokeUrl = yield* getHttpServerUrl("/api/auth/clients/revoke");
      const revokeResponse = yield* Effect.promise(() =>
        fetch(revokeUrl, {
          method: "POST",
          headers: {
            cookie: ownerCookie,
            "content-type": "application/json",
          },
          body: JSON.stringify({ sessionId: pairedSessionId }),
        }),
      );
      const pairedClientPairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: pairedSessionCookie,
        },
      });

      assert.equal(revokeResponse.status, 200);
      assert.equal(pairedClientPairingResponse.status, 401);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "does not accept session tokens via query parameters on authenticated HTTP routes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const projectDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-router-project-favicon-query-token-",
        });

        yield* buildAppUnderTest();

        const { cookie } = yield* bootstrapBrowserSession();
        assert.isDefined(cookie);
        const sessionToken = extractSessionTokenFromSetCookie(cookie ?? "");

        const response = yield* HttpClient.get(
          `/api/project-favicon?cwd=${encodeURIComponent(projectDir)}&token=${encodeURIComponent(sessionToken)}`,
        );

        assert.equal(response.status, 401);
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("accepts websocket rpc handshake with a bootstrapped browser session cookie", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const { response: bootstrapResponse, cookie } = yield* bootstrapBrowserSession();

      assert.equal(bootstrapResponse.status, 200);
      assert.isDefined(cookie);

      const wsUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        cookie?.split(";")[0] ?? "",
      );
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverGetConfig]({})),
      );

      assert.equal(response.environment.environmentId, testEnvironmentDescriptor.environmentId);
      assert.equal(response.auth.policy, "desktop-managed-local");
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("manages dictation credentials without returning the permanent key", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();
      const { cookie } = yield* bootstrapBrowserSession();
      assert.isDefined(cookie);
      const wsUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        cookie?.split(";")[0] ?? "",
      );
      const permanentKey = "sk-websocket-secret-must-not-return";
      const states = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.gen(function* () {
            const initial = yield* client[WS_METHODS.dictationGetStatus]({});
            const configured = yield* client[WS_METHODS.dictationSetApiKey]({
              apiKey: permanentKey,
            });
            const reread = yield* client[WS_METHODS.dictationGetStatus]({});
            const cleared = yield* client[WS_METHODS.dictationClearApiKey]({});
            // A valid custom request must reach the service intact. No key is
            // configured here, so this proves forwarding without a paid call;
            // dropping instructions at the WS boundary would be invalid_input.
            const customWithoutKey = yield* Effect.flip(
              client[WS_METHODS.dictationRewriteText]({
                text: "A synthetic draft.",
                style: "custom",
                instructions: "Friendly and concise.",
                consent: true,
              }),
            );
            assert.strictEqual(
              "code" in customWithoutKey && customWithoutKey.code,
              "not_configured",
            );
            return { initial, configured, reread, cleared };
          }),
        ),
      );

      assert.deepStrictEqual(states.initial, { configured: false, canManage: true });
      assert.deepStrictEqual(states.configured, { configured: true, canManage: true });
      assert.deepStrictEqual(states.reread, { configured: true, canManage: true });
      assert.deepStrictEqual(states.cleared, { configured: false, canManage: true });
      assert.notInclude(encodeJsonText(states), permanentKey);
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("rejects style rewrites from a paired non-owner before provider access", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();
      const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: { cookie: yield* getAuthenticatedSessionCookieHeader() },
      });
      const { credential } = (yield* pairing.json) as { credential: string };
      const cookie = yield* getAuthenticatedSessionCookieHeader(credential);
      const wsUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        cookie,
      );
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.gen(function* () {
            const error = yield* Effect.flip(
              client[WS_METHODS.dictationRewriteText]({
                text: "private draft that must not reach OpenAI",
                style: "formal",
                consent: true,
              }),
            );
            assert.strictEqual("code" in error && error.code, "not_authorized");
            const customError = yield* Effect.flip(
              client[WS_METHODS.dictationRewriteText]({
                text: "private draft that must not reach OpenAI",
                style: "custom",
                instructions: "Use friendly short sentences.",
                consent: true,
              }),
            );
            assert.strictEqual("code" in customError && customError.code, "not_authorized");
          }),
        ),
      );
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "reports visualizationsReadable accurately per connection role and visualization service availability",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest({ layers: { visualizations: {} } });

        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const ownerWsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          ownerCookie,
        );
        const ownerConfig = yield* Effect.scoped(
          withWsRpcClient(ownerWsUrl, (client) => client[WS_METHODS.serverGetConfig]({})),
        );
        assert.strictEqual(ownerConfig.visualizationsReadable, true);

        const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie },
        });
        const { credential } = (yield* pairing.json) as { credential: string };
        const clientCookie = yield* getAuthenticatedSessionCookieHeader(credential);
        const clientWsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          clientCookie,
        );
        yield* Effect.scoped(
          withWsRpcClient(clientWsUrl, (client) =>
            Effect.gen(function* () {
              const clientConfig = yield* client[WS_METHODS.serverGetConfig]({});
              assert.strictEqual(clientConfig.visualizationsReadable, false);
              const listError = yield* Effect.flip(
                client[WS_METHODS.visualizationsList]({
                  threadId: ThreadId.make("client-role-thread"),
                }),
              );
              assert.include(listError.message, "current owner connection");
            }),
          ),
        );
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "rejects scheduled execution mutations from a paired non-owner before service access",
    () =>
      Effect.gen(function* () {
        let mutations = 0;
        yield* buildAppUnderTest({
          layers: {
            scheduledFollowups: {
              save: () =>
                Effect.sync(() => {
                  mutations++;
                  throw new Error("must not reach mutation");
                }),
              setStatus: () =>
                Effect.sync(() => {
                  mutations++;
                  throw new Error("must not reach mutation");
                }),
              runNow: () =>
                Effect.sync(() => {
                  mutations++;
                  throw new Error("must not reach mutation");
                }),
            },
          },
        });
        const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: yield* getAuthenticatedSessionCookieHeader() },
        });
        const { credential } = (yield* pairing.json) as { credential: string };
        const wsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          yield* getAuthenticatedSessionCookieHeader(credential),
        );
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.gen(function* () {
              const threadId = ThreadId.make("scheduled-chat");
              const id = ScheduledFollowupId.make("be14727c-10a8-4f44-aa16-44f2b1cd4dbe");
              const draft = {
                threadId,
                name: "Check build",
                prompt: "Check for changes",
                recurrence: {
                  kind: "interval" as const,
                  anchorAt: "2026-10-04T12:00:00.000Z",
                  everyMinutes: 5,
                  timeZone: "Asia/Tokyo",
                },
                modelSelection: null,
                notificationPolicy: "changes-and-errors" as const,
                endAt: null,
                maxRuns: null,
                allowAutoFinish: false,
              };
              for (const action of [
                client[WS_METHODS.scheduledFollowupsSave](draft).pipe(Effect.asVoid),
                client[WS_METHODS.scheduledFollowupsSetStatus]({
                  threadId,
                  id,
                  expectedRevision: 1,
                  state: "active",
                }).pipe(Effect.asVoid),
                client[WS_METHODS.scheduledFollowupsRunNow]({
                  threadId,
                  id,
                  expectedRevision: 1,
                }).pipe(Effect.asVoid),
              ]) {
                const error = yield* Effect.flip(Effect.asVoid(action));
                assert.include(error.message, "owner");
              }
              assert.deepEqual(yield* client[WS_METHODS.scheduledFollowupsList]({ threadId }), {
                schedules: [],
                backendOnline: true,
              });
            }),
          ),
        );
        assert.equal(mutations, 0);
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("rejects management MCP and Computer Use changes from a paired non-owner", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();
      const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: { cookie: yield* getAuthenticatedSessionCookieHeader() },
      });
      const { credential } = (yield* pairing.json) as { credential: string };
      const cookie = yield* getAuthenticatedSessionCookieHeader(credential);
      const wsUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        cookie,
      );
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.gen(function* () {
            const status = yield* client[WS_METHODS.serverGetMcpStatus]({});
            assert.isFalse(status.canManage);
            assert.isUndefined(status.computerUse);
            const computer = {
              threadId: ThreadId.make("private-computer"),
              instanceId: ProviderInstanceId.make("codex"),
              runtimeId: SubagentRuntimeId.make("10000000-0000-4000-8000-000000000001"),
            };
            const observed = yield* Stream.runHead(
              client[WS_METHODS.serverSubscribeComputerUse](computer),
            );
            assert.deepEqual(Option.getOrNull(observed), { report: null });
            assert.equal(
              (yield* Effect.exit(
                client[WS_METHODS.serverClearComputerUse]({
                  ...computer,
                  revision: "10000000-0000-4000-8000-000000000002",
                }),
              ))._tag,
              "Failure",
            );
            assert.equal(
              (yield* Effect.exit(
                client[WS_METHODS.serverUpdateSettings]({
                  patch: { codexComputerUseEnabled: true },
                }),
              ))._tag,
              "Failure",
            );
            assert.equal(
              (yield* Effect.exit(
                client[WS_METHODS.serverUpdateSettings]({ patch: { mcpEnabled: false } }),
              ))._tag,
              "Failure",
            );
          }),
        ),
      );
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "discovers skills only for the owner-selected instance and saved thread workspace",
    () =>
      Effect.gen(function* () {
        const calls: unknown[] = [];
        const path = yield* Path.Path;
        const cwd = path.join(process.cwd(), "isolated-skills-worktree");
        const instanceId = ProviderInstanceId.make("codex-personal");
        yield* buildAppUnderTest({
          layers: {
            providerRegistry: {
              discoverSkills: (selected, directory) =>
                Effect.sync(() => {
                  calls.push({ selected, directory });
                  return {
                    status: "available" as const,
                    skills: [{ name: "review", enabled: true, scope: "repo" }],
                  };
                }),
            },
            projectionSnapshotQuery: {
              getThreadShellById: (id) =>
                Effect.succeed(
                  id === defaultThreadId
                    ? Option.some(makeDefaultOrchestrationThreadShell({ worktreePath: cwd }))
                    : Option.none(),
                ),
            },
          },
        });
        const wsUrl = yield* getWsServerUrl("/ws");
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.gen(function* () {
              const discovered = yield* client[WS_METHODS.serverListProviderSkills]({
                instanceId,
                context: { kind: "thread", threadId: defaultThreadId },
              });
              assert.equal(discovered.status, "available");
              assert.deepEqual(calls, [{ selected: instanceId, directory: cwd }]);
              const missing = yield* client[WS_METHODS.serverListProviderSkills]({
                instanceId,
                context: { kind: "thread", threadId: ThreadId.make("missing-skills-thread") },
              });
              assert.deepEqual(missing, { status: "unavailable", skills: [] });
              assert.lengthOf(calls, 1);
            }),
          ),
        );
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "discards skills when saved workspace authority changes while native discovery is pending",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        let cwd = path.join(process.cwd(), "original-skills-root");
        const project = makeDefaultOrchestrationReadModel().projects[0]!;
        yield* buildAppUnderTest({
          layers: {
            providerRegistry: {
              discoverSkills: () =>
                Effect.sync(() => {
                  cwd = path.join(process.cwd(), "replacement-skills-root");
                  return {
                    status: "available" as const,
                    skills: [{ name: "private-old-project", enabled: true }],
                  };
                }),
            },
            projectionSnapshotQuery: {
              getProjectShellById: () =>
                Effect.sync(() => Option.some({ ...project, workspaceRoot: cwd })),
            },
          },
        });
        const wsUrl = yield* getWsServerUrl("/ws");
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.gen(function* () {
              const result = yield* client[WS_METHODS.serverListProviderSkills]({
                instanceId: ProviderInstanceId.make("codex-personal"),
                context: { kind: "project", projectId: defaultProjectId },
              });
              assert.deepEqual(result, { status: "unavailable", skills: [] });
            }),
          ),
        );
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("rejects paired non-owner skill discovery before resolving native account data", () =>
    Effect.gen(function* () {
      let calls = 0;
      yield* buildAppUnderTest({
        layers: {
          providerRegistry: {
            discoverSkills: () =>
              Effect.sync(() => {
                calls += 1;
                return { status: "empty" as const, skills: [] };
              }),
          },
        },
      });
      const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: { cookie: yield* getAuthenticatedSessionCookieHeader() },
      });
      const { credential } = (yield* pairing.json) as { credential: string };
      const cookie = yield* getAuthenticatedSessionCookieHeader(credential);
      const wsUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        cookie,
      );
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.gen(function* () {
            assert.deepEqual(
              yield* client[WS_METHODS.serverListProviderSkills]({
                instanceId: ProviderInstanceId.make("codex-personal"),
                context: { kind: "project", projectId: defaultProjectId },
              }),
              { status: "unavailable", skills: [] },
            );
          }),
        ),
      );
      assert.equal(calls, 0);
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "streams only an owner-authorized exact Claude query catalog and refreshes after reconnect",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const runtimeId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const now = "2026-10-05T00:00:00.000Z";
        const path = yield* Path.Path;
        const cwd = path.join(process.cwd(), "catalog-worktree");
        let name = "plugin:Original";
        let inventoryReads = 0;
        yield* buildAppUnderTest({
          layers: {
            providerService: {
              listSessions: () =>
                Effect.sync(() => {
                  inventoryReads++;
                  return [
                    {
                      threadId: defaultThreadId,
                      provider: ProviderDriverKind.make("claudeAgent"),
                      providerInstanceId: instanceId,
                      subagentRuntimeId: runtimeId,
                      cwd,
                      status: "ready" as const,
                      runtimeMode: "full-access" as const,
                      createdAt: now,
                      updatedAt: now,
                      commandCatalog: { status: "available" as const, commands: [{ name }] },
                      commandCatalogConfigurationKey: claudeCommandsConfigurationKey({
                        config: DEFAULT_SERVER_SETTINGS.providers.claudeAgent,
                        enabled: true,
                      }),
                    },
                  ];
                }),
            },
            projectionSnapshotQuery: {
              getThreadShellById: (id) =>
                Effect.succeed(
                  id === defaultThreadId
                    ? Option.some(
                        makeDefaultOrchestrationThreadShell({
                          worktreePath: cwd,
                          modelSelection: { instanceId, model: "claude-sonnet-5" },
                          session: {
                            threadId: defaultThreadId,
                            providerName: "claudeAgent",
                            providerInstanceId: instanceId,
                            subagentRuntimeId: runtimeId,
                            status: "ready",
                            runtimeMode: "full-access",
                            activeTurnId: null,
                            lastError: null,
                            updatedAt: now,
                          },
                        }),
                      )
                    : Option.none(),
                ),
            },
          },
        });
        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const wsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          ownerCookie,
        );
        const input = { threadId: defaultThreadId, instanceId, runtimeId };
        for (const expected of ["plugin:Original", "plugin:Renamed"]) {
          name = expected;
          yield* Effect.scoped(
            withWsRpcClient(wsUrl, (client) =>
              Effect.gen(function* () {
                const result = yield* client[WS_METHODS.serverSubscribeProviderCommands](
                  input,
                ).pipe(Stream.take(1), Stream.runCollect);
                assert.deepEqual(Array.from(result), [
                  { status: "available", commands: [{ name: expected }] },
                ]);
                for (const wrong of [
                  { ...input, runtimeId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
                  { ...input, instanceId: ProviderInstanceId.make("other-account") },
                ]) {
                  assert.deepEqual(
                    Array.from(
                      yield* client[WS_METHODS.serverSubscribeProviderCommands](wrong).pipe(
                        Stream.take(1),
                        Stream.runCollect,
                      ),
                    ),
                    [{ status: "unavailable", commands: [] }],
                  );
                }
              }),
            ),
          );
        }
        assert.equal(inventoryReads, 2);
        const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie },
        });
        const { credential } = (yield* pairing.json) as { credential: string };
        const guestUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          yield* getAuthenticatedSessionCookieHeader(credential),
        );
        yield* Effect.scoped(
          withWsRpcClient(guestUrl, (client) =>
            Effect.gen(function* () {
              assert.deepEqual(
                Array.from(
                  yield* client[WS_METHODS.serverSubscribeProviderCommands](input).pipe(
                    Stream.take(1),
                    Stream.runCollect,
                  ),
                ),
                [{ status: "unavailable", commands: [] }],
              );
            }),
          ),
        );
        assert.equal(inventoryReads, 2);
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "streams Claude query catalog and passive quota for a private-home Claude account",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("claude_private");
        const runtimeId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const now = "2026-10-05T00:00:00.000Z";
        const path = yield* Path.Path;
        const cwd = path.join(process.cwd(), "private-catalog-worktree");
        const entry = {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          nativeHomeMode: "private" as const,
          accountGeneration: "6d846290-0ad8-43b3-b761-208b4506d261",
          environment: [{ name: "CAFE_TEST_MARKER", value: "alpha", sensitive: false }],
          config: { binaryPath: "claude", homePath: "" },
        };
        let currentGeneration = entry.accountGeneration;
        const sessionKey = claudeCommandsConfigurationKey({
          config: entry.config,
          enabled: entry.enabled,
          environment: entry.environment,
          nativeHomeMode: entry.nativeHomeMode,
          accountGeneration: entry.accountGeneration,
        });
        const quotaReport = {
          source: "claude-session" as const,
          observedAt: now,
          meters: [],
        };
        const project = {
          ...makeDefaultOrchestrationReadModel().projects[0]!,
          workspaceRoot: cwd,
          additionalWorkspaceRoots: [],
          repositoryIdentity: null,
        };
        yield* buildAppUnderTest({
          layers: {
            serverSettings: {
              getSettings: Effect.sync(() => ({
                ...DEFAULT_SERVER_SETTINGS,
                providerInstances: {
                  [instanceId]: { ...entry, accountGeneration: currentGeneration },
                },
              })),
            },
            providerService: {
              listSessions: () =>
                Effect.succeed([
                  {
                    threadId: defaultThreadId,
                    provider: ProviderDriverKind.make("claudeAgent"),
                    providerInstanceId: instanceId,
                    subagentRuntimeId: runtimeId,
                    cwd,
                    status: "ready" as const,
                    runtimeMode: "full-access" as const,
                    createdAt: now,
                    updatedAt: now,
                    commandCatalog: {
                      status: "available" as const,
                      commands: [{ name: "plugin:Review" }],
                    },
                    quotaReport,
                    commandCatalogConfigurationKey: sessionKey,
                  },
                ]),
            },
            projectionSnapshotQuery: {
              getThreadShellById: (id) =>
                Effect.succeed(
                  id === defaultThreadId
                    ? Option.some(
                        makeDefaultOrchestrationThreadShell({
                          worktreePath: cwd,
                          modelSelection: { instanceId, model: "claude-sonnet-5" },
                          session: {
                            threadId: defaultThreadId,
                            providerName: "claudeAgent",
                            providerInstanceId: instanceId,
                            subagentRuntimeId: runtimeId,
                            status: "ready",
                            runtimeMode: "full-access",
                            activeTurnId: null,
                            lastError: null,
                            updatedAt: now,
                          },
                        }),
                      )
                    : Option.none(),
                ),
              getShellSnapshot: () =>
                Effect.succeed({
                  snapshotSequence: 1,
                  projects: [project],
                  threads: [
                    makeDefaultOrchestrationThreadShell({
                      projectId: project.id,
                      worktreePath: cwd,
                      modelSelection: { instanceId, model: "claude-sonnet-5" },
                      session: {
                        threadId: defaultThreadId,
                        providerName: "claudeAgent",
                        providerInstanceId: instanceId,
                        subagentRuntimeId: runtimeId,
                        status: "ready",
                        runtimeMode: "full-access",
                        activeTurnId: null,
                        lastError: null,
                        updatedAt: now,
                      },
                    }),
                  ],
                  updatedAt: now,
                }),
            },
          },
        });
        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const wsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          ownerCookie,
        );
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.gen(function* () {
              const commands = yield* client[WS_METHODS.serverSubscribeProviderCommands]({
                threadId: defaultThreadId,
                instanceId,
                runtimeId,
              }).pipe(Stream.take(1), Stream.runCollect);
              assert.deepEqual(Array.from(commands), [
                { status: "available", commands: [{ name: "plugin:Review" }] },
              ]);
              const quota = yield* client[WS_METHODS.serverSubscribeProviderQuota]({
                instanceId,
                session: { threadId: defaultThreadId, runtimeId },
              }).pipe(Stream.take(1), Stream.runCollect);
              assert.deepEqual(Array.from(quota), [{ report: quotaReport }]);

              // Replacing the private account generation invalidates the stale session.
              currentGeneration = "2b12685f-1d6d-4335-a564-2a305a1fbe33";
              const staleCommands = yield* client[WS_METHODS.serverSubscribeProviderCommands]({
                threadId: defaultThreadId,
                instanceId,
                runtimeId,
              }).pipe(Stream.take(1), Stream.runCollect);
              assert.deepEqual(Array.from(staleCommands), [
                { status: "unavailable", commands: [] },
              ]);
            }),
          ),
        );
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("streams native Claude allowances for an owner before any chat exists", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const report = {
        source: "claude-cli" as const,
        observedAt: "2026-10-16T00:00:00.000Z",
        meters: [],
      };
      const reading = { report, stale: true as const };
      let calls = 0;
      let enabled = true;
      let replaceDuringRead = false;
      let sequence = 0;
      let disableDuringAssembly = false;
      let retireDuringRecheck = false;
      let nativeReadingCurrent = true;
      yield* buildAppUnderTest({
        layers: {
          providerRegistry: {
            readInstanceAccountQuota: (selected) =>
              Effect.sync(() => {
                assert.equal(selected, instanceId);
                calls++;
                if (replaceDuringRead) enabled = false;
                return { ...reading, isCurrent: () => nativeReadingCurrent };
              }),
            refresh: () => Effect.die("quota must not refresh health"),
            refreshInstance: () => Effect.die("quota must not refresh health"),
          },
          providerService: {
            listSessions: () => Effect.die("a native allowance needs no query inventory"),
            sendTurn: () => Effect.die("quota must not submit prompts"),
          },
          serverSettings: {
            getSettings: Effect.sync(() => {
              const snapshot = {
                ...DEFAULT_SERVER_SETTINGS,
                providerInstances: {
                  [instanceId]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    enabled,
                    config: DEFAULT_SERVER_SETTINGS.providers.claudeAgent,
                  },
                },
              };
              // Change the actual selected configuration between the two
              // observations. Native reads must not require chat inventory.
              if (disableDuringAssembly) {
                disableDuringAssembly = false;
                enabled = false;
              }
              if (retireDuringRecheck && calls === 3) nativeReadingCurrent = false;
              return snapshot;
            }),
          },
          projectionSnapshotQuery: {
            getShellSnapshot: () =>
              Effect.sync(() => {
                const snapshot = {
                  ...makeDefaultOrchestrationReadModel(),
                  threads: [],
                  snapshotSequence: sequence,
                };
                // Another chat commits after every coherent shell transaction.
                sequence++;
                return snapshot;
              }),
            getSnapshotSequence: () => Effect.sync(() => ({ snapshotSequence: sequence })),
          },
        },
      });
      const cookie = yield* getAuthenticatedSessionCookieHeader();
      const wsUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        cookie,
      );
      const first = (
        url: string,
        input: {
          instanceId: ProviderInstanceId;
          session?: { threadId: ThreadId; runtimeId: string };
        },
      ) =>
        Effect.scoped(
          withWsRpcClient(url, (client) =>
            client[WS_METHODS.serverSubscribeProviderQuota](input).pipe(
              Stream.take(1),
              Stream.runCollect,
              Effect.map(Array.from),
            ),
          ),
        );
      const scansBeforeRead = sequence;
      assert.deepEqual(yield* first(wsUrl, { instanceId }), [reading]);
      assert.equal(sequence, scansBeforeRead);
      assert.equal(calls, 1);
      disableDuringAssembly = true;
      assert.deepEqual(yield* first(wsUrl, { instanceId }), [{ report: null }]);
      assert.equal(calls, 1);
      enabled = true;
      assert.deepEqual(
        yield* first(wsUrl, { instanceId: ProviderInstanceId.make("different-account") }),
        [{ report: null }],
      );
      assert.deepEqual(
        yield* first(wsUrl, {
          instanceId,
          session: { threadId: defaultThreadId, runtimeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
        }),
        [{ report: null }],
      );
      assert.equal(calls, 1);
      const pairing = yield* HttpClient.post("/api/auth/pairing-token", { headers: { cookie } });
      const { credential } = (yield* pairing.json) as { credential: string };
      const guestUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        yield* getAuthenticatedSessionCookieHeader(credential),
      );
      assert.deepEqual(yield* first(guestUrl, { instanceId }), [{ report: null }]);
      assert.equal(calls, 1);
      replaceDuringRead = true;
      assert.deepEqual(yield* first(wsUrl, { instanceId }), [{ report: null }]);
      assert.equal(calls, 2);
      assert.deepEqual(yield* first(wsUrl, { instanceId }), [{ report: null }]);
      assert.equal(calls, 2);
      replaceDuringRead = false;
      enabled = true;
      retireDuringRecheck = true;
      assert.deepEqual(yield* first(wsUrl, { instanceId }), [{ report: null }]);
      assert.equal(calls, 3);
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "propagates native Claude quota updates immediately across concurrent subscribers",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const updates = yield* PubSub.unbounded<void>();
        const initialReport = {
          source: "claude-cli" as const,
          observedAt: "2026-10-16T00:00:00.000Z",
          meters: [
            {
              kind: "session",
              group: "session",
              usedPercent: 25,
              resetsAt: null,
              severity: "normal",
              isActive: true,
            },
          ],
        };
        const updatedReport = {
          ...initialReport,
          observedAt: "2026-10-16T00:00:12.000Z",
          meters: [{ ...initialReport.meters[0]!, usedPercent: 61 }],
        };
        let currentReport = initialReport;
        yield* buildAppUnderTest({
          layers: {
            providerRegistry: {
              readInstanceAccountQuota: (selected) =>
                Effect.sync(() => {
                  assert.equal(selected, instanceId);
                  return { report: currentReport };
                }),
              streamInstanceAccountQuotaUpdates: (selected) =>
                selected === instanceId ? Stream.fromPubSub(updates) : Stream.empty,
              refresh: () => Effect.die("quota must not refresh health"),
              refreshInstance: () => Effect.die("quota must not refresh health"),
            },
            providerService: {
              listSessions: () => Effect.die("a native allowance needs no query inventory"),
              sendTurn: () => Effect.die("quota must not submit prompts"),
            },
            serverSettings: {
              getSettings: Effect.sync(() => ({
                ...DEFAULT_SERVER_SETTINGS,
                providerInstances: {
                  [instanceId]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    enabled: true,
                    config: DEFAULT_SERVER_SETTINGS.providers.claudeAgent,
                  },
                },
              })),
            },
          },
        });
        const cookie = yield* getAuthenticatedSessionCookieHeader();
        const wsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          cookie,
        );
        const subscribeTwo = (seenFirst: Deferred.Deferred<void>) =>
          Effect.scoped(
            withWsRpcClient(wsUrl, (client) => {
              let seen = 0;
              return client[WS_METHODS.serverSubscribeProviderQuota]({ instanceId }).pipe(
                Stream.tap(() =>
                  ++seen === 1 ? Deferred.succeed(seenFirst, undefined) : Effect.void,
                ),
                Stream.take(2),
                Stream.runCollect,
                Effect.map(Array.from),
              );
            }),
          );
        const firstReady = yield* Deferred.make<void>();
        const secondReady = yield* Deferred.make<void>();
        const chatA = yield* subscribeTwo(firstReady).pipe(Effect.forkScoped);
        const chatB = yield* subscribeTwo(secondReady).pipe(Effect.forkScoped);
        yield* Deferred.await(firstReady);
        yield* Deferred.await(secondReady);

        currentReport = updatedReport;
        yield* PubSub.publish(updates, undefined);

        assert.deepEqual(yield* Fiber.join(chatA), [
          { report: initialReport },
          { report: updatedReport },
        ]);
        assert.deepEqual(yield* Fiber.join(chatB), [
          { report: initialReport },
          { report: updatedReport },
        ]);
      }).pipe(Effect.scoped, Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("streams passive quota only for owner-authorized current Claude session metadata", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const runtimeId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const now = "2026-10-09T00:00:00.000Z";
      const path = yield* Path.Path;
      const cwd = path.join(process.cwd(), "quota-worktree");
      const report = {
        source: "claude-session" as const,
        observedAt: now,
        meters: [
          {
            kind: "session",
            group: "subscription",
            usedPercent: 25,
            resetsAt: null,
            severity: "normal",
            isActive: true,
          },
        ],
      };
      let present = true;
      let archived = false;
      let sequence = 0;
      let replaceDuringInventory: "runtime" | "workspace" | "configuration" | undefined;
      let unrelatedDuringInventory = false;
      let moveDuringAssembly = false;
      let unrelatedDuringEveryAssembly = false;
      let replaceDuringAssembly: "runtime" | "workspace" | "configuration" | undefined;
      let currentRuntimeId = runtimeId;
      let currentWorkspace = cwd;
      let inventoryReads = 0;
      let configuredEnabled = true;
      let environmentChanged = false;
      const quotaChanges = yield* PubSub.unbounded<ProviderRuntimeEvent>();
      const project = makeDefaultOrchestrationReadModel().projects[0]!;
      const settingsSnapshot = () => ({
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            // No envelope enabled: exercise the inherited driver flag.
            config: {
              ...DEFAULT_SERVER_SETTINGS.providers.claudeAgent,
              enabled: configuredEnabled,
            },
            ...(environmentChanged
              ? {
                  environment: [
                    {
                      name: "ANTHROPIC_BASE_URL",
                      value: "https://synthetic.invalid",
                      sensitive: false,
                    },
                  ],
                }
              : {}),
          },
        },
      });
      yield* buildAppUnderTest({
        layers: {
          providerService: {
            streamEvents: Stream.fromPubSub(quotaChanges),
            listSessions: () =>
              Effect.sync(() => {
                inventoryReads++;
                if (replaceDuringInventory) {
                  sequence++;
                  if (replaceDuringInventory === "runtime")
                    currentRuntimeId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
                  else if (replaceDuringInventory === "workspace")
                    currentWorkspace = path.join(process.cwd(), "different-quota-worktree");
                  else environmentChanged = true;
                }
                if (unrelatedDuringInventory) sequence++;
                return [
                  {
                    threadId: defaultThreadId,
                    provider: ProviderDriverKind.make("claudeAgent"),
                    providerInstanceId: instanceId,
                    subagentRuntimeId: runtimeId,
                    cwd,
                    status: "ready" as const,
                    runtimeMode: "full-access" as const,
                    createdAt: now,
                    updatedAt: now,
                    ...(present ? { quotaReport: report } : {}),
                    commandCatalogConfigurationKey: claudeCommandsConfigurationKey({
                      config: DEFAULT_SERVER_SETTINGS.providers.claudeAgent,
                      enabled: true,
                    }),
                  },
                ];
              }),
            sendTurn: () => Effect.die("passive quota must not send a turn"),
          },
          providerRegistry: {
            refresh: () => Effect.die("passive quota must not probe providers"),
            refreshInstance: () => Effect.die("passive quota must not probe providers"),
          },
          serverSettings: {
            getSettings: Effect.sync(settingsSnapshot),
          },
          projectionSnapshotQuery: {
            getShellSnapshot: () =>
              Effect.sync(() => {
                const snapshot = {
                  snapshotSequence: sequence,
                  projects: [
                    {
                      ...project,
                      workspaceRoot: currentWorkspace,
                      additionalWorkspaceRoots: [],
                      repositoryIdentity: null,
                    },
                  ],
                  threads: [
                    makeDefaultOrchestrationThreadShell({
                      modelSelection: { instanceId, model: "claude-sonnet-5" },
                      archivedAt: archived ? now : null,
                      session: {
                        threadId: defaultThreadId,
                        providerName: "claudeAgent",
                        providerInstanceId: instanceId,
                        subagentRuntimeId: currentRuntimeId,
                        status: "ready",
                        runtimeMode: "full-access",
                        activeTurnId: null,
                        lastError: null,
                        updatedAt: now,
                      },
                    }),
                  ],
                  updatedAt: now,
                };
                // One-shot and continuous rows both advance only unrelated
                // projection metadata after a coherent selected shell.
                if (moveDuringAssembly || unrelatedDuringEveryAssembly) sequence++;
                moveDuringAssembly = false;
                if (replaceDuringAssembly) {
                  const replacement = replaceDuringAssembly;
                  replaceDuringAssembly = undefined;
                  sequence++;
                  if (replacement === "runtime")
                    currentRuntimeId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
                  else if (replacement === "workspace")
                    currentWorkspace = path.join(process.cwd(), "different-quota-worktree");
                  else environmentChanged = true;
                }
                return snapshot;
              }),
            getSnapshotSequence: () => Effect.sync(() => ({ snapshotSequence: sequence })),
          },
        },
      });
      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const wsUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        ownerCookie,
      );
      const input = { instanceId, session: { threadId: defaultThreadId, runtimeId } };
      const first = (url: string, selection: typeof input | { instanceId: typeof instanceId }) =>
        Effect.scoped(
          withWsRpcClient(url, (client) =>
            client[WS_METHODS.serverSubscribeProviderQuota](selection).pipe(
              Stream.take(1),
              Stream.runCollect,
              Effect.map(Array.from),
            ),
          ),
        );
      assert.deepEqual(yield* first(wsUrl, input), [{ report }]);
      // Reconnection obtains a new current inventory, not a retained RPC reply.
      assert.deepEqual(yield* first(wsUrl, { instanceId }), [{ report }]);
      present = false;
      assert.deepEqual(yield* first(wsUrl, input), [{ report: null }]);
      present = true;
      for (const replacement of ["runtime", "workspace", "configuration"] as const) {
        replaceDuringInventory = replacement;
        assert.deepEqual(yield* first(wsUrl, input), [{ report: null }]);
        replaceDuringInventory = undefined;
        currentRuntimeId = runtimeId;
        currentWorkspace = cwd;
        environmentChanged = false;
      }
      assert.equal(inventoryReads, 6);
      unrelatedDuringInventory = true;
      assert.deepEqual(yield* first(wsUrl, input), [{ report }]);
      unrelatedDuringInventory = false;
      moveDuringAssembly = true;
      assert.deepEqual(yield* first(wsUrl, input), [{ report }]);
      unrelatedDuringEveryAssembly = true;
      assert.deepEqual(yield* first(wsUrl, input), [{ report }]);
      unrelatedDuringEveryAssembly = false;
      assert.equal(inventoryReads, 9);
      for (const replacement of ["runtime", "workspace", "configuration"] as const) {
        replaceDuringAssembly = replacement;
        assert.deepEqual(yield* first(wsUrl, input), [{ report: null }]);
        currentRuntimeId = runtimeId;
        currentWorkspace = cwd;
        environmentChanged = false;
      }
      // A selected binding changing inside authority assembly never admits
      // an inventory read, even if its invalidation has not been consumed.
      assert.equal(inventoryReads, 9);
      for (const wrong of [
        { ...input, instanceId: ProviderInstanceId.make("different-account") },
        {
          ...input,
          session: { ...input.session, runtimeId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
        },
      ])
        assert.deepEqual(yield* first(wsUrl, wrong), [{ report: null }]);
      archived = true;
      assert.deepEqual(yield* first(wsUrl, input), [{ report: null }]);
      assert.equal(inventoryReads, 9);
      archived = false;
      configuredEnabled = false;
      assert.deepEqual(yield* first(wsUrl, input), [{ report: null }]);
      assert.equal(inventoryReads, 9);
      configuredEnabled = true;
      environmentChanged = true;
      assert.deepEqual(yield* first(wsUrl, input), [{ report: null }]);
      assert.equal(inventoryReads, 10);
      environmentChanged = false;
      const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: { cookie: ownerCookie },
      });
      const { credential } = (yield* pairing.json) as { credential: string };
      const guestUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        yield* getAuthenticatedSessionCookieHeader(credential),
      );
      assert.deepEqual(yield* first(guestUrl, input), [{ report: null }]);
      assert.equal(inventoryReads, 10);
      yield* Effect.scoped(
        withWsRpcClient(guestUrl, (client) =>
          Effect.gen(function* () {
            const initial = yield* Deferred.make<void>();
            const finished = yield* Deferred.make<void>();
            const denied: unknown[] = [];
            const receiver = yield* client[WS_METHODS.serverSubscribeProviderQuota](input).pipe(
              Stream.ensuring(Deferred.succeed(finished, undefined)),
              Stream.runForEach((value) =>
                Effect.gen(function* () {
                  denied.push(value);
                  yield* Deferred.succeed(initial, undefined);
                }),
              ),
              Effect.forkScoped,
            );
            yield* Deferred.await(initial);
            // Let the synthetic websocket deliver any terminal frame. A denied
            // stream stays open, so a live client has no completion to retry.
            // The synthetic WebSocket's native event loop owns delivery; keep
            // this existing observation wait outside the virtual Effect clock.
            // @effect-diagnostics-next-line globalTimers:off
            yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
            assert.equal(yield* Deferred.isDone(finished), false);
            assert.deepEqual(denied, [{ report: null }]);
            assert.equal(inventoryReads, 10);
            yield* Fiber.interrupt(receiver);
            assert.equal(yield* Deferred.isDone(finished), true);
          }),
        ),
      );
      // The native adapter emits only a content-free invalidation. A live
      // subscriber re-reads current inventory; the event itself has no report.
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.gen(function* () {
            const initial = yield* Deferred.make<void>();
            const cleared = yield* Deferred.make<void>();
            const values: unknown[] = [];
            const receiver = yield* client[WS_METHODS.serverSubscribeProviderQuota](input).pipe(
              Stream.take(2),
              Stream.runForEach((value) =>
                Effect.gen(function* () {
                  values.push(value);
                  yield* Deferred.succeed(value.report === null ? cleared : initial, undefined);
                }),
              ),
              Effect.forkScoped,
            );
            yield* Deferred.await(initial);
            present = false;
            yield* PubSub.publish(quotaChanges, {
              eventId: EventId.make("quota-invalidated"),
              type: "session.configured",
              provider: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: instanceId,
              threadId: defaultThreadId,
              subagentRuntimeId: runtimeId,
              createdAt: now,
              payload: { config: {}, quotaReportChanged: true },
            });
            yield* Deferred.await(cleared);
            yield* Fiber.join(receiver);
            assert.deepEqual(values, [{ report }, { report: null }]);
          }),
        ),
      );
      assert.equal(inventoryReads, 12);
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("routes owner usage-reset confirmations only to the mocked provider action", () =>
    Effect.gen(function* () {
      const calls: unknown[] = [];
      const confirmationId = "00000000-0000-4000-8000-000000000001";
      yield* buildAppUnderTest({
        layers: {
          providerRegistry: {
            usageReset: (input) =>
              Effect.sync(() => {
                calls.push(input);
                return {
                  rateLimits: null,
                  confirmationId,
                  outcome: input.action === "redeem" ? ("nothingToReset" as const) : null,
                  retrying: false,
                };
              }),
          },
        },
      });
      const wsUrl = yield* getWsServerUrl("/ws");
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.gen(function* () {
            yield* client[WS_METHODS.serverUsageReset]({
              action: "preview",
              instanceId: ProviderInstanceId.make("codex-personal"),
            });
            assert.lengthOf(calls, 1);
            const result = yield* client[WS_METHODS.serverUsageReset]({
              action: "redeem",
              instanceId: ProviderInstanceId.make("codex-personal"),
              confirmationId,
            });
            assert.equal(result.outcome, "nothingToReset");
          }),
        ),
      );
      assert.deepEqual(calls, [
        { action: "preview", instanceId: "codex-personal" },
        { action: "redeem", instanceId: "codex-personal", confirmationId },
      ]);
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "rejects usage reset reads and redemption from a paired non-owner before provider access",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        yield* buildAppUnderTest({
          layers: {
            providerRegistry: {
              usageReset: () =>
                Effect.sync(() => {
                  calls += 1;
                  return { rateLimits: null, confirmationId: null, outcome: null, retrying: false };
                }),
            },
          },
        });
        const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: yield* getAuthenticatedSessionCookieHeader() },
        });
        const { credential } = (yield* pairing.json) as { credential: string };
        const cookie = yield* getAuthenticatedSessionCookieHeader(credential);
        const wsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          cookie,
        );
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.gen(function* () {
              const error = yield* client[WS_METHODS.serverUsageReset]({
                action: "preview",
                instanceId: ProviderInstanceId.make("codex"),
              }).pipe(Effect.flip);
              assert.include(error.message, "owner connection");
              yield* client[WS_METHODS.serverUsageReset]({
                action: "redeem",
                instanceId: ProviderInstanceId.make("codex"),
                confirmationId: "00000000-0000-4000-8000-000000000001",
              }).pipe(Effect.flip);
            }),
          ),
        );
        assert.equal(calls, 0);
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "reads private activity diagnostics only on an explicit owner request with exact identity",
    () =>
      Effect.gen(function* () {
        const calls: OrchestrationThreadActivityDiagnosticInput[] = [];
        const diagnostic: ProviderDiagnosticSnapshot = {
          version: 1,
          observedAt: "2026-10-12T00:00:00.000Z",
          source: "codex.app-server.notification",
          method: "error",
          native: { threadId: "private-native-thread", turnId: "private-native-turn" },
          message: "Connection interrupted",
          json: '{"error":{"message":"Connection interrupted","requestId":"private-request"}}',
          redacted: false,
          truncated: false,
          omittedFields: false,
        };
        yield* buildAppUnderTest({
          layers: {
            projectionSnapshotQuery: {
              getThreadActivityDiagnostic: (input) =>
                Effect.sync(() => {
                  calls.push(input);
                  return { ...input, diagnostic: input.turnId === null ? null : diagnostic };
                }),
            },
          },
        });
        const wsUrl = yield* getWsServerUrl("/ws");
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.gen(function* () {
              // Establishing the ordinary authenticated stream must not fetch a
              // private snapshot. Only this narrow explicit disclosure RPC does.
              assert.deepEqual(calls, []);
              const input = {
                threadId: ThreadId.make("thread-private-diagnostic"),
                turnId: TurnId.make("turn-private-diagnostic"),
                activityId: EventId.make("activity-private-diagnostic"),
              };
              const result =
                yield* client[ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic](input);
              assert.deepEqual(result, { ...input, diagnostic });
              assert.deepEqual(calls, [input]);
              const nullTurnInput = { ...input, turnId: null };
              const unavailable =
                yield* client[ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic](nullTurnInput);
              assert.deepEqual(unavailable, { ...nullTurnInput, diagnostic: null });
              assert.deepEqual(calls, [input, nullTurnInput]);
            }),
          ),
        );
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "denies private activity diagnostics to a paired client before any private reader access",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        yield* buildAppUnderTest({
          layers: {
            projectionSnapshotQuery: {
              getThreadActivityDiagnostic: (input) =>
                Effect.sync(() => {
                  calls += 1;
                  return { ...input, diagnostic: null };
                }),
            },
          },
        });
        // The fixture mints a scoped client session through the real auth
        // exchange. It does not assume possession of ordinary read access means
        // ownership, and never reads a user's credentials or provider profile.
        const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: yield* getAuthenticatedSessionCookieHeader() },
        });
        const { credential } = (yield* pairing.json) as { credential: string };
        const cookie = yield* getAuthenticatedSessionCookieHeader(credential);
        const wsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          cookie,
        );
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.gen(function* () {
              for (const turnId of [TurnId.make("turn-private-diagnostic"), null]) {
                const error = yield* client[ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic]({
                  threadId: ThreadId.make("thread-private-diagnostic"),
                  turnId,
                  activityId: EventId.make("activity-private-diagnostic"),
                }).pipe(Effect.flip);
                assert.equal(
                  error.message,
                  "Diagnostic details require an owner connection over HTTPS or the same machine.",
                );
                assert.equal(error.cause, undefined);
              }
            }),
          ),
        );
        assert.equal(calls, 0);
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("returns a content-free diagnostic reader failure to the owner", () =>
    Effect.gen(function* () {
      let calls = 0;
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            getThreadActivityDiagnostic: () =>
              Effect.suspend(() => {
                calls += 1;
                return Effect.fail(
                  new PersistenceSqlError({
                    operation: "private-diagnostic-reader",
                    detail: "private-reader-failure-sentinel",
                    cause: { json: "private-diagnostic-json-sentinel" },
                  }),
                );
              }),
          },
        },
      });
      const wsUrl = yield* getWsServerUrl("/ws");
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.gen(function* () {
            const error = yield* client[ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic]({
              threadId: ThreadId.make("thread-private-diagnostic"),
              turnId: TurnId.make("turn-private-diagnostic"),
              activityId: EventId.make("activity-private-diagnostic"),
            }).pipe(Effect.flip);
            assert.equal(error.message, "Diagnostic details are unavailable for this activity.");
            assert.equal(error.cause, undefined);
            assert.notMatch(
              encodeJsonText(error),
              /private-reader-failure-sentinel|private-diagnostic-json-sentinel/u,
            );
          }),
        ),
      );
      assert.equal(calls, 1);
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "refuses new private diagnostic queries on the same owner socket after revocation",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        yield* buildAppUnderTest({
          layers: {
            projectionSnapshotQuery: {
              getThreadActivityDiagnostic: (input) =>
                Effect.sync(() => {
                  calls += 1;
                  return { ...input, diagnostic: null };
                }),
            },
          },
        });
        const { wsUrl, revoke } = yield* makeRevocableDiagnosticOwnerSocket();
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.gen(function* () {
              const input = {
                threadId: ThreadId.make("revoked-diagnostic-owner-thread"),
                turnId: TurnId.make("revoked-diagnostic-owner-turn"),
                activityId: EventId.make("revoked-diagnostic-owner-activity"),
              };
              assert.deepEqual(
                yield* client[ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic](input),
                { ...input, diagnostic: null },
              );
              assert.equal(calls, 1);
              yield* revoke();
              // Retain this exact upgraded socket rather than reconnecting and
              // accidentally qualifying only the existing upgrade auth check.
              const error = yield* client[ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic](
                input,
              ).pipe(Effect.flip);
              if (
                error.message ===
                "Diagnostic details require a current authenticated owner session."
              ) {
                assert.equal(error.cause, undefined);
              } else {
                assert.isNotEmpty(error.message);
              }
              assert.equal(calls, 1);
            }),
          ),
        );
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("refuses private diagnostics after the upgraded owner's parent session expires", () =>
    Effect.gen(function* () {
      const liveClock = yield* Clock.Clock;
      let now = TEST_EPOCH.epochMilliseconds;
      const admissionClock: Clock.Clock = {
        currentTimeMillisUnsafe: () => now,
        currentTimeMillis: Effect.sync(() => now),
        currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
        monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
        monotonicTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
        // Only session-observation time is controlled. Delegate every sleep to
        // the existing clock: advancing TestClock across a 30-day session would
        // iteratively drain all due sleeps, obscuring this admission boundary.
        // Native socket timing and the existing test deadline stay unchanged.
        sleep: (duration) => liveClock.sleep(duration),
      };
      yield* Effect.gen(function* () {
        let calls = 0;
        yield* buildAppUnderTest({
          layers: {
            projectionSnapshotQuery: {
              getThreadActivityDiagnostic: (input) =>
                Effect.sync(() => {
                  calls += 1;
                  return { ...input, diagnostic: null };
                }),
            },
          },
        });
        const owner = yield* bootstrapBrowserSession();
        assert.equal(owner.response.status, 200);
        const ownerCookie = owner.cookie?.split(";")[0] ?? "";
        assert.isNotEmpty(ownerCookie);
        const parentExpiresAt = Date.parse(owner.body.expiresAt);
        assert.isTrue(Number.isFinite(parentExpiresAt));
        assert.isAbove(parentExpiresAt, now);
        const wsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          ownerCookie,
        );
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.gen(function* () {
              const input = {
                threadId: ThreadId.make("expired-diagnostic-owner-thread"),
                turnId: null,
                activityId: EventId.make("expired-diagnostic-owner-activity"),
              };
              yield* client[ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic](input);
              assert.equal(calls, 1);
              // Move to the actual server-minted parent expiry, not a guessed
              // TTL. Equality must refuse the same socket before a new query.
              now = parentExpiresAt;
              const error = yield* client[ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic](
                input,
              ).pipe(Effect.flip);
              assert.equal(
                error.message,
                "Diagnostic details require a current authenticated owner session.",
              );
              assert.equal(error.cause, undefined);
              assert.equal(calls, 1);
            }),
          ),
        );
      }).pipe(Effect.provideService(Clock.Clock, admissionClock));
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "revalidates the exact owner after a pending query before releasing private bytes",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let calls = 0;
        const privateSentinel = "synthetic-pending-private-diagnostic-do-not-release";
        const diagnostic: ProviderDiagnosticSnapshot = {
          version: 1,
          observedAt: "2026-10-12T00:00:00.000Z",
          source: "synthetic.error",
          native: {},
          message: privateSentinel,
          json: encodeJsonText({ error: { message: privateSentinel } }),
          redacted: false,
          truncated: false,
          omittedFields: false,
        };
        yield* buildAppUnderTest({
          layers: {
            projectionSnapshotQuery: {
              getThreadActivityDiagnostic: (input) =>
                Effect.gen(function* () {
                  calls += 1;
                  yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(release);
                  return { ...input, diagnostic };
                }),
            },
          },
        });
        const { wsUrl, revoke } = yield* makeRevocableDiagnosticOwnerSocket();
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.gen(function* () {
              const input = {
                threadId: ThreadId.make("pending-diagnostic-owner-thread"),
                turnId: TurnId.make("pending-diagnostic-owner-turn"),
                activityId: EventId.make("pending-diagnostic-owner-activity"),
              };
              const pending = yield* client[ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic](
                input,
              ).pipe(Effect.flip, Effect.forkChild);
              yield* Deferred.await(entered);
              assert.equal(calls, 1);
              yield* revoke();
              yield* Deferred.succeed(release, undefined);
              const error = yield* Fiber.join(pending);
              if (
                error.message ===
                "Diagnostic details require a current authenticated owner session."
              ) {
                assert.equal(error.cause, undefined);
              } else {
                assert.isNotEmpty(error.message);
              }
              assert.notMatch(
                encodeJsonText(error),
                /synthetic-pending-private-diagnostic-do-not-release/u,
              );
              // Immediate socket teardown or post-query fence must still block
              // subsequent requests on that same now-revoked connection.
              const nextError = yield* client[ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic](
                input,
              ).pipe(Effect.flip);
              assert.notMatch(
                encodeJsonText(nextError),
                /synthetic-pending-private-diagnostic-do-not-release/u,
              );
              assert.equal(calls, 1);
            }).pipe(Effect.ensuring(Deferred.succeed(release, undefined))),
          ),
        );
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "keeps private reads available after the socket upgrade token expires while its parent stays active",
    () =>
      Effect.gen(function* () {
        const liveClock = yield* Clock.Clock;
        let now = TEST_EPOCH.epochMilliseconds;
        const admissionClock: Clock.Clock = {
          currentTimeMillisUnsafe: () => now,
          currentTimeMillis: Effect.sync(() => now),
          currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
          monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
          currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
          monotonicTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
          // Advancing all sleeps also advances the RPC client's five-second
          // heartbeat before native Pong I/O can settle, risking a reconnect.
          // Change only auth observation time; retain real socket sleeps and
          // the existing test deadline, as in the parent-expiry fixture above.
          sleep: (duration) => liveClock.sleep(duration),
        };
        yield* Effect.gen(function* () {
          let calls = 0;
          yield* buildAppUnderTest({
            layers: {
              projectionSnapshotQuery: {
                getThreadActivityDiagnostic: (input) =>
                  Effect.sync(() => {
                    calls += 1;
                    return { ...input, diagnostic: null };
                  }),
              },
            },
          });
          const owner = yield* bootstrapBearerSession();
          assert.equal(owner.response.status, 200);
          const ownerToken = owner.body.sessionToken ?? "";
          assert.isNotEmpty(ownerToken);
          const parentExpiresAt = Date.parse(owner.body.expiresAt);
          assert.isTrue(Number.isFinite(parentExpiresAt));
          const issued = yield* HttpClient.post("/api/auth/ws-token", {
            headers: { authorization: `Bearer ${ownerToken}` },
          });
          assert.equal(issued.status, 200);
          const upgrade = (yield* issued.json) as {
            readonly token: string;
            readonly expiresAt: string;
          };
          const upgradeExpiresAt = Date.parse(upgrade.expiresAt);
          assert.isTrue(Number.isFinite(upgradeExpiresAt));
          assert.isAbove(upgradeExpiresAt, now);
          assert.isAbove(parentExpiresAt, upgradeExpiresAt);
          const wsUrl = `${yield* getWsServerUrl("/ws", { authenticated: false })}?wsToken=${encodeURIComponent(upgrade.token)}`;
          yield* Effect.scoped(
            withWsRpcClient(wsUrl, (client) =>
              Effect.gen(function* () {
                const input = {
                  threadId: ThreadId.make("active-parent-diagnostic-thread"),
                  turnId: null,
                  activityId: EventId.make("active-parent-diagnostic-activity"),
                };
                // A returned private RPC proves this actual WebSocket was
                // upgraded and authenticated before the controlled expiry.
                assert.deepEqual(
                  yield* client[ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic](input),
                  { ...input, diagnostic: null },
                );
                assert.equal(calls, 1);
                // Expire at the exact server-minted boundary, not a guessed
                // TTL. A new native upgrade must refuse the same credential,
                // while this already-admitted socket validates its live parent.
                now = upgradeExpiresAt;
                const refusedUpgrade = yield* getWebSocketUpgradeResponseHeaders(wsUrl);
                assert.match(refusedUpgrade[":status"] ?? "", /^HTTP\/1\.1 401\b/u);
                assert.equal(calls, 1);
                assert.deepEqual(
                  yield* client[ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic](input),
                  { ...input, diagnostic: null },
                );
                assert.equal(calls, 2);
              }),
            ),
          );
        }).pipe(Effect.provideService(Clock.Clock, admissionClock));
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("boots the owner workspace and reviews provider history on the same socket", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("workspace-history-review");
      const now = "2026-12-22T00:00:00.000Z";
      yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at)
        VALUES(${threadId},NULL,'Review',${now},${now})`;
      yield* buildAppUnderTest({ layers: { sqlClient: sql } });
      const wsUrl = yield* getWsServerUrl("/ws");
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.gen(function* () {
            // A successful HTTP readiness probe alone cannot prove the renderer
            // can subscribe. Exercise the real authenticated WebSocket upgrade.
            const config = yield* client[WS_METHODS.serverGetConfig]({});
            assert.equal(config.environment.environmentId, testEnvironmentDescriptor.environmentId);
            const [shell] = yield* client[ORCHESTRATION_WS_METHODS.subscribeShell]({}).pipe(
              Stream.take(1),
              Stream.runCollect,
            );
            assert.equal(shell?.kind, "snapshot");
            const preview = yield* client[ORCHESTRATION_WS_METHODS.previewThreadDeletion]({
              threadId,
              trashCommandId: CommandId.make("workspace-trash"),
            });
            assert.isTrue(preview.enabled);
            assert.deepEqual(preview.providers, []);
            assert.isNotEmpty(preview.ticket);
          }),
        ),
      );
    }).pipe(
      Effect.provide(
        SqlitePersistenceTest.pipe(Layer.provideMerge(makeProductionHttpServerTestLayer())),
      ),
    ),
  );

  it.effect("orders the hard-delete RPC across provider, ingestion, and engine barriers", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const config = yield* buildAppUnderTest({
        layers: {
          providerService: {
            quiesceThreadForHardDelete: () =>
              Effect.sync(() => {
                calls.push("provider-quiesced");
              }),
          },
          providerRuntimeIngestion: {
            retireThreadForHardDelete: () =>
              Effect.sync(() => {
                calls.push("ingestion-retired-and-drained");
              }),
            completeThreadHardDelete: () =>
              Effect.sync(() => {
                calls.push("ingestion-confirmed");
              }),
          },
          orchestrationEngine: {
            reserveThreadForHardDelete: () =>
              Effect.sync(() => {
                calls.push("engine-reserved");
              }),
            retireThreadForHardDelete: () =>
              Effect.sync(() => {
                calls.push("engine-tombstoned");
              }),
            purgeHardDeletedThread: () =>
              Effect.sync(() => {
                calls.push("engine-purged");
                return { deleted: true as const };
              }),
          },
        },
      });

      // The purge released this chat's last claim on a saved video. No timer
      // may be needed before the owner's deleted recording leaves the disk.
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const released = path.join(config.stateDir, "chat-videos", "a".repeat(64));
      yield* fileSystem.makeDirectory(path.dirname(released), { recursive: true });
      yield* fileSystem.writeFileString(released, "released video");
      const videos = yield* HttpClient.get("/api/chat-videos?threadId=t&messageId=m");
      assert.equal(videos.status, 401);

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.hardDeleteThread]({
            threadId: ThreadId.make("thread-hard-delete-order"),
          }),
        ),
      );

      assert.deepEqual(result, { deleted: true });
      assert.deepEqual(calls, [
        "engine-reserved",
        "provider-quiesced",
        "ingestion-retired-and-drained",
        "engine-tombstoned",
        "engine-purged",
        "ingestion-confirmed",
      ]);
      assert.isFalse(yield* fileSystem.exists(released));
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "refuses hardDeleteThread with expectedDeletedAt before stopping if already restored and when restore races mid-request",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fileSystem = yield* FileSystem.FileSystem;
        const tempBaseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cafecode-hard-delete-race-",
        });
        const derivedPaths = yield* deriveServerPaths(tempBaseDir, undefined);
        const testConfigLayer = ServerConfig.layerTest(process.cwd(), tempBaseDir);
        const infraDeps = Layer.mergeAll(
          RepositoryIdentityResolverLive,
          OrchestrationCommandReceiptRepositoryLive,
          OrchestrationEventStoreLive,
        ).pipe(
          Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
          Layer.provideMerge(testConfigLayer),
          Layer.provideMerge(NodeServices.layer),
        );
        const projectionInfra = OrchestrationProjectionSnapshotQueryLive.pipe(
          Layer.provideMerge(OrchestrationProjectionPipelineLive),
          Layer.provideMerge(infraDeps),
        );
        const engineAndProjection = OrchestrationEngineLive.pipe(
          Layer.provide(OrchestrationProjectionSnapshotQueryLive),
          Layer.provide(OrchestrationProjectionPipelineLive),
          Layer.provideMerge(projectionInfra),
        );
        const orchestrationCtx = yield* Layer.build(engineAndProjection);
        const orchestrationEngine = yield* Effect.service(OrchestrationEngineService).pipe(
          Effect.provide(orchestrationCtx),
        );
        const projectionSnapshotQuery = yield* Effect.service(ProjectionSnapshotQuery).pipe(
          Effect.provide(orchestrationCtx),
        );

        const projectId = ProjectId.make("project-ws-trash-race");
        const midRaceThreadId = ThreadId.make("thread-ws-mid-race");
        const lateRestoreThreadId = ThreadId.make("thread-ws-late-restore");
        const preRestoredThreadId = ThreadId.make("thread-ws-pre-restored");
        const instanceId = ProviderInstanceId.make("codex");
        const quiescedThreads: ThreadId[] = [];
        let completedCount = 0;
        let restoreDuringFence: string | undefined;

        yield* orchestrationEngine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-ws-trash-project"),
          projectId,
          title: "WS Trash Race",
          workspaceRoot: tempBaseDir,
          createdAt: "2026-01-01T00:00:00.000Z",
        });

        const seedTrashThread = (threadId: ThreadId, tag: string) =>
          Effect.gen(function* () {
            yield* orchestrationEngine.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`cmd-ws-create-${tag}`),
              threadId,
              projectId,
              title: `Chat ${tag}`,
              modelSelection: { instanceId, model: "gpt-5.3-codex" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt: "2026-01-01T00:00:01.000Z",
            });
            yield* orchestrationEngine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make(`cmd-ws-msg-${tag}`),
              threadId,
              message: {
                messageId: MessageId.make(`msg-ws-${tag}`),
                role: "user",
                text: `Survive ${tag}`,
                attachments: [],
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              createdAt: "2026-01-01T00:00:02.000Z",
            });
            yield* orchestrationEngine.dispatch({
              type: "thread.delete",
              commandId: CommandId.make(`cmd-ws-del-${tag}`),
              threadId,
            });
            const [row] = yield* sql<{ readonly deletedAt: string | null }>`
              SELECT deleted_at AS "deletedAt" FROM projection_threads WHERE thread_id = ${threadId}
            `;
            return IsoDateTime.make(row!.deletedAt!);
          });

        const midRaceDeletedAt = yield* seedTrashThread(midRaceThreadId, "mid-race");
        const lateRestoreDeletedAt = yield* seedTrashThread(lateRestoreThreadId, "late-restore");
        const preRestoredDeletedAt = yield* seedTrashThread(preRestoredThreadId, "pre-restored");

        // Restore preRestoredThreadId before the WS request arrives.
        yield* orchestrationEngine.dispatch({
          type: "thread.restore",
          commandId: CommandId.make("cmd-ws-restore-pre"),
          threadId: preRestoredThreadId,
        });

        // A restored parent can own a live group whose only chat is hidden
        // from the active shell. Review and purge it over the same socket.
        const groupId = ThreadGroupId.make("ws-trash-group");
        const memberId = ThreadId.make("ws-trash-archived-member");
        const createdAt = "2026-01-01T00:00:03.000Z";
        yield* orchestrationEngine.dispatch({
          type: "thread.group.create",
          commandId: CommandId.make("cmd-ws-create-group"),
          groupId,
          ownerThreadId: preRestoredThreadId,
          title: "Workers",
          provenance: {
            creationPath: "mcp-launch",
            attribution: "launch-claim",
            recordedAt: createdAt,
          },
          createdAt,
        });
        yield* orchestrationEngine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-ws-create-member"),
          threadId: memberId,
          groupId,
          projectId,
          title: "Archived member",
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt,
        });
        yield* orchestrationEngine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd-ws-archive-member"),
          threadId: memberId,
        });

        yield* buildAppUnderTest({
          config: { baseDir: tempBaseDir, ...derivedPaths },
          layers: {
            sqlClient: sql,
            orchestrationEngine: {
              ...orchestrationEngine,
              reserveThreadForHardDelete: (input) =>
                Effect.gen(function* () {
                  if (input.threadId === midRaceThreadId) {
                    // Lands after the request's own pre-check passed but ahead
                    // of the engine's serialized reservation.
                    yield* orchestrationEngine
                      .dispatch({
                        type: "thread.restore",
                        commandId: CommandId.make("cmd-ws-restore-mid-race"),
                        threadId: midRaceThreadId,
                      })
                      .pipe(Effect.orDie);
                  }
                  yield* orchestrationEngine.reserveThreadForHardDelete!(input);
                }),
            },
            projectionSnapshotQuery,
            providerService: {
              quiesceThreadForHardDelete: ({ threadId }) =>
                Effect.gen(function* () {
                  quiescedThreads.push(threadId);
                  if (threadId === lateRestoreThreadId) {
                    // The provider fence is permanent for this process, so a
                    // restore from here on would bring back a dead chat.
                    const exit = yield* Effect.exit(
                      orchestrationEngine.dispatch({
                        type: "thread.restore",
                        commandId: CommandId.make("cmd-ws-restore-late"),
                        threadId: lateRestoreThreadId,
                      }),
                    );
                    restoreDuringFence = exit._tag;
                  }
                }),
            },
            providerRuntimeIngestion: {
              retireThreadForHardDelete: () => Effect.void,
              completeThreadHardDelete: () =>
                Effect.sync(() => {
                  completedCount += 1;
                }),
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.gen(function* () {
              // Pre-check refuses before quiescing when already restored.
              const preResult = yield* client[ORCHESTRATION_WS_METHODS.hardDeleteThread]({
                threadId: preRestoredThreadId,
                expectedDeletedAt: preRestoredDeletedAt,
              });
              assert.deepEqual(preResult, { deleted: false, skippedReason: "restored" });
              const retainedPreResult = yield* client[
                ORCHESTRATION_WS_METHODS.hardDeleteThreadKeepingWorkspace
              ]({
                threadId: preRestoredThreadId,
                expectedDeletedAt: preRestoredDeletedAt,
                expectedDeletionId: null,
              });
              assert.deepEqual(retainedPreResult, { deleted: false, skippedReason: "restored" });
              assert.deepEqual(quiescedThreads, []);

              // A restore ahead of the reservation wins, and nothing was fenced.
              const midResult = yield* client[ORCHESTRATION_WS_METHODS.hardDeleteThread]({
                threadId: midRaceThreadId,
                expectedDeletedAt: midRaceDeletedAt,
              });
              assert.deepEqual(midResult, { deleted: false, skippedReason: "restored" });
              assert.deepEqual(quiescedThreads, []);
              assert.equal(completedCount, 0);

              // A restore after the reservation loses, and the deletion finishes.
              const lateResult = yield* client[ORCHESTRATION_WS_METHODS.hardDeleteThread]({
                threadId: lateRestoreThreadId,
                expectedDeletedAt: lateRestoreDeletedAt,
              });
              assert.deepEqual(lateResult, { deleted: true });
              assert.equal(restoreDuringFence, "Failure");
              assert.deepEqual(quiescedThreads, [lateRestoreThreadId]);
              assert.equal(completedCount, 1);

              const review = yield* client[ORCHESTRATION_WS_METHODS.previewThreadGroupDeletion]({
                groupId,
              });
              assert.deepEqual(review.threadIds, [memberId]);
              assert.equal(review.archivedCount, 1);
              // A missing wire field would silently turn this stale review
              // into an unconditional group deletion.
              const stale = yield* Effect.exit(
                client[ORCHESTRATION_WS_METHODS.dispatchReviewedThreadGroupCommand]({
                  type: "thread.group.delete",
                  commandId: CommandId.make("cmd-ws-stale-review"),
                  groupId,
                  expectedMembership: { ...review, threadIds: [] },
                }),
              );
              assert.equal(stale._tag, "Failure");
              const expectedDeletionId = CommandId.make("cmd-ws-reviewed-trash");
              yield* client[ORCHESTRATION_WS_METHODS.dispatchReviewedThreadGroupCommand]({
                type: "thread.group.delete",
                commandId: expectedDeletionId,
                groupId,
                expectedMembership: review,
              });
              // No history ticket is necessary to enforce local scope.
              const skipped = yield* client[ORCHESTRATION_WS_METHODS.hardDeleteReviewedThread]({
                threadId: memberId,
                expectedDeletionId: CommandId.make("different-trash-command"),
              });
              assert.deepEqual(skipped, { deleted: false, skippedReason: "restored" });
              const skippedRetainingFiles = yield* client[
                ORCHESTRATION_WS_METHODS.hardDeleteThreadKeepingWorkspace
              ]({
                threadId: memberId,
                expectedDeletionId: CommandId.make("different-trash-command"),
              });
              assert.deepEqual(skippedRetainingFiles, {
                deleted: false,
                skippedReason: "restored",
              });
              assert.deepEqual(quiescedThreads, [lateRestoreThreadId]);
              const purged = yield* client[ORCHESTRATION_WS_METHODS.hardDeleteReviewedThread]({
                threadId: memberId,
                expectedDeletionId,
              });
              assert.deepEqual(purged, { deleted: true });
              assert.deepEqual(quiescedThreads, [lateRestoreThreadId, memberId]);
              assert.equal(completedCount, 2);
            }),
          ),
        );

        // Both restored chats and their messages survive with no tombstone.
        for (const [id, expectedText] of [
          [preRestoredThreadId, "Survive pre-restored"],
          [midRaceThreadId, "Survive mid-race"],
        ] as const) {
          const [row] = yield* sql<{ readonly deletedAt: string | null }>`
            SELECT deleted_at AS "deletedAt" FROM projection_threads WHERE thread_id = ${id}
          `;
          assert.deepEqual(row, { deletedAt: null });
          const messages = yield* sql<{ readonly text: string }>`
            SELECT text FROM projection_thread_messages WHERE thread_id = ${id}
          `;
          assert.deepEqual(messages, [{ text: expectedText }]);
          const tombstones = yield* sql`
            SELECT 1 FROM hard_deleted_threads WHERE thread_id = ${id}
          `;
          assert.lengthOf(tombstones, 0);
        }
      }).pipe(
        Effect.provide(
          SqlitePersistenceTest.pipe(Layer.provideMerge(makeProductionHttpServerTestLayer())),
        ),
      ),
  );

  it.effect(
    "does not read provider subagent history without an exact durable activity binding",
    () =>
      Effect.gen(function* () {
        const readSubagentDetail = vi.fn(
          (_input: { threadId: ThreadId; turnId: TurnId; subagentId: string }) =>
            Effect.succeed({
              provider: ProviderDriverKind.make("codex"),
              providerInstanceId: ProviderInstanceId.make("codex"),
              messages: [{ key: "m0", role: "assistant" as const, text: "must not be returned" }],
              gaps: [],
              truncated: false,
            }),
        );
        yield* buildAppUnderTest({
          layers: {
            projectionSnapshotQuery: {
              hasThreadTurnSubagentActivity: () => Effect.succeed(false),
            },
            providerService: { readSubagentDetail },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const result = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[ORCHESTRATION_WS_METHODS.getThreadTurnSubagentDetail]({
              threadId: ThreadId.make("thread-1"),
              turnId: TurnId.make("turn-1"),
              subagentId: "provider-child-unbound",
            }),
          ).pipe(Effect.exit),
        );

        assert.equal(Exit.isFailure(result), true);
        assert.equal(readSubagentDetail.mock.calls.length, 0);
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("rejects paired non-owner task controls before reaching the provider", () =>
    Effect.gen(function* () {
      const controlTask = vi.fn(() => Effect.succeed({ status: "accepted" as const }));
      yield* buildAppUnderTest({ layers: { providerService: { controlTask } } });
      const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: { cookie: yield* getAuthenticatedSessionCookieHeader() },
      });
      const { credential } = (yield* pairing.json) as { credential: string };
      const cookie = yield* getAuthenticatedSessionCookieHeader(credential);
      const wsUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        cookie,
      );
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.controlTask]({
            threadId: ThreadId.make("parent"),
            turnId: TurnId.make("turn"),
            providerInstanceId: ProviderInstanceId.make("claude"),
            runtimeId: SubagentRuntimeId.make("10000000-0000-4000-8000-000000000001"),
            taskId: "child",
            taskGeneration: "00000000-0000-4000-8000-000000000001",
            action: "stop",
          }),
        ).pipe(Effect.result),
      );
      assert.equal(result._tag, "Failure");
      assert.equal(controlTask.mock.calls.length, 0);
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("returns only canonical verified subagent text over the authenticated RPC", () =>
    Effect.gen(function* () {
      const readSubagentDetail = vi.fn(
        (_input: { threadId: ThreadId; turnId: TurnId; subagentId: string; historyId?: string }) =>
          Effect.succeed({
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            messages: [
              { key: "m0", role: "user" as const, text: "Audit the provider" },
              { key: "m8", role: "assistant" as const, text: "## Result\n\nComplete." },
            ],
            gaps: [{ afterMessageKey: "m0", omittedMessages: 7, omittedUtf8Bytes: 1_024 }],
            truncated: true,
          }),
      );
      const hasThreadTurnSubagentActivity = vi.fn(
        (input: {
          threadId: ThreadId;
          turnId: TurnId;
          subagentId: string;
          historyId?: string | undefined;
        }) => Effect.succeed(input.historyId === "history-bound"),
      );
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            hasThreadTurnSubagentActivity,
          },
          providerService: { readSubagentDetail },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const detail = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.getThreadTurnSubagentDetail]({
            threadId: ThreadId.make("thread-1"),
            turnId: TurnId.make("turn-1"),
            subagentId: "provider-child-bound",
            historyId: "history-bound",
          }),
        ),
      );

      assert.deepEqual(detail, {
        provider: ProviderDriverKind.make("codex"),
        messages: [
          { key: "m0", role: "user", text: "Audit the provider" },
          { key: "m8", role: "assistant", text: "## Result\n\nComplete." },
        ],
        gaps: [{ afterMessageKey: "m0", omittedMessages: 7, omittedUtf8Bytes: 1_024 }],
        truncated: true,
      });
      assert.deepEqual(hasThreadTurnSubagentActivity.mock.calls[0]?.[0], {
        threadId: ThreadId.make("thread-1"),
        turnId: TurnId.make("turn-1"),
        subagentId: "provider-child-bound",
        historyId: "history-bound",
      });
      assert.deepEqual(readSubagentDetail.mock.calls[0]?.[0], {
        threadId: ThreadId.make("thread-1"),
        turnId: TurnId.make("turn-1"),
        subagentId: "provider-child-bound",
        historyId: "history-bound",
      });
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("returns canonical Claude subagent detail over the provider-neutral RPC", () =>
    Effect.gen(function* () {
      const readSubagentDetail = vi.fn(
        (_input: { threadId: ThreadId; turnId: TurnId; subagentId: string; historyId?: string }) =>
          Effect.succeed({
            provider: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: ProviderInstanceId.make("claude-primary"),
            messages: [
              { key: "m0", role: "user" as const, text: "Review the Claude child" },
              { key: "m1", role: "assistant" as const, text: "Review complete." },
            ],
            gaps: [],
            truncated: false,
          }),
      );
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            hasThreadTurnSubagentActivity: () => Effect.succeed(true),
          },
          providerService: { readSubagentDetail },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const detail = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.getThreadTurnSubagentDetail]({
            threadId: ThreadId.make("thread-claude"),
            turnId: TurnId.make("turn-claude"),
            subagentId: "claude-task-1",
            historyId: "claude-agent-1",
          }),
        ),
      );

      assert.deepEqual(detail, {
        provider: ProviderDriverKind.make("claudeAgent"),
        messages: [
          { key: "m0", role: "user", text: "Review the Claude child" },
          { key: "m1", role: "assistant", text: "Review complete." },
        ],
        gaps: [],
        truncated: false,
      });
      assert.deepEqual(readSubagentDetail.mock.calls[0]?.[0], {
        threadId: ThreadId.make("thread-claude"),
        turnId: TurnId.make("turn-claude"),
        subagentId: "claude-task-1",
        historyId: "claude-agent-1",
      });
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("negotiates websocket compression and carries a large RPC response", () =>
    Effect.gen(function* () {
      const largeEnvironmentLabel = `Production transport ${"payload-".repeat(768)}`;
      yield* buildAppUnderTest({
        layers: {
          serverEnvironment: {
            getDescriptor: Effect.succeed({
              ...testEnvironmentDescriptor,
              label: largeEnvironmentLabel,
            }),
          },
        },
      });

      const bootstrapUrl = yield* getHttpServerUrl("/api/auth/bootstrap");
      const bootstrapResponse = yield* Effect.promise(() =>
        fetch(bootstrapUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify({
            credential: defaultDesktopBootstrapToken,
          }),
        }),
      );
      const cookie = bootstrapResponse.headers.get("set-cookie");

      assert.equal(bootstrapResponse.status, 200);
      assert.isDefined(cookie);

      const wsUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        cookie?.split(";")[0] ?? "",
      );
      const negotiatedHeaders = yield* getWebSocketUpgradeResponseHeaders(wsUrl, {
        offerPerMessageDeflate: true,
      });
      const uncompressedHeaders = yield* getWebSocketUpgradeResponseHeaders(wsUrl, {
        offerPerMessageDeflate: false,
      });

      assertInclude(negotiatedHeaders[":status"] ?? "", "101");
      assertInclude(uncompressedHeaders[":status"] ?? "", "101");
      assertInclude(negotiatedHeaders["sec-websocket-extensions"] ?? "", "permessage-deflate");
      assertInclude(
        negotiatedHeaders["sec-websocket-extensions"] ?? "",
        "server_no_context_takeover",
      );
      assertInclude(
        negotiatedHeaders["sec-websocket-extensions"] ?? "",
        "client_no_context_takeover",
      );
      assert.equal(uncompressedHeaders["sec-websocket-extensions"] ?? "", "");

      const config = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverGetConfig]({})),
      );
      assert.equal(config.environment.label, largeEnvironmentLabel);
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("tracks websocket session connectivity across a real socket lifetime", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const { cookie } = yield* bootstrapBrowserSession();
      const sessionCookie = cookie?.split(";")[0] ?? "";
      assert.isNotEmpty(sessionCookie);

      const wsUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        sessionCookie,
      );
      const readCurrentClient = Effect.gen(function* () {
        const response = yield* HttpClient.get("/api/auth/clients", {
          headers: { cookie: sessionCookie },
        });
        const clients = (yield* response.json) as ReadonlyArray<{
          readonly connected: boolean;
          readonly current: boolean;
          readonly lastConnectedAt: string | null;
        }>;
        const current = clients.find((client) => client.current);
        assert.isDefined(current);
        return current;
      });

      const whileConnected = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.gen(function* () {
            yield* client[WS_METHODS.serverGetConfig]({});
            return yield* readCurrentClient;
          }),
        ),
      );
      assert.isTrue(whileConnected?.connected ?? false);
      assert.isNotNull(whileConnected?.lastConnectedAt ?? null);

      const waitForNetworkTurn = Effect.callback<void>((resume) => {
        // Preserve actual native WebSocket close delivery and cancellation.
        // @effect-diagnostics-next-line globalTimers:off
        const timeout = setTimeout(() => resume(Effect.void), 10);
        return Effect.sync(() => clearTimeout(timeout));
      });
      const afterClose = yield* waitForNetworkTurn.pipe(
        Effect.andThen(readCurrentClient),
        Effect.filterOrFail(
          (client) => client?.connected === false,
          () => new WebSocketDisconnectObservationError(),
        ),
        Effect.retry({ times: 100 }),
      );
      assert.isFalse(afterClose?.connected ?? true);
      assert.equal(afterClose?.lastConnectedAt, whileConnected?.lastConnectedAt);
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "rejects websocket rpc handshake when a session token is only provided via query string",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const { cookie } = yield* bootstrapBrowserSession();
        assert.isDefined(cookie);
        const sessionToken = extractSessionTokenFromSetCookie(cookie ?? "");
        const wsUrl = `${yield* getWsServerUrl("/ws", { authenticated: false })}?token=${encodeURIComponent(sessionToken)}`;

        const error = yield* Effect.flip(
          Effect.scoped(withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverGetConfig]({}))),
        );

        assert.equal(error._tag, "RpcClientError");
        assertInclude(String(error), "SocketOpenError");
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "accepts websocket rpc handshake with a dedicated websocket token in the query string",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const bearerToken = yield* getAuthenticatedBearerSessionToken();
        const wsTokenUrl = yield* getHttpServerUrl("/api/auth/ws-token");
        const wsTokenResponse = yield* Effect.promise(() =>
          fetch(wsTokenUrl, {
            method: "POST",
            headers: {
              authorization: `Bearer ${bearerToken}`,
            },
          }),
        );
        const wsTokenBody = (yield* Effect.promise(() => wsTokenResponse.json())) as {
          readonly token: string;
        };
        const wsUrl = `${yield* getWsServerUrl("/ws", { authenticated: false })}?wsToken=${encodeURIComponent(wsTokenBody.token)}`;

        const response = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverGetConfig]({})),
        );

        assert.equal(response.environment.environmentId, testEnvironmentDescriptor.environmentId);
        assert.equal(response.auth.policy, "desktop-managed-local");
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("serves attachment ids and URL-encoded paths", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const attachmentId = "thread-11111111-1111-4111-8111-111111111111";

      const config = yield* buildAppUnderTest();
      const attachmentByIdPath = resolveAttachmentRelativePath({
        attachmentsDir: config.attachmentsDir,
        relativePath: `${attachmentId}.bin`,
      });
      const attachmentPath = resolveAttachmentRelativePath({
        attachmentsDir: config.attachmentsDir,
        relativePath: "thread%20folder/message%20folder/file%20name.png",
      });
      assert.isNotNull(attachmentByIdPath, "Attachment ID path should be resolvable");
      assert.isNotNull(attachmentPath, "Attachment path should be resolvable");

      yield* fileSystem.makeDirectory(path.dirname(attachmentByIdPath), { recursive: true });
      yield* fileSystem.writeFileString(attachmentByIdPath, "attachment-ok");
      yield* fileSystem.makeDirectory(path.dirname(attachmentPath), { recursive: true });
      yield* fileSystem.writeFileString(attachmentPath, "attachment-encoded-ok");

      const cookie = yield* getAuthenticatedSessionCookieHeader();
      const idResponse = yield* HttpClient.get(`/attachments/${attachmentId}`, {
        // Attachment responses stream files. Closing these test connections avoids waiting for
        // the Node test server's keep-alive timeout when each scoped server is released.
        headers: { cookie, connection: "close" },
      });
      const encodedResponse = yield* HttpClient.get(
        "/attachments/thread%20folder/message%20folder/file%20name.png",
        {
          headers: { cookie, connection: "close" },
        },
      );
      assert.equal(idResponse.status, 200);
      assert.equal(yield* idResponse.text, "attachment-ok");
      assert.equal(encodedResponse.status, 200);
      assert.equal(yield* encodedResponse.text, "attachment-encoded-ok");
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "uploads arbitrary files before thread creation and serves inert authenticated downloads",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();
        const cookie = yield* getAuthenticatedSessionCookieHeader();
        const content = "<script>throw new Error('not executed')</script>\\section{TeX}";
        const upload = yield* HttpClient.post("/api/attachments", {
          headers: {
            cookie,
            "content-type": "text/html",
            "x-cafe-thread-id": "draft-files-thread",
            "x-cafe-attachment-name": "page.html",
          },
          body: HttpBody.uint8Array(new TextEncoder().encode(content), "text/html"),
        });
        assert.equal(upload.status, 201);
        const file = (yield* upload.json) as {
          id: string;
          type: string;
          name: string;
          sizeBytes: number;
        };
        assert.equal(file.type, "file");
        assert.equal(file.name, "page.html");
        assert.equal(file.sizeBytes, content.length);
        const response = yield* HttpClient.get(`/api/attachments/${file.id}`, {
          headers: { cookie, connection: "close" },
        });
        assert.equal(response.status, 200);
        assert.include(response.headers["content-type"], "application/octet-stream");
        assert.include(response.headers["content-disposition"], "attachment;");
        assert.equal(response.headers["x-content-type-options"], "nosniff");
        assert.equal(response.headers["cache-control"], "no-store");
        assert.equal(yield* response.text, content);
        const preview = yield* HttpClient.get(`/api/attachments/${file.id}?preview=text`, {
          headers: { cookie },
        });
        assert.deepEqual(yield* preview.json, { text: content, truncated: false });
        for (const path of [
          `/attachments/${file.id}`,
          `/attachments/${file.id}.metadata.json`,
          `/attachments/${file.id}.bin`,
        ]) {
          const denied = yield* HttpClient.get(path, { headers: { cookie } });
          assert.equal(denied.status, 404);
        }
        const unauthenticated = yield* HttpClient.get(`/api/attachments/${file.id}`);
        assert.equal(unauthenticated.status, 401);
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("retains acknowledged offline uploads and discards only exact provisional owners", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();
      const cookie = yield* getAuthenticatedSessionCookieHeader();
      const upload = (body: HttpBody.HttpBody = HttpBody.text("private document")) =>
        HttpClient.post("/api/attachments", {
          headers: {
            cookie,
            "x-cafe-thread-id": "future-retained",
            "x-cafe-attachment-name": "file.tex",
            "x-cafe-attachment-lifecycle": "provisional-v1",
          },
          body,
        });
      // Exercise the native chunked HTTP path above the former 25 MiB
      // per-file limit. Only one shared source buffer is needed on the client.
      const chunk = new Uint8Array(1024 * 1024).fill(65);
      const first = yield* upload(
        HttpBody.stream(Stream.fromIterable(Array<Uint8Array>(26).fill(chunk)), "text/plain"),
      );
      assert.equal(first.status, 201);
      assert.equal(first.headers["x-cafe-attachment-lifecycle"], "provisional-v1");
      const retained = (yield* first.json) as { id: string; sizeBytes: number };
      assert.equal(retained.sizeBytes, 26 * chunk.length);
      const second = yield* upload();
      const provisional = (yield* second.json) as { id: string };
      const action = (id: string, mode: "retain" | "discard", threadId = "future-retained") =>
        HttpClient.post(`/api/attachments/${id}/${mode}`, {
          headers: { cookie, "x-cafe-thread-id": threadId },
        });
      assert.equal((yield* action(retained.id, "retain", "other-thread")).status, 404);
      assert.equal((yield* action(retained.id, "retain")).status, 204);
      assert.equal((yield* action(retained.id, "discard")).status, 204);
      const preview = yield* HttpClient.get(`/api/attachments/${retained.id}?preview=text`, {
        headers: { cookie },
      });
      assert.equal(preview.status, 200);
      assert.deepEqual(yield* preview.json, { text: "A".repeat(64 * 1024), truncated: true });
      assert.equal((yield* action(provisional.id, "discard", "other-thread")).status, 204);
      assert.equal(
        (yield* HttpClient.get(`/api/attachments/${provisional.id}`, { headers: { cookie } }))
          .status,
        200,
      );
      assert.equal((yield* action(provisional.id, "discard")).status, 204);
      assert.equal((yield* action(provisional.id, "retain")).status, 404);
      assert.equal(
        (yield* HttpClient.get(`/api/attachments/${provisional.id}`, { headers: { cookie } }))
          .status,
        404,
      );
      assert.equal(
        (yield* HttpClient.post(`/api/attachments/${retained.id}/retain`, {
          headers: { "x-cafe-thread-id": "future-retained" },
        })).status,
        401,
      );
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("rejects file uploads without authentication or a valid target", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();
      const denied = yield* HttpClient.post("/api/attachments", { body: HttpBody.text("private") });
      assert.equal(denied.status, 401);
      const cookie = yield* getAuthenticatedSessionCookieHeader();
      const invalid = yield* HttpClient.post("/api/attachments", {
        headers: { cookie },
        body: HttpBody.text("private"),
      });
      assert.equal(invalid.status, 400);
      const malformed = yield* HttpClient.post("/api/attachments", {
        headers: { cookie, "x-cafe-thread-id": "%ZZ", "x-cafe-attachment-name": "file" },
        body: HttpBody.text("private"),
      });
      assert.equal(malformed.status, 400);
      const traversal = yield* HttpClient.get("/api/attachments/..%2fsecret", {
        headers: { cookie },
      });
      assert.equal(traversal.status, 404);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("uploads and serves authenticated sidebar branding images", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();
      const cookie = yield* getAuthenticatedSessionCookieHeader();

      const uploadResponse = yield* HttpClient.post("/api/branding/sidebar-image", {
        headers: {
          cookie,
          "content-type": "image/png",
        },
        body: HttpBody.uint8Array(tinyPngBytes, "image/png"),
      });
      const uploadBody = (yield* uploadResponse.json) as {
        readonly sidebarBrandImage: {
          readonly id: string;
          readonly url: string;
          readonly mimeType: string;
          readonly width: number;
          readonly height: number;
          readonly sizeBytes: number;
        };
      };

      assert.equal(uploadResponse.status, 200);
      assert.match(uploadBody.sidebarBrandImage.id, /^sha256-[a-f0-9]{64}\.png$/);
      assert.equal(
        uploadBody.sidebarBrandImage.url,
        `/api/branding/sidebar-image/${uploadBody.sidebarBrandImage.id}`,
      );
      assert.equal(uploadBody.sidebarBrandImage.mimeType, "image/png");
      assert.equal(uploadBody.sidebarBrandImage.width, 1);
      assert.equal(uploadBody.sidebarBrandImage.height, 1);
      assert.equal(uploadBody.sidebarBrandImage.sizeBytes, tinyPngBytes.byteLength);
      assert.isFalse(
        Object.values(uploadBody.sidebarBrandImage).some((value) =>
          String(value).includes("data:image"),
        ),
      );

      const imageResponse = yield* HttpClient.get(uploadBody.sidebarBrandImage.url, {
        headers: { cookie },
      });
      assert.equal(imageResponse.status, 200);
      assert.equal(
        getHeader(imageResponse.headers, "cache-control"),
        "private, max-age=31536000, immutable",
      );
      assert.include(getHeader(imageResponse.headers, "content-type") ?? "", "image/png");
      assert.deepEqual(
        Array.from(new Uint8Array(yield* imageResponse.arrayBuffer)),
        Array.from(tinyPngBytes),
      );
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("rejects unauthenticated sidebar branding image routes", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const uploadResponse = yield* HttpClient.post("/api/branding/sidebar-image", {
        headers: {
          "content-type": "image/png",
        },
        body: HttpBody.uint8Array(tinyPngBytes, "image/png"),
      });
      const imageResponse = yield* HttpClient.get(
        "/api/branding/sidebar-image/sha256-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png",
      );

      assert.equal(uploadResponse.status, 401);
      assert.equal(imageResponse.status, 401);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("rejects invalid sidebar branding uploads and missing images safely", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();
      const cookie = yield* getAuthenticatedSessionCookieHeader();

      const unsupportedResponse = yield* HttpClient.post("/api/branding/sidebar-image", {
        headers: {
          cookie,
          "content-type": "image/svg+xml",
        },
        body: HttpBody.uint8Array(tinyPngBytes, "image/svg+xml"),
      });
      const invalidResponse = yield* HttpClient.post("/api/branding/sidebar-image", {
        headers: {
          cookie,
          "content-type": "image/png",
        },
        body: HttpBody.uint8Array(new Uint8Array([1, 2, 3, 4]), "image/png"),
      });
      const missingResponse = yield* HttpClient.get(
        "/api/branding/sidebar-image/sha256-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png",
        { headers: { cookie } },
      );

      assert.equal(unsupportedResponse.status, 415);
      assert.equal(invalidResponse.status, 400);
      assert.equal(missingResponse.status, 404);
      assert.isFalse((yield* unsupportedResponse.text).includes("data:image"));
      assert.isFalse((yield* invalidResponse.text).includes("data:image"));
      assert.isFalse((yield* missingResponse.text).includes("data:image"));
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("proxies browser OTLP trace exports through the server", () =>
    Effect.gen(function* () {
      const upstreamRequests: Array<{
        readonly body: string;
        readonly contentType: string | null;
      }> = [];
      const localTraceRecords: Array<unknown> = [];
      const payload = {
        resourceSpans: [
          {
            resource: {
              attributes: [
                {
                  key: "service.name",
                  value: { stringValue: "cafe-code-web" },
                },
              ],
            },
            scopeSpans: [
              {
                scope: {
                  name: "effect",
                  version: "4.0.0-beta.43",
                },
                spans: [
                  {
                    traceId: "11111111111111111111111111111111",
                    spanId: "2222222222222222",
                    parentSpanId: "3333333333333333",
                    name: "RpcClient.server.getSettings",
                    kind: 3,
                    startTimeUnixNano: "1000000",
                    endTimeUnixNano: "2000000",
                    attributes: [
                      {
                        key: "rpc.method",
                        value: { stringValue: "server.getSettings" },
                      },
                    ],
                    events: [
                      {
                        name: "http.request",
                        timeUnixNano: "1500000",
                        attributes: [
                          {
                            key: "http.status_code",
                            value: { intValue: "200" },
                          },
                        ],
                      },
                    ],
                    links: [],
                    status: {
                      code: "STATUS_CODE_OK",
                    },
                    flags: 1,
                  },
                ],
              },
            ],
          },
        ],
      };

      const collector = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const NodeHttp = await import("node:http");

          return await new Promise<{
            readonly close: () => Promise<void>;
            readonly url: string;
          }>((resolve, reject) => {
            const server = NodeHttp.createServer((request, response) => {
              const chunks: Buffer[] = [];
              request.on("data", (chunk) => {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
              });
              request.on("end", () => {
                upstreamRequests.push({
                  body: Buffer.concat(chunks).toString("utf8"),
                  contentType: request.headers["content-type"] ?? null,
                });
                response.statusCode = 204;
                response.end();
              });
            });

            server.on("error", reject);
            server.listen(0, "127.0.0.1", () => {
              const address = server.address();
              if (!address || typeof address === "string") {
                reject(new Error("Expected TCP collector address"));
                return;
              }

              resolve({
                url: `http://127.0.0.1:${address.port}/v1/traces`,
                close: () =>
                  new Promise<void>((resolveClose, rejectClose) => {
                    server.close((error) => {
                      if (error) {
                        rejectClose(error);
                        return;
                      }
                      resolveClose();
                    });
                  }),
              });
            });
          });
        }),
        ({ close }) => Effect.promise(close),
      );

      yield* buildAppUnderTest({
        config: {
          otlpTracesUrl: collector.url,
        },
        layers: {
          browserTraceCollector: {
            record: (records) =>
              Effect.sync(() => {
                localTraceRecords.push(...records);
              }),
          },
        },
      });

      const response = yield* HttpClient.post("/api/observability/v1/traces", {
        headers: {
          cookie: yield* getAuthenticatedSessionCookieHeader(),
          "content-type": "application/json",
          origin: new URL(yield* getHttpServerUrl("/")).origin,
        },
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        body: HttpBody.text(JSON.stringify(payload), "application/json"),
      });

      assert.equal(response.status, 204);
      assert.equal(response.headers["access-control-allow-origin"], "*");
      assert.deepEqual(localTraceRecords, [
        {
          type: "otlp-span",
          name: "RpcClient.server.getSettings",
          traceId: "11111111111111111111111111111111",
          spanId: "2222222222222222",
          parentSpanId: "3333333333333333",
          sampled: true,
          kind: "client",
          startTimeUnixNano: "1000000",
          endTimeUnixNano: "2000000",
          durationMs: 1,
          attributes: {
            "rpc.method": "server.getSettings",
          },
          resourceAttributes: {
            "service.name": "cafe-code-web",
          },
          scope: {
            name: "effect",
            version: "4.0.0-beta.43",
            attributes: {},
          },
          events: [
            {
              name: "http.request",
              timeUnixNano: "1500000",
              attributes: {
                "http.status_code": "200",
              },
            },
          ],
          links: [],
          status: {
            code: "STATUS_CODE_OK",
          },
        },
      ]);
      assert.deepEqual(upstreamRequests, [
        {
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          body: JSON.stringify(payload),
          contentType: "application/json",
        },
      ]);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("rejects cross-origin cookie-authenticated browser OTLP trace batches with 403", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        layers: {
          browserTraceCollector: {
            record: () => Effect.void,
          },
        },
      });
      const payload = { resourceSpans: [] };
      const cookieRejected = yield* HttpClient.post("/api/observability/v1/traces", {
        headers: {
          cookie: yield* getAuthenticatedSessionCookieHeader(),
          "content-type": "application/json",
          origin: "http://localhost:5733",
        },
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        body: HttpBody.text(JSON.stringify(payload), "application/json"),
      });
      assert.equal(cookieRejected.status, 403);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "allows cross-origin browser OTLP trace batches authenticated via bearer session token",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest({
          layers: {
            browserTraceCollector: {
              record: () => Effect.void,
            },
          },
        });
        const payload = { resourceSpans: [] };
        const { body: bearerBody } = yield* bootstrapBearerSession();
        const bearerAllowed = yield* HttpClient.post("/api/observability/v1/traces", {
          headers: {
            authorization: `Bearer ${bearerBody.sessionToken}`,
            "content-type": "application/json",
            origin: "http://localhost:5733",
          },
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          body: HttpBody.text(JSON.stringify(payload), "application/json"),
        });
        assert.equal(bearerAllowed.status, 204);
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("responds to browser OTLP trace preflight requests with CORS headers", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const url = yield* getHttpServerUrl("/api/observability/v1/traces");
      const response = yield* Effect.promise(() =>
        fetch(url, {
          method: "OPTIONS",
          headers: {
            origin: "http://localhost:5733",
            "access-control-request-method": "POST",
            "access-control-request-headers": "content-type",
          },
        }),
      );

      assert.equal(response.status, 204);
      assert.equal(response.headers.get("access-control-allow-origin"), "*");
      assert.deepEqual(splitHeaderTokens(response.headers.get("access-control-allow-methods")), [
        "GET",
        "OPTIONS",
        "POST",
      ]);
      assert.deepEqual(splitHeaderTokens(response.headers.get("access-control-allow-headers")), [
        "authorization",
        "b3",
        "content-type",
        "mcp-protocol-version",
        "traceparent",
        "x-cafe-attachment-lifecycle",
        "x-cafe-attachment-name",
        "x-cafe-content-scope",
        "x-cafe-provider-instance",
        "x-cafe-thread-id",
      ]);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "stores browser OTLP trace exports locally when no upstream collector is configured",
    () =>
      Effect.gen(function* () {
        const localTraceRecords: Array<unknown> = [];
        const payload = yield* makeBrowserOtlpPayload("client.test");
        const resourceSpan = payload.resourceSpans[0];
        const scopeSpan = resourceSpan?.scopeSpans[0];
        const span = scopeSpan?.spans[0];

        assert.notEqual(resourceSpan, undefined);
        assert.notEqual(scopeSpan, undefined);
        assert.notEqual(span, undefined);
        if (!resourceSpan || !scopeSpan || !span) {
          return;
        }

        yield* buildAppUnderTest({
          layers: {
            browserTraceCollector: {
              record: (records) =>
                Effect.sync(() => {
                  localTraceRecords.push(...records);
                }),
            },
          },
        });

        const response = yield* HttpClient.post("/api/observability/v1/traces", {
          headers: {
            cookie: yield* getAuthenticatedSessionCookieHeader(),
            "content-type": "application/json",
          },
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          body: HttpBody.text(JSON.stringify(payload), "application/json"),
        });

        assert.equal(response.status, 204);
        assert.equal(localTraceRecords.length, 1);
        const record = localTraceRecords[0] as {
          readonly type: string;
          readonly name: string;
          readonly traceId: string;
          readonly spanId: string;
          readonly kind: string;
          readonly attributes: Readonly<Record<string, unknown>>;
          readonly events: ReadonlyArray<unknown>;
          readonly links: ReadonlyArray<unknown>;
          readonly scope: {
            readonly name?: string;
            readonly attributes: Readonly<Record<string, unknown>>;
          };
          readonly resourceAttributes: Readonly<Record<string, unknown>>;
          readonly status?: {
            readonly code?: string;
          };
        };

        assert.equal(record.type, "otlp-span");
        assert.equal(record.name, span.name);
        assert.equal(record.traceId, span.traceId);
        assert.equal(record.spanId, span.spanId);
        assert.equal(record.kind, "internal");
        assert.deepEqual(record.attributes, {});
        assert.deepEqual(record.events, []);
        assert.deepEqual(record.links, []);
        assert.equal(record.scope.name, scopeSpan.scope.name);
        assert.deepEqual(record.scope.attributes, {});
        assert.equal(record.resourceAttributes["service.name"], "cafe-code-web");
        assert.equal(record.status?.code, String(span.status.code));
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("returns 404 for missing attachment id lookups", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const response = yield* HttpClient.get(
        "/attachments/missing-11111111-1111-4111-8111-111111111111",
        {
          headers: {
            cookie: yield* getAuthenticatedSessionCookieHeader(),
          },
        },
      );
      assert.equal(response.status, 404);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("rejects websocket rpc handshake when session authentication is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-auth-required-" });
      yield* fs.writeFileString(
        path.join(workspaceDir, "needle-file.ts"),
        "export const needle = 1;",
      );

      yield* buildAppUnderTest();

      const wsUrl = yield* getWsServerUrl("/ws", { authenticated: false });
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.filesystemBrowse]({
            partialPath: workspaceDir,
            cwd: workspaceDir,
          }),
        ).pipe(Effect.result),
      );

      assertTrue(result._tag === "Failure");
      const failureMessage = String(result.failure);
      assertTrue(
        failureMessage.includes("SocketOpenError") || failureMessage.includes("SocketCloseError"),
      );
      assertTrue(
        failureMessage.includes("Unauthorized") ||
          failureMessage.includes("An error occurred during Open"),
      );
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect("routes websocket rpc subscribeServerConfig streams snapshot then update", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const providerRefreshCalls = yield* Ref.make(0);
      const providers = [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready" as const,
          auth: { status: "authenticated" as const },
          checkedAt: "2026-04-11T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ] as const;
      const changeEvent = {
        keybindings: [],
        issues: [],
      } as const;

      yield* buildAppUnderTest({
        config: {
          otlpTracesUrl: "http://localhost:4318/v1/traces",
          otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        },
        layers: {
          keybindings: {
            loadConfigState: Effect.succeed({
              keybindings: [],
              issues: [],
            }),
            streamChanges: Stream.succeed(changeEvent),
          },
          providerRegistry: {
            getProviders: Effect.succeed(providers),
            refresh: () =>
              Ref.update(providerRefreshCalls, (count) => count + 1).pipe(Effect.as(providers)),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const events = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.subscribeServerConfig]({}).pipe(Stream.take(2), Stream.runCollect),
        ),
      );

      const [first, second] = Array.from(events);
      assert.equal(first?.type, "snapshot");
      if (first?.type === "snapshot") {
        assert.equal(first.version, 1);
        assert.deepEqual(first.config.keybindings, []);
        assert.deepEqual(first.config.issues, []);
        assert.deepEqual(first.config.providers, providers);
        assert.equal(path.basename(first.config.observability.logsDirectoryPath), "logs");
        assert.equal(first.config.observability.localTracingEnabled, true);
        assert.equal(first.config.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");
        assert.equal(first.config.observability.otlpTracesEnabled, true);
        assert.equal(first.config.observability.otlpMetricsUrl, "http://localhost:4318/v1/metrics");
        assert.equal(first.config.observability.otlpMetricsEnabled, true);
        assert.deepEqual(first.config.settings, DEFAULT_SERVER_SETTINGS);
      }
      assert.deepEqual(second, {
        version: 1,
        type: "keybindingsUpdated",
        payload: { keybindings: [], issues: [] },
      });
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(providerRefreshCalls), 0);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("routes websocket rpc subscribeServerConfig emits provider status updates", () =>
    Effect.gen(function* () {
      const nextProviders = [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready" as const,
          auth: { status: "authenticated" as const },
          checkedAt: "2026-04-11T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ] as const;

      yield* buildAppUnderTest({
        layers: {
          keybindings: {
            loadConfigState: Effect.succeed({
              keybindings: [],
              issues: [],
            }),
            streamChanges: Stream.empty,
          },
          providerRegistry: {
            getProviders: Effect.succeed([]),
            streamChanges: Stream.succeed(nextProviders),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const events = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.subscribeServerConfig]({}).pipe(Stream.take(2), Stream.runCollect),
        ),
      );

      const [first, second] = Array.from(events);
      assert.equal(first?.type, "snapshot");
      if (first?.type === "snapshot") {
        assert.deepEqual(first.config.providers, []);
      }
      assert.deepEqual(second, {
        version: 1,
        type: "providerStatuses",
        payload: { providers: nextProviders },
      });
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "streams provider setup targets atomically with authenticated settings add, sharing change and removal",
    () =>
      Effect.gen(function* () {
        const id = ProviderInstanceId.make("debug-setup-account");
        const entry = {
          driver: ProviderDriverKind.make("codex"),
          enabled: false,
          environment: [
            { name: "OPENAI_API_KEY", value: "private-setup-fixture-secret", sensitive: true },
          ],
        };
        const initial = DEFAULT_SERVER_SETTINGS;
        const added = {
          ...initial,
          providerInstances: { ...initial.providerInstances, [id]: entry },
        };
        const shared = {
          ...added,
          providerInstances: {
            ...added.providerInstances,
            [id]: { ...entry, enabled: true, debugStateSharing: true },
          },
        };
        const removed = { ...initial, providerInstances: {} };
        yield* buildAppUnderTest({
          config: { dataProfile: "debug" },
          layers: {
            keybindings: { streamChanges: Stream.empty },
            providerRegistry: { getProviders: Effect.succeed([]), streamChanges: Stream.empty },
            serverSettings: {
              getSettings: Effect.succeed(initial),
              streamChanges: Stream.make(added, shared, removed),
            },
          },
        });
        const wsUrl = yield* getWsServerUrl("/ws");
        const events = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.subscribeServerConfig]({}).pipe(Stream.take(4), Stream.runCollect),
          ),
        );
        const [snapshot, add, change, remove] = Array.from(events);
        assert.strictEqual(snapshot?.type, "snapshot");
        assert.strictEqual(add?.type, "settingsUpdated");
        assert.strictEqual(change?.type, "settingsUpdated");
        assert.strictEqual(remove?.type, "settingsUpdated");
        if (
          add?.type !== "settingsUpdated" ||
          change?.type !== "settingsUpdated" ||
          remove?.type !== "settingsUpdated"
        )
          throw new Error("Expected settings receipts");
        assert.deepEqual(add.payload.providerDataProfiles?.[id]?.scope, "unconfigured");
        assert.isString(add.payload.providerDataProfiles?.[id]?.nativeHome);
        assert.strictEqual(add.payload.settings.providerInstances[id]?.enabled, false);
        assert.strictEqual(
          add.payload.settings.providerInstances[id]?.environment?.[0]?.valueRedacted,
          true,
        );
        assert.deepEqual(change.payload.providerDataProfiles?.[id], { scope: "shared" });
        assert.strictEqual(change.payload.settings.providerInstances[id]?.debugStateSharing, true);
        assert.isUndefined(remove.payload.providerDataProfiles?.[id]);
        assert.isUndefined(remove.payload.settings.providerInstances[id]);
        assert.notInclude(encodeJsonText(events), "private-setup-fixture-secret");
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "routes websocket rpc subscribeServerLifecycle replays snapshot and streams updates",
    () =>
      Effect.gen(function* () {
        const lifecycleEvents = [
          {
            version: 1 as const,
            sequence: 1,
            type: "welcome" as const,
            payload: {
              environment: testEnvironmentDescriptor,
              cwd: "/tmp/project",
              projectName: "project",
            },
          },
        ] as const;
        const liveEvents = Stream.make({
          version: 1 as const,
          sequence: 2,
          type: "ready" as const,
          payload: { at: "2026-01-01T00:00:00.000Z", environment: testEnvironmentDescriptor },
        });

        yield* buildAppUnderTest({
          layers: {
            serverLifecycleEvents: {
              snapshot: Effect.succeed({
                sequence: 1,
                events: lifecycleEvents,
              }),
              stream: liveEvents,
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const events = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.subscribeServerLifecycle]({}).pipe(Stream.take(2), Stream.runCollect),
          ),
        );

        const [first, second] = Array.from(events);
        assert.equal(first?.type, "welcome");
        assert.equal(first?.sequence, 1);
        assert.equal(second?.type, "ready");
        assert.equal(second?.sequence, 2);
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("creates a missing workspace root during websocket project.create dispatch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parentDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-project-create-" });
      const missingWorkspaceRoot = path.join(parentDir, "nested", "new-project");

      yield* buildAppUnderTest();

      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "project.create",
            commandId: CommandId.make("cmd-project-create-missing-root"),
            projectId: ProjectId.make("project-create-missing-root"),
            title: "New Project",
            workspaceRoot: missingWorkspaceRoot,
            createWorkspaceRootIfMissing: true,
            defaultModelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5-codex",
            },
            createdAt: "2026-01-01T00:00:00.000Z",
          }),
        ),
      );
      const stat = yield* fs.stat(missingWorkspaceRoot);

      assert.isAtLeast(response.sequence, 0);
      assert.equal(stat.type, "Directory");
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("routes websocket rpc projects.writeFile errors", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-project-write-" });

      yield* buildAppUnderTest();

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.projectsWriteFile]({
            cwd: workspaceDir,
            relativePath: "../escape.txt",
            contents: "nope",
          }),
        ).pipe(Effect.result),
      );

      assertTrue(result._tag === "Failure");
      assertTrue(result.failure._tag === "ProjectWriteFileError");
      assert.equal(
        result.failure.message,
        "Workspace file path must stay within the project root.",
      );
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "restricts client projects.writeFile to known workspaces while preserving owner access",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempBaseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "cafe-ws-write-base-",
        });
        const parentDir = yield* fs.makeTempDirectoryScoped({
          prefix: "cafe-ws-write-parent-",
        });
        const projectDir = path.join(parentDir, "proj");
        const prefixSiblingDir = path.join(parentDir, "proj-other");
        const additionalDir = path.join(parentDir, "additional");
        const worktreeDir = path.join(parentDir, "worktree");
        const deletedProjectDir = path.join(parentDir, "deleted-proj");
        const unknownDir = path.join(parentDir, "unknown");
        const missingDir = path.join(parentDir, "does-not-exist");
        const standaloneWorkspaceId = "11111111-2222-4333-8444-555555555555";
        const standaloneDir = path.join(
          tempBaseDir,
          "standalone-workspaces",
          standaloneWorkspaceId,
        );

        for (const dir of [
          projectDir,
          prefixSiblingDir,
          additionalDir,
          worktreeDir,
          deletedProjectDir,
          unknownDir,
          standaloneDir,
        ]) {
          yield* fs.makeDirectory(dir, { recursive: true });
        }

        const sql = yield* SqlClient.SqlClient;
        yield* buildAppUnderTest({
          config: {
            host: "0.0.0.0",
            baseDir: tempBaseDir,
          },
          layers: {
            sqlClient: sql,
          },
        });

        const nowIso = "2026-10-03T00:00:00.000Z";
        const additionalRootsJson = `["${additionalDir.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"]`;
        yield* sql`
          INSERT INTO projection_projects (
            project_id,
            title,
            workspace_root,
            additional_workspace_roots_json,
            scripts_json,
            created_at,
            updated_at
          )
          VALUES
            ('proj-live', 'Live Project', ${projectDir}, ${additionalRootsJson}, '[]', ${nowIso}, ${nowIso})
        `;
        yield* sql`
          INSERT INTO projection_projects (
            project_id,
            title,
            workspace_root,
            additional_workspace_roots_json,
            scripts_json,
            created_at,
            updated_at,
            deleted_at
          )
          VALUES
            ('proj-deleted', 'Deleted Project', ${deletedProjectDir}, '[]', '[]', ${nowIso}, ${nowIso}, ${nowIso})
        `;
        yield* sql`
          INSERT INTO projection_threads (
            thread_id,
            project_id,
            title,
            worktree_path,
            created_at,
            updated_at
          )
          VALUES
            ('thread-worktree', 'proj-live', 'Worktree Chat', ${worktreeDir}, ${nowIso}, ${nowIso}),
            ('thread-standalone', NULL, 'Standalone Chat', NULL, ${nowIso}, ${nowIso})
        `;
        yield* sql`
          INSERT INTO standalone_thread_workspaces (
            thread_id,
            workspace_id,
            created_at
          )
          VALUES
            ('thread-standalone', ${standaloneWorkspaceId}, ${nowIso})
        `;

        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie },
        });
        assert.equal(pairingResponse.status, 200);
        const pairingBody = (yield* pairingResponse.json) as { readonly credential: string };
        const clientCookie = yield* getAuthenticatedSessionCookieHeader(pairingBody.credential);

        const clientWsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          clientCookie,
        );
        const ownerWsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          ownerCookie,
        );

        yield* Effect.scoped(
          withWsRpcClient(clientWsUrl, (client) =>
            Effect.gen(function* () {
              // Client can save plans to a live project main folder, additional folder,
              // worktree chat folder, and standalone chat workspace.
              for (const [dir, label] of [
                [projectDir, "main"],
                [additionalDir, "additional"],
                [worktreeDir, "worktree"],
                [standaloneDir, "standalone"],
              ] as const) {
                const saved = yield* client[WS_METHODS.projectsWriteFile]({
                  cwd: dir,
                  relativePath: `plans/${label}.md`,
                  contents: `# ${label}\n`,
                });
                assert.equal(saved.relativePath, `plans/${label}.md`);
                assert.equal(
                  yield* fs.readFileString(path.join(dir, "plans", `${label}.md`)),
                  `# ${label}\n`,
                );
              }

              // Path traversal inside an allowed workspace is still rejected.
              const escapeResult = yield* client[WS_METHODS.projectsWriteFile]({
                cwd: projectDir,
                relativePath: "../escape.md",
                contents: "nope",
              }).pipe(Effect.result);
              assertTrue(escapeResult._tag === "Failure");
              assertTrue(escapeResult.failure._tag === "ProjectWriteFileError");
              assert.equal(
                escapeResult.failure.message,
                "Workspace file path must stay within the project root.",
              );

              // Unknown, non-existent, parent, prefix-sibling, and deleted-project folders are refused
              // with the same fixed error message and without creating files.
              const refusedDirs = [
                unknownDir,
                missingDir,
                parentDir,
                prefixSiblingDir,
                deletedProjectDir,
              ] as const;
              for (const dir of refusedDirs) {
                const refused = yield* client[WS_METHODS.projectsWriteFile]({
                  cwd: dir,
                  relativePath: "blocked.md",
                  contents: "blocked",
                }).pipe(Effect.result);
                assertTrue(refused._tag === "Failure");
                assertTrue(refused.failure._tag === "ProjectWriteFileError");
                assert.equal(refused.failure.message, "Workspace directory is not recognized.");
                assert.equal(yield* fs.exists(path.join(dir, "blocked.md")), false);
              }
            }),
          ),
        );

        // Owner sessions keep today's behavior for arbitrary folders.
        yield* Effect.scoped(
          withWsRpcClient(ownerWsUrl, (owner) =>
            Effect.gen(function* () {
              const saved = yield* owner[WS_METHODS.projectsWriteFile]({
                cwd: unknownDir,
                relativePath: "owner-plan.md",
                contents: "# Owner plan\n",
              });
              assert.equal(saved.relativePath, "owner-plan.md");
              assert.equal(
                yield* fs.readFileString(path.join(unknownDir, "owner-plan.md")),
                "# Owner plan\n",
              );
            }),
          ),
        );
      }).pipe(Effect.provide(Layer.merge(makeHttpServerTestLayer(), SqlitePersistenceTest))),
  );

  it.effect(
    "requires an active session for filesystem.browse while allowing active client sessions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const browseRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "cafe-ws-browse-auth-",
        });
        yield* fs.makeDirectory(path.join(browseRoot, "child-folder"));

        const liveClock = yield* Clock.Clock;
        let now = TEST_EPOCH.epochMilliseconds;
        const admissionClock: Clock.Clock = {
          currentTimeMillisUnsafe: () => now,
          currentTimeMillis: Effect.sync(() => now),
          currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
          monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
          currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
          monotonicTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
          sleep: (duration) => liveClock.sleep(duration),
        };

        yield* Effect.gen(function* () {
          yield* buildAppUnderTest({
            config: { host: "0.0.0.0" },
          });

          const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
          const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
            headers: { cookie: ownerCookie },
          });
          assert.equal(pairingResponse.status, 200);
          const pairingBody = (yield* pairingResponse.json) as { readonly credential: string };
          const clientBootstrap = yield* bootstrapBrowserSession(pairingBody.credential);
          assert.equal(clientBootstrap.response.status, 200);
          const clientCookie = clientBootstrap.cookie?.split(";")[0] ?? "";
          assert.isNotEmpty(clientCookie);
          const clientExpiresAt = Date.parse(clientBootstrap.body.expiresAt);
          assert.isTrue(Number.isFinite(clientExpiresAt));
          assert.isAbove(clientExpiresAt, now);

          const clientWsUrl = appendSessionCookieToWsUrl(
            yield* getWsServerUrl("/ws", { authenticated: false }),
            clientCookie,
          );

          yield* Effect.scoped(
            withWsRpcClient(clientWsUrl, (client) =>
              Effect.gen(function* () {
                const browsed = yield* client[WS_METHODS.filesystemBrowse]({
                  partialPath: `${browseRoot}/`,
                });
                assert.equal(
                  browsed.entries.some((entry) => entry.name === "child-folder"),
                  true,
                );

                // Expire the client session while the WebSocket stays open.
                now = clientExpiresAt;

                const expiredBrowse = yield* client[WS_METHODS.filesystemBrowse]({
                  partialPath: `${browseRoot}/`,
                }).pipe(Effect.result);
                assertTrue(expiredBrowse._tag === "Failure");
                assertTrue(expiredBrowse.failure._tag === "FilesystemBrowseError");
                assert.equal(
                  expiredBrowse.failure.message,
                  "The authenticated session is no longer active.",
                );
              }),
            ),
          );
        }).pipe(Effect.provideService(Clock.Clock, admissionClock));
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "requires an active session for sourceControl.lookupRepository and sourceControl.cloneRepository while allowing active client sessions",
    () =>
      Effect.gen(function* () {
        const liveClock = yield* Clock.Clock;
        let now = TEST_EPOCH.epochMilliseconds;
        const admissionClock: Clock.Clock = {
          currentTimeMillisUnsafe: () => now,
          currentTimeMillis: Effect.sync(() => now),
          currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
          monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
          currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
          monotonicTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
          sleep: (duration) => liveClock.sleep(duration),
        };
        let lookupCalls = 0;
        let cloneCalls = 0;
        yield* Effect.gen(function* () {
          yield* buildAppUnderTest({
            config: {
              host: "0.0.0.0",
            },
            layers: {
              sourceControlRepositoryService: {
                lookupRepository: () =>
                  Effect.sync(() => {
                    lookupCalls += 1;
                    return {
                      provider: "github" as const,
                      nameWithOwner: "octocat/repo",
                      url: "https://github.com/octocat/repo",
                      sshUrl: "git@github.com:octocat/repo.git",
                    };
                  }),
                cloneRepository: (input) =>
                  Effect.sync(() => {
                    cloneCalls += 1;
                    return {
                      cwd: input.destinationPath,
                      remoteUrl: input.remoteUrl ?? "https://github.com/octocat/repo",
                      repository: null,
                    };
                  }),
              },
            },
          });

          const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
          const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
            headers: { cookie: ownerCookie },
          });
          assert.equal(pairingResponse.status, 200);
          const pairingBody = (yield* pairingResponse.json) as { readonly credential: string };
          const clientBootstrap = yield* bootstrapBrowserSession(pairingBody.credential);
          assert.equal(clientBootstrap.response.status, 200);
          const clientCookie = clientBootstrap.cookie?.split(";")[0] ?? "";
          assert.isNotEmpty(clientCookie);
          const clientExpiresAt = Date.parse(clientBootstrap.body.expiresAt);
          assert.isTrue(Number.isFinite(clientExpiresAt));
          assert.isAbove(clientExpiresAt, now);

          const clientWsUrl = appendSessionCookieToWsUrl(
            yield* getWsServerUrl("/ws", { authenticated: false }),
            clientCookie,
          );

          yield* Effect.scoped(
            withWsRpcClient(clientWsUrl, (client) =>
              Effect.gen(function* () {
                // Active client session is allowed for both lookup and clone (not owner-only).
                const lookupResult = yield* client[WS_METHODS.sourceControlLookupRepository]({
                  provider: "github",
                  repository: "octocat/repo",
                });
                assert.equal(lookupResult.nameWithOwner, "octocat/repo");
                assert.equal(lookupCalls, 1);

                const cloneResult = yield* client[WS_METHODS.sourceControlCloneRepository]({
                  remoteUrl: "https://github.com/octocat/repo",
                  destinationPath: "/tmp/cloned-repo",
                });
                assert.equal(cloneResult.cwd, "/tmp/cloned-repo");
                assert.equal(cloneCalls, 1);

                // Expire the client session while the WebSocket remains open.
                now = clientExpiresAt;

                const expiredLookup = yield* client[WS_METHODS.sourceControlLookupRepository]({
                  provider: "github",
                  repository: "octocat/repo",
                }).pipe(Effect.result);
                assertTrue(expiredLookup._tag === "Failure");
                assertTrue(expiredLookup.failure._tag === "SourceControlRepositoryError");
                assert.equal(
                  expiredLookup.failure.detail,
                  "The authenticated session is no longer active.",
                );
                assert.equal(lookupCalls, 1);

                const expiredClone = yield* client[WS_METHODS.sourceControlCloneRepository]({
                  remoteUrl: "https://github.com/octocat/repo",
                  destinationPath: "/tmp/expired-clone",
                }).pipe(Effect.result);
                assertTrue(expiredClone._tag === "Failure");
                assertTrue(expiredClone.failure._tag === "SourceControlRepositoryError");
                assert.equal(
                  expiredClone.failure.detail,
                  "The authenticated session is no longer active.",
                );
                assert.equal(cloneCalls, 1);
              }),
            ),
          );
        }).pipe(Effect.provideService(Clock.Clock, admissionClock));
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("routes websocket rpc shell.openInEditor", () =>
    Effect.gen(function* () {
      let openedInput: { cwd: string; editor: EditorId } | null = null;
      yield* buildAppUnderTest({
        layers: {
          externalLauncher: {
            launchEditor: (input) =>
              Effect.sync(() => {
                openedInput = input;
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.shellOpenInEditor]({
            cwd: "/tmp/project",
            editor: "cursor",
          }),
        ),
      );

      assert.deepEqual(openedInput, { cwd: "/tmp/project", editor: "cursor" });
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("routes websocket rpc server.openSystemPromptFile", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const config = yield* buildAppUnderTest();

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverOpenSystemPromptFile]({})),
      );

      assert.equal(result.path, config.systemPromptPath);
      assert.isTrue(yield* fileSystem.exists(config.systemPromptPath));
      assert.equal(yield* fileSystem.readFileString(config.systemPromptPath), "");
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("routes websocket rpc shell.openInEditor errors", () =>
    Effect.gen(function* () {
      const externalLauncherError = new ExternalLauncherError({
        message: "Editor command not found: cursor",
      });
      yield* buildAppUnderTest({
        layers: {
          externalLauncher: {
            launchEditor: () => Effect.fail(externalLauncherError),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.shellOpenInEditor]({
            cwd: "/tmp/project",
            editor: "cursor",
          }),
        ).pipe(Effect.result),
      );

      assertFailure(result, externalLauncherError);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("routes websocket rpc shell.openTerminal", () =>
    Effect.gen(function* () {
      let openedInput: { cwd: string } | null = null;
      yield* buildAppUnderTest({
        layers: {
          externalLauncher: {
            launchTerminal: (input) =>
              Effect.sync(() => {
                openedInput = input;
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.shellOpenTerminal]({
            cwd: "/tmp/project",
          }),
        ),
      );

      assert.deepEqual(openedInput, { cwd: "/tmp/project" });
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("routes websocket rpc shell.openTerminal errors", () =>
    Effect.gen(function* () {
      const externalLauncherError = new ExternalLauncherError({
        message: "$TERMINAL needs to be set.",
      });
      yield* buildAppUnderTest({
        layers: {
          externalLauncher: {
            launchTerminal: () => Effect.fail(externalLauncherError),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.shellOpenTerminal]({
            cwd: "/tmp/project",
          }),
        ).pipe(Effect.result),
      );

      assertFailure(result, externalLauncherError);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("routes websocket rpc orchestration methods", () =>
    Effect.gen(function* () {
      const now = "2026-01-01T00:00:00.000Z";
      const snapshot = {
        snapshotSequence: 1,
        updatedAt: now,
        projects: [
          {
            id: ProjectId.make("project-a"),
            title: "Project A",
            workspaceRoot: "/tmp/project-a",
            defaultModelSelection,
            scripts: [],
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          },
        ],
        threads: [
          {
            id: ThreadId.make("thread-1"),
            projectId: ProjectId.make("project-a"),
            title: "Thread A",
            modelSelection: defaultModelSelection,
            interactionMode: "default" as const,
            runtimeMode: "full-access" as const,
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            latestTurn: null,
            messages: [],
            session: null,
            activities: [],
            proposedPlans: [],
            checkpoints: [],
            deletedAt: null,
          },
        ],
      };

      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            getSnapshot: () => Effect.succeed(snapshot),
          },
          orchestrationEngine: {
            dispatch: () => Effect.succeed({ sequence: 7 }),
            readEvents: () => Stream.empty,
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const dispatchResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.session.stop",
            commandId: CommandId.make("cmd-1"),
            threadId: ThreadId.make("thread-1"),
            createdAt: now,
          }),
        ),
      );
      assert.equal(dispatchResult.sequence, 7);

      const replayResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.replayEvents]({
            fromSequenceExclusive: 0,
          }),
        ),
      );
      assert.deepEqual(replayResult, []);
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("admits a visible Gemini quota refresh only for an authenticated owner", () =>
    Effect.gen(function* () {
      const refresh = vi.fn<ProviderRegistryShape["refreshInstanceAccountUsage"]>(() =>
        Effect.succeed([]),
      );
      yield* buildAppUnderTest({
        layers: { providerRegistry: { refreshInstanceAccountUsage: refresh } },
      });
      const instanceId = ProviderInstanceId.make("gemini-work");
      const read = (url: string) =>
        Effect.scoped(
          withWsRpcClient(url, (client) =>
            Stream.runHead(client[WS_METHODS.serverSubscribeGeminiQuotaRefresh]({ instanceId })),
          ),
        );
      const unauthenticatedUrl = yield* getWsServerUrl("/ws", { authenticated: false });
      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      assert.deepEqual(
        yield* read(appendSessionCookieToWsUrl(unauthenticatedUrl, ownerCookie)),
        Option.some(true),
      );
      const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: { cookie: ownerCookie },
      });
      const { credential } = (yield* pairing.json) as { credential: string };
      const pairedUrl = appendSessionCookieToWsUrl(
        unauthenticatedUrl,
        yield* getAuthenticatedSessionCookieHeader(credential),
      );
      assert.deepEqual(yield* read(pairedUrl), Option.some(false));
      assert.deepEqual(refresh.mock.calls, [[instanceId, ProviderDriverKind.make("gemini")]]);
    }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  for (const usageDriver of ["codex", "grok"] as const) {
    it.effect(
      `does not refresh ${usageDriver} account usage before a dispatched prompt settles`,
      () =>
        Effect.gen(function* () {
          const usageRefreshCalls = yield* Ref.make(0);
          const fullRefreshCalls = yield* Ref.make(0);
          const provider = {
            instanceId: defaultModelSelection.instanceId,
            driver: ProviderDriverKind.make(usageDriver),
            enabled: true,
            installed: true,
            version: "0.145.0",
            status: "ready" as const,
            auth: { status: "authenticated" as const, type: "chatgpt" as const },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          };

          yield* buildAppUnderTest({
            layers: {
              providerRegistry: {
                getProviders: Effect.succeed([provider]),
                refreshInstance: () =>
                  Ref.update(fullRefreshCalls, (count) => count + 1).pipe(Effect.as([provider])),
                refreshInstanceAccountUsage: () =>
                  Ref.update(usageRefreshCalls, (count) => count + 1).pipe(Effect.as([provider])),
              },
              orchestrationEngine: {
                dispatch: () => Effect.succeed({ sequence: 8 }),
                readEvents: () => Stream.empty,
              },
            },
          });

          const wsUrl = yield* getWsServerUrl("/ws");
          const createdAt = "2026-01-01T00:00:00.000Z";
          const result = yield* Effect.scoped(
            withWsRpcClient(wsUrl, (client) =>
              client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                type: "thread.turn.start",
                commandId: CommandId.make("cmd-prompt-usage-refresh"),
                threadId: defaultThreadId,
                message: {
                  messageId: MessageId.make("msg-prompt-usage-refresh"),
                  role: "user",
                  text: "hello",
                  attachments: [],
                },
                modelSelection: defaultModelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                createdAt,
              }),
            ),
          );

          assert.equal(result.sequence, 8);
          assert.equal(yield* Ref.get(usageRefreshCalls), 0);
          assert.equal(yield* Ref.get(fullRefreshCalls), 0);
        }).pipe(Effect.provide(makeHttpServerTestLayer())),
    );
  }

  it.effect("filters thread subscription events already covered by the snapshot", () =>
    Effect.gen(function* () {
      const now = "2026-01-01T00:00:00.000Z";
      const threadId = ThreadId.make("thread-1");
      const turnId = TurnId.make("turn-1");
      const thread = {
        id: threadId,
        projectId: ProjectId.make("project-a"),
        title: "Thread A",
        modelSelection: defaultModelSelection,
        interactionMode: "default" as const,
        runtimeMode: "full-access" as const,
        branch: null,
        worktreePath: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        latestTurn: {
          turnId,
          state: "completed" as const,
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          assistantMessageId: null,
        },
        messages: [],
        session: {
          threadId,
          status: "ready" as const,
          providerName: "codex",
          runtimeMode: "full-access" as const,
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        activities: [],
        proposedPlans: [],
        checkpoints: [],
        deletedAt: null,
      };
      const makeSessionSetEvent = (
        sequence: number,
        status: "ready" | "running",
      ): OrchestrationEvent => ({
        sequence,
        eventId: EventId.make(`event-thread-session-${sequence}`),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.session-set",
        payload: {
          threadId,
          session: {
            threadId,
            status,
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: status === "running" ? turnId : null,
            lastError: null,
            updatedAt: now,
          },
        },
      });

      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            getThreadWorkStatusById: () => Effect.die("unused management status read"),
            getThreadMessageTail: () => Effect.die("unused management message read"),
            getThreadDetailById: (inputThreadId) =>
              Effect.succeed(inputThreadId === threadId ? Option.some(thread) : Option.none()),
            getThreadDetailSnapshotById: (inputThreadId) =>
              Effect.succeed(
                inputThreadId === threadId
                  ? Option.some({ snapshotSequence: 10, thread })
                  : Option.none(),
              ),
          },
          orchestrationEngine: {
            streamDomainEvents: Stream.make(
              makeSessionSetEvent(10, "running"),
              makeSessionSetEvent(11, "ready"),
            ),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const items = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeThread]({ threadId }).pipe(
            // Thread subscriptions are intentionally long-lived: the server
            // merges the live event stream with a polling backfill stream so a
            // client cannot lose events in the snapshot/subscribe race. This
            // assertion only needs the initial snapshot and the first fresh
            // event after the snapshot cursor.
            Stream.take(2),
            Stream.runCollect,
            Effect.map((chunk) => Array.from(chunk)),
          ),
        ),
      );

      assert.equal(items.length, 2);
      assert.equal(items[0]?.kind, "snapshot");
      assert.equal(items[1]?.kind, "event");
      if (items[1]?.kind === "event") {
        assert.equal(items[1].event.sequence, 11);
      }
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("opens the owner shell with provider history deletion services available", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();
      const wsUrl = yield* getWsServerUrl("/ws");
      const initial = yield* withWsRpcClient(wsUrl, (client) =>
        client[ORCHESTRATION_WS_METHODS.subscribeShell]({}).pipe(Stream.runHead),
      );
      assert.equal(Option.getOrThrow(initial).kind, "snapshot");
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "streams current native child starts and retractions to the shell without an unrelated root event",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("shell-native-child-thread");
        const turnId = TurnId.make("shell-native-child-root");
        const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000321");
        const foreignRuntimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000322");
        const at = "2026-10-19T03:00:00.000Z";
        let session: NonNullable<OrchestrationThreadShell["session"]> = {
          threadId,
          subagentRuntimeId: runtimeId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: at,
        };
        const activities: OrchestrationThreadActivity[] = [];
        const events = yield* Queue.unbounded<OrchestrationEvent>();
        const received = yield* Queue.unbounded<OrchestrationShellStreamItem>();
        const shellReads: number[] = [];
        let sequence = 0;
        // The routing test uses the same native-work projection policy as the
        // renderer. The query remains authoritative: forwarding a stale event
        // must not promote a retired owner or a stopped session into live work.
        const currentShell = () => {
          const live = deriveLiveWorkObservations(activities, {
            subagentRuntimeId: session.subagentRuntimeId,
            orchestrationStatus: session.status,
          });
          return makeDefaultOrchestrationThreadShell({
            id: threadId,
            session,
            ...(session.status === "stopped" || session.status === "error"
              ? {}
              : {
                  liveWork: {
                    runtimeId,
                    taskCount: live.filter(({ observation }) => !observation.agent).length,
                    agentCount: live.filter(({ observation }) => observation.agent).length,
                  },
                }),
          });
        };
        const append = (kind: string, payload: unknown) =>
          Effect.gen(function* () {
            sequence += 1;
            const activity: OrchestrationThreadActivity = {
              id: EventId.make(`shell-child-activity-${sequence}`),
              sequence,
              kind,
              tone: "info",
              summary: "Native child",
              payload,
              turnId,
              createdAt: at,
            };
            activities.push(activity);
            yield* Queue.offer(events, {
              sequence,
              eventId: EventId.make(`shell-child-event-${sequence}`),
              type: "thread.activity-appended",
              aggregateKind: "thread",
              aggregateId: threadId,
              occurredAt: at,
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              payload: { threadId, activity },
            });
          });
        const child = (status: "active" | "waiting" | "completed", owner = runtimeId) => ({
          taskId: "native-child",
          subagent: { threadId: "native-child", runtimeId: owner, status },
        });
        yield* buildAppUnderTest({
          layers: {
            orchestrationEngine: { streamDomainEvents: Stream.fromQueue(events) },
            projectionSnapshotQuery: {
              getShellSnapshot: () =>
                Effect.sync(() => ({
                  snapshotSequence: 0,
                  projects: [],
                  threads: [currentShell()],
                  updatedAt: at,
                })),
              getThreadShellById: (id) =>
                Effect.sync(() => {
                  assert.equal(id, threadId);
                  shellReads.push(sequence);
                  return Option.some(currentShell());
                }),
            },
          },
        });
        const wsUrl = yield* getWsServerUrl("/ws");
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.gen(function* () {
              const reading = yield* client[ORCHESTRATION_WS_METHODS.subscribeShell]({}).pipe(
                Stream.tap((item) => Queue.offer(received, item)),
                Stream.runDrain,
                Effect.forkScoped,
              );
              const initial = yield* Queue.take(received);
              assert.equal(initial.kind, "snapshot");
              if (initial.kind !== "snapshot")
                return yield* Effect.die("Expected initial shell snapshot");
              assert.equal(initial.snapshot.threads[0]?.liveWork?.agentCount, 0);
              const expectUpdate = (count: number) =>
                Effect.gen(function* () {
                  const update = yield* Queue.take(received);
                  assert.equal(update.kind, "thread-upserted");
                  if (update.kind !== "thread-upserted")
                    return yield* Effect.die("Expected native shell refresh");
                  assert.equal(update.sequence, sequence);
                  assert.equal(update.thread.id, threadId);
                  assert.equal(update.thread.liveWork?.agentCount ?? 0, count);
                });
              yield* append("task.started", child("active"));
              yield* expectUpdate(1);
              yield* append("task.progress", child("waiting"));
              yield* expectUpdate(1);
              yield* append("task.completed", child("completed"));
              yield* expectUpdate(0);
              yield* append("task.started", child("active", foreignRuntimeId));
              yield* expectUpdate(0);
              session = { ...session, status: "stopped" };
              yield* append("task.started", child("active"));
              yield* expectUpdate(0);
              session = { ...session, status: "ready" };
              yield* append("task.started", child("active"));
              yield* expectUpdate(1);
              yield* append("task.progress", { ...child("active"), visibility: "ambient" });
              yield* expectUpdate(0);
              // These non-observations must not trigger a shell query. The exact
              // next native terminal event is the ordered delivery barrier, without
              // sleeps, a fresh root/session event or a snapshot reload.
              yield* append("task.started", {
                taskId: "native-child",
                subagent: { threadId: "native-child", runtimeId: "invalid", status: "active" },
              });
              yield* append("task.progress", {
                taskId: "codex-turn-start:root",
                nativeWorkRuntimeId: runtimeId,
              });
              yield* append("task.completed", child("completed"));
              yield* expectUpdate(0);
              assert.deepEqual(shellReads, [1, 2, 3, 4, 5, 6, 7, 10]);
              yield* Fiber.interrupt(reading);
            }),
          ),
        );
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("enriches replayed project events with repository identity metadata", () =>
    Effect.gen(function* () {
      const repositoryIdentity = {
        canonicalKey: "github.com/t3tools/t3code",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "git@github.com:T3Tools/t3code.git",
        },
        displayName: "T3Tools/t3code",
        provider: "github",
        owner: "T3Tools",
        name: "t3code",
      };

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            readEvents: (_fromSequenceExclusive) =>
              Stream.make({
                sequence: 1,
                eventId: EventId.make("event-1"),
                aggregateKind: "project",
                aggregateId: defaultProjectId,
                occurredAt: "2026-04-05T00:00:00.000Z",
                commandId: null,
                causationEventId: null,
                correlationId: null,
                metadata: {},
                type: "project.created",
                payload: {
                  projectId: defaultProjectId,
                  title: "Default Project",
                  workspaceRoot: "/tmp/default-project",
                  defaultModelSelection,
                  scripts: [],
                  createdAt: "2026-04-05T00:00:00.000Z",
                  updatedAt: "2026-04-05T00:00:00.000Z",
                },
              } satisfies Extract<OrchestrationEvent, { type: "project.created" }>),
          },
          repositoryIdentityResolver: {
            resolve: () => Effect.succeed(repositoryIdentity),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const replayResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.replayEvents]({
            fromSequenceExclusive: 0,
          }),
        ),
      );

      const replayedEvent = replayResult[0];
      assert.equal(replayedEvent?.type, "project.created");
      assert.deepEqual(
        replayedEvent && replayedEvent.type === "project.created"
          ? replayedEvent.payload.repositoryIdentity
          : null,
        repositoryIdentity,
      );
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "refuses cleanup without a shell or with pending or background work before archive or session stop",
    () =>
      Effect.gen(function* () {
        const dispatched: OrchestrationCommand[] = [];
        yield* buildAppUnderTest({
          layers: {
            scheduledFollowups: {
              hasActiveForThread: (id) =>
                id === "unknown"
                  ? Effect.fail(new ScheduledFollowupError({ message: "private failure" }))
                  : Effect.succeed(id === "scheduled"),
            },
            orchestrationEngine: {
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command);
                  return { sequence: dispatched.length };
                }),
            },
            projectionSnapshotQuery: {
              getThreadShellById: (id) =>
                Effect.succeed(
                  id === "absent"
                    ? Option.none()
                    : Option.some(
                        makeDefaultOrchestrationThreadShell({
                          id,
                          hasPendingApprovals: id === "pending",
                          ...(id === "working"
                            ? {
                                liveWork: {
                                  runtimeId: SubagentRuntimeId.make(
                                    "10000000-0000-4000-8000-000000000001",
                                  ),
                                  taskCount: 1,
                                  agentCount: 0,
                                },
                              }
                            : {}),
                        }),
                      ),
                ),
            },
          },
        });
        const wsUrl = yield* getWsServerUrl("/ws");
        for (const id of ["absent", "pending", "working", "scheduled", "unknown"]) {
          const error = yield* Effect.flip(
            Effect.scoped(
              withWsRpcClient(wsUrl, (client) =>
                client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                  type: "thread.archive",
                  commandId: CommandId.make("archive-" + id),
                  threadId: ThreadId.make(id),
                  cleanup: {
                    projectId: defaultProjectId,
                    turnId: TurnId.make("turn"),
                    completedAt: "2026-01-01T00:00:00.000Z",
                  },
                }),
              ),
            ),
          );
          assert.match(String(error), /unavailable for cleanup/);
        }
        assert.deepEqual(dispatched, []);
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("checks session status before archiving removes the thread from active lookups", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-archive-precheck");
      const effects: string[] = [];
      const dispatchedCommands: Array<OrchestrationCommand> = [];
      const now = "2026-01-01T00:00:00.000Z";
      let archived = false;

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatchedCommands.push(command);
                effects.push(`dispatch:${command.type}`);
                if (command.type === "thread.archive") {
                  archived = true;
                }
                return { sequence: dispatchedCommands.length };
              }),
          },
          projectionSnapshotQuery: {
            getThreadShellById: () =>
              Effect.sync(() => {
                effects.push(`query:thread-shell:${archived ? "archived" : "active"}`);
                return archived
                  ? Option.none()
                  : Option.some(
                      makeDefaultOrchestrationThreadShell({
                        id: threadId,
                        updatedAt: now,
                        session: {
                          threadId,
                          status: "ready",
                          providerName: "claudeAgent",
                          runtimeMode: "full-access",
                          activeTurnId: null,
                          lastError: null,
                          updatedAt: now,
                        },
                      }),
                    );
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const dispatchResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.archive",
            commandId: CommandId.make("cmd-thread-archive-precheck"),
            threadId,
          }),
        ),
      );

      assert.equal(dispatchResult.sequence, 1);
      assert.deepEqual(effects, [
        "query:thread-shell:active",
        "dispatch:thread.archive",
        "dispatch:thread.session.stop",
      ]);
      assert.deepEqual(
        dispatchedCommands.map((command) => command.type),
        ["thread.archive", "thread.session.stop"],
      );
      const sessionStopCommand = dispatchedCommands[1];
      if (sessionStopCommand?.type === "thread.session.stop") {
        assert.equal(sessionStopCommand.threadId, threadId);
      }
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect("archives cleanly across missing, stopped, failing, and defecting session stops", () =>
    Effect.gen(function* () {
      const noSessionThreadId = ThreadId.make("thread-archive-no-session");
      const stoppedSessionThreadId = ThreadId.make("thread-archive-stopped-session");
      const stopFailureThreadId = ThreadId.make("thread-archive-stop-failure");
      const stopDefectThreadId = ThreadId.make("thread-archive-stop-defect");
      const effects: string[] = [];
      const dispatchedCommands: Array<OrchestrationCommand> = [];
      const now = "2026-01-01T00:00:00.000Z";

      const makeSession = (threadId: ThreadId, status: "ready" | "stopped") => ({
        threadId,
        status,
        providerName: "claudeAgent" as const,
        runtimeMode: "full-access" as const,
        activeTurnId: null,
        lastError: null,
        updatedAt: now,
      });

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            dispatch: (command) => {
              dispatchedCommands.push(command);
              effects.push(`dispatch:${command.type}`);
              if (command.type === "thread.session.stop") {
                if (command.threadId === stopFailureThreadId) {
                  return Effect.fail(
                    new OrchestrationListenerCallbackError({
                      listener: "domain-event",
                      detail: "simulated archive stop failure",
                    }),
                  );
                }
                if (command.threadId === stopDefectThreadId) {
                  return Effect.die(new Error("simulated archive stop defect"));
                }
              }
              return Effect.succeed({ sequence: dispatchedCommands.length });
            },
          },
          projectionSnapshotQuery: {
            getThreadShellById: (threadId) =>
              Effect.succeed(
                Option.some(
                  makeDefaultOrchestrationThreadShell({
                    id: threadId,
                    updatedAt: now,
                    session:
                      threadId === noSessionThreadId
                        ? null
                        : makeSession(
                            threadId,
                            threadId === stoppedSessionThreadId ? "stopped" : "ready",
                          ),
                  }),
                ),
              ),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const cases = [
        {
          threadId: noSessionThreadId,
          commandId: "cmd-thread-archive-no-session",
          expectedCommands: ["thread.archive"],
        },
        {
          threadId: stoppedSessionThreadId,
          commandId: "cmd-thread-archive-stopped-session",
          expectedCommands: ["thread.archive"],
        },
        {
          threadId: stopFailureThreadId,
          commandId: "cmd-thread-archive-stop-failure",
          expectedCommands: ["thread.archive", "thread.session.stop"],
        },
        {
          threadId: stopDefectThreadId,
          commandId: "cmd-thread-archive-stop-defect",
          expectedCommands: ["thread.archive", "thread.session.stop"],
        },
      ] as const;

      for (const testCase of cases) {
        effects.length = 0;
        dispatchedCommands.length = 0;
        const dispatchResult = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
              type: "thread.archive",
              commandId: CommandId.make(testCase.commandId),
              threadId: testCase.threadId,
            }),
          ),
        );
        assert.equal(dispatchResult.sequence, 1);
        assert.deepEqual(
          dispatchedCommands.map((command) => command.type),
          [...testCase.expectedCommands],
        );
        assert.deepEqual(
          effects,
          testCase.expectedCommands.map((type) => `dispatch:${type}`),
        );
      }
    }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "creates the first-send thread and preserves Codex context settings before turn start",
    () =>
      Effect.gen(function* () {
        const dispatchedCommands: Array<OrchestrationCommand> = [];

        yield* buildAppUnderTest({
          layers: {
            orchestrationEngine: {
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatchedCommands.push(command);
                  return { sequence: dispatchedCommands.length };
                }),
              readEvents: () => Stream.empty,
            },
          },
        });

        const createdAt = "2026-01-01T00:00:00.000Z";
        const wsUrl = yield* getWsServerUrl("/ws");
        const response = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
              type: "thread.turn.start",
              commandId: CommandId.make("cmd-bootstrap-turn-start"),
              threadId: ThreadId.make("thread-bootstrap"),
              message: {
                messageId: MessageId.make("msg-bootstrap"),
                role: "user",
                text: "hello",
                attachments: [],
              },
              modelSelection: defaultModelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              bootstrap: {
                createThread: {
                  projectId: defaultProjectId,
                  title: "Bootstrap Thread",
                  codexContextWindowOverride: 500_000,
                  codexPostTurnPercent: 0,
                  modelSelection: defaultModelSelection,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  createdAt,
                },
              },
              createdAt,
            }),
          ),
        );

        assert.equal(response.sequence, 2);
        assert.deepEqual(
          dispatchedCommands.map((command) => command.type),
          ["thread.create", "thread.turn.start"],
        );

        const createdCommand = dispatchedCommands[0];
        const finalCommand = dispatchedCommands[1];
        assertTrue(createdCommand?.type === "thread.create");
        if (createdCommand?.type === "thread.create") {
          assert.equal(createdCommand.codexContextWindowOverride, 500_000);
          assert.equal(createdCommand.codexPostTurnPercent, 0);
        }
        assertTrue(finalCommand?.type === "thread.turn.start");
        if (finalCommand?.type === "thread.turn.start") {
          assert.equal(finalCommand.bootstrap, undefined);
        }
      }).pipe(Effect.scoped, Effect.provide(makeHttpServerTestLayer())),
  );
  for (const association of ["project", "standalone"] as const) {
    for (const attachmentType of ["image", "file"] as const) {
      it.effect(
        `secures a ${association} first-send ${attachmentType} only after creating its owning thread`,
        () =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const threadId = ThreadId.make(`thread-bootstrap-${association}-${attachmentType}`);
            const createdAt = "2026-09-09T00:00:00.000Z";
            const bytes = Buffer.from("private first-send attachment bytes");
            const commands: Array<OrchestrationCommand> = [];
            yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, created_at, updated_at
          ) VALUES (${defaultProjectId}, 'Attachments', '/tmp/project', '[]', ${createdAt}, ${createdAt})
        `;
            const config = yield* buildAppUnderTest({
              layers: {
                sqlClient: sql,
                orchestrationEngine: {
                  dispatch: (command) =>
                    Effect.gen(function* () {
                      commands.push(command);
                      if (command.type === "thread.create") {
                        // Exercise the real FK boundary: normalizing an attachment
                        // before this durable projection exists must fail.
                        yield* sql`
                      INSERT INTO projection_threads (
                        thread_id, project_id, title, created_at, updated_at
                      ) VALUES (${threadId}, ${command.projectId}, 'Attachments', ${createdAt}, ${createdAt})
                    `;
                      } else if (command.type === "thread.turn.start") {
                        const attachment = command.message.attachments[0];
                        assert.isDefined(attachment);
                        assert.notProperty(attachment, "dataUrl");
                        assert.notProperty(attachment, "contentSha256");
                        assert.deepEqual(
                          yield* sql`SELECT thread_id, content_sha256, size_bytes
                        FROM attachment_content_commitments WHERE attachment_id = ${attachment!.id}`,
                          [
                            {
                              thread_id: threadId,
                              content_sha256: computeAttachmentContentSha256(bytes),
                              size_bytes: bytes.byteLength,
                            },
                          ],
                        );
                      }
                      return { sequence: commands.length };
                    }).pipe(Effect.orDie),
                },
              },
            });
            const attachment =
              attachmentType === "image"
                ? {
                    type: "image" as const,
                    name: "screenshot.png",
                    mimeType: "image/png",
                    sizeBytes: bytes.byteLength,
                    dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
                  }
                : yield* Effect.promise(() =>
                    storeFileAttachment({
                      attachmentsDir: config.attachmentsDir,
                      threadId,
                      name: "notes.txt",
                      mimeType: "text/plain",
                      bytes,
                    }),
                  );
            const wsUrl = yield* getWsServerUrl("/ws");
            const result = yield* Effect.scoped(
              withWsRpcClient(wsUrl, (client) =>
                client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                  type: "thread.turn.start",
                  commandId: CommandId.make(`cmd-bootstrap-${attachmentType}`),
                  threadId,
                  message: {
                    messageId: MessageId.make(`message-bootstrap-${attachmentType}`),
                    role: "user",
                    text: "Read this attachment",
                    attachments: [attachment],
                  },
                  modelSelection: defaultModelSelection,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  bootstrap: {
                    createThread: {
                      projectId: association === "standalone" ? null : defaultProjectId,
                      title: "Attachments",
                      modelSelection: defaultModelSelection,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                      branch: null,
                      worktreePath: null,
                      createdAt,
                    },
                  },
                  createdAt,
                }),
              ),
            );
            assert.equal(result.sequence, 2);
            assert.deepEqual(
              commands.map((command) => command.type),
              ["thread.create", "thread.turn.start"],
            );
          }).pipe(
            Effect.provide(
              SqlitePersistenceTest.pipe(Layer.provideMerge(makeHttpServerTestLayer())),
            ),
          ),
      );
    }
  }

  it.effect(
    "gates subscribeAuthAccess to live owner sessions, omits owner-bootstrap pairing links, and stops on revocation",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();
        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();

        const clientPairing = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie },
        });
        assert.equal(clientPairing.status, 200);
        const { credential: clientPairingCredential } = (yield* clientPairing.json) as {
          readonly credential: string;
        };
        const clientCookie = yield* getAuthenticatedSessionCookieHeader(clientPairingCredential);
        const clientWsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          clientCookie,
        );
        const clientSubExit = yield* Effect.scoped(
          withWsRpcClient(clientWsUrl, (client) =>
            Stream.runHead(client[WS_METHODS.subscribeAuthAccess]({})),
          ),
        ).pipe(Effect.exit);
        assert.equal(clientSubExit._tag, "Failure");

        const password = "synthetic-auth-access-owner-password";
        const setPassword = yield* HttpClient.post("/api/auth/admin-password", {
          headers: { cookie: ownerCookie },
          body: HttpBody.jsonUnsafe({ password }),
        });
        assert.equal(setPassword.status, 200);
        const secondaryOwner = yield* bootstrapPasswordSession(password);
        assert.equal(secondaryOwner.response.status, 200);
        const secondaryCookie = secondaryOwner.cookie?.split(";")[0] ?? "";
        assert.isNotEmpty(secondaryCookie);
        const secondaryWsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          secondaryCookie,
        );

        const clientsList = yield* HttpClient.get("/api/auth/clients", {
          headers: { cookie: ownerCookie },
        });
        assert.equal(clientsList.status, 200);
        const clients = (yield* clientsList.json) as ReadonlyArray<{
          readonly sessionId: string;
          readonly role: "owner" | "client";
          readonly current: boolean;
        }>;
        const secondarySession = clients.find((entry) => !entry.current && entry.role === "owner");
        assert.isDefined(secondarySession);

        const events = yield* Queue.unbounded<AuthAccessStreamEvent>();
        const ended = yield* Deferred.make<void>();
        yield* Effect.scoped(
          withWsRpcClient(secondaryWsUrl, (client) =>
            Effect.gen(function* () {
              const fiber = yield* client[WS_METHODS.subscribeAuthAccess]({}).pipe(
                Stream.tap((event) => Queue.offer(events, event)),
                Stream.ensuring(Deferred.succeed(ended, undefined)),
                Stream.runDrain,
                Effect.exit,
                Effect.forkChild,
              );

              const snapshot = yield* Queue.take(events);
              assert.equal(snapshot.type, "snapshot");
              if (snapshot.type === "snapshot") {
                assert.isTrue(
                  snapshot.payload.pairingLinks.every(
                    (link) => link.role === "client" && link.subject !== "owner-bootstrap",
                  ),
                );
              }

              const createdPairing = yield* HttpClient.post("/api/auth/pairing-token", {
                headers: { cookie: ownerCookie },
              });
              assert.equal(createdPairing.status, 200);
              const createdBody = (yield* createdPairing.json) as {
                readonly id: string;
                readonly credential: string;
              };

              let sawUpsert = false;
              while (!sawUpsert) {
                const next = yield* Queue.take(events);
                if (next.type === "pairingLinkUpserted") {
                  assert.equal(next.payload.role, "client");
                  assert.notEqual(next.payload.subject, "owner-bootstrap");
                  if (next.payload.id === createdBody.id) {
                    sawUpsert = true;
                  }
                }
              }

              const revokedPairing = yield* HttpClient.post("/api/auth/pairing-links/revoke", {
                headers: { cookie: ownerCookie },
                body: HttpBody.jsonUnsafe({ id: createdBody.id }),
              });
              assert.equal(revokedPairing.status, 200);

              let sawRemove = false;
              while (!sawRemove) {
                const next = yield* Queue.take(events);
                if (next.type === "pairingLinkRemoved" && next.payload.id === createdBody.id) {
                  sawRemove = true;
                }
              }

              const revokeSession = yield* HttpClient.post("/api/auth/clients/revoke", {
                headers: { cookie: ownerCookie },
                body: HttpBody.jsonUnsafe({ sessionId: secondarySession!.sessionId }),
              });
              assert.equal(revokeSession.status, 200);
              yield* Deferred.await(ended);
              yield* Fiber.await(fiber);
            }),
          ),
        );
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "enforces owner-only role elevation, cycles WebSockets cleanly, and surfaces owner pairing links",
    (test) =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();
        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const sameOrigin = new URL(yield* getHttpServerUrl("/")).origin;
        const baseWsUrl = yield* getWsServerUrl("/ws", { authenticated: false });

        const clientPairing = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie },
          body: HttpBody.jsonUnsafe({ label: "Remote phone" }),
        });
        assert.equal(clientPairing.status, 200);
        const { credential: clientPairingCredential } = (yield* clientPairing.json) as {
          readonly credential: string;
        };
        const clientCookie = yield* getAuthenticatedSessionCookieHeader(clientPairingCredential);

        const clientsBefore = yield* HttpClient.get("/api/auth/clients", {
          headers: { cookie: ownerCookie },
        });
        assert.equal(clientsBefore.status, 200);
        const sessionsBefore = (yield* clientsBefore.json) as ReadonlyArray<{
          readonly sessionId: string;
          readonly role: "owner" | "client";
          readonly current: boolean;
        }>;
        const ownerSession = sessionsBefore.find((entry) => entry.current);
        const clientSession = sessionsBefore.find((entry) => !entry.current);
        assert.isDefined(ownerSession);
        assert.isDefined(clientSession);
        assert.equal(clientSession.role, "client");

        // Clients cannot elevate themselves, other sessions, or mint owner links.
        const clientSelfPromote = yield* HttpClient.post("/api/auth/clients/role", {
          headers: { cookie: clientCookie },
          body: HttpBody.jsonUnsafe({ sessionId: clientSession.sessionId, role: "owner" }),
        });
        assert.equal(clientSelfPromote.status, 403);
        const clientMintOwner = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: clientCookie },
          body: HttpBody.jsonUnsafe({ role: "owner" }),
        });
        assert.equal(clientMintOwner.status, 403);

        // Owners cannot change their own current session role.
        const ownerSelfDemote = yield* HttpClient.post("/api/auth/clients/role", {
          headers: { cookie: ownerCookie },
          body: HttpBody.jsonUnsafe({ sessionId: ownerSession.sessionId, role: "client" }),
        });
        assert.equal(ownerSelfDemote.status, 403);

        // An open WS under the old client role terminates cleanly upon promotion.
        const closed = yield* Deferred.make<void>();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const ws = yield* Effect.acquireRelease(
              Effect.callback<InstanceType<typeof NodeSocket.NodeWS.WebSocket>, number>(
                (resume) => {
                  if (test.signal.aborted) {
                    resume(Effect.fail(0));
                    return;
                  }
                  const socket = new NodeSocket.NodeWS.WebSocket(baseWsUrl, {
                    headers: { cookie: clientCookie, origin: sameOrigin },
                  });
                  const onAbort = () => socket.terminate();
                  test.signal.addEventListener("abort", onAbort, { once: true });
                  socket.on("close", () => {
                    Effect.runSync(Deferred.succeed(closed, undefined));
                  });
                  socket.once("open", () => {
                    test.signal.removeEventListener("abort", onAbort);
                    resume(Effect.succeed(socket));
                  });
                  socket.once("unexpected-response", (_req, res) => {
                    test.signal.removeEventListener("abort", onAbort);
                    res.resume();
                    const status = res.statusCode ?? 0;
                    socket.terminate();
                    resume(Effect.fail(status));
                  });
                  socket.once("error", () => {
                    test.signal.removeEventListener("abort", onAbort);
                    if (socket.readyState !== NodeSocket.NodeWS.WebSocket.OPEN) {
                      resume(Effect.fail(0));
                    }
                  });
                  return Effect.sync(() => {
                    test.signal.removeEventListener("abort", onAbort);
                    socket.terminate();
                  });
                },
              ),
              (socket) =>
                Effect.promise(
                  () =>
                    new Promise<void>((resolve) => {
                      if (socket.readyState === NodeSocket.NodeWS.WebSocket.CLOSED) {
                        resolve();
                        return;
                      }
                      socket.once("close", () => resolve());
                      socket.once("error", () => {
                        if (socket.readyState === NodeSocket.NodeWS.WebSocket.CLOSED) resolve();
                      });
                      socket.terminate();
                    }),
                ),
            );
            assert.equal(ws.readyState, NodeSocket.NodeWS.WebSocket.OPEN);

            const promoteResponse = yield* HttpClient.post("/api/auth/clients/role", {
              headers: { cookie: ownerCookie },
              body: HttpBody.jsonUnsafe({ sessionId: clientSession.sessionId, role: "owner" }),
            });
            assert.equal(promoteResponse.status, 200);
            const promoteBody = (yield* promoteResponse.json) as {
              readonly updated: boolean;
              readonly clientSession?: { readonly sessionId: string; readonly role: string };
            };
            assert.isTrue(promoteBody.updated);
            assert.equal(promoteBody.clientSession?.role, "owner");

            const closeTimed = yield* Deferred.await(closed).pipe(
              Effect.timeoutOption(Duration.seconds(5)),
            );
            assert.isTrue(Option.isSome(closeTimed), "await-promote-ws-close timed out");
            assert.notEqual(ws.readyState, NodeSocket.NodeWS.WebSocket.OPEN);
          }),
        );

        // Promoted client succeeds on owner HTTP & WS routes using its existing cookie.
        const clientsAsPromoted = yield* HttpClient.get("/api/auth/clients", {
          headers: { cookie: clientCookie },
        });
        assert.equal(clientsAsPromoted.status, 200);

        const promotedWsUrl = appendSessionCookieToWsUrl(baseWsUrl, clientCookie);
        const promotedEnded = yield* Deferred.make<void>();
        let ownerPairingCredential = "";
        yield* Effect.scoped(
          withWsRpcClient(promotedWsUrl, (promotedWs) =>
            Effect.gen(function* () {
              const events = yield* Queue.unbounded<AuthAccessStreamEvent>();
              const fiber = yield* promotedWs[WS_METHODS.subscribeAuthAccess]({}).pipe(
                Stream.tap((event) => Queue.offer(events, event)),
                Stream.ensuring(Deferred.succeed(promotedEnded, undefined)),
                Stream.runDrain,
                Effect.exit,
                Effect.forkChild,
              );
              const snapshotOpt = yield* Queue.take(events).pipe(
                Effect.timeoutOption(Duration.seconds(5)),
              );
              if (Option.isNone(snapshotOpt)) {
                assert.fail("await-auth-access-snapshot timed out");
              }
              assert.equal(snapshotOpt.value.type, "snapshot");

              // Owner-created owner pairing link appears in subscribeAuthAccess & listPairingLinks.
              const ownerPairing = yield* HttpClient.post("/api/auth/pairing-token", {
                headers: { cookie: ownerCookie },
                body: HttpBody.jsonUnsafe({ label: "Trusted phone", role: "owner" }),
              });
              assert.equal(ownerPairing.status, 200);
              const ownerPairingBody = (yield* ownerPairing.json) as {
                readonly id: string;
                readonly credential: string;
              };
              ownerPairingCredential = ownerPairingBody.credential;
              let sawOwnerLink = false;
              while (!sawOwnerLink) {
                const eventOpt = yield* Queue.take(events).pipe(
                  Effect.timeoutOption(Duration.seconds(5)),
                );
                if (Option.isNone(eventOpt)) {
                  assert.fail("await-owner-pairing-upsert timed out");
                }
                const event = eventOpt.value;
                if (
                  event.type === "pairingLinkUpserted" &&
                  event.payload.id === ownerPairingBody.id
                ) {
                  assert.equal(event.payload.role, "owner");
                  assert.equal(event.payload.subject, "one-time-token");
                  sawOwnerLink = true;
                }
              }

              const linksResponse = yield* HttpClient.get("/api/auth/pairing-links", {
                headers: { cookie: ownerCookie },
              });
              assert.equal(linksResponse.status, 200);
              const links = (yield* linksResponse.json) as ReadonlyArray<{
                readonly id: string;
                readonly role: string;
                readonly subject: string;
              }>;
              assert.isTrue(
                links.some(
                  (link) =>
                    link.id === ownerPairingBody.id &&
                    link.role === "owner" &&
                    link.subject === "one-time-token",
                ),
              );

              // Demoting back to client terminates subscribeAuthAccess & restores 403.
              const demoteResponse = yield* HttpClient.post("/api/auth/clients/role", {
                headers: { cookie: ownerCookie },
                body: HttpBody.jsonUnsafe({ sessionId: clientSession.sessionId, role: "client" }),
              });
              assert.equal(demoteResponse.status, 200);
              const endedOpt = yield* Deferred.await(promotedEnded).pipe(
                Effect.timeoutOption(Duration.seconds(5)),
              );
              assert.isTrue(Option.isSome(endedOpt), "await-demote-auth-access-end timed out");
              yield* Fiber.await(fiber);
            }),
          ),
        );

        const clientsAfterDemote = yield* HttpClient.get("/api/auth/clients", {
          headers: { cookie: clientCookie },
        });
        assert.equal(clientsAfterDemote.status, 403);

        // Redeeming the owner pairing link issues an owner session directly.
        const redeemedOwnerCookie =
          yield* getAuthenticatedSessionCookieHeader(ownerPairingCredential);
        const redeemedClients = yield* HttpClient.get("/api/auth/clients", {
          headers: { cookie: redeemedOwnerCookie },
        });
        assert.equal(redeemedClients.status, 200);
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "gates relay serverUpdateSettings changes to live owner sessions and validates relayNetworks",
    () =>
      Effect.gen(function* () {
        let updateSettingsCalls = 0;
        yield* buildAppUnderTest({
          layers: {
            serverSettings: {
              updateSettings: () =>
                Effect.sync(() => {
                  updateSettingsCalls += 1;
                  return DEFAULT_SERVER_SETTINGS;
                }),
            },
          },
        });
        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie },
        });
        assert.equal(pairing.status, 200);
        const { credential } = (yield* pairing.json) as { readonly credential: string };
        const clientCookie = yield* getAuthenticatedSessionCookieHeader(credential);
        const clientWsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          clientCookie,
        );

        yield* Effect.scoped(
          withWsRpcClient(clientWsUrl, (client) =>
            Effect.gen(function* () {
              const error = yield* client[WS_METHODS.serverUpdateSettings]({
                patch: { relayEnabled: true },
              }).pipe(Effect.flip);
              assert.include(error.message, "owner");
            }),
          ),
        );
        assert.equal(updateSettingsCalls, 0);

        const ownerWsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          ownerCookie,
        );
        const keyA = Buffer.alloc(32, 1).toString("base64url");
        const keyB = Buffer.alloc(32, 2).toString("base64url");
        const baseNetwork: RelayNetworkSettings = {
          label: "Primary Relay",
          rootPublicKey: keyA,
          bootstrapUrls: ["https://relay.example/v1/network"],
          minimumRevision: 1,
          viewerOrigin: "https://viewer.example",
        };
        yield* Effect.scoped(
          withWsRpcClient(ownerWsUrl, (client) =>
            Effect.gen(function* () {
              const badOrigin = yield* client[WS_METHODS.serverUpdateSettings]({
                patch: {
                  relayNetworks: [{ ...baseNetwork, viewerOrigin: "http://insecure.example" }],
                },
              }).pipe(Effect.flip);
              assert.include(badOrigin.message, "HTTPS");

              const badBootstrap = yield* client[WS_METHODS.serverUpdateSettings]({
                patch: {
                  relayNetworks: [
                    { ...baseNetwork, bootstrapUrls: ["https://relay.example/wrong"] },
                  ],
                },
              }).pipe(Effect.flip);
              assert.include(badBootstrap.message, "/v1/network");

              const duplicateKey = yield* client[WS_METHODS.serverUpdateSettings]({
                patch: {
                  relayNetworks: [baseNetwork, { ...baseNetwork, label: "Duplicate" }],
                },
              }).pipe(Effect.flip);
              assert.include(duplicateKey.message, "unique");
              assert.equal(updateSettingsCalls, 0);

              yield* client[WS_METHODS.serverUpdateSettings]({
                patch: {
                  relayNetworks: [
                    baseNetwork,
                    { ...baseNetwork, label: "Secondary", rootPublicKey: keyB },
                  ],
                },
              });
              assert.equal(updateSettingsCalls, 1);
            }),
          ),
        );
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "enforces Origin, Sec-Fetch-Site, and Content-Type on cookie auth mutations and WebSocket upgrades, while closing open sockets on revoke",
    (test) =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();
        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const baseHttpUrl = yield* getHttpServerUrl("/");
        const sameOrigin = new URL(baseHttpUrl).origin;
        const baseWsUrl = yield* getWsServerUrl("/ws", { authenticated: false });

        class RawHttpRequestError extends Data.TaggedError("RawHttpRequestError")<{
          readonly message: string;
          readonly cause?: unknown;
        }> {}

        const rawHttpPost = (
          path: string,
          headers: Readonly<Record<string, string>>,
          body: string,
        ) =>
          Effect.callback<{ readonly status: number; readonly body: string }, RawHttpRequestError>(
            (resume) => {
              if (test.signal.aborted) {
                resume(Effect.fail(new RawHttpRequestError({ message: "test aborted" })));
                return;
              }
              const targetUrl = new URL(path, baseHttpUrl);
              const req = NodeHttp.request(
                targetUrl,
                {
                  method: "POST",
                  headers: {
                    ...headers,
                    "content-length": String(Buffer.byteLength(body)),
                  },
                },
                (res) => {
                  const chunks: Buffer[] = [];
                  res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
                  res.on("end", () => {
                    resume(
                      Effect.succeed({
                        status: res.statusCode ?? 0,
                        body: Buffer.concat(chunks).toString("utf8"),
                      }),
                    );
                  });
                },
              );
              const onAbort = () => req.destroy();
              test.signal.addEventListener("abort", onAbort, { once: true });
              req.on("error", (err) => {
                test.signal.removeEventListener("abort", onAbort);
                resume(Effect.fail(new RawHttpRequestError({ message: err.message, cause: err })));
              });
              req.on("close", () => {
                test.signal.removeEventListener("abort", onAbort);
              });
              req.end(body);
              return Effect.sync(() => {
                test.signal.removeEventListener("abort", onAbort);
                req.destroy();
              });
            },
          );

        for (const path of [
          "/api/auth/pairing-token",
          "/api/auth/two-factor/setup",
          "/api/relay",
          "/api/orchestration/dispatch",
        ]) {
          const evilOriginRes = yield* rawHttpPost(
            path,
            {
              cookie: ownerCookie,
              origin: "http://evil.example:3773",
              "content-type": "application/json",
            },
            "{}",
          );
          assert.equal(evilOriginRes.status, 403, `Expected 403 for cross-origin POST ${path}`);

          const crossSiteRes = yield* rawHttpPost(
            path,
            {
              cookie: ownerCookie,
              origin: sameOrigin,
              "sec-fetch-site": "cross-site",
              "content-type": "application/json",
            },
            "{}",
          );
          assert.equal(crossSiteRes.status, 403, `Expected 403 for cross-site POST ${path}`);
        }

        for (const [path, payload] of [
          ["/api/auth/pairing-token", "{}"],
          ["/api/relay", '{"enabled":false}'],
          ["/api/orchestration/dispatch", "{}"],
        ] as const) {
          const textPlainRes = yield* rawHttpPost(
            path,
            {
              cookie: ownerCookie,
              origin: sameOrigin,
              "content-type": "text/plain",
            },
            payload,
          );
          assert.equal(textPlainRes.status, 400, `Expected 400 for text/plain POST ${path}`);

          const missingContentTypeRes = yield* rawHttpPost(
            path,
            {
              cookie: ownerCookie,
              origin: sameOrigin,
            },
            payload,
          );
          assert.equal(
            missingContentTypeRes.status,
            400,
            `Expected 400 for missing Content-Type with Origin on POST ${path}`,
          );
        }

        const openRawWs = (url: string, headers: Readonly<Record<string, string>>) =>
          Effect.gen(function* () {
            const closed = yield* Deferred.make<void>();
            return yield* Effect.acquireRelease(
              Effect.callback<InstanceType<typeof NodeSocket.NodeWS.WebSocket>, number>(
                (resume) => {
                  if (test.signal.aborted) {
                    resume(Effect.fail(0));
                    return;
                  }
                  const ws = new NodeSocket.NodeWS.WebSocket(url, { headers });
                  const onAbort = () => ws.terminate();
                  test.signal.addEventListener("abort", onAbort, { once: true });
                  ws.on("close", () => {
                    Effect.runSync(Deferred.succeed(closed, undefined));
                  });
                  ws.once("open", () => {
                    test.signal.removeEventListener("abort", onAbort);
                    resume(Effect.succeed(ws));
                  });
                  ws.once("unexpected-response", (_req, res) => {
                    test.signal.removeEventListener("abort", onAbort);
                    res.resume();
                    const status = res.statusCode ?? 0;
                    ws.terminate();
                    resume(Effect.fail(status));
                  });
                  ws.once("error", () => {
                    test.signal.removeEventListener("abort", onAbort);
                    if (ws.readyState !== NodeSocket.NodeWS.WebSocket.OPEN) {
                      resume(Effect.fail(0));
                    }
                  });
                  return Effect.sync(() => {
                    test.signal.removeEventListener("abort", onAbort);
                    ws.terminate();
                  });
                },
              ).pipe(Effect.map((ws) => ({ ws, closed }))),
              ({ ws }) =>
                Effect.promise(
                  () =>
                    new Promise<void>((resolve) => {
                      if (ws.readyState === NodeSocket.NodeWS.WebSocket.CLOSED) {
                        resolve();
                        return;
                      }
                      ws.once("close", () => resolve());
                      ws.once("error", () => {
                        if (ws.readyState === NodeSocket.NodeWS.WebSocket.CLOSED) resolve();
                      });
                      ws.terminate();
                    }),
                ),
            );
          });

        const crossOriginWs = yield* Effect.scoped(
          openRawWs(baseWsUrl, {
            cookie: ownerCookie,
            origin: "http://evil.example:3773",
          }),
        ).pipe(Effect.flip);
        assert.equal(crossOriginWs, 403);

        const crossSiteWs = yield* Effect.scoped(
          openRawWs(baseWsUrl, {
            cookie: ownerCookie,
            origin: sameOrigin,
            "sec-fetch-site": "cross-site",
          }),
        ).pipe(Effect.flip);
        assert.equal(crossSiteWs, 403);

        yield* Effect.scoped(
          openRawWs(baseWsUrl, {
            cookie: ownerCookie,
            origin: sameOrigin,
            "sec-fetch-site": "same-origin",
          }),
        );

        const wsTokenRes = yield* HttpClient.post("/api/auth/ws-token", {
          headers: { cookie: ownerCookie },
        });
        assert.equal(wsTokenRes.status, 200);
        const { token: wsToken } = (yield* wsTokenRes.json) as { readonly token: string };
        const wsTokenUrl = new URL(baseWsUrl);
        wsTokenUrl.searchParams.set("wsToken", wsToken);
        yield* Effect.scoped(
          openRawWs(wsTokenUrl.toString(), {
            origin: "http://evil.example:3773",
          }),
        );

        const password = "synthetic-ws-close-owner-password";
        const configured = yield* HttpClient.post("/api/auth/admin-password", {
          headers: { cookie: ownerCookie },
          body: HttpBody.jsonUnsafe({ password }),
        });
        assert.equal(configured.status, 200);
        const revocable = yield* bootstrapPasswordSession(password);
        assert.equal(revocable.response.status, 200);
        const revocableCookie = revocable.cookie?.split(";")[0] ?? "";
        assert.isNotEmpty(revocableCookie);

        const clientsList = yield* HttpClient.get("/api/auth/clients", {
          headers: { cookie: ownerCookie },
        });
        const clients = (yield* clientsList.json) as ReadonlyArray<{
          readonly sessionId: string;
          readonly role: "owner" | "client";
          readonly current: boolean;
        }>;
        const targetSession = clients.find((entry) => !entry.current && entry.role === "owner");
        assert.isDefined(targetSession);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const { ws, closed } = yield* openRawWs(baseWsUrl, {
              cookie: revocableCookie,
              origin: sameOrigin,
            });
            assert.equal(ws.readyState, NodeSocket.NodeWS.WebSocket.OPEN);
            const revoked = yield* HttpClient.post("/api/auth/clients/revoke", {
              headers: { cookie: ownerCookie },
              body: HttpBody.jsonUnsafe({ sessionId: targetSession!.sessionId }),
            });
            assert.equal(revoked.status, 200);
            yield* Deferred.await(closed);
            assert.notEqual(ws.readyState, NodeSocket.NodeWS.WebSocket.OPEN);
          }),
        );
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "gates Cafe Secrets on non-bootstrap dispatchCommand and handles HTTPS proxy Origin, cookie isolation, and transport capabilities",
    () =>
      Effect.gen(function* () {
        const liveThreadId = ThreadId.make("secret-live-chat");
        const deletedThreadId = ThreadId.make("secret-deleted-chat");
        const missingThreadId = ThreadId.make("secret-missing-chat");
        const dispatched: Array<OrchestrationCommand> = [];
        const testTimestamp = "2026-01-01T00:00:00.000Z";
        const codexProvider: ServerProvider = {
          instanceId: defaultModelSelection.instanceId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: testTimestamp,
          models: [],
          slashCommands: [],
          skills: [],
        };

        const config = yield* buildAppUnderTest({
          config: { mode: "desktop", httpsEnabled: true, httpsPort: 8443 },
          layers: {
            providerRegistry: {
              getProviders: Effect.succeed([codexProvider]),
            },
            orchestrationEngine: {
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command);
                  return { sequence: dispatched.length };
                }),
            },
            projectionSnapshotQuery: {
              getThreadShellById: (threadId) =>
                threadId === liveThreadId
                  ? Effect.succeed(
                      Option.some({
                        id: liveThreadId,
                        modelSelection: defaultModelSelection,
                        session: null,
                      } as unknown as OrchestrationThreadShell),
                    )
                  : Effect.succeed(Option.none()),
            },
          },
        });

        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie },
        });
        assert.equal(pairing.status, 200);
        const { credential } = (yield* pairing.json) as { readonly credential: string };
        const clientCookie = yield* getAuthenticatedSessionCookieHeader(credential);
        const clientWsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          clientCookie,
        );

        yield* Effect.scoped(
          withWsRpcClient(clientWsUrl, (client) =>
            Effect.gen(function* () {
              const clientErr = yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                type: "thread.turn.steer",
                commandId: CommandId.make("client-steer-secret"),
                threadId: liveThreadId,
                message: {
                  messageId: MessageId.make("client-steer-msg"),
                  role: "user",
                  text: "[sec:client-must-not-store]",
                  attachments: [],
                },
                createdAt: testTimestamp,
              }).pipe(Effect.flip);
              assert.include(clientErr.message, "owner");
            }),
          ),
        );
        assert.lengthOf(dispatched, 0);

        const ownerWsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          ownerCookie,
        );
        yield* Effect.scoped(
          withWsRpcClient(ownerWsUrl, (client) =>
            Effect.gen(function* () {
              const missingErr = yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                type: "thread.turn.steer",
                commandId: CommandId.make("missing-steer-secret"),
                threadId: missingThreadId,
                message: {
                  messageId: MessageId.make("missing-steer-msg"),
                  role: "user",
                  text: "[sec:missing-must-not-store]",
                  attachments: [],
                },
                createdAt: testTimestamp,
              }).pipe(Effect.flip);
              assert.include(missingErr.message, "no longer available");

              yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                type: "thread.turn.steer",
                commandId: CommandId.make("owner-steer-secret"),
                threadId: liveThreadId,
                message: {
                  messageId: MessageId.make("owner-steer-msg"),
                  role: "user",
                  text: "Steer [sec:steer-secret-value]",
                  attachments: [],
                },
                createdAt: testTimestamp,
              });

              yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                type: "thread.meta.update",
                commandId: CommandId.make("owner-meta-secret"),
                threadId: liveThreadId,
                title: "Rename [sec:meta-secret-value]",
              });

              yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                type: "thread.create",
                commandId: CommandId.make("owner-create-secret"),
                threadId: deletedThreadId,
                projectId: null,
                title: "Create [sec:create-secret-value]",
                modelSelection: defaultModelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdAt: testTimestamp,
              });

              yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                type: "thread.turn.start",
                commandId: CommandId.make("owner-bootstrap-secret"),
                threadId: ThreadId.make("secret-bootstrap-chat"),
                titleSeed: "Seed [sec:seed-secret-value]",
                message: {
                  messageId: MessageId.make("owner-bootstrap-msg"),
                  role: "user",
                  text: "ordinary body",
                  attachments: [],
                },
                modelSelection: defaultModelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                bootstrap: {
                  createThread: {
                    projectId: defaultProjectId,
                    title: "Bootstrap [sec:bootstrap-title-value]",
                    modelSelection: defaultModelSelection,
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: null,
                    createdAt: testTimestamp,
                  },
                },
                createdAt: testTimestamp,
              });
            }),
          ),
        );

        const serializedDispatched = encodeJsonText(dispatched);
        assert.notInclude(serializedDispatched, "steer-secret-value");
        assert.notInclude(serializedDispatched, "meta-secret-value");
        assert.notInclude(serializedDispatched, "create-secret-value");
        assert.notInclude(serializedDispatched, "seed-secret-value");
        assert.notInclude(serializedDispatched, "bootstrap-title-value");
        assert.equal(dispatched.length, 5);
        assert.deepEqual(
          yield* Effect.promise(() =>
            getThreadSecretsStore(config.secretsDir).list(missingThreadId),
          ),
          { secrets: [] },
        );

        // HTTPS proxy sibling cookie isolation, trustedProxyHost Origin check, and transport flags
        const password = "synthetic-https-proxy-owner-password";
        const configuredPassword = yield* HttpClient.post("/api/auth/admin-password", {
          headers: { cookie: ownerCookie },
          body: HttpBody.jsonUnsafe({ password }),
        });
        assert.equal(configuredPassword.status, 200);
        const rawProxyHeaders = httpsProxyAuthority.headers(
          { host: "cafe.example:8443" },
          "198.51.100.42",
        );
        const proxyHeaders: Record<string, string> = {
          "x-forwarded-proto": String(rawProxyHeaders["x-forwarded-proto"]),
          "x-cafe-code-https-proxy": String(rawProxyHeaders["x-cafe-code-https-proxy"]),
          "x-cafe-code-proxy-authorization": String(
            rawProxyHeaders["x-cafe-code-proxy-authorization"],
          ),
          "x-cafe-code-proxy-client": String(rawProxyHeaders["x-cafe-code-proxy-client"]),
          "x-cafe-code-proxy-host": String(rawProxyHeaders["x-cafe-code-proxy-host"]),
        };
        const httpsBootstrapUrl = yield* getHttpServerUrl("/api/auth/bootstrap/password");
        const httpsBootstrapRes = yield* Effect.promise(() =>
          fetch(httpsBootstrapUrl, {
            method: "POST",
            headers: {
              ...proxyHeaders,
              "content-type": "application/json",
            },
            body: JSON.stringify({ password }),
          }),
        );
        assert.equal(httpsBootstrapRes.status, 200);
        const httpsSetCookie = httpsBootstrapRes.headers.get("set-cookie");
        assert.isNotNull(httpsSetCookie);
        const httpsCookie = httpsSetCookie!.split(";")[0] ?? "";
        assert.isTrue(httpsCookie.includes("_https_8443="));
        assert.isTrue(httpsSetCookie!.includes("; Secure"));

        const pairingEndpoint = yield* getHttpServerUrl("/api/auth/pairing-token");
        const httpCookieOnHttpsProxy = yield* Effect.promise(() =>
          fetch(pairingEndpoint, {
            method: "POST",
            headers: {
              ...proxyHeaders,
              cookie: ownerCookie,
              origin: "https://cafe.example:8443",
              "content-type": "application/json",
            },
            body: "{}",
          }),
        );
        assert.equal(httpCookieOnHttpsProxy.status, 401);

        const wrongOriginOnHttpsProxy = yield* Effect.promise(() =>
          fetch(pairingEndpoint, {
            method: "POST",
            headers: {
              ...proxyHeaders,
              cookie: httpsCookie,
              origin: "https://evil.example:8443",
              "content-type": "application/json",
            },
            body: "{}",
          }),
        );
        assert.equal(wrongOriginOnHttpsProxy.status, 403);

        const validOriginOnHttpsProxy = yield* Effect.promise(() =>
          fetch(pairingEndpoint, {
            method: "POST",
            headers: {
              ...proxyHeaders,
              cookie: httpsCookie,
              origin: "https://cafe.example:8443",
              "content-type": "application/json",
            },
            body: "{}",
          }),
        );
        assert.equal(validOriginOnHttpsProxy.status, 200);

        const proxiedWsUrl = yield* getWsServerUrl("/ws", { authenticated: false });
        const proxiedWsLayer = RpcClient.layerProtocolSocket().pipe(
          Layer.provide(
            Socket.layerWebSocket(proxiedWsUrl).pipe(
              Layer.provide(
                Layer.succeed(
                  Socket.WebSocketConstructor,
                  (socketUrl, protocols) =>
                    new NodeSocket.NodeWS.WebSocket(socketUrl, protocols, {
                      headers: {
                        ...proxyHeaders,
                        cookie: httpsCookie,
                        origin: "https://cafe.example:8443",
                      },
                    }) as unknown as globalThis.WebSocket,
                ),
              ),
            ),
          ),
          Layer.provide(RpcSerialization.layerJson),
        );
        yield* Effect.scoped(
          makeWsRpcClient.pipe(
            Effect.flatMap((client) =>
              Effect.gen(function* () {
                const status = yield* client[WS_METHODS.dictationGetStatus]({});
                assert.equal(status.canManage, true);
                const viewerErr = yield* client[WS_METHODS.visualizationsViewerTicket]({
                  threadId: liveThreadId,
                  artifactId: VisualizationArtifactId.make("00000000-0000-4000-8000-000000000001"),
                  revisionId: VisualizationRevisionId.make("00000000-0000-4000-8000-000000000002"),
                }).pipe(Effect.flip);
                assert.include(viewerErr.message, "same machine");
              }),
            ),
            Effect.provide(proxiedWsLayer),
          ),
        );
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "enforces owner RBAC, same-machine host actions, remote system prompt editing, and native push status",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest({
          config: { mode: "desktop", httpsEnabled: true, httpsPort: 8443 },
        });
        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie },
        });
        assert.equal(pairing.status, 200);
        const { credential } = (yield* pairing.json) as { readonly credential: string };
        const clientCookie = yield* getAuthenticatedSessionCookieHeader(credential);

        // 1. Non-owner client cannot upload sidebar branding images.
        const clientUpload = yield* HttpClient.post("/api/branding/sidebar-image", {
          headers: {
            cookie: clientCookie,
            "content-type": "image/png",
          },
          body: HttpBody.uint8Array(tinyPngBytes, "image/png"),
        });
        assert.equal(clientUpload.status, 403);

        // 2. Non-owner client is blocked on owner/host WS RPCs.
        const clientWsUrl = appendSessionCookieToWsUrl(
          yield* getWsServerUrl("/ws", { authenticated: false }),
          clientCookie,
        );
        yield* Effect.scoped(
          withWsRpcClient(clientWsUrl, (client) =>
            Effect.gen(function* () {
              assert.deepEqual(
                yield* client[WS_METHODS.serverManageBehaviorPlugins]({
                  kind: "disableAll",
                  generation: 0,
                }),
                { kind: "error", reason: "forbidden" },
              );
              const brandingErr = yield* client[WS_METHODS.serverUpdateClientSettings]({
                patch: { brandWordmarkPrefix: "Hijacked" },
              }).pipe(Effect.flip);
              assert.include(brandingErr.message.toLowerCase(), "owner");

              const editorErr = yield* client[WS_METHODS.shellOpenInEditor]({
                cwd: "/tmp",
                editor: "cursor",
              }).pipe(Effect.flip);
              assert.include(editorErr.message.toLowerCase(), "owner");

              const terminalErr = yield* client[WS_METHODS.shellOpenTerminal]({
                cwd: "/tmp",
              }).pipe(Effect.flip);
              assert.include(terminalErr.message.toLowerCase(), "owner");

              const promptGetErr = yield* client[WS_METHODS.serverGetSystemPrompt]({}).pipe(
                Effect.flip,
              );
              assert.include(promptGetErr.message.toLowerCase(), "owner");

              const promptSetErr = yield* client[WS_METHODS.serverSetSystemPrompt]({
                content: "hacked",
              }).pipe(Effect.flip);
              assert.include(promptSetErr.message.toLowerCase(), "owner");
            }),
          ),
        );

        // 3. Remote owner over HTTPS proxy can read/write system prompt remotely,
        //    has host editors redacted, and cannot invoke host-only launchers or host machine settings.
        const password = "synthetic-remote-owner-rbac-password";
        const configuredPassword = yield* HttpClient.post("/api/auth/admin-password", {
          headers: { cookie: ownerCookie },
          body: HttpBody.jsonUnsafe({ password }),
        });
        assert.equal(configuredPassword.status, 200);
        const rawProxyHeaders = httpsProxyAuthority.headers(
          { host: "cafe.example:8443" },
          "198.51.100.43",
        );
        const proxyHeaders: Record<string, string> = {
          "x-forwarded-proto": String(rawProxyHeaders["x-forwarded-proto"]),
          "x-cafe-code-https-proxy": String(rawProxyHeaders["x-cafe-code-https-proxy"]),
          "x-cafe-code-proxy-authorization": String(
            rawProxyHeaders["x-cafe-code-proxy-authorization"],
          ),
          "x-cafe-code-proxy-client": String(rawProxyHeaders["x-cafe-code-proxy-client"]),
          "x-cafe-code-proxy-host": String(rawProxyHeaders["x-cafe-code-proxy-host"]),
        };
        const httpsBootstrapUrl = yield* getHttpServerUrl("/api/auth/bootstrap/password");
        const httpsBootstrapRes = yield* Effect.promise(() =>
          fetch(httpsBootstrapUrl, {
            method: "POST",
            headers: {
              ...proxyHeaders,
              "content-type": "application/json",
            },
            body: encodeJsonText({ password }),
          }),
        );
        assert.equal(httpsBootstrapRes.status, 200);
        const httpsCookie = (httpsBootstrapRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

        const proxiedWsUrl = yield* getWsServerUrl("/ws", { authenticated: false });
        const proxiedWsLayer = RpcClient.layerProtocolSocket().pipe(
          Layer.provide(
            Socket.layerWebSocket(proxiedWsUrl).pipe(
              Layer.provide(
                Layer.succeed(
                  Socket.WebSocketConstructor,
                  (socketUrl, protocols) =>
                    new NodeSocket.NodeWS.WebSocket(socketUrl, protocols, {
                      headers: {
                        ...proxyHeaders,
                        cookie: httpsCookie,
                        origin: "https://cafe.example:8443",
                      },
                    }) as unknown as globalThis.WebSocket,
                ),
              ),
            ),
          ),
          Layer.provide(RpcSerialization.layerJson),
        );

        yield* Effect.scoped(
          makeWsRpcClient.pipe(
            Effect.flatMap((client) =>
              Effect.gen(function* () {
                const cfg = yield* client[WS_METHODS.serverGetConfig]({});
                assert.deepEqual(cfg.availableEditors, []);

                // Remote owner CAN edit system prompt over RPC!
                assert.deepEqual(
                  yield* client[WS_METHODS.serverManageBehaviorPlugins]({
                    kind: "review",
                    archiveBase64: "YQ==",
                  }),
                  { kind: "error", reason: "forbidden" },
                );
                const remoteCatalog = yield* client[WS_METHODS.serverSubscribeBehaviorPlugins](
                  {},
                ).pipe(Stream.runHead);
                assert.isFalse(Option.getOrThrow(remoteCatalog).canManage);
                const initialPrompt = yield* client[WS_METHODS.serverGetSystemPrompt]({});
                assert.equal(initialPrompt.content, "");
                const saved = yield* client[WS_METHODS.serverSetSystemPrompt]({
                  content: "Always respond tersely.",
                });
                assert.equal(saved.exists, true);
                assert.equal(saved.content, "Always respond tersely.");

                // Remote owner CANNOT launch host GUI apps or mutate host-only power/editor keys!
                const openEditorErr = yield* client[WS_METHODS.shellOpenInEditor]({
                  cwd: "/tmp",
                  editor: "cursor",
                }).pipe(Effect.flip);
                assert.include(openEditorErr.message.toLowerCase(), "same machine");

                const openPromptErr = yield* client[WS_METHODS.serverOpenSystemPromptFile]({}).pipe(
                  Effect.flip,
                );
                assert.include(openPromptErr.message.toLowerCase(), "same machine");

                const machineKeyErr = yield* client[WS_METHODS.serverUpdateClientSettings]({
                  patch: { powerSaveBlockerMode: "always" },
                }).pipe(Effect.flip);
                assert.include(machineKeyErr.message.toLowerCase(), "same machine");
              }),
            ),
            Effect.provide(proxiedWsLayer),
          ),
        );

        // 4. Native mobile push status endpoint returns unconfigured cleanly without Firebase.
        const nativePushStatus = yield* HttpClient.get("/api/notifications/native-push/status", {
          headers: { cookie: ownerCookie },
        });
        assert.equal(nativePushStatus.status, 200);
        const statusBody = (yield* nativePushStatus.json) as {
          readonly fcmConfigured: boolean;
          readonly registeredDeviceCount: number;
        };
        assert.equal(statusBody.fcmConfigured, false);
        assert.equal(statusBody.registeredDeviceCount, 0);
      }).pipe(Effect.provide(makeProductionHttpServerTestLayer())),
  );

  it.effect(
    "maps AuthError on /api/orchestration/snapshot and /api/orchestration/dispatch to 401 and 403",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();
        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie },
        });
        assert.equal(pairing.status, 200);
        const { credential } = (yield* pairing.json) as { readonly credential: string };
        const clientCookie = yield* getAuthenticatedSessionCookieHeader(credential);

        assert.equal((yield* HttpClient.get("/api/orchestration/snapshot")).status, 401);
        assert.equal(
          (yield* HttpClient.post("/api/orchestration/dispatch", {
            body: HttpBody.jsonUnsafe({}),
          })).status,
          401,
        );

        assert.equal(
          (yield* HttpClient.get("/api/orchestration/snapshot", {
            headers: { cookie: clientCookie },
          })).status,
          403,
        );
        assert.equal(
          (yield* HttpClient.post("/api/orchestration/dispatch", {
            headers: { cookie: clientCookie },
            body: HttpBody.jsonUnsafe({}),
          })).status,
          403,
        );

        assert.equal(
          (yield* HttpClient.get("/api/orchestration/snapshot", {
            headers: { cookie: ownerCookie },
          })).status,
          200,
        );
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );

  it.effect(
    "gates threadSecrets capabilities and prepare for Gemini on runtimeCapabilities.cafeSecrets",
    () =>
      Effect.gen(function* () {
        const testTimestamp = "2026-01-01T00:00:00.000Z";
        const supportedId = ProviderInstanceId.make("gemini-supported");
        const unsupportedId = ProviderInstanceId.make("gemini-unsupported");
        const unconfirmedId = ProviderInstanceId.make("gemini-unconfirmed");
        const makeGeminiProvider = (
          instanceId: ProviderInstanceId,
          cafeSecrets?: boolean,
        ): ServerProvider => ({
          instanceId,
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          installed: true,
          version: "1.5.28",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: testTimestamp,
          models: [],
          slashCommands: [],
          skills: [],
          runtimeCapabilities: {
            liveSteer: "supported",
            threadGoals: "unsupported",
            ...(cafeSecrets !== undefined ? { cafeSecrets } : {}),
          },
        });

        const config = yield* buildAppUnderTest({
          layers: {
            providerRegistry: {
              getProviders: Effect.succeed([
                makeGeminiProvider(supportedId, true),
                makeGeminiProvider(unsupportedId, false),
                makeGeminiProvider(unconfirmedId),
              ]),
            },
          },
        });
        const wsUrl = yield* getWsServerUrl("/ws");
        const threadId = ThreadId.make("gemini-ws-secrets-chat");

        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.gen(function* () {
              assert.deepEqual(
                yield* client[WS_METHODS.threadSecretsCapabilities]({
                  providerInstanceId: supportedId,
                }),
                { supported: true },
              );
              const prepared = yield* client[WS_METHODS.threadSecretsPrepare]({
                threadId,
                providerInstanceId: supportedId,
                text: "Use [sec:gemini-ws-secret]",
              });
              assert.match(prepared.text, /^Use \[CAFE_SECRET_[a-f0-9]{32}\]$/);
              assert.notInclude(prepared.text, "gemini-ws-secret");

              for (const blockedId of [unsupportedId, unconfirmedId]) {
                assert.deepEqual(
                  yield* client[WS_METHODS.threadSecretsCapabilities]({
                    providerInstanceId: blockedId,
                  }),
                  { supported: false },
                );
                const err = yield* client[WS_METHODS.threadSecretsPrepare]({
                  threadId,
                  providerInstanceId: blockedId,
                  text: "Use [sec:gemini-ws-blocked]",
                }).pipe(Effect.flip);
                assert.include(err.message, "not supported");
              }
            }),
          ),
        );

        assert.lengthOf(
          (yield* Effect.promise(() => getThreadSecretsStore(config.secretsDir).list(threadId)))
            .secrets,
          1,
        );
      }).pipe(Effect.provide(makeHttpServerTestLayer())),
  );
});

it.live(
  "applies a reviewed behavior revision across sockets and preserves denied receipts after revocation",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-plugin-server-" });
      const runtime = yield* Layer.build(
        OrchestrationLayerLive.pipe(
          Layer.provideMerge(RepositoryIdentityResolverLive),
          Layer.provideMerge(BehaviorPluginsLive),
          Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), dir)),
        ),
      );
      const engine = yield* Effect.service(OrchestrationEngineService).pipe(
        Effect.provide(runtime),
      );
      const projection = yield* Effect.service(ProjectionSnapshotQuery).pipe(
        Effect.provide(runtime),
      );
      const plugins = yield* Effect.service(BehaviorPlugins).pipe(Effect.provide(runtime));
      yield* buildAppUnderTest({
        config: { baseDir: dir, ...(yield* deriveServerPaths(dir, undefined)) },
        layers: {
          sqlClient: sql,
          behaviorPlugins: plugins,
          orchestrationEngine: engine,
          projectionSnapshotQuery: projection,
        },
      });
      const createdAt = "2026-03-01T00:00:00.000Z";
      const projectId = ProjectId.make("plugin-project");
      const threadId = ThreadId.make("plugin-thread");
      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("plugin-create-project"),
        projectId,
        title: "Plugin test",
        workspaceRoot: dir,
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("plugin-create-thread"),
        threadId,
        projectId,
        title: "Plugin test",
        modelSelection: defaultModelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt,
      });
      const policyArchive = (version: string) =>
        Buffer.from(
          pluginZip({
            "manifest.json": {
              format: 3,
              hostApi: 1,
              id: "synthetic",
              name: "Test",
              version,
              capabilities: ["prompts.admit"],
              contributes: { policies: { api: 1, file: "rules.json" } },
            },
            "rules.json": [
              {
                id: "test",
                operations: ["start"],
                when: [{ fact: "model", op: "is", value: defaultModelSelection.model }],
                onUnknown: "allow",
              },
            ],
          }),
        ).toString("base64");
      const archiveBase64 = policyArchive("1.0.0");
      const url = yield* getWsServerUrl("/ws");
      yield* withWsRpcClient(url, (owner) =>
        withWsRpcClient(url, (sender) =>
          Effect.gen(function* () {
            const config = yield* owner[WS_METHODS.serverGetConfig]({});
            assert.equal(config.behaviorPlugins, 1);
            const manage = owner[WS_METHODS.serverManageBehaviorPlugins];
            const readCatalog = sender[WS_METHODS.serverSubscribeBehaviorPlugins]({}).pipe(
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );
            const initial = yield* readCatalog;
            assert.isTrue(initial.canManage);
            const review = yield* manage({ kind: "review", archiveBase64 });
            if (review.kind !== "review") return assert.fail("Valid archive failed to parse");
            const { digest } = review.revision;
            assert.deepEqual(yield* readCatalog, initial);
            const installed = yield* manage({
              kind: "install",
              archiveBase64,
              digest,
              generation: review.generation,
            });
            if (installed.kind !== "saved") return assert.fail("Review failed to install");
            assert.isFalse((yield* readCatalog).catalog.entries[0]?.enabled);
            const grant = {
              kind: "enable",
              id: "synthetic",
              digest,
              generation: installed.catalog.generation,
            } as const;
            const enabled = yield* manage(grant);
            if (enabled.kind !== "saved")
              return assert.fail("Failed to grant the reviewed revision");
            assert.isTrue((yield* readCatalog).catalog.entries[0]?.enabled);
            assert.deepEqual(yield* manage(grant), { kind: "error", reason: "changed" });
            const command = {
              type: "thread.turn.start",
              commandId: CommandId.make("before"),
              threadId,
              createdAt,
              message: {
                messageId: MessageId.make("retained-message"),
                role: "user",
                text: "synthetic",
                attachments: [],
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              modelSelection: defaultModelSelection,
            } as const;
            const submit = sender[ORCHESTRATION_WS_METHODS.dispatchCommand];
            assert.equal((yield* Effect.flip(submit(command))).message, "policy-denied:synthetic");
            const newBytes = policyArchive("1.1.0");
            const newReview = yield* manage({ kind: "review", archiveBase64: newBytes });
            if (newReview.kind !== "review") return assert.fail("Replacement review failed");
            const replacement = {
              generation: newReview.generation,
              archiveBase64: newBytes,
              digest: newReview.revision.digest,
            };
            assert.deepEqual(yield* manage({ kind: "install", ...replacement }), {
              kind: "error",
              reason: "changed",
            });
            const checkDenied = (id: string) =>
              submit({
                ...command,
                commandId: CommandId.make(id),
                message: { ...command.message, messageId: MessageId.make(id) },
              }).pipe(
                Effect.flip,
                Effect.map((error) => error.message),
              );
            // Use a fresh receipt each time. Replaying the old refusal alone
            // would hide a gap between replacing the archive and regranting.
            assert.equal(yield* checkDenied("during-review"), "policy-denied:synthetic");
            const swapped = yield* manage({
              kind: "replaceActive",
              previousDigest: digest,
              ...replacement,
            });
            if (swapped.kind !== "saved") return assert.fail("Active replacement failed");
            const observed = (yield* readCatalog).catalog;
            assert.equal(observed.generation, enabled.catalog.generation + 1);
            assert.equal(observed.entries[0]?.digest, replacement.digest);
            assert.isTrue(observed.entries[0]?.enabled);
            assert.isDefined(observed.entries[0]?.activationId);
            assert.notEqual(
              observed.entries[0]?.activationId,
              enabled.catalog.entries[0]?.activationId,
            );
            assert.equal(yield* checkDenied("after-replacement"), "policy-denied:synthetic");
            assert.equal(
              (yield* manage({ kind: "disableAll", generation: swapped.catalog.generation })).kind,
              "saved",
            );
            assert.equal((yield* Effect.flip(submit(command))).message, "policy-denied:synthetic");
            yield* submit({ ...command, commandId: CommandId.make("retry") });
            assert.lengthOf((yield* projection.getSnapshot()).threads[0]!.messages, 1);

            // The same two real clients negotiate the runtime independently.
            // The legacy reader still decodes its original set of variants.
            assert.equal(config.behaviorRuntime, 1);
            const inboxBytes = Buffer.from(
              yield* fs.readFile(
                fileURLToPath(
                  new URL("../../../docs/examples/review-inbox.cafe-plugin.zip", import.meta.url),
                ),
              ),
            ).toString("base64");
            const preview = yield* manage({
              kind: "review",
              runtime: 1,
              archiveBase64: inboxBytes,
            });
            if (preview.kind !== "review") return assert.fail("Could not open inbox ZIP");
            const inbox = preview.revision;
            const saved = yield* manage({
              kind: "install",
              runtime: 1,
              archiveBase64: inboxBytes,
              generation: preview.generation,
              digest: inbox.digest,
            });
            if (saved.kind !== "saved") return assert.fail("Could not install inbox");
            const live = yield* manage({
              kind: "enable",
              runtime: 1,
              id: inbox.plugin.id,
              generation: saved.catalog.generation,
              digest: inbox.digest,
            });
            if (live.kind !== "saved") return assert.fail("Could not enable inbox");
            assert.lengthOf((yield* readCatalog).catalog.entries, 1);
            const latest = yield* sender[WS_METHODS.serverSubscribeBehaviorPlugins]({
              runtime: 1,
            }).pipe(Stream.runHead, Effect.map(Option.getOrThrow));
            assert.equal(latest.runtime, 1);
            const activationId = latest.catalog.entries.find(
              (e) => e.plugin.id === inbox.plugin.id,
            )?.activationId;
            if (!activationId) return assert.fail("Missing inbox activation");
            const target = { id: inbox.plugin.id, digest: inbox.digest, activationId };
            const observe = (version: number) =>
              owner[WS_METHODS.serverSubscribeBehaviorView](target).pipe(
                Stream.filter((view) => view?.version === version),
                Stream.runHead,
                Effect.map(Option.getOrThrow),
                Effect.timeout(4000),
              );
            const signal = yield* Effect.forkScoped(observe(2));
            yield* sql`INSERT INTO projection_turns(thread_id,turn_id,state,requested_at,checkpoint_files_json)
              VALUES (${threadId},'observed','running',${createdAt},'[]')`;
            yield* sql`UPDATE projection_turns SET state='completed' WHERE thread_id=${threadId} AND turn_id='observed'`;
            plugins.wake();
            const view = yield* Fiber.join(signal);
            assert.deepEqual(view, yield* sender[WS_METHODS.serverReadBehaviorView](target));
            const row = view?.collections[0]?.rows[0];
            if (!row) return assert.fail("No inbox row delivered");
            assert.equal(row.threadId, threadId);
            const dismiss = {
              ...target,
              kind: "dismiss",
              collectionId: "results",
              threadId,
              rowSequence: row.sequence,
            } as const;
            const cleared = yield* Effect.forkScoped(observe(3));
            assert.equal(yield* sender[WS_METHODS.serverInvokeBehavior](dismiss), "ok");
            assert.deepEqual((yield* Fiber.join(cleared))?.collections[0]?.rows, []);
            assert.equal(yield* owner[WS_METHODS.serverInvokeBehavior](dismiss), "changed");
            yield* manage({ kind: "disableAll", generation: live.catalog.generation, runtime: 1 });
            assert.isNull(yield* sender[WS_METHODS.serverReadBehaviorView](target));
          }),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        SqlitePersistenceTest.pipe(
          Layer.provideMerge(makeProductionHttpServerTestLayer()),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.live(
  "coordinates multi-device follow-up queue sync, edit-hold release on WS disconnect, and headless dispatch",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const tempBaseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-multi-device-follow-up-",
      });
      const derivedPaths = yield* deriveServerPaths(tempBaseDir, undefined);
      const testConfigLayer = ServerConfig.layerTest(process.cwd(), tempBaseDir);
      const instanceId = ProviderInstanceId.make("codex");
      const fakeInstance = {
        instanceId,
        driverKind: ProviderDriverKind.make("codex"),
        enabled: true,
      } as unknown as ProviderInstance;

      const infraDeps = Layer.mergeAll(
        RepositoryIdentityResolverLive,
        OrchestrationCommandReceiptRepositoryLive,
        OrchestrationEventStoreLive,
      ).pipe(
        Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
        Layer.provideMerge(testConfigLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      const projectionInfra = OrchestrationProjectionSnapshotQueryLive.pipe(
        Layer.provideMerge(OrchestrationProjectionPipelineLive),
        Layer.provideMerge(infraDeps),
      );
      const engineAndProjection = OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(OrchestrationProjectionPipelineLive),
        Layer.provideMerge(projectionInfra),
      );
      const reactorLayer = FollowUpQueueReactorLive.pipe(
        Layer.provideMerge(engineAndProjection),
        Layer.provideMerge(projectionInfra),
        Layer.provideMerge(
          Layer.mock(ProviderService)({
            listSessions: () => Effect.succeed([]),
            streamEvents: Stream.empty,
          }),
        ),
        Layer.provideMerge(
          Layer.mock(ProviderInstanceRegistry)({
            getInstance: (requestedId) =>
              Effect.succeed(requestedId === instanceId ? fakeInstance : undefined),
          }),
        ),
      );
      const orchestrationCtx = yield* Layer.build(
        Layer.mergeAll(engineAndProjection, reactorLayer),
      );
      const orchestrationEngine = yield* Effect.service(OrchestrationEngineService).pipe(
        Effect.provide(orchestrationCtx),
      );
      const projectionSnapshotQuery = yield* Effect.service(ProjectionSnapshotQuery).pipe(
        Effect.provide(orchestrationCtx),
      );
      const followUpQueueReactor = yield* Effect.service(FollowUpQueueReactor).pipe(
        Effect.provide(orchestrationCtx),
      );
      yield* followUpQueueReactor.start();

      yield* buildAppUnderTest({
        config: { baseDir: tempBaseDir, ...derivedPaths },
        layers: {
          sqlClient: sql,
          orchestrationEngine,
          projectionSnapshotQuery,
          followUpQueueReactor,
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const projectId = ProjectId.make("multi-device-project");
      const threadId = ThreadId.make("multi-device-thread");
      const item1Id = FollowUpQueueItemId.make("multi-fu-1");
      const item2Id = FollowUpQueueItemId.make("multi-fu-2");
      const turn1Id = TurnId.make("multi-turn-1");
      const baseMs = DateTime.toEpochMillis(yield* DateTime.now);
      const isoOffset = (deltaMs: number) =>
        DateTime.formatIso(DateTime.makeUnsafe(baseMs + deltaMs));
      const t0 = isoOffset(-20_000);

      const settleUntil = Effect.fn("multiDeviceSettleUntil")(function* <A, E = never, R = never>(
        predicate: Effect.Effect<A | null, E, R>,
        maxAttempts = 60,
      ) {
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          yield* followUpQueueReactor.drain;
          const match = yield* predicate;
          if (match !== null) {
            return match;
          }
          yield* Effect.sleep("15 millis");
        }
        return assert.fail("Timed out waiting for multi-device queue condition");
      });

      // Open Client A and Client B in nested Effect.scoped WebSocket RPC lifetimes.
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (clientA) =>
          Effect.gen(function* () {
            yield* clientA[ORCHESTRATION_WS_METHODS.dispatchCommand]({
              type: "project.create",
              commandId: CommandId.make("cmd-md-project"),
              projectId,
              title: "Multi Device Project",
              workspaceRoot: tempBaseDir,
              createdAt: t0,
            });
            yield* clientA[ORCHESTRATION_WS_METHODS.dispatchCommand]({
              type: "thread.create",
              commandId: CommandId.make("cmd-md-thread"),
              threadId,
              projectId,
              title: "Multi Device Thread",
              modelSelection: { instanceId, model: "gpt-5-codex" },
              runtimeMode: "full-access",
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              branch: null,
              worktreePath: null,
              createdAt: t0,
            });
            yield* clientA[ORCHESTRATION_WS_METHODS.dispatchCommand]({
              type: "thread.turn.start",
              commandId: CommandId.make("cmd-md-turn-1"),
              threadId,
              message: {
                messageId: MessageId.make("msg-md-initial"),
                role: "user",
                text: "Initial active turn",
                attachments: [],
              },
              runtimeMode: "full-access",
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              createdAt: t0,
            });
            yield* orchestrationEngine.dispatch({
              type: "thread.session.set",
              commandId: CommandId.make("cmd-md-session-running-1"),
              threadId,
              session: {
                threadId,
                status: "running",
                providerName: "codex",
                providerInstanceId: instanceId,
                runtimeMode: "full-access",
                activeTurnId: turn1Id,
                lastError: null,
                updatedAt: t0,
              },
              createdAt: t0,
            });

            yield* Effect.scoped(
              withWsRpcClient(wsUrl, (clientB) =>
                Effect.gen(function* () {
                  const sawInitialSnapshot = yield* Deferred.make<void>();
                  const sawClientAEnqueue = yield* Deferred.make<void>();
                  yield* Stream.runForEach(
                    clientB[ORCHESTRATION_WS_METHODS.subscribeThread]({ threadId }),
                    (streamItem) =>
                      Effect.gen(function* () {
                        if (streamItem.kind === "snapshot") {
                          yield* Deferred.succeed(sawInitialSnapshot, undefined);
                          return;
                        }
                        if (streamItem.kind !== "event") {
                          return;
                        }
                        if (
                          streamItem.event.type === "thread.follow-up-enqueued" &&
                          streamItem.event.payload.item.id === item1Id
                        ) {
                          yield* Deferred.succeed(sawClientAEnqueue, undefined);
                        }
                      }),
                  ).pipe(Effect.forkScoped);

                  yield* Deferred.await(sawInitialSnapshot);

                  yield* clientA[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                    type: "thread.follow-up.enqueue",
                    commandId: CommandId.make("cmd-md-enq-1"),
                    threadId,
                    itemId: item1Id,
                    promptText: "First queued from device A",
                    attachments: [],
                    modelSelection: { instanceId, model: "gpt-5-codex" },
                    runtimeMode: "full-access",
                    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                    createdAt: isoOffset(-15_000),
                  });
                  yield* Deferred.await(sawClientAEnqueue);

                  // Client B enqueues item 2 after observing item 1 live, and acquires an edit hold on item 1.
                  yield* clientB[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                    type: "thread.follow-up.enqueue",
                    commandId: CommandId.make("cmd-md-enq-2"),
                    threadId,
                    itemId: item2Id,
                    promptText: "Second queued from device B",
                    attachments: [],
                    modelSelection: { instanceId, model: "gpt-5-codex" },
                    runtimeMode: "full-access",
                    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                    createdAt: isoOffset(-14_000),
                  });
                  yield* clientB[ORCHESTRATION_WS_METHODS.setFollowUpEditHold]({
                    threadId,
                    itemId: item1Id,
                  });

                  // Turn 1 settles while Client B holds edit lock -> item 1 stays held, neither dispatches.
                  const settle1At = isoOffset(-10_000);
                  yield* orchestrationEngine.dispatch({
                    type: "thread.turn.diff.complete",
                    commandId: CommandId.make("cmd-md-diff-1"),
                    threadId,
                    turnId: turn1Id,
                    checkpointTurnCount: 1,
                    checkpointRef: CheckpointRef.make("refs/cafe/checkpoints/md-1"),
                    status: "ready",
                    files: [],
                    completedAt: settle1At,
                    createdAt: settle1At,
                  });
                  yield* orchestrationEngine.dispatch({
                    type: "thread.session.set",
                    commandId: CommandId.make("cmd-md-ready-1"),
                    threadId,
                    session: {
                      threadId,
                      status: "ready",
                      providerName: "codex",
                      providerInstanceId: instanceId,
                      runtimeMode: "full-access",
                      activeTurnId: null,
                      lastError: null,
                      updatedAt: settle1At,
                    },
                    createdAt: settle1At,
                  });
                  yield* Effect.sleep("25 millis");
                  yield* followUpQueueReactor.drain;

                  const heldSnap = yield* projectionSnapshotQuery.getSnapshot();
                  const heldThread = heldSnap.threads.find((entry) => entry.id === threadId);
                  assert.deepEqual(
                    heldThread?.queuedFollowUps?.map((item) => item.id),
                    [item1Id, item2Id],
                  );
                }),
              ),
            );

            // Client B's WS disconnected -> edit hold released -> server dispatches item 1 automatically!
            const afterBDisconnect = yield* settleUntil(
              projectionSnapshotQuery.getSnapshot().pipe(
                Effect.map((snap) => {
                  const thread = snap.threads.find((entry) => entry.id === threadId);
                  const dispatched = thread?.messages.some((m) => m.id === MessageId.make(item1Id));
                  return thread && dispatched ? thread : null;
                }),
              ),
            );
            assert.deepEqual(
              afterBDisconnect.queuedFollowUps?.map((item) => item.id),
              [item2Id],
            );
          }),
        ),
      );

      // Now Client A is ALSO disconnected (0 clients connected). Finish item 1 -> item 2 dispatches headlessly!

      const turn2Id = TurnId.make("multi-turn-2");
      const tRun2 = isoOffset(-5_000);
      yield* orchestrationEngine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-md-session-running-2"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: instanceId,
          runtimeMode: "full-access",
          activeTurnId: turn2Id,
          lastError: null,
          updatedAt: tRun2,
        },
        pendingMessageId: MessageId.make(item1Id),
        createdAt: tRun2,
      });
      const settle2At = isoOffset(-1_000);
      yield* orchestrationEngine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-md-diff-2"),
        threadId,
        turnId: turn2Id,
        checkpointTurnCount: 2,
        checkpointRef: CheckpointRef.make("refs/cafe/checkpoints/md-2"),
        status: "ready",
        files: [],
        completedAt: settle2At,
        createdAt: settle2At,
      });
      yield* orchestrationEngine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-md-ready-2"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: instanceId,
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: settle2At,
        },
        createdAt: settle2At,
      });

      const afterHeadlessItem2 = yield* settleUntil(
        projectionSnapshotQuery.getSnapshot().pipe(
          Effect.map((snap) => {
            const thread = snap.threads.find((entry) => entry.id === threadId);
            const dispatched = thread?.messages.some((m) => m.id === MessageId.make(item2Id));
            return thread && dispatched && (thread.queuedFollowUps?.length ?? 0) === 0
              ? thread
              : null;
          }),
        ),
      );
      assert.isUndefined(afterHeadlessItem2.queuedFollowUps);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        SqlitePersistenceTest.pipe(
          Layer.provideMerge(makeHttpServerTestLayer()),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

function makeUsageStatsSnapshot(overrides: Partial<UsageStatsSnapshot> = {}): UsageStatsSnapshot {
  return {
    totals: {
      generatingMs: 1_000,
      userMessages: 2,
      outputTokens: 100,
      inputTokens: 200,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      reasoningOutputTokens: 0,
    },
    today: {
      day: "2026-06-01",
      generatingMs: 500,
      userMessages: 1,
      outputTokens: 50,
      inputTokens: 100,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      reasoningOutputTokens: 0,
    },
    activeSessionCount: 0,
    collectionEnabled: true,
    asOfMs: 1_000,
    ...overrides,
  };
}

describe("makeUsageStatsStream", () => {
  it.effect(
    "suppresses duplicate idle frames and speeds up to 250ms while actively generating",
    () =>
      Effect.gen(function* () {
        let current = makeUsageStatsSnapshot({ asOfMs: 1_000, activeSessionCount: 0 });
        const received: UsageStatsSnapshot[] = [];

        const collector = yield* makeUsageStatsStream(
          Effect.sync(() => {
            current = { ...current, asOfMs: current.asOfMs + 100 };
            return current;
          }),
        ).pipe(
          Stream.take(4),
          Stream.runForEach((snapshot) =>
            Effect.sync(() => {
              received.push(snapshot);
            }),
          ),
          Effect.forkChild,
        );

        // Initial snapshot emits immediately.
        yield* Effect.yieldNow;
        expect(received).toHaveLength(1);

        // Staying idle for 3 seconds must not emit redundant frames even though asOfMs advances.
        yield* TestClock.adjust(Duration.seconds(3));
        expect(received).toHaveLength(1);

        // Transitioning to active emits on the next idle tick (1s), then ticks every 250ms.
        current = makeUsageStatsSnapshot({ asOfMs: 5_000, activeSessionCount: 1 });
        yield* TestClock.adjust(Duration.seconds(1));
        expect(received).toHaveLength(2);
        expect(received[1]?.activeSessionCount).toBe(1);

        yield* TestClock.adjust(Duration.millis(250));
        expect(received).toHaveLength(3);

        yield* TestClock.adjust(Duration.millis(250));
        expect(received).toHaveLength(4);

        yield* Fiber.join(collector);
      }),
  );
});
