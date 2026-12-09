import {
  EnvironmentId,
  ThreadId,
  type EnvironmentApi,
  type ServerConfig,
} from "@cafecode/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { useLayoutEffect } from "react";
import type { KnownEnvironment } from "@cafecode/client-runtime";
import type { WsRpcClient } from "../../rpc/wsRpcClient";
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
import {
  getWsConnectionStatus,
  recordWsConnectionClosed,
  recordWsConnectionOpened,
  resetWsConnectionStateForTests,
  wsConnectionStatusAtom,
} from "../../rpc/wsConnectionState";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { resetServerStateForTests, serverConfigAtom } from "../../rpc/serverState";
import { canReadVisualizationHistory, observeVisualizationOwner } from "./visualizationOwner";
import { useThreadVisualizations } from "./useThreadVisualizations";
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
function installApi(_details?: undefined, _override = false) {
  return {
    artifactApi: {
      visualizations: { list: vi.fn(async () => ({ entries: [] })), details: vi.fn() },
    },
  };
}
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
});
function installRegisteredConnection(
  api: ReturnType<typeof installApi>,
  kind: "primary" | "saved" = "primary",
) {
  // Unused namespaces are deliberately inert. Actual connection registration
  // still installs all three real subscriptions and owns their exact cleanup.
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
  return { connection, peer, unsubscribe };
}

describe("registered visualization connection ownership", () => {
  it("keeps constructor semantics but revokes a replaced exact registry connection with the same peer", async () => {
    const api = installApi(undefined, false);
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
    const api = installApi(undefined, false);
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
    const api = installApi(undefined, false);
    installRegisteredConnection(api);
    const revoked = vi.fn();
    const owner = observeVisualizationOwner(environmentId, revoked);
    try {
      expect(owner.current()).toBe(true);
      // Test-only adapter replacement has no registry notification: current()
      // must observe loss without invoking external callbacks during render.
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
    const api = installApi(undefined, false);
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
    const api = installApi(undefined, false);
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
    const api = installApi(undefined, false);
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
    const api = installApi(undefined, false);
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
      // External non-loopback HTTPS reverse proxy or disabled visualization capability.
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

  it("reactively tracks disconnect, reconnect, and role/capability transitions inside useThreadVisualizations without leaving a stuck failure banner", async () => {
    const api = installApi(undefined, false);
    installRegisteredConnection(api, "primary");
    const threadId = ThreadId.make("reactive-visualization-chat");
    let observed: ReturnType<typeof useThreadVisualizations> | undefined;

    function HookProbe() {
      const value = useThreadVisualizations(environmentId, threadId, true, "rev-1");
      useLayoutEffect(() => {
        observed = value;
      });
      return <output data-failed={String(value.failed)} />;
    }

    const view = await render(<HookProbe />);
    try {
      await vi.waitFor(() => {
        expect(api.artifactApi.visualizations.list).toHaveBeenCalledTimes(1);
        expect(observed?.loading).toBe(false);
        expect(observed?.failed).toBe(false);
      });

      // Disconnect must NOT leave a stuck failure banner even while mounted on the same chat.
      recordWsConnectionClosed({ code: 1006, reason: "network-drop" });
      await vi.waitFor(() => {
        expect(observed?.failed).toBe(false);
      });

      // Reconnecting on a new generation must re-read cleanly.
      recordWsConnectionOpened();
      await vi.waitFor(() => {
        expect(api.artifactApi.visualizations.list).toHaveBeenCalledTimes(2);
        expect(observed?.failed).toBe(false);
      });

      // Server capability denial (e.g. non-loopback HTTPS proxy) revokes cleanly with no error banner.
      appAtomRegistry.set(serverConfigAtom, {
        environment: { environmentId },
        visualizationsReadable: false,
      } as unknown as ServerConfig);
      await vi.waitFor(() => {
        expect(observed?.failed).toBe(false);
      });
      expect(api.artifactApi.visualizations.list).toHaveBeenCalledTimes(2);
    } finally {
      await view.unmount();
    }
  });
});
