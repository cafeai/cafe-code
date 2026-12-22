import { act, useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ThreadId,
  type ScopedThreadRef,
  type ServerConfig,
  type ServerNotificationStreamEvent,
} from "@cafecode/contracts";
import { scopeThreadRef } from "@cafecode/client-runtime";
import { writePrimaryEnvironmentDescriptor } from "../environments/primary";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { resetServerStateForTests, setServerConfigSnapshot } from "../rpc/serverState";
import { desktopThreadNotificationTag } from "../lib/desktopNotifications";
import { ownNotificationFixture } from "./notificationFixture.test.fixture";

type FixtureThread = {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly title: string;
  readonly archivedAt?: string | null;
};

interface FakeNotificationInstance {
  readonly title: string;
  readonly options: NotificationOptions | undefined;
  readonly close: ReturnType<typeof vi.fn<() => void>>;
  onclick: ((this: Notification, ev: Event) => unknown) | null;
  onclose: ((this: Notification, ev: Event) => unknown) | null;
  onerror: ((this: Notification, ev: Event) => unknown) | null;
}

const ENV_ID = EnvironmentId.make("page-notif-env");
const THREAD_A = ThreadId.make("thread-a");
const THREAD_B = ThreadId.make("thread-b");
const THREAD_C = ThreadId.make("thread-c");

const fixture = vi.hoisted(() => ({
  threads: [] as readonly FixtureThread[],
  settings: { notificationsEnabled: true, userInputNotificationsEnabled: true },
  routeTarget: null as { readonly kind: "server"; readonly threadRef: ScopedThreadRef } | null,
  listeners: new Set<() => void>(),
  streamListeners: new Set<(event: ServerNotificationStreamEvent) => void>(),
  router: { navigate: vi.fn() },
  createdNotifications: [] as FakeNotificationInstance[],
}));

function useFixtureSnapshot<A>(read: () => A): A {
  return useSyncExternalStore((listener) => {
    fixture.listeners.add(listener);
    return () => fixture.listeners.delete(listener);
  }, read);
}

vi.mock("../environments/workspaceData", () => ({
  useWorkspaceSidebarThreads: () => useFixtureSnapshot(() => fixture.threads),
}));
vi.mock("../environments/workspace", () => ({
  useWorkspaceEnvironmentId: () => ENV_ID,
  useWorkspaceContextEnvironmentId: () => ENV_ID,
  readWorkspaceEnvironmentId: () => ENV_ID,
  readWorkspaceEnvironmentDescriptor: () => null,
  selectWorkspaceEnvironment: () => {},
  useIsSavedRemoteEnvironment: () => false,
  resetWorkspaceEnvironmentForTests: () => {},
}));
vi.mock("../hooks/useSettings", () => ({
  useSettings: () => useFixtureSnapshot(() => fixture.settings),
  getClientSettings: () => fixture.settings,
}));
vi.mock("@tanstack/react-router", () => ({
  useRouter: () => fixture.router,
  useParams: () => useFixtureSnapshot(() => fixture.routeTarget),
}));
vi.mock("../env", () => ({ isElectron: false }));
vi.mock("../environmentApi", () => ({
  readEnvironmentApi: () => ({
    notifications: {
      subscribe: (listener: (event: ServerNotificationStreamEvent) => void) => {
        fixture.streamListeners.add(listener);
        return () => {
          fixture.streamListeners.delete(listener);
        };
      },
    },
  }),
  ensureEnvironmentApi: vi.fn(),
}));

import { DesktopNotificationWatcher } from "./DesktopNotificationWatcher";

class FakeBrowserNotification {
  static permission: NotificationPermission = "granted";
  readonly title: string;
  readonly options: NotificationOptions | undefined;
  readonly close = vi.fn<() => void>();
  onclick: ((this: Notification, ev: Event) => unknown) | null = null;
  onclose: ((this: Notification, ev: Event) => unknown) | null = null;
  onerror: ((this: Notification, ev: Event) => unknown) | null = null;

  constructor(title: string, options?: NotificationOptions) {
    this.title = title;
    this.options = options;
    fixture.createdNotifications.push(this);
  }
}

let owner: ReturnType<typeof ownNotificationFixture>;

async function emitStream(event: ServerNotificationStreamEvent) {
  await owner.run(() =>
    act(async () => {
      for (const listener of fixture.streamListeners) {
        listener(event);
      }
    }),
  );
}

function notifyEvent(threadId: ThreadId, title: string): ServerNotificationStreamEvent {
  return {
    type: "notify",
    notification: {
      id: `notif-${threadId}-${fixture.createdNotifications.length}`,
      threadId,
      kind: "completion",
      title,
      body: "Finished running",
      tag: desktopThreadNotificationTag(scopeThreadRef(ENV_ID, threadId)),
      createdAt: "2026-10-12T00:00:00.000Z",
    },
  };
}

beforeEach((context) => {
  owner = ownNotificationFixture(context);
  const environment = {
    environmentId: ENV_ID,
    label: "Page notification fixture",
    platform: { os: "darwin" as const, arch: "arm64" as const },
    serverVersion: "0.0.0",
    capabilities: { repositoryIdentity: true, clientPresence: true },
  };
  writePrimaryEnvironmentDescriptor(environment);
  setServerConfigSnapshot({
    cwd: "/tmp/fixture",
    keybindingsConfigPath: "/tmp/fixture/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    settings: DEFAULT_SERVER_SETTINGS,
    clientSettings: DEFAULT_CLIENT_SETTINGS,
    environment,
  } as unknown as ServerConfig);
  fixture.threads = [
    { environmentId: ENV_ID, id: THREAD_A, title: "Chat A" },
    { environmentId: ENV_ID, id: THREAD_B, title: "Chat B" },
    { environmentId: ENV_ID, id: THREAD_C, title: "Chat C" },
  ];
  fixture.settings = { notificationsEnabled: true, userInputNotificationsEnabled: true };
  fixture.routeTarget = null;
  fixture.listeners.clear();
  fixture.streamListeners.clear();
  fixture.router.navigate.mockReset();
  fixture.createdNotifications = [];
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  vi.spyOn(window, "focus").mockImplementation(() => {});
  vi.stubGlobal("Notification", FakeBrowserNotification);
  vi.stubGlobal("desktopBridge", undefined);
});

afterEach(async () => {
  await owner.cleanup();
  expect(fixture.listeners.size).toBe(0);
  expect(fixture.streamListeners.size).toBe(0);
  writePrimaryEnvironmentDescriptor(null);
  resetServerStateForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("browser page notification dismissal and reference lifecycle", () => {
  it("closes a page notification on dismiss while leaving another chat's notification open", async () => {
    const tagA = desktopThreadNotificationTag(scopeThreadRef(ENV_ID, THREAD_A));
    const tagB = desktopThreadNotificationTag(scopeThreadRef(ENV_ID, THREAD_B));
    await owner.mount(
      <AppAtomRegistryProvider>
        <DesktopNotificationWatcher />
      </AppAtomRegistryProvider>,
    );

    await emitStream(notifyEvent(THREAD_A, "Chat A"));
    await emitStream(notifyEvent(THREAD_B, "Chat B"));
    expect(fixture.createdNotifications).toHaveLength(2);
    const [notifA, notifB] = fixture.createdNotifications;
    expect(notifA?.options?.tag).toBe(tagA);
    expect(notifB?.options?.tag).toBe(tagB);

    await emitStream({
      type: "dismiss",
      tags: [tagA],
      threadId: THREAD_A,
      reason: "read",
    });

    expect(notifA?.close).toHaveBeenCalledTimes(1);
    expect(notifB?.close).not.toHaveBeenCalled();
  });

  it("closes stale page notifications on reconnect snapshot while keeping active ones open", async () => {
    const tagA = desktopThreadNotificationTag(scopeThreadRef(ENV_ID, THREAD_A));
    const tagB = desktopThreadNotificationTag(scopeThreadRef(ENV_ID, THREAD_B));
    await owner.mount(
      <AppAtomRegistryProvider>
        <DesktopNotificationWatcher />
      </AppAtomRegistryProvider>,
    );

    await emitStream(notifyEvent(THREAD_A, "Chat A"));
    await emitStream(notifyEvent(THREAD_B, "Chat B"));
    const [notifA, notifB] = fixture.createdNotifications;

    await emitStream({
      type: "snapshot",
      activeTags: [tagB],
      lastDesktopActiveAtMs: 0,
    });

    expect(notifA?.close).toHaveBeenCalledTimes(1);
    expect(notifB?.close).not.toHaveBeenCalled();

    // A later dismiss for tagA must not close notifA a second time (reference was dropped).
    await emitStream({
      type: "dismiss",
      tags: [tagA],
      threadId: THREAD_A,
      reason: "read",
    });
    expect(notifA?.close).toHaveBeenCalledTimes(1);
  });

  it("drops references on click or close and prevents a replaced notification from clearing the newer one", async () => {
    const tagA = desktopThreadNotificationTag(scopeThreadRef(ENV_ID, THREAD_A));
    const tagB = desktopThreadNotificationTag(scopeThreadRef(ENV_ID, THREAD_B));
    const tagC = desktopThreadNotificationTag(scopeThreadRef(ENV_ID, THREAD_C));
    await owner.mount(
      <AppAtomRegistryProvider>
        <DesktopNotificationWatcher />
      </AppAtomRegistryProvider>,
    );

    // Replacement: first notification's late close must not drop the newer notification's reference.
    await emitStream(notifyEvent(THREAD_A, "Chat A first"));
    await emitStream(notifyEvent(THREAD_A, "Chat A second"));
    const [notifA1, notifA2] = fixture.createdNotifications;
    expect(notifA1).toBeDefined();
    expect(notifA2).toBeDefined();
    // The shared tag already replaces the first one; closing it would re-alert.
    expect(notifA1!.close).not.toHaveBeenCalled();

    notifA1!.onclose?.call(notifA1 as unknown as Notification, new Event("close"));

    await emitStream({
      type: "dismiss",
      tags: [tagA],
      threadId: THREAD_A,
      reason: "read",
    });
    expect(notifA2!.close).toHaveBeenCalledTimes(1);

    // Click: opens the exact chat, closes the notification, and drops its reference.
    await emitStream(notifyEvent(THREAD_B, "Chat B"));
    const notifB = fixture.createdNotifications[2]!;
    notifB.onclick?.call(notifB as unknown as Notification, new Event("click"));
    expect(fixture.router.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENV_ID, threadId: THREAD_B },
    });
    expect(notifB.close).toHaveBeenCalledTimes(1);

    await emitStream({
      type: "dismiss",
      tags: [tagB],
      threadId: THREAD_B,
      reason: "read",
    });
    expect(notifB.close).toHaveBeenCalledTimes(1);

    // External close (user dismissed OS banner): drops reference so later dismiss does not re-close.
    await emitStream(notifyEvent(THREAD_C, "Chat C"));
    const notifC = fixture.createdNotifications[3]!;
    notifC.onclose?.call(notifC as unknown as Notification, new Event("close"));
    await emitStream({
      type: "dismiss",
      tags: [tagC],
      threadId: THREAD_C,
      reason: "read",
    });
    expect(notifC.close).not.toHaveBeenCalled();
  });
});
