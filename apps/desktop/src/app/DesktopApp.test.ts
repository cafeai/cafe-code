import type { ProviderDaemonClientConfig, ProviderDaemonLiveness } from "@cafecode/contracts";
import * as NetService from "@cafecode/shared/Net";
import { SourceDebugBuildError } from "@cafecode/shared/sourceDebugBuild";
import { assert, describe, it } from "@effect/vitest";
// Native fixture boundary: exercise actual filesystem and host-path identity semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as path from "node:path";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import type { DesktopBackendManagerShape } from "../backend/DesktopBackendManager.ts";
import type {
  DesktopProviderDaemonManagerShape,
  DesktopProviderDaemonSnapshot,
} from "../backend/DesktopProviderDaemonManager.ts";
import * as DesktopProviderDaemonManager from "../backend/DesktopProviderDaemonManager.ts";
import {
  ensureProviderDaemonWithStartupRecovery,
  fatalStartupCause,
  resolveDesktopBackendPort,
  resolveDesktopBackendHttpsPort,
  runProviderDaemonHealthWatchdog,
  runDesktopStartupUntilShutdown,
  startBackendAfterProviderDaemonReady,
  verifyDesktopSourceBuilds,
} from "./DesktopApp.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopState from "./DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopStartupWindow from "../window/DesktopStartupWindow.ts";

const endpoint: ProviderDaemonClientConfig = {
  httpBaseUrl: "http://provider-daemon.local",
  transport: "ipc",
  socketPath: "/tmp/cafe-provider-daemon-test.sock",
  token: "provider-daemon-test-token-000000000000000000000000",
  leaseId: "provider-daemon-test-lease-00000000000000000000",
};

const liveDaemon: ProviderDaemonLiveness = {
  ok: true,
  mode: "provider-daemon",
  pid: process.pid,
  ppid: process.ppid,
  version: "0.0.0-test",
  protocolVersion: 1,
  runtimeBuildId: "test-runtime-build",
  startedAt: "2026-01-01T00:00:00.000Z",
  transport: "ipc",
};

function daemonSnapshot(): DesktopProviderDaemonSnapshot {
  return {
    status: "running",
    pid: Option.some(process.pid),
    endpoint: Option.some(endpoint),
    adoptedExistingProcess: false,
    lastHealth: Option.none(),
    lastError: Option.some("connect ECONNREFUSED test socket"),
    markerPath: "/tmp/provider-daemon.json",
    credentialPath: "/tmp/provider-daemon-token.bin",
    runtimeBuildId: "test-runtime-build",
    lastEnsureRunningDurationMs: Option.none(),
    lastAdoptionDurationMs: Option.none(),
    lastSpawnDurationMs: Option.none(),
    lastHealthRefreshDurationMs: Option.none(),
    healthRefreshCount: 2,
    healthRefreshFailureCount: 2,
    recoveryCount: 0,
    lastRecoveryAt: Option.none(),
    lastRecoveryReason: Option.none(),
  };
}

/**
 * The first fenced recovery has definitely retired the old owner, but its new
 * child is not admitted yet. There is deliberately no active PID to observe.
 * Only another guarded ensure can reconcile the prepared replacement.
 */
function pendingWindowsRecoveryFixture(input?: {
  readonly healthyWhilePending?: boolean;
  readonly ensure?: () => Effect.Effect<ProviderDaemonClientConfig>;
}) {
  const actions: string[] = [];
  let retired = false;
  let probes = 0;
  let observations = 0;
  let ensureAttempts = 0;
  const providerDaemonManager: DesktopProviderDaemonManagerShape = {
    ensureRunning: Effect.suspend(() => {
      actions.push("ensure-prepared-owner");
      ensureAttempts += 1;
      if (input?.ensure) return input.ensure();
      // One infrastructure failure exercises the retry cooldown. No old
      // termination or original user input is replayed during either retry.
      return ensureAttempts === 1
        ? Effect.die(new Error("Prepared ownership observation unavailable"))
        : Effect.succeed(endpoint);
    }),
    recover: (_reason, expected) =>
      Effect.suspend(() => {
        assert.equal(expected, "retired-generation");
        assert.equal(retired, false, "the old recovery must never run twice");
        actions.push("recover-and-retire-owner");
        retired = true;
        return Effect.die(new Error("Replacement is prepared but not ready"));
      }),
    currentConfig: Effect.succeed(Option.none()),
    probeLiveness: Effect.sync(() => {
      probes += 1;
      return retired && input?.healthyWhilePending ? Option.some(liveDaemon) : Option.none();
    }),
    observeProcessOwnership: Effect.sync(() => {
      observations += 1;
      return retired
        ? { status: "unknown" as const }
        : { status: "exited" as const, ownershipId: "retired-generation" };
    }),
    refreshHealth: Effect.succeed(Option.none()),
    snapshot: Effect.sync(() =>
      retired
        ? { ...daemonSnapshot(), status: "error" as const, pid: Option.none() }
        : daemonSnapshot(),
    ),
    stop: Effect.die("pending recovery cannot use an unfenced stop"),
  };
  const backendManager: DesktopBackendManagerShape = {
    start: Effect.sync(() => {
      actions.push("start-backend");
    }),
    stop: () =>
      Effect.sync(() => {
        actions.push("stop-backend");
      }),
    currentConfig: Effect.succeed(Option.none()),
    snapshot: Effect.succeed({
      desiredRunning: true,
      ready: false,
      activePid: Option.none(),
      restartAttempt: 0,
      restartScheduled: false,
    }),
  };
  return {
    actions,
    providerDaemonManager,
    backendManager,
    probes: () => probes,
    observations: () => observations,
  };
}

function portProbeFixture(available: (port: number, host: string) => boolean) {
  const probes: Array<{ port: number; host: string }> = [];
  const service: NetService.NetServiceShape = {
    canListenOnHost: (port, host) =>
      Effect.sync(() => {
        probes.push({ port, host });
        return available(port, host);
      }),
    isPortAvailableOnLoopback: () =>
      Effect.die("desktop port policy must probe every existing host"),
    reserveLoopbackPort: () => Effect.die("configured port must not be substituted"),
    findAvailablePort: () => Effect.die("desktop port policy owns its bounded scan"),
  };
  return { probes, service };
}

/**
 * Exercise the real startup decision loop without acquiring any native daemon
 * authority. Unrelated Electron APIs are tripwires; the two control paths are
 * separately observable so Retry or Cancel cannot accidentally become Stop.
 */
function startupRecoveryFixture(input: {
  readonly ensureRunning: Effect.Effect<ProviderDaemonClientConfig>;
  readonly restartForStartup?: Effect.Effect<ProviderDaemonClientConfig>;
  readonly showMessageBox: ElectronDialog.ElectronDialogShape["showMessageBox"];
}) {
  return Effect.gen(function* () {
    const quitting = yield* Ref.make(false);
    const backendReady = yield* Ref.make(false);
    const mainWindowCreated = yield* Ref.make(false);
    const shutdown = yield* DesktopLifecycle.DesktopShutdown;
    const actions: string[] = [];
    const dialogs: Array<Parameters<ElectronDialog.ElectronDialogShape["showMessageBox"]>[0]> = [];
    const unexpected = () => Effect.die("startup recovery invoked an unrelated Electron API");
    const restartForStartup = input.restartForStartup;
    const manager: DesktopProviderDaemonManagerShape = {
      ensureRunning: Effect.suspend(() => {
        actions.push("ensure");
        return input.ensureRunning;
      }),
      cancelStartupRecovery: (expectedRecoveryId) =>
        Effect.sync(() => {
          assert.equal(expectedRecoveryId, "synthetic-startup-owner");
          actions.push("cancel-native");
        }),
      ...(restartForStartup === undefined
        ? {}
        : {
            restartForStartup: (expectedRecoveryId) =>
              Effect.suspend(() => {
                assert.equal(expectedRecoveryId, "synthetic-startup-owner");
                actions.push("restart");
                return restartForStartup;
              }),
          }),
      recover: () =>
        Effect.sync(() => {
          actions.push("recover");
          return endpoint;
        }),
      currentConfig: Effect.succeed(Option.none()),
      probeLiveness: Effect.succeed(Option.none()),
      refreshHealth: Effect.succeed(Option.none()),
      snapshot: Effect.sync(daemonSnapshot),
      stop: Effect.sync(() => {
        actions.push("stop");
      }),
    };
    const app: ElectronApp.ElectronAppShape = {
      metadata: unexpected(),
      name: unexpected(),
      whenReady: unexpected(),
      // The shutdown waiter can wake here. The decision loop must still
      // deliver the ordinary Quit before its own cancellation completes.
      quit: Effect.yieldNow.pipe(
        Effect.andThen(Effect.sync(() => actions.push("quit"))),
        Effect.asVoid,
      ),
      exit: unexpected,
      requestSingleInstanceLock: unexpected(),
      relaunch: unexpected,
      setPath: unexpected,
      setName: unexpected,
      setAboutPanelOptions: unexpected,
      setAppUserModelId: unexpected,
      setDesktopName: unexpected,
      setDockIcon: unexpected,
      appendCommandLineSwitch: unexpected,
      on: unexpected,
    };
    const run = ensureProviderDaemonWithStartupRecovery.pipe(
      Effect.provideService(DesktopProviderDaemonManager.DesktopProviderDaemonManager, manager),
      Effect.provideService(DesktopState.DesktopState, {
        quitting,
        backendReady,
        mainWindowCreated,
      }),
      Effect.provideService(ElectronApp.ElectronApp, app),
      Effect.provideService(DesktopLifecycle.DesktopShutdown, shutdown),
      Effect.provideService(ElectronDialog.ElectronDialog, {
        pickFolder: unexpected,
        confirm: unexpected,
        showMessageBox: (options) =>
          Effect.suspend(() => {
            actions.push("dialog");
            dialogs.push(options);
            return input.showMessageBox(options);
          }),
        showErrorBox: unexpected,
      }),
      Effect.provideService(DesktopStartupWindow.DesktopStartupWindow, {
        begin: unexpected(),
        update: unexpected,
        close: Effect.sync(() => {
          actions.push("close-startup");
        }),
      }),
    );
    return { run, actions, dialogs, quitting, shutdown };
  });
}

describe("DesktopApp source-build startup admission", () => {
  const environment = {
    dataProfile: "debug" as const,
    isPackaged: false,
    appRoot: path.resolve("desktop-source-build-fixture"),
    path,
  };

  it.effect(
    "executes the source receipt check before admitting daemon and backend continuations",
    () =>
      Effect.gen(function* () {
        const actions: string[] = [];
        const admission = verifyDesktopSourceBuilds(environment, (directory) => {
          assert.equal(directory, path.join(environment.appRoot, "apps", "desktop"));
          actions.push("verify");
        });
        assert.deepEqual(actions, [], "constructing the effect does not perform profile IO");
        yield* admission.pipe(
          Effect.andThen(Effect.sync(() => actions.push("daemon"))),
          Effect.andThen(Effect.sync(() => actions.push("backend"))),
        );
        assert.deepEqual(actions, ["verify", "daemon", "backend"]);
      }),
  );

  it.effect(
    "refuses a thrown source check before either continuation with only the fixed safe error",
    () =>
      Effect.gen(function* () {
        const actions: string[] = [];
        const error = yield* verifyDesktopSourceBuilds(environment, () => {
          actions.push("verify");
          throw new Error("private fixture path and diagnostic sentinel");
        }).pipe(
          Effect.andThen(Effect.sync(() => actions.push("daemon"))),
          Effect.andThen(Effect.sync(() => actions.push("backend"))),
          Effect.flip,
        );
        assert.deepEqual(actions, ["verify"]);
        assert.instanceOf(error, SourceDebugBuildError);
        assert.equal(error.message, new SourceDebugBuildError().message);
        assert.equal(error.message.includes("private fixture"), false);
        assert.equal(error.cause, undefined);
      }),
  );

  for (const input of [
    { dataProfile: "production" as const, isPackaged: true },
    { dataProfile: "production" as const, isPackaged: false },
    { dataProfile: "debug" as const, isPackaged: true },
  ]) {
    it.effect(
      `does not inspect source receipts for ${input.dataProfile} packaged=${input.isPackaged}`,
      () =>
        Effect.gen(function* () {
          let verified = false;
          let continued = false;
          yield* verifyDesktopSourceBuilds({ ...environment, ...input }, () => {
            verified = true;
            throw new Error("source verifier must remain uncalled");
          }).pipe(
            Effect.andThen(
              Effect.sync(() => {
                continued = true;
              }),
            ),
          );
          assert.equal(verified, false);
          assert.equal(continued, true);
        }),
    );
  }
});

describe("DesktopApp backend listener selection", () => {
  for (const order of [
    ["debug", "production"],
    ["production", "debug"],
  ] as const) {
    it.effect(`keeps independent preferred listeners when ${order.join(" then ")} starts`, () =>
      Effect.gen(function* () {
        const occupied = new Set<number>();
        const selected: Partial<Record<"production" | "debug", number>> = {};
        const fixture = portProbeFixture((port) => !occupied.has(port));
        for (const profile of order) {
          const result = yield* resolveDesktopBackendPort(Option.none(), profile).pipe(
            Effect.provideService(NetService.NetService, fixture.service),
          );
          assert.equal(result.selectedByScan, true);
          selected[profile] = result.port;
          occupied.add(result.port);
        }
        assert.equal(selected.production, 3773);
        assert.equal(selected.debug, 13773);
        assert.deepEqual(
          fixture.probes,
          order.flatMap((profile) =>
            ["127.0.0.1", "0.0.0.0", "::"].map((host) => ({
              port: profile === "debug" ? 13773 : 3773,
              host,
            })),
          ),
        );
      }),
    );
  }

  for (const profile of ["production", "debug"] as const) {
    const preferred = profile === "debug" ? 13773 : 3773;
    it.effect(`scans only upward from the ${profile} preference when that port is occupied`, () =>
      Effect.gen(function* () {
        const fixture = portProbeFixture((port) => port !== preferred);
        const result = yield* resolveDesktopBackendPort(Option.none(), profile).pipe(
          Effect.provideService(NetService.NetService, fixture.service),
        );
        assert.deepEqual(result, { port: preferred + 1, selectedByScan: true });
        assert.deepEqual(fixture.probes, [
          { port: preferred, host: "127.0.0.1" },
          { port: preferred + 1, host: "127.0.0.1" },
          { port: preferred + 1, host: "0.0.0.0" },
          { port: preferred + 1, host: "::" },
        ]);
      }),
    );

    it.effect(
      `retains an explicit ${profile} HTTP override without substituting its preferred port`,
      () =>
        Effect.gen(function* () {
          // An explicitly selected release-range port is still deliberate user
          // intent for Debug; only automatic preferences are profile-separated.
          const fixture = portProbeFixture(() => true);
          const result = yield* resolveDesktopBackendPort(Option.some(3773), profile).pipe(
            Effect.provideService(NetService.NetService, fixture.service),
          );
          assert.deepEqual(result, { port: 3773, selectedByScan: false });
          assert.deepEqual(fixture.probes, [
            { port: 3773, host: "127.0.0.1" },
            { port: 3773, host: "0.0.0.0" },
            { port: 3773, host: "::" },
          ]);
        }),
    );

    for (const occupiedHost of ["127.0.0.1", "0.0.0.0", "::"] as const) {
      it.effect(
        `refuses an explicit ${profile} collision on ${occupiedHost} without fallback or startup`,
        () =>
          Effect.gen(function* () {
            const fixture = portProbeFixture((_port, host) => host !== occupiedHost);
            let startups = 0;
            const error = yield* resolveDesktopBackendPort(Option.some(4888), profile).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  startups += 1;
                }),
              ),
              Effect.flip,
              Effect.provideService(NetService.NetService, fixture.service),
            );
            assert.equal(error._tag, "DesktopBackendPortUnavailableError");
            assert.equal(error.startPort, 4888);
            assert.equal(error.maxPort, 4888);
            assert.equal(startups, 0);
            assert.equal(
              fixture.probes.every(({ port }) => port === 4888),
              true,
            );
            assert.equal(fixture.probes.at(-1)?.host, occupiedHost);
          }),
      );
    }

    it.effect(`retains ${profile} HTTPS offset and upward fallback with the same host probes`, () =>
      Effect.gen(function* () {
        const fixture = portProbeFixture((port) => port !== preferred + 2);
        const port = yield* resolveDesktopBackendHttpsPort(preferred, profile).pipe(
          Effect.provideService(NetService.NetService, fixture.service),
        );
        assert.equal(port, preferred + 3);
        assert.deepEqual(fixture.probes, [
          { port: preferred + 2, host: "127.0.0.1" },
          { port: preferred + 3, host: "127.0.0.1" },
          { port: preferred + 3, host: "0.0.0.0" },
          { port: preferred + 3, host: "::" },
        ]);
      }),
    );

    it.effect(
      `uses the ${profile} HTTPS base if a high explicit HTTP port cannot retain its offset`,
      () =>
        Effect.gen(function* () {
          const fixture = portProbeFixture(() => true);
          const port = yield* resolveDesktopBackendHttpsPort(65_535, profile).pipe(
            Effect.provideService(NetService.NetService, fixture.service),
          );
          assert.equal(port, preferred + 2);
          assert.deepEqual(fixture.probes, [
            { port: preferred + 2, host: "127.0.0.1" },
            { port: preferred + 2, host: "0.0.0.0" },
            { port: preferred + 2, host: "::" },
          ]);
        }),
    );
  }

  it.effect("admits the exact configured port only after every existing host probe succeeds", () =>
    Effect.gen(function* () {
      const fixture = portProbeFixture(() => true);
      const selected = yield* resolveDesktopBackendPort(Option.some(4888), "production").pipe(
        Effect.provideService(NetService.NetService, fixture.service),
      );
      assert.deepEqual(selected, { port: 4888, selectedByScan: false });
      assert.deepEqual(fixture.probes, [
        { port: 4888, host: "127.0.0.1" },
        { port: 4888, host: "0.0.0.0" },
        { port: 4888, host: "::" },
      ]);
    }),
  );

  for (const occupiedHost of ["127.0.0.1", "0.0.0.0", "::"] as const) {
    it.effect(`refuses a configured collision on ${occupiedHost} before startup can proceed`, () =>
      Effect.gen(function* () {
        const fixture = portProbeFixture((_port, host) => host !== occupiedHost);
        let admittedStartup = 0;
        const error = yield* resolveDesktopBackendPort(Option.some(4888), "production").pipe(
          Effect.andThen(
            Effect.sync(() => {
              admittedStartup += 1;
            }),
          ),
          Effect.flip,
          Effect.provideService(NetService.NetService, fixture.service),
        );
        assert.equal(error._tag, "DesktopBackendPortUnavailableError");
        assert.equal(error.startPort, 4888);
        assert.equal(error.maxPort, 4888);
        assert.equal(admittedStartup, 0);
        assert.equal(
          fixture.probes.every(({ port }) => port === 4888),
          true,
        );
        assert.equal(fixture.probes.at(-1)?.host, occupiedHost);
      }),
    );
  }

  it.effect("retains the existing automatic scan instead of changing an explicit choice", () =>
    Effect.gen(function* () {
      const fixture = portProbeFixture((port) => port !== 3773);
      const selected = yield* resolveDesktopBackendPort(Option.none(), "production").pipe(
        Effect.provideService(NetService.NetService, fixture.service),
      );
      assert.deepEqual(selected, { port: 3774, selectedByScan: true });
      assert.deepEqual(fixture.probes, [
        { port: 3773, host: "127.0.0.1" },
        { port: 3774, host: "127.0.0.1" },
        { port: 3774, host: "0.0.0.0" },
        { port: 3774, host: "::" },
      ]);
    }),
  );
});

describe("DesktopApp provider daemon startup recovery", () => {
  const recoveryRequired = () =>
    Effect.die(
      new DesktopProviderDaemonManager.ProviderDaemonStartupRecoveryRequiredError({
        phase: "compatibility",
        recoveryId: "synthetic-startup-owner",
      }),
    );

  for (const choice of [
    { name: "Cancel", response: 0, supportsRestart: true },
    { name: "an unknown native response", response: 99, supportsRestart: true },
    { name: "an unoffered Restart response", response: 2, supportsRestart: false },
  ]) {
    it.effect(
      `keeps ${choice.name} non-destructive and completes Quit after requesting shutdown`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fixture = yield* startupRecoveryFixture({
              ensureRunning: recoveryRequired(),
              ...(choice.supportsRestart ? { restartForStartup: Effect.succeed(endpoint) } : {}),
              showMessageBox: () =>
                Effect.succeed({ response: choice.response, checkboxChecked: false }),
            });
            const result = yield* runDesktopStartupUntilShutdown({
              startup: fixture.run,
              awaitShutdown: fixture.shutdown.awaitRequest.pipe(
                Effect.tap(() => Effect.sync(() => fixture.actions.push("shutdown-observed"))),
              ),
            });
            assert.equal(result, "shutdown");
            assert.equal(yield* Ref.get(fixture.quitting), true);
            assert.deepStrictEqual(fixture.actions, [
              "ensure",
              "close-startup",
              "dialog",
              "cancel-native",
              "shutdown-observed",
              "quit",
            ]);
            assert.equal(fixture.dialogs[0]?.defaultId, 0);
            assert.equal(fixture.dialogs[0]?.cancelId, 0);
            assert.deepStrictEqual(
              fixture.dialogs[0]?.buttons,
              choice.supportsRestart
                ? ["Cancel", "Retry connection", "Restart daemon"]
                : ["Cancel", "Retry connection"],
            );
          }),
        ).pipe(Effect.provide(DesktopLifecycle.layerShutdown)),
    );
  }

  it.effect("retries only connection and returns the lease from the successful ensure", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const fixture = yield* startupRecoveryFixture({
        ensureRunning: Effect.suspend(() => {
          attempts += 1;
          return attempts === 1 ? recoveryRequired() : Effect.succeed(endpoint);
        }),
        restartForStartup: Effect.succeed(endpoint),
        showMessageBox: () => Effect.succeed({ response: 1, checkboxChecked: false }),
      });
      assert.strictEqual(yield* fixture.run, endpoint);
      assert.deepStrictEqual(fixture.actions, ["ensure", "close-startup", "dialog", "ensure"]);
      assert.equal(yield* Ref.get(fixture.quitting), false);
    }).pipe(Effect.provide(DesktopLifecycle.layerShutdown)),
  );

  for (const quitDuringDialog of [false, true]) {
    it.effect(
      quitDuringDialog
        ? "refuses a late Restart confirmation after native Quit retires startup"
        : "waits for explicit Restart confirmation before returning the replacement lease",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const entered = yield* Deferred.make<void>();
            const response = yield* Deferred.make<{
              readonly response: number;
              readonly checkboxChecked: boolean;
            }>();
            // Register retirement before admitting the dialog fiber. A failed
            // assertion cannot leave an owned pending confirmation behind.
            yield* Effect.addFinalizer(() =>
              Deferred.succeed(response, { response: 0, checkboxChecked: false }),
            );
            const replacement: ProviderDaemonClientConfig = {
              ...endpoint,
              token: "replacement-provider-token-000000000000000000000000",
              leaseId: "replacement-provider-lease-00000000000000000000",
            };
            const fixture = yield* startupRecoveryFixture({
              ensureRunning: recoveryRequired(),
              restartForStartup: Effect.succeed(replacement),
              showMessageBox: () =>
                Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(response))),
            });
            const attempt = yield* fixture.run.pipe(Effect.exit, Effect.forkScoped);
            yield* Deferred.await(entered);
            assert.deepStrictEqual(fixture.actions, ["ensure", "close-startup", "dialog"]);
            if (quitDuringDialog) yield* Ref.set(fixture.quitting, true);
            yield* Deferred.succeed(response, { response: 2, checkboxChecked: false });
            const result = yield* Fiber.join(attempt);
            if (quitDuringDialog) {
              assert.equal(result._tag, "Failure");
              if (result._tag === "Failure")
                assert.equal(Cause.hasInterruptsOnly(result.cause), true);
              assert.deepStrictEqual(fixture.actions, ["ensure", "close-startup", "dialog"]);
            } else {
              assert.equal(result._tag, "Success");
              if (result._tag === "Success") assert.strictEqual(result.value, replacement);
              assert.deepStrictEqual(fixture.actions, [
                "ensure",
                "close-startup",
                "dialog",
                "restart",
              ]);
              assert.equal(yield* Ref.get(fixture.quitting), false);
            }
          }),
        ).pipe(Effect.provide(DesktopLifecycle.layerShutdown)),
    );
  }

  for (const owner of ["current", "foreign"] as const) {
    it.effect(
      `routes Cancel after a failed ${owner}-owner Restart without retaining a foreign recovery identity`,
      () =>
        Effect.gen(function* () {
          let dialogs = 0;
          const fixture = yield* startupRecoveryFixture({
            ensureRunning: recoveryRequired(),
            // This is a received manager result at the dialog boundary, not
            // invented namespace/native proof. The real manager fixture owns
            // preservation of a current ID; this boundary owns its UI routing.
            restartForStartup: Effect.die(
              new DesktopProviderDaemonManager.ProviderDaemonStartupRecoveryRequiredError({
                phase: "namespace",
                ...(owner === "current" ? { recoveryId: "synthetic-startup-owner" } : {}),
              }),
            ),
            showMessageBox: () =>
              Effect.sync(() => ({ response: dialogs++ === 0 ? 2 : 0, checkboxChecked: false })),
          });
          const result = yield* runDesktopStartupUntilShutdown({
            startup: fixture.run,
            awaitShutdown: fixture.shutdown.awaitRequest.pipe(
              Effect.tap(() => Effect.sync(() => fixture.actions.push("shutdown-observed"))),
            ),
          });
          assert.equal(result, "shutdown");
          assert.equal(fixture.dialogs.length, 2);
          assert.deepStrictEqual(fixture.dialogs[0]?.buttons, [
            "Cancel",
            "Retry connection",
            "Restart daemon",
          ]);
          assert.deepStrictEqual(
            fixture.dialogs[1]?.buttons,
            owner === "current"
              ? ["Cancel", "Retry connection", "Restart daemon"]
              : ["Cancel", "Retry connection"],
          );
          assert.equal(fixture.dialogs[1]?.message, "The provider daemon could not be restarted.");
          assert.equal(fixture.dialogs[1]?.defaultId, 0);
          assert.equal(fixture.dialogs[1]?.cancelId, 0);
          // A current refusal retains the exact cancellation callback. An
          // ID-less foreign refusal must clear the old dialog identity rather
          // than fall back to it just to keep the Restart button available.
          assert.deepStrictEqual(fixture.actions, [
            "ensure",
            "close-startup",
            "dialog",
            "restart",
            "dialog",
            ...(owner === "current" ? ["cancel-native"] : []),
            "shutdown-observed",
            "quit",
          ]);
          assert.equal(yield* Ref.get(fixture.quitting), true);
        }).pipe(Effect.provide(DesktopLifecycle.layerShutdown)),
    );
  }

  for (const failure of [
    {
      name: "an unrelated exception with matching refusal prose",
      cause: () =>
        Cause.die(
          new Error("Existing provider daemon runtime build does not match this Cafe Code build."),
        ),
    },
    {
      name: "an untrusted tagged recovery lookalike",
      cause: () =>
        Cause.die({ _tag: "ProviderDaemonStartupRecoveryRequiredError", phase: "compatibility" }),
    },
    { name: "interruption", cause: () => Cause.interrupt(123) },
  ]) {
    it.effect(`passes ${failure.name} through without offering daemon controls`, () =>
      Effect.gen(function* () {
        const original = failure.cause();
        const fixture = yield* startupRecoveryFixture({
          ensureRunning: Effect.failCause(original),
          restartForStartup: Effect.succeed(endpoint),
          showMessageBox: () => Effect.die("unrelated failure must not offer startup recovery"),
        });
        const result = yield* fixture.run.pipe(Effect.exit);
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") assert.deepStrictEqual(result.cause, original);
        assert.deepStrictEqual(fixture.actions, ["ensure"]);
        assert.equal(yield* Ref.get(fixture.quitting), false);
      }).pipe(Effect.provide(DesktopLifecycle.layerShutdown)),
    );
  }
});

describe("DesktopApp provider daemon bootstrap credentials", () => {
  it.effect("delivers fatal Quit even after its shutdown request wakes startup cancellation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const shutdown = yield* DesktopLifecycle.DesktopShutdown;
        const quitting = yield* Ref.make(false);
        const backendReady = yield* Ref.make(false);
        const mainWindowCreated = yield* Ref.make(false);
        const actions: string[] = [];
        const unexpected = () => Effect.die("fatal startup must not invoke other app APIs");
        const app: ElectronApp.ElectronAppShape = {
          metadata: unexpected(),
          name: unexpected(),
          whenReady: unexpected(),
          // Yield after the request so the competing branch actually wakes
          // and interrupts the fatal handler before the Quit is delivered.
          quit: Effect.yieldNow.pipe(
            Effect.andThen(Effect.sync(() => actions.push("quit"))),
            Effect.asVoid,
          ),
          exit: unexpected,
          requestSingleInstanceLock: unexpected(),
          relaunch: unexpected,
          setPath: unexpected,
          setName: unexpected,
          setAboutPanelOptions: unexpected,
          setAppUserModelId: unexpected,
          setDesktopName: unexpected,
          setDockIcon: unexpected,
          appendCommandLineSwitch: unexpected,
          on: unexpected,
        };
        const result = yield* runDesktopStartupUntilShutdown({
          startup: fatalStartupCause(
            "provider daemon",
            Cause.die(new Error("synthetic readiness failure")),
          ),
          awaitShutdown: shutdown.awaitRequest.pipe(
            Effect.tap(() => Effect.sync(() => actions.push("shutdown-observed"))),
          ),
        }).pipe(
          Effect.provideService(DesktopState.DesktopState, {
            backendReady,
            mainWindowCreated,
            quitting,
          }),
          Effect.provideService(ElectronApp.ElectronApp, app),
          Effect.provideService(ElectronDialog.ElectronDialog, {
            pickFolder: unexpected,
            confirm: unexpected,
            showMessageBox: unexpected,
            showErrorBox: (title) =>
              Effect.sync(() => {
                assert.equal(title, "Cafe Code failed to start");
                actions.push("fatal-dialog");
              }),
          }),
          Effect.provideService(DesktopStartupWindow.DesktopStartupWindow, {
            begin: unexpected(),
            update: unexpected,
            close: Effect.sync(() => {
              actions.push("close-startup");
            }),
          }),
        );
        assert.equal(result, "shutdown");
        assert.deepStrictEqual(actions, [
          "close-startup",
          "fatal-dialog",
          "shutdown-observed",
          "quit",
        ]);
        assert.equal(yield* Ref.get(quitting), true);
      }),
    ).pipe(Effect.provide(DesktopLifecycle.layerShutdown)),
  );

  it.effect("passes user cancellation through without fatal UI or a new Quit request", () =>
    Effect.gen(function* () {
      // Any access to these tripwire service fields becomes a defect, which
      // the exact interruption-only assertion below must reject. Cancellation
      // must not show fatal UI or deliver a second native Quit.
      const unusedService = <A>(name: string): A =>
        new Proxy(
          {},
          {
            get: () => {
              throw new Error(`Cancellation accessed ${name}`);
            },
          },
        ) as A;
      const result = yield* fatalStartupCause("provider daemon", Cause.interrupt(123)).pipe(
        Effect.provideService(
          DesktopState.DesktopState,
          unusedService<DesktopState.DesktopStateShape>("state"),
        ),
        Effect.provideService(
          ElectronApp.ElectronApp,
          unusedService<ElectronApp.ElectronAppShape>("app"),
        ),
        Effect.provideService(
          ElectronDialog.ElectronDialog,
          unusedService<ElectronDialog.ElectronDialogShape>("dialog"),
        ),
        Effect.exit,
      );
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") assert.equal(Cause.hasInterruptsOnly(result.cause), true);
    }).pipe(Effect.provide(DesktopLifecycle.layerShutdown)),
  );

  it.effect("cancels startup readiness on Quit without starting a backend", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const quitting = yield* Ref.make(false);
        const shutdown = yield* Deferred.make<void>();
        const ready = yield* Deferred.make<ProviderDaemonClientConfig>();
        const cancelled = yield* Deferred.make<void>();
        let starts = 0;
        const run = yield* runDesktopStartupUntilShutdown({
          startup: startBackendAfterProviderDaemonReady({
            providerDaemonReady: Deferred.await(ready).pipe(
              Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
            ),
            startBackend: Effect.sync(() => {
              starts += 1;
            }),
            quitting,
          }),
          awaitShutdown: Deferred.await(shutdown),
        }).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Ref.set(quitting, true);
        yield* Deferred.succeed(shutdown, undefined);
        assert.equal(yield* Fiber.join(run), "shutdown");
        yield* Deferred.await(cancelled);
        yield* Deferred.succeed(ready, endpoint);
        assert.equal(starts, 0);
      }),
    ),
  );

  it.effect(
    "starts the backend only with the final lease after a failed provisional daemon attempt",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const quitting = yield* Ref.make(false);
          const finalReady = yield* Deferred.make<ProviderDaemonClientConfig>();
          // Model the real manager's publication order: attempt A exposes a root
          // endpoint, fails, and attempt B exposes a different root on the same
          // socket before its final authenticated lease becomes available.
          const firstRoot = { ...endpoint, token: "first-attempt-root-token", leaseId: undefined };
          const secondRoot = {
            ...endpoint,
            token: "second-attempt-root-token",
            leaseId: undefined,
          };
          const currentConfig = yield* Ref.make<ProviderDaemonClientConfig>(firstRoot);
          const bootstraps: ProviderDaemonClientConfig[] = [];
          const backendStart = Ref.get(currentConfig).pipe(
            Effect.tap((config) =>
              Effect.sync(() => {
                bootstraps.push(config);
              }),
            ),
            Effect.asVoid,
          );
          const startup = yield* startBackendAfterProviderDaemonReady({
            providerDaemonReady: Deferred.await(finalReady),
            startBackend: backendStart,
            quitting,
          }).pipe(Effect.forkChild);

          yield* Effect.yieldNow;
          assert.deepStrictEqual(bootstraps, []);
          yield* Ref.set(currentConfig, secondRoot);
          yield* Effect.yieldNow;
          assert.deepStrictEqual(bootstraps, []);

          yield* Ref.set(currentConfig, endpoint);
          yield* Deferred.succeed(finalReady, endpoint);
          assert.deepStrictEqual(yield* Fiber.join(startup), endpoint);
          assert.deepStrictEqual(bootstraps, [endpoint]);
          assert.equal(bootstraps[0]?.leaseId, endpoint.leaseId);
        }),
      ),
  );

  it.effect("does not start the backend when the final daemon attempt fails", () =>
    Effect.gen(function* () {
      const quitting = yield* Ref.make(false);
      let backendStarts = 0;
      const result = yield* startBackendAfterProviderDaemonReady({
        providerDaemonReady: Effect.die(new Error("Daemon readiness exhausted")),
        startBackend: Effect.sync(() => {
          backendStarts += 1;
        }),
        quitting,
      }).pipe(Effect.exit);
      assert.equal(result._tag, "Failure");
      assert.equal(backendStarts, 0);
    }),
  );

  it.effect(
    "does not start a backend if shutdown was requested while daemon readiness was pending",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const quitting = yield* Ref.make(false);
          const finalReady = yield* Deferred.make<ProviderDaemonClientConfig>();
          let backendStarts = 0;
          const startup = yield* startBackendAfterProviderDaemonReady({
            providerDaemonReady: Deferred.await(finalReady),
            startBackend: Effect.sync(() => {
              backendStarts += 1;
            }),
            quitting,
          }).pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          yield* Ref.set(quitting, true);
          yield* Deferred.succeed(finalReady, endpoint);
          yield* Fiber.join(startup);
          assert.equal(backendStarts, 0);
        }),
      ),
  );
});

describe("DesktopApp provider daemon watchdog", () => {
  for (const healthyWhilePending of [false, true]) {
    it.effect(
      `reconciles pending Windows replacement without repeating old recovery (healthy probe=${healthyWhilePending})`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const quitting = yield* Ref.make(false);
            const fixture = pendingWindowsRecoveryFixture({ healthyWhilePending });
            const watchdog = yield* runProviderDaemonHealthWatchdog({
              ...fixture,
              quitting,
              checkInterval: Duration.millis(1),
              isDaemonProcessAlive: () => {
                throw new Error("Windows retries must not use PID-only observations");
              },
            }).pipe(Effect.forkScoped);
            yield* Effect.yieldNow;
            yield* TestClock.adjust(Duration.millis(1));
            yield* Effect.yieldNow;
            assert.deepStrictEqual(fixture.actions, ["stop-backend", "recover-and-retire-owner"]);

            yield* TestClock.adjust(Duration.millis(1));
            yield* Effect.yieldNow;
            assert.deepStrictEqual(fixture.actions, [
              "stop-backend",
              "recover-and-retire-owner",
              "ensure-prepared-owner",
            ]);
            // The failed retry earns one complete cooldown tick. Even an
            // already healthy replacement cannot bypass the missing lease and
            // make the watchdog forget that the backend is still stopped.
            yield* TestClock.adjust(Duration.millis(1));
            yield* Effect.yieldNow;
            assert.equal(fixture.actions.length, 3);
            yield* TestClock.adjust(Duration.millis(1));
            yield* Effect.yieldNow;
            assert.deepStrictEqual(fixture.actions, [
              "stop-backend",
              "recover-and-retire-owner",
              "ensure-prepared-owner",
              "ensure-prepared-owner",
              "start-backend",
            ]);
            assert.equal(fixture.probes(), 1);
            assert.equal(fixture.observations(), 1);
            yield* Fiber.interrupt(watchdog);
          }).pipe(Effect.provide(TestClock.layer())),
        ),
    );
  }

  it.effect("does not retry pending Windows ownership recovery after quit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const quitting = yield* Ref.make(false);
        const fixture = pendingWindowsRecoveryFixture();
        const watchdog = yield* runProviderDaemonHealthWatchdog({
          ...fixture,
          quitting,
          checkInterval: Duration.millis(1),
        }).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.millis(1));
        yield* Effect.yieldNow;
        yield* Ref.set(quitting, true);
        yield* TestClock.adjust(Duration.millis(10));
        yield* Fiber.join(watchdog);
        assert.deepStrictEqual(fixture.actions, ["stop-backend", "recover-and-retire-owner"]);
        assert.equal(fixture.probes(), 1);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  it.effect("does not restart the backend when quit arrives during pending Windows admission", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const quitting = yield* Ref.make(false);
        const admitted = yield* Deferred.make<ProviderDaemonClientConfig>();
        const admissionStarted = yield* Deferred.make<void>();
        const fixture = pendingWindowsRecoveryFixture({
          healthyWhilePending: true,
          ensure: () =>
            Deferred.succeed(admissionStarted, undefined).pipe(
              Effect.andThen(Deferred.await(admitted)),
            ),
        });
        const watchdog = yield* runProviderDaemonHealthWatchdog({
          ...fixture,
          quitting,
          checkInterval: Duration.millis(1),
        }).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.millis(1));
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.millis(1));
        yield* Deferred.await(admissionStarted);
        yield* Ref.set(quitting, true);
        yield* Deferred.succeed(admitted, endpoint);
        yield* Fiber.join(watchdog);
        assert.deepStrictEqual(fixture.actions, [
          "stop-backend",
          "recover-and-retire-owner",
          "ensure-prepared-owner",
        ]);
        assert.equal(fixture.probes(), 1);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  for (const status of ["same-process", "unknown", "different-process", "exited"] as const) {
    it.effect(
      `uses Windows ownership authority for ${status} without consulting PID existence`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const quitting = yield* Ref.make(false);
            const actions: string[] = [];
            let recovered = false;
            const providerDaemonManager: DesktopProviderDaemonManagerShape = {
              ensureRunning: Effect.succeed(endpoint),
              recover: (_reason, expected) =>
                Effect.sync(() => {
                  assert.equal(expected, "observed-generation");
                  actions.push("recover-daemon");
                  recovered = true;
                  return endpoint;
                }),
              currentConfig: Effect.succeed(Option.some(endpoint)),
              probeLiveness: Effect.sync(() =>
                recovered ? Option.some(liveDaemon) : Option.none(),
              ),
              observeProcessOwnership: Effect.sync(() => ({
                status,
                ownershipId: "observed-generation",
              })),
              refreshHealth: Effect.succeed(Option.none()),
              snapshot: Effect.sync(daemonSnapshot),
              stop: Effect.die("watchdog must not stop an unverified owner"),
            };
            const backendManager: DesktopBackendManagerShape = {
              start: Effect.sync(() => {
                actions.push("start-backend");
              }),
              stop: () =>
                Effect.sync(() => {
                  actions.push("stop-backend");
                }),
              currentConfig: Effect.succeed(Option.none()),
              snapshot: Effect.succeed({
                desiredRunning: true,
                ready: true,
                activePid: Option.some(process.pid),
                restartAttempt: 0,
                restartScheduled: false,
              }),
            };
            const watchdog = yield* runProviderDaemonHealthWatchdog({
              backendManager,
              providerDaemonManager,
              quitting,
              checkInterval: Duration.millis(1),
              isDaemonProcessAlive: () => {
                throw new Error("PID-only observation is forbidden for Windows");
              },
            }).pipe(Effect.forkScoped);
            yield* Effect.yieldNow;
            yield* TestClock.adjust(Duration.millis(1));
            yield* Effect.yieldNow;
            yield* Fiber.interrupt(watchdog);
            assert.deepStrictEqual(
              actions,
              status === "exited" || status === "different-process"
                ? ["stop-backend", "recover-daemon", "start-backend"]
                : [],
            );
          }).pipe(Effect.provide(TestClock.layer())),
        ),
    );
  }

  it.effect("requires a Windows generation fence even when an injected observer reports exit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const quitting = yield* Ref.make(false);
        let observations = 0;
        const providerDaemonManager: DesktopProviderDaemonManagerShape = {
          ensureRunning: Effect.succeed(endpoint),
          recover: () => Effect.die("unfenced recovery forbidden"),
          currentConfig: Effect.succeed(Option.some(endpoint)),
          probeLiveness: Effect.succeed(Option.none()),
          observeProcessOwnership: Effect.sync(() => {
            observations += 1;
            return { status: "exited" };
          }),
          refreshHealth: Effect.succeed(Option.none()),
          snapshot: Effect.sync(daemonSnapshot),
          stop: Effect.void,
        };
        const backendManager: DesktopBackendManagerShape = {
          start: Effect.die("unexpected restart"),
          stop: () => Effect.die("unexpected stop"),
          currentConfig: Effect.succeed(Option.none()),
          snapshot: Effect.succeed({
            desiredRunning: true,
            ready: true,
            activePid: Option.some(process.pid),
            restartAttempt: 0,
            restartScheduled: false,
          }),
        };
        const watchdog = yield* runProviderDaemonHealthWatchdog({
          backendManager,
          providerDaemonManager,
          quitting,
          checkInterval: Duration.millis(1),
          isDaemonProcessAlive: () => {
            throw new Error("forbidden PID fallback");
          },
        }).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.millis(1));
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(watchdog);
        assert.equal(observations, 1);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  it.effect("preserves a live daemon across sustained liveness probe failures", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const actions: string[] = [];
        let probeCount = 0;
        const quitting = yield* Ref.make(false);

        const providerDaemonManager: DesktopProviderDaemonManagerShape = {
          ensureRunning: Effect.succeed(endpoint),
          recover: () =>
            Effect.sync(() => {
              actions.push("recover-daemon");
              return endpoint;
            }),
          currentConfig: Effect.succeed(Option.some(endpoint)),
          probeLiveness: Effect.sync(() => {
            probeCount += 1;
            return Option.none();
          }),
          refreshHealth: Effect.succeed(Option.none()),
          snapshot: Effect.sync(daemonSnapshot),
          stop: Effect.die("watchdog must use recover, not stop"),
        };
        const backendManager: DesktopBackendManagerShape = {
          start: Effect.sync(() => {
            actions.push("start-backend");
          }),
          stop: () =>
            Effect.sync(() => {
              actions.push("stop-backend");
            }),
          currentConfig: Effect.succeed(Option.none()),
          snapshot: Effect.succeed({
            desiredRunning: true,
            ready: true,
            activePid: Option.some(process.pid),
            restartAttempt: 0,
            restartScheduled: false,
          }),
        };

        const watchdog = yield* runProviderDaemonHealthWatchdog({
          backendManager,
          providerDaemonManager,
          quitting,
          checkInterval: Duration.millis(1),
          warningThreshold: 2,
          isDaemonProcessAlive: () => true,
        }).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.millis(1));
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.millis(1));
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.millis(1));
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(watchdog);

        assert.isAtLeast(probeCount, 3);
        assert.deepStrictEqual(actions, []);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  it.effect("restarts the backend around a confirmed provider daemon exit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const actions: string[] = [];
        let probeCount = 0;
        let recovered = false;
        const quitting = yield* Ref.make(false);

        const providerDaemonManager: DesktopProviderDaemonManagerShape = {
          ensureRunning: Effect.succeed(endpoint),
          recover: (reason) =>
            Effect.sync(() => {
              assert.include(reason, `provider daemon process ${process.pid} exited`);
              actions.push("recover-daemon");
              recovered = true;
              return endpoint;
            }),
          currentConfig: Effect.succeed(Option.some(endpoint)),
          probeLiveness: Effect.sync(() => {
            probeCount += 1;
            return recovered ? Option.some(liveDaemon) : Option.none();
          }),
          refreshHealth: Effect.succeed(Option.none()),
          snapshot: Effect.sync(daemonSnapshot),
          stop: Effect.die("watchdog must use recover, not stop"),
        };
        const backendManager: DesktopBackendManagerShape = {
          start: Effect.sync(() => {
            actions.push("start-backend");
          }),
          stop: () =>
            Effect.sync(() => {
              actions.push("stop-backend");
            }),
          currentConfig: Effect.succeed(Option.none()),
          snapshot: Effect.succeed({
            desiredRunning: true,
            ready: true,
            activePid: Option.some(process.pid),
            restartAttempt: 0,
            restartScheduled: false,
          }),
        };

        const watchdog = yield* runProviderDaemonHealthWatchdog({
          backendManager,
          providerDaemonManager,
          quitting,
          checkInterval: Duration.millis(1),
          warningThreshold: 2,
          isDaemonProcessAlive: () => false,
        }).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.millis(1));
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(watchdog);

        assert.isAtLeast(probeCount, 1);
        assert.deepStrictEqual(actions, ["stop-backend", "recover-daemon", "start-backend"]);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );
});
