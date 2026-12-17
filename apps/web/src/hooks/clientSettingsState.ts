import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@cafecode/contracts/settings";

const clientSettingsListeners = new Set<() => void>();
const clientSettingsHydrationListeners = new Set<() => void>();

let clientSettingsSnapshot = DEFAULT_CLIENT_SETTINGS;
let clientSettingsHydrated = false;

function emitClientSettingsChange() {
  for (const listener of clientSettingsListeners) {
    listener();
  }
}

function emitClientSettingsHydrationChange() {
  for (const listener of clientSettingsHydrationListeners) {
    listener();
  }
}

export function getClientSettingsSnapshot(): ClientSettings {
  return clientSettingsSnapshot;
}

export function replaceClientSettingsSnapshot(settings: ClientSettings): void {
  clientSettingsSnapshot = settings;
  emitClientSettingsChange();
}

export function getClientSettingsHydratedSnapshot(): boolean {
  return clientSettingsHydrated;
}

export function setClientSettingsHydrated(nextHydrated: boolean): void {
  if (clientSettingsHydrated === nextHydrated) {
    return;
  }
  clientSettingsHydrated = nextHydrated;
  emitClientSettingsHydrationChange();
}

export function subscribeClientSettingsSnapshot(listener: () => void): () => void {
  clientSettingsListeners.add(listener);
  return () => {
    clientSettingsListeners.delete(listener);
  };
}

export function subscribeClientSettingsHydrationSnapshot(listener: () => void): () => void {
  clientSettingsHydrationListeners.add(listener);
  return () => {
    clientSettingsHydrationListeners.delete(listener);
  };
}

export function __resetClientSettingsPersistenceForTests(): void {
  clientSettingsSnapshot = DEFAULT_CLIENT_SETTINGS;
  clientSettingsHydrated = false;
  clientSettingsListeners.clear();
  clientSettingsHydrationListeners.clear();
}
