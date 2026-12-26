import { uiText } from "@cafecode/shared/i18n";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";

import type * as Electron from "electron";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopObservability from "./DesktopObservability.ts";
import * as DesktopProviderDaemonManager from "../backend/DesktopProviderDaemonManager.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as DesktopState from "./DesktopState.ts";
import { DesktopDataProfileStartup } from "./DesktopDataProfile.ts";
import { DesktopDevicePreferences } from "../settings/DesktopDevicePreferences.ts";
import {
  pluginRecoveryTarget,
  acceptsDesktopRestartRequest,
  desktopRelaunchArguments,
} from "./DesktopProfileControl.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import { usesDesktopRestartSupervisor } from "./DesktopRelaunchPolicy.ts";

export interface DesktopShutdownShape {
  readonly request: Effect.Effect<void>;
  readonly awaitRequest: Effect.Effect<void>;
  readonly markComplete: Effect.Effect<void>;
  readonly awaitComplete: Effect.Effect<void>;
  readonly isComplete: Effect.Effect<boolean>;
}

export class DesktopShutdown extends Context.Service<DesktopShutdown, DesktopShutdownShape>()(
  "cafecode/desktop/Shutdown",
) {}

const makeShutdown = Effect.gen(function* () {
  const requested = yield* Deferred.make<void>();
  const completed = yield* Deferred.make<void>();
  const completedRef = yield* Ref.make(false);

  return DesktopShutdown.of({
    request: Deferred.succeed(requested, undefined).pipe(Effect.asVoid),
    awaitRequest: Deferred.await(requested),
    markComplete: Ref.set(completedRef, true).pipe(
      Effect.andThen(Deferred.succeed(completed, undefined)),
      Effect.asVoid,
    ),
    awaitComplete: Deferred.await(completed),
    isComplete: Ref.get(completedRef),
  });
});

export const layerShutdown = Layer.effect(DesktopShutdown, makeShutdown);

export type DesktopLifecycleRuntimeServices =
  | DesktopEnvironment.DesktopEnvironment
  | DesktopShutdown
  | DesktopState.DesktopState
  | DesktopWindow.DesktopWindow
  | DesktopProviderDaemonManager.DesktopProviderDaemonManager
  | ElectronApp.ElectronApp
  | ElectronDialog.ElectronDialog
  | ElectronTheme.ElectronTheme
  | ElectronWindow.ElectronWindow;

export interface DesktopLifecycleShape {
  readonly relaunch: (
    reason: string,
  ) => Effect.Effect<void, never, DesktopLifecycleRuntimeServices>;
  readonly register: Effect.Effect<
    void,
    never,
    Scope.Scope | DesktopLifecycleRuntimeServices | DesktopDevicePreferences
  >;
}

export class DesktopLifecycle extends Context.Service<DesktopLifecycle, DesktopLifecycleShape>()(
  "cafecode/desktop/Lifecycle",
) {}

const { logInfo: logLifecycleInfo, logError: logLifecycleError } =
  DesktopObservability.makeComponentLogger("desktop-lifecycle");

export const DESKTOP_SHUTDOWN_OVERLAY_MINIMUM_DWELL = Duration.seconds(3);

type ProviderDaemonQuitAction = "leave-running" | "terminate" | "cancel";

const TERMINATE_PROVIDER_DAEMON_BUTTON_INDEX = 1;
const CANCEL_PROVIDER_DAEMON_QUIT_BUTTON_INDEX = 2;

function addScopedListener<Args extends ReadonlyArray<unknown>>(
  target: unknown,
  eventName: string,
  listener: (...args: Args) => void,
): Effect.Effect<void, never, Scope.Scope> {
  const eventTarget = target as {
    on: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
    removeListener: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
  };
  const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
  return Effect.acquireRelease(
    Effect.sync(() => {
      eventTarget.on(eventName, untypedListener);
    }),
    () =>
      Effect.sync(() => {
        eventTarget.removeListener(eventName, untypedListener);
      }),
  ).pipe(Effect.asVoid);
}

const requestDesktopShutdownAndWait = Effect.fn("desktop.lifecycle.requestShutdownAndWait")(
  function* (): Effect.fn.Return<void, never, DesktopShutdown> {
    const shutdown = yield* DesktopShutdown;
    yield* shutdown.request;
    yield* shutdown.awaitComplete;
  },
);

const requestDesktopShutdownAndWaitAfterOverlay = Effect.fn(
  "desktop.lifecycle.requestShutdownAndWaitAfterOverlay",
)(function* (): Effect.fn.Return<void, never, DesktopShutdown> {
  const shutdown = yield* DesktopShutdown;
  yield* shutdown.request;
  yield* Effect.all(
    [shutdown.awaitComplete, Effect.sleep(DESKTOP_SHUTDOWN_OVERLAY_MINIMUM_DWELL)],
    {
      concurrency: "unbounded",
    },
  ).pipe(Effect.asVoid);
});

const resolveProviderDaemonQuitAction = Effect.fn(
  "desktop.lifecycle.resolveProviderDaemonQuitAction",
)(function* (): Effect.fn.Return<
  ProviderDaemonQuitAction,
  never,
  DesktopProviderDaemonManager.DesktopProviderDaemonManager | ElectronDialog.ElectronDialog
> {
  const providerDaemon = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const activeSessionCountOption = providerDaemon.refreshActiveSessionCount
    ? yield* providerDaemon.refreshActiveSessionCount
    : Option.map(yield* providerDaemon.refreshHealth, (health) => health.activeSessionCount);
  if (Option.isNone(activeSessionCountOption) || activeSessionCountOption.value === 0) {
    return "leave-running";
  }

  const activeSessionCount = activeSessionCountOption.value;
  const result = yield* electronDialog.showMessageBox({
    type: "question",
    title: uiText("Provider sessions are still running"),
    message: uiText("Provider sessions are still running"),
    detail: uiText(
      "{count, plural, one {# provider session is} other {# provider sessions are}} still active. Leave Codex, Claude, and other provider sessions running so Cafe Code can reconnect after restart, or stop them now?",
      { count: activeSessionCount },
    ),
    buttons: [uiText("Leave Running"), uiText("Stop Sessions"), uiText("Cancel Quit")],
    defaultId: 0,
    cancelId: CANCEL_PROVIDER_DAEMON_QUIT_BUTTON_INDEX,
    noLink: true,
  });

  if (result.response === CANCEL_PROVIDER_DAEMON_QUIT_BUTTON_INDEX) {
    return "cancel";
  }
  if (result.response === TERMINATE_PROVIDER_DAEMON_BUTTON_INDEX) {
    return "terminate";
  }
  return "leave-running";
});

function handleBeforeQuit(
  event: Electron.Event,
  runEffect: <A, E>(effect: Effect.Effect<A, E, DesktopLifecycleRuntimeServices>) => Promise<A>,
  allowQuit: () => boolean,
  beginShutdown: () => boolean,
  cancelShutdown: () => void,
  markQuitAllowed: () => void,
): void {
  if (allowQuit()) {
    void runEffect(
      Effect.gen(function* () {
        const state = yield* DesktopState.DesktopState;
        yield* Ref.set(state.quitting, true);
        yield* logLifecycleInfo("before-quit received");
      }).pipe(Effect.withSpan("desktop.lifecycle.beforeQuit")),
    );
    return;
  }

  event.preventDefault();
  if (!beginShutdown()) {
    return;
  }

  void runEffect(
    Effect.gen(function* () {
      const providerDaemon = yield* DesktopProviderDaemonManager.DesktopProviderDaemonManager;
      const state = yield* DesktopState.DesktopState;
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      // Before the first backend is ready, ensureRunning owns the daemon's
      // lifecycle lock for readiness/migration observation. Waiting for rich
      // health here would wait for that same lock before requesting shutdown,
      // so the startup cancellation fiber could never interrupt the wait.
      // Unready ownership is not permission to stop a provider: leave it
      // running and let the startup owner retire only its exact fresh child.
      // Once ready, preserve the existing Leave/Stop/Cancel session prompt.
      const providerDaemonAction = (yield* Ref.get(state.backendReady))
        ? yield* resolveProviderDaemonQuitAction()
        : "leave-running";
      if (providerDaemonAction === "cancel") {
        yield* logLifecycleInfo("before-quit cancelled with active provider sessions");
        return false;
      }

      yield* Ref.set(state.quitting, true);
      yield* logLifecycleInfo("before-quit received", {
        providerDaemonAction,
      });
      yield* electronWindow.sendAll(IpcChannels.MENU_ACTION_CHANNEL, "desktop-shutdown-started");
      yield* requestDesktopShutdownAndWaitAfterOverlay();
      if (providerDaemonAction === "terminate") {
        yield* providerDaemon.stop;
      }
      return true;
    }).pipe(Effect.withSpan("desktop.lifecycle.beforeQuit")),
  )
    .then((shouldQuit) => {
      if (!shouldQuit) {
        cancelShutdown();
        return;
      }
      markQuitAllowed();
      void runEffect(
        Effect.gen(function* () {
          const electronApp = yield* ElectronApp.ElectronApp;
          yield* electronApp.quit;
        }).pipe(Effect.withSpan("desktop.lifecycle.quitAfterShutdown")),
      );
    })
    .catch((error: unknown) => {
      cancelShutdown();
      void runEffect(
        logLifecycleError("before-quit shutdown failed", {
          cause: Cause.pretty(Cause.die(error)),
        }),
      );
    });
}

function quitFromSignal(
  signal: "SIGINT" | "SIGTERM",
  runEffect: <A, E>(effect: Effect.Effect<A, E, DesktopLifecycleRuntimeServices>) => Promise<A>,
): void {
  void runEffect(
    Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({ signal });
      const electronApp = yield* ElectronApp.ElectronApp;
      const state = yield* DesktopState.DesktopState;
      const wasQuitting = yield* Ref.getAndSet(state.quitting, true);
      if (wasQuitting) return;
      yield* logLifecycleInfo("process signal received", { signal });
      yield* requestDesktopShutdownAndWait();
      yield* electronApp.quit;
    }).pipe(Effect.withSpan("desktop.lifecycle.processSignal")),
  );
}

const relaunchDesktop = Effect.fn("desktop.lifecycle.relaunch")(function* (reason: string) {
  const electronApp = yield* ElectronApp.ElectronApp;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const state = yield* DesktopState.DesktopState;
  // A burst of same-profile restart requests must have one shutdown owner.
  // Reserve it before forking, while keeping all existing shutdown budgets.
  if (yield* Ref.getAndSet(state.quitting, true)) return;
  yield* logLifecycleInfo("desktop relaunch requested", { reason });
  yield* Effect.gen(function* () {
    yield* Effect.yieldNow;
    yield* requestDesktopShutdownAndWait();
    if (
      usesDesktopRestartSupervisor({
        isDevelopment: environment.isDevelopment,
        isPackaged: environment.isPackaged,
        platform: environment.platform,
        nativeHostVersion: environment.nativeSourceHostVersion,
      })
    ) {
      yield* electronApp.exit(75);
      return;
    }
    yield* electronApp.relaunch({
      execPath: process.execPath,
      args: [...desktopRelaunchArguments(process.argv.slice(1))],
    });
    yield* electronApp.exit(0);
  }).pipe(
    Effect.catchCause((cause) =>
      logLifecycleError("desktop relaunch failed", {
        cause: Cause.pretty(cause),
      }),
    ),
    Effect.forkDetach,
    Effect.asVoid,
  );
});

/** Bind just the existing leave-running relaunch to the source desktop.
 * Backend requests cannot choose a profile, launcher, or daemon quit action. */
export class DesktopDebugRestart extends Context.Service<
  DesktopDebugRestart,
  { readonly request?: Effect.Effect<void> }
>()("cafecode/desktop/DebugRestart") {}

export const layerDebugRestart = Layer.effect(
  DesktopDebugRestart,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    // Only the POSIX source host can drain active daemons across a rebuild.
    if (
      environment.isPackaged ||
      environment.dataProfile !== "debug" ||
      environment.platform === "win32"
    )
      return {};
    const context = yield* Effect.context<
      | ElectronApp.ElectronApp
      | DesktopEnvironment.DesktopEnvironment
      | DesktopState.DesktopState
      | DesktopShutdown
    >();
    return { request: relaunchDesktop("mcp-debug-restart").pipe(Effect.provide(context)) };
  }),
);

export const layer = Layer.succeed(
  DesktopLifecycle,
  DesktopLifecycle.of({
    relaunch: relaunchDesktop,
    register: Effect.gen(function* () {
      const desktopWindow = yield* DesktopWindow.DesktopWindow;
      const electronApp = yield* ElectronApp.ElectronApp;
      const electronTheme = yield* ElectronTheme.ElectronTheme;
      const environment = yield* DesktopEnvironment.DesktopEnvironment;
      const context = yield* Effect.context<DesktopLifecycleRuntimeServices>();
      const runEffect = Effect.runPromiseWith(context);
      const preferences = yield* DesktopDevicePreferences;
      const disablePlugins = (ids: readonly string[]) =>
        Effect.gen(function* () {
          if (!(yield* preferences.disablePlugins(ids)))
            yield* logLifecycleError("visual plugin recovery failed", {});
        });
      let quitAllowed = false;
      let shutdownInProgress = false;
      yield* electronTheme.onUpdated(() => {
        void runEffect(
          desktopWindow.syncAppearance.pipe(Effect.withSpan("desktop.lifecycle.themeUpdated")),
        );
      });
      yield* electronApp.on("before-quit", (event: Electron.Event) => {
        handleBeforeQuit(
          event,
          runEffect,
          () => quitAllowed,
          () => {
            if (shutdownInProgress) {
              return false;
            }
            shutdownInProgress = true;
            return true;
          },
          () => {
            shutdownInProgress = false;
          },
          () => {
            quitAllowed = true;
          },
        );
      });
      yield* electronApp.on("activate", () => {
        void runEffect(desktopWindow.activate.pipe(Effect.withSpan("desktop.lifecycle.activate")));
      });
      yield* electronApp.on(
        "second-instance",
        (
          _event: Electron.Event,
          argv: readonly string[],
          workingDirectory: string,
          additionalData: unknown,
        ) => {
          void runEffect(
            Effect.gen(function* () {
              const additionalDataKeyCount =
                typeof additionalData === "object" && additionalData !== null
                  ? Object.keys(additionalData).length
                  : 0;
              yield* logLifecycleInfo("second desktop instance requested", {
                argvCount: argv.length,
                workingDirectoryProvided: workingDirectory.length > 0,
                additionalDataKeyCount,
              });
              // userData was selected before taking the native instance lock.
              // Never turn an argv substring, another profile, or an unknown
              // legacy payload into process-termination authority.
              if (acceptsDesktopRestartRequest(additionalData, environment)) {
                yield* relaunchDesktop("profile-restart");
                return;
              }
              const target = pluginRecoveryTarget(additionalData, environment);
              if (target) yield* disablePlugins([target]);
              yield* desktopWindow.activate;
            }).pipe(Effect.withSpan("desktop.lifecycle.secondInstance")),
          );
        },
      );
      // The native lock is taken before foundation IO. Retire its minimal
      // early listener only after this receiver exists, draining one coalesced
      // accepted request synchronously so startup has no lost-control window.
      const earlyProfileStartup = yield* Effect.serviceOption(DesktopDataProfileStartup);
      if (Option.isSome(earlyProfileStartup)) {
        const pending = earlyProfileStartup.value.finishEarlyCapture();
        if (pending.disable.length) yield* disablePlugins(pending.disable);
        if (pending.restart) yield* relaunchDesktop("profile-restart");
      }
      yield* electronApp.on("window-all-closed", () => {
        void runEffect(
          Effect.gen(function* () {
            const app = yield* ElectronApp.ElectronApp;
            const state = yield* DesktopState.DesktopState;
            // During initial startup before any main window has been created,
            // only the auxiliary startup status window can exist. Programmatic
            // disposal when handing off to a startup recovery or fatal-error
            // dialog must not quit Linux/Windows before that dialog opens; user
            // window-close and dialog Cancel paths call app.quit directly.
            // Once a main window has been created, closing all windows must
            // still quit even if a backend health failure temporarily cleared
            // `backendReady`.
            if (
              environment.platform !== "darwin" &&
              (yield* Ref.get(state.mainWindowCreated)) &&
              !(yield* Ref.get(state.quitting))
            ) {
              yield* app.quit;
            }
          }).pipe(Effect.withSpan("desktop.lifecycle.windowAllClosed")),
        );
      });

      if (environment.platform !== "win32") {
        yield* addScopedListener(process, "SIGINT", () => {
          quitFromSignal("SIGINT", runEffect);
        });
        yield* addScopedListener(process, "SIGTERM", () => {
          quitFromSignal("SIGTERM", runEffect);
        });
      }
    }).pipe(Effect.withSpan("desktop.lifecycle.register")),
  }),
);
