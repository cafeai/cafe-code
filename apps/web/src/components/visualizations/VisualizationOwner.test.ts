import type { KnownEnvironment } from "@cafecode/client-runtime";
import { EnvironmentId, type EnvironmentApi, type ServerConfig } from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
  createEnvironmentApi,
  readEnvironmentApi,
} from "../../environmentApi";
import {
  getPrimaryEnvironmentConnection,
  readEnvironmentConnection,
  resetEnvironmentServiceForTests,
  resetSavedEnvironmentRegistryStoreForTests,
  resetSavedEnvironmentRuntimeStoreForTests,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { resetServerStateForTests, serverConfigAtom } from "../../rpc/serverState";
import {
  getWsConnectionStatus,
  recordWsConnectionClosed,
  recordWsConnectionOpened,
  resetWsConnectionStateForTests,
  wsConnectionStatusAtom,
} from "../../rpc/wsConnectionState";
import type { WsRpcClient } from "../../rpc/wsRpcClient";
import { canReadVisualizationHistory, observeVisualizationOwner } from "./visualizationOwner";

const registeredFixture = vi.hoisted(() => ({
  client: null as WsRpcClient | null,
  known: null as KnownEnvironment | null,
  kind: "primary" as "primary" | "saved",
  primaryRole: null as "owner" | "client" | null,
  roleListeners: new Set<() => void>(),
}));

function setFixturePrimaryRole(role: "owner" | "client" | null) {
  registeredFixture.primaryRole = role;
  for (const listener of registeredFixture.roleListeners) listener();
}

vi.mock("../../rpc/wsTransport", () => ({ WsTransport: vi.fn() }));
vi.mock("../../rpc/wsRpcClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../rpc/wsRpcClient")>()),
  createWsRpcClient: () => {
    if (!registeredFixture.client) throw new Error("Fixture RPC peer is absent.");
    return registeredFixture.client;
  },
}));
vi.mock("../../environments/primary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../environments/primary")>()),
  getPrimaryKnownEnvironment: () => registeredFixture.known,
  getPrimarySessionRole: () => registeredFixture.primaryRole,
  subscribePrimarySessionRole: (listener: () => void) => {
    registeredFixture.roleListeners.add(listener);
    return () => registeredFixture.roleListeners.delete(listener);
  },
}));
vi.mock("../../environments/runtime/connection", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../environments/runtime/connection")>();
  return {
    ...original,
    createEnvironmentConnection: (
      input: Parameters<typeof original.createEnvironmentConnection>[0],
    ) => original.createEnvironmentConnection({ ...input, kind: registeredFixture.kind }),
  };
});

const environmentId = EnvironmentId.make("visualization-fixture-environment");

function installApi() {
  return {
    artifactApi: {
      visualizations: { list: vi.fn(async () => ({ entries: [] })), details: vi.fn() },
    },
  };
}

beforeEach(() => {
  vi.stubGlobal("window", {});
});

afterEach(async () => {
  await resetEnvironmentServiceForTests();
  resetWsConnectionStateForTests();
  resetServerStateForTests();
  resetSavedEnvironmentRuntimeStoreForTests();
  resetSavedEnvironmentRegistryStoreForTests();
  registeredFixture.client = null;
  registeredFixture.known = null;
  registeredFixture.kind = "primary";
  registeredFixture.primaryRole = null;
  registeredFixture.roleListeners.clear();
  __resetEnvironmentApiOverridesForTests();
  vi.unstubAllGlobals();
});

function installRegisteredConnection(
  api: ReturnType<typeof installApi>,
  kind: "primary" | "saved" = "primary",
) {
  const unsubscribe = vi.fn(() => undefined);
  const peer = {
    ...api.artifactApi,
    projects: {},
    filesystem: {},
    sourceControl: {},
    vcs: {},
    git: {},
    server: {
      subscribeLifecycle: vi.fn(() => unsubscribe),
      subscribeConfig: vi.fn(() => unsubscribe),
    },
    orchestration: { subscribeShell: vi.fn(() => unsubscribe) },
    dispose: vi.fn(async () => undefined),
    reconnect: vi.fn(async () => undefined),
  };
  registeredFixture.client = peer as unknown as WsRpcClient;
  registeredFixture.kind = kind;
  if (kind === "saved") {
    useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
      connectionState: "connected",
      authState: "authenticated",
      role: "owner",
      connectedAt: "2026-10-13T01:02:03.000Z",
    });
  } else {
    setFixturePrimaryRole("owner");
  }
  registeredFixture.known = {
    id: environmentId,
    environmentId,
    label: "Isolated visualization peer",
    source: "manual",
    target: {
      httpBaseUrl: "https://visualization.invalid",
      wsBaseUrl: "wss://visualization.invalid/ws",
    },
  };
  recordWsConnectionOpened();
  const connection = getPrimaryEnvironmentConnection();
  expect(readEnvironmentConnection(environmentId)).toBe(connection);
  expect(connection.client).toBe(registeredFixture.client);
  return { connection, peer };
}

describe("registered visualization connection ownership", () => {
  it("does not start history discovery before an environment has an API", () => {
    expect(canReadVisualizationHistory(environmentId)).toBe(false);
    installRegisteredConnection(installApi());
    expect(canReadVisualizationHistory(environmentId)).toBe(true);
  });

  it("keeps constructor semantics but revokes a replaced exact registry connection with the same peer", async () => {
    const api = installApi();
    const { connection, peer } = installRegisteredConnection(api);
    const firstApi = readEnvironmentApi(environmentId);
    const revoked = vi.fn();
    const owner = observeVisualizationOwner(environmentId, revoked);
    try {
      expect(owner.current()).toBe(true);
      expect(firstApi).toBe(readEnvironmentApi(environmentId));
      expect(createEnvironmentApi(connection.client)).not.toBe(
        createEnvironmentApi(connection.client),
      );
      await resetEnvironmentServiceForTests();
      expect(owner.current()).toBe(false);
      expect(revoked).toHaveBeenCalled();
      const replacement = getPrimaryEnvironmentConnection();
      expect(replacement).not.toBe(connection);
      expect(replacement.client).toBe(connection.client);
      expect(readEnvironmentApi(environmentId)).not.toBe(firstApi);
      expect(readEnvironmentApi(environmentId)).toBe(readEnvironmentApi(environmentId));
      expect(owner.current()).toBe(false);
      expect(peer.dispose).toHaveBeenCalledOnce();
    } finally {
      owner.dispose();
    }
  });

  it("latches saved authority loss before notifying once and never revives its owner", () => {
    const api = installApi();
    installRegisteredConnection(api, "saved");
    const admitted = useSavedEnvironmentRuntimeStore.getState().byId[environmentId];
    if (!admitted) throw new Error("Fixture saved owner metadata is absent.");
    const revoked = vi.fn(() => expect(owner.current()).toBe(false));
    const owner = observeVisualizationOwner(environmentId, revoked);
    try {
      expect(owner.current()).toBe(true);
      useSavedEnvironmentRuntimeStore.getState().patch(environmentId, { role: "client" });
      useSavedEnvironmentRuntimeStore.getState().patch(environmentId, admitted);
      useSavedEnvironmentRuntimeStore.getState().patch(environmentId, { authState: "unknown" });
      useSavedEnvironmentRuntimeStore.getState().patch(environmentId, admitted);
      expect(owner.current()).toBe(false);
      expect(revoked).toHaveBeenCalledOnce();
    } finally {
      owner.dispose();
    }
  });

  it("latches an invalid snapshot without a read-side notification or later resurrection", () => {
    const api = installApi();
    installRegisteredConnection(api);
    const revoked = vi.fn();
    const owner = observeVisualizationOwner(environmentId, revoked);
    try {
      expect(owner.current()).toBe(true);
      __setEnvironmentApiOverrideForTests(
        environmentId,
        api.artifactApi as unknown as EnvironmentApi,
      );
      expect(owner.current()).toBe(false);
      expect(revoked).not.toHaveBeenCalled();
      __resetEnvironmentApiOverridesForTests();
      expect(owner.current()).toBe(false);
      const admitted = getWsConnectionStatus();
      appAtomRegistry.set(wsConnectionStatusAtom, { ...admitted });
      appAtomRegistry.set(wsConnectionStatusAtom, { ...admitted });
      expect(revoked).toHaveBeenCalledOnce();
    } finally {
      owner.dispose();
    }
  });

  it("never revives a primary owner after same-clock close and open observations", () => {
    const api = installApi();
    installRegisteredConnection(api);
    const admitted = getWsConnectionStatus();
    const revoked = vi.fn(() => expect(owner.current()).toBe(false));
    const owner = observeVisualizationOwner(environmentId, revoked);
    try {
      expect(owner.current()).toBe(true);
      appAtomRegistry.set(wsConnectionStatusAtom, { ...admitted, phase: "disconnected" });
      appAtomRegistry.set(wsConnectionStatusAtom, { ...admitted });
      expect(getWsConnectionStatus().connectedAt).toBe(admitted.connectedAt);
      expect(owner.current()).toBe(false);
      expect(revoked).toHaveBeenCalledOnce();
    } finally {
      owner.dispose();
    }
  });

  it("disables visualization history on cleartext non-loopback HTTP saved servers and allows HTTPS, loopback, and relay", () => {
    const api = installApi();
    installRegisteredConnection(api, "saved");
    const setRecord = (record: { httpBaseUrl: string; wsBaseUrl: string; transport?: "relay" }) => {
      useSavedEnvironmentRegistryStore.setState({
        byId: {
          [environmentId]: {
            environmentId,
            label: "Remote",
            createdAt: "2026-10-13T01:02:03.000Z",
            lastConnectedAt: "2026-10-13T01:02:03.000Z",
            ...record,
          },
        },
      });
    };

    setRecord({
      httpBaseUrl: "http://100.114.218.16:3773",
      wsBaseUrl: "ws://100.114.218.16:3773/ws",
    });
    expect(canReadVisualizationHistory(environmentId)).toBe(false);

    setRecord({
      httpBaseUrl: "https://100.114.218.16:3774",
      wsBaseUrl: "wss://100.114.218.16:3774/ws",
    });
    expect(canReadVisualizationHistory(environmentId)).toBe(true);

    setRecord({
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773/ws",
    });
    expect(canReadVisualizationHistory(environmentId)).toBe(true);

    setRecord({
      transport: "relay",
      httpBaseUrl: "http://relay-placeholder.invalid",
      wsBaseUrl: "ws://relay-placeholder.invalid/ws",
    });
    expect(canReadVisualizationHistory(environmentId)).toBe(true);
  });

  it("blocks visualization history reads for non-owner primary sessions and revokes when role downgrades", () => {
    const api = installApi();
    installRegisteredConnection(api, "primary");
    setFixturePrimaryRole("owner");
    expect(canReadVisualizationHistory(environmentId)).toBe(true);
    const revoked = vi.fn(() => expect(owner.current()).toBe(false));
    const owner = observeVisualizationOwner(environmentId, revoked);
    try {
      expect(owner.current()).toBe(true);
      setFixturePrimaryRole("client");
      expect(canReadVisualizationHistory(environmentId)).toBe(false);
      expect(owner.current()).toBe(false);
      expect(revoked).toHaveBeenCalledOnce();
    } finally {
      owner.dispose();
    }
  });

  it("fails closed when primary role is unknown unless serverConfig explicitly allows reads, and honors serverConfig.visualizationsReadable=false", () => {
    const api = installApi();
    installRegisteredConnection(api, "primary");

    setFixturePrimaryRole(null);
    expect(canReadVisualizationHistory(environmentId)).toBe(false);

    appAtomRegistry.set(serverConfigAtom, {
      environment: { environmentId },
      visualizationsReadable: true,
    } as unknown as ServerConfig);
    expect(canReadVisualizationHistory(environmentId)).toBe(true);

    setFixturePrimaryRole("owner");
    const revoked = vi.fn(() => expect(owner.current()).toBe(false));
    const owner = observeVisualizationOwner(environmentId, revoked);
    try {
      expect(owner.current()).toBe(true);
      appAtomRegistry.set(serverConfigAtom, {
        environment: { environmentId },
        visualizationsReadable: false,
      } as unknown as ServerConfig);
      expect(canReadVisualizationHistory(environmentId)).toBe(false);
      expect(owner.current()).toBe(false);
      expect(revoked).toHaveBeenCalledOnce();
    } finally {
      owner.dispose();
    }
  });

  it("revokes across disconnect without failing reconnect eligibility and restores eligibility on open", () => {
    const api = installApi();
    installRegisteredConnection(api, "primary");
    const revoked = vi.fn();
    const owner = observeVisualizationOwner(environmentId, revoked);
    try {
      expect(canReadVisualizationHistory(environmentId)).toBe(true);
      recordWsConnectionClosed({ code: 1006, reason: "network-drop" });
      expect(revoked).toHaveBeenCalledOnce();
      expect(owner.current()).toBe(false);
      expect(canReadVisualizationHistory(environmentId)).toBe(false);

      recordWsConnectionOpened();
      expect(canReadVisualizationHistory(environmentId)).toBe(true);
      expect(owner.current()).toBe(false);
    } finally {
      owner.dispose();
    }
  });
});
