import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import type * as Electron from "electron";
import { vi } from "vitest";
import { setUiLocale } from "@cafecode/shared/i18n";
import { DESKTOP_UI_LOCALE_CHANGED_CHANNEL } from "../settings/DesktopUiLocaleBridge.ts";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import { WINDOW_FULL_SCREEN_CHANGED_CHANNEL } from "../ipc/channels.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import * as DesktopStartupWindow from "./DesktopStartupWindow.ts";

const environmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: false,
  resourcesPath: "/repo/resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

function makeFakeBrowserWindow() {
  const setPermissionCheckHandler = vi.fn();
  const setPermissionRequestHandler = vi.fn();
  const webContents = {
    copyImageAt: vi.fn(),
    executeJavaScriptInIsolatedWorld: vi.fn(async () => null),
    mainFrame: { frameToken: "main-document", detached: false, url: "http://127.0.0.1:5733/" },
    isDestroyed: vi.fn(() => false),
    isLoadingMainFrame: vi.fn(() => false),
    on: vi.fn(),
    once: vi.fn(),
    openDevTools: vi.fn(),
    replaceMisspelling: vi.fn(),
    send: vi.fn(),
    session: {
      setPermissionCheckHandler,
      setPermissionRequestHandler,
    },
    setWindowOpenHandler: vi.fn(),
  };

  const window = {
    focus: vi.fn(),
    isDestroyed: vi.fn(() => false),
    isFullScreen: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    loadURL: vi.fn(() => Promise.resolve()),
    on: vi.fn(),
    once: vi.fn(),
    restore: vi.fn(),
    setBackgroundColor: vi.fn(),
    setTitle: vi.fn(),
    setTitleBarOverlay: vi.fn(),
    show: vi.fn(),
    webContents,
  };

  return {
    window: window as unknown as Electron.BrowserWindow,
    loadURL: window.loadURL,
    openDevTools: webContents.openDevTools,
    onContents: webContents.on,
    setPermissionCheckHandler,
    setPermissionRequestHandler,
    once: window.once,
  };
}

const desktopAssetsLayer = Layer.succeed(DesktopAssets.DesktopAssets, {
  iconPaths: Effect.succeed({
    ico: Option.none<string>(),
    icns: Option.none<string>(),
    png: Option.none<string>(),
  }),
  resolveResourcePath: () => Effect.succeed(Option.none<string>()),
} satisfies DesktopAssets.DesktopAssetsShape);

const desktopServerExposureLayer = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.succeed({
    port: 3773,
    httpsPort: undefined,
    bindHost: "127.0.0.1",
    httpBaseUrl: new URL("http://127.0.0.1:3773"),
    httpsBaseUrl: undefined,
  }),
  configureFromSettings: () => Effect.die("unexpected configureFromSettings"),
  setMode: () => Effect.die("unexpected setMode"),
  setHttpsEnabled: () => Effect.die("unexpected setHttpsEnabled"),
  getAdvertisedEndpoints: Effect.die("unexpected getAdvertisedEndpoints"),
} satisfies DesktopServerExposure.DesktopServerExposureShape);

const popupTemplate = vi.fn<ElectronMenu.ElectronMenuShape["popupTemplate"]>(() => Effect.void);
const electronMenuLayer = Layer.succeed(ElectronMenu.ElectronMenu, {
  setApplicationMenu: () => Effect.void,
  popupTemplate,
  showContextMenu: () => Effect.succeed(Option.none()),
} satisfies ElectronMenu.ElectronMenuShape);

const electronShellLayer = Layer.succeed(ElectronShell.ElectronShell, {
  openExternal: () => Effect.succeed(true),
  openPath: () => Effect.succeed(true),
  revealPath: () => Effect.succeed(true),
  copyText: () => Effect.void,
} satisfies ElectronShell.ElectronShellShape);

const electronThemeLayer = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
} satisfies ElectronTheme.ElectronThemeShape);

const desktopIpcLayer = Layer.succeed(DesktopIpc.DesktopIpc, {
  trustWebContents: () => Effect.void,
  handle: () => Effect.void,
  handleSync: () => Effect.void,
} satisfies DesktopIpc.DesktopIpcShape);

function makeDesktopEnvironmentLayer(platform: NodeJS.Platform) {
  return DesktopEnvironment.layer({ ...environmentInput, platform }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          CAFE_CODE_DESKTOP_DEV: "true",
          CAFE_CODE_PORT: "3773",
          VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
        }),
      ),
    ),
  );
}

function makeTestLayer(input: {
  readonly window: Electron.BrowserWindow;
  readonly createCount: Ref.Ref<number>;
  readonly mainWindow: Ref.Ref<Option.Option<Electron.BrowserWindow>>;
  readonly platform?: NodeJS.Platform;
  readonly requestQuit?: Effect.Effect<void>;
  readonly onCreate?: (options: Electron.BrowserWindowConstructorOptions) => void;
  readonly onReveal?: () => void;
  readonly startupWindow?: DesktopStartupWindow.DesktopStartupWindowShape;
}) {
  const electronWindowLayer = Layer.succeed(ElectronWindow.ElectronWindow, {
    create: (options) =>
      Effect.sync(() => input.onCreate?.(options)).pipe(
        Effect.andThen(Ref.update(input.createCount, (count) => count + 1)),
        Effect.as(input.window),
      ),
    main: Ref.get(input.mainWindow),
    currentMainOrFirst: Ref.get(input.mainWindow),
    focusedMainOrFirst: Ref.get(input.mainWindow),
    setMain: (window) => Ref.set(input.mainWindow, Option.some(window)),
    clearMain: () => Ref.set(input.mainWindow, Option.none()),
    reveal: () => Effect.sync(() => input.onReveal?.()),
    sendAll: () => Effect.void,
    destroyAll: Effect.void,
    syncAllAppearance: (sync) => sync(input.window),
  } satisfies ElectronWindow.ElectronWindowShape);

  const electronAppLayer = Layer.effect(
    ElectronApp.ElectronApp,
    Effect.map(Effect.service(ElectronApp.ElectronApp), (app) => ({
      ...app,
      quit: input.requestQuit ?? Effect.die("unexpected quit"),
    })),
  ).pipe(Layer.provide(ElectronApp.layer));

  return DesktopWindow.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        desktopAssetsLayer,
        makeDesktopEnvironmentLayer(input.platform ?? environmentInput.platform),
        desktopServerExposureLayer,
        electronAppLayer,
        electronMenuLayer,
        electronShellLayer,
        electronThemeLayer,
        electronWindowLayer,
        desktopIpcLayer,
        input.startupWindow
          ? Layer.succeed(DesktopStartupWindow.DesktopStartupWindow, input.startupWindow)
          : Layer.empty,
      ),
    ),
    Layer.provideMerge(DesktopState.layer),
  );
}

describe("DesktopWindow", () => {
  it.effect("vetoes the Linux window close before requesting a cancellable quit", () =>
    Effect.gen(function* () {
      const fixture = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const quitRequested = yield* Deferred.make<void>();
      const layer = makeTestLayer({
        window: fixture.window,
        createCount,
        mainWindow,
        platform: "linux",
        requestQuit: Deferred.succeed(quitRequested, undefined).pipe(Effect.asVoid),
      });

      yield* Effect.gen(function* () {
        const windows = yield* DesktopWindow.DesktopWindow;
        const state = yield* DesktopState.DesktopState;
        assert.isFalse(yield* Ref.get(state.mainWindowCreated));
        yield* windows.handleBackendReady;
        assert.isTrue(yield* Ref.get(state.mainWindowCreated));

        const on = fixture.window.on as ReturnType<typeof vi.fn>;
        const close = on.mock.calls.find(([event]) => event === "close")?.[1];
        assert.isFunction(close);
        const preventDefault = vi.fn();
        close!({ preventDefault });
        assert.equal(
          preventDefault.mock.calls.length,
          1,
          "the close event must be vetoed synchronously",
        );
        yield* Deferred.await(quitRequested);

        yield* Ref.set(state.quitting, true);
        preventDefault.mockClear();
        close!({ preventDefault });
        assert.equal(
          preventDefault.mock.calls.length,
          0,
          "committed shutdown may close the window",
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("routes the native Copy Image gesture through the original-image reader", () =>
    Effect.gen(function* () {
      const fixture = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const shown = Promise.withResolvers<ElectronMenu.ElectronMenuTemplateInput>();
      const copied = Promise.withResolvers<void>();
      popupTemplate.mockImplementationOnce((input) => Effect.sync(() => shown.resolve(input)));
      const copyImageAt = fixture.window.webContents.copyImageAt as ReturnType<typeof vi.fn>;
      copyImageAt.mockImplementationOnce(() => copied.resolve());
      yield* Effect.gen(function* () {
        const windows = yield* DesktopWindow.DesktopWindow;
        yield* windows.handleBackendReady;
        const contextMenu = fixture.onContents.mock.calls.find(
          ([name]) => name === "context-menu",
        )?.[1];
        assert.isFunction(contextMenu);
        const event = { preventDefault: vi.fn() };
        contextMenu!(event, {
          frame: fixture.window.webContents.mainFrame,
          srcURL: "blob:http://127.0.0.1:5733/original-image",
          x: 12,
          y: 34,
          mediaType: "image",
          hasImageContents: true,
          linkURL: "",
          editFlags: {},
        });
        const { template } = yield* Effect.promise(() => shown.promise);
        const copy = template.find((item) => item.label === "Copy Image");
        assert.isDefined(copy?.click);
        assert.equal(copy.enabled, true);
        assert.equal(copyImageAt.mock.calls.length, 0, "opening a menu never copies pixels");
        copy.click({} as Electron.MenuItem, fixture.window, {} as Electron.KeyboardEvent);
        yield* Effect.promise(() => copied.promise);
        assert.deepEqual(copyImageAt.mock.calls, [[12, 34]]);
        assert.equal(
          (fixture.window.webContents.executeJavaScriptInIsolatedWorld as ReturnType<typeof vi.fn>)
            .mock.calls.length,
          1,
        );
      }).pipe(Effect.provide(makeTestLayer({ window: fixture.window, createCount, mainWindow })));
    }),
  );

  it.effect("publishes native fullscreen changes only from its live window", () =>
    Effect.gen(function* () {
      const fixture = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      yield* Effect.gen(function* () {
        const windows = yield* DesktopWindow.DesktopWindow;
        yield* windows.handleBackendReady;
        const on = fixture.window.on as ReturnType<typeof vi.fn>;
        const enter = on.mock.calls.find(([name]) => name === "enter-full-screen")?.[1];
        const leave = on.mock.calls.find(([name]) => name === "leave-full-screen")?.[1];
        assert.isFunction(enter);
        assert.isFunction(leave);
        const fullScreen = fixture.window.isFullScreen as ReturnType<typeof vi.fn>;
        const send = fixture.window.webContents.send as ReturnType<typeof vi.fn>;
        fullScreen.mockReturnValue(true);
        enter!();
        assert.deepEqual(send.mock.calls.at(-1), [WINDOW_FULL_SCREEN_CHANGED_CHANNEL, true]);
        fullScreen.mockReturnValue(false);
        leave!();
        assert.deepEqual(send.mock.calls.at(-1), [WINDOW_FULL_SCREEN_CHANGED_CHANNEL, false]);
        const calls = send.mock.calls.length;
        (fixture.window.webContents.isDestroyed as ReturnType<typeof vi.fn>).mockReturnValue(true);
        enter!();
        assert.equal(send.mock.calls.length, calls);
        (fixture.window.webContents.isDestroyed as ReturnType<typeof vi.fn>).mockReturnValue(false);
        (fixture.window.isDestroyed as ReturnType<typeof vi.fn>).mockReturnValue(true);
        leave!();
        assert.equal(send.mock.calls.length, calls);
        assert.equal(yield* Ref.get(createCount), 1);
      }).pipe(Effect.provide(makeTestLayer({ window: fixture.window, createCount, mainWindow })));
    }),
  );

  it.effect(
    "reconciles the selected locale after document load and retires its exact-window observer",
    () =>
      Effect.gen(function* () {
        setUiLocale("en");
        const fixture = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        yield* Effect.scoped(
          Effect.gen(function* () {
            const windows = yield* DesktopWindow.DesktopWindow;
            yield* windows.handleBackendReady;
            const loadListener = (
              fixture.window.webContents.on as ReturnType<typeof vi.fn>
            ).mock.calls.find(([name]) => name === "did-finish-load")?.[1];
            assert.isFunction(loadListener);
            setUiLocale("ja");
            loadListener!();
            const send = fixture.window.webContents.send as ReturnType<typeof vi.fn>;
            assert.deepEqual(send.mock.calls.at(-1), [DESKTOP_UI_LOCALE_CHANGED_CHANNEL, "ja"]);
            setUiLocale("ko");
            assert.deepEqual(send.mock.calls.at(-1), [DESKTOP_UI_LOCALE_CHANGED_CHANNEL, "ko"]);
            assert.equal(
              yield* Ref.get(createCount),
              1,
              "presentation never creates another window",
            );
          }).pipe(
            Effect.provide(makeTestLayer({ window: fixture.window, createCount, mainWindow })),
          ),
        );
        const send = fixture.window.webContents.send as ReturnType<typeof vi.fn>;
        const calls = send.mock.calls.length;
        setUiLocale("en");
        assert.equal(send.mock.calls.length, calls);
      }).pipe(Effect.ensuring(Effect.sync(() => setUiLocale("en")))),
  );
  it.effect("keeps startup feedback until the real main window is revealed", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const actions: string[] = [];
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        onReveal: () => {
          actions.push("reveal-main");
        },
        startupWindow: {
          begin: Effect.void,
          update: () => Effect.void,
          close: Effect.sync(() => {
            actions.push("close-startup");
          }),
        },
      });
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;
        assert.deepEqual(actions, [], "a healthy backend is not yet a visible main window");
        const reveal = fakeWindow.once.mock.calls.find(([name]) => name === "ready-to-show")?.[1];
        assert.isDefined(reveal);
        reveal!();
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.deepEqual(actions, ["reveal-main", "close-startup"]);
        reveal!();
        yield* Effect.yieldNow;
        assert.deepEqual(actions, ["reveal-main", "close-startup"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("keeps embedded rendering frames outside the native capability boundary", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const onCreate = vi.fn();
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        onCreate,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;
        assert.equal(onCreate.mock.calls.length, 1);
        assert.include(onCreate.mock.calls[0]?.[0].webPreferences, {
          contextIsolation: true,
          nodeIntegration: false,
          nodeIntegrationInSubFrames: false,
          sandbox: true,
        });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not open a development window until the backend is ready", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.activate;
        assert.equal(yield* Ref.get(createCount), 0);

        yield* desktopWindow.handleBackendReady;
        assert.equal(yield* Ref.get(createCount), 1);
        assert.deepEqual(fakeWindow.loadURL.mock.calls[0], ["http://127.0.0.1:5733/"]);
        const navigate = fakeWindow.onContents.mock.calls.find(
          ([name]) => name === "will-navigate",
        )?.[1];
        const redirect = fakeWindow.onContents.mock.calls.find(
          ([name]) => name === "will-redirect",
        )?.[1];
        assert.isFunction(navigate);
        assert.isFunction(redirect);
        for (const destination of [
          "http://127.0.0.1:3773/",
          "http://localhost:5733/",
          "file:///unrelated.html",
          "https://evil.example/",
        ]) {
          const preventDefault = vi.fn();
          navigate!({ preventDefault }, destination);
          assert.equal(preventDefault.mock.calls.length, 1);
          preventDefault.mockClear();
          redirect!({ preventDefault }, destination, false, true);
          assert.equal(preventDefault.mock.calls.length, 1);
        }
        const preventDefault = vi.fn();
        navigate!({ preventDefault }, "http://127.0.0.1:5733/chat/one");
        assert.equal(preventDefault.mock.calls.length, 0);
        assert.equal(fakeWindow.openDevTools.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("grants only trusted top-level microphone requests", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady;

        const checkHandler = fakeWindow.setPermissionCheckHandler.mock.calls[0]?.[0] as
          | NonNullable<Parameters<Electron.Session["setPermissionCheckHandler"]>[0]>
          | undefined;
        const requestHandler = fakeWindow.setPermissionRequestHandler.mock.calls[0]?.[0] as
          | NonNullable<Parameters<Electron.Session["setPermissionRequestHandler"]>[0]>
          | undefined;
        assert.isDefined(checkHandler);
        assert.isDefined(requestHandler);

        const trustedWebContents = fakeWindow.window.webContents;
        const checkDetails: Electron.PermissionCheckHandlerHandlerDetails = {
          isMainFrame: true,
          mediaType: "audio",
          requestingUrl: "http://127.0.0.1:5733/chat",
          securityOrigin: "http://127.0.0.1:5733",
        };
        assert.isTrue(
          checkHandler(trustedWebContents, "media", "http://127.0.0.1:5733", checkDetails),
        );
        assert.isFalse(
          checkHandler(trustedWebContents, "media", "https://attacker.example", checkDetails),
        );
        assert.isFalse(
          checkHandler(trustedWebContents, "media", "http://127.0.0.1:5733", {
            ...checkDetails,
            mediaType: "video",
          }),
        );
        assert.isFalse(
          checkHandler(trustedWebContents, "media", "http://127.0.0.1:5733", {
            ...checkDetails,
            isMainFrame: false,
          }),
        );
        assert.isFalse(
          checkHandler({} as Electron.WebContents, "media", "http://127.0.0.1:5733", checkDetails),
        );

        const requestResult = vi.fn();
        requestHandler(trustedWebContents, "media", requestResult, {
          isMainFrame: true,
          requestingUrl: "http://127.0.0.1:5733/chat",
          securityOrigin: "http://127.0.0.1:5733",
          mediaTypes: ["audio"],
        });
        assert.deepStrictEqual(requestResult.mock.calls, [[true]]);

        const cameraResult = vi.fn();
        requestHandler(trustedWebContents, "media", cameraResult, {
          isMainFrame: true,
          requestingUrl: "http://127.0.0.1:5733/chat",
          securityOrigin: "http://127.0.0.1:5733",
          mediaTypes: ["audio", "video"],
        });
        assert.deepStrictEqual(cameraResult.mock.calls, [[false]]);
      }).pipe(Effect.provide(layer));
    }),
  );
});
