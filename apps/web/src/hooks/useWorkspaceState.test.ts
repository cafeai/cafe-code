import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_WORKSPACE_STATE_SNAPSHOT,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type WorkspaceStateSnapshot,
} from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const envApiMocks = vi.hoisted(() => ({
  apisByEnvironmentId: new Map<string, { workspace: Record<string, ReturnType<typeof vi.fn>> }>(),
}));

vi.mock("~/environmentApi", () => ({
  readEnvironmentApi: (environmentId: EnvironmentId) =>
    envApiMocks.apisByEnvironmentId.get(environmentId),
}));

import { writePrimaryEnvironmentDescriptor } from "~/environments/primary";
import {
  resetSavedEnvironmentRegistryStoreForTests,
  resetSavedEnvironmentRuntimeStoreForTests,
  useSavedEnvironmentRuntimeStore,
} from "~/environments/runtime/catalog";
import {
  resetWorkspaceEnvironmentForTests,
  selectWorkspaceEnvironment,
} from "~/environments/workspace";
import { getWorkspaceServerConfig } from "~/environments/workspaceApi";
import {
  applyWorkspaceStateUpdated,
  getServerConfig,
  setServerConfigSnapshot,
} from "~/rpc/serverState";
import {
  applyWorkspaceStateSnapshotToStore,
  dispatchAtomicWorkspacePatch,
  projectWorkspaceStateIntoClientSettings,
} from "./useWorkspaceState";
import { __resetClientSettingsPersistenceForTests } from "./useSettings";

const PRIMARY_ENV = EnvironmentId.make("ws-primary");
const PRIMARY_ENV_2 = EnvironmentId.make("ws-primary-2");
const REMOTE_ENV = EnvironmentId.make("ws-remote");

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function makeWorkspaceState(
  overrides: Omit<Partial<WorkspaceStateSnapshot>, "preferences"> & {
    readonly preferences?: Partial<WorkspaceStateSnapshot["preferences"]>;
  } = {},
): WorkspaceStateSnapshot {
  const { preferences, ...rest } = overrides;
  return {
    ...DEFAULT_WORKSPACE_STATE_SNAPSHOT,
    revision: 1,
    ...rest,
    preferences: {
      ...DEFAULT_WORKSPACE_STATE_SNAPSHOT.preferences,
      ...preferences,
    },
  };
}

function makeServerConfig(
  environmentId: EnvironmentId,
  workspaceState: WorkspaceStateSnapshot,
): ServerConfig {
  return {
    environment: {
      environmentId,
      label: environmentId,
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0-test",
      capabilities: {
        repositoryIdentity: true,
        workspaceState: true,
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
    providers: [
      {
        instanceId: ProviderInstanceId.make("codex"),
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
      },
    ],
    availableEditors: ["cursor"],
    observability: {
      logsDirectoryPath: "/tmp/workspace/logs",
      localTracingEnabled: true,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: DEFAULT_SERVER_SETTINGS,
    clientSettings: DEFAULT_CLIENT_SETTINGS,
    workspaceState,
  };
}

function createWorkspaceApiStub() {
  return {
    getState: vi.fn(),
    updatePreferences: vi.fn(),
    setProjectOrder: vi.fn(),
    setProjectHidden: vi.fn(),
    setProjectGroupingOverride: vi.fn(),
    toggleModelFavorite: vi.fn(),
    setProviderModelPreferences: vi.fn(),
    setModelPricingOverride: vi.fn(),
    dismissErrors: vi.fn(),
    dismissProviderUpdate: vi.fn(),
    updateDesk: vi.fn(),
  };
}

function currentSettingsFor(envId: EnvironmentId | null) {
  const config = envId === null ? getServerConfig() : getWorkspaceServerConfig(envId);
  return projectWorkspaceStateIntoClientSettings(
    config?.clientSettings ?? DEFAULT_CLIENT_SETTINGS,
    config?.workspaceState,
  );
}

beforeEach(() => {
  __resetClientSettingsPersistenceForTests();
  envApiMocks.apisByEnvironmentId.clear();
  resetWorkspaceEnvironmentForTests();
  resetSavedEnvironmentRegistryStoreForTests();
  resetSavedEnvironmentRuntimeStoreForTests();
  const initial = makeWorkspaceState({ revision: 1 });
  const config = makeServerConfig(PRIMARY_ENV, initial);
  writePrimaryEnvironmentDescriptor(config.environment);
  setServerConfigSnapshot(config);
  selectWorkspaceEnvironment(PRIMARY_ENV);
});

afterEach(() => {
  __resetClientSettingsPersistenceForTests();
  envApiMocks.apisByEnvironmentId.clear();
  writePrimaryEnvironmentDescriptor(null);
  resetWorkspaceEnvironmentForTests();
  resetSavedEnvironmentRegistryStoreForTests();
  resetSavedEnvironmentRuntimeStoreForTests();
});

describe("dispatchAtomicWorkspacePatch optimistic rollback and revision ordering (U073-04)", () => {
  it("rolls back optimistic workspaceState on primary and remote RPC failure and reports error", async () => {
    const primaryApi = createWorkspaceApiStub();
    const remoteApi = createWorkspaceApiStub();
    envApiMocks.apisByEnvironmentId.set(PRIMARY_ENV, { workspace: primaryApi });
    envApiMocks.apisByEnvironmentId.set(REMOTE_ENV, { workspace: remoteApi });

    const remoteInitial = makeWorkspaceState({
      revision: 3,
      hiddenSidebarProjectKeys: ["existing-hidden"],
    });
    useSavedEnvironmentRuntimeStore.getState().patch(REMOTE_ENV, {
      connectionState: "connected",
      serverConfig: makeServerConfig(REMOTE_ENV, remoteInitial),
    });

    const primaryDeferred = createDeferred<WorkspaceStateSnapshot>();
    const remoteDeferred = createDeferred<WorkspaceStateSnapshot>();
    primaryApi.updatePreferences.mockReturnValueOnce(primaryDeferred.promise);
    remoteApi.setProjectHidden.mockReturnValueOnce(remoteDeferred.promise);

    const primaryError = vi.fn();
    const remoteError = vi.fn();

    expect(
      dispatchAtomicWorkspacePatch({
        environmentId: null,
        current: currentSettingsFor(null),
        patch: { sidebarThreadSortOrder: "created_at" },
        onError: primaryError,
      }),
    ).toBe(true);
    expect(getServerConfig()?.workspaceState?.preferences.sidebarThreadSortOrder).toBe(
      "created_at",
    );

    expect(
      dispatchAtomicWorkspacePatch({
        environmentId: REMOTE_ENV,
        current: currentSettingsFor(REMOTE_ENV),
        patch: { hiddenSidebarProjectKeys: ["existing-hidden", "new-hidden"] },
        onError: remoteError,
      }),
    ).toBe(true);
    expect(getWorkspaceServerConfig(REMOTE_ENV)?.workspaceState?.hiddenSidebarProjectKeys).toEqual([
      "existing-hidden",
      "new-hidden",
    ]);

    const err1 = new Error("primary write refused");
    const err2 = new Error("remote disconnected");
    primaryDeferred.reject(err1);
    remoteDeferred.reject(err2);
    await flushMicrotasks();

    expect(getServerConfig()?.workspaceState?.preferences.sidebarThreadSortOrder).toBe(
      "updated_at",
    );
    expect(getServerConfig()?.workspaceState?.revision).toBe(1);
    expect(primaryError).toHaveBeenCalledExactlyOnceWith(err1);

    expect(getWorkspaceServerConfig(REMOTE_ENV)?.workspaceState?.hiddenSidebarProjectKeys).toEqual([
      "existing-hidden",
    ]);
    expect(getWorkspaceServerConfig(REMOTE_ENV)?.workspaceState?.revision).toBe(3);
    expect(remoteError).toHaveBeenCalledExactlyOnceWith(err2);
  });

  it("picks the highest-revision snapshot in a multi-call patch instead of overwriting with snapshots.at(-1)", async () => {
    const primaryApi = createWorkspaceApiStub();
    envApiMocks.apisByEnvironmentId.set(PRIMARY_ENV, { workspace: primaryApi });

    const call1 = createDeferred<WorkspaceStateSnapshot>();
    const call2 = createDeferred<WorkspaceStateSnapshot>();
    primaryApi.updatePreferences.mockReturnValueOnce(call1.promise);
    primaryApi.setProjectHidden.mockReturnValueOnce(call2.promise);

    dispatchAtomicWorkspacePatch({
      environmentId: null,
      current: currentSettingsFor(null),
      patch: {
        sidebarThreadSortOrder: "created_at",
        hiddenSidebarProjectKeys: ["proj-a"],
      },
    });

    // call2 committed first on server (rev 2), call1 committed second (rev 3).
    // Promise.all order is [rev 3, rev 2], so snapshots.at(-1) is stale rev 2!
    const rev2 = makeWorkspaceState({
      revision: 2,
      hiddenSidebarProjectKeys: ["proj-a"],
    });
    const rev3 = makeWorkspaceState({
      revision: 3,
      preferences: { sidebarThreadSortOrder: "created_at" },
      hiddenSidebarProjectKeys: ["proj-a"],
    });
    call2.resolve(rev2);
    call1.resolve(rev3);
    await flushMicrotasks();

    expect(getServerConfig()?.workspaceState).toEqual(rev3);
  });

  it("retains committed sub-calls and rolls back rejected sub-calls on partial multi-call failure", async () => {
    const primaryApi = createWorkspaceApiStub();
    envApiMocks.apisByEnvironmentId.set(PRIMARY_ENV, { workspace: primaryApi });

    const call1 = createDeferred<WorkspaceStateSnapshot>();
    const call2 = createDeferred<WorkspaceStateSnapshot>();
    primaryApi.updatePreferences.mockReturnValueOnce(call1.promise);
    primaryApi.setProjectHidden.mockReturnValueOnce(call2.promise);
    const onError = vi.fn();

    dispatchAtomicWorkspacePatch({
      environmentId: null,
      current: currentSettingsFor(null),
      patch: {
        sidebarThreadSortOrder: "created_at",
        hiddenSidebarProjectKeys: ["proj-a"],
      },
      onError,
    });

    const rev2 = makeWorkspaceState({
      revision: 2,
      preferences: { sidebarThreadSortOrder: "created_at" },
      hiddenSidebarProjectKeys: [],
    });
    const failure = new Error("hide failed");
    call1.resolve(rev2);
    call2.reject(failure);
    await flushMicrotasks();

    expect(getServerConfig()?.workspaceState).toEqual(rev2);
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it("reconciles successive overlapping writes when an earlier write fails and a later write succeeds (and vice versa)", async () => {
    const primaryApi = createWorkspaceApiStub();
    envApiMocks.apisByEnvironmentId.set(PRIMARY_ENV, { workspace: primaryApi });

    // Case A: W1 and W2 overlap; W2 succeeds first (rev 2), then W1 fails -> keep W2, revert W1.
    const w1 = createDeferred<WorkspaceStateSnapshot>();
    const w2 = createDeferred<WorkspaceStateSnapshot>();
    primaryApi.updatePreferences.mockReturnValueOnce(w1.promise);
    primaryApi.setProjectHidden.mockReturnValueOnce(w2.promise);

    const onError1 = vi.fn();
    dispatchAtomicWorkspacePatch({
      environmentId: null,
      current: currentSettingsFor(null),
      patch: { sidebarThreadSortOrder: "created_at" },
      onError: onError1,
    });
    dispatchAtomicWorkspacePatch({
      environmentId: null,
      current: currentSettingsFor(null),
      patch: { hiddenSidebarProjectKeys: ["proj-b"] },
    });

    expect(getServerConfig()?.workspaceState?.preferences.sidebarThreadSortOrder).toBe(
      "created_at",
    );
    expect(getServerConfig()?.workspaceState?.hiddenSidebarProjectKeys).toEqual(["proj-b"]);

    const rev2 = makeWorkspaceState({
      revision: 2,
      preferences: { sidebarThreadSortOrder: "updated_at" },
      hiddenSidebarProjectKeys: ["proj-b"],
    });
    w2.resolve(rev2);
    await flushMicrotasks();
    // W1 is still pending, so both W1 optimistic and W2 committed remain visible.
    expect(getServerConfig()?.workspaceState?.preferences.sidebarThreadSortOrder).toBe(
      "created_at",
    );
    expect(getServerConfig()?.workspaceState?.hiddenSidebarProjectKeys).toEqual(["proj-b"]);

    w1.reject(new Error("w1 failed"));
    await flushMicrotasks();
    expect(getServerConfig()?.workspaceState).toEqual(rev2);
    expect(onError1).toHaveBeenCalledTimes(1);

    // Case B: W3 and W4 overlap on same field; W4 resolves first with rev 4, late W3 resolves with stale rev 3 -> keep rev 4.
    const w3 = createDeferred<WorkspaceStateSnapshot>();
    const w4 = createDeferred<WorkspaceStateSnapshot>();
    primaryApi.updatePreferences.mockReturnValueOnce(w3.promise).mockReturnValueOnce(w4.promise);

    dispatchAtomicWorkspacePatch({
      environmentId: null,
      current: currentSettingsFor(null),
      patch: { sidebarProjectSortOrder: "created_at" },
    });
    dispatchAtomicWorkspacePatch({
      environmentId: null,
      current: currentSettingsFor(null),
      patch: { sidebarProjectSortOrder: "manual" },
    });

    const rev3 = makeWorkspaceState({
      revision: 3,
      preferences: { sidebarProjectSortOrder: "created_at" },
      hiddenSidebarProjectKeys: ["proj-b"],
    });
    const rev4 = makeWorkspaceState({
      revision: 4,
      preferences: { sidebarProjectSortOrder: "manual" },
      hiddenSidebarProjectKeys: ["proj-b"],
    });

    w4.resolve(rev4);
    await flushMicrotasks();
    w3.resolve(rev3);
    await flushMicrotasks();

    expect(getServerConfig()?.workspaceState).toEqual(rev4);
  });

  it("never lets a late rejection or older response clobber a newer external snapshot, while accepting genuinely newer responses", async () => {
    const primaryApi = createWorkspaceApiStub();
    envApiMocks.apisByEnvironmentId.set(PRIMARY_ENV, { workspace: primaryApi });

    // 1. External push (rev 5) arrives while W1 is in flight -> W1 rejects -> keep rev 5!
    const w1 = createDeferred<WorkspaceStateSnapshot>();
    primaryApi.updatePreferences.mockReturnValueOnce(w1.promise);
    const onError = vi.fn();

    dispatchAtomicWorkspacePatch({
      environmentId: null,
      current: currentSettingsFor(null),
      patch: { sidebarThreadSortOrder: "created_at" },
      onError,
    });

    const pushedRev5 = makeWorkspaceState({
      revision: 5,
      preferences: { sidebarProjectGroupingMode: "separate" },
    });
    applyWorkspaceStateUpdated(pushedRev5);

    w1.reject(new Error("stale failure"));
    await flushMicrotasks();
    expect(getServerConfig()?.workspaceState).toEqual(pushedRev5);
    expect(onError).toHaveBeenCalledTimes(1);

    // 2. External push (rev 7) arrives while W2 is in flight -> W2 resolves with stale rev 6 -> keep rev 7!
    const w2 = createDeferred<WorkspaceStateSnapshot>();
    primaryApi.updatePreferences.mockReturnValueOnce(w2.promise);
    dispatchAtomicWorkspacePatch({
      environmentId: null,
      current: currentSettingsFor(null),
      patch: { sidebarThreadSortOrder: "created_at" },
    });

    const pushedRev7 = makeWorkspaceState({
      revision: 7,
      preferences: { sidebarProjectGroupingMode: "repository_path" },
    });
    applyWorkspaceStateUpdated(pushedRev7);

    w2.resolve(
      makeWorkspaceState({
        revision: 6,
        preferences: { sidebarThreadSortOrder: "created_at" },
      }),
    );
    await flushMicrotasks();
    expect(getServerConfig()?.workspaceState).toEqual(pushedRev7);

    // 3. External push (rev 8) arrives while W3 is in flight -> W3 resolves with newer rev 9 -> accept rev 9!
    const w3 = createDeferred<WorkspaceStateSnapshot>();
    primaryApi.updatePreferences.mockReturnValueOnce(w3.promise);
    dispatchAtomicWorkspacePatch({
      environmentId: null,
      current: currentSettingsFor(null),
      patch: { sidebarThreadSortOrder: "created_at" },
    });

    const pushedRev8 = makeWorkspaceState({ revision: 8 });
    applyWorkspaceStateUpdated(pushedRev8);

    const rev9 = makeWorkspaceState({
      revision: 9,
      preferences: { sidebarThreadSortOrder: "created_at" },
    });
    w3.resolve(rev9);
    await flushMicrotasks();
    expect(getServerConfig()?.workspaceState).toEqual(rev9);
  });

  it("never writes rollback or late snapshots into a different environment after environment switch", async () => {
    const primaryApi = createWorkspaceApiStub();
    envApiMocks.apisByEnvironmentId.set(PRIMARY_ENV, { workspace: primaryApi });

    const w1 = createDeferred<WorkspaceStateSnapshot>();
    primaryApi.updatePreferences.mockReturnValueOnce(w1.promise);

    dispatchAtomicWorkspacePatch({
      environmentId: null,
      current: currentSettingsFor(null),
      patch: { sidebarThreadSortOrder: "created_at" },
    });

    // Switch primary environment to a different server before w1 settles.
    const otherInitial = makeWorkspaceState({
      revision: 1,
      preferences: { sidebarProjectGroupingMode: "separate" },
    });
    const otherConfig = makeServerConfig(PRIMARY_ENV_2, otherInitial);
    writePrimaryEnvironmentDescriptor(otherConfig.environment);
    setServerConfigSnapshot(otherConfig);

    w1.reject(new Error("old environment failed"));
    await flushMicrotasks();

    expect(getServerConfig()?.environment.environmentId).toBe(PRIMARY_ENV_2);
    expect(getServerConfig()?.workspaceState).toEqual(otherInitial);
  });

  it("handles synchronous RPC throws without leaving stuck optimistic state", async () => {
    const primaryApi = createWorkspaceApiStub();
    envApiMocks.apisByEnvironmentId.set(PRIMARY_ENV, { workspace: primaryApi });
    const syncError = new Error("sync transport failure");
    primaryApi.updatePreferences.mockImplementationOnce(() => {
      throw syncError;
    });
    const onError = vi.fn();

    expect(() =>
      dispatchAtomicWorkspacePatch({
        environmentId: null,
        current: currentSettingsFor(null),
        patch: { sidebarThreadSortOrder: "created_at" },
        onError,
      }),
    ).not.toThrow();

    await flushMicrotasks();
    expect(getServerConfig()?.workspaceState?.preferences.sidebarThreadSortOrder).toBe(
      "updated_at",
    );
    expect(onError).toHaveBeenCalledExactlyOnceWith(syncError);
  });
  it("uses primary workspace capabilities even while a saved workspace is selected", async () => {
    const api = createWorkspaceApiStub();
    envApiMocks.apisByEnvironmentId.set(PRIMARY_ENV, { workspace: api });
    selectWorkspaceEnvironment(REMOTE_ENV);
    const initial = getServerConfig()?.workspaceState;
    const failure = new Error("primary refused");
    api.updatePreferences.mockRejectedValueOnce(failure);
    const onError = vi.fn();
    expect(
      dispatchAtomicWorkspacePatch({
        environmentId: null,
        current: currentSettingsFor(null),
        patch: { sidebarThreadSortOrder: "created_at" },
        onError,
      }),
    ).toBe(true);
    expect(api.updatePreferences).toHaveBeenCalledTimes(1);
    await flushMicrotasks();
    expect(getServerConfig()?.workspaceState).toEqual(initial);
    expect(onError).toHaveBeenCalledWith(failure);
  });
  it("restores the last server snapshot after two consecutive overlapping failures", async () => {
    const api = createWorkspaceApiStub();
    envApiMocks.apisByEnvironmentId.set(PRIMARY_ENV, { workspace: api });
    for (const reverse of [false, true]) {
      const initial = getServerConfig()?.workspaceState;
      const writes = [
        createDeferred<WorkspaceStateSnapshot>(),
        createDeferred<WorkspaceStateSnapshot>(),
      ] as const;
      api.updatePreferences
        .mockReturnValueOnce(writes[0].promise)
        .mockReturnValueOnce(writes[1].promise);
      const onError = vi.fn();
      for (const value of ["created_at", "manual"] as const) {
        dispatchAtomicWorkspacePatch({
          environmentId: null,
          current: currentSettingsFor(null),
          patch: { sidebarProjectSortOrder: value },
          onError,
        });
      }
      writes[reverse ? 1 : 0].reject(new Error("first rejected"));
      await flushMicrotasks();
      expect(getServerConfig()?.workspaceState?.preferences.sidebarProjectSortOrder).toBe(
        reverse ? "created_at" : "manual",
      );
      writes[reverse ? 0 : 1].reject(new Error("last rejected"));
      await flushMicrotasks();
      expect(getServerConfig()?.workspaceState).toEqual(initial);
      expect(onError).toHaveBeenCalledTimes(2);
    }
  });

  it("keeps pending workspace changes across a desk save and rolls back to its newest revision", async () => {
    const api = createWorkspaceApiStub();
    envApiMocks.apisByEnvironmentId.set(PRIMARY_ENV, { workspace: api });
    const pending = createDeferred<WorkspaceStateSnapshot>();
    api.updatePreferences.mockReturnValueOnce(pending.promise);
    dispatchAtomicWorkspacePatch({
      environmentId: null,
      current: currentSettingsFor(null),
      patch: { sidebarThreadSortOrder: "created_at" },
    });
    const newest = makeWorkspaceState({ revision: 5, hiddenSidebarProjectKeys: ["saved"] });
    applyWorkspaceStateSnapshotToStore(PRIMARY_ENV, newest);
    expect(getServerConfig()?.workspaceState?.preferences.sidebarThreadSortOrder).toBe(
      "created_at",
    );
    expect(getServerConfig()?.workspaceState?.hiddenSidebarProjectKeys).toEqual(["saved"]);
    pending.reject(new Error("rejected"));
    await flushMicrotasks();
    expect(getServerConfig()?.workspaceState).toEqual(newest);
    applyWorkspaceStateSnapshotToStore(PRIMARY_ENV, makeWorkspaceState({ revision: 4 }));
    expect(getServerConfig()?.workspaceState).toEqual(newest);
  });
});
