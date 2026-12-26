import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ORCHESTRATION_WS_METHODS,
  OrchestrationRpcSchemas,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerConfigStreamEvent,
  ServerLifecycleStreamEvent,
  WS_METHODS,
  type ServerConfig,
  type ServerProvider,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createEnvironmentConnection, type EnvironmentConnection } from "./connection";
import { getWsConnectionStatus, resetWsConnectionStateForTests } from "~/rpc/wsConnectionState";
import { createWsRpcClient, type WsRpcClient } from "~/rpc/wsRpcClient";
import { WsTransport } from "~/rpc/wsTransport";

const encodeConfigStreamEvent = Schema.encodeSync(ServerConfigStreamEvent);
const encodeLifecycleStreamEvent = Schema.encodeSync(ServerLifecycleStreamEvent);
const encodeShellStreamItem = Schema.encodeSync(OrchestrationRpcSchemas.subscribeShell.output);

function dispatchWithTransportSemantics<TEvent>(
  listeners: ReadonlySet<(event: TEvent) => void>,
  event: TEvent,
) {
  for (const listener of Array.from(listeners)) {
    try {
      listener(event);
    } catch {
      // Match WsTransport.runStreamOnSession, which isolates listener throws.
    }
  }
}

function createTestClient() {
  const lifecycleListeners = new Set<(event: any) => void>();
  const configListeners = new Set<(event: any) => void>();
  const shellListeners = new Set<(event: any) => void>();
  let shellResubscribe: (() => void) | undefined;

  const client = {
    dispose: vi.fn(async () => undefined),
    reconnect: vi.fn(async () => {
      shellResubscribe?.();
    }),
    server: {
      getConfig: vi.fn(async () => ({
        environment: {
          environmentId: EnvironmentId.make("env-1"),
        },
      })),
      subscribeConfig: vi.fn((listener: (event: any) => void) => {
        configListeners.add(listener);
        return () => configListeners.delete(listener);
      }),
      subscribeLifecycle: vi.fn((listener: (event: any) => void) => {
        lifecycleListeners.add(listener);
        return () => lifecycleListeners.delete(listener);
      }),
      subscribeAuthAccess: () => () => undefined,
      refreshProviders: vi.fn(async () => undefined),
      loginProvider: vi.fn(async () => undefined),
      installProvider: vi.fn(async () => undefined),
      updateProvider: vi.fn(async () => undefined),
      restartProviderRuntime: vi.fn(async () => undefined),
      upsertKeybinding: vi.fn(async () => undefined),
      getSettings: vi.fn(async () => undefined),
      updateSettings: vi.fn(async () => undefined),
      getClientSettings: vi.fn(async () => undefined),
      updateClientSettings: vi.fn(async () => undefined),
    },
    orchestration: {
      dispatchCommand: vi.fn(async () => undefined),
      repairAssistantMessageFromProviderJournal: vi.fn(),
      repairThreadAssistantMessages: vi.fn(),
      subscribeShell: vi.fn(
        (
          listener: (event: any) => void,
          options?: { onResubscribe?: () => void; retryNonTransportErrors?: boolean },
        ) => {
          shellListeners.add(listener);
          shellResubscribe = options?.onResubscribe;
          queueMicrotask(() => {
            listener({
              kind: "snapshot",
              snapshot: {
                snapshotSequence: 1,
                projects: [],
                threads: [],
                updatedAt: "2026-04-12T00:00:00.000Z",
              },
            });
          });
          return () => {
            shellListeners.delete(listener);
            if (shellResubscribe === options?.onResubscribe) {
              shellResubscribe = undefined;
            }
          };
        },
      ),
      subscribeThread: vi.fn(() => () => undefined),
    },
    projects: {
      writeFile: vi.fn(async () => undefined),
    },
    shell: {
      openInEditor: vi.fn(async () => undefined),
    },
  } as unknown as WsRpcClient;

  return {
    client,
    readShellSubscribeOptions: () =>
      (client.orchestration.subscribeShell as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as
        | { onResubscribe?: () => void; retryNonTransportErrors?: boolean }
        | undefined,
    emitWelcome: (environmentId: EnvironmentId) => {
      dispatchWithTransportSemantics(lifecycleListeners, {
        type: "welcome",
        payload: {
          environment: {
            environmentId,
          },
        },
      });
    },
    emitConfigSnapshot: (environmentId: EnvironmentId) => {
      dispatchWithTransportSemantics(configListeners, {
        type: "snapshot",
        config: {
          environment: {
            environmentId,
          },
        },
      });
    },
    emitConfigEvent: (event: ServerConfigStreamEvent) => {
      dispatchWithTransportSemantics(configListeners, event);
    },
    emitShellSnapshot: (snapshotSequence: number) => {
      dispatchWithTransportSemantics(shellListeners, {
        kind: "snapshot",
        snapshot: {
          snapshotSequence,
          projects: [],
          threads: [],
          updatedAt: "2026-04-12T00:00:00.000Z",
        },
      });
    },
    getListenerCounts: () => ({
      lifecycle: lifecycleListeners.size,
      config: configListeners.size,
      shell: shellListeners.size,
    }),
  };
}

describe("createEnvironmentConnection", () => {
  it("delivers saved-provider status changes after the identity snapshot and retires disposed callbacks", async () => {
    const environmentId = EnvironmentId.make("env-1");
    const { client, emitConfigEvent, emitConfigSnapshot } = createTestClient();
    const onProviderStatuses = vi.fn();
    const connection = createEnvironmentConnection({
      kind: "saved",
      knownEnvironment: {
        id: "env-1",
        label: "Remote env",
        source: "manual",
        target: { httpBaseUrl: "http://example.test", wsBaseUrl: "ws://example.test" },
        environmentId,
      },
      client,
      applyShellEvent: vi.fn(),
      syncShellSnapshot: vi.fn(),
      onProviderStatuses,
    });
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
    const update: ServerConfigStreamEvent = {
      version: 1,
      type: "providerStatuses",
      payload: { providers: [provider] },
    };
    emitConfigEvent(update);
    expect(onProviderStatuses).not.toHaveBeenCalled();
    emitConfigSnapshot(environmentId);
    emitConfigEvent(update);
    expect(onProviderStatuses).toHaveBeenCalledExactlyOnceWith(update.payload);
    emitConfigEvent({ ...update, payload: { providers: [] } });
    expect(onProviderStatuses).toHaveBeenLastCalledWith({ providers: [] });
    expect(client.server.getConfig).not.toHaveBeenCalled();
    expect(client.server.refreshProviders).not.toHaveBeenCalled();
    const retainedCallback = vi.mocked(client.server.subscribeConfig).mock.calls[0]?.[0];
    await connection.dispose();
    retainedCallback?.(update);
    expect(onProviderStatuses).toHaveBeenCalledTimes(2);
  });

  it("delivers selected saved-server settings metadata after its snapshot and retires disposed callbacks", async () => {
    const environmentId = EnvironmentId.make("env-1");
    const { client, emitConfigEvent, emitConfigSnapshot } = createTestClient();
    const onSettingsUpdated = vi.fn();
    const connection = createEnvironmentConnection({
      kind: "saved",
      knownEnvironment: {
        id: "env-1",
        label: "Remote env",
        source: "manual",
        target: { httpBaseUrl: "http://example.test", wsBaseUrl: "ws://example.test" },
        environmentId,
      },
      client,
      applyShellEvent: vi.fn(),
      syncShellSnapshot: vi.fn(),
      onSettingsUpdated,
    });
    const id = ProviderInstanceId.make("saved-debug-account");
    const update: ServerConfigStreamEvent = {
      version: 1,
      type: "settingsUpdated",
      payload: {
        settings: DEFAULT_SERVER_SETTINGS,
        providerDataProfiles: {
          [id]: { scope: "unconfigured", nativeHome: "saved-server-private-target" },
        },
      },
    };
    emitConfigEvent(update);
    expect(onSettingsUpdated).not.toHaveBeenCalled();
    emitConfigSnapshot(environmentId);
    emitConfigEvent(update);
    expect(onSettingsUpdated).toHaveBeenLastCalledWith(update.payload);
    const legacy: ServerConfigStreamEvent = {
      version: 1,
      type: "settingsUpdated",
      payload: { settings: DEFAULT_SERVER_SETTINGS },
    };
    emitConfigEvent(legacy);
    expect(onSettingsUpdated).toHaveBeenLastCalledWith({ settings: DEFAULT_SERVER_SETTINGS });
    expect(onSettingsUpdated).toHaveBeenCalledTimes(2);
    expect(client.server.getConfig).not.toHaveBeenCalled();
    expect(client.server.refreshProviders).not.toHaveBeenCalled();
    const retainedCallback = vi.mocked(client.server.subscribeConfig).mock.calls[0]?.[0];
    await connection.dispose();
    retainedCallback?.(update);
    expect(onSettingsUpdated).toHaveBeenCalledTimes(2);
  });
  it("bootstraps from the shell subscription snapshot", async () => {
    const environmentId = EnvironmentId.make("env-1");
    const { client, readShellSubscribeOptions } = createTestClient();
    const syncShellSnapshot = vi.fn();

    const connection = createEnvironmentConnection({
      kind: "saved",
      knownEnvironment: {
        id: "env-1",
        label: "Remote env",
        source: "manual",
        target: {
          httpBaseUrl: "http://example.test",
          wsBaseUrl: "ws://example.test",
        },
        environmentId,
      },
      client,
      applyShellEvent: vi.fn(),
      syncShellSnapshot,
    });

    await connection.ensureBootstrapped();

    expect(syncShellSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ snapshotSequence: 1 }),
      environmentId,
    );
    expect(readShellSubscribeOptions()).toMatchObject({
      retryNonTransportErrors: true,
    });

    await connection.dispose();
  });

  it("retires the connection on welcome identity drift even when the stream dispatcher catches throws", async () => {
    const environmentId = EnvironmentId.make("env-1");
    const { client, emitWelcome, emitShellSnapshot, getListenerCounts } = createTestClient();
    const onWelcome = vi.fn();
    const syncShellSnapshot = vi.fn();
    const refreshMetadata = vi.fn(async () => undefined);

    const connection = createEnvironmentConnection({
      kind: "saved",
      knownEnvironment: {
        id: "env-1",
        label: "Remote env",
        source: "manual",
        target: {
          httpBaseUrl: "http://example.test",
          wsBaseUrl: "ws://example.test",
        },
        environmentId,
      },
      client,
      refreshMetadata,
      onWelcome,
      applyShellEvent: vi.fn(),
      syncShellSnapshot,
    });

    emitWelcome(EnvironmentId.make("env-2"));

    expect(onWelcome).not.toHaveBeenCalled();
    expect(client.dispose).toHaveBeenCalledOnce();
    expect(getListenerCounts()).toEqual({ lifecycle: 0, config: 0, shell: 0 });

    emitShellSnapshot(2);
    expect(syncShellSnapshot).not.toHaveBeenCalled();

    await expect(connection.ensureBootstrapped()).rejects.toThrow(
      "Environment connection env-1 changed identity to env-2 via server lifecycle welcome.",
    );
    await expect(connection.reconnect()).rejects.toThrow(
      "Environment connection env-1 changed identity to env-2 via server lifecycle welcome.",
    );
    expect(client.reconnect).not.toHaveBeenCalled();
    expect(refreshMetadata).not.toHaveBeenCalled();

    await connection.dispose();
    expect(client.dispose).toHaveBeenCalledOnce();
  });

  it("retires the connection on config snapshot identity drift and blocks subsequent config updates", async () => {
    const environmentId = EnvironmentId.make("env-1");
    const { client, emitConfigSnapshot, emitConfigEvent, emitShellSnapshot, getListenerCounts } =
      createTestClient();
    const onConfigSnapshot = vi.fn();
    const onProviderStatuses = vi.fn();
    const syncShellSnapshot = vi.fn();

    const connection = createEnvironmentConnection({
      kind: "saved",
      knownEnvironment: {
        id: "env-1",
        label: "Remote env",
        source: "manual",
        target: {
          httpBaseUrl: "http://example.test",
          wsBaseUrl: "ws://example.test",
        },
        environmentId,
      },
      client,
      onConfigSnapshot,
      onProviderStatuses,
      applyShellEvent: vi.fn(),
      syncShellSnapshot,
    });

    emitConfigSnapshot(EnvironmentId.make("env-2"));
    emitConfigEvent({
      version: 1,
      type: "providerStatuses",
      payload: { providers: [] },
    });
    emitShellSnapshot(2);

    expect(onConfigSnapshot).not.toHaveBeenCalled();
    expect(onProviderStatuses).not.toHaveBeenCalled();
    expect(syncShellSnapshot).not.toHaveBeenCalled();
    expect(client.dispose).toHaveBeenCalledOnce();
    expect(getListenerCounts()).toEqual({ lifecycle: 0, config: 0, shell: 0 });
    await expect(connection.ensureBootstrapped()).rejects.toThrow(
      "Environment connection env-1 changed identity to env-2 via server config snapshot.",
    );

    await connection.dispose();
  });

  it("waits for a fresh shell snapshot after reconnect", async () => {
    const environmentId = EnvironmentId.make("env-1");
    const { client, emitShellSnapshot } = createTestClient();
    const syncShellSnapshot = vi.fn();

    const connection = createEnvironmentConnection({
      kind: "saved",
      knownEnvironment: {
        id: "env-1",
        label: "Remote env",
        source: "manual",
        target: {
          httpBaseUrl: "http://example.test",
          wsBaseUrl: "ws://example.test",
        },
        environmentId,
      },
      client,
      applyShellEvent: vi.fn(),
      syncShellSnapshot,
    });

    await connection.ensureBootstrapped();

    const reconnectPromise = connection.reconnect();
    await Promise.resolve();
    expect(syncShellSnapshot).toHaveBeenCalledTimes(1);

    emitShellSnapshot(2);
    await reconnectPromise;

    expect(client.reconnect).toHaveBeenCalledTimes(1);
    expect(syncShellSnapshot).toHaveBeenCalledTimes(2);
    expect(syncShellSnapshot).toHaveBeenLastCalledWith(
      expect.objectContaining({ snapshotSequence: 2 }),
      environmentId,
    );

    await connection.dispose();
  });

  it("skips primary lifecycle/config subscriptions when no handlers are registered", async () => {
    const environmentId = EnvironmentId.make("env-1");
    const { client } = createTestClient();

    const connection = createEnvironmentConnection({
      kind: "primary",
      knownEnvironment: {
        id: "env-1",
        label: "Local env",
        source: "manual",
        target: {
          httpBaseUrl: "http://example.test",
          wsBaseUrl: "ws://example.test",
        },
        environmentId,
      },
      client,
      applyShellEvent: vi.fn(),
      syncShellSnapshot: vi.fn(),
    });

    expect(client.server.subscribeLifecycle).not.toHaveBeenCalled();
    expect(client.server.subscribeConfig).not.toHaveBeenCalled();
    expect(client.orchestration.subscribeShell).toHaveBeenCalledOnce();

    await connection.dispose();
  });
});

async function waitFor(assertion: () => void): Promise<void> {
  let lastError: unknown;
  for (let turn = 0; turn < 40; turn += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      if (vi.isFakeTimers()) {
        await vi.advanceTimersByTimeAsync(0);
      } else {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
      }
    }
  }
  throw lastError;
}

function buildWelcomeChunk(requestId: string, environmentId: EnvironmentId, sequence = 1): string {
  return JSON.stringify({
    _tag: "Chunk",
    requestId,
    values: [
      encodeLifecycleStreamEvent({
        version: 1,
        sequence,
        type: "welcome",
        payload: {
          environment: {
            environmentId,
            label: `Env ${environmentId}`,
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          },
          cwd: "/tmp/workspace",
          projectName: "workspace",
        },
      }),
    ],
  });
}

function buildConfigSnapshotChunk(requestId: string, environmentId: EnvironmentId): string {
  const config: ServerConfig = {
    environment: {
      environmentId,
      label: `Env ${environmentId}`,
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie", "bearer-session-token"],
      sessionCookieName: "t3_session",
    },
    cwd: "/tmp/workspace",
    keybindingsConfigPath: "/tmp/workspace/.config/keybindings.json",
    systemPromptPath: "/tmp/workspace/.config/system-prompt.md",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: ["cursor"],
    observability: {
      logsDirectoryPath: "/tmp/workspace/.config/logs",
      localTracingEnabled: true,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: DEFAULT_SERVER_SETTINGS,
    clientSettings: DEFAULT_CLIENT_SETTINGS,
  };
  return JSON.stringify({
    _tag: "Chunk",
    requestId,
    values: [
      encodeConfigStreamEvent({
        version: 1,
        type: "snapshot",
        config,
      }),
    ],
  });
}

function buildShellSnapshotChunk(requestId: string, snapshotSequence: number): string {
  return JSON.stringify({
    _tag: "Chunk",
    requestId,
    values: [
      encodeShellStreamItem({
        kind: "snapshot",
        snapshot: {
          snapshotSequence,
          projects: [],
          threads: [],
          updatedAt: "2026-04-12T00:00:00.000Z",
        },
      }),
    ],
  });
}

describe("createEnvironmentConnection with real WsTransport", () => {
  type WsEventType = "open" | "message" | "close" | "error";
  type WsEvent = { code?: number; data?: unknown; reason?: string; type?: string };
  type WsListener = (event?: WsEvent) => void;

  class MockWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    readyState = MockWebSocket.CONNECTING;
    readonly sent: string[] = [];
    readonly url: string;
    private readonly listeners = new Map<WsEventType, Set<WsListener>>();

    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }

    addEventListener(type: WsEventType, listener: WsListener) {
      const listeners = this.listeners.get(type) ?? new Set<WsListener>();
      listeners.add(listener);
      this.listeners.set(type, listeners);
    }

    removeEventListener(type: WsEventType, listener: WsListener) {
      this.listeners.get(type)?.delete(listener);
    }

    send(data: string) {
      this.sent.push(data);
    }

    close(code = 1000, reason = "") {
      if (this.readyState === MockWebSocket.CLOSED) {
        return;
      }
      this.readyState = MockWebSocket.CLOSED;
      this.emit("close", { code, reason, type: "close" });
    }

    open() {
      this.readyState = MockWebSocket.OPEN;
      this.emit("open", { type: "open" });
    }

    serverMessage(data: unknown) {
      this.emit("message", { data, type: "message" });
    }

    private emit(type: WsEventType, event?: WsEvent) {
      const listeners = this.listeners.get(type);
      if (!listeners) return;
      for (const listener of Array.from(listeners)) {
        listener(event);
      }
    }
  }

  const sockets: MockWebSocket[] = [];
  const connections: EnvironmentConnection[] = [];
  const originalWebSocket = globalThis.WebSocket;
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  function findStreamRequestId(socket: MockWebSocket, tag: string): string {
    const request = socket.sent
      .map((raw) => JSON.parse(raw) as { _tag?: string; id?: string; tag?: string })
      .find((message) => message._tag === "Request" && message.tag === tag);
    if (!request?.id) {
      throw new Error(`Expected stream request for ${tag}`);
    }
    return request.id;
  }

  beforeEach(() => {
    vi.useRealTimers();
    sockets.length = 0;
    connections.length = 0;
    resetWsConnectionStateForTests();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: {
          origin: "http://localhost:3020",
          hostname: "localhost",
          port: "3020",
          protocol: "http:",
        },
        desktopBridge: undefined,
      },
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { onLine: true },
    });
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.allSettled(connections.map((connection) => connection.dispose()));
    connections.length = 0;
    globalThis.WebSocket = originalWebSocket;
    if (originalWindowDescriptor) {
      Object.defineProperty(globalThis, "window", originalWindowDescriptor);
    }
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, "navigator", originalNavigatorDescriptor);
    }
    resetWsConnectionStateForTests();
    vi.restoreAllMocks();
  });

  it("retires only the affected saved connection on welcome identity drift through real WsTransport", async () => {
    vi.useFakeTimers();
    const primaryEnvId = EnvironmentId.make("env-primary");
    const savedEnvId = EnvironmentId.make("env-saved");
    const wrongEnvId = EnvironmentId.make("env-wrong");

    const primaryTransport = new WsTransport("ws://localhost:3020", {
      getConnectionLabel: () => "Primary workspace",
    });
    const primarySyncShell = vi.fn();
    const primaryConnection = createEnvironmentConnection({
      kind: "primary",
      knownEnvironment: {
        id: primaryEnvId,
        label: "Primary workspace",
        source: "window-origin",
        target: { httpBaseUrl: "http://localhost:3020", wsBaseUrl: "ws://localhost:3020" },
        environmentId: primaryEnvId,
      },
      client: createWsRpcClient(primaryTransport),
      applyShellEvent: vi.fn(),
      syncShellSnapshot: primarySyncShell,
    });
    connections.push(primaryConnection);

    await waitFor(() => expect(sockets).toHaveLength(1));
    const primarySocket = sockets[0]!;
    primarySocket.open();
    await waitFor(() => expect(getWsConnectionStatus().phase).toBe("connected"));

    const savedOnTerminalError = vi.fn();
    const savedOnWelcome = vi.fn();
    const savedSyncShell = vi.fn();
    const savedTransport = new WsTransport("wss://saved.example.test", {
      trackGlobalConnectionStatus: false,
      getConnectionLabel: () => "Saved workspace",
      onTerminalError: savedOnTerminalError,
    });
    const savedConnection = createEnvironmentConnection({
      kind: "saved",
      knownEnvironment: {
        id: savedEnvId,
        label: "Saved workspace",
        source: "manual",
        target: {
          httpBaseUrl: "https://saved.example.test",
          wsBaseUrl: "wss://saved.example.test",
        },
        environmentId: savedEnvId,
      },
      client: createWsRpcClient(savedTransport),
      onWelcome: savedOnWelcome,
      applyShellEvent: vi.fn(),
      syncShellSnapshot: savedSyncShell,
    });
    connections.push(savedConnection);

    await waitFor(() => expect(sockets).toHaveLength(2));
    const savedSocket = sockets[1]!;
    savedSocket.open();
    await waitFor(() => {
      expect(findStreamRequestId(savedSocket, WS_METHODS.subscribeServerLifecycle)).toBeTruthy();
      expect(
        findStreamRequestId(savedSocket, ORCHESTRATION_WS_METHODS.subscribeShell),
      ).toBeTruthy();
    });

    const lifecycleReqId = findStreamRequestId(savedSocket, WS_METHODS.subscribeServerLifecycle);
    const savedShellReqId = findStreamRequestId(
      savedSocket,
      ORCHESTRATION_WS_METHODS.subscribeShell,
    );
    const bootstrapPromise = savedConnection.ensureBootstrapped();

    savedSocket.serverMessage(buildWelcomeChunk(lifecycleReqId, wrongEnvId));

    await waitFor(() => {
      expect(savedOnTerminalError).toHaveBeenCalledOnce();
      expect(savedSocket.readyState).toBe(MockWebSocket.CLOSED);
    });
    await expect(bootstrapPromise).rejects.toThrow(
      `Environment connection ${savedEnvId} changed identity to ${wrongEnvId} via server lifecycle welcome.`,
    );

    expect(savedOnWelcome).not.toHaveBeenCalled();
    expect(JSON.stringify(savedOnTerminalError.mock.calls)).not.toContain(wrongEnvId);

    // Late shell frames on the closed socket cannot hydrate the retired connection.
    savedSocket.serverMessage(buildShellSnapshotChunk(savedShellReqId, 1));
    await vi.advanceTimersByTimeAsync(0);
    expect(savedSyncShell).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(2);

    await expect(savedConnection.reconnect()).rejects.toThrow(
      `Environment connection ${savedEnvId} changed identity to ${wrongEnvId} via server lifecycle welcome.`,
    );
    expect(sockets).toHaveLength(2);

    // The unrelated primary connection remains live and unaffected.
    expect(primarySocket.readyState).toBe(MockWebSocket.OPEN);
    expect(getWsConnectionStatus()).toMatchObject({
      connectionLabel: "Primary workspace",
      phase: "connected",
      reconnectPhase: "idle",
    });
    const primaryShellReqId = findStreamRequestId(
      primarySocket,
      ORCHESTRATION_WS_METHODS.subscribeShell,
    );
    primarySocket.serverMessage(buildShellSnapshotChunk(primaryShellReqId, 1));
    await waitFor(() =>
      expect(primarySyncShell).toHaveBeenCalledWith(
        expect.objectContaining({ snapshotSequence: 1 }),
        primaryEnvId,
      ),
    );
    await primaryConnection.ensureBootstrapped();

    // After closing the unrelated primary, advancing timers proves the retired
    // saved connection never schedules a replacement socket.
    await primaryConnection.dispose();
    await vi.advanceTimersByTimeAsync(128_000);
    expect(sockets).toHaveLength(2);
  });

  it("handles matching reconnect cleanly and retires on identity change during reconnect or background recovery", async () => {
    vi.useFakeTimers();
    const savedEnvId = EnvironmentId.make("env-saved");
    const hijackedEnvId = EnvironmentId.make("env-hijacked");
    const onTerminalError = vi.fn();
    const onConfigSnapshot = vi.fn();
    const onProviderStatuses = vi.fn();
    const syncShellSnapshot = vi.fn();

    const transport = new WsTransport("wss://saved.example.test", {
      trackGlobalConnectionStatus: false,
      onTerminalError,
    });
    const connection = createEnvironmentConnection({
      kind: "saved",
      knownEnvironment: {
        id: savedEnvId,
        label: "Saved workspace",
        source: "manual",
        target: {
          httpBaseUrl: "https://saved.example.test",
          wsBaseUrl: "wss://saved.example.test",
        },
        environmentId: savedEnvId,
      },
      client: createWsRpcClient(transport),
      onConfigSnapshot,
      onProviderStatuses,
      applyShellEvent: vi.fn(),
      syncShellSnapshot,
    });
    connections.push(connection);

    await waitFor(() => expect(sockets).toHaveLength(1));
    const socket1 = sockets[0]!;
    socket1.open();
    await waitFor(() => {
      expect(findStreamRequestId(socket1, WS_METHODS.subscribeServerConfig)).toBeTruthy();
      expect(findStreamRequestId(socket1, ORCHESTRATION_WS_METHODS.subscribeShell)).toBeTruthy();
    });
    const configReq1 = findStreamRequestId(socket1, WS_METHODS.subscribeServerConfig);
    const shellReq1 = findStreamRequestId(socket1, ORCHESTRATION_WS_METHODS.subscribeShell);
    socket1.serverMessage(buildConfigSnapshotChunk(configReq1, savedEnvId));
    socket1.serverMessage(
      JSON.stringify({
        _tag: "Chunk",
        requestId: configReq1,
        values: [
          encodeConfigStreamEvent({
            version: 1,
            type: "providerStatuses",
            payload: { providers: [] },
          }),
        ],
      }),
    );
    socket1.serverMessage(buildShellSnapshotChunk(shellReq1, 1));
    await waitFor(() => {
      expect(syncShellSnapshot).toHaveBeenCalledTimes(1);
      expect(onProviderStatuses).toHaveBeenCalledTimes(1);
    });
    await connection.ensureBootstrapped();

    // Explicit reconnect to matching identity succeeds normally.
    const goodReconnect = connection.reconnect();
    await waitFor(() => expect(sockets).toHaveLength(2));
    const socket2 = sockets[1]!;
    socket2.open();
    await waitFor(() => {
      expect(findStreamRequestId(socket2, WS_METHODS.subscribeServerConfig)).toBeTruthy();
      expect(findStreamRequestId(socket2, ORCHESTRATION_WS_METHODS.subscribeShell)).toBeTruthy();
    });
    const configReq2 = findStreamRequestId(socket2, WS_METHODS.subscribeServerConfig);
    const shellReq2 = findStreamRequestId(socket2, ORCHESTRATION_WS_METHODS.subscribeShell);
    socket2.serverMessage(buildConfigSnapshotChunk(configReq2, savedEnvId));
    socket2.serverMessage(buildShellSnapshotChunk(shellReq2, 2));
    await waitFor(() => {
      expect(onConfigSnapshot).toHaveBeenCalledTimes(2);
      expect(syncShellSnapshot).toHaveBeenCalledTimes(2);
    });
    await goodReconnect;
    expect(onTerminalError).not.toHaveBeenCalled();

    // Explicit reconnect where the replacement server presents a different config identity retires.
    const badReconnectResult = connection.reconnect().then(
      () => null,
      (error: unknown) => error,
    );
    await waitFor(() => expect(sockets).toHaveLength(3));
    const socket3 = sockets[2]!;
    socket3.open();
    await waitFor(() => {
      expect(findStreamRequestId(socket3, WS_METHODS.subscribeServerConfig)).toBeTruthy();
      expect(findStreamRequestId(socket3, ORCHESTRATION_WS_METHODS.subscribeShell)).toBeTruthy();
    });
    const configReq3 = findStreamRequestId(socket3, WS_METHODS.subscribeServerConfig);
    const shellReq3 = findStreamRequestId(socket3, ORCHESTRATION_WS_METHODS.subscribeShell);
    socket3.serverMessage(buildConfigSnapshotChunk(configReq3, hijackedEnvId));
    socket3.serverMessage(
      JSON.stringify({
        _tag: "Chunk",
        requestId: configReq3,
        values: [
          encodeConfigStreamEvent({
            version: 1,
            type: "providerStatuses",
            payload: { providers: [] },
          }),
        ],
      }),
    );
    socket3.serverMessage(buildShellSnapshotChunk(shellReq3, 3));

    await waitFor(() => {
      expect(onTerminalError).toHaveBeenCalledOnce();
      expect(socket3.readyState).toBe(MockWebSocket.CLOSED);
    });
    const badReconnectError = await badReconnectResult;
    expect(badReconnectError).toBeInstanceOf(Error);
    expect(badReconnectError).toMatchObject({
      message: `Environment connection ${savedEnvId} changed identity to ${hijackedEnvId} via server config snapshot.`,
    });
    expect(onConfigSnapshot).toHaveBeenCalledTimes(2);
    expect(onProviderStatuses).toHaveBeenCalledTimes(1);
    expect(syncShellSnapshot).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(128_000);
    expect(sockets).toHaveLength(3);
    await expect(connection.ensureBootstrapped()).rejects.toThrow(
      `Environment connection ${savedEnvId} changed identity to ${hijackedEnvId} via server config snapshot.`,
    );
  });

  it("retires an already-bootstrapped connection on background auto-reconnect identity change", async () => {
    vi.useFakeTimers();
    const savedEnvId = EnvironmentId.make("env-saved");
    const driftedEnvId = EnvironmentId.make("env-drifted");
    const onTerminalError = vi.fn();
    const onWelcome = vi.fn();
    const onProviderStatuses = vi.fn();
    const syncShellSnapshot = vi.fn();

    const transport = new WsTransport("wss://saved.example.test", {
      trackGlobalConnectionStatus: false,
      onTerminalError,
    });
    const connection = createEnvironmentConnection({
      kind: "saved",
      knownEnvironment: {
        id: savedEnvId,
        label: "Saved workspace",
        source: "manual",
        target: {
          httpBaseUrl: "https://saved.example.test",
          wsBaseUrl: "wss://saved.example.test",
        },
        environmentId: savedEnvId,
      },
      client: createWsRpcClient(transport),
      onWelcome,
      onProviderStatuses,
      applyShellEvent: vi.fn(),
      syncShellSnapshot,
    });
    connections.push(connection);

    await waitFor(() => expect(sockets).toHaveLength(1));
    const socket1 = sockets[0]!;
    socket1.open();
    await waitFor(() => {
      expect(findStreamRequestId(socket1, WS_METHODS.subscribeServerLifecycle)).toBeTruthy();
      expect(findStreamRequestId(socket1, WS_METHODS.subscribeServerConfig)).toBeTruthy();
      expect(findStreamRequestId(socket1, ORCHESTRATION_WS_METHODS.subscribeShell)).toBeTruthy();
    });
    socket1.serverMessage(
      buildWelcomeChunk(
        findStreamRequestId(socket1, WS_METHODS.subscribeServerLifecycle),
        savedEnvId,
      ),
    );
    socket1.serverMessage(
      buildConfigSnapshotChunk(
        findStreamRequestId(socket1, WS_METHODS.subscribeServerConfig),
        savedEnvId,
      ),
    );
    socket1.serverMessage(
      buildShellSnapshotChunk(
        findStreamRequestId(socket1, ORCHESTRATION_WS_METHODS.subscribeShell),
        1,
      ),
    );
    await waitFor(() => {
      expect(onWelcome).toHaveBeenCalledTimes(1);
      expect(syncShellSnapshot).toHaveBeenCalledTimes(1);
    });
    await connection.ensureBootstrapped();

    // Simulate an unexpected disconnect followed by automatic socket recovery to another server.
    socket1.close(1012, "server restarted");
    await vi.advanceTimersByTimeAsync(1_000);
    await waitFor(() => expect(sockets).toHaveLength(2));
    const socket2 = sockets[1]!;
    socket2.open();
    await vi.advanceTimersByTimeAsync(250);
    await waitFor(() => {
      expect(findStreamRequestId(socket2, WS_METHODS.subscribeServerLifecycle)).toBeTruthy();
      expect(findStreamRequestId(socket2, WS_METHODS.subscribeServerConfig)).toBeTruthy();
      expect(findStreamRequestId(socket2, ORCHESTRATION_WS_METHODS.subscribeShell)).toBeTruthy();
    });

    // Incremental config updates before the replacement snapshot must be ignored.
    const configReq2 = findStreamRequestId(socket2, WS_METHODS.subscribeServerConfig);
    socket2.serverMessage(
      JSON.stringify({
        _tag: "Chunk",
        requestId: configReq2,
        values: [
          encodeConfigStreamEvent({
            version: 1,
            type: "providerStatuses",
            payload: { providers: [] },
          }),
        ],
      }),
    );
    await Promise.resolve();
    expect(onProviderStatuses).not.toHaveBeenCalled();

    socket2.serverMessage(
      buildWelcomeChunk(
        findStreamRequestId(socket2, WS_METHODS.subscribeServerLifecycle),
        driftedEnvId,
        2,
      ),
    );
    await waitFor(() => expect(onTerminalError).toHaveBeenCalledOnce());
    await waitFor(() => expect(socket2.readyState).toBe(MockWebSocket.CLOSED));

    socket2.serverMessage(
      buildShellSnapshotChunk(
        findStreamRequestId(socket2, ORCHESTRATION_WS_METHODS.subscribeShell),
        2,
      ),
    );
    await vi.advanceTimersByTimeAsync(128_000);
    expect(sockets).toHaveLength(2);
    expect(onWelcome).toHaveBeenCalledTimes(1);
    expect(syncShellSnapshot).toHaveBeenCalledTimes(1);
    await expect(connection.ensureBootstrapped()).rejects.toThrow(
      `Environment connection ${savedEnvId} changed identity to ${driftedEnvId} via server lifecycle welcome.`,
    );
    await expect(connection.reconnect()).rejects.toThrow(
      `Environment connection ${savedEnvId} changed identity to ${driftedEnvId} via server lifecycle welcome.`,
    );
  });

  it("keeps unrelated callback exceptions isolated without retiring the connection", async () => {
    const savedEnvId = EnvironmentId.make("env-saved");
    const onTerminalError = vi.fn();
    let welcomeCalls = 0;
    const onWelcome = vi.fn(() => {
      welcomeCalls += 1;
      if (welcomeCalls === 1) {
        throw new Error("unrelated observer failure");
      }
    });
    const syncShellSnapshot = vi.fn();

    const transport = new WsTransport("wss://saved.example.test", {
      trackGlobalConnectionStatus: false,
      onTerminalError,
    });
    const connection = createEnvironmentConnection({
      kind: "saved",
      knownEnvironment: {
        id: savedEnvId,
        label: "Saved workspace",
        source: "manual",
        target: {
          httpBaseUrl: "https://saved.example.test",
          wsBaseUrl: "wss://saved.example.test",
        },
        environmentId: savedEnvId,
      },
      client: createWsRpcClient(transport),
      onWelcome,
      applyShellEvent: vi.fn(),
      syncShellSnapshot,
    });
    connections.push(connection);

    await waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0]!;
    socket.open();
    await waitFor(() => {
      expect(findStreamRequestId(socket, WS_METHODS.subscribeServerLifecycle)).toBeTruthy();
      expect(findStreamRequestId(socket, ORCHESTRATION_WS_METHODS.subscribeShell)).toBeTruthy();
    });
    const lifecycleReqId = findStreamRequestId(socket, WS_METHODS.subscribeServerLifecycle);
    const shellReqId = findStreamRequestId(socket, ORCHESTRATION_WS_METHODS.subscribeShell);

    socket.serverMessage(buildWelcomeChunk(lifecycleReqId, savedEnvId, 1));
    socket.serverMessage(buildWelcomeChunk(lifecycleReqId, savedEnvId, 2));
    socket.serverMessage(buildShellSnapshotChunk(shellReqId, 1));

    await connection.ensureBootstrapped();
    await waitFor(() => expect(onWelcome).toHaveBeenCalledTimes(2));

    expect(onTerminalError).not.toHaveBeenCalled();
    expect(socket.readyState).toBe(MockWebSocket.OPEN);
    expect(syncShellSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ snapshotSequence: 1 }),
      savedEnvId,
    );
  });
});
