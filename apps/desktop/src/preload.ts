import type { DesktopBridge } from "@cafecode/contracts";
import { contextBridge, ipcRenderer } from "electron";

import * as IpcChannels from "./ipc/channels.ts";
import {
  DESKTOP_UI_LOCALE_CHANGED_CHANNEL,
  isDesktopUiLocale,
  readDesktopUiLocaleArguments,
} from "./settings/DesktopUiLocaleBridge.ts";

// Untrusted rendering helpers (including the opaque-origin Mermaid iframe)
// must never receive native capabilities. The BrowserWindow disables subframe
// Node integration and desktop main independently rejects subframe IPC; retain
// this fail-closed gate in the preload as well so a future preference change
// cannot accidentally publish the bridge into an embedded document.
let cachedLocalEnvironmentBootstrap: ReturnType<DesktopBridge["getLocalEnvironmentBootstrap"]> =
  null;
let subscribedLocalEnvironmentBootstrapInvalidation = false;

function ensureLocalEnvironmentBootstrapInvalidationListener(): void {
  if (subscribedLocalEnvironmentBootstrapInvalidation) {
    return;
  }
  subscribedLocalEnvironmentBootstrapInvalidation = true;
  const invalidate = () => {
    cachedLocalEnvironmentBootstrap = null;
  };
  ipcRenderer.on(IpcChannels.LOCAL_ENVIRONMENT_BOOTSTRAP_CHANGED_CHANNEL, invalidate);
  ipcRenderer.on(DESKTOP_UI_LOCALE_CHANGED_CHANNEL, invalidate);
}

if (process.isMainFrame === true) {
  contextBridge.exposeInMainWorld("desktopBridge", {
    ...readDesktopUiLocaleArguments(process.argv),
    onUiLocaleChanged: (listener: (locale: "en" | "ja" | "ko") => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, value: unknown) => {
        if (isDesktopUiLocale(value)) listener(value);
      };
      ipcRenderer.on(DESKTOP_UI_LOCALE_CHANGED_CHANNEL, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_UI_LOCALE_CHANGED_CHANNEL, wrapped);
    },
    getWindowFullScreen: () =>
      ipcRenderer.sendSync(IpcChannels.GET_WINDOW_FULL_SCREEN_CHANNEL) === true,
    onWindowFullScreenChanged: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, value: unknown) => {
        if (typeof value === "boolean") listener(value);
      };
      ipcRenderer.on(IpcChannels.WINDOW_FULL_SCREEN_CHANGED_CHANNEL, wrapped);
      return () =>
        ipcRenderer.removeListener(IpcChannels.WINDOW_FULL_SCREEN_CHANGED_CHANNEL, wrapped);
    },
    getAppBranding: () => {
      const result = ipcRenderer.sendSync(IpcChannels.GET_APP_BRANDING_CHANNEL);
      if (typeof result !== "object" || result === null) {
        return null;
      }
      return result as ReturnType<DesktopBridge["getAppBranding"]>;
    },
    getLocalEnvironmentBootstrap: () => {
      ensureLocalEnvironmentBootstrapInvalidationListener();
      if (cachedLocalEnvironmentBootstrap !== null) {
        return cachedLocalEnvironmentBootstrap;
      }
      const result = ipcRenderer.sendSync(IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAP_CHANNEL);
      if (typeof result !== "object" || result === null) {
        return null;
      }
      cachedLocalEnvironmentBootstrap = result as ReturnType<
        DesktopBridge["getLocalEnvironmentBootstrap"]
      >;
      return cachedLocalEnvironmentBootstrap;
    },
    getDebugEndpointState: () => ipcRenderer.invoke(IpcChannels.GET_DEBUG_ENDPOINT_STATE_CHANNEL),
    publishDebugSnapshot: (snapshot) =>
      ipcRenderer.invoke(IpcChannels.PUBLISH_DEBUG_SNAPSHOT_CHANNEL, snapshot),
    getClientSettings: () => ipcRenderer.invoke(IpcChannels.GET_CLIENT_SETTINGS_CHANNEL),
    setClientSettings: (settings) =>
      ipcRenderer.invoke(IpcChannels.SET_CLIENT_SETTINGS_CHANNEL, settings),
    getMachineSettings: () => ipcRenderer.invoke(IpcChannels.GET_MACHINE_SETTINGS_CHANNEL),
    setMachineSettings: (patch) =>
      ipcRenderer.invoke(IpcChannels.SET_MACHINE_SETTINGS_CHANNEL, patch),
    getSystemIdleSeconds: () => ipcRenderer.invoke(IpcChannels.GET_SYSTEM_IDLE_SECONDS_CHANNEL),
    getDevicePreferences: () => ipcRenderer.invoke(IpcChannels.GET_DEVICE_PREFERENCES_CHANNEL),
    reviewGitPlugin: (request) =>
      ipcRenderer.invoke(IpcChannels.REVIEW_GIT_PLUGIN_CHANNEL, request),
    setDevicePreferences: (preferences) =>
      ipcRenderer.invoke(IpcChannels.SET_DEVICE_PREFERENCES_CHANNEL, preferences),
    onRenderPluginsChanged: (listener) => {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        plugins: Parameters<typeof listener>[0],
      ) => listener(plugins);
      ipcRenderer.on(IpcChannels.RENDER_PLUGINS_CHANGED_CHANNEL, wrapped);
      return () => ipcRenderer.removeListener(IpcChannels.RENDER_PLUGINS_CHANGED_CHANNEL, wrapped);
    },
    getDeviceKeybindings: () => ipcRenderer.invoke(IpcChannels.GET_DEVICE_KEYBINDINGS_CHANNEL),
    upsertDeviceKeybinding: (rule) =>
      ipcRenderer.invoke(IpcChannels.UPSERT_DEVICE_KEYBINDING_CHANNEL, rule),
    removeDeviceKeybinding: (rule) =>
      ipcRenderer.invoke(IpcChannels.REMOVE_DEVICE_KEYBINDING_CHANNEL, rule),
    onDeviceKeybindingsChanged: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        if (typeof payload !== "object" || payload === null) return;
        listener(payload as Parameters<typeof listener>[0]);
      };
      ipcRenderer.on(IpcChannels.DEVICE_KEYBINDINGS_CHANGED_CHANNEL, wrapped);
      return () =>
        ipcRenderer.removeListener(IpcChannels.DEVICE_KEYBINDINGS_CHANGED_CHANNEL, wrapped);
    },
    setPowerSaveBlockerState: (state) =>
      ipcRenderer.invoke(IpcChannels.SET_POWER_SAVE_BLOCKER_STATE_CHANNEL, state),
    ...(process.platform === "darwin"
      ? {
          getMacKeepAwakeState: () =>
            ipcRenderer.invoke(IpcChannels.GET_MAC_KEEP_AWAKE_STATE_CHANNEL),
          setMacKeepAwakeIntent: (enabled: boolean) =>
            ipcRenderer.invoke(IpcChannels.SET_MAC_KEEP_AWAKE_INTENT_CHANNEL, enabled),
        }
      : {}),
    getSavedEnvironmentRegistry: () =>
      ipcRenderer.invoke(IpcChannels.GET_SAVED_ENVIRONMENT_REGISTRY_CHANNEL),
    setSavedEnvironmentRegistry: (records) =>
      ipcRenderer.invoke(IpcChannels.SET_SAVED_ENVIRONMENT_REGISTRY_CHANNEL, records),
    getSavedEnvironmentSecret: (environmentId) =>
      ipcRenderer.invoke(IpcChannels.GET_SAVED_ENVIRONMENT_SECRET_CHANNEL, environmentId),
    setSavedEnvironmentSecret: (environmentId, secret) =>
      ipcRenderer.invoke(IpcChannels.SET_SAVED_ENVIRONMENT_SECRET_CHANNEL, {
        environmentId,
        secret,
      }),
    replaceSavedEnvironmentSecret: (input) =>
      ipcRenderer.invoke(IpcChannels.REPLACE_SAVED_ENVIRONMENT_SECRET_CHANNEL, input),
    removeSavedEnvironmentSecret: (environmentId) =>
      ipcRenderer.invoke(IpcChannels.REMOVE_SAVED_ENVIRONMENT_SECRET_CHANNEL, environmentId),
    prepareRemoteCertificate: (httpBaseUrl) =>
      ipcRenderer.invoke(IpcChannels.PREPARE_REMOTE_CERTIFICATE_CHANNEL, httpBaseUrl),
    inspectRemoteCertificate: (httpBaseUrl) =>
      ipcRenderer.invoke(IpcChannels.INSPECT_REMOTE_CERTIFICATE_CHANNEL, httpBaseUrl),
    getServerExposureState: () => ipcRenderer.invoke(IpcChannels.GET_SERVER_EXPOSURE_STATE_CHANNEL),
    setServerExposureMode: (mode) =>
      ipcRenderer.invoke(IpcChannels.SET_SERVER_EXPOSURE_MODE_CHANNEL, mode),
    setServerHttpsEnabled: (enabled) =>
      ipcRenderer.invoke(IpcChannels.SET_SERVER_HTTPS_ENABLED_CHANNEL, enabled),
    getGlobalDictationSettings: () =>
      ipcRenderer.invoke(IpcChannels.GET_GLOBAL_DICTATION_SETTINGS_CHANNEL),
    setGlobalDictationEnabled: (enabled) =>
      ipcRenderer.invoke(IpcChannels.SET_GLOBAL_DICTATION_ENABLED_CHANNEL, enabled),
    setGlobalDictationShortcut: (shortcut) =>
      ipcRenderer.invoke(IpcChannels.SET_GLOBAL_DICTATION_SHORTCUT_CHANNEL, shortcut),
    onGlobalDictationEvent: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        if (typeof payload !== "object" || payload === null) return;
        const guidance = (payload as { readonly guidance?: unknown }).guidance;
        if (
          guidance !== undefined &&
          guidance !== "accessibility_permission_required" &&
          guidance !== "target_unavailable"
        )
          return;
        listener(payload as Parameters<typeof listener>[0]);
      };

      ipcRenderer.on(IpcChannels.GLOBAL_DICTATION_EVENT_CHANNEL, wrappedListener);
      return () =>
        ipcRenderer.removeListener(IpcChannels.GLOBAL_DICTATION_EVENT_CHANNEL, wrappedListener);
    },
    globalDictationAction: (input) =>
      ipcRenderer.invoke(IpcChannels.GLOBAL_DICTATION_ACTION_CHANNEL, input),
    claimComposerDictationCapture: () =>
      ipcRenderer.invoke(IpcChannels.CLAIM_COMPOSER_DICTATION_CAPTURE_CHANNEL),
    releaseComposerDictationCapture: (leaseId) =>
      ipcRenderer.invoke(IpcChannels.RELEASE_COMPOSER_DICTATION_CAPTURE_CHANNEL, leaseId),
    getAdvertisedEndpoints: () => ipcRenderer.invoke(IpcChannels.GET_ADVERTISED_ENDPOINTS_CHANNEL),
    getStorageOverview: (input) =>
      ipcRenderer.invoke(IpcChannels.GET_STORAGE_OVERVIEW_CHANNEL, input),
    applyStorageAction: (input) =>
      ipcRenderer.invoke(IpcChannels.APPLY_STORAGE_ACTION_CHANNEL, input),
    pickFolder: (options) => ipcRenderer.invoke(IpcChannels.PICK_FOLDER_CHANNEL, options),
    confirm: (message) => ipcRenderer.invoke(IpcChannels.CONFIRM_CHANNEL, message),
    setTheme: (theme) => ipcRenderer.invoke(IpcChannels.SET_THEME_CHANNEL, theme),
    showContextMenu: (items, position) =>
      ipcRenderer.invoke(IpcChannels.CONTEXT_MENU_CHANNEL, {
        items,
        ...(position === undefined ? {} : { position }),
      }),
    openExternal: (url: string) => ipcRenderer.invoke(IpcChannels.OPEN_EXTERNAL_CHANNEL, url),
    openPath: (path: string) => ipcRenderer.invoke(IpcChannels.OPEN_PATH_CHANNEL, path),
    revealPath: (path: string) => ipcRenderer.invoke(IpcChannels.REVEAL_PATH_CHANNEL, path),
    previewLocalChatFile: (path) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_LOCAL_CHAT_FILE_CHANNEL, path),
    copyText: (text: string) => ipcRenderer.invoke(IpcChannels.COPY_TEXT_CHANNEL, text),
    copyPng: (png) => ipcRenderer.invoke(IpcChannels.COPY_PNG_CHANNEL, png),
    savePng: (input) => ipcRenderer.invoke(IpcChannels.SAVE_PNG_CHANNEL, input),
    getAppIconState: () => ipcRenderer.invoke(IpcChannels.GET_APP_ICON_STATE_CHANNEL),
    setAppIcon: (input) => ipcRenderer.invoke(IpcChannels.SET_APP_ICON_CHANNEL, input),
    showNotification: (input) => ipcRenderer.invoke(IpcChannels.SHOW_NOTIFICATION_CHANNEL, input),
    dismissNotification: (tag) => ipcRenderer.invoke(IpcChannels.DISMISS_NOTIFICATION_CHANNEL, tag),
    getNotificationDiagnostics: () =>
      ipcRenderer.invoke(IpcChannels.GET_NOTIFICATION_DIAGNOSTICS_CHANNEL),
    requestNotificationPermission: () =>
      ipcRenderer.invoke(IpcChannels.REQUEST_NOTIFICATION_PERMISSION_CHANNEL),
    openNotificationSettings: () =>
      ipcRenderer.invoke(IpcChannels.OPEN_NOTIFICATION_SETTINGS_CHANNEL),
    onNotificationClick: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, tag: unknown) => {
        if (typeof tag === "string" && tag.length > 0 && tag.length <= 512) listener(tag);
      };
      ipcRenderer.on(IpcChannels.NOTIFICATION_CLICK_CHANNEL, wrapped);
      return () => ipcRenderer.removeListener(IpcChannels.NOTIFICATION_CLICK_CHANNEL, wrapped);
    },
    onMenuAction: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, action: unknown) => {
        if (typeof action !== "string") return;
        listener(action);
      };

      ipcRenderer.on(IpcChannels.MENU_ACTION_CHANNEL, wrappedListener);
      return () => {
        ipcRenderer.removeListener(IpcChannels.MENU_ACTION_CHANNEL, wrappedListener);
      };
    },
    getUpdateState: () => ipcRenderer.invoke(IpcChannels.UPDATE_GET_STATE_CHANNEL),
    setUpdateChannel: (channel) =>
      ipcRenderer.invoke(IpcChannels.UPDATE_SET_CHANNEL_CHANNEL, channel),
    checkForUpdate: () => ipcRenderer.invoke(IpcChannels.UPDATE_CHECK_CHANNEL),
    downloadUpdate: () => ipcRenderer.invoke(IpcChannels.UPDATE_DOWNLOAD_CHANNEL),
    installUpdate: () => ipcRenderer.invoke(IpcChannels.UPDATE_INSTALL_CHANNEL),
    onUpdateState: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, state: unknown) => {
        if (typeof state !== "object" || state === null) return;
        listener(state as Parameters<typeof listener>[0]);
      };

      ipcRenderer.on(IpcChannels.UPDATE_STATE_CHANNEL, wrappedListener);
      return () => {
        ipcRenderer.removeListener(IpcChannels.UPDATE_STATE_CHANNEL, wrappedListener);
      };
    },
    getSourceUpdateState: () => ipcRenderer.invoke(IpcChannels.SOURCE_UPDATE_GET_STATE_CHANNEL),
    checkSourceUpdate: () => ipcRenderer.invoke(IpcChannels.SOURCE_UPDATE_CHECK_CHANNEL),
    onSourceUpdateState: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, state: unknown) => {
        if (typeof state !== "object" || state === null) return;
        listener(state as Parameters<typeof listener>[0]);
      };

      ipcRenderer.on(IpcChannels.SOURCE_UPDATE_STATE_CHANNEL, wrappedListener);
      return () => {
        ipcRenderer.removeListener(IpcChannels.SOURCE_UPDATE_STATE_CHANNEL, wrappedListener);
      };
    },
  } satisfies DesktopBridge);
}
