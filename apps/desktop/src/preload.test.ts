import type { DesktopBridge } from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as IpcChannels from "./ipc/channels.ts";
import { DESKTOP_UI_LOCALE_CHANGED_CHANNEL } from "./settings/DesktopUiLocaleBridge.ts";

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(),
  sendSync: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: {
    invoke: electron.invoke,
    sendSync: electron.sendSync,
    on: electron.on,
    removeListener: electron.removeListener,
  },
}));

const originalMainFrameDescriptor = Object.getOwnPropertyDescriptor(process, "isMainFrame");

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  // Node does not normally define this Electron-only property. Restore the
  // actual host descriptor instead of leaving the fixture on the test runner.
  if (originalMainFrameDescriptor) {
    Object.defineProperty(process, "isMainFrame", originalMainFrameDescriptor);
  } else {
    Reflect.deleteProperty(process, "isMainFrame");
  }
});

function setMainFrameIdentity(value: boolean | undefined): void {
  Object.defineProperty(process, "isMainFrame", { configurable: true, value });
}

describe("desktop preload capability boundary", () => {
  it("offers closed-lid status and explicit intent only on the native macOS path", async () => {
    setMainFrameIdentity(true);
    await import("./preload.ts");
    const [, bridge] = electron.exposeInMainWorld.mock.calls[0] as [string, DesktopBridge];
    if (process.platform === "darwin") {
      electron.invoke.mockResolvedValueOnce({ phase: "off", reason: null });
      expect(await bridge.getMacKeepAwakeState?.()).toEqual({ phase: "off", reason: null });
      expect(electron.invoke).toHaveBeenCalledWith(IpcChannels.GET_MAC_KEEP_AWAKE_STATE_CHANNEL);
      await bridge.setMacKeepAwakeIntent?.(false);
      expect(electron.invoke).toHaveBeenCalledWith(
        IpcChannels.SET_MAC_KEEP_AWAKE_INTENT_CHANNEL,
        false,
      );
    } else {
      expect(bridge.getMacKeepAwakeState).toBeUndefined();
      expect(bridge.setMacKeepAwakeIntent).toBeUndefined();
      expect(electron.invoke).not.toHaveBeenCalled();
    }
  });
  it("reads native fullscreen and filters its read-only transition subscription", async () => {
    setMainFrameIdentity(true);
    await import("./preload.ts");
    const [, bridge] = electron.exposeInMainWorld.mock.calls[0] as [string, DesktopBridge];
    for (const value of [false, true, null, "true", {}]) {
      electron.sendSync.mockReturnValueOnce(value);
      expect(bridge.getWindowFullScreen!()).toBe(value === true);
      expect(electron.sendSync).toHaveBeenLastCalledWith(
        IpcChannels.GET_WINDOW_FULL_SCREEN_CHANNEL,
      );
    }
    const listener = vi.fn();
    const unsubscribe = bridge.onWindowFullScreenChanged!(listener);
    const [channel, wrapped] = electron.on.mock.calls.at(-1)!;
    expect(channel).toBe(IpcChannels.WINDOW_FULL_SCREEN_CHANGED_CHANNEL);
    for (const value of [true, {}, "false", false, null]) wrapped({}, value);
    expect(listener.mock.calls).toEqual([[true], [false]]);
    unsubscribe();
    expect(electron.removeListener).toHaveBeenCalledWith(channel, wrapped);
    expect(electron.invoke).not.toHaveBeenCalled();
  });

  it("does not expose the retired native visualization execution surface", async () => {
    setMainFrameIdentity(true);
    await import("./preload.ts");
    const [, bridge] = electron.exposeInMainWorld.mock.calls[0] as [string, DesktopBridge];
    for (const name of [
      "getVisualizationHostCapabilities",
      "getVisualizationHostCapacity",
      "onVisualizationCapacityChanged",
      "openVisualization",
      "focusVisualization",
      "updateVisualization",
      "retireVisualization",
      "yieldVisualization",
      "beginVisualizationTransition",
      "captureVisualization",
      "sendVisualizationMessage",
      "suspendVisualization",
      "onVisualizationHostEvent",
    ])
      expect(Object.hasOwn(bridge, name)).toBe(false);
    expect(electron.invoke).not.toHaveBeenCalled();
    expect(electron.on).not.toHaveBeenCalled();
  });
  it("delivers only finite locale metadata and retires listeners without invoking IPC", async () => {
    setMainFrameIdentity(true);
    await import("./preload.ts");
    const [, bridge] = electron.exposeInMainWorld.mock.calls[0] as [string, DesktopBridge];
    expect(bridge.systemUiLocale).toBe("en");
    expect(bridge.initialUiLocale).toBe("en");
    const listener = vi.fn();
    const unsubscribe = bridge.onUiLocaleChanged!(listener);
    const [channel, wrapped] = electron.on.mock.calls.at(-1)!;
    expect(channel).toBe(DESKTOP_UI_LOCALE_CHANGED_CHANNEL);
    for (const value of ["ja", {}, "system", "../../secret", "ko", null]) wrapped({}, value);
    expect(listener.mock.calls).toEqual([["ja"], ["ko"]]);
    unsubscribe();
    expect(electron.removeListener).toHaveBeenCalledWith(channel, wrapped);
    expect(electron.invoke).not.toHaveBeenCalled();
    expect(electron.sendSync).not.toHaveBeenCalled();
  });

  it("caches non-null local environment bootstrap and invalidates on push notification", async () => {
    setMainFrameIdentity(true);
    await import("./preload.ts");
    const [, bridge] = electron.exposeInMainWorld.mock.calls[0] as [string, DesktopBridge];

    // Null responses are never cached.
    electron.sendSync.mockReturnValueOnce(null);
    expect(bridge.getLocalEnvironmentBootstrap()).toBeNull();

    const first = {
      label: "Local environment",
      httpBaseUrl: "http://127.0.0.1:3773/",
      wsBaseUrl: "ws://127.0.0.1:3773/",
      bootstrapToken: "token-1",
    };
    const second = {
      label: "Local environment",
      httpBaseUrl: "https://127.0.0.1:3775/",
      wsBaseUrl: "wss://127.0.0.1:3775/",
      bootstrapToken: "token-2",
    };

    electron.sendSync.mockReturnValueOnce(first);
    expect(bridge.getLocalEnvironmentBootstrap()).toEqual(first);
    expect(bridge.getLocalEnvironmentBootstrap()).toEqual(first);
    expect(electron.sendSync).toHaveBeenCalledTimes(2);

    const invalidationCall = electron.on.mock.calls.find(
      ([channel]) => channel === IpcChannels.LOCAL_ENVIRONMENT_BOOTSTRAP_CHANGED_CHANNEL,
    );
    expect(invalidationCall).toBeDefined();
    const invalidationListener = invalidationCall![1] as () => void;
    invalidationListener();

    electron.sendSync.mockReturnValueOnce(second);
    expect(bridge.getLocalEnvironmentBootstrap()).toEqual(second);
    expect(bridge.getLocalEnvironmentBootstrap()).toEqual(second);
    expect(electron.sendSync).toHaveBeenCalledTimes(3);

    const localeInvalidationCall = electron.on.mock.calls.find(
      ([channel]) => channel === DESKTOP_UI_LOCALE_CHANGED_CHANNEL,
    );
    expect(localeInvalidationCall).toBeDefined();
    (localeInvalidationCall![1] as () => void)();

    const third = {
      ...second,
      label: "ローカル環境",
    };
    electron.sendSync.mockReturnValueOnce(third);
    expect(bridge.getLocalEnvironmentBootstrap()).toEqual(third);
    expect(electron.sendSync).toHaveBeenCalledTimes(4);
  });
  it("publishes the working native bridge only into the main frame", async () => {
    setMainFrameIdentity(true);
    await import("./preload.ts");

    expect(electron.exposeInMainWorld).toHaveBeenCalledOnce();
    const [name, bridge] = electron.exposeInMainWorld.mock.calls[0] as [string, DesktopBridge];
    expect(name).toBe("desktopBridge");

    electron.invoke.mockResolvedValueOnce(true);
    await expect(bridge.openExternal("https://example.com/")).resolves.toBe(true);
    expect(electron.invoke).toHaveBeenCalledWith(
      IpcChannels.OPEN_EXTERNAL_CHANNEL,
      "https://example.com/",
    );
    electron.invoke.mockResolvedValueOnce("approved");
    await expect(bridge.prepareRemoteCertificate?.("https://pc.example:3775/")).resolves.toBe(
      "approved",
    );
    expect(electron.invoke).toHaveBeenLastCalledWith(
      IpcChannels.PREPARE_REMOTE_CERTIFICATE_CHANNEL,
      "https://pc.example:3775/",
    );

    const png = new Uint8Array([137, 80, 78, 71]);
    electron.invoke.mockResolvedValueOnce(undefined);
    await expect(bridge.copyPng(png)).resolves.toBeUndefined();
    expect(electron.invoke).toHaveBeenLastCalledWith(IpcChannels.COPY_PNG_CHANNEL, png);
    const imageSave = { png, suggestedName: "diagram.png" };
    electron.invoke.mockResolvedValueOnce("cancelled");
    await expect(bridge.savePng(imageSave)).resolves.toBe("cancelled");
    expect(electron.invoke).toHaveBeenLastCalledWith(IpcChannels.SAVE_PNG_CHANNEL, imageSave);
    electron.invoke.mockResolvedValueOnce("cancelled");
    await expect(bridge.previewLocalChatFile?.("/docs/report.md")).resolves.toBe("cancelled");
    expect(electron.invoke).toHaveBeenLastCalledWith(
      IpcChannels.PREVIEW_LOCAL_CHAT_FILE_CHANNEL,
      "/docs/report.md",
    );
    const notification = { title: "Chat", body: "Finished running", tag: "chat-one" };
    electron.invoke.mockResolvedValueOnce("sent");
    await expect(bridge.showNotification?.(notification)).resolves.toBe("sent");
    expect(electron.invoke).toHaveBeenLastCalledWith(
      IpcChannels.SHOW_NOTIFICATION_CHANNEL,
      notification,
    );
    electron.invoke.mockResolvedValueOnce({
      platform: "darwin",
      supported: true,
      canOpenSystemSettings: true,
      issue: "permission-denied",
      appDisplayName: "Cafe Code (Debug)",
      bundleIdentifier: "com.cafeai.cafecode.debug.runtime.deadbeef",
      macOS: null,
    });
    await expect(bridge.getNotificationDiagnostics?.()).resolves.toMatchObject({
      issue: "permission-denied",
    });
    expect(electron.invoke).toHaveBeenLastCalledWith(
      IpcChannels.GET_NOTIFICATION_DIAGNOSTICS_CHANNEL,
    );
    electron.invoke.mockResolvedValueOnce("granted");
    await expect(bridge.requestNotificationPermission?.()).resolves.toBe("granted");
    expect(electron.invoke).toHaveBeenLastCalledWith(
      IpcChannels.REQUEST_NOTIFICATION_PERMISSION_CHANNEL,
    );
    electron.invoke.mockResolvedValueOnce(true);
    await expect(bridge.openNotificationSettings?.()).resolves.toBe(true);
    expect(electron.invoke).toHaveBeenLastCalledWith(
      IpcChannels.OPEN_NOTIFICATION_SETTINGS_CHANNEL,
    );
    const onClick = vi.fn();
    const unsubscribe = bridge.onNotificationClick!(onClick);
    const [channel, wrapped] = electron.on.mock.calls.at(-1)!;
    for (const tag of [null, {}, "", "x".repeat(513), "chat-one"]) wrapped({}, tag);
    expect(onClick).toHaveBeenCalledExactlyOnceWith("chat-one");
    unsubscribe();
    expect(electron.removeListener).toHaveBeenCalledWith(channel, wrapped);
  });

  it.each([false, undefined])(
    "withholds all native capabilities for non-main or absent frame identity %s",
    async (isMainFrame) => {
      setMainFrameIdentity(isMainFrame);
      await import("./preload.ts");

      expect(electron.exposeInMainWorld).not.toHaveBeenCalled();
      expect(electron.invoke).not.toHaveBeenCalled();
      expect(electron.sendSync).not.toHaveBeenCalled();
      expect(electron.on).not.toHaveBeenCalled();
    },
  );
});
