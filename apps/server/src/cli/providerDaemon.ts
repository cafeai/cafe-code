import { ProviderDaemonBootstrap } from "@cafecode/contracts";
import { cafeCodeConfigWithDefault } from "@cafecode/shared/compatEnv";
import { resolveBootstrappedDataProfile } from "@cafecode/shared/dataProfile";
import { prepareDebugDataProfile } from "@cafecode/shared/dataProfileStorage";
import * as Config from "effect/Config";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as LogLevel from "effect/LogLevel";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { Command, GlobalFlag } from "effect/unstable/cli";

import { readBootstrapEnvelope } from "../bootstrap.ts";
import {
  deriveServerPaths,
  ensureServerDirectories,
  ServerConfig,
  type ServerConfigShape,
} from "../config.ts";
import { runProviderDaemonServerForever } from "../providerDaemon/ProviderDaemonServer.ts";
import { ProviderDaemonRuntimeLive } from "../providerDaemon/ProviderDaemonRuntime.ts";
import { PROVIDER_SUPERVISOR_PROTOCOL_VERSION } from "../providerDaemon/ProviderSupervisorProcessManager.ts";
import { ObservabilityLive } from "../observability/Layers/Observability.ts";
import { APPLICATION_VERSION } from "../applicationVersion.ts";
import { bootstrapFdFlag } from "./config.ts";

class ProviderDaemonCliError extends Data.TaggedError("ProviderDaemonCliError")<{
  readonly message: string;
}> {}

const providerDaemonTraceMinLevelConfig = cafeCodeConfigWithDefault(
  "CAFE_CODE_TRACE_MIN_LEVEL",
  Config.logLevel,
  "Info",
);

export const resolveProviderDaemonServerConfig = (input: {
  readonly bootstrap: ProviderDaemonBootstrap;
  readonly logLevel: LogLevel.LogLevel;
  readonly traceMinLevel?: LogLevel.LogLevel;
  readonly runtimeRole: "provider-daemon" | "provider-supervisor";
  readonly providerSupervisor?: ServerConfigShape["providerSupervisor"];
}): Effect.Effect<
  ServerConfigShape,
  PlatformError.PlatformError | ProviderDaemonCliError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const traceMinLevel =
      input.traceMinLevel ??
      (yield* providerDaemonTraceMinLevelConfig
        .asEffect()
        .pipe(Effect.catch(() => Effect.succeed("Info" as const))));
    const { dataProfile, configuredBaseDir, baseDir } = yield* Effect.try({
      try: () => resolveBootstrappedDataProfile(input.bootstrap, path),
      catch: () =>
        new ProviderDaemonCliError({
          message:
            "Provider runtime data profile bootstrap is incomplete or inconsistent. No profile was opened.",
        }),
    });
    if (dataProfile === "debug") {
      yield* Effect.tryPromise({
        try: () => prepareDebugDataProfile(configuredBaseDir),
        catch: () =>
          new ProviderDaemonCliError({
            message:
              "Debug data profile is unavailable or unsafe. Production data was not selected.",
          }),
      });
    }
    const derivedPaths = yield* deriveServerPaths(baseDir, undefined, dataProfile);
    yield* ensureServerDirectories(derivedPaths);

    return {
      logLevel: input.logLevel,
      traceMinLevel,
      traceTimingEnabled: true,
      traceBatchWindowMs: 200,
      traceMaxBytes: 10 * 1024 * 1024,
      traceMaxFiles: 10,
      otlpTracesUrl: input.bootstrap.otlpTracesUrl,
      otlpMetricsUrl: input.bootstrap.otlpMetricsUrl,
      otlpExportIntervalMs: 10_000,
      otlpServiceName: `cafe-code-${input.runtimeRole}`,
      mode: "desktop",
      port: input.bootstrap.port ?? 1,
      httpsEnabled: false,
      httpsPort: undefined,
      cwd: process.cwd(),
      baseDir,
      ...(dataProfile === undefined ? {} : { dataProfile, configuredBaseDir }),
      ...derivedPaths,
      // Detached provider runtimes cannot safely depend on Electron-owned
      // stdout/stderr pipes. Give each runtime role a child-owned trace file so
      // diagnostics survive desktop restarts without two processes rotating the
      // backend's `server.trace.ndjson` concurrently.
      serverTracePath: path.join(
        derivedPaths.logsDir,
        input.bootstrap.daemonId !== undefined
          ? `${input.runtimeRole}-${input.bootstrap.daemonId}.trace.ndjson`
          : `${input.runtimeRole}.trace.ndjson`,
      ),
      host: input.bootstrap.host ?? "127.0.0.1",
      staticDir: undefined,
      devUrl: undefined,
      noBrowser: true,
      startupPresentation: "headless",
      desktopBootstrapToken: undefined,
      autoBootstrapProjectFromCwd: false,
      logWebSocketEvents: false,
      providerDaemon: undefined,
      providerDaemonId: input.bootstrap.daemonId,
      drainingDaemonIds: input.bootstrap.drainingDaemonIds,
      providerSupervisor: input.providerSupervisor,
      cafeMcpPort: input.bootstrap.cafeMcpPort,
      ...(input.bootstrap.startupProgressFd === 4 ? { startupProgressFd: 4 as const } : {}),
    } satisfies ServerConfigShape;
  });

export const runProviderDaemonCommand = (flags: { readonly bootstrapFd: Option.Option<number> }) =>
  Effect.gen(function* () {
    const logLevelOption = yield* GlobalFlag.LogLevel;
    const logLevel = Option.getOrElse(logLevelOption, () => "Info" as const);
    const bootstrapFd = Option.getOrUndefined(flags.bootstrapFd);
    if (bootstrapFd === undefined) {
      return yield* new ProviderDaemonCliError({
        message: "provider-daemon requires --bootstrap-fd.",
      });
    }

    const bootstrapEnvelope = yield* readBootstrapEnvelope(ProviderDaemonBootstrap, bootstrapFd);
    const bootstrap = Option.getOrUndefined(bootstrapEnvelope);
    if (bootstrap === undefined) {
      return yield* new ProviderDaemonCliError({
        message: "provider-daemon bootstrap envelope was not available.",
      });
    }
    if (bootstrap.mode !== "provider-daemon") {
      return yield* new ProviderDaemonCliError({
        message: `provider-daemon received invalid bootstrap mode ${bootstrap.mode}.`,
      });
    }

    const baseConfig = yield* resolveProviderDaemonServerConfig({
      bootstrap,
      logLevel,
      runtimeRole: "provider-daemon",
    });
    yield* Effect.logInfo("provider daemon using local provider runtime", {
      reason:
        "automatic provider-supervisor handoff is disabled until supervisor restart/fallback preserves the provider registry",
    });

    const runtimeLayer = ObservabilityLive.pipe(
      // ProviderDaemonRuntimeLive retains its scoped FetchHttpClient service;
      // provide it to observability serially because Layer.mergeAll constructs
      // siblings in parallel and cannot satisfy that dependency edge.
      Layer.provideMerge(ProviderDaemonRuntimeLive),
      Layer.provideMerge(Layer.succeed(ServerConfig, baseConfig)),
    );

    return yield* runProviderDaemonServerForever({
      mode: "provider-daemon",
      ...(bootstrap.daemonId !== undefined ? { daemonId: bootstrap.daemonId } : {}),
      ...(bootstrap.drainingDaemonIds !== undefined
        ? { drainingDaemonIds: bootstrap.drainingDaemonIds }
        : {}),
      transport: bootstrap.transport ?? "tcp",
      ...(bootstrap.host !== undefined ? { host: bootstrap.host } : {}),
      ...(bootstrap.port !== undefined ? { port: bootstrap.port } : {}),
      ...(bootstrap.socketPath !== undefined ? { socketPath: bootstrap.socketPath } : {}),
      token: bootstrap.token,
      version: APPLICATION_VERSION,
      protocolVersion: PROVIDER_SUPERVISOR_PROTOCOL_VERSION,
      ...(bootstrap.runtimeBuildId !== undefined
        ? { runtimeBuildId: bootstrap.runtimeBuildId }
        : {}),
      ...(bootstrap.windowsOwnershipId !== undefined
        ? { windowsOwnershipId: bootstrap.windowsOwnershipId }
        : {}),
    }).pipe(Effect.provide(runtimeLayer));
  });

export const runProviderSupervisorCommand = (flags: {
  readonly bootstrapFd: Option.Option<number>;
}) =>
  Effect.gen(function* () {
    const logLevelOption = yield* GlobalFlag.LogLevel;
    const logLevel = Option.getOrElse(logLevelOption, () => "Info" as const);
    const bootstrapFd = Option.getOrUndefined(flags.bootstrapFd);
    if (bootstrapFd === undefined) {
      return yield* new ProviderDaemonCliError({
        message: "provider-supervisor requires --bootstrap-fd.",
      });
    }

    const bootstrapEnvelope = yield* readBootstrapEnvelope(ProviderDaemonBootstrap, bootstrapFd);
    const bootstrap = Option.getOrUndefined(bootstrapEnvelope);
    if (bootstrap === undefined) {
      return yield* new ProviderDaemonCliError({
        message: "provider-supervisor bootstrap envelope was not available.",
      });
    }
    if (bootstrap.mode !== "provider-supervisor") {
      return yield* new ProviderDaemonCliError({
        message: `provider-supervisor received invalid bootstrap mode ${bootstrap.mode}.`,
      });
    }

    const config = yield* resolveProviderDaemonServerConfig({
      bootstrap,
      logLevel,
      runtimeRole: "provider-supervisor",
    });

    const runtimeLayer = ObservabilityLive.pipe(
      Layer.provideMerge(ProviderDaemonRuntimeLive),
      Layer.provideMerge(Layer.succeed(ServerConfig, config)),
    );

    return yield* runProviderDaemonServerForever({
      mode: "provider-supervisor",
      transport: bootstrap.transport ?? "tcp",
      ...(bootstrap.host !== undefined ? { host: bootstrap.host } : {}),
      ...(bootstrap.port !== undefined ? { port: bootstrap.port } : {}),
      ...(bootstrap.socketPath !== undefined ? { socketPath: bootstrap.socketPath } : {}),
      token: bootstrap.token,
      version: APPLICATION_VERSION,
      protocolVersion: PROVIDER_SUPERVISOR_PROTOCOL_VERSION,
      ...(bootstrap.runtimeBuildId !== undefined
        ? { runtimeBuildId: bootstrap.runtimeBuildId }
        : {}),
      ...(bootstrap.windowsOwnershipId !== undefined
        ? { windowsOwnershipId: bootstrap.windowsOwnershipId }
        : {}),
    }).pipe(Effect.provide(runtimeLayer));
  });

export const providerDaemonCommand = Command.make("provider-daemon", {
  bootstrapFd: bootstrapFdFlag,
}).pipe(
  Command.withDescription("Run the minimal Cafe Code provider mini-daemon."),
  Command.withHandler((flags) => runProviderDaemonCommand(flags)),
);

export const providerSupervisorCommand = Command.make("provider-supervisor", {
  bootstrapFd: bootstrapFdFlag,
}).pipe(
  Command.withDescription("Run the detached Cafe Code provider supervisor."),
  Command.withHandler((flags) => runProviderSupervisorCommand(flags)),
);
