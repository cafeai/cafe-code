import { QueryClient } from "@tanstack/react-query";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@cafecode/contracts";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { WsProtocolLifecycleHandlers } from "../../rpc/protocol";
import { RemoteEnvironmentCertificateError } from "../remote/certificate";

const mockCreateEnvironmentConnection = vi.fn();
const mockCreateWsRpcClient = vi.fn();
const mockFetchRemoteSessionState = vi.fn();
const mockRenewRemoteSavedSession = vi.fn();
const mockResolveRemoteWebSocketConnectionUrl = vi.fn(() => "wss://remote.example.test");
const mockWaitForSavedEnvironmentRegistryHydration = vi.fn();
const mockListSavedEnvironmentRecords = vi.fn();
const mockSavedEnvironmentRegistrySubscribe = vi.fn();
const mockReadSavedEnvironmentBearerToken = vi.fn();
const mockGetSavedEnvironmentRecord = vi.fn();
const mockSavedRuntimeById: Record<string, any> = {};
const mockPatchSavedRuntime = vi.fn((environmentId: string, patch: Record<string, unknown>) => {
  mockSavedRuntimeById[environmentId] = {
    ...mockSavedRuntimeById[environmentId],
    ...patch,
  };
});

let mockSavedSocketHandlers: WsProtocolLifecycleHandlers | undefined;
let mockSavedSocketUrl: (() => Promise<string>) | undefined;
function MockWsTransport(url: unknown, handlers: WsProtocolLifecycleHandlers) {
  mockSavedSocketHandlers = handlers;
  mockSavedSocketUrl = typeof url === "function" ? (url as () => Promise<string>) : undefined;
  return undefined;
}

vi.mock("../primary", () => ({
  getPrimaryKnownEnvironment: vi.fn(() => ({
    id: "env-1",
    label: "Primary environment",
    source: "window-origin",
    target: {
      httpBaseUrl: "http://127.0.0.1:3000/",
      wsBaseUrl: "ws://127.0.0.1:3000/",
    },
    environmentId: EnvironmentId.make("env-1"),
  })),
}));

vi.mock("../remote/api", () => ({
  bootstrapRemoteBearerSession: vi.fn(),
  fetchRemoteEnvironmentDescriptor: vi.fn(),
  fetchRemoteSessionState: mockFetchRemoteSessionState,
  renewRemoteSavedSession: mockRenewRemoteSavedSession,
  isRemoteEnvironmentAuthHttpError: vi.fn(() => false),
  resolveRemoteWebSocketConnectionUrl: mockResolveRemoteWebSocketConnectionUrl,
  isRetryableRemoteWebSocketUrlError: vi.fn(() => false),
}));

vi.mock("./catalog", () => ({
  getSavedEnvironmentRecord: mockGetSavedEnvironmentRecord,
  hasSavedEnvironmentRegistryHydrated: vi.fn(() => true),
  listSavedEnvironmentRecords: mockListSavedEnvironmentRecords,
  persistSavedEnvironmentRecord: vi.fn(),
  readSavedEnvironmentBearerToken: mockReadSavedEnvironmentBearerToken,
  removeSavedEnvironmentBearerToken: vi.fn(),
  useSavedEnvironmentRegistryStore: {
    subscribe: mockSavedEnvironmentRegistrySubscribe,
    getState: () => ({
      upsert: vi.fn(),
      remove: vi.fn(),
      markConnected: vi.fn(),
      rename: vi.fn(),
    }),
  },
  useSavedEnvironmentRuntimeStore: {
    subscribe: () => () => {},
    getState: () => ({
      byId: mockSavedRuntimeById,
      ensure: vi.fn(),
      patch: mockPatchSavedRuntime,
      clear: vi.fn(),
    }),
  },
  waitForSavedEnvironmentRegistryHydration: mockWaitForSavedEnvironmentRegistryHydration,
  writeSavedEnvironmentBearerToken: vi.fn(),
}));

vi.mock("./connection", () => ({
  createEnvironmentConnection: mockCreateEnvironmentConnection,
}));

vi.mock("../../rpc/wsRpcClient", () => ({
  createWsRpcClient: mockCreateWsRpcClient,
}));

vi.mock("../../rpc/wsTransport", () => ({
  WsTransport: MockWsTransport,
}));

vi.mock("~/composerDraftStore", () => ({
  markPromotedDraftThreadByRef: vi.fn(),
  markPromotedDraftThreadsByRef: vi.fn(),
  useComposerDraftStore: {
    getState: () => ({
      getDraftThreadByRef: vi.fn(() => null),
      clearDraftThread: vi.fn(),
    }),
  },
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: vi.fn(() => ({
    persistence: {
      setSavedEnvironmentRegistry: vi.fn(async () => undefined),
    },
  })),
}));

vi.mock("~/orchestrationEventEffects", () => ({
  deriveOrchestrationBatchEffects: vi.fn(() => ({
    promotedThreadRefs: [],
    invalidatedProviderState: false,
  })),
}));

vi.mock("~/lib/providerReactQuery", () => ({
  providerQueryKeys: {
    all: ["providers"],
  },
}));

vi.mock("~/store", () => ({
  useStore: {
    getState: () => ({
      syncServerShellSnapshot: vi.fn(),
      syncServerThreadDetail: vi.fn(),
      removeServerThreadDetail: vi.fn(),
      applyServerShellEvent: vi.fn(),
    }),
  },
  selectProjectsAcrossEnvironments: vi.fn(() => []),
  selectSidebarThreadSummaryByRef: vi.fn(() => null),
  selectThreadByRef: vi.fn(() => null),
  selectThreadsAcrossEnvironments: vi.fn(() => []),
}));

vi.mock("~/uiStateStore", () => ({
  useUiStateStore: {
    getState: () => ({
      clearThreadUi: vi.fn(),
      syncPromotedDraftThreadRefs: vi.fn(),
    }),
  },
}));

const savedRecord = {
  environmentId: EnvironmentId.make("env-saved"),
  label: "Remote environment",
  httpBaseUrl: "https://remote.example.test/",
  wsBaseUrl: "wss://remote.example.test/",
};

const configSnapshot = {
  environment: {
    environmentId: savedRecord.environmentId,
    label: "Remote environment",
  },
};

function createClient() {
  return {
    dispose: vi.fn(async () => undefined),
    reconnect: vi.fn(async () => undefined),
    server: {
      getConfig: vi.fn(async () => configSnapshot),
      subscribeConfig: vi.fn(() => () => undefined),
      subscribeLifecycle: vi.fn(() => () => undefined),
      subscribeAuthAccess: vi.fn(() => () => undefined),
      refreshProviders: vi.fn(async () => undefined),
      upsertKeybinding: vi.fn(async () => undefined),
      getSettings: vi.fn(async () => undefined),
      updateSettings: vi.fn(async () => undefined),
      getClientSettings: vi.fn(async () => undefined),
      updateClientSettings: vi.fn(async () => undefined),
    },
    orchestration: {
      subscribeShell: vi.fn(() => () => undefined),
      subscribeThread: vi.fn(() => () => undefined),
      dispatchCommand: vi.fn(async () => undefined),
      repairAssistantMessageFromProviderJournal: vi.fn(async () => ({
        status: "failed",
        threadId: "thread-test",
        messageId: "message-test",
      })),
      repairThreadAssistantMessages: vi.fn(async () => ({
        threadId: "thread-test",
        sourcePolicy: "local-then-upstream",
        counts: {
          totalMessages: 0,
          eligibleMessages: 0,
          localAttempts: 0,
          upstreamAttempts: 0,
          repaired: 0,
          unchanged: 0,
          notEligible: 0,
          sourceNotFound: 0,
          ambiguousSource: 0,
          diverged: 0,
          upstreamUnavailable: 0,
          failed: 0,
        },
        results: [],
      })),
    },
    projects: {
      writeFile: vi.fn(async () => undefined),
    },
    shell: {
      openInEditor: vi.fn(async () => undefined),
    },
  };
}

describe("saved environment startup", () => {
  let savedConnectionCreated: Promise<void>;
  let signalSavedConnectionCreated: () => void;
  let remoteSessionStateRequested: Promise<void>;
  let signalRemoteSessionStateRequested: () => void;

  beforeAll(async () => {
    // Load the shared runtime under the hook budget, as the other environment
    // fixtures do. Cold module evaluation under the full Turbo graph must not
    // consume this in-memory startup test's five-second assertion budget.
    // The scoped reset below already clears connections and runtime state.
    await import("./service");
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockSavedSocketHandlers = undefined;
    mockSavedSocketUrl = undefined;
    for (const environmentId of Object.keys(mockSavedRuntimeById)) {
      delete mockSavedRuntimeById[environmentId];
    }

    savedConnectionCreated = new Promise<void>((resolve) => {
      signalSavedConnectionCreated = resolve;
    });
    remoteSessionStateRequested = new Promise<void>((resolve) => {
      signalRemoteSessionStateRequested = resolve;
    });

    mockFetchRemoteSessionState.mockImplementation(async () => {
      signalRemoteSessionStateRequested();
      return {
        authenticated: true,
        role: "owner",
      };
    });
    mockGetSavedEnvironmentRecord.mockImplementation((environmentId: EnvironmentId) =>
      environmentId === savedRecord.environmentId ? savedRecord : null,
    );
    mockListSavedEnvironmentRecords.mockReturnValue([savedRecord]);
    mockSavedEnvironmentRegistrySubscribe.mockReturnValue(() => undefined);
    mockWaitForSavedEnvironmentRegistryHydration.mockResolvedValue(undefined);
    mockReadSavedEnvironmentBearerToken.mockResolvedValue("saved-bearer-token");
    mockCreateWsRpcClient.mockImplementation(() => createClient());
    mockCreateEnvironmentConnection.mockImplementation((input) => {
      if (input.kind === "saved") {
        queueMicrotask(() => {
          input.onConfigSnapshot?.(configSnapshot);
        });
        signalSavedConnectionCreated();
      }

      return {
        kind: input.kind,
        environmentId: input.knownEnvironment.environmentId,
        knownEnvironment: input.knownEnvironment,
        client: input.client,
        ensureBootstrapped: vi.fn(async () => undefined),
        reconnect: vi.fn(async () => undefined),
        dispose: vi.fn(async () => undefined),
      };
    });
  });

  afterEach(async () => {
    const { resetEnvironmentServiceForTests } = await import("./service");
    await resetEnvironmentServiceForTests();
  });

  it("uses the initial config snapshot instead of issuing an extra getConfig call", async () => {
    const { startEnvironmentConnectionService, resetEnvironmentServiceForTests } =
      await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    await savedConnectionCreated;
    await remoteSessionStateRequested;

    const savedConnectionCall = mockCreateEnvironmentConnection.mock.calls.find(
      ([input]) => input.kind === "saved",
    );
    expect(savedConnectionCall).toBeDefined();

    const savedClient = savedConnectionCall?.[0]?.client;
    expect(savedClient.server.getConfig).not.toHaveBeenCalled();
    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(1);

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("uses a renewed bearer for reconnection only after encrypted storage accepts it", async () => {
    const { startEnvironmentConnectionService, readEnvironmentConnection } =
      await import("./service");
    let finishPersist!: (accepted: boolean) => void;
    const save = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finishPersist = resolve;
        }),
    );
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.stubGlobal("window", { desktopBridge: { replaceSavedEnvironmentSecret: save } });
    mockFetchRemoteSessionState.mockResolvedValue({
      authenticated: true,
      renewable: true,
      role: "owner",
      expiresAt: new Date(Date.now() + (6 * 24 * 60 + 30) * 60_000).toISOString(),
    });
    mockRenewRemoteSavedSession.mockResolvedValue({
      authenticated: true,
      role: "owner",
      sessionMethod: "bearer-session-token",
      sessionToken: "renewed-bearer-token",
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
    });
    const stop = startEnvironmentConnectionService(new QueryClient());
    try {
      await savedConnectionCreated;
      await vi.waitFor(() =>
        expect(readEnvironmentConnection(savedRecord.environmentId)).toBeDefined(),
      );
      expect(mockRenewRemoteSavedSession).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60 * 60 * 1_000);
      await vi.waitFor(() =>
        expect(save).toHaveBeenCalledWith({
          environmentId: savedRecord.environmentId,
          httpBaseUrl: savedRecord.httpBaseUrl,
          expectedSecret: "saved-bearer-token",
          secret: "renewed-bearer-token",
        }),
      );
      const connection = readEnvironmentConnection(savedRecord.environmentId);
      expect(connection?.reconnect).not.toHaveBeenCalled();
      await mockSavedSocketUrl?.();
      expect(mockResolveRemoteWebSocketConnectionUrl).toHaveBeenLastCalledWith(
        expect.objectContaining({
          bearerToken: "saved-bearer-token",
        }),
      );
      finishPersist(true);
      await vi.waitFor(() => expect(connection?.reconnect).toHaveBeenCalledTimes(1));
      await mockSavedSocketUrl?.();
      expect(mockResolveRemoteWebSocketConnectionUrl).toHaveBeenLastCalledWith(
        expect.objectContaining({
          bearerToken: "renewed-bearer-token",
        }),
      );
      expect(mockRenewRemoteSavedSession).toHaveBeenCalledTimes(1);
    } finally {
      finishPersist?.(false);
      stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("aborts renewal HTTP and disconnects before a late response", async () => {
    const {
      startEnvironmentConnectionService,
      readEnvironmentConnection,
      disconnectSavedEnvironment,
    } = await import("./service");
    const lateRenewal = {
      authenticated: true,
      role: "owner",
      sessionMethod: "bearer-session-token",
      sessionToken: "late-renewed-bearer-token",
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
    };
    let settleRenewal!: (result: typeof lateRenewal | null) => void;
    const wire = new Promise<typeof lateRenewal | null>((resolve) => {
      settleRenewal = resolve;
    });
    const save = vi.fn(async () => true);
    vi.stubGlobal("window", { desktopBridge: { replaceSavedEnvironmentSecret: save } });
    mockFetchRemoteSessionState.mockResolvedValue({
      authenticated: true,
      renewable: true,
      role: "owner",
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    mockRenewRemoteSavedSession.mockReturnValue(wire);
    const stop = startEnvironmentConnectionService(new QueryClient());
    let close: Promise<void> | undefined;
    try {
      await savedConnectionCreated;
      await vi.waitFor(() =>
        expect(readEnvironmentConnection(savedRecord.environmentId)).not.toBeNull(),
      );
      await vi.waitFor(() => expect(mockRenewRemoteSavedSession).toHaveBeenCalledTimes(1));
      const signal = mockRenewRemoteSavedSession.mock.calls[0]?.[0].signal as AbortSignal;
      expect(signal.aborted).toBe(false);
      close = disconnectSavedEnvironment(savedRecord.environmentId);
      await close;
      expect(signal.aborted).toBe(true);
      expect(readEnvironmentConnection(savedRecord.environmentId)).toBeNull();
      settleRenewal(lateRenewal);
      await wire;
      expect(save).not.toHaveBeenCalled();
    } finally {
      settleRenewal(null);
      await close;
      stop();
      vi.unstubAllGlobals();
    }
  });

  it("publishes a terminal certificate warning and preserves the saved credential", async () => {
    const { startEnvironmentConnectionService } = await import("./service");
    const { removeSavedEnvironmentBearerToken } = await import("./catalog");
    const prepareRemoteCertificate = vi.fn();
    vi.stubGlobal("window", { desktopBridge: { prepareRemoteCertificate } });
    const stop = startEnvironmentConnectionService(new QueryClient());
    try {
      await savedConnectionCreated;
      await remoteSessionStateRequested;
      const error = new RemoteEnvironmentCertificateError("changed");
      expect(mockSavedSocketHandlers?.shouldRetryUrlError?.(error)).toBe(false);
      mockSavedSocketHandlers?.onTerminalError?.("sanitized transport failure");
      expect(mockSavedRuntimeById[savedRecord.environmentId]).toMatchObject({
        certificateStatus: "changed",
        connectionState: "error",
        reconnectPhase: "exhausted",
        lastError: error.message,
      });
      expect(removeSavedEnvironmentBearerToken).not.toHaveBeenCalled();
      expect(prepareRemoteCertificate).not.toHaveBeenCalled();
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });

  it("transitions to requires-auth on terminal 401 socket token failure", async () => {
    const { startEnvironmentConnectionService } = await import("./service");
    const { isRemoteEnvironmentAuthHttpError } = await import("../remote/api");
    const authError = { status: 401, message: "Unauthorized" };
    vi.mocked(isRemoteEnvironmentAuthHttpError).mockImplementation((error) => error === authError);
    const stop = startEnvironmentConnectionService(new QueryClient());
    try {
      await savedConnectionCreated;
      await remoteSessionStateRequested;
      expect(mockSavedSocketHandlers?.shouldRetryUrlError?.(authError)).toBe(false);
      mockSavedSocketHandlers?.onTerminalError?.(
        "Unable to connect to the Cafe Code server WebSocket.",
      );
      expect(mockSavedRuntimeById[savedRecord.environmentId]).toMatchObject({
        authState: "requires-auth",
        role: null,
        connectionState: "error",
        reconnectPhase: "exhausted",
        lastError: "Saved environment credential is missing or expired. Add it again to sign in.",
      });
    } finally {
      vi.mocked(isRemoteEnvironmentAuthHttpError).mockReturnValue(false);
      stop();
    }
  });

  it("updates the remote provider catalogue while retaining its latest settings and other environments", async () => {
    const { startEnvironmentConnectionService } = await import("./service");
    const stop = startEnvironmentConnectionService(new QueryClient());
    await savedConnectionCreated;
    await remoteSessionStateRequested;
    const input = mockCreateEnvironmentConnection.mock.calls.find(
      ([candidate]) => candidate.kind === "saved",
    )?.[0];
    expect(input).toBeDefined();
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "0.159.3",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-19T22:33:38.151Z",
      models: [],
      slashCommands: [],
      skills: [],
    };
    input.onConfigSnapshot({
      ...configSnapshot,
      providers: [{ ...provider, enabled: false, status: "disabled" }],
    });
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [provider.instanceId]: { driver: provider.driver, enabled: true, debugStateSharing: true },
      },
    };
    const providerDataProfiles = { [provider.instanceId]: { scope: "shared" } };
    input.onSettingsUpdated({ settings, providerDataProfiles });
    const otherConfig = { providers: [{ ...provider, enabled: false }] };
    mockSavedRuntimeById["another-remote"] = { serverConfig: otherConfig };

    const providers = [provider];
    input.onProviderStatuses?.({ providers });
    expect(mockSavedRuntimeById[savedRecord.environmentId].serverConfig).toMatchObject({
      environment: configSnapshot.environment,
      providers,
      settings,
      providerDataProfiles,
    });
    expect(mockSavedRuntimeById[savedRecord.environmentId].serverConfig.providers).toBe(providers);
    expect(mockSavedRuntimeById["another-remote"].serverConfig).toBe(otherConfig);
    expect(input.client.server.getConfig).not.toHaveBeenCalled();
    expect(input.client.server.refreshProviders).not.toHaveBeenCalled();
    stop();
  });

  it("coalesces hydration and registry sync so the initial saved connection only starts once", async () => {
    let finishHydration!: () => void;
    let finishTokenRead!: (token: string) => void;
    let signalTokenReadStarted!: () => void;
    const tokenReadStarted = new Promise<void>((resolve) => {
      signalTokenReadStarted = resolve;
    });

    mockWaitForSavedEnvironmentRegistryHydration.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishHydration = () => resolve();
        }),
    );
    mockReadSavedEnvironmentBearerToken.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          finishTokenRead = resolve;
          signalTokenReadStarted();
        }),
    );

    const { startEnvironmentConnectionService, resetEnvironmentServiceForTests } =
      await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const registryListener = mockSavedEnvironmentRegistrySubscribe.mock.calls[0]?.[0];
    expect(registryListener).toBeTypeOf("function");

    registryListener?.({ byId: { [savedRecord.environmentId]: savedRecord } }, { byId: {} });
    finishHydration();
    await tokenReadStarted;
    expect(mockReadSavedEnvironmentBearerToken).toHaveBeenCalledTimes(1);

    finishTokenRead("saved-bearer-token");
    await savedConnectionCreated;
    await remoteSessionStateRequested;

    const savedConnectionCalls = mockCreateEnvironmentConnection.mock.calls.filter(
      ([input]) => input.kind === "saved",
    );
    expect(savedConnectionCalls).toHaveLength(1);
    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(1);

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("does not reconnect disconnected servers when names or ordering change", async () => {
    const {
      startEnvironmentConnectionService,
      disconnectSavedEnvironment,
      readEnvironmentConnection,
    } = await import("./service");
    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.waitFor(() =>
      expect(readEnvironmentConnection(savedRecord.environmentId)).not.toBeNull(),
    );
    await disconnectSavedEnvironment(savedRecord.environmentId);
    mockReadSavedEnvironmentBearerToken.mockClear();
    mockCreateEnvironmentConnection.mockClear();
    const other = {
      ...savedRecord,
      environmentId: EnvironmentId.make("another-remote"),
      label: "Other",
    };
    const previous = {
      byId: { [savedRecord.environmentId]: savedRecord, [other.environmentId]: other },
    };
    const next = {
      byId: {
        [other.environmentId]: other,
        [savedRecord.environmentId]: { ...savedRecord, label: "My box" },
      },
    };
    const registryListener = mockSavedEnvironmentRegistrySubscribe.mock.calls[0]![0];
    await registryListener(next, previous);
    expect(mockReadSavedEnvironmentBearerToken).not.toHaveBeenCalled();
    expect(mockCreateEnvironmentConnection).not.toHaveBeenCalled();
    expect(readEnvironmentConnection(savedRecord.environmentId)).toBeNull();
    stop();
  });

  it("ignores a pre-existing saved entry matching the primary id during sync while connecting valid remotes", async () => {
    const badPrimaryRecord = {
      environmentId: EnvironmentId.make("env-1"),
      label: "Accidental self",
      httpBaseUrl: "http://192.168.1.50:3000/",
      wsBaseUrl: "ws://192.168.1.50:3000/",
      createdAt: "2026-04-14T00:00:00.000Z",
      lastConnectedAt: null,
    };
    mockListSavedEnvironmentRecords.mockReturnValue([badPrimaryRecord, savedRecord]);
    mockGetSavedEnvironmentRecord.mockImplementation((environmentId: EnvironmentId) => {
      if (environmentId === badPrimaryRecord.environmentId) return badPrimaryRecord;
      if (environmentId === savedRecord.environmentId) return savedRecord;
      return null;
    });

    const {
      startEnvironmentConnectionService,
      readEnvironmentConnection,
      reconnectSavedEnvironment,
    } = await import("./service");
    const stop = startEnvironmentConnectionService(new QueryClient());
    try {
      await vi.waitFor(() =>
        expect(readEnvironmentConnection(savedRecord.environmentId)?.kind).toBe("saved"),
      );
      expect(readEnvironmentConnection(badPrimaryRecord.environmentId)?.kind).toBe("primary");
      expect(mockReadSavedEnvironmentBearerToken).not.toHaveBeenCalledWith(
        badPrimaryRecord.environmentId,
      );
      expect(
        mockCreateEnvironmentConnection.mock.calls.filter(
          ([input]) =>
            input.kind === "saved" &&
            input.knownEnvironment.environmentId === badPrimaryRecord.environmentId,
        ),
      ).toHaveLength(0);
      await expect(reconnectSavedEnvironment(badPrimaryRecord.environmentId)).rejects.toThrow(
        "This server is already connected as your primary server.",
      );
      expect(mockPatchSavedRuntime).not.toHaveBeenCalledWith(
        badPrimaryRecord.environmentId,
        expect.anything(),
      );
    } finally {
      stop();
    }
  });
});
