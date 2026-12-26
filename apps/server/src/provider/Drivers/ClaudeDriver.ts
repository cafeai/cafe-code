/**
 * ClaudeDriver — `ProviderDriver` for the Claude Agent SDK runtime.
 *
 * Mirrors `CodexDriver`: a plain value whose `create()` returns one
 * `ProviderInstance` bundling `snapshot` / `adapter` / `textGeneration`
 * closures captured over the per-instance `ClaudeSettings`.
 *
 * Unlike Codex, the Claude snapshot probe may invoke a secondary probe
 * (`probeClaudeCapabilities`) to read Anthropic account + slash-command
 * metadata. That probe is per-instance and keyed by binary + resolved HOME so
 * two concurrent Claude instances don't cross-contaminate account metadata.
 *
 * @module provider/Drivers/ClaudeDriver
 */
import { ClaudeSettings, ProviderDriverKind, type ServerProvider } from "@cafecode/contracts";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { historyDigest, makeNativeHistory } from "../nativeHistory.ts";
import { deleteClaudeHistory } from "../claudeNativeHistory.ts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/unstable/http";
import { ChildProcessSpawner } from "effect/unstable/process";

import { makeClaudeTextGeneration } from "../../textGeneration/ClaudeTextGeneration.ts";
import { ServerConfig } from "../../config.ts";
import { ProviderDriverError } from "../Errors.ts";
import {
  makeClaudeAdapter,
  resolveClaudeConfigDirectory,
  claudeProjectDirectoryName,
} from "../Layers/ClaudeAdapter.ts";
import {
  claudeCommandsConfigurationKey,
  claudeCommandsConfigurationKeyFromEnvelope,
} from "../claudeCommands.ts";
import {
  checkClaudeProviderStatus,
  makePendingClaudeProvider,
  probeClaudeCapabilities,
  getClaudeModelCapabilities,
} from "../Layers/ClaudeProvider.ts";
import {
  findClaudeNativeModel,
  reconcileClaudeModelCapabilities,
  type ClaudeNativeModel,
} from "../claudeModelMetadata.ts";
import { ProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import { makeManagedServerProvider } from "../makeManagedServerProvider.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "../ProviderDriver.ts";
import type { ServerProviderDraft } from "../providerSnapshot.ts";
import { supportsSubagentConcurrency } from "./SubagentConcurrency.ts";
import { supportsClaudeTaskControls } from "../claudeTaskControls.ts";
import { mergeProviderInstanceEnvironment } from "../ProviderInstanceEnvironment.ts";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "../providerMaintenance.ts";
import {
  resolveManagedProvidersRoot,
  resolveProviderRuntimeEnvironment,
} from "../managedProviderRuntime.ts";
import { CLAUDE_PROVIDER_MAINTENANCE } from "../claudeMaintenance.ts";
import { makeClaudeCapabilitiesCacheKey, makeClaudeContinuationGroupKey } from "./ClaudeHome.ts";
import { makeClaudeAuthenticationEnvironmentController } from "./ClaudeAuthenticationEnvironment.ts";
import { makeClaudeAccountQuotaReader } from "../claudeAccountQuota.ts";
import { makeClaudeCredentialExpiry } from "../claudeCredentialExpiry.ts";
import { makeClaudeLogin } from "../claudeLogin.ts";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const SNAPSHOT_REFRESH_INTERVAL = Duration.minutes(5);
// Keep the capabilities cache strictly shorter than one fixed-grid periodic
// refresh interval minus the bounded probe timeout envelope (auth-env checks,
// `--version`, and SDK capabilities probe + retirement) so a periodic tick
// never hits the previous tick's entry even after a timed-out probe.
const CAPABILITIES_PROBE_TTL_HEADROOM = Duration.minutes(1);
const CAPABILITIES_PROBE_TTL = Duration.subtract(
  SNAPSHOT_REFRESH_INTERVAL,
  CAPABILITIES_PROBE_TTL_HEADROOM,
);

const UPDATE_DEFINITION = CLAUDE_PROVIDER_MAINTENANCE;
const UPDATE = makePackageManagedProviderMaintenanceResolver(UPDATE_DEFINITION);

// Bind the exact selected environment at lookup time. Resolving it again
// after --version could switch macOS login stores under the original key.
class ClaudeProbeEnvironment extends Context.Service<ClaudeProbeEnvironment, NodeJS.ProcessEnv>()(
  "cafecode/ClaudeProbeEnvironment",
) {}

const isClaudeInitializationTimeout = (snapshot: ServerProviderDraft): boolean =>
  snapshot.installed &&
  snapshot.status === "warning" &&
  snapshot.auth.status === "unknown" &&
  snapshot.probePhases?.some(
    (phase) => phase.phase === "login-status" && phase.outcome === "timeout",
  ) === true;

export type ClaudeDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderEventLoggers
  | ServerConfig;

const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => {
    const authActions =
      snapshot.installed && !(snapshot.status === "ready" && snapshot.auth.status === "unknown")
        ? ({ login: true, deviceCodeLogin: true } as const)
        : undefined;
    return {
      ...snapshot,
      instanceId: input.instanceId,
      driver: DRIVER_KIND,
      ...(input.displayName ? { displayName: input.displayName } : {}),
      ...(input.accentColor ? { accentColor: input.accentColor } : {}),
      ...(authActions ? { authActions } : {}),
      continuation: { groupKey: input.continuationGroupKey },
      // The renderer chooses between a non-interrupting `thread.turn.steer`
      // and the legacy interrupt-then-send fallback from this public snapshot,
      // not from the daemon-only adapter object. Keep the snapshot aligned with
      // `makeClaudeAdapter().capabilities.liveSteer`: Claude's streaming-input
      // protocol accepts UUID-stamped messages on the live AsyncIterable and
      // does not require Query.interrupt(). Omitting this field silently falls
      // back to "unsupported" at the contract decoder and turns a nudge into a
      // destructive interrupt even though the adapter can queue it safely.
      runtimeCapabilities: {
        ...snapshot.runtimeCapabilities,
        liveSteer: "supported",
        // Claude `active_goal` is progress telemetry, not a durable public
        // create/get/update/clear control plane. Keep it in the work log and do
        // not expose Codex goal controls for Claude instances.
        threadGoals: "unsupported",
        subagentConcurrency: supportsSubagentConcurrency("claudeAgent", snapshot.version),
        deliveryPriority: supportsClaudeTaskControls(snapshot.version),
        taskControls: supportsClaudeTaskControls(snapshot.version),
      },
    };
  };

export const ClaudeDriver: ProviderDriver<ClaudeSettings, ClaudeDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Claude",
    supportsMultipleInstances: true,
  },
  configSchema: ClaudeSettings,
  defaultConfig: (): ClaudeSettings => decodeClaudeSettings({}),
  create: ({
    instanceId,
    displayName,
    accentColor,
    environment,
    processEnvironment,
    savedEntry,
    enabled,
    config,
  }) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const httpClient = yield* HttpClient.HttpClient;
      const eventLoggers = yield* ProviderEventLoggers;
      const serverConfig = yield* ServerConfig;
      const processEnv = processEnvironment ?? mergeProviderInstanceEnvironment(environment);
      const fallbackContinuationIdentity = defaultProviderContinuationIdentity({
        driverKind: DRIVER_KIND,
        instanceId,
      });
      const managedProvidersRoot = resolveManagedProvidersRoot({
        configuredBaseDir: serverConfig.configuredBaseDir,
        baseDir: serverConfig.baseDir,
        env: processEnv,
      });
      const runtime = resolveProviderRuntimeEnvironment({
        provider: DRIVER_KIND,
        runtimeSource: config.runtimeSource,
        systemBinaryPath: config.binaryPath,
        packageMaintenance: UPDATE_DEFINITION,
        baseEnv: processEnv,
        managedProvidersRoot,
      });
      const effectiveConfig = {
        ...config,
        enabled,
        binaryPath: runtime.binaryPath,
      } satisfies ClaudeSettings;
      const effectiveEnvironment = runtime.env;
      const authEnv = yield* makeClaudeAuthenticationEnvironmentController(
        effectiveConfig,
        effectiveEnvironment,
      );
      const accountQuota = yield* makeClaudeAccountQuotaReader(
        effectiveConfig.binaryPath,
        authEnv.resolve,
      );
      yield* Effect.addFinalizer(() => accountQuota.shutdown);
      const resolveEnvironment = authEnv.resolve.pipe(Effect.tap(accountQuota.observeEnvironment));
      const maintenanceCapabilities =
        effectiveConfig.runtimeSource === "bundled" || effectiveConfig.runtimeSource === "managed"
          ? runtime.maintenanceCapabilities
          : yield* resolveProviderMaintenanceCapabilitiesEffect(UPDATE, {
              binaryPath: effectiveConfig.binaryPath,
              env: effectiveEnvironment,
            });
      const continuationGroupKey = yield* makeClaudeContinuationGroupKey(
        effectiveConfig,
        effectiveEnvironment,
      );
      let observedCliVersion: string | null = null;
      const stampInstanceIdentity = withInstanceIdentity({
        instanceId,
        displayName,
        accentColor,
        continuationGroupKey,
      });
      const stampIdentity = (snapshot: ServerProviderDraft): ServerProvider => {
        observedCliVersion = snapshot.version;
        return {
          ...stampInstanceIdentity(snapshot),
          runtimeSource: effectiveConfig.runtimeSource,
        };
      };

      // Track Claude auth failures observed at turn time. Expired/revoked
      // credentials are invisible to the local probes (`--version`, the
      // capabilities init probe, `claude auth status` — all read local
      // credential material without an authenticated request), so the adapter
      // reports typed primary auth failures here and the status probe consults
      // this flag. Local sign-out need not carry an HTTP status. On a state
      // flip, re-run the snapshot check immediately so the provider tile
      // shows needs-login (or recovers) without waiting for the periodic
      // refresh.
      // Result expiry stays a volatile level of exact live query owners. It
      // neither selects an auth environment nor requests another native probe.
      const credentialExpiry = yield* makeClaudeCredentialExpiry();
      const authFailureRef = yield* Ref.make(false);
      const snapshotRefreshRef = yield* Ref.make<Effect.Effect<unknown> | undefined>(undefined);
      const scope = yield* Effect.scope;
      const onAuthStatusChanged = (failed: boolean): Effect.Effect<void> =>
        Effect.gen(function* () {
          const changed = yield* Ref.modify(authFailureRef, (previous) => {
            if (previous === failed) return [false, previous] as const;
            // Retire the exact prior reading with the auth transition, before
            // any further effect can publish an old result under the new state.
            accountQuota.retireReading();
            return [true, failed] as const;
          });
          if (!changed) {
            return;
          }
          const refreshSnapshot = yield* Ref.get(snapshotRefreshRef);
          if (refreshSnapshot) {
            yield* refreshSnapshot.pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));
          }
        });

      // Only a live discovery in this login, selected environment and CLI version
      // may survive a deadline. A cached provider id cannot establish that scope.
      let loginGeneration = 0;
      let discovery:
        | {
            readonly environment: NodeJS.ProcessEnv;
            readonly version: string | null;
            readonly authenticated: boolean;
            readonly models: ServerProvider["models"];
            readonly native: ReadonlyArray<ClaudeNativeModel> | undefined;
          }
        | undefined;
      const historyRoot = resolveEnvironment.pipe(
        Effect.map((env) => resolveClaudeConfigDirectory(path, env)),
      );
      const nativeHistory = yield* makeNativeHistory({
        driver: DRIVER_KIND,
        instanceId,
        scope: historyRoot.pipe(Effect.map((root) => historyDigest([root]))),
        remove: (target) =>
          Effect.gen(function* () {
            const root = yield* historyRoot;
            if (historyDigest([root]) !== target.scope) return "changed" as const;
            return yield* deleteClaudeHistory({
              root,
              cwd: target.cwd,
              id: target.nativeId,
              project: claudeProjectDirectoryName(path, target.cwd),
            });
          }),
      });
      const adapterOptions = {
        nativeHistory,
        commandCatalogConfigurationKey: savedEntry
          ? claudeCommandsConfigurationKeyFromEnvelope(savedEntry)
          : claudeCommandsConfigurationKey({
              config,
              environment,
              enabled,
            }),
        getNativeVersion: () => observedCliVersion,
        getSubagentConcurrencySupport: () =>
          supportsSubagentConcurrency("claudeAgent", observedCliVersion),
        instanceId,
        environment: effectiveEnvironment,
        resolveEnvironment,
        ...(eventLoggers.native ? { nativeEventLogger: eventLoggers.native } : {}),
        onAuthStatusChanged,
        onCredentialExpiryOwner: credentialExpiry.onOwner,
      };
      const textGeneration = yield* makeClaudeTextGeneration(
        effectiveConfig,
        effectiveEnvironment,
        resolveEnvironment,
      );

      // Per-instance capabilities cache: include the resolved configuration
      // scope in each read key so an unresolved legacy probe cannot hide a later
      // conclusive terminal login behind the capabilities cache.
      const capabilitiesProbeCache = yield* Cache.makeWith(
        (_key: string) =>
          ClaudeProbeEnvironment.pipe(
            Effect.flatMap((environment) => probeClaudeCapabilities(effectiveConfig, environment)),
            Effect.provideService(Path.Path, path),
          ),
        {
          capacity: 1,
          requireServicesAt: "lookup",
          // A cached timeout must not count as another missed deadline.
          timeToLive: (exit) =>
            Exit.isSuccess(exit) && exit.value.kind === "success"
              ? CAPABILITIES_PROBE_TTL
              : Duration.zero,
        },
      );
      const capabilitiesCacheKey = yield* makeClaudeCapabilitiesCacheKey(effectiveConfig);

      const checkProvider = Effect.gen(function* () {
        const generation = loginGeneration;
        const environment = yield* resolveEnvironment;
        let native: ReadonlyArray<ClaudeNativeModel> | undefined;
        const checked = yield* checkClaudeProviderStatus(
          effectiveConfig,
          (_, version) =>
            Cache.get(
              capabilitiesProbeCache,
              `${capabilitiesCacheKey}\0${environment.CLAUDE_CONFIG_DIR ?? "terminal"}\0${version ?? ""}\0${generation}`,
            ).pipe(
              Effect.provideService(ClaudeProbeEnvironment, environment),
              Effect.tap((result) =>
                Effect.sync(() => {
                  if (result.kind === "success") native = result.capabilities.models;
                }),
              ),
            ),
          environment,
          Ref.get(authFailureRef),
        );
        if (generation === loginGeneration) {
          yield* accountQuota.observeAuthentication(checked.auth);
          // A completed handshake can narrow model options even without an
          // account label. Only an authenticated one can survive a deadline.
          if (checked.status === "ready" || (native && checked.status === "warning")) {
            discovery = {
              environment,
              version: checked.version,
              authenticated: checked.auth.status === "authenticated",
              models: checked.models,
              native,
            };
          } else if (
            !isClaudeInitializationTimeout(checked) ||
            discovery?.environment !== environment ||
            !checked.version ||
            discovery.version !== checked.version
          ) {
            discovery = undefined;
          }
        }
        return stampIdentity(checked);
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(Path.Path, path),
      );

      const baseSnapshot = yield* makeManagedServerProvider<ClaudeSettings>({
        maintenanceCapabilities,
        getSettings: Effect.succeed(effectiveConfig),
        streamSettings: Stream.never,
        haveSettingsChanged: () => false,
        initialSnapshot: (settings) =>
          makePendingClaudeProvider(settings).pipe(Effect.map(stampIdentity)),
        checkProvider,
        enrichSnapshot: ({ snapshot, publishSnapshot }) =>
          enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities).pipe(
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
          ),
        refreshInterval: SNAPSHOT_REFRESH_INTERVAL,
        probePolicy: {
          // ProviderRegistry performs the one bounded startup refresh for all
          // instances. The managed provider still owns staggered periodic and
          // explicit manual refreshes after that admission boundary.
          initialRefresh: "external",
          isInconclusiveSnapshot: (snapshot) =>
            discovery?.authenticated === true && isClaudeInitializationTimeout(snapshot),
        },
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: `Failed to build Claude snapshot: ${cause.message ?? String(cause)}`,
              cause,
            }),
        ),
      );

      const adapter = yield* makeClaudeAdapter(effectiveConfig, {
        ...adapterOptions,
        getModelCapabilities: (model) =>
          // Use the very same catalogue as the picker. After the third timeout
          // the managed snapshot drops the retained rows and their native caps.
          baseSnapshot.getCurrentSnapshot!.pipe(
            Effect.map((current) =>
              reconcileClaudeModelCapabilities(
                getClaudeModelCapabilities(model),
                findClaudeNativeModel(
                  discovery?.models === current.models ? discovery.native : undefined,
                  model,
                ),
              ),
            ),
          ),
      });

      const invalidateLocalProbeCaches = Cache.invalidateAll(capabilitiesProbeCache).pipe(
        Effect.andThen(authEnv.resetUnresolved),
      );
      const refreshBaseSnapshot = {
        ...baseSnapshot,
        refresh: invalidateLocalProbeCaches.pipe(Effect.andThen(baseSnapshot.refresh)),
        refreshAfterAccountChange: Effect.sync(() => {
          loginGeneration++;
          discovery = undefined;
        }).pipe(
          Effect.andThen(invalidateLocalProbeCaches),
          Effect.andThen(baseSnapshot.refreshAfterAccountChange ?? baseSnapshot.refresh),
        ),
      };
      const snapshot = credentialExpiry.decorate(refreshBaseSnapshot);
      // An observed auth transition must not reuse an initialization cached
      // before sign-out or recovery. The same existing refresh owns the probe.
      yield* Ref.set(snapshotRefreshRef, snapshot.refreshAfterAccountChange ?? snapshot.refresh);

      const claudeLogin = yield* makeClaudeLogin({
        binaryPath: effectiveConfig.binaryPath,
        resolveLoginEnvironment: authEnv.resolveForLogin,
        spawner,
        fs,
        hasSessions: adapter.listSessions().pipe(Effect.map((sessions) => sessions.length > 0)),
        // The next status probe may be inconclusive. An explicit new login
        // still ends the lifetime of the previous login's native reading.
        onLoginSucceeded: Effect.sync(accountQuota.retireReading).pipe(
          Effect.andThen(Ref.set(authFailureRef, false)),
          Effect.andThen(invalidateLocalProbeCaches),
        ),
        refresh: (snapshot.refreshAfterAccountChange ?? snapshot.refresh).pipe(
          Effect.map((refreshed) => ({
            authenticated: refreshed.auth.status === "authenticated",
          })),
        ),
      });

      return {
        instanceId,
        driverKind: DRIVER_KIND,
        continuationIdentity: {
          ...fallbackContinuationIdentity,
          continuationKey: continuationGroupKey,
        },
        displayName,
        accentColor,
        enabled,
        snapshot,
        nativeHistory,
        adapter: { ...adapter, ...claudeLogin },
        textGeneration,
        readAccountQuota: accountQuota.read,
        streamAccountQuotaUpdates: accountQuota.streamUpdates,
      } satisfies ProviderInstance;
    }),
};
