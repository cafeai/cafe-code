import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ServerProviderInstallError,
  ServerProviderUpdateError,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderInstallDiagnostics,
  type ServerProviderInstallPhase,
  type ServerProviderInstallState,
  type ServerProviderUpdatedPayload,
  type ServerProviderUpdateState,
  type ServerProviderUpdateDiagnostics,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@cafecode/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/unstable/http";
import { ChildProcessSpawner } from "effect/unstable/process";
import { compareSemverVersions, parseSemver } from "@cafecode/shared/semver";

import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { makeWindowsSafeCommand } from "./windowsCommand.ts";
import { ProviderRegistry } from "./Services/ProviderRegistry.ts";
import { ProviderInstanceRegistryMutator } from "./Services/ProviderInstanceRegistryMutator.ts";
import { deriveProviderInstanceConfigMap } from "./Layers/ProviderInstanceRegistryHydration.ts";
import { prepareCodexProviderUpdate } from "./codexUpdatePreflight.ts";
import { makeProviderMaintenanceCommandCoordinator } from "./providerMaintenanceCommandCoordinator.ts";
import {
  installManagedProvider,
  ManagedProviderInstallError,
  resolveProviderInstallCapabilities,
} from "./managedProviderInstaller.ts";
import { resolveManagedProvidersRoot } from "./managedProviderRuntime.ts";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  getProviderMaintenanceExecutionBinding,
  normalizePathForComparison,
} from "./providerMaintenance.ts";
import type { ProviderMaintenanceCapabilities } from "./providerMaintenance.ts";
import { collectUint8StreamText } from "../stream/collectUint8StreamText.ts";
const isServerProviderUpdateError = Schema.is(ServerProviderUpdateError);
const isServerProviderInstallError = Schema.is(ServerProviderInstallError);

const UPDATE_TIMEOUT_MS = 5 * 60_000;
const UPDATE_OUTPUT_MAX_BYTES = 10_000;

export interface ProviderMaintenanceCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export interface ProviderMaintenanceRunnerShape {
  readonly updateProvider: (
    target:
      | ProviderDriverKind
      | {
          readonly provider: ProviderDriverKind;
          readonly instanceId?: ProviderInstanceId | undefined;
        },
  ) => Effect.Effect<ServerProviderUpdatedPayload, ServerProviderUpdateError>;
  readonly installProvider: (
    target:
      | ProviderDriverKind
      | {
          readonly provider: ProviderDriverKind;
          readonly instanceId?: ProviderInstanceId | undefined;
        },
  ) => Effect.Effect<ServerProviderUpdatedPayload, ServerProviderInstallError>;
}

export class ProviderMaintenanceRunner extends Context.Service<
  ProviderMaintenanceRunner,
  ProviderMaintenanceRunnerShape
>()("cafecode/provider/ProviderMaintenanceRunner") {}

class ProviderMaintenanceCommandError extends Data.TaggedError("ProviderMaintenanceCommandError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

interface VerifiedProviderRefresh {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly verifiedProviders: ReadonlyArray<ServerProvider>;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const runProviderMaintenanceCommandWithSpawner = Effect.fn("ProviderMaintenanceRunner.runCommand")(
  function* (input: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: NodeJS.ProcessEnv | undefined;
  }) {
    const collectCommandResult = Effect.fn("ProviderMaintenanceRunner.collectCommandResult")(
      function* () {
        const command = yield* Effect.try({
          try: () =>
            makeWindowsSafeCommand(
              input.command,
              [...input.args],
              input.env ? { env: input.env } : undefined,
            ),
          catch: (cause) =>
            new ProviderMaintenanceCommandError({
              message: `Failed to prepare update command ${input.command}: ${cause instanceof Error ? cause.message : String(cause)}`,
              cause,
            }),
        });
        const child = yield* input.spawner.spawn(command).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderMaintenanceCommandError({
                message: `Failed to run update command ${input.command}: ${cause.message}`,
                cause,
              }),
          ),
        );
        yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectUint8StreamText({
              stream: child.stdout,
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            collectUint8StreamText({
              stream: child.stderr,
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderMaintenanceCommandError({
                message: cause instanceof Error ? cause.message : "Update command failed to run.",
                cause,
              }),
          ),
        );

        return {
          stdout: stdout.text,
          stderr: stderr.text,
          exitCode: Number(exitCode),
          timedOut: false,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
        } satisfies ProviderMaintenanceCommandResult;
      },
    );

    return yield* collectCommandResult().pipe(
      Effect.scoped,
      Effect.timeoutOption(Duration.millis(UPDATE_TIMEOUT_MS)),
      Effect.map((result) =>
        Option.match(result, {
          onSome: (value) => value,
          onNone: () =>
            ({
              stdout: "",
              stderr: "",
              exitCode: null,
              timedOut: true,
              stdoutTruncated: false,
              stderrTruncated: false,
            }) satisfies ProviderMaintenanceCommandResult,
        }),
      ),
    );
  },
);

function trimNullable(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncateText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

function commandOutput(result: ProviderMaintenanceCommandResult): string | null {
  const output = trimNullable([result.stderr, result.stdout].filter(Boolean).join("\n\n"));
  if (!output) {
    return null;
  }
  return truncateText(output, UPDATE_OUTPUT_MAX_BYTES);
}

type UpdateCommandMetadata = Pick<
  ServerProviderUpdateDiagnostics,
  "exitCode" | "timedOut" | "stdoutTruncated" | "stderrTruncated" | "outputTruncated"
>;
const emptyCommandMetadata: UpdateCommandMetadata = {
  exitCode: null,
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  outputTruncated: false,
};

function commandMetadata(result: ProviderMaintenanceCommandResult): UpdateCommandMetadata {
  const joined = trimNullable([result.stderr, result.stdout].filter(Boolean).join("\n\n"));
  return {
    exitCode:
      result.exitCode !== null &&
      Number.isInteger(result.exitCode) &&
      result.exitCode >= -2147483648 &&
      result.exitCode <= 4294967295
        ? result.exitCode
        : null,
    timedOut: result.timedOut,
    stdoutTruncated: result.stdoutTruncated,
    stderrTruncated: result.stderrTruncated,
    // Individual streams may fit their byte caps while their joined renderer
    // details exceed the existing10000-character limit. Report both limits.
    outputTruncated:
      result.stdoutTruncated ||
      result.stderrTruncated ||
      (joined?.length ?? 0) > UPDATE_OUTPUT_MAX_BYTES,
  };
}

function updateDiagnostics(
  phase: ServerProviderUpdateDiagnostics["phase"],
  category: ServerProviderUpdateDiagnostics["category"],
  metadata: UpdateCommandMetadata = emptyCommandMetadata,
): ServerProviderUpdateDiagnostics {
  return { phase, category, ...metadata };
}

function failureMessage(result: ProviderMaintenanceCommandResult): string {
  if (result.timedOut) {
    return "Update timed out.";
  }
  if (result.exitCode !== null && result.exitCode !== 0) {
    return `Update command exited with code ${result.exitCode}.`;
  }
  return "Update command failed.";
}

function classifyProviderUpdateVerification(
  providers: ReadonlyArray<ServerProvider>,
  verifiedTargetVersion?: string,
): Pick<ServerProviderUpdateState, "status" | "message"> {
  const unverified = {
    status: "unchanged",
    message: "Update command completed, but Cafe Code could not verify the provider version.",
  } as const;
  const runtimeFailed = {
    status: "failed",
    message:
      "Update command completed, but the provider failed its runtime check. Check its installation in provider settings.",
  } as const;

  // Disabled or unavailable instances cannot establish the result of the
  // update. In particular, their cached version is not a fresh runtime probe.
  if (
    providers.length === 0 ||
    providers.some((provider) => !provider.enabled || provider.availability === "unavailable")
  ) {
    return unverified;
  }

  // Package managers can exit successfully while omitting a native optional
  // dependency. The refreshed runtime must therefore be checked independently
  // of the command exit code and the latest-version advisory. Never copy a
  // provider's message into update diagnostics: it can contain private output.
  if (
    providers.some(
      (provider) =>
        !provider.installed ||
        provider.probePhases?.some(
          (phase) =>
            (phase.phase === "prepare-runtime-home" || phase.phase === "version") &&
            phase.outcome === "error",
        ),
    )
  ) {
    return runtimeFailed;
  }

  // A timed-out/skipped version probe is inconclusive even if the registry
  // retained an earlier healthy version. Legacy providers without phase
  // diagnostics still qualify through their current snapshot and version.
  if (
    providers.some((provider) =>
      provider.probePhases?.some(
        (phase) =>
          (phase.phase === "prepare-runtime-home" || phase.phase === "version") &&
          phase.outcome !== "success",
      ),
    )
  ) {
    return unverified;
  }

  if (providers.some((provider) => provider.status === "error")) {
    return runtimeFailed;
  }
  if (providers.some((provider) => !provider.version || !parseSemver(provider.version))) {
    return unverified;
  }
  // A cached latest-version advisory may predate this update. For commands
  // pinned by preflight, only the exact selected version proves that the
  // intended executable was installed; an older healthy CLI is insufficient.
  if (
    verifiedTargetVersion &&
    providers.some(
      (provider) =>
        provider.version === null ||
        compareSemverVersions(provider.version, verifiedTargetVersion) !== 0,
    )
  ) {
    return {
      status: "unchanged",
      message:
        "Update command completed, but Cafe Code did not detect the selected provider version.",
    };
  }
  if (providers.some((provider) => provider.versionAdvisory?.status === "behind_latest")) {
    return {
      status: "unchanged",
      message:
        "Update command completed, but Cafe Code still detects an outdated provider version.",
    };
  }
  if (providers.some((provider) => provider.versionAdvisory?.status !== "current")) {
    return {
      status: "unchanged",
      message:
        "Update command completed, but Cafe Code could not verify the latest provider version.",
    };
  }
  return { status: "succeeded", message: "Provider updated." };
}

function makeUpdateState(input: {
  readonly status: ServerProviderUpdateState["status"];
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly message: string | null;
  readonly output?: string | null;
  readonly diagnostics?: ServerProviderUpdateDiagnostics;
}): ServerProviderUpdateState {
  return {
    status: input.status,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    message: input.message,
    output: input.output ?? null,
    ...(input.diagnostics ? { diagnostics: input.diagnostics } : {}),
  };
}

function makeInstallState(input: {
  readonly status: ServerProviderInstallState["status"];
  readonly phase?: ServerProviderInstallPhase | undefined;
  readonly targetVersion?: string | undefined;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly message: string | null;
  readonly diagnostics?: ServerProviderInstallDiagnostics | undefined;
}): ServerProviderInstallState {
  return {
    status: input.status,
    ...(input.phase ? { phase: input.phase } : {}),
    ...(input.targetVersion ? { targetVersion: input.targetVersion } : {}),
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    message: input.message,
    ...(input.diagnostics ? { diagnostics: input.diagnostics } : {}),
  };
}

function installPhaseMessage(phase: ServerProviderInstallPhase, targetVersion?: string): string {
  switch (phase) {
    case "preflight":
      return "Checking latest official release…";
    case "downloading":
      return targetVersion ? `Downloading v${targetVersion}…` : "Downloading provider package…";
    case "verifying":
      return "Verifying package integrity…";
    case "extracting":
      return "Unpacking provider runtime…";
    case "probing":
      return "Verifying installed CLI…";
    case "activating":
      return "Activating managed runtime…";
    case "lifecycle":
      return "Installing provider…";
  }
}

function legacyManagedDriverKey(
  driver: ProviderDriverKind,
): "codex" | "claudeAgent" | "opencode" | null {
  switch (String(driver)) {
    case "codex":
      return "codex";
    case "claudeAgent":
      return "claudeAgent";
    case "opencode":
      return "opencode";
    default:
      return null;
  }
}

function buildManagedInstallSettingsPatch(input: {
  readonly current: ServerSettings;
  readonly provider: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
}): { readonly patch: ServerSettingsPatch; readonly wasAlreadyManaged: boolean } {
  const existingInstance = input.current.providerInstances[input.instanceId];
  const isDefaultSlot = input.instanceId === defaultInstanceIdForDriver(input.provider);
  const legacyDriver = legacyManagedDriverKey(input.provider);

  if (existingInstance) {
    const existingConfig =
      existingInstance.config !== null &&
      typeof existingInstance.config === "object" &&
      !Array.isArray(existingInstance.config)
        ? (existingInstance.config as Record<string, unknown>)
        : {};
    const wasAlreadyManaged =
      existingInstance.enabled !== false && existingConfig.runtimeSource === "managed";
    const nextInstance: ProviderInstanceConfig = {
      ...existingInstance,
      enabled: true,
      config: {
        ...existingConfig,
        runtimeSource: "managed",
      },
    };
    const legacyPatch =
      isDefaultSlot && legacyDriver
        ? {
            providers: {
              [legacyDriver]: {
                enabled: true,
                runtimeSource: "managed" as const,
              },
            },
          }
        : {};
    return {
      wasAlreadyManaged,
      patch: {
        ...legacyPatch,
        providerInstances: {
          ...input.current.providerInstances,
          [input.instanceId]: nextInstance,
        },
      },
    };
  }

  if (isDefaultSlot && legacyDriver) {
    const legacyCurrent = input.current.providers[legacyDriver];
    const wasAlreadyManaged =
      legacyCurrent.enabled &&
      "runtimeSource" in legacyCurrent &&
      legacyCurrent.runtimeSource === "managed";
    return {
      wasAlreadyManaged,
      patch: {
        providers: {
          [legacyDriver]: {
            enabled: true,
            runtimeSource: "managed" as const,
          },
        },
      },
    };
  }

  return {
    wasAlreadyManaged: false,
    patch: {
      providerInstances: {
        ...input.current.providerInstances,
        [input.instanceId]: {
          driver: input.provider,
          enabled: true,
          ...(String(input.provider) === "gemini" ? { nativeHomeMode: "private" as const } : {}),
          config: {
            runtimeSource: "managed",
          },
        },
      },
    },
  };
}

export const make = Effect.fn("ProviderMaintenanceRunner.make")(function* () {
  const providerRegistry = yield* ProviderRegistry;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const serverConfigOption = yield* Effect.serviceOption(ServerConfig);
  const serverSettingsOption = yield* Effect.serviceOption(ServerSettingsService);
  const instanceMutatorOption = yield* Effect.serviceOption(ProviderInstanceRegistryMutator);
  const runnerScope = yield* Effect.scope;
  const managedProvidersRoot = resolveManagedProvidersRoot(
    Option.isSome(serverConfigOption)
      ? {
          configuredBaseDir: serverConfigOption.value.configuredBaseDir,
          baseDir: serverConfigOption.value.baseDir,
        }
      : undefined,
  );
  const runMaintenanceCommand = (
    command: string,
    args: ReadonlyArray<string>,
    env?: NodeJS.ProcessEnv,
  ) =>
    runProviderMaintenanceCommandWithSpawner({
      spawner,
      command,
      args,
      env,
    });
  const commandCoordinator = yield* makeProviderMaintenanceCommandCoordinator({
    makeAlreadyRunningError: () =>
      new ServerProviderUpdateError({
        provider: ProviderDriverKind.make("unknown"),
        reason: "A provider install or update is already running for this provider.",
      }),
  });

  const verifyRefreshedProvider = (
    provider: ProviderDriverKind,
    maintenanceCapabilities: ProviderMaintenanceCapabilities,
    instanceId: ProviderInstanceId,
  ): Effect.Effect<VerifiedProviderRefresh> =>
    providerRegistry.getProviders.pipe(
      Effect.map((providers) =>
        providers
          .filter(
            (candidate) => candidate.driver === provider && candidate.instanceId === instanceId,
          )
          .map((candidate) => candidate.instanceId),
      ),
      Effect.flatMap((instanceIds) =>
        instanceIds.length === 0
          ? providerRegistry.refreshInstance(instanceId)
          : Effect.forEach(
              instanceIds,
              (instanceId) => providerRegistry.refreshInstance(instanceId),
              {
                concurrency: "unbounded",
                discard: true,
              },
            ).pipe(Effect.andThen(providerRegistry.getProviders)),
      ),
      Effect.flatMap((providers) => {
        const refreshedProviders = providers.filter(
          (candidate) => candidate.driver === provider && candidate.instanceId === instanceId,
        );
        if (refreshedProviders.length === 0) {
          return Effect.succeed<VerifiedProviderRefresh>({
            providers,
            verifiedProviders: [],
          });
        }
        return Effect.forEach(
          refreshedProviders,
          (refreshedProvider) =>
            enrichProviderSnapshotWithVersionAdvisory(
              refreshedProvider,
              maintenanceCapabilities,
            ).pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
          {
            concurrency: "unbounded",
          },
        ).pipe(
          Effect.map((verifiedProviders): VerifiedProviderRefresh => ({
            providers,
            verifiedProviders,
          })),
          Effect.catchCause(() =>
            Effect.logWarning("Provider post-update version verification failed", {
              provider,
              failureKind: "version_advisory_unavailable",
            }).pipe(
              Effect.as<VerifiedProviderRefresh>({
                providers,
                verifiedProviders: refreshedProviders,
              }),
            ),
          ),
        );
      }),
    );

  const updateProvider: ProviderMaintenanceRunnerShape["updateProvider"] = Effect.fn(
    "ProviderMaintenanceRunner.updateProvider",
  )(function* (target) {
    const provider = typeof target === "string" ? target : target.provider;
    const instanceId =
      typeof target === "string"
        ? defaultInstanceIdForDriver(provider)
        : (target.instanceId ?? defaultInstanceIdForDriver(provider));
    const targetKey = `instance:${instanceId}`;
    const capabilities = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
      instanceId,
      provider,
    );
    // The request's driver must agree with the actual instance-owned capability.
    // Otherwise a mismatched RPC could execute another driver's updater while
    // skipping its driver-specific preflight. Refuse before state or lock admission.
    if (capabilities.provider !== provider) {
      return yield* new ServerProviderUpdateError({
        provider,
        reason: "The selected provider does not match this provider instance.",
      });
    }
    const update = capabilities.update;
    if (!update) {
      return yield* new ServerProviderUpdateError({
        provider,
        reason: "This provider does not support one-click updates.",
      });
    }

    const setUpdateState = (state: ServerProviderUpdateState | null) =>
      providerRegistry.setProviderMaintenanceActionState({
        instanceId,
        action: "update",
        state,
      });
    const setQueuedState = setUpdateState(
      makeUpdateState({
        status: "queued",
        startedAt: null,
        finishedAt: null,
        message: "Waiting for another provider update to finish.",
      }),
    ).pipe(Effect.asVoid);
    const startedAtRef = yield* Ref.make<string | null>(null);
    const phaseRef = yield* Ref.make<ServerProviderUpdateDiagnostics["phase"]>("lifecycle");
    // Retain only metadata here. Exceptional failures never promote partial
    // command output or arbitrary native error text into logs or diagnostics.
    const commandMetadataRef = yield* Ref.make<UpdateCommandMetadata>(emptyCommandMetadata);

    const runProviderUpdate = Effect.fn("ProviderMaintenanceRunner.runProviderUpdate")(
      function* () {
        const finish = (state: ServerProviderUpdateState) =>
          setUpdateState(state).pipe(Effect.map((providers) => ({ providers })));
        const runCommandAndVerify = Effect.fn("ProviderMaintenanceRunner.runCommandAndVerify")(
          function* () {
            const startedAt = yield* nowIso;
            yield* Ref.set(startedAtRef, startedAt);
            yield* setUpdateState(
              makeUpdateState({
                status: "running",
                startedAt,
                finishedAt: null,
                message: "Updating provider.",
              }),
            );

            const directExecutionBinding = getProviderMaintenanceExecutionBinding(update);
            if (directExecutionBinding?.managedInstallDriver) {
              yield* Ref.set(phaseRef, "command");
              const installed = yield* installManagedProvider({
                driver: directExecutionBinding.managedInstallDriver,
                managedProvidersRoot,
              }).pipe(
                Effect.provideService(HttpClient.HttpClient, httpClient),
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.result,
              );
              const finishedAt = yield* nowIso;
              if (Result.isFailure(installed)) {
                const failure = installed.failure;
                const diagnostics = updateDiagnostics(
                  failure.phase === "preflight" ? "preflight" : "command",
                  failure.phase === "preflight" ? "preflight_failed" : "command_failed",
                );
                yield* Effect.logWarning("Managed provider update failed", {
                  provider,
                  instanceId,
                  installPhase: failure.phase,
                  installCategory: failure.category,
                  diagnostics,
                });
                return yield* finish(
                  makeUpdateState({
                    status: "failed",
                    startedAt,
                    finishedAt,
                    message: failure.message,
                    diagnostics,
                  }),
                );
              }
              if (Option.isSome(instanceMutatorOption)) {
                yield* instanceMutatorOption.value.reloadInstance?.(instanceId) ?? Effect.void;
                yield* providerRegistry.syncInstances ?? Effect.void;
              }
              yield* Ref.set(phaseRef, "verification");
              const { verifiedProviders } = yield* verifyRefreshedProvider(
                provider,
                capabilities,
                instanceId,
              );
              const verification = classifyProviderUpdateVerification(
                verifiedProviders,
                installed.success.installedVersion,
              );
              const diagnostics =
                verification.status === "succeeded"
                  ? undefined
                  : updateDiagnostics(
                      "verification",
                      verification.status === "failed"
                        ? "runtime_check_failed"
                        : "version_unverified",
                    );
              if (diagnostics) {
                yield* Effect.logWarning("Managed provider update did not verify", {
                  provider,
                  instanceId,
                  diagnostics,
                });
              }
              return yield* finish(
                makeUpdateState({
                  ...verification,
                  startedAt,
                  finishedAt,
                  ...(diagnostics ? { diagnostics } : {}),
                }),
              );
            }

            // Resolve the selected Codex package and its host-native dependency
            // before an update can remove the currently working installation.
            // Preflight returns only fixed public failure text and pins the
            // package argument so a changing latest tag cannot race this check.
            yield* Ref.set(phaseRef, "preflight");
            const prepared = yield* prepareCodexProviderUpdate(provider, update).pipe(
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.result,
            );
            if (Result.isFailure(prepared)) {
              const diagnostics = updateDiagnostics("preflight", "preflight_failed");
              yield* Effect.logWarning("Provider update admission failed", {
                provider,
                instanceId,
                diagnostics,
              });
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message: prepared.failure.message,
                  diagnostics,
                }),
              );
            }
            const preparedUpdate = prepared.success;
            const executionBinding =
              getProviderMaintenanceExecutionBinding(preparedUpdate) ??
              getProviderMaintenanceExecutionBinding(update);
            if (executionBinding?.expectedPnpmGlobalRoot) {
              const pnpmRootCheck = yield* runMaintenanceCommand(
                executionBinding.executable,
                ["root", "-g"],
                executionBinding.env,
              ).pipe(Effect.result);
              const rootPlatform = executionBinding.platform ?? process.platform;
              const observedRoot =
                Result.isSuccess(pnpmRootCheck) &&
                !pnpmRootCheck.success.timedOut &&
                pnpmRootCheck.success.exitCode === 0
                  ? pnpmRootCheck.success.stdout.trim()
                  : "";
              const rootMatches =
                observedRoot.length > 0 &&
                normalizePathForComparison(observedRoot, rootPlatform) ===
                  normalizePathForComparison(executionBinding.expectedPnpmGlobalRoot, rootPlatform);
              if (!rootMatches) {
                const diagnostics = updateDiagnostics("preflight", "preflight_failed");
                yield* Effect.logWarning("Provider update pnpm global layout mismatch", {
                  provider,
                  instanceId,
                  diagnostics,
                });
                return yield* finish(
                  makeUpdateState({
                    status: "failed",
                    startedAt,
                    finishedAt: yield* nowIso,
                    message:
                      "Selected pnpm global installation does not match the active pnpm global directory. Update this installation manually.",
                    diagnostics,
                  }),
                );
              }
            }
            yield* Ref.set(phaseRef, "command");
            const result = yield* runMaintenanceCommand(
              executionBinding?.executable ?? preparedUpdate.executable,
              preparedUpdate.args,
              executionBinding?.env,
            );
            const metadata = commandMetadata(result);
            // Retain the completed command's metadata before another awaited
            // clock/interruption boundary can obscure an already known code.
            yield* Ref.set(commandMetadataRef, metadata);
            const finishedAt = yield* nowIso;
            if (result.timedOut || result.exitCode !== 0) {
              const diagnostics = updateDiagnostics(
                "command",
                result.timedOut ? "command_timed_out" : "command_failed",
                metadata,
              );
              yield* Effect.logWarning("Provider update command failed", {
                provider,
                instanceId,
                diagnostics,
              });
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt,
                  message: failureMessage(result),
                  output: commandOutput(result),
                  diagnostics,
                }),
              );
            }

            yield* Ref.set(phaseRef, "verification");
            const { verifiedProviders } = yield* verifyRefreshedProvider(
              provider,
              capabilities,
              instanceId,
            );
            const verification = classifyProviderUpdateVerification(
              verifiedProviders,
              preparedUpdate.verifiedTargetVersion,
            );
            const diagnostics =
              verification.status === "succeeded"
                ? undefined
                : updateDiagnostics(
                    "verification",
                    verification.status === "failed"
                      ? "runtime_check_failed"
                      : "version_unverified",
                    metadata,
                  );
            if (diagnostics)
              yield* Effect.logWarning("Provider update did not verify", {
                provider,
                instanceId,
                diagnostics,
              });
            return yield* finish(
              makeUpdateState({
                ...verification,
                startedAt,
                finishedAt,
                output: commandOutput(result),
                ...(diagnostics ? { diagnostics } : {}),
              }),
            );
          },
        );

        const recordFailedUpdate = Effect.fn("ProviderMaintenanceRunner.recordFailedUpdate")(
          function* (cause: Cause.Cause<unknown>) {
            // Provider/process failures may embed executable paths, platform
            // diagnostics, environment fragments, or command details. Record
            // only an allowlisted category in server logs and expose a fixed
            // client message; the normal non-zero-exit path above separately
            // publishes the already-bounded stdout/stderr intended for users.
            const failureKind = Cause.hasInterruptsOnly(cause)
              ? "interrupted"
              : "unexpected_failure";
            const diagnostics = updateDiagnostics(
              yield* Ref.get(phaseRef),
              failureKind === "interrupted" ? "interrupted" : "unexpected_failure",
              yield* Ref.get(commandMetadataRef),
            );
            yield* Effect.logWarning("Provider update failed before completion", {
              provider,
              instanceId,
              failureKind,
              diagnostics,
            });
            const startedAt = yield* Ref.get(startedAtRef);
            return yield* finish(
              makeUpdateState({
                status: "failed",
                startedAt,
                finishedAt: yield* nowIso,
                message: "Provider update failed before completion.",
                output: null,
                diagnostics,
              }),
            );
          },
        );

        return yield* runCommandAndVerify().pipe(Effect.catchCause(recordFailedUpdate));
      },
    );

    const updateJob = commandCoordinator
      .withCommandLock({
        targetKey,
        lockKey: update.lockKey,
        onQueued: setQueuedState,
        onAcquiredExit: (exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : Effect.gen(function* () {
                const startedAt = yield* Ref.get(startedAtRef);
                const diagnostics = updateDiagnostics(
                  yield* Ref.get(phaseRef),
                  Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "unexpected_failure",
                  yield* Ref.get(commandMetadataRef),
                );
                yield* setUpdateState(
                  makeUpdateState({
                    status: "failed",
                    startedAt,
                    finishedAt: yield* nowIso,
                    message: "Provider update stopped before completion.",
                    output: null,
                    diagnostics,
                  }),
                );
              }),
        run: runProviderUpdate(),
      })
      .pipe(
        Effect.mapError((error) =>
          isServerProviderUpdateError(error)
            ? new ServerProviderUpdateError({
                provider,
                reason: error.reason,
              })
            : error,
        ),
      );

    // A provider update mutates process-global package-manager state. Once
    // admitted, its lifetime belongs to the server, not to whichever renderer
    // WebSocket happened to request it. Forking into the runner layer's scope
    // lets a reconnect stop waiting without interrupting the command; the
    // authoritative ProviderRegistry snapshots keep every client informed.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const worker = yield* updateJob.pipe(Effect.interruptible, Effect.forkIn(runnerScope));
        return yield* restore(Fiber.join(worker));
      }),
    );
  });

  const installProvider: ProviderMaintenanceRunnerShape["installProvider"] = Effect.fn(
    "ProviderMaintenanceRunner.installProvider",
  )(function* (target) {
    const provider = typeof target === "string" ? target : target.provider;
    const instanceId =
      typeof target === "string"
        ? defaultInstanceIdForDriver(provider)
        : (target.instanceId ?? defaultInstanceIdForDriver(provider));
    const installCapabilities = resolveProviderInstallCapabilities(provider);
    if (!installCapabilities.canInstall) {
      return yield* new ServerProviderInstallError({
        provider,
        reason: "Automatic installation is not available for this provider on this platform.",
      });
    }

    const targetKey = `instance:${instanceId}`;
    const lockKey = `managed-provider:${String(provider)}`;
    const setInstallState = (state: ServerProviderInstallState | null) =>
      providerRegistry.setProviderMaintenanceActionState({
        instanceId,
        action: "install",
        state,
      });
    const setQueuedState = setInstallState(
      makeInstallState({
        status: "queued",
        phase: "lifecycle",
        startedAt: null,
        finishedAt: null,
        message: "Waiting for another install or update to finish…",
      }),
    ).pipe(Effect.asVoid);

    const startedAtRef = yield* Ref.make<string | null>(null);
    const phaseRef = yield* Ref.make<ServerProviderInstallPhase>("lifecycle");
    const targetVersionRef = yield* Ref.make<string | undefined>(undefined);

    const runProviderInstall = Effect.fn("ProviderMaintenanceRunner.runProviderInstall")(
      function* () {
        const finish = (state: ServerProviderInstallState) =>
          setInstallState(state).pipe(Effect.map((providers) => ({ providers })));

        const executeInstall = Effect.fn("ProviderMaintenanceRunner.executeInstall")(function* () {
          const startedAt = yield* nowIso;
          yield* Ref.set(startedAtRef, startedAt);
          yield* setInstallState(
            makeInstallState({
              status: "running",
              phase: "preflight",
              startedAt,
              finishedAt: null,
              message: installPhaseMessage("preflight"),
            }),
          );

          const installed = yield* installManagedProvider({
            driver: provider,
            managedProvidersRoot,
            onPhase: ({ phase, targetVersion }) =>
              Effect.gen(function* () {
                yield* Ref.set(phaseRef, phase);
                if (targetVersion) {
                  yield* Ref.set(targetVersionRef, targetVersion);
                }
                const knownVersion = targetVersion ?? (yield* Ref.get(targetVersionRef));
                yield* setInstallState(
                  makeInstallState({
                    status: "running",
                    phase,
                    targetVersion: knownVersion,
                    startedAt,
                    finishedAt: null,
                    message: installPhaseMessage(phase, knownVersion),
                  }),
                );
              }),
          }).pipe(
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.result,
          );

          if (Result.isFailure(installed)) {
            const failure = installed.failure;
            const diagnostics: ServerProviderInstallDiagnostics = {
              phase: failure.phase,
              category: failure.category,
            };
            yield* Effect.logWarning("Managed provider installation failed", {
              provider,
              instanceId,
              diagnostics,
            });
            return yield* finish(
              makeInstallState({
                status: "failed",
                phase: failure.phase,
                targetVersion: yield* Ref.get(targetVersionRef),
                startedAt,
                finishedAt: yield* nowIso,
                message: failure.message,
                diagnostics,
              }),
            );
          }

          let wasAlreadyManaged = false;
          if (Option.isSome(serverSettingsOption)) {
            const updatedSettings = yield* serverSettingsOption.value
              .updateSettingsWith((current) => {
                const prepared = buildManagedInstallSettingsPatch({
                  current,
                  provider,
                  instanceId,
                });
                wasAlreadyManaged = prepared.wasAlreadyManaged;
                return Effect.succeed(prepared.patch);
              })
              .pipe(
                Effect.mapError(
                  () =>
                    new ManagedProviderInstallError({
                      phase: "activating",
                      category: "activation_failed",
                    }),
                ),
              );
            if (Option.isSome(instanceMutatorOption)) {
              if (wasAlreadyManaged && instanceMutatorOption.value.reloadInstance) {
                yield* instanceMutatorOption.value.reloadInstance(instanceId);
              } else {
                yield* instanceMutatorOption.value.reconcile(
                  deriveProviderInstanceConfigMap(updatedSettings),
                );
              }
              yield* providerRegistry.syncInstances ?? Effect.void;
            }
          } else if (Option.isSome(instanceMutatorOption)) {
            yield* instanceMutatorOption.value.reloadInstance?.(instanceId) ?? Effect.void;
            yield* providerRegistry.syncInstances ?? Effect.void;
          }

          yield* providerRegistry.refreshInstance(instanceId);
          return yield* finish(
            makeInstallState({
              status: "succeeded",
              phase: "activating",
              targetVersion: installed.success.installedVersion,
              startedAt,
              finishedAt: yield* nowIso,
              message: `Installed v${installed.success.installedVersion}.`,
            }),
          );
        });

        const recordFailedInstall = Effect.fn("ProviderMaintenanceRunner.recordFailedInstall")(
          function* (cause: Cause.Cause<unknown>) {
            const failure = Cause.squash(cause);
            const isKnown = failure instanceof ManagedProviderInstallError;
            const phase = isKnown ? failure.phase : yield* Ref.get(phaseRef);
            const category: ServerProviderInstallDiagnostics["category"] = isKnown
              ? failure.category
              : Cause.hasInterruptsOnly(cause)
                ? "interrupted"
                : "unexpected_failure";
            const diagnostics: ServerProviderInstallDiagnostics = { phase, category };
            yield* Effect.logWarning("Managed provider installation failed before completion", {
              provider,
              instanceId,
              diagnostics,
            });
            return yield* finish(
              makeInstallState({
                status: "failed",
                phase,
                targetVersion: yield* Ref.get(targetVersionRef),
                startedAt: yield* Ref.get(startedAtRef),
                finishedAt: yield* nowIso,
                message: isKnown
                  ? failure.message
                  : "Provider installation failed before completion.",
                diagnostics,
              }),
            );
          },
        );

        return yield* executeInstall().pipe(Effect.catchCause(recordFailedInstall));
      },
    );

    const installJob = commandCoordinator
      .withCommandLock({
        targetKey,
        lockKey,
        onQueued: setQueuedState,
        onAcquiredExit: (exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : Effect.gen(function* () {
                const phase = yield* Ref.get(phaseRef);
                const diagnostics: ServerProviderInstallDiagnostics = {
                  phase,
                  category: Cause.hasInterruptsOnly(exit.cause)
                    ? "interrupted"
                    : "unexpected_failure",
                };
                yield* setInstallState(
                  makeInstallState({
                    status: "failed",
                    phase,
                    targetVersion: yield* Ref.get(targetVersionRef),
                    startedAt: yield* Ref.get(startedAtRef),
                    finishedAt: yield* nowIso,
                    message: "Provider installation stopped before completion.",
                    diagnostics,
                  }),
                );
              }),
        run: runProviderInstall(),
      })
      .pipe(
        Effect.mapError((error) =>
          isServerProviderInstallError(error)
            ? error
            : isServerProviderUpdateError(error)
              ? new ServerProviderInstallError({
                  provider,
                  reason: error.reason,
                })
              : new ServerProviderInstallError({
                  provider,
                  reason: "Provider installation could not be started.",
                }),
        ),
      );

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const worker = yield* installJob.pipe(Effect.interruptible, Effect.forkIn(runnerScope));
        return yield* restore(Fiber.join(worker));
      }),
    );
  });

  return ProviderMaintenanceRunner.of({
    updateProvider,
    installProvider,
  });
});

export const layer = Layer.effect(ProviderMaintenanceRunner, make());
