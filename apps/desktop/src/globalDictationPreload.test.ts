import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopBridge } from "@cafecode/contracts";
import * as IpcChannels from "./ipc/channels.ts";
import { DESKTOP_UI_LOCALE_CHANGED_CHANNEL } from "./settings/DesktopUiLocaleBridge.ts";
const electron = vi.hoisted(() => ({
  expose: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  invoke: vi.fn(),
  sendSync: vi.fn(),
}));
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: electron.expose },
  ipcRenderer: {
    on: electron.on,
    removeListener: electron.removeListener,
    invoke: electron.invoke,
    sendSync: electron.sendSync,
  },
}));
afterEach(() => vi.clearAllMocks());
describe("restricted dictation presentation metadata", () => {
  it("exposes finite language without ordinary settings/filesystem capabilities", async () => {
    await import("./globalDictationPreload.ts");
    const [name, bridge] = electron.expose.mock.calls[0] as [string, Partial<DesktopBridge>];
    expect(name).toBe("desktopBridge");
    expect(Object.keys(bridge).toSorted()).toEqual(
      [
        "getLocalEnvironmentBootstrap",
        "globalDictationAction",
        "initialUiLocale",
        "onGlobalDictationEvent",
        "onUiLocaleChanged",
        "systemUiLocale",
      ].toSorted(),
    );
    const listener = vi.fn();
    const unsubscribe = bridge.onUiLocaleChanged!(listener);
    const [channel, wrapped] = electron.on.mock.calls.at(-1)!;
    expect(channel).toBe(DESKTOP_UI_LOCALE_CHANGED_CHANNEL);
    for (const value of ["en", null, "system", {}, "ja", "ko-KR"]) wrapped({}, value);
    expect(listener.mock.calls).toEqual([["en"], ["ja"]]);
    unsubscribe();
    expect(electron.removeListener).toHaveBeenCalledWith(channel, wrapped);
    expect(electron.invoke).not.toHaveBeenCalled();
    const receive = vi.fn();
    const stop = bridge.onGlobalDictationEvent!(receive);
    const [eventChannel, accept] = electron.on.mock.calls.at(-1)!;
    const base = { type: "start", sessionId: "00000000-0000-0000-0000-000000000000" };
    accept({}, { ...base, guidance: "accessibility_permission_required" });
    accept({}, { ...base, guidance: "private native reason" });
    accept({}, { ...base, reason: "Opaque old-main text." });
    expect(receive.mock.calls).toEqual([
      [{ ...base, guidance: "accessibility_permission_required" }],
      [{ ...base, reason: "Opaque old-main text." }],
    ]);
    stop();
    expect(electron.removeListener).toHaveBeenCalledWith(eventChannel, accept);
  });

  it("caches non-null local environment bootstrap and invalidates on push notification", async () => {
    vi.resetModules();
    await import("./globalDictationPreload.ts");
    const [, bridge] = electron.expose.mock.calls.at(-1) as [string, Partial<DesktopBridge>];

    const first = {
      label: "Local environment",
      httpBaseUrl: "http://127.0.0.1:3773/",
      wsBaseUrl: "ws://127.0.0.1:3773/",
    };
    const second = {
      label: "Local environment",
      httpBaseUrl: "https://127.0.0.1:3775/",
      wsBaseUrl: "wss://127.0.0.1:3775/",
    };

    electron.sendSync.mockReturnValueOnce(first);
    expect(bridge.getLocalEnvironmentBootstrap!()).toEqual(first);
    expect(bridge.getLocalEnvironmentBootstrap!()).toEqual(first);
    expect(electron.sendSync).toHaveBeenCalledTimes(1);

    const invalidationCall = electron.on.mock.calls.find(
      ([channel]) => channel === IpcChannels.LOCAL_ENVIRONMENT_BOOTSTRAP_CHANGED_CHANNEL,
    );
    expect(invalidationCall).toBeDefined();
    (invalidationCall![1] as () => void)();

    electron.sendSync.mockReturnValueOnce(second);
    expect(bridge.getLocalEnvironmentBootstrap!()).toEqual(second);
    expect(electron.sendSync).toHaveBeenCalledTimes(2);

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
    expect(bridge.getLocalEnvironmentBootstrap!()).toEqual(third);
    expect(electron.sendSync).toHaveBeenCalledTimes(3);
  });
});
