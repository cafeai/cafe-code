import {
  type ContextMenuItem,
  DEFAULT_CLIENT_SETTINGS,
  type DesktopBridge,
  EnvironmentId,
} from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createLocalApi } from "./localApi";

const showContextMenuFallbackMock =
  vi.fn<
    <T extends string>(
      items: readonly ContextMenuItem<T>[],
      position?: { x: number; y: number },
    ) => Promise<T | null>
  >();

const rpcClientMock = {
  dispose: vi.fn(),
  shell: {
    openInEditor: vi.fn(),
    openTerminal: vi.fn(),
  },
};

vi.mock("./environments/runtime", () => ({
  getPrimaryEnvironmentConnection: () => ({
    kind: "primary" as const,
    knownEnvironment: {
      id: "environment-local",
      label: "Primary",
      source: "manual" as const,
      target: {
        httpBaseUrl: "http://localhost:3000",
        wsBaseUrl: "ws://localhost:3000",
      },
      environmentId: EnvironmentId.make("environment-local"),
    },
    client: rpcClientMock,
    environmentId: EnvironmentId.make("environment-local"),
    ensureBootstrapped: async () => undefined,
    reconnect: async () => undefined,
    dispose: async () => undefined,
  }),
  resetEnvironmentServiceForTests: vi.fn(),
  resetSavedEnvironmentRegistryStoreForTests: vi.fn(),
  resetSavedEnvironmentRuntimeStoreForTests: vi.fn(),
}));

vi.mock("./contextMenuFallback", () => ({
  showContextMenuFallback: (...args: Parameters<typeof showContextMenuFallbackMock>) =>
    showContextMenuFallbackMock(...args),
}));

function getWindowForTest(): Window & typeof globalThis & { desktopBridge?: unknown } {
  const testGlobal = globalThis as typeof globalThis & {
    window?: Window & typeof globalThis & { desktopBridge?: unknown };
  };
  if (!testGlobal.window) {
    testGlobal.window = {} as Window & typeof globalThis & { desktopBridge?: unknown };
  }
  return testGlobal.window;
}

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

function makeDesktopBridge(overrides: Partial<DesktopBridge> = {}): DesktopBridge {
  return {
    getAppBranding: () => null,
    getLocalEnvironmentBootstrap: () => null,
    getDebugEndpointState: async () => ({ enabled: false, url: null }),
    publishDebugSnapshot: async () => undefined,
    getClientSettings: async () => null,
    setClientSettings: async () => undefined,
    setPowerSaveBlockerState: async () => undefined,
    getSavedEnvironmentRegistry: async () => [],
    setSavedEnvironmentRegistry: async () => undefined,
    getSavedEnvironmentSecret: async () => null,
    setSavedEnvironmentSecret: async () => true,
    removeSavedEnvironmentSecret: async () => undefined,
    getServerExposureState: async () => ({
      mode: "local-only",
      httpsEnabled: true,
      endpointUrl: null,
      advertisedHost: null,
    }),
    setServerExposureMode: async () => ({
      mode: "local-only",
      httpsEnabled: true,
      endpointUrl: null,
      advertisedHost: null,
    }),
    setServerHttpsEnabled: async (httpsEnabled) => ({
      mode: "local-only",
      httpsEnabled,
      endpointUrl: null,
      advertisedHost: null,
    }),
    getGlobalDictationSettings: async () => ({
      enabled: false,
      shortcut: "CommandOrControl+Shift+,",
      registered: false,
      error: null,
    }),
    setGlobalDictationEnabled: async (enabled) => ({
      enabled,
      shortcut: "CommandOrControl+Shift+,",
      registered: false,
      error: null,
    }),
    setGlobalDictationShortcut: async (shortcut) => ({
      enabled: false,
      shortcut,
      registered: false,
      error: null,
    }),
    onGlobalDictationEvent: () => () => {},
    globalDictationAction: async () => ({ ok: false, reason: "unavailable" }),
    claimComposerDictationCapture: async () => "test-composer-lease",
    releaseComposerDictationCapture: async () => undefined,
    getAdvertisedEndpoints: async () => [],
    pickFolder: async () => null,
    confirm: async () => true,
    setTheme: async () => undefined,
    showContextMenu: async () => null,
    openExternal: async () => true,
    openPath: async () => true,
    revealPath: async () => true,
    copyText: async () => undefined,
    copyPng: async () => undefined,
    savePng: async () => "cancelled",
    onMenuAction: () => () => undefined,
    getUpdateState: async () => {
      throw new Error("getUpdateState not implemented in test");
    },
    setUpdateChannel: async () => {
      throw new Error("setUpdateChannel not implemented in test");
    },
    checkForUpdate: async () => {
      throw new Error("checkForUpdate not implemented in test");
    },
    downloadUpdate: async () => {
      throw new Error("downloadUpdate not implemented in test");
    },
    installUpdate: async () => {
      throw new Error("installUpdate not implemented in test");
    },
    onUpdateState: () => () => undefined,
    getSourceUpdateState: async () => ({
      status: "ignored",
      branch: "feature-test",
      trackedBranch: null,
      runtimeHash: "abc123",
      localHash: "abc123",
      remoteHash: null,
      mergeBaseHash: null,
      dirty: false,
      checkedAt: "2026-01-01T00:00:00.000Z",
      message: "Only branches main and dev are tracked.",
    }),
    checkSourceUpdate: async () => ({
      status: "ignored",
      branch: "feature-test",
      trackedBranch: null,
      runtimeHash: "abc123",
      localHash: "abc123",
      remoteHash: null,
      mergeBaseHash: null,
      dirty: false,
      checkedAt: "2026-01-01T00:00:00.000Z",
      message: "Only branches main and dev are tracked.",
    }),
    onSourceUpdateState: () => () => undefined,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  showContextMenuFallbackMock.mockReset();
  const testWindow = getWindowForTest();
  Reflect.deleteProperty(testWindow, "desktopBridge");
  Object.defineProperty(testWindow, "localStorage", {
    configurable: true,
    value: createLocalStorageStub(),
  });
  Object.defineProperty(testWindow, "sessionStorage", {
    configurable: true,
    value: createLocalStorageStub(),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("wsApi", () => {
  it("forwards terminal launch requests directly to the RPC client", async () => {
    rpcClientMock.shell.openTerminal.mockResolvedValue(undefined);
    getWindowForTest().desktopBridge = makeDesktopBridge();
    const api = createLocalApi(rpcClientMock as never);

    await expect(api.shell.openTerminal("/tmp/project")).resolves.toBeUndefined();
    expect(rpcClientMock.shell.openTerminal).toHaveBeenCalledWith({ cwd: "/tmp/project" });
  });

  it("does not proxy browser terminal launches to the backend host", async () => {
    rpcClientMock.shell.openTerminal.mockResolvedValue(undefined);
    Reflect.deleteProperty(getWindowForTest(), "desktopBridge");
    const api = createLocalApi(rpcClientMock as never);

    await expect(api.shell.openTerminal("/tmp/project")).rejects.toThrow(
      "only available in the desktop app",
    );
    expect(rpcClientMock.shell.openTerminal).not.toHaveBeenCalled();
  });

  it("uses the shared themed context menu even on desktop", async () => {
    const showContextMenu = vi.fn().mockResolvedValue("delete");
    getWindowForTest().desktopBridge = makeDesktopBridge({ showContextMenu });
    const api = createLocalApi(rpcClientMock as never);
    const items = [{ id: "delete", label: "Delete" }] as const;
    showContextMenuFallbackMock.mockResolvedValue("delete");

    await expect(api.contextMenu.show(items)).resolves.toBe("delete");
    expect(showContextMenuFallbackMock).toHaveBeenCalledWith(items, undefined);
    expect(showContextMenu).not.toHaveBeenCalled();
  });

  it("routes persistence through desktopBridge when present and falls back to browser storage otherwise", async () => {
    const envId = EnvironmentId.make("environment-local");
    const getClientSettings = vi.fn().mockResolvedValue(DEFAULT_CLIENT_SETTINGS);
    const setClientSettings = vi.fn().mockResolvedValue(undefined);
    const getSavedEnvironmentRegistry = vi.fn().mockResolvedValue([]);
    const setSavedEnvironmentRegistry = vi.fn().mockResolvedValue(undefined);
    const getSavedEnvironmentSecret = vi.fn().mockResolvedValue("bearer-token");
    const setSavedEnvironmentSecret = vi.fn().mockResolvedValue(true);
    const removeSavedEnvironmentSecret = vi.fn().mockResolvedValue(undefined);
    getWindowForTest().desktopBridge = makeDesktopBridge({
      getClientSettings,
      setClientSettings,
      getSavedEnvironmentRegistry,
      setSavedEnvironmentRegistry,
      getSavedEnvironmentSecret,
      setSavedEnvironmentSecret,
      removeSavedEnvironmentSecret,
    });

    const desktopApi = createLocalApi(rpcClientMock as never);
    await desktopApi.persistence.getClientSettings();
    await desktopApi.persistence.setClientSettings(DEFAULT_CLIENT_SETTINGS);
    await desktopApi.persistence.getSavedEnvironmentRegistry();
    await desktopApi.persistence.setSavedEnvironmentRegistry([]);
    await desktopApi.persistence.getSavedEnvironmentSecret(envId);
    await desktopApi.persistence.setSavedEnvironmentSecret(envId, "bearer-token");
    await desktopApi.persistence.removeSavedEnvironmentSecret(envId);

    expect(getClientSettings).toHaveBeenCalledWith();
    expect(setClientSettings).toHaveBeenCalledWith(DEFAULT_CLIENT_SETTINGS);
    expect(getSavedEnvironmentRegistry).toHaveBeenCalledWith();
    expect(setSavedEnvironmentRegistry).toHaveBeenCalledWith([]);
    expect(getSavedEnvironmentSecret).toHaveBeenCalledWith("environment-local");
    expect(setSavedEnvironmentSecret).toHaveBeenCalledWith("environment-local", "bearer-token");
    expect(removeSavedEnvironmentSecret).toHaveBeenCalledWith("environment-local");

    Reflect.deleteProperty(getWindowForTest(), "desktopBridge");
    const browserApi = createLocalApi(rpcClientMock as never);
    await browserApi.persistence.setClientSettings(DEFAULT_CLIENT_SETTINGS);
    await browserApi.persistence.setSavedEnvironmentRegistry([
      {
        environmentId: envId,
        label: "Primary",
        httpBaseUrl: "http://localhost:3000",
        wsBaseUrl: "ws://localhost:3000",
        createdAt: "2026-04-09T00:00:00.000Z",
        lastConnectedAt: null,
      },
    ]);
    await browserApi.persistence.setSavedEnvironmentSecret(envId, "browser-token");
    await expect(browserApi.persistence.getClientSettings()).resolves.toEqual(
      DEFAULT_CLIENT_SETTINGS,
    );
    await expect(browserApi.persistence.getSavedEnvironmentSecret(envId)).resolves.toBe(
      "browser-token",
    );
    expect(getWindowForTest().localStorage.length).toBeGreaterThan(0);
    expect(getWindowForTest().sessionStorage.length).toBeGreaterThan(0);
  });
});
