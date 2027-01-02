import { getUiLocale, subscribeUiLocale, uiText } from "@cafecode/shared/i18n";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import type * as Electron from "electron";

import { stopStartupCpuProfiler } from "@cafecode/shared/startupProfiler";
import * as DesktopAppIcon from "../app/DesktopAppIcon.ts";
import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import { trustAudioWebContents } from "./TrustedAudioPermissionPolicy.ts";
import * as DesktopStartupWindow from "./DesktopStartupWindow.ts";
import * as DesktopUiLocale from "../settings/DesktopUiLocale.ts";
import { makeImageClipboard } from "./ImageClipboard.ts";
import {
  DESKTOP_UI_LOCALE_CHANGED_CHANNEL,
  desktopUiLocaleArguments,
} from "../settings/DesktopUiLocaleBridge.ts";

const TITLEBAR_HEIGHT = 40;
const TITLEBAR_COLOR = "#01000000"; // #00000000 does not work correctly on Linux
const TITLEBAR_LIGHT_SYMBOL_COLOR = "#1f2937";
const TITLEBAR_DARK_SYMBOL_COLOR = "#f8fafc";

type WindowTitleBarOptions = Pick<
  Electron.BrowserWindowConstructorOptions,
  "titleBarOverlay" | "titleBarStyle" | "trafficLightPosition"
>;

type DesktopWindowRuntimeServices =
  | DesktopEnvironment.DesktopEnvironment
  | DesktopAssets.DesktopAssets
  | DesktopServerExposure.DesktopServerExposure
  | DesktopState.DesktopState
  | ElectronMenu.ElectronMenu
  | ElectronShell.ElectronShell
  | ElectronTheme.ElectronTheme
  | ElectronWindow.ElectronWindow
  | DesktopIpc.DesktopIpc;

export class DesktopWindowDevServerUrlMissingError extends Data.TaggedError(
  "DesktopWindowDevServerUrlMissingError",
)<{}> {
  override get message() {
    return "VITE_DEV_SERVER_URL is required in desktop development.";
  }
}

export type DesktopWindowError =
  | DesktopWindowDevServerUrlMissingError
  | ElectronWindow.ElectronWindowCreateError;

export interface DesktopWindowShape {
  readonly createMain: Effect.Effect<Electron.BrowserWindow, DesktopWindowError>;
  readonly ensureMain: Effect.Effect<Electron.BrowserWindow, DesktopWindowError>;
  readonly revealOrCreateMain: Effect.Effect<Electron.BrowserWindow, DesktopWindowError>;
  readonly activate: Effect.Effect<void, DesktopWindowError>;
  readonly createMainIfBackendReady: Effect.Effect<void, DesktopWindowError>;
  readonly handleBackendReady: Effect.Effect<void, DesktopWindowError>;
  readonly invalidateLocalEnvironmentBootstrap?: Effect.Effect<void>;
  readonly dispatchMenuAction: (action: string) => Effect.Effect<void, DesktopWindowError>;
  readonly syncAppearance: Effect.Effect<void>;
}

export class DesktopWindow extends Context.Service<DesktopWindow, DesktopWindowShape>()(
  "cafecode/desktop/Window",
) {}

const { logInfo: logWindowInfo, logWarning: logWindowWarning } =
  DesktopObservability.makeComponentLogger("desktop-window");

function resolveDesktopDevServerUrl(
  environment: DesktopEnvironment.DesktopEnvironmentShape,
): Effect.Effect<string, DesktopWindowDevServerUrlMissingError> {
  return Option.match(environment.devServerUrl, {
    onNone: () => Effect.fail(new DesktopWindowDevServerUrlMissingError()),
    onSome: (url) => Effect.succeed(url.href),
  });
}

function getIconOption(
  iconPaths: DesktopAssets.DesktopIconPaths,
): { icon: string } | Record<string, never> {
  if (process.platform === "darwin") return {}; // macOS uses .icns from app bundle
  const ext = process.platform === "win32" ? "ico" : "png";
  return Option.match(iconPaths[ext], {
    onNone: () => ({}),
    onSome: (icon) => ({ icon }),
  });
}

// Match the renderer's boot-shell page colours (apps/web/index.html) so the
// native window does not flash a different shade before the first paint.
function getInitialWindowBackgroundColor(shouldUseDarkColors: boolean): string {
  return shouldUseDarkColors ? "#161616" : "#f9f9f9";
}

function getWindowTitleBarOptions(shouldUseDarkColors: boolean): WindowTitleBarOptions {
  if (process.platform === "darwin") {
    return {
      titleBarStyle: "hiddenInset",
      // The 14px buttons sit centred in the renderer's 44px title band
      // (--app-titlebar-height in apps/web/src/index.css): (44 - 14) / 2 = 15.
      // Keep the two in sync so sidebar, Desk tab and Settings titles line up.
      trafficLightPosition: { x: 16, y: 15 },
    };
  }

  return {
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: TITLEBAR_COLOR,
      height: TITLEBAR_HEIGHT,
      symbolColor: shouldUseDarkColors ? TITLEBAR_DARK_SYMBOL_COLOR : TITLEBAR_LIGHT_SYMBOL_COLOR,
    },
  };
}

function syncWindowAppearance(
  window: Electron.BrowserWindow,
  shouldUseDarkColors: boolean,
): Effect.Effect<void> {
  return Effect.sync(() => {
    if (window.isDestroyed()) {
      return;
    }

    window.setBackgroundColor(getInitialWindowBackgroundColor(shouldUseDarkColors));
    const { titleBarOverlay } = getWindowTitleBarOptions(shouldUseDarkColors);
    if (typeof titleBarOverlay === "object") {
      window.setTitleBarOverlay(titleBarOverlay);
    }
  });
}

type RevealSubscription = (listener: () => void) => void;

function bindFirstRevealTrigger(
  subscribers: readonly RevealSubscription[],
  reveal: () => void,
): void {
  let revealed = false;
  const fire = () => {
    if (revealed) return;
    revealed = true;
    reveal();
  };
  for (const subscribe of subscribers) {
    subscribe(fire);
  }
}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const assets = yield* DesktopAssets.DesktopAssets;
  const appIcon = yield* Effect.serviceOption(DesktopAppIcon.DesktopAppIcon);
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronMenu = yield* ElectronMenu.ElectronMenu;
  const electronShell = yield* ElectronShell.ElectronShell;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const desktopIpc = yield* DesktopIpc.DesktopIpc;
  const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
  const state = yield* DesktopState.DesktopState;
  const startupWindow = yield* Effect.serviceOption(DesktopStartupWindow.DesktopStartupWindow);
  const locale = yield* Effect.serviceOption(DesktopUiLocale.DesktopUiLocale);
  const context = yield* Effect.context<DesktopWindowRuntimeServices>();
  const runPromise = Effect.runPromiseWith(context);
  const localeSubscriptions = new Set<() => void>();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const unsubscribe of localeSubscriptions) unsubscribe();
      localeSubscriptions.clear();
    }),
  );

  const createWindow = Effect.fn("desktop.window.createWindow")(function* (
    backendHttpUrl: URL,
  ): Effect.fn.Return<Electron.BrowserWindow, DesktopWindowError> {
    const iconPaths = yield* assets.iconPaths;
    const chosenIcon = Option.isSome(appIcon)
      ? yield* appIcon.value.effectiveIconPath
      : Option.none<string>();
    const iconOption =
      process.platform !== "darwin" && Option.isSome(chosenIcon)
        ? { icon: chosenIcon.value }
        : getIconOption(iconPaths);
    const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
    const systemLocale = Option.isSome(locale) ? yield* locale.value.systemLocale : "en";
    const window = yield* electronWindow.create({
      width: 1100,
      height: 780,
      minWidth: 840,
      minHeight: 620,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: getInitialWindowBackgroundColor(shouldUseDarkColors),
      ...iconOption,
      title: environment.displayName,
      ...getWindowTitleBarOptions(shouldUseDarkColors),
      webPreferences: {
        additionalArguments: desktopUiLocaleArguments(systemLocale, getUiLocale()),
        preload: environment.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        // Embedded renderers process untrusted diagram text. Do not rely only
        // on Electron's default when keeping their Node/preload surface absent.
        nodeIntegrationInSubFrames: false,
        sandbox: true,
      },
    });
    if (environment.platform !== "darwin") {
      window.on("close", (event) => {
        if (Ref.getUnsafe(state.quitting)) return;
        // Keep this renderer alive while the app decides whether to quit.
        event.preventDefault();
        void runPromise(electronApp.quit);
      });
    }
    const unsubscribeLocale = subscribeUiLocale(() => {
      if (!window.isDestroyed()) {
        window.webContents.send(DESKTOP_UI_LOCALE_CHANGED_CHANNEL, getUiLocale());
      }
    });
    localeSubscriptions.add(unsubscribeLocale);
    window.once("closed", () => {
      unsubscribeLocale();
      localeSubscriptions.delete(unsubscribeLocale);
    });

    const rendererUrl = environment.isDevelopment
      ? new URL(yield* resolveDesktopDevServerUrl(environment))
      : backendHttpUrl;
    yield* desktopIpc.trustWebContents(window.webContents, { url: rendererUrl, role: "main" });
    const guardNavigation = (event: { preventDefault(): void }, destination: string) => {
      if (!DesktopIpc.isTrustedDesktopIpcFrameUrl(destination, rendererUrl)) event.preventDefault();
    };
    window.webContents.on("will-navigate", guardNavigation);
    window.webContents.on("will-redirect", (event, destination, _inPlace, isMainFrame) => {
      if (isMainFrame) guardNavigation(event, destination);
    });
    trustAudioWebContents(window.webContents, rendererUrl, { fullscreen: true });

    // Native macOS fullscreen is distinct from document.fullscreenElement.
    // Keep native events authoritative even on releases where display-mode
    // queries miss it (electron/electron#51396). Notify only this window's renderer
    // after the asynchronous native transition finishes; reloads read the
    // current state through the separately trusted read-only IPC method.
    const publishFullScreen = () => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(
          IpcChannels.WINDOW_FULL_SCREEN_CHANGED_CHANNEL,
          window.isFullScreen(),
        );
      }
    };
    window.on("enter-full-screen", publishFullScreen);
    window.on("leave-full-screen", publishFullScreen);

    const imageClipboard = makeImageClipboard(window.webContents, rendererUrl);
    window.webContents.on("context-menu", (event, params) => {
      event.preventDefault();
      const copyImage = imageClipboard.capture(params);

      const menuTemplate: Electron.MenuItemConstructorOptions[] = [];

      if (params.misspelledWord) {
        for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
          menuTemplate.push({
            label: suggestion,
            click: () => window.webContents.replaceMisspelling(suggestion),
          });
        }
        if (params.dictionarySuggestions.length === 0) {
          menuTemplate.push({ label: uiText("No suggestions"), enabled: false });
        }
        menuTemplate.push({ type: "separator" });
      }

      if (Option.isSome(ElectronShell.parseSafeExternalUrl(params.linkURL))) {
        menuTemplate.push(
          {
            label: uiText("Copy Link"),
            click: () => {
              void runPromise(
                electronShell
                  .copyText(params.linkURL)
                  .pipe(Effect.catch(() => logWindowWarning("link copy failed"))),
              );
            },
          },
          { type: "separator" },
        );
      }

      if (params.mediaType === "image") {
        menuTemplate.push({
          label: uiText("Copy Image"),
          enabled: params.hasImageContents,
          click: () => {
            void copyImage().then((result) => {
              if (result === "failed") void runPromise(logWindowWarning("image copy failed"));
            });
          },
        });
        menuTemplate.push({ type: "separator" });
      }

      menuTemplate.push(
        { role: "cut", label: uiText("Cut"), enabled: params.editFlags.canCut },
        { role: "copy", label: uiText("Copy"), enabled: params.editFlags.canCopy },
        { role: "paste", label: uiText("Paste"), enabled: params.editFlags.canPaste },
        { role: "selectAll", label: uiText("Select All"), enabled: params.editFlags.canSelectAll },
      );

      void runPromise(electronMenu.popupTemplate({ window, template: menuTemplate }));
    });

    window.webContents.setWindowOpenHandler(({ url }) => {
      if (Option.isSome(ElectronShell.parseSafeExternalUrl(url))) {
        void runPromise(electronShell.openExternal(url));
      }
      return { action: "deny" };
    });

    window.on("page-title-updated", (event) => {
      event.preventDefault();
      window.setTitle(environment.displayName);
    });
    window.webContents.on("did-finish-load", () => {
      window.setTitle(environment.displayName);
      // Initial scalar arguments precede asynchronous trust/navigation. A
      // presentation-only change in that interval is reconciled after the
      // preload's listener exists, with no new renderer request or authority.
      if (!window.isDestroyed())
        window.webContents.send(DESKTOP_UI_LOCALE_CHANGED_CHANNEL, getUiLocale());
    });
    window.webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          return;
        }
        void runPromise(
          logWindowWarning("main window failed to load", {
            errorCode,
            errorDescription,
            url: validatedURL,
          }),
        );
      },
    );
    window.webContents.on("render-process-gone", (_event, details) => {
      void runPromise(
        logWindowWarning("main window render process gone", {
          reason: details.reason,
          exitCode: details.exitCode,
        }),
      );
    });

    const revealSubscribers: RevealSubscription[] = [(fire) => window.once("ready-to-show", fire)];
    if (process.platform === "linux") {
      revealSubscribers.push((fire) => window.webContents.once("did-finish-load", fire));
    }
    bindFirstRevealTrigger(revealSubscribers, () => {
      void runPromise(
        electronWindow
          .reveal(window)
          .pipe(
            Effect.andThen(Option.isSome(startupWindow) ? startupWindow.value.close : Effect.void),
          ),
      );
      void stopStartupCpuProfiler("desktop-window-revealed");
    });

    if (environment.isDevelopment) {
      void window.loadURL(rendererUrl.href);
      window.webContents.openDevTools({ mode: "detach" });
    } else {
      void window.loadURL(backendHttpUrl.href);
    }

    window.on("closed", () => {
      void runPromise(electronWindow.clearMain(Option.some(window)));
    });

    return window;
  });

  const createMain = Effect.gen(function* () {
    const backendConfig = yield* serverExposure.backendConfig;
    const window = yield* createWindow(backendConfig.httpBaseUrl);
    yield* electronWindow.setMain(window);
    yield* Ref.set(state.mainWindowCreated, true);
    yield* logWindowInfo("main window created");
    return window;
  }).pipe(Effect.withSpan("desktop.window.createMain"));

  const ensureMain = Effect.gen(function* () {
    const existingWindow = yield* electronWindow.currentMainOrFirst;
    if (Option.isSome(existingWindow)) {
      return existingWindow.value;
    }
    return yield* createMain;
  }).pipe(Effect.withSpan("desktop.window.ensureMain"));

  const revealOrCreateMain = Effect.gen(function* () {
    const window = yield* ensureMain;
    yield* electronWindow.reveal(window);
    return window;
  }).pipe(Effect.withSpan("desktop.window.revealOrCreateMain"));

  const createMainIfBackendReady = Effect.gen(function* () {
    const backendReady = yield* Ref.get(state.backendReady);
    if (!backendReady) return;
    const existingWindow = yield* electronWindow.currentMainOrFirst;
    if (Option.isSome(existingWindow)) return;
    yield* createMain;
  }).pipe(Effect.withSpan("desktop.window.createMainIfBackendReady"));

  return DesktopWindow.of({
    createMain,
    ensureMain,
    revealOrCreateMain,
    activate: Effect.gen(function* () {
      const existingWindow = yield* electronWindow.currentMainOrFirst;
      if (Option.isSome(existingWindow)) {
        yield* electronWindow.reveal(existingWindow.value);
      } else {
        yield* createMainIfBackendReady;
      }
    }).pipe(Effect.withSpan("desktop.window.activate")),
    createMainIfBackendReady,
    handleBackendReady: Effect.gen(function* () {
      yield* Ref.set(state.backendReady, true);
      yield* logWindowInfo("backend ready", { source: "http" });
      yield* createMainIfBackendReady;
    }).pipe(Effect.withSpan("desktop.window.handleBackendReady")),
    invalidateLocalEnvironmentBootstrap: Effect.suspend(() =>
      electronWindow.sendAllWindows
        ? electronWindow.sendAllWindows(IpcChannels.LOCAL_ENVIRONMENT_BOOTSTRAP_CHANGED_CHANNEL)
        : electronWindow.sendAll(IpcChannels.LOCAL_ENVIRONMENT_BOOTSTRAP_CHANGED_CHANNEL),
    ),
    dispatchMenuAction: Effect.fn("desktop.window.dispatchMenuAction")(function* (action) {
      yield* Effect.annotateCurrentSpan({ action });
      const existingWindow = yield* electronWindow.focusedMainOrFirst;
      const targetWindow = Option.isSome(existingWindow) ? existingWindow.value : yield* createMain;

      const send = () => {
        if (targetWindow.isDestroyed()) return;
        targetWindow.webContents.send(IpcChannels.MENU_ACTION_CHANNEL, action);
        void runPromise(electronWindow.reveal(targetWindow));
      };

      if (targetWindow.webContents.isLoadingMainFrame()) {
        targetWindow.webContents.once("did-finish-load", send);
        return;
      }

      send();
    }),
    syncAppearance: Effect.gen(function* () {
      const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
      yield* electronWindow.syncAllAppearance((window) =>
        syncWindowAppearance(window, shouldUseDarkColors),
      );
    }).pipe(Effect.withSpan("desktop.window.syncAppearance")),
  });
});

export const layer = Layer.effect(DesktopWindow, make);
