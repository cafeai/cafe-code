import {
  MuseSettings,
  ProviderDriverKind,
  TextGenerationError,
  type ServerProvider,
} from "@cafecode/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../../config.ts";
import { ProviderDriverError } from "../Errors.ts";
import { makeMuseAdapter } from "../Layers/MuseAdapter.ts";
import { makeManagedServerProvider } from "../makeManagedServerProvider.ts";
import { makeMuseAccount } from "../muse/account.ts";
import { isMuseAccountOverride, isMuseOverride } from "../muse/profile.ts";
import { openMuseHost } from "../muse/transport.ts";
import { defaultProviderContinuationIdentity, type ProviderDriver } from "../ProviderDriver.ts";
import { mergeProviderInstanceEnvironment } from "../ProviderInstanceEnvironment.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "../providerMaintenance.ts";

const DRIVER = ProviderDriverKind.make("muse");
const NAME = "Muse Code";
const decodeSettings = Schema.decodeSync(MuseSettings);
const timestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));

// MSP AccountState.label is display metadata. Publish it only for a
// rechecked browser login and never interpret it as a stable account ID.
function loginDisplay(label?: string, plan?: string): ServerProvider["auth"] {
  const identity = label && !/\p{Cf}/u.test(label) ? label : undefined;
  const email =
    identity && /^[^\s@<>]+@[^\s@<>.]+(?:\.[^\s@<>.]+)+$/u.test(identity) ? identity : undefined;
  return {
    status: "authenticated",
    type: "accountLogin",
    ...(email ? { email } : {}),
    label: (!email && identity) || plan || "Muse Code",
  };
}

export type MuseDriverEnv = FileSystem.FileSystem | ServerConfig;

export const MuseDriver: ProviderDriver<MuseSettings, MuseDriverEnv> = {
  driverKind: DRIVER,
  metadata: { displayName: NAME, supportsMultipleInstances: true },
  configSchema: MuseSettings,
  defaultConfig: () => decodeSettings({}),
  create: ({
    instanceId,
    displayName,
    accentColor,
    enabled,
    environment,
    processEnvironment,
    nativeHome,
    config,
    savedEntry,
  }) =>
    Effect.gen(function* () {
      const invalid = (detail: string) =>
        new ProviderDriverError({ driver: DRIVER, instanceId, detail });
      const privateProfile = savedEntry?.nativeHomeMode === "private";
      if (
        privateProfile !== (nativeHome !== undefined) ||
        (privateProfile && (!savedEntry.accountGeneration || !processEnvironment))
      ) {
        return yield* invalid("Muse Code could not resolve this account's private profile.");
      }
      // The settings decoder drops excess keys. Inspect the original envelope
      // as well so a stored apiKey can never look like a configured login.
      const rawConfig = savedEntry?.config ?? config;
      if (
        typeof rawConfig !== "object" ||
        Object.keys(rawConfig).some((field) => !Object.hasOwn(MuseSettings.fields, field))
      ) {
        return yield* invalid(
          "Muse Code accepts only the CLI path and enabled setting. Remove API keys and other overrides.",
        );
      }
      if (environment.some(({ name }) => isMuseAccountOverride(name))) {
        return yield* invalid(
          "Remove Meta or Muse environment variables and custom home overrides to use a Muse subscription.",
        );
      }
      const admitted = processEnvironment ?? mergeProviderInstanceEnvironment(environment);
      const env = Object.freeze({
        ...Object.fromEntries(Object.entries(admitted).filter(([name]) => !isMuseOverride(name))),
        // Muse defaults to the system credential store even under a new HOME.
        // The only allowed backend selector is Cafe's private file backend.
        ...(privateProfile ? { TBH_CREDENTIAL_BACKEND: "file" } : {}),
        MUSE_NO_AUTO_UPDATE: "1",
      });
      const fs = yield* FileSystem.FileSystem;
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: DRIVER,
        instanceId,
      });
      const initial = (checkedAt: string): ServerProvider => ({
        instanceId,
        driver: DRIVER,
        displayName: displayName ?? NAME,
        ...(accentColor ? { accentColor } : {}),
        continuation: { groupKey: continuationIdentity.continuationKey },
        enabled,
        installed: false,
        version: null,
        status: enabled ? "warning" : "disabled",
        auth: { status: "unknown" },
        ...(enabled && savedEntry?.accountGeneration
          ? { authActions: { login: true, deviceCodeLogin: true } }
          : {}),
        checkedAt,
        models: [],
        slashCommands: [],
        skills: [],
        runtimeCapabilities: { liveSteer: "unsupported", threadGoals: "unsupported" },
        message: enabled ? "Checking the Muse Code subscription." : "Muse Code is disabled.",
      });

      const checkProvider = Effect.gen(function* () {
        const base = initial(yield* timestamp);
        if (!enabled) return base;
        // Discovery never opens a chat. Own the scratch directory outside
        // the native process so it survives until its actual close.
        const probe = Effect.gen(function* () {
          const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "cafecode-muse-catalog-" });
          let account: ReturnType<typeof makeMuseAccount> | undefined;
          const opened = yield* openMuseHost({
            binaryPath: config.binaryPath,
            env,
            nativeHome,
            cwd,
            discovery: true,
            onNotification: (method) => {
              if (method === "account/changed") account?.invalidate();
            },
          }).pipe(Effect.result);
          if (opened._tag === "Failure") {
            return {
              ...base,
              installed: opened.failure.reason !== "missing",
              status: "error",
              message: opened.failure.message,
            } satisfies ServerProvider;
          }
          account = makeMuseAccount(opened.success);
          const installed = { ...base, installed: true, version: opened.success.version };
          const current = account;
          return yield* Effect.gen(function* () {
            const observed = yield* current.inspect;
            if (!observed.active)
              return {
                ...installed,
                auth: loginDisplay(observed.label),
                status: "error",
                message: observed.message,
              } satisfies ServerProvider;
            const catalog = yield* current.catalog.pipe(Effect.result);
            // Do not publish even a valid model list across sign-out or a
            // switch to a stored key during discovery.
            const { label, tierName, accountRateLimits } = yield* current.verify;
            return {
              ...installed,
              runtimeCapabilities: {
                liveSteer: catalog._tag === "Success" ? "supported" : "unsupported",
                threadGoals: "unsupported",
              },
              auth: loginDisplay(label, tierName),
              ...(accountRateLimits ? { accountRateLimits } : {}),
              status: catalog._tag === "Success" ? "ready" : "error",
              models: catalog._tag === "Success" ? catalog.success.models : [],
              message:
                catalog._tag === "Failure"
                  ? catalog.failure.message
                  : catalog.success.source === "bundledCatalog"
                    ? "Muse Code is using its bundled model list. Refresh to check for more models."
                    : undefined,
            } satisfies ServerProvider;
          }).pipe(
            Effect.catch((error) =>
              Effect.succeed({
                ...installed,
                status: error.reason === "signedOut" ? "warning" : "error",
                auth: { status: error.reason === "signedOut" ? "unauthenticated" : "unknown" },
                message: error.message,
              } satisfies ServerProvider),
            ),
          );
        });
        return yield* probe.pipe(
          Effect.timeout("15 seconds"),
          Effect.scoped,
          Effect.catch(() =>
            Effect.succeed({
              ...base,
              status: "error",
              message:
                "Could not complete the Muse Code check. Check the CLI and refresh this provider.",
            } satisfies ServerProvider),
          ),
        );
      });

      const snapshot = yield* makeManagedServerProvider({
        maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
          provider: DRIVER,
          packageName: null,
        }),
        getSettings: Effect.succeed(config),
        streamSettings: Stream.never,
        haveSettingsChanged: () => false,
        initialSnapshot: () => timestamp.pipe(Effect.map(initial)),
        checkProvider,
        // The registry admits initial discovery. Settings refresh and the
        // timer then share one bounded observation of login, plan and models.
        probePolicy: { initialRefresh: "external" },
        refreshInterval: Duration.minutes(5),
      }).pipe(Effect.mapError(() => invalid("Could not initialize Muse Code discovery.")));

      const adapter = yield* makeMuseAdapter({
        enabled,
        binaryPath: config.binaryPath,
        env,
        nativeHome,
        refresh: (snapshot.refreshAfterAccountChange ?? snapshot.refresh).pipe(
          Effect.map((provider) => provider.auth),
        ),
        instanceId,
        instanceGeneration: savedEntry?.accountGeneration,
      });
      return {
        instanceId,
        driverKind: DRIVER,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot,
        adapter,
        textGeneration: {
          generateThreadTitle: () =>
            Effect.fail(
              new TextGenerationError({
                operation: "generateThreadTitle",
                detail:
                  "Select another provider for automatic titles. Muse Code is available for interactive chats.",
              }),
            ),
        },
      };
    }),
};
