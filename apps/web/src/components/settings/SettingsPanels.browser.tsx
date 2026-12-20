import "../../index.css";
import {
  type AuthAccessStreamEvent,
  type AuthAccessSnapshot,
  AuthSessionId,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type DesktopAppIconState,
  type DesktopBridge,
  type RenderPluginPreferences,
  type DesktopSourceUpdateState,
  type DesktopUpdateChannel,
  type DesktopUpdateState,
  type LocalApi,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProcessResourceHistoryResult,
  type ServerProvider,
  type ServerProviderDeviceLoginEvent,
  ServerProviderLoginError,
  type ServerRuntimeLayerDiagnosticsResult,
  type SetDesktopAppIconInput,
  type SourceControlDiscoveryResult,
} from "@cafecode/contracts";
import { MAX_SIDEBAR_BRAND_IMAGE_FILE_BYTES } from "@cafecode/contracts/settings";
import { parseImageHeader } from "@cafecode/shared/rasterImageHeader";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { page, userEvent } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { render } from "vitest-browser-react";
import type { ReactNode } from "react";
import { getUiLocale, resolveUiLocale, setUiLocale } from "@cafecode/shared/i18n";
import { applyClientSettingsPatch } from "@cafecode/shared/clientSettings";
import { useEffect, useState } from "react";
import { useSettings } from "../../hooks/useSettings";
import { meterZip, pluginZip } from "@cafecode/shared/test/pluginZip";
import { RenderPlugins } from "../../renderPlugins/RenderPlugins";
import { compileVisuals } from "../../renderPlugins/visuals";
import { TaskProgressDetails } from "../chat/TaskProgressDetails";
import { UsageMeterBar } from "../ProviderAccountQuotaDetails";
import { ProgressBar } from "../ui/progress";
import { RenderPluginSettings } from "./RenderPluginSettings";
import {
  __resetDevicePreferencesForTests,
  DEVICE_PREFERENCES_STORAGE_KEY,
  getDevicePreferencesSnapshot,
  updateDevicePreferences,
} from "../../hooks/devicePreferencesState";
import {
  __resetMachineSettingsForTests,
  getMachineSettingsSnapshot,
  MACHINE_SETTINGS_STORAGE_KEY,
} from "../../hooks/machineSettingsState";
import {
  __resetDeviceKeybindingsForTests,
  DEVICE_KEYBINDINGS_STORAGE_KEY,
} from "../../hooks/deviceKeybindingsState";
import { useUiLocale } from "../../i18n";
import {
  selectWorkspaceEnvironment,
  WorkspaceEnvironmentProvider,
} from "../../environments/workspace";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime/catalog";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { APP_VERSION } from "../../branding";
import { __resetLocalApiForTests, ensureLocalApi } from "../../localApi";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../../rpc/atomRegistry";
import {
  getServerConfig,
  resetServerStateForTests,
  setServerConfigSnapshot,
} from "../../rpc/serverState";
import { toastManager } from "../ui/toast";
import { useUiStateStore } from "../../uiStateStore";
import { ConnectionsSettings } from "./ConnectionsSettings";
import { DiagnosticsSettingsPanel } from "./DiagnosticsSettings";
import { KeybindingsSettingsPanel } from "./KeybindingsSettings";
import {
  AppearanceSettingsPanel,
  GeneralSettingsPanel,
  LanguageSettingsRow,
  ChatSettingsPanel,
  ProviderSettingsPanel,
  TextGenerationModelSettingsRow,
  useSettingsRestore,
} from "./SettingsPanels";
import { MacKeepAwakeSettings } from "./MacKeepAwakeSettings";
import { SourceControlSettingsPanel } from "./SourceControlSettings";
import { CodexDeviceLoginDialog } from "./CodexDeviceLoginDialog";
import { GrokDeviceLoginDialog } from "./GrokDeviceLoginDialog";

/** The Agents page reads Agent access status through React Query; the real
 * app provides the client at its root. */
function ProviderSettingsPanelWithQuery() {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  const [accountId, selectAccount] = useState<ProviderInstanceId | null>(null);
  return (
    <QueryClientProvider client={queryClient}>
      <ProviderSettingsPanel accountId={accountId} onSelectAccount={selectAccount} />
    </QueryClientProvider>
  );
}

function renderWithTestRouter(children: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  const rootRoute = createRootRoute({
    component: () => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });

  return render(<RouterProvider router={router} />);
}

function LanguageSelectionHarness() {
  const preference = useSettings((settings) => settings.languagePreference, {
    environmentId: null,
  });
  useEffect(() => {
    setUiLocale(resolveUiLocale(preference, ["ja-JP"]));
  }, [preference]);
  useUiLocale();
  return <LanguageSettingsRow />;
}

// Observe the original image rendering and bridge operations without replacing
// their results. The one participating case owns these promises across timeout;
// other settings fixtures call the unchanged implementation directly.
const appIconActionHarness = vi.hoisted(() => {
  type Owner = {
    render<T>(start: () => Promise<T>): Promise<T>;
    change<T>(start: () => Promise<T>): Promise<T>;
  };
  let current: Owner | null = null;
  return {
    install(owner: Owner) {
      if (current) throw new Error("An app-icon action fixture is already owned.");
      current = owner;
      return () => {
        if (current === owner) current = null;
      };
    },
    render<T>(start: () => Promise<T>): Promise<T> {
      return current ? current.render(start) : start();
    },
    change<T>(start: () => Promise<T>): Promise<T> {
      return current ? current.change(start) : start();
    },
  };
});

vi.mock("../../appIconState", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../appIconState")>();
  return {
    ...actual,
    renderThemedAppIcon: (...args: Parameters<typeof actual.renderThemedAppIcon>) =>
      appIconActionHarness.render(() => actual.renderThemedAppIcon(...args)),
    setDesktopAppIcon: (...args: Parameters<typeof actual.setDesktopAppIcon>) =>
      appIconActionHarness.change(() => actual.setDesktopAppIcon(...args)),
  };
});

const authAccessHarness = vi.hoisted(() => {
  type Snapshot = AuthAccessSnapshot;
  let snapshot: Snapshot = {
    pairingLinks: [],
    clientSessions: [],
  };
  let revision = 1;
  const listeners = new Set<(event: AuthAccessStreamEvent) => void>();

  const emitEvent = (event: AuthAccessStreamEvent) => {
    for (const listener of listeners) {
      listener(event);
    }
  };

  return {
    reset() {
      snapshot = {
        pairingLinks: [],
        clientSessions: [],
      };
      revision = 1;
      listeners.clear();
    },
    setSnapshot(next: Snapshot) {
      snapshot = next;
    },
    emitSnapshot() {
      emitEvent({
        version: 1 as const,
        revision,
        type: "snapshot" as const,
        payload: snapshot,
      });
      revision += 1;
    },
    emitEvent,
    emitPairingLinkUpserted(pairingLink: Snapshot["pairingLinks"][number]) {
      emitEvent({
        version: 1,
        revision,
        type: "pairingLinkUpserted",
        payload: pairingLink,
      });
      revision += 1;
    },
    emitPairingLinkRemoved(id: string) {
      emitEvent({
        version: 1,
        revision,
        type: "pairingLinkRemoved",
        payload: { id },
      });
      revision += 1;
    },
    emitClientUpserted(clientSession: Snapshot["clientSessions"][number]) {
      emitEvent({
        version: 1,
        revision,
        type: "clientUpserted",
        payload: clientSession,
      });
      revision += 1;
    },
    emitClientRemoved(sessionId: string) {
      emitEvent({
        version: 1,
        revision,
        type: "clientRemoved",
        payload: {
          sessionId: AuthSessionId.make(sessionId),
        },
      });
      revision += 1;
    },
    subscribe(listener: (event: AuthAccessStreamEvent) => void) {
      listeners.add(listener);
      listener({
        version: 1,
        revision: 1,
        type: "snapshot",
        payload: snapshot,
      });
      return () => {
        listeners.delete(listener);
      };
    },
  };
});

const remoteDeviceLoginHarness = vi.hoisted(() => ({
  environmentId: undefined as EnvironmentId | undefined,
  connection: undefined as { client: LocalApi } | undefined,
}));

// Keep the connection service synthetic: importing its real implementation from
// an async mock cycles through useSettings and back into workspaceApi before
// the mock resolves. The actual workspace API and saved runtime stores below
// still route the user action to the selected remote server.
vi.mock("../../environments/runtime/service", () => ({
  getPrimaryEnvironmentConnection: () => ({ client: { server: {} } }),
  resetEnvironmentServiceForTests: async () => undefined,
  readEnvironmentConnection: (environmentId: EnvironmentId) =>
    environmentId === remoteDeviceLoginHarness.environmentId
      ? remoteDeviceLoginHarness.connection
      : undefined,
}));

vi.mock("../../environments/runtime", () => {
  const primaryConnection = {
    kind: "primary" as const,
    knownEnvironment: {
      id: "environment-local",
      label: "Local environment",
      source: "manual" as const,
      environmentId: EnvironmentId.make("environment-local"),
      target: {
        httpBaseUrl: "http://localhost:3000",
        wsBaseUrl: "ws://localhost:3000",
      },
    },
    environmentId: EnvironmentId.make("environment-local"),
    client: {
      server: {
        subscribeAuthAccess: (listener: Parameters<typeof authAccessHarness.subscribe>[0]) =>
          authAccessHarness.subscribe(listener),
      },
    },
    ensureBootstrapped: async () => undefined,
    reconnect: async () => undefined,
    dispose: async () => undefined,
  };

  return {
    getEnvironmentHttpBaseUrl: () => "http://localhost:3000",
    resolveEnvironmentHttpUrl: (input: { readonly pathname: string }) =>
      new URL(input.pathname, "http://localhost:3000").toString(),
    ensureEnvironmentConnectionBootstrapped: async () => undefined,
    getPrimaryEnvironmentConnection: () => primaryConnection,
    readEnvironmentConnection: () => primaryConnection,
    requireEnvironmentConnection: () => primaryConnection,
    resetEnvironmentServiceForTests: () => undefined,
    startEnvironmentConnectionService: () => undefined,
    subscribeEnvironmentConnections: () => () => {},
    useSavedEnvironmentRuntimeStore: (
      selector: (state: ReturnType<typeof useSavedEnvironmentRuntimeStore.getState>) => unknown,
    ) => useSavedEnvironmentRuntimeStore(selector),
  };
});

function createBaseServerConfig(): ServerConfig {
  return {
    environment: {
      environmentId: EnvironmentId.make("environment-local"),
      label: "Local environment",
      platform: { os: "darwin" as const, arch: "arm64" as const },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie", "bearer-session-token"],
      sessionCookieName: "t3_session",
    },
    cwd: "/repo/project",
    keybindingsConfigPath: "/repo/project/.t3code-keybindings.json",
    systemPromptPath: "/repo/project/.t3code-system-prompt.md",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: ["cursor"],
    observability: {
      logsDirectoryPath: "/repo/project/.t3/logs",
      localTracingEnabled: true,
      otlpTracesUrl: "http://localhost:4318/v1/traces",
      otlpTracesEnabled: true,
      otlpMetricsEnabled: false,
    },
    settings: DEFAULT_SERVER_SETTINGS,
    clientSettings: { ...DEFAULT_CLIENT_SETTINGS, onboardingCompleted: true },
  };
}

function createOutdatedProvider(
  driver: string,
  updateCommand = "npm install -g openai/codex@latest",
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-05-04T10:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      message: "Update available.",
      checkedAt: "2026-05-04T10:00:00.000Z",
      updateCommand,
      canUpdate: true,
    },
  };
}

function makeUtc(value: string) {
  return DateTime.makeUnsafe(value);
}

function createEmptyProcessResourceHistoryResult(): ServerProcessResourceHistoryResult {
  return {
    readAt: makeUtc("2036-04-07T00:00:00.000Z"),
    windowMs: 15 * 60_000,
    bucketMs: 60_000,
    sampleIntervalMs: 5_000,
    retainedSampleCount: 0,
    totalCpuSecondsApprox: 0,
    buckets: [],
    topProcesses: [],
    error: Option.none(),
  };
}

function createRuntimeLayerDiagnosticsResult(): ServerRuntimeLayerDiagnosticsResult {
  return {
    readAt: "2036-04-07T00:00:00.000Z",
    platform: "darwin",
    windowMs: 15 * 60_000,
    bucketMs: 60_000,
    collectionSource: "test",
    partialFailure: false,
    runtimeLayers: [
      {
        role: "backend",
        status: "online",
        pid: 1234,
        rssBytes: 1024,
        cpuPercent: 1,
        uptimeLabel: "00:10",
        lastEventAt: "2036-04-07T00:00:00.000Z",
        notes: ["Main backend process."],
      },
      {
        role: "provider-daemon",
        status: "online",
        pid: 5678,
        rssBytes: 2048,
        cpuPercent: 2,
        uptimeLabel: "00:05",
        lastEventAt: "2036-04-07T00:00:00.000Z",
        notes: ["Provider daemon health summary."],
      },
      {
        role: "provider-supervisor",
        status: "not-configured",
        pid: null,
        rssBytes: 0,
        cpuPercent: 0,
        uptimeLabel: null,
        lastEventAt: null,
        notes: ["Optional provider supervisor is not configured; providers run in the daemon."],
      },
    ],
    orchestrator: {
      latestEventSequence: 10,
      projectionSequence: 10,
      projectionLag: 0,
      commandQueueDepth: 0,
      acceptedCommandCount: 1,
      rejectedCommandCount: 0,
      failedCommandCount: 0,
      projectCount: 1,
      threadCount: 1,
      pendingTurnCount: 0,
      runningTurnCount: 0,
      activeTurnCount: 0,
      recentEventTypeCounts: [
        {
          eventType: "thread.message-sent",
          actorKind: "provider",
          count: 1,
          lastSeenAt: "2036-04-07T00:00:00.000Z",
        },
      ],
      projectorCursors: [
        {
          projector: "thread-detail",
          cursor: 10,
          lag: 0,
          updatedAt: "2036-04-07T00:00:00.000Z",
          status: "online",
        },
      ],
      providerRuntimeIngestion: {
        cursor: 10,
        daemonEventCursor: 10,
        lag: 0,
        updatedAt: "2036-04-07T00:00:00.000Z",
        lastDaemonEventAt: "2036-04-07T00:00:00.000Z",
        status: "online",
      },
      staleStateFlags: [],
    },
    subprocesses: [
      {
        role: "provider-daemon",
        ownerKind: "daemon-marker",
        pid: 5678,
        ppid: 1,
        status: "S",
        cpuPercent: 2,
        rssBytes: 2048,
        elapsed: "00:05",
        commandLabel: "node",
        sanitizedCommand: "node daemon.mjs",
        depth: 0,
        childPids: [],
        attribution: "daemon health PID",
        lastSeenAt: "2036-04-07T00:00:00.000Z",
        notes: [],
      },
    ],
    providerDaemon: {
      available: true,
      reachable: true,
      status: "online",
      pid: 5678,
      ppid: 1,
      mode: "provider-daemon",
      transport: "loopback-tcp",
      healthLatencyMs: 2,
      startedAt: "2036-04-07T00:00:00.000Z",
      activeSessionCount: 1,
      activeStreamCount: 0,
      retainedEventCount: 2,
      eventCursor: 4,
      leaseCount: 0,
      commandCount: 1,
      runningCommandCount: 0,
      completedCommandCount: 1,
      failedCommandCount: 0,
      totalRpcCount: 3,
      failedRpcCount: 0,
      maxRpcDurationMs: 5,
      meanRpcDurationMs: 2,
      sqliteBusyTimeoutMs: 5_000,
      recentCommands: [],
      runtimeEventSummaries: [],
      error: null,
    },
    providerSupervisor: {
      configured: false,
      reachable: false,
      status: "not-configured",
      pid: null,
      ppid: null,
      transport: null,
      healthLatencyMs: null,
      activeSessionCount: 0,
      activeStreamCount: 0,
      retainedEventCount: 0,
      commandCount: 0,
      runningCommandCount: 0,
      completedCommandCount: 0,
      failedCommandCount: 0,
      sessionCounts: {},
      error: null,
    },
    resources: {
      sampleIntervalMs: 0,
      retainedSampleCount: 1,
      buckets: [],
      processes: [
        {
          processKey: "provider-daemon:5678:node",
          role: "provider-daemon",
          pid: 5678,
          currentRssBytes: 2048,
          maxRssBytes: 2048,
          currentCpuPercent: 2,
          avgCpuPercent: 2,
          maxCpuPercent: 2,
          sampleCount: 1,
          lastSeenAt: "2036-04-07T00:00:00.000Z",
        },
      ],
    },
    errors: [],
  };
}

function makePairingLink(input: {
  readonly id: string;
  readonly credential: string;
  readonly role: "owner" | "client";
  readonly subject: string;
  readonly label?: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}): AuthAccessSnapshot["pairingLinks"][number] {
  return {
    ...input,
    createdAt: makeUtc(input.createdAt),
    expiresAt: makeUtc(input.expiresAt),
  };
}

function makeClientSession(input: {
  readonly sessionId: string;
  readonly subject: string;
  readonly role: "owner" | "client";
  readonly method: AuthAccessSnapshot["clientSessions"][number]["method"];
  readonly client?: {
    readonly label?: string;
    readonly ipAddress?: string;
    readonly userAgent?: string;
    readonly deviceType?: "desktop" | "mobile" | "tablet" | "bot" | "unknown";
    readonly os?: string;
    readonly browser?: string;
  };
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly lastConnectedAt?: string | null;
  readonly connected: boolean;
  readonly current: boolean;
}): AuthAccessSnapshot["clientSessions"][number] {
  return {
    ...input,
    client: {
      deviceType: "unknown",
      ...input.client,
    },
    sessionId: AuthSessionId.make(input.sessionId),
    issuedAt: makeUtc(input.issuedAt),
    expiresAt: makeUtc(input.expiresAt),
    lastConnectedAt:
      input.lastConnectedAt === undefined || input.lastConnectedAt === null
        ? null
        : makeUtc(input.lastConnectedAt),
  };
}

const createDesktopBridgeStub = (overrides?: {
  readonly serverExposureState?: Awaited<ReturnType<DesktopBridge["getServerExposureState"]>>;
  readonly advertisedEndpoints?: Awaited<ReturnType<DesktopBridge["getAdvertisedEndpoints"]>>;
  readonly setServerExposureMode?: DesktopBridge["setServerExposureMode"];
  readonly setServerHttpsEnabled?: DesktopBridge["setServerHttpsEnabled"];
  readonly setUpdateChannel?: DesktopBridge["setUpdateChannel"];
  readonly sourceUpdateState?: DesktopSourceUpdateState;
  readonly checkSourceUpdate?: DesktopBridge["checkSourceUpdate"];
  readonly updateState?: DesktopUpdateState;
  readonly checkForUpdate?: DesktopBridge["checkForUpdate"];
  readonly downloadUpdate?: DesktopBridge["downloadUpdate"];
  readonly onUpdateState?: DesktopBridge["onUpdateState"];
}): DesktopBridge => {
  const idleUpdateState: DesktopUpdateState = {
    runtimeKind: "source",
    enabled: false,
    status: "idle",
    channel: "latest",
    installMode: "in-app",
    currentVersion: "0.0.0-test",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
    ...overrides?.updateState,
  };
  const sourceUpdateState: DesktopSourceUpdateState = overrides?.sourceUpdateState ?? {
    status: "ignored",
    branch: "feature-test",
    trackedBranch: null,
    runtimeHash: "abc123",
    localHash: "abc123",
    remoteHash: null,
    mergeBaseHash: null,
    dirty: false,
    checkedAt: "2026-01-01T00:00:00.000Z",
    message: "Only branches main and dev are tracked.",
  };

  return {
    getAppBranding: vi.fn().mockReturnValue(null),
    getLocalEnvironmentBootstrap: () => ({
      label: "Local environment",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
      bootstrapToken: "desktop-bootstrap-token",
    }),
    getDebugEndpointState: vi.fn().mockResolvedValue({ enabled: false, url: null }),
    publishDebugSnapshot: vi.fn().mockResolvedValue(undefined),
    getClientSettings: vi.fn().mockResolvedValue(null),
    setClientSettings: vi.fn().mockResolvedValue(undefined),
    setPowerSaveBlockerState: vi.fn().mockResolvedValue(undefined),
    getSavedEnvironmentRegistry: vi.fn().mockResolvedValue([]),
    setSavedEnvironmentRegistry: vi.fn().mockResolvedValue(undefined),
    getSavedEnvironmentSecret: vi.fn().mockResolvedValue(null),
    setSavedEnvironmentSecret: vi.fn().mockResolvedValue(true),
    removeSavedEnvironmentSecret: vi.fn().mockResolvedValue(undefined),
    getServerExposureState: vi.fn().mockResolvedValue(
      overrides?.serverExposureState ?? {
        mode: "local-only",
        httpsEnabled: true,
        endpointUrl: null,
        advertisedHost: null,
      },
    ),
    setServerExposureMode:
      overrides?.setServerExposureMode ??
      vi.fn().mockImplementation(async (mode) => ({
        mode,
        httpsEnabled: true,
        endpointUrl: mode === "network-accessible" ? "http://192.168.1.44:3773" : null,
        advertisedHost: mode === "network-accessible" ? "192.168.1.44" : null,
      })),
    setServerHttpsEnabled:
      overrides?.setServerHttpsEnabled ??
      vi.fn().mockImplementation(async (httpsEnabled) => ({
        mode: "local-only",
        httpsEnabled,
        endpointUrl: null,
        advertisedHost: null,
      })),
    getGlobalDictationSettings: vi.fn().mockResolvedValue({
      enabled: false,
      shortcut: "CommandOrControl+Shift+,",
      registered: false,
      error: null,
    }),
    setGlobalDictationEnabled: vi.fn().mockImplementation(async (enabled) => ({
      enabled,
      shortcut: "CommandOrControl+Shift+,",
      registered: false,
      error: null,
    })),
    setGlobalDictationShortcut: vi.fn().mockImplementation(async (shortcut) => ({
      enabled: false,
      shortcut,
      registered: false,
      error: null,
    })),
    onGlobalDictationEvent: () => () => {},
    globalDictationAction: vi.fn().mockResolvedValue({ ok: false, reason: "unavailable" }),
    claimComposerDictationCapture: vi.fn().mockResolvedValue("test-composer-lease"),
    releaseComposerDictationCapture: vi.fn().mockResolvedValue(undefined),
    getAdvertisedEndpoints: vi.fn().mockResolvedValue(overrides?.advertisedEndpoints ?? []),
    pickFolder: vi.fn().mockResolvedValue(null),
    confirm: vi.fn().mockResolvedValue(false),
    setTheme: vi.fn().mockResolvedValue(undefined),
    showContextMenu: vi.fn().mockResolvedValue(null),
    openExternal: vi.fn().mockResolvedValue(true),
    openPath: vi.fn().mockResolvedValue(true),
    revealPath: vi.fn().mockResolvedValue(true),
    copyText: vi.fn().mockResolvedValue(undefined),
    copyPng: vi.fn().mockResolvedValue(undefined),
    savePng: vi.fn().mockResolvedValue("cancelled"),
    onMenuAction: () => () => {},
    getUpdateState: vi.fn().mockResolvedValue(idleUpdateState),
    setUpdateChannel:
      overrides?.setUpdateChannel ??
      vi.fn().mockImplementation(async (channel: DesktopUpdateChannel) => ({
        ...idleUpdateState,
        channel,
      })),
    checkForUpdate:
      overrides?.checkForUpdate ??
      vi.fn().mockResolvedValue({ checked: false, state: idleUpdateState }),
    downloadUpdate:
      overrides?.downloadUpdate ??
      vi.fn().mockResolvedValue({ accepted: false, completed: false, state: idleUpdateState }),
    installUpdate: vi
      .fn()
      .mockResolvedValue({ accepted: false, completed: false, state: idleUpdateState }),
    onUpdateState: overrides?.onUpdateState ?? (() => () => {}),
    getSourceUpdateState: vi.fn().mockResolvedValue(sourceUpdateState),
    checkSourceUpdate: overrides?.checkSourceUpdate ?? vi.fn().mockResolvedValue(sourceUpdateState),
    onSourceUpdateState: () => () => {},
  };
};

function installClientSettingsNativeApi(desktopBridge: DesktopBridge) {
  const updateClientSettings = vi
    .fn<LocalApi["server"]["updateClientSettings"]>()
    .mockResolvedValue(DEFAULT_CLIENT_SETTINGS);
  window.nativeApi = {
    persistence: {
      getClientSettings: desktopBridge.getClientSettings,
      setClientSettings: desktopBridge.setClientSettings,
    },
    server: {
      updateClientSettings,
    },
  } as unknown as LocalApi;
  return { updateClientSettings };
}

function installFileSettingsNativeApi(config: ServerConfig) {
  const getConfig = vi.fn<LocalApi["server"]["getConfig"]>().mockResolvedValue(config);
  const openSystemPromptFile = vi
    .fn<LocalApi["server"]["openSystemPromptFile"]>()
    .mockResolvedValue({ path: config.systemPromptPath });
  const openPath = vi.fn<LocalApi["shell"]["openPath"]>().mockResolvedValue(undefined);
  const openInEditor = vi.fn<LocalApi["shell"]["openInEditor"]>().mockResolvedValue(undefined);
  const confirm = vi.fn<LocalApi["dialogs"]["confirm"]>().mockResolvedValue(true);
  window.nativeApi = {
    dialogs: { confirm },
    persistence: {
      getClientSettings: vi.fn().mockResolvedValue(null),
      setClientSettings: vi.fn().mockResolvedValue(undefined),
    },
    server: { getConfig, openSystemPromptFile },
    shell: { openPath, openInEditor },
  } as unknown as LocalApi;
  setServerConfigSnapshot(config);
  return { getConfig, openSystemPromptFile, openPath, openInEditor, confirm };
}

function createClientSettingsUpdater(initial: ServerConfig["clientSettings"]) {
  let currentPrivateClientSettings = initial;
  // Account reset/deletion replaces these client-owned preference fields too.
  // Return the complete private document using the same field-level contract.
  return vi.fn<LocalApi["server"]["updateClientSettings"]>().mockImplementation(async (patch) => {
    currentPrivateClientSettings = applyClientSettingsPatch(currentPrivateClientSettings, patch);
    return currentPrivateClientSettings;
  });
}

function installProviderAccountSettings(
  config: ServerConfig,
  updateClientSettings: LocalApi["server"]["updateClientSettings"] = createClientSettingsUpdater(
    config.clientSettings,
  ),
) {
  const updateSettings = vi
    .fn<LocalApi["server"]["updateSettings"]>()
    .mockResolvedValue(config.settings);
  window.nativeApi = {
    persistence: {
      getClientSettings: vi.fn().mockResolvedValue(null),
      setClientSettings: vi.fn().mockResolvedValue(undefined),
    },
    server: { updateSettings, updateClientSettings },
  } as unknown as LocalApi;
  setServerConfigSnapshot(config);
  return updateSettings;
}

function installRemoteProviderAccountSettings(
  config: ServerConfig,
  role: "owner" | "client" | null,
  server: Pick<LocalApi["server"], "loginProvider" | "subscribeProviderDeviceLogin">,
) {
  installProviderAccountSettings(createBaseServerConfig());
  const environmentId = EnvironmentId.make("remote-codex-login");
  remoteDeviceLoginHarness.environmentId = environmentId;
  remoteDeviceLoginHarness.connection = { client: { server } as unknown as LocalApi };
  const environment = { ...config.environment, environmentId };
  useSavedEnvironmentRegistryStore.setState({
    byId: {
      [environmentId]: {
        environmentId,
        label: "Remote Codex",
        httpBaseUrl: "https://remote.example",
        wsBaseUrl: "wss://remote.example",
        createdAt: "2026-10-20T00:00:00.000Z",
        lastConnectedAt: null,
      },
    },
  });
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
    connectionState: "connected",
    role,
    descriptor: environment,
    serverConfig: { ...config, environment },
  });
  selectWorkspaceEnvironment(environmentId);
  return environmentId;
}

function createCodexLoginSettings(deviceCodeLogin: boolean): ServerConfig {
  const base = createBaseServerConfig();
  const instanceId = ProviderInstanceId.make("codex_work");
  return {
    ...base,
    settings: {
      ...base.settings,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "Work Codex",
        },
      },
    },
    providers: [
      {
        ...createOutdatedProvider("codex"),
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Work Codex",
        auth: { status: "unauthenticated" },
        authActions: { login: true, deviceCodeLogin },
      },
    ],
  };
}

describe("settings panels", () => {
  let closeIconFixture: (() => Promise<void>) | null = null;
  function iconFixture(context: Pick<TestContext, "signal" | "onTestFinished">) {
    const pending = new Set<Promise<unknown>>();
    const renderedIcons: Promise<unknown>[] = [];
    let retired = false;
    let rendering: ReturnType<typeof renderWithTestRouter> | null = null;
    let control: HTMLElement | null = null;
    let closing: Promise<void> | null = null;
    const assertActive = () => {
      if (retired || context.signal.aborted)
        throw new Error("The exact app-icon action fixture was retired.");
    };
    const track = <T,>(start: () => PromiseLike<T>): Promise<T> => {
      const original = Promise.resolve(start());
      pending.add(original);
      void original.then(
        () => {
          pending.delete(original);
        },
        () => {
          pending.delete(original);
        },
      );
      return original;
    };
    const release = appIconActionHarness.install({
      render<T>(start: () => Promise<T>) {
        assertActive();
        const original = track(start);
        renderedIcons.push(original);
        return original;
      },
      change<T>(start: () => Promise<T>) {
        // A late original image result must never enter the shared icon queue
        // after this test has retired or another fixture replaces its bridge.
        assertActive();
        return track(start);
      },
    });
    const close = () => {
      if (closing) return closing;
      retired = true;
      context.signal.removeEventListener("abort", onAbort);
      closing = Promise.resolve().then(async () => {
        while (pending.size) await Promise.allSettled([...pending]);
        // The public busy flag is cleared in applyDefault's final continuation,
        // after the real render and bridge promises. Keep its exact live target
        // and bridge until that original action has reached its terminal edge.
        if (renderedIcons.length && control)
          await vi.waitFor(() => expect(control!.getAttribute("aria-busy")).toBe("false"));
        const view = rendering ? await rendering.catch(() => null) : null;
        if (view) await view.unmount();
        if (mounted === view) mounted = null;
        release();
      });
      return closing;
    };
    const onAbort = () => {
      void close().catch(() => undefined);
    };
    context.signal.addEventListener("abort", onAbort, { once: true });
    context.onTestFinished(close);
    closeIconFixture = close;
    if (context.signal.aborted) onAbort();
    return {
      async own<T>(start: () => PromiseLike<T>): Promise<T> {
        assertActive();
        const value = await track(start);
        assertActive();
        return value;
      },
      async render(children: ReactNode) {
        assertActive();
        rendering = renderWithTestRouter(children);
        const view = await track(() => rendering!);
        assertActive();
        mounted = view;
        return view;
      },
      observeControl(element: HTMLElement | null) {
        assertActive();
        if (!element || !element.isConnected)
          throw new Error("The exact app-icon action control is unavailable.");
        control = element;
      },
      async renderedIcon(index: number) {
        assertActive();
        const original = renderedIcons[index];
        if (!original)
          throw new Error("The native title click did not admit its original icon render.");
        await track(() => original);
        assertActive();
      },
      close,
    };
  }
  let closeSettingsFixture: (() => Promise<void>) | null = null;
  // Scoped settings fixtures retain their exact pending render across hard timeout.
  // Shared afterEach joins this same owner before resetting DOM/native mocks.
  function settingsFixture(context: Pick<TestContext, "signal" | "onTestFinished">) {
    let retired = context.signal.aborted;
    let pending: ReturnType<typeof renderWithTestRouter> | null = null;
    const inputs = new Set<Promise<unknown>>();
    let closing: Promise<void> | null = null;
    const close = () => {
      retired = true;
      return (closing ??= (async () => {
        await Promise.allSettled(inputs);
        const view = pending ? await pending.catch(() => null) : null;
        if (view) await view.unmount();
        if (mounted === view) mounted = null;
      })());
    };
    context.signal.addEventListener(
      "abort",
      () => {
        retired = true;
        void close();
      },
      { once: true },
    );
    context.onTestFinished(close);
    closeSettingsFixture = close;
    const render = async (children: ReactNode) => {
      if (retired) throw new Error("Settings fixture retired");
      pending = renderWithTestRouter(children);
      const view = await pending;
      if (retired) {
        await close();
        throw new Error("Settings fixture retired");
      }
      mounted = view;
      return view;
    };
    return {
      render,
      async input(start: () => Promise<unknown>) {
        if (retired) throw new Error("Settings fixture retired");
        const operation = start();
        inputs.add(operation);
        try {
          await operation;
          if (retired) throw new Error("Settings fixture retired");
        } finally {
          inputs.delete(operation);
        }
      },
    };
  }
  let mounted:
    | (Awaited<ReturnType<typeof render>> & {
        cleanup?: () => Promise<void>;
        unmount?: () => Promise<void>;
      })
    | null = null;

  beforeEach(async () => {
    // A failed/unfinished retirement must not release global ownership to the next case.
    await closeIconFixture?.();
    closeIconFixture = null;
    setUiLocale("en");
    selectWorkspaceEnvironment(null);
    resetServerStateForTests();
    await __resetLocalApiForTests();
    localStorage.clear();
    useUiStateStore.setState({ defaultAdvertisedEndpointKey: null });
    authAccessHarness.reset();
    remoteDeviceLoginHarness.environmentId = undefined;
    remoteDeviceLoginHarness.connection = undefined;
    useSavedEnvironmentRegistryStore.setState({ byId: {} });
    useSavedEnvironmentRuntimeStore.setState({ byId: {} });
  });

  afterEach(async () => {
    await closeIconFixture?.();
    closeIconFixture = null;
    await closeSettingsFixture?.();
    closeSettingsFixture = null;
    if (mounted) {
      const teardown = mounted.cleanup ?? mounted.unmount;
      await teardown?.call(mounted).catch(() => {});
    }
    mounted = null;
    setUiLocale("en");
    selectWorkspaceEnvironment(null);
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, "desktopBridge");
    Reflect.deleteProperty(window, "nativeApi");
    document.body.innerHTML = "";
    resetServerStateForTests();
    __resetDevicePreferencesForTests();
    __resetMachineSettingsForTests();
    __resetDeviceKeybindingsForTests();
    localStorage.removeItem(DEVICE_PREFERENCES_STORAGE_KEY);
    localStorage.removeItem(MACHINE_SETTINGS_STORAGE_KEY);
    localStorage.removeItem(DEVICE_KEYBINDINGS_STORAGE_KEY);
    await __resetLocalApiForTests();
    authAccessHarness.reset();
    remoteDeviceLoginHarness.environmentId = undefined;
    remoteDeviceLoginHarness.connection = undefined;
    useSavedEnvironmentRegistryStore.setState({ byId: {} });
    useSavedEnvironmentRuntimeStore.setState({ byId: {} });
  });

  it("persists explicit language choices independently of the selected remote workspace", async () => {
    const desktopBridge = createDesktopBridgeStub();
    const setDevicePreferences = vi.fn().mockResolvedValue(undefined);
    desktopBridge.setDevicePreferences = setDevicePreferences;
    window.desktopBridge = desktopBridge;
    const { updateClientSettings } = installClientSettingsNativeApi(desktopBridge);
    const config = createBaseServerConfig();
    setServerConfigSnapshot(config);
    updateDevicePreferences({ languagePreference: "en" });
    setDevicePreferences.mockClear();
    selectWorkspaceEnvironment(EnvironmentId.make("isolated-remote-language-fixture"));
    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <LanguageSelectionHarness />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(page.getByRole("combobox", { name: "Interface language" }))
      .toHaveTextContent("English");
    expect(getUiLocale()).toBe("en");
    for (const [value, name] of [
      ["ja", "日本語"],
      ["ko", "한국어"],
      ["en", "English"],
    ] as const) {
      await page.getByRole("combobox").click();
      await page.getByRole("option", { name, exact: true }).click();
      await vi.waitFor(() => {
        expect(getDevicePreferencesSnapshot().languagePreference).toBe(value);
        expect(getUiLocale()).toBe(value);
        expect(setDevicePreferences).toHaveBeenLastCalledWith(
          expect.objectContaining({ languagePreference: value }),
        );
      });
      await expect.element(page.getByRole("combobox")).toHaveTextContent(name);
    }
    await page.getByRole("combobox").click();
    await page.getByRole("option", { name: "System default", exact: true }).click();
    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().languagePreference).toBe("system");
      expect(getUiLocale()).toBe("ja");
      expect(setDevicePreferences).toHaveBeenLastCalledWith(
        expect.objectContaining({ languagePreference: "system" }),
      );
    });
    expect(setDevicePreferences).toHaveBeenCalledTimes(4);
    // Language is strictly device-local (Tier 2) and never mutates any server.
    expect(updateClientSettings).not.toHaveBeenCalled();
  });

  it("preserves saved helper choices and resets to Sol 6.1 with Medium reasoning", async () => {
    const updateSettings = vi.fn().mockResolvedValue(undefined);
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        setClientSettings: vi.fn().mockResolvedValue(undefined),
      },
      server: { updateSettings },
    } as unknown as LocalApi;
    const config = createBaseServerConfig();
    setServerConfigSnapshot({
      ...config,
      settings: {
        ...config.settings,
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.6-luna",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: true },
          ],
        },
      },
      providers: [
        {
          ...createOutdatedProvider("codex"),
          models: [
            { slug: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
            { slug: "gpt-5.6-luna", name: "GPT-5.6 Luna" },
          ].map((model) => ({
            slug: model.slug,
            name: model.name,
            isCustom: false,
            capabilities: {
              // Use a native Low default so the assertion proves that the
              // helper-specific Medium choice reaches the actual control.
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  currentValue: "low",
                  options: [
                    { id: "low", label: "Low", isDefault: true },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                },
                { id: "fastMode", label: "Fast", type: "boolean", currentValue: false },
              ],
            },
          })),
        },
      ],
    });
    mounted = await render(
      <AppAtomRegistryProvider>
        <TextGenerationModelSettingsRow />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("Writes chat titles and branch names.")).toBeVisible();
    await expect.element(page.getByRole("button", { name: /GPT-5.6 Luna/ })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "High", exact: true })).toBeVisible();
    expect(updateSettings).not.toHaveBeenCalled();

    await page.getByRole("button", { name: "Reset automatic naming model to default" }).click();
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(updateSettings).toHaveBeenCalledWith({
      textGenerationModelSelection: {
        instanceId: "codex",
        model: "gpt-6.1-sol",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
    });
    await expect.element(page.getByRole("button", { name: /GPT-6.1 Sol/ })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Medium", exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Reset automatic naming model to default" }))
      .not.toBeInTheDocument();
  });

  it("hides owner pairing tools in browser-served loopback builds without remote exposure", async () => {
    Reflect.deleteProperty(window, "desktopBridge");
    authAccessHarness.setSnapshot({
      pairingLinks: [],
      clientSessions: [
        makeClientSession({
          sessionId: "session-owner",
          subject: "browser-owner",
          role: "owner",
          method: "browser-session-cookie",
          client: {
            label: "Chrome on Mac",
            deviceType: "desktop",
            os: "macOS",
            browser: "Chrome",
            ipAddress: "127.0.0.1",
          },
          issuedAt: "2036-04-07T00:00:00.000Z",
          expiresAt: "2036-05-07T00:00:00.000Z",
          connected: true,
          current: true,
        }),
      ],
    });
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({
            authenticated: true,
            auth: createBaseServerConfig().auth,
            role: "owner",
            sessionMethod: "browser-session-cookie",
            expiresAt: "2036-05-07T00:00:00.000Z",
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }

      throw new Error(`Unhandled fetch GET ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    mounted = await render(
      <AppAtomRegistryProvider>
        <ConnectionsSettings />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("This computer")).toBeInTheDocument();
    await expect.element(page.getByLabelText("Enable network access")).toBeDisabled();
    // The restart guidance lives in the row's info tip.
    await page.getByRole("button", { name: "About network access" }).click();
    await expect
      .element(page.getByText("Restart the server so other devices on your network can reach it."))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("heading", { name: "Paired devices", exact: true }))
      .not.toBeInTheDocument();
    await expect.element(page.getByText("Chrome on Mac")).not.toBeInTheDocument();
  });

  it("hides advertised endpoint rows when desktop network access is disabled", async () => {
    window.desktopBridge = createDesktopBridgeStub({
      serverExposureState: {
        mode: "local-only",
        httpsEnabled: true,
        endpointUrl: null,
        advertisedHost: null,
      },
      advertisedEndpoints: [
        {
          id: "loopback",
          label: "This machine",
          provider: {
            id: "desktop-core",
            label: "Desktop",
            kind: "manual",
            isAddon: false,
          },
          httpBaseUrl: "http://127.0.0.1:3773/",
          wsBaseUrl: "ws://127.0.0.1:3773/",
          reachability: "loopback",
          source: "desktop-core",
          status: "available",
          isDefault: true,
        },
      ],
    });
    authAccessHarness.setSnapshot({
      pairingLinks: [],
      clientSessions: [],
    });
    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await render(
      <AppAtomRegistryProvider>
        <ConnectionsSettings />
      </AppAtomRegistryProvider>,
    );

    // Loaded local-only state: the switch is interactive and off, so no
    // reachable address or endpoint rows are listed.
    await expect.element(page.getByLabelText("Enable network access")).not.toBeDisabled();
    await expect.element(page.getByLabelText("Enable network access")).not.toBeChecked();
    await expect.element(page.getByText(/^Reachable at/)).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("heading", { name: "This machine", exact: true }))
      .not.toBeInTheDocument();
  });

  it("validates and saves HTTPS certificate addresses from Connections", async () => {
    window.desktopBridge = createDesktopBridgeStub();
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      settings: { ...DEFAULT_SERVER_SETTINGS, httpsCertificateNames: ["cafe.example"] },
    });
    const httpsCertificateNames = ["192.0.2.10", "2001:db8::10", "*.cafe.example"];
    const updateSettings = vi.fn().mockResolvedValue({
      ...DEFAULT_SERVER_SETTINGS,
      httpsCertificateNames,
    });
    window.nativeApi = { server: { updateSettings } } as unknown as LocalApi;
    mounted = await render(
      <AppAtomRegistryProvider>
        <ConnectionsSettings />
      </AppAtomRegistryProvider>,
    );

    await page.getByRole("button", { name: "Edit addresses" }).click();
    const addresses = page.getByRole("textbox", { name: "Additional certificate addresses" });
    await expect.element(addresses).toHaveValue("cafe.example");
    await addresses.fill("https://cafe.example:3775");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect
      .element(page.getByRole("alert").filter({ hasText: "Enter a valid IP address" }))
      .toBeVisible();
    expect(updateSettings).not.toHaveBeenCalled();

    await addresses.fill("192.0.2.10\n[2001:db8::10]\n*.CAFE.example\n*.cafe.example");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(addresses).not.toBeInTheDocument();
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ httpsCertificateNames });
  });

  it("keeps a single HTTPS certificate addresses row across rerenders when versions match", async () => {
    window.desktopBridge = createDesktopBridgeStub({
      serverExposureState: {
        mode: "network-accessible",
        httpsEnabled: true,
        endpointUrl: "https://192.168.86.39:3773",
        advertisedHost: "192.168.86.39",
      },
    });
    const base = createBaseServerConfig();
    setServerConfigSnapshot({
      ...base,
      environment: {
        ...base.environment,
        serverVersion: APP_VERSION,
      },
    });
    authAccessHarness.setSnapshot({
      pairingLinks: [],
      clientSessions: [],
    });

    mounted = await render(
      <AppAtomRegistryProvider>
        <ConnectionsSettings />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByLabelText("Enable network access")).toBeChecked();

    for (let index = 1; index <= 3; index += 1) {
      authAccessHarness.emitClientUpserted(
        makeClientSession({
          sessionId: `session-rerender-${index}`,
          subject: `client-${index}`,
          role: "client",
          method: "browser-session-cookie",
          client: { label: `Device ${index}`, deviceType: "desktop" },
          issuedAt: "2026-04-01T10:00:00.000Z",
          expiresAt: "2026-05-01T10:00:00.000Z",
          connected: true,
          current: false,
        }),
      );
      await expect.element(page.getByText(`Device ${index}`)).toBeVisible();
    }

    expect(
      document.querySelectorAll('[data-settings-search-id="connections.httpsCertificateAddresses"]')
        .length,
    ).toBe(1);
    expect(page.getByRole("button", { name: "Edit addresses" }).elements()).toHaveLength(1);
  });

  it("lists reachable addresses and chooses the one used in pairing links", async () => {
    window.desktopBridge = createDesktopBridgeStub({
      serverExposureState: {
        mode: "network-accessible",
        httpsEnabled: true,
        endpointUrl: "http://192.168.86.39:3773",
        advertisedHost: "192.168.86.39",
      },
      advertisedEndpoints: [
        {
          id: "desktop-loopback:3773",
          label: "This machine",
          provider: {
            id: "desktop-core",
            label: "Desktop",
            kind: "manual",
            isAddon: false,
          },
          httpBaseUrl: "http://127.0.0.1:3773/",
          wsBaseUrl: "ws://127.0.0.1:3773/",
          reachability: "loopback",
          source: "desktop-core",
          status: "available",
        },
        {
          id: "desktop-lan:http://192.168.86.39:3773",
          label: "Local network",
          provider: {
            id: "desktop-core",
            label: "Desktop",
            kind: "manual",
            isAddon: false,
          },
          httpBaseUrl: "http://192.168.86.39:3773/",
          wsBaseUrl: "ws://192.168.86.39:3773/",
          reachability: "lan",
          source: "desktop-core",
          status: "available",
          isDefault: true,
        },
      ],
    });
    authAccessHarness.setSnapshot({
      pairingLinks: [],
      clientSessions: [],
    });
    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await render(
      <AppAtomRegistryProvider>
        <ConnectionsSettings />
      </AppAtomRegistryProvider>,
    );

    // Every reachable address is a copyable chip; the pairing default is marked.
    const addresses = page.getByRole("list", { name: "Addresses" });
    await expect.element(addresses.getByText("http://192.168.86.39:3773/")).toBeInTheDocument();
    await expect.element(addresses.getByText("http://127.0.0.1:3773/")).toBeInTheDocument();
    const lanChip = () =>
      document.querySelector<HTMLElement>(
        '[data-endpoint-id="desktop-lan:http://192.168.86.39:3773"]',
      );
    await vi.waitFor(() => expect(lanChip()?.textContent).toContain("Default"));

    // The address used in pairing links is chosen from the Pair a device row.
    await page
      .getByRole("button", { name: "Address used in pairing links: Local network" })
      .click();
    await page.getByRole("menuitemradio", { name: /This machine/ }).click();
    await expect
      .element(page.getByRole("button", { name: "Address used in pairing links: This machine" }))
      .toBeInTheDocument();
    await vi.waitFor(() => expect(lanChip()?.textContent).not.toContain("Default"));
  });

  it("shows diagnostics inside About with a diagnostics link", async () => {
    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <GeneralSettingsPanel />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("About")).toBeInTheDocument();
    await expect
      .element(page.getByRole("heading", { name: "Diagnostics", exact: true }))
      .toBeInTheDocument();
    await expect.element(page.getByRole("link", { name: "Open diagnostics" })).toBeInTheDocument();
    await expect
      .element(
        page.getByText(
          "Local trace file. Exporting OTEL traces to http://localhost:4318/v1/traces.",
        ),
      )
      .toBeInTheDocument();
  });

  it("shows source branch update status in About and refreshes it on demand", async () => {
    const checkSourceUpdate = vi.fn().mockResolvedValue({
      status: "behind",
      branch: "dev",
      trackedBranch: "dev",
      runtimeHash: "1111111111111111111111111111111111111111",
      localHash: "1111111111111111111111111111111111111111",
      remoteHash: "2222222222222222222222222222222222222222",
      mergeBaseHash: "1111111111111111111111111111111111111111",
      dirty: true,
      checkedAt: "2026-01-01T00:00:00.000Z",
      message: "A newer dev commit is available at 222222222222.",
    } satisfies DesktopSourceUpdateState);
    window.desktopBridge = createDesktopBridgeStub({
      sourceUpdateState: {
        status: "behind",
        branch: "dev",
        trackedBranch: "dev",
        runtimeHash: "1111111111111111111111111111111111111111",
        localHash: "1111111111111111111111111111111111111111",
        remoteHash: "2222222222222222222222222222222222222222",
        mergeBaseHash: "1111111111111111111111111111111111111111",
        dirty: true,
        checkedAt: "2026-01-01T00:00:00.000Z",
        message: "A newer dev commit is available at 222222222222.",
      },
      checkSourceUpdate,
    });
    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <GeneralSettingsPanel />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("(dev branch)", { exact: false })).toBeInTheDocument();
    await expect.element(page.getByText("Newer dev commit available")).toBeInTheDocument();
    // Commit hashes live in the Version row's info tooltip rather than the row itself.
    await page.getByRole("button", { name: "Version details" }).hover();
    await expect
      .element(page.getByText("Current: 111111111111 (dirty)", { exact: false }))
      .toBeInTheDocument();
    await expect
      .element(page.getByText("Running build: 111111111111", { exact: false }))
      .toBeInTheDocument();
    await expect
      .element(page.getByText("Latest origin/dev: 222222222222", { exact: false }))
      .toBeInTheDocument();

    await page.getByRole("button", { name: "Check for updates", exact: true }).click();
    await vi.waitFor(() => {
      expect(checkSourceUpdate).toHaveBeenCalledTimes(1);
    });
    expect(window.desktopBridge?.checkForUpdate).not.toHaveBeenCalled();
  });

  it("checks packaged releases rather than Git and reports an up-to-date result", async () => {
    const updateState = {
      ...(await createDesktopBridgeStub().getUpdateState()),
      runtimeKind: "packaged",
      enabled: true,
      status: "idle",
    } satisfies DesktopUpdateState;
    const checkForUpdate = vi.fn<DesktopBridge["checkForUpdate"]>().mockResolvedValue({
      checked: true,
      state: { ...updateState, status: "up-to-date" },
    });
    const bridge = createDesktopBridgeStub({ updateState, checkForUpdate });
    window.desktopBridge = bridge;
    setServerConfigSnapshot(createBaseServerConfig());
    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <GeneralSettingsPanel />
      </AppAtomRegistryProvider>,
    );
    await expect.element(page.getByText("(installed app)", { exact: false })).toBeInTheDocument();
    await expect.element(page.getByText("Not checked yet.")).toBeInTheDocument();
    await page.getByRole("button", { name: "Check for updates", exact: true }).click();
    await expect.element(page.getByText("Up to date.", { exact: true })).toBeInTheDocument();
    expect(checkForUpdate).toHaveBeenCalledTimes(1);
    expect(bridge.checkSourceUpdate).not.toHaveBeenCalled();
    expect(bridge.downloadUpdate).not.toHaveBeenCalled();
    expect(bridge.installUpdate).not.toHaveBeenCalled();
  });

  it("retains a newer native release event over a delayed check result and offers the manual Mac download", async ({
    onTestFinished,
  }) => {
    let retired = false;
    let releaseHeldCheck: (() => void) | null = null;
    let pendingRender: ReturnType<typeof renderWithTestRouter> | null = null;
    let ownedMount: Awaited<ReturnType<typeof renderWithTestRouter>> | null = null;
    let pendingUnmount: Promise<void> | null = null;
    const unmountOwned = () =>
      (pendingUnmount ??= (async () => {
        const view = ownedMount ?? (pendingRender ? await pendingRender.catch(() => null) : null);
        if (view) await view.unmount();
        if (mounted === view) mounted = null;
        ownedMount = null;
        pendingRender = null;
      })());
    onTestFinished(async () => {
      retired = true;
      try {
        await unmountOwned();
      } finally {
        // Retire the exact component before releasing an IPC return that can
        // otherwise resume after a hard test timeout into the next case.
        releaseHeldCheck?.();
      }
    });
    const updateState = {
      ...(await createDesktopBridgeStub().getUpdateState()),
      runtimeKind: "packaged",
      enabled: true,
      status: "idle",
      installMode: "manual",
    } satisfies DesktopUpdateState;
    if (retired) return;
    const available = {
      ...updateState,
      status: "available",
      availableVersion: "9.8.7",
    } satisfies DesktopUpdateState;
    const listeners = new Set<(state: DesktopUpdateState) => void>();
    let finishCheck:
      | ((result: Awaited<ReturnType<DesktopBridge["checkForUpdate"]>>) => void)
      | undefined;
    const result = new Promise<Awaited<ReturnType<DesktopBridge["checkForUpdate"]>>>((resolve) => {
      finishCheck = resolve;
    });
    let checkReleased = false;
    const releaseCheck = (state: DesktopUpdateState) => {
      if (checkReleased) return;
      checkReleased = true;
      finishCheck?.({ checked: true, state });
    };
    releaseHeldCheck = () => releaseCheck(updateState);
    const checkForUpdate = vi.fn<DesktopBridge["checkForUpdate"]>().mockReturnValue(result);
    const bridge = createDesktopBridgeStub({
      updateState,
      checkForUpdate,
      onUpdateState: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    });
    window.desktopBridge = bridge;
    setServerConfigSnapshot(createBaseServerConfig());
    pendingRender = renderWithTestRouter(
      <AppAtomRegistryProvider>
        <GeneralSettingsPanel />
      </AppAtomRegistryProvider>,
    );
    ownedMount = await pendingRender;
    if (retired) return;
    mounted = ownedMount;
    try {
      await expect.element(page.getByText("Not checked yet.")).toBeInTheDocument();
      if (retired) return;
      await page.getByRole("button", { name: "Check for updates", exact: true }).click();
      if (retired) return;
      await vi.waitFor(() => {
        expect(checkForUpdate).toHaveBeenCalledTimes(1);
      });
      if (retired) return;
      for (const listener of listeners) listener(available);
      await expect
        .element(
          page.getByText("Update 9.8.7 can be installed from its GitHub release", { exact: true }),
        )
        .toBeInTheDocument();
      if (retired) return;
      releaseCheck({ ...updateState, status: "up-to-date" });
      await vi.waitFor(() => {
        expect(listeners.size).toBe(1);
      });
      if (retired) return;
      await expect
        .element(
          page.getByText("Update 9.8.7 can be installed from its GitHub release", { exact: true }),
        )
        .toBeInTheDocument();
      if (retired) return;
      await expect
        .element(page.getByRole("button", { name: "Dismiss update", exact: true }))
        .not.toBeInTheDocument();
      if (retired) return;
      await page
        .getByRole("button", {
          name: "Update 9.8.7 can be installed from its GitHub release",
          exact: true,
        })
        .click();
      if (retired) return;
      expect(bridge.openExternal).toHaveBeenCalledExactlyOnceWith(
        "https://github.com/cafeai/cafe-code/releases/tag/v9.8.7",
      );
      expect(bridge.downloadUpdate).not.toHaveBeenCalled();
      expect(bridge.installUpdate).not.toHaveBeenCalled();
      expect(bridge.checkSourceUpdate).not.toHaveBeenCalled();
    } finally {
      if (!retired) releaseHeldCheck();
    }
  });

  it("retires each exact subscription once when About unmounts during a held release check", async ({
    onTestFinished,
  }) => {
    let retired = false;
    let releaseHeldCheck: (() => void) | null = null;
    let pendingRender: ReturnType<typeof renderWithTestRouter> | null = null;
    let ownedMount: Awaited<ReturnType<typeof renderWithTestRouter>> | null = null;
    let pendingUnmount: Promise<void> | null = null;
    const unmountOwned = () =>
      (pendingUnmount ??= (async () => {
        const view = ownedMount ?? (pendingRender ? await pendingRender.catch(() => null) : null);
        if (view) await view.unmount();
        if (mounted === view) mounted = null;
        ownedMount = null;
        pendingRender = null;
      })());
    onTestFinished(async () => {
      retired = true;
      try {
        await unmountOwned();
      } finally {
        releaseHeldCheck?.();
      }
    });
    const updateState = {
      ...(await createDesktopBridgeStub().getUpdateState()),
      runtimeKind: "packaged",
      enabled: true,
      status: "idle",
    } satisfies DesktopUpdateState;
    if (retired) return;
    const listeners = new Set<(state: DesktopUpdateState) => void>();
    const unsubscribes: ReturnType<typeof vi.fn>[] = [];
    let finishCheck:
      | ((result: Awaited<ReturnType<DesktopBridge["checkForUpdate"]>>) => void)
      | undefined;
    const result = new Promise<Awaited<ReturnType<DesktopBridge["checkForUpdate"]>>>((resolve) => {
      finishCheck = resolve;
    });
    let checkReleased = false;
    releaseHeldCheck = () => {
      if (checkReleased) return;
      checkReleased = true;
      finishCheck?.({
        checked: true,
        state: { ...updateState, status: "available", availableVersion: "9.8.7" },
      });
    };
    const checkForUpdate = vi.fn<DesktopBridge["checkForUpdate"]>().mockReturnValue(result);
    const bridge = createDesktopBridgeStub({
      updateState,
      checkForUpdate,
      onUpdateState: (listener) => {
        listeners.add(listener);
        const unsubscribe = vi.fn(() => {
          listeners.delete(listener);
        });
        unsubscribes.push(unsubscribe);
        return unsubscribe;
      },
    });
    window.desktopBridge = bridge;
    setServerConfigSnapshot(createBaseServerConfig());
    pendingRender = renderWithTestRouter(
      <AppAtomRegistryProvider>
        <GeneralSettingsPanel />
      </AppAtomRegistryProvider>,
    );
    ownedMount = await pendingRender;
    if (retired) return;
    mounted = ownedMount;
    await expect.element(page.getByText("Not checked yet.")).toBeInTheDocument();
    if (retired) return;
    await page.getByRole("button", { name: "Check for updates", exact: true }).click();
    if (retired) return;
    await vi.waitFor(() => {
      expect(checkForUpdate).toHaveBeenCalledTimes(1);
      expect(listeners.size).toBe(2);
    });
    if (retired) return;
    await unmountOwned();
    if (retired) return;
    expect(listeners.size).toBe(0);
    expect(unsubscribes).toHaveLength(2);
    for (const unsubscribe of unsubscribes) expect(unsubscribe).toHaveBeenCalledTimes(1);
    releaseHeldCheck();
    await result;
    if (retired) return;
    expect(listeners.size).toBe(0);
    for (const unsubscribe of unsubscribes) expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain("9.8.7");
    expect(bridge.downloadUpdate).not.toHaveBeenCalled();
    expect(bridge.installUpdate).not.toHaveBeenCalled();
    expect(bridge.checkSourceUpdate).not.toHaveBeenCalled();
  });

  it("uses the existing in-app download action without installing automatically", async () => {
    const updateState = {
      ...(await createDesktopBridgeStub().getUpdateState()),
      runtimeKind: "packaged",
      enabled: true,
      status: "idle",
    } satisfies DesktopUpdateState;
    const available = {
      ...updateState,
      status: "available",
      availableVersion: "9.8.7",
    } satisfies DesktopUpdateState;
    const downloadUpdate = vi.fn<DesktopBridge["downloadUpdate"]>().mockResolvedValue({
      accepted: true,
      completed: true,
      state: { ...available, status: "downloaded", downloadedVersion: "9.8.7" },
    });
    const bridge = createDesktopBridgeStub({
      updateState,
      downloadUpdate,
      checkForUpdate: vi.fn().mockResolvedValue({ checked: true, state: available }),
    });
    window.desktopBridge = bridge;
    setServerConfigSnapshot(createBaseServerConfig());
    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <GeneralSettingsPanel />
      </AppAtomRegistryProvider>,
    );
    await expect.element(page.getByText("Not checked yet.")).toBeInTheDocument();
    await page.getByRole("button", { name: "Check for updates", exact: true }).click();
    await page.getByRole("button", { name: "Update 9.8.7 ready to download", exact: true }).click();
    await expect
      .element(
        page.getByRole("button", {
          name: "Update 9.8.7 downloaded. Click to restart and install.",
          exact: true,
        }),
      )
      .toBeInTheDocument();
    expect(downloadUpdate).toHaveBeenCalledTimes(1);
    expect(bridge.installUpdate).not.toHaveBeenCalled();
    expect(bridge.openExternal).not.toHaveBeenCalled();
    expect(bridge.checkSourceUpdate).not.toHaveBeenCalled();
  });

  it("shows a native release-check failure and leaves retry available", async () => {
    const updateState = {
      ...(await createDesktopBridgeStub().getUpdateState()),
      runtimeKind: "packaged",
      enabled: true,
      status: "idle",
    } satisfies DesktopUpdateState;
    const bridge = createDesktopBridgeStub({
      updateState,
      checkForUpdate: vi.fn().mockResolvedValue({
        checked: true,
        state: {
          ...updateState,
          status: "error",
          errorContext: "check",
          message: "Release feed unavailable",
          canRetry: true,
        },
      }),
    });
    window.desktopBridge = bridge;
    setServerConfigSnapshot(createBaseServerConfig());
    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <GeneralSettingsPanel />
      </AppAtomRegistryProvider>,
    );
    await expect.element(page.getByText("Not checked yet.")).toBeInTheDocument();
    await page.getByRole("button", { name: "Check for updates", exact: true }).click();
    await expect
      .element(page.getByText("Release feed unavailable", { exact: true }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Check for updates", exact: true }))
      .toBeEnabled();
    expect(bridge.checkSourceUpdate).not.toHaveBeenCalled();
    expect(bridge.downloadUpdate).not.toHaveBeenCalled();
  });

  it("does not fall back to a Git check for a known packaged but disabled updater", async () => {
    const updateState = {
      ...(await createDesktopBridgeStub().getUpdateState()),
      runtimeKind: "packaged",
      enabled: false,
      status: "disabled",
      message: "Updates are disabled for this installation.",
    } satisfies DesktopUpdateState;
    const bridge = createDesktopBridgeStub({ updateState });
    window.desktopBridge = bridge;
    setServerConfigSnapshot(createBaseServerConfig());
    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <GeneralSettingsPanel />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(page.getByText("Updates are disabled for this installation.", { exact: true }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Check for updates", exact: true }))
      .toBeDisabled();
    expect(bridge.checkForUpdate).not.toHaveBeenCalled();
    expect(bridge.checkSourceUpdate).not.toHaveBeenCalled();
    expect(bridge.downloadUpdate).not.toHaveBeenCalled();
    expect(bridge.installUpdate).not.toHaveBeenCalled();
  });

  it("keeps a rejected update IPC cause opaque while reporting a useful failure", async () => {
    const updateState = {
      ...(await createDesktopBridgeStub().getUpdateState()),
      runtimeKind: "packaged",
      enabled: true,
      status: "idle",
    } satisfies DesktopUpdateState;
    const bridge = createDesktopBridgeStub({
      updateState,
      checkForUpdate: vi.fn().mockRejectedValue({ message: "private received cause sentinel" }),
    });
    window.desktopBridge = bridge;
    setServerConfigSnapshot(createBaseServerConfig());
    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <GeneralSettingsPanel />
      </AppAtomRegistryProvider>,
    );
    await expect.element(page.getByText("Not checked yet.")).toBeInTheDocument();
    await page.getByRole("button", { name: "Check for updates", exact: true }).click();
    await expect
      .element(page.getByText("Could not check for updates.", { exact: true }))
      .toBeInTheDocument();
    expect(document.body.textContent).not.toContain("private received cause sentinel");
    await expect
      .element(page.getByRole("button", { name: "Check for updates", exact: true }))
      .toBeEnabled();
    expect(bridge.checkSourceUpdate).not.toHaveBeenCalled();
  });

  it("does not infer legacy runtime identity from source metadata or updater eligibility", async () => {
    const { runtimeKind: _runtimeKind, ...legacyState } =
      await createDesktopBridgeStub().getUpdateState();
    const bridge = createDesktopBridgeStub({
      updateState: { ...legacyState, enabled: true },
      sourceUpdateState: {
        status: "current",
        branch: "dev",
        trackedBranch: "dev",
        runtimeHash: "abc123",
        localHash: "abc123",
        remoteHash: "abc123",
        mergeBaseHash: "abc123",
        dirty: false,
        checkedAt: null,
        message: "This checkout is current with origin.",
      },
    });
    // Override the helper's explicit source default to model the old wire shape.
    bridge.getUpdateState = vi.fn().mockResolvedValue({ ...legacyState, enabled: true });
    window.desktopBridge = bridge;
    setServerConfigSnapshot(createBaseServerConfig());
    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <GeneralSettingsPanel />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(page.getByText("Desktop update information is unavailable.", { exact: true }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Check for updates", exact: true }))
      .toBeDisabled();
    expect(bridge.checkForUpdate).not.toHaveBeenCalled();
    expect(bridge.checkSourceUpdate).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("dev branch");
  });

  it("shows rebuild-required source status when the running build hash is stale", async () => {
    window.desktopBridge = createDesktopBridgeStub({
      sourceUpdateState: {
        status: "current",
        branch: "dev",
        trackedBranch: "dev",
        runtimeHash: "1111111111111111111111111111111111111111",
        localHash: "2222222222222222222222222222222222222222",
        remoteHash: "2222222222222222222222222222222222222222",
        mergeBaseHash: "2222222222222222222222222222222222222222",
        dirty: false,
        checkedAt: "2026-01-01T00:00:00.000Z",
        message: "This checkout is current with origin.",
      },
    });
    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <GeneralSettingsPanel />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("Rebuild to apply (dev)")).toBeInTheDocument();
    await page.getByRole("button", { name: "Version details" }).hover();
    await expect
      .element(page.getByText("Current: 222222222222 (clean)", { exact: false }))
      .toBeInTheDocument();
    await expect
      .element(page.getByText("Running build: 111111111111", { exact: false }))
      .toBeInTheDocument();
  });

  it("persists the keep-awake preference from System settings", async () => {
    const desktopBridge = createDesktopBridgeStub();
    const setMachineSettings = vi.fn(async (patch) => ({
      defaultEditor: "system-default" as const,
      powerSaveBlockerMode: "off" as const,
      keepAwakeWithLidClosed: false,
      ...patch,
    }));
    desktopBridge.setMachineSettings = setMachineSettings;
    window.desktopBridge = desktopBridge;
    const { updateClientSettings } = installClientSettingsNativeApi(desktopBridge);
    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <GeneralSettingsPanel />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("Keep awake", { exact: true })).toBeInTheDocument();
    await page
      .getByRole("group", { name: "Keep awake" })
      .getByRole("button", { name: "During chats", exact: true })
      .click();

    await vi.waitFor(() => {
      expect(getMachineSettingsSnapshot().powerSaveBlockerMode).toBe("during-chats");
      expect(setMachineSettings).toHaveBeenCalledWith({ powerSaveBlockerMode: "during-chats" });
    });
    // Keep-awake is strictly machine-local (Tier 1) and never mutates server clientSettings.
    expect(updateClientSettings).not.toHaveBeenCalled();
  });
  it("keeps closed-lid work off by default and persists the native Mac toggle", async (context) => {
    const renderPower = settingsFixture(context).render;
    const desktopBridge = createDesktopBridgeStub();
    desktopBridge.getMacKeepAwakeState = vi.fn().mockResolvedValue({ phase: "idle", reason: null });
    desktopBridge.setMacKeepAwakeIntent = vi.fn().mockResolvedValue(undefined);
    window.desktopBridge = desktopBridge;
    const { updateClientSettings } = installClientSettingsNativeApi(desktopBridge);
    setServerConfigSnapshot(createBaseServerConfig());
    mounted = await renderPower(
      <AppAtomRegistryProvider>
        <GeneralSettingsPanel />
      </AppAtomRegistryProvider>,
    );
    const toggle = page.getByRole("switch", { name: "Work with the lid closed" });
    await expect.element(toggle).not.toBeChecked();
    await toggle.click();
    await vi.waitFor(() =>
      expect(updateClientSettings).toHaveBeenCalledWith({ keepAwakeWithLidClosed: true }),
    );
    await expect.element(toggle).toBeChecked();
    await expect
      .element(page.getByText("Waiting for local work.", { exact: false }))
      .toBeInTheDocument();
    await toggle.click();
    await vi.waitFor(() =>
      expect(updateClientSettings).toHaveBeenCalledWith({ keepAwakeWithLidClosed: false }),
    );
    await expect.element(toggle).not.toBeChecked();
    expect(desktopBridge.setMacKeepAwakeIntent).toHaveBeenLastCalledWith(false);
  });
  it("hides closed-lid work when the desktop has no native Mac capability", async (context) => {
    const renderPower = settingsFixture(context).render;
    window.desktopBridge = createDesktopBridgeStub();
    setServerConfigSnapshot(createBaseServerConfig());
    mounted = await renderPower(
      <AppAtomRegistryProvider>
        <GeneralSettingsPanel />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(page.getByRole("switch", { name: "Work with the lid closed" }))
      .not.toBeInTheDocument();
  });
  it("keeps the closed-lid preference on the primary Mac while a remote workspace is selected", async (context) => {
    const renderPower = settingsFixture(context).render;
    const desktopBridge = createDesktopBridgeStub();
    desktopBridge.getMacKeepAwakeState = vi.fn().mockResolvedValue({ phase: "idle", reason: null });
    desktopBridge.setMacKeepAwakeIntent = vi.fn().mockResolvedValue(undefined);
    window.desktopBridge = desktopBridge;
    const { updateClientSettings } = installClientSettingsNativeApi(desktopBridge);
    setServerConfigSnapshot(createBaseServerConfig());
    selectWorkspaceEnvironment(EnvironmentId.make("power-remote-fixture"));
    mounted = await renderPower(
      <AppAtomRegistryProvider>
        <MacKeepAwakeSettings />
      </AppAtomRegistryProvider>,
    );
    await page.getByRole("switch", { name: "Work with the lid closed" }).click();
    await vi.waitFor(() =>
      expect(updateClientSettings).toHaveBeenCalledWith({ keepAwakeWithLidClosed: true }),
    );
    expect(desktopBridge.setMacKeepAwakeIntent).toHaveBeenCalledWith(true);
    expect(getServerConfig()?.clientSettings.keepAwakeWithLidClosed).toBe(true);
  });
  it("revokes native lid intent before whole-page reset persists the default", async (context) => {
    const renderPower = settingsFixture(context).render;
    const desktopBridge = createDesktopBridgeStub();
    desktopBridge.getMacKeepAwakeState = vi
      .fn()
      .mockResolvedValue({ phase: "active", reason: null });
    const actions: string[] = [];
    desktopBridge.setMacKeepAwakeIntent = vi.fn(async (value) => {
      actions.push(`intent:${value}`);
    });
    window.desktopBridge = desktopBridge;
    const { updateClientSettings } = installClientSettingsNativeApi(desktopBridge);
    updateClientSettings.mockImplementation(async (patch) => {
      if (patch.keepAwakeWithLidClosed !== undefined)
        actions.push(`persist:${patch.keepAwakeWithLidClosed}`);
      return { ...DEFAULT_CLIENT_SETTINGS, ...patch };
    });
    window.nativeApi = {
      ...window.nativeApi!,
      dialogs: { confirm: vi.fn().mockResolvedValue(true) },
    } as unknown as LocalApi;
    const config = createBaseServerConfig();
    setServerConfigSnapshot({
      ...config,
      clientSettings: { ...config.clientSettings, keepAwakeWithLidClosed: true },
    });
    function ResetGeneral() {
      const { restoreDefaults } = useSettingsRestore(undefined, "/settings/general");
      return <button onClick={() => void restoreDefaults()}>Reset power fixture</button>;
    }
    mounted = await renderPower(
      <AppAtomRegistryProvider>
        <ResetGeneral />
      </AppAtomRegistryProvider>,
    );
    await page.getByRole("button", { name: "Reset power fixture" }).click();
    await vi.waitFor(() =>
      expect(updateClientSettings).toHaveBeenCalledWith({ keepAwakeWithLidClosed: false }),
    );
    expect(actions).toEqual(["intent:false", "persist:false"]);
  });

  it("previews a primary sidebar change, rolls it back and reports a failed save", async () => {
    const desktopBridge = createDesktopBridgeStub();
    window.desktopBridge = desktopBridge;
    const { updateClientSettings } = installClientSettingsNativeApi(desktopBridge);
    const failure = new Error("fixture write failure");
    let rejectWrite!: (error: Error) => void;
    updateClientSettings.mockImplementationOnce(
      () =>
        new Promise<never>((_, reject) => {
          rejectWrite = reject;
        }),
    );
    const initial = createBaseServerConfig();
    setServerConfigSnapshot(initial);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const toast = vi.spyOn(toastManager, "add");
    try {
      mounted = await renderWithTestRouter(
        <AppAtomRegistryProvider>
          <AppearanceSettingsPanel />
        </AppAtomRegistryProvider>,
      );
      await page
        .getByRole("group", { name: "Sidebar image" })
        .getByRole("button", { name: "Match color", exact: true })
        .click();
      expect(updateClientSettings).toHaveBeenCalledOnce();
      expect(getServerConfig()?.clientSettings.sidebarImageSource).toBe("match");
      expect(toast).not.toHaveBeenCalled();
      rejectWrite(failure);
      await vi.waitFor(() =>
        expect(errorLog).toHaveBeenCalledWith("[CLIENT_SETTINGS] client update failed", failure),
      );
      expect(getServerConfig()?.clientSettings.sidebarImageSource).toBe(
        initial.clientSettings.sidebarImageSource,
      );
      expect(toast).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: "error", title: "Settings were not saved" }),
      );
    } finally {
      errorLog.mockRestore();
      toast.mockRestore();
    }
  });

  it("persists the chat selection copy preference from Chat settings", async () => {
    const desktopBridge = createDesktopBridgeStub();
    const setDevicePreferences = vi.fn().mockResolvedValue(undefined);
    desktopBridge.setDevicePreferences = setDevicePreferences;
    window.desktopBridge = desktopBridge;
    const { updateClientSettings } = installClientSettingsNativeApi(desktopBridge);
    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <ChatSettingsPanel />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("Copy selected text as")).toBeInTheDocument();
    const copyFormat = page.getByRole("group", { name: "Chat selection copy format" });
    await expect
      .element(copyFormat.getByRole("button", { name: "Markdown", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await copyFormat.getByRole("button", { name: "Plain text", exact: true }).click();

    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().chatCopyFormat).toBe("plainText");
      expect(setDevicePreferences).toHaveBeenCalledWith(
        expect.objectContaining({ chatCopyFormat: "plainText" }),
      );
    });
    expect(updateClientSettings).not.toHaveBeenCalled();
  });

  it("persists single-click behavior from Chat settings and resets it to preview", async () => {
    const desktopBridge = createDesktopBridgeStub();
    const setDevicePreferences = vi.fn().mockResolvedValue(undefined);
    desktopBridge.setDevicePreferences = setDevicePreferences;
    window.desktopBridge = desktopBridge;
    const { updateClientSettings } = installClientSettingsNativeApi(desktopBridge);
    setServerConfigSnapshot(createBaseServerConfig());
    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <ChatSettingsPanel />
      </AppAtomRegistryProvider>,
    );
    await page
      .getByRole("group", { name: "Chat click behavior" })
      .getByRole("button", { name: "Open tab", exact: true })
      .click();
    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().chatClickBehavior).toBe("open");
      expect(setDevicePreferences).toHaveBeenCalledWith(
        expect.objectContaining({ chatClickBehavior: "open" }),
      );
    });
    await page.getByRole("button", { name: "Reset clicking a chat to default" }).click();
    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().chatClickBehavior).toBe("preview");
      expect(setDevicePreferences).toHaveBeenLastCalledWith(
        expect.objectContaining({ chatClickBehavior: "preview" }),
      );
    });
    expect(updateClientSettings).not.toHaveBeenCalled();
  });

  it("persists hiding chat tabs from Chat settings and resets it to shown", async () => {
    const desktopBridge = createDesktopBridgeStub();
    const setDevicePreferences = vi.fn().mockResolvedValue(undefined);
    desktopBridge.setDevicePreferences = setDevicePreferences;
    window.desktopBridge = desktopBridge;
    const { updateClientSettings } = installClientSettingsNativeApi(desktopBridge);
    setServerConfigSnapshot(createBaseServerConfig());
    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <ChatSettingsPanel />
      </AppAtomRegistryProvider>,
    );
    await page.getByLabelText("Show chat tabs").click();
    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().showDeskTabs).toBe(false);
      expect(setDevicePreferences).toHaveBeenCalledWith(
        expect.objectContaining({ showDeskTabs: false }),
      );
    });
    await page.getByRole("button", { name: "Reset tab bar to default" }).click();
    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().showDeskTabs).toBe(true);
      expect(setDevicePreferences).toHaveBeenLastCalledWith(
        expect.objectContaining({ showDeskTabs: true }),
      );
    });
    // Desk lives beside the tab bar on Chats & tabs.
    await page.getByLabelText("Enable Desk").click();
    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().deskEnabled).toBe(false);
      expect(setDevicePreferences).toHaveBeenLastCalledWith(
        expect.objectContaining({ deskEnabled: false }),
      );
    });
    expect(updateClientSettings).not.toHaveBeenCalled();
  });

  it("groups project defaults in General and hides desktop-only controls in browsers", async () => {
    Reflect.deleteProperty(window, "desktopBridge");
    setServerConfigSnapshot(createBaseServerConfig());
    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <GeneralSettingsPanel />
      </AppAtomRegistryProvider>,
    );
    await expect.element(page.getByRole("heading", { name: "General", exact: true })).toBeVisible();
    await expect.element(page.getByText("Language", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Time format", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Start in", { exact: true })).not.toBeInTheDocument();
    await expect.element(page.getByText("Project folder", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Open file links in", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Keep awake", { exact: true })).not.toBeInTheDocument();
    // A browser has no native folder picker for this computer.
    await expect
      .element(page.getByRole("button", { name: "Browse", exact: true }))
      .not.toBeInTheDocument();
  });

  it("applies desktop plugin changes live without writing them back or resetting other settings", async (context) => {
    const fixture = settingsFixture(context);
    const desktopBridge = createDesktopBridgeStub();
    const save = vi.fn().mockResolvedValue(undefined);
    let publish: ((plugins: RenderPluginPreferences) => void) | undefined;
    desktopBridge.getDevicePreferences = async () => null;
    desktopBridge.setDevicePreferences = save;
    desktopBridge.onRenderPluginsChanged = (listener) => {
      publish = listener;
      return () => {
        publish = undefined;
      };
    };
    window.desktopBridge = desktopBridge;
    installClientSettingsNativeApi(desktopBridge);
    setServerConfigSnapshot(createBaseServerConfig());
    const { container } = await fixture.render(
      <AppAtomRegistryProvider>
        <RenderPlugins>
          <RenderPluginSettings />
          <UsageMeterBar testId="managed-window" percent={41} />
        </RenderPlugins>
      </AppAtomRegistryProvider>,
    );
    await expect.element(page.getByText("No plugins installed")).toBeVisible();
    const source = JSON.stringify({
      format: 1,
      id: "managed",
      name: "Managed",
      slots: { progressFill: [{ paint: "#00ffaa" }] },
    });
    publish?.({ installedRenderPlugins: [source], enabledRenderPlugins: ["managed"] });
    const toggle = page.getByRole("switch", { name: "Managed" });
    await expect.element(toggle).toBeChecked();
    expect(
      container.querySelector(
        '[data-session-rail-usage-bar="managed-window"] [data-render-plugin="managed"]',
      ),
    ).not.toBeNull();
    expect(save).not.toHaveBeenCalled();
    await fixture.input(() => toggle.click());
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabledRenderPlugins: [],
        expectedPlugins: { enabledRenderPlugins: ["managed"], installedRenderPlugins: [source] },
      }),
    );
    publish?.({ installedRenderPlugins: [], enabledRenderPlugins: [] });
    await expect.element(page.getByText("No plugins installed")).toBeVisible();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("reviews and manages a local plugin without changing quota values or slider input", async (context) => {
    const fixture = settingsFixture(context);
    const desktopBridge = createDesktopBridgeStub();
    const save = vi.fn().mockResolvedValue(undefined);
    desktopBridge.setDevicePreferences = save;
    window.desktopBridge = desktopBridge;
    const { updateClientSettings } = installClientSettingsNativeApi(desktopBridge);
    setServerConfigSnapshot(createBaseServerConfig());
    const { container } = await fixture.render(
      <AppAtomRegistryProvider>
        <RenderPlugins>
          <RenderPluginSettings />
          <UsageMeterBar testId="primary-window" percent={41} />
          <ProgressBar percent={null} aria-label="Repair progress" />
        </RenderPlugins>
      </AppAtomRegistryProvider>,
    );

    const input = page.getByLabelText("Plugin file");
    const upload = (bytes: BlobPart) =>
      fixture.input(() =>
        input.upload(new File([bytes], "external.cafe-plugin.zip", { type: "application/zip" })),
      );
    const layers = [{ paint: "#fa4771" }];
    const source = JSON.stringify({
      format: 1,
      version: "1.0.0",
      id: "external",
      name: "Strawberry",
      slots: { progressFill: layers },
    });
    const toggle = page.getByRole("switch", { name: "Strawberry" });
    const slider = page.getByRole("slider", { name: "Preview" });
    const fill = () =>
      container.querySelector<HTMLElement>('[data-session-rail-usage-bar="primary-window"] > div')!;
    await expect.element(page.getByRole("heading", { name: "Plugins", exact: true })).toBeVisible();
    await expect.element(page.getByText("No plugins installed")).toBeVisible();
    expect(input.element().getAttribute("accept")).toContain(".zip");
    await upload(source);
    await expect.element(page.getByRole("alert")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Install", exact: true }))
      .not.toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
    await upload(meterZip("external", "Strawberry", layers));
    await expect.element(page.getByRole("button", { name: "Install", exact: true })).toBeVisible();
    expect(
      container.querySelector('[data-slot="slider"] [data-render-plugin="external"]'),
    ).not.toBeNull();
    expect(fill().querySelector("[data-render-plugin]")).toBeNull();
    expect(save).not.toHaveBeenCalled();
    await fixture.input(() => page.getByRole("button", { name: "Install", exact: true }).click());
    await expect.element(toggle).not.toBeChecked();
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ installedRenderPlugins: [source], enabledRenderPlugins: [] }),
    );
    expect(container.querySelector("[data-render-plugin]")).toBeNull();
    expect(fill().style.width).toBe("41%");

    await fixture.input(() => toggle.click());
    await expect.element(toggle).toBeChecked();
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabledRenderPlugins: ["external"] }),
    );
    expect(
      fill().querySelector('[inert][aria-hidden="true"] [data-render-plugin="external"]'),
    ).not.toBeNull();
    expect(fill().style.width).toBe("41%");
    expect(
      container.querySelector('[data-slot="slider"] [data-render-plugin="external"]'),
    ).not.toBeNull();
    // The halfway pulse in the repair dialog must stay indeterminate.
    const repair = page.getByRole("progressbar", { name: "Repair progress" });
    await expect.element(repair).toBeInTheDocument();
    await expect.element(repair).not.toHaveAttribute("aria-valuenow");
    await fixture.input(() => userEvent.tab());
    await expect.element(slider).toHaveFocus();
    await fixture.input(() => userEvent.keyboard("{Home}{ArrowRight}"));
    await expect.element(slider).toHaveValue("1");
    expect(save).toHaveBeenCalledTimes(2);

    await fixture.input(() => toggle.click());
    await expect.element(toggle).not.toBeChecked();
    await expect.element(slider).toHaveValue("1");
    expect(container.querySelector("[data-render-plugin]")).toBeNull();
    expect(fill().style.width).toBe("41%");
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ enabledRenderPlugins: [] }));
    await fixture.input(() => toggle.click());
    await upload(meterZip("external", "Sorbet", layers));
    await fixture.input(() => page.getByRole("button", { name: "Replace", exact: true }).click());
    const sorbet = page.getByRole("switch", { name: "Sorbet" });
    await expect.element(sorbet).not.toBeChecked();
    expect(fill().querySelector("[data-render-plugin]")).toBeNull();
    await fixture.input(() => sorbet.click());
    await fixture.input(() => page.getByRole("button", { name: "Remove Sorbet" }).click());
    await fixture.input(() => page.getByRole("button", { name: "Remove", exact: true }).click());
    await expect.element(page.getByText("No plugins installed")).toBeVisible();
    expect(container.querySelector("[data-render-plugin]")).toBeNull();
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ installedRenderPlugins: [], enabledRenderPlugins: [] }),
    );
    expect(updateClientSettings).not.toHaveBeenCalled();
  });

  it("simulates a plugin preview in isolation and mounts its layers only after opt-in", async (context) => {
    const fixture = settingsFixture(context);
    const bridge = createDesktopBridgeStub();
    const save = vi.fn().mockResolvedValue(undefined);
    bridge.setDevicePreferences = save;
    window.desktopBridge = bridge;
    const { updateClientSettings } = installClientSettingsNativeApi(bridge);
    setServerConfigSnapshot(createBaseServerConfig());
    const { container } = await fixture.render(
      <AppAtomRegistryProvider>
        <RenderPlugins>
          <RenderPluginSettings />
        </RenderPlugins>
      </AppAtomRegistryProvider>,
    );
    const source = pluginZip({
      "manifest.json": {
        format: 2,
        visualApi: 1,
        version: "1.0.0",
        id: "maple",
        name: "Maple",
        contributes: { visuals: "visuals.json" },
        preview: "preview.json",
      },
      "visuals.json": {
        art: [{ id: "leaf", width: 8, height: 8, paths: [["#ffaa88", "M0 0H8V8Z"]] }],
        layers: [{ target: "settingsCard", art: "leaf", size: 8 }],
        styles: [{ target: "sentMessage", state: "running", border: "#ffaa88" }],
      },
      "preview.json": {
        format: 1,
        cards: [
          {
            id: "note",
            title: "Notebook",
            surface: "chat",
            simulate: "prompt",
            blocks: [
              { type: "activity", idle: "No prompt", running: "Drawing a leaf" },
              { type: "frame", style: "sent", title: "Illustration", text: "Draw an autumn leaf." },
              { type: "meter", label: "Leaves", value: 12, adjustable: true },
            ],
          },
        ],
      },
    });
    const input = page.getByLabelText("Plugin file");
    const stack = () => container.querySelector('[data-visual-stack="settingsCard"]');
    await fixture.input(() =>
      input.upload(new File([source], "maple.cafe-plugin.zip", { type: "application/zip" })),
    );
    await expect.element(page.getByText("No prompt")).toBeVisible();
    expect(stack()).toBeNull();
    await fixture.input(() => page.getByRole("button", { name: "Play", exact: true }).click());
    await expect.element(page.getByText("Drawing a leaf")).toBeVisible();
    await fixture.input(() => page.getByRole("button", { name: "Stop", exact: true }).click());
    await expect.element(page.getByText("No prompt")).toBeVisible();
    expect(save).not.toHaveBeenCalled();
    await fixture.input(() => page.getByRole("button", { name: "Install", exact: true }).click());
    const toggle = page.getByRole("switch", { name: "Maple" });
    await expect.element(toggle).not.toBeChecked();
    expect(stack()).toBeNull();
    await fixture.input(() => toggle.click());
    await expect.element(toggle).toBeChecked();
    expect(stack()?.hasAttribute("inert")).toBe(true);
    expect(stack()?.getAttribute("aria-hidden")).toBe("true");
    await expect.element(page.getByRole("slider", { name: "Leaves" })).toHaveValue("12");
    await fixture.input(() => toggle.click());
    await expect.element(toggle).not.toBeChecked();
    expect(stack()).toBeNull();
    await expect.element(page.getByText("Notebook")).not.toBeInTheDocument();
    expect(save).toHaveBeenCalledTimes(3);
    expect(updateClientSettings).not.toHaveBeenCalled();
  });

  it("scopes plugin signals to one pane and completion to each finished plan step", async (context) => {
    const fixture = settingsFixture(context);
    const { container } = await fixture.render(
      <div>
        <div data-visual-running="true" data-visual-state="approval tool">
          <div data-chat-composer-mobile-collapsed="false">First</div>
          <div data-visual-preview="">
            <div data-chat-composer-mobile-collapsed="false">Preview</div>
          </div>
        </div>
        <div data-visual-running="false" data-visual-state="completed">
          <div data-chat-composer-mobile-collapsed="false">Second</div>
          <span data-visual-quota-warning="true" />
          <TaskProgressDetails
            plan={{
              steps: [
                { step: "Ready", status: "completed" },
                { step: "Later", status: "pending" },
              ],
            }}
          />
        </div>
        <div data-session-rail="true" data-visual-state="approval tool">
          Detached rail
        </div>
      </div>,
    );
    // Exercise actual browser selector parsing without sampling paint or
    // animations. The detached rail must work without a chat ancestor.
    const matches = (
      target: "composer" | "rail" | "task",
      state: "approval" | "quotaWarning" | "completed",
    ) => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(
        compileVisuals({ styles: [{ target, state, border: "#ffaa00" }] }, "app", 0).css,
      );
      const media = sheet.cssRules[0] as CSSMediaRule;
      const rule = media.cssRules[0] as CSSStyleRule;
      return [...container.querySelectorAll(rule.selectorText)].map(
        (element) => element.textContent,
      );
    };
    expect(matches("composer", "approval")).toEqual(["First"]);
    expect(matches("composer", "quotaWarning")).toEqual(["Second"]);
    expect(matches("rail", "approval")).toEqual(["Detached rail"]);
    expect(matches("task", "completed")).toEqual([expect.stringContaining("Ready")]);
  });

  it("plays overlapping prompt rules and a settled result in independent plugin cards", async (context) => {
    const fixture = settingsFixture(context);
    const bridge = createDesktopBridgeStub();
    const save = vi.fn().mockResolvedValue(undefined);
    bridge.setDevicePreferences = save;
    window.desktopBridge = bridge;
    installClientSettingsNativeApi(bridge);
    setServerConfigSnapshot(createBaseServerConfig());
    const { container } = await fixture.render(
      <AppAtomRegistryProvider>
        <RenderPlugins>
          <RenderPluginSettings />
        </RenderPlugins>
      </AppAtomRegistryProvider>,
    );
    const source = pluginZip({
      "manifest.json": {
        format: 2,
        visualApi: 1,
        version: "1.0.0",
        id: "stages",
        name: "Stages",
        contributes: { visuals: "visuals.json" },
        preview: "preview.json",
      },
      "visuals.json": {
        art: [{ id: "dot", width: 8, height: 8, paths: [["#ffaa88", "M0 0H8V8Z"]] }],
        layers: ["running", "approval", "completed"].map((state) => ({
          target: "composer",
          art: "dot",
          size: 8,
          state,
        })),
      },
      "preview.json": {
        format: 1,
        cards: ["approval", "completed"].map((simulate) => ({
          id: simulate,
          title: simulate,
          surface: "chat",
          simulate,
          blocks: [{ type: "frame", style: "composer", title: "Input", text: "Ask" }],
        })),
      },
    });
    await fixture.input(() =>
      page
        .getByLabelText("Plugin file")
        .upload(new File([source], "stages.zip", { type: "application/zip" })),
    );
    const play = page.getByRole("button", { name: "Play", exact: true });
    await expect.element(play.first()).toBeVisible();
    // These inert layers have no animation. Check which rules are active,
    // independently of the drawing's colors, location and dimensions.
    const active = () =>
      [...container.querySelectorAll('[data-visual-stack="composer"]')].map((stack) =>
        [...stack.children].map((layer) => getComputedStyle(layer).opacity !== "0"),
      );
    expect(active()).toEqual([
      [false, false, false],
      [false, false, false],
    ]);
    await fixture.input(() => play.first().click());
    expect(active()).toEqual([
      [true, true, false],
      [false, false, false],
    ]);
    await fixture.input(() => play.click());
    expect(active()).toEqual([
      [true, true, false],
      [false, false, true],
    ]);
    await fixture.input(() =>
      page.getByRole("button", { name: "Stop", exact: true }).first().click(),
    );
    expect(active()).toEqual([
      [false, false, false],
      [false, false, true],
    ]);
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps dark theme reviews local and retires the applied theme on removal", async (context) => {
    const fixture = settingsFixture(context);
    const desktopBridge = createDesktopBridgeStub();
    const save = vi.fn().mockResolvedValue(undefined);
    desktopBridge.setDevicePreferences = save;
    window.desktopBridge = desktopBridge;
    const { updateClientSettings } = installClientSettingsNativeApi(desktopBridge);
    setServerConfigSnapshot(createBaseServerConfig());
    const { container } = await fixture.render(
      <AppAtomRegistryProvider>
        <RenderPlugins>
          <RenderPluginSettings />
        </RenderPlugins>
      </AppAtomRegistryProvider>,
    );
    const input = page.getByLabelText("Plugin file");
    const upload = (name: string) => {
      const source = pluginZip({
        "manifest.json": {
          format: 2,
          visualApi: 1,
          version: "1.0.0",
          name,
          id: name.toLowerCase(),
          contributes: { darkTheme: "theme.json" },
        },
        "palette.json": {
          canvas: "#090909",
          panel: "#111111",
          card: "#191919",
          text: "#ffffff",
          muted: "#cccccc",
          accent: "#aabbff",
          highlight: "#ffaacc",
        },
        "art.json": [
          ["square", [["#ffffff", "M0 0H24V24H0Z"]]],
          [
            "stars",
            Array.from({ length: 20 }, (_, i) => [
              "#aabbff",
              Array.from({ length: 64 }, (_, j) => `M${j} ${i * 4}h1v1h-1Z`).join(""),
            ]),
          ],
        ],
        ...(name === "Dusk"
          ? {
              "strip.webp": Uint8Array.from(
                atob("UklGRigAAABXRUJQVlA4IBwAAABQAQCdASoCAAIAAUAmJZwABDOAAP78wimHkAAA"),
                (c) => c.charCodeAt(0),
              ),
            }
          : {}),
        "theme.json": {
          palette: "palette.json",
          symbols: ["art.json"],
          ...(name === "Dusk"
            ? {
                wallpaper: "diamond-grid",
                titleBar: "strip.webp",
                sidebarStars: ["stars", 80, 80],
                cornerSparkle: "square",
                railCompanion: {
                  body: "square",
                  foreground: "square",
                  dream: "square",
                  badge: "square",
                },
                chrome: "pixel",
                typeface: "rounded",
                spinnerMotion: "sweep",
              }
            : { wallpaper: ["square", 240, 240] }),
          toolCorners: Array(4).fill("square"),
          composerCorners: Array(4).fill("square"),
          spinner: "square",
        },
      });
      return fixture.input(() =>
        input.upload(new File([source], "theme.cafe-plugin.zip", { type: "application/zip" })),
      );
    };
    const install = page.getByRole("button", { name: "Install", exact: true });
    const dusk = page.getByRole("switch", { name: "Dusk" });
    const ink = page.getByRole("switch", { name: "Ink" });
    const applied = () => container.querySelector('style[data-plugin-theme="app"]');
    await upload("Dusk");
    await expect.element(install).toBeVisible();
    expect(container.querySelector("[data-plugin-theme-preview]")).not.toBeNull();
    expect(applied()).toBeNull();
    expect(save).not.toHaveBeenCalled();
    await fixture.input(() => install.click());
    await expect.element(dusk).not.toBeChecked();
    expect(applied()).toBeNull();
    await fixture.input(() => dusk.click());
    await expect.element(dusk).toBeChecked();
    const original = applied();
    expect(original).not.toBeNull();
    await upload("Ink");
    await expect.element(install).toBeVisible();
    expect(applied()).toBe(original);
    await fixture.input(() => install.click());
    await expect.element(ink).toBeDisabled();
    await expect.element(page.getByText("Turn off the active dark theme first.")).toBeVisible();
    await fixture.input(() => page.getByRole("button", { name: "Remove Dusk" }).click());
    await fixture.input(() => page.getByRole("button", { name: "Remove", exact: true }).click());
    await expect.element(ink).toBeEnabled();
    expect(applied()).toBeNull();
    await fixture.input(() => ink.click());
    await expect.element(ink).toBeChecked();
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabledRenderPlugins: ["ink"] }),
    );
    expect(updateClientSettings).not.toHaveBeenCalled();
  });

  it("persists appearance preferences from Appearance settings", async () => {
    await page.viewport(1100, 900);
    const desktopBridge = createDesktopBridgeStub();
    window.desktopBridge = desktopBridge;
    const { updateClientSettings } = installClientSettingsNativeApi(desktopBridge);
    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <AppearanceSettingsPanel />
      </AppAtomRegistryProvider>,
    );

    await expect
      .element(page.getByRole("heading", { name: "Effects", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("switch", { name: "Enable Task Atrium" }))
      .not.toBeInTheDocument();
    // Desk moved to Chats & tabs; the weather and Atrium color pickers are gone.
    await expect.element(page.getByLabelText("Enable Desk")).not.toBeInTheDocument();
    await expect.element(page.getByText("Weather color")).not.toBeInTheDocument();
    await expect.element(page.getByText("Atrium color")).not.toBeInTheDocument();
    await expect.element(page.getByText("Language", { exact: true })).not.toBeInTheDocument();
    await expect.element(page.getByText("Time format", { exact: true })).not.toBeInTheDocument();
    const setColorInput = (ariaLabel: string, value: string) => {
      const input = document.querySelector(
        `input[aria-label="${ariaLabel}"]`,
      ) as HTMLInputElement | null;
      expect(input).not.toBeNull();
      const inputValueSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      inputValueSetter?.call(input, value);
      input!.dispatchEvent(new Event("input", { bubbles: true }));
      input!.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    };

    await expect
      .element(page.getByRole("heading", { name: "Accent", exact: true }))
      .toBeInTheDocument();
    await expect.element(page.getByText("Interface size")).toBeInTheDocument();
    await page.getByRole("button", { name: "Larger interface" }).click();

    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().interfaceScalePercent).toBe(105);
    });
    expect(updateClientSettings).not.toHaveBeenCalled();

    setColorInput("Sidebar name", "Acme");

    await vi.waitFor(() => {
      expect(updateClientSettings).toHaveBeenCalledWith({ brandWordmarkPrefix: "Acme" });
    });
    // The live wordmark preview under the field shows the new prefix.
    await expect.element(page.getByText("Acme", { exact: true })).toBeInTheDocument();

    const uploadFetch = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/branding/sidebar-image") && init?.method === "POST") {
        return Response.json({
          sidebarBrandImage: {
            id: "sha256-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.webp",
            url: "/api/branding/sidebar-image/sha256-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.webp",
            mimeType: "image/webp",
            width: 1024,
            height: 512,
            sizeBytes: 1234,
          },
        });
      }

      throw new Error(`Unhandled fetch ${url}`);
    });
    vi.stubGlobal("fetch", uploadFetch);

    const imageModes = page.getByRole("group", { name: "Sidebar image" });
    await expect
      .element(imageModes.getByRole("button", { name: "Off", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(page.getByRole("button", { name: "Choose image" }))
      .not.toBeInTheDocument();
    // Collapsed rows with SettingsNested must keep symmetrical vertical padding
    // matching plain rows (never pb-0 when their nested branch is closed).
    const plainRowStyle = getComputedStyle(
      document.querySelector<HTMLElement>('[data-settings-search-id="appearance.sidebarSearch"]')!,
    );
    for (const searchId of ["appearance.sidebarImage", "appearance.weatherLayer"]) {
      const style = getComputedStyle(
        document.querySelector<HTMLElement>(`[data-settings-search-id="${searchId}"]`)!,
      );
      expect(style.paddingTop).toBe(plainRowStyle.paddingTop);
      expect(style.paddingBottom).toBe(plainRowStyle.paddingBottom);
    }
    await page.screenshot({
      element: imageModes.element().closest("section")!,
      path: "../../../../../.explorations/settings-reorganization/sidebar-image-disabled.png",
    });
    await imageModes.getByRole("button", { name: "Match color" }).click();
    await vi.waitFor(() => {
      expect(updateClientSettings).toHaveBeenCalledWith({
        showSidebarMascot: true,
        sidebarImageSource: "match",
      });
    });
    await imageModes.getByRole("button", { name: "Custom", exact: true }).click();
    await vi.waitFor(() => {
      expect(updateClientSettings).toHaveBeenCalledWith({
        showSidebarMascot: true,
        sidebarImageSource: "custom",
      });
    });
    await expect.element(page.getByRole("button", { name: "Choose image" })).toBeEnabled();
    await expect.element(page.getByText("No image", { exact: true })).toBeInTheDocument();
    await page.screenshot({
      path: "../../../../../.explorations/settings-reorganization/appearance.png",
    });
    const imageInput = page.getByLabelText("Sidebar image file");
    await expect.element(imageInput).toHaveAttribute("accept", "image/*");

    const canvas = document.createElement("canvas");
    canvas.width = 1280;
    canvas.height = 640;
    const context = canvas.getContext("2d")!;
    const pixels = context.createImageData(canvas.width, canvas.height);
    const rgba = new Uint32Array(pixels.data.buffer);
    // Deterministic noise produces a real PNG above the upload limit.
    let noise = 1;
    for (let index = 0; index < rgba.length; index++) {
      noise ^= noise << 13;
      noise ^= noise >>> 17;
      noise ^= noise << 5;
      rgba[index] = noise;
    }
    context.putImageData(pixels, 0, 0);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
    expect(png!.size).toBeGreaterThan(MAX_SIDEBAR_BRAND_IMAGE_FILE_BYTES);
    await imageInput.upload(new File([png!], "brand.png", { type: "image/png" }));

    await vi.waitFor(() => {
      expect(updateClientSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          sidebarBrandImage: {
            id: "sha256-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.webp",
            url: "/api/branding/sidebar-image/sha256-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.webp",
            mimeType: "image/webp",
            width: 1024,
            height: 512,
            sizeBytes: 1234,
          },
          sidebarBrandImageDataUrl: "",
          showSidebarMascot: true,
          sidebarImageSource: "custom",
        }),
      );
    });
    expect(uploadFetch).toHaveBeenCalledTimes(1);
    const request = uploadFetch.mock.calls[0]![1]!;
    expect(request.headers).toMatchObject({ "content-type": "image/webp" });
    const uploadedImage = request.body as Blob;
    expect(uploadedImage.size).toBeLessThanOrEqual(MAX_SIDEBAR_BRAND_IMAGE_FILE_BYTES);
    const header = parseImageHeader(new Uint8Array(await uploadedImage.arrayBuffer()));
    expect(header?.mimeType).toBe("image/webp");
    expect(header!.width).toBeLessThan(canvas.width);
    expect(header!.width / header!.height).toBe(canvas.width / canvas.height);

    await expect.element(page.getByRole("button", { name: "Choose image" })).toBeEnabled();
    await imageInput.upload(
      new File(
        [
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 1"><rect width="1" height="1"/></svg>',
        ],
        "brand.svg",
      ),
    );
    await vi.waitFor(() => expect(uploadFetch).toHaveBeenCalledTimes(2));
    const convertedImage = uploadFetch.mock.calls[1]![1]!.body as Blob;
    expect(convertedImage.type).toBe("image/webp");
    expect(parseImageHeader(new Uint8Array(await convertedImage.arrayBuffer()))?.mimeType).toBe(
      "image/webp",
    );

    await expect.element(page.getByRole("button", { name: "Choose image" })).toBeEnabled();
    const callsBeforeInvalidImage = updateClientSettings.mock.calls.length;
    await imageInput.upload(new File(["invalid"], "brand.png", { type: "image/png" }));
    await expect.element(page.getByText("Could not read that image.")).toBeInTheDocument();
    expect(uploadFetch).toHaveBeenCalledTimes(2);
    expect(updateClientSettings).toHaveBeenCalledTimes(callsBeforeInvalidImage);

    await expect
      .element(page.getByRole("heading", { name: "Accent", exact: true }))
      .toBeInTheDocument();
    setColorInput("Custom accent color", "#dc2626");

    await vi.waitFor(() => {
      expect(updateClientSettings).toHaveBeenCalledWith({ appAccentColor: "#dc2626" });
    });

    // The sidebar has no separate color: each accent swatch is exactly one
    // built-in sidebar scene's color.
    await expect
      .element(page.getByRole("heading", { name: "Sidebar color", exact: true }))
      .not.toBeInTheDocument();
    await page.getByRole("button", { name: "Violet", exact: true }).click();
    await vi.waitFor(() => {
      expect(updateClientSettings).toHaveBeenCalledWith({ appAccentColor: "#9d84ec" });
    });
    await expect
      .element(page.getByRole("button", { name: "Violet", exact: true }))
      .toHaveAttribute("aria-pressed", "true");

    await expect.element(page.getByText("Search button")).toBeInTheDocument();
    await page.getByLabelText("Show sidebar search").click();

    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().showSidebarSearch).toBe(false);
    });

    // Dev badge toggle is shown on Dev desktop builds and stays device-local.
    const callsBeforeDevBadge = updateClientSettings.mock.calls.length;
    await expect.element(page.getByText("Dev badge", { exact: true })).toBeInTheDocument();
    const devBadgeSwitch = page.getByRole("switch", { name: "Show Dev badge", exact: true });
    await expect.element(devBadgeSwitch).toBeChecked();
    await devBadgeSwitch.click();
    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().showSidebarDevBadge).toBe(false);
    });
    expect(updateClientSettings).toHaveBeenCalledTimes(callsBeforeDevBadge);
    await page.getByRole("button", { name: "Reset Dev badge to default", exact: true }).click();
    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().showSidebarDevBadge).toBe(true);
    });
    await expect.element(devBadgeSwitch).toBeChecked();

    // The image credit only applies while an image is shown, so it is nested
    // under the image row and hidden once the image is turned off.
    await expect.element(page.getByText("Show image credit")).toBeVisible();
    await page.getByLabelText("Show sidebar image credit").click();

    await vi.waitFor(() => {
      expect(updateClientSettings).toHaveBeenCalledWith({ showSidebarAttribution: false });
    });

    await imageModes.getByRole("button", { name: "Off", exact: true }).click();

    await vi.waitFor(() => {
      expect(updateClientSettings).toHaveBeenCalledWith({ showSidebarMascot: false });
    });
    await expect
      .element(page.getByRole("switch", { name: "Show sidebar image credit" }))
      .not.toBeInTheDocument();

    await expect.element(page.getByText("Animate while unfocused")).toBeInTheDocument();
    await page.getByLabelText("Keep animations running in background").click();

    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().continueBackgroundAnimations).toBe(true);
    });

    await expect.element(page.getByText("Sidebar star speed")).not.toBeInTheDocument();

    // The default "plugged-in" motion is Drift with Pause on battery on.
    const stars = page.getByRole("group", { name: "Sidebar stars" });
    await expect
      .element(stars.getByRole("button", { name: "Drift", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(page.getByRole("switch", { name: "Pause sidebar stars on battery" }))
      .toBeChecked();
    await page.getByRole("switch", { name: "Pause sidebar stars on battery" }).click();
    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().sidebarStarMotion).toBe("drift");
    });
    await stars.getByRole("button", { name: "Still", exact: true }).click();
    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().sidebarStarMotion).toBe("still");
    });
    await stars.getByRole("button", { name: "Off", exact: true }).click();
    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().sidebarStarMotion).toBe("off");
    });

    // Effect controls unfold only after the master switch is turned on.
    // Folded settings are hidden from the accessibility tree, not just clipped.
    await expect
      .element(page.getByRole("slider", { name: "Effect strength" }))
      .not.toBeInTheDocument();
    await page.getByRole("switch", { name: "Background effects" }).click();
    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().ambianceEnabled).toBe(true);
    });
    await expect.element(page.getByRole("slider", { name: "Effect strength" })).toBeVisible();
    await page.getByRole("button", { name: "Aurora effect" }).click();
    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().ambianceEffect).toBe("aurora");
    });
    await expect
      .element(page.getByRole("button", { name: "Lattice effect" }))
      .not.toBeInTheDocument();
    await page.getByRole("button", { name: /Show all/ }).click();
    await expect.element(page.getByRole("button", { name: "Lattice effect" })).toBeVisible();
    await page.getByRole("switch", { name: "React to chat activity" }).click();
    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().ambianceReactMode).toBe("off");
    });
    await page.getByRole("button", { name: "Show effects on the chat" }).click();
    await vi.waitFor(() => {
      expect(getDevicePreferencesSnapshot().ambianceSurfaceThread).toBe(false);
    });
  });

  it("omits the Dev badge toggle when the desktop source update bridge is unavailable", async () => {
    delete window.desktopBridge;
    setServerConfigSnapshot(createBaseServerConfig());
    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <AppearanceSettingsPanel />
      </AppAtomRegistryProvider>,
    );
    await expect.element(page.getByText("Search button")).toBeInTheDocument();
    await expect
      .element(page.getByRole("switch", { name: "Show Dev badge" }))
      .not.toBeInTheDocument();
  });

  it("unlocks the Dekai icon after ten clicks on the App icon title and restores it the same way", async (context) => {
    const owner = iconFixture(context);
    try {
      await owner.own(() => page.viewport(1100, 900));
      let iconState: DesktopAppIconState = {
        variant: "standard",
        source: "default",
        themedIconKey: null,
        customIconPreviewPng: null,
      };
      const setAppIcon = vi.fn(async (input: SetDesktopAppIconInput) => {
        iconState = {
          ...iconState,
          variant: input.variant,
          source: input.source,
          themedIconKey: input.themedIcon?.key ?? iconState.themedIconKey,
        };
        return iconState;
      });
      const desktopBridge: DesktopBridge = {
        ...createDesktopBridgeStub(),
        getAppIconState: async () => iconState,
        setAppIcon,
      };
      window.desktopBridge = desktopBridge;
      installClientSettingsNativeApi(desktopBridge);
      setServerConfigSnapshot(createBaseServerConfig());

      await owner.render(
        <AppAtomRegistryProvider>
          <AppearanceSettingsPanel />
        </AppAtomRegistryProvider>,
      );

      const iconTitle = page.getByRole("button", { name: "App icon", exact: true });
      await owner.own(() =>
        expect
          .element(page.getByRole("button", { name: "Default", exact: true }))
          .toHaveAttribute("aria-pressed", "true"),
      );
      owner.observeControl(
        iconTitle.element().closest("section")?.querySelector<HTMLElement>("[aria-busy]") ?? null,
      );
      for (let tap = 1; tap <= 4; tap += 1) await owner.own(() => iconTitle.click());
      expect(document.body.textContent).not.toContain("away from unlocking");
      await owner.own(() => iconTitle.click());
      await owner.own(() =>
        expect
          .element(page.getByText("You're 5 clicks away from unlocking a secret icon."))
          .toBeInTheDocument(),
      );
      for (let tap = 6; tap <= 9; tap += 1) await owner.own(() => iconTitle.click());
      await owner.own(() =>
        expect
          .element(page.getByText("You're 1 click away from unlocking a secret icon."))
          .toBeInTheDocument(),
      );
      expect(setAppIcon).not.toHaveBeenCalled();

      await owner.own(() => iconTitle.click());
      // Preserve the real fetch/bitmap/canvas result and join that exact prerequisite
      // before the original one-second assertion of the later bridge operation.
      await owner.renderedIcon(0);
      await owner.own(() =>
        vi.waitFor(() => {
          expect(setAppIcon).toHaveBeenCalledWith(
            expect.objectContaining({ variant: "dekai", source: "default" }),
          );
        }),
      );
      // The unlocked icon arrives already colored for the current accent color and theme.
      await owner.own(() =>
        vi.waitFor(() => {
          expect(setAppIcon.mock.calls[0]?.[0].themedIcon?.key).toMatch(
            /^dekai-[a-z]+-(dark|light)$/,
          );
        }),
      );
      await owner.own(() =>
        expect.element(page.getByText("Secret icon unlocked.")).toBeInTheDocument(),
      );
      await owner.own(() =>
        expect
          .element(page.getByRole("button", { name: "Dekai", exact: true }))
          .toHaveAttribute("aria-pressed", "true"),
      );

      for (let tap = 1; tap <= 10; tap += 1) await owner.own(() => iconTitle.click());
      await owner.renderedIcon(1);
      await owner.own(() =>
        vi.waitFor(() => {
          expect(setAppIcon).toHaveBeenLastCalledWith(
            expect.objectContaining({ variant: "standard", source: "default" }),
          );
        }),
      );
      await owner.own(() =>
        expect.element(page.getByText("Default icon restored.")).toBeInTheDocument(),
      );
      await owner.own(() =>
        expect
          .element(page.getByRole("button", { name: "Default", exact: true }))
          .toBeInTheDocument(),
      );
      expect(setAppIcon).toHaveBeenCalledTimes(2);
    } finally {
      await owner.close();
    }
  });

  it("shows detected editor icons in the Files default editor selector", async () => {
    const platformSpy = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const desktopBridge = createDesktopBridgeStub();
    const setMachineSettings = vi.fn(async (patch) => ({
      defaultEditor: "system-default" as const,
      powerSaveBlockerMode: "off" as const,
      keepAwakeWithLidClosed: false,
      ...patch,
    }));
    desktopBridge.setMachineSettings = setMachineSettings;
    window.desktopBridge = desktopBridge;
    const { updateClientSettings } = installClientSettingsNativeApi(desktopBridge);
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      availableEditors: ["vscode", "antigravity", "file-manager"],
    });

    try {
      mounted = await renderWithTestRouter(
        <AppAtomRegistryProvider>
          <GeneralSettingsPanel />
        </AppAtomRegistryProvider>,
      );

      await page.getByLabelText("Default editor").click();

      await expect
        .element(page.getByTestId("default-editor-option-vscode-icon"))
        .toBeInTheDocument();
      await expect
        .element(page.getByTestId("default-editor-option-antigravity-icon"))
        .toBeInTheDocument();
      await expect
        .element(page.getByTestId("default-editor-option-file-manager-icon"))
        .toBeInTheDocument();
      await expect.element(page.getByText("Finder", { exact: true })).toBeInTheDocument();
      await expect.element(page.getByText("Cursor", { exact: true })).not.toBeInTheDocument();

      await page.getByText("VS Code", { exact: true }).click();

      await vi.waitFor(() => {
        expect(getMachineSettingsSnapshot().defaultEditor).toBe("vscode");
        expect(setMachineSettings).toHaveBeenCalledWith({ defaultEditor: "vscode" });
      });
      expect(updateClientSettings).not.toHaveBeenCalled();
      await expect
        .element(
          page.getByTestId("default-editor-selected-option").getByText("VS Code", { exact: true }),
        )
        .toBeInTheDocument();
      await expect
        .element(page.getByTestId("default-editor-selected-option-icon"))
        .toBeInTheDocument();
    } finally {
      platformSpy.mockRestore();
    }
  });

  it("creates and shows a pairing link when network access is enabled", async () => {
    window.desktopBridge = createDesktopBridgeStub({
      serverExposureState: {
        mode: "network-accessible",
        httpsEnabled: true,
        endpointUrl: "http://192.168.1.44:3773",
        advertisedHost: "192.168.1.44",
      },
    });
    let pairingLinks: Array<AuthAccessSnapshot["pairingLinks"][number]> = [];
    let clientSessions: Array<AuthAccessSnapshot["clientSessions"][number]> = [
      makeClientSession({
        sessionId: "session-owner",
        subject: "desktop-bootstrap",
        role: "owner",
        method: "browser-session-cookie",
        client: {
          label: "This Mac",
          deviceType: "desktop",
          os: "macOS",
          browser: "Electron",
          ipAddress: "127.0.0.1",
        },
        issuedAt: "2036-04-07T00:00:00.000Z",
        expiresAt: "2036-05-07T00:00:00.000Z",
        connected: true,
        current: true,
      }),
    ];
    authAccessHarness.setSnapshot({
      pairingLinks,
      clientSessions,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/api/auth/pairing-token") && method === "POST") {
          pairingLinks = [
            makePairingLink({
              id: "pairing-link-1",
              credential: "pairing-token",
              role: "client",
              subject: "one-time-token",
              label: "Julius iPhone",
              createdAt: "2036-04-07T00:00:00.000Z",
              expiresAt: "2036-04-10T00:05:00.000Z",
            }),
          ];
          clientSessions = [
            ...clientSessions,
            makeClientSession({
              sessionId: "session-client",
              subject: "one-time-token",
              role: "client",
              method: "browser-session-cookie",
              client: {
                label: "Julius iPhone",
                deviceType: "mobile",
                os: "iOS",
                browser: "Safari",
                ipAddress: "192.168.1.88",
              },
              issuedAt: "2036-04-07T00:01:00.000Z",
              expiresAt: "2036-05-07T00:01:00.000Z",
              connected: false,
              current: false,
            }),
          ];
          authAccessHarness.setSnapshot({
            pairingLinks,
            clientSessions,
          });
          return new Response(
            JSON.stringify({
              id: "pairing-link-1",
              credential: "pairing-token",
              label: "Julius iPhone",
              expiresAt: "2036-04-10T00:05:00.000Z",
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }

        throw new Error(`Unhandled fetch ${method} ${url}`);
      }),
    );

    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await render(
      <AppAtomRegistryProvider>
        <ConnectionsSettings />
      </AppAtomRegistryProvider>,
    );

    await expect
      .element(page.getByRole("heading", { name: "Paired devices", exact: true }))
      .toBeInTheDocument();
    await expect.element(page.getByText("Revoke others")).toBeInTheDocument();
    await expect.element(page.getByText("This Mac")).toBeInTheDocument();
    await page.getByRole("button", { name: "New code", exact: true }).click();
    await expect.element(page.getByLabelText("Device name (optional)")).toBeInTheDocument();
    await page.getByRole("button", { name: "Create code", exact: true }).click();
    authAccessHarness.emitPairingLinkUpserted(pairingLinks[0]!);
    authAccessHarness.emitClientUpserted(clientSessions[1]!);
    await expect
      .element(page.getByText("Mobile · iOS · Safari · 192.168.1.88"))
      .toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Copy link" })).toBeInTheDocument();
    await expect.element(page.getByText("Revoke others")).toBeInTheDocument();
  });

  it("enables, changes, and disables admin password auth from settings", async () => {
    window.desktopBridge = createDesktopBridgeStub({
      serverExposureState: {
        mode: "network-accessible",
        httpsEnabled: true,
        endpointUrl: "http://192.168.1.44:3773",
        advertisedHost: "192.168.1.44",
      },
    });
    authAccessHarness.setSnapshot({
      pairingLinks: [],
      clientSessions: [],
    });
    let configured = false;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/auth/admin-password") && method === "GET") {
        return new Response(JSON.stringify({ configured }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/admin-password") && method === "POST") {
        configured = true;
        return new Response(JSON.stringify({ configured }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/admin-password/clear") && method === "POST") {
        configured = false;
        return new Response(JSON.stringify({ configured }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`Unhandled fetch ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await render(
      <AppAtomRegistryProvider>
        <ConnectionsSettings />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("Admin password")).toBeInTheDocument();
    const passwordSwitch = page.getByLabelText("Enable password authentication");
    await expect.element(passwordSwitch).not.toBeDisabled();
    await expect.element(passwordSwitch).not.toBeChecked();
    await passwordSwitch.click();
    // Enabling opens an inline form (password fields are not textboxes).
    await page
      .getByLabelText("Admin password", { exact: true })
      .fill("correct horse battery staple");
    await page
      .getByLabelText("Confirm password", { exact: true })
      .fill("correct horse battery staple");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await expect.element(passwordSwitch).toBeChecked();
    await expect
      .element(page.getByRole("button", { name: "Change", exact: true }))
      .toBeInTheDocument();

    await passwordSwitch.click();
    await expect.element(page.getByText("Disable password authentication?")).toBeInTheDocument();
    await page.getByRole("button", { name: "Disable", exact: true }).click();

    await expect.element(passwordSwitch).not.toBeChecked();
    await expect
      .element(page.getByRole("button", { name: "Change", exact: true }))
      .not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:3773/api/auth/admin-password", {
      body: JSON.stringify({ password: "correct horse battery staple" }),
      credentials: "include",
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    });
  });

  it("revokes all other paired clients from settings", async () => {
    window.desktopBridge = createDesktopBridgeStub({
      serverExposureState: {
        mode: "network-accessible",
        httpsEnabled: true,
        endpointUrl: "http://192.168.1.44:3773",
        advertisedHost: "192.168.1.44",
      },
    });
    let clientSessions: Array<AuthAccessSnapshot["clientSessions"][number]> = [
      makeClientSession({
        sessionId: "session-owner",
        subject: "desktop-bootstrap",
        role: "owner",
        method: "browser-session-cookie",
        client: {
          label: "This Mac",
          deviceType: "desktop",
          os: "macOS",
          browser: "Electron",
        },
        issuedAt: "2036-04-05T00:00:00.000Z",
        expiresAt: "2036-05-05T00:00:00.000Z",
        connected: true,
        current: true,
      }),
      makeClientSession({
        sessionId: "session-client",
        subject: "one-time-token",
        role: "client",
        method: "browser-session-cookie",
        client: {
          label: "Julius iPhone",
          deviceType: "mobile",
          os: "iOS",
          browser: "Safari",
          ipAddress: "192.168.1.88",
        },
        issuedAt: "2036-04-05T00:01:00.000Z",
        expiresAt: "2036-05-05T00:01:00.000Z",
        connected: false,
        current: false,
      }),
    ];
    authAccessHarness.setSnapshot({
      pairingLinks: [],
      clientSessions,
    });

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/auth/clients/revoke-others") && method === "POST") {
        clientSessions = clientSessions.filter((session) => session.current);
        authAccessHarness.setSnapshot({
          pairingLinks: [],
          clientSessions,
        });
        authAccessHarness.emitClientRemoved("session-client");
        return new Response(JSON.stringify({ revokedCount: 1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`Unhandled fetch ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await render(
      <AppAtomRegistryProvider>
        <ConnectionsSettings />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("Julius iPhone")).toBeInTheDocument();
    await page.getByRole("button", { name: "Revoke others", exact: true }).click();
    await expect.element(page.getByText("This Mac")).toBeInTheDocument();
    await expect.element(page.getByText("Julius iPhone")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalled();
  });

  it("promotes a client device with confirmation, demotes an owner, creates owner links, and surfaces Relay devices on local-only hosts", async () => {
    window.desktopBridge = createDesktopBridgeStub({
      serverExposureState: {
        mode: "local-only",
        httpsEnabled: true,
        endpointUrl: null,
        advertisedHost: null,
      },
    });
    let clientSessions: Array<AuthAccessSnapshot["clientSessions"][number]> = [
      makeClientSession({
        sessionId: "session-owner",
        subject: "desktop-bootstrap",
        role: "owner",
        method: "browser-session-cookie",
        client: {
          label: "This Mac",
          deviceType: "desktop",
          os: "macOS",
          browser: "Electron",
        },
        issuedAt: "2036-04-05T00:00:00.000Z",
        expiresAt: "2036-05-05T00:00:00.000Z",
        connected: true,
        current: true,
      }),
      makeClientSession({
        sessionId: "session-relay",
        subject: "relay-pairing",
        role: "client",
        method: "bearer-session-token",
        client: {
          label: "Relay viewer",
          deviceType: "mobile",
          os: "Android",
        },
        issuedAt: "2036-04-05T00:01:00.000Z",
        expiresAt: "2036-05-05T00:01:00.000Z",
        connected: true,
        current: false,
      }),
    ];
    let pairingLinks: Array<AuthAccessSnapshot["pairingLinks"][number]> = [];
    authAccessHarness.setSnapshot({
      pairingLinks,
      clientSessions,
    });

    const roleCalls: Array<{ sessionId: string; role: string }> = [];
    const pairingPayloads: Array<{ label?: string; role?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/api/auth/clients/role") && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            sessionId: string;
            role: "owner" | "client";
          };
          roleCalls.push(body);
          clientSessions = clientSessions.map((entry) =>
            entry.sessionId === body.sessionId ? { ...entry, role: body.role } : entry,
          );
          const updated = clientSessions.find((entry) => entry.sessionId === body.sessionId)!;
          authAccessHarness.setSnapshot({ pairingLinks, clientSessions });
          authAccessHarness.emitClientUpserted(updated);
          return new Response(
            JSON.stringify({
              updated: true,
              clientSession: updated,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/api/auth/pairing-token") && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            label?: string;
            role?: "owner" | "client";
          };
          pairingPayloads.push(body);
          const link = makePairingLink({
            id: "pairing-owner-link",
            credential: "owner-token",
            role: body.role ?? "client",
            subject: "one-time-token",
            ...(body.label ? { label: body.label } : {}),
            createdAt: "2036-04-07T00:00:00.000Z",
            expiresAt: "2036-04-10T00:05:00.000Z",
          });
          pairingLinks = [link];
          authAccessHarness.setSnapshot({ pairingLinks, clientSessions });
          authAccessHarness.emitPairingLinkUpserted(link);
          return new Response(
            JSON.stringify({
              id: link.id,
              credential: link.credential,
              ...(body.label ? { label: body.label } : {}),
              expiresAt: "2036-04-10T00:05:00.000Z",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`Unhandled fetch ${method} ${url}`);
      }),
    );

    setServerConfigSnapshot(createBaseServerConfig());
    mounted = await render(
      <AppAtomRegistryProvider>
        <ConnectionsSettings />
      </AppAtomRegistryProvider>,
    );

    // Local-only host with a Relay device shows Paired devices, hides Create link, and renders row role buttons.
    await expect
      .element(page.getByRole("heading", { name: "Paired devices", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "New code", exact: true }))
      .not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Promote to owner" })).toHaveLength(1);
    await expect.element(page.getByRole("button", { name: "Revoke", exact: true })).toHaveLength(1);

    await page.getByRole("button", { name: "Promote to owner" }).click();
    await expect.element(page.getByText("Promote device to owner?")).toBeInTheDocument();
    await page.getByRole("button", { name: "Promote", exact: true }).click();
    expect(roleCalls).toEqual([{ sessionId: "session-relay", role: "owner" }]);
    // Role and activity are the row's summary; device details are its status.
    await expect
      .element(page.getByRole("button", { name: "Demote to client" }))
      .toBeInTheDocument();
    await expect.element(page.getByText("Mobile · Android")).toBeInTheDocument();

    await page.getByRole("button", { name: "Demote to client" }).click();
    expect(roleCalls).toEqual([
      { sessionId: "session-relay", role: "owner" },
      { sessionId: "session-relay", role: "client" },
    ]);
    await expect
      .element(page.getByRole("button", { name: "Promote to owner" }))
      .toBeInTheDocument();

    // Turning on network exposure reveals New code with the owner grant option.
    window.desktopBridge = createDesktopBridgeStub({
      serverExposureState: {
        mode: "network-accessible",
        httpsEnabled: true,
        endpointUrl: "http://192.168.1.44:3773",
        advertisedHost: "192.168.1.44",
      },
    });
    await mounted.rerender(
      <AppAtomRegistryProvider key="exposed">
        <ConnectionsSettings />
      </AppAtomRegistryProvider>,
    );

    await page.getByRole("button", { name: "New code", exact: true }).click();
    const ownerGrantCheckbox = page.getByRole("checkbox", {
      name: /Grant owner access to this device/,
    });
    await expect.element(ownerGrantCheckbox).not.toBeChecked();
    await ownerGrantCheckbox.click();
    await page.getByLabelText("Device name (optional)").fill("Trusted phone");
    await page.getByRole("button", { name: "Create code", exact: true }).click();
    expect(pairingPayloads).toEqual([{ label: "Trusted phone", role: "owner" }]);
    await expect.element(page.getByText("Trusted phone")).toBeInTheDocument();
    await expect.element(page.getByText(/^Owner · Expires/)).toBeInTheDocument();
  });

  it("shows a disabled network access toggle with guidance in desktop builds", async () => {
    const desktopBridge = createDesktopBridgeStub();
    window.desktopBridge = desktopBridge;

    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await render(
      <AppAtomRegistryProvider>
        <ConnectionsSettings />
      </AppAtomRegistryProvider>,
    );

    const networkAccessToggle = page.getByLabelText("Enable network access");
    await expect.element(networkAccessToggle).not.toBeDisabled();
    await networkAccessToggle.click();
    await expect.element(page.getByText("Enable network access?")).toBeInTheDocument();
    await expect
      .element(
        page.getByText("Cafe Code will restart to expose this environment over the network."),
      )
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Restart and enable", exact: true }).click();
    await vi.waitFor(() => {
      expect(desktopBridge.setServerExposureMode).toHaveBeenCalledWith("network-accessible");
    });
    await expect.element(page.getByText("http://192.168.1.44:3773")).toBeInTheDocument();
  });

  it("toggles desktop HTTPS separately from network access", async () => {
    const setServerHttpsEnabled = vi.fn().mockResolvedValue({
      mode: "local-only",
      httpsEnabled: false,
      endpointUrl: null,
      advertisedHost: null,
    });
    window.desktopBridge = createDesktopBridgeStub({
      setServerHttpsEnabled,
    });

    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await render(
      <AppAtomRegistryProvider>
        <ConnectionsSettings />
      </AppAtomRegistryProvider>,
    );

    const httpsSwitch = page.getByLabelText("Enable HTTPS");
    await expect.element(httpsSwitch).toBeChecked();
    await expect
      .element(page.getByRole("link", { name: "Download certificate" }))
      .toBeInTheDocument();
    await httpsSwitch.click();
    await expect.element(page.getByText("Disable HTTPS?")).toBeInTheDocument();
    await expect
      .element(page.getByText("Cafe Code will restart to apply this."))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Restart and disable", exact: true }).click();
    await vi.waitFor(() => {
      expect(setServerHttpsEnabled).toHaveBeenCalledWith(false);
    });
    await expect.element(httpsSwitch).not.toBeChecked();
    await expect
      .element(page.getByRole("link", { name: "Download certificate" }))
      .not.toBeInTheDocument();
  });

  it("opens the logs folder in the preferred editor", async () => {
    const openInEditor = vi.fn<LocalApi["shell"]["openInEditor"]>().mockResolvedValue(undefined);
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        setClientSettings: vi.fn().mockResolvedValue(undefined),
      },
      shell: {
        openInEditor,
      },
      server: {
        getProcessDiagnostics: vi.fn().mockResolvedValue({
          serverPid: 1234,
          readAt: makeUtc("2036-04-07T00:00:00.000Z"),
          processCount: 0,
          totalRssBytes: 0,
          totalCpuPercent: 0,
          processes: [],
          error: Option.none(),
        }),
        getProcessResourceHistory: vi
          .fn()
          .mockResolvedValue(createEmptyProcessResourceHistoryResult()),
        getRuntimeLayerDiagnostics: vi
          .fn()
          .mockResolvedValue(createRuntimeLayerDiagnosticsResult()),
        getTraceDiagnostics: vi.fn().mockResolvedValue({
          traceFilePath: "/repo/project/.t3/traces.jsonl",
          scannedFilePaths: ["/repo/project/.t3/traces.jsonl"],
          readAt: makeUtc("2036-04-07T00:00:00.000Z"),
          recordCount: 0,
          parseErrorCount: 0,
          firstSpanAt: Option.none(),
          lastSpanAt: Option.none(),
          failureCount: 0,
          interruptionCount: 0,
          slowSpanThresholdMs: 5_000,
          slowSpanCount: 0,
          logLevelCounts: {},
          topSpansByCount: [],
          slowestSpans: [],
          commonFailures: [],
          latestFailures: [],
          latestWarningAndErrorLogs: [],
          partialFailure: Option.none(),
          error: Option.none(),
        }),
      },
    } as unknown as LocalApi;

    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await render(
      <AppAtomRegistryProvider>
        <DiagnosticsSettingsPanel />
      </AppAtomRegistryProvider>,
    );

    const openLogsButton = page.getByLabelText("Open logs folder");
    await expect
      .element(page.getByRole("heading", { name: "Diagnostics", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("heading", { name: "Runtime overview", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("heading", { name: "Orchestrator subprocesses", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("heading", { name: "Provider daemon", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("heading", { name: "Provider supervisor", exact: true }))
      .toBeInTheDocument();
    // The unconfigured supervisor is a neutral layer status, and its section
    // collapses to one quiet line instead of a grid of empty values.
    await expect
      .element(page.getByRole("cell", { name: "Not configured", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "About the provider supervisor" }))
      .toBeInTheDocument();
    await expect.element(page.getByText("Configured", { exact: true })).not.toBeInTheDocument();
    await expect
      .element(
        page.getByText(
          "Optional provider supervisor is not configured; providers run in the daemon.",
          { exact: true },
        ),
      )
      .toBeInTheDocument();
    await openLogsButton.click();

    expect(openInEditor).toHaveBeenCalledWith("/repo/project/.t3/logs", "cursor");
  });

  it("opens the file-backed system prompt with the configured editor from Agents settings", async () => {
    const config: ServerConfig = {
      ...createBaseServerConfig(),
      availableEditors: ["vscode", "cursor"],
      clientSettings: { ...DEFAULT_CLIENT_SETTINGS, defaultEditor: "cursor" },
    };
    const { openSystemPromptFile, openPath, openInEditor, confirm } =
      installFileSettingsNativeApi(config);
    localStorage.setItem("cafe-code:last-editor", JSON.stringify("vscode"));

    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <ProviderSettingsPanelWithQuery />
      </AppAtomRegistryProvider>,
    );

    await page.getByRole("button", { name: "Open file" }).click();

    await vi.waitFor(() => {
      expect(openSystemPromptFile).toHaveBeenCalledTimes(1);
      expect(openInEditor).toHaveBeenCalledExactlyOnceWith(config.systemPromptPath, "cursor");
      expect(openPath).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
    });

    await page.getByRole("button", { name: "When custom instructions apply" }).click();
    await expect
      .element(
        page.getByText(
          /Claude may keep its recorded instructions until compaction or a new session/,
        ),
      )
      .toBeVisible();
  });

  it.each([
    "C:\\repo\\project\\.cafe-code-system-prompt.md",
    "/Users/example/project/.cafe-code-system-prompt.md",
    "/home/example/project/.cafe-code-system-prompt.md",
  ])("opens the file-backed system prompt with its system association for %s", async (path) => {
    const { openSystemPromptFile, openPath, openInEditor, confirm } = installFileSettingsNativeApi({
      ...createBaseServerConfig(),
      availableEditors: [],
      systemPromptPath: path,
      clientSettings: { ...DEFAULT_CLIENT_SETTINGS, defaultEditor: "system-default" },
    });
    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <ProviderSettingsPanelWithQuery />
      </AppAtomRegistryProvider>,
    );

    await page.getByRole("button", { name: "Open file" }).click();

    await vi.waitFor(() => {
      expect(openSystemPromptFile).toHaveBeenCalledTimes(1);
      expect(openPath).toHaveBeenCalledExactlyOnceWith(path);
      expect(openInEditor).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
    });
  });

  it.each(["system-default", "vscode"] as const)(
    "opens keybindings.json with the configured %s selection",
    async (defaultEditor) => {
      const config: ServerConfig = {
        ...createBaseServerConfig(),
        availableEditors: ["cursor", "vscode"],
        clientSettings: { ...DEFAULT_CLIENT_SETTINGS, defaultEditor },
      };
      const { openPath, openInEditor, confirm } = installFileSettingsNativeApi(config);
      localStorage.setItem("cafe-code:last-editor", JSON.stringify("cursor"));
      mounted = await renderWithTestRouter(
        <AppAtomRegistryProvider>
          <KeybindingsSettingsPanel />
        </AppAtomRegistryProvider>,
      );

      await page.getByRole("button", { name: "Open keybindings.json", exact: true }).click();

      await vi.waitFor(() => {
        expect(confirm).not.toHaveBeenCalled();
        if (defaultEditor === "system-default") {
          expect(openPath).toHaveBeenCalledExactlyOnceWith(config.keybindingsConfigPath);
          expect(openInEditor).not.toHaveBeenCalled();
        } else {
          expect(openInEditor).toHaveBeenCalledExactlyOnceWith(
            config.keybindingsConfigPath,
            "vscode",
          );
          expect(openPath).not.toHaveBeenCalled();
        }
      });
    },
  );

  it.each([
    { panel: "system prompt", path: "C:\\repo\\script.cmd", button: "Open file" },
    { panel: "keybindings", path: "/repo/script.sh", button: "Open keybindings.json" },
  ] as const)(
    "does not bypass declined system-association consent from the $panel settings action",
    async ({ panel, path, button }) => {
      const { openPath, openInEditor, confirm } = installFileSettingsNativeApi({
        ...createBaseServerConfig(),
        systemPromptPath: path,
        keybindingsConfigPath: path,
        clientSettings: { ...DEFAULT_CLIENT_SETTINGS, defaultEditor: "system-default" },
      });
      confirm.mockResolvedValue(false);
      mounted = await renderWithTestRouter(
        <AppAtomRegistryProvider>
          {panel === "system prompt" ? (
            <ProviderSettingsPanelWithQuery />
          ) : (
            <KeybindingsSettingsPanel />
          )}
        </AppAtomRegistryProvider>,
      );

      const openButton = page.getByRole("button", { name: button, exact: true });
      await openButton.click();

      await vi.waitFor(() => {
        expect(confirm).toHaveBeenCalledExactlyOnceWith(
          `The system default may run code or launch an application for this path:\n\n${path}\n\nOpen with the system default?`,
        );
      });
      await expect.element(openButton).toBeEnabled();
      expect(openPath).not.toHaveBeenCalled();
      expect(openInEditor).not.toHaveBeenCalled();
    },
  );

  it("opens a potentially runnable system-prompt association only after explicit consent", async () => {
    const path = "/Users/example/review.command";
    const { openPath, openInEditor, confirm } = installFileSettingsNativeApi({
      ...createBaseServerConfig(),
      systemPromptPath: path,
      clientSettings: { ...DEFAULT_CLIENT_SETTINGS, defaultEditor: "system-default" },
    });
    mounted = await renderWithTestRouter(
      <AppAtomRegistryProvider>
        <ProviderSettingsPanelWithQuery />
      </AppAtomRegistryProvider>,
    );

    await page.getByRole("button", { name: "Open file", exact: true }).click();

    await vi.waitFor(() => {
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(openPath).toHaveBeenCalledExactlyOnceWith(path);
    });
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it("copies the system prompt path when the local shell capability disappears", async () => {
    const config = createBaseServerConfig();
    const { getConfig, openSystemPromptFile, openPath, openInEditor } =
      installFileSettingsNativeApi(config);
    // A cached backend API can outlive the native bridge. It still supplies the
    // prompt path, but cannot grant permission to open applications on this host.
    ensureLocalApi();
    Reflect.deleteProperty(window, "nativeApi");
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    try {
      mounted = await renderWithTestRouter(
        <AppAtomRegistryProvider>
          <ProviderSettingsPanelWithQuery />
        </AppAtomRegistryProvider>,
      );

      await page.getByRole("button", { name: "Copy path", exact: true }).click();

      await vi.waitFor(() => {
        expect(openSystemPromptFile).toHaveBeenCalledTimes(1);
        expect(writeText).toHaveBeenCalledExactlyOnceWith(config.systemPromptPath);
      });
      expect(getConfig).not.toHaveBeenCalled();
      expect(openPath).not.toHaveBeenCalled();
      expect(openInEditor).not.toHaveBeenCalled();
    } finally {
      writeText.mockRestore();
    }
  });

  it("copies keybindings.json in a browser without a local shell bridge", async () => {
    const config = createBaseServerConfig();
    setServerConfigSnapshot(config);
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    try {
      mounted = await renderWithTestRouter(
        <AppAtomRegistryProvider>
          <KeybindingsSettingsPanel />
        </AppAtomRegistryProvider>,
      );

      await page.getByRole("button", { name: "Copy keybindings.json path", exact: true }).click();

      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledExactlyOnceWith(config.keybindingsConfigPath);
      });
      expect(window.nativeApi).toBeUndefined();
      expect(window.desktopBridge).toBeUndefined();
    } finally {
      writeText.mockRestore();
    }
  });

  it("opens Codex device-code sign-in from a remote Client and cancels its own one-shot stream", async () => {
    const instanceId = ProviderInstanceId.make("codex_work");
    const config = createCodexLoginSettings(true);
    let publish!: (event: ServerProviderDeviceLoginEvent) => void;
    const cancel = vi.fn();
    const subscribe = vi
      .fn<LocalApi["server"]["subscribeProviderDeviceLogin"]>()
      .mockImplementation((_input, listener) => {
        publish = listener;
        return cancel;
      });
    const primarySubscribe = vi.fn<LocalApi["server"]["subscribeProviderDeviceLogin"]>();
    const browserLogin = vi.fn<LocalApi["server"]["loginProvider"]>();
    installRemoteProviderAccountSettings(config, "client", {
      loginProvider: browserLogin,
      subscribeProviderDeviceLogin: subscribe,
    });
    const primaryLogin = vi.fn<LocalApi["server"]["loginProvider"]>();
    window.nativeApi!.server.loginProvider = primaryLogin;
    window.nativeApi!.server.subscribeProviderDeviceLogin = primarySubscribe;
    const openExternal = vi.fn<LocalApi["shell"]["openExternal"]>().mockResolvedValue(undefined);
    window.nativeApi!.shell = {
      openExternal,
      openInEditor: vi.fn().mockResolvedValue(undefined),
      openTerminal: vi.fn().mockResolvedValue(undefined),
      openPath: vi.fn().mockResolvedValue(undefined),
      revealPath: vi.fn().mockResolvedValue(undefined),
    };
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    try {
      mounted = await renderWithTestRouter(
        <AppAtomRegistryProvider>
          <WorkspaceEnvironmentProvider>
            <ProviderSettingsPanelWithQuery />
          </WorkspaceEnvironmentProvider>
        </AppAtomRegistryProvider>,
      );
      await page.getByRole("button", { name: "Log in", exact: true }).click();
      await expect.element(page.getByRole("dialog")).toBeVisible();
      expect(subscribe).toHaveBeenCalledExactlyOnceWith(
        { instanceId },
        expect.any(Function),
        expect.any(Function),
      );
      publish({
        type: "device-code",
        verificationUrl: "https://auth.openai.com/codex/device",
        userCode: "ABCD-12345",
      });
      await expect.element(page.getByText("ABCD-12345", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Copy code", exact: true }).click();
      await vi.waitFor(() => expect(copy).toHaveBeenCalledExactlyOnceWith("ABCD-12345"));
      await page.getByRole("button", { name: "Open verification page", exact: true }).click();
      expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://auth.openai.com/codex/device");
      expect(browserLogin).not.toHaveBeenCalled();
      expect(primaryLogin).not.toHaveBeenCalled();
      expect(primarySubscribe).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      publish({ type: "authenticated" });
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      expect(subscribe).toHaveBeenCalledOnce();
    } finally {
      copy.mockRestore();
    }
  });

  it("clears the Grok code during verification and rechecks only this account without replaying login", async (context) => {
    const fixture = settingsFixture(context);
    const instanceId = ProviderInstanceId.make("grok_work");
    const subscribe = vi.fn<LocalApi["server"]["subscribeProviderDeviceLogin"]>(() => vi.fn());
    const refreshProviders = vi
      .fn<LocalApi["server"]["refreshProviders"]>()
      .mockRejectedValueOnce(new Error("private diagnostic"))
      .mockResolvedValueOnce({ providers: [createOutdatedProvider("grok")] })
      .mockResolvedValue({ providers: [{ ...createOutdatedProvider("grok"), instanceId }] });
    const api = {
      server: { subscribeProviderDeviceLogin: subscribe, refreshProviders },
    } as unknown as LocalApi;
    const close = vi.fn();
    await fixture.render(
      <GrokDeviceLoginDialog
        api={api}
        instanceId={instanceId}
        displayName="Work Grok"
        onClose={close}
      />,
    );
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());
    const [input, publish, fail] = subscribe.mock.calls[0]!;
    expect(input).toEqual({ instanceId, supportsAccountCheckProgress: true });
    publish({
      type: "device-code",
      verificationUrl: "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234",
      userCode: "ABCD-1234",
    });
    const code = page.getByText("ABCD-1234", { exact: true });
    await expect.element(code).toBeVisible();
    publish({ type: "checking-account" });
    await expect.element(page.getByText("Checking the Grok connection…")).toBeVisible();
    await expect.element(code).not.toBeInTheDocument();
    await expect.element(page.getByText(/Signed in\./)).not.toBeInTheDocument();
    const reason =
      "Grok finished the browser step, but Cafe couldn't verify the connection. Check again before requesting another code.";
    fail(new ServerProviderLoginError({ instanceId, reason }));
    const retry = page.getByRole("button", { name: "Check connection" });
    await fixture.input(() => retry.click());
    await expect.element(page.getByRole("alert")).toHaveTextContent(reason);
    await expect.element(page.getByText("private diagnostic")).not.toBeInTheDocument();
    expect(close).not.toHaveBeenCalled();
    // A different Grok account can already be healthy.
    await fixture.input(() => retry.click());
    await expect.element(retry).toBeVisible();
    expect(close).not.toHaveBeenCalled();
    await fixture.input(() => retry.click());
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(refreshProviders.mock.calls).toEqual([
      [{ instanceId }],
      [{ instanceId }],
      [{ instanceId }],
    ]);
    expect(subscribe).toHaveBeenCalledOnce();
  });

  it("clears the device code after native completion without starting another login", async () => {
    const instanceId = ProviderInstanceId.make("codex_work");
    let publish!: (event: ServerProviderDeviceLoginEvent) => void;
    const cancel = vi.fn();
    const subscribe = vi
      .fn<LocalApi["server"]["subscribeProviderDeviceLogin"]>()
      .mockImplementation((_input, listener) => {
        publish = listener;
        return cancel;
      });
    const api = { server: { subscribeProviderDeviceLogin: subscribe } } as unknown as LocalApi;
    mounted = await render(
      <CodexDeviceLoginDialog
        api={api}
        instanceId={instanceId}
        displayName="Work Codex"
        onClose={() => undefined}
      />,
    );
    publish({
      type: "device-code",
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "ABCD-12345",
    });
    await expect.element(page.getByText("ABCD-12345", { exact: true })).toBeVisible();
    publish({ type: "authenticated" });
    await expect
      .element(page.getByText("Signed in. Provider status has been refreshed.", { exact: true }))
      .toBeVisible();
    await expect.element(page.getByText("ABCD-12345", { exact: true })).not.toBeInTheDocument();
    expect(subscribe).toHaveBeenCalledOnce();
  });

  it("discards device codes on stream failure and never renders received error text", async () => {
    const instanceId = ProviderInstanceId.make("codex_work");
    let publish!: (event: ServerProviderDeviceLoginEvent) => void;
    let fail!: (error: unknown) => void;
    const subscribe = vi
      .fn<LocalApi["server"]["subscribeProviderDeviceLogin"]>()
      .mockImplementation((_input, listener, onError) => {
        publish = listener;
        fail = onError;
        return () => undefined;
      });
    const api = { server: { subscribeProviderDeviceLogin: subscribe } } as unknown as LocalApi;
    mounted = await render(
      <CodexDeviceLoginDialog
        api={api}
        instanceId={instanceId}
        displayName="Work Codex"
        onClose={() => undefined}
      />,
    );
    publish({
      type: "device-code",
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "ABCD-12345",
    });
    await expect.element(page.getByText("ABCD-12345", { exact: true })).toBeVisible();
    fail(new Error("private-auth-token"));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent(
        "The connection or sign-in attempt ended. Close this dialog and try again.",
      );
    await expect.element(page.getByText("ABCD-12345", { exact: true })).not.toBeInTheDocument();
    await expect
      .element(page.getByText("private-auth-token", { exact: true }))
      .not.toBeInTheDocument();
    expect(subscribe).toHaveBeenCalledOnce();
  });

  it.each([
    { scope: "local", deviceCodeLogin: true, outcome: "started" },
    { scope: "local", deviceCodeLogin: false, outcome: "authenticated" },
    { scope: "remote-owner", deviceCodeLogin: true, outcome: "started" },
    { scope: "remote-owner", deviceCodeLogin: false, outcome: "authenticated" },
  ] as const)(
    "uses normal Codex login for $scope with device-code support $deviceCodeLogin and presents $outcome",
    async ({ scope, deviceCodeLogin, outcome }) => {
      const instanceId = ProviderInstanceId.make("codex_work");
      const config = createCodexLoginSettings(deviceCodeLogin);
      let acknowledge!: (value: Awaited<ReturnType<LocalApi["server"]["loginProvider"]>>) => void;
      const loginProvider = vi.fn<LocalApi["server"]["loginProvider"]>().mockImplementation(
        () =>
          new Promise((resolve) => {
            acknowledge = resolve;
          }),
      );
      const subscribe = vi.fn<LocalApi["server"]["subscribeProviderDeviceLogin"]>();
      const primaryLogin = vi.fn<LocalApi["server"]["loginProvider"]>();
      const primarySubscribe = vi.fn<LocalApi["server"]["subscribeProviderDeviceLogin"]>();
      const remoteId =
        scope === "remote-owner"
          ? installRemoteProviderAccountSettings(config, "owner", {
              loginProvider,
              subscribeProviderDeviceLogin: subscribe,
            })
          : undefined;
      if (!remoteId) installProviderAccountSettings(config);
      window.nativeApi!.server.loginProvider = remoteId ? primaryLogin : loginProvider;
      window.nativeApi!.server.subscribeProviderDeviceLogin = remoteId
        ? primarySubscribe
        : subscribe;
      const toast = vi.spyOn(toastManager, "add");
      try {
        mounted = await renderWithTestRouter(
          <AppAtomRegistryProvider>
            <WorkspaceEnvironmentProvider>
              <ProviderSettingsPanelWithQuery />
            </WorkspaceEnvironmentProvider>
          </AppAtomRegistryProvider>,
        );
        const button = page.getByRole("button", { name: "Log in", exact: true });
        await button.click();
        expect(loginProvider).toHaveBeenCalledExactlyOnceWith({ instanceId });
        expect(subscribe).not.toHaveBeenCalled();
        expect(primaryLogin).not.toHaveBeenCalled();
        expect(primarySubscribe).not.toHaveBeenCalled();
        await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
        await expect.element(button).toBeDisabled();
        expect(toast).not.toHaveBeenCalled();
        acknowledge({
          instanceId,
          provider: ProviderDriverKind.make("codex"),
          command: "codex login",
          message: "Native fixture acknowledgement",
          outcome,
        });
        await vi.waitFor(() =>
          expect(toast).toHaveBeenCalledWith(
            expect.objectContaining({
              type: "success",
              title:
                outcome === "authenticated" ? "Work Codex is signed in" : "Work Codex login opened",
              description:
                outcome === "authenticated"
                  ? "Provider status has been refreshed."
                  : remoteId
                    ? "Complete sign-in in the browser on the server computer. Provider status refreshes automatically when sign-in succeeds."
                    : "Complete sign-in in your browser. Provider status refreshes automatically when sign-in succeeds.",
            }),
          ),
        );
        await expect.element(button).toBeEnabled();
        const providers: ServerConfig["providers"] = [
          { ...config.providers[0]!, auth: { status: "authenticated" } },
        ];
        if (remoteId) {
          const current = useSavedEnvironmentRuntimeStore.getState().byId[remoteId]!.serverConfig!;
          useSavedEnvironmentRuntimeStore
            .getState()
            .patch(remoteId, { serverConfig: { ...current, providers } });
        } else setServerConfigSnapshot({ ...config, providers });
        await expect.element(button).not.toBeInTheDocument();
        expect(loginProvider).toHaveBeenCalledOnce();
      } finally {
        acknowledge?.({
          instanceId,
          provider: ProviderDriverKind.make("codex"),
          command: "codex login",
          message: "Retire fixture",
          outcome,
        });
        toast.mockRestore();
      }
    },
  );

  it.each([
    {
      role: "client",
      capability: false,
      reason: "Update Cafe and Codex on the server to use device-code sign-in.",
    },
    { role: null, capability: true, reason: "Connect to this server before signing in." },
  ] as const)(
    "keeps Codex login disabled for remote role $role with device-code support $capability",
    async ({ role, capability, reason }) => {
      const loginProvider = vi.fn<LocalApi["server"]["loginProvider"]>();
      const subscribeProviderDeviceLogin =
        vi.fn<LocalApi["server"]["subscribeProviderDeviceLogin"]>();
      installRemoteProviderAccountSettings(createCodexLoginSettings(capability), role, {
        loginProvider,
        subscribeProviderDeviceLogin,
      });
      mounted = await renderWithTestRouter(
        <AppAtomRegistryProvider>
          <WorkspaceEnvironmentProvider>
            <ProviderSettingsPanelWithQuery />
          </WorkspaceEnvironmentProvider>
        </AppAtomRegistryProvider>,
      );
      await expect
        .element(page.getByRole("button", { name: "Log in", exact: true }))
        .toBeDisabled();
      await expect.element(page.getByText(reason, { exact: true })).toBeVisible();
      expect(loginProvider).not.toHaveBeenCalled();
      expect(subscribeProviderDeviceLogin).not.toHaveBeenCalled();
    },
  );

  it.each(["", "仕事"])(
    "generates an Axiom account ID with display name %j",
    async (displayName) => {
      const config = createBaseServerConfig();
      const updateSettings = installProviderAccountSettings(config);
      mounted = await render(
        <AppAtomRegistryProvider>
          <ProviderSettingsPanelWithQuery />
        </AppAtomRegistryProvider>,
      );

      await page.getByRole("button", { name: "Add account", exact: true }).click();
      await page.getByRole("radio", { name: "Axiom", exact: true }).click();
      await page.getByLabelText(/Display name/).fill(displayName);
      await page.getByRole("button", { name: /^Advanced/ }).click();
      await expect
        .element(page.getByRole("textbox", { name: /^Instance ID/ }))
        .toHaveValue("axiom_2");
      await page.getByRole("button", { name: "Add account", exact: true }).click();

      expect(updateSettings).toHaveBeenCalledExactlyOnceWith({
        providerInstances: {
          ...config.settings.providerInstances,
          axiom_2: {
            driver: ProviderDriverKind.make("axiom"),
            enabled: true,
            ...(displayName ? { displayName } : {}),
          },
        },
      });
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    },
  );

  it.each([
    { name: "Gemini", driver: "gemini" },
    { name: "Claude", driver: "claudeAgent" },
    { name: "Grok Build", driver: "grok" },
  ])(
    "creates a private native home for a new $name account by default",
    async ({ name, driver }) => {
      const config = createBaseServerConfig();
      const updateSettings = installProviderAccountSettings(config);
      mounted = await render(
        <AppAtomRegistryProvider>
          <ProviderSettingsPanelWithQuery />
        </AppAtomRegistryProvider>,
      );

      await page.getByRole("button", { name: "Add account", exact: true }).click();
      await page.getByRole("radio", { name }).click();
      await page.getByLabelText(/Display name/).fill("Personal");
      await page.getByRole("button", { name: "Advanced", exact: true }).click();
      await expect
        .element(
          page.getByRole("switch", {
            name:
              driver === "gemini"
                ? "Create a separate Gemini profile"
                : "Create a private provider home",
          }),
        )
        .toBeChecked();
      await page.getByRole("button", { name: "Add account", exact: true }).click();

      expect(updateSettings).toHaveBeenCalledExactlyOnceWith({
        providerInstances: {
          ...config.settings.providerInstances,
          [`${driver}_personal`]: {
            driver,
            enabled: true,
            displayName: "Personal",
            nativeHomeMode: "private",
          },
        },
      });
    },
  );

  it("uses the terminal Gemini login in Debug only when the user turns off separate profiles", async () => {
    const config = createBaseServerConfig();
    const updateSettings = installProviderAccountSettings({ ...config, dataProfile: "debug" });
    mounted = await render(
      <AppAtomRegistryProvider>
        <ProviderSettingsPanelWithQuery />
      </AppAtomRegistryProvider>,
    );
    await page.getByRole("button", { name: "Add account", exact: true }).click();
    await page.getByRole("radio", { name: "Gemini" }).click();
    await expect.element(page.getByText(/Git and other shell tools/)).toBeVisible();
    await page.getByRole("button", { name: "Advanced", exact: true }).click();
    await page.getByRole("switch", { name: "Create a separate Gemini profile" }).click();
    await expect.element(page.getByText(/existing Antigravity sign-in/)).toBeVisible();
    await page.getByRole("button", { name: "Add account", exact: true }).click();
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({
      providerInstances: {
        ...config.settings.providerInstances,
        gemini: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          nativeHomeMode: "existing",
          debugStateSharing: true,
        },
      },
    });
  });

  it("generates unique IDs without replacing legacy or explicit accounts", async () => {
    const axiom = { driver: ProviderDriverKind.make("axiom"), enabled: true };
    const base = createBaseServerConfig();
    const config = {
      ...base,
      settings: {
        ...base.settings,
        providerInstances: {
          [ProviderInstanceId.make("axiom")]: axiom,
          [ProviderInstanceId.make("axiom_2")]: axiom,
        },
      },
    };
    const updateSettings = installProviderAccountSettings(config);
    mounted = await render(
      <AppAtomRegistryProvider>
        <ProviderSettingsPanelWithQuery />
      </AppAtomRegistryProvider>,
    );

    await page.getByRole("button", { name: "Add account", exact: true }).click();
    await page.getByRole("button", { name: /^Advanced/ }).click();
    await expect
      .element(page.getByRole("textbox", { name: /^Instance ID/ }))
      .toHaveValue("codex_2");
    await page.getByRole("radio", { name: "Axiom", exact: true }).click();
    await expect
      .element(page.getByRole("textbox", { name: /^Instance ID/ }))
      .toHaveValue("axiom_3");
    await page.getByRole("button", { name: "Add account", exact: true }).click();
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({
      providerInstances: {
        ...config.settings.providerInstances,
        axiom_3: axiom,
      },
    });
  });

  it("opens the inline form for Gemini from its account row and launches login after Add & log in", async () => {
    const base = createBaseServerConfig();
    const existingGemini = {
      driver: ProviderDriverKind.make("gemini"),
      enabled: true,
    };
    const config = {
      ...base,
      settings: {
        ...base.settings,
        providerInstances: {
          ...base.settings.providerInstances,
          [ProviderInstanceId.make("gemini")]: existingGemini,
        },
      },
    };
    const updateSettings = installProviderAccountSettings(config);
    const subscribeProviderDeviceLogin = vi.fn<LocalApi["server"]["subscribeProviderDeviceLogin"]>(
      () => () => {},
    );
    window.nativeApi!.server.subscribeProviderDeviceLogin = subscribeProviderDeviceLogin;
    mounted = await render(
      <AppAtomRegistryProvider>
        <ProviderSettingsPanelWithQuery />
      </AppAtomRegistryProvider>,
    );

    await page.getByRole("button", { name: "More actions for Gemini", exact: true }).click();
    await page.getByRole("menuitem", { name: "Add another Gemini account", exact: true }).click();
    await expect
      .element(page.getByRole("heading", { name: "Add Gemini account", exact: true }))
      .toBeVisible();
    await expect.element(page.getByRole("radio", { name: "Gemini", exact: true })).toBeChecked();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await page.getByLabelText(/Display name/).fill("Gemini Work");
    await page.getByRole("button", { name: "Add & log in", exact: true }).click();

    const expectedId = ProviderInstanceId.make("gemini_gemini_work");
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({
      providerInstances: {
        ...config.settings.providerInstances,
        [expectedId]: {
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          displayName: "Gemini Work",
          nativeHomeMode: "private",
        },
      },
    });
    expect(subscribeProviderDeviceLogin).not.toHaveBeenCalled();

    const accountGeneration = "12efd80a-396b-4189-ae40-fbbde0901c7a";
    setServerConfigSnapshot({
      ...getServerConfig()!,
      providers: [
        {
          instanceId: expectedId,
          accountGeneration,
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          installed: true,
          version: "1.5.16",
          status: "warning",
          auth: { status: "unauthenticated" },
          authActions: { login: true, deviceCodeLogin: true },
          checkedAt: "2026-05-04T10:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ],
    });

    // A status can arrive before the settings write is acknowledged. Keep it
    // for the matching entry without initiating sign-in against the local draft.
    expect(subscribeProviderDeviceLogin).not.toHaveBeenCalled();
    const updated = getServerConfig()!;
    setServerConfigSnapshot({
      ...updated,
      settings: {
        ...updated.settings,
        providerInstances: {
          ...updated.settings.providerInstances,
          [expectedId]: { ...updated.settings.providerInstances[expectedId]!, accountGeneration },
        },
      },
    });

    await expect
      .element(page.getByRole("heading", { name: /Sign in to Gemini Work/ }))
      .toBeVisible();
    expect(subscribeProviderDeviceLogin).toHaveBeenCalledTimes(1);
    expect(subscribeProviderDeviceLogin.mock.calls[0]?.[0]).toEqual({ instanceId: expectedId });
  });

  it("waits for the new Gemini home when Add & log in reuses a deleted account ID", async () => {
    const base = createBaseServerConfig();
    const id = ProviderInstanceId.make("gemini");
    const driver = ProviderDriverKind.make("gemini");
    const previous: ServerProvider = {
      instanceId: id,
      driver,
      enabled: true,
      installed: true,
      version: "1.5.28",
      status: "ready",
      auth: { status: "authenticated" },
      continuation: { groupKey: `gemini:instance:gemini:home:${"a".repeat(64)}` },
      checkedAt: "2026-05-04T10:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    };
    const updateSettings = installProviderAccountSettings({
      ...base,
      settings: {
        ...base.settings,
        providerInstances: {
          ...base.settings.providerInstances,
          [id]: { driver, enabled: true, nativeHomeMode: "private" },
        },
      },
      providers: [previous],
    });
    const login = vi.fn<LocalApi["server"]["subscribeProviderDeviceLogin"]>(() => () => {});
    window.nativeApi!.server.subscribeProviderDeviceLogin = login;
    mounted = await render(
      <AppAtomRegistryProvider>
        <ProviderSettingsPanelWithQuery />
      </AppAtomRegistryProvider>,
    );
    await expect.element(page.getByText("Authenticated", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "More actions for Gemini", exact: true }).click();
    await page
      .getByRole("menuitem", { name: "Delete provider instance gemini", exact: true })
      .click();
    const heading = page.getByRole("heading", { name: "Gemini", exact: true });
    await expect.element(heading).not.toBeInTheDocument();
    expect(updateSettings.mock.calls[0]?.[0].providerInstances).toEqual(
      base.settings.providerInstances,
    );

    // Reuse the unlabelled ID before a provider-status event removes the old snapshot.
    await page.getByRole("button", { name: "Add account", exact: true }).click();
    await page.getByRole("radio", { name: "Gemini" }).click();
    await page.getByRole("button", { name: "Add & log in", exact: true }).click();
    await expect.element(heading).toBeVisible();
    expect(updateSettings.mock.calls[1]?.[0].providerInstances?.[id]).toEqual({
      driver,
      enabled: true,
      nativeHomeMode: "private",
    });
    expect(page.getByText("Authenticated", { exact: true }).query()).toBeNull();
    expect(login).not.toHaveBeenCalled();

    // The settings stream can win the race against the probe. A late status
    // from another incarnation must not consume the pending login either.
    const accountGeneration = "64dd9032-ab41-4c20-92e4-7a71f66d3b36";
    setServerConfigSnapshot({
      ...base,
      settings: {
        ...base.settings,
        providerInstances: {
          ...base.settings.providerInstances,
          [id]: {
            driver,
            enabled: true,
            nativeHomeMode: "private",
            accountGeneration,
            displayName: "New Gemini",
          },
        },
      },
      providers: [
        {
          ...previous,
          accountGeneration: "8ba331f0-9d75-4f6b-b469-9089bb7b802d",
          continuation: { groupKey: `gemini:instance:gemini:home:${"c".repeat(64)}` },
        },
      ],
    });
    await expect
      .element(page.getByRole("heading", { name: "New Gemini", exact: true }))
      .toBeVisible();
    expect(page.getByText("Authenticated", { exact: true }).query()).toBeNull();
    expect(login).not.toHaveBeenCalled();

    setServerConfigSnapshot({
      ...getServerConfig()!,
      providers: [
        {
          ...previous,
          accountGeneration,
          status: "warning",
          auth: { status: "unauthenticated" },
          authActions: { login: true, deviceCodeLogin: true },
          continuation: { groupKey: `gemini:instance:gemini:home:${"b".repeat(64)}` },
        },
      ],
    });
    await expect.element(page.getByRole("heading", { name: "Sign in to Gemini" })).toBeVisible();
    expect(login).toHaveBeenCalledTimes(1);
    expect(login.mock.calls[0]?.[0]).toEqual({ instanceId: id });
  });

  it("exposes Verify account for Gemini verification-required accounts and lets users switch accounts", async () => {
    const base = createBaseServerConfig();
    const targetId = ProviderInstanceId.make("gemini_2");
    const verificationUrl =
      "https://accounts.google.com/v3/signin/continue?plt=test-token&continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini";
    const config = {
      ...base,
      providers: [
        {
          instanceId: targetId,
          driver: ProviderDriverKind.make("gemini"),
          displayName: "P",
          enabled: true,
          installed: true,
          version: "1.5.16",
          status: "warning" as const,
          auth: { status: "unauthenticated" as const },
          authActions: { login: true, deviceCodeLogin: true, verificationRequired: true },
          message:
            "Google requires additional verification for this account before Gemini can be used. Open verification in Settings, then refresh Gemini.",
          checkedAt: "2026-05-04T10:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ],
      settings: {
        ...base.settings,
        providerInstances: {
          ...base.settings.providerInstances,
          [targetId]: {
            driver: ProviderDriverKind.make("gemini"),
            displayName: "P",
            enabled: true,
            nativeHomeMode: "private" as const,
          },
        },
      },
    };
    installProviderAccountSettings(config);
    const subscribeProviderDeviceLogin = vi.fn<LocalApi["server"]["subscribeProviderDeviceLogin"]>(
      (input, listener) => {
        if (input.forceLogin) {
          listener({
            type: "oauth-code",
            loginId: "switch-login-1",
            authorizationUrl:
              "https://accounts.google.com/o/oauth2/auth?client_id=test&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code",
          });
        } else {
          listener({ type: "verification-required", verificationUrl });
        }
        return () => {};
      },
    );
    const openExternal = vi.fn<LocalApi["shell"]["openExternal"]>(() => Promise.resolve());
    window.nativeApi!.server.subscribeProviderDeviceLogin = subscribeProviderDeviceLogin;
    window.nativeApi!.shell = {
      openExternal,
      openInEditor: vi.fn().mockResolvedValue(undefined),
      openTerminal: vi.fn().mockResolvedValue(undefined),
      openPath: vi.fn().mockResolvedValue(undefined),
      revealPath: vi.fn().mockResolvedValue(undefined),
    };

    mounted = await render(
      <AppAtomRegistryProvider>
        <ProviderSettingsPanelWithQuery />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("Verification required", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Verify account", exact: true }).click();
    await expect
      .element(page.getByRole("heading", { name: "Verify P", exact: true }))
      .toBeVisible();
    await expect.element(page.getByText(verificationUrl, { exact: true })).toBeVisible();
    expect(subscribeProviderDeviceLogin).toHaveBeenCalledTimes(1);
    expect(subscribeProviderDeviceLogin.mock.calls[0]?.[0]).toEqual({ instanceId: targetId });

    await page.getByRole("button", { name: "Open verification page", exact: true }).click();
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(verificationUrl);

    await page
      .getByRole("button", { name: "Sign in with a different account", exact: true })
      .click();
    expect(subscribeProviderDeviceLogin).toHaveBeenCalledTimes(2);
    expect(subscribeProviderDeviceLogin.mock.calls[1]?.[0]).toEqual({
      instanceId: targetId,
      forceLogin: true,
    });
    await expect
      .element(page.getByRole("heading", { name: "Sign in to P", exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Open Google sign-in", exact: true }))
      .toBeVisible();
  });

  it("restarts Gemini runtimes from both the collapsed menu and expanded account header", async () => {
    const base = createBaseServerConfig();
    const defaultGeminiId = ProviderInstanceId.make("gemini");
    const customGeminiId = ProviderInstanceId.make("gemini_work");
    const config: ServerConfig = {
      ...base,
      providers: [
        {
          instanceId: defaultGeminiId,
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          installed: true,
          version: "1.5.16",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-05-04T10:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
        {
          instanceId: customGeminiId,
          driver: ProviderDriverKind.make("gemini"),
          displayName: "Gemini Work",
          enabled: true,
          installed: true,
          version: "1.5.16",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-05-04T10:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ],
      settings: {
        ...base.settings,
        providerInstances: {
          ...base.settings.providerInstances,
          [defaultGeminiId]: {
            driver: ProviderDriverKind.make("gemini"),
            enabled: true,
          },
          [customGeminiId]: {
            driver: ProviderDriverKind.make("gemini"),
            displayName: "Gemini Work",
            enabled: true,
            nativeHomeMode: "private",
          },
        },
      },
    };
    installProviderAccountSettings(config);
    const confirm = vi
      .fn<LocalApi["dialogs"]["confirm"]>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true);
    const restartProviderRuntime = vi
      .fn<LocalApi["server"]["restartProviderRuntime"]>()
      .mockResolvedValueOnce({
        instanceId: defaultGeminiId,
        provider: ProviderDriverKind.make("gemini"),
        stoppedSessionCount: 1,
        providers: config.providers,
      })
      .mockResolvedValueOnce({
        instanceId: customGeminiId,
        provider: ProviderDriverKind.make("gemini"),
        stoppedSessionCount: 0,
        providers: config.providers,
      });
    window.nativeApi!.dialogs = { confirm } as unknown as LocalApi["dialogs"];
    window.nativeApi!.server.restartProviderRuntime = restartProviderRuntime;

    const toast = vi.spyOn(toastManager, "add");
    try {
      mounted = await render(
        <AppAtomRegistryProvider>
          <ProviderSettingsPanelWithQuery />
        </AppAtomRegistryProvider>,
      );

      await page.getByRole("button", { name: "More actions for Gemini", exact: true }).click();
      await page.getByRole("menuitem", { name: "Restart Gemini runtime", exact: true }).click();
      await vi.waitFor(() => {
        expect(confirm).toHaveBeenCalledTimes(1);
      });
      expect(confirm).toHaveBeenNthCalledWith(
        1,
        "Restart Gemini? Running turns may be interrupted.",
      );
      expect(restartProviderRuntime).not.toHaveBeenCalled();

      await page.getByRole("button", { name: "More actions for Gemini", exact: true }).click();
      await page.getByRole("menuitem", { name: "Restart Gemini runtime", exact: true }).click();
      await vi.waitFor(() => {
        expect(restartProviderRuntime).toHaveBeenCalledTimes(1);
      });
      expect(confirm).toHaveBeenNthCalledWith(
        2,
        "Restart Gemini? Running turns may be interrupted.",
      );
      expect(restartProviderRuntime).toHaveBeenNthCalledWith(1, {
        instanceId: defaultGeminiId,
      });
      await vi.waitFor(() => {
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "success",
            title: "Gemini restarted",
          }),
        );
      });

      await page.getByRole("button", { name: "Open Gemini Work settings", exact: true }).click();
      const inlineRestartButton = page.getByRole("button", {
        name: "Restart Gemini Work runtime",
        exact: true,
      });
      await expect.element(inlineRestartButton).toBeVisible();
      await inlineRestartButton.click();

      await vi.waitFor(() => {
        expect(restartProviderRuntime).toHaveBeenCalledTimes(2);
      });
      expect(confirm).toHaveBeenNthCalledWith(
        3,
        "Restart Gemini Work? Running turns may be interrupted.",
      );
      expect(restartProviderRuntime).toHaveBeenNthCalledWith(2, {
        instanceId: customGeminiId,
      });
      await vi.waitFor(() => {
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "success",
            title: "Gemini Work restarted",
          }),
        );
      });
    } finally {
      toast.mockRestore();
    }
  });

  it.each(["", "invalid id", "codex", "axiom"])(
    "shows the invalid account ID %j before saving",
    async (invalidId) => {
      const updateSettings = installProviderAccountSettings(createBaseServerConfig());
      mounted = await render(
        <AppAtomRegistryProvider>
          <ProviderSettingsPanelWithQuery />
        </AppAtomRegistryProvider>,
      );
      await page.getByRole("button", { name: "Add account", exact: true }).click();
      await page.getByRole("radio", { name: "Axiom", exact: true }).click();
      await page.getByRole("button", { name: /^Advanced/ }).click();
      const input = page.getByRole("textbox", { name: /^Instance ID/ });
      await input.fill(invalidId);
      await page.getByRole("button", { name: "Add account", exact: true }).click();
      await expect.element(page.getByRole("alert")).toBeVisible();
      await expect.element(input).toHaveFocus();
      await expect.element(input).toHaveAttribute("aria-invalid", "true");
      expect(updateSettings).not.toHaveBeenCalled();
    },
  );

  it("reopens Advanced and focuses an account ID that became unavailable", async () => {
    const config = createBaseServerConfig();
    const updateSettings = installProviderAccountSettings(config);
    mounted = await render(
      <AppAtomRegistryProvider>
        <ProviderSettingsPanelWithQuery />
      </AppAtomRegistryProvider>,
    );
    await page.getByRole("button", { name: "Add account", exact: true }).click();
    await page.getByRole("radio", { name: "Axiom", exact: true }).click();
    await page.getByRole("button", { name: /^Advanced/ }).click();
    await page.getByRole("textbox", { name: /^Instance ID/ }).fill("axiom_custom");
    await page.getByLabelText(/Display name/).fill("Work Axiom");
    await expect
      .element(page.getByRole("textbox", { name: /^Instance ID/ }))
      .toHaveValue("axiom_custom");
    await page.getByRole("button", { name: "Advanced", exact: true }).click();
    const concurrentAccount = { driver: ProviderDriverKind.make("axiom"), enabled: true };
    setServerConfigSnapshot({
      ...config,
      settings: {
        ...config.settings,
        providerInstances: {
          ...config.settings.providerInstances,
          [ProviderInstanceId.make("axiom_custom")]: concurrentAccount,
        },
      },
    });
    await page.getByRole("button", { name: "Add account", exact: true }).click();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("An instance named 'axiom_custom' already exists.");
    await expect.element(page.getByRole("textbox", { name: /^Instance ID/ })).toHaveFocus();
    expect(updateSettings).not.toHaveBeenCalled();
    await page.getByRole("textbox", { name: /^Instance ID/ }).fill("axiom_work");
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
    await page.getByRole("button", { name: "Add account", exact: true }).click();
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({
      providerInstances: {
        ...config.settings.providerInstances,
        axiom_custom: concurrentAccount,
        axiom_work: { ...concurrentAccount, displayName: "Work Axiom" },
      },
    });
  });

  it("shows the default Axiom account and preserves other accounts through disabling and reset", async () => {
    const base = createBaseServerConfig();
    const targetId = ProviderInstanceId.make("axiom");
    const customId = ProviderInstanceId.make("axiom_custom");
    const targetModelPreferences = {
      hiddenModels: ["target-hidden"],
      modelOrder: ["target-first"],
    };
    const otherModelPreferences = { hiddenModels: ["other-hidden"], modelOrder: ["other-first"] };
    const targetFavorite = { provider: targetId, model: "target-favorite" };
    const otherFavorite = { provider: customId, model: "other-favorite" };
    const custom = {
      driver: ProviderDriverKind.make("axiom"),
      enabled: false,
      displayName: "Other account",
    };
    const config = {
      ...base,
      settings: {
        ...base.settings,
        providerInstances: { ...base.settings.providerInstances, [customId]: custom },
      },
      clientSettings: {
        ...base.clientSettings,
        providerModelPreferences: {
          [targetId]: targetModelPreferences,
          [customId]: otherModelPreferences,
        },
        favorites: [targetFavorite, otherFavorite],
      },
    };
    const updateClientSettings = createClientSettingsUpdater(config.clientSettings);
    const updateSettings = installProviderAccountSettings(config, updateClientSettings);
    mounted = await render(
      <AppAtomRegistryProvider>
        <ProviderSettingsPanelWithQuery />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(page.getByRole("switch", { name: "Enable Axiom", exact: true }))
      .toBeChecked();
    await page.getByRole("button", { name: "More actions for Axiom", exact: true }).click();
    await expect
      .element(page.getByRole("menuitem", { name: "Delete provider instance axiom", exact: true }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await page.getByRole("switch", { name: "Enable Axiom", exact: true }).click();
    expect(updateSettings.mock.calls[0]?.[0].providerInstances).toEqual({
      axiom: { driver: "axiom", enabled: false },
      [customId]: custom,
    });
    await expect
      .element(page.getByRole("switch", { name: "Enable Axiom", exact: true }))
      .not.toBeChecked();
    expect(updateClientSettings).not.toHaveBeenCalled();
    await page
      .getByRole("button", { name: "Reset Axiom provider settings to default", exact: true })
      .click();
    await expect
      .element(page.getByRole("switch", { name: "Enable Axiom", exact: true }))
      .toBeChecked();
    expect(updateSettings).toHaveBeenCalledTimes(2);
    expect(updateSettings.mock.calls[1]?.[0].providerInstances).toEqual({ [customId]: custom });
    expect(updateSettings.mock.calls.every(([patch]) => !("providers" in patch))).toBe(true);
    expect(getServerConfig()?.settings.providerInstances[customId]).toEqual(custom);
    const expectedClientPatch = {
      providerModelPreferences: { [customId]: otherModelPreferences },
      favorites: [otherFavorite],
    };
    const expectedFullClientSettings = { ...config.clientSettings, ...expectedClientPatch };
    expect(updateClientSettings).toHaveBeenCalledExactlyOnceWith(expectedClientPatch);
    await expect(updateClientSettings.mock.results[0]!.value).resolves.toEqual(
      expectedFullClientSettings,
    );
    expect(getServerConfig()?.clientSettings).toEqual(expectedFullClientSettings);
  });

  it.each(["axiom_2", "axiom_personal"])(
    "adds and manages an Axiom account %s without legacy provider defaults",
    async (instanceId) => {
      const base = createBaseServerConfig();
      const targetId = ProviderInstanceId.make(instanceId);
      const otherId = ProviderInstanceId.make("codex");
      const targetModelPreferences = {
        hiddenModels: ["target-hidden"],
        modelOrder: ["target-first"],
      };
      const otherModelPreferences = { hiddenModels: ["other-hidden"], modelOrder: ["other-first"] };
      const targetFavorite = { provider: targetId, model: "target-favorite" };
      const otherFavorite = { provider: otherId, model: "other-favorite" };
      const config = {
        ...base,
        clientSettings: {
          ...base.clientSettings,
          providerModelPreferences: {
            [targetId]: targetModelPreferences,
            [otherId]: otherModelPreferences,
          },
          favorites: [targetFavorite, otherFavorite],
        },
      };
      const codexInstance = { driver: ProviderDriverKind.make("codex"), enabled: true };
      const updateClientSettings = createClientSettingsUpdater(config.clientSettings);
      const updateSettings = vi.fn<LocalApi["server"]["updateSettings"]>().mockResolvedValue({
        ...config.settings,
        providerInstances: config.settings.providerInstances,
      });
      window.nativeApi = {
        persistence: {
          getClientSettings: vi.fn().mockResolvedValue(null),
          setClientSettings: vi.fn().mockResolvedValue(undefined),
        },
        server: { updateSettings, updateClientSettings },
      } as unknown as LocalApi;
      setServerConfigSnapshot({
        ...config,
        settings: {
          ...config.settings,
          providerInstances: {
            ...config.settings.providerInstances,
            [ProviderInstanceId.make("codex")]: codexInstance,
          },
        },
      });

      mounted = await render(
        <AppAtomRegistryProvider>
          <ProviderSettingsPanelWithQuery />
        </AppAtomRegistryProvider>,
      );

      await expect.element(page.getByRole("heading", { name: "Axiom", exact: true })).toBeVisible();
      expect(updateSettings).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "Add account", exact: true }).click();
      await page.getByRole("radio", { name: "Axiom", exact: true }).click();
      await page.getByLabelText(/Display name/).fill("Personal Axiom");
      const advanced = page.getByRole("button", { name: /^Advanced/ });
      await advanced.click();
      await page.getByRole("textbox", { name: /^Instance ID/ }).fill(instanceId);
      const binaryPath = page.getByLabelText("Binary path");
      await binaryPath.fill("axiomcli");
      // The submit row moves as Advanced expands. Close it and observe the panel
      // unmount before the single native click. The saved patch below also proves
      // the account keeps both advanced values when those fields are collapsed.
      await advanced.click();
      await expect.element(binaryPath).not.toBeInTheDocument();
      await page.getByRole("button", { name: "Add account", exact: true }).click();

      const axiomInstance = {
        driver: ProviderDriverKind.make("axiom"),
        enabled: true,
        displayName: "Personal Axiom",
        config: { binaryPath: "axiomcli" },
      };
      await expect
        .element(page.getByRole("heading", { name: "Personal Axiom", exact: true }))
        .toBeVisible();
      expect(updateSettings).toHaveBeenNthCalledWith(1, {
        providerInstances: {
          ...config.settings.providerInstances,
          codex: codexInstance,
          [instanceId]: axiomInstance,
        },
      });
      await page.getByRole("button", { name: "Open Personal Axiom settings", exact: true }).click();
      await expect
        .element(page.getByRole("heading", { name: "Personal Axiom settings", exact: true }))
        .toBeVisible();
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      await page.getByRole("tab", { name: "Advanced", exact: true }).click();
      await expect.element(page.getByLabelText("Binary path")).toHaveValue("axiomcli");
      await page.getByRole("button", { name: "Back to accounts", exact: true }).click();
      await expect.element(page.getByRole("heading", { name: "Axiom", exact: true })).toBeVisible();
      await expect
        .element(
          page.getByRole("button", {
            name: "Reset Axiom provider settings to default",
            exact: true,
          }),
        )
        .not.toBeInTheDocument();

      await page.getByRole("switch", { name: "Enable Personal Axiom", exact: true }).click();
      expect(updateSettings).toHaveBeenNthCalledWith(2, {
        providerInstances: {
          ...config.settings.providerInstances,
          codex: codexInstance,
          [instanceId]: { ...axiomInstance, enabled: false },
        },
      });
      expect(updateClientSettings).not.toHaveBeenCalled();
      await page
        .getByRole("button", { name: "More actions for Personal Axiom", exact: true })
        .click();
      await page
        .getByRole("menuitem", { name: `Delete provider instance ${instanceId}`, exact: true })
        .click();
      await expect
        .element(page.getByRole("heading", { name: "Personal Axiom", exact: true }))
        .not.toBeInTheDocument();
      expect(updateSettings).toHaveBeenCalledTimes(3);
      expect(updateSettings.mock.calls[2]?.[0].providerInstances).toEqual({
        ...config.settings.providerInstances,
        codex: codexInstance,
      });
      expect(updateSettings.mock.calls.every(([patch]) => !("providers" in patch))).toBe(true);
      expect(getServerConfig()?.settings.providers).toEqual(config.settings.providers);
      const expectedClientPatch = {
        providerModelPreferences: { [otherId]: otherModelPreferences },
        favorites: [otherFavorite],
      };
      const expectedFullClientSettings = { ...config.clientSettings, ...expectedClientPatch };
      expect(updateClientSettings).toHaveBeenCalledExactlyOnceWith(expectedClientPatch);
      await expect(updateClientSettings.mock.results[0]!.value).resolves.toEqual(
        expectedFullClientSettings,
      );
      expect(getServerConfig()?.clientSettings).toEqual(expectedFullClientSettings);
    },
  );

  it("runs one-click provider updates from the provider card", async () => {
    const updateProvider = vi.fn<LocalApi["server"]["updateProvider"]>().mockResolvedValue({
      providers: [createOutdatedProvider("codex")],
    });
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        setClientSettings: vi.fn().mockResolvedValue(undefined),
      },
      server: {
        updateProvider,
      },
    } as unknown as LocalApi;

    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [createOutdatedProvider("codex")],
    });

    mounted = await render(
      <AppAtomRegistryProvider>
        <ProviderSettingsPanelWithQuery />
      </AppAtomRegistryProvider>,
    );

    await page.getByRole("button", { name: "Update available — view details" }).click();
    await expect.element(page.getByRole("button", { name: "Update now" })).toBeInTheDocument();
    await page.getByRole("button", { name: "Update now" }).click();

    expect(updateProvider).toHaveBeenCalledWith({
      provider: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex"),
    });
  });

  it("shows every Codex quota bucket and keeps reset availability below the reset schedule", async () => {
    const codexProvider: ServerProvider = {
      ...createOutdatedProvider("codex"),
      accountRateLimits: {
        checkedAt: "2026-07-27T00:00:00.000Z",
        rateLimits: {
          limitId: "codex",
          primary: {
            usedPercent: 25,
            windowDurationMins: 300,
            resetsAt: 1_784_944_800,
          },
          secondary: {
            usedPercent: 50,
            windowDurationMins: 10_080,
            resetsAt: 1_785_549_600,
          },
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_784_944_800 },
            secondary: { usedPercent: 50, windowDurationMins: 10_080, resetsAt: 1_785_549_600 },
          },
          additional: {
            limitName: "Additional quota",
            credits: { hasCredits: false, unlimited: false, balance: "0" },
            individualLimit: {
              used: "10",
              limit: "10",
              remainingPercent: 0,
              resetsAt: 1_785_549_600,
            },
            rateLimitReachedType: "workspace_member_usage_limit_reached",
          },
        },
        rateLimitResetCredits: {
          availableCount: 2,
          credits: null,
        },
      },
    };
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [codexProvider],
    });

    mounted = await render(
      <AppAtomRegistryProvider>
        <ProviderSettingsPanelWithQuery />
      </AppAtomRegistryProvider>,
    );

    await expect
      .element(page.getByText("Usage limit resets available: 2", { exact: true }))
      .toBeInTheDocument();
    await expect.element(page.getByText("Additional quota", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Credits: 0 available", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("Credit balance:", { exact: false }))
      .not.toBeInTheDocument();
    // Amount, remaining share and reset share one row for the one limit.
    await expect
      .element(page.getByText("Individual spend limit: 10 used of 10 (0% left)"))
      .toBeVisible();
    await expect
      .element(page.getByText("Limit reached: Workspace member usage limit reached"))
      .toBeVisible();
    expect(document.querySelectorAll('[data-account-quota-bucket="codex"]')).toHaveLength(1);
    await vi.waitFor(() => {
      const lines = Array.from(document.querySelectorAll<HTMLParagraphElement>("p"));
      const availabilityIndex = lines.findIndex(
        (line) => line.textContent === "Usage limit resets available: 2",
      );
      const resetScheduleIndex = lines.findIndex((line) => line.textContent?.includes("7d reset:"));

      expect(availabilityIndex).toBeGreaterThanOrEqual(0);
      expect(resetScheduleIndex).toBeGreaterThanOrEqual(0);
      expect(availabilityIndex).toBeGreaterThan(resetScheduleIndex);
      const availability = lines[availabilityIndex]!;
      expect(availability.parentElement?.lastElementChild).toBe(availability);
    });
  });

  it("keeps long provider update commands inside the fixed-width popover", async () => {
    const longUpdateCommand =
      "npm install -g @anthropic-ai/claude-code@latest --registry=https://registry.npmjs.org --cache=/tmp/t3code-provider-update-cache";

    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [createOutdatedProvider("codex", longUpdateCommand)],
    });

    mounted = await render(
      <AppAtomRegistryProvider>
        <ProviderSettingsPanelWithQuery />
      </AppAtomRegistryProvider>,
    );

    await page.getByRole("button", { name: "Update available — view details" }).click();
    await expect.element(page.getByText(longUpdateCommand)).toBeInTheDocument();

    await vi.waitFor(() => {
      const popup = document.querySelector<HTMLElement>('[data-slot="popover-popup"]');
      const commandCode = Array.from(document.querySelectorAll<HTMLElement>("code")).find(
        (element) => element.textContent === longUpdateCommand,
      );
      const scrollViewport = commandCode?.closest<HTMLElement>(
        '[data-slot="scroll-area-viewport"]',
      );

      expect(popup).toBeTruthy();
      expect(commandCode).toBeTruthy();
      expect(scrollViewport).toBeTruthy();

      const popupRect = popup!.getBoundingClientRect();
      const viewportRect = scrollViewport!.getBoundingClientRect();

      expect(popupRect.width).toBeGreaterThan(300);
      expect(popupRect.width).toBeLessThanOrEqual(337);
      expect(viewportRect.right).toBeLessThanOrEqual(popupRect.right + 0.5);
      expect(scrollViewport!.scrollWidth).toBeGreaterThan(scrollViewport!.clientWidth);
    });
  });
});

describe("SourceControlSettingsPanel discovery states", () => {
  let mounted:
    | (Awaited<ReturnType<typeof render>> & {
        cleanup?: () => Promise<void>;
        unmount?: () => Promise<void>;
      })
    | null = null;

  beforeEach(async () => {
    resetAppAtomRegistryForTests();
    await __resetLocalApiForTests();
    document.body.innerHTML = "";
  });

  afterEach(async () => {
    if (mounted) {
      const teardown = mounted.cleanup ?? mounted.unmount;
      await teardown?.call(mounted).catch(() => {});
    }
    mounted = null;
    Reflect.deleteProperty(window, "nativeApi");
    document.body.innerHTML = "";
    await __resetLocalApiForTests();
    resetAppAtomRegistryForTests();
  });

  function setSourceControlDiscoveryStub(
    discoverSourceControl: () => Promise<SourceControlDiscoveryResult>,
  ) {
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        setClientSettings: vi.fn().mockResolvedValue(undefined),
      },
      server: {
        discoverSourceControl,
      },
    } as unknown as LocalApi;
  }

  it("shows skeleton sections while the first source control scan is pending", async () => {
    let finishDiscovery!: (result: SourceControlDiscoveryResult) => void;
    const pendingDiscovery = new Promise<SourceControlDiscoveryResult>((resolve) => {
      finishDiscovery = resolve;
    });
    setSourceControlDiscoveryStub(() => pendingDiscovery);

    mounted = await render(
      <AppAtomRegistryProvider>
        <SourceControlSettingsPanel />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("Version control", { exact: true })).toBeInTheDocument();
    await expect
      .element(page.getByText("Source control providers", { exact: true }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Rescan server environment" }))
      .toBeDisabled();
    await expect.element(page.getByText("Nothing detected yet")).not.toBeInTheDocument();

    finishDiscovery({ versionControlSystems: [], sourceControlProviders: [] });
    await expect.element(page.getByText("Nothing detected yet")).toBeInTheDocument();
  });

  it("uses the shared empty state when discovery completes without tools", async () => {
    setSourceControlDiscoveryStub(async () => ({
      versionControlSystems: [],
      sourceControlProviders: [],
    }));

    mounted = await render(
      <AppAtomRegistryProvider>
        <SourceControlSettingsPanel />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("Nothing detected yet")).toBeInTheDocument();
    await expect
      .element(page.getByText("Install Git on the server, then rescan."))
      .toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Scan" })).toBeInTheDocument();
  });

  it("keeps discovered rows instead of showing the empty state", async () => {
    setSourceControlDiscoveryStub(async () => ({
      versionControlSystems: [
        {
          kind: "git",
          label: "Git",
          executable: "git",
          status: "available",
          version: Option.some("git version 2.50.0"),
          installHint: "Install Git.",
          detail: Option.none(),
        },
      ],
      sourceControlProviders: [],
    }));

    mounted = await render(
      <AppAtomRegistryProvider>
        <SourceControlSettingsPanel />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByRole("switch", { name: "Git availability" })).toBeDisabled();
    await expect.element(page.getByText("Nothing detected yet")).not.toBeInTheDocument();
  });

  it("does not rescan on remount while the discovery atom is fresh", async () => {
    let calls = 0;
    setSourceControlDiscoveryStub(async () => {
      calls += 1;
      return {
        versionControlSystems: [
          {
            kind: "git",
            label: "Git",
            executable: "git",
            status: "available",
            version: Option.some("git version 2.50.0"),
            installHint: "Install Git.",
            detail: Option.none(),
          },
        ],
        sourceControlProviders: [],
      };
    });

    mounted = await render(
      <AppAtomRegistryProvider>
        <SourceControlSettingsPanel />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByRole("switch", { name: "Git availability" })).toBeDisabled();
    expect(calls).toBe(1);

    const teardown = mounted.cleanup ?? mounted.unmount;
    await teardown?.call(mounted).catch(() => {});
    mounted = null;
    document.body.innerHTML = "";

    mounted = await render(
      <AppAtomRegistryProvider>
        <SourceControlSettingsPanel />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByRole("switch", { name: "Git availability" })).toBeDisabled();
    expect(calls).toBe(1);
  });
});
