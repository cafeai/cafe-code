import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ClientSettings,
  type LocalApi,
  type ServerConfig,
  type ServerProvider,
  type ServerSettings,
} from "@cafecode/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

const remoteConnectionState = vi.hoisted(() => ({
  environmentId: null as EnvironmentId | null,
  updateSettings: vi.fn<LocalApi["server"]["updateSettings"]>(),
  updateClientSettings: vi.fn<LocalApi["server"]["updateClientSettings"]>(),
}));

vi.mock("../environments/runtime/service", () => ({
  getPrimaryEnvironmentConnection: () => {
    throw new Error("Unexpected primary connection access in test");
  },
  resetEnvironmentServiceForTests: async () => undefined,
  readEnvironmentConnection: (environmentId: EnvironmentId) =>
    environmentId === remoteConnectionState.environmentId
      ? {
          client: {
            server: {
              updateSettings: remoteConnectionState.updateSettings,
              updateClientSettings: remoteConnectionState.updateClientSettings,
              getRuntimeLayerDiagnostics: vi.fn(),
            },
          },
        }
      : undefined,
}));

import { toastManager } from "../components/ui/toast";
import { writePrimaryEnvironmentDescriptor } from "../environments/primary";
import {
  resetSavedEnvironmentRegistryStoreForTests,
  resetSavedEnvironmentRuntimeStoreForTests,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime/catalog";
import {
  resetWorkspaceEnvironmentForTests,
  selectWorkspaceEnvironment,
} from "../environments/workspace";
import { __resetLocalApiForTests } from "../localApi";
import {
  applyClientSettingsUpdated,
  applyProvidersUpdated,
  applySettingsUpdated,
  getServerConfig,
  setServerConfigSnapshot,
} from "../rpc/serverState";
import { __resetClientSettingsPersistenceForTests, useUpdateSettings } from "./useSettings";

const PRIMARY_ENV_ID = EnvironmentId.make("env-primary");
const REMOTE_ENV_ID = EnvironmentId.make("env-remote");
const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");

const EXPECTED_TOAST = {
  type: "error",
  title: "Settings were not saved",
  description: "Check the selected server connection and owner access before trying again.",
};

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function createServerConfig(
  environmentId: EnvironmentId,
  overrides?: {
    readonly settings?: Partial<ServerSettings>;
    readonly clientSettings?: Partial<ClientSettings>;
    readonly providerDataProfiles?: ServerConfig["providerDataProfiles"];
  },
): ServerConfig {
  const provider: ServerProvider = {
    instanceId: CODEX_INSTANCE_ID,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "0.116.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };

  return {
    environment: {
      environmentId,
      label: environmentId === PRIMARY_ENV_ID ? "Primary" : "Remote",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0-test",
      capabilities: {
        repositoryIdentity: true,
      },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie", "bearer-session-token"],
      sessionCookieName: "t3_session",
    },
    cwd: "/tmp/workspace",
    keybindingsConfigPath: "/tmp/workspace/keybindings.json",
    systemPromptPath: "/tmp/workspace/system-prompt.md",
    keybindings: [],
    issues: [],
    providers: [provider],
    availableEditors: ["cursor"],
    observability: {
      logsDirectoryPath: "/tmp/workspace/logs",
      localTracingEnabled: true,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      ...overrides?.settings,
    },
    clientSettings: {
      ...DEFAULT_CLIENT_SETTINGS,
      ...overrides?.clientSettings,
    },
    ...(overrides && "providerDataProfiles" in overrides
      ? { providerDataProfiles: overrides.providerDataProfiles }
      : {}),
  };
}

function readUpdateSettings(options?: { readonly environmentId: EnvironmentId | null }) {
  const capture = vi.fn<(write: ReturnType<typeof useUpdateSettings>["updateSettings"]) => void>();
  function Probe() {
    capture(useUpdateSettings(options).updateSettings);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  const update = capture.mock.calls.at(-1)?.[0];
  if (!update) throw new Error("The settings probe did not render");
  return update;
}

function installPrimaryNativeApi(overrides?: {
  readonly updateSettings?: LocalApi["server"]["updateSettings"];
  readonly updateClientSettings?: LocalApi["server"]["updateClientSettings"];
}) {
  const updateSettings =
    overrides?.updateSettings ??
    vi.fn<LocalApi["server"]["updateSettings"]>().mockResolvedValue(DEFAULT_SERVER_SETTINGS);
  const updateClientSettings =
    overrides?.updateClientSettings ??
    vi.fn<LocalApi["server"]["updateClientSettings"]>().mockResolvedValue(DEFAULT_CLIENT_SETTINGS);
  vi.stubGlobal("window", {
    nativeApi: {
      server: {
        updateSettings,
        updateClientSettings,
      },
    } as unknown as LocalApi,
  });
  return { updateSettings, updateClientSettings };
}

describe("useUpdateSettings primary rollback (S23-009)", () => {
  let errorLog: MockInstance<typeof console.error>;
  let toastAdd: MockInstance<typeof toastManager.add>;

  beforeEach(async () => {
    await __resetLocalApiForTests();
    __resetClientSettingsPersistenceForTests();
    resetWorkspaceEnvironmentForTests();
    resetSavedEnvironmentRegistryStoreForTests();
    resetSavedEnvironmentRuntimeStoreForTests();
    remoteConnectionState.environmentId = null;
    remoteConnectionState.updateSettings.mockReset();
    remoteConnectionState.updateClientSettings.mockReset();
    writePrimaryEnvironmentDescriptor(createServerConfig(PRIMARY_ENV_ID).environment);
    selectWorkspaceEnvironment(PRIMARY_ENV_ID);
    errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    toastAdd = vi.spyOn(toastManager, "add").mockImplementation(() => "toast-id");
  });

  afterEach(async () => {
    errorLog.mockRestore();
    toastAdd.mockRestore();
    vi.unstubAllGlobals();
    await __resetLocalApiForTests();
    __resetClientSettingsPersistenceForTests();
    resetWorkspaceEnvironmentForTests();
  });

  it("rolls back failed primary serverSettings write, restores providerDataProfiles, logs, and notifies via translated toast", async () => {
    const initialProfiles: ServerConfig["providerDataProfiles"] = {
      [CODEX_INSTANCE_ID]: { scope: "profile-local", nativeHome: "/tmp/codex-home" },
    };
    setServerConfigSnapshot(
      createServerConfig(PRIMARY_ENV_ID, {
        settings: { usageStatsEnabled: true },
        providerDataProfiles: initialProfiles,
      }),
    );

    const request = createDeferred<ServerSettings>();
    installPrimaryNativeApi({
      updateSettings: vi.fn(() => request.promise),
    });

    const updateSettings = readUpdateSettings();
    updateSettings({ usageStatsEnabled: false });

    expect(getServerConfig()?.settings.usageStatsEnabled).toBe(false);
    expect(getServerConfig()?.providerDataProfiles).toBeUndefined();

    const failure = new Error("server disk full");
    request.reject(failure);
    await flushMicrotasks();

    expect(getServerConfig()?.settings.usageStatsEnabled).toBe(true);
    expect(getServerConfig()?.providerDataProfiles).toEqual(initialProfiles);
    expect(errorLog).toHaveBeenCalledExactlyOnceWith(
      "[CLIENT_SETTINGS] server update failed",
      failure,
    );
    expect(toastAdd).toHaveBeenCalledExactlyOnceWith(EXPECTED_TOAST);
  });

  it("sends a secret's previous name once and keeps it out of the local copy", () => {
    setServerConfigSnapshot(createServerConfig(PRIMARY_ENV_ID));
    const request = vi.fn<LocalApi["server"]["updateSettings"]>(
      () => new Promise<ServerSettings>(() => {}),
    );
    installPrimaryNativeApi({ updateSettings: request });
    const renamed = { name: "NEW_KEY", value: "", sensitive: true, valueRedacted: true };
    const providerInstances = {
      [CODEX_INSTANCE_ID]: {
        driver: ProviderDriverKind.make("codex"),
        environment: [{ ...renamed, previousName: "OLD_KEY" }],
      },
    };

    readUpdateSettings()({ providerInstances });

    expect(request).toHaveBeenCalledExactlyOnceWith({ providerInstances });
    // The next save is built from this copy while the first is still pending.
    expect(getServerConfig()?.settings.providerInstances[CODEX_INSTANCE_ID]?.environment).toEqual([
      renamed,
    ]);
  });

  it("rolls back failed primary clientSettings write, logs, and notifies via translated toast", async () => {
    setServerConfigSnapshot(
      createServerConfig(PRIMARY_ENV_ID, {
        clientSettings: { sidebarImageSource: "auto" },
      }),
    );

    const request = createDeferred<ClientSettings>();
    installPrimaryNativeApi({
      updateClientSettings: vi.fn(() => request.promise),
    });

    const updateSettings = readUpdateSettings();
    updateSettings({ sidebarImageSource: "match" });

    expect(getServerConfig()?.clientSettings.sidebarImageSource).toBe("match");

    const failure = new Error("owner access required");
    request.reject(failure);
    await flushMicrotasks();

    expect(getServerConfig()?.clientSettings.sidebarImageSource).toBe("auto");
    expect(errorLog).toHaveBeenCalledExactlyOnceWith(
      "[CLIENT_SETTINGS] client update failed",
      failure,
    );
    expect(toastAdd).toHaveBeenCalledExactlyOnceWith(EXPECTED_TOAST);
  });

  it("handles synchronous ensureLocalApi and RPC throws without leaving optimistic primary changes stuck", async () => {
    const initialProfiles: ServerConfig["providerDataProfiles"] = {
      [CODEX_INSTANCE_ID]: { scope: "shared" },
    };
    setServerConfigSnapshot(
      createServerConfig(PRIMARY_ENV_ID, {
        settings: { usageStatsEnabled: true, mcpEnabled: true },
        clientSettings: { sidebarImageSource: "auto", brandWordmarkPrefix: "Cafe" },
        providerDataProfiles: initialProfiles,
      }),
    );

    // 1. Synchronous ensureLocalApi() failure (window unavailable).
    const updateSettings = readUpdateSettings();
    updateSettings({ usageStatsEnabled: false, sidebarImageSource: "match" });

    expect(getServerConfig()?.settings.usageStatsEnabled).toBe(true);
    expect(getServerConfig()?.providerDataProfiles).toEqual(initialProfiles);
    expect(getServerConfig()?.clientSettings.sidebarImageSource).toBe("auto");
    expect(errorLog).toHaveBeenCalledTimes(2);
    expect(toastAdd).toHaveBeenCalledTimes(2);
    expect(toastAdd).toHaveBeenNthCalledWith(1, EXPECTED_TOAST);
    expect(toastAdd).toHaveBeenNthCalledWith(2, EXPECTED_TOAST);

    // 2. Synchronous RPC throw while an earlier primary write is still pending.
    errorLog.mockClear();
    toastAdd.mockClear();

    const firstServer = createDeferred<ServerSettings>();
    const syncServerError = new Error("sync server throw");
    const updateServerMock = vi
      .fn<LocalApi["server"]["updateSettings"]>()
      .mockImplementationOnce(() => firstServer.promise)
      .mockImplementationOnce(() => {
        throw syncServerError;
      });
    const firstClient = createDeferred<ClientSettings>();
    const syncClientError = new Error("sync client throw");
    const updateClientMock = vi
      .fn<LocalApi["server"]["updateClientSettings"]>()
      .mockImplementationOnce(() => firstClient.promise)
      .mockImplementationOnce(() => {
        throw syncClientError;
      });
    installPrimaryNativeApi({
      updateSettings: updateServerMock,
      updateClientSettings: updateClientMock,
    });

    updateSettings({ usageStatsEnabled: false, sidebarImageSource: "match" });
    updateSettings({ mcpEnabled: false, brandWordmarkPrefix: "Broken" });

    // Only the synchronously throwing second writes are reverted; first writes remain pending.
    expect(getServerConfig()?.settings.usageStatsEnabled).toBe(false);
    expect(getServerConfig()?.settings.mcpEnabled).toBe(true);
    expect(getServerConfig()?.providerDataProfiles).toBeUndefined();
    expect(getServerConfig()?.clientSettings.sidebarImageSource).toBe("match");
    expect(getServerConfig()?.clientSettings.brandWordmarkPrefix).toBe("Cafe");
    expect(errorLog).toHaveBeenCalledWith(
      "[CLIENT_SETTINGS] server update failed",
      syncServerError,
    );
    expect(errorLog).toHaveBeenCalledWith(
      "[CLIENT_SETTINGS] client update failed",
      syncClientError,
    );
    expect(toastAdd).toHaveBeenCalledTimes(2);

    // When the first writes also reject, original state (including providerDataProfiles) restores.
    firstServer.reject(new Error("first server failed"));
    firstClient.reject(new Error("first client failed"));
    await flushMicrotasks();

    expect(getServerConfig()?.settings.usageStatsEnabled).toBe(true);
    expect(getServerConfig()?.settings.mcpEnabled).toBe(true);
    expect(getServerConfig()?.providerDataProfiles).toEqual(initialProfiles);
    expect(getServerConfig()?.clientSettings.sidebarImageSource).toBe("auto");
    expect(getServerConfig()?.clientSettings.brandWordmarkPrefix).toBe("Cafe");
  });

  it("handles out-of-order success and failure for disjoint primary serverSettings writes", async () => {
    const initialProfiles: ServerConfig["providerDataProfiles"] = {
      [CODEX_INSTANCE_ID]: { scope: "profile-local", nativeHome: "/tmp/original" },
    };
    setServerConfigSnapshot(
      createServerConfig(PRIMARY_ENV_ID, {
        settings: { usageStatsEnabled: true, mcpEnabled: true },
        providerDataProfiles: initialProfiles,
      }),
    );

    // Case A: W2 succeeds first, then W1 fails -> revert W1 only, preserve W2, do not restore stale profiles.
    const w1 = createDeferred<ServerSettings>();
    const w2 = createDeferred<ServerSettings>();
    const updateServerMock = vi
      .fn<LocalApi["server"]["updateSettings"]>()
      .mockImplementationOnce(() => w1.promise)
      .mockImplementationOnce(() => w2.promise);
    installPrimaryNativeApi({ updateSettings: updateServerMock });

    const updateSettings = readUpdateSettings();
    updateSettings({ usageStatsEnabled: false });
    updateSettings({ mcpEnabled: false });
    expect(getServerConfig()?.settings).toMatchObject({
      usageStatsEnabled: false,
      mcpEnabled: false,
    });

    w2.resolve(DEFAULT_SERVER_SETTINGS);
    await flushMicrotasks();
    w1.reject(new Error("w1 rejected"));
    await flushMicrotasks();

    expect(getServerConfig()?.settings).toMatchObject({
      usageStatsEnabled: true,
      mcpEnabled: false,
    });
    expect(getServerConfig()?.providerDataProfiles).toBeUndefined();
    expect(toastAdd).toHaveBeenCalledExactlyOnceWith(EXPECTED_TOAST);

    // Case B: W3 fails first while W4 is still pending -> revert W3 immediately, preserve W4, then W4 succeeds.
    toastAdd.mockClear();
    const w3 = createDeferred<ServerSettings>();
    const w4 = createDeferred<ServerSettings>();
    updateServerMock
      .mockImplementationOnce(() => w3.promise)
      .mockImplementationOnce(() => w4.promise);

    updateSettings({ usageStatsEnabled: false });
    updateSettings({ enableAssistantStreaming: false });
    w3.reject(new Error("w3 rejected"));
    await flushMicrotasks();

    expect(getServerConfig()?.settings).toMatchObject({
      usageStatsEnabled: true,
      mcpEnabled: false,
      enableAssistantStreaming: false,
    });
    expect(toastAdd).toHaveBeenCalledExactlyOnceWith(EXPECTED_TOAST);

    w4.resolve(DEFAULT_SERVER_SETTINGS);
    await flushMicrotasks();
    expect(getServerConfig()?.settings).toMatchObject({
      usageStatsEnabled: true,
      mcpEnabled: false,
      enableAssistantStreaming: false,
    });
  });

  it("handles out-of-order success and failure for overlapping primary serverSettings keys", async () => {
    const initialProfiles: ServerConfig["providerDataProfiles"] = {
      [CODEX_INSTANCE_ID]: { scope: "shared" },
    };

    // Case A: W2 succeeds first, then W1 fails -> newer W2 value is preserved even across a later W3.
    setServerConfigSnapshot(
      createServerConfig(PRIMARY_ENV_ID, {
        settings: { addProjectBaseDirectory: "/base", mcpEnabled: true },
        providerDataProfiles: initialProfiles,
      }),
    );
    const a1 = createDeferred<ServerSettings>();
    const a2 = createDeferred<ServerSettings>();
    const a3 = createDeferred<ServerSettings>();
    const updateServerMock = vi
      .fn<LocalApi["server"]["updateSettings"]>()
      .mockImplementationOnce(() => a1.promise)
      .mockImplementationOnce(() => a2.promise)
      .mockImplementationOnce(() => a3.promise);
    installPrimaryNativeApi({ updateSettings: updateServerMock });

    const updateSettings = readUpdateSettings();
    updateSettings({ addProjectBaseDirectory: "/first" });
    updateSettings({ addProjectBaseDirectory: "/second" });
    a2.resolve(DEFAULT_SERVER_SETTINGS);
    await flushMicrotasks();

    // A third write before a1 settles must keep a2 ("/second") above a1 ("/first").
    updateSettings({ mcpEnabled: false });
    expect(getServerConfig()?.settings).toMatchObject({
      addProjectBaseDirectory: "/second",
      mcpEnabled: false,
    });

    a1.reject(new Error("a1 failed"));
    await flushMicrotasks();
    expect(getServerConfig()?.settings).toMatchObject({
      addProjectBaseDirectory: "/second",
      mcpEnabled: false,
    });

    a3.reject(new Error("a3 failed"));
    await flushMicrotasks();
    expect(getServerConfig()?.settings).toMatchObject({
      addProjectBaseDirectory: "/second",
      mcpEnabled: true,
    });
    expect(toastAdd).toHaveBeenCalledTimes(2);

    // Case B: W1 succeeds first, then W2 fails -> rolls back to W1 ("/first"), not "/base".
    toastAdd.mockClear();
    setServerConfigSnapshot(
      createServerConfig(PRIMARY_ENV_ID, {
        settings: { addProjectBaseDirectory: "/base" },
        providerDataProfiles: initialProfiles,
      }),
    );
    const b1 = createDeferred<ServerSettings>();
    const b2 = createDeferred<ServerSettings>();
    updateServerMock
      .mockImplementationOnce(() => b1.promise)
      .mockImplementationOnce(() => b2.promise);

    updateSettings({ addProjectBaseDirectory: "/first" });
    updateSettings({ addProjectBaseDirectory: "/second" });
    b1.resolve(DEFAULT_SERVER_SETTINGS);
    await flushMicrotasks();
    b2.reject(new Error("b2 failed"));
    await flushMicrotasks();

    expect(getServerConfig()?.settings.addProjectBaseDirectory).toBe("/first");
    expect(getServerConfig()?.providerDataProfiles).toBeUndefined();
    expect(toastAdd).toHaveBeenCalledExactlyOnceWith(EXPECTED_TOAST);

    // Case C: W1 fails first while W2 is pending -> W2 stays, then W2 fails -> reverts to "/base" + profiles.
    toastAdd.mockClear();
    setServerConfigSnapshot(
      createServerConfig(PRIMARY_ENV_ID, {
        settings: { addProjectBaseDirectory: "/base" },
        providerDataProfiles: initialProfiles,
      }),
    );
    const c1 = createDeferred<ServerSettings>();
    const c2 = createDeferred<ServerSettings>();
    updateServerMock
      .mockImplementationOnce(() => c1.promise)
      .mockImplementationOnce(() => c2.promise);

    updateSettings({ addProjectBaseDirectory: "/first" });
    updateSettings({ addProjectBaseDirectory: "/second" });
    c1.reject(new Error("c1 failed"));
    await flushMicrotasks();

    expect(getServerConfig()?.settings.addProjectBaseDirectory).toBe("/second");
    expect(getServerConfig()?.providerDataProfiles).toBeUndefined();

    c2.reject(new Error("c2 failed"));
    await flushMicrotasks();

    expect(getServerConfig()?.settings.addProjectBaseDirectory).toBe("/base");
    expect(getServerConfig()?.providerDataProfiles).toEqual(initialProfiles);
    expect(toastAdd).toHaveBeenCalledTimes(2);
  });

  it("handles out-of-order success and failure for primary clientSettings writes", async () => {
    setServerConfigSnapshot(
      createServerConfig(PRIMARY_ENV_ID, {
        clientSettings: {
          brandWordmarkPrefix: "Cafe",
          sidebarImageSource: "auto",
        },
      }),
    );

    const c1 = createDeferred<ClientSettings>();
    const c2 = createDeferred<ClientSettings>();
    const updateClientMock = vi
      .fn<LocalApi["server"]["updateClientSettings"]>()
      .mockImplementationOnce(() => c1.promise)
      .mockImplementationOnce(() => c2.promise);
    installPrimaryNativeApi({ updateClientSettings: updateClientMock });

    const updateSettings = readUpdateSettings();
    updateSettings({ brandWordmarkPrefix: "Alpha" });
    updateSettings({ sidebarImageSource: "match" });

    // c2 succeeds first, then c1 fails -> keep c2, revert c1.
    c2.resolve(DEFAULT_CLIENT_SETTINGS);
    await flushMicrotasks();
    c1.reject(new Error("c1 failed"));
    await flushMicrotasks();

    expect(getServerConfig()?.clientSettings).toMatchObject({
      brandWordmarkPrefix: "Cafe",
      sidebarImageSource: "match",
    });
    expect(toastAdd).toHaveBeenCalledExactlyOnceWith(EXPECTED_TOAST);

    // Same-key: first succeeds, second fails -> restore first's committed value.
    toastAdd.mockClear();
    const c3 = createDeferred<ClientSettings>();
    const c4 = createDeferred<ClientSettings>();
    updateClientMock
      .mockImplementationOnce(() => c3.promise)
      .mockImplementationOnce(() => c4.promise);

    updateSettings({ brandWordmarkPrefix: "Beta" });
    updateSettings({ brandWordmarkPrefix: "Gamma" });
    c3.resolve(DEFAULT_CLIENT_SETTINGS);
    await flushMicrotasks();
    c4.reject(new Error("c4 failed"));
    await flushMicrotasks();

    expect(getServerConfig()?.clientSettings.brandWordmarkPrefix).toBe("Beta");
    expect(toastAdd).toHaveBeenCalledExactlyOnceWith(EXPECTED_TOAST);
  });

  it("preserves authoritative server updates on rejection while keeping ownership across unrelated provider events", async () => {
    const initialProfiles: ServerConfig["providerDataProfiles"] = {
      [CODEX_INSTANCE_ID]: { scope: "shared" },
    };
    const authoritativeProfiles: ServerConfig["providerDataProfiles"] = {
      [CODEX_INSTANCE_ID]: { scope: "profile-local", nativeHome: "/tmp/server-pushed" },
    };
    setServerConfigSnapshot(
      createServerConfig(PRIMARY_ENV_ID, {
        settings: { usageStatsEnabled: true, mcpEnabled: true },
        clientSettings: { brandWordmarkPrefix: "Cafe" },
        providerDataProfiles: initialProfiles,
      }),
    );

    const serverReq1 = createDeferred<ServerSettings>();
    const serverReq2 = createDeferred<ServerSettings>();
    const clientReq = createDeferred<ClientSettings>();
    const updateServerMock = vi
      .fn<LocalApi["server"]["updateSettings"]>()
      .mockImplementationOnce(() => serverReq1.promise)
      .mockImplementationOnce(() => serverReq2.promise);
    installPrimaryNativeApi({
      updateSettings: updateServerMock,
      updateClientSettings: vi.fn(() => clientReq.promise),
    });

    const updateSettings = readUpdateSettings();
    updateSettings({ usageStatsEnabled: false, brandWordmarkPrefix: "LocalOptimistic" });

    // Unrelated provider status updates must not revoke rollback ownership.
    applyProvidersUpdated({ providers: createServerConfig(PRIMARY_ENV_ID).providers });
    serverReq1.reject(new Error("rejected after provider status"));
    await flushMicrotasks();

    expect(getServerConfig()?.settings.usageStatsEnabled).toBe(true);
    expect(getServerConfig()?.providerDataProfiles).toEqual(initialProfiles);

    // Authoritative server/client updates must not be clobbered when stale writes reject.
    toastAdd.mockClear();
    updateSettings({ mcpEnabled: false });
    const authoritativeSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      usageStatsEnabled: false,
      mcpEnabled: true,
    };
    applySettingsUpdated(authoritativeSettings, authoritativeProfiles);

    const authoritativeClient: ClientSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      brandWordmarkPrefix: "AuthoritativeServer",
    };
    applyClientSettingsUpdated(authoritativeClient);

    serverReq2.reject(new Error("stale server write"));
    clientReq.reject(new Error("stale client write"));
    await flushMicrotasks();

    expect(getServerConfig()?.settings).toBe(authoritativeSettings);
    expect(getServerConfig()?.providerDataProfiles).toBe(authoritativeProfiles);
    expect(getServerConfig()?.clientSettings).toBe(authoritativeClient);
    expect(toastAdd).toHaveBeenCalledTimes(2);
  });

  it("keeps primary server/client lanes independent and preserves remote scope isolation", async () => {
    const primaryProfiles: ServerConfig["providerDataProfiles"] = {
      [CODEX_INSTANCE_ID]: { scope: "shared" },
    };
    const remoteProfiles: ServerConfig["providerDataProfiles"] = {
      [CODEX_INSTANCE_ID]: { scope: "profile-local", nativeHome: "/remote/codex" },
    };
    setServerConfigSnapshot(
      createServerConfig(PRIMARY_ENV_ID, {
        settings: { usageStatsEnabled: true },
        clientSettings: { sidebarImageSource: "auto" },
        providerDataProfiles: primaryProfiles,
      }),
    );

    useSavedEnvironmentRegistryStore.setState({
      byId: {
        [REMOTE_ENV_ID]: {
          environmentId: REMOTE_ENV_ID,
          label: "Remote Host",
          wsBaseUrl: "wss://remote.example",
          httpBaseUrl: "https://remote.example",
          createdAt: "2026-01-01T00:00:00.000Z",
          lastConnectedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    });
    const remoteConfig = createServerConfig(REMOTE_ENV_ID, {
      settings: { usageStatsEnabled: true },
      clientSettings: { sidebarImageSource: "auto" },
      providerDataProfiles: remoteProfiles,
    });
    useSavedEnvironmentRuntimeStore.getState().patch(REMOTE_ENV_ID, {
      connectionState: "connected",
      serverConfig: remoteConfig,
    });
    selectWorkspaceEnvironment(REMOTE_ENV_ID);

    const primaryServerReq = createDeferred<ServerSettings>();
    const primaryClientReq = createDeferred<ClientSettings>();
    installPrimaryNativeApi({
      updateSettings: vi.fn(() => primaryServerReq.promise),
      updateClientSettings: vi.fn(() => primaryClientReq.promise),
    });

    const remoteServerReq = createDeferred<ServerSettings>();
    remoteConnectionState.environmentId = REMOTE_ENV_ID;
    remoteConnectionState.updateSettings.mockImplementationOnce(() => remoteServerReq.promise);

    // Explicit null targets primary even while a remote workspace is selected.
    const updatePrimary = readUpdateSettings({ environmentId: null });
    const updateRemote = readUpdateSettings({ environmentId: REMOTE_ENV_ID });

    updatePrimary({ usageStatsEnabled: false, sidebarImageSource: "match" });
    updateRemote({ usageStatsEnabled: false });

    expect(getServerConfig()?.settings.usageStatsEnabled).toBe(false);
    expect(getServerConfig()?.clientSettings.sidebarImageSource).toBe("match");
    expect(
      useSavedEnvironmentRuntimeStore.getState().byId[REMOTE_ENV_ID]?.serverConfig?.settings
        .usageStatsEnabled,
    ).toBe(false);

    // Primary server fails while primary client succeeds -> only primary server rolls back.
    primaryServerReq.reject(new Error("primary server failure"));
    primaryClientReq.resolve(DEFAULT_CLIENT_SETTINGS);
    await flushMicrotasks();

    expect(getServerConfig()?.settings.usageStatsEnabled).toBe(true);
    expect(getServerConfig()?.providerDataProfiles).toEqual(primaryProfiles);
    expect(getServerConfig()?.clientSettings.sidebarImageSource).toBe("match");
    // Remote remains in flight and untouched by primary rollback.
    expect(
      useSavedEnvironmentRuntimeStore.getState().byId[REMOTE_ENV_ID]?.serverConfig?.settings
        .usageStatsEnabled,
    ).toBe(false);

    // Remote server fails -> rolls back only remote, preserves primary, redacts remote error in console.
    errorLog.mockClear();
    toastAdd.mockClear();
    remoteServerReq.reject(new Error("secret remote token"));
    await flushMicrotasks();

    const remoteAfter =
      useSavedEnvironmentRuntimeStore.getState().byId[REMOTE_ENV_ID]?.serverConfig;
    expect(remoteAfter?.settings.usageStatsEnabled).toBe(true);
    expect(remoteAfter?.providerDataProfiles).toEqual(remoteProfiles);
    expect(getServerConfig()?.settings.usageStatsEnabled).toBe(true);
    expect(getServerConfig()?.clientSettings.sidebarImageSource).toBe("match");
    expect(errorLog).toHaveBeenCalledExactlyOnceWith("[CLIENT_SETTINGS] server update failed");
    expect(toastAdd).toHaveBeenCalledExactlyOnceWith(EXPECTED_TOAST);
  });

  it("keeps primary settings writes on primary even if a bad saved entry exists with primary's id", async () => {
    setServerConfigSnapshot(
      createServerConfig(PRIMARY_ENV_ID, {
        settings: { usageStatsEnabled: true },
        clientSettings: { sidebarImageSource: "auto" },
      }),
    );
    useSavedEnvironmentRegistryStore.setState({
      byId: {
        [PRIMARY_ENV_ID]: {
          environmentId: PRIMARY_ENV_ID,
          label: "Bad self saved entry",
          wsBaseUrl: "ws://127.0.0.1:3773",
          httpBaseUrl: "http://127.0.0.1:3773",
          createdAt: "2026-01-01T00:00:00.000Z",
          lastConnectedAt: null,
        },
      },
    });
    selectWorkspaceEnvironment(PRIMARY_ENV_ID);

    const updatePrimarySettings = vi.fn(async () => DEFAULT_SERVER_SETTINGS);
    installPrimaryNativeApi({ updateSettings: updatePrimarySettings });

    const updateSettings = readUpdateSettings({ environmentId: PRIMARY_ENV_ID });
    updateSettings({ usageStatsEnabled: false });

    // Primary lane updates serverConfigAtom optimistically (remote branch leaves it untouched).
    expect(getServerConfig()?.settings.usageStatsEnabled).toBe(false);
    await flushMicrotasks();

    expect(updatePrimarySettings).toHaveBeenCalledTimes(1);
    expect(remoteConnectionState.updateSettings).not.toHaveBeenCalled();
  });
});
