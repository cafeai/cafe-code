import { uiText } from "@cafecode/shared/i18n";
import type { ContextMenuItem, LocalApi } from "@cafecode/contracts";

import { resetGitStatusStateForTests } from "./lib/gitStatusState";
import { __resetClientSettingsPersistenceForTests } from "./hooks/clientSettingsState";
import { __resetDeviceKeybindingsForTests } from "./hooks/deviceKeybindingsState";
import { __resetDevicePreferencesForTests } from "./hooks/devicePreferencesState";
import { __resetMachineSettingsForTests } from "./hooks/machineSettingsState";
import { resetSourceControlDiscoveryStateForTests } from "./lib/sourceControlDiscoveryState";
import { resetRequestLatencyStateForTests } from "./rpc/requestLatencyState";
import { resetServerStateForTests } from "./rpc/serverState";
import { resetWsConnectionStateForTests } from "./rpc/wsConnectionState";
import {
  resetSavedEnvironmentRegistryStoreForTests,
  resetSavedEnvironmentRuntimeStoreForTests,
} from "./environments/runtime/catalog";
import {
  getPrimaryEnvironmentConnection,
  resetEnvironmentServiceForTests,
} from "./environments/runtime/service";
import { getPrimaryKnownEnvironment } from "./environments/primary";
import { type WsRpcClient } from "./rpc/wsRpcClient";
import { showContextMenuFallback } from "./contextMenuFallback";
import { readAndroidBridge } from "./environments/android/bridge";
import { requestInAppConfirm } from "./lib/confirmDialog";
import { getLocalShellCapabilities } from "./localCapabilities";
import {
  readBrowserClientSettings,
  readBrowserSavedEnvironmentRegistry,
  writeBrowserClientSettings,
  writeBrowserSavedEnvironmentRegistry,
} from "./clientPersistenceStorage";
import {
  readBrowserSavedSecret,
  writeBrowserSavedSecret,
  removeBrowserSavedSecret,
} from "./environments/relay/browserSavedSecret";

let cachedApi: LocalApi | undefined;

function unavailableLocalBackendError(): Error {
  return new Error(uiText("Local backend API is unavailable before a backend is paired."));
}

function unavailableLocalShellCapabilityError(action: string): Error {
  return new Error(uiText("{action} is only available in the desktop app.", { action }));
}

function createBrowserLocalApi(rpcClient?: WsRpcClient): LocalApi {
  return {
    dialogs: {
      pickFolder: async (options) => {
        if (!window.desktopBridge) return null;
        return window.desktopBridge.pickFolder(options);
      },
      confirm: async (message) => {
        if (window.desktopBridge) {
          return window.desktopBridge.confirm(message);
        }
        return requestInAppConfirm(message);
      },
    },
    shell: {
      openInEditor: (cwd, editor) => {
        if (!getLocalShellCapabilities().canOpenLocalEditor) {
          return Promise.reject(
            unavailableLocalShellCapabilityError(uiText("Opening local editors")),
          );
        }
        return rpcClient
          ? rpcClient.shell.openInEditor({ cwd, editor })
          : Promise.reject(unavailableLocalBackendError());
      },
      openTerminal: (cwd) => {
        if (!getLocalShellCapabilities().canOpenLocalTerminal) {
          return Promise.reject(
            unavailableLocalShellCapabilityError(uiText("Opening local terminals")),
          );
        }
        return rpcClient
          ? rpcClient.shell.openTerminal({ cwd })
          : Promise.reject(unavailableLocalBackendError());
      },
      openExternal: async (url) => {
        if (window.desktopBridge) {
          const opened = await window.desktopBridge.openExternal(url);
          if (!opened) {
            throw new Error(uiText("Unable to open link."));
          }
          return;
        }
        const androidBridge = readAndroidBridge();
        if (typeof androidBridge?.openExternal === "function") {
          androidBridge.openExternal(url);
          return;
        }

        window.open(url, "_blank", "noopener,noreferrer");
      },
      openPath: async (path) => {
        if (!window.desktopBridge) {
          throw unavailableLocalBackendError();
        }
        const opened = await window.desktopBridge.openPath(path);
        if (!opened) {
          throw new Error(uiText("Unable to open file."));
        }
      },
      revealPath: async (path) => {
        if (!window.desktopBridge) {
          throw unavailableLocalBackendError();
        }
        const revealed = await window.desktopBridge.revealPath(path);
        if (!revealed) {
          throw new Error(uiText("Unable to reveal file."));
        }
      },
    },
    contextMenu: {
      show: async <T extends string>(
        items: readonly ContextMenuItem<T>[],
        position?: { x: number; y: number },
      ): Promise<T | null> => {
        // Shared in-app menus retain Cafe's theme, icon rows and keyboard
        // behavior on Electron as well as browser clients.
        return showContextMenuFallback(items, position);
      },
    },
    persistence: {
      getClientSettings: async () => {
        if (window.desktopBridge) {
          return window.desktopBridge.getClientSettings();
        }
        return readBrowserClientSettings();
      },
      setClientSettings: async (settings) => {
        if (window.desktopBridge) {
          return window.desktopBridge.setClientSettings(settings);
        }
        writeBrowserClientSettings(settings);
      },
      getSavedEnvironmentRegistry: async () => {
        if (window.desktopBridge) {
          return window.desktopBridge.getSavedEnvironmentRegistry();
        }
        return readBrowserSavedEnvironmentRegistry();
      },
      setSavedEnvironmentRegistry: async (records) => {
        if (window.desktopBridge) {
          return window.desktopBridge.setSavedEnvironmentRegistry(records);
        }
        writeBrowserSavedEnvironmentRegistry(records);
      },
      getSavedEnvironmentSecret: async (environmentId) => {
        if (window.desktopBridge) {
          return window.desktopBridge.getSavedEnvironmentSecret(environmentId);
        }
        return readBrowserSavedSecret(environmentId);
      },
      setSavedEnvironmentSecret: async (environmentId, secret) => {
        if (window.desktopBridge) {
          return window.desktopBridge.setSavedEnvironmentSecret(environmentId, secret);
        }
        return writeBrowserSavedSecret(environmentId, secret);
      },
      removeSavedEnvironmentSecret: async (environmentId) => {
        if (window.desktopBridge) {
          return window.desktopBridge.removeSavedEnvironmentSecret(environmentId);
        }
        await removeBrowserSavedSecret(environmentId);
      },
    },
    server: {
      usageReset: (input) =>
        rpcClient
          ? rpcClient.server.usageReset(input)
          : Promise.reject(unavailableLocalBackendError()),
      getMcpStatus: () =>
        rpcClient
          ? rpcClient.server.getMcpStatus()
          : Promise.reject(unavailableLocalBackendError()),
      getConfig: () =>
        rpcClient ? rpcClient.server.getConfig() : Promise.reject(unavailableLocalBackendError()),
      refreshProviders: (input) =>
        rpcClient
          ? rpcClient.server.refreshProviders(input)
          : Promise.reject(unavailableLocalBackendError()),
      listProviderSkills: (input) =>
        rpcClient
          ? rpcClient.server.listProviderSkills(input)
          : Promise.reject(unavailableLocalBackendError()),
      loginProvider: (input) =>
        rpcClient
          ? rpcClient.server.loginProvider(input)
          : Promise.reject(unavailableLocalBackendError()),
      subscribeProviderDeviceLogin: (input, listener, onError) => {
        if (rpcClient)
          return rpcClient.server.subscribeProviderDeviceLogin(input, listener, onError);
        onError(unavailableLocalBackendError());
        return () => undefined;
      },
      submitProviderLoginCode: (input) =>
        rpcClient
          ? rpcClient.server.submitProviderLoginCode(input)
          : Promise.reject(unavailableLocalBackendError()),
      updateProvider: (input) =>
        rpcClient
          ? rpcClient.server.updateProvider(input)
          : Promise.reject(unavailableLocalBackendError()),
      restartProviderRuntime: (input) =>
        rpcClient
          ? rpcClient.server.restartProviderRuntime(input)
          : Promise.reject(unavailableLocalBackendError()),
      openSystemPromptFile: () =>
        rpcClient
          ? rpcClient.server.openSystemPromptFile()
          : Promise.reject(unavailableLocalBackendError()),
      getSystemPrompt: () =>
        rpcClient
          ? rpcClient.server.getSystemPrompt()
          : Promise.reject(unavailableLocalBackendError()),
      setSystemPrompt: (input) =>
        rpcClient
          ? rpcClient.server.setSystemPrompt(input)
          : Promise.reject(unavailableLocalBackendError()),
      upsertKeybinding: (input) =>
        rpcClient
          ? rpcClient.server.upsertKeybinding(input)
          : Promise.reject(unavailableLocalBackendError()),
      removeKeybinding: (input) =>
        rpcClient
          ? rpcClient.server.removeKeybinding(input)
          : Promise.reject(unavailableLocalBackendError()),
      getSettings: () =>
        rpcClient ? rpcClient.server.getSettings() : Promise.reject(unavailableLocalBackendError()),
      updateSettings: (patch) =>
        rpcClient
          ? rpcClient.server.updateSettings(patch)
          : Promise.reject(unavailableLocalBackendError()),
      getClientSettings: () =>
        rpcClient
          ? rpcClient.server.getClientSettings()
          : Promise.reject(unavailableLocalBackendError()),
      updateClientSettings: (patch) =>
        rpcClient
          ? rpcClient.server.updateClientSettings(patch)
          : Promise.reject(unavailableLocalBackendError()),
      discoverSourceControl: () =>
        rpcClient
          ? rpcClient.server.discoverSourceControl()
          : Promise.reject(unavailableLocalBackendError()),
      getTraceDiagnostics: () =>
        rpcClient
          ? rpcClient.server.getTraceDiagnostics()
          : Promise.reject(unavailableLocalBackendError()),
      getProcessDiagnostics: () =>
        rpcClient
          ? rpcClient.server.getProcessDiagnostics()
          : Promise.reject(unavailableLocalBackendError()),
      getProcessResourceHistory: (input) =>
        rpcClient
          ? rpcClient.server.getProcessResourceHistory(input)
          : Promise.reject(unavailableLocalBackendError()),
      getRuntimeLayerDiagnostics: (input = {}) =>
        rpcClient
          ? rpcClient.server.getRuntimeLayerDiagnostics(input)
          : Promise.reject(unavailableLocalBackendError()),
      signalProcess: (input) =>
        rpcClient
          ? rpcClient.server.signalProcess(input)
          : Promise.reject(unavailableLocalBackendError()),
    },
  };
}

export function createLocalApi(rpcClient: WsRpcClient): LocalApi {
  return createBrowserLocalApi(rpcClient);
}

export function readLocalApi(): LocalApi | undefined {
  if (typeof window === "undefined") return undefined;
  if (cachedApi) return cachedApi;

  if (window.nativeApi) {
    cachedApi = window.nativeApi;
    return cachedApi;
  }

  const primaryEnvironment = getPrimaryKnownEnvironment();
  cachedApi = primaryEnvironment
    ? createLocalApi(getPrimaryEnvironmentConnection().client)
    : createBrowserLocalApi();
  return cachedApi;
}

export function ensureLocalApi(): LocalApi {
  const api = readLocalApi();
  if (!api) {
    throw new Error(uiText("Local API not found"));
  }
  return api;
}

export async function __resetLocalApiForTests() {
  cachedApi = undefined;
  __resetClientSettingsPersistenceForTests();
  __resetMachineSettingsForTests();
  __resetDevicePreferencesForTests();
  __resetDeviceKeybindingsForTests();
  await resetEnvironmentServiceForTests();
  resetGitStatusStateForTests();
  resetSourceControlDiscoveryStateForTests();
  resetRequestLatencyStateForTests();
  resetSavedEnvironmentRegistryStoreForTests();
  resetSavedEnvironmentRuntimeStoreForTests();
  resetServerStateForTests();
  resetWsConnectionStateForTests();
}
