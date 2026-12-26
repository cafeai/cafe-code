import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";

import type * as Electron from "electron";
import { DEFAULT_DEVICE_PREFERENCES, type ProviderDaemonHealth } from "@cafecode/contracts";

import * as DesktopProviderDaemonManager from "../backend/DesktopProviderDaemonManager.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopStartupWindow from "../window/DesktopStartupWindow.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopDevicePreferences from "../settings/DesktopDevicePreferences.ts";
import { createDesktopRestartRequest, pluginRecoveryRequest } from "./DesktopProfileControl.ts";
import { DesktopDataProfileStartup } from "./DesktopDataProfile.ts";
import {
  ensureProviderDaemonWithStartupRecovery,
  runDesktopStartupUntilShutdown,
  startBackendAfterProviderDaemonReady,
} from "./DesktopApp.ts";

type BeforeQuitListener = (event: Electron.Event) => void;
type WindowAllClosedListener = () => void;
type SecondInstanceListener = (
  event: Electron.Event,
  argv: readonly string[],
  workingDirectory: string,
  additionalData?: Record<string, unknown>,
) => void;

function makeEvent() {
  let preventDefaultCount = 0;
  return {
    event: {
      preventDefault: () => {
        preventDefaultCount += 1;
      },
    } as Electron.Event,
    preventDefaultCount: () => preventDefaultCount,
  };
}

const flushMicrotasks = Effect.gen(function* () {
  yield* Effect.yieldNow;
  yield* Effect.yieldNow;
});

function makeProviderDaemonHealth(activeSessionCount: number): ProviderDaemonHealth {
  return {
    ok: true,
    mode: "provider-daemon",
    pid: 12_345,
    ppid: process.pid,
    version: "0.0.0-test",
    startedAt: "1970-01-01T00:00:00.000Z",
    activeSessionCount,
    configuredInstanceCount: 2,
    eventCursor: 0,
  };
}

function makeLifecycleHarness(options?: {
  readonly platform?: NodeJS.Platform;
  readonly activeProviderSessionCount?: number;
  readonly aggregatedActiveSessionCount?: Effect.Effect<Option.Option<number>>;
  readonly providerDaemonDialogResponse?: number;
  readonly backendReady?: boolean;
  readonly mainWindowCreated?: boolean;
  readonly daemonHealthRead?: Effect.Effect<Option.Option<ProviderDaemonHealth>>;
  readonly dataProfile?: "production" | "debug";
  readonly stateDir?: string;
  readonly pendingEarlyRestart?: boolean;
  readonly pendingPlugin?: string;
  readonly nativeSourceHostVersion?: string;
}) {
  let beforeQuitListener: BeforeQuitListener | undefined;
  let windowAllClosedListener: WindowAllClosedListener | undefined;
  let secondInstanceListener: SecondInstanceListener | undefined;
  let activateCount = 0;
  let quitCount = 0;
  let shutdownOverlayCount = 0;
  let providerDaemonStopCount = 0;
  let providerDaemonDialogCount = 0;
  let relaunchCount = 0;
  let earlyCaptureFinishCount = 0;
  const exitCodes: number[] = [];

  return Effect.gen(function* () {
    const overlaySent = yield* Deferred.make<void>();
    const relaunched = yield* Deferred.make<void>();
    const exited = yield* Deferred.make<number>();

    const electronAppLayer = Layer.succeed(ElectronApp.ElectronApp, {
      metadata: Effect.die("unexpected metadata"),
      name: Effect.succeed("Cafe Code"),
      whenReady: Effect.void,
      quit: Effect.sync(() => {
        quitCount += 1;
      }),
      exit: (code) =>
        Effect.gen(function* () {
          exitCodes.push(code);
          yield* Deferred.succeed(exited, code);
        }),
      requestSingleInstanceLock: Effect.succeed(true),
      relaunch: () =>
        Effect.gen(function* () {
          relaunchCount += 1;
          yield* Deferred.succeed(relaunched, undefined);
        }),
      setPath: () => Effect.void,
      setName: () => Effect.void,
      setAboutPanelOptions: () => Effect.void,
      setAppUserModelId: () => Effect.void,
      setDesktopName: () => Effect.void,
      setDockIcon: () => Effect.void,
      appendCommandLineSwitch: () => Effect.void,
      on: (eventName, listener) =>
        Effect.sync(() => {
          if (eventName === "before-quit") {
            beforeQuitListener = listener as unknown as BeforeQuitListener;
          } else if (eventName === "window-all-closed") {
            windowAllClosedListener = listener as unknown as WindowAllClosedListener;
          } else if (eventName === "second-instance") {
            secondInstanceListener = listener as unknown as SecondInstanceListener;
          }
        }),
    } satisfies ElectronApp.ElectronAppShape);

    const electronWindowLayer = Layer.succeed(ElectronWindow.ElectronWindow, {
      create: () => Effect.die("unexpected create"),
      main: Effect.succeed(Option.none()),
      currentMainOrFirst: Effect.succeed(Option.none()),
      focusedMainOrFirst: Effect.succeed(Option.none()),
      setMain: () => Effect.void,
      clearMain: () => Effect.void,
      reveal: () => Effect.void,
      sendAll: (channel, action) =>
        Effect.gen(function* () {
          if (
            channel === IpcChannels.MENU_ACTION_CHANNEL &&
            action === "desktop-shutdown-started"
          ) {
            shutdownOverlayCount += 1;
            yield* Deferred.succeed(overlaySent, void 0);
          }
        }),
      destroyAll: Effect.void,
      syncAllAppearance: () => Effect.void,
    } satisfies ElectronWindow.ElectronWindowShape);

    const electronDialogLayer = Layer.succeed(ElectronDialog.ElectronDialog, {
      pickFolder: () => Effect.die("unexpected pickFolder"),
      confirm: () => Effect.die("unexpected confirm"),
      showMessageBox: () =>
        Effect.sync(() => {
          providerDaemonDialogCount += 1;
          return {
            response: options?.providerDaemonDialogResponse ?? 0,
            checkboxChecked: false,
          };
        }),
      showErrorBox: () => Effect.void,
    } satisfies ElectronDialog.ElectronDialogShape);

    const electronThemeLayer = Layer.succeed(ElectronTheme.ElectronTheme, {
      shouldUseDarkColors: Effect.succeed(false),
      setSource: () => Effect.void,
      onUpdated: () => Effect.void,
    } satisfies ElectronTheme.ElectronThemeShape);

    const desktopWindowLayer = Layer.succeed(DesktopWindow.DesktopWindow, {
      createMain: Effect.die("unexpected createMain"),
      ensureMain: Effect.die("unexpected ensureMain"),
      revealOrCreateMain: Effect.die("unexpected revealOrCreateMain"),
      activate: Effect.sync(() => {
        activateCount += 1;
      }),
      createMainIfBackendReady: Effect.void,
      handleBackendReady: Effect.void,
      dispatchMenuAction: () => Effect.void,
      syncAppearance: Effect.void,
    } satisfies DesktopWindow.DesktopWindowShape);

    const desktopEnvironmentLayer = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
      platform: options?.platform ?? "darwin",
      isDevelopment: false,
      isPackaged: options?.dataProfile === "production",
      nativeSourceHostVersion: options?.nativeSourceHostVersion,
      dataProfile: options?.dataProfile ?? "debug",
      configuredBaseDir: "/synthetic/cafe",
      stateDir: options?.stateDir ?? "/synthetic/cafe/.debug/userdata",
    } as DesktopEnvironment.DesktopEnvironmentShape);

    const providerDaemonLayer = Layer.succeed(
      DesktopProviderDaemonManager.DesktopProviderDaemonManager,
      {
        ensureRunning: Effect.die("unexpected ensureRunning"),
        recover: () => Effect.die("unexpected recover"),
        currentConfig: Effect.succeed(Option.none()),
        probeLiveness: Effect.succeed(Option.none()),
        refreshHealth:
          options?.daemonHealthRead ??
          Effect.succeed(
            Option.some(makeProviderDaemonHealth(options?.activeProviderSessionCount ?? 0)),
          ),
        ...(options?.aggregatedActiveSessionCount === undefined
          ? {}
          : { refreshActiveSessionCount: options.aggregatedActiveSessionCount }),
        snapshot: Effect.die("unexpected snapshot"),
        stop: Effect.sync(() => {
          providerDaemonStopCount += 1;
        }),
      } satisfies DesktopProviderDaemonManager.DesktopProviderDaemonManagerShape,
    );

    const layer = Layer.mergeAll(
      DesktopDevicePreferences.layerTest(),
      DesktopLifecycle.layer,
      DesktopLifecycle.layerShutdown,
      Layer.effect(
        DesktopState.DesktopState,
        Effect.all({
          backendReady: Ref.make(options?.backendReady ?? true),
          mainWindowCreated: Ref.make(options?.mainWindowCreated ?? options?.backendReady ?? true),
          quitting: Ref.make(false),
        }),
      ),
      desktopEnvironmentLayer,
      desktopWindowLayer,
      providerDaemonLayer,
      electronAppLayer,
      electronDialogLayer,
      electronThemeLayer,
      electronWindowLayer,
      options?.pendingEarlyRestart === undefined && !options?.pendingPlugin
        ? Layer.empty
        : Layer.succeed(DesktopDataProfileStartup, {
            finishEarlyCapture: () => {
              earlyCaptureFinishCount += 1;
              return {
                restart: options.pendingEarlyRestart === true,
                disable: options.pendingPlugin ? [options.pendingPlugin] : [],
              };
            },
          }),
      TestClock.layer(),
    );

    return {
      layer,
      overlaySent,
      relaunched,
      exited,
      getBeforeQuitListener: () => beforeQuitListener,
      getWindowAllClosedListener: () => windowAllClosedListener,
      getSecondInstanceListener: () => secondInstanceListener,
      getActivateCount: () => activateCount,
      getQuitCount: () => quitCount,
      getShutdownOverlayCount: () => shutdownOverlayCount,
      getProviderDaemonStopCount: () => providerDaemonStopCount,
      getProviderDaemonDialogCount: () => providerDaemonDialogCount,
      getRelaunchCount: () => relaunchCount,
      getExitCodes: () => [...exitCodes],
      getEarlyCaptureFinishCount: () => earlyCaptureFinishCount,
    };
  });
}

describe("DesktopLifecycle", () => {
  it.effect("cancels pending readiness without deadlocking on a migration-owned health lock", () =>
    Effect.gen(function* () {
      let healthReads = 0;
      let startupCancelled = false;
      let backendStarts = 0;
      const lifecycleMutex = yield* Semaphore.make(1);
      const ownsStartupLock = yield* Deferred.make<void>();
      const harness = yield* makeLifecycleHarness({
        backendReady: false,
        activeProviderSessionCount: 2,
        daemonHealthRead: Effect.sync(() => {
          healthReads += 1;
        }).pipe(
          Effect.andThen(
            lifecycleMutex.withPermits(1)(Effect.succeed(Option.some(makeProviderDaemonHealth(2)))),
          ),
        ),
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          const shutdown = yield* DesktopLifecycle.DesktopShutdown;
          const state = yield* DesktopState.DesktopState;
          yield* lifecycle.register;
          const startup = yield* runDesktopStartupUntilShutdown({
            startup: startBackendAfterProviderDaemonReady({
              providerDaemonReady: lifecycleMutex.withPermits(1)(
                Deferred.succeed(ownsStartupLock, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      startupCancelled = true;
                    }),
                  ),
                ),
              ),
              startBackend: Effect.sync(() => {
                backendStarts += 1;
              }),
              quitting: state.quitting,
            }),
            awaitShutdown: shutdown.awaitRequest,
          }).pipe(Effect.ensuring(shutdown.markComplete), Effect.forkChild);
          yield* Deferred.await(ownsStartupLock);
          const beforeQuit = harness.getBeforeQuitListener();
          assert.isDefined(beforeQuit);
          const quitEvent = makeEvent();
          beforeQuit!(quitEvent.event);
          yield* shutdown.awaitRequest;
          assert.equal(yield* Fiber.join(startup), "shutdown");
          assert.equal(startupCancelled, true);
          assert.equal(backendStarts, 0);
          assert.equal(healthReads, 0, "Quit must not request the lock held by startup");
          assert.equal(
            (yield* lifecycleMutex.withPermitsIfAvailable(1)(Effect.void))._tag,
            "Some",
            "startup cancellation must release its exact lifecycle lock",
          );
          assert.equal(harness.getProviderDaemonDialogCount(), 0);
          assert.equal(harness.getProviderDaemonStopCount(), 0);
          yield* TestClock.adjust(DesktopLifecycle.DESKTOP_SHUTDOWN_OVERLAY_MINIMUM_DWELL);
          yield* flushMicrotasks;
          assert.equal(harness.getQuitCount(), 1);
        }),
      ).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps the shutdown overlay visible for the minimum dwell before quitting", () =>
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness();

      yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        const shutdown = yield* DesktopLifecycle.DesktopShutdown;
        yield* lifecycle.register;

        const beforeQuit = harness.getBeforeQuitListener();
        assert.isDefined(beforeQuit);
        if (!beforeQuit) {
          throw new Error("before-quit listener was not registered.");
        }
        const quitEvent = makeEvent();
        beforeQuit(quitEvent.event);

        yield* Deferred.await(harness.overlaySent);
        assert.equal(quitEvent.preventDefaultCount(), 1);
        assert.equal(harness.getShutdownOverlayCount(), 1);
        assert.equal(harness.getProviderDaemonDialogCount(), 0);

        yield* shutdown.markComplete;
        yield* TestClock.adjust(Duration.millis(2_999));
        yield* flushMicrotasks;
        assert.equal(harness.getQuitCount(), 0);

        yield* TestClock.adjust(Duration.millis(1));
        yield* flushMicrotasks;
        assert.equal(harness.getQuitCount(), 1);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("ignores duplicate quit requests while shutdown is already in progress", () =>
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness();

      yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        const shutdown = yield* DesktopLifecycle.DesktopShutdown;
        yield* lifecycle.register;

        const beforeQuit = harness.getBeforeQuitListener();
        assert.isDefined(beforeQuit);
        if (!beforeQuit) {
          throw new Error("before-quit listener was not registered.");
        }
        const firstEvent = makeEvent();
        const secondEvent = makeEvent();

        beforeQuit(firstEvent.event);
        beforeQuit(secondEvent.event);

        yield* Deferred.await(harness.overlaySent);
        yield* flushMicrotasks;
        assert.equal(firstEvent.preventDefaultCount(), 1);
        assert.equal(secondEvent.preventDefaultCount(), 1);
        assert.equal(harness.getShutdownOverlayCount(), 1);

        yield* shutdown.markComplete;
        yield* TestClock.adjust(DesktopLifecycle.DESKTOP_SHUTDOWN_OVERLAY_MINIMUM_DWELL);
        yield* flushMicrotasks;
        assert.equal(harness.getQuitCount(), 1);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "recovers unreadable themes before hydration and live without relaunch or stopping work",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeLifecycleHarness({ pendingPlugin: "ink" });
        yield* Effect.gen(function* () {
          const prefs = yield* DesktopDevicePreferences.DesktopDevicePreferences;
          const initial = {
            ...DEFAULT_DEVICE_PREFERENCES,
            installedRenderPlugins: ["{}", "{"],
            enabledRenderPlugins: ["ink", "paper"],
          };
          yield* prefs.set(initial, { enabledRenderPlugins: [], installedRenderPlugins: [] });
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;
          assert.deepEqual(Option.getOrThrow(yield* prefs.get).enabledRenderPlugins, ["paper"]);
          const second = harness.getSecondInstanceListener();
          if (!second) throw new Error("missing listener");
          const argv = ["--cafe-disable-plugins"];
          const owner = {
            dataProfile: "debug",
            stateDir: "/synthetic/cafe/.debug/userdata",
          } as const;
          second(
            {} as Electron.Event,
            argv,
            "/repo",
            pluginRecoveryRequest({ ...owner, stateDir: "/different" }, argv),
          );
          yield* flushMicrotasks;
          assert.deepEqual(Option.getOrThrow(yield* prefs.get).enabledRenderPlugins, ["paper"]);
          second({} as Electron.Event, [], "/repo", pluginRecoveryRequest(owner, argv));
          yield* flushMicrotasks;
          assert.deepEqual(Option.getOrThrow(yield* prefs.get), {
            ...initial,
            enabledRenderPlugins: [],
          });
          assert.equal(harness.getRelaunchCount(), 0);
          assert.equal(harness.getProviderDaemonStopCount(), 0);
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );
  it.effect("activates the existing window when a second desktop instance starts", () =>
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness();

      yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        yield* lifecycle.register;

        const secondInstance = harness.getSecondInstanceListener();
        assert.isDefined(secondInstance);
        if (!secondInstance) {
          throw new Error("second-instance listener was not registered.");
        }

        secondInstance({} as Electron.Event, ["Cafe Code"], "/repo", { source: "test" });
        yield* flushMicrotasks;

        assert.equal(harness.getActivateCount(), 1);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("binds the MCP relaunch to Debug and leaves active provider sessions running", () =>
    Effect.gen(function* () {
      for (const [dataProfile, platform] of [
        ["production", "darwin"],
        ["debug", "win32"],
        ["debug", "darwin"],
      ] as const) {
        const harness = yield* makeLifecycleHarness({
          dataProfile,
          platform,
          activeProviderSessionCount: 2,
        });
        yield* Effect.gen(function* () {
          const { request } = yield* DesktopLifecycle.DesktopDebugRestart;
          if (dataProfile === "production" || platform === "win32") {
            assert.isUndefined(request);
            return;
          }
          if (!request) throw new Error("Missing Debug relaunch");
          const shutdown = yield* DesktopLifecycle.DesktopShutdown;
          yield* request;
          yield* request;
          yield* shutdown.awaitRequest;
          assert.equal(harness.getRelaunchCount(), 0);
          yield* shutdown.markComplete;
          assert.equal(yield* Deferred.await(harness.exited), 0);
          assert.equal(harness.getRelaunchCount(), 1);
          assert.equal(harness.getProviderDaemonDialogCount(), 0);
          assert.equal(harness.getProviderDaemonStopCount(), 0);
        }).pipe(
          Effect.provide(
            DesktopLifecycle.layerDebugRestart.pipe(Layer.provideMerge(harness.layer)),
          ),
        );
      }
    }),
  );

  it.effect("lets only the exact native profile owner perform one graceful relaunch", () =>
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness();
      yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        const shutdown = yield* DesktopLifecycle.DesktopShutdown;
        yield* lifecycle.register;
        const secondInstance = harness.getSecondInstanceListener();
        if (!secondInstance) throw new Error("second-instance listener was not registered.");
        const request = createDesktopRestartRequest({
          dataProfile: "debug",
          stateDir: "/synthetic/cafe/.debug/userdata",
        });
        secondInstance(
          {} as Electron.Event,
          ["Cafe Code", "--cafe-restart-existing"],
          "/repo",
          request,
        );
        secondInstance(
          {} as Electron.Event,
          ["Cafe Code", "--cafe-restart-existing"],
          "/repo",
          request,
        );
        yield* shutdown.awaitRequest;
        assert.equal(harness.getRelaunchCount(), 0);
        assert.deepEqual(harness.getExitCodes(), []);
        // Relaunch is owned by the existing lifecycle shutdown completion,
        // never a timer or the external helper's belief that a PID has exited.
        yield* shutdown.markComplete;
        yield* Deferred.await(harness.relaunched);
        yield* flushMicrotasks;
        assert.equal(harness.getRelaunchCount(), 1);
        assert.deepEqual(harness.getExitCodes(), [0]);
        assert.equal(harness.getActivateCount(), 0);
        assert.equal(harness.getProviderDaemonStopCount(), 0);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "hands a hosted Debug restart to its parent only after graceful shutdown completes",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeLifecycleHarness({ nativeSourceHostVersion: "1" });
        yield* Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          const shutdown = yield* DesktopLifecycle.DesktopShutdown;
          yield* lifecycle.relaunch("native-host-fixture");
          yield* shutdown.awaitRequest;
          assert.deepEqual(harness.getExitCodes(), []);
          assert.equal(harness.getRelaunchCount(), 0);
          yield* shutdown.markComplete;
          assert.equal(yield* Deferred.await(harness.exited), 75);
          assert.equal(harness.getRelaunchCount(), 0);
          assert.equal(harness.getProviderDaemonStopCount(), 0);
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect("does not stop Production for a Debug request or an unproved argv flag", () =>
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness({
        dataProfile: "production",
        stateDir: "/synthetic/cafe/userdata",
      });
      yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        const state = yield* DesktopState.DesktopState;
        yield* lifecycle.register;
        const secondInstance = harness.getSecondInstanceListener();
        if (!secondInstance) throw new Error("second-instance listener was not registered.");
        secondInstance(
          {} as Electron.Event,
          ["Cafe Code", "--cafe-restart-existing"],
          "/repo",
          createDesktopRestartRequest({
            dataProfile: "debug",
            stateDir: "/synthetic/cafe/.debug/userdata",
          }),
        );
        secondInstance(
          {} as Electron.Event,
          ["Cafe Code", "--cafe-restart-existing"],
          "/repo",
          undefined,
        );
        secondInstance(
          {} as Electron.Event,
          ["Cafe Code"],
          "/repo",
          createDesktopRestartRequest({
            dataProfile: "production",
            stateDir: "/synthetic/another/userdata",
          }),
        );
        yield* flushMicrotasks;
        assert.equal(harness.getActivateCount(), 3);
        assert.equal(harness.getRelaunchCount(), 0);
        assert.deepEqual(harness.getExitCodes(), []);
        assert.equal(yield* Ref.get(state.quitting), false);
        assert.equal(harness.getProviderDaemonStopCount(), 0);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("drains an admitted startup request after the permanent receiver is registered", () =>
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness({ pendingEarlyRestart: true });
      yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        const shutdown = yield* DesktopLifecycle.DesktopShutdown;
        yield* lifecycle.register;
        assert.isDefined(harness.getSecondInstanceListener());
        assert.equal(harness.getEarlyCaptureFinishCount(), 1);
        yield* shutdown.awaitRequest;
        assert.equal(harness.getRelaunchCount(), 0);
        yield* shutdown.markComplete;
        yield* Deferred.await(harness.relaunched);
        yield* flushMicrotasks;
        assert.equal(harness.getRelaunchCount(), 1);
        assert.equal(harness.getActivateCount(), 0);
        assert.deepEqual(harness.getExitCodes(), [0]);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("stops the provider daemon when active sessions exist and the user chooses stop", () =>
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness({
        activeProviderSessionCount: 2,
        providerDaemonDialogResponse: 1,
      });

      yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        const shutdown = yield* DesktopLifecycle.DesktopShutdown;
        yield* lifecycle.register;

        const beforeQuit = harness.getBeforeQuitListener();
        assert.isDefined(beforeQuit);
        if (!beforeQuit) {
          throw new Error("before-quit listener was not registered.");
        }

        const quitEvent = makeEvent();
        beforeQuit(quitEvent.event);

        yield* Deferred.await(harness.overlaySent);
        assert.equal(quitEvent.preventDefaultCount(), 1);
        assert.equal(harness.getProviderDaemonDialogCount(), 1);

        yield* shutdown.markComplete;
        yield* TestClock.adjust(DesktopLifecycle.DESKTOP_SHUTDOWN_OVERLAY_MINIMUM_DWELL);
        yield* flushMicrotasks;
        assert.equal(harness.getProviderDaemonStopCount(), 1);
        assert.equal(harness.getQuitCount(), 1);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("cancels quit when active provider sessions exist and the user cancels", () =>
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness({
        activeProviderSessionCount: 1,
        providerDaemonDialogResponse: 2,
      });

      yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        yield* lifecycle.register;

        const beforeQuit = harness.getBeforeQuitListener();
        assert.isDefined(beforeQuit);
        if (!beforeQuit) {
          throw new Error("before-quit listener was not registered.");
        }

        const quitEvent = makeEvent();
        beforeQuit(quitEvent.event);
        yield* flushMicrotasks;

        assert.equal(quitEvent.preventDefaultCount(), 1);
        assert.equal(harness.getProviderDaemonDialogCount(), 1);
        assert.equal(harness.getShutdownOverlayCount(), 0);
        assert.equal(harness.getProviderDaemonStopCount(), 0);
        assert.equal(harness.getQuitCount(), 0);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "does not quit on window-all-closed during Linux startup before backend readiness so startup recovery dialogs can open",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeLifecycleHarness({
          platform: "linux",
          backendReady: false,
          providerDaemonDialogResponse: 1,
        });

        yield* Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          const shutdown = yield* DesktopLifecycle.DesktopShutdown;
          const state = yield* DesktopState.DesktopState;
          yield* lifecycle.register;

          const windowAllClosed = harness.getWindowAllClosedListener();
          assert.isDefined(windowAllClosed);
          if (!windowAllClosed) {
            throw new Error("window-all-closed listener was not registered.");
          }

          windowAllClosed();
          yield* flushMicrotasks;
          assert.equal(harness.getQuitCount(), 0);

          let ensureAttempts = 0;
          let startupWindowClosed = 0;
          const recoveredEndpoint = {
            httpBaseUrl: "http://provider-daemon.local",
            transport: "ipc" as const,
            socketPath: "/tmp/cafe-provider-daemon-test.sock",
            token: "provider-daemon-test-token-000000000000000000000000",
            leaseId: "provider-daemon-test-lease-00000000000000000000",
          };
          const daemonManager: DesktopProviderDaemonManager.DesktopProviderDaemonManagerShape = {
            ensureRunning: Effect.suspend(() => {
              ensureAttempts += 1;
              if (ensureAttempts === 1) {
                return Effect.die(
                  new DesktopProviderDaemonManager.ProviderDaemonStartupRecoveryRequiredError({
                    phase: "health",
                    recoveryId: "linux-startup-recovery",
                  }),
                );
              }
              return Effect.succeed(recoveredEndpoint);
            }),
            recover: () => Effect.die("unexpected recover"),
            currentConfig: Effect.succeed(Option.none()),
            probeLiveness: Effect.succeed(Option.none()),
            refreshHealth: Effect.succeed(Option.none()),
            snapshot: Effect.die("unexpected snapshot"),
            stop: Effect.void,
          };

          const result = yield* runDesktopStartupUntilShutdown({
            startup: ensureProviderDaemonWithStartupRecovery.pipe(
              Effect.provideService(
                DesktopProviderDaemonManager.DesktopProviderDaemonManager,
                daemonManager,
              ),
              Effect.provideService(DesktopStartupWindow.DesktopStartupWindow, {
                begin: Effect.void,
                update: () => Effect.void,
                close: Effect.sync(() => {
                  startupWindowClosed += 1;
                  windowAllClosed();
                }).pipe(Effect.andThen(flushMicrotasks)),
              }),
            ),
            awaitShutdown: shutdown.awaitRequest,
          });

          assert.deepStrictEqual(result, recoveredEndpoint);
          assert.equal(startupWindowClosed, 1);
          assert.equal(harness.getProviderDaemonDialogCount(), 1);
          assert.equal(ensureAttempts, 2);
          assert.equal(harness.getQuitCount(), 0);
          assert.equal(yield* Ref.get(state.quitting), false);
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "quits on window-all-closed on Linux after backend readiness when not already quitting",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeLifecycleHarness({
          platform: "linux",
          backendReady: true,
        });

        yield* Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;

          const windowAllClosed = harness.getWindowAllClosedListener();
          assert.isDefined(windowAllClosed);
          if (!windowAllClosed) {
            throw new Error("window-all-closed listener was not registered.");
          }

          windowAllClosed();
          yield* flushMicrotasks;
          assert.equal(harness.getQuitCount(), 1);
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "quits on window-all-closed on Linux after main window creation even if backendReady cleared during an outage",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeLifecycleHarness({
          platform: "linux",
          backendReady: false,
          mainWindowCreated: true,
        });

        yield* Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;

          const windowAllClosed = harness.getWindowAllClosedListener();
          assert.isDefined(windowAllClosed);
          if (!windowAllClosed) {
            throw new Error("window-all-closed listener was not registered.");
          }

          windowAllClosed();
          yield* flushMicrotasks;
          assert.equal(harness.getQuitCount(), 1);
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect("does not quit on window-all-closed on macOS even after backend readiness", () =>
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness({
        platform: "darwin",
        backendReady: true,
      });

      yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        yield* lifecycle.register;

        const windowAllClosed = harness.getWindowAllClosedListener();
        assert.isDefined(windowAllClosed);
        if (!windowAllClosed) {
          throw new Error("window-all-closed listener was not registered.");
        }

        windowAllClosed();
        yield* flushMicrotasks;
        assert.equal(harness.getQuitCount(), 0);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "prompts to stop sessions when primary daemon is idle but refreshActiveSessionCount reports draining sessions",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeLifecycleHarness({
          activeProviderSessionCount: 0,
          aggregatedActiveSessionCount: Effect.succeed(Option.some(2)),
          providerDaemonDialogResponse: 1,
        });

        yield* Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          const shutdown = yield* DesktopLifecycle.DesktopShutdown;
          yield* lifecycle.register;

          const beforeQuit = harness.getBeforeQuitListener();
          assert.isDefined(beforeQuit);
          if (!beforeQuit) {
            throw new Error("before-quit listener was not registered.");
          }

          const quitEvent = makeEvent();
          beforeQuit(quitEvent.event);

          yield* Deferred.await(harness.overlaySent);
          assert.equal(quitEvent.preventDefaultCount(), 1);
          assert.equal(harness.getProviderDaemonDialogCount(), 1);

          yield* shutdown.markComplete;
          yield* TestClock.adjust(DesktopLifecycle.DESKTOP_SHUTDOWN_OVERLAY_MINIMUM_DWELL);
          yield* flushMicrotasks;
          assert.equal(harness.getProviderDaemonStopCount(), 1);
          assert.equal(harness.getQuitCount(), 1);
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );
});
