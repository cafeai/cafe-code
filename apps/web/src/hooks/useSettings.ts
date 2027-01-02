import { uiText } from "@cafecode/shared/i18n";
import { toastManager } from "../components/ui/toast";
/**
 * Unified settings hook with strict 3-tier persistence boundaries:
 *
 * - Tier 1 (Machine-local Desktop): `defaultEditor`, `powerSaveBlockerMode`,
 *   `keepAwakeWithLidClosed` -> `machineSettingsState` (never remote servers).
 * - Tier 2 (Device-local preferences): language, scale, notifications, ambiance,
 *   confirmations, click/copy behavior, desk toggle -> `devicePreferencesState`
 *   (never sent to any server).
 * - Tier 3A (Server owner-only branding/onboarding) & ServerSettings ->
 *   target server's `server.updateSettings` / `server.updateClientSettings`.
 * - Tier 3B (Server-synced workspace state): project hiding/grouping, model
 *   favorites/hidden/pinned/pricing, dismissed errors/provider updates ->
 *   atomic `workspace.*` RPCs on capable servers (legacy `updateClientSettings`
 *   fallback on older servers).
 */
import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  isDevicePreferencesKey,
  isMachineSettingsKey,
  isServerBrandingSettingKey,
  isWorkspaceStateSettingKey,
  ServerSettings,
  type DevicePreferencesPatch,
  type EnvironmentId,
  type MachineSettingsPatch,
  type ServerConfig,
  type ServerSettingsPatch,
} from "@cafecode/contracts";
import {
  type ClientSettings,
  type ClientSettingsPatch,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  UnifiedSettings,
} from "@cafecode/contracts/settings";
import * as Struct from "effect/Struct";
import { applyServerSettingsPatch } from "@cafecode/shared/serverSettings";
import { applyClientSettingsPatch } from "@cafecode/shared/clientSettings";

import { ensureLocalApi, readLocalApi } from "~/localApi";
import { writeBrowserClientSettings } from "~/clientPersistenceStorage";
import {
  ensureWorkspaceApi,
  getWorkspaceServerConfig,
  patchWorkspaceServerConfig,
} from "~/environments/workspaceApi";
import { useWorkspaceEnvironmentId } from "~/environments/workspace";
import { readPrimaryEnvironmentDescriptor } from "~/environments/primary";
import { useSavedEnvironmentRegistryStore } from "~/environments/runtime/catalog";
import {
  applyClientSettingsUpdated,
  applySettingsUpdated,
  getServerConfig,
  useServerConfig,
  useServerSettings,
} from "~/rpc/serverState";
import {
  __resetClientSettingsPersistenceForTests as resetClientSettingsPersistenceStateForTests,
  getClientSettingsHydratedSnapshot,
  getClientSettingsSnapshot,
  replaceClientSettingsSnapshot,
  subscribeClientSettingsHydrationSnapshot,
  subscribeClientSettingsSnapshot,
} from "./clientSettingsState";
import {
  __resetMachineSettingsForTests,
  getMachineSettingsSnapshot,
  hasAuthoritativeMachineSettings,
  updateMachineSettings,
  useMachineSettings,
} from "./machineSettingsState";
import {
  __resetDevicePreferencesForTests,
  getDevicePreferencesSnapshot,
  hasPersistedDevicePreferences,
  updateDevicePreferences,
  useDevicePreferences,
  useDevicePreferencesHydrated,
} from "./devicePreferencesState";
import {
  createPrimaryOptimisticLane,
  type PrimaryOptimisticWriteHandle,
} from "./primarySettingsOptimisticState";
import {
  __resetWorkspaceOptimisticStateForTests,
  dispatchAtomicWorkspacePatch,
  projectWorkspaceStateIntoClientSettings,
} from "./useWorkspaceState";

const CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE = "[CLIENT_SETTINGS]";

function notifySettingsWriteFailure(): void {
  toastManager.add({
    type: "error",
    title: uiText("Settings were not saved"),
    description: uiText(
      "Check the selected server connection and owner access before trying again.",
    ),
  });
}

function reportSettingsWriteFailure(scope: "server" | "client", error: unknown): void {
  console.error(`${CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE} ${scope} update failed`, error);
}

function reportPrimarySettingsWriteFailure(scope: "server" | "client", error: unknown): void {
  reportSettingsWriteFailure(scope, error);
  notifySettingsWriteFailure();
}

function reportRemoteSettingsWriteFailure(scope: "server" | "client"): void {
  console.error(`${CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE} ${scope} update failed`);
  notifySettingsWriteFailure();
}

/**
 * `previousName` asks the server to move a saved secret once. Leave it out of the
 * local copy, or the next save built from that copy would repeat the move.
 */
export function applyLocalServerSettingsPatch(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): ServerSettings {
  const next = applyServerSettingsPatch(current, patch);
  if (patch.providerInstances === undefined) return next;
  const providerInstances = Object.fromEntries(
    Object.entries(next.providerInstances).map(([instanceId, instance]) => [
      instanceId,
      instance.environment
        ? {
            ...instance,
            environment: instance.environment.map(
              ({ previousName: _previousName, ...variable }) => variable,
            ),
          }
        : instance,
    ]),
  ) as ServerSettings["providerInstances"];
  return { ...next, providerInstances };
}

const primaryServerSettingsLane = createPrimaryOptimisticLane<
  ServerSettings,
  ServerSettingsPatch,
  ServerConfig["providerDataProfiles"]
>({
  read: () => {
    const config = getServerConfig();
    if (!config) {
      return null;
    }
    return {
      environmentId: config.environment.environmentId,
      value: config.settings,
      meta: config.providerDataProfiles,
    };
  },
  applyPatch: applyLocalServerSettingsPatch,
  publish: (settings, providerDataProfiles) => {
    applySettingsUpdated(settings, providerDataProfiles);
  },
});

const primaryClientSettingsLane = createPrimaryOptimisticLane<ClientSettings, ClientSettingsPatch>({
  read: () => {
    const config = getServerConfig();
    if (!config) {
      return null;
    }
    return {
      environmentId: config.environment.environmentId,
      value: config.clientSettings,
      meta: undefined,
    };
  },
  applyPatch: applyClientSettingsPatch,
  publish: (clientSettings) => {
    applyClientSettingsUpdated(clientSettings);
  },
});

// ── Key sets for routing patches ─────────────────────────────────────

const SERVER_SETTINGS_KEYS = new Set<string>(Struct.keys(ServerSettings.fields));

function splitPatch(patch: Partial<UnifiedSettings>): {
  serverPatch: ServerSettingsPatch;
  machinePatch: MachineSettingsPatch;
  devicePatch: DevicePreferencesPatch;
  workspacePatch: ClientSettingsPatch;
  brandingPatch: ClientSettingsPatch;
} {
  const serverPatch: Record<string, unknown> = {};
  const machinePatch: Record<string, unknown> = {};
  const devicePatch: Record<string, unknown> = {};
  const workspacePatch: Record<string, unknown> = {};
  const brandingPatch: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (SERVER_SETTINGS_KEYS.has(key)) {
      serverPatch[key] = value;
    } else if (isMachineSettingsKey(key)) {
      machinePatch[key] = value;
    } else if (isDevicePreferencesKey(key)) {
      devicePatch[key] = value;
    } else if (isWorkspaceStateSettingKey(key)) {
      workspacePatch[key] = value;
    } else if (isServerBrandingSettingKey(key)) {
      brandingPatch[key] = value;
    } else {
      brandingPatch[key] = value;
    }
  }

  return {
    serverPatch: serverPatch as ServerSettingsPatch,
    machinePatch: machinePatch as MachineSettingsPatch,
    devicePatch: devicePatch as DevicePreferencesPatch,
    workspacePatch: workspacePatch as ClientSettingsPatch,
    brandingPatch: brandingPatch as ClientSettingsPatch,
  };
}

function hasKeys(record: object): boolean {
  return Object.keys(record).length > 0;
}

function isLegacyDesktopStubWithoutMachineBridge(): boolean {
  return (
    typeof window !== "undefined" &&
    window.desktopBridge !== undefined &&
    typeof window.desktopBridge.getMachineSettings !== "function"
  );
}

// ── Hooks ────────────────────────────────────────────────────────────

/**
 * Non-hook accessor for the current merged client settings snapshot.
 * Combines target primary server's workspace/branding settings with this
 * device's local Tier-1 machine settings and Tier-2 device preferences.
 */
export function getClientSettings(): ClientSettings {
  const serverConfig = getServerConfig();
  const baseClientSettings = serverConfig
    ? projectWorkspaceStateIntoClientSettings(
        serverConfig.clientSettings,
        serverConfig.workspaceState,
      )
    : getClientSettingsSnapshot();
  const machine =
    isLegacyDesktopStubWithoutMachineBridge() &&
    !hasAuthoritativeMachineSettings() &&
    serverConfig !== null
      ? {
          defaultEditor: serverConfig.clientSettings.defaultEditor,
          powerSaveBlockerMode: serverConfig.clientSettings.powerSaveBlockerMode,
          keepAwakeWithLidClosed: serverConfig.clientSettings.keepAwakeWithLidClosed,
        }
      : getMachineSettingsSnapshot();
  const devicePrefs = getDevicePreferencesSnapshot();
  const effectiveDevicePrefs =
    serverConfig !== null && !hasPersistedDevicePreferences()
      ? {
          notificationsEnabled: devicePrefs.notificationsEnabled,
          userInputNotificationsEnabled: devicePrefs.userInputNotificationsEnabled,
        }
      : Struct.omit(devicePrefs, [
          "installedRenderPlugins",
          "enabledRenderPlugins",
          "celestialMode",
          "geminiCelestialMode",
          "claudePaperSun",
          "grokEventHorizon",
          "subagentTabBehavior",
        ]);
  return {
    ...baseClientSettings,
    ...machine,
    ...effectiveDevicePrefs,
  };
}

type SettingsEnvironment = { environmentId: EnvironmentId | null };

// Explicit null selects this client's primary environment rather than a
// remote workspace.
export function useClientSettingsHydrated(options?: SettingsEnvironment): boolean {
  const workspaceEnvironmentId = useWorkspaceEnvironmentId();
  const environmentId = options ? options.environmentId : workspaceEnvironmentId;
  const serverConfig = useServerConfig(options?.environmentId);
  const remote =
    environmentId && environmentId !== readPrimaryEnvironmentDescriptor()?.environmentId;
  const deviceHydrated = useDevicePreferencesHydrated();
  const legacyHydrated = useSyncExternalStore(
    subscribeClientSettingsHydrationSnapshot,
    getClientSettingsHydratedSnapshot,
    () => false,
  );
  return serverConfig !== null || (!remote && (deviceHydrated || legacyHydrated));
}

export function useSettings<T = UnifiedSettings>(
  selector?: (s: UnifiedSettings) => T,
  options?: SettingsEnvironment,
): T {
  const workspaceEnvironmentId = useWorkspaceEnvironmentId();
  const environmentId = options ? options.environmentId : workspaceEnvironmentId;
  const primaryEnvId =
    readPrimaryEnvironmentDescriptor()?.environmentId ??
    getServerConfig()?.environment.environmentId ??
    null;
  const isSavedRemote = useSavedEnvironmentRegistryStore((state) =>
    Boolean(
      environmentId &&
      (primaryEnvId === null || environmentId !== primaryEnvId) &&
      state.byId[environmentId],
    ),
  );
  const remote = Boolean(
    environmentId && (isSavedRemote || (primaryEnvId !== null && environmentId !== primaryEnvId)),
  );
  const serverConfig = useServerConfig(options?.environmentId);
  const serverSettings = useServerSettings(options?.environmentId);
  const localClientSettingsFallback = useSyncExternalStore(
    subscribeClientSettingsSnapshot,
    getClientSettingsSnapshot,
    () => DEFAULT_CLIENT_SETTINGS,
  );
  const machineSettings = useMachineSettings();
  const devicePreferences = useDevicePreferences();

  const merged = useMemo<UnifiedSettings>(() => {
    const serverClientBase = serverConfig
      ? projectWorkspaceStateIntoClientSettings(
          serverConfig.clientSettings,
          serverConfig.workspaceState,
        )
      : !remote
        ? localClientSettingsFallback
        : DEFAULT_CLIENT_SETTINGS;
    const effectiveMachine =
      !remote &&
      isLegacyDesktopStubWithoutMachineBridge() &&
      !hasAuthoritativeMachineSettings() &&
      serverConfig !== null
        ? {
            defaultEditor: serverConfig.clientSettings.defaultEditor,
            powerSaveBlockerMode: serverConfig.clientSettings.powerSaveBlockerMode,
            keepAwakeWithLidClosed: serverConfig.clientSettings.keepAwakeWithLidClosed,
          }
        : machineSettings;
    const effectiveDevicePrefs =
      !remote && serverConfig !== null && !hasPersistedDevicePreferences()
        ? {
            enabledRenderPlugins: devicePreferences.enabledRenderPlugins,
            celestialMode: devicePreferences.celestialMode,
            geminiCelestialMode: devicePreferences.geminiCelestialMode,
            claudePaperSun: devicePreferences.claudePaperSun,
            grokEventHorizon: devicePreferences.grokEventHorizon,
            subagentTabBehavior: devicePreferences.subagentTabBehavior,
            notificationsEnabled: devicePreferences.notificationsEnabled,
            userInputNotificationsEnabled: devicePreferences.userInputNotificationsEnabled,
          }
        : Struct.omit(devicePreferences, ["installedRenderPlugins"]);
    return {
      ...serverSettings,
      ...serverClientBase,
      ...effectiveMachine,
      ...effectiveDevicePrefs,
    };
  }, [
    devicePreferences,
    localClientSettingsFallback,
    machineSettings,
    remote,
    serverConfig,
    serverSettings,
  ]);

  return useMemo(() => (selector ? selector(merged) : (merged as T)), [merged, selector]);
}

/**
 * Returns an updater that routes each key strictly to its authoritative tier:
 * - Tier 1 -> local Desktop machine settings (never remote servers)
 * - Tier 2 -> local Device preferences (never any server)
 * - Tier 3B -> atomic `workspace.*` RPCs on capable servers (legacy fallback otherwise)
 * - Tier 3A & ServerSettings -> target server owner RPCs
 */
export function useUpdateSettings(options?: SettingsEnvironment) {
  const workspaceEnvironmentId = useWorkspaceEnvironmentId();
  const environmentId = options ? options.environmentId : workspaceEnvironmentId;
  const updateSettings = useCallback(
    (patch: Partial<UnifiedSettings>) => {
      const { serverPatch, machinePatch, devicePatch, workspacePatch, brandingPatch } =
        splitPatch(patch);

      // Tier 1: Machine-local Desktop settings (strictly this computer).
      if (hasKeys(machinePatch)) {
        void updateMachineSettings(machinePatch, {
          onPrimaryBackendError: (error) => {
            reportSettingsWriteFailure("client", error);
          },
        });
      }

      // Tier 2: Device-local preferences (strictly this device, never any server).
      if (hasKeys(devicePatch)) {
        updateDevicePreferences(devicePatch);
      }

      const primaryEnvId =
        readPrimaryEnvironmentDescriptor()?.environmentId ??
        getServerConfig()?.environment.environmentId ??
        null;
      const isSavedRemote = Boolean(
        environmentId &&
        (primaryEnvId === null || environmentId !== primaryEnvId) &&
        useSavedEnvironmentRegistryStore.getState().byId[environmentId],
      );
      const isPrimary =
        !environmentId ||
        (!isSavedRemote && (primaryEnvId === null || environmentId === primaryEnvId));

      const targetConfig = isPrimary ? getServerConfig() : getWorkspaceServerConfig(environmentId);

      // Tier 3B: Workspace state (atomic RPCs when server supports workspaceState).
      let legacyClientPatch: ClientSettingsPatch = brandingPatch;
      if (hasKeys(workspacePatch)) {
        const currentProjected = targetConfig
          ? projectWorkspaceStateIntoClientSettings(
              targetConfig.clientSettings,
              targetConfig.workspaceState,
            )
          : DEFAULT_CLIENT_SETTINGS;
        const dispatchedAtomically = dispatchAtomicWorkspacePatch({
          environmentId: isPrimary ? null : environmentId,
          current: currentProjected,
          patch: workspacePatch,
          onError: (error) => {
            if (isPrimary) {
              reportSettingsWriteFailure("client", error);
            } else {
              reportRemoteSettingsWriteFailure("client");
            }
          },
        });
        if (!dispatchedAtomically) {
          legacyClientPatch = { ...brandingPatch, ...workspacePatch };
        }
      }

      if (!hasKeys(serverPatch) && !hasKeys(legacyClientPatch)) {
        return;
      }

      if (isPrimary) {
        if (hasKeys(serverPatch)) {
          let pendingWrite: PrimaryOptimisticWriteHandle | null = null;
          try {
            const api = ensureLocalApi();
            pendingWrite = primaryServerSettingsLane.begin(serverPatch);
            void Promise.resolve(api.server.updateSettings(serverPatch)).then(
              () => {
                pendingWrite?.commit();
              },
              (error) => {
                pendingWrite?.rollback();
                reportPrimarySettingsWriteFailure("server", error);
              },
            );
          } catch (error) {
            pendingWrite?.rollback();
            reportPrimarySettingsWriteFailure("server", error);
          }
        }

        if (hasKeys(legacyClientPatch)) {
          if (getServerConfig()) {
            let pendingWrite: PrimaryOptimisticWriteHandle | null = null;
            try {
              const api = ensureLocalApi();
              pendingWrite = primaryClientSettingsLane.begin(legacyClientPatch);
              void Promise.resolve(api.server.updateClientSettings(legacyClientPatch)).then(
                () => {
                  pendingWrite?.commit();
                },
                (error) => {
                  pendingWrite?.rollback();
                  reportPrimarySettingsWriteFailure("client", error);
                },
              );
            } catch (error) {
              pendingWrite?.rollback();
              reportPrimarySettingsWriteFailure("client", error);
            }
          } else {
            // Offline / pre-config / isolated component fallback: keep local
            // clientSettings snapshot optimistic and forward if a local API exists.
            const nextClientSettings = applyClientSettingsPatch(
              getClientSettingsSnapshot(),
              legacyClientPatch,
            );
            replaceClientSettingsSnapshot(nextClientSettings);
            if (typeof window !== "undefined" && !window.desktopBridge) {
              writeBrowserClientSettings(nextClientSettings);
            }
            const api = readLocalApi();
            if (api) {
              void api.server.updateClientSettings(legacyClientPatch).catch((error) => {
                reportSettingsWriteFailure("client", error);
              });
            }
          }
        }
        return;
      }

      try {
        // Capture and validate the saved connection before any optimistic change.
        const api = ensureWorkspaceApi(environmentId);
        const current = getWorkspaceServerConfig(environmentId);
        if (hasKeys(serverPatch)) {
          const settings = current
            ? applyLocalServerSettingsPatch(current.settings, serverPatch)
            : null;
          if (settings) {
            patchWorkspaceServerConfig(environmentId, {
              settings,
              providerDataProfiles: undefined,
            });
          }
          void api.server.updateSettings(serverPatch).catch(() => {
            if (
              current &&
              settings &&
              getWorkspaceServerConfig(environmentId)?.settings === settings
            ) {
              patchWorkspaceServerConfig(environmentId, {
                settings: current.settings,
                providerDataProfiles: current.providerDataProfiles,
              });
            }
            reportRemoteSettingsWriteFailure("server");
          });
        }
        if (current && hasKeys(legacyClientPatch)) {
          const clientSettings = applyClientSettingsPatch(
            current.clientSettings,
            legacyClientPatch,
          );
          patchWorkspaceServerConfig(environmentId, { clientSettings });
          void api.server.updateClientSettings(legacyClientPatch).catch(() => {
            if (getWorkspaceServerConfig(environmentId)?.clientSettings === clientSettings) {
              patchWorkspaceServerConfig(environmentId, { clientSettings: current.clientSettings });
            }
            reportRemoteSettingsWriteFailure("client");
          });
        }
      } catch {
        reportRemoteSettingsWriteFailure("server");
      }
    },
    [environmentId],
  );

  const resetSettings = useCallback(() => {
    updateSettings(DEFAULT_UNIFIED_SETTINGS);
  }, [updateSettings]);

  return {
    updateSettings,
    resetSettings,
  };
}

export function __resetClientSettingsPersistenceForTests(): void {
  primaryServerSettingsLane.reset();
  primaryClientSettingsLane.reset();
  __resetWorkspaceOptimisticStateForTests();
  resetClientSettingsPersistenceStateForTests();
  __resetMachineSettingsForTests();
  __resetDevicePreferencesForTests();
}

// Finite source-owned labels/helpers only; no received or user data.
