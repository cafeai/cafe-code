import { RelayRequestContext } from "./relay/requestContext.ts";
import { ThreadSecretsError } from "@cafecode/contracts";
import {
  serverProviderSupportsCafeSecrets,
  containsCafeSecrets,
  hasCafeSecretReference,
  mapCafeSecretAnswerTexts,
} from "@cafecode/shared/cafeSecrets";
import { CafeSecretsStoreError, getThreadSecretsStore } from "./secrets/store.ts";
import { axiomConfigurationKey } from "./provider/acp/AxiomAcpSupport.ts";
import { readOwnedProviderSecurity } from "./provider/providerSecuritySubscription.ts";
import { subscribeProviderReport } from "./provider/providerReportSubscription.ts";
import { computerUseDenied, controlComputerUse } from "./provider/computerUseControl.ts";
import {
  astreaDraft,
  isAstreaSelection,
  ownAstreaThread,
  readAstreaOwner,
} from "./provider/astreaPrivacy.ts";
import { resolveAstreaTitle } from "./provider/astreaEvents.ts";
import { makeAstreaMigration } from "./provider/astreaMigration.ts";
import { AstreaContentError } from "./provider/astreaContent.ts";
import type { ProviderSecurityInput } from "@cafecode/contracts";
import * as Crypto from "node:crypto";

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { type AuthAccessStreamEvent, AuthSessionId } from "@cafecode/contracts/auth";
import {
  CommandId,
  ClientSettingsError,
  type ClientOrchestrationCommand,
  ExternalLauncherError,
  type OrchestrationCommand,
  OrchestrationDispatchCommandError,
  behaviorDenialId,
  type OrchestrationEvent,
  type OrchestrationShellStreamEvent,
  OrchestrationGetSnapshotError,
  ORCHESTRATION_WS_METHODS,
  ProjectWriteFileError,
  OrchestrationReplayEventsError,
  FilesystemBrowseError,
  KeybindingsConfigError,
  NotificationError,
  type ThreadHardDeleteInput,
  ThreadId,
  ServerProviderRuntimeRestartError,
  ServerProviderInstallError,
  ServerProviderLoginError,
  ServerProviderUpdateError,
  ServerSystemPromptFileError,
  SourceControlRepositoryError,
  WorkspaceStateError,
  DictationError,
  ProviderInteractionError,
  ProviderDriverKind,
  type ProviderSkillsInput,
  type UsageStatsSnapshot,
  WS_METHODS,
  WsRpcGroup,
} from "@cafecode/contracts";
import { clamp } from "effect/Number";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { RpcSerialization, RpcServer } from "effect/unstable/rpc";

import { ServerConfig } from "./config.ts";
import { SOURCE_REVISION } from "./applicationVersion.ts";
import {
  canReadProviderActivityDiagnostic,
  hasObservedPrivateRpcTransport,
} from "./websocket/providerDiagnosticAccess.ts";
import { isHttpsProxyRequest } from "./httpTransport.ts";
import { Keybindings } from "./keybindings.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import { normalizeDispatchCommand, scrubCafeSecretTitle } from "./orchestration/Normalizer.ts";
import { dispatchProviderNativeThreadFork } from "./orchestration/threadFork.ts";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine.ts";
import { ProviderRuntimeIngestionService } from "./orchestration/Services/ProviderRuntimeIngestion.ts";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderJournalMessageRepairLive } from "./orchestration/Layers/ProviderJournalMessageRepair.ts";
import { ProviderJournalMessageRepair } from "./orchestration/Services/ProviderJournalMessageRepair.ts";
import { ThreadDetailSubscriptionRegistry } from "./orchestration/Services/ThreadDetailSubscriptionRegistry.ts";
import {
  makeOrchestrationSubscriptionHub,
  type OrchestrationSubscriptionHubShape,
} from "./orchestration/Services/OrchestrationSubscriptionHub.ts";
import { doesOrchestrationEventAffectShell } from "./orchestration/shellEventPolicy.ts";
import {
  observeRpcEffect,
  observeRpcStream,
  observeRpcStreamEffect,
} from "./observability/RpcInstrumentation.ts";
import { ProviderRegistry } from "./provider/Services/ProviderRegistry.ts";
import { ProviderService } from "./provider/Services/ProviderService.ts";
import {
  readBoundProviderCommands,
  subscribeProviderCommands,
  type ProviderCommandsAuthority,
} from "./provider/providerCommandsSubscription.ts";
import {
  readBoundProviderQuota,
  sameProviderQuotaAuthority,
  subscribeGeminiQuotaRefresh,
  subscribeProviderQuota,
  unavailableProviderQuotaStream,
  type ProviderQuotaAuthority,
} from "./provider/providerQuotaSubscription.ts";
import {
  resolveEnabledClaudeCommandsConfigurationKey,
  UNAVAILABLE_COMMAND_CATALOG,
} from "./provider/claudeCommands.ts";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import { resolveAllProviderInstallCapabilities } from "./provider/managedProviderInstaller.ts";
import * as ProviderLoginLauncher from "./provider/providerLoginLauncher.ts";
import { axiomLoginFailureMessage } from "./provider/axiomAccount.ts";
import { claudeLoginFailureMessage } from "./provider/claudeLogin.ts";
import { codexLoginFailureMessage } from "./provider/codexLogin.ts";
import { canLoginProvider } from "./websocket/providerLoginAccess.ts";
import { providerDeviceLogin, submitProviderLoginCode } from "./websocket/providerDeviceLogin.ts";
import { ServerLifecycleEvents } from "./serverLifecycleEvents.ts";
import { UsageStatsService } from "./usageStats/Services/UsageStatsService.ts";
import { ScheduledFollowups } from "./scheduledFollowups/service.ts";
import { ScheduledFollowupError } from "@cafecode/contracts";
import { VisualizationApiError } from "@cafecode/contracts/visualizationApi";
import { VisualizationArtifacts } from "./visualizations/service.ts";
import { makeMcpAppsService } from "./mcpApps/service.ts";
import { ProviderUsageResetError } from "@cafecode/contracts";
import { ServerRuntimeStartup } from "./serverRuntimeStartup.ts";
import { redactServerSettingsForClient, ServerSettingsService } from "./serverSettings.ts";
import { ServerClientSettingsService } from "./serverClientSettings.ts";
import { WorkspaceStateService } from "./workspaceState.ts";
import {
  ClientPresenceRegistry,
  type ClientPresenceRegistryShape,
} from "./notifications/ClientPresenceRegistry.ts";
import {
  NotificationCoordinator,
  type NotificationCoordinatorShape,
} from "./notifications/NotificationCoordinator.ts";
import {
  ThreadReadStateService,
  type ThreadReadStateShape,
} from "./notifications/ThreadReadState.ts";
import { WorkspaceEntries } from "./workspace/Services/WorkspaceEntries.ts";
import { WorkspaceFileSystem } from "./workspace/Services/WorkspaceFileSystem.ts";
import { WorkspacePathOutsideRootError } from "./workspace/Services/WorkspacePaths.ts";
import { isKnownWorkspaceFolder } from "./workspace/knownWorkspaces.ts";
import { RepositoryIdentityResolver } from "./project/Services/RepositoryIdentityResolver.ts";
import { ServerEnvironment } from "./environment/Services/ServerEnvironment.ts";
import { ServerAuth } from "./auth/Services/ServerAuth.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as RuntimeLayerDiagnostics from "./diagnostics/RuntimeLayerDiagnostics.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as SourceControlDiscoveryLayer from "./sourceControl/SourceControlDiscovery.ts";
import { SourceControlRepositoryService } from "./sourceControl/SourceControlRepositoryService.ts";
import * as AzureDevOpsCli from "./sourceControl/AzureDevOpsCli.ts";
import * as BitbucketApi from "./sourceControl/BitbucketApi.ts";
import * as GitHubCli from "./sourceControl/GitHubCli.ts";
import * as GitLabCli from "./sourceControl/GitLabCli.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import { ProviderInstanceRegistry } from "./provider/Services/ProviderInstanceRegistry.ts";
import { makeNativeHistoryDeletion } from "./provider/nativeHistoryDeletion.ts";
import { ChatImages } from "./chatImages/service.ts";
import {
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
  OrchestrationThreadHardDeleteError,
} from "./orchestration/Errors.ts";
import {
  hardDeleteThreadLocalData,
  matchesThreadDeletion,
} from "./orchestration/threadHardDelete.ts";
import {
  FollowUpQueueReactor,
  type FollowUpQueueReactorShape,
} from "./orchestration/Services/FollowUpQueueReactor.ts";
import { makeStandaloneWorkspaceStore } from "./orchestration/standaloneWorkspace.ts";
import {
  compatibleStandaloneShellSnapshot,
  compatibleStandaloneShellEvent,
  compatibleStandaloneReplayEvents,
} from "./orchestration/standaloneWireCompatibility.ts";
import {
  BootstrapCredentialService,
  type BootstrapCredentialChange,
} from "./auth/Services/BootstrapCredentialService.ts";
import {
  SessionCredentialService,
  type SessionCredentialChange,
  type SessionCredentialServiceShape,
} from "./auth/Services/SessionCredentialService.ts";
import { BehaviorPlugins, behaviorCatalogFor } from "./behaviorPlugins/BehaviorPlugins.ts";
import { createBehaviorTerminals } from "./behaviorPlugins/terminal.ts";
import { respondToAuthError } from "./auth/http.ts";
import { validateRelayNetworkSettings } from "./relay/networks.ts";
import { describeProviderDataProfiles } from "./provider/debugProviderProfile.ts";
import { deriveProviderInstanceConfigMap } from "./provider/Layers/ProviderInstanceRegistryHydration.ts";
import {
  ensureSystemPromptFile,
  readSystemPromptFile,
  writeSystemPromptFile,
} from "./systemPromptFile.ts";
import { makeWebSocketConnectionFlowControl } from "./websocket/ConnectionFlowControl.ts";
import { encodeThreadDetailSnapshotStreamItems } from "./websocket/ThreadDetailSnapshotStream.ts";
import { addProviderWebSocketDiagnostics } from "@cafecode/shared/providerPipelineDiagnostics";
import { AuthError, type AuthenticatedSession } from "./auth/Services/ServerAuth.ts";
import {
  OpenAiRealtimeDictation,
  type OpenAiRealtimeDictationShape,
} from "./dictation/Services/OpenAiRealtimeDictation.ts";
const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);
const isWorkspacePathOutsideRootError = Schema.is(WorkspacePathOutsideRootError);
const isServerProviderLoginError = Schema.is(ServerProviderLoginError);
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const groupReviewUnavailable = () =>
  new OrchestrationGetSnapshotError({
    message: "Could not review this group. Refresh and try again.",
  });
function isStreamingAssistantMessageEvent(event: OrchestrationEvent): boolean {
  return (
    event.type === "thread.message-sent" &&
    event.payload.role === "assistant" &&
    event.payload.streaming
  );
}

const PROVIDER_STATUS_DEBOUNCE_MS = 200;
const MAX_SLEEP_CHUNK_MS = 24 * 60 * 60 * 1000;

function hasQuestionAnswerSecrets(answers: Readonly<Record<string, unknown>>): boolean {
  let found = false;
  try {
    mapCafeSecretAnswerTexts(answers, (text) => {
      if (containsCafeSecrets(text) || hasCafeSecretReference(text)) {
        found = true;
      }
      return text;
    });
  } catch {
    return true;
  }
  return found;
}

type SecretBearingClientCommand = Extract<
  ClientOrchestrationCommand,
  {
    readonly type:
      | "thread.turn.start"
      | "thread.turn.steer"
      | "thread.user-input.respond"
      | "thread.create"
      | "thread.meta.update"
      | "thread.follow-up.enqueue"
      | "thread.follow-up.update";
  }
>;

function isSecretBearingClientCommand(
  command: ClientOrchestrationCommand,
): command is SecretBearingClientCommand {
  switch (command.type) {
    case "thread.turn.start":
      return (
        containsCafeSecrets(command.message.text) ||
        hasCafeSecretReference(command.message.text) ||
        (command.titleSeed !== undefined &&
          (containsCafeSecrets(command.titleSeed) || hasCafeSecretReference(command.titleSeed))) ||
        (command.bootstrap?.createThread !== undefined &&
          (containsCafeSecrets(command.bootstrap.createThread.title) ||
            hasCafeSecretReference(command.bootstrap.createThread.title)))
      );
    case "thread.turn.steer":
      return (
        containsCafeSecrets(command.message.text) || hasCafeSecretReference(command.message.text)
      );
    case "thread.follow-up.enqueue":
    case "thread.follow-up.update":
      return containsCafeSecrets(command.promptText) || hasCafeSecretReference(command.promptText);
    case "thread.user-input.respond":
      return hasQuestionAnswerSecrets(command.answers);
    case "thread.create":
      return containsCafeSecrets(command.title) || hasCafeSecretReference(command.title);
    case "thread.meta.update":
      return (
        command.title !== undefined &&
        (containsCafeSecrets(command.title) || hasCafeSecretReference(command.title))
      );
    default:
      return false;
  }
}

function awaitSessionInvalidated(
  sessions: SessionCredentialServiceShape,
  session: AuthenticatedSession,
): Effect.Effect<void> {
  return sessions.streamChanges.pipe(
    Stream.filter(
      (change) =>
        (change.type === "clientRemoved" && change.sessionId === session.sessionId) ||
        (change.type === "clientUpserted" &&
          change.clientSession.sessionId === session.sessionId &&
          change.clientSession.role !== session.role),
    ),
    Stream.take(1),
    Stream.runDrain,
  );
}

function awaitSessionExpired(
  sessions: SessionCredentialServiceShape,
  session: AuthenticatedSession,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (!session.expiresAt) {
      return yield* Effect.never;
    }
    const expiresAtMs = DateTime.toEpochMillis(session.expiresAt);
    while (true) {
      const remainingMs = expiresAtMs - (yield* Clock.currentTimeMillis);
      if (remainingMs > 0) {
        yield* Effect.sleep(Duration.millis(Math.min(remainingMs, MAX_SLEEP_CHUNK_MS)));
        continue;
      }
      const active = yield* sessions.validateActiveSession(session).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (!active) {
        return;
      }
      yield* Effect.sleep(Duration.millis(MAX_SLEEP_CHUNK_MS));
    }
  });
}

function awaitSessionTerminated(
  sessions: SessionCredentialServiceShape,
  session: AuthenticatedSession,
): Effect.Effect<void> {
  return Effect.raceFirst(
    awaitSessionInvalidated(sessions, session),
    awaitSessionExpired(sessions, session),
  );
}

function toAuthAccessStreamEvent(
  change: BootstrapCredentialChange | SessionCredentialChange,
  revision: number,
  currentSessionId: AuthSessionId,
): AuthAccessStreamEvent {
  switch (change.type) {
    case "pairingLinkUpserted":
      return {
        version: 1,
        revision,
        type: "pairingLinkUpserted",
        payload: change.pairingLink,
      };
    case "pairingLinkRemoved":
      return {
        version: 1,
        revision,
        type: "pairingLinkRemoved",
        payload: { id: change.id },
      };
    case "clientUpserted":
      return {
        version: 1,
        revision,
        type: "clientUpserted",
        payload: {
          ...change.clientSession,
          current: change.clientSession.sessionId === currentSessionId,
        },
      };
    case "clientRemoved":
      return {
        version: 1,
        revision,
        type: "clientRemoved",
        payload: { sessionId: change.sessionId },
      };
  }
}

const USAGE_STATS_STREAM_ACTIVE_POLL_INTERVAL = Duration.millis(250);
const USAGE_STATS_STREAM_IDLE_POLL_INTERVAL = Duration.millis(1_000);

function usageStatsSnapshotsSemanticallyEqual(
  left: UsageStatsSnapshot,
  right: UsageStatsSnapshot,
): boolean {
  return (
    left.activeSessionCount === right.activeSessionCount &&
    left.collectionEnabled === right.collectionEnabled &&
    left.today.day === right.today.day &&
    left.today.generatingMs === right.today.generatingMs &&
    left.today.userMessages === right.today.userMessages &&
    left.today.outputTokens === right.today.outputTokens &&
    left.today.inputTokens === right.today.inputTokens &&
    left.today.cachedInputTokens === right.today.cachedInputTokens &&
    left.today.cacheWriteInputTokens === right.today.cacheWriteInputTokens &&
    left.today.reasoningOutputTokens === right.today.reasoningOutputTokens &&
    left.totals.generatingMs === right.totals.generatingMs &&
    left.totals.userMessages === right.totals.userMessages &&
    left.totals.outputTokens === right.totals.outputTokens &&
    left.totals.inputTokens === right.totals.inputTokens &&
    left.totals.cachedInputTokens === right.totals.cachedInputTokens &&
    left.totals.cacheWriteInputTokens === right.totals.cacheWriteInputTokens &&
    left.totals.reasoningOutputTokens === right.totals.reasoningOutputTokens
  );
}

/**
 * Adaptive live usage stream: polls at 4 Hz while sessions are actively
 * generating and drops to 1 Hz while idle, suppressing redundant idle frames
 * whose only change is `asOfMs`.
 */
export function makeUsageStatsStream(
  readSnapshot: Effect.Effect<UsageStatsSnapshot>,
): Stream.Stream<UsageStatsSnapshot> {
  return Stream.paginate(null as UsageStatsSnapshot | null, (previous) =>
    Effect.gen(function* () {
      if (previous !== null) {
        const delay =
          previous.activeSessionCount > 0 && previous.collectionEnabled
            ? USAGE_STATS_STREAM_ACTIVE_POLL_INTERVAL
            : USAGE_STATS_STREAM_IDLE_POLL_INTERVAL;
        yield* Effect.sleep(delay);
      }
      const next = yield* readSnapshot;
      const shouldEmit =
        previous === null ||
        (next.activeSessionCount > 0 && next.collectionEnabled) ||
        !usageStatsSnapshotsSemanticallyEqual(previous, next);
      return [shouldEmit ? [next] : [], Option.some(shouldEmit ? next : previous)] as const;
    }),
  );
}

const dispatchFailureMessage = (error: unknown, fallback: string) => {
  if (
    (error instanceof OrchestrationCommandInvariantError ||
      error instanceof OrchestrationCommandPreviouslyRejectedError) &&
    behaviorDenialId(error.detail)
  )
    return error.detail;
  return error instanceof Error ? error.message : fallback;
};

const makeWsRpcLayer = (
  currentSession: AuthenticatedSession,
  secureSecretTransport: boolean,
  dictation: OpenAiRealtimeDictationShape,
  orchestrationSubscriptionHub: OrchestrationSubscriptionHubShape,
  providerMaintenanceRunner: ProviderMaintenanceRunner.ProviderMaintenanceRunnerShape,
  mcpManagement: McpManagementShape,
  globalMcp: GlobalMcpServiceShape,
  sameMachineVisualizationTransport = false,
  connectionId: string = crypto.randomUUID(),
  followUpQueueReactor?: FollowUpQueueReactorShape,
  notificationServices?: {
    readonly threadReadState?: ThreadReadStateShape;
    readonly presenceRegistry?: ClientPresenceRegistryShape;
    readonly notificationCoordinator?: NotificationCoordinatorShape;
  },
) =>
  WsRpcGroup.toLayer(
    Effect.gen(function* () {
      // History review constructs an owner guard while the socket is being
      // wired. Bind its service first. The guard still reads live credentials
      // on every use, including after the connection has been established.
      const sessions = yield* SessionCredentialService;
      const currentSessionId = currentSession.sessionId;
      const sameMachineTransport = sameMachineVisualizationTransport;
      const requireActiveSession = <E>(onInvalid: () => E): Effect.Effect<void, E> =>
        sessions.validateActiveSession(currentSession).pipe(Effect.mapError(onInvalid));
      const requireActiveOwnerSession = <E>(
        onForbidden: () => E,
        onInvalid: () => E = onForbidden,
      ): Effect.Effect<void, E> =>
        currentSession.role !== "owner"
          ? Effect.fail(onForbidden())
          : requireActiveSession(onInvalid);
      const requireSameMachineOwnerSession = <E>(
        onForbidden: () => E,
        onInvalid: () => E = onForbidden,
      ): Effect.Effect<void, E> =>
        currentSession.role !== "owner" || !sameMachineTransport
          ? Effect.fail(onForbidden())
          : requireActiveSession(onInvalid);
      const behaviorPlugins = yield* BehaviorPlugins;
      // A provider's legacy owner bearer must not turn into installation
      // authority through a loopback WebSocket. Validate the live session
      // again at the point the registry commits the grant.
      const localPluginOwner =
        sameMachineTransport &&
        currentSession.role === "owner" &&
        currentSession.managementLaunchContext === undefined &&
        currentSession.subject !== "cafe-mcp-local-bridge" &&
        !currentSession.subject.startsWith("provider:");
      const checkPluginSession = Effect.isSuccess(sessions.validateActiveSession(currentSession));
      const checkPluginOwner = localPluginOwner ? checkPluginSession : Effect.succeed(false);
      const ownedProviderLoginIds = new Set<string>();
      const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
      const orchestrationEngine = yield* OrchestrationEngineService;
      const providerRuntimeIngestion = yield* ProviderRuntimeIngestionService;
      const providerJournalMessageRepair = yield* ProviderJournalMessageRepair;
      const threadDetailSubscriptionRegistry = yield* ThreadDetailSubscriptionRegistry;
      const keybindings = yield* Keybindings;
      const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
      const providerRegistry = yield* ProviderRegistry;
      const providerService = yield* ProviderService;
      const config = yield* ServerConfig;
      const threadSecrets = getThreadSecretsStore(config.secretsDir);
      const secretSql = yield* Effect.serviceOption(SqlClient.SqlClient);
      const chatImages = Option.getOrUndefined(yield* Effect.serviceOption(ChatImages));
      const admitSecretThread = (threadId: ThreadId, allowDraft: boolean) =>
        Effect.gen(function* () {
          if (Option.isNone(secretSql))
            return yield* new ThreadSecretsError({
              message: "Cafe Secrets chat ownership is unavailable.",
            });
          const retired = yield* secretSql.value<{
            readonly present: number;
          }>`SELECT 1 AS present FROM hard_deleted_threads WHERE thread_id = ${threadId} LIMIT 1`.pipe(
            Effect.mapError(
              () =>
                new ThreadSecretsError({ message: "Cafe Secrets chat ownership is unavailable." }),
            ),
          );
          if (retired.length > 0) {
            // A manager write admitted just before hard deletion may have joined
            // the file queue after cleanup. Reconcile it before returning failure.
            yield* Effect.tryPromise({
              try: () => threadSecrets.clear(threadId),
              catch: () =>
                new ThreadSecretsError({ message: "Deleted chat secrets cleanup is incomplete." }),
            });
            return yield* new ThreadSecretsError({
              message: "This chat has been permanently deleted.",
            });
          }
          if (!allowDraft) {
            const thread = yield* projectionSnapshotQuery.getThreadShellById(threadId).pipe(
              Effect.mapError(
                () =>
                  new ThreadSecretsError({
                    message: "Cafe Secrets chat ownership is unavailable.",
                  }),
              ),
            );
            if (Option.isNone(thread))
              return yield* new ThreadSecretsError({
                message: "This chat is no longer available.",
              });
          }
        });
      const secretOperation = <A>(
        operation: () => Promise<A>,
        thread?: { readonly threadId: ThreadId; readonly allowDraft?: boolean },
      ) =>
        Effect.gen(function* () {
          if (currentSession.role !== "owner" || !secureSecretTransport)
            return yield* new ThreadSecretsError({
              message: "Cafe Secrets require an owner connection over HTTPS or the same machine.",
            });
          yield* sessions
            .validateActiveSession(currentSession)
            .pipe(
              Effect.mapError(
                () =>
                  new ThreadSecretsError({ message: "The Cafe Secrets owner session expired." }),
              ),
            );
          if (thread) yield* admitSecretThread(thread.threadId, thread.allowDraft === true);
          const result = yield* Effect.tryPromise({
            try: operation,
            catch: (error) =>
              new ThreadSecretsError({
                message:
                  error instanceof CafeSecretsStoreError
                    ? error.message
                    : "Cafe Secrets are unavailable.",
              }),
          });
          yield* sessions
            .validateActiveSession(currentSession)
            .pipe(
              Effect.mapError(
                () =>
                  new ThreadSecretsError({ message: "The Cafe Secrets owner session expired." }),
              ),
            );
          if (thread) yield* admitSecretThread(thread.threadId, thread.allowDraft === true);
          return result;
        }).pipe(Effect.withTracerEnabled(false));
      const secretProviderSupported = (instanceId: string) =>
        providerRegistry.getProviders.pipe(
          Effect.map((providers) =>
            providers.some(
              (provider) =>
                provider.instanceId === instanceId && serverProviderSupportsCafeSecrets(provider),
            ),
          ),
        );
      const standaloneWorkspaces = yield* makeStandaloneWorkspaceStore;
      const normalizationContext =
        yield* Effect.context<Effect.Services<ReturnType<typeof normalizeDispatchCommand>>>();
      const normalizeCommand = (command: ClientOrchestrationCommand) =>
        normalizeDispatchCommand(command).pipe(Effect.provide(normalizationContext));
      const mcpAccess = {
        canManage: currentSession.role === "owner" && secureSecretTransport,
      };
      const computerUseAccess = {
        owner: mcpAccess.canManage
          ? requireActiveOwnerSession(computerUseDenied)
          : Effect.fail(computerUseDenied()),
        getThread: projectionSnapshotQuery.getThreadShellById,
        run: providerService.computerUse,
      };
      const lifecycleEvents = yield* ServerLifecycleEvents;
      const serverSettings = yield* ServerSettingsService;
      const historyRegistry = yield* Effect.serviceOption(ProviderInstanceRegistry);
      const migrateAstrea = makeAstreaMigration();
      const reviewUnavailable = () =>
        new OrchestrationGetSnapshotError({
          message: "Could not verify provider history. Review the deletion again.",
        });
      const historyDeletion =
        Option.isSome(secretSql) && Option.isSome(historyRegistry)
          ? makeNativeHistoryDeletion({
              sql: secretSql.value,
              registry: historyRegistry.value,
              enabled: serverSettings.getSettings.pipe(
                Effect.map((settings) => settings.deleteProviderHistory),
              ),
              owner: requireActiveOwnerSession(reviewUnavailable),
            })
          : undefined;
      const clientSettings = yield* ServerClientSettingsService;
      const workspaceState = yield* Effect.serviceOption(WorkspaceStateService);
      const withWorkspaceState = <A, E>(
        operation: (service: WorkspaceStateService["Service"]) => Effect.Effect<A, E>,
      ) =>
        Option.isSome(workspaceState)
          ? operation(workspaceState.value)
          : Effect.fail(
              new WorkspaceStateError({ message: "Workspace state service is unavailable." }),
            );
      const usageStats = yield* UsageStatsService;
      const scheduledFollowups = yield* ScheduledFollowups;
      const ownerScheduleMutation = <A>(operation: Effect.Effect<A, ScheduledFollowupError>) =>
        currentSession.role === "owner"
          ? operation
          : Effect.fail(
              new ScheduledFollowupError({
                message: "Only the owner can manage scheduled follow-ups.",
              }),
            );
      const startup = yield* ServerRuntimeStartup;
      const workspaceEntries = yield* WorkspaceEntries;
      const workspaceFileSystem = yield* WorkspaceFileSystem;
      const repositoryIdentityResolver = yield* RepositoryIdentityResolver;
      const serverEnvironment = yield* ServerEnvironment;
      const behaviorTerminals = createBehaviorTerminals({
        plugins: behaviorPlugins,
        checkOwner: checkPluginOwner,
        environmentId: serverEnvironment.getEnvironmentId,
        workspace: (threadId) =>
          Effect.gen(function* () {
            const found = yield* projectionSnapshotQuery.getThreadShellById(threadId);
            if (Option.isNone(found)) return null;
            const thread = found.value;
            if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
            if (thread.projectId === null)
              return (yield* standaloneWorkspaces.readExisting(thread.id)) ?? null;
            const project = yield* projectionSnapshotQuery.getProjectShellById(thread.projectId);
            return Option.isSome(project)
              ? (thread.worktreePath ?? project.value.workspaceRoot)
              : null;
          }).pipe(Effect.orElseSucceed(() => null)),
      });
      yield* Effect.addFinalizer(() => behaviorTerminals.disconnect);
      const serverAuth = yield* ServerAuth;
      const sourceControlDiscovery = yield* SourceControlDiscoveryLayer.SourceControlDiscovery;
      const sourceControlRepositories = yield* SourceControlRepositoryService;
      const bootstrapCredentials = yield* BootstrapCredentialService;
      // Ordinary server seams need not construct a renderer host/store. Missing
      // capability refuses only these methods; production provides the actual
      // single shared private artifact service, never a successful substitute.
      const visualizations = yield* Effect.serviceOption(VisualizationArtifacts);
      const mcpApps = Option.isSome(visualizations)
        ? yield* makeMcpAppsService.pipe(
            Effect.provideService(VisualizationArtifacts, visualizations.value),
          )
        : undefined;
      const withVisualizations = <A, E>(
        operation: (service: VisualizationArtifacts["Service"]) => Effect.Effect<A, E>,
      ) =>
        Option.isSome(visualizations)
          ? operation(visualizations.value)
          : Effect.fail(
              new VisualizationApiError({ message: "Visualization capability is unavailable." }),
            );
      const withMcpApps = <A, E>(
        operation: (service: NonNullable<typeof mcpApps>) => Effect.Effect<A, E>,
      ) =>
        mcpApps
          ? operation(mcpApps)
          : Effect.fail(
              new VisualizationApiError({ message: "Visualization capability is unavailable." }),
            );
      const privateVisualizationRead = <A, E>(
        operation: Effect.Effect<A, E>,
        nativeViewer = false,
      ) =>
        Effect.gen(function* () {
          if (
            currentSession.role !== "owner" ||
            !secureSecretTransport ||
            (nativeViewer && (!sameMachineVisualizationTransport || config.mode !== "desktop"))
          )
            return yield* new VisualizationApiError({
              message:
                "Visualization details require a current owner connection. Native viewers require the same machine.",
            });
          yield* sessions
            .validateActiveSession(currentSession)
            .pipe(
              Effect.mapError(
                () =>
                  new VisualizationApiError({ message: "Visualization owner session expired." }),
              ),
            );
          const result = yield* operation.pipe(
            Effect.mapError(
              () =>
                new VisualizationApiError({
                  message: "Visualization is unavailable for this exact revision.",
                }),
            ),
          );
          yield* sessions
            .validateActiveSession(currentSession)
            .pipe(
              Effect.mapError(
                () =>
                  new VisualizationApiError({ message: "Visualization owner session expired." }),
              ),
            );
          return result;
        });
      const processDiagnostics = yield* ProcessDiagnostics.ProcessDiagnostics;
      const processResourceMonitor = yield* ProcessResourceMonitor.ProcessResourceMonitor;
      const runtimeLayerDiagnostics = yield* RuntimeLayerDiagnostics.RuntimeLayerDiagnostics;
      addProviderWebSocketDiagnostics({ connectionOpenCount: 1 });
      const connectionFlowControl = makeWebSocketConnectionFlowControl();
      const serverCommandId = (tag: string) =>
        CommandId.make(`server:${tag}:${crypto.randomUUID()}`);

      const dictationStatus = () =>
        dictation.getStatus.pipe(
          Effect.map(({ configured }) => ({
            configured,
            canManage: currentSession.role === "owner" && secureSecretTransport,
          })),
        );

      const requireSecureDictationTransport: Effect.Effect<void, DictationError> = Effect.suspend(
        () =>
          secureSecretTransport
            ? Effect.void
            : Effect.fail(
                new DictationError({
                  code: "insecure_transport",
                  message: "Dictation requires HTTPS or a same-machine Cafe connection.",
                }),
              ),
      );

      const requireDictationOwner: Effect.Effect<void, DictationError> = Effect.suspend(() =>
        currentSession.role === "owner"
          ? Effect.void
          : Effect.fail(
              new DictationError({
                code: "not_authorized",
                message: "Only the Cafe owner can manage the dictation credential.",
              }),
            ),
      );

      // OpenAI asks applications to bind ephemeral tokens to a stable,
      // privacy-preserving end-user identifier. Cafe session IDs are already
      // high entropy; domain-separated hashing prevents the raw ID from being
      // disclosed to OpenAI or retained in the dictation service.
      const dictationSafetyIdentifier = Crypto.createHash("sha256")
        .update("cafecode:openai-realtime-dictation:v1\0", "utf8")
        .update(currentSessionId, "utf8")
        .digest("hex");

      const loadAuthAccessSnapshot = () =>
        Effect.all({
          pairingLinks: serverAuth.listPairingLinks().pipe(Effect.orDie),
          clientSessions: serverAuth.listClientSessions(currentSessionId).pipe(Effect.orDie),
        });

      const toDispatchCommandError = (cause: unknown, fallbackMessage: string) =>
        isOrchestrationDispatchCommandError(cause)
          ? cause
          : new OrchestrationDispatchCommandError({
              message: dispatchFailureMessage(cause, fallbackMessage),
              cause,
            });

      const toBootstrapDispatchCommandCauseError = (cause: Cause.Cause<unknown>) => {
        const error = Cause.squash(cause);
        return isOrchestrationDispatchCommandError(error)
          ? error
          : new OrchestrationDispatchCommandError({
              message: dispatchFailureMessage(error, "Failed to bootstrap thread turn start."),
              cause,
            });
      };

      const enrichProjectEvent = (
        event: OrchestrationEvent,
      ): Effect.Effect<OrchestrationEvent, never, never> => {
        switch (event.type) {
          case "project.created":
            return repositoryIdentityResolver.resolve(event.payload.workspaceRoot).pipe(
              Effect.map((repositoryIdentity) => ({
                ...event,
                payload: {
                  ...event.payload,
                  repositoryIdentity,
                },
              })),
            );
          case "project.meta-updated":
            return Effect.gen(function* () {
              const workspaceRoot =
                event.payload.workspaceRoot ??
                Option.match(
                  yield* projectionSnapshotQuery.getProjectShellById(event.payload.projectId),
                  {
                    onNone: () => null,
                    onSome: (project) => project.workspaceRoot,
                  },
                ) ??
                null;
              if (workspaceRoot === null) {
                return event;
              }

              const repositoryIdentity = yield* repositoryIdentityResolver.resolve(workspaceRoot);
              return {
                ...event,
                payload: {
                  ...event.payload,
                  repositoryIdentity,
                },
              } satisfies OrchestrationEvent;
            }).pipe(Effect.catch(() => Effect.succeed(event)));
          default:
            return Effect.succeed(event);
        }
      };

      const enrichOrchestrationEvents = (events: ReadonlyArray<OrchestrationEvent>) =>
        Effect.forEach(events, enrichProjectEvent, { concurrency: 4 });

      const displayShell = <T extends { readonly id: ThreadId; readonly title: string }>(
        shell: T,
      ) =>
        shell.title === "AstreaAI" && Option.isSome(secretSql)
          ? resolveAstreaTitle(secretSql.value, shell).pipe(Effect.orElseSucceed(() => shell))
          : Effect.succeed(shell);
      const displaySnapshot = <
        T extends {
          readonly threads: readonly import("@cafecode/contracts").OrchestrationThreadShell[];
        },
      >(
        snapshot: T,
      ) =>
        Effect.forEach(snapshot.threads, (thread) => displayShell(thread), { concurrency: 4 }).pipe(
          Effect.map((threads) => ({ ...snapshot, threads })),
        );
      const toShellStreamEvent = (
        event: OrchestrationEvent,
      ): Effect.Effect<Option.Option<OrchestrationShellStreamEvent>, never, never> => {
        if (isStreamingAssistantMessageEvent(event)) {
          return Effect.succeed(Option.none());
        }
        if (!doesOrchestrationEventAffectShell(event)) {
          return Effect.succeed(Option.none());
        }

        switch (event.type) {
          case "project.created":
          case "project.meta-updated":
            return projectionSnapshotQuery.getProjectShellById(event.payload.projectId).pipe(
              Effect.map((project) =>
                Option.map(project, (nextProject) => ({
                  kind: "project-upserted" as const,
                  sequence: event.sequence,
                  project: nextProject,
                })),
              ),
              Effect.catch(() => Effect.succeed(Option.none())),
            );
          case "project.deleted":
            return Effect.succeed(
              Option.some({
                kind: "project-removed" as const,
                sequence: event.sequence,
                projectId: event.payload.projectId,
              }),
            );
          case "thread.deleted":
          case "thread.archived":
            return Effect.succeed(
              Option.some({
                kind: "thread-removed" as const,
                sequence: event.sequence,
                threadId: event.payload.threadId,
              }),
            );
          case "thread.unarchived":
            return projectionSnapshotQuery.getThreadShellById(event.payload.threadId).pipe(
              Effect.map((thread) =>
                Option.map(thread, (nextThread) => ({
                  kind: "thread-upserted" as const,
                  sequence: event.sequence,
                  thread: nextThread,
                })),
              ),
              Effect.catch(() => Effect.succeed(Option.none())),
            );
          default:
            if (event.aggregateKind !== "thread") {
              return Effect.succeed(Option.none());
            }
            return projectionSnapshotQuery
              .getThreadShellById(ThreadId.make(event.aggregateId))
              .pipe(
                Effect.map((thread) =>
                  Option.map(thread, (nextThread) => ({
                    kind: "thread-upserted" as const,
                    sequence: event.sequence,
                    thread: nextThread,
                  })),
                ),
                Effect.catch(() => Effect.succeed(Option.none())),
              );
        }
      };

      const dispatchBootstrapTurnStart = (
        command: Extract<ClientOrchestrationCommand, { type: "thread.turn.start" }>,
      ): Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError> =>
        Effect.gen(function* () {
          const bootstrap = command.bootstrap;
          const { bootstrap: _bootstrap, ...finalTurnStartCommand } = command;
          let createdThread = false;

          const cleanupCreatedThread = () =>
            createdThread
              ? orchestrationEngine
                  .dispatch({
                    type: "thread.delete",
                    commandId: serverCommandId("bootstrap-thread-delete"),
                    threadId: command.threadId,
                  })
                  .pipe(Effect.ignoreCause({ log: true }))
              : Effect.void;

          const bootstrapProgram = Effect.gen(function* () {
            const existingTarget = bootstrap?.createThread
              ? undefined
              : Option.getOrUndefined(
                  yield* projectionSnapshotQuery.getThreadShellById(command.threadId),
                );
            if (!bootstrap?.createThread && !existingTarget) {
              return yield* new OrchestrationDispatchCommandError({
                message: "The target chat does not exist.",
              });
            }
            if (bootstrap?.createThread) {
              yield* orchestrationEngine.dispatch({
                type: "thread.create",
                commandId: serverCommandId("bootstrap-thread-create"),
                threadId: command.threadId,
                projectId: bootstrap.createThread.projectId,
                title: bootstrap.createThread.title,
                modelSelection: bootstrap.createThread.modelSelection,
                ...(bootstrap.createThread.subagentLimits !== undefined
                  ? { subagentLimits: bootstrap.createThread.subagentLimits }
                  : {}),
                ...(bootstrap.createThread.codexContextWindowOverride !== undefined
                  ? {
                      codexContextWindowOverride: bootstrap.createThread.codexContextWindowOverride,
                    }
                  : {}),
                ...(bootstrap.createThread.codexPostTurnPercent !== undefined
                  ? {
                      codexPostTurnPercent: bootstrap.createThread.codexPostTurnPercent,
                    }
                  : {}),
                runtimeMode: bootstrap.createThread.runtimeMode,
                interactionMode: bootstrap.createThread.interactionMode,
                branch: bootstrap.createThread.branch,
                worktreePath: bootstrap.createThread.worktreePath,
                provenance: {
                  creationPath: "cafe-ui",
                  recordedAt: bootstrap.createThread.createdAt,
                },
                createdAt: bootstrap.createThread.createdAt,
              });
              createdThread = true;
            }

            // Attachment commitments are owned by the durable thread through
            // a foreign key. A renderer-local draft has no projection row yet:
            // normalizing it before thread.create rejects every first-send
            // attachment. Keep verification inside bootstrap cleanup before the
            // provider can see input.
            const normalizedCommand = yield* normalizeCommand(finalTurnStartCommand);

            return yield* orchestrationEngine.dispatch(normalizedCommand);
          });

          return yield* bootstrapProgram.pipe(
            Effect.catchCause((cause) => {
              const dispatchError = toBootstrapDispatchCommandCauseError(cause);
              if (Cause.hasInterruptsOnly(cause)) {
                return Effect.fail(dispatchError);
              }
              return cleanupCreatedThread().pipe(Effect.flatMap(() => Effect.fail(dispatchError)));
            }),
          );
        });

      const dispatchNormalizedCommand = (
        normalizedCommand: OrchestrationCommand,
      ): Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError> => {
        const dispatchEffect =
          normalizedCommand.type === "thread.fork"
            ? dispatchProviderNativeThreadFork({
                command: normalizedCommand,
                orchestrationEngine,
                projectionSnapshotQuery,
                providerService,
                standaloneWorkspaces,
              })
            : orchestrationEngine
                .dispatch(normalizedCommand)
                .pipe(
                  Effect.mapError((cause) =>
                    toDispatchCommandError(cause, "Failed to dispatch orchestration command"),
                  ),
                );

        return startup
          .enqueueCommand(dispatchEffect)
          .pipe(
            Effect.mapError((cause) =>
              toDispatchCommandError(cause, "Failed to dispatch orchestration command"),
            ),
          );
      };

      const loadServerConfig = Effect.gen(function* () {
        const keybindingsConfig = yield* keybindings.loadConfigState;
        const providers = yield* providerRegistry.getProviders;
        const privateSettings = yield* serverSettings.getSettings;
        const settings = redactServerSettingsForClient(privateSettings);
        const providerDataProfiles = describeProviderDataProfiles(
          config,
          deriveProviderInstanceConfigMap(privateSettings),
        );
        const syncedClientSettings = yield* clientSettings.getSettings;
        const workspaceStateSnapshot = Option.isSome(workspaceState)
          ? yield* workspaceState.value.getState.pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
        const environment = yield* serverEnvironment.getDescriptor;
        const auth = yield* serverAuth.getDescriptor();

        return {
          environment,
          auth,
          ...(config.dataProfile === undefined
            ? {}
            : { dataProfile: config.dataProfile, dataDirectoryPath: config.stateDir }),
          // Keep source metadata on the local Debug owner's authenticated
          // config stream. Public descriptors retain their release identity.
          ...(sameMachineTransport &&
          currentSession.role === "owner" &&
          config.mode === "desktop" &&
          config.dataProfile === "debug" &&
          SOURCE_REVISION
            ? { sourceRevision: SOURCE_REVISION }
            : {}),
          ...(providerDataProfiles ? { providerDataProfiles } : {}),
          cwd: config.cwd,
          keybindingsConfigPath: config.keybindingsConfigPath,
          systemPromptPath: config.systemPromptPath,
          keybindings: keybindingsConfig.keybindings,
          issues: keybindingsConfig.issues,
          providers,
          providerInstallCapabilities: resolveAllProviderInstallCapabilities(),
          // Host editor and terminal detection applies only to same-machine
          // connections; remote clients never need host-local launch metadata.
          availableEditors: sameMachineTransport ? ExternalLauncher.resolveAvailableEditors() : [],
          ...(sameMachineTransport
            ? { terminal: ExternalLauncher.resolveTerminalAvailability() }
            : {}),
          observability: {
            logsDirectoryPath: config.logsDir,
            localTracingEnabled: true,
            ...(config.otlpTracesUrl !== undefined ? { otlpTracesUrl: config.otlpTracesUrl } : {}),
            otlpTracesEnabled: config.otlpTracesUrl !== undefined,
            ...(config.otlpMetricsUrl !== undefined
              ? { otlpMetricsUrl: config.otlpMetricsUrl }
              : {}),
            otlpMetricsEnabled: config.otlpMetricsUrl !== undefined,
          },
          settings,
          clientSettings: syncedClientSettings,
          ...(workspaceStateSnapshot ? { workspaceState: workspaceStateSnapshot } : {}),
          visualizationsReadable:
            Option.isSome(visualizations) &&
            currentSession.role === "owner" &&
            secureSecretTransport,
          behaviorPlugins: 1 as const,
          behaviorRuntime: 1 as const,
        };
      });

      const resolveSecurityAuthority = (input: ProviderSecurityInput) =>
        Effect.gen(function* () {
          const found = yield* projectionSnapshotQuery.getThreadShellById(input.threadId);
          if (Option.isNone(found)) return undefined;
          const thread = found.value;
          const settings = yield* serverSettings.getSettings;
          const instance = settings.providerInstances[input.instanceId];
          if (
            !instance ||
            instance.driver !== "axiom" ||
            instance.enabled === false ||
            thread.archivedAt !== null ||
            thread.deletedAt !== null ||
            thread.modelSelection.instanceId !== input.instanceId ||
            thread.modelSelection.model !== input.modelId ||
            thread.session?.providerName !== "axiom" ||
            thread.session.providerInstanceId !== input.instanceId ||
            thread.session.subagentRuntimeId !== input.runtimeId ||
            thread.session.status === "stopped"
          )
            return undefined;
          // This comparison commitment remains private, including configured environment
          // values. It is never logged, serialized as report data or given to the UI.
          return {
            key: encodeJson([instance, thread.session.subagentRuntimeId, thread.modelSelection]),
            configuration: axiomConfigurationKey(instance.config ?? {}, instance.environment ?? []),
          };
        }).pipe(Effect.catchCause(() => Effect.succeed(undefined)));
      // Both wire versions must run exactly the same provider, ingestion and
      // local cleanup fences. Only the reviewed method requires a Trash ID.
      const hardDeleteThread = ({
        threadId,
        historyTicket,
        expectedDeletedAt,
        expectedDeletionId,
      }: ThreadHardDeleteInput) =>
        Effect.gen(function* () {
          yield* requireActiveSession(reviewUnavailable);
          const fence = { threadId, expectedDeletedAt, expectedDeletionId };
          // A guarded purge cannot safely skip either the preflight or
          // the reservation that excludes a concurrent restore.
          if (
            (expectedDeletedAt !== undefined || expectedDeletionId !== undefined) &&
            (Option.isNone(secretSql) || !orchestrationEngine.reserveThreadForHardDelete)
          ) {
            return yield* reviewUnavailable();
          }
          const matchesExpectedDeletion = () =>
            Option.isNone(secretSql)
              ? Effect.succeed(true)
              : matchesThreadDeletion(secretSql.value, fence);

          // Fast pre-check BEFORE claiming history tickets, stopping any
          // provider session, or fencing ingestion: if a Trash purge's
          // expected deletion no longer matches, refuse immediately.
          if (!(yield* matchesExpectedDeletion())) {
            return { deleted: false, skippedReason: "restored" as const };
          }

          // Never forward the owner's ticket through the retryable daemon
          // command ledger. Only this RPC may consume it and only once.
          const input = { threadId };
          const cleanup =
            historyTicket === undefined
              ? undefined
              : historyDeletion
                ? yield* historyDeletion.claim(threadId, historyTicket).pipe(
                    Effect.catch((error) =>
                      Effect.gen(function* () {
                        if (!(yield* matchesExpectedDeletion())) {
                          return yield* new OrchestrationThreadHardDeleteError({
                            operation: "retire",
                            detail: "hard-delete-expectation-mismatch",
                          });
                        }
                        return yield* Effect.fail(error);
                      }),
                    ),
                  )
                : yield* reviewUnavailable();
          // The provider and ingestion fences below are permanent for this
          // process and come before the tombstone. Commit to the deletion in
          // the engine first, so no restore can slip in behind them.
          yield* orchestrationEngine.reserveThreadForHardDelete?.(fence) ?? Effect.void;
          const result = yield* providerService.quiesceThreadForHardDelete(input).pipe(
            // ProviderService releases its per-thread lifecycle permit
            // before this resolves. Only then do we fence the independent
            // ingestion worker and drain items that raced with adapter
            // shutdown, avoiding a lock inversion between provider and
            // orchestration queues.
            Effect.andThen(providerRuntimeIngestion.retireThreadForHardDelete(input)),
            Effect.andThen(hardDeleteThreadLocalData(fence)),
            Effect.tap(() =>
              followUpQueueReactor
                ? followUpQueueReactor.clearThreadEditHolds(input.threadId)
                : Effect.void,
            ),
            Effect.tap(() => providerRuntimeIngestion.completeThreadHardDelete(input)),
            // The chat's saved videos lost their last owner in that purge.
            // The chat is already gone, so a file that cannot be removed
            // now waits for the regular sweep instead of failing this.
            Effect.tap(() =>
              chatImages
                ? chatImages.sweepVideos.pipe(
                    Effect.catch(() => Effect.logWarning("chat video cleanup remains pending")),
                  )
                : Effect.void,
            ),
          );
          if (!result.deleted || !cleanup) return result;
          return { ...result, history: yield* cleanup };
        }).pipe(
          Effect.catchIf(
            (cause): cause is OrchestrationThreadHardDeleteError =>
              cause instanceof OrchestrationThreadHardDeleteError &&
              cause.detail === "hard-delete-expectation-mismatch",
            () =>
              Effect.succeed({
                deleted: false,
                skippedReason: "restored" as const,
              }),
          ),
          Effect.tapError((cause) =>
            Effect.logWarning("thread hard delete failed", {
              threadId,
              failureTag:
                typeof cause === "object" && cause !== null && "_tag" in cause
                  ? String(cause._tag)
                  : "unknown",
            }),
          ),
          // Filesystem and SQL failures can carry local paths or raw
          // statement details. Keep those diagnostics server-side and
          // expose a fixed RPC error to every authenticated client.
          Effect.mapError(
            () =>
              new OrchestrationGetSnapshotError({
                message: "Failed to permanently delete thread",
              }),
          ),
        );

      return WsRpcGroup.of({
        [WS_METHODS.visualizationsList]: (input) =>
          privateVisualizationRead(withVisualizations((service) => service.list(input))),
        [WS_METHODS.visualizationsDetails]: (input) =>
          privateVisualizationRead(withVisualizations((service) => service.details(input))),
        [WS_METHODS.visualizationsInline]: (input) =>
          privateVisualizationRead(withVisualizations((service) => service.inline(input))),
        [WS_METHODS.visualizationsTouchInlineFrame]: (input) =>
          privateVisualizationRead(
            withVisualizations((service) => service.touchInlineFrame(input)),
          ),
        [WS_METHODS.visualizationsRetireInlineFrame]: (input) =>
          privateVisualizationRead(
            withVisualizations((service) => service.retireInlineFrame(input)),
          ),
        [WS_METHODS.visualizationsViewerTicket]: (input) =>
          privateVisualizationRead(
            withVisualizations((service) => service.viewerTicket(input)),
            true,
          ),
        [WS_METHODS.visualizationsDiscardViewerTicket]: (input) =>
          privateVisualizationRead(
            withVisualizations((service) => service.discardViewerTicket(input)),
            true,
          ),
        [WS_METHODS.visualizationsExportHtml]: (input) =>
          privateVisualizationRead(withVisualizations((service) => service.exportHtml(input))),
        [WS_METHODS.mcpAppsPrepare]: (input) =>
          privateVisualizationRead(withMcpApps((service) => service.prepare(input))),
        [WS_METHODS.mcpAppsResolve]: (input) =>
          privateVisualizationRead(withMcpApps((service) => service.resolve(input))),
        [WS_METHODS.mcpAppsDetails]: (input) =>
          privateVisualizationRead(withMcpApps((service) => service.details(input))),
        [WS_METHODS.threadSecretsCapabilities]: (input) =>
          Effect.gen(function* () {
            yield* secretOperation(() => Promise.resolve(undefined));
            return { supported: yield* secretProviderSupported(input.providerInstanceId) };
          }),
        [WS_METHODS.threadSecretsPrepare]: (input) =>
          Effect.gen(function* () {
            yield* secretOperation(() => Promise.resolve(undefined));
            if (!(yield* secretProviderSupported(input.providerInstanceId)))
              return yield* new ThreadSecretsError({
                message:
                  "Cafe Secrets are not supported by the current provider. Escape literal text with a backslash: \\[sec:VALUE].",
              });
            return yield* secretOperation(() => threadSecrets.prepare(input.threadId, input.text), {
              threadId: input.threadId,
              allowDraft: true,
            });
          }).pipe(Effect.withTracerEnabled(false)),
        [WS_METHODS.threadSecretsList]: (input) =>
          secretOperation(() => threadSecrets.list(input.threadId), input),
        [WS_METHODS.threadSecretsSet]: (input) =>
          secretOperation(() => threadSecrets.set(input), input),
        [WS_METHODS.threadSecretsReveal]: (input) =>
          secretOperation(() => threadSecrets.reveal(input.threadId, input.id), input),
        [WS_METHODS.threadSecretsRemove]: (input) =>
          secretOperation(() => threadSecrets.remove(input.threadId, input.id), input),
        [WS_METHODS.threadSecretsClear]: (input) =>
          secretOperation(() => threadSecrets.clear(input.threadId), input),
        [ORCHESTRATION_WS_METHODS.astreaMigration]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.astreaMigration,
            Effect.gen(function* () {
              const denied = () =>
                new OrchestrationDispatchCommandError({
                  message:
                    "AstreaAI could not verify this migration. Refresh the preview on the host.",
                });
              yield* requireSameMachineOwnerSession(denied);
              if (Option.isNone(secretSql) || Option.isNone(historyRegistry))
                return yield* denied();
              const instance = yield* historyRegistry.value.getInstance(input.instanceId);
              if (!instance?.enabled || instance.driverKind !== "axiom") return yield* denied();
              return yield* migrateAstrea(
                secretSql.value,
                input,
                config.attachmentsDir,
                instance.nativeHistory,
                requireSameMachineOwnerSession(() => new AstreaContentError()),
              ).pipe(Effect.mapError(denied));
            }),
          ),
        [ORCHESTRATION_WS_METHODS.astreaDraft]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.astreaDraft,
            Effect.gen(function* () {
              const denied = () =>
                new OrchestrationDispatchCommandError({
                  message:
                    "AstreaAI encrypted drafts are unavailable. Check the active account and CLI.",
                });
              yield* requireActiveSession(denied);
              if (Option.isNone(secretSql)) return yield* denied();
              return yield* astreaDraft(secretSql.value, input).pipe(
                Effect.mapError((error) =>
                  error.code === "conflict"
                    ? new OrchestrationDispatchCommandError({
                        message:
                          "The AstreaAI draft changed on another device. Reload the draft before saving.",
                      })
                    : denied(),
                ),
              );
            }),
          ),
        [ORCHESTRATION_WS_METHODS.dispatchReviewedThreadGroupCommand]: (command) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.dispatchReviewedThreadGroupCommand,
            Effect.gen(function* () {
              // This wire schema admits only reviewed group Trash and Undo.
              // Keep the ordinary session, normalization and startup gates.
              yield* requireActiveSession(
                () =>
                  new OrchestrationDispatchCommandError({
                    message: "The authenticated session is no longer active.",
                  }),
              );
              return yield* dispatchNormalizedCommand(yield* normalizeCommand(command));
            }).pipe(
              Effect.mapError((cause) =>
                toDispatchCommandError(cause, "Failed to dispatch reviewed group command"),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.dispatchCommand]: (receivedCommand) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.dispatchCommand,
            Effect.gen(function* () {
              yield* requireActiveSession(
                () =>
                  new OrchestrationDispatchCommandError({
                    message: "The authenticated session is no longer active.",
                  }),
              );
              let command = receivedCommand;
              if (
                Option.isSome(secretSql) &&
                (command.type === "thread.create" ||
                  command.type === "thread.turn.start" ||
                  command.type === "thread.turn.steer" ||
                  command.type === "thread.follow-up.enqueue" ||
                  command.type === "thread.follow-up.update")
              ) {
                const sql = secretSql.value;
                const deny = () =>
                  new OrchestrationDispatchCommandError({
                    message:
                      "AstreaAI could not verify this chat's account. Refresh the provider and try again.",
                  });
                const owner = yield* readAstreaOwner(sql, command.threadId).pipe(
                  Effect.mapError(deny),
                );
                const selected =
                  command.type === "thread.turn.steer"
                    ? undefined
                    : (command.modelSelection?.instanceId ??
                      (command.type === "thread.turn.start"
                        ? command.bootstrap?.createThread?.modelSelection.instanceId
                        : undefined));
                const instanceId = selected ?? owner?.instanceId;
                if (owner || command.astreaContentScope || isAstreaSelection(sql, instanceId)) {
                  if (!instanceId || !command.astreaContentScope) return yield* deny();
                  yield* ownAstreaThread(
                    sql,
                    command.threadId,
                    instanceId,
                    command.astreaContentScope,
                  ).pipe(Effect.mapError(deny));
                }
              }
              if (
                (receivedCommand.type === "thread.follow-up.update" ||
                  receivedCommand.type === "thread.follow-up.remove") &&
                followUpQueueReactor?.hasForeignEditHold
              ) {
                const foreignHeld = yield* followUpQueueReactor.hasForeignEditHold(
                  connectionId,
                  receivedCommand.threadId,
                  receivedCommand.itemId,
                );
                if (foreignHeld) {
                  return yield* new OrchestrationDispatchCommandError({
                    message: "Another device is currently editing this queued follow-up.",
                  });
                }
              }
              const touchesSecrets = isSecretBearingClientCommand(receivedCommand);
              if (touchesSecrets) {
                const allowDraft =
                  (receivedCommand.type === "thread.turn.start" &&
                    Boolean(receivedCommand.bootstrap?.createThread)) ||
                  receivedCommand.type === "thread.create";
                yield* secretOperation(() => Promise.resolve(undefined), {
                  threadId: receivedCommand.threadId,
                  allowDraft,
                }).pipe(
                  Effect.mapError(
                    (error) => new OrchestrationDispatchCommandError({ message: error.message }),
                  ),
                );
              }
              if (
                receivedCommand.type === "thread.turn.start" &&
                receivedCommand.bootstrap &&
                touchesSecrets
              ) {
                const allowDraft = Boolean(receivedCommand.bootstrap.createThread);
                const existing = yield* projectionSnapshotQuery.getThreadShellById(
                  receivedCommand.threadId,
                );
                const instanceId =
                  receivedCommand.modelSelection?.instanceId ??
                  receivedCommand.bootstrap.createThread?.modelSelection.instanceId ??
                  (Option.isSome(existing) ? existing.value.modelSelection.instanceId : undefined);
                if (!instanceId || !(yield* secretProviderSupported(instanceId)))
                  return yield* new OrchestrationDispatchCommandError({
                    message:
                      "Cafe Secrets are not supported by the current provider. Escape literal text with a backslash: \\[sec:VALUE].",
                  });
                const secretThreadId = receivedCommand.threadId;
                const messageHasSecrets =
                  containsCafeSecrets(receivedCommand.message.text) ||
                  hasCafeSecretReference(receivedCommand.message.text);
                const preparedText = messageHasSecrets
                  ? (yield* secretOperation(
                      () => threadSecrets.prepare(secretThreadId, receivedCommand.message.text),
                      { threadId: secretThreadId, allowDraft },
                    ).pipe(
                      Effect.mapError(
                        (error) =>
                          new OrchestrationDispatchCommandError({ message: error.message }),
                      ),
                    )).text
                  : receivedCommand.message.text;
                const values = yield* secretOperation(
                  () => threadSecrets.snapshot(secretThreadId),
                  { threadId: secretThreadId, allowDraft },
                ).pipe(
                  Effect.mapError(
                    (error) => new OrchestrationDispatchCommandError({ message: error.message }),
                  ),
                );
                command = {
                  ...receivedCommand,
                  message: { ...receivedCommand.message, text: preparedText },
                  ...(receivedCommand.titleSeed === undefined
                    ? {}
                    : { titleSeed: scrubCafeSecretTitle(receivedCommand.titleSeed, values) }),
                  bootstrap: {
                    ...receivedCommand.bootstrap,
                    ...(receivedCommand.bootstrap.createThread
                      ? {
                          createThread: {
                            ...receivedCommand.bootstrap.createThread,
                            title: scrubCafeSecretTitle(
                              receivedCommand.bootstrap.createThread.title,
                              values,
                            ),
                          },
                        }
                      : {}),
                  },
                };
              }
              if (command.type === "thread.turn.start" && command.bootstrap) {
                return yield* startup.enqueueCommand(dispatchBootstrapTurnStart(command));
              }
              const normalizedCommand = yield* normalizeCommand(command);
              let shouldStopSessionAfterArchive = false;
              if (normalizedCommand.type === "thread.archive") {
                const shell = yield* projectionSnapshotQuery
                  .getThreadShellById(normalizedCommand.threadId)
                  .pipe(
                    Effect.map(Option.getOrNull),
                    Effect.catch(() => Effect.succeed(null)),
                  );
                // Live work and pending interactions are shell projections.
                // Fail closed on an inconclusive batch read; the command decider
                // also checks the selected turn and group in serialized order.
                if (
                  normalizedCommand.cleanup &&
                  (!shell ||
                    shell.hasPendingApprovals ||
                    shell.hasPendingUserInput ||
                    shell.hasActionableProposedPlan ||
                    (shell.liveWork &&
                      (shell.liveWork.agentCount > 0 ||
                        shell.liveWork.taskCount > 0 ||
                        shell.liveWork.unconfirmedAgentIds?.length ||
                        shell.liveWork.unconfirmedAgentIdsTruncated)))
                ) {
                  return yield* new OrchestrationDispatchCommandError({
                    message: "Chat is unavailable for cleanup.",
                  });
                }
                if (normalizedCommand.cleanup) {
                  // The sidebar schedule summary is cached and capped. A new
                  // schedule or an inconclusive read must veto this archive.
                  const scheduled = yield* scheduledFollowups
                    .hasActiveForThread(normalizedCommand.threadId)
                    .pipe(Effect.catch(() => Effect.succeed(true)));
                  if (scheduled)
                    return yield* new OrchestrationDispatchCommandError({
                      message: "Chat is unavailable for cleanup.",
                    });
                }
                shouldStopSessionAfterArchive =
                  !!shell?.session && shell.session.status !== "stopped";
              }
              const result = yield* dispatchNormalizedCommand(normalizedCommand);
              if (normalizedCommand.type === "thread.archive") {
                if (shouldStopSessionAfterArchive) {
                  yield* Effect.gen(function* () {
                    const stopCommand = yield* normalizeDispatchCommand({
                      type: "thread.session.stop",
                      commandId: CommandId.make(
                        `session-stop-for-archive:${normalizedCommand.commandId}`,
                      ),
                      threadId: normalizedCommand.threadId,
                      createdAt: yield* nowIso,
                    });

                    yield* dispatchNormalizedCommand(stopCommand);
                  }).pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("failed to stop provider session during archive", {
                        threadId: normalizedCommand.threadId,
                        cause,
                      }),
                    ),
                  );
                }
              }
              return result;
            }).pipe(
              Effect.mapError((cause) =>
                isOrchestrationDispatchCommandError(cause)
                  ? cause
                  : new OrchestrationDispatchCommandError({
                      message: "Failed to dispatch orchestration command",
                      cause,
                    }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.replayEvents]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.replayEvents,
            Stream.runCollect(
              orchestrationEngine.readEvents(
                clamp(input.fromSequenceExclusive, {
                  maximum: Number.MAX_SAFE_INTEGER,
                  minimum: 0,
                }),
              ),
            ).pipe(
              Effect.map((events) => Array.from(events)),
              Effect.flatMap(enrichOrchestrationEvents),
              Effect.flatMap((events) =>
                input.includeStandaloneChats === true
                  ? Effect.succeed(events)
                  : projectionSnapshotQuery
                      .getShellSnapshot()
                      .pipe(
                        Effect.map((snapshot) =>
                          compatibleStandaloneReplayEvents(events, false, snapshot.threads),
                        ),
                      ),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationReplayEventsError({
                    message: "Failed to replay orchestration events",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.subscribeShell]: (input) =>
          observeRpcStreamEffect(
            ORCHESTRATION_WS_METHODS.subscribeShell,
            Effect.gen(function* () {
              const snapshot = yield* projectionSnapshotQuery.getShellSnapshot().pipe(
                Effect.flatMap(displaySnapshot),
                Effect.tapError((cause) =>
                  Effect.logError("orchestration shell snapshot load failed", { cause }),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationGetSnapshotError({
                      message: "Failed to load orchestration shell snapshot",
                      cause,
                    }),
                ),
              );

              const liveStream = orchestrationSubscriptionHub
                .eventsFrom({
                  fromSequenceExclusive: snapshot.snapshotSequence,
                  route: { kind: "shell" },
                })
                .pipe(
                  Stream.mapEffect(toShellStreamEvent),
                  Stream.mapEffect((item) =>
                    Option.isSome(item) && item.value.kind === "thread-upserted"
                      ? Effect.gen(function* () {
                          const event = item.value;
                          if (event.kind !== "thread-upserted") return item;
                          return Option.some({
                            ...event,
                            thread: yield* displayShell(event.thread),
                          });
                        })
                      : Effect.succeed(item),
                  ),
                  Stream.map((event) =>
                    Option.map(event, (value) =>
                      compatibleStandaloneShellEvent(value, input.includeStandaloneChats),
                    ),
                  ),
                  Stream.flatMap((event) =>
                    Option.isSome(event) ? Stream.succeed(event.value) : Stream.empty,
                  ),
                );

              const readStream: Stream.Stream<OrchestrationShellStreamEvent> =
                notificationServices?.threadReadState
                  ? notificationServices.threadReadState.streamChanges.pipe(
                      Stream.map((change) => ({
                        kind: "thread-read-updated" as const,
                        threadId: change.threadId,
                        lastReadAt: change.lastReadAt,
                      })),
                    )
                  : Stream.empty;

              const mergedLiveStream = Stream.merge(liveStream, readStream);

              return connectionFlowControl.wrapBulkStream(
                Stream.concat(
                  Stream.make({
                    kind: "snapshot" as const,
                    snapshot: compatibleStandaloneShellSnapshot(
                      snapshot,
                      input.includeStandaloneChats,
                    ),
                  }),
                  mergedLiveStream,
                ),
              );
            }),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot,
            projectionSnapshotQuery.getArchivedShellSnapshot().pipe(
              Effect.flatMap(displaySnapshot),
              Effect.map((snapshot) =>
                compatibleStandaloneShellSnapshot(snapshot, input.includeStandaloneChats),
              ),
              Effect.tapError((cause) =>
                Effect.logError("orchestration archived shell snapshot load failed", { cause }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: "Failed to load archived orchestration shell snapshot",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.getDeletedShellSnapshot]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getDeletedShellSnapshot,
            projectionSnapshotQuery.getDeletedShellSnapshot().pipe(
              Effect.flatMap(displaySnapshot),
              Effect.map((snapshot) =>
                compatibleStandaloneShellSnapshot(snapshot, input.includeStandaloneChats),
              ),
              Effect.tapError((cause) =>
                Effect.logError("orchestration deleted shell snapshot load failed", { cause }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: "Failed to load deleted orchestration shell snapshot",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.previewThreadGroupDeletion]: ({ groupId }) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.previewThreadGroupDeletion,
            Effect.gen(function* () {
              yield* requireActiveSession(groupReviewUnavailable);
              const preview = yield* (
                orchestrationEngine.previewThreadGroupDeletion?.(groupId) ?? Effect.succeed(null)
              );
              if (!preview) return yield* groupReviewUnavailable();
              return preview;
            }),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.previewThreadDeletion]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.previewThreadDeletion,
            historyDeletion
              ? historyDeletion.preview(input).pipe(Effect.mapError(reviewUnavailable))
              : Effect.fail(reviewUnavailable()),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.hardDeleteThread]: (input) =>
          observeRpcEffect(ORCHESTRATION_WS_METHODS.hardDeleteThread, hardDeleteThread(input), {
            "rpc.aggregate": "orchestration",
          }),
        [ORCHESTRATION_WS_METHODS.hardDeleteReviewedThread]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.hardDeleteReviewedThread,
            hardDeleteThread(input),
            {
              "rpc.aggregate": "orchestration",
            },
          ),
        [ORCHESTRATION_WS_METHODS.hardDeleteThreadKeepingWorkspace]: ({
          expectedDeletionId,
          ...input
        }) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.hardDeleteThreadKeepingWorkspace,
            hardDeleteThread(
              expectedDeletionId === null ? input : { ...input, expectedDeletionId },
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.repairAssistantMessageFromProviderJournal]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.repairAssistantMessageFromProviderJournal,
            providerJournalMessageRepair.repairAssistantMessage(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: "Failed to repair assistant message from provider journal",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.repairThreadAssistantMessages]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.repairThreadAssistantMessages,
            providerJournalMessageRepair.repairThreadAssistantMessages(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: "Failed to repair thread assistant messages",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.getThreadTurnActivityPage]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getThreadTurnActivityPage,
            projectionSnapshotQuery.getThreadTurnActivityPage(input).pipe(
              Effect.tapError((cause) =>
                Effect.logError("orchestration turn activity page load failed", {
                  threadId: input.threadId,
                  turnId: input.turnId,
                  offset: input.offset,
                  limit: input.limit,
                  cause,
                }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: `Failed to load work log activity for turn ${input.turnId}`,
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getThreadActivityDiagnostic,
            Effect.gen(function* () {
              // Authentication alone admits ordinary collaboration views, not
              // private received JSON. No diagnostic identifiers grant access.
              if (!canReadProviderActivityDiagnostic(currentSession.role, secureSecretTransport)) {
                return yield* new OrchestrationGetSnapshotError({
                  message:
                    "Diagnostic details require an owner connection over HTTPS or the same machine.",
                });
              }
              const validateCurrentOwner = sessions.validateActiveSession(currentSession).pipe(
                Effect.mapError(
                  () =>
                    new OrchestrationGetSnapshotError({
                      message: "Diagnostic details require a current authenticated owner session.",
                    }),
                ),
              );
              // A revoked/expired owner can retain the upgraded socket. Recheck
              // exact parent-session authority before touching private storage
              // and again before releasing bytes after an asynchronous lookup.
              // This narrow read fence does not replay credentials, alter other
              // RPCs, or grant provider/control authority to diagnostic IDs.
              yield* validateCurrentOwner;
              const result = yield* projectionSnapshotQuery.getThreadActivityDiagnostic(input).pipe(
                Effect.mapError(
                  () =>
                    new OrchestrationGetSnapshotError({
                      message: "Diagnostic details are unavailable for this activity.",
                    }),
                ),
              );
              yield* validateCurrentOwner;
              return result;
            }),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.getThreadTurnSubagentDetail]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getThreadTurnSubagentDetail,
            Effect.gen(function* () {
              // This durable projection lookup is the authorization boundary
              // for the opaque provider id. Never forward an arbitrary id
              // supplied by a renderer to Codex, even on an authenticated
              // connection.
              const authorized = yield* projectionSnapshotQuery
                .hasThreadTurnSubagentActivity(input)
                .pipe(
                  Effect.mapError(
                    () =>
                      new OrchestrationGetSnapshotError({
                        message: "Failed to validate subagent detail access",
                      }),
                  ),
                );
              if (!authorized) {
                return yield* new OrchestrationGetSnapshotError({
                  message: "Subagent details are unavailable for this thread and turn",
                });
              }

              const detail = yield* providerService
                .readSubagentDetail({
                  threadId: input.threadId,
                  turnId: input.turnId,
                  subagentId: input.subagentId,
                  ...(input.historyId ? { historyId: input.historyId } : {}),
                })
                .pipe(
                  // Provider exceptions can contain rollout data. Collapse
                  // every failure to a stable public message and deliberately
                  // omit the original cause from the RPC error and logs.
                  Effect.mapError(
                    () =>
                      new OrchestrationGetSnapshotError({
                        message: "Failed to load verified subagent details",
                      }),
                  ),
                );
              return {
                provider: detail.provider,
                messages: detail.messages,
                gaps: detail.gaps,
                truncated: detail.truncated,
                ...(detail.activities !== undefined ? { activities: detail.activities } : {}),
                ...(detail.activityHistoryIncomplete !== undefined
                  ? { activityHistoryIncomplete: detail.activityHistoryIncomplete }
                  : {}),
                ...(detail.historyIncomplete !== undefined
                  ? { historyIncomplete: detail.historyIncomplete }
                  : {}),
              };
            }),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.setFollowUpEditHold]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.setFollowUpEditHold,
            Effect.gen(function* () {
              yield* requireActiveSession(
                () =>
                  new OrchestrationDispatchCommandError({
                    message: "The authenticated session is no longer active.",
                  }),
              );
              if (followUpQueueReactor) {
                yield* followUpQueueReactor.setEditHold(connectionId, input.threadId, input.itemId);
              }
            }),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.markThreadRead]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.markThreadRead,
            Effect.gen(function* () {
              yield* requireActiveSession(
                () =>
                  new NotificationError({
                    message: "The authenticated session is no longer active.",
                  }),
              );
              if (!notificationServices?.threadReadState) {
                return yield* new NotificationError({
                  message: "Thread read state service is unavailable.",
                });
              }
              return yield* notificationServices.threadReadState.markThreadRead(input);
            }),
            { "rpc.aggregate": "orchestration" },
          ),
        [WS_METHODS.clientReportPresence]: (input) =>
          observeRpcEffect(
            WS_METHODS.clientReportPresence,
            Effect.gen(function* () {
              yield* requireActiveSession(
                () =>
                  new NotificationError({
                    message: "The authenticated session is no longer active.",
                  }),
              );
              if (notificationServices?.presenceRegistry) {
                yield* notificationServices.presenceRegistry.reportPresence({
                  connectionId,
                  sessionId: currentSessionId,
                  presence: input,
                });
              }
            }),
            { "rpc.aggregate": "notifications" },
          ),
        [WS_METHODS.subscribeNotifications]: () =>
          observeRpcStreamEffect(
            WS_METHODS.subscribeNotifications,
            Effect.gen(function* () {
              yield* requireActiveSession(
                () =>
                  new NotificationError({
                    message: "The authenticated session is no longer active.",
                  }),
              );
              if (!notificationServices?.notificationCoordinator) {
                return Stream.empty;
              }
              return notificationServices.notificationCoordinator.subscribeClient({
                connectionId,
              });
            }),
            { "rpc.aggregate": "notifications" },
          ),
        [ORCHESTRATION_WS_METHODS.controlTask]: (input) =>
          Effect.gen(function* () {
            if (
              currentSession.role !== "owner" ||
              !secureSecretTransport ||
              !providerService.controlTask
            ) {
              return yield* new OrchestrationGetSnapshotError({
                message:
                  "Task controls require an owner connection over HTTPS or the same machine.",
              });
            }
            yield* requireActiveSession(
              () =>
                new OrchestrationGetSnapshotError({
                  message: "Task controls require a current authenticated owner session.",
                }),
            );
            // Native dispatch independently binds this exact chat, owning turn,
            // account, runtime generation and server-minted task incarnation.
            // Never materialize or recover a provider as a side effect of control.
            return yield* providerService.controlTask(input).pipe(
              Effect.mapError(
                () =>
                  new OrchestrationGetSnapshotError({
                    message: "This task is no longer controllable. Refresh its status.",
                  }),
              ),
            );
          }),
        [ORCHESTRATION_WS_METHODS.getThreadTurnWorkLogPresence]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getThreadTurnWorkLogPresence,
            projectionSnapshotQuery.getThreadTurnWorkLogPresence(input).pipe(
              Effect.tapError((cause) =>
                Effect.logError("orchestration turn work-log presence load failed", {
                  threadId: input.threadId,
                  turnCount: input.turnIds.length,
                  cause,
                }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: `Failed to discover historical work logs for thread ${input.threadId}`,
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.subscribeThread]: (input) =>
          observeRpcStreamEffect(
            ORCHESTRATION_WS_METHODS.subscribeThread,
            Effect.gen(function* () {
              const threadDetailSnapshot = yield* projectionSnapshotQuery
                .getThreadDetailSnapshotById(input.threadId)
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new OrchestrationGetSnapshotError({
                        message: `Failed to load thread ${input.threadId}`,
                        cause,
                      }),
                  ),
                );

              if (Option.isNone(threadDetailSnapshot)) {
                return yield* new OrchestrationGetSnapshotError({
                  message: `Thread ${input.threadId} was not found`,
                  cause: input.threadId,
                });
              }
              if (
                !input.includeStandaloneChats &&
                threadDetailSnapshot.value.thread.projectId === null
              ) {
                return yield* new OrchestrationGetSnapshotError({
                  message: "Update Cafe Code to open standalone chats.",
                });
              }

              yield* threadDetailSubscriptionRegistry.retain(input.threadId);
              yield* Effect.addFinalizer(() =>
                threadDetailSubscriptionRegistry.release(input.threadId),
              );

              const snapshotItems = yield* Effect.try({
                try: () => encodeThreadDetailSnapshotStreamItems(threadDetailSnapshot.value),
                catch: (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: `Failed to encode thread ${input.threadId} snapshot`,
                    cause,
                  }),
              });

              const liveStream = orchestrationSubscriptionHub
                .eventsFrom({
                  fromSequenceExclusive: threadDetailSnapshot.value.snapshotSequence,
                  route: { kind: "thread", threadId: input.threadId },
                })
                .pipe(
                  Stream.mapEffect((event) => {
                    if (
                      !input.includeStandaloneChats &&
                      event.type === "thread.meta-updated" &&
                      event.payload.projectId === null
                    ) {
                      return Effect.fail(
                        new OrchestrationGetSnapshotError({
                          message: "Update Cafe Code to open standalone chats.",
                        }),
                      );
                    }
                    return Effect.succeed({ kind: "event" as const, event });
                  }),
                );

              return connectionFlowControl.wrapBulkStream(
                Stream.concat(Stream.fromIterable(snapshotItems), liveStream),
              );
            }),
            { "rpc.aggregate": "orchestration" },
          ),
        [WS_METHODS.serverOpenBehaviorTerminal]: (input) =>
          behaviorTerminals
            .open(input)
            .pipe(Stream.provideService(References.TracerEnabled, false)),
        [WS_METHODS.serverControlBehaviorTerminal]: (input) =>
          behaviorTerminals.control(input).pipe(Effect.withTracerEnabled(false)),
        [WS_METHODS.serverManageBehaviorPlugins]: (input) =>
          behaviorPlugins.manage(input, checkPluginOwner).pipe(Effect.withTracerEnabled(false)),
        [WS_METHODS.serverSubscribeBehaviorPlugins]: ({ runtime }) =>
          behaviorPlugins.stream.pipe(
            Stream.mapEffect((catalog) =>
              Effect.gen(function* () {
                if (!(yield* Effect.isSuccess(sessions.validateActiveSession(currentSession)))) {
                  return {
                    canManage: false,
                    catalog: { generation: catalog.generation, entries: [] },
                  };
                }
                const canManage = localPluginOwner && !catalog.recovery;
                return {
                  canManage,
                  ...(runtime ? { runtime } : {}),
                  catalog: behaviorCatalogFor(catalog, canManage, runtime),
                };
              }),
            ),
          ),
        [WS_METHODS.serverReadBehaviorView]: (input) =>
          behaviorPlugins.read(input, checkPluginSession).pipe(Effect.withTracerEnabled(false)),
        [WS_METHODS.serverSubscribeBehaviorView]: (input) =>
          behaviorPlugins
            .watch(input, checkPluginSession)
            .pipe(Stream.provideService(References.TracerEnabled, false)),
        [WS_METHODS.serverInvokeBehavior]: (input) =>
          behaviorPlugins
            .invoke(input, input.kind === "retry" ? checkPluginOwner : checkPluginSession)
            .pipe(Effect.withTracerEnabled(false)),
        [WS_METHODS.serverGetConfig]: (_input) =>
          observeRpcEffect(WS_METHODS.serverGetConfig, loadServerConfig, {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverRefreshProviders]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverRefreshProviders,
            (input.scope === "models"
              ? input.instanceId !== undefined
                ? (providerRegistry.refreshInstanceModels?.(input.instanceId) ??
                  providerRegistry.getProviders)
                : providerRegistry.getProviders
              : input.instanceId !== undefined
                ? providerRegistry.refreshInstance(input.instanceId)
                : providerRegistry.refresh()
            ).pipe(Effect.map((providers) => ({ providers }))),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverSubscribeProviderCommands]: (input) => {
          if (currentSession.role !== "owner") return Stream.make(UNAVAILABLE_COMMAND_CATALOG);
          const resolveAuthority = Effect.gen(function* () {
            const found = yield* projectionSnapshotQuery.getThreadShellById(input.threadId);
            if (Option.isNone(found)) return undefined;
            const thread = found.value;
            if (thread.session?.providerName === "axiom") {
              const settings = yield* serverSettings.getSettings;
              const instance = settings.providerInstances[input.instanceId];
              if (
                !instance ||
                instance.driver !== "axiom" ||
                instance.enabled === false ||
                thread.archivedAt !== null ||
                thread.deletedAt !== null ||
                thread.modelSelection.instanceId !== input.instanceId ||
                thread.session.providerInstanceId !== input.instanceId ||
                thread.session.subagentRuntimeId !== input.runtimeId ||
                thread.session.status === "stopped" ||
                thread.session.status === "error"
              )
                return undefined;
              const project =
                thread.projectId === null
                  ? undefined
                  : Option.getOrUndefined(
                      yield* projectionSnapshotQuery.getProjectShellById(thread.projectId),
                    );
              const cwd =
                thread.projectId === null
                  ? yield* standaloneWorkspaces.readExisting(thread.id)
                  : project
                    ? (thread.worktreePath ?? project.workspaceRoot)
                    : undefined;
              return cwd
                ? {
                    cwd,
                    driver: "axiom" as const,
                    configuration: axiomConfigurationKey(
                      instance.config ?? {},
                      instance.environment ?? [],
                    ),
                  }
                : undefined;
            }
            if (
              thread.archivedAt !== null ||
              thread.deletedAt !== null ||
              thread.modelSelection.instanceId !== input.instanceId ||
              thread.session?.providerName !== "claudeAgent" ||
              thread.session.providerInstanceId !== input.instanceId ||
              thread.session.subagentRuntimeId !== input.runtimeId
            )
              return undefined;
            const settings = yield* serverSettings.getSettings;
            const configuration = resolveEnabledClaudeCommandsConfigurationKey(
              deriveProviderInstanceConfigMap(settings)[input.instanceId],
            );
            if (!configuration) return undefined;
            const project =
              thread.projectId === null
                ? undefined
                : Option.getOrUndefined(
                    yield* projectionSnapshotQuery.getProjectShellById(thread.projectId),
                  );
            const cwd =
              thread.projectId === null
                ? yield* standaloneWorkspaces.readExisting(thread.id)
                : project
                  ? (thread.worktreePath ?? project.workspaceRoot)
                  : undefined;
            return cwd ? ({ cwd, configuration } satisfies ProviderCommandsAuthority) : undefined;
          }).pipe(Effect.catchCause(() => Effect.succeed(undefined)));
          return observeRpcStream(
            WS_METHODS.serverSubscribeProviderCommands,
            subscribeProviderCommands(
              readBoundProviderCommands(input, resolveAuthority, providerService.listSessions()),
              [
                providerService.streamEvents.pipe(
                  Stream.filter(
                    (event) =>
                      event.threadId === input.threadId &&
                      (event.type === "session.configured" ||
                        event.type === "session.started" ||
                        event.type === "session.exited"),
                  ),
                ),
                serverSettings.streamChanges,
                orchestrationEngine.streamDomainEvents.pipe(
                  Stream.filter(
                    (event) =>
                      event.aggregateKind === "project" ||
                      (event.aggregateId === input.threadId &&
                        (event.type === "thread.session-set" ||
                          event.type === "thread.meta-updated" ||
                          event.type === "thread.deleted" ||
                          event.type === "thread.archived")),
                  ),
                ),
              ],
            ),
            { "rpc.aggregate": "server" },
          );
        },
        [WS_METHODS.serverSubscribeProviderSecurity]: (input) => {
          if (currentSession.role !== "owner" || !secureSecretTransport)
            return Stream.concat(Stream.make({ report: null }), Stream.never);
          const authority = resolveSecurityAuthority(input);
          return subscribeProviderReport(
            readOwnedProviderSecurity(input, authority, (configurationKey) =>
              providerService.readSecurity
                ? providerService
                    .readSecurity({ ...input, configurationKey })
                    .pipe(Effect.catchCause(() => Effect.succeed({ report: null })))
                : Effect.succeed({ report: null }),
            ),
            [
              providerService.streamEvents.pipe(
                Stream.filter(
                  (event) =>
                    event.threadId === input.threadId &&
                    ((event.type === "session.configured" &&
                      event.payload.securityReportChanged === true) ||
                      [
                        "session.started",
                        "session.exited",
                        "turn.started",
                        "turn.completed",
                      ].includes(event.type)),
                ),
              ),
              serverSettings.streamChanges,
              orchestrationEngine.streamDomainEvents.pipe(
                Stream.filter(
                  (event) =>
                    event.aggregateId === input.threadId &&
                    [
                      "thread.archived",
                      "thread.deleted",
                      "thread.session-set",
                      "thread.meta-updated",
                    ].includes(event.type),
                ),
              ),
            ],
          );
        },
        [WS_METHODS.serverManageProviderMcp]: (input) =>
          Effect.gen(function* () {
            if (
              currentSession.role !== "owner" ||
              !secureSecretTransport ||
              !providerService.manageMcp
            )
              return yield* new OrchestrationGetSnapshotError({
                message: "MCP requires an owner connection over HTTPS or the same machine.",
              });
            const authority = resolveSecurityAuthority(input);
            const before = yield* authority;
            if (!before)
              return yield* new OrchestrationGetSnapshotError({
                message: "The selected AstreaAI session changed.",
              });
            const result = yield* providerService
              .manageMcp({ ...input, configurationKey: before.configuration })
              .pipe(
                Effect.mapError(
                  () =>
                    new OrchestrationGetSnapshotError({
                      message:
                        "AstreaAI could not apply this MCP action. Refresh the settings and wait for active work to finish.",
                    }),
                ),
              );
            const after = yield* authority;
            return after && after.key === before.key && after.configuration === before.configuration
              ? result
              : { state: null };
          }),
        [WS_METHODS.serverRefreshProviderSecurity]: (input) =>
          Effect.gen(function* () {
            if (
              currentSession.role !== "owner" ||
              !secureSecretTransport ||
              !providerService.refreshSecurity
            )
              return yield* new OrchestrationGetSnapshotError({
                message:
                  "Verification requires an owner connection over HTTPS or the same machine.",
              });
            const authority = resolveSecurityAuthority(input);
            const before = yield* authority;
            if (!before)
              return yield* new OrchestrationGetSnapshotError({
                message: "The selected AstreaAI session changed.",
              });
            const result = yield* providerService
              .refreshSecurity({ ...input, configurationKey: before.configuration })
              .pipe(
                Effect.mapError(
                  () =>
                    new OrchestrationGetSnapshotError({
                      message: "AstreaAI could not refresh verification for this session.",
                    }),
                ),
              );
            const after = yield* authority;
            if (!after || after.key !== before.key || after.configuration !== before.configuration)
              return { report: null };
            return result;
          }),
        [WS_METHODS.serverSubscribeGeminiQuotaRefresh]: ({ instanceId }) =>
          currentSession.role === "owner"
            ? subscribeGeminiQuotaRefresh(
                sessions.validateActiveSession(currentSession).pipe(
                  Effect.andThen(
                    providerRegistry.refreshInstanceAccountUsage(
                      instanceId,
                      ProviderDriverKind.make("gemini"),
                    ),
                  ),
                  Effect.as(true),
                  Effect.catch(() => Effect.succeed(false)),
                ),
              )
            : Stream.concat(Stream.make(false), Stream.never),
        [WS_METHODS.serverSubscribeProviderQuota]: (input) => {
          if (currentSession.role !== "owner") return unavailableProviderQuotaStream();
          const observeConfiguration = Effect.gen(function* () {
            yield* sessions.validateActiveSession(currentSession);
            const settings = yield* serverSettings.getSettings;
            return resolveEnabledClaudeCommandsConfigurationKey(
              deriveProviderInstanceConfigMap(settings)[input.instanceId],
            );
          });
          // Settings and queryless chats may read a native plan without any
          // session. Recheck the exact owner and selected configuration twice
          // on each side of the read, independently of workspace inventory.
          const accountConfiguration = Effect.gen(function* () {
            const first = yield* observeConfiguration;
            return first && first === (yield* observeConfiguration) ? first : undefined;
          }).pipe(Effect.catchCause(() => Effect.succeed(undefined)));
          const resolveAuthority = Effect.gen(function* () {
            let previous: ProviderQuotaAuthority | undefined;
            // Observe the selected authority twice, including qualified standalone
            // cwd resolution. An unrelated chat need not stop streaming for these
            // exact configuration/runtime/workspace witnesses to agree.
            for (let observation = 0; observation < 2; observation++) {
              const configuration = yield* observeConfiguration;
              if (!configuration) return undefined;
              const snapshot = yield* projectionSnapshotQuery.getShellSnapshot();
              const admittedSessions: ProviderQuotaAuthority["sessions"][number][] = [];
              for (const thread of snapshot.threads) {
                const runtimeId = thread.session?.subagentRuntimeId;
                if (
                  thread.archivedAt !== null ||
                  thread.deletedAt !== null ||
                  thread.modelSelection.instanceId !== input.instanceId ||
                  thread.session?.providerName !== "claudeAgent" ||
                  thread.session.providerInstanceId !== input.instanceId ||
                  !runtimeId ||
                  thread.session.status === "stopped" ||
                  thread.session.status === "error" ||
                  (input.session &&
                    (thread.id !== input.session.threadId || runtimeId !== input.session.runtimeId))
                )
                  continue;
                const project = snapshot.projects.find((entry) => entry.id === thread.projectId);
                const cwd =
                  thread.projectId === null
                    ? yield* standaloneWorkspaces.readExisting(thread.id)
                    : project
                      ? (thread.worktreePath ?? project.workspaceRoot)
                      : undefined;
                if (cwd) admittedSessions.push({ threadId: thread.id, runtimeId, cwd });
              }
              admittedSessions.sort((left, right) => left.threadId.localeCompare(right.threadId));
              const current: ProviderQuotaAuthority = {
                configuration,
                snapshotSequence: snapshot.snapshotSequence,
                sessions: admittedSessions,
              };
              if (previous)
                return sameProviderQuotaAuthority(previous, current) ? current : undefined;
              previous = current;
            }
            return undefined;
          }).pipe(Effect.catchCause(() => Effect.succeed(undefined)));
          const sessionChanges = [
            providerService.streamEvents.pipe(
              Stream.filter(
                (event) =>
                  event.provider === "claudeAgent" &&
                  event.providerInstanceId === input.instanceId &&
                  (!input.session || event.threadId === input.session.threadId) &&
                  (event.type === "session.configured" ||
                    event.type === "session.started" ||
                    event.type === "session.exited"),
              ),
            ),
            orchestrationEngine.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.aggregateKind === "project" ||
                  ((!input.session || event.aggregateId === input.session.threadId) &&
                    (event.type === "thread.created" ||
                      event.type === "thread.restored" ||
                      event.type === "thread.unarchived" ||
                      event.type === "thread.session-set" ||
                      event.type === "thread.meta-updated" ||
                      event.type === "thread.deleted" ||
                      event.type === "thread.archived")),
              ),
            ),
          ];
          // This is a read-only, volatile stream: report values never enter a
          // command ledger, activity event, durable status cache or RPC trace.
          return subscribeProviderQuota(
            readBoundProviderQuota(
              input,
              resolveAuthority,
              providerService.listSessions(),
              providerRegistry.readInstanceAccountQuota?.(input.instanceId),
              accountConfiguration,
            ),
            [serverSettings.streamChanges, ...(input.session ? sessionChanges : [])],
            providerRegistry.streamInstanceAccountQuotaUpdates
              ? [providerRegistry.streamInstanceAccountQuotaUpdates(input.instanceId)]
              : [],
            input.session ? [] : sessionChanges,
          ).pipe(Stream.provideService(References.TracerEnabled, false));
        },
        [WS_METHODS.serverListProviderSkills]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverListProviderSkills,
            Effect.gen(function* () {
              if (currentSession.role !== "owner" || !providerRegistry.discoverSkills) {
                return { status: "unavailable" as const, skills: [] };
              }
              // Resolve saved workspace authority on both sides of the read. No
              // renderer-supplied cwd, native skill path or arbitrary directory
              // can become a metadata scan target, including after a move/delete.
              const resolveContext = (context: ProviderSkillsInput["context"]) =>
                Effect.gen(function* () {
                  if (context.kind === "project") {
                    const project = yield* projectionSnapshotQuery.getProjectShellById(
                      context.projectId,
                    );
                    return Option.isSome(project) ? project.value.workspaceRoot : null;
                  }
                  const found = yield* projectionSnapshotQuery.getThreadShellById(context.threadId);
                  if (
                    Option.isNone(found) ||
                    found.value.deletedAt !== null ||
                    found.value.archivedAt !== null
                  )
                    return null;
                  const thread = found.value;
                  if (thread.projectId === null)
                    return yield* standaloneWorkspaces.readExisting(thread.id);
                  const project = yield* projectionSnapshotQuery.getProjectShellById(
                    thread.projectId,
                  );
                  return Option.isSome(project)
                    ? (thread.worktreePath ?? project.value.workspaceRoot)
                    : null;
                });
              const cwd = yield* resolveContext(input.context);
              if (!cwd) return { status: "unavailable" as const, skills: [] };
              const result = yield* providerRegistry.discoverSkills(input.instanceId, cwd);
              return (yield* resolveContext(input.context)) === cwd
                ? result
                : { status: "unavailable" as const, skills: [] };
            }).pipe(
              Effect.timeout(Duration.seconds(20)),
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.interrupt
                  : Effect.succeed({ status: "unavailable" as const, skills: [] }),
              ),
            ),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverUsageReset]: (input) => {
          // This spends an account entitlement. Use the private owner transport
          // boundary, and never include confirmation ids or provider data in logs.
          if (currentSession.role !== "owner" || !secureSecretTransport) {
            return Effect.fail(
              new ProviderUsageResetError({
                message: "Usage resets require an owner connection over HTTPS or the same machine.",
              }),
            );
          }
          return requireActiveSession(
            () =>
              new ProviderUsageResetError({
                message: "Usage resets require a current authenticated owner session.",
              }),
          ).pipe(
            Effect.andThen(
              providerRegistry.usageReset?.(input) ??
                Effect.fail(
                  new ProviderUsageResetError({
                    message: "Usage resets are unavailable on this server.",
                  }),
                ),
            ),
          );
        },
        [WS_METHODS.serverInstallProvider]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverInstallProvider,
            requireActiveOwnerSession(
              () =>
                new ServerProviderInstallError({
                  provider: input.provider,
                  reason: "Only an owner connection can install providers.",
                }),
              () =>
                new ServerProviderInstallError({
                  provider: input.provider,
                  reason: "The authenticated session is no longer active.",
                }),
            ).pipe(Effect.andThen(providerMaintenanceRunner.installProvider(input))),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverUpdateProvider]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverUpdateProvider,
            requireActiveOwnerSession(
              () =>
                new ServerProviderUpdateError({
                  provider: input.provider,
                  reason: "Only an owner connection can update providers.",
                }),
              () =>
                new ServerProviderUpdateError({
                  provider: input.provider,
                  reason: "The authenticated session is no longer active.",
                }),
            ).pipe(Effect.andThen(providerMaintenanceRunner.updateProvider(input))),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverLoginProviderDeviceCode]: (input) =>
          providerDeviceLogin(input, {
            role: currentSession.role,
            secureSecretTransport,
            validateSession: sessions.validateActiveSession(currentSession),
            getAccount: serverSettings.getSettings.pipe(
              Effect.map((settings) => deriveProviderInstanceConfigMap(settings)[input.instanceId]),
            ),
            invalidations: [sessions.streamChanges, serverSettings.streamChanges],
            ...(currentSession.expiresAt
              ? { expiresAt: DateTime.toEpochMillis(currentSession.expiresAt) }
              : {}),
            ownedLoginIds: ownedProviderLoginIds,
            listSessions: (providerService.listAllLiveSessions ?? providerService.listSessions)(),
            ...(providerRegistry.loginProviderDeviceCode
              ? {
                  login: (inventory) => providerRegistry.loginProviderDeviceCode!(input, inventory),
                }
              : {}),
          }),
        [WS_METHODS.serverSubmitProviderLoginCode]: (input) =>
          submitProviderLoginCode(input, {
            role: currentSession.role,
            secureSecretTransport,
            validateSession: sessions.validateActiveSession(currentSession),
            getAccount: serverSettings.getSettings.pipe(
              Effect.map((settings) => deriveProviderInstanceConfigMap(settings)[input.instanceId]),
            ),
            ...(currentSession.expiresAt
              ? { expiresAt: DateTime.toEpochMillis(currentSession.expiresAt) }
              : {}),
            ownedLoginIds: ownedProviderLoginIds,
            ...(providerRegistry.submitProviderLoginCode
              ? {
                  submit: (codeInput) => providerRegistry.submitProviderLoginCode!(codeInput),
                }
              : {}),
          }),
        [WS_METHODS.serverLoginProvider]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverLoginProvider,
            Effect.gen(function* () {
              yield* requireActiveSession(
                () =>
                  new ServerProviderLoginError({
                    instanceId: input.instanceId,
                    reason: "The authenticated session is no longer active.",
                  }),
              );
              const settings = yield* serverSettings.getSettings;
              const instance = deriveProviderInstanceConfigMap(settings)[input.instanceId];
              if (
                !instance ||
                !canLoginProvider({ role: currentSession.role, secureSecretTransport, instance })
              )
                return yield* new ServerProviderLoginError({
                  instanceId: input.instanceId,
                  reason:
                    "Provider sign-in requires the enabled account and an owner connection over HTTPS or the same machine.",
                });
              if (
                instance.driver !== "axiom" &&
                instance.driver !== "codex" &&
                instance.driver !== "claudeAgent"
              )
                return yield* ProviderLoginLauncher.loginProvider(input);
              if (!providerRegistry.loginProvider)
                return yield* new ServerProviderLoginError({
                  instanceId: input.instanceId,
                  reason: "Native account sign-in is unavailable on this server.",
                });
              return yield* providerRegistry
                .loginProvider(
                  input,
                  (providerService.listAllLiveSessions ?? providerService.listSessions)(),
                )
                .pipe(
                  Effect.mapError(
                    (error) =>
                      new ServerProviderLoginError({
                        instanceId: input.instanceId,
                        reason:
                          instance.driver === "codex"
                            ? codexLoginFailureMessage(error)
                            : instance.driver === "claudeAgent"
                              ? claudeLoginFailureMessage(error)
                              : axiomLoginFailureMessage(error),
                      }),
                  ),
                );
            }).pipe(
              Effect.mapError((error) =>
                isServerProviderLoginError(error)
                  ? error
                  : new ServerProviderLoginError({
                      instanceId: input.instanceId,
                      reason: "Could not read the selected provider settings.",
                    }),
              ),
            ),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverRestartProviderRuntime]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverRestartProviderRuntime,
            requireActiveOwnerSession(
              () =>
                new ServerProviderRuntimeRestartError({
                  instanceId: input.instanceId,
                  reason: "Only an owner connection can restart provider runtimes.",
                }),
              () =>
                new ServerProviderRuntimeRestartError({
                  instanceId: input.instanceId,
                  reason: "The authenticated session is no longer active.",
                }),
            ).pipe(
              Effect.andThen(
                providerService.restartProviderRuntime(input).pipe(
                  Effect.flatMap((result) =>
                    providerRegistry.refreshInstance(input.instanceId).pipe(
                      Effect.map((providers) => ({
                        ...result,
                        providers,
                      })),
                    ),
                  ),
                  Effect.mapError(
                    (error) =>
                      new ServerProviderRuntimeRestartError({
                        instanceId: input.instanceId,
                        reason:
                          error instanceof Error
                            ? error.message
                            : "Provider runtime restart failed.",
                        cause: error,
                      }),
                  ),
                ),
              ),
            ),
            {
              "rpc.aggregate": "server",
            },
          ),
        // Private interaction payloads deliberately bypass orchestration,
        // command ledgers and argument-bearing diagnostics. Owner access and
        // secret-safe transport match the credential-management boundary.
        [WS_METHODS.providerRespondToInteraction]: (input) =>
          Effect.gen(function* () {
            if (
              currentSession.role !== "owner" ||
              !secureSecretTransport ||
              !providerService.respondToInteraction
            ) {
              return yield* new ProviderInteractionError({
                message:
                  "Private interactions require an owner connection over HTTPS or the same machine.",
              });
            }
            yield* requireActiveSession(
              () =>
                new ProviderInteractionError({
                  message: "Private interactions require a current authenticated owner session.",
                }),
            );
            yield* providerService.respondToInteraction(input).pipe(
              Effect.mapError(
                () =>
                  new ProviderInteractionError({
                    message: "Interaction is unavailable or its response is invalid.",
                  }),
              ),
            );
          }),
        [WS_METHODS.providerResolveInteractionUrl]: (input) =>
          Effect.gen(function* () {
            if (
              currentSession.role !== "owner" ||
              !secureSecretTransport ||
              !providerService.resolveInteractionUrl
            ) {
              return yield* new ProviderInteractionError({
                message:
                  "Private interactions require an owner connection over HTTPS or the same machine.",
              });
            }
            yield* requireActiveSession(
              () =>
                new ProviderInteractionError({
                  message: "Private interactions require a current authenticated owner session.",
                }),
            );
            return yield* providerService.resolveInteractionUrl(input).pipe(
              Effect.mapError(
                () =>
                  new ProviderInteractionError({
                    message: "The authorization request is no longer available.",
                  }),
              ),
            );
          }),
        [WS_METHODS.serverOpenSystemPromptFile]: (_input) =>
          observeRpcEffect(
            WS_METHODS.serverOpenSystemPromptFile,
            requireSameMachineOwnerSession(
              () =>
                new ServerSystemPromptFileError({
                  message:
                    "Opening the host system prompt file requires an owner connection on the same machine.",
                }),
              () =>
                new ServerSystemPromptFileError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(
              Effect.andThen(
                ensureSystemPromptFile(config.systemPromptPath).pipe(
                  Effect.as({ path: config.systemPromptPath }),
                ),
              ),
            ),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverGetSystemPrompt]: (_input) =>
          observeRpcEffect(
            WS_METHODS.serverGetSystemPrompt,
            requireActiveOwnerSession(
              () =>
                new ServerSystemPromptFileError({
                  message: "Only an owner connection can read the server system prompt.",
                }),
              () =>
                new ServerSystemPromptFileError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(Effect.andThen(readSystemPromptFile(config.systemPromptPath))),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverSetSystemPrompt]: ({ content }) =>
          observeRpcEffect(
            WS_METHODS.serverSetSystemPrompt,
            requireActiveOwnerSession(
              () =>
                new ServerSystemPromptFileError({
                  message: "Only an owner connection can edit the server system prompt.",
                }),
              () =>
                new ServerSystemPromptFileError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(Effect.andThen(writeSystemPromptFile(config.systemPromptPath, content))),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.workspaceGetState]: (_input) =>
          observeRpcEffect(
            WS_METHODS.workspaceGetState,
            requireActiveSession(
              () =>
                new WorkspaceStateError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(Effect.andThen(withWorkspaceState((service) => service.getState))),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceUpdatePreferences]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceUpdatePreferences,
            requireActiveSession(
              () =>
                new WorkspaceStateError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(
              Effect.andThen(withWorkspaceState((service) => service.updatePreferences(input))),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceSetProjectOrder]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceSetProjectOrder,
            requireActiveSession(
              () =>
                new WorkspaceStateError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(Effect.andThen(withWorkspaceState((service) => service.setProjectOrder(input)))),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceSetProjectHidden]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceSetProjectHidden,
            requireActiveSession(
              () =>
                new WorkspaceStateError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(
              Effect.andThen(withWorkspaceState((service) => service.setProjectHidden(input))),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceSetProjectGroupingOverride]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceSetProjectGroupingOverride,
            requireActiveSession(
              () =>
                new WorkspaceStateError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(
              Effect.andThen(
                withWorkspaceState((service) => service.setProjectGroupingOverride(input)),
              ),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceToggleModelFavorite]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceToggleModelFavorite,
            requireActiveSession(
              () =>
                new WorkspaceStateError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(
              Effect.andThen(withWorkspaceState((service) => service.toggleModelFavorite(input))),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceSetProviderModelPreferences]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceSetProviderModelPreferences,
            requireActiveSession(
              () =>
                new WorkspaceStateError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(
              Effect.andThen(
                withWorkspaceState((service) => service.setProviderModelPreferences(input)),
              ),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceSetModelPricingOverride]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceSetModelPricingOverride,
            requireActiveSession(
              () =>
                new WorkspaceStateError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(
              Effect.andThen(
                withWorkspaceState((service) => service.setModelPricingOverride(input)),
              ),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceDismissErrors]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceDismissErrors,
            requireActiveSession(
              () =>
                new WorkspaceStateError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(Effect.andThen(withWorkspaceState((service) => service.dismissErrors(input)))),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceDismissProviderUpdate]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceDismissProviderUpdate,
            requireActiveSession(
              () =>
                new WorkspaceStateError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(
              Effect.andThen(withWorkspaceState((service) => service.dismissProviderUpdate(input))),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.workspaceUpdateDesk]: (input) =>
          observeRpcEffect(
            WS_METHODS.workspaceUpdateDesk,
            requireActiveSession(
              () =>
                new WorkspaceStateError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(Effect.andThen(withWorkspaceState((service) => service.updateDesk(input)))),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.serverUpsertKeybinding]: (rule) =>
          observeRpcEffect(
            WS_METHODS.serverUpsertKeybinding,
            Effect.gen(function* () {
              yield* requireSameMachineOwnerSession(
                () =>
                  new KeybindingsConfigError({
                    configPath: config.keybindingsConfigPath,
                    detail:
                      "Host keybinding changes require an owner connection on the same machine.",
                  }),
                () =>
                  new KeybindingsConfigError({
                    configPath: config.keybindingsConfigPath,
                    detail: "The authenticated session is no longer active.",
                  }),
              );
              const keybindingsConfig = yield* keybindings.upsertKeybindingRule(rule);
              return { keybindings: keybindingsConfig, issues: [] };
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverRemoveKeybinding]: (rule) =>
          observeRpcEffect(
            WS_METHODS.serverRemoveKeybinding,
            Effect.gen(function* () {
              yield* requireSameMachineOwnerSession(
                () =>
                  new KeybindingsConfigError({
                    configPath: config.keybindingsConfigPath,
                    detail:
                      "Host keybinding changes require an owner connection on the same machine.",
                  }),
                () =>
                  new KeybindingsConfigError({
                    configPath: config.keybindingsConfigPath,
                    detail: "The authenticated session is no longer active.",
                  }),
              );
              const keybindingsConfig = yield* keybindings.removeKeybindingRule(rule);
              return { keybindings: keybindingsConfig, issues: [] };
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverGetMcpStatus]: () => mcpManagement.status(mcpAccess),
        [WS_METHODS.serverClearComputerUse]: (input) =>
          controlComputerUse({ ...input, action: "clear" }, computerUseAccess),
        [WS_METHODS.serverSubscribeComputerUse]: (input) => {
          if (!mcpAccess.canManage)
            return Stream.concat(Stream.make({ report: null }), Stream.never);
          return subscribeProviderReport(
            controlComputerUse({ ...input, action: "read" }, computerUseAccess).pipe(
              Effect.catch(() => Effect.succeed({ report: null })),
            ),
            [
              providerService.streamEvents.pipe(
                Stream.filter(
                  (event) =>
                    event.threadId === input.threadId &&
                    ((event.type === "session.configured" &&
                      event.payload.computerUseChanged === true) ||
                      event.type === "session.started" ||
                      event.type === "session.exited"),
                ),
              ),
              orchestrationEngine.streamDomainEvents.pipe(
                Stream.filter(
                  (event) =>
                    event.aggregateId === input.threadId &&
                    [
                      "thread.archived",
                      "thread.deleted",
                      "thread.session-set",
                      "thread.meta-updated",
                    ].includes(event.type),
                ),
              ),
            ],
          );
        },
        [WS_METHODS.globalMcpList]: (input) =>
          observeRpcEffect(
            WS_METHODS.globalMcpList,
            Effect.gen(function* () {
              yield* requireActiveSession(
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "The authenticated session is no longer active.",
                  }),
              );
              const result = yield* globalMcp.list(mcpAccess);
              const target = input.session;
              if (!result.canManage || !target) return result;
              const selection = yield* readGlobalMcpSelection(providerService, target);
              yield* requireActiveSession(
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "The authenticated session is no longer active.",
                  }),
              );
              if (!selection) return result;
              return {
                ...result,
                sessionSelection: selection.filter(({ id }) =>
                  result.servers.some((server) => server.id === id),
                ),
              };
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.globalMcpSave]: (input) =>
          observeRpcEffect(
            WS_METHODS.globalMcpSave,
            Effect.gen(function* () {
              yield* requireActiveOwnerSession(
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "Only an owner connection can manage global MCP servers.",
                  }),
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "The authenticated session is no longer active.",
                  }),
              );
              return yield* globalMcp.save(mcpAccess, input);
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.globalMcpDelete]: (input) =>
          observeRpcEffect(
            WS_METHODS.globalMcpDelete,
            Effect.gen(function* () {
              yield* requireActiveOwnerSession(
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "Only an owner connection can manage global MCP servers.",
                  }),
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "The authenticated session is no longer active.",
                  }),
              );
              return yield* globalMcp.delete(mcpAccess, input);
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.globalMcpSetEnabled]: (input) =>
          observeRpcEffect(
            WS_METHODS.globalMcpSetEnabled,
            Effect.gen(function* () {
              yield* requireActiveOwnerSession(
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "Only an owner connection can manage global MCP servers.",
                  }),
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "The authenticated session is no longer active.",
                  }),
              );
              return yield* globalMcp.setEnabled(mcpAccess, input);
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.globalMcpTest]: (input) =>
          observeRpcEffect(
            WS_METHODS.globalMcpTest,
            Effect.gen(function* () {
              yield* requireActiveOwnerSession(
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "Only an owner connection can test global MCP servers.",
                  }),
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "The authenticated session is no longer active.",
                  }),
              );
              return yield* globalMcp.test(mcpAccess, input);
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.globalMcpProbe]: (input) =>
          observeRpcEffect(
            WS_METHODS.globalMcpProbe,
            Effect.gen(function* () {
              yield* requireActiveOwnerSession(
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "Only an owner connection can inspect global MCP servers.",
                  }),
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "The authenticated session is no longer active.",
                  }),
              );
              return yield* globalMcp.probe(mcpAccess, input);
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.globalMcpStartOAuth]: (input) =>
          observeRpcEffect(
            WS_METHODS.globalMcpStartOAuth,
            Effect.gen(function* () {
              yield* requireActiveOwnerSession(
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "Only an owner connection can sign in to global MCP servers.",
                  }),
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "The authenticated session is no longer active.",
                  }),
              );
              return yield* globalMcp.startOAuth(mcpAccess, input);
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.globalMcpCompleteOAuth]: (input) =>
          observeRpcEffect(
            WS_METHODS.globalMcpCompleteOAuth,
            Effect.gen(function* () {
              yield* requireActiveOwnerSession(
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "Only an owner connection can sign in to global MCP servers.",
                  }),
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "The authenticated session is no longer active.",
                  }),
              );
              return yield* globalMcp.completeOAuth(mcpAccess, input);
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.globalMcpDisconnectOAuth]: (input) =>
          observeRpcEffect(
            WS_METHODS.globalMcpDisconnectOAuth,
            Effect.gen(function* () {
              yield* requireActiveOwnerSession(
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "Only an owner connection can disconnect global MCP servers.",
                  }),
                () =>
                  new GlobalMcpError({
                    code: "not_authorized",
                    message: "The authenticated session is no longer active.",
                  }),
              );
              return yield* globalMcp.disconnectOAuth(mcpAccess, input);
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverGetSettings]: (_input) =>
          observeRpcEffect(
            WS_METHODS.serverGetSettings,
            serverSettings.getSettings.pipe(Effect.map(redactServerSettingsForClient)),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverUpdateSettings]: ({ patch }) =>
          observeRpcEffect(
            WS_METHODS.serverUpdateSettings,
            Effect.gen(function* () {
              yield* requireActiveOwnerSession(
                () =>
                  new ServerSettingsError({
                    settingsPath: "settings.json",
                    detail: "Only an owner connection can change server settings.",
                  }),
                () =>
                  new ServerSettingsError({
                    settingsPath: "settings.json",
                    detail: "The authenticated session is no longer active.",
                  }),
              );
              if (
                (patch.mcpEnabled !== undefined || patch.codexComputerUseEnabled !== undefined) &&
                !mcpAccess.canManage
              ) {
                return yield* new ServerSettingsError({
                  settingsPath: "settings.json",
                  detail: "Only an owner connection can change agent access.",
                });
              }
              if (patch.relayNetworks !== undefined) {
                const relayNetworkError = validateRelayNetworkSettings(patch.relayNetworks);
                if (relayNetworkError !== null) {
                  return yield* new ServerSettingsError({
                    settingsPath: "settings.json",
                    detail: relayNetworkError,
                  });
                }
              }
              const updated = yield* serverSettings.updateSettings(patch);
              return redactServerSettingsForClient(updated);
            }),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverGetClientSettings]: (_input) =>
          observeRpcEffect(WS_METHODS.serverGetClientSettings, clientSettings.getSettings, {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverUpdateClientSettings]: ({ patch }) =>
          observeRpcEffect(
            WS_METHODS.serverUpdateClientSettings,
            Effect.gen(function* () {
              yield* requireActiveSession(
                () =>
                  new ClientSettingsError({
                    settingsPath: "client-settings.json",
                    detail: "The authenticated session is no longer active.",
                  }),
              );
              if (
                (patch.keepAwakeWithLidClosed !== undefined ||
                  patch.powerSaveBlockerMode !== undefined ||
                  patch.defaultEditor !== undefined) &&
                (currentSession.role !== "owner" || !sameMachineTransport)
              ) {
                return yield* new ClientSettingsError({
                  settingsPath: "client-settings.json",
                  detail:
                    "Host machine power and editor settings require an owner connection on the same machine.",
                });
              }
              if (
                (patch.brandWordmarkPrefix !== undefined ||
                  patch.sidebarBrandImage !== undefined ||
                  patch.sidebarImageSource !== undefined ||
                  patch.showSidebarMascot !== undefined ||
                  patch.showSidebarAttribution !== undefined ||
                  patch.appAccentColor !== undefined ||
                  patch.onboardingCompleted !== undefined) &&
                currentSession.role !== "owner"
              ) {
                return yield* new ClientSettingsError({
                  settingsPath: "client-settings.json",
                  detail: "Only an owner connection can change server branding or onboarding.",
                });
              }
              const updated = yield* clientSettings.updateSettings(patch);
              if (Option.isSome(workspaceState)) {
                yield* workspaceState.value.syncFromLegacyClientSettingsPatch(patch);
              }
              return updated;
            }),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.dictationGetStatus]: (_input) =>
          observeRpcEffect(WS_METHODS.dictationGetStatus, dictationStatus()),
        [WS_METHODS.dictationSetApiKey]: ({ apiKey }) =>
          observeRpcEffect(
            WS_METHODS.dictationSetApiKey,
            Effect.all([
              requireActiveSession(
                () =>
                  new DictationError({
                    code: "not_authorized",
                    message: "The authenticated session is no longer active.",
                  }),
              ),
              requireSecureDictationTransport,
              requireDictationOwner,
            ]).pipe(
              Effect.flatMap(() => dictation.setApiKey(apiKey)),
              Effect.flatMap(dictationStatus),
            ),
          ),
        [WS_METHODS.dictationClearApiKey]: (_input) =>
          observeRpcEffect(
            WS_METHODS.dictationClearApiKey,
            Effect.all([
              requireActiveSession(
                () =>
                  new DictationError({
                    code: "not_authorized",
                    message: "The authenticated session is no longer active.",
                  }),
              ),
              requireSecureDictationTransport,
              requireDictationOwner,
            ]).pipe(
              Effect.flatMap(() => dictation.clearApiKey),
              Effect.flatMap(dictationStatus),
            ),
          ),
        [WS_METHODS.dictationCreateClientSecret]: ({ model }) =>
          observeRpcEffect(
            WS_METHODS.dictationCreateClientSecret,
            Effect.all([
              requireActiveSession(
                () =>
                  new DictationError({
                    code: "not_authorized",
                    message: "The authenticated session is no longer active.",
                  }),
              ),
              requireSecureDictationTransport,
            ]).pipe(
              Effect.flatMap(() =>
                dictation.createClientSecret({
                  safetyIdentifier: dictationSafetyIdentifier,
                  ...(model === undefined ? {} : { model }),
                }),
              ),
            ),
          ),
        [WS_METHODS.dictationRewriteText]: (input) =>
          observeRpcEffect(
            WS_METHODS.dictationRewriteText,
            Effect.all([
              requireActiveSession(
                () =>
                  new DictationError({
                    code: "not_authorized",
                    message: "The authenticated session is no longer active.",
                  }),
              ),
              requireSecureDictationTransport,
              requireDictationOwner,
            ]).pipe(
              Effect.flatMap(() =>
                dictation.rewriteText({
                  ...input,
                  safetyIdentifier: dictationSafetyIdentifier,
                }),
              ),
            ),
          ),
        [WS_METHODS.usageStatsGet]: (_input) =>
          observeRpcEffect(WS_METHODS.usageStatsGet, usageStats.get, {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.scheduledFollowupsList]: (input) =>
          requireActiveSession(
            () =>
              new ScheduledFollowupError({
                message: "The authenticated session is no longer active.",
              }),
          ).pipe(Effect.andThen(scheduledFollowups.list(input))),
        [WS_METHODS.scheduledFollowupsSummary]: (_input) =>
          requireActiveSession(
            () =>
              new ScheduledFollowupError({
                message: "The authenticated session is no longer active.",
              }),
          ).pipe(Effect.andThen(scheduledFollowups.summary())),
        [WS_METHODS.scheduledFollowupsSave]: (input) =>
          requireActiveSession(
            () =>
              new ScheduledFollowupError({
                message: "The authenticated session is no longer active.",
              }),
          ).pipe(Effect.andThen(ownerScheduleMutation(scheduledFollowups.save(input)))),
        [WS_METHODS.scheduledFollowupsSetStatus]: (input) =>
          requireActiveSession(
            () =>
              new ScheduledFollowupError({
                message: "The authenticated session is no longer active.",
              }),
          ).pipe(Effect.andThen(ownerScheduleMutation(scheduledFollowups.setStatus(input)))),
        [WS_METHODS.scheduledFollowupsRunNow]: (input) =>
          requireActiveSession(
            () =>
              new ScheduledFollowupError({
                message: "The authenticated session is no longer active.",
              }),
          ).pipe(Effect.andThen(ownerScheduleMutation(scheduledFollowups.runNow(input)))),
        [WS_METHODS.scheduledFollowupsHistory]: (input) =>
          requireActiveSession(
            () =>
              new ScheduledFollowupError({
                message: "The authenticated session is no longer active.",
              }),
          ).pipe(Effect.andThen(scheduledFollowups.history(input))),
        [WS_METHODS.scheduledFollowupsNotification]: (input) =>
          requireActiveSession(
            () =>
              new ScheduledFollowupError({
                message: "The authenticated session is no longer active.",
              }),
          ).pipe(Effect.andThen(scheduledFollowups.notification(input.threadId, input.turnId))),
        [WS_METHODS.subscribeUsageStats]: (_input) =>
          observeRpcStreamEffect(
            WS_METHODS.subscribeUsageStats,
            Effect.succeed(makeUsageStatsStream(usageStats.snapshot)),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverDiscoverSourceControl]: (_input) =>
          observeRpcEffect(
            WS_METHODS.serverDiscoverSourceControl,
            sourceControlDiscovery.discover,
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverGetTraceDiagnostics]: (_input) =>
          observeRpcEffect(
            WS_METHODS.serverGetTraceDiagnostics,
            TraceDiagnostics.readTraceDiagnostics({
              traceFilePath: config.serverTracePath,
              maxFiles: config.traceMaxFiles,
            }),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverGetProcessDiagnostics]: (_input) =>
          observeRpcEffect(WS_METHODS.serverGetProcessDiagnostics, processDiagnostics.read, {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverGetProcessResourceHistory]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverGetProcessResourceHistory,
            processResourceMonitor.readHistory(input),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverGetRuntimeLayerDiagnostics]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverGetRuntimeLayerDiagnostics,
            runtimeLayerDiagnostics.read(input),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverSignalProcess]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverSignalProcess,
            requireActiveOwnerSession(
              () =>
                new AuthError({
                  message: "Only an owner connection can signal host processes.",
                  status: 403,
                }),
              () =>
                new AuthError({
                  message: "The authenticated session is no longer active.",
                  status: 401,
                }),
            ).pipe(Effect.orDie, Effect.andThen(processDiagnostics.signal(input))),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.sourceControlLookupRepository]: (input) =>
          observeRpcEffect(
            WS_METHODS.sourceControlLookupRepository,
            requireActiveSession(
              () =>
                new SourceControlRepositoryError({
                  provider: input.provider,
                  operation: "lookupRepository",
                  detail: "The authenticated session is no longer active.",
                }),
            ).pipe(Effect.andThen(sourceControlRepositories.lookupRepository(input))),
            {
              "rpc.aggregate": "source-control",
            },
          ),
        [WS_METHODS.sourceControlCloneRepository]: (input) =>
          observeRpcEffect(
            WS_METHODS.sourceControlCloneRepository,
            requireActiveSession(
              () =>
                new SourceControlRepositoryError({
                  provider: input.provider ?? "unknown",
                  operation: "cloneRepository",
                  detail: "The authenticated session is no longer active.",
                }),
            ).pipe(Effect.andThen(sourceControlRepositories.cloneRepository(input))),
            {
              "rpc.aggregate": "source-control",
            },
          ),
        [WS_METHODS.projectsWriteFile]: (input) =>
          observeRpcEffect(
            WS_METHODS.projectsWriteFile,
            Effect.gen(function* () {
              yield* requireActiveSession(
                () =>
                  new ProjectWriteFileError({
                    message: "The authenticated session is no longer active.",
                  }),
              );
              if (currentSession.role !== "owner") {
                const allowed = yield* isKnownWorkspaceFolder(input.cwd);
                if (!allowed) {
                  return yield* new ProjectWriteFileError({
                    message: "Workspace directory is not recognized.",
                  });
                }
              }
              return yield* workspaceFileSystem.writeFile(input).pipe(
                Effect.mapError((cause) => {
                  const message = isWorkspacePathOutsideRootError(cause)
                    ? "Workspace file path must stay within the project root."
                    : "Failed to write workspace file";
                  return new ProjectWriteFileError({
                    message,
                    cause,
                  });
                }),
              );
            }),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.shellOpenInEditor]: (input) =>
          observeRpcEffect(
            WS_METHODS.shellOpenInEditor,
            requireSameMachineOwnerSession(
              () =>
                new ExternalLauncherError({
                  message: "Opening host editors requires an owner connection on the same machine.",
                }),
              () =>
                new ExternalLauncherError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(Effect.andThen(externalLauncher.launchEditor(input))),
            {
              "rpc.aggregate": "workspace",
            },
          ),
        [WS_METHODS.shellOpenTerminal]: (input) =>
          observeRpcEffect(
            WS_METHODS.shellOpenTerminal,
            requireSameMachineOwnerSession(
              () =>
                new ExternalLauncherError({
                  message:
                    "Opening host terminals requires an owner connection on the same machine.",
                }),
              () =>
                new ExternalLauncherError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(Effect.andThen(externalLauncher.launchTerminal(input))),
            {
              "rpc.aggregate": "workspace",
            },
          ),
        [WS_METHODS.filesystemBrowse]: (input) =>
          observeRpcEffect(
            WS_METHODS.filesystemBrowse,
            requireActiveSession(
              () =>
                new FilesystemBrowseError({
                  message: "The authenticated session is no longer active.",
                }),
            ).pipe(
              Effect.andThen(
                workspaceEntries.browse(input).pipe(
                  Effect.mapError(
                    (cause) =>
                      new FilesystemBrowseError({
                        message: cause.detail,
                        cause,
                      }),
                  ),
                ),
              ),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.subscribeServerConfig]: (_input) =>
          observeRpcStreamEffect(
            WS_METHODS.subscribeServerConfig,
            Effect.gen(function* () {
              const keybindingsUpdates = keybindings.streamChanges.pipe(
                Stream.map((event) => ({
                  version: 1 as const,
                  type: "keybindingsUpdated" as const,
                  payload: {
                    keybindings: event.keybindings,
                    issues: event.issues,
                  },
                })),
              );
              const providerStatuses = providerRegistry.streamChanges.pipe(
                Stream.map((providers) => ({
                  version: 1 as const,
                  type: "providerStatuses" as const,
                  payload: { providers },
                })),
                Stream.debounce(Duration.millis(PROVIDER_STATUS_DEBOUNCE_MS)),
              );
              const settingsUpdates = serverSettings.streamChanges.pipe(
                Stream.map((settings) => {
                  const providerDataProfiles = describeProviderDataProfiles(
                    config,
                    deriveProviderInstanceConfigMap(settings),
                  );
                  return {
                    version: 1 as const,
                    type: "settingsUpdated" as const,
                    payload: {
                      settings: redactServerSettingsForClient(settings),
                      ...(providerDataProfiles ? { providerDataProfiles } : {}),
                    },
                  };
                }),
              );
              const clientSettingsUpdates = clientSettings.streamChanges.pipe(
                Stream.map((settings) => ({
                  version: 1 as const,
                  type: "clientSettingsUpdated" as const,
                  payload: { clientSettings: settings },
                })),
              );
              const workspaceStateUpdates = Option.isSome(workspaceState)
                ? workspaceState.value.streamChanges.pipe(
                    Stream.map((snapshot) => ({
                      version: 1 as const,
                      type: "workspaceStateUpdated" as const,
                      payload: { workspaceState: snapshot },
                    })),
                  )
                : Stream.empty;

              // A renderer subscription is a read boundary, not a provider
              // maintenance command. Managed snapshots already perform an
              // initial probe and periodic refresh; forcing every provider
              // here made reconnect storms repeatedly execute CLI version and
              // login checks. The initial event below reads the latest cached
              // snapshots, then `providerStatuses` carries future changes.
              const liveUpdates = Stream.merge(
                keybindingsUpdates,
                Stream.merge(
                  providerStatuses,
                  Stream.merge(
                    settingsUpdates,
                    Stream.merge(clientSettingsUpdates, workspaceStateUpdates),
                  ),
                ),
              );

              return Stream.concat(
                Stream.make({
                  version: 1 as const,
                  type: "snapshot" as const,
                  config: yield* loadServerConfig,
                }),
                liveUpdates,
              );
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.subscribeServerLifecycle]: (_input) =>
          observeRpcStreamEffect(
            WS_METHODS.subscribeServerLifecycle,
            Effect.gen(function* () {
              const snapshot = yield* lifecycleEvents.snapshot;
              const snapshotEvents = Array.from(snapshot.events).toSorted(
                (left, right) => left.sequence - right.sequence,
              );
              const liveEvents = lifecycleEvents.stream.pipe(
                Stream.filter((event) => event.sequence > snapshot.sequence),
              );
              return Stream.concat(Stream.fromIterable(snapshotEvents), liveEvents);
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.subscribeAuthAccess]: (_input) =>
          observeRpcStreamEffect(
            WS_METHODS.subscribeAuthAccess,
            Effect.gen(function* () {
              if (currentSession.role !== "owner") {
                return yield* Effect.die(
                  new AuthError({
                    message: "Only owner sessions can subscribe to auth access.",
                    status: 403,
                  }),
                );
              }
              yield* requireActiveSession(
                () =>
                  new AuthError({
                    message: "The authenticated session is no longer active.",
                    status: 401,
                  }),
              ).pipe(Effect.orDie);

              return Stream.unwrap(
                Effect.gen(function* () {
                  const changeQueue = yield* Queue.unbounded<
                    BootstrapCredentialChange | SessionCredentialChange
                  >();
                  yield* Effect.addFinalizer(() => Queue.shutdown(changeQueue));
                  // Subscribe to each PubSub source immediately before reading the
                  // initial SQL snapshot so events around the snapshot boundary
                  // are never lost before live streaming pulls from the queue.
                  yield* Stream.runForEach(bootstrapCredentials.streamChanges, (change) =>
                    Queue.offer(changeQueue, change),
                  ).pipe(Effect.forkScoped({ startImmediately: true }));
                  yield* Stream.runForEach(sessions.streamChanges, (change) =>
                    Queue.offer(changeQueue, change),
                  ).pipe(Effect.forkScoped({ startImmediately: true }));

                  const initialSnapshot = yield* loadAuthAccessSnapshot();
                  const visiblePairingLinkIds = new Set(
                    initialSnapshot.pairingLinks.map((pairingLink) => pairingLink.id),
                  );
                  const revisionRef = yield* Ref.make(1);
                  const liveEvents: Stream.Stream<AuthAccessStreamEvent> = Stream.fromQueue(
                    changeQueue,
                  ).pipe(
                    Stream.filter((change) => {
                      if (change.type === "pairingLinkUpserted") {
                        const visible = change.pairingLink.subject !== "owner-bootstrap";
                        if (visible) {
                          visiblePairingLinkIds.add(change.pairingLink.id);
                        }
                        return visible;
                      }
                      if (change.type === "pairingLinkRemoved") {
                        return visiblePairingLinkIds.delete(change.id);
                      }
                      return true;
                    }),
                    Stream.takeWhile(
                      (change) =>
                        !(
                          (change.type === "clientRemoved" &&
                            change.sessionId === currentSessionId) ||
                          (change.type === "clientUpserted" &&
                            change.clientSession.sessionId === currentSessionId &&
                            change.clientSession.role !== currentSession.role)
                        ),
                    ),
                    Stream.mapEffect((change) =>
                      Ref.updateAndGet(revisionRef, (revision) => revision + 1).pipe(
                        Effect.map((revision) =>
                          toAuthAccessStreamEvent(change, revision, currentSessionId),
                        ),
                      ),
                    ),
                    Stream.interruptWhen(awaitSessionTerminated(sessions, currentSession)),
                  );

                  return Stream.concat(
                    Stream.make({
                      version: 1 as const,
                      revision: 1,
                      type: "snapshot" as const,
                      payload: initialSnapshot,
                    }),
                    liveEvents,
                  );
                }),
              );
            }),
            { "rpc.aggregate": "auth" },
          ),
      });
    }),
  );

// Provider updates mutate process-global package-manager state. Provide the
// maintenance runner once at the route-layer boundary so every accepted
// WebSocket shares its coordinator and server-owned worker scope. Providing it
// inside `makeWsRpcLayer` would recreate the lock set per connection and would
// tie an admitted update's lifetime to the requesting socket.
export const websocketRpcRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const orchestrationEngine = yield* OrchestrationEngineService;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const initialSnapshot = yield* projectionSnapshotQuery.getSnapshotSequence().pipe(Effect.orDie);
    const orchestrationSubscriptionHub = yield* makeOrchestrationSubscriptionHub({
      orchestrationEngine,
      initialCursor: initialSnapshot.snapshotSequence,
    });
    // Resolve the credential-bearing service while constructing the route. If
    // it were resolved inside each request handler, its dependency would leak
    // through the router output and could not be safely provided at this
    // boundary.
    const dictation = yield* OpenAiRealtimeDictation;
    const providerMaintenanceRunner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
    const mcpManagement = yield* McpManagement;
    const globalMcp = yield* GlobalMcpService;
    const followUpQueueReactor = Option.getOrUndefined(
      yield* Effect.serviceOption(FollowUpQueueReactor),
    );
    const threadReadState = Option.getOrUndefined(
      yield* Effect.serviceOption(ThreadReadStateService),
    );
    const presenceRegistry = Option.getOrUndefined(
      yield* Effect.serviceOption(ClientPresenceRegistry),
    );
    const notificationCoordinator = Option.getOrUndefined(
      yield* Effect.serviceOption(NotificationCoordinator),
    );
    return HttpRouter.add(
      "GET",
      "/ws",
      Effect.gen(function* () {
        const connectionId = crypto.randomUUID();
        const request = yield* HttpServerRequest.HttpServerRequest;
        const serverAuth = yield* ServerAuth;
        const sessions = yield* SessionCredentialService;
        const session = yield* serverAuth.authenticateWebSocketUpgrade(request);
        // Cafe's HTTPS sibling terminates TLS and forwards to this listener over
        // loopback. Trust the observed peer, never client-controlled forwarded
        // headers, before accepting a permanent key or returning an ephemeral
        // OpenAI credential. A remote reverse proxy must likewise connect over
        // a local/IPC boundary; direct non-loopback cleartext always fails shut.
        const relay = yield* Effect.serviceOption(RelayRequestContext);
        const isRelay = Option.isSome(relay);
        const viaHttpsProxy = isHttpsProxyRequest(request);
        const secureSecretTransport =
          isRelay ||
          viaHttpsProxy ||
          Option.match(request.remoteAddress, {
            onNone: () => false,
            onSome: hasObservedPrivateRpcTransport,
          });
        const wsRpcLayer = makeWsRpcLayer(
          session,
          secureSecretTransport,
          dictation,
          orchestrationSubscriptionHub,
          providerMaintenanceRunner,
          mcpManagement,
          globalMcp,
          !isRelay && !viaHttpsProxy && secureSecretTransport,
          connectionId,
          followUpQueueReactor,
          {
            ...(threadReadState ? { threadReadState } : {}),
            ...(presenceRegistry ? { presenceRegistry } : {}),
            ...(notificationCoordinator ? { notificationCoordinator } : {}),
          },
        ).pipe(
          Layer.provideMerge(isRelay ? RpcSerialization.layerNdjson : RpcSerialization.layerJson),
          Layer.provide(ProviderJournalMessageRepairLive),
          Layer.provide(
            SourceControlDiscoveryLayer.layer.pipe(
              Layer.provide(
                SourceControlProviderRegistry.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      AzureDevOpsCli.layer,
                      BitbucketApi.layer,
                      GitHubCli.layer,
                      GitLabCli.layer,
                    ),
                  ),
                ),
              ),
              Layer.provide(VcsProcess.layer),
            ),
          ),
        );
        return yield* Effect.acquireUseRelease(
          sessions.markConnected(session.sessionId),
          () =>
            Effect.raceFirst(
              // Own the RPC server and socket protocol in an inner scope inside `raceFirst`
              // so session invalidation/demotion closes `clients` and tears down RPC fibers
              // before `markDisconnected` publishes downstream changes, preventing exiting RPC
              // streams from writing to an already-closed socket latch and deadlocking shutdown.
              Effect.scoped(
                Effect.gen(function* () {
                  const rpcWebSocketHttpEffect = yield* RpcServer.toHttpEffectWebsocket(
                    WsRpcGroup,
                    {
                      disableTracing: true,
                    },
                  ).pipe(Effect.provide(wsRpcLayer));
                  return yield* rpcWebSocketHttpEffect;
                }),
              ),
              awaitSessionTerminated(sessions, session).pipe(Effect.as(HttpServerResponse.empty())),
            ),
          () =>
            sessions
              .markDisconnected(session.sessionId)
              .pipe(
                Effect.ensuring(
                  followUpQueueReactor
                    ? followUpQueueReactor.releaseConnectionEditHolds(connectionId)
                    : Effect.void,
                ),
                Effect.ensuring(
                  presenceRegistry ? presenceRegistry.disconnect(connectionId) : Effect.void,
                ),
              ),
        );
      }).pipe(Effect.catchTag("AuthError", respondToAuthError)),
    );
  }),
).pipe(Layer.provide(ProviderMaintenanceRunner.layer), Layer.provide(McpManagementLive));
import { GlobalMcpError, ServerSettingsError } from "@cafecode/contracts";
import { McpManagement, McpManagementLive, type McpManagementShape } from "./mcp/McpManagement.ts";
import { readGlobalMcpSelection } from "./mcp/readGlobalMcpSelection.ts";
import { GlobalMcpService, type GlobalMcpServiceShape } from "./mcp/GlobalMcpService.ts";
