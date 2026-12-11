import {
  KeybindingsConfig,
  type KeybindingRule,
  type ResolvedKeybindingsConfig,
  type ServerConfigIssue,
  type ServerRemoveKeybindingInput,
  type ServerUpsertKeybindingInput,
} from "@cafecode/contracts";
import {
  applyRemoveKeybindingRule,
  applyUpsertKeybindingRule,
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
  mergeWithDefaultKeybindings,
  parseKeybindingsDocument,
} from "@cafecode/shared/keybindings";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

import { getServerConfig, useServerKeybindings } from "~/rpc/serverState";

export const DEVICE_KEYBINDINGS_STORAGE_KEY = "cafe-code:keybindings:v1";

const encodeKeybindingsRules = Schema.encodeSync(KeybindingsConfig);

export interface DeviceKeybindingsState {
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly issues: ReadonlyArray<ServerConfigIssue>;
  readonly configPath: string | null;
  readonly rules: ReadonlyArray<KeybindingRule>;
  readonly hasDeviceRules: boolean;
  readonly hydrated: boolean;
}

const DEFAULT_STATE: DeviceKeybindingsState = {
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
  issues: [],
  configPath: null,
  rules: [],
  hasDeviceRules: false,
  hydrated: false,
};

const listeners = new Set<() => void>();
let state: DeviceKeybindingsState = DEFAULT_STATE;
let hydrationPromise: Promise<void> | null = null;
let desktopSubscriptionUnsub: (() => void) | null = null;
let storageListenerInstalled = false;
let writeGeneration = 0;

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function readBrowserKeybindingsState(): DeviceKeybindingsState {
  if (typeof window === "undefined") {
    return { ...DEFAULT_STATE, hydrated: true };
  }
  try {
    const raw = window.localStorage.getItem(DEVICE_KEYBINDINGS_STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULT_STATE, hydrated: true };
    }
    const parsed = parseKeybindingsDocument(raw);
    return {
      keybindings: parsed.keybindings,
      issues: parsed.issues,
      configPath: null,
      rules: parsed.rules,
      hasDeviceRules: true,
      hydrated: true,
    };
  } catch {
    return { ...DEFAULT_STATE, hydrated: true };
  }
}

function writeBrowserKeybindingRules(rules: ReadonlyArray<KeybindingRule>): void {
  if (typeof window === "undefined") return;
  try {
    const encoded = encodeKeybindingsRules(rules);
    if (encoded.length === 0) {
      window.localStorage.removeItem(DEVICE_KEYBINDINGS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(DEVICE_KEYBINDINGS_STORAGE_KEY, JSON.stringify(encoded));
    }
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

function hasDesktopDeviceKeybindingsBridge(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.desktopBridge?.getDeviceKeybindings === "function"
  );
}

function ensureExternalListeners(): void {
  if (typeof window === "undefined") return;

  if (
    !desktopSubscriptionUnsub &&
    typeof window.desktopBridge?.onDeviceKeybindingsChanged === "function"
  ) {
    desktopSubscriptionUnsub = window.desktopBridge.onDeviceKeybindingsChanged((payload) => {
      state = {
        ...state,
        keybindings: payload.keybindings,
        issues: payload.issues,
        hasDeviceRules: true,
        hydrated: true,
      };
      emit();
    });
  }

  if (!storageListenerInstalled) {
    storageListenerInstalled = true;
    window.addEventListener("storage", (event) => {
      if (event.key !== DEVICE_KEYBINDINGS_STORAGE_KEY) return;
      if (hasDesktopDeviceKeybindingsBridge()) return;
      state = readBrowserKeybindingsState();
      emit();
    });
  }
}

export async function hydrateDeviceKeybindings(): Promise<void> {
  if (state.hydrated) return;
  if (hydrationPromise) return hydrationPromise;

  const startGeneration = writeGeneration;
  const run = (async () => {
    try {
      if (hasDesktopDeviceKeybindingsBridge()) {
        const snapshot = await window.desktopBridge!.getDeviceKeybindings!();
        if (writeGeneration === startGeneration) {
          state = {
            keybindings: snapshot.keybindings,
            issues: snapshot.issues,
            configPath: snapshot.configPath,
            rules: [],
            hasDeviceRules: true,
            hydrated: true,
          };
          emit();
        }
        return;
      }

      if (writeGeneration === startGeneration) {
        state = readBrowserKeybindingsState();
        emit();
      }
    } catch (error) {
      console.error("[DEVICE_KEYBINDINGS] hydrate failed", error);
      state = { ...state, hydrated: true };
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

function subscribeDeviceKeybindings(listener: () => void): () => void {
  ensureExternalListeners();
  listeners.add(listener);
  void hydrateDeviceKeybindings();
  return () => {
    listeners.delete(listener);
  };
}

export function getDeviceKeybindingsState(): DeviceKeybindingsState {
  return state;
}

export function getDeviceKeybindings(): ResolvedKeybindingsConfig {
  if (!state.hasDeviceRules && !hasDesktopDeviceKeybindingsBridge()) {
    const serverKeybindings = getServerConfig()?.keybindings;
    if (serverKeybindings && serverKeybindings.length > 0) {
      return serverKeybindings;
    }
  }
  return state.keybindings;
}

export function useDeviceKeybindings(): ResolvedKeybindingsConfig {
  const deviceState = useSyncExternalStore(
    subscribeDeviceKeybindings,
    getDeviceKeybindingsState,
    () => DEFAULT_STATE,
  );
  const serverKeybindings = useServerKeybindings();
  if (
    !deviceState.hasDeviceRules &&
    !hasDesktopDeviceKeybindingsBridge() &&
    serverKeybindings.length > 0
  ) {
    return serverKeybindings;
  }
  return deviceState.keybindings;
}

export function useDeviceKeybindingsConfigPath(): string | null {
  return useSyncExternalStore(
    subscribeDeviceKeybindings,
    () => state.configPath,
    () => null,
  );
}

export function useDeviceKeybindingsIssues(): ReadonlyArray<ServerConfigIssue> {
  return useSyncExternalStore(
    subscribeDeviceKeybindings,
    () => state.issues,
    () => DEFAULT_STATE.issues,
  );
}

export async function upsertDeviceKeybinding(rule: ServerUpsertKeybindingInput): Promise<{
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly issues: ReadonlyArray<ServerConfigIssue>;
}> {
  writeGeneration += 1;
  if (
    typeof window !== "undefined" &&
    typeof window.desktopBridge?.upsertDeviceKeybinding === "function"
  ) {
    const result = await window.desktopBridge.upsertDeviceKeybinding(rule);
    state = {
      ...state,
      keybindings: result.keybindings,
      issues: result.issues,
      hasDeviceRules: true,
      hydrated: true,
    };
    emit();
    return result;
  }

  const base = state.hydrated ? state : readBrowserKeybindingsState();
  const nextRules = applyUpsertKeybindingRule(base.rules, rule);
  writeBrowserKeybindingRules(nextRules);
  const nextResolved = mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig(nextRules));
  state = {
    keybindings: nextResolved,
    issues: [],
    configPath: null,
    rules: nextRules,
    hasDeviceRules: true,
    hydrated: true,
  };
  emit();
  return { keybindings: nextResolved, issues: [] };
}

export async function removeDeviceKeybinding(rule: ServerRemoveKeybindingInput): Promise<{
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly issues: ReadonlyArray<ServerConfigIssue>;
}> {
  writeGeneration += 1;
  if (
    typeof window !== "undefined" &&
    typeof window.desktopBridge?.removeDeviceKeybinding === "function"
  ) {
    const result = await window.desktopBridge.removeDeviceKeybinding(rule);
    state = {
      ...state,
      keybindings: result.keybindings,
      issues: result.issues,
      hasDeviceRules: true,
      hydrated: true,
    };
    emit();
    return result;
  }

  const base = state.hydrated ? state : readBrowserKeybindingsState();
  const nextRules = applyRemoveKeybindingRule(base.rules, rule);
  writeBrowserKeybindingRules(nextRules);
  const nextResolved = mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig(nextRules));
  state = {
    keybindings: nextResolved,
    issues: [],
    configPath: null,
    rules: nextRules,
    hasDeviceRules: true,
    hydrated: true,
  };
  emit();
  return { keybindings: nextResolved, issues: [] };
}

export function __resetDeviceKeybindingsForTests(): void {
  desktopSubscriptionUnsub?.();
  desktopSubscriptionUnsub = null;
  state = DEFAULT_STATE;
  hydrationPromise = null;
  writeGeneration = 0;
  listeners.clear();
}
