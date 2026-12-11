import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_DEVICE_PREFERENCES,
  DevicePreferencesSchema,
  extractDevicePreferences,
  type DevicePreferences,
  type DevicePreferencesPatch,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

import { readBrowserClientSettings, writeBrowserClientSettings } from "~/clientPersistenceStorage";
import { getServerConfig } from "~/rpc/serverState";
import { getClientSettingsSnapshot, replaceClientSettingsSnapshot } from "./clientSettingsState";

export const DEVICE_PREFERENCES_STORAGE_KEY = "cafe-code:device-preferences:v1";

const decodeDevicePreferences = Schema.decodeUnknownSync(DevicePreferencesSchema);
const encodeDevicePreferences = Schema.encodeSync(DevicePreferencesSchema);

const listeners = new Set<() => void>();
const hydrationListeners = new Set<() => void>();

let snapshot: DevicePreferences = DEFAULT_DEVICE_PREFERENCES;
let hydrated = false;
let hasPersistedRecord = false;
let hydrationPromise: Promise<void> | null = null;
let storageListenerInstalled = false;
let writeGeneration = 0;

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function emitHydration(): void {
  for (const listener of hydrationListeners) {
    listener();
  }
}

export function readBrowserDevicePreferences(): DevicePreferences | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(DEVICE_PREFERENCES_STORAGE_KEY);
    if (!raw) return null;
    return decodeDevicePreferences(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeBrowserDevicePreferences(next: DevicePreferences): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      DEVICE_PREFERENCES_STORAGE_KEY,
      JSON.stringify(encodeDevicePreferences(next)),
    );
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

function ensureStorageListener(): void {
  if (storageListenerInstalled || typeof window === "undefined") return;
  storageListenerInstalled = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== DEVICE_PREFERENCES_STORAGE_KEY) return;
    const next = readBrowserDevicePreferences();
    if (!next) return;
    snapshot = next;
    hasPersistedRecord = true;
    emit();
  });
}

export async function hydrateDevicePreferences(): Promise<void> {
  if (hydrated) return;
  if (hydrationPromise) return hydrationPromise;

  const startGeneration = writeGeneration;
  const run = (async () => {
    try {
      if (
        typeof window !== "undefined" &&
        typeof window.desktopBridge?.getDevicePreferences === "function"
      ) {
        const persisted = await window.desktopBridge.getDevicePreferences();
        if (persisted && writeGeneration === startGeneration) {
          snapshot = decodeDevicePreferences(persisted);
          hasPersistedRecord = true;
          emit();
        }
        return;
      }

      // If a legacy/test Desktop bridge is present without getDevicePreferences,
      // do not fall back to browser localStorage — let legacy Desktop settings
      // hydration handle it.
      if (typeof window !== "undefined" && window.desktopBridge !== undefined) {
        return;
      }

      const stored = readBrowserDevicePreferences();
      if (stored && writeGeneration === startGeneration) {
        snapshot = stored;
        hasPersistedRecord = true;
        emit();
        return;
      }

      // One-time browser migration from legacy `cafe-code:client-settings:v1`.
      // Deliberately keeps notification toggles off so a browser never inherits
      // stale or desktop notification toggles without explicit device opt-in.
      const legacy = readBrowserClientSettings();
      if (legacy && writeGeneration === startGeneration) {
        const seeded = extractDevicePreferences(legacy, { includeNotifications: false });
        snapshot = seeded;
        hasPersistedRecord = true;
        writeBrowserDevicePreferences(seeded);
        replaceClientSettingsSnapshot({ ...DEFAULT_CLIENT_SETTINGS, ...legacy });
        emit();
      }
    } catch (error) {
      console.error("[DEVICE_PREFERENCES] hydrate failed", error);
    } finally {
      hydrated = true;
      emitHydration();
    }
  })();

  hydrationPromise = run.finally(() => {
    if (hydrationPromise === run) {
      hydrationPromise = null;
    }
  });
  return hydrationPromise;
}

export function getDevicePreferencesSnapshot(): DevicePreferences {
  return snapshot;
}

export function getDevicePreferencesHydratedSnapshot(): boolean {
  return hydrated;
}

export function hasPersistedDevicePreferences(): boolean {
  return hasPersistedRecord;
}

export function subscribeDevicePreferences(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  void hydrateDevicePreferences();
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeDevicePreferencesHydration(listener: () => void): () => void {
  ensureStorageListener();
  hydrationListeners.add(listener);
  void hydrateDevicePreferences();
  return () => {
    hydrationListeners.delete(listener);
  };
}

export function useDevicePreferences<T = DevicePreferences>(
  selector?: (preferences: DevicePreferences) => T,
): T {
  const value = useSyncExternalStore(
    subscribeDevicePreferences,
    getDevicePreferencesSnapshot,
    () => DEFAULT_DEVICE_PREFERENCES,
  );
  return selector ? selector(value) : (value as T);
}

export function useDevicePreferencesHydrated(): boolean {
  return useSyncExternalStore(
    subscribeDevicePreferencesHydration,
    getDevicePreferencesHydratedSnapshot,
    () => false,
  );
}

export function updateDevicePreferences(patch: DevicePreferencesPatch): DevicePreferences {
  writeGeneration += 1;
  // On first write before this device has its own Tier-2 record, seed
  // non-notification preferences from the primary local server snapshot (if
  // present) so toggling a single preference doesn't reset other legacy prefs.
  const primaryServerClientSettings = !hasPersistedRecord
    ? getServerConfig()?.clientSettings
    : undefined;
  const base: DevicePreferences = primaryServerClientSettings
    ? extractDevicePreferences(primaryServerClientSettings, { includeNotifications: false })
    : snapshot;
  const next: DevicePreferences = {
    ...base,
    ...patch,
    dismissedFirstRunHints:
      patch.dismissedFirstRunHints !== undefined
        ? [...patch.dismissedFirstRunHints]
        : base.dismissedFirstRunHints,
  };
  snapshot = next;
  hasPersistedRecord = true;
  emit();

  if (
    typeof window !== "undefined" &&
    typeof window.desktopBridge?.setDevicePreferences === "function"
  ) {
    void window.desktopBridge.setDevicePreferences(next).catch((error) => {
      console.error("[DEVICE_PREFERENCES] desktop persist failed", error);
    });
    return next;
  }

  writeBrowserDevicePreferences(next);
  // Keep browser pre-pairing boot locale readable on cold reloads.
  if (
    patch.languagePreference !== undefined &&
    typeof window !== "undefined" &&
    !window.desktopBridge
  ) {
    const legacy = {
      ...getClientSettingsSnapshot(),
      languagePreference: patch.languagePreference,
    };
    replaceClientSettingsSnapshot(legacy);
    writeBrowserClientSettings(legacy);
  }

  return next;
}

export function __resetDevicePreferencesForTests(): void {
  snapshot = DEFAULT_DEVICE_PREFERENCES;
  hydrated = false;
  hasPersistedRecord = false;
  hydrationPromise = null;
  writeGeneration = 0;
  listeners.clear();
  hydrationListeners.clear();
}
