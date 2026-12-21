import { parsePersistedServerObservabilitySettings } from "@cafecode/shared/serverSettings";
import { CAFE_CODE_SHELL_ENV_HYDRATED } from "@cafecode/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { nextUUIDv4 } from "@cafecode/shared/nodeUuid";
import * as Ref from "effect/Ref";

import * as DesktopBackendManager from "./DesktopBackendManager.ts";
import * as DesktopProviderDaemonManager from "./DesktopProviderDaemonManager.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";

export interface DesktopBackendConfigurationShape {
  readonly resolve: Effect.Effect<DesktopBackendManager.DesktopBackendStartConfig>;
}

export class DesktopBackendConfiguration extends Context.Service<
  DesktopBackendConfiguration,
  DesktopBackendConfigurationShape
>()("cafecode/desktop/BackendConfiguration") {}

interface BackendObservabilitySettings {
  readonly otlpTracesUrl: Option.Option<string>;
  readonly otlpMetricsUrl: Option.Option<string>;
}

const emptyBackendObservabilitySettings: BackendObservabilitySettings = {
  otlpTracesUrl: Option.none(),
  otlpMetricsUrl: Option.none(),
};

const DESKTOP_BACKEND_ENV_NAMES = [
  "CAFE_CODE_HOME",
  "CAFE_CODE_DATA_PROFILE",
  "CAFE_CODE_PORT",
  "CAFE_CODE_HTTPS_ENABLED",
  "CAFE_CODE_HTTPS_PORT",
  "CAFE_CODE_MODE",
  "CAFE_CODE_NO_BROWSER",
  "CAFE_CODE_HOST",
  "CAFE_CODE_DEV_URL",
  "CAFE_CODE_DESKTOP_DEV",
  "CAFE_CODE_DESKTOP_WS_URL",
  "CAFE_CODE_DESKTOP_LAN_ACCESS",
  "CAFE_CODE_DESKTOP_LAN_HOST",
  "CAFE_CODE_DESKTOP_HTTPS_ENDPOINTS",
  "VITE_DEV_SERVER_URL",
] as const;

const WINDOWS_BACKEND_MANAGED_RUNTIME_ENV_NAMES = [
  "CAFE_CODE_MANAGED_RUNTIME_ROOT",
  "CAFE_CODE_BUNDLED_NODE_DIR",
  "CAFE_CODE_BUNDLED_NPM_PATH",
] as const;

const backendChildEnvPatch = (): Record<string, string | undefined> =>
  Object.fromEntries(DESKTOP_BACKEND_ENV_NAMES.map((name) => [name, undefined] as const));

const trimNonEmptyEnvValue = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
};

const setIfPresent = (
  output: Record<string, string | undefined>,
  name: string,
  value: string | undefined,
) => {
  const normalized = trimNonEmptyEnvValue(value);
  if (normalized !== undefined) {
    output[name] = normalized;
  }
};

function windowsBackendManagedRuntimeEnvPatch(
  environment: DesktopEnvironment.DesktopEnvironmentShape,
): Record<string, string | undefined> {
  if (environment.platform !== "win32") {
    return {};
  }

  const env: Record<string, string | undefined> = {};
  setIfPresent(env, "USERPROFILE", process.env.USERPROFILE ?? environment.homeDirectory);
  setIfPresent(env, "APPDATA", process.env.APPDATA ?? environment.appDataDirectory);
  setIfPresent(
    env,
    "LOCALAPPDATA",
    process.env.LOCALAPPDATA ??
      environment.path.join(environment.homeDirectory, "AppData", "Local"),
  );
  for (const name of WINDOWS_BACKEND_MANAGED_RUNTIME_ENV_NAMES) {
    setIfPresent(env, name, process.env[name]);
  }
  return env;
}

const { logWarning: logBackendConfigurationWarning } = DesktopObservability.makeComponentLogger(
  "desktop-backend-configuration",
);

const readPersistedBackendObservabilitySettings: Effect.Effect<
  BackendObservabilitySettings,
  never,
  FileSystem.FileSystem | DesktopEnvironment.DesktopEnvironment
> = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const exists = yield* fileSystem
    .exists(environment.serverSettingsPath)
    .pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    return emptyBackendObservabilitySettings;
  }

  const raw = yield* fileSystem.readFileString(environment.serverSettingsPath).pipe(Effect.option);
  if (Option.isNone(raw)) {
    yield* logBackendConfigurationWarning(
      "failed to read persisted backend observability settings",
    );
    return emptyBackendObservabilitySettings;
  }

  const parsed = parsePersistedServerObservabilitySettings(raw.value);
  return {
    otlpTracesUrl: Option.fromNullishOr(parsed.otlpTracesUrl),
    otlpMetricsUrl: Option.fromNullishOr(parsed.otlpMetricsUrl),
  };
});

const getOrCreateBootstrapToken = Effect.fn("desktop.backendConfiguration.bootstrapToken")(
  function* (tokenRef: Ref.Ref<Option.Option<string>>) {
    const existing = yield* Ref.get(tokenRef);
    if (Option.isSome(existing)) {
      return existing.value;
    }

    let token = "";
    while (token.length < 48) {
      token += (yield* nextUUIDv4).replace(/-/g, "");
    }
    token = token.slice(0, 48);
    yield* Ref.set(tokenRef, Option.some(token));
    return token;
  },
);

const resolveBackendStartConfig = Effect.fn("desktop.backendConfiguration.resolveStartConfig")(
  function* (input: {
    readonly bootstrapToken: string;
    readonly observabilitySettings: BackendObservabilitySettings;
  }): Effect.fn.Return<
    DesktopBackendManager.DesktopBackendStartConfig,
    never,
    | DesktopEnvironment.DesktopEnvironment
    | DesktopProviderDaemonManager.DesktopProviderDaemonManager
    | DesktopServerExposure.DesktopServerExposure
  > {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const providerDaemon = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    const backendExposure = yield* serverExposure.backendConfig;
    const providerDaemonConfig = Option.getOrUndefined(yield* providerDaemon.currentConfig);
    const drainingProviderDaemons = providerDaemon.currentDrainingConfigs
      ? yield* providerDaemon.currentDrainingConfigs
      : [];

    return {
      executablePath: process.execPath,
      entryPath: environment.backendEntryPath,
      cwd: environment.backendCwd,
      env: {
        ...backendChildEnvPatch(),
        ...windowsBackendManagedRuntimeEnvPatch(environment),
        ...(backendExposure.httpsPort === undefined ? { CAFE_CODE_HTTPS_ENABLED: "false" } : {}),
        ELECTRON_RUN_AS_NODE: "1",
        [CAFE_CODE_SHELL_ENV_HYDRATED]: "1",
      },
      bootstrap: {
        mode: "desktop",
        noBrowser: true,
        port: backendExposure.port,
        ...(backendExposure.httpsPort !== undefined
          ? { httpsPort: backendExposure.httpsPort }
          : {}),
        cafeCodeHome: environment.baseDir,
        configuredCafeCodeHome: environment.configuredBaseDir,
        dataProfile: environment.dataProfile,
        host: backendExposure.bindHost,
        desktopBootstrapToken: input.bootstrapToken,
        ...Option.match(input.observabilitySettings.otlpTracesUrl, {
          onNone: () => ({}),
          onSome: (otlpTracesUrl) => ({ otlpTracesUrl }),
        }),
        ...Option.match(input.observabilitySettings.otlpMetricsUrl, {
          onNone: () => ({}),
          onSome: (otlpMetricsUrl) => ({ otlpMetricsUrl }),
        }),
        ...(providerDaemonConfig ? { providerDaemon: providerDaemonConfig } : {}),
        ...(drainingProviderDaemons.length > 0 ? { drainingProviderDaemons } : {}),
      },
      httpBaseUrl: backendExposure.httpBaseUrl,
      captureOutput: true,
    };
  },
);

export const layer = Layer.effect(
  DesktopBackendConfiguration,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    const providerDaemon = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
    const tokenRef = yield* Ref.make(Option.none<string>());

    return DesktopBackendConfiguration.of({
      resolve: Effect.gen(function* () {
        const bootstrapToken = yield* getOrCreateBootstrapToken(tokenRef);
        const observabilitySettings = yield* readPersistedBackendObservabilitySettings.pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
        );
        return yield* resolveBackendStartConfig({
          bootstrapToken,
          observabilitySettings,
        }).pipe(
          Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
          Effect.provideService(
            DesktopProviderDaemonManager.DesktopProviderDaemonManager,
            providerDaemon,
          ),
          Effect.provideService(DesktopServerExposure.DesktopServerExposure, serverExposure),
        );
      }).pipe(Effect.withSpan("desktop.backendConfiguration.resolve")),
    });
  }),
);
