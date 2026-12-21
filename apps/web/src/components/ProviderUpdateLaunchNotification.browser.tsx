import { useSyncExternalStore, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@cafecode/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { ownNotificationFixture } from "./notificationFixture.test.fixture";

type FixtureToastPayload = {
  readonly type?: string;
  readonly title?: ReactNode;
  readonly description?: ReactNode;
  readonly actionProps?: ComponentPropsWithoutRef<"button">;
  readonly data?: {
    readonly secondaryActionProps?: ComponentPropsWithoutRef<"button">;
    readonly onClose?: () => void;
  };
};

const fixture = vi.hoisted(() => ({
  selected: "remote",
  listeners: new Set<() => void>(),
  providerListeners: new Set<() => void>(),
  providers: [] as ServerProvider[],
  remoteUpdate: vi.fn(),
  localUpdate: vi.fn(),
  add: vi.fn(),
  update: vi.fn(),
  close: vi.fn(),
  dismissed: new Set<string>(),
  dismiss: vi.fn(),
  navigate: vi.fn(),
  reveal: vi.fn(),
  toastListeners: new Set<() => void>(),
  toastSnapshot: [] as readonly (readonly [string, FixtureToastPayload])[],
  toasts: new Map<string, FixtureToastPayload>(),
}));

vi.mock("../environments/workspace", () => ({
  readWorkspaceEnvironmentId: () => fixture.selected,
  useWorkspaceEnvironmentId: () =>
    useSyncExternalStore(
      (listener) => {
        fixture.listeners.add(listener);
        return () => fixture.listeners.delete(listener);
      },
      () => fixture.selected,
    ),
}));
vi.mock("../environments/primary", () => ({ usePrimaryEnvironmentId: () => "local" }));
vi.mock("../environments/workspaceApi", () => ({
  ensureWorkspaceApi: (environmentId: string) => ({
    server: {
      updateProvider: environmentId === "remote" ? fixture.remoteUpdate : fixture.localUpdate,
    },
  }),
}));
vi.mock("../rpc/serverState", () => ({
  useServerProviders: () =>
    useSyncExternalStore(
      (listener) => {
        fixture.providerListeners.add(listener);
        return () => fixture.providerListeners.delete(listener);
      },
      () => fixture.providers,
    ),
}));
vi.mock("../providerUpdateDismissal", () => ({
  useDismissedProviderUpdateNotificationKeys: () => ({
    dismissedNotificationKeys: fixture.dismissed,
    dismissNotificationKey: fixture.dismiss,
  }),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => fixture.navigate }));
vi.mock("./settings/settingsSearchLanding", () => ({ revealSettingsSearchTarget: fixture.reveal }));
vi.mock("./ui/toast", () => ({
  stackedThreadToast: (input: unknown) => input,
  toastManager: { add: fixture.add, update: fixture.update, close: fixture.close },
}));

import { ProviderUpdateLaunchNotification } from "./ProviderUpdateLaunchNotification";
import type { ProviderUpdateCandidate } from "./ProviderUpdateLaunchNotification.logic";

let controlledUpdateOwner: ReturnType<typeof ownNotificationFixture> | undefined;

function publishToastRevision() {
  fixture.toastSnapshot = [...fixture.toasts];
  for (const listener of fixture.toastListeners) listener();
}

function ToastSurface() {
  const toasts = useSyncExternalStore(
    (listener) => {
      fixture.toastListeners.add(listener);
      return () => fixture.toastListeners.delete(listener);
    },
    () => fixture.toastSnapshot,
  );
  return (
    <>
      <ProviderUpdateLaunchNotification />
      {toasts.map(([id, toast]) => (
        <section key={id} data-testid="retained-provider-toast" data-toast-id={id}>
          <h2 data-testid="provider-toast-title">{toast.title}</h2>
          <p data-testid="provider-toast-description">{toast.description}</p>
          {toast.actionProps ? <button {...toast.actionProps} data-testid="toast-action" /> : null}
        </section>
      ))}
    </>
  );
}

function providerFixture(version: string): ProviderUpdateCandidate {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-01T00:00:00Z",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: version,
      updateCommand: "codex update",
      canUpdate: true,
      checkedAt: "2026-09-01T00:00:00Z",
      message: "Update available",
    },
  };
}

beforeEach(() => {
  if (controlledUpdateOwner) throw new Error("Previous provider update fixture is still retiring.");
  fixture.selected = "remote";
  fixture.providers = [];
  fixture.dismissed.clear();
  fixture.toasts.clear();
  fixture.toastSnapshot = [];
  for (const mock of [
    fixture.remoteUpdate,
    fixture.localUpdate,
    fixture.add,
    fixture.update,
    fixture.close,
    fixture.dismiss,
    fixture.navigate,
    fixture.reveal,
  ]) {
    mock.mockReset();
  }
  fixture.navigate.mockResolvedValue(undefined);
  fixture.reveal.mockResolvedValue(true);
  fixture.add.mockImplementation((payload: FixtureToastPayload) => {
    const id = `toast-${fixture.add.mock.calls.length}`;
    fixture.toasts.set(id, payload);
    publishToastRevision();
    return id;
  });
  fixture.update.mockImplementation((id: string, payload: FixtureToastPayload) => {
    fixture.toasts.set(id, { ...fixture.toasts.get(id), ...payload });
    publishToastRevision();
  });
  fixture.close.mockImplementation((id: string) => {
    fixture.toasts.delete(id);
    publishToastRevision();
  });
});

afterEach(async () => {
  await controlledUpdateOwner?.cleanup();
  controlledUpdateOwner = undefined;
  expect(fixture.toastListeners.size).toBe(0);
  expect(fixture.listeners.size).toBe(0);
  expect(fixture.providerListeners.size).toBe(0);
});

it("updates only the selected server and discards its pending toast when switching to an identical provider on another server", async () => {
  fixture.providers = [providerFixture("scope-fixture-2.0.0")];
  let resolve!: (result: unknown) => void;
  fixture.remoteUpdate.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const screen = await render(<ProviderUpdateLaunchNotification />);
  try {
    await vi.waitFor(() => expect(fixture.add).toHaveBeenCalledOnce());
    const remotePrompt = fixture.add.mock.calls[0]![0];
    remotePrompt.actionProps.onClick();
    expect(fixture.remoteUpdate).toHaveBeenCalledExactlyOnceWith({
      provider: "codex",
      instanceId: "codex",
    });
    expect(fixture.localUpdate).not.toHaveBeenCalled();

    fixture.selected = "local";
    for (const listener of fixture.listeners) listener();
    await vi.waitFor(() => expect(fixture.add).toHaveBeenCalledTimes(2));
    expect(fixture.close).toHaveBeenCalledWith("toast-1");

    const updatesBeforeCompletion = fixture.update.mock.calls.length;
    resolve(fixture.providers[0]);
    await Promise.resolve();
    expect(fixture.update).toHaveBeenCalledTimes(updatesBeforeCompletion);
    expect(fixture.localUpdate).not.toHaveBeenCalled();
  } finally {
    await screen.unmount();
  }
});

it("routes a native failed-update Settings action to only the selected exact instance without passing output", async (context) => {
  const owner = ownNotificationFixture(context);
  controlledUpdateOwner = owner;
  const selected = {
    ...providerFixture("diagnostic-native-target-fixture-2.0.0"),
    instanceId: ProviderInstanceId.make("codex-personal"),
  };
  const other = {
    ...providerFixture("diagnostic-native-other-fixture-2.0.0"),
    versionAdvisory: {
      ...providerFixture("diagnostic-native-other-fixture-2.0.0").versionAdvisory,
      status: "current" as const,
    },
  };
  const failure = {
    status: "failed",
    startedAt: "2026-10-30T01:00:00.000Z",
    finishedAt: "2026-10-30T01:01:00.000Z",
    message: "Update command exited with code 1.",
    output: "selected-private-output",
  } as const;
  fixture.providers = [selected, other];
  fixture.remoteUpdate.mockResolvedValue({
    providers: [
      { ...other, updateState: { ...failure, output: "foreign-private-output" } },
      { ...selected, updateState: failure },
    ],
  });

  const view = await owner.mount(<ToastSurface />);
  await owner.run(() =>
    expect.element(view.getByTestId("toast-action")).toHaveTextContent("Update"),
  );
  await owner.run(() => view.getByTestId("toast-action").click());
  await owner.run(() =>
    expect
      .element(view.getByTestId("provider-toast-title"))
      .toHaveTextContent("Codex update failed"),
  );
  await owner.run(() =>
    expect.element(view.getByTestId("toast-action")).toHaveTextContent("Settings"),
  );
  expect(view.container.textContent).not.toContain("selected-private-output");
  expect(view.container.textContent).not.toContain("foreign-private-output");

  await owner.run(() => view.getByTestId("toast-action").click());
  await owner.run(() =>
    vi.waitFor(() =>
      expect(fixture.reveal).toHaveBeenCalledExactlyOnceWith({
        id: "provider:codex-personal",
        kind: "setting",
        root: document.body,
        isCurrent: expect.any(Function),
      }),
    ),
  );
  expect(fixture.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/settings/providers" });
  expect(fixture.localUpdate).not.toHaveBeenCalled();

  const target = fixture.reveal.mock.calls[0]![0] as { isCurrent: () => boolean };
  expect(target.isCurrent()).toBe(true);
  fixture.selected = "local";
  expect(target.isCurrent()).toBe(false);
});

it("does not reveal an old server's similarly named provider after native Settings navigation settles late", async (context) => {
  const owner = ownNotificationFixture(context);
  controlledUpdateOwner = owner;
  const selected = providerFixture("diagnostic-native-navigation-fixture-2.0.0");
  fixture.providers = [selected];
  fixture.remoteUpdate.mockResolvedValue({
    providers: [
      {
        ...selected,
        updateState: {
          status: "failed",
          startedAt: "2026-10-30T01:00:00.000Z",
          finishedAt: "2026-10-30T01:01:00.000Z",
          message: "Update command exited with code 1.",
          output: "private-output-never-passed-to-navigation",
        },
      },
    ],
  });

  let releaseNavigation!: () => void;
  const navigation = new Promise<void>((resolve) => {
    releaseNavigation = resolve;
  });
  owner.onRetire(() => releaseNavigation());
  fixture.navigate.mockImplementation(() => navigation);

  const view = await owner.mount(<ToastSurface />);
  await owner.run(() =>
    expect.element(view.getByTestId("toast-action")).toHaveTextContent("Update"),
  );
  await owner.run(() => view.getByTestId("toast-action").click());
  await owner.run(() =>
    expect.element(view.getByTestId("toast-action")).toHaveTextContent("Settings"),
  );
  await owner.run(() => view.getByTestId("toast-action").click());
  expect(fixture.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/settings/providers" });

  fixture.selected = "local";
  for (const listener of fixture.listeners) listener();
  releaseNavigation();
  await owner.run(() => navigation);
  expect(fixture.reveal).not.toHaveBeenCalled();
  expect(fixture.localUpdate).not.toHaveBeenCalled();
});
