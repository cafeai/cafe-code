/**
 * CodexDriver — first concrete `ProviderDriver` in the new per-instance model.
 *
 * A driver is a plain value (not a Context.Service) whose `create()` returns
 * one `ProviderInstance` bundling:
 *   - `snapshot`   — the live `ServerProviderShape` for this instance;
 *   - `adapter`    — the Codex session/turn/approval runtime;
 *   - `textGeneration` — commit/PR/branch/title generation via `codex exec`.
 *
 * Each call to `create()` captures the `codexConfig` argument in closures
 * owned by the returned instance. Two instances created with different
 * `homePath`s (e.g. `codex_personal` + `codex_work`) therefore run with
 * independent Codex app-server processes and `CODEX_HOME` environments.
 * Auth overlays deliberately share their source home's rollouts and default
 * SQLite history index while keeping their credential files private.
 *
 * Resource lifecycle: `create()` runs in a scope handed in by the registry.
 * Closing that scope releases the adapter's child processes, the managed
 * snapshot's refresh fibre, and the text-generation binaries' transient
 * scratch files. The registry uses this to tear down an instance when its
 * `providerInstances` entry disappears or its config changes.
 *
 * @module provider/Drivers/CodexDriver
 */
import {
  CodexSettings,
  ProviderUsageResetError,
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderProbePhaseDiagnostics,
} from "@cafecode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { historyDigest, makeNativeHistory } from "../nativeHistory.ts";
import { deleteCodexHistory } from "../Layers/CodexSessionRuntime.ts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import * as Ref from "effect/Ref";
import { HttpClient } from "effect/unstable/http";
import { ChildProcessSpawner } from "effect/unstable/process";

import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import { ServerConfig } from "../../config.ts";
import { ProviderDriverError } from "../Errors.ts";
import { runCodexUsageReset } from "../CodexAccountUsageReset.ts";
import type { ProviderUsageResetOperation } from "../ProviderUsageReset.ts";
import { makeCodexAdapter } from "../Layers/CodexAdapter.ts";
import {
  checkCodexCliProviderStatus,
  isCodexCliLoginStatusProbeInconclusive,
  makePendingCodexProvider,
  readCodexAccountRateLimits,
  readCodexCredentialIdentity,
  readCodexAppServerModels,
  withCodexMetadataClient,
} from "../Layers/CodexProvider.ts";
import { requestCodexSkills } from "../codexSkills.ts";
import { makeCodexLogin, supportsCodexDeviceCodeLogin } from "../codexLogin.ts";
import { makeCodexAuthenticationState, withCodexSignInRequired } from "../codexAuthentication.ts";
import type * as CodexClient from "effect-codex-app-server/client";
import { launchBrowser } from "../../process/externalLauncher.ts";
import { ProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import { makeManagedServerProvider } from "../makeManagedServerProvider.ts";
import type { ProviderDriver, ProviderInstance } from "../ProviderDriver.ts";
import type { ServerProviderDraft } from "../providerSnapshot.ts";
import { supportsSubagentConcurrency } from "./SubagentConcurrency.ts";
import {
  supportsCodexContextWindow,
  supportsCodexPostTurnCompaction,
} from "./CodexContextWindow.ts";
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
import {
  codexContinuationIdentity,
  codexLoginHomePath,
  describeCodexSqliteHomeEnvironment,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
  withCodexHomeLayoutEnvironment,
} from "./CodexHomeLayout.ts";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DRIVER_KIND = ProviderDriverKind.make("codex");
// Periodically refresh installation/authentication truth without using the
// heavy app-server metadata path. Full refreshes are single-flight, while
// terminal-turn usage updates below use only the redacted HTTP request, so
// neither path creates hidden Codex app-server sessions or repeated CLI probe
// queues.
const PERIODIC_SNAPSHOT_REFRESH_INTERVAL = Duration.minutes(5);
// Picker-open refreshes are user-facing and opportunistic. Keep their
// disposable app-server lifetime bounded independently of the long-lived turn
// runtime; timeout preserves the last known-good catalogue.
const CODEX_MODEL_LIST_REFRESH_TIMEOUT = Duration.seconds(15);
const UPDATE_DEFINITION = {
  provider: DRIVER_KIND,
  npmPackageName: "@openai/codex",
  binaryNames: ["codex"],
  packageEntryPoints: ["bin/codex.js", "bin/codex.mjs", "bin/codex.cjs", "bin/codex.exe"],
  homebrewFormula: "codex",
  nativeUpdate: null,
} as const;
const UPDATE = makePackageManagedProviderMaintenanceResolver(UPDATE_DEFINITION);
const DEFAULT_SHADOW_HOME_ROOT = "~/.cafe-code/codex-homes";

/**
 * Services the driver needs to materialize an instance. Surfaced as the
 * driver's `R` so the registry layer aggregates these across every
 * registered driver and the runtime satisfies them once.
 */
export type CodexDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderEventLoggers
  | ServerConfig;

/**
 * Stamp instance identity onto a `ServerProvider` snapshot produced by the
 * driver-kind-only codex helpers. Once `buildServerProvider` in
 * `providerSnapshot.ts` is widened to accept `instanceId`/`driver`, this
 * wrapper disappears.
 */
const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
    readonly authActions: ServerProvider["authActions"] | undefined;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    ...(input.authActions ? { authActions: input.authActions } : {}),
    continuation: { groupKey: input.continuationGroupKey },
    runtimeCapabilities: {
      ...snapshot.runtimeCapabilities,
      liveSteer: "supported",
      threadGoals: "supported",
      subagentConcurrency: supportsSubagentConcurrency("codex", snapshot.version),
      codexContextWindow: supportsCodexContextWindow(snapshot.version),
      // Both this build's paired-request implementation and the configured
      // native runtime are required. A legacy daemon's context-only bit cannot
      // establish that a new opening will apply the companion policy.
      codexContextCompaction: supportsCodexContextWindow(snapshot.version),
      codexPostTurnCompaction: supportsCodexPostTurnCompaction(snapshot.version),
      // This Cafe owner supports a separately fenced unchanged-policy
      // continuation. It must not upgrade the native version qualification.
      subagentPolicyContinuation: true,
    },
  });

function sanitizeShadowHomeSegment(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "");
  return sanitized.length > 0 ? sanitized : "codex";
}

export function withDefaultCodexShadowHome(input: {
  readonly instanceId: ProviderInstance["instanceId"];
  readonly config: CodexSettings;
}): CodexSettings {
  if (input.config.homePath.trim().length > 0 || input.config.shadowHomePath.trim().length > 0) {
    return input.config;
  }

  return {
    ...input.config,
    shadowHomePath: `${DEFAULT_SHADOW_HOME_ROOT}/${sanitizeShadowHomeSegment(String(input.instanceId))}`,
  };
}

export const CodexDriver: ProviderDriver<CodexSettings, CodexDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Codex",
    supportsMultipleInstances: true,
  },
  configSchema: CodexSettings,
  defaultConfig: (): CodexSettings => decodeCodexSettings({}),
  create: ({
    instanceId,
    displayName,
    accentColor,
    environment,
    processEnvironment,
    enabled,
    config,
  }) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const httpClient = yield* HttpClient.HttpClient;
      const eventLoggers = yield* ProviderEventLoggers;
      const serverConfig = yield* ServerConfig;
      const processEnv = processEnvironment ?? mergeProviderInstanceEnvironment(environment);
      const layoutConfig = withDefaultCodexShadowHome({ instanceId, config });
      const homeLayout = yield* resolveCodexHomeLayout(layoutConfig);
      // A default Cafe-created shadow overlays the user's normal ~/.codex auth
      // so CLI re-login repairs Cafe automatically. An explicit shadow-only
      // instance is different: users configure those paths to hold separate
      // Codex accounts, so its own auth.json is the source of truth.
      const authSource =
        config.homePath.trim().length === 0 && config.shadowHomePath.trim().length > 0
          ? "shadow"
          : "shared";
      const shadowHomeOptions = { authSource, cafeOwnedHome: layoutConfig !== config } as const;
      const continuationIdentity = codexContinuationIdentity(homeLayout);
      let observedCliVersion: string | null = null;
      const stampInstanceIdentity = withInstanceIdentity({
        instanceId,
        displayName,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
        authActions: { login: true },
      });
      const stampIdentity = (snapshot: ServerProviderDraft): ServerProvider => {
        observedCliVersion = snapshot.version;
        const stamped = stampInstanceIdentity(snapshot);
        return {
          ...stamped,
          runtimeSource: layoutConfig.runtimeSource,
          authActions: {
            login: true,
            deviceCodeLogin: supportsCodexDeviceCodeLogin(snapshot.version),
          },
        };
      };
      if (enabled) {
        yield* materializeCodexShadowHome(homeLayout, shadowHomeOptions).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderDriverError({
                driver: DRIVER_KIND,
                instanceId,
                detail: cause.message,
                cause,
              }),
          ),
        );
      }
      yield* Effect.logInfo("codex.home.layout", {
        instanceId,
        mode: homeLayout.mode,
        sharedHomePath: homeLayout.sharedHomePath,
        effectiveHomePath: homeLayout.effectiveHomePath ?? null,
        defaultShadowHomeApplied: layoutConfig !== config,
        authSource,
        sqliteHomeEnvironment: describeCodexSqliteHomeEnvironment(homeLayout, processEnv),
      });
      const managedProvidersRoot = resolveManagedProvidersRoot({
        configuredBaseDir: serverConfig.configuredBaseDir,
        baseDir: serverConfig.baseDir,
        env: processEnv,
      });
      const runtime = resolveProviderRuntimeEnvironment({
        provider: DRIVER_KIND,
        runtimeSource: layoutConfig.runtimeSource,
        systemBinaryPath: layoutConfig.binaryPath,
        packageMaintenance: UPDATE_DEFINITION,
        baseEnv: processEnv,
        managedProvidersRoot,
      });
      const effectiveConfig = {
        ...layoutConfig,
        enabled,
        binaryPath: runtime.binaryPath,
        homePath: homeLayout.effectiveHomePath ?? "",
      } satisfies CodexSettings;
      // One environment owns every process launched by this instance: live
      // sessions, bounded history/model reads, health probes, and generation
      // helpers must agree on the SQLite index for their shared rollouts.
      const effectiveEnvironment = withCodexHomeLayoutEnvironment(homeLayout, runtime.env);
      const maintenanceCapabilities =
        effectiveConfig.runtimeSource === "bundled" || effectiveConfig.runtimeSource === "managed"
          ? runtime.maintenanceCapabilities
          : yield* resolveProviderMaintenanceCapabilitiesEffect(UPDATE, {
              binaryPath: effectiveConfig.binaryPath,
              env: effectiveEnvironment,
            });
      const refreshCodexShadowHome = materializeCodexShadowHome(homeLayout, shadowHomeOptions).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );

      // `makeCodexAdapter` and `makeCodexTextGeneration` have `never` error
      // channels at construction time — their failure modes are all on the
      // per-operation closures they return. No `mapError` wrapper is needed
      // here; the registry only has to worry about snapshot-build and
      // spawner-availability failures surfaced from the status probe below.
      const readCredentialIdentity = readCodexCredentialIdentity(
        effectiveConfig,
        effectiveEnvironment,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      const authentication = makeCodexAuthenticationState(readCredentialIdentity);
      const snapshotRefreshRef = yield* Ref.make<Effect.Effect<unknown> | undefined>(undefined);
      const instanceScope = yield* Effect.scope;
      const refreshAfterAuthChange = Effect.gen(function* () {
        const refresh = yield* Ref.get(snapshotRefreshRef);
        if (refresh)
          yield* refresh.pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(instanceScope));
      });
      const observeUsageAuthentication = (identity: string) =>
        authentication
          .reject(identity)
          .pipe(Effect.flatMap((changed) => (changed ? refreshAfterAuthChange : Effect.void)));
      const nativeHistory = yield* makeNativeHistory({
        driver: DRIVER_KIND,
        instanceId,
        scope: Effect.succeed(
          historyDigest([
            homeLayout.sharedHomePath,
            effectiveConfig.homePath,
            effectiveEnvironment.CODEX_SQLITE_HOME,
          ]),
        ),
        remove: ({ nativeId }) =>
          deleteCodexHistory({
            threadId: nativeId,
            binaryPath: effectiveConfig.binaryPath,
            cwd: serverConfig.stateDir,
            env: {
              ...effectiveEnvironment,
              ...(effectiveConfig.homePath ? { CODEX_HOME: effectiveConfig.homePath } : {}),
            },
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      });
      const adapter = yield* makeCodexAdapter(effectiveConfig, {
        nativeHistory,
        captureAuthenticationObserver: authentication.capture.pipe(
          Effect.map(
            (observe) => (authenticated: boolean) =>
              observe(authenticated).pipe(
                Effect.flatMap((changed) => (changed ? refreshAfterAuthChange : Effect.void)),
              ),
          ),
        ),
        getModels: () => snapshot.getSnapshot.pipe(Effect.map((value) => value.models)),
        refreshModels: () =>
          (snapshot.refreshModels ?? snapshot.getSnapshot).pipe(
            Effect.map((value) => value.models),
          ),
        getSubagentConcurrencySupport: () =>
          supportsSubagentConcurrency("codex", observedCliVersion),
        getCodexContextWindowSupport: () => supportsCodexContextWindow(observedCliVersion),
        getCodexPostTurnCompactionSupport: () =>
          supportsCodexPostTurnCompaction(observedCliVersion),
        instanceId,
        environment: effectiveEnvironment,
        prepareRuntimeHome: refreshCodexShadowHome,
        ...(eventLoggers.native ? { nativeEventLogger: eventLoggers.native } : {}),
      });
      const textGeneration = yield* makeCodexTextGeneration(effectiveConfig, effectiveEnvironment, {
        instanceId,
        getModels: () => snapshot.getSnapshot.pipe(Effect.map((value) => value.models)),
      });

      // Build a managed snapshot whose settings never change — mutations come
      // in as instance rebuilds from the registry rather than in-place
      // updates. The snapshot health check intentionally mirrors upstream
      // Codex CLI's cheap `codex --version` + `codex login status` path.
      // Starting `codex app-server` just to draw the provider badge can run
      // model/skill metadata requests and block for long enough to show a
      // false "provider unavailable" warning before the user has sent a
      // message. Real sessions still use the app-server lifecycle below.
      const checkProvider = Effect.gen(function* () {
        if (!effectiveConfig.enabled) {
          const checked = yield* checkCodexCliProviderStatus(
            effectiveConfig,
            effectiveEnvironment,
            (identity) => authentication.reject(identity).pipe(Effect.asVoid),
          );
          return stampIdentity(checked);
        }
        const prepareStartedAtMs = yield* Clock.currentTimeMillis;
        let prepareOutcome: ServerProviderProbePhaseDiagnostics["outcome"] = "success";
        yield* refreshCodexShadowHome.pipe(
          Effect.catch((cause) => {
            prepareOutcome = "error";
            return Effect.logWarning("codex.home.authRefreshBeforeStatusFailed", {
              instanceId,
              detail: cause.message,
            });
          }),
        );
        const prepareFinishedAtMs = yield* Clock.currentTimeMillis;
        const checked = yield* checkCodexCliProviderStatus(
          effectiveConfig,
          effectiveEnvironment,
          (identity) => authentication.reject(identity).pipe(Effect.asVoid),
        );
        const result = stampIdentity({
          ...checked,
          probePhases: [
            {
              phase: "prepare-runtime-home",
              outcome: prepareOutcome,
              durationMs: Math.max(0, Math.floor(prepareFinishedAtMs - prepareStartedAtMs)),
            },
            ...(checked.probePhases ?? []),
          ],
        });
        return result.enabled && result.installed && (yield* authentication.isRejected)
          ? withCodexSignInRequired(result)
          : result;
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      const snapshot = yield* makeManagedServerProvider<CodexSettings>({
        maintenanceCapabilities,
        getSettings: Effect.succeed(effectiveConfig),
        streamSettings: Stream.never,
        haveSettingsChanged: () => false,
        initialSnapshot: (settings) =>
          makePendingCodexProvider(settings).pipe(Effect.map(stampIdentity)),
        checkProvider,
        // Prompt sends need fresh rate-limit metadata, not another pair of
        // `codex --version` / `codex login status` subprocesses. Upstream
        // Codex obtains this data from BackendClient's account usage request;
        // use the same bounded, redacted HTTP path against the effective
        // shadow home and leave full health/auth checks on the five-minute and
        // explicit manual-refresh paths.
        refreshAccountUsage: ({ settings, snapshot }) => {
          if (
            !settings.enabled ||
            snapshot.auth.status !== "authenticated" ||
            snapshot.auth.type !== "chatgpt"
          ) {
            return Effect.succeed(undefined);
          }
          return refreshCodexShadowHome.pipe(
            Effect.catch((cause) =>
              Effect.logWarning("codex.home.authRefreshBeforeUsageFailed", {
                instanceId,
                detail: cause.message,
              }),
            ),
            Effect.andThen(DateTime.now),
            Effect.map(DateTime.formatIso),
            Effect.flatMap((checkedAt) =>
              readCodexAccountRateLimits(
                settings,
                effectiveEnvironment,
                checkedAt,
                observeUsageAuthentication,
              ),
            ),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
        },
        refreshModels: ({ settings, snapshot }) => {
          if (!settings.enabled || snapshot.auth.status !== "authenticated") {
            return Effect.succeed(undefined);
          }

          return refreshCodexShadowHome.pipe(
            Effect.catch(() =>
              // Shadow-home diagnostics can include credential paths. Keep
              // this picker-triggered warning fixed and instance-scoped.
              Effect.logWarning("codex.home.refreshBeforeModelListFailed", { instanceId }),
            ),
            Effect.andThen(
              readCodexAppServerModels({
                binaryPath: settings.binaryPath,
                homePath: settings.homePath,
                cwd: serverConfig.stateDir,
                customModels: settings.customModels,
                environment: effectiveEnvironment,
              }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.scoped,
                Effect.timeoutOption(CODEX_MODEL_LIST_REFRESH_TIMEOUT),
                Effect.map((result) => (result._tag === "Some" ? result.value : undefined)),
              ),
            ),
            Effect.catchCause((cause) => {
              // Rebuild/shutdown interrupts the old provider scope. Preserve
              // that control signal so its detached single-flight cannot
              // publish or synchronize a stale catalogue into the replacement
              // instance. Ordinary provider failures remain inconclusive.
              if (Cause.hasInterrupts(cause)) {
                return Effect.interrupt;
              }
              // Provider errors can contain command lines or private home
              // paths. The UI keeps stale models, so diagnostics only need a
              // bounded phase marker rather than the raw cause.
              return Effect.logWarning("codex.modelListRefreshFailed", { instanceId }).pipe(
                Effect.as(undefined),
              );
            }),
          );
        },
        enrichSnapshot: ({ snapshot, publishSnapshot }) =>
          enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities).pipe(
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
          ),
        refreshInterval: PERIODIC_SNAPSHOT_REFRESH_INTERVAL,
        probePolicy: {
          // ProviderRegistry owns bounded initial admission across every
          // configured provider. Avoid a second unbounded startup fiber here.
          initialRefresh: "external",
          // An isolated bounded `codex login status` timeout is not evidence
          // that an already-authenticated session became unhealthy. Retain
          // known-good state twice, then surface the third consecutive timeout
          // so a persistently wedged CLI remains visible and diagnosable.
          isInconclusiveSnapshot: isCodexCliLoginStatusProbeInconclusive,
          inconclusiveFailureThreshold: 3,
        },
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: `Failed to build Codex snapshot: ${cause.message ?? String(cause)}`,
              cause,
            }),
        ),
      );

      yield* Ref.set(snapshotRefreshRef, snapshot.refreshAfterAccountChange ?? snapshot.refresh);
      const skillReadPermit = yield* Semaphore.make(1);
      const login = yield* makeCodexLogin({
        supportsDeviceCode: () => supportsCodexDeviceCodeLogin(observedCliVersion),
        // Keep the selected operation's actual error channel generic across
        // this disposable metadata owner instead of widening it to unknown.
        withClient: <OperationError>(
          use: (
            client: CodexClient.CodexAppServerClientShape,
          ) => Effect.Effect<void, OperationError>,
          onTermination: Effect.Effect<void>,
        ) =>
          withCodexMetadataClient(
            {
              binaryPath: effectiveConfig.binaryPath,
              // Default overlays refresh from the shared source. Signing into the
              // overlay would lose the new credentials on the next status probe.
              homePath: codexLoginHomePath(homeLayout, authSource),
              cwd: serverConfig.stateDir,
              environment: effectiveEnvironment,
              onTermination: () => onTermination,
            },
            use,
          ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        hasSessions: adapter.listSessions().pipe(Effect.map((sessions) => sessions.length > 0)),
        requiresReauthentication: authentication.isRejectedIn(
          readCodexCredentialIdentity(
            { ...effectiveConfig, homePath: codexLoginHomePath(homeLayout, authSource) },
            effectiveEnvironment,
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          ),
        ),
        refresh: snapshot.refreshAfterAccountChange ?? snapshot.refresh,
        openUrl: (url) =>
          launchBrowser(url).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ),
      });
      const discoverSkills: NonNullable<ProviderInstance["discoverSkills"]> = (cwd) =>
        Effect.gen(function* () {
          const current = yield* snapshot.getSnapshot;
          if (!enabled || !current.enabled || current.auth.status !== "authenticated") {
            return { status: "disabled" as const, skills: [] };
          }
          return yield* skillReadPermit
            .withPermit(
              refreshCodexShadowHome.pipe(
                Effect.andThen(
                  withCodexMetadataClient(
                    {
                      binaryPath: effectiveConfig.binaryPath,
                      homePath: effectiveConfig.homePath,
                      // Process cwd remains backend-owned; only skills/list receives
                      // the exact authorized project's cwd. No thread/model starts.
                      cwd: serverConfig.stateDir,
                      environment: effectiveEnvironment,
                    },
                    (client) => requestCodexSkills(client, cwd),
                  ),
                ),
              ),
            )
            .pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.scoped,
              Effect.timeout(Duration.seconds(15)),
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.interrupt
                  : Effect.succeed({ status: "unavailable" as const, skills: [] }),
              ),
            );
        });

      return {
        instanceId,
        driverKind: DRIVER_KIND,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot,
        nativeHistory,
        adapter: { ...adapter, ...login },
        textGeneration,
        discoverSkills,
        // The provider daemon owns live sessions and detects native refusals in
        // its own driver instance, but Settings reads this (backend) instance.
        // Bind the forwarded refusal to the credentials present right now; a
        // later login writes different bytes and therefore a new revision.
        observeAuthenticationRefusal: readCredentialIdentity.pipe(
          Effect.flatMap((identity) =>
            identity === undefined ? Effect.void : observeUsageAuthentication(identity),
          ),
        ),
        usageReset: {
          run: (operation: ProviderUsageResetOperation) =>
            !enabled
              ? Effect.fail(
                  new ProviderUsageResetError({
                    message: "Codex is disabled in Cafe Code settings.",
                  }),
                )
              : refreshCodexShadowHome.pipe(
                  Effect.andThen(
                    runCodexUsageReset({
                      settings: effectiveConfig,
                      environment: effectiveEnvironment,
                      cwd: serverConfig.stateDir,
                      operation,
                    }),
                  ),
                  Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                  Effect.scoped,
                  Effect.timeout(Duration.seconds(20)),
                  Effect.mapError(
                    () =>
                      new ProviderUsageResetError({
                        message:
                          operation.action === "preview"
                            ? "Could not check Codex resets. Check authentication and update Codex, then try again."
                            : "Could not confirm the reset result. Retry this same reset to check it safely.",
                      }),
                  ),
                  Effect.tap((result) =>
                    result.rateLimits && snapshot.setAccountUsage
                      ? snapshot.setAccountUsage(result.rateLimits)
                      : Effect.void,
                  ),
                ),
        },
      } satisfies ProviderInstance;
    }),
};
