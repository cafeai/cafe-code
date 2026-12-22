// @effect-diagnostics nodeBuiltinImport:off
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as http from "node:http";
import * as fs from "node:fs/promises";

import {
  PROVIDER_DAEMON_DRAIN_PATH,
  PROVIDER_DAEMON_HEALTH_PATH,
  PROVIDER_DAEMON_STARTUP_READINESS_PATH,
  PROVIDER_DAEMON_LEASES_PATH,
  PROVIDER_DAEMON_RETIRE_PATH,
  ProviderDaemonBootstrap,
  ProviderDaemonDrainRequest,
  ProviderDaemonDrainResponse,
  ProviderDaemonHealth,
  ProviderDaemonStartupReadiness,
  ProviderDaemonLeaseResponse,
  ProviderDaemonMarker,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { afterEach, vi } from "vitest";
import type * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/unstable/process";

import * as NetService from "@cafecode/shared/Net";
import { dataProfileIdentity } from "@cafecode/shared/dataProfileIdentity";
import {
  publishSourceDebugBuildManifest,
  sourceDebugBuildFingerprint,
  sourceDebugBuildManifestPath,
} from "@cafecode/shared/sourceDebugBuild";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopDebugServer from "../debug/DesktopDebugServer.ts";
import * as DesktopProviderDaemonManager from "./DesktopProviderDaemonManager.ts";
import * as DesktopProviderDaemonNativeControl from "./DesktopProviderDaemonNativeControl.ts";

// Native ESM namespace bindings are not configurable. Keep the real filesystem
// implementation and record its calls through the imported module boundary;
// never replace successful reads with invented bytes or omit forbidden-access
// assertions merely because a namespace cannot be spied on directly.
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, readFile: vi.fn(original.readFile) };
});

const TEST_TOKEN = "provider-daemon-test-token-000000000000000000000000";
const TEST_LEASE_TOKEN = "provider-daemon-lease-token-000000000000000000000000";
// Observation-only JSON snapshots retain native JSON field/value semantics.
const encodeDiagnosticJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
type TestProcessSpawner = Context.Service.Shape<typeof ChildProcessSpawner.ChildProcessSpawner>;
const encodeProviderDaemonHealthJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderDaemonHealth),
);
const encodeProviderDaemonStartupReadinessJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderDaemonStartupReadiness),
);
const encodeProviderDaemonMarkerJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderDaemonMarker),
);
const encodeProviderDaemonLeaseResponseJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderDaemonLeaseResponse),
);
const decodeProviderDaemonBootstrapJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ProviderDaemonBootstrap),
);

// The confirmation dialog transports this exact surfaced owner capability.
// Never derive it from a snapshot PID, error text or a later failed attempt.
function startupRecoveryId(result: Exit.Exit<unknown, unknown>): string {
  if (Exit.isFailure(result)) {
    const failure = Cause.squash(result.cause);
    if (
      failure instanceof DesktopProviderDaemonManager.ProviderDaemonStartupRecoveryRequiredError &&
      typeof failure.recoveryId === "string"
    )
      return failure.recoveryId;
  }
  throw new Error("Expected an exact surfaced startup recovery identity");
}

class FakeProviderDaemonError extends Data.TaggedError("FakeProviderDaemonError")<{
  readonly cause: unknown;
}> {}

interface FakeProviderDaemon {
  readonly port: number;
  readonly close: Effect.Effect<void>;
}

function makeLegacyRuntimeBuildId(input: {
  readonly appVersion: string;
  readonly backendEntryPath: string;
  readonly backendBundle: string;
}): string {
  return crypto
    .createHash("sha256")
    .update("cafecode-provider-runtime-v1\0")
    .update(input.appVersion)
    .update("\0")
    .update(input.backendEntryPath)
    .update("\0")
    .update(input.backendBundle)
    .digest("hex");
}

// Matching native health is fixture setup, not proof of the digest formula.
// Publish genuine inert receipts so every manager uses the production source
// admission boundary rather than a fixture-only legacy escape path.
const writeSyntheticBackend = Effect.fn(function* (
  fileSystem: FileSystem.FileSystem,
  backendEntryPath: string,
  backendBundle: string,
) {
  yield* fileSystem.writeFileString(backendEntryPath, backendBundle);
  yield* Effect.sync(() =>
    publishSourceDebugBuildManifest(backendEntryPath, "server", [backendEntryPath]),
  );
});

function makeRuntimeBuildId(input: {
  readonly appVersion: string;
  readonly backendEntryPath: string;
  readonly backendBundle: string;
}): string {
  return crypto
    .createHash("sha256")
    .update("cafecode-provider-source-runtime-v2\0")
    .update(input.appVersion)
    .update("\0")
    .update(input.backendEntryPath)
    .update("\0")
    .update(sourceDebugBuildFingerprint(input.backendEntryPath, "server"))
    .digest("hex");
}

const startFakeProviderDaemon = (
  baseDir: string,
  runtimeBuildId: string,
  failRequest?: (pathname: string) => boolean,
  proof: "matching" | "missing" | "foreign" = "matching",
  healthPatch: Partial<ProviderDaemonHealth> = {},
  ipcSocketPath?: string,
): Effect.Effect<FakeProviderDaemon, FakeProviderDaemonError> =>
  Effect.tryPromise({
    try: () =>
      new Promise<FakeProviderDaemon>((resolve, reject) => {
        const server = http.createServer((request, response) => {
          if (
            request.headers.authorization !== `Bearer ${TEST_TOKEN}` &&
            request.headers.authorization !== `Bearer ${TEST_LEASE_TOKEN}`
          ) {
            response.writeHead(401, {
              "content-type": "application/json",
            });
            response.end('{"error":"unauthorized"}\n');
            return;
          }

          if (failRequest?.(request.url ?? "")) {
            response.writeHead(503, { "content-type": "application/json" });
            response.end('{"error":"temporarily-unavailable"}\n');
            return;
          }
          if (request.url === PROVIDER_DAEMON_RETIRE_PATH) {
            // This synthetic old owner deliberately loses its control reply.
            // The manager must retain the uncertain attempt, never replay it.
            response.destroy();
            return;
          }
          response.writeHead(200, {
            "content-type": "application/json",
          });
          if (request.url === PROVIDER_DAEMON_LEASES_PATH) {
            response.end(
              `${encodeProviderDaemonLeaseResponseJson({
                leaseId: "lease-000000000000000000000000000",
                token: TEST_LEASE_TOKEN,
                capabilities: ["health", "events", "rpc"],
                issuedAt: "1970-01-01T00:00:00.000Z",
              })}\n`,
            );
            return;
          }
          response.end(
            `${encodeProviderDaemonHealthJson({
              ok: true,
              mode: "provider-daemon",
              ...(proof === "missing"
                ? {}
                : {
                    dataProfile: "production" as const,
                    dataProfileId: dataProfileIdentity(
                      "production",
                      proof === "foreign" ? `${baseDir}/foreign` : baseDir,
                    ),
                  }),
              pid: process.pid,
              ppid: process.ppid,
              version: "0.0.0-test",
              protocolVersion: 1,
              runtimeBuildId,
              startedAt: "1970-01-01T00:00:00.000Z",
              activeSessionCount: 3,
              configuredInstanceCount: 2,
              eventCursor: 9,
              ...healthPatch,
            })}\n`,
          );
        });
        server.once("error", reject);
        const listening = () => {
          const address = server.address();
          if ((typeof address !== "object" || address === null) && address !== ipcSocketPath) {
            reject(
              new FakeProviderDaemonError({
                cause: "fake provider daemon did not bind to TCP",
              }),
            );
            return;
          }
          resolve({
            port: typeof address === "object" && address !== null ? address.port : 0,
            close: Effect.promise(
              () =>
                new Promise<void>((closeResolve) => {
                  server.close(() => closeResolve());
                }),
            ),
          });
        };
        if (ipcSocketPath === undefined) server.listen(0, "127.0.0.1", listening);
        else server.listen(ipcSocketPath, listening);
      }),
    catch: (cause) => new FakeProviderDaemonError({ cause }),
  });

function makeEnvironmentLayer(baseDir: string, markerPath: string, backendEntryPath: string) {
  return Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
    baseDir,
    configuredBaseDir: baseDir,
    dataProfile: "production",
    providerDaemonMarkerPath: markerPath,
    providerDaemonCredentialPath: `${baseDir}/provider-daemon-token.bin`,
    providerDaemonIpcDir: `${baseDir}/provider-daemon-ipc`,
    otlpTracesUrl: Option.none(),
    appVersion: "0.0.0-test",
    backendEntryPath,
    backendCwd: baseDir,
  } as DesktopEnvironment.DesktopEnvironmentShape);
}

function makeManagerLayer(
  baseDir: string,
  markerPath: string,
  backendEntryPath: string,
  safeStorage?: ElectronSafeStorage.ElectronSafeStorageShape,
  overrides?: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly spawner: TestProcessSpawner;
    readonly nativeControl?: Context.Service.Shape<
      typeof DesktopProviderDaemonNativeControl.DesktopProviderDaemonNativeControl
    >;
  },
) {
  const safeStorageLayer = Layer.succeed(
    ElectronSafeStorage.ElectronSafeStorage,
    safeStorage ??
      ({
        isEncryptionAvailable: Effect.succeed(true),
        encryptString: (value) => Effect.succeed(new TextEncoder().encode(value)),
        decryptString: (value) => Effect.succeed(new TextDecoder().decode(value)),
      } satisfies ElectronSafeStorage.ElectronSafeStorageShape),
  );
  const outputLogLayer = Layer.succeed(DesktopObservability.DesktopBackendOutputLog, {
    writeSessionBoundary: () => Effect.void,
    writeOutputChunk: () => Effect.void,
  } satisfies DesktopObservability.DesktopBackendOutputLogShape);

  return DesktopProviderDaemonManager.layer.pipe(
    Layer.provideMerge(makeEnvironmentLayer(baseDir, markerPath, backendEntryPath)),
    Layer.provideMerge(
      overrides
        ? Layer.mergeAll(
            Layer.succeed(FileSystem.FileSystem, overrides.fileSystem),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, overrides.spawner),
            ...(overrides.nativeControl === undefined
              ? []
              : [
                  Layer.succeed(
                    DesktopProviderDaemonNativeControl.DesktopProviderDaemonNativeControl,
                    overrides.nativeControl,
                  ),
                ]),
          )
        : Layer.empty,
    ),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(NetService.layer),
    Layer.provideMerge(safeStorageLayer),
    Layer.provideMerge(outputLogLayer),
  );
}

const setupFailedDrainScenario = (options: {
  readonly prefix: string;
  readonly confirmExitOnForceStop: boolean;
}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fixtureScope = yield* Effect.scope;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      directory: "/tmp",
      prefix: options.prefix,
    });
    const ipcDir = `${baseDir}/provider-daemon-ipc`;
    const markerPath = `${baseDir}/provider-daemon.json`;
    const credentialPath = `${baseDir}/provider-daemon-token.bin`;
    const backendEntryPath = `${baseDir}/backend.mjs`;
    const bundle = "// failed drain recovery fixture\n";
    yield* writeSyntheticBackend(fileSystem, backendEntryPath, bundle);
    const greenBuildId = makeRuntimeBuildId({
      appVersion: "0.0.0-test",
      backendEntryPath,
      backendBundle: bundle,
    });
    const oldBuildId = "e".repeat(64);
    const blueDaemonId = "445566778899aabb";
    const blueSocketPath = `${ipcDir}/d-${blueDaemonId}.sock`;
    const bluePid = 2_456_795;
    let blueAlive = true;
    let drainCalls = 0;
    let forceCalls = 0;
    let spawns = 0;

    yield* Effect.promise(async () => {
      await fs.mkdir(ipcDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(credentialPath, TEST_TOKEN, { mode: 0o600 });
      await fs.writeFile(
        markerPath,
        `${encodeProviderDaemonMarkerJson({
          version: 2,
          mode: "provider-daemon",
          daemonId: blueDaemonId,
          dataProfile: "production",
          dataProfileId: dataProfileIdentity("production", baseDir),
          protocolVersion: 1,
          pid: bluePid,
          ppid: process.pid,
          transport: "ipc",
          httpBaseUrl: "http://provider-daemon.local",
          socketPath: blueSocketPath,
          credentialPath,
          credentialEncrypted: true,
          createdAt: "1970-01-01T00:00:00.000Z",
          updatedAt: "1970-01-01T00:00:00.000Z",
          appVersion: "0.0.0-test",
          runtimeBuildId: oldBuildId,
        })}\n`,
        { mode: 0o600 },
      );
    });

    const blueServer = http.createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        if (request.url === PROVIDER_DAEMON_DRAIN_PATH) {
          drainCalls += 1;
          response.destroy();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          encodeProviderDaemonHealthJson({
            ok: true,
            mode: "provider-daemon",
            daemonId: blueDaemonId,
            draining: false,
            dataProfile: "production",
            dataProfileId: dataProfileIdentity("production", baseDir),
            protocolVersion: 1,
            pid: bluePid,
            ppid: process.pid,
            version: "0.0.0-test",
            runtimeBuildId: oldBuildId,
            retirementProtocol: 1,
            drainProtocol: 1,
            startedAt: "1970-01-01T00:00:00.000Z",
            activeSessionCount: 1,
            configuredInstanceCount: 1,
            eventCursor: 1,
            transport: "ipc",
          }),
        );
      });
    });
    const closeBlueServer = () =>
      new Promise<void>((resolve) => {
        if (!blueServer.listening) {
          resolve();
          return;
        }
        blueServer.closeAllConnections();
        blueServer.close(() => resolve());
      });
    yield* Scope.addFinalizer(fixtureScope, Effect.promise(closeBlueServer));
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          blueServer.once("error", reject);
          blueServer.listen(blueSocketPath, resolve);
        }),
    );

    const realKill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | 0) => {
      if (pid === bluePid && signal === 0) {
        if (blueAlive) return true;
        const esrch = new Error("No such process");
        Object.assign(esrch, { code: "ESRCH" });
        throw esrch;
      }
      return realKill(pid, signal as NodeJS.Signals);
    }) as typeof process.kill);

    const nativeControl: Context.Service.Shape<
      typeof DesktopProviderDaemonNativeControl.DesktopProviderDaemonNativeControl
    > = {
      capture: () =>
        Effect.sync(() => ({
          forceStop: Effect.promise(async () => {
            forceCalls += 1;
            if (options.confirmExitOnForceStop) {
              blueAlive = false;
              await closeBlueServer();
            }
          }),
          close: Effect.void,
        })),
    };

    const replacementSpawner: TestProcessSpawner = {
      ...spawner,
      spawn: (command) =>
        Effect.gen(function* () {
          spawns += 1;
          if (command._tag !== "StandardCommand") {
            return yield* Effect.die(new FakeProviderDaemonError({ cause: "std cmd" }));
          }
          const fd3 = command.options.additionalFds?.fd3;
          if (fd3?.type !== "input" || !fd3.stream) {
            return yield* Effect.die(new FakeProviderDaemonError({ cause: "fd3" }));
          }
          const bootstrap = yield* decodeProviderDaemonBootstrapJson(
            yield* fd3.stream.pipe(Stream.decodeText(), Stream.mkString),
          ).pipe(Effect.orDie);
          const greenPid = 2_456_796;
          const greenServer = http.createServer((request, response) => {
            response.writeHead(200, { "content-type": "application/json" });
            if (request.url === PROVIDER_DAEMON_LEASES_PATH) {
              response.end(
                encodeProviderDaemonLeaseResponseJson({
                  leaseId: "lease-green-after-drain-fail",
                  token: TEST_LEASE_TOKEN,
                  capabilities: ["health", "events", "rpc"],
                  issuedAt: "1970-01-01T00:00:00.000Z",
                }),
              );
              return;
            }
            response.end(
              encodeProviderDaemonStartupReadinessJson({
                readinessProtocol: 1,
                journalState: "ready",
                ok: true,
                mode: "provider-daemon",
                daemonId: bootstrap.daemonId,
                dataProfile: "production",
                dataProfileId: dataProfileIdentity("production", baseDir),
                pid: greenPid,
                ppid: process.pid,
                version: "0.0.0-test",
                protocolVersion: 1,
                runtimeBuildId: greenBuildId,
                startedAt: "1970-01-01T00:00:00.000Z",
                transport: "ipc",
              }),
            );
          });
          yield* Scope.addFinalizer(
            fixtureScope,
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  greenServer.closeAllConnections();
                  greenServer.close(() => resolve());
                }),
            ),
          );
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                greenServer.once("error", reject);
                greenServer.listen(bootstrap.socketPath!, resolve);
              }),
          );
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(greenPid),
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
    };

    const layer = makeManagerLayer(baseDir, markerPath, backendEntryPath, undefined, {
      fileSystem,
      spawner: replacementSpawner,
      nativeControl,
    });
    return {
      layer,
      blueDaemonId,
      counts: () => ({ drainCalls, forceCalls, spawns }),
    };
  });

describe("DesktopProviderDaemonManager", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it.effect(
    "binds source compatibility to the qualified code and dependency-pointer closure before control IO",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cafe-runtime-closure-",
        });
        const markerPath = `${baseDir}/provider-daemon.json`;
        const credentialPath = `${baseDir}/provider-daemon-token.bin`;
        const backendEntryPath = `${baseDir}/bin.mjs`;
        const backendPath = `${baseDir}/backend.mjs`;
        const pointerPath = `${baseDir}/.source-runtime-dependencies.json`;
        const entryBytes = "// unchanged thin source loader\nawait import('./backend.mjs');\n";
        yield* fileSystem.writeFileString(backendEntryPath, entryBytes);
        yield* fileSystem.writeFileString(backendPath, "export const generation = 'first';\n");
        yield* fileSystem.writeFileString(
          pointerPath,
          encodeDiagnosticJson({
            version: 1,
            generation: `${baseDir}/runtime-first`,
            digest: "a".repeat(64),
          }),
        );
        const publish = Effect.sync(() =>
          publishSourceDebugBuildManifest(backendEntryPath, "server", [
            backendEntryPath,
            backendPath,
            pointerPath,
          ]),
        );
        yield* publish;
        let controlReads = 0;
        let decryptions = 0;
        let spawns = 0;
        const isControlPath = (file: string) => file === markerPath || file === credentialPath;
        const guardedFileSystem: FileSystem.FileSystem = {
          ...fileSystem,
          exists: (file) => {
            if (isControlPath(file)) controlReads += 1;
            return fileSystem.exists(file);
          },
          readFile: (file) => {
            if (isControlPath(file)) controlReads += 1;
            return fileSystem.readFile(file);
          },
          readFileString: (file, encoding) => {
            if (isControlPath(file)) controlReads += 1;
            return fileSystem.readFileString(file, encoding);
          },
        };
        const guardedSpawner: TestProcessSpawner = {
          ...spawner,
          spawn: () =>
            Effect.sync(() => {
              spawns += 1;
            }).pipe(
              Effect.andThen(Effect.die(new Error("No native child is admitted by this fixture"))),
            ),
        };
        const safeStorage: ElectronSafeStorage.ElectronSafeStorageShape = {
          isEncryptionAvailable: Effect.succeed(true),
          encryptString: (value) => Effect.succeed(new TextEncoder().encode(value)),
          decryptString: () =>
            Effect.sync(() => {
              decryptions += 1;
              return TEST_TOKEN;
            }),
        };
        const managerLayer = () =>
          makeManagerLayer(baseDir, markerPath, backendEntryPath, safeStorage, {
            fileSystem: guardedFileSystem,
            spawner: guardedSpawner,
          });
        const readBuildId = () =>
          Effect.gen(function* () {
            const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
            return (yield* manager.snapshot).runtimeBuildId;
          }).pipe(Effect.provide(managerLayer()), Effect.scoped);

        // The old entry-only digest would remain identical through both rebuilds.
        // Observe the real public manager snapshot instead of exporting its hash
        // implementation or manufacturing an asserted digest from test inputs.
        const initial = yield* readBuildId();
        assert.equal(yield* readBuildId(), initial);
        yield* fileSystem.writeFileString(backendPath, "export const generation = 'second';\n");
        yield* publish;
        const changedBackend = yield* readBuildId();
        assert.notEqual(changedBackend, initial);
        yield* fileSystem.writeFileString(
          pointerPath,
          encodeDiagnosticJson({
            version: 1,
            generation: `${baseDir}/runtime-second`,
            digest: "b".repeat(64),
          }),
        );
        yield* publish;
        const changedPointer = yield* readBuildId();
        assert.notEqual(changedPointer, changedBackend);
        assert.equal(yield* readBuildId(), changedPointer);
        assert.equal(yield* fileSystem.readFileString(backendEntryPath), entryBytes);

        for (const refusal of ["stale", "missing"] as const) {
          if (refusal === "stale") {
            yield* fileSystem.writeFileString(
              backendPath,
              "// changed without a matching receipt\n",
            );
          } else {
            yield* publish;
            yield* fileSystem.remove(sourceDebugBuildManifestPath(backendEntryPath));
          }
          const result = yield* Effect.gen(function* () {
            const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
            yield* manager.ensureRunning;
          }).pipe(Effect.provide(managerLayer()), Effect.scoped, Effect.exit);
          assert.isTrue(Exit.isFailure(result));
          assert.equal(controlReads, 0);
          assert.equal(decryptions, 0);
          assert.equal(spawns, 0);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  for (const phase of [
    "foreign-socket",
    "foreign-credential",
    "legacy-profile",
    "foreign-profile",
  ] as const) {
    it.effect(`preserves ${phase} markers before credential, network or process access`, () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cafe-profile-admission-",
        });
        const markerPath = `${baseDir}/provider-daemon.json`;
        const credentialPath = `${baseDir}/provider-daemon-token.bin`;
        const backendEntryPath = `${baseDir}/backend.mjs`;
        const socketPath = `${baseDir}/provider-daemon-ipc/provider-daemon.sock`;
        const foreignCredentialPath = `${baseDir}/foreign-token.bin`;
        yield* writeSyntheticBackend(
          fileSystem,
          backendEntryPath,
          "// synthetic profile boundary\n",
        );
        yield* fileSystem.writeFileString(credentialPath, TEST_TOKEN);
        yield* fileSystem.writeFileString(foreignCredentialPath, TEST_TOKEN);
        yield* fileSystem.makeDirectory(`${baseDir}/provider-daemon-ipc`);
        yield* fileSystem.writeFileString(socketPath, "profile-socket-preserved");
        let requests = 0;
        let spawnCalls = 0;
        const runtimeBuildId = makeRuntimeBuildId({
          appVersion: "0.0.0-test",
          backendEntryPath,
          backendBundle: "// synthetic profile boundary\n",
        });
        const fake = yield* startFakeProviderDaemon(baseDir, runtimeBuildId, () => {
          requests += 1;
          return false;
        });
        yield* Effect.addFinalizer(() => fake.close);
        const marker = encodeProviderDaemonMarkerJson({
          version: 2,
          mode: "provider-daemon",
          ...(phase === "legacy-profile"
            ? {}
            : {
                dataProfile: "production" as const,
                dataProfileId: dataProfileIdentity(
                  "production",
                  phase === "foreign-profile" ? `${baseDir}/other` : baseDir,
                ),
              }),
          pid: process.pid,
          ppid: process.ppid,
          protocolVersion: 1,
          transport: phase === "foreign-socket" ? "ipc" : "tcp",
          ...(phase === "foreign-socket" ? { socketPath: `${baseDir}/foreign.sock` } : {}),
          httpBaseUrl: `http://127.0.0.1:${fake.port}`,
          credentialPath: phase === "foreign-credential" ? foreignCredentialPath : credentialPath,
          createdAt: "1970-01-01T00:00:00.000Z",
          updatedAt: "1970-01-01T00:00:00.000Z",
          appVersion: "0.0.0-test",
          runtimeBuildId,
        });
        yield* fileSystem.writeFileString(markerPath, marker);
        const read = vi.mocked(fs.readFile);
        read.mockClear();
        const signals = vi.spyOn(process, "kill").mockReturnValue(true);
        const guardedSpawner: TestProcessSpawner = {
          ...spawner,
          spawn: () =>
            Effect.sync(() => {
              spawnCalls += 1;
            }).pipe(Effect.andThen(Effect.die("Unexpected competing owner"))),
        };
        yield* Effect.gen(function* () {
          const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
          const refused = yield* manager.ensureRunning.pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(refused));
          assert.equal(requests, 0);
          assert.equal(spawnCalls, 0);
          assert.equal(
            read.mock.calls.filter(
              ([path]) => path === credentialPath || path === foreignCredentialPath,
            ).length,
            0,
          );
          assert.equal(signals.mock.calls.length, 0);
          assert.isTrue(Exit.isFailure(yield* manager.stop.pipe(Effect.exit)));
          assert.equal(yield* fileSystem.readFileString(markerPath), marker);
          assert.equal(yield* fileSystem.readFileString(credentialPath), TEST_TOKEN);
          assert.equal(yield* fileSystem.readFileString(foreignCredentialPath), TEST_TOKEN);
          assert.equal(yield* fileSystem.readFileString(socketPath), "profile-socket-preserved");
        }).pipe(
          Effect.provide(
            makeManagerLayer(baseDir, markerPath, backendEntryPath, undefined, {
              fileSystem,
              spawner: guardedSpawner,
            }),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  }

  for (const proof of ["missing", "foreign", "matching"] as const) {
    it.effect(
      `requires matching native profile proof and never signals an adopted ${proof} owner`,
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const baseDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "cafe-profile-receipt-",
          });
          const markerPath = `${baseDir}/provider-daemon.json`;
          const credentialPath = `${baseDir}/provider-daemon-token.bin`;
          const backendEntryPath = `${baseDir}/backend.mjs`;
          const backendBundle = "// synthetic native receipt\n";
          yield* writeSyntheticBackend(fileSystem, backendEntryPath, backendBundle);
          yield* fileSystem.writeFileString(credentialPath, TEST_TOKEN);
          const runtimeBuildId = makeRuntimeBuildId({
            appVersion: "0.0.0-test",
            backendEntryPath,
            backendBundle,
          });
          let requests = 0;
          let leaseRequests = 0;
          let spawnCalls = 0;
          const fake = yield* startFakeProviderDaemon(
            baseDir,
            runtimeBuildId,
            (pathname) => {
              requests += 1;
              if (pathname === PROVIDER_DAEMON_LEASES_PATH) leaseRequests += 1;
              return false;
            },
            proof,
          );
          yield* Effect.addFinalizer(() => fake.close);
          const marker = encodeProviderDaemonMarkerJson({
            version: 2,
            mode: "provider-daemon",
            dataProfile: "production",
            dataProfileId: dataProfileIdentity("production", baseDir),
            pid: process.pid,
            ppid: process.ppid,
            protocolVersion: 1,
            transport: "tcp",
            httpBaseUrl: `http://127.0.0.1:${fake.port}`,
            credentialPath,
            createdAt: "1970-01-01T00:00:00.000Z",
            updatedAt: "1970-01-01T00:00:00.000Z",
            appVersion: "0.0.0-test",
            runtimeBuildId,
          });
          yield* fileSystem.writeFileString(markerPath, marker);
          const signals = vi.spyOn(process, "kill").mockReturnValue(true);
          const guardedSpawner: TestProcessSpawner = {
            ...spawner,
            spawn: () =>
              Effect.sync(() => {
                spawnCalls += 1;
              }).pipe(Effect.andThen(Effect.die("Unexpected competing owner"))),
          };
          yield* Effect.gen(function* () {
            const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
            const result = yield* manager.ensureRunning.pipe(Effect.exit);
            assert.equal(Exit.isSuccess(result), proof === "matching");
            assert.equal(requests, proof === "matching" ? 2 : 1);
            assert.equal(leaseRequests, proof === "matching" ? 1 : 0);
            assert.equal(spawnCalls, 0);
            assert.isTrue(Exit.isFailure(yield* manager.stop.pipe(Effect.exit)));
            assert.isTrue(
              Exit.isFailure(yield* manager.recover("synthetic failure").pipe(Effect.exit)),
            );
            assert.isTrue(signals.mock.calls.every(([, signal]) => signal === 0));
            assert.equal(yield* fileSystem.readFileString(markerPath), marker);
            assert.equal(yield* fileSystem.readFileString(credentialPath), TEST_TOKEN);
            if (proof === "matching") {
              const snapshot = yield* manager.snapshot;
              assert.equal(snapshot.status, "running");
              assert.isTrue(snapshot.adoptedExistingProcess);
              assert.isTrue(Option.isSome(yield* manager.currentConfig));
              const beforePreparationRequests = requests;
              assert.isTrue(Exit.isFailure(yield* manager.prepareForUpdate!.pipe(Effect.exit)));
              // Authentication/adoption is not a retained POSIX child handle.
              assert.equal(requests, beforePreparationRequests);
              assert.equal(leaseRequests, 1);
            }
          }).pipe(
            Effect.provide(
              makeManagerLayer(baseDir, markerPath, backendEntryPath, undefined, {
                fileSystem,
                spawner: guardedSpawner,
              }),
            ),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  }

  for (const scenario of [
    { reason: "legacy-runtime-build", label: "runtime build" },
    { reason: "protocol-version", label: "provider protocol" },
  ] as const) {
    it.effect(
      `preserves an authenticated incompatible daemon with ${scenario.reason} guidance`,
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cafe-old-daemon-" });
          const markerPath = `${baseDir}/provider-daemon.json`;
          const credentialPath = `${baseDir}/provider-daemon-token.bin`;
          const socketPath = `${baseDir}/provider-daemon-ipc/provider-daemon.sock`;
          const backendEntryPath = `${baseDir}/backend.mjs`;
          const backendBundle = "// new synthetic installed bundle\n";
          yield* writeSyntheticBackend(fileSystem, backendEntryPath, backendBundle);
          yield* fileSystem.writeFileString(credentialPath, TEST_TOKEN);
          yield* fileSystem.makeDirectory(`${baseDir}/provider-daemon-ipc`);
          yield* fileSystem.writeFileString(socketPath, "preserved old socket entry");
          const currentBuild = makeRuntimeBuildId({
            appVersion: "0.0.0-test",
            backendEntryPath,
            backendBundle,
          });
          const oldVersion = "0.0.0-test";
          const observedBuild =
            scenario.reason === "legacy-runtime-build"
              ? makeLegacyRuntimeBuildId({
                  appVersion: oldVersion,
                  backendEntryPath,
                  backendBundle,
                })
              : currentBuild;
          const protocol = scenario.reason === "protocol-version" ? 2 : 1;
          let requests = 0;
          let leases = 0;
          let spawns = 0;
          const fake = yield* startFakeProviderDaemon(
            baseDir,
            observedBuild,
            (pathname) => {
              requests += 1;
              if (pathname === PROVIDER_DAEMON_LEASES_PATH) leases += 1;
              return false;
            },
            "matching",
            { version: oldVersion, protocolVersion: protocol },
          );
          yield* Effect.addFinalizer(() => fake.close);
          const marker = encodeProviderDaemonMarkerJson({
            version: 2,
            mode: "provider-daemon",
            dataProfile: "production",
            dataProfileId: dataProfileIdentity("production", baseDir),
            pid: process.pid,
            ppid: process.ppid,
            protocolVersion: protocol,
            transport: "tcp",
            httpBaseUrl: `http://127.0.0.1:${fake.port}`,
            credentialPath,
            credentialEncrypted: false,
            createdAt: "1970-01-01T00:00:00.000Z",
            updatedAt: "1970-01-01T00:00:00.000Z",
            appVersion: oldVersion,
            runtimeBuildId: observedBuild,
            cafeMcpPort: 3773,
          });
          yield* fileSystem.writeFileString(markerPath, marker);
          const signals = vi.spyOn(process, "kill").mockReturnValue(true);
          const guardedSpawner: TestProcessSpawner = {
            ...spawner,
            spawn: () =>
              Effect.sync(() => {
                spawns += 1;
              }).pipe(
                Effect.andThen(
                  Effect.die(new FakeProviderDaemonError({ cause: "Unexpected competing owner" })),
                ),
              ),
          };
          yield* Effect.gen(function* () {
            const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
            yield* manager.configureCafeMcpPort!(3773);
            const refused = yield* manager.ensureRunning.pipe(Effect.exit);
            const recoveryId = startupRecoveryId(refused);
            assert.isTrue(Exit.isFailure(refused));
            const snapshot = yield* manager.snapshot;
            const message = Option.getOrThrow(snapshot.lastError);
            assert.include(message, scenario.label);
            assert.include(message, "Stop the owning runtime explicitly");
            assert.notInclude(message, "inconclusive");
            assert.notInclude(message, TEST_TOKEN);
            assert.notInclude(message, baseDir);
            assert.notInclude(message, oldVersion);
            // Explicit confirmation cannot manufacture a retained native
            // handle or cooperative protocol for these legacy/foreign owners.
            // In particular, the dialog's restart action must not convert the
            // observed PID into signal-based shutdown authority.
            assert.isTrue(
              Exit.isFailure(yield* manager.restartForStartup!(recoveryId).pipe(Effect.exit)),
            );
            assert.equal(requests, 1);
            assert.equal(leases, 0);
            assert.equal(spawns, 0);
            assert.isTrue(signals.mock.calls.every(([, signal]) => signal === 0));
            assert.equal(yield* fileSystem.readFileString(markerPath), marker);
            assert.equal(yield* fileSystem.readFileString(credentialPath), TEST_TOKEN);
            assert.equal(
              yield* fileSystem.readFileString(socketPath),
              "preserved old socket entry",
            );
          }).pipe(
            Effect.provide(
              makeManagerLayer(baseDir, markerPath, backendEntryPath, undefined, {
                fileSystem,
                spawner: guardedSpawner,
              }),
            ),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  }

  if (process.platform !== "win32")
    it.live(
      "never replays an unknown automatic retirement after explicit restart confirmation",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const baseDir = yield* fileSystem.makeTempDirectoryScoped({
            directory: "/tmp",
            prefix: "cafe-unknown-ack-",
          });
          const markerPath = `${baseDir}/provider-daemon.json`;
          const credentialPath = `${baseDir}/provider-daemon-token.bin`;
          const socketDirectory = `${baseDir}/provider-daemon-ipc`;
          const socketPath = `${socketDirectory}/provider-daemon.sock`;
          const backendEntryPath = `${baseDir}/backend.mjs`;
          yield* writeSyntheticBackend(
            fileSystem,
            backendEntryPath,
            "// inert replacement owner\n",
          );
          yield* fileSystem.makeDirectory(socketDirectory);
          yield* fileSystem.chmod(socketDirectory, 0o700);
          yield* fileSystem.writeFileString(credentialPath, TEST_TOKEN);
          yield* fileSystem.chmod(credentialPath, 0o600);
          let retireRequests = 0;
          let leaseRequests = 0;
          let spawns = 0;
          const oldBuild = "a".repeat(64);
          const fake = yield* startFakeProviderDaemon(
            baseDir,
            oldBuild,
            (pathname) => {
              if (pathname === PROVIDER_DAEMON_RETIRE_PATH) retireRequests += 1;
              if (pathname === PROVIDER_DAEMON_LEASES_PATH) leaseRequests += 1;
              return false;
            },
            "matching",
            { transport: "ipc", retirementProtocol: 1 },
            socketPath,
          );
          yield* Effect.addFinalizer(() => fake.close);
          const marker = encodeProviderDaemonMarkerJson({
            version: 2,
            mode: "provider-daemon",
            dataProfile: "production",
            dataProfileId: dataProfileIdentity("production", baseDir),
            pid: process.pid,
            ppid: process.ppid,
            protocolVersion: 1,
            transport: "ipc",
            socketPath,
            httpBaseUrl: "http://provider-daemon.local",
            credentialPath,
            credentialEncrypted: false,
            createdAt: "1970-01-01T00:00:00.000Z",
            updatedAt: "1970-01-01T00:00:00.000Z",
            appVersion: "0.0.0-test",
            runtimeBuildId: oldBuild,
          });
          yield* fileSystem.writeFileString(markerPath, marker);
          yield* fileSystem.chmod(markerPath, 0o600);
          const signals = vi.spyOn(process, "kill").mockReturnValue(true);
          const guardedSpawner: TestProcessSpawner = {
            ...spawner,
            spawn: () =>
              Effect.sync(() => {
                spawns += 1;
              }).pipe(Effect.andThen(Effect.die("Synthetic replacement admission reached"))),
          };
          yield* Effect.gen(function* () {
            const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
            // Native IPC really drops the single retirement response. The old
            // process remains present; no acknowledgement is manufactured.
            const failed = yield* manager.ensureRunning.pipe(Effect.exit);
            const recoveryId = startupRecoveryId(failed);
            assert.isTrue(Exit.isFailure(failed));
            assert.equal(retireRequests, 1);
            assert.isTrue(
              Exit.isFailure(yield* manager.restartForStartup!(recoveryId).pipe(Effect.exit)),
            );
            assert.isTrue(
              Exit.isFailure(yield* manager.restartForStartup!(recoveryId).pipe(Effect.exit)),
            );
            assert.isTrue(Exit.isFailure(yield* manager.ensureRunning.pipe(Effect.exit)));
            assert.equal(retireRequests, 1);
            assert.equal(leaseRequests, 0);
            assert.equal(spawns, 0);
            assert.isTrue(signals.mock.calls.every(([, signal]) => signal === 0));
            assert.equal(yield* fileSystem.readFileString(markerPath), marker);
            assert.equal(yield* fileSystem.readFileString(credentialPath), TEST_TOKEN);
            assert.isTrue(yield* fileSystem.exists(socketPath));

            // A failed read-only confirmation is not a permanent UI lock. Once
            // this exact test-owned peer has actually closed, another explicit
            // confirmation may reconcile its absence without replaying its POST.
            yield* fake.close;
            signals.mockImplementation((pid, signal) => {
              assert.equal(pid, process.pid);
              assert.equal(signal, 0);
              throw Object.assign(new Error("Synthetic exact process absence"), { code: "ESRCH" });
            });
            assert.isTrue(
              Exit.isFailure(yield* manager.restartForStartup!(recoveryId).pipe(Effect.exit)),
            );
            // The fixture intercepts only the fresh child admission. It proves
            // progress beyond reconciliation, without launching another process.
            assert.equal(spawns, 1);
            assert.equal(retireRequests, 1);
            assert.equal(leaseRequests, 0);
            assert.isTrue(signals.mock.calls.every(([, signal]) => signal === 0));
            assert.equal(yield* fileSystem.readFileString(markerPath), marker);
            assert.equal(yield* fileSystem.readFileString(credentialPath), TEST_TOKEN);
          }).pipe(
            Effect.provide(
              makeManagerLayer(baseDir, markerPath, backendEntryPath, undefined, {
                fileSystem,
                spawner: guardedSpawner,
              }),
            ),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

  if (process.platform !== "win32")
    for (const decision of ["cancel", "unknown-force-ack", "namespace-refusal"] as const) {
      it.live(
        `retains exact startup consent and never replays native force after ${decision}`,
        () =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const nativeCloseEntered = yield* Deferred.make<void>();
            const releaseNativeClose = yield* Deferred.make<void>();
            yield* Effect.addFinalizer(() => Deferred.succeed(releaseNativeClose, undefined));
            const baseDir = yield* fileSystem.makeTempDirectoryScoped({
              directory: "/tmp",
              prefix: "cafe-force-owner-",
            });
            const markerPath = `${baseDir}/provider-daemon.json`;
            const credentialPath = `${baseDir}/provider-daemon-token.bin`;
            const socketDirectory = `${baseDir}/provider-daemon-ipc`;
            const socketPath = `${socketDirectory}/provider-daemon.sock`;
            const backendEntryPath = `${baseDir}/backend.mjs`;
            yield* writeSyntheticBackend(
              fileSystem,
              backendEntryPath,
              "// inert replacement candidate\n",
            );
            yield* fileSystem.makeDirectory(socketDirectory);
            yield* fileSystem.chmod(socketDirectory, 0o700);
            yield* fileSystem.writeFileString(credentialPath, TEST_TOKEN);
            yield* fileSystem.chmod(credentialPath, 0o600);
            let posts = 0,
              healthRequests = 0,
              captures = 0,
              forces = 0,
              spawns = 0;
            let nativeControllerClosed = false;
            const oldBuild = "a".repeat(64);
            const fake = yield* startFakeProviderDaemon(
              baseDir,
              oldBuild,
              (pathname) => {
                if (pathname === PROVIDER_DAEMON_HEALTH_PATH) healthRequests += 1;
                if (pathname === PROVIDER_DAEMON_RETIRE_PATH) posts += 1;
                // The third case reaches the real pending owner through an
                // inconclusive health response, before any retirement POST.
                return decision === "namespace-refusal" && pathname === PROVIDER_DAEMON_HEALTH_PATH;
              },
              "matching",
              { transport: "ipc", retirementProtocol: 1, startedAt: "2026-10-29T01:00:00.000Z" },
              socketPath,
            );
            yield* Effect.addFinalizer(() => fake.close);
            const marker = encodeProviderDaemonMarkerJson({
              version: 2,
              mode: "provider-daemon",
              dataProfile: "production",
              dataProfileId: dataProfileIdentity("production", baseDir),
              pid: process.pid,
              ppid: process.ppid,
              protocolVersion: 1,
              transport: "ipc",
              socketPath,
              httpBaseUrl: "http://provider-daemon.local",
              credentialPath,
              credentialEncrypted: false,
              createdAt: "2026-10-29T01:00:00.000Z",
              updatedAt: "2026-10-29T01:00:00.000Z",
              appVersion: "0.0.0-test",
              runtimeBuildId: oldBuild,
            });
            yield* fileSystem.writeFileString(markerPath, marker);
            yield* fileSystem.chmod(markerPath, 0o600);
            const signals = vi.spyOn(process, "kill").mockReturnValue(true);
            const nativeControl: Context.Service.Shape<
              typeof DesktopProviderDaemonNativeControl.DesktopProviderDaemonNativeControl
            > = {
              capture: (input) =>
                Effect.sync(() => {
                  assert.equal(input.pid, process.pid);
                  assert.equal(input.createdAt, "2026-10-29T01:00:00.000Z");
                  captures += 1;
                  return {
                    forceStop: Effect.sync(() => {
                      forces += 1;
                    }).pipe(
                      Effect.andThen(
                        Effect.die(
                          new DesktopProviderDaemonNativeControl.ProviderDaemonNativeControlError(
                            "native-exit",
                          ),
                        ),
                      ),
                    ),
                    close: Deferred.succeed(nativeCloseEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseNativeClose)),
                      Effect.andThen(
                        Effect.sync(() => {
                          nativeControllerClosed = true;
                        }),
                      ),
                    ),
                  };
                }),
            };
            const guardedSpawner: TestProcessSpawner = {
              ...spawner,
              spawn: () =>
                Effect.sync(() => {
                  spawns += 1;
                }).pipe(Effect.andThen(Effect.die("Unexpected replacement child"))),
            };
            yield* Effect.gen(function* () {
              const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
              const refused = yield* manager.ensureRunning.pipe(Effect.exit);
              const recoveryId = startupRecoveryId(refused);
              if (decision === "namespace-refusal" && Exit.isFailure(refused)) {
                const error = Cause.squash(refused.cause);
                if (
                  !(
                    error instanceof
                    DesktopProviderDaemonManager.ProviderDaemonStartupRecoveryRequiredError
                  )
                )
                  throw new Error("Expected the exact health-refused startup owner");
                assert.equal(error.phase, "health");
                assert.equal(healthRequests, 2);
              }
              assert.equal(captures, 1);
              assert.equal(
                forces,
                0,
                "capturing an owner before the dialog is never consent to stop it",
              );
              const expectedPosts = decision === "namespace-refusal" ? 0 : 1;
              assert.equal(posts, expectedPosts);
              const foreign = yield* manager.restartForStartup!("foreign-recovery-owner").pipe(
                Effect.exit,
              );
              assert.isTrue(Exit.isFailure(foreign));
              if (Exit.isFailure(foreign)) {
                const error = Cause.squash(foreign.cause);
                if (
                  !(
                    error instanceof
                    DesktopProviderDaemonManager.ProviderDaemonStartupRecoveryRequiredError
                  )
                )
                  throw new Error("Expected a typed foreign-owner refusal");
                assert.equal(error.phase, "namespace");
                assert.isUndefined(error.recoveryId);
              }
              assert.equal(forces, 0);
              let cancelRecoveryId = recoveryId;
              if (decision === "namespace-refusal") {
                // Change only this retained fixture's private-file metadata.
                // The same pending object and native controller still exist,
                // but the real captured-namespace verifier must refuse control.
                yield* fileSystem.chmod(credentialPath, 0o400);
                const refused = yield* manager.restartForStartup!(recoveryId).pipe(Effect.exit);
                assert.isTrue(Exit.isFailure(refused));
                if (Exit.isFailure(refused)) {
                  const error = Cause.squash(refused.cause);
                  if (
                    !(
                      error instanceof
                      DesktopProviderDaemonManager.ProviderDaemonStartupRecoveryRequiredError
                    )
                  )
                    throw new Error("Expected a typed current-owner verification refusal");
                  assert.equal(error.phase, "namespace");
                  assert.equal(error.recoveryId, recoveryId);
                }
                cancelRecoveryId = startupRecoveryId(refused);
                assert.equal(posts, 0);
                assert.equal(forces, 0);
                assert.equal(spawns, 0);
                assert.isFalse(nativeControllerClosed);
              }
              if (decision !== "unknown-force-ack") {
                const cancellation = yield* manager.cancelStartupRecovery!(cancelRecoveryId).pipe(
                  Effect.forkScoped,
                );
                yield* Deferred.await(nativeCloseEntered);
                assert.equal(forces, 0);
                assert.isFalse(nativeControllerClosed);
                yield* Deferred.succeed(releaseNativeClose, undefined);
                yield* Fiber.join(cancellation);
                assert.isTrue(nativeControllerClosed);
              } else {
                yield* Deferred.succeed(releaseNativeClose, undefined);
                assert.isTrue(
                  Exit.isFailure(yield* manager.restartForStartup!(recoveryId).pipe(Effect.exit)),
                );
                assert.equal(forces, 1);
                assert.isTrue(nativeControllerClosed);
              }
              // Neither a cancelled owner nor an uncertain destructive ACK may
              // be replayed by another confirmation or an ordinary Retry.
              const stale = yield* manager.restartForStartup!(recoveryId).pipe(Effect.exit);
              assert.isTrue(Exit.isFailure(stale));
              if (decision === "namespace-refusal" && Exit.isFailure(stale)) {
                const error = Cause.squash(stale.cause);
                if (
                  !(
                    error instanceof
                    DesktopProviderDaemonManager.ProviderDaemonStartupRecoveryRequiredError
                  )
                )
                  throw new Error("Expected a typed retired-owner refusal");
                assert.isUndefined(error.recoveryId);
              }
              if (decision === "unknown-force-ack")
                assert.isTrue(Exit.isFailure(yield* manager.ensureRunning.pipe(Effect.exit)));
              assert.equal(forces, decision === "unknown-force-ack" ? 1 : 0);
              assert.equal(captures, 1);
              assert.equal(posts, expectedPosts);
              assert.equal(spawns, 0);
              assert.isTrue(signals.mock.calls.every(([, signal]) => signal === 0));
              assert.equal(yield* fileSystem.readFileString(markerPath), marker);
              assert.equal(yield* fileSystem.readFileString(credentialPath), TEST_TOKEN);
              assert.isTrue(yield* fileSystem.exists(socketPath));
            }).pipe(
              // Release the held close before the manager layer's finalizer can
              // join it, including when an assertion or test cancellation wins.
              Effect.ensuring(Deferred.succeed(releaseNativeClose, undefined)),
              Effect.provide(
                makeManagerLayer(baseDir, markerPath, backendEntryPath, undefined, {
                  fileSystem,
                  spawner: guardedSpawner,
                  nativeControl,
                }),
              ),
            );
          }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );
    }

  // This is an actual POSIX socket/manager boundary. Windows exercises its
  // distinct guarded native-owner adapter in WindowsDesktopProviderDaemonManager.test.ts.
  if (process.platform !== "win32")
    for (const phase of ["matching", "changed-build", "exited-before", "interrupted"] as const) {
      it.effect(`prepares an exact owned POSIX daemon without mutation: ${phase}`, () =>
        Effect.gen(function* () {
          const fixtureScope = yield* Scope.Scope;
          const fileSystem = yield* FileSystem.FileSystem;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          // Keep the Unix-domain path below native socket length bounds on macOS
          // without changing the application namespace or using a shared socket.
          const baseDir = yield* fileSystem.makeTempDirectoryScoped({
            directory: "/tmp",
            prefix: "cafe-update-",
          });
          const markerPath = `${baseDir}/provider-daemon.json`;
          const credentialPath = `${baseDir}/provider-daemon-token.bin`;
          const backendEntryPath = `${baseDir}/backend.mjs`;
          yield* writeSyntheticBackend(
            fileSystem,
            backendEntryPath,
            "// inert owned update fixture\n",
          );
          let healthPatch: Partial<ProviderDaemonHealth> = {};
          let running = true;
          let preparing = false;
          let readinessRequests = 0;
          let healthRequests = 0;
          let leases = 0;
          let spawns = 0;
          let kills = 0;
          let observations = 0;
          const heldRequest = yield* Deferred.make<void>();
          const closedRequest = yield* Deferred.make<void>();
          const guardedSpawner: TestProcessSpawner = {
            ...spawner,
            spawn: (command) =>
              Effect.gen(function* () {
                spawns += 1;
                if (command._tag !== "StandardCommand")
                  return yield* Effect.die(
                    new FakeProviderDaemonError({ cause: "Expected private bootstrap command" }),
                  );
                const fd3 = command.options.additionalFds?.fd3;
                if (fd3?.type !== "input" || !fd3.stream)
                  return yield* Effect.die(
                    new FakeProviderDaemonError({ cause: "Expected private fd3 bootstrap" }),
                  );
                const bootstrap = yield* Schema.decodeUnknownEffect(
                  Schema.fromJsonString(ProviderDaemonBootstrap),
                )(yield* fd3.stream.pipe(Stream.decodeText(), Stream.mkString)).pipe(Effect.orDie);
                assert.equal(bootstrap.mode, "provider-daemon");
                assert.equal(bootstrap.dataProfile, "production");
                assert.equal(bootstrap.cafeCodeHome, baseDir);
                assert.isString(bootstrap.socketPath);
                assert.match(path.basename(bootstrap.socketPath!), /^d-[a-f0-9]{16}\.sock$/);
                const spawnedSocketPath = bootstrap.socketPath!;
                const server = http.createServer((request, response) => {
                  const expected =
                    request.url === PROVIDER_DAEMON_LEASES_PATH
                      ? bootstrap.token
                      : preparing
                        ? TEST_LEASE_TOKEN
                        : bootstrap.token;
                  if (request.headers.authorization !== `Bearer ${expected}`) {
                    response.writeHead(401);
                    response.end();
                    return;
                  }
                  response.writeHead(200, { "content-type": "application/json" });
                  if (request.url === PROVIDER_DAEMON_LEASES_PATH) {
                    leases += 1;
                    response.end(
                      encodeProviderDaemonLeaseResponseJson({
                        leaseId: "lease-000000000000000000000000000",
                        token: TEST_LEASE_TOKEN,
                        capabilities: ["health", "events", "rpc"],
                        issuedAt: "1970-01-01T00:00:00.000Z",
                      }),
                    );
                    return;
                  }
                  if (request.url === PROVIDER_DAEMON_STARTUP_READINESS_PATH) {
                    readinessRequests += 1;
                    assert.isFalse(preparing);
                    response.end(
                      encodeProviderDaemonStartupReadinessJson({
                        readinessProtocol: 1,
                        journalState: "ready",
                        ok: true,
                        mode: "provider-daemon",
                        ...(bootstrap.daemonId === undefined
                          ? {}
                          : { daemonId: bootstrap.daemonId }),
                        dataProfile: "production",
                        dataProfileId: dataProfileIdentity("production", baseDir),
                        pid: 1_234_567,
                        ppid: process.pid,
                        version: "0.0.0-test",
                        protocolVersion: 1,
                        runtimeBuildId: bootstrap.runtimeBuildId,
                        startedAt: "1970-01-01T00:00:00.000Z",
                        transport: "ipc",
                      }),
                    );
                    return;
                  }
                  assert.equal(request.url, PROVIDER_DAEMON_HEALTH_PATH);
                  healthRequests += 1;
                  if (preparing && phase === "interrupted") {
                    response.once("close", () =>
                      Effect.runSync(Deferred.succeed(closedRequest, undefined)),
                    );
                    Effect.runSync(Deferred.succeed(heldRequest, undefined));
                    return;
                  }
                  response.end(
                    encodeProviderDaemonHealthJson({
                      ok: true,
                      mode: "provider-daemon",
                      ...(bootstrap.daemonId === undefined ? {} : { daemonId: bootstrap.daemonId }),
                      dataProfile: "production",
                      dataProfileId: dataProfileIdentity("production", baseDir),
                      pid: 1_234_567,
                      ppid: process.pid,
                      version: "0.0.0-test",
                      protocolVersion: 1,
                      runtimeBuildId: bootstrap.runtimeBuildId,
                      startedAt: "1970-01-01T00:00:00.000Z",
                      activeSessionCount: 3,
                      configuredInstanceCount: 2,
                      eventCursor: 9,
                      ...healthPatch,
                    }),
                  );
                });
                // Capture the fixture's outer scope, not the intentionally durable
                // daemon scope supplied to spawn; register retirement before listen.
                yield* Scope.addFinalizer(
                  fixtureScope,
                  Effect.promise(
                    () =>
                      new Promise<void>((resolve) => {
                        server.closeAllConnections();
                        server.close(() => resolve());
                      }),
                  ),
                );
                yield* Effect.tryPromise({
                  try: () =>
                    new Promise<void>((resolve, reject) => {
                      server.once("error", reject);
                      server.listen(bootstrap.socketPath!, resolve);
                    }),
                  catch: (cause) => new FakeProviderDaemonError({ cause }),
                }).pipe(Effect.orDie);
                return ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(1_234_567),
                  stdout: Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  exitCode: Effect.never,
                  isRunning: Effect.sync(() => {
                    observations += 1;
                    return running;
                  }),
                  kill: () =>
                    Effect.sync(() => {
                      kills += 1;
                      running = false;
                    }),
                  stdin: Sink.drain,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                  unref: Effect.succeed(Effect.void),
                });
              }),
          };
          yield* Effect.gen(function* () {
            const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
            yield* manager.ensureRunning;
            const endpoint = yield* manager.currentConfig;
            assert.isTrue(Option.isSome(endpoint));
            const spawnedSocketPath = Option.getOrThrow(endpoint).socketPath!;
            assert.match(path.basename(spawnedSocketPath), /^d-[a-f0-9]{16}\.sock$/);
            const markerBefore = yield* fileSystem.readFileString(markerPath);
            const credentialBefore = yield* fileSystem.readFile(credentialPath);
            const snapshotBefore = yield* manager.snapshot;
            const observationsBefore = observations;
            assert.equal(readinessRequests, 1);
            assert.equal(healthRequests, 0);
            // The startup receipt cannot fabricate a rich-health observation.
            assert.isTrue(Option.isNone(snapshotBefore.lastHealth));
            preparing = true;
            if (phase === "changed-build")
              healthPatch = { runtimeBuildId: "private-invalid-build" };
            if (phase === "exited-before") running = false;
            const prepared =
              phase === "interrupted"
                ? yield* Effect.gen(function* () {
                    const attempt = yield* manager.prepareForUpdate!.pipe(Effect.forkScoped);
                    yield* Deferred.await(heldRequest);
                    yield* Fiber.interrupt(attempt);
                    const result = yield* Fiber.await(attempt);
                    assert.isTrue(Exit.isFailure(result));
                    if (Exit.isFailure(result)) assert.isTrue(Cause.hasInterrupts(result.cause));
                    // This receipt belongs to the actual held HTTP response, not a
                    // mock call: interruption must abort its exact native request.
                    yield* Deferred.await(closedRequest);
                    return result;
                  })
                : yield* manager.prepareForUpdate!.pipe(Effect.exit);
            assert.equal(Exit.isSuccess(prepared), phase === "matching");
            assert.equal(readinessRequests, 1);
            assert.equal(healthRequests, phase === "exited-before" ? 0 : 1);
            assert.equal(observations - observationsBefore, phase === "matching" ? 2 : 1);
            assert.equal(spawns, 1);
            assert.equal(leases, 1);
            assert.equal(kills, 0);
            assert.deepEqual(yield* manager.snapshot, snapshotBefore);
            assert.equal(yield* fileSystem.readFileString(markerPath), markerBefore);
            assert.deepEqual(yield* fileSystem.readFile(credentialPath), credentialBefore);
            assert.isTrue(yield* fileSystem.exists(spawnedSocketPath));
          }).pipe(
            Effect.provide(
              makeManagerLayer(baseDir, markerPath, backendEntryPath, undefined, {
                fileSystem,
                spawner: guardedSpawner,
              }),
            ),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );
    }

  for (const phase of ["spawn", "publication"] as const) {
    it.effect(
      `finishes fresh-child recovery publication before honoring quit during ${phase}`,
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const baseDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "cafe-daemon-quit-",
          });
          const markerPath = `${baseDir}/provider-daemon.json`;
          const credentialPath = `${baseDir}/provider-daemon-token.bin`;
          const backendEntryPath = `${baseDir}/backend.mjs`;
          yield* writeSyntheticBackend(fileSystem, backendEntryPath, "// inert quit fixture\n");
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const gated = Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          );
          let spawnCalls = 0;
          let killCalls = 0;
          const handle = ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1_234_568),
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () =>
              Effect.sync(() => {
                killCalls += 1;
              }),
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.fromEffect(Effect.never),
            unref: Effect.succeed(Effect.void),
          });
          const guardedSpawner: TestProcessSpawner = {
            ...spawner,
            spawn: () =>
              Effect.sync(() => {
                spawnCalls += 1;
              }).pipe(Effect.andThen(phase === "spawn" ? gated : Effect.void), Effect.as(handle)),
          };
          const safeStorage: ElectronSafeStorage.ElectronSafeStorageShape = {
            isEncryptionAvailable: Effect.succeed(true),
            encryptString: (value) =>
              (phase === "publication" ? gated : Effect.void).pipe(
                Effect.as(new TextEncoder().encode(value)),
              ),
            decryptString: (value) => Effect.succeed(new TextDecoder().decode(value)),
          };
          yield* Effect.gen(function* () {
            const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
            const attempt = yield* manager.ensureRunning.pipe(Effect.forkScoped);
            yield* Deferred.await(entered);
            // The fixture requests only Effect cancellation; no native process
            // exists. Pending quit must not cut this ownership publication short.
            yield* Effect.sync(() => attempt.interruptUnsafe());
            yield* Deferred.succeed(release, undefined);
            const result = yield* Fiber.await(attempt);
            assert.equal(result._tag, "Failure");
            assert.isTrue(yield* fileSystem.exists(markerPath));
            assert.isTrue(yield* fileSystem.exists(credentialPath));
            assert.equal(spawnCalls, 1);
            assert.equal(killCalls, 0);
            const snapshot = yield* manager.snapshot;
            assert.equal(Option.getOrNull(snapshot.pid), 1_234_568);
            assert.equal((yield* manager.ensureRunning.pipe(Effect.exit))._tag, "Failure");
            assert.equal(spawnCalls, 1);
            assert.equal(killCalls, 0);
          }).pipe(
            Effect.provide(
              makeManagerLayer(baseDir, markerPath, backendEntryPath, safeStorage, {
                fileSystem,
                spawner: guardedSpawner,
              }),
            ),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  }

  for (const phase of ["readiness", "publication"] as const) {
    it.effect(
      `preserves failed-child recovery files and refuses competing spawn after ${phase} when exit stays uncertain`,
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const baseDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "cafe-daemon-exit-",
          });
          const markerPath = `${baseDir}/provider-daemon.json`;
          const credentialPath = `${baseDir}/provider-daemon-token.bin`;
          const backendEntryPath = `${baseDir}/backend.mjs`;
          yield* writeSyntheticBackend(
            fileSystem,
            backendEntryPath,
            "// inert owned-child fixture\n",
          );
          // An inert directory makes only the credential's atomic publication
          // fail. No real profile, injected process or private token is observed.
          if (phase === "publication") yield* fileSystem.makeDirectory(credentialPath);
          let spawnCalls = 0;
          let manualRestart = false;
          let running = true;
          const signals: string[] = [];
          // Observe the actual execution of each synthetic signal. Polling
          // signals.length can starve the real filesystem continuations that
          // publish the marker, or race the installation of a timeout.
          const termStarted = yield* Deferred.make<void>();
          const killStarted = yield* Deferred.make<void>();
          const guardedSpawner: TestProcessSpawner = {
            ...spawner,
            spawn: (command) =>
              Effect.sync(() => {
                spawnCalls += 1;
                // Recovery may reach replacement admission, but this fixture
                // never starts a second native child or provider runtime.
                if (spawnCalls > 1) throw new Error("Synthetic replacement admission reached");
                assert.equal(command._tag, "StandardCommand");
                if (command._tag === "StandardCommand") {
                  assert.equal(command.options.stdout, "ignore");
                  assert.equal(command.options.stderr, "ignore");
                  assert.deepEqual(command.options.additionalFds?.fd4, { type: "output" });
                }
                return ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(1_234_567),
                  stdout: Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  exitCode: Effect.never,
                  isRunning: Effect.sync(() => running),
                  kill: (options) =>
                    Effect.gen(function* () {
                      const signal = options?.killSignal ?? "SIGTERM";
                      signals.push(signal);
                      if (manualRestart) {
                        running = false;
                        return;
                      }
                      yield* Deferred.succeed(
                        signal === "SIGTERM" ? termStarted : killStarted,
                        undefined,
                      );
                      return yield* Effect.never;
                    }),
                  stdin: Sink.drain,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.fromEffect(Effect.never),
                  unref: Effect.succeed(Effect.void),
                });
              }).pipe(
                // The startup deadline starts just before spawn. Exhaust it
                // inside this inert spawn so readiness always sees the same
                // deadline after real marker publication. No polling of the
                // marker races a native connection to a nonexistent socket.
                Effect.tap(() =>
                  phase === "readiness" ? TestClock.adjust(Duration.seconds(30)) : Effect.void,
                ),
              ),
          };
          yield* Effect.gen(function* () {
            const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
            const attempt = yield* manager.ensureRunning.pipe(Effect.exit, Effect.forkScoped);
            yield* Deferred.await(termStarted);
            assert.equal(yield* fileSystem.exists(markerPath), phase === "readiness");
            assert.deepEqual(signals, ["SIGTERM"]);
            yield* TestClock.adjust(Duration.seconds(15));
            yield* Deferred.await(killStarted);
            yield* TestClock.adjust(Duration.seconds(3));
            const result = yield* Fiber.join(attempt);
            assert.equal(result._tag, "Failure");
            assert.equal(spawnCalls, 1);
            assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
            assert.equal(yield* fileSystem.exists(markerPath), phase === "readiness");
            assert.isTrue(yield* fileSystem.exists(credentialPath));
            const snapshot = yield* manager.snapshot;
            assert.equal(snapshot.status, "error");
            assert.equal(Option.getOrNull(snapshot.pid), 1_234_567);
            assert.equal(
              Option.getOrNull(snapshot.lastError),
              "Provider daemon exit could not be confirmed; its process and recovery files were preserved. Retry connection.",
            );
            const retry = yield* manager.ensureRunning.pipe(Effect.exit);
            assert.equal(retry._tag, "Failure");
            assert.equal(spawnCalls, 1);
            assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
            assert.equal(yield* fileSystem.exists(markerPath), phase === "readiness");
            // This shared fixture exercises the POSIX manager on every host,
            // but successful explicit restart additionally requires real
            // uid/private-mode/no-follow evidence. Windows keeps every failure
            // and preservation assertion above; its separate manager suite owns
            // generation/FILETIME recovery rather than fabricated POSIX proof.
            if (phase === "readiness" && process.platform !== "win32") {
              // Only the first failure's exact dialog identity may re-admit
              // control of the still-retained native handle. The later retry
              // above is observation, not a new shutdown authorization.
              const recoveryId = startupRecoveryId(result);
              const pidSignals = vi.spyOn(process, "kill").mockReturnValue(true);
              manualRestart = true;
              const restarted = yield* manager.restartForStartup!(recoveryId).pipe(Effect.exit);
              assert.isTrue(Exit.isFailure(restarted));
              // The deliberate failure is at replacement admission after the
              // exact original handle has confirmed closure, not retirement.
              assert.equal(spawnCalls, 2);
              assert.deepEqual(signals, ["SIGTERM", "SIGKILL", "SIGTERM"]);
              assert.equal(pidSignals.mock.calls.length, 0);
              assert.isFalse(running);
            }
          }).pipe(
            Effect.provide(
              makeManagerLayer(baseDir, markerPath, backendEntryPath, undefined, {
                fileSystem,
                spawner: guardedSpawner,
              }),
            ),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  }

  for (const phase of ["exists", "read", "json", "schema"] as const) {
    it.effect(`preserves the owner after inconclusive marker ${phase} inspection`, () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cafe-marker-test-" });
        const markerPath = `${baseDir}/provider-daemon.json`;
        const credentialPath = `${baseDir}/provider-daemon-token.bin`;
        const backendEntryPath = `${baseDir}/backend.mjs`;
        const socketPath = `${baseDir}/provider-daemon-ipc/provider-daemon.sock`;
        const backendBundle = "throw new Error('unexpected spawn');\n";
        yield* writeSyntheticBackend(fileSystem, backendEntryPath, backendBundle);
        const runtimeBuildId = makeRuntimeBuildId({
          appVersion: "0.0.0-test",
          backendEntryPath,
          backendBundle,
        });
        let requests = 0;
        const fakeDaemon = yield* startFakeProviderDaemon(baseDir, runtimeBuildId, () => {
          requests += 1;
          return false;
        });
        yield* Effect.addFinalizer(() => fakeDaemon.close);
        const markerJson = encodeProviderDaemonMarkerJson({
          version: 2,
          mode: "provider-daemon",
          dataProfile: "production",
          dataProfileId: dataProfileIdentity("production", baseDir),
          protocolVersion: 1,
          pid: process.pid,
          ppid: process.ppid,
          transport: "tcp",
          port: fakeDaemon.port,
          host: "127.0.0.1",
          httpBaseUrl: `http://127.0.0.1:${fakeDaemon.port}`,
          credentialPath,
          createdAt: "1970-01-01T00:00:00.000Z",
          updatedAt: "1970-01-01T00:00:00.000Z",
          appVersion: "0.0.0-test",
          runtimeBuildId,
        });
        const markerBytes =
          phase === "json"
            ? '{"private":"secret-fragment"'
            : phase === "schema"
              ? '{"private":"secret-fragment"}'
              : markerJson;
        yield* fileSystem.writeFileString(markerPath, markerBytes);
        yield* fileSystem.writeFileString(credentialPath, TEST_TOKEN);
        yield* fileSystem.makeDirectory(`${baseDir}/provider-daemon-ipc`);
        // A would-be spawn unlinks this path before launching. It is just an
        // inert sentinel, never a live socket or an external process fixture.
        yield* fileSystem.writeFileString(socketPath, "socket-must-remain");
        let failing = true;
        let spawnCalls = 0;
        const failure = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: phase,
          description: "secret-fragment",
          pathOrDescriptor: markerPath,
        });
        const guardedFs: FileSystem.FileSystem = {
          ...fileSystem,
          exists: (file) =>
            failing && phase === "exists" && file === markerPath
              ? Effect.fail(failure)
              : fileSystem.exists(file),
          readFileString: (file, encoding) =>
            failing && phase === "read" && file === markerPath
              ? Effect.fail(failure)
              : fileSystem.readFileString(file, encoding),
        };
        const guardedSpawner: TestProcessSpawner = {
          ...spawner,
          spawn: () =>
            Effect.sync(() => {
              spawnCalls += 1;
            }).pipe(Effect.andThen(Effect.die(new Error("Test forbids process spawning")))),
        };
        yield* Effect.gen(function* () {
          const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
          const result = yield* manager.ensureRunning.pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(result));
          const snapshot = yield* manager.snapshot;
          assert.equal(snapshot.status, "error");
          assert.include(
            Option.getOrElse(snapshot.lastError, () => ""),
            "preserved",
          );
          assert.notInclude(
            Option.getOrElse(snapshot.lastError, () => ""),
            "secret-fragment",
          );
          assert.notInclude(
            Option.getOrElse(snapshot.lastError, () => ""),
            baseDir,
          );
          assert.equal(spawnCalls, 0);
          assert.equal(requests, 0);
          assert.equal(yield* fileSystem.readFileString(markerPath), markerBytes);
          assert.equal(yield* fileSystem.readFileString(credentialPath), TEST_TOKEN);
          assert.equal(yield* fileSystem.readFileString(socketPath), "socket-must-remain");
          // Once the same marker can be read conclusively, an explicit retry
          // adopts that exact live identity instead of creating a replacement.
          failing = false;
          yield* fileSystem.writeFileString(markerPath, markerJson);
          yield* manager.ensureRunning;
          assert.isTrue((yield* manager.snapshot).adoptedExistingProcess);
          assert.equal(spawnCalls, 0);
        }).pipe(
          Effect.provide(
            makeManagerLayer(baseDir, markerPath, backendEntryPath, undefined, {
              fileSystem: guardedFs,
              spawner: guardedSpawner,
            }),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  }

  it.effect("continues to the fresh-spawn path only when the marker is confirmed missing", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cafe-marker-missing-" });
      const markerPath = `${baseDir}/provider-daemon.json`;
      const backendEntryPath = `${baseDir}/backend.mjs`;
      yield* writeSyntheticBackend(fileSystem, backendEntryPath, "// no process is launched\n");
      let spawnCalls = 0;
      const guardedSpawner: TestProcessSpawner = {
        ...spawner,
        spawn: () =>
          Effect.sync(() => {
            spawnCalls += 1;
          }).pipe(Effect.andThen(Effect.die(new Error("Test stops before actual process spawn")))),
      };
      yield* Effect.gen(function* () {
        const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
        assert.isFalse(yield* fileSystem.exists(markerPath));
        yield* manager.ensureRunning.pipe(Effect.exit);
        assert.equal(spawnCalls, 1);
      }).pipe(
        Effect.provide(
          makeManagerLayer(baseDir, markerPath, backendEntryPath, undefined, {
            fileSystem,
            spawner: guardedSpawner,
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  for (const { phase, initialFailures } of [
    { phase: "health", initialFailures: 1 },
    { phase: "lease", initialFailures: 2 },
  ] as const) {
    it.effect(
      `preserves the daemon through ${initialFailures} inconclusive ${phase} observations`,
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const baseDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "cafe-adoption-retry-",
          });
          const markerPath = `${baseDir}/provider-daemon.json`;
          const credentialPath = `${baseDir}/provider-daemon-token.bin`;
          const backendEntryPath = `${baseDir}/backend.mjs`;
          // A spawn would fail rather than launch a provider. The test only
          // serves an authenticated fake daemon in this test process.
          const backendBundle = "throw new Error('unexpected spawn');\n";
          yield* writeSyntheticBackend(fileSystem, backendEntryPath, backendBundle);
          const runtimeBuildId = makeRuntimeBuildId({
            appVersion: "0.0.0-test",
            backendEntryPath,
            backendBundle,
          });
          let failuresRemaining: number = initialFailures;
          let observedRequests = 0;
          const fakeDaemon = yield* startFakeProviderDaemon(baseDir, runtimeBuildId, (pathname) => {
            if ((pathname === PROVIDER_DAEMON_LEASES_PATH) !== (phase === "lease")) return false;
            observedRequests += 1;
            if (failuresRemaining === 0) return false;
            failuresRemaining -= 1;
            return true;
          });
          yield* Effect.addFinalizer(() => fakeDaemon.close);
          yield* fileSystem.writeFileString(credentialPath, TEST_TOKEN);
          const markerJson = encodeProviderDaemonMarkerJson({
            version: 2,
            mode: "provider-daemon",
            dataProfile: "production",
            dataProfileId: dataProfileIdentity("production", baseDir),
            protocolVersion: 1,
            pid: process.pid,
            ppid: process.ppid,
            transport: "tcp",
            port: fakeDaemon.port,
            host: "127.0.0.1",
            httpBaseUrl: `http://127.0.0.1:${fakeDaemon.port}`,
            credentialPath,
            createdAt: "1970-01-01T00:00:00.000Z",
            updatedAt: "1970-01-01T00:00:00.000Z",
            appVersion: "0.0.0-test",
            runtimeBuildId,
          });
          yield* fileSystem.writeFileString(markerPath, markerJson);
          yield* Effect.gen(function* () {
            const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
            const attempt = yield* manager.ensureRunning.pipe(Effect.exit, Effect.forkScoped);
            for (let tick = 0; tick < 200; tick += 1) {
              if (observedRequests >= 2) break;
              yield* TestClock.withLive(Effect.sleep("5 millis"));
              yield* TestClock.adjust(Duration.millis(250));
            }
            const first = yield* Fiber.join(attempt);
            assert.equal(observedRequests, 2);
            assert.equal(yield* fileSystem.readFileString(markerPath), markerJson);
            assert.equal(yield* fileSystem.readFileString(credentialPath), TEST_TOKEN);
            if (initialFailures === 2) {
              assert.isTrue(Exit.isFailure(first));
              const failed = yield* manager.snapshot;
              assert.equal(failed.status, "error");
              assert.equal(Option.getOrUndefined(failed.pid), process.pid);
              assert.include(
                Option.getOrElse(failed.lastError, () => ""),
                "preserved",
              );
              // A subsequent user/backend connection attempt adopts the exact
              // preserved daemon once the transient condition has cleared.
              yield* manager.ensureRunning;
            } else {
              assert.isTrue(Exit.isSuccess(first));
            }
            assert.isTrue((yield* manager.snapshot).adoptedExistingProcess);
          }).pipe(Effect.provide(makeManagerLayer(baseDir, markerPath, backendEntryPath)));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  }
  it.effect("replaces an adopted daemon only after its exit is confirmed, and keeps retrying", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cafe-adopted-exit-" });
      const markerPath = `${baseDir}/provider-daemon.json`;
      const credentialPath = `${baseDir}/provider-daemon-token.bin`;
      const backendEntryPath = `${baseDir}/backend.mjs`;
      const backendBundle = "// inert adopted-exit fixture\n";
      yield* writeSyntheticBackend(fileSystem, backendEntryPath, backendBundle);
      const runtimeBuildId = makeRuntimeBuildId({
        appVersion: "0.0.0-test",
        backendEntryPath,
        backendBundle,
      });
      const adoptedPid = 1_234_567;
      const newerPid = 1_234_568;
      const health = { pid: adoptedPid };
      const fakeDaemon = yield* startFakeProviderDaemon(
        baseDir,
        runtimeBuildId,
        undefined,
        "matching",
        health,
      );
      yield* Effect.addFinalizer(() => fakeDaemon.close);
      const marker = (pid: number) =>
        encodeProviderDaemonMarkerJson({
          version: 2,
          mode: "provider-daemon",
          dataProfile: "production",
          dataProfileId: dataProfileIdentity("production", baseDir),
          protocolVersion: 1,
          pid,
          ppid: process.pid,
          transport: "tcp",
          httpBaseUrl: `http://127.0.0.1:${fakeDaemon.port}`,
          credentialPath,
          createdAt: "1970-01-01T00:00:00.000Z",
          updatedAt: "1970-01-01T00:00:00.000Z",
          appVersion: "0.0.0-test",
          runtimeBuildId,
        });
      yield* fileSystem.writeFileString(credentialPath, TEST_TOKEN);
      yield* fileSystem.writeFileString(markerPath, marker(adoptedPid));

      // No process with these PIDs is ever contacted: signal 0 is observed here.
      let adoptedProcess: "present" | "EPERM" | "ESRCH" = "present";
      const signals = vi.spyOn(process, "kill").mockImplementation((pid) => {
        if (pid !== adoptedPid || adoptedProcess === "present") return true;
        throw Object.assign(new Error("synthetic observation"), { code: adoptedProcess });
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => signals.mockRestore()));
      let spawnCalls = 0;
      const refusingSpawner: TestProcessSpawner = {
        ...spawner,
        spawn: () =>
          Effect.suspend(() => {
            spawnCalls += 1;
            return Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "ChildProcess",
                method: "spawn",
                description: "synthetic spawn refusal",
              }),
            );
          }),
      };

      yield* Effect.gen(function* () {
        const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
        yield* manager.ensureRunning;
        assert.isTrue((yield* manager.snapshot).adoptedExistingProcess);

        // A denied observation is not an exit: nothing is stopped or removed.
        adoptedProcess = "EPERM";
        assert.isTrue(Exit.isFailure(yield* manager.recover("denied").pipe(Effect.exit)));
        assert.equal(spawnCalls, 0);
        assert.equal(yield* fileSystem.readFileString(markerPath), marker(adoptedPid));
        assert.equal(yield* fileSystem.readFileString(credentialPath), TEST_TOKEN);

        // A confirmed exit admits a replacement. When that replacement cannot
        // start, the next watchdog tick must still have an exit to act on.
        adoptedProcess = "ESRCH";
        for (const attempt of [1, 2]) {
          const before = spawnCalls;
          assert.isTrue(Exit.isFailure(yield* manager.recover("exited").pipe(Effect.exit)));
          assert.isAbove(spawnCalls, before, `attempt ${attempt} must reach a fresh spawn`);
          assert.isFalse(yield* fileSystem.exists(markerPath));
          assert.equal(Option.getOrUndefined((yield* manager.snapshot).pid), adoptedPid);
        }

        // Another desktop may have started a daemon meanwhile. It is adopted,
        // never replaced on the strength of the older daemon's exit.
        const spawnsBeforeAdoption = spawnCalls;
        health.pid = newerPid;
        yield* fileSystem.writeFileString(credentialPath, TEST_TOKEN);
        yield* fileSystem.writeFileString(markerPath, marker(newerPid));
        yield* manager.recover("exited");
        const adopted = yield* manager.snapshot;
        assert.equal(adopted.status, "running");
        assert.isTrue(adopted.adoptedExistingProcess);
        assert.equal(Option.getOrUndefined(adopted.pid), newerPid);
        assert.equal(spawnCalls, spawnsBeforeAdoption);
        assert.isTrue(signals.mock.calls.every(([, signal]) => signal === 0));
      }).pipe(
        Effect.provide(
          makeManagerLayer(baseDir, markerPath, backendEntryPath, undefined, {
            fileSystem,
            spawner: refusingSpawner,
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps rich-health observation time separate from liveness after adoption", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "cafe-provider-daemon-manager-test-",
      });
      const markerPath = `${baseDir}/provider-daemon.json`;
      const credentialPath = `${baseDir}/provider-daemon-token.bin`;
      const backendEntryPath = `${baseDir}/backend.mjs`;
      const backendBundle = "console.log('provider daemon test backend');\n";
      yield* writeSyntheticBackend(fileSystem, backendEntryPath, backendBundle);
      const runtimeBuildId = makeRuntimeBuildId({
        appVersion: "0.0.0-test",
        backendEntryPath,
        backendBundle,
      });
      let failHealth = false;
      const fakeDaemon = yield* startFakeProviderDaemon(
        baseDir,
        runtimeBuildId,
        (pathname) => failHealth && pathname === PROVIDER_DAEMON_HEALTH_PATH,
      );
      yield* Effect.addFinalizer(() => fakeDaemon.close);
      let publishedSnapshot: Record<string, unknown> = {};
      const debugPublication = vi
        .spyOn(DesktopDebugServer, "publishProviderDaemonDebugSnapshot")
        .mockImplementation((snapshot) =>
          Effect.sync(() => {
            publishedSnapshot = snapshot;
          }),
        );
      yield* Effect.addFinalizer(() => Effect.sync(() => debugPublication.mockRestore()));
      const httpBaseUrl = `http://127.0.0.1:${fakeDaemon.port}`;

      yield* fileSystem.writeFileString(credentialPath, TEST_TOKEN);

      yield* fileSystem.writeFileString(
        markerPath,
        `${encodeProviderDaemonMarkerJson({
          version: 2,
          mode: "provider-daemon",
          dataProfile: "production",
          dataProfileId: dataProfileIdentity("production", baseDir),
          protocolVersion: 1,
          pid: process.pid,
          ppid: process.ppid,
          transport: "tcp",
          port: fakeDaemon.port,
          host: "127.0.0.1",
          httpBaseUrl,
          credentialPath,
          createdAt: "1970-01-01T00:00:00.000Z",
          updatedAt: "1970-01-01T00:00:00.000Z",
          appVersion: "0.0.0-test",
          runtimeBuildId,
        })}\n`,
      );

      yield* Effect.gen(function* () {
        const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
        const endpoint = yield* manager.ensureRunning;
        const snapshot = yield* manager.snapshot;

        assert.equal(endpoint.httpBaseUrl, httpBaseUrl);
        assert.equal(endpoint.token, "provider-daemon-lease-token-000000000000000000000000");
        assert.equal(endpoint.leaseId, "lease-000000000000000000000000000");
        assert.isTrue(snapshot.adoptedExistingProcess);
        assert.equal(Option.getOrUndefined(snapshot.pid), process.pid);
        assert.equal(Option.getOrUndefined(snapshot.lastHealth)?.activeSessionCount, 3);
        assert.equal(snapshot.runtimeBuildId, runtimeBuildId);
        const adoptedHealthObservedAt = publishedSnapshot.lastHealthObservedAt;
        assert.isString(adoptedHealthObservedAt);

        yield* TestClock.adjust("6 seconds");
        assert.isTrue(Option.isSome(yield* manager.probeLiveness));
        assert.equal(publishedSnapshot.lastHealthObservedAt, adoptedHealthObservedAt);

        failHealth = true;
        assert.isTrue(Option.isNone(yield* manager.refreshHealth));
        assert.equal(publishedSnapshot.lastHealthObservedAt, adoptedHealthObservedAt);

        failHealth = false;
        assert.isTrue(Option.isSome(yield* manager.refreshHealth));
        assert.notEqual(publishedSnapshot.lastHealthObservedAt, adoptedHealthObservedAt);
        assert.isFalse(encodeDiagnosticJson(publishedSnapshot).includes(TEST_TOKEN));
        assert.isFalse(encodeDiagnosticJson(publishedSnapshot).includes(TEST_LEASE_TOKEN));
      }).pipe(Effect.provide(makeManagerLayer(baseDir, markerPath, backendEntryPath)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("adopts a plaintext credential marker when keyring encryption is unavailable", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "cafe-provider-daemon-manager-plaintext-test-",
      });
      const markerPath = `${baseDir}/provider-daemon.json`;
      const credentialPath = `${baseDir}/provider-daemon-token.bin`;
      const backendEntryPath = `${baseDir}/backend.mjs`;
      const backendBundle = "console.log('provider daemon test backend');\n";
      yield* writeSyntheticBackend(fileSystem, backendEntryPath, backendBundle);
      const runtimeBuildId = makeRuntimeBuildId({
        appVersion: "0.0.0-test",
        backendEntryPath,
        backendBundle,
      });
      const fakeDaemon = yield* startFakeProviderDaemon(baseDir, runtimeBuildId);
      yield* Effect.addFinalizer(() => fakeDaemon.close);
      const httpBaseUrl = `http://127.0.0.1:${fakeDaemon.port}`;

      // Token stored as plaintext, exactly as `writeCredential` does when the
      // OS keyring is unavailable.
      yield* fileSystem.writeFileString(credentialPath, TEST_TOKEN);

      yield* fileSystem.writeFileString(
        markerPath,
        `${encodeProviderDaemonMarkerJson({
          version: 2,
          mode: "provider-daemon",
          dataProfile: "production",
          dataProfileId: dataProfileIdentity("production", baseDir),
          protocolVersion: 1,
          pid: process.pid,
          ppid: process.ppid,
          transport: "tcp",
          port: fakeDaemon.port,
          host: "127.0.0.1",
          httpBaseUrl,
          credentialPath,
          credentialEncrypted: false,
          createdAt: "1970-01-01T00:00:00.000Z",
          updatedAt: "1970-01-01T00:00:00.000Z",
          appVersion: "0.0.0-test",
          runtimeBuildId,
        })}\n`,
      );

      // safeStorage reports unavailable and throws if asked to decrypt: the
      // plaintext path must never touch it.
      const unavailableSafeStorage = {
        isEncryptionAvailable: Effect.succeed(false),
        encryptString: () =>
          Effect.die(new Error("encryptString must not be called when encryption is unavailable")),
        decryptString: () =>
          Effect.die(new Error("decryptString must not be called for a plaintext credential")),
      } satisfies ElectronSafeStorage.ElectronSafeStorageShape;

      yield* Effect.gen(function* () {
        const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
        const endpoint = yield* manager.ensureRunning;
        const snapshot = yield* manager.snapshot;

        assert.equal(endpoint.httpBaseUrl, httpBaseUrl);
        assert.equal(endpoint.token, "provider-daemon-lease-token-000000000000000000000000");
        assert.isTrue(snapshot.adoptedExistingProcess);
        assert.equal(Option.getOrUndefined(snapshot.pid), process.pid);
      }).pipe(
        Effect.provide(
          makeManagerLayer(baseDir, markerPath, backendEntryPath, unavailableSafeStorage),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // These fixtures bind real short Unix sockets and verify POSIX file modes.
  // Production selects WindowsDesktopProviderDaemonManager before this path.
  // Its named pipes and native owner checks have their own manager suite.
  const posixDrain = it.effect.skipIf(process.platform === "win32");

  posixDrain(
    "drains active IPC daemon into provider-daemon-draining, passes drainingDaemonIds to green, aggregates active sessions, verifies update readiness, and retires both on stop",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fixtureScope = yield* Effect.scope;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          directory: "/tmp",
          prefix: "cafe-bg-mgr-",
        });
        const ipcDir = `${baseDir}/provider-daemon-ipc`;
        const drainingDir = `${baseDir}/provider-daemon-draining`;
        const markerPath = `${baseDir}/provider-daemon.json`;
        const credentialPath = `${baseDir}/provider-daemon-token.bin`;
        const backendEntryPath = `${baseDir}/backend.mjs`;
        const bundle = "// blue green manager test backend\n";
        yield* writeSyntheticBackend(fileSystem, backendEntryPath, bundle);
        const greenBuildId = makeRuntimeBuildId({
          appVersion: "0.0.0-test",
          backendEntryPath,
          backendBundle: bundle,
        });
        const blueBuildId = "b".repeat(64);
        const blueDaemonId = "1122334455667788";
        const blueSocketPath = `${ipcDir}/d-${blueDaemonId}.sock`;
        const bluePid = 2_234_567;
        const greenPid = 2_234_568;
        let blueAlive = true;
        let blueDraining = false;
        let blueDrainCalls = 0;
        let blueRetireCalls = 0;
        let greenRunning = true;
        let greenSpawns = 0;
        let greenRetireCalls = 0;
        let observedGreenId: string | undefined;

        yield* Effect.promise(async () => {
          await fs.mkdir(ipcDir, { recursive: true, mode: 0o700 });
          await fs.chmod(ipcDir, 0o700);
          await fs.writeFile(credentialPath, TEST_TOKEN, { mode: 0o600 });
          await fs.chmod(credentialPath, 0o600);
          await fs.writeFile(
            markerPath,
            `${encodeProviderDaemonMarkerJson({
              version: 2,
              mode: "provider-daemon",
              daemonId: blueDaemonId,
              dataProfile: "production",
              dataProfileId: dataProfileIdentity("production", baseDir),
              protocolVersion: 1,
              pid: bluePid,
              ppid: process.pid,
              transport: "ipc",
              httpBaseUrl: "http://provider-daemon.local",
              socketPath: blueSocketPath,
              credentialPath,
              credentialEncrypted: true,
              createdAt: "1970-01-01T00:00:00.000Z",
              updatedAt: "1970-01-01T00:00:00.000Z",
              appVersion: "0.0.0-test",
              runtimeBuildId: blueBuildId,
            })}\n`,
            { mode: 0o600 },
          );
          await fs.chmod(markerPath, 0o600);
        });

        const decodeDrainReq = Schema.decodeUnknownSync(
          Schema.fromJsonString(ProviderDaemonDrainRequest),
        );
        const encodeDrainRes = Schema.encodeSync(
          Schema.fromJsonString(ProviderDaemonDrainResponse),
        );
        const decodeRetireReq = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({
              protocolVersion: Schema.Literal(1),
              pid: Schema.Number,
              startedAt: Schema.String,
              runtimeBuildId: Schema.String,
              dataProfile: Schema.Literals(["production", "debug"]),
              dataProfileId: Schema.String,
              nonce: Schema.String,
            }),
          ),
        );

        const blueServer = http.createServer((request, response) => {
          const chunks: Buffer[] = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            const rawBody = Buffer.concat(chunks).toString("utf8");
            const auth = request.headers.authorization;
            if (request.url === PROVIDER_DAEMON_DRAIN_PATH && request.method === "POST") {
              if (auth !== `Bearer ${TEST_TOKEN}`) {
                response.writeHead(403);
                response.end();
                return;
              }
              blueDrainCalls += 1;
              blueDraining = true;
              const req = decodeDrainReq(rawBody);
              response.writeHead(200, { "content-type": "application/json" });
              response.end(encodeDrainRes({ accepted: true, ...req }));
              return;
            }
            if (request.url === PROVIDER_DAEMON_RETIRE_PATH && request.method === "POST") {
              if (auth !== `Bearer ${TEST_TOKEN}`) {
                response.writeHead(403);
                response.end();
                return;
              }
              blueRetireCalls += 1;
              const req = decodeRetireReq(rawBody);
              response.writeHead(200, { "content-type": "application/json" });
              response.once("finish", () => {
                blueAlive = false;
                void fs.rm(blueSocketPath, { force: true });
              });
              response.end(JSON.stringify({ accepted: true, ...req }));
              return;
            }
            if (auth !== `Bearer ${TEST_TOKEN}` && auth !== `Bearer ${TEST_LEASE_TOKEN}`) {
              response.writeHead(401);
              response.end();
              return;
            }
            response.writeHead(200, { "content-type": "application/json" });
            if (request.url === PROVIDER_DAEMON_LEASES_PATH && request.method === "POST") {
              response.end(
                encodeProviderDaemonLeaseResponseJson({
                  leaseId: "blue-lease-000000000000000000",
                  token: TEST_LEASE_TOKEN,
                  capabilities: ["health", "events", "rpc"],
                  issuedAt: "1970-01-01T00:00:00.000Z",
                }),
              );
              return;
            }
            response.end(
              encodeProviderDaemonHealthJson({
                ok: true,
                mode: "provider-daemon",
                daemonId: blueDaemonId,
                draining: blueDraining,
                dataProfile: "production",
                dataProfileId: dataProfileIdentity("production", baseDir),
                protocolVersion: 1,
                pid: bluePid,
                ppid: process.pid,
                version: "0.0.0-test",
                runtimeBuildId: blueBuildId,
                retirementProtocol: 1,
                drainProtocol: 1,
                startedAt: "1970-01-01T00:00:00.000Z",
                activeSessionCount: 2,
                configuredInstanceCount: 1,
                eventCursor: 7,
                transport: "ipc",
              }),
            );
          });
        });

        yield* Scope.addFinalizer(
          fixtureScope,
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                blueServer.closeAllConnections();
                blueServer.close(() => resolve());
              }),
          ),
        );
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              blueServer.once("error", reject);
              blueServer.listen(blueSocketPath, resolve);
            }),
        );

        const realKill = process.kill.bind(process);
        vi.spyOn(process, "kill").mockImplementation(((
          pid: number,
          signal?: NodeJS.Signals | 0,
        ) => {
          if (pid === bluePid && signal === 0) {
            if (!blueAlive) {
              throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
            }
            return true;
          }
          return realKill(pid, signal as NodeJS.Signals);
        }) as typeof process.kill);

        const guardedSpawner: TestProcessSpawner = {
          ...spawner,
          spawn: (command) =>
            Effect.gen(function* () {
              greenSpawns += 1;
              if (command._tag !== "StandardCommand") {
                return yield* Effect.die(
                  new FakeProviderDaemonError({ cause: "expected std cmd" }),
                );
              }
              const fd3 = command.options.additionalFds?.fd3;
              if (fd3?.type !== "input" || !fd3.stream) {
                return yield* Effect.die(new FakeProviderDaemonError({ cause: "expected fd3" }));
              }
              const bootstrap = yield* Schema.decodeUnknownEffect(
                Schema.fromJsonString(ProviderDaemonBootstrap),
              )(yield* fd3.stream.pipe(Stream.decodeText(), Stream.mkString)).pipe(Effect.orDie);
              assert.isDefined(bootstrap.daemonId);
              assert.notEqual(bootstrap.daemonId, blueDaemonId);
              observedGreenId = bootstrap.daemonId;
              assert.deepEqual(bootstrap.drainingDaemonIds, [blueDaemonId]);
              assert.equal(bootstrap.socketPath, `${ipcDir}/d-${bootstrap.daemonId!}.sock`);

              const greenServer = http.createServer((request, response) => {
                const expectedAuth =
                  request.url === PROVIDER_DAEMON_LEASES_PATH
                    ? bootstrap.token
                    : greenRunning && request.url !== PROVIDER_DAEMON_STARTUP_READINESS_PATH
                      ? TEST_LEASE_TOKEN
                      : bootstrap.token;
                const auth = request.headers.authorization;
                if (auth !== `Bearer ${bootstrap.token}` && auth !== `Bearer ${expectedAuth}`) {
                  response.writeHead(401);
                  response.end();
                  return;
                }
                response.writeHead(200, { "content-type": "application/json" });
                if (request.url === PROVIDER_DAEMON_LEASES_PATH) {
                  response.end(
                    encodeProviderDaemonLeaseResponseJson({
                      leaseId: "green-lease-00000000000000000",
                      token: TEST_LEASE_TOKEN,
                      capabilities: ["health", "events", "rpc"],
                      issuedAt: "1970-01-01T00:00:00.000Z",
                    }),
                  );
                  return;
                }
                if (request.url === PROVIDER_DAEMON_STARTUP_READINESS_PATH) {
                  response.end(
                    encodeProviderDaemonStartupReadinessJson({
                      readinessProtocol: 1,
                      journalState: "ready",
                      ok: true,
                      mode: "provider-daemon",
                      daemonId: bootstrap.daemonId,
                      dataProfile: "production",
                      dataProfileId: dataProfileIdentity("production", baseDir),
                      pid: greenPid,
                      ppid: process.pid,
                      version: "0.0.0-test",
                      protocolVersion: 1,
                      runtimeBuildId: greenBuildId,
                      startedAt: "1970-01-01T00:00:00.000Z",
                      transport: "ipc",
                    }),
                  );
                  return;
                }
                response.end(
                  encodeProviderDaemonHealthJson({
                    ok: true,
                    mode: "provider-daemon",
                    daemonId: bootstrap.daemonId,
                    dataProfile: "production",
                    dataProfileId: dataProfileIdentity("production", baseDir),
                    protocolVersion: 1,
                    pid: greenPid,
                    ppid: process.pid,
                    version: "0.0.0-test",
                    runtimeBuildId: greenBuildId,
                    retirementProtocol: 1,
                    drainProtocol: 1,
                    startedAt: "1970-01-01T00:00:00.000Z",
                    activeSessionCount: 1,
                    configuredInstanceCount: 1,
                    eventCursor: 2,
                    transport: "ipc",
                  }),
                );
              });
              yield* Scope.addFinalizer(
                fixtureScope,
                Effect.promise(
                  () =>
                    new Promise<void>((resolve) => {
                      greenServer.closeAllConnections();
                      greenServer.close(() => resolve());
                    }),
                ),
              );
              yield* Effect.promise(
                () =>
                  new Promise<void>((resolve, reject) => {
                    greenServer.once("error", reject);
                    greenServer.listen(bootstrap.socketPath!, resolve);
                  }),
              );
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(greenPid),
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                exitCode: Effect.never,
                isRunning: Effect.sync(() => greenRunning),
                kill: () =>
                  Effect.sync(() => {
                    greenRetireCalls += 1;
                    greenRunning = false;
                  }),
                stdin: Sink.drain,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              });
            }),
        };

        yield* Effect.gen(function* () {
          const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
          const greenEndpoint = yield* manager.ensureRunning;
          assert.equal(blueDrainCalls, 1);
          assert.equal(blueRetireCalls, 0);
          assert.equal(greenSpawns, 1);
          assert.isTrue(blueAlive);
          assert.equal(greenEndpoint.daemonId, observedGreenId);
          assert.equal(greenEndpoint.socketPath, `${ipcDir}/d-${observedGreenId!}.sock`);

          const drainedConfigs = yield* manager.currentDrainingConfigs!;
          assert.equal(drainedConfigs.length, 1);
          assert.equal(drainedConfigs[0]?.daemonId, blueDaemonId);
          assert.equal(drainedConfigs[0]?.drainingPid, bluePid);
          assert.equal(drainedConfigs[0]?.socketPath, blueSocketPath);
          assert.equal(drainedConfigs[0]?.token, TEST_LEASE_TOKEN);
          assert.isTrue(yield* fileSystem.exists(`${drainingDir}/${blueDaemonId}.json`));
          assert.isTrue(yield* fileSystem.exists(`${drainingDir}/${blueDaemonId}.token.bin`));

          const totalActive = yield* manager.refreshActiveSessionCount!;
          assert.equal(Option.getOrUndefined(totalActive), 3);

          yield* manager.prepareForUpdate!;
          assert.equal(blueRetireCalls, 0);

          yield* manager.stop;
          assert.equal(greenRetireCalls, 1);
          assert.equal(blueRetireCalls, 1);
          assert.isFalse(blueAlive);
          assert.isFalse(yield* fileSystem.exists(`${drainingDir}/${blueDaemonId}.json`));
          assert.isFalse(yield* fileSystem.exists(`${drainingDir}/${blueDaemonId}.token.bin`));
          assert.equal((yield* manager.currentDrainingConfigs!).length, 0);
        }).pipe(
          Effect.provide(
            makeManagerLayer(baseDir, markerPath, backendEntryPath, undefined, {
              fileSystem,
              spawner: guardedSpawner,
            }),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  for (const mode of ["idle", "legacy-no-drain-protocol"] as const) {
    posixDrain(`retires rather than draining on incompatible startup when ${mode}`, () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fixtureScope = yield* Effect.scope;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          directory: "/tmp",
          prefix: `cafe-retire-${mode}-`,
        });
        const ipcDir = `${baseDir}/provider-daemon-ipc`;
        const drainingDir = `${baseDir}/provider-daemon-draining`;
        const markerPath = `${baseDir}/provider-daemon.json`;
        const credentialPath = `${baseDir}/provider-daemon-token.bin`;
        const backendEntryPath = `${baseDir}/backend.mjs`;
        const bundle = "// retire fast-path fixture\n";
        yield* writeSyntheticBackend(fileSystem, backendEntryPath, bundle);
        const greenBuildId = makeRuntimeBuildId({
          appVersion: "0.0.0-test",
          backendEntryPath,
          backendBundle: bundle,
        });
        const oldBuildId = "c".repeat(64);
        const oldDaemonId = "2233445566778899";
        const oldSocketPath = `${ipcDir}/d-${oldDaemonId}.sock`;
        const oldPid = 2_345_678;
        let oldAlive = true;
        let drainCalls = 0;
        let retireCalls = 0;

        yield* Effect.promise(async () => {
          await fs.mkdir(ipcDir, { recursive: true, mode: 0o700 });
          await fs.writeFile(credentialPath, TEST_TOKEN, { mode: 0o600 });
          await fs.writeFile(
            markerPath,
            `${encodeProviderDaemonMarkerJson({
              version: 2,
              mode: "provider-daemon",
              daemonId: oldDaemonId,
              dataProfile: "production",
              dataProfileId: dataProfileIdentity("production", baseDir),
              protocolVersion: 1,
              pid: oldPid,
              ppid: process.pid,
              transport: "ipc",
              httpBaseUrl: "http://provider-daemon.local",
              socketPath: oldSocketPath,
              credentialPath,
              credentialEncrypted: true,
              createdAt: "1970-01-01T00:00:00.000Z",
              updatedAt: "1970-01-01T00:00:00.000Z",
              appVersion: "0.0.0-test",
              runtimeBuildId: oldBuildId,
            })}\n`,
            { mode: 0o600 },
          );
        });

        const oldServer = http.createServer((request, response) => {
          const chunks: Buffer[] = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            const rawBody = Buffer.concat(chunks).toString("utf8");
            if (request.url === PROVIDER_DAEMON_DRAIN_PATH) {
              drainCalls += 1;
              response.writeHead(403);
              response.end();
              return;
            }
            if (request.url === PROVIDER_DAEMON_RETIRE_PATH) {
              retireCalls += 1;
              const parsed = JSON.parse(rawBody) as Record<string, unknown>;
              response.writeHead(200, { "content-type": "application/json" });
              response.once("finish", () => {
                oldAlive = false;
                void fs.rm(oldSocketPath, { force: true });
              });
              response.end(JSON.stringify({ accepted: true, ...parsed }));
              return;
            }
            response.writeHead(200, { "content-type": "application/json" });
            response.end(
              encodeProviderDaemonHealthJson({
                ok: true,
                mode: "provider-daemon",
                daemonId: oldDaemonId,
                dataProfile: "production",
                dataProfileId: dataProfileIdentity("production", baseDir),
                protocolVersion: 1,
                pid: oldPid,
                ppid: process.pid,
                version: "0.0.0-test",
                runtimeBuildId: oldBuildId,
                retirementProtocol: 1,
                ...(mode === "idle" ? { drainProtocol: 1 as const } : {}),
                startedAt: "1970-01-01T00:00:00.000Z",
                activeSessionCount: mode === "idle" ? 0 : 2,
                configuredInstanceCount: 1,
                eventCursor: 3,
                transport: "ipc",
              }),
            );
          });
        });
        yield* Scope.addFinalizer(
          fixtureScope,
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                oldServer.closeAllConnections();
                oldServer.close(() => resolve());
              }),
          ),
        );
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              oldServer.once("error", reject);
              oldServer.listen(oldSocketPath, resolve);
            }),
        );

        const realKill = process.kill.bind(process);
        vi.spyOn(process, "kill").mockImplementation(((
          pid: number,
          signal?: NodeJS.Signals | 0,
        ) => {
          if (pid === oldPid && signal === 0) {
            if (!oldAlive) {
              throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
            }
            return true;
          }
          return realKill(pid, signal as NodeJS.Signals);
        }) as typeof process.kill);

        const guardedSpawner: TestProcessSpawner = {
          ...spawner,
          spawn: (command) =>
            Effect.gen(function* () {
              if (command._tag !== "StandardCommand") {
                return yield* Effect.die(new FakeProviderDaemonError({ cause: "std cmd" }));
              }
              const fd3 = command.options.additionalFds?.fd3;
              if (fd3?.type !== "input" || !fd3.stream) {
                return yield* Effect.die(new FakeProviderDaemonError({ cause: "fd3" }));
              }
              const bootstrap = yield* Schema.decodeUnknownEffect(
                Schema.fromJsonString(ProviderDaemonBootstrap),
              )(yield* fd3.stream.pipe(Stream.decodeText(), Stream.mkString)).pipe(Effect.orDie);
              assert.isUndefined(bootstrap.drainingDaemonIds);
              const greenServer = http.createServer((request, response) => {
                response.writeHead(200, { "content-type": "application/json" });
                if (request.url === PROVIDER_DAEMON_LEASES_PATH) {
                  response.end(
                    encodeProviderDaemonLeaseResponseJson({
                      leaseId: "lease-retire-00000000000000000",
                      token: TEST_LEASE_TOKEN,
                      capabilities: ["health", "events", "rpc"],
                      issuedAt: "1970-01-01T00:00:00.000Z",
                    }),
                  );
                  return;
                }
                response.end(
                  encodeProviderDaemonStartupReadinessJson({
                    readinessProtocol: 1,
                    journalState: "ready",
                    ok: true,
                    mode: "provider-daemon",
                    daemonId: bootstrap.daemonId,
                    dataProfile: "production",
                    dataProfileId: dataProfileIdentity("production", baseDir),
                    pid: 2_345_679,
                    ppid: process.pid,
                    version: "0.0.0-test",
                    protocolVersion: 1,
                    runtimeBuildId: greenBuildId,
                    startedAt: "1970-01-01T00:00:00.000Z",
                    transport: "ipc",
                  }),
                );
              });
              yield* Scope.addFinalizer(
                fixtureScope,
                Effect.promise(
                  () =>
                    new Promise<void>((resolve) => {
                      greenServer.closeAllConnections();
                      greenServer.close(() => resolve());
                    }),
                ),
              );
              yield* Effect.promise(
                () =>
                  new Promise<void>((resolve, reject) => {
                    greenServer.once("error", reject);
                    greenServer.listen(bootstrap.socketPath!, resolve);
                  }),
              );
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(2_345_679),
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                exitCode: Effect.never,
                isRunning: Effect.succeed(true),
                kill: () => Effect.void,
                stdin: Sink.drain,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              });
            }),
        };

        yield* Effect.gen(function* () {
          const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
          yield* manager.ensureRunning;
          assert.equal(drainCalls, 0);
          assert.equal(retireCalls, 1);
          assert.isFalse(oldAlive);
          assert.isFalse(yield* fileSystem.exists(drainingDir));
        }).pipe(
          Effect.provide(
            makeManagerLayer(baseDir, markerPath, backendEntryPath, undefined, {
              fileSystem,
              spawner: guardedSpawner,
            }),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  }

  posixDrain(
    "recovers when primary marker already reports draining: true and never replays an uncertain drain POST",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fixtureScope = yield* Effect.scope;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          directory: "/tmp",
          prefix: "cafe-drain-crash-",
        });
        const ipcDir = `${baseDir}/provider-daemon-ipc`;
        const markerPath = `${baseDir}/provider-daemon.json`;
        const credentialPath = `${baseDir}/provider-daemon-token.bin`;
        const backendEntryPath = `${baseDir}/backend.mjs`;
        const bundle = "// crash recovery fixture\n";
        yield* writeSyntheticBackend(fileSystem, backendEntryPath, bundle);
        const greenBuildId = makeRuntimeBuildId({
          appVersion: "0.0.0-test",
          backendEntryPath,
          backendBundle: bundle,
        });
        const blueDaemonId = "33445566778899aa";
        const blueSocketPath = `${ipcDir}/d-${blueDaemonId}.sock`;
        const bluePid = 2_456_789;
        let failDrain = true;
        let drainCalls = 0;

        yield* Effect.promise(async () => {
          await fs.mkdir(ipcDir, { recursive: true, mode: 0o700 });
          await fs.writeFile(credentialPath, TEST_TOKEN, { mode: 0o600 });
          await fs.writeFile(
            markerPath,
            `${encodeProviderDaemonMarkerJson({
              version: 2,
              mode: "provider-daemon",
              daemonId: blueDaemonId,
              dataProfile: "production",
              dataProfileId: dataProfileIdentity("production", baseDir),
              protocolVersion: 1,
              pid: bluePid,
              ppid: process.pid,
              transport: "ipc",
              httpBaseUrl: "http://provider-daemon.local",
              socketPath: blueSocketPath,
              credentialPath,
              credentialEncrypted: true,
              createdAt: "1970-01-01T00:00:00.000Z",
              updatedAt: "1970-01-01T00:00:00.000Z",
              appVersion: "0.0.0-test",
              runtimeBuildId: greenBuildId,
            })}\n`,
            { mode: 0o600 },
          );
        });

        const decodeDrainReq = Schema.decodeUnknownSync(
          Schema.fromJsonString(ProviderDaemonDrainRequest),
        );
        const encodeDrainRes = Schema.encodeSync(
          Schema.fromJsonString(ProviderDaemonDrainResponse),
        );
        const blueServer = http.createServer((request, response) => {
          const chunks: Buffer[] = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            const rawBody = Buffer.concat(chunks).toString("utf8");
            if (request.url === PROVIDER_DAEMON_DRAIN_PATH) {
              drainCalls += 1;
              if (failDrain) {
                response.destroy();
                return;
              }
              const req = decodeDrainReq(rawBody);
              response.writeHead(200, { "content-type": "application/json" });
              response.end(encodeDrainRes({ accepted: true, ...req, alreadyDraining: true }));
              return;
            }
            response.writeHead(200, { "content-type": "application/json" });
            if (request.url === PROVIDER_DAEMON_LEASES_PATH) {
              response.end(
                encodeProviderDaemonLeaseResponseJson({
                  leaseId: "blue-lease-crash-0000000000000",
                  token: TEST_LEASE_TOKEN,
                  capabilities: ["health", "events", "rpc"],
                  issuedAt: "1970-01-01T00:00:00.000Z",
                }),
              );
              return;
            }
            response.end(
              encodeProviderDaemonHealthJson({
                ok: true,
                mode: "provider-daemon",
                daemonId: blueDaemonId,
                draining: true,
                dataProfile: "production",
                dataProfileId: dataProfileIdentity("production", baseDir),
                protocolVersion: 1,
                pid: bluePid,
                ppid: process.pid,
                version: "0.0.0-test",
                runtimeBuildId: greenBuildId,
                retirementProtocol: 1,
                drainProtocol: 1,
                startedAt: "1970-01-01T00:00:00.000Z",
                activeSessionCount: 1,
                configuredInstanceCount: 1,
                eventCursor: 1,
                transport: "ipc",
              }),
            );
          });
        });
        yield* Scope.addFinalizer(
          fixtureScope,
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                blueServer.closeAllConnections();
                blueServer.close(() => resolve());
              }),
          ),
        );
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              blueServer.once("error", reject);
              blueServer.listen(blueSocketPath, resolve);
            }),
        );

        const realKill = process.kill.bind(process);
        vi.spyOn(process, "kill").mockImplementation(((
          pid: number,
          signal?: NodeJS.Signals | 0,
        ) => {
          if (pid === bluePid && signal === 0) return true;
          return realKill(pid, signal as NodeJS.Signals);
        }) as typeof process.kill);

        // Uncertain drain POST on manager 1 reserves compatibility failure and does not replay on retry.
        yield* Effect.gen(function* () {
          const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
          const firstExit = yield* manager.ensureRunning.pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(firstExit));
          assert.equal(drainCalls, 1);
          const secondExit = yield* manager.ensureRunning.pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(secondExit));
          assert.equal(drainCalls, 1);
        }).pipe(Effect.provide(makeManagerLayer(baseDir, markerPath, backendEntryPath)));

        // Fresh desktop process sees draining: true, writes draining files cleanly, and spawns green.
        failDrain = false;
        const guardedSpawner: TestProcessSpawner = {
          ...spawner,
          spawn: (command) =>
            Effect.gen(function* () {
              if (command._tag !== "StandardCommand") {
                return yield* Effect.die(new FakeProviderDaemonError({ cause: "std cmd" }));
              }
              const fd3 = command.options.additionalFds?.fd3;
              if (fd3?.type !== "input" || !fd3.stream) {
                return yield* Effect.die(new FakeProviderDaemonError({ cause: "fd3" }));
              }
              const bootstrap = yield* Schema.decodeUnknownEffect(
                Schema.fromJsonString(ProviderDaemonBootstrap),
              )(yield* fd3.stream.pipe(Stream.decodeText(), Stream.mkString)).pipe(Effect.orDie);
              assert.deepEqual(bootstrap.drainingDaemonIds, [blueDaemonId]);
              const greenServer = http.createServer((request, response) => {
                response.writeHead(200, { "content-type": "application/json" });
                if (request.url === PROVIDER_DAEMON_LEASES_PATH) {
                  response.end(
                    encodeProviderDaemonLeaseResponseJson({
                      leaseId: "lease-green-crash-0000000000000",
                      token: TEST_LEASE_TOKEN,
                      capabilities: ["health", "events", "rpc"],
                      issuedAt: "1970-01-01T00:00:00.000Z",
                    }),
                  );
                  return;
                }
                response.end(
                  encodeProviderDaemonStartupReadinessJson({
                    readinessProtocol: 1,
                    journalState: "ready",
                    ok: true,
                    mode: "provider-daemon",
                    daemonId: bootstrap.daemonId,
                    dataProfile: "production",
                    dataProfileId: dataProfileIdentity("production", baseDir),
                    pid: 2_456_790,
                    ppid: process.pid,
                    version: "0.0.0-test",
                    protocolVersion: 1,
                    runtimeBuildId: greenBuildId,
                    startedAt: "1970-01-01T00:00:00.000Z",
                    transport: "ipc",
                  }),
                );
              });
              yield* Scope.addFinalizer(
                fixtureScope,
                Effect.promise(
                  () =>
                    new Promise<void>((resolve) => {
                      greenServer.closeAllConnections();
                      greenServer.close(() => resolve());
                    }),
                ),
              );
              yield* Effect.promise(
                () =>
                  new Promise<void>((resolve, reject) => {
                    greenServer.once("error", reject);
                    greenServer.listen(bootstrap.socketPath!, resolve);
                  }),
              );
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(2_456_790),
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                exitCode: Effect.never,
                isRunning: Effect.succeed(true),
                kill: () => Effect.void,
                stdin: Sink.drain,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              });
            }),
        };

        yield* Effect.gen(function* () {
          const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
          const greenEndpoint = yield* manager.ensureRunning;
          assert.notEqual(greenEndpoint.daemonId, blueDaemonId);
          assert.equal(drainCalls, 2);
          const drainingConfigs = yield* manager.currentDrainingConfigs!;
          assert.equal(drainingConfigs.length, 1);
          assert.equal(drainingConfigs[0]?.daemonId, blueDaemonId);
        }).pipe(
          Effect.provide(
            makeManagerLayer(baseDir, markerPath, backendEntryPath, undefined, {
              fileSystem,
              spawner: guardedSpawner,
            }),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  posixDrain(
    "spawns exactly one replacement daemon when Restart confirms exit after a failed drain",
    () =>
      Effect.gen(function* () {
        const scenario = yield* setupFailedDrainScenario({
          prefix: "cafe-drain-fail-restart-",
          confirmExitOnForceStop: true,
        });
        yield* Effect.gen(function* () {
          const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
          const initial = yield* manager.ensureRunning.pipe(Effect.exit);
          const recoveryId = startupRecoveryId(initial);
          assert.deepEqual(scenario.counts(), { drainCalls: 1, forceCalls: 0, spawns: 0 });

          const endpoint = yield* manager.restartForStartup!(recoveryId);
          assert.notEqual(endpoint.daemonId, scenario.blueDaemonId);
          assert.deepEqual(scenario.counts(), { drainCalls: 1, forceCalls: 1, spawns: 1 });

          // Subsequent ensureRunning reuses the running replacement without spawning again.
          const reused = yield* manager.ensureRunning;
          assert.equal(reused.daemonId, endpoint.daemonId);
          assert.deepEqual(scenario.counts(), { drainCalls: 1, forceCalls: 1, spawns: 1 });
        }).pipe(Effect.provide(scenario.layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  posixDrain("refuses spawn when Restart cannot confirm old daemon exit after a failed drain", () =>
    Effect.gen(function* () {
      const scenario = yield* setupFailedDrainScenario({
        prefix: "cafe-drain-fail-unconfirmed-",
        confirmExitOnForceStop: false,
      });
      yield* Effect.gen(function* () {
        const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
        const initial = yield* manager.ensureRunning.pipe(Effect.exit);
        const recoveryId = startupRecoveryId(initial);
        assert.deepEqual(scenario.counts(), { drainCalls: 1, forceCalls: 0, spawns: 0 });

        const restarted = yield* manager.restartForStartup!(recoveryId).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(restarted));
        assert.deepEqual(scenario.counts(), { drainCalls: 1, forceCalls: 1, spawns: 0 });

        const retried = yield* manager.ensureRunning.pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(retried));
        assert.deepEqual(scenario.counts(), { drainCalls: 1, forceCalls: 1, spawns: 0 });
      }).pipe(Effect.provide(scenario.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  posixDrain(
    "refuses spawn and never sends a second drain on plain Retry while old daemon is alive after a failed drain",
    () =>
      Effect.gen(function* () {
        const scenario = yield* setupFailedDrainScenario({
          prefix: "cafe-drain-fail-retry-",
          confirmExitOnForceStop: true,
        });
        yield* Effect.gen(function* () {
          const manager = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
          const initial = yield* manager.ensureRunning.pipe(Effect.exit);
          const recoveryId = startupRecoveryId(initial);
          assert.deepEqual(scenario.counts(), { drainCalls: 1, forceCalls: 0, spawns: 0 });

          const retried = yield* manager.ensureRunning.pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(retried));
          assert.equal(startupRecoveryId(retried), recoveryId);
          assert.deepEqual(scenario.counts(), { drainCalls: 1, forceCalls: 0, spawns: 0 });
        }).pipe(Effect.provide(scenario.layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
