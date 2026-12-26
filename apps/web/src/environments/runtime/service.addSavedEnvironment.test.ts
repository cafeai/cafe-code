import { EnvironmentId, ThreadId } from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writePrimaryEnvironmentDescriptor } from "../primary";
import { RemoteEnvironmentCertificateError } from "../remote/certificate";

let mockSavedRecords: Array<Record<string, unknown>> = [];

const mockResolveRemotePairingTarget = vi.fn();
const mockResolveRemoteServerTarget = vi.fn();
const mockFetchRemoteEnvironmentDescriptor = vi.fn();
const mockBootstrapRemoteBearerSession = vi.fn();
const mockBootstrapRemotePasswordBearerSession = vi.fn();
const mockFetchRemoteSessionState = vi.fn();
const mockIsRemoteEnvironmentAuthHttpError = vi.fn((_: unknown) => false);
const mockResolveRemoteWebSocketConnectionUrl = vi.fn();
const mockPersistSavedEnvironmentRecord = vi.fn();
const mockWriteSavedEnvironmentBearerToken = vi.fn();
const mockSetSavedEnvironmentRegistry = vi.fn();
const mockGetSavedEnvironmentRecord = vi.fn((environmentId: EnvironmentId) => {
  return mockSavedRecords.find((record) => record.environmentId === environmentId) ?? null;
});
const mockReadSavedEnvironmentBearerToken = vi.fn();
const mockRemoveSavedEnvironmentBearerToken = vi.fn();
const mockPatchRuntime = vi.fn();
const mockClearRuntime = vi.fn();
const mockRegistrySetState = vi.fn((next: { byId: Record<string, Record<string, unknown>> }) => {
  mockSavedRecords = Object.values(next.byId);
});
const mockRemove = vi.fn((environmentId: EnvironmentId) => {
  mockSavedRecords = mockSavedRecords.filter((record) => record.environmentId !== environmentId);
});
const mockMarkConnected = vi.fn((environmentId: EnvironmentId, connectedAt: string) => {
  mockSavedRecords = mockSavedRecords.map((record) =>
    record.environmentId === environmentId ? { ...record, lastConnectedAt: connectedAt } : record,
  );
});
const mockRename = vi.fn((environmentId: EnvironmentId, label: string) => {
  mockSavedRecords = mockSavedRecords.map((record) =>
    record.environmentId === environmentId ? { ...record, label } : record,
  );
});
const mockUpsert = vi.fn((record: Record<string, unknown>) => {
  mockSavedRecords = [
    ...mockSavedRecords.filter((entry) => entry.environmentId !== record.environmentId),
    record,
  ];
});
const mockListSavedEnvironmentRecords = vi.fn(() => mockSavedRecords);
const mockToPersistedSavedEnvironmentRecord = vi.fn((record) => record);
const mockCreateEnvironmentConnection = vi.fn();
const mockPairSavedRelay = vi.fn();
const mockActivateSavedRelay = vi.fn();
vi.mock("../relay/saved", () => ({
  pairSavedRelay: mockPairSavedRelay,
  activateSavedRelay: mockActivateSavedRelay,
}));
const mockClientGetConfig = vi.fn(async () => ({
  environment: {
    environmentId: EnvironmentId.make("environment-1"),
    label: "Remote environment",
  },
}));

vi.mock("../remote/target", () => ({
  resolveRemotePairingTarget: mockResolveRemotePairingTarget,
  resolveRemoteServerTarget: mockResolveRemoteServerTarget,
}));

vi.mock("../remote/api", () => ({
  bootstrapRemoteBearerSession: mockBootstrapRemoteBearerSession,
  bootstrapRemotePasswordBearerSession: mockBootstrapRemotePasswordBearerSession,
  fetchRemoteEnvironmentDescriptor: mockFetchRemoteEnvironmentDescriptor,
  fetchRemoteSessionState: mockFetchRemoteSessionState,
  isRemoteEnvironmentAuthHttpError: mockIsRemoteEnvironmentAuthHttpError,
  isRetryableRemoteWebSocketUrlError: vi.fn(() => false),
  resolveRemoteWebSocketConnectionUrl: mockResolveRemoteWebSocketConnectionUrl,
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({
    persistence: {
      setSavedEnvironmentRegistry: mockSetSavedEnvironmentRegistry,
    },
  }),
}));

vi.mock("./catalog", () => ({
  getSavedEnvironmentRecord: mockGetSavedEnvironmentRecord,
  hasSavedEnvironmentRegistryHydrated: vi.fn(),
  listSavedEnvironmentRecords: mockListSavedEnvironmentRecords,
  persistSavedEnvironmentRecord: mockPersistSavedEnvironmentRecord,
  readSavedEnvironmentBearerToken: mockReadSavedEnvironmentBearerToken,
  readSavedEnvironmentSecret: mockReadSavedEnvironmentBearerToken,
  removeSavedEnvironmentBearerToken: mockRemoveSavedEnvironmentBearerToken,
  toPersistedSavedEnvironmentRecord: mockToPersistedSavedEnvironmentRecord,
  useSavedEnvironmentRegistryStore: {
    getState: () => ({
      upsert: mockUpsert,
      remove: mockRemove,
      markConnected: mockMarkConnected,
      rename: mockRename,
    }),
    setState: mockRegistrySetState,
    subscribe: vi.fn(() => () => {}),
  },
  useSavedEnvironmentRuntimeStore: {
    subscribe: () => () => {},
    getState: () => ({
      byId: {},
      ensure: vi.fn(),
      patch: mockPatchRuntime,
      clear: mockClearRuntime,
    }),
  },
  waitForSavedEnvironmentRegistryHydration: vi.fn(),
  writeSavedEnvironmentBearerToken: mockWriteSavedEnvironmentBearerToken,
}));

vi.mock("./connection", () => ({
  createEnvironmentConnection: mockCreateEnvironmentConnection,
}));

vi.mock("../../rpc/wsRpcClient", () => ({
  createWsRpcClient: vi.fn(() => ({
    server: {
      getConfig: mockClientGetConfig,
    },
    orchestration: {
      subscribeThread: vi.fn(() => () => {}),
      repairAssistantMessageFromProviderJournal: vi.fn(),
      repairThreadAssistantMessages: vi.fn(),
    },
  })),
}));

vi.mock("../../rpc/wsTransport", () => ({
  WsTransport: vi.fn(),
}));

const remoteRecord = () => ({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Remote environment",
  httpBaseUrl: "https://remote.example.com/",
  wsBaseUrl: "wss://remote.example.com/",
  createdAt: "2026-04-14T00:00:00.000Z",
  lastConnectedAt: null,
});

// Collect the real service only after all fixture-owned mock bindings exist.
// Connection actions remain inside the tests; loading the module is preparation,
// not a lifecycle readiness check that belongs inside a beforeAll deadline.
await import("./service");

describe("direct saved environments", () => {
  afterEach(async () => {
    writePrimaryEnvironmentDescriptor(null);
    const { resetEnvironmentServiceForTests } = await import("./service");
    await resetEnvironmentServiceForTests();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockSavedRecords = [];
    vi.stubGlobal("window", { location: { origin: "https://app.example.com" } });
    mockResolveRemotePairingTarget.mockReturnValue({
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
      credential: "pairing-code",
    });
    mockFetchRemoteEnvironmentDescriptor.mockResolvedValue({
      environmentId: EnvironmentId.make("environment-1"),
      label: "Remote environment",
    });
    mockResolveRemoteServerTarget.mockReturnValue({
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
    mockBootstrapRemotePasswordBearerSession.mockResolvedValue({
      sessionToken: "password-bearer-token",
      role: "owner",
    });
    mockBootstrapRemoteBearerSession.mockResolvedValue({
      sessionToken: "bearer-token",
      role: "owner",
    });
    mockFetchRemoteSessionState.mockResolvedValue({ authenticated: true, role: "owner" });
    mockIsRemoteEnvironmentAuthHttpError.mockReturnValue(false);
    mockResolveRemoteWebSocketConnectionUrl.mockResolvedValue(
      "wss://remote.example.com/?wsToken=remote-token",
    );
    mockPersistSavedEnvironmentRecord.mockResolvedValue(undefined);
    mockWriteSavedEnvironmentBearerToken.mockResolvedValue(false);
    mockSetSavedEnvironmentRegistry.mockResolvedValue(undefined);
    mockReadSavedEnvironmentBearerToken.mockResolvedValue(null);
    mockRemoveSavedEnvironmentBearerToken.mockResolvedValue(undefined);
    mockCreateEnvironmentConnection.mockImplementation(
      (input: {
        knownEnvironment: { environmentId: EnvironmentId };
        client: unknown;
        onConfigSnapshot?: (config: Awaited<ReturnType<typeof mockClientGetConfig>>) => void;
      }) => {
        queueMicrotask(async () => {
          input.onConfigSnapshot?.(await mockClientGetConfig());
        });
        return {
          kind: "saved" as const,
          environmentId: input.knownEnvironment.environmentId,
          knownEnvironment: input.knownEnvironment,
          client: input.client,
          ensureBootstrapped: async () => undefined,
          reconnect: async () => undefined,
          dispose: async () => undefined,
        };
      },
    );
    mockClientGetConfig.mockResolvedValue({
      environment: {
        environmentId: EnvironmentId.make("environment-1"),
        label: "Remote environment",
      },
    });
  });

  it("pairs a relay once, persists only public metadata, and uses the inner bearer with NDJSON", async () => {
    const record = {
      ...remoteRecord(),
      transport: "relay" as const,
      httpBaseUrl: "https://test-owned.cafecode-relay.invalid/",
      wsBaseUrl: "wss://test-owned.cafecode-relay.invalid/",
    };
    const secret = "test-owned-encrypted-slot-payload";
    const close = vi.fn(async () => {});
    mockPairSavedRelay.mockResolvedValueOnce({ record, secret, role: "client" });
    mockActivateSavedRelay.mockReturnValueOnce({
      relay: { close, retire: vi.fn() },
      bearerToken: "inner-session-bearer",
    });
    mockWriteSavedEnvironmentBearerToken.mockResolvedValue(true);
    const { addSavedEnvironment, removeSavedEnvironment } = await import("./service");
    await addSavedEnvironment({
      label: "Relay laptop",
      relayInvitation: "https://viewer.example/relay/connect#one-use",
      secondFactor: "123456",
    });
    expect(mockPairSavedRelay).toHaveBeenCalledTimes(1);
    expect(mockPersistSavedEnvironmentRecord).toHaveBeenCalledExactlyOnceWith({
      ...record,
      label: "Relay laptop",
    });
    expect(mockWriteSavedEnvironmentBearerToken).toHaveBeenCalledExactlyOnceWith(
      record.environmentId,
      secret,
    );
    expect(mockFetchRemoteSessionState).toHaveBeenCalledWith({
      httpBaseUrl: record.httpBaseUrl,
      bearerToken: "inner-session-bearer",
    });
    const { WsTransport } = await import("../../rpc/wsTransport");
    expect(vi.mocked(WsTransport)).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ serialization: "ndjson", trackGlobalConnectionStatus: false }),
    );
    expect(mockBootstrapRemoteBearerSession).not.toHaveBeenCalled();
    expect(mockBootstrapRemotePasswordBearerSession).not.toHaveBeenCalled();
    await removeSavedEnvironment(record.environmentId);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("rolls back a relay registry update if encrypted credential persistence refuses it", async () => {
    const record = { ...remoteRecord(), transport: "relay" as const };
    mockPairSavedRelay.mockResolvedValueOnce({
      record,
      secret: "test-owned-private-slot",
      role: "client",
    });
    const { addSavedEnvironment } = await import("./service");
    await expect(
      addSavedEnvironment({
        label: "Relay",
        relayInvitation: "https://viewer.example/relay/connect#one-use",
      }),
    ).rejects.toThrow("Unable to persist");
    expect(mockPairSavedRelay).toHaveBeenCalledTimes(1);
    expect(mockActivateSavedRelay).not.toHaveBeenCalled();
    expect(mockCreateEnvironmentConnection).not.toHaveBeenCalled();
    expect(mockSetSavedEnvironmentRegistry).toHaveBeenCalled();
  });

  it("requires fresh pairing for an unusable saved relay credential without opening a native connection", async () => {
    const record = { ...remoteRecord(), transport: "relay" as const };
    mockSavedRecords = [record];
    mockReadSavedEnvironmentBearerToken.mockResolvedValue("test-owned-corrupt-private-slot");
    mockActivateSavedRelay.mockImplementationOnce(() => {
      throw new Error("opaque-test-owned-failure");
    });
    const { reconnectSavedEnvironment } = await import("./service");
    await expect(reconnectSavedEnvironment(record.environmentId)).rejects.toThrow(
      "missing its saved credential",
    );
    expect(mockPatchRuntime).toHaveBeenCalledWith(
      record.environmentId,
      expect.objectContaining({ authState: "requires-auth", role: null }),
    );
    expect(mockCreateEnvironmentConnection).not.toHaveBeenCalled();
    expect(mockBootstrapRemoteBearerSession).not.toHaveBeenCalled();
  });

  it("reviews a certificate and reconnects using the existing bearer without pairing again", async () => {
    mockSavedRecords = [remoteRecord()];
    mockReadSavedEnvironmentBearerToken.mockResolvedValue("existing-bearer");
    const prepareRemoteCertificate = vi.fn().mockResolvedValue("approved");
    window.desktopBridge = { prepareRemoteCertificate } as unknown as NonNullable<
      typeof window.desktopBridge
    >;
    const { reviewSavedEnvironmentCertificate } = await import("./service");
    await reviewSavedEnvironmentCertificate(remoteRecord().environmentId);
    expect(prepareRemoteCertificate).toHaveBeenCalledExactlyOnceWith(remoteRecord().httpBaseUrl);
    expect(mockFetchRemoteEnvironmentDescriptor).toHaveBeenCalledExactlyOnceWith({
      httpBaseUrl: remoteRecord().httpBaseUrl,
    });
    expect(mockReadSavedEnvironmentBearerToken).toHaveBeenCalledExactlyOnceWith(
      remoteRecord().environmentId,
    );
    expect(mockFetchRemoteSessionState).toHaveBeenCalledWith({
      httpBaseUrl: remoteRecord().httpBaseUrl,
      bearerToken: "existing-bearer",
    });
    expect(mockBootstrapRemoteBearerSession).not.toHaveBeenCalled();
    expect(mockBootstrapRemotePasswordBearerSession).not.toHaveBeenCalled();
    expect(mockWriteSavedEnvironmentBearerToken).not.toHaveBeenCalled();
  });

  it.each(["changed", "untrusted"] as const)(
    "opens certificate review from Reconnect when inspection reports %s",
    async (inspection) => {
      const record = remoteRecord();
      mockSavedRecords = [record];
      mockReadSavedEnvironmentBearerToken.mockResolvedValue("existing-bearer");
      const inspectRemoteCertificate = vi.fn().mockResolvedValue(inspection);
      const prepareRemoteCertificate = vi.fn(async () => {
        expect(mockFetchRemoteEnvironmentDescriptor).not.toHaveBeenCalled();
        expect(mockReadSavedEnvironmentBearerToken).not.toHaveBeenCalled();
        return "approved";
      });
      window.desktopBridge = {
        inspectRemoteCertificate,
        prepareRemoteCertificate,
      } as unknown as NonNullable<typeof window.desktopBridge>;
      const { reconnectSavedEnvironment } = await import("./service");
      await reconnectSavedEnvironment(record.environmentId);
      expect(inspectRemoteCertificate).toHaveBeenCalledExactlyOnceWith(record.httpBaseUrl);
      expect(prepareRemoteCertificate).toHaveBeenCalledExactlyOnceWith(record.httpBaseUrl);
      expect(mockFetchRemoteEnvironmentDescriptor).toHaveBeenCalledExactlyOnceWith({
        httpBaseUrl: record.httpBaseUrl,
      });
      expect(mockReadSavedEnvironmentBearerToken).toHaveBeenCalledExactlyOnceWith(
        record.environmentId,
      );
      expect(mockBootstrapRemoteBearerSession).not.toHaveBeenCalled();
      expect(mockBootstrapRemotePasswordBearerSession).not.toHaveBeenCalled();
    },
  );

  it("shares one review across simultaneous reconnect clicks and preserves the sign-in on cancel", async () => {
    const record = remoteRecord();
    mockSavedRecords = [record];
    let decline!: () => void;
    const approval = new Promise<"declined">((resolve) => {
      decline = () => resolve("declined");
    });
    const inspectRemoteCertificate = vi.fn().mockResolvedValue("changed");
    const prepareRemoteCertificate = vi.fn(() => approval);
    window.desktopBridge = {
      inspectRemoteCertificate,
      prepareRemoteCertificate,
    } as unknown as NonNullable<typeof window.desktopBridge>;
    const { reconnectSavedEnvironment } = await import("./service");
    const first = reconnectSavedEnvironment(record.environmentId);
    const second = reconnectSavedEnvironment(record.environmentId);
    try {
      await vi.waitFor(() => expect(prepareRemoteCertificate).toHaveBeenCalledTimes(1));
      expect(inspectRemoteCertificate).toHaveBeenCalledTimes(2);
    } finally {
      decline();
      await Promise.all([first, second]);
    }
    expect(prepareRemoteCertificate).toHaveBeenCalledTimes(1);
    expect(mockFetchRemoteEnvironmentDescriptor).not.toHaveBeenCalled();
    expect(mockReadSavedEnvironmentBearerToken).not.toHaveBeenCalled();
    expect(mockRemoveSavedEnvironmentBearerToken).not.toHaveBeenCalled();
    expect(mockPatchRuntime).toHaveBeenCalledWith(
      record.environmentId,
      expect.objectContaining({ certificateStatus: "changed" }),
    );
  });

  it.each(["changed", "invalid-certificate"] as const)(
    "uses the actual connection failure if the certificate becomes %s after inspection",
    async (status) => {
      const record = remoteRecord();
      mockSavedRecords = [record];
      mockReadSavedEnvironmentBearerToken.mockResolvedValue("existing-bearer");
      mockFetchRemoteSessionState.mockRejectedValueOnce(
        new RemoteEnvironmentCertificateError(status),
      );
      const prepareRemoteCertificate = vi.fn().mockResolvedValue("approved");
      window.desktopBridge = {
        inspectRemoteCertificate: vi.fn().mockResolvedValue("unchanged"),
        prepareRemoteCertificate,
      } as unknown as NonNullable<typeof window.desktopBridge>;
      const { reconnectSavedEnvironment } = await import("./service");
      const result = reconnectSavedEnvironment(record.environmentId);
      if (status === "invalid-certificate") {
        await expect(result).rejects.toBeInstanceOf(RemoteEnvironmentCertificateError);
        expect(prepareRemoteCertificate).not.toHaveBeenCalled();
        expect(mockFetchRemoteEnvironmentDescriptor).not.toHaveBeenCalled();
        return;
      }
      await result;
      expect(prepareRemoteCertificate).toHaveBeenCalledExactlyOnceWith(record.httpBaseUrl);
      expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(2);
    },
  );

  it("retires a pending failed attempt before starting the approved connection", async () => {
    mockSavedRecords = [remoteRecord()];
    mockReadSavedEnvironmentBearerToken.mockResolvedValue("existing-bearer");
    window.desktopBridge = {
      prepareRemoteCertificate: vi.fn().mockResolvedValue("approved"),
    } as unknown as NonNullable<typeof window.desktopBridge>;
    let signalCreated!: () => void;
    const created = new Promise<void>((resolve) => {
      signalCreated = resolve;
    });
    const dispose = vi.fn();
    mockCreateEnvironmentConnection.mockImplementationOnce((input) => {
      signalCreated();
      dispose.mockImplementation(async () => {
        input.onConfigSnapshot?.(await mockClientGetConfig());
      });
      return {
        kind: "saved",
        environmentId: input.knownEnvironment.environmentId,
        knownEnvironment: input.knownEnvironment,
        client: input.client,
        ensureBootstrapped: async () => undefined,
        reconnect: async () => undefined,
        dispose,
      };
    });
    const { reconnectSavedEnvironment, reviewSavedEnvironmentCertificate } =
      await import("./service");
    const first = reconnectSavedEnvironment(remoteRecord().environmentId);
    await created;
    await reviewSavedEnvironmentCertificate(remoteRecord().environmentId);
    await first;
    expect(dispose).toHaveBeenCalledOnce();
    expect(mockCreateEnvironmentConnection).toHaveBeenCalledTimes(2);
    expect(mockReadSavedEnvironmentBearerToken).toHaveBeenCalledTimes(2);
    expect(mockBootstrapRemoteBearerSession).not.toHaveBeenCalled();
    expect(mockBootstrapRemotePasswordBearerSession).not.toHaveBeenCalled();
  });

  it.each(["declined", "invalid-certificate", "unreachable", "storage-error"])(
    "does not use saved credentials when review is %s",
    async (status) => {
      mockSavedRecords = [remoteRecord()];
      window.desktopBridge = {
        prepareRemoteCertificate: vi.fn().mockResolvedValue(status),
      } as unknown as NonNullable<typeof window.desktopBridge>;
      const { reviewSavedEnvironmentCertificate } = await import("./service");
      const result = reviewSavedEnvironmentCertificate(remoteRecord().environmentId);
      if (status === "declined") await expect(result).resolves.toBeUndefined();
      else await expect(result).rejects.toThrow();
      expect(mockFetchRemoteEnvironmentDescriptor).not.toHaveBeenCalled();
      expect(mockReadSavedEnvironmentBearerToken).not.toHaveBeenCalled();
      expect(mockCreateEnvironmentConnection).not.toHaveBeenCalled();
    },
  );

  it("does not send the saved bearer if the address now reports a different server", async () => {
    mockSavedRecords = [remoteRecord()];
    window.desktopBridge = {
      prepareRemoteCertificate: vi.fn().mockResolvedValue("approved"),
    } as unknown as NonNullable<typeof window.desktopBridge>;
    mockFetchRemoteEnvironmentDescriptor.mockResolvedValue({
      environmentId: EnvironmentId.make("different-server"),
    });
    const { reviewSavedEnvironmentCertificate } = await import("./service");
    await expect(reviewSavedEnvironmentCertificate(remoteRecord().environmentId)).rejects.toThrow(
      "different Cafe Code server",
    );
    expect(mockReadSavedEnvironmentBearerToken).not.toHaveBeenCalled();
  });

  it.each(["edited", "removed", "replaced"])(
    "does not reconnect a server %s while its trust dialog is open",
    async (change) => {
      mockSavedRecords = [remoteRecord()];
      let accept!: (value: "approved") => void;
      const pending = new Promise<"approved">((resolve) => {
        accept = resolve;
      });
      window.desktopBridge = {
        prepareRemoteCertificate: vi.fn().mockReturnValue(pending),
      } as unknown as NonNullable<typeof window.desktopBridge>;
      const { reviewSavedEnvironmentCertificate } = await import("./service");
      const result = reviewSavedEnvironmentCertificate(remoteRecord().environmentId);
      mockSavedRecords =
        change === "removed"
          ? []
          : change === "edited"
            ? [{ ...remoteRecord(), httpBaseUrl: "https://other.example/" }]
            : [remoteRecord()];
      const failure = expect(result).rejects.toThrow("saved server changed");
      accept("approved");
      await failure;
      expect(mockFetchRemoteEnvironmentDescriptor).not.toHaveBeenCalled();
      expect(mockReadSavedEnvironmentBearerToken).not.toHaveBeenCalled();
    },
  );

  it("rolls back metadata when bearer persistence fails", async () => {
    const { addSavedEnvironment } = await import("./service");

    await expect(
      addSavedEnvironment({
        label: "Remote environment",
        host: "remote.example.com",
        pairingCode: "123456",
      }),
    ).rejects.toThrow("Unable to persist saved environment credentials.");

    expect(mockPersistSavedEnvironmentRecord).toHaveBeenCalledOnce();
    expect(mockWriteSavedEnvironmentBearerToken).toHaveBeenCalledWith(
      EnvironmentId.make("environment-1"),
      "bearer-token",
    );
    expect(mockSetSavedEnvironmentRegistry).toHaveBeenCalledWith([]);
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("saves only the bearer session from a password login", async () => {
    mockWriteSavedEnvironmentBearerToken.mockResolvedValue(true);
    const { addSavedEnvironment, reconnectSavedEnvironment } = await import("./service");
    await addSavedEnvironment({
      label: "PC",
      host: "https://remote.example.com",
      password: " admin-secret ",
    });

    expect(mockBootstrapRemotePasswordBearerSession).toHaveBeenCalledExactlyOnceWith({
      httpBaseUrl: "https://remote.example.com/",
      password: "admin-secret",
    });
    expect(mockBootstrapRemoteBearerSession).not.toHaveBeenCalled();
    expect(mockResolveRemotePairingTarget).not.toHaveBeenCalled();
    expect(mockFetchRemoteEnvironmentDescriptor).toHaveBeenCalledExactlyOnceWith({
      httpBaseUrl: "https://remote.example.com/",
      approveCertificate: true,
    });
    expect(mockWriteSavedEnvironmentBearerToken).toHaveBeenCalledWith(
      EnvironmentId.make("environment-1"),
      "password-bearer-token",
    );
    expect(JSON.stringify(mockPersistSavedEnvironmentRecord.mock.calls)).not.toMatch(
      /admin-secret|workstation-user/,
    );

    mockReadSavedEnvironmentBearerToken.mockResolvedValue("password-bearer-token");
    await reconnectSavedEnvironment(EnvironmentId.make("environment-1"));
    expect(mockBootstrapRemotePasswordBearerSession).toHaveBeenCalledOnce();
    expect(mockFetchRemoteSessionState).toHaveBeenLastCalledWith({
      httpBaseUrl: "https://remote.example.com/",
      bearerToken: "password-bearer-token",
    });
  });

  it("does not persist or retry failed password authentication", async () => {
    mockBootstrapRemotePasswordBearerSession.mockRejectedValueOnce(
      new Error("Remote auth request failed (401)."),
    );
    const { addSavedEnvironment } = await import("./service");
    await expect(
      addSavedEnvironment({ label: "PC", host: "remote.example.com", password: "admin-secret" }),
    ).rejects.toThrow("Remote auth request failed (401).");
    expect(mockBootstrapRemotePasswordBearerSession).toHaveBeenCalledOnce();
    expect(mockPersistSavedEnvironmentRecord).not.toHaveBeenCalled();
    expect(mockWriteSavedEnvironmentBearerToken).not.toHaveBeenCalled();
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("rolls back password login metadata if bearer storage fails", async () => {
    const { addSavedEnvironment } = await import("./service");
    await expect(
      addSavedEnvironment({ label: "PC", host: "remote.example.com", password: "admin-secret" }),
    ).rejects.toThrow("Unable to persist saved environment credentials.");
    expect(mockSetSavedEnvironmentRegistry).toHaveBeenCalledWith([]);
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it.each([
    { password: "  " },
    { password: "secret", pairingCode: "code" },
    { password: "secret", pairingUrl: "https://remote.example.com/pair#token=code" },
  ])(
    "rejects empty or ambiguous password inputs before contacting the server",
    async (credential) => {
      const { addSavedEnvironment } = await import("./service");
      await expect(
        addSavedEnvironment({ label: "PC", host: "remote.example.com", ...credential }),
      ).rejects.toThrow();
      expect(mockFetchRemoteEnvironmentDescriptor).not.toHaveBeenCalled();
      expect(mockBootstrapRemotePasswordBearerSession).not.toHaveBeenCalled();
    },
  );

  it("preserves unrelated records when credential rollback runs", async () => {
    mockSavedRecords = [
      {
        ...remoteRecord(),
        environmentId: EnvironmentId.make("environment-existing"),
      },
    ];
    const { addSavedEnvironment } = await import("./service");

    await expect(
      addSavedEnvironment({
        label: "Remote environment",
        host: "remote.example.com",
        pairingCode: "123456",
      }),
    ).rejects.toThrow("Unable to persist saved environment credentials.");

    expect(mockSetSavedEnvironmentRegistry).toHaveBeenCalledWith([
      expect.objectContaining({
        environmentId: EnvironmentId.make("environment-existing"),
      }),
    ]);
  });

  it("preserves the saved local name when a server reports a different label", async () => {
    mockWriteSavedEnvironmentBearerToken.mockResolvedValue(true);
    mockClientGetConfig.mockResolvedValue({
      environment: {
        environmentId: EnvironmentId.make("environment-1"),
        label: "Build server",
      },
    });
    const { addSavedEnvironment } = await import("./service");

    await addSavedEnvironment({
      label: "remote.example.com",
      host: "remote.example.com",
      pairingCode: "123456",
    });

    expect(mockRename).not.toHaveBeenCalled();
    expect(mockSavedRecords[0]?.label).toBe("remote.example.com");
  });

  it("saves offline edits locally without reading or replacing the saved credential", async () => {
    const record = remoteRecord();
    mockSavedRecords = [record];
    const { updateSavedEnvironment } = await import("./service");
    await updateSavedEnvironment(record.environmentId, {
      label: "New name",
      host: "10.0.0.108",
      port: "3775",
    });
    expect(mockPersistSavedEnvironmentRecord).toHaveBeenCalledExactlyOnceWith({
      ...record,
      label: "New name",
      httpBaseUrl: "https://10.0.0.108:3775/",
      wsBaseUrl: "wss://10.0.0.108:3775/",
    });
    expect(mockSavedRecords[0]).toMatchObject({
      environmentId: record.environmentId,
      label: "New name",
      httpBaseUrl: "https://10.0.0.108:3775/",
    });
    expect(mockReadSavedEnvironmentBearerToken).not.toHaveBeenCalled();
    expect(mockWriteSavedEnvironmentBearerToken).not.toHaveBeenCalled();
    expect(mockRemoveSavedEnvironmentBearerToken).not.toHaveBeenCalled();
    expect(mockFetchRemoteEnvironmentDescriptor).not.toHaveBeenCalled();
    expect(mockCreateEnvironmentConnection).not.toHaveBeenCalled();
  });

  it("leaves the current connection and record intact when an edit cannot be persisted", async () => {
    const record = remoteRecord();
    mockSavedRecords = [record];
    mockReadSavedEnvironmentBearerToken.mockResolvedValue("existing-bearer");
    const { reconnectSavedEnvironment, updateSavedEnvironment, readEnvironmentConnection } =
      await import("./service");
    await reconnectSavedEnvironment(record.environmentId);
    const original = readEnvironmentConnection(record.environmentId);
    mockPersistSavedEnvironmentRecord.mockRejectedValueOnce(new Error("Storage unavailable"));
    await expect(
      updateSavedEnvironment(record.environmentId, {
        label: "New name",
        host: "new.example",
        port: "8443",
      }),
    ).rejects.toThrow("Storage unavailable");
    expect(readEnvironmentConnection(record.environmentId)).toBe(original);
    expect(mockSavedRecords[0]).toMatchObject(record);
    expect(mockRemoveSavedEnvironmentBearerToken).not.toHaveBeenCalled();
  });

  it("retires the old transport before publishing an edited address", async () => {
    const record = remoteRecord();
    mockSavedRecords = [record];
    mockReadSavedEnvironmentBearerToken.mockResolvedValue("existing-bearer");
    const { reconnectSavedEnvironment, updateSavedEnvironment, readEnvironmentConnection } =
      await import("./service");
    await reconnectSavedEnvironment(record.environmentId);
    const connection = readEnvironmentConnection(record.environmentId)!;
    const disposed = vi.spyOn(connection, "dispose").mockImplementation(async () => {
      expect(mockSavedRecords[0]?.httpBaseUrl).toBe(record.httpBaseUrl);
    });
    await updateSavedEnvironment(record.environmentId, {
      label: "Moved",
      host: "new.example",
      port: "8443",
    });
    expect(disposed).toHaveBeenCalledOnce();
    expect(readEnvironmentConnection(record.environmentId)).toBeNull();
    expect(mockClearRuntime).toHaveBeenCalledWith(record.environmentId);
    expect(mockRemoveSavedEnvironmentBearerToken).not.toHaveBeenCalled();
  });

  it("keeps the live transport when only the local name changes", async () => {
    const record = remoteRecord();
    mockSavedRecords = [record];
    mockReadSavedEnvironmentBearerToken.mockResolvedValue("existing-bearer");
    const { reconnectSavedEnvironment, updateSavedEnvironment, readEnvironmentConnection } =
      await import("./service");
    await reconnectSavedEnvironment(record.environmentId);
    const connection = readEnvironmentConnection(record.environmentId)!;
    const disposed = vi.spyOn(connection, "dispose");
    await updateSavedEnvironment(record.environmentId, {
      label: "My box",
      host: "remote.example.com",
      port: "443",
    });
    expect(readEnvironmentConnection(record.environmentId)).toBe(connection);
    expect(disposed).not.toHaveBeenCalled();
    expect(mockClearRuntime).not.toHaveBeenCalled();
    expect(mockSavedRecords[0]?.label).toBe("My box");
  });

  it.each([false, true])(
    "fences an old pending connection after an address edit (late auth failure: %s)",
    async (authFailure) => {
      const record = remoteRecord();
      mockSavedRecords = [record];
      mockReadSavedEnvironmentBearerToken.mockResolvedValue("existing-bearer");
      let finish!: () => void;
      mockFetchRemoteSessionState.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = () =>
              authFailure
                ? reject({ status: 401 })
                : resolve({ authenticated: true, role: "owner" });
          }),
      );
      mockIsRemoteEnvironmentAuthHttpError.mockImplementation(
        (error) => (error as { status?: number })?.status === 401,
      );
      const { reconnectSavedEnvironment, updateSavedEnvironment, readEnvironmentConnection } =
        await import("./service");
      const opening = reconnectSavedEnvironment(record.environmentId);
      try {
        await vi.waitFor(() => expect(mockFetchRemoteSessionState).toHaveBeenCalledOnce());
        await updateSavedEnvironment(record.environmentId, {
          label: "Moved",
          host: "new.example",
          port: "8443",
        });
        mockPatchRuntime.mockClear();
        finish();
        await opening;
        expect(readEnvironmentConnection(record.environmentId)).toBeNull();
        expect(mockPatchRuntime).not.toHaveBeenCalled();
        expect(mockRemoveSavedEnvironmentBearerToken).not.toHaveBeenCalled();
        expect(mockSavedRecords[0]).toMatchObject({
          label: "Moved",
          httpBaseUrl: "https://new.example:8443/",
        });
      } finally {
        finish?.();
        await opening;
      }
    },
  );

  it("removes an expired bearer token and requires pairing again", async () => {
    mockWriteSavedEnvironmentBearerToken.mockResolvedValue(true);
    const authError = { status: 401, message: "Unauthorized" };
    mockFetchRemoteSessionState.mockRejectedValueOnce(authError);
    mockIsRemoteEnvironmentAuthHttpError.mockImplementation((error) => error === authError);
    const { addSavedEnvironment } = await import("./service");

    await expect(
      addSavedEnvironment({
        label: "Remote environment",
        host: "remote.example.com",
        pairingCode: "123456",
      }),
    ).rejects.toThrow("Saved environment credential expired. Add it again to sign in.");

    expect(mockRemoveSavedEnvironmentBearerToken).toHaveBeenCalledWith(
      EnvironmentId.make("environment-1"),
    );
  });

  it("disconnects without deleting the saved record or bearer token", async () => {
    mockSavedRecords = [remoteRecord()];
    const { disconnectSavedEnvironment } = await import("./service");

    await disconnectSavedEnvironment(EnvironmentId.make("environment-1"));

    expect(mockRemove).not.toHaveBeenCalled();
    expect(mockRemoveSavedEnvironmentBearerToken).not.toHaveBeenCalled();
  });

  it("cancels a pending saved environment connection", async () => {
    mockSavedRecords = [remoteRecord()];
    mockReadSavedEnvironmentBearerToken.mockResolvedValue("bearer-token");
    const dispose = vi.fn(async () => undefined);
    mockCreateEnvironmentConnection.mockImplementation(
      (input: {
        knownEnvironment: { environmentId: EnvironmentId };
        client: unknown;
        onConfigSnapshot?: (config: Awaited<ReturnType<typeof mockClientGetConfig>>) => void;
      }) => {
        queueMicrotask(async () => {
          input.onConfigSnapshot?.(await mockClientGetConfig());
        });
        return {
          kind: "saved" as const,
          environmentId: input.knownEnvironment.environmentId,
          knownEnvironment: input.knownEnvironment,
          client: input.client,
          ensureBootstrapped: async () => undefined,
          reconnect: async () => undefined,
          dispose,
        };
      },
    );
    let resolveSessionState!: (value: { authenticated: true; role: "owner" }) => void;
    let signalSessionStateStarted!: () => void;
    const sessionStateStarted = new Promise<void>((resolve) => {
      signalSessionStateStarted = resolve;
    });
    mockFetchRemoteSessionState.mockImplementation(() => {
      signalSessionStateStarted();
      return new Promise((resolve) => {
        resolveSessionState = resolve;
      });
    });
    const { disconnectSavedEnvironment, listEnvironmentConnections, reconnectSavedEnvironment } =
      await import("./service");

    const reconnectPromise = reconnectSavedEnvironment(EnvironmentId.make("environment-1"));
    await sessionStateStarted;
    expect(mockFetchRemoteSessionState).toHaveBeenCalledOnce();
    await disconnectSavedEnvironment(EnvironmentId.make("environment-1"));
    resolveSessionState({ authenticated: true, role: "owner" });
    await expect(reconnectPromise).resolves.toBeUndefined();

    expect(listEnvironmentConnections()).toHaveLength(0);
    expect(dispose).toHaveBeenCalledOnce();
    expect(mockPatchRuntime).not.toHaveBeenCalledWith(
      EnvironmentId.make("environment-1"),
      expect.objectContaining({ connectionState: "error" }),
    );
  });

  it("transitions to requires-auth and clears stored bearer when session is unauthenticated and ws-token returns 401", async () => {
    const record = remoteRecord();
    mockSavedRecords = [record];
    mockReadSavedEnvironmentBearerToken.mockResolvedValue("expired-bearer");
    const wsAuthError = { status: 401, message: "Unauthorized" };
    mockIsRemoteEnvironmentAuthHttpError.mockImplementation((error) => error === wsAuthError);
    mockResolveRemoteWebSocketConnectionUrl.mockRejectedValueOnce(wsAuthError);
    mockClientGetConfig.mockRejectedValueOnce(new Error("RpcClientError: socket failed"));
    mockFetchRemoteSessionState.mockResolvedValueOnce({ authenticated: false });

    const { WsTransport } = await import("../../rpc/wsTransport");
    vi.mocked(WsTransport).mockImplementationOnce(function (
      urlProvider: () => Promise<string>,
      handlers: {
        onSessionStart?: () => void;
        onAttempt?: (socketUrl: string | null) => void;
        shouldRetryUrlError?: (error: unknown) => boolean;
        onTerminalError?: (message: string) => void;
      },
    ) {
      queueMicrotask(async () => {
        handlers.onSessionStart?.();
        handlers.onAttempt?.(null);
        try {
          await urlProvider();
        } catch (error) {
          expect(handlers.shouldRetryUrlError?.(error)).toBe(false);
          handlers.onTerminalError?.("Unable to connect to the Cafe Code server WebSocket.");
        }
      });
      return undefined as never;
    } as never);

    mockCreateEnvironmentConnection.mockImplementationOnce((input) => ({
      kind: "saved" as const,
      environmentId: input.knownEnvironment.environmentId,
      knownEnvironment: input.knownEnvironment,
      client: input.client,
      ensureBootstrapped: async () => undefined,
      reconnect: async () => undefined,
      dispose: async () => undefined,
    }));

    const { reconnectSavedEnvironment, readEnvironmentConnection } = await import("./service");

    await expect(reconnectSavedEnvironment(record.environmentId)).rejects.toThrow(
      "Saved environment credential expired. Add it again to sign in.",
    );

    expect(mockPatchRuntime).toHaveBeenCalledWith(
      record.environmentId,
      expect.objectContaining({
        authState: "requires-auth",
        role: null,
      }),
    );
    expect(mockPatchRuntime).toHaveBeenCalledWith(
      record.environmentId,
      expect.objectContaining({
        connectionState: "error",
        reconnectPhase: "exhausted",
        lastError: expect.stringMatching(/credential.*expired/i),
      }),
    );
    expect(mockRemoveSavedEnvironmentBearerToken).toHaveBeenCalledExactlyOnceWith(
      record.environmentId,
    );
    expect(readEnvironmentConnection(record.environmentId)).toBeNull();
  });

  it("retires an in-flight failing connection before direct addSavedEnvironment persists and connects the new credential", async () => {
    const record = remoteRecord();
    mockSavedRecords = [record];
    mockReadSavedEnvironmentBearerToken.mockResolvedValue("old-expired-bearer");
    mockWriteSavedEnvironmentBearerToken.mockResolvedValue(true);
    mockBootstrapRemoteBearerSession.mockResolvedValueOnce({
      sessionToken: "new-fresh-bearer",
      role: "owner",
    });

    const authError = { status: 401, message: "Unauthorized" };
    mockIsRemoteEnvironmentAuthHttpError.mockImplementation((error) => error === authError);

    let rejectOldSessionState!: (reason: unknown) => void;
    let signalOldSessionStateStarted!: () => void;
    const oldSessionStateStarted = new Promise<void>((resolve) => {
      signalOldSessionStateStarted = resolve;
    });
    mockFetchRemoteSessionState
      .mockImplementationOnce(() => {
        signalOldSessionStateStarted();
        return new Promise((_, reject) => {
          rejectOldSessionState = reject;
        });
      })
      .mockResolvedValueOnce({ authenticated: true, role: "owner" });

    const { addSavedEnvironment, readEnvironmentConnection, reconnectSavedEnvironment } =
      await import("./service");

    const pendingReconnect = reconnectSavedEnvironment(record.environmentId);
    await oldSessionStateStarted;

    try {
      const added = await addSavedEnvironment({
        label: "Remote environment",
        host: "remote.example.com",
        pairingCode: "123456",
      });
      mockPatchRuntime.mockClear();
      rejectOldSessionState(authError);
      await expect(pendingReconnect).resolves.toBeUndefined();

      expect(added.environmentId).toBe(record.environmentId);
      expect(mockWriteSavedEnvironmentBearerToken).toHaveBeenCalledExactlyOnceWith(
        record.environmentId,
        "new-fresh-bearer",
      );
      expect(mockRemoveSavedEnvironmentBearerToken).not.toHaveBeenCalled();
      expect(mockFetchRemoteSessionState).toHaveBeenNthCalledWith(1, {
        httpBaseUrl: record.httpBaseUrl,
        bearerToken: "old-expired-bearer",
      });
      expect(mockFetchRemoteSessionState).toHaveBeenNthCalledWith(2, {
        httpBaseUrl: record.httpBaseUrl,
        bearerToken: "new-fresh-bearer",
      });
      expect(mockCreateEnvironmentConnection).toHaveBeenCalledTimes(2);
      expect(readEnvironmentConnection(record.environmentId)).not.toBeNull();
      expect(mockPatchRuntime).not.toHaveBeenCalled();
    } finally {
      rejectOldSessionState(authError);
      await pendingReconnect.catch(() => undefined);
    }
  });

  it.each([true, false])(
    "ignores an in-flight reconnect refreshMetadata (authenticated: %s) after disconnectSavedEnvironment disposes the connection",
    async (authenticated) => {
      const record = remoteRecord();
      mockSavedRecords = [record];
      mockReadSavedEnvironmentBearerToken.mockResolvedValue("existing-bearer");

      mockCreateEnvironmentConnection.mockImplementation((input) => {
        queueMicrotask(async () => {
          input.onConfigSnapshot?.(await mockClientGetConfig());
        });
        return {
          kind: "saved" as const,
          environmentId: input.knownEnvironment.environmentId,
          knownEnvironment: input.knownEnvironment,
          client: input.client,
          ensureBootstrapped: async () => undefined,
          reconnect: async () => {
            await input.refreshMetadata?.();
          },
          dispose: async () => undefined,
        };
      });

      let resolveLateSessionState!: (value: { authenticated: boolean; role?: "owner" }) => void;
      let signalLateSessionStateStarted!: () => void;
      const lateSessionStateStarted = new Promise<void>((resolve) => {
        signalLateSessionStateStarted = resolve;
      });
      mockFetchRemoteSessionState
        .mockResolvedValueOnce({ authenticated: true, role: "owner" })
        .mockImplementationOnce(() => {
          signalLateSessionStateStarted();
          return new Promise((resolve) => {
            resolveLateSessionState = resolve;
          });
        });

      const { disconnectSavedEnvironment, readEnvironmentConnection, reconnectSavedEnvironment } =
        await import("./service");

      await reconnectSavedEnvironment(record.environmentId);
      expect(readEnvironmentConnection(record.environmentId)).not.toBeNull();

      const inFlightReconnect = reconnectSavedEnvironment(record.environmentId);
      await lateSessionStateStarted;

      try {
        await disconnectSavedEnvironment(record.environmentId);
        mockPatchRuntime.mockClear();

        resolveLateSessionState(
          authenticated ? { authenticated: true, role: "owner" } : { authenticated: false },
        );
        await expect(inFlightReconnect).resolves.toBeUndefined();

        expect(readEnvironmentConnection(record.environmentId)).toBeNull();
        expect(mockPatchRuntime).not.toHaveBeenCalled();
        expect(mockRemoveSavedEnvironmentBearerToken).not.toHaveBeenCalled();
      } finally {
        resolveLateSessionState({ authenticated: true, role: "owner" });
        await inFlightReconnect.catch(() => undefined);
      }
    },
  );

  it("refuses adding the primary server's own id over a direct pairing code before sending any credential", async () => {
    const primaryId = EnvironmentId.make("primary-self-env");
    writePrimaryEnvironmentDescriptor(makePrimaryDescriptor(primaryId, "This computer"));
    mockResolveRemotePairingTarget.mockReturnValue({
      httpBaseUrl: "http://192.168.1.50:3773/",
      wsBaseUrl: "ws://192.168.1.50:3773/",
      credential: "one-time-pairing-code",
    });
    mockFetchRemoteEnvironmentDescriptor.mockResolvedValue({
      environmentId: primaryId,
      label: "This computer",
    });
    mockWriteSavedEnvironmentBearerToken.mockResolvedValue(true);

    const { addSavedEnvironment } = await import("./service");
    await expect(
      addSavedEnvironment({
        label: "LAN alias for self",
        host: "192.168.1.50:3773",
        pairingCode: "one-time-pairing-code",
      }),
    ).rejects.toThrow("This server is already connected as your primary server.");

    expect(mockFetchRemoteEnvironmentDescriptor).toHaveBeenCalledTimes(1);
    expect(mockBootstrapRemoteBearerSession).not.toHaveBeenCalled();
    expect(mockBootstrapRemotePasswordBearerSession).not.toHaveBeenCalled();
    expect(mockPersistSavedEnvironmentRecord).not.toHaveBeenCalled();
    expect(mockWriteSavedEnvironmentBearerToken).not.toHaveBeenCalled();
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("refuses adding the primary server's own id with a password before sending the password", async () => {
    const primaryId = EnvironmentId.make("primary-self-env-pw");
    writePrimaryEnvironmentDescriptor(makePrimaryDescriptor(primaryId, "This computer"));
    mockResolveRemoteServerTarget.mockReturnValue({
      httpBaseUrl: "https://self.tailnet.ts.net/",
      wsBaseUrl: "wss://self.tailnet.ts.net/",
    });
    mockFetchRemoteEnvironmentDescriptor.mockResolvedValue({
      environmentId: primaryId,
      label: "This computer",
    });
    mockWriteSavedEnvironmentBearerToken.mockResolvedValue(true);

    const { addSavedEnvironment } = await import("./service");
    await expect(
      addSavedEnvironment({
        label: "Tailnet alias for self",
        host: "self.tailnet.ts.net",
        password: "admin-password",
      }),
    ).rejects.toThrow("This server is already connected as your primary server.");

    expect(mockFetchRemoteEnvironmentDescriptor).toHaveBeenCalledTimes(1);
    expect(mockBootstrapRemotePasswordBearerSession).not.toHaveBeenCalled();
    expect(mockBootstrapRemoteBearerSession).not.toHaveBeenCalled();
    expect(mockPersistSavedEnvironmentRecord).not.toHaveBeenCalled();
    expect(mockWriteSavedEnvironmentBearerToken).not.toHaveBeenCalled();
  });

  it("removes a pre-existing bad saved entry matching primary without clearing primary state, subscriptions, or outbox", async () => {
    const primaryId = EnvironmentId.make("primary-existing-bad");
    const threadId = ThreadId.make("primary-thread-1");
    writePrimaryEnvironmentDescriptor(makePrimaryDescriptor(primaryId, "Primary server"));
    const unsubscribePrimaryThread = vi.fn();
    const subscribePrimaryThread = vi.fn(() => unsubscribePrimaryThread);
    mockCreateEnvironmentConnection.mockImplementationOnce(
      (input: {
        kind: "primary" | "saved";
        knownEnvironment: { environmentId: EnvironmentId };
        client: unknown;
      }) => ({
        kind: input.kind,
        environmentId: input.knownEnvironment.environmentId,
        knownEnvironment: input.knownEnvironment,
        client: {
          ...(input.client as Record<string, unknown>),
          orchestration: {
            subscribeThread: subscribePrimaryThread,
            repairAssistantMessageFromProviderJournal: vi.fn(),
            repairThreadAssistantMessages: vi.fn(),
          },
        },
        ensureBootstrapped: async () => undefined,
        reconnect: async () => undefined,
        dispose: async () => undefined,
      }),
    );

    const { useStore } = await import("~/store");
    const removeEnvironmentStateSpy = vi.spyOn(useStore.getState(), "removeEnvironmentState");
    const composerOutbox = await import("~/composerOutbox");
    const retireOutboxSpy = vi.spyOn(composerOutbox, "retireComposerOutbox");
    const {
      getPrimaryEnvironmentConnection,
      readEnvironmentConnection,
      removeSavedEnvironment,
      retainThreadDetailSubscription,
    } = await import("./service");

    const primaryConnection = getPrimaryEnvironmentConnection();
    expect(primaryConnection.kind).toBe("primary");
    const releaseDetail = retainThreadDetailSubscription(primaryId, threadId);
    expect(subscribePrimaryThread).toHaveBeenCalledTimes(1);

    mockSavedRecords = [
      {
        environmentId: primaryId,
        label: "Accidental self entry",
        httpBaseUrl: "http://127.0.0.1:3773/",
        wsBaseUrl: "ws://127.0.0.1:3773/",
        createdAt: "2026-04-14T00:00:00.000Z",
        lastConnectedAt: null,
      },
    ];

    try {
      await removeSavedEnvironment(primaryId);

      expect(mockRemove).toHaveBeenCalledExactlyOnceWith(primaryId);
      expect(mockRemoveSavedEnvironmentBearerToken).toHaveBeenCalledExactlyOnceWith(primaryId);
      expect(mockClearRuntime).toHaveBeenCalledExactlyOnceWith(primaryId);
      expect(readEnvironmentConnection(primaryId)).toBe(primaryConnection);
      expect(removeEnvironmentStateSpy).not.toHaveBeenCalled();
      expect(retireOutboxSpy).not.toHaveBeenCalled();
      expect(unsubscribePrimaryThread).not.toHaveBeenCalled();
    } finally {
      releaseDetail();
      removeEnvironmentStateSpy.mockRestore();
      retireOutboxSpy.mockRestore();
    }
  });

  it("still adds and removes a normal remote environment as before", async () => {
    const primaryId = EnvironmentId.make("primary-normal");
    const remoteId = EnvironmentId.make("environment-1");
    writePrimaryEnvironmentDescriptor(makePrimaryDescriptor(primaryId, "Primary server"));
    mockWriteSavedEnvironmentBearerToken.mockResolvedValue(true);
    const { useStore } = await import("~/store");
    const removeEnvironmentStateSpy = vi.spyOn(useStore.getState(), "removeEnvironmentState");
    const { addSavedEnvironment, readEnvironmentConnection, removeSavedEnvironment } =
      await import("./service");

    try {
      const added = await addSavedEnvironment({
        label: "Remote box",
        host: "remote.example.com",
        pairingCode: "valid-code",
      });
      expect(added.environmentId).toBe(remoteId);
      expect(mockBootstrapRemoteBearerSession).toHaveBeenCalledTimes(1);
      expect(readEnvironmentConnection(remoteId)?.kind).toBe("saved");

      await removeSavedEnvironment(remoteId);
      expect(readEnvironmentConnection(remoteId)).toBeNull();
      expect(mockRemove).toHaveBeenCalledExactlyOnceWith(remoteId);
      expect(mockRemoveSavedEnvironmentBearerToken).toHaveBeenCalledExactlyOnceWith(remoteId);
      expect(removeEnvironmentStateSpy).toHaveBeenCalledExactlyOnceWith(remoteId);
    } finally {
      removeEnvironmentStateSpy.mockRestore();
    }
  });
});

function makePrimaryDescriptor(environmentId: EnvironmentId, label: string) {
  return {
    environmentId,
    label,
    platform: { os: "darwin" as const, arch: "arm64" as const },
    serverVersion: "0.0.0",
    capabilities: { repositoryIdentity: true },
  };
}
