/**
 * ServerConfig - Runtime configuration services.
 *
 * Defines process-level server configuration and networking helpers used by
 * startup and runtime layers.
 *
 * @module ServerConfig
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as LogLevel from "effect/LogLevel";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import type {
  DrainingProviderDaemonClientConfig,
  ProviderDaemonClientConfig,
  ProviderDaemonId,
} from "@cafecode/contracts";
import { preferredDataProfileHttpPort, type DataProfile } from "@cafecode/shared/dataProfile";

export const DEFAULT_PORT = preferredDataProfileHttpPort("production");

export const RuntimeMode = Schema.Literals(["web", "desktop"]);
export type RuntimeMode = typeof RuntimeMode.Type;

export const StartupPresentation = Schema.Literals(["browser", "headless"]);
export type StartupPresentation = typeof StartupPresentation.Type;

/**
 * ServerDerivedPaths - Derived paths from the base directory.
 */
export interface ServerDerivedPaths {
  readonly stateDir: string;
  readonly dbPath: string;
  readonly keybindingsConfigPath: string;
  readonly systemPromptPath: string;
  readonly settingsPath: string;
  readonly clientSettingsPath: string;
  readonly providerStatusCacheDir: string;
  readonly worktreesDir: string;
  readonly attachmentsDir: string;
  readonly logsDir: string;
  readonly serverLogPath: string;
  readonly serverTracePath: string;
  readonly tlsDir: string;
  readonly httpsCertPath: string;
  readonly httpsKeyPath: string;
  readonly providerLogsDir: string;
  readonly providerEventLogPath: string;
  readonly environmentIdPath: string;
  readonly serverRuntimeStatePath: string;
  readonly secretsDir: string;
}

/**
 * ServerConfigShape - Process/runtime configuration required by the server.
 */
export interface ServerConfigShape extends ServerDerivedPaths {
  readonly logLevel: LogLevel.LogLevel;
  readonly traceMinLevel: LogLevel.LogLevel;
  readonly traceTimingEnabled: boolean;
  readonly traceBatchWindowMs: number;
  readonly traceMaxBytes: number;
  readonly traceMaxFiles: number;
  readonly otlpTracesUrl: string | undefined;
  readonly otlpMetricsUrl: string | undefined;
  readonly otlpExportIntervalMs: number;
  readonly otlpServiceName: string;
  readonly mode: RuntimeMode;
  readonly port: number;
  readonly httpsEnabled: boolean;
  readonly httpsPort: number | undefined;
  readonly host: string | undefined;
  readonly cwd: string;
  readonly baseDir: string;
  /** baseDir is already the effective root; only this parent is bootstrapped. */
  readonly configuredBaseDir?: string;
  readonly dataProfile?: DataProfile;
  readonly staticDir: string | undefined;
  readonly devUrl: URL | undefined;
  readonly noBrowser: boolean;
  readonly startupPresentation: StartupPresentation;
  readonly desktopBootstrapToken: string | undefined;
  /** Exact-child readiness key, admitted only through private desktop bootstrap. */
  readonly desktopReadinessToken?: string;
  readonly startupProgressFd?: 4;
  readonly desktopPowerStateFd?: 5;
  readonly desktopRestartFd?: 6;
  readonly desktopPluginFds?: readonly [7, 8];
  readonly autoBootstrapProjectFromCwd: boolean;
  readonly logWebSocketEvents: boolean;
  readonly providerDaemon?: ProviderDaemonClientConfig | undefined;
  readonly drainingProviderDaemons?: ReadonlyArray<DrainingProviderDaemonClientConfig> | undefined;
  readonly providerDaemonId?: ProviderDaemonId | undefined;
  readonly drainingDaemonIds?: ReadonlyArray<ProviderDaemonId> | undefined;
  readonly providerSupervisor?: ProviderDaemonClientConfig | undefined;
  /** Main Cafe backend port for provider-owned MCP clients. Detached provider
   * runtimes listen elsewhere, so their own `port` is not a valid substitute. */
  readonly cafeMcpPort?: number | undefined;
}

export const deriveServerPaths = Effect.fn(function* (
  baseDir: ServerConfigShape["baseDir"],
  devUrl: ServerConfigShape["devUrl"],
  dataProfile?: DataProfile,
): Effect.fn.Return<ServerDerivedPaths, never, Path.Path> {
  const { join } = yield* Path.Path;
  // Explicit desktop profiles have one persistent leaf across built/watch
  // launches. Legacy standalone server deployments retain their dev URL rule.
  const stateDir = join(
    baseDir,
    dataProfile === undefined && devUrl !== undefined ? "dev" : "userdata",
  );
  const dbPath = join(stateDir, "state.sqlite");
  const attachmentsDir = join(stateDir, "attachments");
  const logsDir = join(stateDir, "logs");
  const tlsDir = join(stateDir, "tls");
  const secretsDir = join(stateDir, "secrets");
  const providerLogsDir = join(logsDir, "provider");
  const providerStatusCacheDir = join(baseDir, "caches");
  return {
    stateDir,
    dbPath,
    keybindingsConfigPath: join(stateDir, "keybindings.json"),
    systemPromptPath: join(stateDir, "system-prompt.md"),
    settingsPath: join(stateDir, "settings.json"),
    clientSettingsPath: join(stateDir, "client-settings.json"),
    providerStatusCacheDir,
    worktreesDir: join(baseDir, "worktrees"),
    attachmentsDir,
    logsDir,
    serverLogPath: join(logsDir, "server.log"),
    serverTracePath: join(logsDir, "server.trace.ndjson"),
    tlsDir,
    httpsCertPath: join(tlsDir, "server-cert.pem"),
    httpsKeyPath: join(secretsDir, "https-server-key.pem"),
    providerLogsDir,
    providerEventLogPath: join(providerLogsDir, "events.log"),
    environmentIdPath: join(stateDir, "environment-id"),
    serverRuntimeStatePath: join(stateDir, "server-runtime.json"),
    secretsDir,
  };
});

export const ensureServerDirectories = Effect.fn(function* (derivedPaths: ServerDerivedPaths) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  yield* Effect.all(
    [
      fs.makeDirectory(derivedPaths.stateDir, { recursive: true }),
      fs.makeDirectory(derivedPaths.logsDir, { recursive: true }),
      fs.makeDirectory(derivedPaths.tlsDir, { recursive: true }),
      fs.makeDirectory(derivedPaths.providerLogsDir, { recursive: true }),
      fs.makeDirectory(derivedPaths.attachmentsDir, { recursive: true }),
      fs.makeDirectory(derivedPaths.worktreesDir, { recursive: true }),
      fs.makeDirectory(path.dirname(derivedPaths.keybindingsConfigPath), { recursive: true }),
      fs.makeDirectory(path.dirname(derivedPaths.settingsPath), { recursive: true }),
      fs.makeDirectory(path.dirname(derivedPaths.clientSettingsPath), { recursive: true }),
      fs.makeDirectory(derivedPaths.providerStatusCacheDir, { recursive: true }),
      fs.makeDirectory(path.dirname(derivedPaths.serverRuntimeStatePath), { recursive: true }),
      fs.makeDirectory(derivedPaths.secretsDir, { recursive: true }),
    ],
    { concurrency: "unbounded" },
  );

  // Older Cafe builds created this stable identifier for outbound product
  // analytics. It has no runtime purpose now that analytics are removed, so
  // delete it without reading or logging its contents. Cleanup is best effort:
  // a stale file must never prevent the server from starting.
  yield* fs
    .remove(path.join(derivedPaths.stateDir, "anonymous-id"), { force: true })
    .pipe(Effect.ignore);
});

/**
 * ServerConfig - Service tag for server runtime configuration.
 */
export class ServerConfig extends Context.Service<ServerConfig, ServerConfigShape>()(
  "cafecode/config/ServerConfig",
) {
  static readonly layerTest = (cwd: string, baseDirOrPrefix: string | { prefix: string }) =>
    Layer.effect(
      ServerConfig,
      Effect.gen(function* () {
        const devUrl = undefined;

        const fs = yield* FileSystem.FileSystem;
        const baseDir =
          typeof baseDirOrPrefix === "string"
            ? baseDirOrPrefix
            : yield* fs.makeTempDirectoryScoped({ prefix: baseDirOrPrefix.prefix });
        const derivedPaths = yield* deriveServerPaths(baseDir, devUrl);
        yield* ensureServerDirectories(derivedPaths);

        return {
          logLevel: "Error",
          traceMinLevel: "Info",
          traceTimingEnabled: true,
          traceBatchWindowMs: 200,
          traceMaxBytes: 10 * 1024 * 1024,
          traceMaxFiles: 10,
          otlpTracesUrl: undefined,
          otlpMetricsUrl: undefined,
          otlpExportIntervalMs: 10_000,
          otlpServiceName: "cafe-code-server",
          cwd,
          baseDir,
          ...derivedPaths,
          mode: "web",
          autoBootstrapProjectFromCwd: false,
          logWebSocketEvents: false,
          providerDaemon: undefined,
          drainingProviderDaemons: undefined,
          providerDaemonId: undefined,
          drainingDaemonIds: undefined,
          providerSupervisor: undefined,
          port: 0,
          httpsEnabled: false,
          httpsPort: undefined,
          host: undefined,
          desktopBootstrapToken: undefined,
          staticDir: undefined,
          devUrl,
          noBrowser: false,
          startupPresentation: "browser",
        } satisfies ServerConfigShape;
      }),
    );
}

export const resolveStaticDir = Effect.fn(function* () {
  const { join, resolve } = yield* Path.Path;
  const { exists } = yield* FileSystem.FileSystem;
  const bundledClient = resolve(join(import.meta.dirname, "client"));
  const bundledStat = yield* exists(join(bundledClient, "index.html")).pipe(
    Effect.orElseSucceed(() => false),
  );
  if (bundledStat) {
    return bundledClient;
  }

  const monorepoClient = resolve(join(import.meta.dirname, "../../web/dist"));
  const monorepoStat = yield* exists(join(monorepoClient, "index.html")).pipe(
    Effect.orElseSucceed(() => false),
  );
  if (monorepoStat) {
    return monorepoClient;
  }
  return undefined;
});
