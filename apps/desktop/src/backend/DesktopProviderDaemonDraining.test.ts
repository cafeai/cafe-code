// @effect-diagnostics nodeBuiltinImport:off
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as path from "node:path";

import {
  PROVIDER_DAEMON_DRAIN_PATH,
  PROVIDER_DAEMON_HEALTH_PATH,
  PROVIDER_DAEMON_LEASES_PATH,
  PROVIDER_DAEMON_RETIRE_PATH,
  ProviderDaemonDrainRequest,
  ProviderDaemonDrainResponse,
  ProviderDaemonHealth,
  ProviderDaemonLeaseResponse,
  ProviderDaemonMarker,
  ProviderDaemonRetirementRequest,
  ProviderDaemonRetirementResponse,
  type ProviderDaemonClientConfig,
  type ProviderDaemonHealth as ProviderDaemonHealthValue,
  type ProviderDaemonMarker as ProviderDaemonMarkerValue,
} from "@cafecode/contracts";
import { dataProfileIdentity } from "@cafecode/shared/dataProfileIdentity";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import {
  MAX_DRAINING_PROVIDER_DAEMONS,
  ProviderDaemonDrainError,
  discoverDrainingProviderDaemons,
  drainProviderDaemonForStartup,
  isAllowedProviderDaemonIpcSocketPath,
  providerDaemonDrainRequest,
  retireDrainingProviderDaemons,
  verifyDrainingDaemonUpdateReadiness,
} from "./DesktopProviderDaemonDraining.ts";
import { captureProviderDaemonStartupRetirementEvidence } from "./DesktopProviderDaemonRetirement.ts";

const TEST_TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

class DrainFixtureError extends Data.TaggedError("DrainFixtureError")<{
  readonly cause: unknown;
}> {
  override get message() {
    return this.cause instanceof Error
      ? `${this.cause.name}: ${this.cause.message}`
      : String(this.cause);
  }
}
const LEASE_TOKEN = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
const RUNTIME_BUILD_ID = "a".repeat(64);
const BLUE_DAEMON_ID = "1122334455667788";

const encodeMarkerJson = Schema.encodeSync(Schema.fromJsonString(ProviderDaemonMarker));
const encodeHealthJson = Schema.encodeSync(Schema.fromJsonString(ProviderDaemonHealth));
const encodeLeaseResponseJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderDaemonLeaseResponse),
);
const decodeDrainRequestJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderDaemonDrainRequest),
);
const encodeDrainResponseJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderDaemonDrainResponse),
);
const decodeRetirementRequestJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderDaemonRetirementRequest),
);
const encodeRetirementResponseJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderDaemonRetirementResponse),
);

function makeMarker(input: {
  readonly baseDir: string;
  readonly daemonId?: string;
  readonly socketPath: string;
  readonly credentialPath: string;
  readonly draining?: boolean;
}): ProviderDaemonMarkerValue {
  return {
    version: 2,
    mode: "provider-daemon",
    ...(input.daemonId === undefined ? {} : { daemonId: input.daemonId }),
    ...(input.draining === undefined ? {} : { draining: input.draining }),
    dataProfile: "production",
    dataProfileId: dataProfileIdentity("production", input.baseDir),
    protocolVersion: 1,
    pid: process.pid,
    ppid: process.ppid,
    transport: "ipc",
    httpBaseUrl: "http://provider-daemon.local",
    socketPath: input.socketPath,
    credentialPath: input.credentialPath,
    credentialEncrypted: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    appVersion: "0.2.5",
    runtimeBuildId: RUNTIME_BUILD_ID,
  };
}

function makeHealth(input: {
  readonly baseDir: string;
  readonly daemonId?: string;
  readonly drainProtocol?: 1;
  readonly retirementProtocol?: 1;
  readonly activeSessionCount?: number;
  readonly upstreamSupervisor?: ProviderDaemonHealthValue["upstreamSupervisor"];
}): ProviderDaemonHealthValue {
  return {
    ok: true,
    mode: "provider-daemon",
    ...(input.daemonId === undefined ? {} : { daemonId: input.daemonId }),
    dataProfile: "production",
    dataProfileId: dataProfileIdentity("production", input.baseDir),
    protocolVersion: 1,
    pid: process.pid,
    ppid: process.ppid,
    version: "0.2.5",
    runtimeBuildId: RUNTIME_BUILD_ID,
    ...(input.retirementProtocol === undefined
      ? {}
      : { retirementProtocol: input.retirementProtocol }),
    ...(input.drainProtocol === undefined ? {} : { drainProtocol: input.drainProtocol }),
    startedAt: "2026-01-01T00:00:00.000Z",
    activeSessionCount: input.activeSessionCount ?? 2,
    configuredInstanceCount: 1,
    eventCursor: 4,
    transport: "ipc",
    ...(input.upstreamSupervisor === undefined
      ? {}
      : { upstreamSupervisor: input.upstreamSupervisor }),
  };
}

const decryptPassthrough = async (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8");

describe("DesktopProviderDaemonDraining", () => {
  it("validates allowed IPC socket paths strictly within ipcDir", () => {
    const ipcDir = "/tmp/cafe/provider-daemon-ipc";
    assert.isTrue(isAllowedProviderDaemonIpcSocketPath(ipcDir, `${ipcDir}/provider-daemon.sock`));
    assert.isTrue(
      isAllowedProviderDaemonIpcSocketPath(ipcDir, `${ipcDir}/d-0123456789abcdef.sock`),
    );

    assert.isFalse(isAllowedProviderDaemonIpcSocketPath(ipcDir, undefined));
    assert.isFalse(isAllowedProviderDaemonIpcSocketPath(ipcDir, ""));
    assert.isFalse(isAllowedProviderDaemonIpcSocketPath(ipcDir, `${ipcDir}/d-xyz.sock`));
    assert.isFalse(
      isAllowedProviderDaemonIpcSocketPath(ipcDir, `${ipcDir}/../d-0123456789abcdef.sock`),
    );
    assert.isFalse(
      isAllowedProviderDaemonIpcSocketPath(ipcDir, `/tmp/other/d-0123456789abcdef.sock`),
    );
  });

  it("gates drain eligibility on drainProtocol, retirementProtocol, daemonId, and no supervisor", () => {
    const baseDir = "/tmp/cafe-drain-gate";
    const socketPath = `${baseDir}/provider-daemon-ipc/d-${BLUE_DAEMON_ID}.sock`;
    const credentialPath = `${baseDir}/provider-daemon-token.bin`;
    const marker = makeMarker({
      baseDir,
      daemonId: BLUE_DAEMON_ID,
      socketPath,
      credentialPath,
    });

    const valid = providerDaemonDrainRequest(
      marker,
      makeHealth({
        baseDir,
        daemonId: BLUE_DAEMON_ID,
        retirementProtocol: 1,
        drainProtocol: 1,
      }),
    );
    assert.isDefined(valid);
    assert.equal(valid?.daemonId, BLUE_DAEMON_ID);
    assert.match(valid!.nonce, /^[a-f0-9]{64}$/);

    // Missing drainProtocol fails closed.
    assert.isUndefined(
      providerDaemonDrainRequest(
        marker,
        makeHealth({
          baseDir,
          daemonId: BLUE_DAEMON_ID,
          retirementProtocol: 1,
        }),
      ),
    );

    // Missing retirementProtocol fails closed so undrainable quit/update is impossible.
    assert.isUndefined(
      providerDaemonDrainRequest(
        marker,
        makeHealth({
          baseDir,
          daemonId: BLUE_DAEMON_ID,
          drainProtocol: 1,
        }),
      ),
    );

    // Upstream supervisor disables draining.
    assert.isUndefined(
      providerDaemonDrainRequest(
        marker,
        makeHealth({
          baseDir,
          daemonId: BLUE_DAEMON_ID,
          retirementProtocol: 1,
          drainProtocol: 1,
          upstreamSupervisor: { configured: true, reachable: true },
        }),
      ),
    );

    // Impossible calendar date in startedAt fails schema check.
    assert.isUndefined(
      providerDaemonDrainRequest(marker, {
        ...makeHealth({
          baseDir,
          daemonId: BLUE_DAEMON_ID,
          retirementProtocol: 1,
          drainProtocol: 1,
        }),
        startedAt: "2026-02-30T00:00:00.000Z",
      }),
    );
  });

  // Only the POSIX manager drains over Unix sockets and checks the current
  // UID and mode bits. Keep the scoped socket name short enough for macOS.
  // The path and protocol checks above are independent of native support.
  const posixDrain = it.effect.skipIf(process.platform === "win32");

  posixDrain(
    "drains primary daemon into private 0700/0600 files, reuses leases, and preserves primary files on failure",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          directory: "/tmp",
          prefix: "cafe-drain-",
        });
        const ipcDir = `${baseDir}/ipc`;
        const drainingDir = `${baseDir}/draining`;
        const markerPath = `${baseDir}/provider-daemon.json`;
        const credentialPath = `${baseDir}/provider-daemon-token.bin`;
        const socketPath = `${ipcDir}/d-${BLUE_DAEMON_ID}.sock`;
        yield* Effect.promise(() => fs.mkdir(ipcDir, { recursive: true, mode: 0o700 }));

        const marker = makeMarker({
          baseDir,
          daemonId: BLUE_DAEMON_ID,
          socketPath,
          credentialPath,
        });
        yield* Effect.promise(async () => {
          await fs.writeFile(credentialPath, TEST_TOKEN, { mode: 0o600 });
          await fs.writeFile(markerPath, `${encodeMarkerJson(marker)}\n`, { mode: 0o600 });
        });

        let drainCount = 0;
        let leaseCount = 0;
        let retireCount = 0;
        let rejectDrain = false;
        let simulatedAlive = true;

        const server = http.createServer((request, response) => {
          const chunks: Buffer[] = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            const rawBody = Buffer.concat(chunks).toString("utf8");
            if (request.url === PROVIDER_DAEMON_DRAIN_PATH && request.method === "POST") {
              drainCount += 1;
              if (rejectDrain) {
                response.writeHead(500);
                response.end();
                return;
              }
              const req = decodeDrainRequestJson(rawBody);
              response.writeHead(200, { "content-type": "application/json" });
              response.end(encodeDrainResponseJson({ accepted: true, ...req }));
              return;
            }
            if (request.url === PROVIDER_DAEMON_HEALTH_PATH && request.method === "GET") {
              response.writeHead(200, { "content-type": "application/json" });
              response.end(
                encodeHealthJson(
                  makeHealth({
                    baseDir,
                    daemonId: BLUE_DAEMON_ID,
                    retirementProtocol: 1,
                    drainProtocol: 1,
                  }),
                ),
              );
              return;
            }
            if (request.url === PROVIDER_DAEMON_LEASES_PATH && request.method === "POST") {
              leaseCount += 1;
              response.writeHead(200, { "content-type": "application/json" });
              response.end(
                encodeLeaseResponseJson({
                  leaseId: `lease-00000000000000000000000000${leaseCount}`,
                  token: LEASE_TOKEN,
                  capabilities: ["health", "events", "rpc"],
                  issuedAt: "2026-01-01T00:00:00.000Z",
                }),
              );
              return;
            }
            if (request.url === PROVIDER_DAEMON_RETIRE_PATH && request.method === "POST") {
              retireCount += 1;
              const req = decodeRetirementRequestJson(rawBody);
              response.writeHead(200, { "content-type": "application/json" });
              response.once("finish", () => {
                simulatedAlive = false;
                void fs.rm(socketPath, { force: true });
              });
              response.end(encodeRetirementResponseJson({ accepted: true, ...req }));
              return;
            }
            response.writeHead(404);
            response.end();
          });
        });

        const scope = yield* Effect.scope;
        yield* Scope.addFinalizer(
          scope,
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
              }),
          ),
        );
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              server.once("error", reject);
              server.listen(socketPath, resolve);
            }),
        );

        const endpoint: ProviderDaemonClientConfig = {
          daemonId: BLUE_DAEMON_ID,
          httpBaseUrl: "http://provider-daemon.local",
          transport: "ipc",
          socketPath,
          token: TEST_TOKEN,
        };
        const controller = new AbortController();
        const evidence = yield* Effect.promise(() =>
          captureProviderDaemonStartupRetirementEvidence({
            endpoint,
            marker,
            markerPath,
            credentialPath,
            socketPath,
            signal: controller.signal,
            decryptCredential: decryptPassthrough,
          }),
        );
        const request = providerDaemonDrainRequest(
          marker,
          makeHealth({
            baseDir,
            daemonId: BLUE_DAEMON_ID,
            retirementProtocol: 1,
            drainProtocol: 1,
          }),
        )!;

        // Failure leaves primary recovery files intact.
        rejectDrain = true;
        const failed = yield* Effect.tryPromise({
          try: () =>
            drainProviderDaemonForStartup({
              endpoint,
              marker,
              request,
              evidence,
              markerPath,
              credentialPath,
              drainingDir,
              signal: controller.signal,
            }),
          catch: (cause) => new DrainFixtureError({ cause }),
        }).pipe(Effect.exit);
        assert.isTrue(failed._tag === "Failure");
        assert.isTrue(yield* fileSystem.exists(markerPath));
        assert.isTrue(yield* fileSystem.exists(credentialPath));

        // Successful drain persists 0700 dir and 0600 files without deleting primary files.
        rejectDrain = false;
        yield* Effect.promise(() =>
          drainProviderDaemonForStartup({
            endpoint,
            marker,
            request,
            evidence,
            markerPath,
            credentialPath,
            drainingDir,
            signal: controller.signal,
          }),
        );
        assert.equal(drainCount, 2);
        const dirStat = yield* Effect.promise(() => fs.lstat(drainingDir));
        const drainedMarkerStat = yield* Effect.promise(() =>
          fs.lstat(path.join(drainingDir, `${BLUE_DAEMON_ID}.json`)),
        );
        const drainedCredStat = yield* Effect.promise(() =>
          fs.lstat(path.join(drainingDir, `${BLUE_DAEMON_ID}.token.bin`)),
        );
        assert.equal(dirStat.mode & 0o777, 0o700);
        assert.equal(drainedMarkerStat.mode & 0o777, 0o600);
        assert.equal(drainedCredStat.mode & 0o777, 0o600);
        assert.isTrue(yield* fileSystem.exists(markerPath));

        // Discover mints one lease on first discovery and reuses it on repeat calls.
        const firstDiscovered = yield* Effect.promise(() =>
          discoverDrainingProviderDaemons(
            {
              drainingDir,
              ipcDir,
              expectedDataProfile: "production",
              expectedDataProfileId: dataProfileIdentity("production", baseDir),
              decryptCredential: decryptPassthrough,
            },
            { observeProcess: () => (simulatedAlive ? "present" : "exited") },
          ),
        );
        assert.equal(firstDiscovered.length, 1);
        assert.equal(leaseCount, 1);
        assert.equal(firstDiscovered[0]?.backendEndpoint.token, LEASE_TOKEN);
        // This legacy health fixture does not attest that it is draining.
        assert.isUndefined(firstDiscovered[0]?.backendEndpoint.drainingPid);

        const existingMap = new Map(firstDiscovered.map((entry) => [entry.daemonId, entry]));
        const secondDiscovered = yield* Effect.promise(() =>
          discoverDrainingProviderDaemons(
            {
              drainingDir,
              ipcDir,
              expectedDataProfile: "production",
              expectedDataProfileId: dataProfileIdentity("production", baseDir),
              existing: existingMap,
              decryptCredential: decryptPassthrough,
            },
            { observeProcess: () => (simulatedAlive ? "present" : "exited") },
          ),
        );
        assert.equal(secondDiscovered.length, 1);
        assert.equal(leaseCount, 1);

        // Read-only update readiness verifies without mutating or calling /retire.
        yield* Effect.promise(() =>
          verifyDrainingDaemonUpdateReadiness(
            {
              drainingDir,
              ipcDir,
              expectedDataProfile: "production",
              expectedDataProfileId: dataProfileIdentity("production", baseDir),
              decryptCredential: decryptPassthrough,
              signal: controller.signal,
            },
            { observeProcess: () => (simulatedAlive ? "present" : "exited") },
          ),
        );
        assert.equal(retireCount, 0);

        // Retire cooperatively and clean draining files only after ESRCH.
        yield* Effect.promise(() =>
          retireDrainingProviderDaemons(
            {
              drainingDir,
              ipcDir,
              expectedDataProfile: "production",
              expectedDataProfileId: dataProfileIdentity("production", baseDir),
              decryptCredential: decryptPassthrough,
              signal: controller.signal,
            },
            { observeProcess: () => (simulatedAlive ? "present" : "exited") },
          ),
        );
        assert.equal(retireCount, 1);
        assert.isFalse(simulatedAlive);
        assert.isFalse(yield* fileSystem.exists(path.join(drainingDir, `${BLUE_DAEMON_ID}.json`)));
        assert.isFalse(
          yield* fileSystem.exists(path.join(drainingDir, `${BLUE_DAEMON_ID}.token.bin`)),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  posixDrain("cleans exited draining pairs and enforces bounds", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cafe-drain-clean-" });
      const ipcDir = `${baseDir}/ipc`;
      const drainingDir = `${baseDir}/draining`;
      yield* Effect.promise(() => fs.mkdir(drainingDir, { recursive: true, mode: 0o700 }));

      // Create > MAX_DRAINING_PROVIDER_DAEMONS exited markers to verify ESRCH cleanup + cap.
      for (let idx = 0; idx < MAX_DRAINING_PROVIDER_DAEMONS + 2; idx += 1) {
        const daemonId = idx.toString(16).padStart(16, "0");
        const credentialPath = path.join(drainingDir, `${daemonId}.token.bin`);
        const markerPath = path.join(drainingDir, `${daemonId}.json`);
        const marker = makeMarker({
          baseDir,
          daemonId,
          draining: true,
          socketPath: `${ipcDir}/d-${daemonId}.sock`,
          credentialPath,
        });
        yield* Effect.promise(async () => {
          await fs.writeFile(credentialPath, TEST_TOKEN, { mode: 0o600 });
          await fs.writeFile(markerPath, `${encodeMarkerJson(marker)}\n`, { mode: 0o600 });
        });
      }

      const discovered = yield* Effect.promise(() =>
        discoverDrainingProviderDaemons(
          {
            drainingDir,
            ipcDir,
            expectedDataProfile: "production",
            expectedDataProfileId: dataProfileIdentity("production", baseDir),
            decryptCredential: decryptPassthrough,
          },
          { observeProcess: () => "exited" },
        ),
      );
      assert.equal(discovered.length, 0);
      assert.deepEqual(yield* Effect.promise(() => fs.readdir(drainingDir)), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a draining directory without verified private POSIX ownership", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cafe-drain-mode-" });
      const ipcDir = path.join(baseDir, "ipc");
      const drainingDir = path.join(baseDir, "draining");
      yield* fileSystem.makeDirectory(drainingDir);
      // A group-readable directory fails on POSIX. On Windows, the real
      // directory exists but no POSIX UID is available to verify ownership.
      // Both must fail before an empty directory can be treated as safe.
      if (process.platform !== "win32") yield* fileSystem.chmod(drainingDir, 0o750);
      const badDirResult = yield* Effect.tryPromise({
        try: () =>
          discoverDrainingProviderDaemons({
            drainingDir,
            ipcDir,
            expectedDataProfile: "production",
            expectedDataProfileId: dataProfileIdentity("production", baseDir),
            decryptCredential: decryptPassthrough,
          }),
        catch: (cause) => new DrainFixtureError({ cause }),
      }).pipe(Effect.exit);
      assert.isTrue(badDirResult._tag === "Failure");
      if (badDirResult._tag === "Failure") {
        assert.match(String(badDirResult.cause), /ProviderDaemonDrainError/);
      }
      // Also confirm ProviderDaemonDrainError message has no sensitive fields.
      assert.isFalse(new ProviderDaemonDrainError().message.includes(drainingDir));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
