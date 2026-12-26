// Effect FileSystem.stat exposes `ino` as a JS number, losing precision on
// 64-bit Windows NTFS File IDs (`(MFT_sequence << 48) | fileRef`) once above
// MAX_SAFE_INTEGER. Use native bigint stat to preserve exact file identity.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { stat as nodeStat } from "node:fs/promises";

import {
  GeminiSettings,
  ProviderDriverKind,
  TextGenerationError,
  type ServerProvider,
  type ServerProviderAccountRateLimits,
} from "@cafecode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { historyDigest, makeNativeHistory } from "../nativeHistory.ts";
import { removeGeminiHistory } from "../nativeHistoryCommands.ts";
import { geminiSubagentRecordHome } from "../acp/GeminiAcpRuntime.ts";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/unstable/http";
import { ChildProcessSpawner } from "effect/unstable/process";

import { APPLICATION_VERSION } from "../../applicationVersion.ts";
import { ServerConfig } from "../../config.ts";
import type { TextGenerationShape } from "../../textGeneration/TextGeneration.ts";
import { readGeminiAccountEmail } from "../acp/GeminiAcpAccount.ts";
import { readGeminiAccountRateLimits } from "../acp/GeminiAcpQuota.ts";
import {
  buildGeminiAcpModels,
  readGeminiAcpTierLabel,
  supportsGeminiSystemPromptAppend,
} from "../acp/GeminiAcpSupport.ts";
import {
  geminiPrivateHomeScope,
  makeGeminiAcpRuntime,
  qualifyGeminiCli,
} from "../acp/GeminiAcpRuntime.ts";
import { ProviderDriverError } from "../Errors.ts";
import { makeGeminiAdapter } from "../Layers/GeminiAdapter.ts";
import {
  geminiVerificationUrl,
  geminiVerificationUrlFromJsonRpcLine,
  makeGeminiLogin,
} from "../geminiLogin.ts";
import { resolveGeminiMaintenanceCapabilitiesEffect } from "../geminiMaintenance.ts";
import { makeManagedServerProvider } from "../makeManagedServerProvider.ts";
import { defaultProviderContinuationIdentity, type ProviderDriver } from "../ProviderDriver.ts";
import { mergeProviderInstanceEnvironment } from "../ProviderInstanceEnvironment.ts";
import { enrichProviderSnapshotWithVersionAdvisory } from "../providerMaintenance.ts";
import {
  resolveManagedProvidersRoot,
  resolveProviderRuntimeEnvironment,
} from "../managedProviderRuntime.ts";
import { buildServerProvider, type ProviderProbeResult } from "../providerSnapshot.ts";

const DRIVER = ProviderDriverKind.make("gemini");
const DISPLAY_NAME = "Gemini (Antigravity CLI)";
const decodeSettings = Schema.decodeSync(GeminiSettings);

export type GeminiDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ServerConfig;

function unsupportedTextGeneration(operation: keyof TextGenerationShape) {
  return () =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail:
          "Gemini supports interactive chats. Select a different provider for automatic text generation.",
      }),
    );
}

const textGeneration = {
  generateThreadTitle: unsupportedTextGeneration("generateThreadTitle"),
} satisfies TextGenerationShape;

interface GeminiProbeOptions {
  readonly settings: GeminiSettings;
  readonly nativeHome?: string | undefined;
  readonly environment: NodeJS.ProcessEnv;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly fs: FileSystem.FileSystem;
}

type QualifiedGeminiCli = Effect.Success<ReturnType<typeof qualifyGeminiCli>>;

function qualifyConfiguredGeminiCli(input: GeminiProbeOptions, cwd: string) {
  return qualifyGeminiCli(input.settings.binaryPath, cwd, input.environment, input.nativeHome).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
  );
}

export interface GeminiExecutableStat {
  readonly isFile: () => boolean;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mtimeNs: bigint;
  readonly size: bigint;
}

export function geminiQuotaSourceFromStat(
  cli: Pick<QualifiedGeminiCli, "binaryPath" | "version">,
  info: GeminiExecutableStat,
): string | null {
  // Node's bigint stat exposes Windows NTFS 64-bit File IDs through a signed
  // BigInt64Array, so MFT sequence numbers >= 32768 have the sign bit set.
  // Reject only zero and normalize both 64-bit fields to unsigned canonical
  // values so every valid NTFS File ID stays distinct and non-null.
  return info.isFile() && info.ino !== 0n && info.size >= 0n
    ? JSON.stringify([
        cli.binaryPath,
        cli.version,
        BigInt.asUintN(64, info.dev).toString(),
        BigInt.asUintN(64, info.ino).toString(),
        info.mtimeNs.toString(),
        info.size.toString(),
      ])
    : null;
}

function geminiQuotaSource(cli: QualifiedGeminiCli) {
  // This detects observed executable replacement. The stat and printed
  // version identify a source for a historical display, never a login.
  return Effect.tryPromise(() => nodeStat(cli.binaryPath, { bigint: true })).pipe(
    Effect.map((info) => geminiQuotaSourceFromStat(cli, info)),
    Effect.orElseSucceed(() => null),
  );
}

function discoverGeminiModels(input: GeminiProbeOptions) {
  return Effect.gen(function* () {
    // A catalogue may fail after executable qualification. Retain that
    // observed identity across the native child's joined cleanup, without
    // re-running discovery or inferring the login from its output.
    const observation: { cli?: QualifiedGeminiCli; verificationUrl: string | null } = {
      verificationUrl: null,
    };
    const result = yield* Effect.gen(function* () {
      // No project cwd, workspace material or prompt enters a catalogue
      // discovery session. Register scratch cleanup before the exact child.
      const cwd = yield* input.fs.makeTempDirectoryScoped({ prefix: "cafecode-gemini-catalog-" });
      const cli = yield* qualifyConfiguredGeminiCli(input, cwd);
      observation.cli = cli;
      // Observe bounded JSON-RPC error lines on the catalog probe's stdout so
      // Google account verification URLs can be surfaced privately during login
      // without weakening effect-acp's generic AcpRequestError scrubbing.
      const observingSpawner = ChildProcessSpawner.make((command) =>
        input.spawner.spawn(command).pipe(
          Effect.map((child) => {
            const decoder = new TextDecoder("utf-8");
            let pendingLine = "";
            const observeStdout = (chunk: Uint8Array) =>
              Effect.sync(() => {
                if (observation.verificationUrl) return;
                pendingLine += decoder.decode(chunk, { stream: true });
                const lines = pendingLine.split(/\r?\n/u);
                pendingLine = (lines.pop() ?? "").slice(-32_768);
                for (const line of lines) {
                  const found = geminiVerificationUrlFromJsonRpcLine(line);
                  if (found) {
                    observation.verificationUrl = found;
                    break;
                  }
                }
              });
            return {
              ...child,
              stdout: Stream.tap(child.stdout, observeStdout),
            };
          }),
        ),
      );
      const runtime = yield* makeGeminiAcpRuntime({
        binaryPath: cli.binaryPath,
        nativeHome: cli.nativeHome,
        environment: input.environment,
        childProcessSpawner: observingSpawner,
        cwd,
        clientInfo: { name: "cafe-code", version: APPLICATION_VERSION },
        classifyStartupStderr: (boundedStderr) => {
          if (!observation.verificationUrl) {
            const found = geminiVerificationUrl(boundedStderr);
            if (found) observation.verificationUrl = found;
          }
          return undefined;
        },
      });
      const started = yield* runtime.start();
      const capabilities = started.initializeResult.agentCapabilities;
      const supportsCafeSecrets = supportsGeminiSystemPromptAppend(started.initializeResult);
      const tierLabel = readGeminiAcpTierLabel(started.sessionSetupResult);
      const models = buildGeminiAcpModels(
        yield* runtime.getConfigOptions,
        capabilities?.promptCapabilities,
      );
      // Discovery only suggests an action. Antigravity custom agents may
      // omit compaction, so the live conversation independently checks it.
      const compactAvailable = (yield* runtime.getAvailableCommands).some(
        (command) => command.name === "compact",
      );
      if (capabilities?.sessionCapabilities?.close != null) {
        yield* runtime
          .request("session/close", { sessionId: started.sessionId })
          .pipe(Effect.timeoutOption("1 second"), Effect.ignore);
      }
      return { cli, models, supportsCafeSecrets, tierLabel, compactAvailable };
    }).pipe(Effect.scoped, Effect.timeout("20 seconds"), Effect.result);
    return {
      result,
      qualifiedCli: observation.cli,
      verificationUrl: observation.verificationUrl,
    };
  });
}

const VERIFICATION_REQUIRED_MESSAGE =
  "Google requires additional verification for this account before Gemini can be used. Open verification in Settings, then refresh Gemini.";

export const GeminiDriver: ProviderDriver<GeminiSettings, GeminiDriverEnv> = {
  driverKind: DRIVER,
  metadata: { displayName: DISPLAY_NAME },
  configSchema: GeminiSettings,
  defaultConfig: () => decodeSettings({}),
  create: (input) =>
    Effect.gen(function* () {
      const ownerScope = yield* Effect.scope;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const serverConfig = yield* ServerConfig;
      const httpClient = yield* HttpClient.HttpClient;
      const baseEnvironment =
        input.processEnvironment ?? mergeProviderInstanceEnvironment(input.environment);
      const managedProvidersRoot = resolveManagedProvidersRoot({
        configuredBaseDir: serverConfig.configuredBaseDir,
        baseDir: serverConfig.baseDir,
        env: baseEnvironment,
      });
      const runtime = resolveProviderRuntimeEnvironment({
        provider: DRIVER,
        runtimeSource: input.config.runtimeSource,
        systemBinaryPath: input.config.binaryPath,
        baseEnv: baseEnvironment,
        managedProvidersRoot,
      });
      const settings = {
        ...input.config,
        enabled: input.enabled,
        binaryPath: runtime.binaryPath,
      };
      const environment = runtime.env;
      const probeOptions = { settings, nativeHome: input.nativeHome, environment, spawner, fs };
      const resolveMaintenanceCapabilities =
        settings.runtimeSource === "system"
          ? resolveGeminiMaintenanceCapabilitiesEffect({
              binaryPath: settings.binaryPath,
              env: environment,
            }).pipe(Effect.provideService(FileSystem.FileSystem, fs))
          : Effect.succeed(runtime.maintenanceCapabilities);
      let currentMaintenanceCapabilities = yield* resolveMaintenanceCapabilities;
      // Both probe paths run under this exact managed owner's snapshot
      // mutation permit. Keep only one observed report in memory. A rebuilt
      // owner cannot borrow it, even when it reuses the configured id.
      let lastQuota: {
        readonly source: string;
        readonly accountEmail: string | null;
        readonly report: ServerProviderAccountRateLimits;
      } | null = null;
      const historicalQuota = (source: string | null, observedEmail?: string) => {
        if (!lastQuota || lastQuota.source !== source) {
          lastQuota = null;
          return null;
        }
        const normalizedEmail = observedEmail?.toLowerCase();
        if (
          normalizedEmail !== undefined &&
          lastQuota.accountEmail !== null &&
          lastQuota.accountEmail !== normalizedEmail
        ) {
          lastQuota = null;
          return null;
        }
        // The CLI quota report has no account identifier. On an inconclusive read
        // offer the last observation only as historical for this instance and
        // matching observed email.
        return { ...lastQuota.report, stale: true as const };
      };
      const readQuotaOutcome = Effect.fn("readGeminiQuotaForOwner")(function* (
        cli: QualifiedGeminiCli,
      ) {
        const source = yield* geminiQuotaSource(cli);
        const report = yield* readGeminiAccountRateLimits({
          binaryPath: cli.binaryPath,
          version: cli.version,
          nativeHome: cli.nativeHome,
          environment,
          spawner,
          fs,
        });
        const currentSource = yield* geminiQuotaSource(cli);
        if (source !== currentSource) {
          lastQuota = null;
          return { kind: "empty" } as const;
        }
        if (report.kind === "verification-required") {
          lastQuota = null;
          return report;
        }
        if (report.kind === "empty") {
          lastQuota = null;
          return report;
        }
        if (report.kind === "reported") {
          return { kind: "reported", source, rateLimits: report.rateLimits } as const;
        }
        return { kind: "unavailable", source } as const;
      });
      const resolveQuotaOutcome = (
        outcome:
          | { readonly kind: "empty" }
          | {
              readonly kind: "reported";
              readonly source: string | null;
              readonly rateLimits: ServerProviderAccountRateLimits;
            }
          | { readonly kind: "unavailable"; readonly source: string | null },
        options: { readonly observedEmail?: string; readonly preserveAccountEmail: boolean },
      ): ServerProviderAccountRateLimits | null => {
        if (outcome.kind === "empty") return null;
        if (outcome.kind === "reported") {
          const accountEmail =
            options.observedEmail !== undefined
              ? options.observedEmail.toLowerCase()
              : options.preserveAccountEmail && lastQuota?.source === outcome.source
                ? lastQuota.accountEmail
                : null;
          lastQuota =
            outcome.source === null
              ? null
              : { source: outcome.source, accountEmail, report: outcome.rateLimits };
          return outcome.rateLimits;
        }
        return historicalQuota(outcome.source, options.observedEmail);
      };
      const instanceIdentity = defaultProviderContinuationIdentity({
        driverKind: DRIVER,
        instanceId: input.instanceId,
      });
      const privateHomeScope = geminiPrivateHomeScope(input.nativeHome);
      const continuationIdentity = privateHomeScope
        ? {
            ...instanceIdentity,
            continuationKey: `${instanceIdentity.continuationKey}:home:${privateHomeScope}`,
          }
        : instanceIdentity;
      const snapshotFor = (
        checkedAt: string,
        probe: ProviderProbeResult,
        models: ServerProvider["models"] = [],
        supportsCafeSecrets?: boolean,
        compactAvailable = false,
      ): ServerProvider => ({
        ...buildServerProvider({
          presentation: { displayName: DISPLAY_NAME },
          enabled: input.enabled,
          checkedAt,
          models,
          slashCommands: compactAvailable ? [{ name: "compact" }] : [],
          runtimeCapabilities: {
            liveSteer: "supported",
            threadGoals: "unsupported",
            ...(supportsCafeSecrets !== undefined ? { cafeSecrets: supportsCafeSecrets } : {}),
          },
          probe,
        }),
        driver: DRIVER,
        instanceId: input.instanceId,
        displayName: input.displayName ?? DISPLAY_NAME,
        runtimeSource: settings.runtimeSource,
        ...(input.accentColor ? { accentColor: input.accentColor } : {}),
        continuation: { groupKey: continuationIdentity.continuationKey },
      });
      const pending = {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Checking the configured Antigravity CLI.",
      } satisfies ProviderProbeResult;
      let lastVerificationUrl: string | null = null;
      let scheduleVerificationStatusRefresh: (() => Effect.Effect<void>) | undefined;
      const checkProvider = Effect.gen(function* () {
        lastVerificationUrl = null;
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        if (!input.enabled) return snapshotFor(checkedAt, pending);
        currentMaintenanceCapabilities = yield* resolveMaintenanceCapabilities;
        const { result, qualifiedCli, verificationUrl } = yield* discoverGeminiModels(probeOptions);
        if (result._tag === "Success") {
          const quotaOutcome = yield* readQuotaOutcome(result.success.cli);
          if (quotaOutcome.kind === "verification-required") {
            lastVerificationUrl = quotaOutcome.verificationUrl;
            return snapshotFor(checkedAt, {
              installed: true,
              version: result.success.cli.version,
              status: "warning",
              auth: { status: "unauthenticated" },
              authActions: { login: true, deviceCodeLogin: true, verificationRequired: true },
              message: VERIFICATION_REQUIRED_MESSAGE,
            });
          }
          const authEmail = yield* readGeminiAccountEmail({
            binaryPath: result.success.cli.binaryPath,
            version: result.success.cli.version,
            nativeHome: result.success.cli.nativeHome,
            environment,
            spawner,
            fs,
          });
          const accountRateLimits = resolveQuotaOutcome(quotaOutcome, {
            ...(authEmail !== undefined ? { observedEmail: authEmail } : {}),
            preserveAccountEmail: false,
          });
          return snapshotFor(
            checkedAt,
            {
              installed: true,
              version: result.success.cli.version,
              status: result.success.models.length ? "ready" : "warning",
              auth: {
                status: "authenticated",
                ...(authEmail ? { email: authEmail } : {}),
                ...(result.success.tierLabel ? { label: result.success.tierLabel } : {}),
              },
              authActions: { login: true, deviceCodeLogin: true },
              ...(accountRateLimits ? { accountRateLimits } : {}),
              ...(result.success.models.length
                ? {}
                : { message: "Antigravity CLI did not advertise any selectable Gemini models." }),
            },
            result.success.models,
            result.success.supportsCafeSecrets,
            result.success.compactAvailable,
          );
        }
        const error = result.failure;
        lastVerificationUrl = verificationUrl;
        const unauthenticated =
          (error._tag === "AcpRequestError" && error.code === -32000) || verificationUrl !== null;
        const installed =
          error._tag !== "GeminiCliQualificationError" || error.reason !== "missing";
        const canLogIn =
          installed &&
          (error._tag !== "GeminiCliQualificationError" ||
            error.reason !== "private-home-unsupported");
        const historicalSource =
          !unauthenticated && qualifiedCli ? yield* geminiQuotaSource(qualifiedCli) : null;
        const accountRateLimits = historicalQuota(historicalSource);
        // Discovery can fail after this probe has already qualified the
        // executable. Settings still needs its version to offer the update
        // that may fix ACP. Never borrow a prior probe's version or login.
        const observedVersion =
          qualifiedCli?.version ??
          (error._tag === "GeminiCliQualificationError" &&
          error.reason === "private-home-unsupported"
            ? (error.version ?? null)
            : null);
        return snapshotFor(checkedAt, {
          installed,
          version: observedVersion,
          status: unauthenticated ? "warning" : "error",
          auth: { status: unauthenticated ? "unauthenticated" : "unknown" },
          ...(canLogIn
            ? {
                authActions: {
                  login: true,
                  deviceCodeLogin: true,
                  ...(verificationUrl !== null ? { verificationRequired: true } : {}),
                },
              }
            : {}),
          ...(accountRateLimits ? { accountRateLimits } : {}),
          message:
            error._tag === "GeminiCliQualificationError"
              ? error.message
              : verificationUrl !== null
                ? VERIFICATION_REQUIRED_MESSAGE
                : unauthenticated
                  ? input.nativeHome
                    ? "Sign in to this Gemini account from Settings, then refresh Gemini."
                    : "Sign in to Gemini from Settings or run agy acp --login, then refresh Gemini."
                  : "Cafe Code could not discover Gemini models from the configured Antigravity CLI.",
        });
      });
      const refreshAccountUsage = Effect.gen(function* () {
        // Antigravity can be updated or replaced independently of Cafe. Recheck
        // this exact configuration without reopening an ACP catalog session.
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "cafecode-gemini-usage-version-" });
        const cli = yield* qualifyConfiguredGeminiCli(probeOptions, cwd);
        const quotaOutcome = yield* readQuotaOutcome(cli);
        if (quotaOutcome.kind === "verification-required") {
          lastVerificationUrl = quotaOutcome.verificationUrl;
          if (scheduleVerificationStatusRefresh) {
            yield* scheduleVerificationStatusRefresh();
          }
          return null;
        }
        return resolveQuotaOutcome(quotaOutcome, { preserveAccountEmail: true });
      }).pipe(
        Effect.scoped,
        Effect.catch(() =>
          Effect.sync(() => {
            lastQuota = null;
            return null;
          }),
        ),
      );
      const historyHome = geminiSubagentRecordHome(input.nativeHome, environment);
      const nativeHistory = yield* makeNativeHistory({
        driver: DRIVER,
        instanceId: input.instanceId,
        scope: Effect.succeed(
          historyHome ? historyDigest([historyHome, input.nativeHome]) : undefined,
        ),
        remove: ({ nativeId }) =>
          Effect.scoped(
            Effect.gen(function* () {
              if (!historyHome) return "unavailable" as const;
              const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "cafecode-gemini-history-" });
              const cli = yield* qualifyConfiguredGeminiCli(probeOptions, cwd);
              return yield* removeGeminiHistory({
                id: nativeId,
                binary: cli.binaryPath,
                cwd,
                nativeHome: cli.nativeHome,
                environment,
                spawner,
                exists: fs.exists(
                  historyHome + "/antigravity-cli/conversations/" + nativeId + ".db",
                ),
              });
            }),
          ),
      });
      const adapter = yield* makeGeminiAdapter(settings, {
        nativeHistory,
        instanceId: input.instanceId,
        environment,
        nativeHome: input.nativeHome,
      });
      const baseSnapshot = yield* makeManagedServerProvider({
        maintenanceCapabilities: currentMaintenanceCapabilities,
        getSettings: Effect.succeed(settings),
        streamSettings: Stream.never,
        haveSettingsChanged: () => false,
        initialSnapshot: () =>
          DateTime.now.pipe(Effect.map((now) => snapshotFor(DateTime.formatIso(now), pending))),
        checkProvider,
        enrichSnapshot: ({ snapshot, publishSnapshot }) =>
          enrichProviderSnapshotWithVersionAdvisory(snapshot, currentMaintenanceCapabilities).pipe(
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
          ),
        refreshAccountUsage: ({ snapshot }) => {
          if (!settings.enabled || snapshot.auth.status === "unauthenticated") {
            return Effect.succeed(null);
          }
          // A transient catalogue failure can leave an explicit historical
          // reading without a current auth determination. Only a full status
          // read can re-establish the authorization to request native usage.
          return snapshot.auth.status === "authenticated"
            ? refreshAccountUsage
            : Effect.succeed(undefined);
        },
        // Discovery needs an empty session. Use normal registry admission and
        // explicit refreshes instead of creating native sessions on a timer.
        probePolicy: { initialRefresh: "external" },
        refreshInterval: null,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER,
              instanceId: input.instanceId,
              detail: "Failed to initialize the Gemini provider status.",
              cause,
            }),
        ),
      );
      const snapshot: typeof baseSnapshot = {
        ...baseSnapshot,
        get maintenanceCapabilities() {
          return currentMaintenanceCapabilities;
        },
        get streamChanges() {
          return baseSnapshot.streamChanges;
        },
      };
      scheduleVerificationStatusRefresh = () =>
        snapshot.refresh.pipe(Effect.ignore, Effect.forkIn(ownerScope), Effect.asVoid);
      const geminiLogin = yield* makeGeminiLogin({
        qualifyCli: (cwd) => qualifyConfiguredGeminiCli(probeOptions, cwd),
        environment,
        spawner,
        fs,
        hasSessions: adapter.listSessions().pipe(Effect.map((sessions) => sessions.length > 0)),
        hasVerificationRequired: () => lastVerificationUrl !== null,
        refresh: (snapshot.refreshAfterAccountChange ?? snapshot.refresh).pipe(
          Effect.map((refreshed) => ({
            authenticated: refreshed.auth.status === "authenticated",
            verificationUrl: lastVerificationUrl,
          })),
        ),
      });
      return {
        instanceId: input.instanceId,
        driverKind: DRIVER,
        continuationIdentity,
        displayName: input.displayName,
        accentColor: input.accentColor,
        enabled: input.enabled,
        snapshot,
        nativeHistory,
        adapter: { ...adapter, ...geminiLogin },
        textGeneration,
      };
    }),
};
