// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs/promises";
import * as crypto from "node:crypto";
import * as path from "node:path";

import {
  PROVIDER_DAEMON_HEALTH_PATH,
  PROVIDER_DAEMON_LEASES_PATH,
  PROVIDER_DAEMON_LIVENESS_PATH,
  PROVIDER_DAEMON_STARTUP_READINESS_PATH,
  ProviderDaemonBootstrap,
  ProviderDaemonHealth,
  ProviderDaemonLeaseRequest,
  ProviderDaemonLeaseResponse,
  ProviderDaemonLiveness,
  ProviderDaemonStartupReadiness,
  ProviderDaemonMarker,
  type DrainingProviderDaemonClientConfig,
  type ProviderDaemonClientConfig,
  type ProviderDaemonHealth as ProviderDaemonHealthValue,
  type ProviderDaemonLeaseResponse as ProviderDaemonLeaseResponseValue,
  type ProviderDaemonLiveness as ProviderDaemonLivenessValue,
  type ProviderDaemonStartupReadiness as ProviderDaemonStartupReadinessValue,
  type ProviderDaemonMarker as ProviderDaemonMarkerValue,
} from "@cafecode/contracts";
import { requestProviderDaemonJson } from "@cafecode/shared/providerDaemonHttp";
import { CAFE_CODE_SHELL_ENV_HYDRATED } from "@cafecode/shared/shell";
import { sourceDebugBuildFingerprint } from "@cafecode/shared/sourceDebugBuild";
import {
  BACKEND_STARTUP_PROGRESS_FD,
  makeProviderDaemonStartupProgressTracker,
  type ProviderDaemonStartupProgress,
} from "@cafecode/shared/backendStartupProgress";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { performance } from "node:perf_hooks";

import * as DesktopDebugServer from "../debug/DesktopDebugServer.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import {
  DesktopProviderDaemonNativeControl,
  ProviderDaemonNativeControlError,
  type DesktopProviderDaemonNativeController,
} from "./DesktopProviderDaemonNativeControl.ts";
import { makeWindowsDesktopProviderDaemonManager } from "./WindowsDesktopProviderDaemonManager.ts";
import * as NetService from "@cafecode/shared/Net";
import { dataProfileIdentity } from "@cafecode/shared/dataProfileIdentity";
import { observeProviderDaemonProcess } from "@cafecode/shared/providerDaemonProcess";
import {
  captureProviderDaemonStartupRetirementEvidence,
  providerDaemonRetirementRequest,
  reconcileProviderDaemonStartupRetirement,
  retireProviderDaemonForStartup,
  verifyProviderDaemonStartupRetirementEvidence,
  type ProviderDaemonStartupRetirementEvidence,
} from "./DesktopProviderDaemonRetirement.ts";
import {
  MAX_DRAINING_PROVIDER_DAEMONS,
  discoverDrainingProviderDaemons,
  drainProviderDaemonForStartup,
  isAllowedProviderDaemonIpcSocketPath,
  providerDaemonDrainRequest,
  retireDrainingProviderDaemons,
  verifyDrainingDaemonUpdateReadiness,
  type TrackedDrainingDaemon,
} from "./DesktopProviderDaemonDraining.ts";

const PROVIDER_DAEMON_READINESS_TIMEOUT_MS = 30_000;
const PROVIDER_DAEMON_READINESS_INTERVAL_MS = 100;
const PROVIDER_DAEMON_PROTOCOL_VERSION = 1;
const PROVIDER_DAEMON_SPAWN_ATTEMPTS = 2;
// Each HTTP observation already has a five-second deadline. One retry absorbs
// a short SQLite/transport stall while keeping adoption below startup's budget.
const PROVIDER_DAEMON_ADOPTION_RETRY_DELAY_MS = 250;

const DESKTOP_PROVIDER_DAEMON_ENV_NAMES = [
  "CAFE_CODE_HOME",
  "CAFE_CODE_DATA_PROFILE",
  "CAFE_CODE_PORT",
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

const providerDaemonChildEnvPatch = (): Record<string, string | undefined> =>
  Object.fromEntries(DESKTOP_PROVIDER_DAEMON_ENV_NAMES.map((name) => [name, undefined] as const));

const encodeProviderDaemonBootstrapJson = Schema.encodeEffect(
  Schema.fromJsonString(ProviderDaemonBootstrap),
);
const encodeProviderDaemonMarkerJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderDaemonMarker),
);
const decodeProviderDaemonMarkerJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ProviderDaemonMarker),
);
const encodeProviderDaemonLeaseRequestJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderDaemonLeaseRequest),
);
const decodeProviderDaemonLeaseResponseJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderDaemonLeaseResponse),
);
const decodeProviderDaemonHealthJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderDaemonHealth),
);
const decodeProviderDaemonLivenessJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderDaemonLiveness),
);

const decodeProviderDaemonStartupReadinessJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderDaemonStartupReadiness),
);

// The watchdog has already verified this response against the current owner.
// Keep only its display fields; omit them whenever a new owner takes over.
type ObservedDaemonBuild = Pick<ProviderDaemonLivenessValue, "version" | "sourceRevision">;

export interface DesktopProviderDaemonSnapshot {
  readonly observedBuild?: ObservedDaemonBuild;
  readonly status: "idle" | "starting" | "running" | "error";
  readonly pid: Option.Option<number>;
  readonly endpoint: Option.Option<ProviderDaemonClientConfig>;
  readonly adoptedExistingProcess: boolean;
  readonly lastHealth: Option.Option<ProviderDaemonHealthValue>;
  readonly lastError: Option.Option<string>;
  readonly markerPath: string;
  readonly credentialPath: string;
  readonly runtimeBuildId: string;
  readonly lastEnsureRunningDurationMs: Option.Option<number>;
  readonly lastAdoptionDurationMs: Option.Option<number>;
  readonly lastSpawnDurationMs: Option.Option<number>;
  readonly lastHealthRefreshDurationMs: Option.Option<number>;
  readonly healthRefreshCount: number;
  readonly healthRefreshFailureCount: number;
  readonly recoveryCount: number;
  readonly lastRecoveryAt: Option.Option<string>;
  readonly lastRecoveryReason: Option.Option<string>;
}

export interface DesktopProviderDaemonManagerShape {
  /** Bounded, content-free feedback from the current owned startup attempt. */
  readonly startupProgress?: Stream.Stream<ProviderDaemonStartupProgress>;
  /** Configure the main backend loopback port before daemon adoption/spawn. */
  readonly configureCafeMcpPort?: (port: number) => Effect.Effect<void>;
  readonly ensureRunning: Effect.Effect<ProviderDaemonClientConfig>;
  /** Explicit startup-dialog confirmation only; never a watchdog recovery. */
  readonly restartForStartup?: (
    expectedRecoveryId: string,
  ) => Effect.Effect<ProviderDaemonClientConfig>;
  readonly cancelStartupRecovery?: (expectedRecoveryId: string) => Effect.Effect<void>;
  /**
   * Replace an unhealthy provider daemon and issue a fresh desktop lease.
   * Callers must restart the backend afterward because its lease capability is
   * immutable bootstrap data and is intentionally not shared through globals.
   */
  readonly recover: (
    reason: string,
    expectedOwnershipId?: string,
  ) => Effect.Effect<ProviderDaemonClientConfig>;
  /** Windows only: a PID can remain present after its original owner exits. */
  readonly observeProcessOwnership?: Effect.Effect<{
    readonly status: "same-process" | "different-process" | "exited" | "unknown";
    readonly ownershipId?: string;
  }>;
  readonly currentConfig: Effect.Effect<Option.Option<ProviderDaemonClientConfig>>;
  readonly currentDrainingConfigs?: Effect.Effect<
    ReadonlyArray<DrainingProviderDaemonClientConfig>
  >;
  /**
   * Read-only update preflight. A successful observation grants no new process
   * authority: the existing guarded Stop must still confirm native exit before
   * the updater may destroy windows or invoke the installer.
   *
   * Optional only for compatibility with older/injected service layers. The
   * updater must refuse installation when this capability is absent.
   */
  readonly prepareForUpdate?: Effect.Effect<void>;
  /**
   * Probe only authenticated process liveness. This path is deliberately
   * independent of provider adapters and SQLite so long-running workload
   * pressure cannot trigger destructive false-positive daemon recovery.
   */
  readonly probeLiveness: Effect.Effect<Option.Option<ProviderDaemonLivenessValue>>;
  readonly refreshHealth: Effect.Effect<Option.Option<ProviderDaemonHealthValue>>;
  readonly refreshActiveSessionCount?: Effect.Effect<Option.Option<number>>;
  readonly snapshot: Effect.Effect<DesktopProviderDaemonSnapshot>;
  readonly stop: Effect.Effect<void>;
}

export class DesktopProviderDaemonManager extends Context.Service<
  DesktopProviderDaemonManager,
  DesktopProviderDaemonManagerShape
>()("cafecode/desktop/ProviderDaemonManager") {}

type ProviderDaemonStartupFailurePhase =
  | "ipc-preparation"
  | "child-spawn"
  | "recovery-publication"
  | "startup-readiness"
  | "desktop-lease";

class ProviderDaemonSpawnError extends Data.TaggedError("ProviderDaemonSpawnError")<{
  readonly cause: unknown;
  readonly startupPhase?: ProviderDaemonStartupFailurePhase;
  readonly startupFailure?: "deadline" | "child-exited" | "identity" | "operation-failed";
}> {
  override get message() {
    return this.cause instanceof Error
      ? this.cause.message
      : "Failed to spawn Cafe Code provider daemon.";
  }
}

/** Uncertain child exit is a terminal defect, never an automatic spawn retry. */
export class ProviderDaemonTerminationUnconfirmedError extends Data.TaggedError(
  "ProviderDaemonTerminationUnconfirmedError",
)<{}> {
  override get message() {
    return "Provider daemon exit could not be confirmed; its process and recovery files were preserved. Retry connection.";
  }
}

/**
 * Bound waiting for the actual child exit event, not merely sending a signal.
 * Effect's forceKillAfter wraps signal delivery before its exit wait; it cannot
 * bound a Node child trapped inside synchronous SQLite. Only this exact handle
 * is used, and an uncertain result never authorizes marker cleanup/replacement.
 */
export const stopOwnedProviderDaemonChild = Effect.fn("desktop.providerDaemon.stopOwnedChild")(
  function* (handle: ChildProcessSpawner.ChildProcessHandle): Effect.fn.Return<boolean> {
    const exited = handle.isRunning.pipe(
      Effect.map((running) => !running),
      // A failed observation cannot authorize recovery-file cleanup.
      Effect.catch(() => Effect.succeed(false)),
    );
    if (yield* exited) return true;
    yield* handle
      .kill({ killSignal: "SIGTERM" })
      .pipe(Effect.ignore, Effect.timeoutOption(Duration.seconds(15)));
    if (yield* exited) return true;
    yield* handle
      .kill({ killSignal: "SIGKILL" })
      .pipe(Effect.ignore, Effect.timeoutOption(Duration.seconds(3)));
    return yield* exited;
  },
);

class ProviderDaemonIoError extends Data.TaggedError("ProviderDaemonIoError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {
  override get message() {
    return this.cause instanceof Error
      ? `${this.operation}: ${this.cause.message}`
      : `${this.operation}: ${String(this.cause)}`;
  }
}

class ProviderDaemonHealthError extends Data.TaggedError("ProviderDaemonHealthError")<{
  readonly cause: unknown;
}> {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

/** Marker contents and filesystem failures may contain paths or capabilities. */
class ProviderDaemonMarkerInspectionError extends Data.TaggedError(
  "ProviderDaemonMarkerInspectionError",
)<{}> {
  override get message() {
    return "Existing provider daemon marker inspection was inconclusive; its files and any running process were preserved. Retry connection.";
  }
}

/** Never expose received health, credential, filesystem or native error text. */
class ProviderDaemonUpdatePreparationError extends Data.TaggedError(
  "ProviderDaemonUpdatePreparationError",
)<{}> {
  override get message() {
    return "The provider daemon could not be safely prepared for this update. Its process and recovery files were preserved. Keep Cafe Code open and stop the owning runtime explicitly before retrying the update.";
  }
}

type ProviderDaemonCompatibilityReason =
  | "process-id"
  | "process-mode"
  | "application-version"
  | "protocol-version"
  | "runtime-build"
  | "cafe-mcp-port";

/** Fixed labels, not received version strings, paths, endpoints or capabilities. */
const compatibilityLabels: Readonly<Record<ProviderDaemonCompatibilityReason, string>> = {
  "process-id": "process identity",
  "process-mode": "runtime role",
  "application-version": "application version",
  "protocol-version": "provider protocol",
  "runtime-build": "runtime build",
  "cafe-mcp-port": "backend MCP port",
};

export type ProviderDaemonStartupRecoveryPhase =
  | "marker"
  | "credential"
  | "health"
  | "lease"
  | "profile"
  | "namespace"
  | "compatibility"
  | "process"
  | "native-control"
  | "native-identity"
  | "native-exit"
  | "owned-process";

/** Fixed presentation categories only. A dialog can offer explicit recovery
 * without parsing native errors or treating a permission label as ownership. */
export class ProviderDaemonStartupRecoveryRequiredError extends Data.TaggedError(
  "ProviderDaemonStartupRecoveryRequiredError",
)<{
  readonly phase: ProviderDaemonStartupRecoveryPhase;
  readonly compatibilityReason?: ProviderDaemonCompatibilityReason;
  /** Opaque, live dialog intent. This is not a daemon credential or PID authority. */
  readonly recoveryId?: string;
}> {
  override get message() {
    if (this.phase === "compatibility" && this.compatibilityReason !== undefined)
      return `Existing provider daemon ${compatibilityLabels[this.compatibilityReason]} does not match this Cafe Code build. Safe automatic replacement is unavailable for this runtime. Its process and recovery files were preserved. Stop the owning runtime explicitly before retrying, or reopen its matching Cafe Code build.`;
    if (this.phase === "owned-process")
      return "Provider daemon exit could not be confirmed; its process and recovery files were preserved. Retry connection.";
    return `Existing provider daemon ${this.phase} observation was inconclusive; its running process and recovery files were preserved. Retry connection.`;
  }
}

function compatibilityReason(input: {
  readonly health: ProviderDaemonHealthValue;
  readonly pid: number;
  readonly appVersion: string;
  readonly runtimeBuildId: string;
  readonly marker?: ProviderDaemonMarkerValue;
  readonly cafeMcpPort: number | undefined;
}): ProviderDaemonCompatibilityReason | undefined {
  const { health, marker } = input;
  // Preserve the original admission ordering. These are code-owned diagnostic
  // categories for a known mismatch, never permission to retire the old owner.
  if (health.pid !== input.pid) return "process-id";
  if (health.mode !== "provider-daemon") return "process-mode";
  if (health.version !== input.appVersion) return "application-version";
  if (health.protocolVersion !== PROVIDER_DAEMON_PROTOCOL_VERSION) return "protocol-version";
  if (health.runtimeBuildId !== input.runtimeBuildId) return "runtime-build";
  if (marker !== undefined) {
    if (marker.appVersion !== input.appVersion) return "application-version";
    if (marker.protocolVersion !== PROVIDER_DAEMON_PROTOCOL_VERSION) return "protocol-version";
    if (marker.runtimeBuildId !== input.runtimeBuildId) return "runtime-build";
    if (input.cafeMcpPort !== undefined && marker.cafeMcpPort !== input.cafeMcpPort)
      return "cafe-mcp-port";
  }
  return undefined;
}

interface ProviderDaemonState {
  readonly observedBuild?: ObservedDaemonBuild;
  readonly status: "idle" | "starting" | "running" | "error";
  readonly pid: Option.Option<number>;
  readonly endpoint: Option.Option<ProviderDaemonClientConfig>;
  readonly adoptedExistingProcess: boolean;
  readonly terminate: Option.Option<Effect.Effect<void>>;
  /** Retain direct-child exit evidence after a failed startup; never adopt a PID as this handle. */
  readonly ownedChild: Option.Option<ChildProcessSpawner.ChildProcessHandle>;
  readonly lastHealth: Option.Option<ProviderDaemonHealthValue>;
  /** The last successful rich-health observation, independent of liveness publications. */
  readonly lastHealthObservedAt: Option.Option<string>;
  readonly lastError: Option.Option<string>;
  readonly lastEnsureRunningDurationMs: Option.Option<number>;
  readonly lastAdoptionDurationMs: Option.Option<number>;
  readonly lastSpawnDurationMs: Option.Option<number>;
  readonly lastHealthRefreshDurationMs: Option.Option<number>;
  readonly healthRefreshCount: number;
  readonly healthRefreshFailureCount: number;
  readonly recoveryCount: number;
  readonly lastRecoveryAt: Option.Option<string>;
  readonly lastRecoveryReason: Option.Option<string>;
}

const initialState: ProviderDaemonState = {
  status: "idle",
  pid: Option.none(),
  endpoint: Option.none(),
  adoptedExistingProcess: false,
  terminate: Option.none(),
  ownedChild: Option.none(),
  lastHealth: Option.none(),
  lastHealthObservedAt: Option.none(),
  lastError: Option.none(),
  lastEnsureRunningDurationMs: Option.none(),
  lastAdoptionDurationMs: Option.none(),
  lastSpawnDurationMs: Option.none(),
  lastHealthRefreshDurationMs: Option.none(),
  healthRefreshCount: 0,
  healthRefreshFailureCount: 0,
  recoveryCount: 0,
  lastRecoveryAt: Option.none(),
  lastRecoveryReason: Option.none(),
};

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger(
  "desktop-provider-daemon-manager",
);

function isLoopbackEndpoint(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return (
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1")
    );
  } catch {
    return false;
  }
}

function makeProviderDaemonToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

const computeProviderDaemonRuntimeBuildId = (
  environment: DesktopEnvironment.DesktopEnvironmentShape,
): Effect.Effect<string, ProviderDaemonSpawnError> =>
  Effect.tryPromise({
    try: async () => {
      if (!environment.isPackaged) {
        // The built source entry is a deliberately thin runtime-loader wrapper.
        // Its bytes can remain identical while backend code, native worker code
        // or the reduced dependency pointer changes. Never adopt that old owner
        // merely because its wrapper survived a rebuild. The existing bounded
        // verifier rehashes the primary emitted code/pointer closure and rereads
        // its receipt before returning this fingerprint; missing or stale source
        // receipts fail before marker/credential/lease or native spawn admission.
        const fingerprint = sourceDebugBuildFingerprint(environment.backendEntryPath, "server");
        return crypto
          .createHash("sha256")
          .update("cafecode-provider-source-runtime-v2\0")
          .update(environment.appVersion)
          .update("\0")
          .update(environment.backendEntryPath)
          .update("\0")
          .update(fingerprint)
          .digest("hex");
      }
      // Packaged applications retain their existing compatibility identity.
      // Their ASAR virtual files require separate native qualification; a source
      // receipt must never be presented as proof of the packaged dependency tree.
      const backendBundle = await fs.readFile(environment.backendEntryPath);
      return crypto
        .createHash("sha256")
        .update("cafecode-provider-runtime-v1\0")
        .update(environment.appVersion)
        .update("\0")
        .update(environment.backendEntryPath)
        .update("\0")
        .update(backendBundle)
        .digest("hex");
    },
    catch: (cause) =>
      new ProviderDaemonIoError({ operation: "compute provider daemon runtime build id", cause }),
  }).pipe(Effect.mapError((cause) => new ProviderDaemonSpawnError({ cause })));

const prepareProviderDaemonIpcPath = (
  environment: DesktopEnvironment.DesktopEnvironmentShape,
  socketPath: string,
): Effect.Effect<void, ProviderDaemonSpawnError> =>
  Effect.tryPromise({
    try: async () => {
      if (environment.platform === "win32") {
        return;
      }
      await fs.mkdir(environment.providerDaemonIpcDir, { recursive: true, mode: 0o700 });
      await fs.chmod(environment.providerDaemonIpcDir, 0o700);
      await fs.rm(socketPath, { force: true });
    },
    catch: (cause) =>
      new ProviderDaemonIoError({ operation: "prepare provider daemon ipc path", cause }),
  }).pipe(Effect.mapError((cause) => new ProviderDaemonSpawnError({ cause })));

function markerEndpoint(
  marker: ProviderDaemonMarkerValue,
  token: string,
): ProviderDaemonClientConfig {
  return {
    ...(marker.daemonId !== undefined ? { daemonId: marker.daemonId } : {}),
    httpBaseUrl: marker.httpBaseUrl,
    transport: marker.transport,
    ...(marker.socketPath !== undefined ? { socketPath: marker.socketPath } : {}),
    token,
  };
}

async function fetchProviderDaemonHealth(
  endpoint: ProviderDaemonClientConfig,
  signal?: AbortSignal,
): Promise<ProviderDaemonHealthValue> {
  const response = await requestProviderDaemonJson(endpoint, PROVIDER_DAEMON_HEALTH_PATH, {
    timeoutMs: 5_000,
    // Update preparation owns an absolute Effect deadline as well as the
    // existing idle timeout; cancellation must close its exact HTTP request.
    ...(signal === undefined ? {} : { signal, maxResponseBytes: 1_048_576 }),
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(`provider daemon health failed with HTTP ${response.statusCode}`);
  }
  return decodeProviderDaemonHealthJson(response.body);
}

/**
 * Only a fresh private bootstrap owner uses this bounded readiness contract.
 * Rich health remains the unchanged compatibility/adoption boundary; silently
 * falling back to it would reintroduce history work into exact-child startup.
 */
async function fetchProviderDaemonStartupReadiness(
  endpoint: ProviderDaemonClientConfig,
  signal?: AbortSignal,
): Promise<ProviderDaemonStartupReadinessValue> {
  const response = await requestProviderDaemonJson(
    endpoint,
    PROVIDER_DAEMON_STARTUP_READINESS_PATH,
    {
      timeoutMs: 5_000,
      maxResponseBytes: 16_384,
      ...(signal === undefined ? {} : { signal }),
    },
  );
  if (response.statusCode < 200 || response.statusCode >= 300)
    throw new Error("Provider daemon startup readiness was refused.");
  return decodeProviderDaemonStartupReadinessJson(response.body);
}

async function fetchProviderDaemonLiveness(
  endpoint: ProviderDaemonClientConfig,
): Promise<ProviderDaemonLivenessValue> {
  const response = await requestProviderDaemonJson(endpoint, PROVIDER_DAEMON_LIVENESS_PATH, {
    timeoutMs: 5_000,
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(`provider daemon liveness failed with HTTP ${response.statusCode}`);
  }
  return decodeProviderDaemonLivenessJson(response.body);
}

async function issueProviderDaemonLease(
  endpoint: ProviderDaemonClientConfig,
  signal?: AbortSignal,
): Promise<ProviderDaemonLeaseResponseValue> {
  const response = await requestProviderDaemonJson(endpoint, PROVIDER_DAEMON_LEASES_PATH, {
    method: "POST",
    body: encodeProviderDaemonLeaseRequestJson({
      clientKind: "desktop-main",
      capabilities: ["health", "events", "rpc"],
    }),
    timeoutMs: 5_000,
    ...(signal === undefined ? {} : { signal }),
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(`provider daemon lease failed with HTTP ${response.statusCode}`);
  }
  return decodeProviderDaemonLeaseResponseJson(response.body);
}

const readMarker = (
  markerPath: string,
): Effect.Effect<
  Option.Option<ProviderDaemonMarkerValue>,
  ProviderDaemonMarkerInspectionError,
  FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    // Only a conclusive absence permits a fresh spawn. Read/decode failure of
    // an observed marker is not evidence that its daemon exited: falling through
    // would unlink its IPC socket and eventually reap its still-running PID.
    const exists = yield* fileSystem
      .exists(markerPath)
      .pipe(Effect.mapError(() => new ProviderDaemonMarkerInspectionError()));
    if (!exists) {
      return Option.none();
    }
    const raw = yield* fileSystem
      .readFileString(markerPath)
      .pipe(Effect.mapError(() => new ProviderDaemonMarkerInspectionError()));
    return yield* decodeProviderDaemonMarkerJson(raw).pipe(
      Effect.map(Option.some),
      Effect.mapError(() => new ProviderDaemonMarkerInspectionError()),
    );
  });

const writeMarker = (input: {
  readonly markerPath: string;
  readonly marker: ProviderDaemonMarkerValue;
}): Effect.Effect<void, ProviderDaemonSpawnError> =>
  Effect.tryPromise({
    try: async () => {
      const temporaryPath = `${input.markerPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fs.mkdir(path.dirname(input.markerPath), { recursive: true });
      await fs.writeFile(temporaryPath, `${encodeProviderDaemonMarkerJson(input.marker)}\n`, {
        mode: 0o600,
      });
      await fs.rename(temporaryPath, input.markerPath);
      await fs.chmod(input.markerPath, 0o600);
    },
    catch: (cause) =>
      new ProviderDaemonIoError({ operation: "write provider daemon marker", cause }),
  }).pipe(Effect.mapError((cause) => new ProviderDaemonSpawnError({ cause })));

// Persists the provider daemon token. Encryption is best-effort: the token is
// an ephemeral, random, loopback-scoped secret already protected by the file's
// 0600 mode, so when OS keyring encryption is unavailable (headless sessions,
// locked or competing keyrings, minimal window managers) we degrade to a
// plaintext file rather than fail startup. Returns whether the token was
// encrypted so the marker can record how to read it back.
const writeCredential = (input: {
  readonly credentialPath: string;
  readonly token: string;
}): Effect.Effect<boolean, ProviderDaemonSpawnError, ElectronSafeStorage.ElectronSafeStorage> =>
  Effect.gen(function* () {
    const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
    const available = yield* safeStorage.isEncryptionAvailable.pipe(
      Effect.orElseSucceed(() => false),
    );
    let encryptedBytes = Option.none<Uint8Array>();
    if (available) {
      encryptedBytes = yield* safeStorage.encryptString(input.token).pipe(Effect.option);
    }
    const encrypted = Option.isSome(encryptedBytes);
    if (!encrypted) {
      yield* logWarning(
        "os keyring encryption unavailable; storing provider daemon credential unencrypted (file mode 0600)",
        { credentialPath: input.credentialPath, encryptionAvailable: available },
      );
    }
    const payload = Option.match(encryptedBytes, {
      onNone: () => Buffer.from(input.token, "utf8"),
      onSome: (bytes) => Buffer.from(bytes),
    });
    yield* Effect.tryPromise({
      try: async () => {
        const temporaryPath = `${input.credentialPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
        await fs.mkdir(path.dirname(input.credentialPath), { recursive: true });
        await fs.writeFile(temporaryPath, payload, { mode: 0o600 });
        await fs.rename(temporaryPath, input.credentialPath);
        await fs.chmod(input.credentialPath, 0o600);
      },
      catch: (cause) =>
        new ProviderDaemonIoError({ operation: "write provider daemon credential", cause }),
    }).pipe(Effect.mapError((cause) => new ProviderDaemonSpawnError({ cause })));
    return encrypted;
  });

// Reads the provider daemon token written by `writeCredential`. `encrypted`
// reflects the marker's `credentialEncrypted` flag; a mismatch (or a genuine
// decrypt failure) resolves to `None`, which the caller treats as inconclusive
// and preserves the live owner rather than replacing its credential/process.
const readCredential = (
  credentialPath: string,
  encrypted: boolean,
): Effect.Effect<Option.Option<string>, never, ElectronSafeStorage.ElectronSafeStorage> =>
  Effect.gen(function* () {
    const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
    const raw = yield* Effect.tryPromise({
      try: () => fs.readFile(credentialPath),
      catch: (cause) =>
        new ProviderDaemonIoError({ operation: "read provider daemon credential", cause }),
    }).pipe(Effect.option);
    if (Option.isNone(raw)) {
      return Option.none();
    }
    if (!encrypted) {
      return Option.some(raw.value.toString("utf8"));
    }
    return yield* safeStorage.decryptString(raw.value).pipe(Effect.option);
  });

const removeMarker = (markerPath: string): Effect.Effect<void> =>
  Effect.tryPromise({
    try: () => fs.rm(markerPath, { force: true }),
    catch: (cause) =>
      new ProviderDaemonIoError({ operation: "remove provider daemon marker", cause }),
  }).pipe(Effect.ignore);

const removeCredential = (credentialPath: string): Effect.Effect<void> =>
  Effect.tryPromise({
    try: () => fs.rm(credentialPath, { force: true }),
    catch: (cause) =>
      new ProviderDaemonIoError({ operation: "remove provider daemon credential", cause }),
  }).pipe(Effect.ignore);

const removeProviderDaemonIpcSocket = (
  environment: DesktopEnvironment.DesktopEnvironmentShape,
  socketPath: string | undefined,
): Effect.Effect<void> => {
  if (
    environment.platform === "win32" ||
    socketPath === undefined ||
    !isAllowedProviderDaemonIpcSocketPath(environment.providerDaemonIpcDir, socketPath)
  ) {
    return Effect.void;
  }

  return Effect.tryPromise({
    try: () => fs.rm(socketPath, { force: true }),
    catch: (cause) =>
      new ProviderDaemonIoError({ operation: "remove provider daemon ipc socket", cause }),
  }).pipe(Effect.ignore);
};

/**
 * The existing owned-child health-admission API now returns a distinct small
 * readiness receipt. Its name does not turn this into rich operational health:
 * consumers must not publish synthetic session/history counts from this DTO.
 */
export const waitForOwnedProviderDaemonHealth = (
  endpoint: ProviderDaemonClientConfig,
  progress: ReturnType<typeof makeProviderDaemonStartupProgressTracker>,
  elapsedMs: Effect.Effect<number>,
  handle: ChildProcessSpawner.ChildProcessHandle,
  fetchReadiness: typeof fetchProviderDaemonStartupReadiness = fetchProviderDaemonStartupReadiness,
): Effect.Effect<ProviderDaemonStartupReadinessValue, ProviderDaemonSpawnError> =>
  Effect.gen(function* () {
    let lastError: unknown = undefined;
    let childExited = false;
    while ((yield* elapsedMs) < progress.deadlineMs) {
      if (!(yield* handle.isRunning.pipe(Effect.orElseSucceed(() => true)))) {
        childExited = true;
        break;
      }
      const remainingMs = Math.max(0, progress.deadlineMs - (yield* elapsedMs));
      const healthResult = yield* Effect.tryPromise({
        // The enclosing absolute deadline owns cancellation of this exact
        // request. Never leave a native HTTP observation alive after timeout
        // or Quit while exact-child retirement/replacement begins.
        try: (signal) => fetchReadiness(endpoint, signal),
        catch: (cause) => new ProviderDaemonHealthError({ cause }),
      }).pipe(
        Effect.timeout(Duration.millis(remainingMs)),
        Effect.mapError((cause) => new ProviderDaemonHealthError({ cause })),
        Effect.result,
      );
      if (healthResult._tag === "Success" && (yield* elapsedMs) < progress.deadlineMs) {
        return healthResult.success;
      }
      if (healthResult._tag === "Failure") lastError = healthResult.failure;
      if ((yield* elapsedMs) >= progress.deadlineMs) break;
      yield* Effect.sleep(Duration.millis(PROVIDER_DAEMON_READINESS_INTERVAL_MS));
    }
    return yield* new ProviderDaemonSpawnError({
      cause: lastError ?? new Error("Provider daemon did not become ready before timeout."),
      startupPhase: "startup-readiness",
      startupFailure: childExited ? "child-exited" : "deadline",
    });
  });

const makeDesktopProviderDaemonManager = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  // Keep the established POSIX process groups, file permissions and cleanup
  // untouched. Windows ownership must never fall through to a PID-only kill or
  // the Effect spawner's process-tree finalizer after identity becomes unknown.
  if (environment.platform === "win32") {
    const runtimeBuildId = yield* computeProviderDaemonRuntimeBuildId(environment);
    return yield* makeWindowsDesktopProviderDaemonManager(environment, runtimeBuildId);
  }
  const fileSystem = yield* FileSystem.FileSystem;
  yield* NetService.NetService;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  // Production composition supplies this Darwin capability. Injected/legacy
  // test layers omit it and can never start an actual native helper.
  const nativeControl = yield* Effect.serviceOption(DesktopProviderDaemonNativeControl);
  const daemonScope = yield* Scope.make();
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const state = yield* Ref.make(initialState);
  const cafeMcpPortRef = yield* Ref.make<number | undefined>(undefined);
  const lifecycleMutex = yield* Semaphore.make(1);
  // The native desktop's profile singleton excludes another desktop writer.
  // Keep the exact retired namespace until fresh spawn admission; an unknown
  // acknowledgement must never be converted into another destructive request.
  let retirementReservation: string | undefined;
  let drainReservation: string | undefined;
  let drainCompletedForSpawn = false;
  const clearDrainReservation = (): void => {
    drainReservation = undefined;
    drainCompletedForSpawn = false;
  };
  const hasUnresolvedStartupReservation = (): boolean =>
    retiredNamespace === undefined &&
    (retirementReservation !== undefined ||
      (drainReservation !== undefined && !drainCompletedForSpawn));
  const drainingDir =
    environment.providerDaemonDrainingDir ??
    path.join(path.dirname(environment.providerDaemonMarkerPath), "provider-daemon-draining");
  const drainingDaemonsRef = yield* Ref.make<ReadonlyMap<string, TrackedDrainingDaemon>>(new Map());
  const decryptCredentialBytes = (bytes: Uint8Array) =>
    Effect.runPromise(safeStorage.decryptString(bytes));
  interface PendingStartupRecovery {
    readonly id: string;
    readonly marker: ProviderDaemonMarkerValue;
    readonly ownedChild?: ChildProcessSpawner.ChildProcessHandle;
    endpoint?: ProviderDaemonClientConfig;
    health?: ProviderDaemonHealthValue;
    evidence?: ProviderDaemonStartupRetirementEvidence;
    nativeController?: DesktopProviderDaemonNativeController;
    nativeFailurePhase?: "native-control" | "native-identity" | "native-exit";
    nativeForceAttempted: boolean;
    retirementAttempted: boolean;
    confirmationInFlight: boolean;
  }
  // This live owner is established before any dialog/POST await. A later
  // marker cannot replace its authority while the human is deciding.
  let pendingStartupRecovery: PendingStartupRecovery | undefined;
  const closePendingNative = (pending: PendingStartupRecovery) =>
    Effect.suspend(() => {
      const controller = pending.nativeController;
      delete pending.nativeController;
      return controller === undefined ? Effect.void : controller.close;
    });
  yield* Effect.addFinalizer(() =>
    pendingStartupRecovery === undefined ? Effect.void : closePendingNative(pendingStartupRecovery),
  );
  let retiredNamespace:
    | { readonly verifyBeforeSpawn: () => Promise<void>; readonly close: () => Promise<void> }
    | undefined;
  const closeRetirementEvidence = Effect.promise(async () => {
    const evidence = retiredNamespace;
    retiredNamespace = undefined;
    await evidence?.close();
  });
  yield* Effect.addFinalizer(() => closeRetirementEvidence);
  const startupUpdates = yield* PubSub.sliding<ProviderDaemonStartupProgress>({
    capacity: 8,
    replay: 1,
  });
  yield* Effect.addFinalizer(() => PubSub.shutdown(startupUpdates));
  const runtimeBuildId = yield* computeProviderDaemonRuntimeBuildId(environment);
  const expectedProfileId = dataProfileIdentity(environment.dataProfile, environment.baseDir);
  const matchesCurrentProfile = (receipt: {
    readonly dataProfile?: "production" | "debug" | undefined;
    readonly dataProfileId?: string | undefined;
  }) =>
    receipt.dataProfile === environment.dataProfile && receipt.dataProfileId === expectedProfileId;

  const refreshTrackedDrainingDaemons = (options?: {
    readonly excludeDaemonId?: string;
    readonly excludePid?: number;
    readonly skipPrimaryExclusion?: boolean;
    readonly signal?: AbortSignal;
  }): Effect.Effect<ReadonlyMap<string, TrackedDrainingDaemon>, ProviderDaemonIoError> =>
    Effect.gen(function* () {
      const existing = yield* Ref.get(drainingDaemonsRef);
      const current = options?.skipPrimaryExclusion ? undefined : yield* Ref.get(state);
      const excludeDaemonId =
        options?.excludeDaemonId ??
        (current === undefined ? undefined : Option.getOrUndefined(current.endpoint)?.daemonId);
      const excludePid =
        options?.excludePid ??
        (current === undefined ? undefined : Option.getOrUndefined(current.pid));
      const discovered = yield* Effect.tryPromise({
        try: (signal) =>
          discoverDrainingProviderDaemons({
            drainingDir,
            ipcDir: environment.providerDaemonIpcDir,
            expectedDataProfile: environment.dataProfile,
            expectedDataProfileId: expectedProfileId,
            existing,
            ...(excludeDaemonId === undefined ? {} : { excludeDaemonId }),
            ...(excludePid === undefined ? {} : { excludePid }),
            decryptCredential: decryptCredentialBytes,
            signal: options?.signal ?? signal,
          }),
        catch: (cause) =>
          new ProviderDaemonIoError({
            operation: "discover draining provider daemons",
            cause,
          }),
      });
      const nextMap = new Map(discovered.map((entry) => [entry.daemonId, entry] as const));
      yield* Ref.set(drainingDaemonsRef, nextMap);
      return nextMap;
    });

  const rememberStartupRecovery = (
    marker: ProviderDaemonMarkerValue,
    ownedChild?: ChildProcessSpawner.ChildProcessHandle,
  ) =>
    Effect.gen(function* () {
      const previous = pendingStartupRecovery;
      if (previous !== undefined) {
        const sameOwner =
          encodeProviderDaemonMarkerJson(previous.marker) ===
            encodeProviderDaemonMarkerJson(marker) && previous.ownedChild === ownedChild;
        if (sameOwner) return previous;
        // Read-only Retry may observe a new owner, but it cannot forget an
        // uncertain native stop or consumed authenticated retirement attempt.
        if (
          previous.confirmationInFlight ||
          retirementReservation !== undefined ||
          drainReservation !== undefined ||
          previous.retirementAttempted ||
          previous.nativeForceAttempted ||
          previous.ownedChild !== undefined
        )
          return undefined;
        yield* closePendingNative(previous);
      }
      const pending: PendingStartupRecovery = {
        id: crypto.randomUUID(),
        marker: { ...marker },
        ...(ownedChild === undefined ? {} : { ownedChild }),
        retirementAttempted: false,
        nativeForceAttempted: false,
        confirmationInFlight: false,
      };
      pendingStartupRecovery = pending;
      return pending;
    });

  const captureStartupEvidence = (
    pending: PendingStartupRecovery,
    endpoint: ProviderDaemonClientConfig,
  ) =>
    Effect.gen(function* () {
      const socketPath = pending.marker.socketPath;
      if (!isAllowedProviderDaemonIpcSocketPath(environment.providerDaemonIpcDir, socketPath)) {
        return yield* Effect.die(
          new ProviderDaemonStartupRecoveryRequiredError({ phase: "namespace" }),
        );
      }
      return yield* Effect.tryPromise({
        try: (signal) =>
          captureProviderDaemonStartupRetirementEvidence({
            endpoint,
            marker: pending.marker,
            markerPath: environment.providerDaemonMarkerPath,
            credentialPath: environment.providerDaemonCredentialPath,
            socketPath,
            signal,
            decryptCredential: decryptCredentialBytes,
          }),
        catch: () => new ProviderDaemonStartupRecoveryRequiredError({ phase: "namespace" }),
      }).pipe(
        Effect.tap((evidence) =>
          Effect.gen(function* () {
            if (pendingStartupRecovery !== pending)
              throw new ProviderDaemonStartupRecoveryRequiredError({ phase: "namespace" });
            pending.endpoint = { ...endpoint };
            pending.evidence = evidence;
            if (
              Option.isSome(nativeControl) &&
              pending.ownedChild === undefined &&
              pending.nativeController === undefined &&
              !pending.nativeForceAttempted
            ) {
              const captured = yield* nativeControl.value
                .capture({
                  pid: pending.marker.pid,
                  createdAt: pending.marker.createdAt,
                  expectedExecutable: process.execPath,
                })
                .pipe(Effect.result);
              if (captured._tag === "Failure") {
                pending.nativeFailurePhase = captured.failure.phase;
                yield* logWarning("provider daemon native startup control unavailable", {
                  phase: captured.failure.phase,
                });
              } else if (captured.success !== undefined) {
                // Native capture performs no stop. Recheck the private owner after
                // its readiness await before keeping that kernel lease for UI.
                yield* Effect.tryPromise({
                  try: (signal) => verifyProviderDaemonStartupRetirementEvidence(evidence, signal),
                  catch: () =>
                    new ProviderDaemonStartupRecoveryRequiredError({ phase: "namespace" }),
                }).pipe(
                  Effect.catchCause((cause) =>
                    captured.success!.close.pipe(Effect.andThen(Effect.failCause(cause))),
                  ),
                );
                if (pendingStartupRecovery !== pending) {
                  yield* captured.success.close;
                  throw new ProviderDaemonStartupRecoveryRequiredError({ phase: "namespace" });
                }
                pending.nativeController = captured.success;
              } else pending.nativeFailurePhase = "native-control";
            }
          }),
        ),
      );
    });

  const rememberOwnedStartupFailure = (
    handle: ChildProcessSpawner.ChildProcessHandle,
    endpoint: ProviderDaemonClientConfig,
  ) =>
    Effect.gen(function* () {
      const observed = yield* readMarker(environment.providerDaemonMarkerPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.option,
      );
      if (Option.isSome(observed) && Option.isSome(observed.value)) {
        const marker = observed.value.value;
        if (
          marker.pid === handle.pid &&
          matchesCurrentProfile(marker) &&
          marker.mode === "provider-daemon" &&
          marker.credentialPath === environment.providerDaemonCredentialPath &&
          marker.transport === "ipc" &&
          isAllowedProviderDaemonIpcSocketPath(environment.providerDaemonIpcDir, marker.socketPath)
        ) {
          const pending = yield* rememberStartupRecovery(marker, handle);
          if (pending !== undefined && pending.evidence === undefined)
            yield* captureStartupEvidence(pending, endpoint).pipe(Effect.ignore);
        }
      }
      // A partial/missing marker cannot create namespace control. The dialog may
      // still explain the fixed failure, but explicit recovery will safely refuse.
      const pending = pendingStartupRecovery;
      return new ProviderDaemonStartupRecoveryRequiredError({
        phase: "owned-process",
        ...(pending?.ownedChild === handle ? { recoveryId: pending.id } : {}),
      });
    });

  const refuseUnownedControl = Effect.gen(function* () {
    const message =
      "Provider runtime control requires its retained native child handle. The adopted or unproved process and its recovery files were preserved; stop that runtime explicitly before replacing it.";
    yield* Ref.update(state, (current) => ({ ...current, lastError: Option.some(message) }));
    yield* publishDebugSnapshot;
    return yield* Effect.die(new Error(message));
  });

  const publishDebugSnapshot = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    yield* DesktopDebugServer.publishProviderDaemonDebugSnapshot({
      status: current.status,
      pid: Option.getOrNull(current.pid),
      endpoint: Option.match(current.endpoint, {
        onNone: () => null,
        onSome: (endpoint) => ({
          httpBaseUrl: endpoint.httpBaseUrl,
          transport: endpoint.transport ?? "tcp",
          socketPath: endpoint.socketPath ?? null,
          leaseId: endpoint.leaseId ?? null,
        }),
      }),
      adoptedExistingProcess: current.adoptedExistingProcess,
      lastHealth: Option.getOrNull(current.lastHealth),
      lastHealthObservedAt: Option.getOrNull(current.lastHealthObservedAt),
      lastError: Option.getOrNull(current.lastError),
      markerPath: environment.providerDaemonMarkerPath,
      credentialPath: environment.providerDaemonCredentialPath,
      runtimeBuildId,
      performance: {
        lastEnsureRunningDurationMs: Option.getOrNull(current.lastEnsureRunningDurationMs),
        lastAdoptionDurationMs: Option.getOrNull(current.lastAdoptionDurationMs),
        lastSpawnDurationMs: Option.getOrNull(current.lastSpawnDurationMs),
        lastHealthRefreshDurationMs: Option.getOrNull(current.lastHealthRefreshDurationMs),
        healthRefreshCount: current.healthRefreshCount,
        healthRefreshFailureCount: current.healthRefreshFailureCount,
        recoveryCount: current.recoveryCount,
        lastRecoveryAt: Option.getOrNull(current.lastRecoveryAt),
        lastRecoveryReason: Option.getOrNull(current.lastRecoveryReason),
      },
    });
  });

  const snapshot = Ref.get(state).pipe(
    Effect.map((current): DesktopProviderDaemonSnapshot => ({
      status: current.status,
      pid: current.pid,
      endpoint: current.endpoint,
      adoptedExistingProcess: current.adoptedExistingProcess,
      lastHealth: current.lastHealth,
      ...(current.observedBuild ? { observedBuild: current.observedBuild } : {}),
      lastError: current.lastError,
      markerPath: environment.providerDaemonMarkerPath,
      credentialPath: environment.providerDaemonCredentialPath,
      runtimeBuildId,
      lastEnsureRunningDurationMs: current.lastEnsureRunningDurationMs,
      lastAdoptionDurationMs: current.lastAdoptionDurationMs,
      lastSpawnDurationMs: current.lastSpawnDurationMs,
      lastHealthRefreshDurationMs: current.lastHealthRefreshDurationMs,
      healthRefreshCount: current.healthRefreshCount,
      healthRefreshFailureCount: current.healthRefreshFailureCount,
      recoveryCount: current.recoveryCount,
      lastRecoveryAt: current.lastRecoveryAt,
      lastRecoveryReason: current.lastRecoveryReason,
    })),
  );

  const adoptMarker = (
    marker: ProviderDaemonMarkerValue,
  ): Effect.Effect<Option.Option<ProviderDaemonClientConfig>> =>
    Effect.gen(function* () {
      const adoptionStartedAtMs = performance.now();
      const pending = yield* rememberStartupRecovery(marker);
      if (pending === undefined)
        return yield* Effect.die(
          new ProviderDaemonStartupRecoveryRequiredError({ phase: "namespace" }),
        );
      const preserveInconclusiveOwner = (
        phase:
          | "credential"
          | "health"
          | "lease"
          | "profile"
          | "namespace"
          | "compatibility"
          | "process",
      ) =>
        Effect.gen(function* () {
          // A live PID plus an unreadable response is not evidence that this
          // daemon is obsolete. Keep its marker/credential and do not fall
          // through to spawn's process reaper. A later ensureRunning retries
          // adoption of the exact same identity, without replaying any prompt.
          const error = new ProviderDaemonStartupRecoveryRequiredError({
            phase,
            recoveryId: pending.id,
          });
          const message = error.message;
          yield* Ref.update(state, (current) => ({
            ...current,
            status: "error" as const,
            pid: Option.some(marker.pid),
            lastError: Option.some(message),
          }));
          yield* publishDebugSnapshot;
          yield* logWarning("provider daemon adoption deferred", { phase });
          return yield* Effect.die(error);
        });
      const observeForAdoption = <A>(read: () => Promise<A>) =>
        Effect.tryPromise({
          try: read,
          catch: (cause) => new ProviderDaemonHealthError({ cause }),
        }).pipe(
          Effect.retry({
            times: 1,
            schedule: Schedule.spaced(PROVIDER_DAEMON_ADOPTION_RETRY_DELAY_MS),
          }),
          Effect.option,
        );
      const cafeMcpPort = yield* Ref.get(cafeMcpPortRef);
      const transport = marker.transport ?? "tcp";
      const socketPath = marker.socketPath;
      const credentialPath = marker.credentialPath ?? environment.providerDaemonCredentialPath;
      const hasValidEndpoint =
        transport === "ipc"
          ? typeof socketPath === "string" && socketPath.length > 0
          : isLoopbackEndpoint(marker.httpBaseUrl);
      if (!matchesCurrentProfile(marker) || marker.mode !== "provider-daemon") {
        return yield* preserveInconclusiveOwner("profile");
      }
      if (
        credentialPath !== environment.providerDaemonCredentialPath ||
        !hasValidEndpoint ||
        (transport === "ipc" &&
          !isAllowedProviderDaemonIpcSocketPath(environment.providerDaemonIpcDir, socketPath))
      ) {
        // Refuse before decrypting a foreign credential or contacting a foreign
        // endpoint. Neither marker presence nor an argv/path match is authority.
        return yield* preserveInconclusiveOwner("namespace");
      }
      const processObservation = observeProviderDaemonProcess(marker.pid);
      if (processObservation === "unknown") return yield* preserveInconclusiveOwner("process");
      if (processObservation === "exited") {
        yield* removeMarker(environment.providerDaemonMarkerPath);
        if (pendingStartupRecovery === pending) {
          yield* closePendingNative(pending);
          pendingStartupRecovery = undefined;
        }
        return Option.none();
      }
      const token = yield* readCredential(credentialPath, marker.credentialEncrypted ?? true).pipe(
        Effect.provideService(ElectronSafeStorage.ElectronSafeStorage, safeStorage),
      );
      if (Option.isNone(token)) {
        return yield* preserveInconclusiveOwner("credential");
      }
      const rootEndpoint = markerEndpoint(marker, token.value);
      if (transport === "ipc") {
        if (pending.evidence === undefined) {
          yield* captureStartupEvidence(pending, rootEndpoint).pipe(
            Effect.catch(() => preserveInconclusiveOwner("namespace")),
          );
        } else {
          const previousEndpoint = pending.endpoint;
          if (
            previousEndpoint === undefined ||
            previousEndpoint.token !== rootEndpoint.token ||
            previousEndpoint.socketPath !== rootEndpoint.socketPath ||
            previousEndpoint.httpBaseUrl !== rootEndpoint.httpBaseUrl
          )
            return yield* preserveInconclusiveOwner("credential");
          yield* Effect.tryPromise({
            try: (signal) =>
              verifyProviderDaemonStartupRetirementEvidence(pending.evidence!, signal),
            catch: () => undefined,
          }).pipe(Effect.catch(() => preserveInconclusiveOwner("namespace")));
        }
      } else {
        // Legacy TCP adoption stays available, but it grants no cooperative
        // restart capability and cannot become a POSIX signalling fallback.
        pending.endpoint = rootEndpoint;
      }
      const health = yield* observeForAdoption(() => fetchProviderDaemonHealth(rootEndpoint));
      const healthObservedAt = DateTime.formatIso(yield* DateTime.now);
      if (Option.isNone(health)) {
        return yield* preserveInconclusiveOwner("health");
      }
      if (!matchesCurrentProfile(health.value)) {
        return yield* preserveInconclusiveOwner("profile");
      }
      pending.health = health.value;
      if (health.value.draining === true) {
        if (marker.transport === "ipc" && health.value.transport === "ipc") {
          const drainReq = providerDaemonDrainRequest(marker, health.value);
          const reservation =
            drainReq === undefined
              ? undefined
              : `drain:${drainReq.pid}:${drainReq.startedAt}:${drainReq.daemonId}`;
          if (
            drainReservation !== undefined &&
            drainReservation === reservation &&
            !drainCompletedForSpawn
          ) {
            return yield* preserveInconclusiveOwner("compatibility");
          }
          if (
            drainReq !== undefined &&
            pending.evidence !== undefined &&
            reservation !== undefined
          ) {
            drainReservation = reservation;
            pending.retirementAttempted = true;
            const drained = yield* Effect.tryPromise({
              try: (signal) =>
                drainProviderDaemonForStartup({
                  endpoint: rootEndpoint,
                  marker,
                  request: drainReq,
                  evidence: pending.evidence!,
                  markerPath: environment.providerDaemonMarkerPath,
                  credentialPath,
                  drainingDir,
                  signal,
                }),
              catch: () => undefined,
            }).pipe(Effect.result);
            if (drained._tag === "Success") {
              drainCompletedForSpawn = true;
              yield* refreshTrackedDrainingDaemons({ skipPrimaryExclusion: true }).pipe(
                Effect.ignore,
              );
              if (pendingStartupRecovery === pending) {
                yield* closePendingNative(pending);
                pendingStartupRecovery = undefined;
              }
              return Option.none();
            }
          }
        }
        if (observeProviderDaemonProcess(marker.pid) === "exited") {
          yield* removeMarker(environment.providerDaemonMarkerPath);
          clearDrainReservation();
          if (pendingStartupRecovery === pending) {
            yield* closePendingNative(pending);
            pendingStartupRecovery = undefined;
          }
          return Option.none();
        }
        return yield* preserveInconclusiveOwner("compatibility");
      }
      const mismatch = compatibilityReason({
        health: health.value,
        pid: marker.pid,
        appVersion: environment.appVersion,
        runtimeBuildId,
        marker,
        cafeMcpPort,
      });
      if (mismatch !== undefined) {
        if (
          marker.transport === "ipc" &&
          health.value.transport === "ipc" &&
          socketPath !== undefined &&
          (mismatch === "application-version" ||
            mismatch === "runtime-build" ||
            mismatch === "cafe-mcp-port")
        ) {
          const drainReq =
            health.value.activeSessionCount > 0
              ? providerDaemonDrainRequest(marker, health.value)
              : undefined;
          if (drainReq !== undefined) {
            const reservation = `drain:${drainReq.pid}:${drainReq.startedAt}:${drainReq.daemonId}`;
            if (drainReservation === reservation) {
              return yield* preserveInconclusiveOwner("compatibility");
            }
            const existingDraining = yield* refreshTrackedDrainingDaemons({
              skipPrimaryExclusion: true,
            }).pipe(Effect.catch(() => preserveInconclusiveOwner("compatibility")));
            if (
              existingDraining.size >= MAX_DRAINING_PROVIDER_DAEMONS &&
              !existingDraining.has(drainReq.daemonId)
            ) {
              yield* logWarning("max draining provider daemons reached; preserving active owner", {
                drainingCount: existingDraining.size,
                maxDraining: MAX_DRAINING_PROVIDER_DAEMONS,
              });
              return yield* preserveInconclusiveOwner("compatibility");
            }
            const evidence = pending.evidence;
            if (evidence === undefined) return yield* preserveInconclusiveOwner("namespace");
            drainReservation = reservation;
            pending.retirementAttempted = true;
            yield* logInfo("draining active provider daemon for blue/green upgrade", {
              reason: mismatch,
              daemonId: drainReq.daemonId,
              activeSessionCount: health.value.activeSessionCount,
            });
            yield* Effect.tryPromise({
              try: (signal) =>
                drainProviderDaemonForStartup({
                  endpoint: rootEndpoint,
                  marker,
                  request: drainReq,
                  evidence,
                  markerPath: environment.providerDaemonMarkerPath,
                  credentialPath,
                  drainingDir,
                  signal,
                }),
              catch: () => undefined,
            }).pipe(Effect.catch(() => preserveInconclusiveOwner("compatibility")));
            drainCompletedForSpawn = true;
            yield* refreshTrackedDrainingDaemons({ skipPrimaryExclusion: true }).pipe(
              Effect.catch(() => preserveInconclusiveOwner("compatibility")),
            );
            if (pendingStartupRecovery === pending) {
              yield* closePendingNative(pending);
              pendingStartupRecovery = undefined;
            }
            return Option.none();
          }

          const request = providerDaemonRetirementRequest(marker, health.value);
          if (request !== undefined) {
            const reservation = `${request.pid}:${request.startedAt}:${request.runtimeBuildId}`;
            if (retirementReservation === reservation)
              return yield* preserveInconclusiveOwner("compatibility");
            const evidence = pending.evidence;
            if (evidence === undefined) return yield* preserveInconclusiveOwner("namespace");
            retirementReservation = reservation;
            pending.retirementAttempted = true;
            yield* logInfo("retiring incompatible provider daemon", { reason: mismatch });
            retiredNamespace = yield* Effect.tryPromise({
              try: (signal) =>
                retireProviderDaemonForStartup({
                  endpoint: rootEndpoint,
                  marker,
                  request,
                  evidence,
                  markerPath: environment.providerDaemonMarkerPath,
                  credentialPath,
                  socketPath,
                  signal,
                  decryptCredential: decryptCredentialBytes,
                }),
              catch: () => undefined,
            }).pipe(Effect.catch(() => preserveInconclusiveOwner("compatibility")));
            // Only the authenticated self-retirement receipt, conclusive native
            // absence and unchanged private namespace permit fresh spawn. Keep
            // old recovery files until the new directly owned child publishes.
            return Option.none();
          }
        }
        // A legacy owner has no cooperative stop protocol. Authentication must
        // never become a guessed POSIX kill capability for its observed PID.
        const error = new ProviderDaemonStartupRecoveryRequiredError({
          phase: "compatibility",
          compatibilityReason: mismatch,
          recoveryId: pending.id,
        });
        const message = error.message;
        yield* Ref.update(state, (current) => ({
          ...current,
          status: "error" as const,
          pid: Option.some(marker.pid),
          lastError: Option.some(message),
        }));
        yield* publishDebugSnapshot;
        yield* logWarning("provider daemon compatibility refused", { reason: mismatch });
        return yield* Effect.die(error);
      }

      const lease = yield* observeForAdoption(() => issueProviderDaemonLease(rootEndpoint));
      if (Option.isNone(lease)) {
        return yield* preserveInconclusiveOwner("lease");
      }
      const endpoint: ProviderDaemonClientConfig = {
        ...rootEndpoint,
        token: lease.value.token,
        leaseId: lease.value.leaseId,
      };
      const previous = yield* Ref.get(state);

      yield* Ref.set(state, {
        status: "running",
        pid: Option.some(marker.pid),
        endpoint: Option.some(endpoint),
        adoptedExistingProcess: true,
        terminate: Option.none(),
        ownedChild: Option.none(),
        lastHealth: Option.some(health.value),
        lastHealthObservedAt: Option.some(healthObservedAt),
        lastError: Option.none(),
        lastEnsureRunningDurationMs: Option.none(),
        lastAdoptionDurationMs: Option.some(
          Math.round((performance.now() - adoptionStartedAtMs) * 100) / 100,
        ),
        lastSpawnDurationMs: Option.none(),
        lastHealthRefreshDurationMs: Option.none(),
        healthRefreshCount: 0,
        healthRefreshFailureCount: 0,
        recoveryCount: previous.recoveryCount,
        lastRecoveryAt: previous.lastRecoveryAt,
        lastRecoveryReason: previous.lastRecoveryReason,
      });
      yield* publishDebugSnapshot;
      yield* logInfo("adopted existing provider daemon", {
        pid: marker.pid,
        endpoint: marker.httpBaseUrl,
        transport,
        runtimeBuildId,
      });
      if (pendingStartupRecovery === pending) {
        yield* closePendingNative(pending);
        pendingStartupRecovery = undefined;
      }
      return Option.some(endpoint);
    });

  const spawnDaemon = Effect.suspend(() => {
    let startupPhase: ProviderDaemonStartupFailurePhase = "ipc-preparation";
    return Effect.gen(function* () {
      const spawnStartedAtMs = performance.now();
      const daemonId = crypto.randomBytes(8).toString("hex");
      const socketPath = path.join(environment.providerDaemonIpcDir, `d-${daemonId}.sock`);
      if (hasUnresolvedStartupReservation()) {
        return yield* Effect.die(
          new ProviderDaemonStartupRecoveryRequiredError({
            phase: "compatibility",
            ...(pendingStartupRecovery === undefined
              ? {}
              : { recoveryId: pendingStartupRecovery.id }),
          }),
        );
      }
      if (retiredNamespace !== undefined) {
        // A retired daemon unlinks its own socket. Unlike ordinary stale-start
        // preparation, this path must never blindly remove a replacement entry.
        yield* Effect.tryPromise({
          try: retiredNamespace.verifyBeforeSpawn,
          catch: () => undefined,
        }).pipe(Effect.catch(() => Effect.die(new ProviderDaemonTerminationUnconfirmedError())));
      } else {
        yield* prepareProviderDaemonIpcPath(environment, socketPath);
      }
      const drainingMap = yield* refreshTrackedDrainingDaemons({
        excludeDaemonId: daemonId,
        skipPrimaryExclusion: true,
      }).pipe(Effect.mapError((cause) => new ProviderDaemonSpawnError({ cause })));
      const drainingDaemonIds = Array.from(drainingMap.keys());
      const token = makeProviderDaemonToken();
      const cafeMcpPort = yield* Ref.get(cafeMcpPortRef);
      const rootEndpoint: ProviderDaemonClientConfig = {
        daemonId,
        httpBaseUrl: "http://provider-daemon.local",
        transport: "ipc",
        socketPath,
        token,
      };
      const now = DateTime.formatIso(yield* DateTime.now);
      const bootstrap = {
        mode: "provider-daemon",
        startupProgressFd: BACKEND_STARTUP_PROGRESS_FD,
        daemonId,
        ...(drainingDaemonIds.length > 0 ? { drainingDaemonIds } : {}),
        transport: "ipc",
        socketPath,
        cafeCodeHome: environment.baseDir,
        configuredCafeCodeHome: environment.configuredBaseDir,
        dataProfile: environment.dataProfile,
        ...(cafeMcpPort !== undefined ? { cafeMcpPort } : {}),
        token,
        runtimeBuildId,
        ...Option.match(environment.otlpTracesUrl, {
          onNone: () => ({}),
          onSome: (otlpTracesUrl) => ({ otlpTracesUrl }),
        }),
      } satisfies ProviderDaemonBootstrap;
      const bootstrapJson = yield* encodeProviderDaemonBootstrapJson(bootstrap);
      const command = ChildProcess.make(
        process.execPath,
        [environment.backendEntryPath, "provider-daemon", "--bootstrap-fd", "3"],
        {
          cwd: environment.backendCwd,
          env: {
            ...providerDaemonChildEnvPatch(),
            ELECTRON_RUN_AS_NODE: "1",
            [CAFE_CODE_SHELL_ENV_HYDRATED]: "1",
          },
          extendEnv: true,
          stdin: "ignore",
          // The daemon is intentionally allowed to outlive Electron. Parent-owned
          // stdout/stderr pipes close when the desktop restarts and can terminate a
          // still-healthy detached daemon with EPIPE on its next log write. The
          // daemon owns durable trace/provider logs, so its inherited stdio must be
          // detached from the desktop lifetime as well.
          stdout: "ignore",
          stderr: "ignore",
          killSignal: "SIGTERM",
          additionalFds: {
            fd3: {
              type: "input",
              stream: Stream.encodeText(Stream.make(`${bootstrapJson}\n`)),
            },
            // Detached stdout/stderr stay ignored. Only this exact child pipe
            // supplies startup evidence; its reader belongs to this attempt.
            fd4: { type: "output" },
          },
        },
      );
      const spawnedAtNanos = yield* Clock.currentTimeNanos;
      const elapsedMs = Clock.currentTimeNanos.pipe(
        Effect.map((value) => Number(value - spawnedAtNanos) / 1_000_000),
      );
      const feedback: ProviderDaemonStartupProgress[] = [];
      const progress = makeProviderDaemonStartupProgressTracker(
        PROVIDER_DAEMON_READINESS_TIMEOUT_MS,
        (update) => feedback.push(update),
      );
      const flushFeedback = Effect.suspend(() =>
        Effect.forEach(feedback.splice(0), (update) => PubSub.publish(startupUpdates, update)).pipe(
          Effect.asVoid,
        ),
      );
      // A quit may interrupt readiness, but never the fresh child-to-recovery
      // handoff. The persistent daemon scope deliberately does not reap a child
      // when this attempt closes: complete its exact reservation and durable
      // publication first, or perform bounded exact-handle retirement on an I/O
      // failure. This fence never applies to adoption or the long readiness wait.
      const { handle, retireOwnedChild } = yield* Effect.gen(function* () {
        startupPhase = "child-spawn";
        const handle = yield* spawner.spawn(command).pipe(
          Effect.mapError((cause) => new ProviderDaemonSpawnError({ cause })),
          Scope.provide(daemonScope),
        );
        progress.start();
        yield* flushFeedback;
        yield* handle.getOutputFd(BACKEND_STARTUP_PROGRESS_FD).pipe(
          Stream.runForEach((bytes) =>
            Effect.gen(function* () {
              progress.push(bytes, yield* elapsedMs);
              yield* flushFeedback;
            }),
          ),
          Effect.catchCause(() =>
            Effect.sync(() => progress.invalidate()).pipe(Effect.andThen(flushFeedback)),
          ),
          Effect.ensuring(Effect.sync(() => progress.end()).pipe(Effect.andThen(flushFeedback))),
          // The reader is an attempt resource, not part of the publication fence.
          // Its finalization must remain interruptible even during a pending quit.
          Effect.interruptible,
          Effect.forkScoped,
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            progress.finish("failed");
            // Retry attempts do not publish a terminal UI failure; ensureRunning
            // owns that event after its bounded typed-error retries are exhausted.
            feedback.length = 0;
          }),
        );
        const retireOwnedChild = Effect.gen(function* () {
          if (!(yield* stopOwnedProviderDaemonChild(handle))) {
            const error = yield* rememberOwnedStartupFailure(handle, rootEndpoint);
            yield* Ref.update(state, (current) => ({
              ...current,
              status: "error" as const,
              lastError: Option.some(error.message),
            }));
            yield* publishDebugSnapshot;
            // A defect deliberately bypasses spawnDaemon's typed-error retry.
            // Preserve the marker, credential and namespace if exit is uncertain.
            return yield* Effect.die(error);
          }
        });
        yield* handle.unref.pipe(Effect.ignore);
        // Reserve this exact child before publishing either recovery file. A
        // partial credential/marker failure is not permission to lose the handle
        // and retry a second detached runtime over the still-live first child.
        const previous = yield* Ref.get(state);
        yield* Ref.set(state, {
          status: "starting",
          pid: Option.some(handle.pid),
          endpoint: Option.some(rootEndpoint),
          adoptedExistingProcess: false,
          terminate: Option.some(retireOwnedChild),
          ownedChild: Option.some(handle),
          lastHealth: Option.none(),
          lastHealthObservedAt: Option.none(),
          lastError: Option.none(),
          lastEnsureRunningDurationMs: Option.none(),
          lastAdoptionDurationMs: Option.none(),
          lastSpawnDurationMs: Option.none(),
          lastHealthRefreshDurationMs: Option.none(),
          healthRefreshCount: 0,
          healthRefreshFailureCount: 0,
          recoveryCount: previous.recoveryCount,
          lastRecoveryAt: previous.lastRecoveryAt,
          lastRecoveryReason: previous.lastRecoveryReason,
        });
        yield* publishDebugSnapshot;

        startupPhase = "recovery-publication";
        yield* Effect.gen(function* () {
          const credentialEncrypted = yield* writeCredential({
            credentialPath: environment.providerDaemonCredentialPath,
            token,
          }).pipe(Effect.provideService(ElectronSafeStorage.ElectronSafeStorage, safeStorage));
          const marker: ProviderDaemonMarkerValue = {
            version: 2,
            mode: "provider-daemon",
            daemonId,
            dataProfile: environment.dataProfile,
            dataProfileId: expectedProfileId,
            protocolVersion: PROVIDER_DAEMON_PROTOCOL_VERSION,
            pid: handle.pid,
            ppid: process.pid,
            transport: "ipc",
            httpBaseUrl: rootEndpoint.httpBaseUrl,
            socketPath,
            credentialPath: environment.providerDaemonCredentialPath,
            credentialEncrypted,
            createdAt: now,
            updatedAt: now,
            appVersion: environment.appVersion,
            runtimeBuildId,
            ...(cafeMcpPort !== undefined ? { cafeMcpPort } : {}),
          };
          yield* writeMarker({ markerPath: environment.providerDaemonMarkerPath, marker });
          yield* closeRetirementEvidence;
          retirementReservation = undefined;
          clearDrainReservation();
          if (pendingStartupRecovery !== undefined)
            yield* closePendingNative(pendingStartupRecovery);
          pendingStartupRecovery = undefined;
        }).pipe(
          Effect.catch((error) =>
            retireOwnedChild.pipe(
              Effect.andThen(removeMarker(environment.providerDaemonMarkerPath)),
              Effect.andThen(removeCredential(environment.providerDaemonCredentialPath)),
              Effect.andThen(removeProviderDaemonIpcSocket(environment, socketPath)),
              Effect.andThen(Effect.fail(error)),
            ),
          ),
        );
        return { handle, retireOwnedChild };
      }).pipe(Effect.uninterruptible);

      startupPhase = "startup-readiness";
      yield* waitForOwnedProviderDaemonHealth(rootEndpoint, progress, elapsedMs, handle).pipe(
        Effect.flatMap((receipt) =>
          matchesCurrentProfile(receipt) &&
          receipt.mode === "provider-daemon" &&
          receipt.daemonId === daemonId &&
          receipt.protocolVersion === PROVIDER_DAEMON_PROTOCOL_VERSION &&
          receipt.pid === handle.pid &&
          receipt.ppid === process.pid &&
          receipt.version === environment.appVersion &&
          receipt.runtimeBuildId === runtimeBuildId &&
          receipt.transport === "ipc"
            ? Effect.succeed(receipt)
            : Effect.fail(
                new ProviderDaemonSpawnError({
                  cause: new Error(
                    "Provider daemon startup identity did not match its admitted bootstrap.",
                  ),
                  startupPhase: "startup-readiness",
                  startupFailure: "identity",
                }),
              ),
        ),
        Effect.catch((error) =>
          retireOwnedChild.pipe(
            Effect.andThen(removeMarker(environment.providerDaemonMarkerPath)),
            Effect.andThen(removeCredential(environment.providerDaemonCredentialPath)),
            Effect.andThen(removeProviderDaemonIpcSocket(environment, socketPath)),
            Effect.andThen(Effect.fail(error)),
          ),
        ),
      );
      // Readiness deliberately supplies no rich health observation. Keep the
      // existing advisory empty until refreshHealth obtains a genuine response.
      // This exact child/receipt is still checked before lease admission above.
      startupPhase = "desktop-lease";
      const lease = yield* Effect.tryPromise({
        try: (signal) => issueProviderDaemonLease(rootEndpoint, signal),
        catch: (cause) => new ProviderDaemonHealthError({ cause }),
      }).pipe(
        Effect.mapError((cause) => new ProviderDaemonSpawnError({ cause })),
        Effect.catch((error) =>
          retireOwnedChild.pipe(
            Effect.andThen(removeMarker(environment.providerDaemonMarkerPath)),
            Effect.andThen(removeCredential(environment.providerDaemonCredentialPath)),
            Effect.andThen(removeProviderDaemonIpcSocket(environment, socketPath)),
            Effect.andThen(Effect.fail(error)),
          ),
        ),
      );
      const endpoint: ProviderDaemonClientConfig = {
        ...rootEndpoint,
        token: lease.token,
        leaseId: lease.leaseId,
      };
      yield* Ref.update(state, (current) => ({
        ...current,
        endpoint: Option.some(endpoint),
        status: "running" as const,
        lastHealth: Option.none(),
        lastHealthObservedAt: Option.none(),
        lastSpawnDurationMs: Option.some(
          Math.round((performance.now() - spawnStartedAtMs) * 100) / 100,
        ),
      }));
      yield* publishDebugSnapshot;
      progress.finish("ready");
      yield* flushFeedback;
      yield* logInfo("started provider daemon", {
        pid: handle.pid,
        endpoint: endpoint.httpBaseUrl,
        transport: endpoint.transport,
        runtimeBuildId,
      });
      return endpoint;
    }).pipe(
      Effect.mapError(
        (error) =>
          new ProviderDaemonSpawnError({
            cause: error,
            startupPhase:
              error instanceof ProviderDaemonSpawnError
                ? (error.startupPhase ?? startupPhase)
                : startupPhase,
            startupFailure:
              error instanceof ProviderDaemonSpawnError
                ? (error.startupFailure ?? "operation-failed")
                : "operation-failed",
          }),
      ),
      Effect.scoped,
      Effect.ensuring(closeRetirementEvidence),
    );
  });

  const ensureRunningUnlocked = Effect.gen(function* () {
    const ensureStartedAtMs = performance.now();
    const current = yield* Ref.get(state);
    if (current.status === "running" && Option.isSome(current.endpoint)) {
      yield* Ref.update(state, (latest) => ({
        ...latest,
        lastEnsureRunningDurationMs: Option.some(
          Math.round((performance.now() - ensureStartedAtMs) * 100) / 100,
        ),
      }));
      yield* publishDebugSnapshot;
      return current.endpoint.value;
    }

    if (hasUnresolvedStartupReservation()) {
      // An uncertain/lost retirement or drain ACK remains consumed in this
      // controller until an explicit verified exit or completed drain replaces
      // it. Even a later ESRCH or missing marker must not enter ordinary
      // stale-file cleanup and bypass those verification gates.
      return yield* Effect.die(
        new ProviderDaemonStartupRecoveryRequiredError({
          phase: "compatibility",
          ...(pendingStartupRecovery === undefined
            ? {}
            : { recoveryId: pendingStartupRecovery.id }),
        }),
      );
    }

    if (Option.isSome(current.ownedChild)) {
      const stillOwned = yield* current.ownedChild.value.isRunning.pipe(
        Effect.orElseSucceed(() => true),
      );
      if (stillOwned) {
        // A second ensure must not turn the previous inconclusive retirement
        // into a missing/stale-marker spawn. Only a later actual child exit or
        // a new desktop's authenticated adoption can resolve this reservation.
        const endpoint = Option.getOrUndefined(current.endpoint);
        const error =
          endpoint === undefined
            ? new ProviderDaemonStartupRecoveryRequiredError({ phase: "owned-process" })
            : yield* rememberOwnedStartupFailure(current.ownedChild.value, endpoint);
        return yield* Effect.die(error);
      }
      // This exact retained child has now exited. Its old dialog capability
      // must not permanently veto a later read-only connection to a new owner.
      // A queued confirmation or uncertain authenticated stop keeps its own
      // fence; only the conclusively closed, uncontrolled child is retired here.
      const pending = pendingStartupRecovery;
      if (
        pending?.ownedChild === current.ownedChild.value &&
        !pending.confirmationInFlight &&
        !pending.retirementAttempted &&
        !pending.nativeForceAttempted &&
        retirementReservation === undefined &&
        drainReservation === undefined
      ) {
        yield* closePendingNative(pending);
        pendingStartupRecovery = undefined;
      }
    }

    const marker = yield* readMarker(environment.providerDaemonMarkerPath).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.catch((error) =>
        Ref.update(state, (latest) => ({
          ...latest,
          status: "error" as const,
          lastError: Option.some(error.message),
        })).pipe(
          Effect.andThen(publishDebugSnapshot),
          Effect.andThen(logWarning("provider daemon adoption deferred", { phase: "marker" })),
          // Keep this outside spawnDaemon's retry block. Retrying or replacing
          // a provider process cannot repair an inconclusive marker observation.
          Effect.andThen(
            Effect.die(new ProviderDaemonStartupRecoveryRequiredError({ phase: "marker" })),
          ),
        ),
      ),
    );
    if (Option.isSome(marker)) {
      const adopted = yield* adoptMarker(marker.value);
      if (Option.isSome(adopted)) {
        yield* refreshTrackedDrainingDaemons().pipe(Effect.ignore);
        yield* Ref.update(state, (latest) => ({
          ...latest,
          lastEnsureRunningDurationMs: Option.some(
            Math.round((performance.now() - ensureStartedAtMs) * 100) / 100,
          ),
        }));
        yield* publishDebugSnapshot;
        return adopted.value;
      }
    }

    const endpoint = yield* spawnDaemon.pipe(
      Effect.retry({ times: PROVIDER_DAEMON_SPAWN_ATTEMPTS - 1 }),
      Effect.catch((error) =>
        Ref.update(state, (latest) => ({
          ...latest,
          status: "error" as const,
          // Source-owned fixed text cannot expose paths, tokens or opaque
          // nested native errors, and never delegates an absent error.message.
          lastError: Option.some(
            "The provider daemon did not complete startup. Its exact child was retired or preserved by the existing ownership checks.",
          ),
        })).pipe(
          Effect.andThen(publishDebugSnapshot),
          Effect.andThen(
            logWarning("failed to start provider daemon", {
              phase: error.startupPhase ?? "unknown",
              failure: error.startupFailure ?? "operation-failed",
            }).pipe(Effect.ignoreCause),
          ),
          Effect.andThen(Effect.fail(error)),
        ),
      ),
      Effect.orDie,
    );
    yield* Ref.update(state, (latest) => ({
      ...latest,
      lastEnsureRunningDurationMs: Option.some(
        Math.round((performance.now() - ensureStartedAtMs) * 100) / 100,
      ),
    }));
    yield* publishDebugSnapshot;
    return endpoint;
  });
  const ensureRunning = Effect.gen(function* () {
    if ((yield* Ref.get(state)).status !== "running") {
      yield* PubSub.publish(startupUpdates, { phase: "starting" });
    }
    return yield* lifecycleMutex.withPermits(1)(ensureRunningUnlocked);
  }).pipe(
    Effect.tap(() => PubSub.publish(startupUpdates, { phase: "ready" })),
    Effect.tapCause(() => PubSub.publish(startupUpdates, { phase: "failed" })),
  );

  const restartForStartup = (
    expectedRecoveryId: string,
  ): Effect.Effect<ProviderDaemonClientConfig> =>
    Effect.suspend(() => {
      const pending = pendingStartupRecovery;
      // The dialog intent is not permission to control a daemon. Keep it only
      // while this exact live pending owner still matches the confirmed ID; all
      // namespace, credential and native-control guards below remain mandatory.
      // Every mapped asynchronous failure calls this factory again after its
      // await, so a replaced or missing owner never inherits the old dialog ID.
      const startupRecoveryError = (phase: ProviderDaemonStartupRecoveryPhase) =>
        new ProviderDaemonStartupRecoveryRequiredError({
          phase,
          ...(pending !== undefined &&
          pendingStartupRecovery === pending &&
          pending.id === expectedRecoveryId
            ? { recoveryId: pending.id }
            : {}),
        });
      const refusal = () => Effect.die(startupRecoveryError("namespace"));
      if (
        pending === undefined ||
        pending.id !== expectedRecoveryId ||
        pending.confirmationInFlight
      )
        return refusal();
      // Reserve the exact dialog intent synchronously, before mutex admission.
      // Duplicate clicks and a modal for a replaced owner cannot control it.
      pending.confirmationInFlight = true;
      return lifecycleMutex
        .withPermits(1)(
          Effect.gen(function* () {
            if (
              pendingStartupRecovery !== pending ||
              pending.id !== expectedRecoveryId ||
              pending.evidence === undefined ||
              pending.endpoint === undefined ||
              !matchesCurrentProfile(pending.marker) ||
              pending.marker.mode !== "provider-daemon" ||
              pending.marker.credentialPath !== environment.providerDaemonCredentialPath ||
              pending.marker.transport !== "ipc" ||
              !isAllowedProviderDaemonIpcSocketPath(
                environment.providerDaemonIpcDir,
                pending.marker.socketPath,
              )
            )
              return yield* refusal();
            const recoverySocketPath = pending.marker.socketPath;
            const evidence = pending.evidence,
              endpoint = pending.endpoint;
            const verify = Effect.tryPromise({
              try: (signal) => verifyProviderDaemonStartupRetirementEvidence(evidence, signal),
              catch: () => startupRecoveryError("namespace"),
            }).pipe(Effect.orDie);
            yield* verify;
            if (pendingStartupRecovery !== pending) return yield* refusal();
            const current = yield* Ref.get(state);
            if (pending.ownedChild !== undefined) {
              // Direct child control keeps its existing native handle and bounded
              // force-stop policy. An observed/adopted PID never enters this arm.
              if (
                Option.getOrUndefined(current.ownedChild) !== pending.ownedChild ||
                Option.getOrUndefined(current.pid) !== pending.marker.pid ||
                pending.ownedChild.pid !== pending.marker.pid ||
                Option.getOrUndefined(current.lastHealth)?.upstreamSupervisor !== undefined
              )
                return yield* refusal();
              if (!(yield* stopOwnedProviderDaemonChild(pending.ownedChild)))
                return yield* Effect.die(startupRecoveryError("owned-process"));
              // Native exit is confirmed before the existing directly-owned cleanup.
              // Revalidate the old private files after that await, not just at click.
              yield* verify;
              if (pendingStartupRecovery !== pending) return yield* refusal();
              yield* removeMarker(environment.providerDaemonMarkerPath);
              yield* removeCredential(environment.providerDaemonCredentialPath);
              yield* removeProviderDaemonIpcSocket(environment, recoverySocketPath);
              yield* Ref.set(state, initialState);
              yield* closePendingNative(pending);
              pendingStartupRecovery = undefined;
              yield* publishDebugSnapshot;
              return yield* ensureRunningUnlocked;
            }

            if (Option.isSome(current.ownedChild)) return yield* refusal();
            const reconcile = Effect.tryPromise({
              try: (signal) =>
                reconcileProviderDaemonStartupRetirement(evidence, signal, {
                  removeCapturedSocketAfterNativeExit: pending.nativeForceAttempted,
                }),
              catch: () => startupRecoveryError("native-exit"),
            }).pipe(Effect.orDie);
            const forceNative = Effect.gen(function* () {
              const controller = pending.nativeController;
              if (pending.nativeForceAttempted || controller === undefined) {
                const phase = pending.nativeForceAttempted
                  ? "native-exit"
                  : (pending.nativeFailurePhase ?? "native-control");
                yield* logWarning("provider daemon native startup stop unavailable", { phase });
                return yield* Effect.die(startupRecoveryError(phase));
              }
              // This action exists only inside the exact native dialog choice.
              // Reserve before ANY await; cancellation/unknown ACK cannot replay
              // a kernel-generation force or fall through to PID signalling.
              pending.nativeForceAttempted = true;
              retirementReservation ??= `native:${pending.id}`;
              yield* verify;
              if (pendingStartupRecovery !== pending) return yield* refusal();
              yield* controller.forceStop.pipe(
                Effect.catchCause((cause) => {
                  if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
                  const error = Cause.squash(cause);
                  const phase =
                    error instanceof ProviderDaemonNativeControlError ? error.phase : "native-exit";
                  return logWarning("provider daemon native startup stop failed", { phase }).pipe(
                    Effect.andThen(Effect.suspend(() => Effect.die(startupRecoveryError(phase)))),
                  );
                }),
                Effect.ensuring(closePendingNative(pending)),
              );
              yield* closePendingNative(pending);
              // A confirmed kernel-token exit still does not authorize a
              // replacement until ESRCH and exact private namespace qualify.
              return yield* reconcile;
            });
            const reconcileOrForce = reconcile.pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause) ? Effect.failCause(cause) : forceNative,
              ),
            );
            if (
              pending.nativeForceAttempted ||
              pending.retirementAttempted ||
              retirementReservation !== undefined ||
              drainReservation !== undefined
            ) {
              // An unknown automatic ACK is already consumed. First reconcile
              // its exact namespace; explicit consent may use the independent
              // one-shot native capability, never replay that HTTP request.
              retiredNamespace = yield* reconcileOrForce;
            } else {
              retiredNamespace = yield* Effect.gen(function* () {
                // A prior timeout is not fabricated health. Ask the same authenticated
                // old endpoint for a fresh advertised cooperative-retirement receipt.
                const health = yield* Effect.tryPromise({
                  try: (signal) => fetchProviderDaemonHealth(endpoint, signal),
                  catch: () => startupRecoveryError("health"),
                }).pipe(Effect.orDie);
                yield* verify;
                if (pendingStartupRecovery !== pending || !matchesCurrentProfile(health))
                  return yield* refusal();
                const request = providerDaemonRetirementRequest(pending.marker, health);
                if (request === undefined)
                  return yield* Effect.die(startupRecoveryError("compatibility"));
                pending.health = health;
                // This nonce is reserved once before any log/HTTP await. Failure never
                // clears it or allows the next explicit action to POST another nonce.
                pending.retirementAttempted = true;
                retirementReservation = `${request.pid}:${request.startedAt}:${request.runtimeBuildId}`;
                return yield* Effect.tryPromise({
                  try: (signal) =>
                    retireProviderDaemonForStartup({
                      endpoint,
                      marker: pending.marker,
                      request,
                      evidence,
                      markerPath: environment.providerDaemonMarkerPath,
                      credentialPath: environment.providerDaemonCredentialPath,
                      socketPath: recoverySocketPath,
                      signal,
                      decryptCredential: decryptCredentialBytes,
                    }),
                  catch: () => startupRecoveryError("compatibility"),
                }).pipe(Effect.orDie);
              }).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterrupts(cause) ? Effect.failCause(cause) : reconcileOrForce,
                ),
              );
            }
            // Keep the consumed reservation until spawn's exact guard and durable
            // new marker publication retire it. Do not re-adopt the exited marker.
            if (pendingStartupRecovery !== pending) return yield* refusal();
            yield* Ref.set(state, initialState);
            yield* publishDebugSnapshot;
            return yield* spawnDaemon.pipe(Effect.orDie);
          }),
        )
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              // This latch belongs only to this confirmed invocation. A later native
              // button choice may retry read-only reconciliation or the same exact
              // child stop; the retirement POST reservation remains consumed.
              pending.confirmationInFlight = false;
            }),
          ),
        );
    });

  const cancelStartupRecovery = (expectedRecoveryId: string) =>
    lifecycleMutex.withPermits(1)(
      Effect.gen(function* () {
        const pending = pendingStartupRecovery;
        if (pending === undefined || pending.id !== expectedRecoveryId) return;
        yield* closePendingNative(pending);
        if (
          !pending.retirementAttempted &&
          !pending.nativeForceAttempted &&
          retirementReservation === undefined &&
          drainReservation === undefined &&
          pending.ownedChild === undefined
        )
          pendingStartupRecovery = undefined;
      }),
    );

  const currentConfig = Ref.get(state).pipe(Effect.map((current) => current.endpoint));
  const currentDrainingConfigs = Ref.get(drainingDaemonsRef).pipe(
    Effect.map((map) =>
      Array.from(map.values())
        .filter((entry) => observeProviderDaemonProcess(entry.marker.pid) !== "exited")
        .map((entry) => entry.backendEndpoint),
    ),
  );

  const probeLivenessUnlocked: Effect.Effect<Option.Option<ProviderDaemonLivenessValue>> =
    Effect.gen(function* () {
      const current = yield* Ref.get(state);
      const endpoint = Option.getOrUndefined(current.endpoint);
      if (endpoint === undefined) {
        return Option.none<ProviderDaemonLivenessValue>();
      }

      const refreshStartedAtMs = performance.now();
      const livenessResult = yield* Effect.tryPromise({
        try: async () => {
          const liveness = await fetchProviderDaemonLiveness(endpoint);
          if (!matchesCurrentProfile(liveness))
            throw new Error("provider daemon liveness profile mismatch");
          const expectedPid = Option.getOrUndefined(current.pid);
          if (expectedPid !== undefined && liveness.pid !== expectedPid) {
            throw new Error(
              `provider daemon liveness PID mismatch: expected ${expectedPid}, received ${liveness.pid}`,
            );
          }
          if (liveness.runtimeBuildId !== undefined && liveness.runtimeBuildId !== runtimeBuildId) {
            throw new Error("provider daemon liveness runtime build mismatch");
          }
          return liveness;
        },
        catch: (cause) => new ProviderDaemonHealthError({ cause }),
      }).pipe(Effect.result);

      const durationMs = Math.round((performance.now() - refreshStartedAtMs) * 100) / 100;
      if (livenessResult._tag === "Failure") {
        yield* Ref.update(state, (latest) => ({
          ...latest,
          lastError: Option.some(livenessResult.failure.message),
          lastHealthRefreshDurationMs: Option.some(durationMs),
          healthRefreshCount: latest.healthRefreshCount + 1,
          healthRefreshFailureCount: latest.healthRefreshFailureCount + 1,
        }));
        yield* publishDebugSnapshot;
        yield* logWarning("provider daemon liveness probe failed", {
          error: livenessResult.failure.message,
        });
        return Option.none<ProviderDaemonLivenessValue>();
      }

      yield* Ref.update(state, (latest) => ({
        ...latest,
        status: "running" as const,
        observedBuild: {
          version: livenessResult.success.version,
          ...(livenessResult.success.sourceRevision !== undefined
            ? { sourceRevision: livenessResult.success.sourceRevision }
            : {}),
        },
        lastError: Option.none(),
        lastHealthRefreshDurationMs: Option.some(durationMs),
        healthRefreshCount: latest.healthRefreshCount + 1,
      }));
      yield* refreshTrackedDrainingDaemons().pipe(Effect.ignore);
      yield* publishDebugSnapshot;
      return Option.some(livenessResult.success);
    });
  const probeLiveness = lifecycleMutex.withPermits(1)(probeLivenessUnlocked);

  const refreshHealthUnlocked: Effect.Effect<Option.Option<ProviderDaemonHealthValue>> = Effect.gen(
    function* () {
      const current = yield* Ref.get(state);
      const endpoint = Option.getOrUndefined(current.endpoint);
      if (endpoint === undefined) {
        return Option.none<ProviderDaemonHealthValue>();
      }

      const refreshStartedAtMs = performance.now();
      const healthResult = yield* Effect.tryPromise({
        try: async () => {
          const receipt = await fetchProviderDaemonHealth(endpoint);
          if (!matchesCurrentProfile(receipt))
            throw new Error("provider daemon health profile mismatch");
          return receipt;
        },
        catch: (cause) => new ProviderDaemonHealthError({ cause }),
      }).pipe(Effect.result);

      if (healthResult._tag === "Failure") {
        yield* Ref.update(state, (latest) => ({
          ...latest,
          lastError: Option.some(healthResult.failure.message),
          lastHealthRefreshDurationMs: Option.some(
            Math.round((performance.now() - refreshStartedAtMs) * 100) / 100,
          ),
          healthRefreshCount: latest.healthRefreshCount + 1,
          healthRefreshFailureCount: latest.healthRefreshFailureCount + 1,
        }));
        yield* publishDebugSnapshot;
        yield* logWarning("provider daemon health refresh failed", {
          error: healthResult.failure.message,
        });
        return Option.none<ProviderDaemonHealthValue>();
      }

      // Only a completed rich-health response refreshes this timestamp. The
      // watchdog republishes the manager snapshot every five seconds after
      // liveness probes, which says nothing about the age of cached RPC,
      // session, or event-journal diagnostics.
      const healthObservedAt = DateTime.formatIso(yield* DateTime.now);
      yield* Ref.update(state, (latest) => ({
        ...latest,
        status: "running" as const,
        lastHealth: Option.some(healthResult.success),
        lastHealthObservedAt: Option.some(healthObservedAt),
        lastError: Option.none(),
        lastHealthRefreshDurationMs: Option.some(
          Math.round((performance.now() - refreshStartedAtMs) * 100) / 100,
        ),
        healthRefreshCount: latest.healthRefreshCount + 1,
      }));
      yield* refreshTrackedDrainingDaemons().pipe(Effect.ignore);
      yield* publishDebugSnapshot;
      return Option.some(healthResult.success);
    },
  );
  const refreshHealth = lifecycleMutex.withPermits(1)(refreshHealthUnlocked);

  const refreshActiveSessionCount = lifecycleMutex.withPermits(1)(
    Effect.gen(function* () {
      const primaryHealth = yield* refreshHealthUnlocked;
      const drainingMap = yield* refreshTrackedDrainingDaemons().pipe(
        Effect.catch(() => Ref.get(drainingDaemonsRef)),
      );
      let total = Option.isSome(primaryHealth) ? primaryHealth.value.activeSessionCount : 0;
      let observedAny = Option.isSome(primaryHealth);
      for (const entry of drainingMap.values()) {
        if (observeProviderDaemonProcess(entry.marker.pid) !== "present") {
          continue;
        }
        const drainingHealth = yield* Effect.tryPromise({
          try: (signal) => fetchProviderDaemonHealth(entry.backendEndpoint, signal),
          catch: () => undefined,
        }).pipe(Effect.option);
        if (Option.isSome(drainingHealth)) {
          observedAny = true;
          total += drainingHealth.value.activeSessionCount;
        }
      }
      return observedAny ? Option.some(total) : Option.none<number>();
    }),
  );

  const prepareForUpdate = lifecycleMutex
    .withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(state);
        if (
          current.status !== "running" ||
          current.adoptedExistingProcess ||
          Option.isNone(current.ownedChild) ||
          Option.isNone(current.endpoint) ||
          Option.isNone(current.pid) ||
          Option.getOrUndefined(current.lastHealth)?.upstreamSupervisor !== undefined
        ) {
          return yield* Effect.die(new ProviderDaemonUpdatePreparationError());
        }

        const handle = current.ownedChild.value;
        const endpoint = current.endpoint.value;
        if (handle.pid !== current.pid.value || !(yield* handle.isRunning)) {
          return yield* Effect.die(new ProviderDaemonUpdatePreparationError());
        }
        const health = yield* Effect.tryPromise({
          try: (signal) => fetchProviderDaemonHealth(endpoint, signal),
          catch: () => new ProviderDaemonUpdatePreparationError(),
        });
        if (
          !matchesCurrentProfile(health) ||
          health.upstreamSupervisor !== undefined ||
          compatibilityReason({
            health,
            pid: handle.pid,
            appVersion: environment.appVersion,
            runtimeBuildId,
            cafeMcpPort: undefined,
          }) !== undefined ||
          !(yield* handle.isRunning)
        ) {
          return yield* Effect.die(new ProviderDaemonUpdatePreparationError());
        }
        yield* Effect.tryPromise({
          try: (signal) =>
            verifyDrainingDaemonUpdateReadiness({
              drainingDir,
              ipcDir: environment.providerDaemonIpcDir,
              expectedDataProfile: environment.dataProfile,
              expectedDataProfileId: expectedProfileId,
              decryptCredential: decryptCredentialBytes,
              signal,
            }),
          catch: () => new ProviderDaemonUpdatePreparationError(),
        });
        // Do not cache this observation or change files, leases, sessions or
        // process state. Stop retains the exact handle and native-exit fence.
      }),
    )
    .pipe(
      Effect.timeout(Duration.seconds(5)),
      Effect.orDie,
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(cause)
          : Effect.die(new ProviderDaemonUpdatePreparationError()),
      ),
    );

  const stopUnlocked = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    if (Option.isNone(current.ownedChild)) {
      if (Option.isSome(current.pid) || Option.isSome(current.endpoint)) {
        return yield* refuseUnownedControl;
      }
      // A manager that never admitted an owner cannot delete ambient recovery
      // files simply because Stop was requested before its first ensure.
      return;
    }
    if (Option.getOrUndefined(current.lastHealth)?.upstreamSupervisor !== undefined) {
      return yield* refuseUnownedControl;
    }
    const primarySocketPath = Option.getOrUndefined(current.endpoint)?.socketPath;
    yield* Option.match(current.terminate, {
      onNone: () => Effect.void,
      onSome: (terminate) => terminate,
    });
    yield* removeMarker(environment.providerDaemonMarkerPath);
    yield* removeCredential(environment.providerDaemonCredentialPath);
    yield* removeProviderDaemonIpcSocket(environment, primarySocketPath);
    yield* Effect.tryPromise({
      try: (signal) =>
        retireDrainingProviderDaemons({
          drainingDir,
          ipcDir: environment.providerDaemonIpcDir,
          expectedDataProfile: environment.dataProfile,
          expectedDataProfileId: expectedProfileId,
          decryptCredential: decryptCredentialBytes,
          signal,
        }),
      catch: () => new ProviderDaemonTerminationUnconfirmedError(),
    }).pipe(Effect.orDie);
    yield* Ref.set(drainingDaemonsRef, new Map());
    yield* Ref.set(state, initialState);
    yield* publishDebugSnapshot;
  });
  const stop = lifecycleMutex.withPermits(1)(stopUnlocked);

  const recover = (reason: string): Effect.Effect<ProviderDaemonClientConfig> =>
    lifecycleMutex.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(state);
        const normalizedReason = reason.replace(/\s+/g, " ").trim().slice(0, 256);
        const recoveryAt = DateTime.formatIso(yield* DateTime.now);
        if (Option.getOrUndefined(current.lastHealth)?.upstreamSupervisor !== undefined) {
          return yield* refuseUnownedControl;
        }
        if (Option.isSome(current.ownedChild)) {
          // A replacement daemon has a new root token and issues a new lease. Tear
          // down every stale process and private credential before spawning so a
          // reused PID, socket file, or credential cannot be mistaken for the new
          // authenticated runtime.
          const previousSocketPath = Option.getOrUndefined(current.endpoint)?.socketPath;
          yield* Option.match(current.terminate, {
            onNone: () => Effect.void,
            onSome: (terminate) => terminate,
          });
          yield* removeMarker(environment.providerDaemonMarkerPath);
          yield* removeCredential(environment.providerDaemonCredentialPath);
          yield* removeProviderDaemonIpcSocket(environment, previousSocketPath);
        } else if (
          Option.isNone(current.pid) ||
          observeProviderDaemonProcess(current.pid.value) !== "exited"
        ) {
          // Without the native child handle, a daemon adopted from an earlier
          // desktop can only be replaced once the OS confirms it is gone. A live
          // or unreadable PID keeps its process and every recovery file.
          return yield* refuseUnownedControl;
        }
        // An exited adopted daemon needs no control and no cleanup here. The
        // files on disk may already belong to a newer owner, so
        // `ensureRunningUnlocked` reads them again exactly as a cold start does:
        // it retires a dead owner's marker, adopts a live one, or refuses.
        yield* Ref.set(state, {
          ...initialState,
          // Keep the dead PID until a replacement publishes its own. The backend
          // is already stopped, and the watchdog retries a failed recovery only
          // while it can still observe a confirmed exit.
          pid: current.pid,
          recoveryCount: current.recoveryCount + 1,
          lastRecoveryAt: Option.some(recoveryAt),
          lastRecoveryReason: Option.some(
            normalizedReason.length > 0 ? normalizedReason : "provider daemon became unhealthy",
          ),
        });
        yield* publishDebugSnapshot;
        yield* logWarning("replacing unhealthy provider daemon", {
          previousPid: Option.getOrNull(current.pid),
          recoveryCount: current.recoveryCount + 1,
          reason: normalizedReason,
        });
        return yield* ensureRunningUnlocked;
      }),
    );

  const refreshRuntimeContext = yield* Effect.context<never>();
  const runRefreshHealth = Effect.runPromiseWith(refreshRuntimeContext);
  yield* DesktopDebugServer.setProviderDaemonDebugSnapshotRefresher(() =>
    runRefreshHealth(refreshHealth.pipe(Effect.asVoid)),
  );
  yield* publishDebugSnapshot;

  return {
    startupProgress: Stream.fromPubSub(startupUpdates),
    configureCafeMcpPort: (port) =>
      Number.isInteger(port) && port > 0 && port <= 65_535
        ? Ref.set(cafeMcpPortRef, port)
        : Effect.die(new Error("Invalid Cafe MCP backend port.")),
    ensureRunning,
    restartForStartup,
    cancelStartupRecovery,
    prepareForUpdate,
    recover,
    currentConfig,
    currentDrainingConfigs,
    probeLiveness,
    refreshHealth,
    refreshActiveSessionCount,
    snapshot,
    stop,
  } satisfies DesktopProviderDaemonManagerShape;
});

export const layer = Layer.effect(DesktopProviderDaemonManager, makeDesktopProviderDaemonManager);
