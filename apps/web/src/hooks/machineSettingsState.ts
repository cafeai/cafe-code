import {
  DEFAULT_MACHINE_SETTINGS,
  MachineSettingsSchema,
  type MachineSettings,
  type MachineSettingsPatch,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

import { ensureLocalApi } from "~/localApi";
import { applyClientSettingsUpdated, getServerConfig } from "~/rpc/serverState";

export const MACHINE_SETTINGS_STORAGE_KEY = "cafe-code:machine-settings:v1";

const decodeMachineSettings = Schema.decodeUnknownSync(MachineSettingsSchema);
const encodeMachineSettings = Schema.encodeSync(MachineSettingsSchema);

const listeners = new Set<() => void>();

let snapshot: MachineSettings = DEFAULT_MACHINE_SETTINGS;
let hydrated = false;
let hasAuthoritativeValue = false;
let hydrationPromise: Promise<void> | null = null;
let storageListenerInstalled = false;
let writeGeneration = 0;

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function readBrowserMachineSettings(): MachineSettings | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(MACHINE_SETTINGS_STORAGE_KEY);
    if (!raw) return null;
    return decodeMachineSettings(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeBrowserMachineSettings(next: MachineSettings): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      MACHINE_SETTINGS_STORAGE_KEY,
      JSON.stringify(encodeMachineSettings(next)),
    );
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

function ensureStorageListener(): void {
  if (storageListenerInstalled || typeof window === "undefined") return;
  storageListenerInstalled = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== MACHINE_SETTINGS_STORAGE_KEY) return;
    const next = readBrowserMachineSettings();
    if (!next) return;
    snapshot = next;
    hasAuthoritativeValue = true;
    emit();
  });
}

export async function hydrateMachineSettings(): Promise<void> {
  if (hydrated) return;
  if (hydrationPromise) return hydrationPromise;

  const startGeneration = writeGeneration;
  const run = (async () => {
    try {
      if (
        typeof window !== "undefined" &&
        typeof window.desktopBridge?.getMachineSettings === "function"
      ) {
        const persisted = await window.desktopBridge.getMachineSettings();
        if (writeGeneration === startGeneration) {
          snapshot = decodeMachineSettings(persisted);
          hasAuthoritativeValue = true;
          emit();
        }
        return;
      }
      const fromStorage = readBrowserMachineSettings();
      if (fromStorage && writeGeneration === startGeneration) {
        snapshot = fromStorage;
        hasAuthoritativeValue = true;
        emit();
      }
    } catch (error) {
      console.error("[MACHINE_SETTINGS] hydrate failed", error);
    } finally {
      hydrated = true;
      emit();
    }
  })();

  hydrationPromise = run.finally(() => {
    if (hydrationPromise === run) {
      hydrationPromise = null;
    }
  });
  return hydrationPromise;
}

export function getMachineSettingsSnapshot(): MachineSettings {
  return snapshot;
}

export function hasAuthoritativeMachineSettings(): boolean {
  return hasAuthoritativeValue;
}

export function subscribeMachineSettings(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  void hydrateMachineSettings();
  return () => {
    listeners.delete(listener);
  };
}

export function useMachineSettings(): MachineSettings {
  return useSyncExternalStore(
    subscribeMachineSettings,
    getMachineSettingsSnapshot,
    () => DEFAULT_MACHINE_SETTINGS,
  );
}

export function updateMachineSettings(
  patch: MachineSettingsPatch,
  options?: {
    /** Called if mirroring keepAwakeWithLidClosed to the local primary backend fails. */
    readonly onPrimaryBackendError?: (error: unknown) => void;
  },
): Promise<MachineSettings> {
  writeGeneration += 1;
  const next: MachineSettings = {
    defaultEditor: patch.defaultEditor ?? snapshot.defaultEditor,
    powerSaveBlockerMode: patch.powerSaveBlockerMode ?? snapshot.powerSaveBlockerMode,
    keepAwakeWithLidClosed: patch.keepAwakeWithLidClosed ?? snapshot.keepAwakeWithLidClosed,
  };
  snapshot = next;
  hasAuthoritativeValue = true;
  emit();

  // Mirror `keepAwakeWithLidClosed` ONLY to the local primary backend on Desktop
  // so `apps/server/src/desktopPowerState.ts` keeps driving private fd 5 for
  // macOS closed-lid work without leaking to any remote server.
  if (
    patch.keepAwakeWithLidClosed !== undefined &&
    typeof window !== "undefined" &&
    window.desktopBridge !== undefined
  ) {
    const primaryConfig = getServerConfig();
    if (primaryConfig) {
      applyClientSettingsUpdated({
        ...primaryConfig.clientSettings,
        keepAwakeWithLidClosed: patch.keepAwakeWithLidClosed,
      });
    }
    try {
      void ensureLocalApi()
        .server.updateClientSettings({ keepAwakeWithLidClosed: patch.keepAwakeWithLidClosed })
        .catch((error) => {
          options?.onPrimaryBackendError?.(error);
        });
    } catch (error) {
      options?.onPrimaryBackendError?.(error);
    }
  }

  if (
    typeof window !== "undefined" &&
    typeof window.desktopBridge?.setMachineSettings === "function"
  ) {
    const expectedGeneration = writeGeneration;
    return window.desktopBridge
      .setMachineSettings(patch)
      .then((persisted) => {
        const decoded = decodeMachineSettings(persisted);
        if (writeGeneration === expectedGeneration) {
          snapshot = decoded;
          emit();
        }
        return decoded;
      })
      .catch((error) => {
        console.error("[MACHINE_SETTINGS] persist failed", error);
        return next;
      });
  }

  writeBrowserMachineSettings(next);
  return Promise.resolve(next);
}

export function __resetMachineSettingsForTests(): void {
  snapshot = DEFAULT_MACHINE_SETTINGS;
  hydrated = false;
  hasAuthoritativeValue = false;
  hydrationPromise = null;
  writeGeneration = 0;
  listeners.clear();
}
