import { useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  type ClientSettings,
  type EditorId,
  type EnvironmentId,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerConfigUpdatedPayload,
  type ServerLifecycleWelcomePayload,
  type ServerProvider,
  type ServerProviderUpdatedPayload,
  type ServerSettings,
  type TerminalAvailability,
  type WorkspaceStateSnapshot,
} from "@cafecode/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@cafecode/shared/keybindings";
import { uiText } from "@cafecode/shared/i18n";
import { Atom } from "effect/unstable/reactivity";
import { useCallback, useMemo, useRef } from "react";

import type { WsRpcClient } from "./wsRpcClient";
import { appAtomRegistry, resetAppAtomRegistryForTests } from "./atomRegistry";
import { usePrimaryEnvironmentId } from "../environments/primary";
import { useSavedEnvironmentRuntimeStore } from "../environments/runtime/catalog";
import { useWorkspaceContextEnvironmentId } from "../environments/workspace";
import { projectServerConfigSettings } from "./serverConfigSettingsProjection";

export type ServerConfigUpdateSource = ServerConfigStreamEvent["type"];

export interface ServerConfigUpdatedNotification {
  readonly id: number;
  readonly payload: ServerConfigUpdatedPayload;
  readonly source: ServerConfigUpdateSource;
}

type ServerStateClient = Pick<
  WsRpcClient["server"],
  "getConfig" | "subscribeConfig" | "subscribeLifecycle"
>;

function makeStateAtom<A>(label: string, initialValue: A) {
  return Atom.make(initialValue).pipe(Atom.keepAlive, Atom.withLabel(label));
}

function toServerConfigUpdatedPayload(config: ServerConfig): ServerConfigUpdatedPayload {
  return {
    issues: config.issues,
    providers: config.providers,
    settings: config.settings,
    clientSettings: config.clientSettings,
  };
}

const EMPTY_AVAILABLE_EDITORS: ReadonlyArray<EditorId> = [];
const EMPTY_SERVER_PROVIDERS: ReadonlyArray<ServerProvider> = [];
const UNAVAILABLE_TERMINAL: TerminalAvailability = {
  available: false,
  // Only this Cafe-authored absence fallback is presentation copy. Configured
  // terminal labels and received availability details remain opaque metadata.
  get label() {
    return uiText("Terminal");
  },
  get unavailableReason() {
    return uiText("{variable} needs to be set.", { variable: "$TERMINAL" });
  },
};

const selectAvailableEditors = (config: ServerConfig | null): ReadonlyArray<EditorId> =>
  config?.availableEditors ?? EMPTY_AVAILABLE_EDITORS;
const selectTerminal = (config: ServerConfig | null): TerminalAvailability =>
  config?.terminal ?? UNAVAILABLE_TERMINAL;
const selectKeybindings = (config: ServerConfig | null) =>
  config?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS;
const selectKeybindingsConfigPath = (config: ServerConfig | null) =>
  config?.keybindingsConfigPath ?? null;
const selectObservability = (config: ServerConfig | null) => config?.observability ?? null;
const selectProviders = (config: ServerConfig | null) =>
  config?.providers ?? EMPTY_SERVER_PROVIDERS;
const selectSettings = (config: ServerConfig | null): ServerSettings =>
  config?.settings ?? DEFAULT_SERVER_SETTINGS;
export const welcomeAtom = makeStateAtom<ServerLifecycleWelcomePayload | null>(
  "server-welcome",
  null,
);
export const serverConfigAtom = makeStateAtom<ServerConfig | null>("server-config", null);
export const serverConfigUpdatedAtom = makeStateAtom<ServerConfigUpdatedNotification | null>(
  "server-config-updated",
  null,
);
export const providersUpdatedAtom = makeStateAtom<ServerProviderUpdatedPayload | null>(
  "server-providers-updated",
  null,
);

export function getServerConfig(): ServerConfig | null {
  return appAtomRegistry.get(serverConfigAtom);
}

export function getServerKeybindings(): ServerConfig["keybindings"] {
  return selectKeybindings(getServerConfig());
}

export function getServerConfigUpdatedNotification(): ServerConfigUpdatedNotification | null {
  return appAtomRegistry.get(serverConfigUpdatedAtom);
}

export function setServerConfigSnapshot(config: ServerConfig): void {
  resolveServerConfig(config);
  emitProvidersUpdated({ providers: config.providers });
  emitServerConfigUpdated(toServerConfigUpdatedPayload(config), "snapshot");
}

export function applyServerConfigEvent(event: ServerConfigStreamEvent): void {
  switch (event.type) {
    case "snapshot": {
      setServerConfigSnapshot(event.config);
      return;
    }
    case "keybindingsUpdated": {
      const latestServerConfig = getServerConfig();
      if (!latestServerConfig) {
        return;
      }
      const nextConfig = {
        ...latestServerConfig,
        keybindings: event.payload.keybindings,
        issues: event.payload.issues,
      } satisfies ServerConfig;
      resolveServerConfig(nextConfig);
      emitServerConfigUpdated(toServerConfigUpdatedPayload(nextConfig), event.type);
      return;
    }
    case "providerStatuses": {
      applyProvidersUpdated(event.payload);
      return;
    }
    case "settingsUpdated": {
      applySettingsUpdated(event.payload.settings, event.payload.providerDataProfiles);
      return;
    }
    case "clientSettingsUpdated": {
      applyClientSettingsUpdated(event.payload.clientSettings);
      return;
    }
    case "workspaceStateUpdated": {
      applyWorkspaceStateUpdated(event.payload.workspaceState);
      return;
    }
  }
}

export function applyProvidersUpdated(payload: ServerProviderUpdatedPayload): void {
  const latestServerConfig = getServerConfig();
  emitProvidersUpdated(payload);

  if (!latestServerConfig) {
    return;
  }

  const nextConfig = {
    ...latestServerConfig,
    providers: payload.providers,
  } satisfies ServerConfig;
  resolveServerConfig(nextConfig);
  emitServerConfigUpdated(toServerConfigUpdatedPayload(nextConfig), "providerStatuses");
}

export function applySettingsUpdated(
  settings: ServerSettings,
  providerDataProfiles?: ServerConfig["providerDataProfiles"],
): void {
  const latestServerConfig = getServerConfig();
  if (!latestServerConfig) {
    return;
  }

  const nextConfig = projectServerConfigSettings(latestServerConfig, {
    settings,
    providerDataProfiles,
  });
  resolveServerConfig(nextConfig);
  emitServerConfigUpdated(toServerConfigUpdatedPayload(nextConfig), "settingsUpdated");
}

export function applyClientSettingsUpdated(clientSettings: ClientSettings): void {
  const latestServerConfig = getServerConfig();
  if (!latestServerConfig) {
    return;
  }

  const nextConfig = {
    ...latestServerConfig,
    clientSettings,
  } satisfies ServerConfig;
  resolveServerConfig(nextConfig);
  emitServerConfigUpdated(toServerConfigUpdatedPayload(nextConfig), "clientSettingsUpdated");
}

export function applyWorkspaceStateUpdated(workspaceState: WorkspaceStateSnapshot): void {
  const latestServerConfig = getServerConfig();
  if (!latestServerConfig) {
    return;
  }

  const nextConfig = {
    ...latestServerConfig,
    workspaceState,
  } satisfies ServerConfig;
  resolveServerConfig(nextConfig);
  emitServerConfigUpdated(toServerConfigUpdatedPayload(nextConfig), "workspaceStateUpdated");
}

export function emitWelcome(payload: ServerLifecycleWelcomePayload): void {
  appAtomRegistry.set(welcomeAtom, payload);
}

export function onWelcome(listener: (payload: ServerLifecycleWelcomePayload) => void): () => void {
  return subscribeLatest(welcomeAtom, listener);
}

export function onServerConfigUpdated(
  listener: (payload: ServerConfigUpdatedPayload, source: ServerConfigUpdateSource) => void,
): () => void {
  return subscribeLatest(serverConfigUpdatedAtom, (notification) => {
    listener(notification.payload, notification.source);
  });
}

export function onProvidersUpdated(
  listener: (payload: ServerProviderUpdatedPayload) => void,
): () => void {
  return subscribeLatest(providersUpdatedAtom, listener);
}

export function startServerStateSync(client: ServerStateClient): () => void {
  let disposed = false;
  const cleanups = [
    client.subscribeLifecycle((event) => {
      if (event.type === "welcome") {
        emitWelcome(event.payload);
      }
    }),
    client.subscribeConfig(
      (event) => {
        applyServerConfigEvent(event);
      },
      {
        // Provider maintenance state is projected through this stream. If a
        // reconnect attempt encounters a transient decode or server-stream
        // failure, abandoning the subscription would leave the keep-alive
        // config atom displaying its last snapshot forever (for example,
        // "Updating Claude" after the update already stopped). Every new
        // subscription begins with an authoritative server snapshot, so keep
        // retrying until that snapshot can reconcile the renderer cache.
        retryNonTransportErrors: true,
      },
    ),
  ];

  if (getServerConfig() === null) {
    void client
      .getConfig()
      .then((config) => {
        if (disposed || getServerConfig() !== null) {
          return;
        }
        setServerConfigSnapshot(config);
      })
      .catch(() => undefined);
  }

  return () => {
    disposed = true;
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}

export function resetServerStateForTests() {
  resetAppAtomRegistryForTests();
  nextServerConfigUpdatedNotificationId = 1;
}

let nextServerConfigUpdatedNotificationId = 1;

function resolveServerConfig(config: ServerConfig): void {
  appAtomRegistry.set(serverConfigAtom, config);
}

function emitProvidersUpdated(payload: ServerProviderUpdatedPayload): void {
  appAtomRegistry.set(providersUpdatedAtom, payload);
}

function emitServerConfigUpdated(
  payload: ServerConfigUpdatedPayload,
  source: ServerConfigUpdateSource,
): void {
  appAtomRegistry.set(serverConfigUpdatedAtom, {
    id: nextServerConfigUpdatedNotificationId++,
    payload,
    source,
  });
}

function subscribeLatest<A>(
  atom: Atom.Atom<A | null>,
  listener: (value: NonNullable<A>) => void,
): () => void {
  return appAtomRegistry.subscribe(
    atom,
    (value) => {
      if (value === null) {
        return;
      }
      listener(value as NonNullable<A>);
    },
    { immediate: true },
  );
}

function useLatestAtomSubscription<A>(
  atom: Atom.Atom<A | null>,
  listener: (value: NonNullable<A>) => void,
): void {
  const listenerRef = useRef(listener);
  listenerRef.current = listener;

  const stableListener = useCallback((value: A | null) => {
    if (value === null) {
      return;
    }
    listenerRef.current(value as NonNullable<A>);
  }, []);

  useAtomSubscribe(atom, stableListener, { immediate: true });
}

export function useServerConfig(environmentId?: EnvironmentId | null): ServerConfig | null {
  const primaryConfig = useAtomValue(serverConfigAtom);
  const primaryId = usePrimaryEnvironmentId();
  const workspaceId = useWorkspaceContextEnvironmentId();
  const targetId = environmentId !== undefined ? environmentId : workspaceId;
  const savedConfig = useSavedEnvironmentRuntimeStore((s) =>
    targetId ? (s.byId[targetId]?.serverConfig ?? null) : null,
  );
  return targetId === undefined ||
    targetId === null ||
    targetId === primaryId ||
    targetId === primaryConfig?.environment.environmentId
    ? primaryConfig
    : savedConfig;
}

export function useServerSettings(environmentId?: EnvironmentId | null): ServerSettings {
  return selectSettings(useServerConfig(environmentId));
}

export function useServerProviders(): ReadonlyArray<ServerProvider> {
  const config = useServerConfig();
  const providers = selectProviders(config);
  const instances = config?.settings.providerInstances;
  // Settings and status arrive independently. Keep the original snapshots
  // available if a new owner's status arrives before its settings update.
  return useMemo(() => {
    const matches = (provider: ServerProvider) =>
      provider.accountGeneration === instances?.[provider.instanceId]?.accountGeneration;
    return providers.every(matches) ? providers : providers.filter(matches);
  }, [instances, providers]);
}

export function useServerKeybindings(): ServerConfig["keybindings"] {
  return selectKeybindings(useServerConfig());
}

export function useServerAvailableEditors(): ReadonlyArray<EditorId> {
  return selectAvailableEditors(useServerConfig());
}

export function useServerTerminal(): TerminalAvailability {
  return selectTerminal(useServerConfig());
}

export function useServerKeybindingsConfigPath(): string | null {
  return selectKeybindingsConfigPath(useServerConfig());
}

export function useServerObservability(): ServerConfig["observability"] | null {
  return selectObservability(useServerConfig());
}

export function useServerWelcomeSubscription(
  listener: (payload: ServerLifecycleWelcomePayload) => void,
): void {
  useLatestAtomSubscription(welcomeAtom, listener);
}

export function useServerConfigUpdatedSubscription(
  listener: (notification: ServerConfigUpdatedNotification) => void,
): void {
  useLatestAtomSubscription(serverConfigUpdatedAtom, listener);
}

// Finite source-owned labels/helpers only; no received or user data.
