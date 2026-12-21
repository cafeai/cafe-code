import { EnvironmentId } from "@cafecode/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({
  selected: "local",
  local: { server: { updateSettings: vi.fn() }, shell: { openInEditor: vi.fn() } },
  remote: { updateSettings: vi.fn(), getRuntimeLayerDiagnostics: vi.fn() },
  config: { environment: { environmentId: "local" }, settings: { fixture: "local" } },
  byId: {} as Record<string, any>,
  patch: vi.fn(),
  connected: true,
  primaryDescriptor: { environmentId: "local" } as unknown,
  savedRuntimeById: new Map<string, unknown>(),
}));
vi.mock("../localApi", () => ({ readLocalApi: () => fixture.local }));
vi.mock("./primary", () => ({
  readPrimaryEnvironmentDescriptor: () => fixture.primaryDescriptor,
}));
vi.mock("./workspace", () => ({ readWorkspaceEnvironmentId: () => fixture.selected }));
vi.mock("./runtime/service", () => ({
  readEnvironmentConnection: () =>
    fixture.connected ? { client: { server: fixture.remote } } : undefined,
}));
vi.mock("./runtime/catalog", () => ({
  getSavedEnvironmentRuntimeState: (id: string) => fixture.savedRuntimeById.get(id),
  useSavedEnvironmentRuntimeStore: {
    getState: () => ({ byId: fixture.byId, patch: fixture.patch }),
  },
}));
vi.mock("../rpc/serverState", () => ({ getServerConfig: () => fixture.config }));
import { supportsStandaloneChats } from "../lib/standaloneChats";
import {
  ensureWorkspaceApi,
  getWorkspaceServerConfig,
  patchWorkspaceServerConfig,
} from "./workspaceApi";
beforeEach(() => {
  fixture.selected = "local";
  fixture.connected = true;
  fixture.primaryDescriptor = { environmentId: "local" };
  fixture.savedRuntimeById.clear();
  fixture.byId = {
    remote: {
      connectionState: "connected",
      serverConfig: { environment: { environmentId: "remote" }, settings: { fixture: "remote" } },
    },
  };
  vi.clearAllMocks();
  fixture.remote.updateSettings.mockResolvedValue({});
});
it("captures a remote server while native shell remains local and does not retarget after selection changes", async () => {
  fixture.selected = "remote";
  const api = ensureWorkspaceApi();
  expect(api.shell).toBe(fixture.local.shell);
  expect(getWorkspaceServerConfig()?.environment.environmentId).toBe("remote");
  fixture.selected = "local";
  await api.server.updateSettings({});
  expect(fixture.remote.updateSettings).toHaveBeenCalledOnce();
  expect(fixture.local.server.updateSettings).not.toHaveBeenCalled();
  patchWorkspaceServerConfig(EnvironmentId.make("remote"), { settings: {} as never });
  expect(fixture.patch).toHaveBeenCalledWith("remote", expect.any(Object));
  expect(fixture.config.settings.fixture).toBe("local");
});
it("does not fall back to the Mac when the selected server disconnects and redacts RPC errors", async () => {
  fixture.selected = "remote";
  fixture.connected = false;
  expect(() => ensureWorkspaceApi()).toThrow("Reconnect");
  expect(fixture.local.server.updateSettings).not.toHaveBeenCalled();
  fixture.connected = true;
  fixture.remote.updateSettings.mockRejectedValue(new Error("private remote token"));
  await expect(ensureWorkspaceApi().server.updateSettings({})).rejects.toThrow(
    "The selected server operation did not complete.",
  );
});

describe("standalone capability ownership", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");

  beforeEach(() => {
    fixture.primaryDescriptor = null;
    fixture.savedRuntimeById.clear();
  });

  it("fails closed for missing or old descriptors", () => {
    expect(supportsStandaloneChats(local)).toBe(false);
    fixture.primaryDescriptor = { environmentId: local, capabilities: {} };
    expect(supportsStandaloneChats(local)).toBe(false);
  });

  it("never borrows a primary or sibling environment's capability", () => {
    fixture.primaryDescriptor = {
      environmentId: local,
      capabilities: { standaloneChats: true },
    };
    expect(supportsStandaloneChats(local)).toBe(true);
    expect(supportsStandaloneChats(remote)).toBe(false);
    fixture.savedRuntimeById.set(remote, {
      descriptor: { environmentId: local, capabilities: { standaloneChats: true } },
    });
    expect(supportsStandaloneChats(remote)).toBe(false);
    fixture.savedRuntimeById.set(remote, {
      descriptor: { environmentId: remote, capabilities: { standaloneChats: true } },
    });
    expect(supportsStandaloneChats(remote)).toBe(true);
  });
});
