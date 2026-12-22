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
import { openMuseHost } from "../muse/transport.ts";
import { defaultProviderContinuationIdentity, type ProviderDriver } from "../ProviderDriver.ts";
import { mergeProviderInstanceEnvironment } from "../ProviderInstanceEnvironment.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "../providerMaintenance.ts";

const DRIVER = ProviderDriverKind.make("muse");
const NAME = "Muse Code";
const decodeSettings = Schema.decodeSync(MuseSettings);
const timestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));

// Existing CLI login only. Do not permit individual hosts to select another
// home, credential file, endpoint, provider or launcher through the ambient
// shell or an instance override. Keep ordinary user/tool environment intact.
const isMuseOverride = (name: string) => /^(?:META|MUSE)_/i.test(name);
const homeSelector =
  /^(?:HOME|USERPROFILE|XDG_(?:CONFIG|DATA|STATE|CACHE)_HOME|APPDATA|LOCALAPPDATA)$/i;

export type MuseDriverEnv = FileSystem.FileSystem | ServerConfig;

export const MuseDriver: ProviderDriver<MuseSettings, MuseDriverEnv> = {
  driverKind: DRIVER,
  metadata: { displayName: NAME, supportsMultipleInstances: false },
  configSchema: MuseSettings,
  defaultConfig: () => decodeSettings({}),
  create: ({
    instanceId,
    displayName,
    accentColor,
    enabled,
    environment,
    processEnvironment,
    config,
    savedEntry,
  }) =>
    Effect.gen(function* () {
      const invalid = (detail: string) =>
        new ProviderDriverError({ driver: DRIVER, instanceId, detail });
      if (savedEntry?.nativeHomeMode === "private") {
        return yield* invalid("Muse Code requires explicit use of the existing CLI login.");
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
      if (environment.some(({ name }) => isMuseOverride(name) || homeSelector.test(name))) {
        return yield* invalid(
          "Remove Meta or Muse environment variables and custom home overrides to use the existing Muse subscription.",
        );
      }
      const admitted = processEnvironment ?? mergeProviderInstanceEnvironment(environment);
      const env = Object.freeze({
        ...Object.fromEntries(Object.entries(admitted).filter(([name]) => !isMuseOverride(name))),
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
            yield* current.verify;
            const catalog = yield* current.catalog.pipe(Effect.result);
            // Do not publish even a valid model list across sign-out or a
            // switch to a stored key during discovery.
            const { tierName, accountRateLimits } = yield* current.verify;
            return {
              ...installed,
              runtimeCapabilities: {
                liveSteer: catalog._tag === "Success" ? "supported" : "unsupported",
                threadGoals: "unsupported",
              },
              auth: {
                status: "authenticated",
                type: "accountLogin",
                label: tierName ?? "Muse subscription",
              },
              ...(accountRateLimits ? { accountRateLimits } : {}),
              status: catalog._tag === "Success" ? "ready" : "error",
              models: catalog._tag === "Success" ? catalog.success.models : [],
              message:
                catalog._tag === "Failure"
                  ? catalog.failure.message
                  : catalog.success.source === "bundledCatalog"
                    ? "Muse Code is using its bundled model list. Refresh to check for more models."
                    : "Muse Code subscription verified.",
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
