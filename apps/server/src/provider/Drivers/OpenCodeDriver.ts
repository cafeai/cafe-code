/**
 * OpenCodeDriver — `ProviderDriver` for the OpenCode runtime.
 *
 * Mirrors the Codex / Claude drivers: a plain value whose `create()`
 * bundles `snapshot` / `adapter` / `textGeneration` closures over the
 * per-instance `OpenCodeSettings`.
 *
 * Two instances with different `serverUrl`s therefore talk to independent
 * OpenCode servers; when no `serverUrl` is set, the adapter + text-generation
 * shares spin up their own scoped child processes, and those child
 * processes are released when the registry scope closes.
 *
 * @module provider/Drivers/OpenCodeDriver
 */
// Explicit POSIX/Windows path normalizers keep cross-host native layout checks exact.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { posix as posixPath, win32 as win32Path } from "node:path";
import { OpenCodeSettings, ProviderDriverKind, type ServerProvider } from "@cafecode/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { historyDigest, makeNativeHistory } from "../nativeHistory.ts";
import { deleteOpenCodeHistory } from "../openCodeNativeHistory.ts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/unstable/http";
import { ChildProcessSpawner } from "effect/unstable/process";

import { makeOpenCodeTextGeneration } from "../../textGeneration/OpenCodeTextGeneration.ts";
import { ServerConfig } from "../../config.ts";
import { ProviderDriverError } from "../Errors.ts";
import { makeOpenCodeAdapter } from "../Layers/OpenCodeAdapter.ts";
import {
  checkOpenCodeProviderStatus,
  makePendingOpenCodeProvider,
} from "../Layers/OpenCodeProvider.ts";
import { ProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import { makeManagedServerProvider } from "../makeManagedServerProvider.ts";
import { OpenCodeRuntime } from "../opencodeRuntime.ts";
import {
  parseOpenCodeMajorVersion,
  resolveOpenCodeProtocolForVersion,
} from "../opencodeV2Client.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "../ProviderDriver.ts";
import type { ServerProviderDraft } from "../providerSnapshot.ts";
import { mergeProviderInstanceEnvironment } from "../ProviderInstanceEnvironment.ts";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeManualOnlyProviderMaintenanceCapabilities,
  makePackageManagedProviderMaintenanceResolver,
  normalizeCommandPath,
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilitiesResolver,
  type ProviderMaintenanceCapabilityResolutionOptions,
} from "../providerMaintenance.ts";
import {
  resolveManagedProvidersRoot,
  resolveProviderRuntimeEnvironment,
} from "../managedProviderRuntime.ts";
const decodeOpenCodeSettings = Schema.decodeSync(OpenCodeSettings);

const DRIVER_KIND = ProviderDriverKind.make("opencode");
const SNAPSHOT_REFRESH_INTERVAL = Duration.minutes(5);

const OPENCODE_NATIVE_WINDOWS_PATH_PATTERN =
  /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+\/)(?:.+\/)?\.opencode\/bin\/opencode\.exe$/u;
const OPENCODE_NATIVE_POSIX_PATH_PATTERN = /^\/(?:.+\/)?\.opencode\/bin\/opencode$/u;
const OPENCODE_HOMEBREW_CELLAR_PATTERN = /\/cellar\/(opencode(?:-v2|-beta)?)\/([^/]+)\//u;

function isOpenCodeNativeCommandPath(
  commandPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (
    commandPath.length === 0 ||
    commandPath.includes("\u0000") ||
    commandPath.includes("\r") ||
    commandPath.includes("\n")
  ) {
    return false;
  }
  const canonical =
    platform === "win32" ? win32Path.normalize(commandPath) : posixPath.normalize(commandPath);
  const normalized = normalizeCommandPath(canonical);
  if (normalized.includes("/node_modules/")) {
    return false;
  }
  return platform === "win32"
    ? OPENCODE_NATIVE_WINDOWS_PATH_PATTERN.test(normalized)
    : OPENCODE_NATIVE_POSIX_PATH_PATTERN.test(normalized);
}

const OPENCODE_ENTRY_POINTS = [
  "bin/opencode",
  "bin/opencode.js",
  "bin/opencode.mjs",
  "bin/opencode.cjs",
  "bin/opencode.exe",
] as const;

const OPENCODE_NATIVE_UPDATE = {
  executable: "opencode",
  args: ["upgrade"],
  lockKey: "opencode-native",
  isCommandPath: isOpenCodeNativeCommandPath,
} as const;

const UPDATE_DEFINITION = {
  provider: DRIVER_KIND,
  npmPackageName: "opencode-ai",
  binaryNames: ["opencode"],
  packageEntryPoints: OPENCODE_ENTRY_POINTS,
  homebrewFormula: "anomalyco/tap/opencode",
  nativeUpdate: OPENCODE_NATIVE_UPDATE,
} as const;
const UPDATE_V1 = makePackageManagedProviderMaintenanceResolver(UPDATE_DEFINITION);

const UPDATE_V2 = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: "@opencode/cli",
  binaryNames: ["opencode", "opencode2"],
  packageEntryPoints: OPENCODE_ENTRY_POINTS,
  homebrewFormula: "opencode",
  nativeUpdate: OPENCODE_NATIVE_UPDATE,
});

const UPDATE_V2_BREW_TAP = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: "@opencode/cli",
  binaryNames: ["opencode", "opencode2"],
  packageEntryPoints: OPENCODE_ENTRY_POINTS,
  homebrewFormula: "anomalyco/tap/opencode-v2",
  nativeUpdate: OPENCODE_NATIVE_UPDATE,
});

const UPDATE_V2_BREW_BETA = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: "@opencode/cli",
  binaryNames: ["opencode", "opencode2"],
  packageEntryPoints: OPENCODE_ENTRY_POINTS,
  homebrewFormula: "anomalyco/tap/opencode-beta",
  nativeUpdate: OPENCODE_NATIVE_UPDATE,
});

function selectHomebrewCellarResolver(
  options?: ProviderMaintenanceCapabilityResolutionOptions,
  observedVersion?: string | null,
): ProviderMaintenanceCapabilitiesResolver | null {
  const candidates = [options?.realCommandPath, options?.binaryPath].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  for (const candidate of candidates) {
    const match = OPENCODE_HOMEBREW_CELLAR_PATTERN.exec(normalizeCommandPath(candidate));
    if (!match) continue;
    const formula = match[1];
    const cellarVersion = match[2];
    if (formula === "opencode-v2") return UPDATE_V2_BREW_TAP;
    if (formula === "opencode-beta") return UPDATE_V2_BREW_BETA;
    const cellarMajor =
      parseOpenCodeMajorVersion(cellarVersion?.replace(/_\d+$/u, "")) ??
      parseOpenCodeMajorVersion(observedVersion);
    if (cellarMajor !== null) {
      return cellarMajor >= 2 ? UPDATE_V2 : UPDATE_V1;
    }
  }
  return null;
}

export function resolveOpenCodeMaintenanceCapabilities(
  options?: ProviderMaintenanceCapabilityResolutionOptions & {
    readonly observedVersion?: string | null;
  },
): ProviderMaintenanceCapabilities {
  const observedMajor = parseOpenCodeMajorVersion(options?.observedVersion);
  const cellarResolver = selectHomebrewCellarResolver(options, options?.observedVersion);
  if (cellarResolver) {
    return cellarResolver.resolve(options);
  }
  const preferV2 = observedMajor !== null && observedMajor >= 2;
  const primary = preferV2 ? UPDATE_V2 : UPDATE_V1;
  const secondary = preferV2 ? UPDATE_V1 : UPDATE_V2;
  const primaryResult = primary.resolve(options);
  if (primaryResult.update !== null) {
    return primaryResult;
  }
  const secondaryResult = secondary.resolve(options);
  if (secondaryResult.update !== null) {
    return secondaryResult;
  }
  return primaryResult;
}

function makeOpenCodeMaintenanceResolver(
  observedVersion?: string | null,
): ProviderMaintenanceCapabilitiesResolver {
  return {
    resolve: (options) =>
      resolveOpenCodeMaintenanceCapabilities({
        ...options,
        ...(observedVersion !== undefined ? { observedVersion } : {}),
      }),
  };
}

export type OpenCodeDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | OpenCodeRuntime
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
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

export const OpenCodeDriver: ProviderDriver<OpenCodeSettings, OpenCodeDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "OpenCode",
    supportsMultipleInstances: true,
  },
  configSchema: OpenCodeSettings,
  defaultConfig: (): OpenCodeSettings => decodeOpenCodeSettings({}),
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
      const openCodeRuntime = yield* OpenCodeRuntime;
      const serverConfig = yield* ServerConfig;
      const httpClient = yield* HttpClient.HttpClient;
      const eventLoggers = yield* ProviderEventLoggers;
      const processEnv = processEnvironment ?? mergeProviderInstanceEnvironment(environment);
      const continuationIdentity = defaultProviderContinuationIdentity({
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
      } satisfies OpenCodeSettings;
      const effectiveEnv = runtime.env;
      const stampIdentity = (snapshot: ServerProviderDraft): ServerProvider => ({
        ...withInstanceIdentity({
          instanceId,
          displayName,
          accentColor,
          continuationGroupKey: continuationIdentity.continuationKey,
        })(snapshot),
        runtimeSource: effectiveConfig.runtimeSource,
      });
      const fileSystem = yield* FileSystem.FileSystem;
      const isExternalServer = effectiveConfig.serverUrl.trim().length > 0;
      const resolveMaintenance = (observedVersion?: string | null) => {
        if (isExternalServer) {
          const major = parseOpenCodeMajorVersion(observedVersion);
          return Effect.succeed(
            makeManualOnlyProviderMaintenanceCapabilities({
              provider: DRIVER_KIND,
              packageName: major !== null && major >= 2 ? "@opencode/cli" : "opencode-ai",
            }),
          );
        }
        if (effectiveConfig.runtimeSource !== "system") {
          return Effect.succeed(runtime.maintenanceCapabilities);
        }
        return resolveProviderMaintenanceCapabilitiesEffect(
          makeOpenCodeMaintenanceResolver(observedVersion),
          {
            binaryPath: effectiveConfig.binaryPath,
            env: effectiveEnv,
          },
        ).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
      };

      let currentMaintenanceCapabilities = yield* resolveMaintenance();
      let observedVersion: string | null = null;
      let resolvedMajor: number | null = null;

      const nativeHistory = yield* makeNativeHistory({
        driver: DRIVER_KIND,
        instanceId,
        remote: isExternalServer,
        descendants: false,
        validId: (id) => /^ses_[A-Za-z0-9]{8,128}$/.test(id),
        scope: Effect.succeed(
          historyDigest([
            config.serverUrl,
            config.serverPassword,
            processEnv.HOME,
            processEnv.USERPROFILE,
            processEnv.XDG_DATA_HOME,
            processEnv.OPENCODE_DB,
            config.binaryPath,
          ]),
        ),
        remove: (target) =>
          deleteOpenCodeHistory(
            openCodeRuntime,
            effectiveConfig,
            effectiveEnv,
            observedVersion ? resolveOpenCodeProtocolForVersion(observedVersion) : undefined,
            target,
          ),
      });
      const adapter = yield* makeOpenCodeAdapter(effectiveConfig, {
        nativeHistory,
        instanceId,
        environment: effectiveEnv,
        getProtocol: () =>
          observedVersion ? resolveOpenCodeProtocolForVersion(observedVersion) : undefined,
        ...(eventLoggers.native ? { nativeEventLogger: eventLoggers.native } : {}),
      });
      const textGeneration = yield* makeOpenCodeTextGeneration(effectiveConfig, effectiveEnv, {
        getProtocol: () =>
          observedVersion ? resolveOpenCodeProtocolForVersion(observedVersion) : undefined,
      });

      const checkProvider = checkOpenCodeProviderStatus(
        effectiveConfig,
        serverConfig.cwd,
        effectiveEnv,
      ).pipe(
        Effect.map(stampIdentity),
        Effect.tap((checked) => {
          observedVersion = checked.version;
          const nextMajor = parseOpenCodeMajorVersion(checked.version);
          if (nextMajor === null || nextMajor === resolvedMajor) {
            return Effect.void;
          }
          return resolveMaintenance(checked.version).pipe(
            Effect.tap((nextCapabilities) =>
              Effect.sync(() => {
                resolvedMajor = nextMajor;
                currentMaintenanceCapabilities = nextCapabilities;
              }),
            ),
          );
        }),
        Effect.provideService(OpenCodeRuntime, openCodeRuntime),
      );

      const baseSnapshot = yield* makeManagedServerProvider<OpenCodeSettings>({
        maintenanceCapabilities: currentMaintenanceCapabilities,
        getSettings: Effect.succeed(effectiveConfig),
        streamSettings: Stream.never,
        haveSettingsChanged: () => false,
        initialSnapshot: (settings) =>
          makePendingOpenCodeProvider(settings).pipe(Effect.map(stampIdentity)),
        checkProvider,
        enrichSnapshot: ({ snapshot, publishSnapshot }) =>
          enrichProviderSnapshotWithVersionAdvisory(snapshot, currentMaintenanceCapabilities).pipe(
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
          ),
        // Keep initial runtime discovery in the registry’s bounded startup queue.
        probePolicy: { initialRefresh: "external" },
        refreshInterval: SNAPSHOT_REFRESH_INTERVAL,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: `Failed to build OpenCode snapshot: ${cause.message ?? String(cause)}`,
              cause,
            }),
        ),
      );
      const snapshot = {
        ...baseSnapshot,
        get maintenanceCapabilities() {
          return currentMaintenanceCapabilities;
        },
      };

      return {
        instanceId,
        driverKind: DRIVER_KIND,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot,
        nativeHistory,
        adapter,
        textGeneration,
      } satisfies ProviderInstance;
    }),
};
