import { act, useLayoutEffect, useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { render } from "vitest-browser-react";
import { ownNotificationFixture } from "./notificationFixture.test.fixture";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  FollowUpQueueItemId,
  IsoDateTime,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationQueuedFollowUp,
  type ScopedThreadRef,
  type ServerNotificationStreamEvent,
} from "@cafecode/contracts";
import { scopeThreadRef } from "@cafecode/client-runtime";
import { getUiLocale, setUiLocale, uiText } from "@cafecode/shared/i18n";

type FixtureThread = {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly title: string;
  readonly hasPendingUserInput: boolean;
  readonly session: {
    readonly status: "running" | "ready";
    readonly activeTurnId: TurnId | null;
  };
};

const fixture = vi.hoisted(() => ({
  threads: [] as readonly FixtureThread[],
  settings: { notificationsEnabled: true, userInputNotificationsEnabled: false },
  routeTarget: null as { readonly kind: "server"; readonly threadRef: ScopedThreadRef } | null,
  listeners: new Set<() => void>(),
  router: { navigate: vi.fn() },
  readApi: vi.fn(),
  policy:
    vi.fn<
      (input: {
        readonly threadId: ThreadId;
        readonly turnId: TurnId | null;
      }) => Promise<{ readonly notify: boolean }>
    >(),
  notify: vi.fn(),
  notificationListener: vi.fn(),
  clicks: new Set<(tag: string) => void>(),
}));

function useFixtureSnapshot<A>(read: () => A): A {
  return useSyncExternalStore((listener) => {
    fixture.listeners.add(listener);
    return () => fixture.listeners.delete(listener);
  }, read);
}

// The component runs unchanged against synthetic shell/settings/router inputs.
// Its real scheduled policy helper sees only this in-memory deferred API; the
// native notification bridge is replaced before mount, never OS delivery.
vi.mock("../environments/workspaceData", () => ({
  useWorkspaceSidebarThreads: () => useFixtureSnapshot(() => fixture.threads),
}));
vi.mock("../environments/workspace", () => ({
  useWorkspaceEnvironmentId: () => "notification-locale-owner",
  useWorkspaceContextEnvironmentId: () => "notification-locale-owner",
  readWorkspaceEnvironmentId: () => "notification-locale-owner",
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
// Toggle native notification mode per test via window.desktopBridge (checked
// dynamically by hasNativeNotificationBridge()) so static ESM `isElectron` does not latch.
vi.mock("../env", () => ({ isElectron: false }));
vi.mock("../environmentApi", () => ({
  readEnvironmentApi: fixture.readApi,
  ensureEnvironmentApi: fixture.readApi,
}));

import { DesktopNotificationWatcher } from "./DesktopNotificationWatcher";
import { useTaskAtriumStore } from "./atrium/taskAtriumStore";
import {
  ChatPaneRuntimeProvider,
  useChatPaneResource,
  useChatPaneSharedState,
} from "../chatPaneContext";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { useComposerDraftStore } from "../composerDraftStore";
import {
  resetPrimaryEnvironmentDescriptorForTests,
  updatePrimaryEnvironmentDescriptor,
} from "../environments/primary";
import {
  resetSavedEnvironmentRegistryStoreForTests,
  resetSavedEnvironmentRuntimeStoreForTests,
  useSavedEnvironmentRegistryStore,
} from "../environments/runtime/catalog";
import { desktopThreadNotificationTag } from "../lib/desktopNotifications";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { resetServerStateForTests, setServerConfigSnapshot } from "../rpc/serverState";
import { useStore } from "../store";

const environmentId = EnvironmentId.make("notification-locale-owner");
const threadId = ThreadId.make("notification-thread");
const turnId = TurnId.make("notification-turn-one");
const laterTurnId = TurnId.make("notification-turn-two");
const originalLocale = getUiLocale();
let mounted: Awaited<ReturnType<typeof render>> | undefined;
let owner: ReturnType<typeof ownNotificationFixture>;

function runningThread(activeTurnId: TurnId = turnId): FixtureThread {
  return {
    environmentId,
    id: threadId,
    title: "Opaque thread 日本語 한국어 /{title}",
    hasPendingUserInput: false,
    session: { status: "running", activeTurnId },
  };
}

function settledThread(): FixtureThread {
  return { ...runningThread(), session: { status: "ready", activeTurnId: null } };
}

async function publish(change: () => void) {
  await owner.run(() =>
    act(async () => {
      change();
      for (const listener of fixture.listeners) listener();
    }),
  );
}

function pendingDecision() {
  let resolve: (result: { readonly notify: boolean }) => void = () => {
    throw new Error("Synthetic decision was not initialized.");
  };
  const promise = new Promise<{ readonly notify: boolean }>((complete) => {
    resolve = complete;
  });
  fixture.policy.mockReturnValueOnce(promise);
  owner.onRetire(() => resolve({ notify: false }));
  return {
    async finish(notify = true) {
      // Real promise resolution and React's settled commit boundary, not fake
      // clocks or a polling delay that could hide another notification.
      await act(async () => {
        resolve({ notify });
        await promise;
      });
    },
  };
}

beforeEach((context) => {
  owner = ownNotificationFixture(context);
  setUiLocale("en");
  fixture.threads = [runningThread()];
  fixture.settings = { notificationsEnabled: true, userInputNotificationsEnabled: false };
  fixture.routeTarget = null;
  fixture.listeners.clear();
  fixture.router.navigate.mockReset();
  fixture.policy.mockReset().mockResolvedValue({ notify: true });
  fixture.readApi
    .mockReset()
    .mockReturnValue({ scheduledFollowups: { notification: fixture.policy } });
  fixture.notify.mockReset().mockResolvedValue("sent");
  fixture.notificationListener.mockReset();
  fixture.clicks.clear();
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  vi.stubGlobal("desktopBridge", {
    showNotification: fixture.notify,
    onNotificationClick: (listener: (tag: string) => void) => {
      fixture.notificationListener(listener);
      fixture.clicks.add(listener);
      return () => fixture.clicks.delete(listener);
    },
  });
});

afterEach(async () => {
  await owner.cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  useStore.setState({ environmentStateById: {} });
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  useTaskAtriumStore.setState({ open: false });
  useCommandPaletteStore.setState({ open: false, openIntent: null });
  resetSavedEnvironmentRegistryStoreForTests();
  resetSavedEnvironmentRuntimeStoreForTests();
  resetPrimaryEnvironmentDescriptorForTests();
  resetServerStateForTests();
  mounted = undefined;
  expect(fixture.listeners.size).toBe(0);
  expect(fixture.clicks.size).toBe(0);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setUiLocale(originalLocale);
});

describe("desktop completion notification language lifetime", () => {
  it.each(["ja", "ko"] as const)(
    "uses current %s when a delayed exact-turn policy resolves without re-admission",
    async (locale) => {
      const pending = pendingDecision();
      mounted = await owner.mount(<DesktopNotificationWatcher />);
      expect(fixture.policy).not.toHaveBeenCalled();
      await publish(() => {
        fixture.threads = [settledThread()];
      });
      expect(fixture.readApi).toHaveBeenCalledExactlyOnceWith(environmentId);
      expect(fixture.policy).toHaveBeenCalledExactlyOnceWith({ threadId, turnId });
      expect(fixture.notify).not.toHaveBeenCalled();

      setUiLocale(locale);
      await pending.finish();
      expect(fixture.notify).toHaveBeenCalledExactlyOnceWith({
        title: runningThread().title,
        body: uiText("Finished running", undefined, undefined, locale),
        tag: `cafe-code-thread:${environmentId.length}:${environmentId}:${threadId}`,
      });
      expect(fixture.clicks.size).toBe(1);
      expect(fixture.policy).toHaveBeenCalledTimes(1);
      setUiLocale(locale === "ja" ? "ko" : "ja");
      await publish(() => {
        fixture.threads = [settledThread()];
      });
      expect(fixture.notify).toHaveBeenCalledTimes(1);
      expect(fixture.policy).toHaveBeenCalledTimes(1);
      expect(fixture.router.navigate).not.toHaveBeenCalled();
    },
  );

  it("does not deliver an unmounted candidate or notify an already settled baseline after remount", async () => {
    const pending = pendingDecision();
    mounted = await owner.mount(<DesktopNotificationWatcher />);
    await publish(() => {
      fixture.threads = [settledThread()];
    });
    expect(fixture.policy).toHaveBeenCalledTimes(1);
    await mounted.unmount();
    mounted = await owner.mount(<DesktopNotificationWatcher />);
    setUiLocale("ja");
    await pending.finish();
    expect(fixture.notify).not.toHaveBeenCalled();
    expect(fixture.policy).toHaveBeenCalledTimes(1);
  });

  it.each(["before-candidate", "before-delivery"] as const)(
    "suppresses a focused current thread %s",
    async (when) => {
      const pending = pendingDecision();
      if (when === "before-candidate") {
        fixture.routeTarget = { kind: "server", threadRef: { environmentId, threadId } };
        vi.mocked(document.hasFocus).mockReturnValue(true);
      }
      mounted = await owner.mount(<DesktopNotificationWatcher />);
      await publish(() => {
        fixture.threads = [settledThread()];
      });
      if (when === "before-delivery") {
        expect(fixture.policy).toHaveBeenCalledTimes(1);
        await publish(() => {
          fixture.routeTarget = { kind: "server", threadRef: { environmentId, threadId } };
        });
        vi.mocked(document.hasFocus).mockReturnValue(true);
        setUiLocale("ko");
        await pending.finish();
      } else {
        expect(fixture.policy).not.toHaveBeenCalled();
      }
      expect(fixture.notify).not.toHaveBeenCalled();
    },
  );

  it.each(["before-candidate", "before-delivery"] as const)(
    "honors disabled notifications %s",
    async (when) => {
      const pending = pendingDecision();
      if (when === "before-candidate")
        fixture.settings = { ...fixture.settings, notificationsEnabled: false };
      mounted = await owner.mount(<DesktopNotificationWatcher />);
      await publish(() => {
        fixture.threads = [settledThread()];
      });
      if (when === "before-delivery") {
        expect(fixture.policy).toHaveBeenCalledTimes(1);
        await publish(() => {
          fixture.settings = { ...fixture.settings, notificationsEnabled: false };
        });
        setUiLocale("ja");
        await pending.finish();
      } else {
        expect(fixture.policy).not.toHaveBeenCalled();
      }
      expect(fixture.notify).not.toHaveBeenCalled();
    },
  );

  it("retires the old exact-turn candidate when a later turn is running", async () => {
    const pending = pendingDecision();
    mounted = await owner.mount(<DesktopNotificationWatcher />);
    await publish(() => {
      fixture.threads = [settledThread()];
    });
    expect(fixture.policy).toHaveBeenCalledExactlyOnceWith({ threadId, turnId });
    await publish(() => {
      fixture.threads = [runningThread(laterTurnId)];
    });
    setUiLocale("ko");
    await pending.finish();
    expect(fixture.notify).not.toHaveBeenCalled();
    expect(fixture.policy).toHaveBeenCalledTimes(1);
    expect(fixture.router.navigate).not.toHaveBeenCalled();
  });
});

describe("desktop input notifications", () => {
  it("notifies once with completion disabled and opens the exact chat on click", async () => {
    fixture.settings = { notificationsEnabled: false, userInputNotificationsEnabled: true };
    const pending = pendingDecision();
    mounted = await owner.mount(<DesktopNotificationWatcher />);
    await publish(() => {
      fixture.threads = [{ ...runningThread(), hasPendingUserInput: true }];
    });
    expect(fixture.policy).toHaveBeenCalledExactlyOnceWith({ threadId, turnId });
    setUiLocale("ko");
    await pending.finish();
    expect(fixture.notify).toHaveBeenCalledExactlyOnceWith({
      title: runningThread().title,
      body: uiText("Waiting for your input", undefined, undefined, "ko"),
      tag: `cafe-code-thread:${environmentId.length}:${environmentId}:${threadId}`,
    });
    await publish(() => {
      fixture.threads = [{ ...runningThread(), hasPendingUserInput: true }];
    });
    expect(fixture.notify).toHaveBeenCalledOnce();
    for (const onClick of fixture.clicks) onClick("foreign-tag");
    expect(fixture.router.navigate).not.toHaveBeenCalled();
    for (const onClick of fixture.clicks)
      onClick(`cafe-code-thread:${environmentId.length}:${environmentId}:${threadId}`);
    expect(fixture.router.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
  });

  it("retires a question answered before its policy read finishes", async () => {
    fixture.settings = { notificationsEnabled: false, userInputNotificationsEnabled: true };
    const pending = pendingDecision();
    mounted = await owner.mount(<DesktopNotificationWatcher />);
    await publish(() => {
      fixture.threads = [{ ...runningThread(), hasPendingUserInput: true }];
    });
    expect(fixture.policy).toHaveBeenCalledOnce();
    await publish(() => {
      fixture.threads = [runningThread()];
    });
    await pending.finish();
    expect(fixture.notify).not.toHaveBeenCalled();
  });

  it("honors input opt-out during a pending policy read", async () => {
    fixture.settings = { notificationsEnabled: false, userInputNotificationsEnabled: true };
    const pending = pendingDecision();
    mounted = await owner.mount(<DesktopNotificationWatcher />);
    await publish(() => {
      fixture.threads = [{ ...runningThread(), hasPendingUserInput: true }];
    });
    expect(fixture.policy).toHaveBeenCalledOnce();
    await publish(() => {
      fixture.settings = { ...fixture.settings, userInputNotificationsEnabled: false };
    });
    await pending.finish();
    expect(fixture.notify).not.toHaveBeenCalled();
  });
});

function makeServerFollowUpItem(
  overrides: Partial<OrchestrationQueuedFollowUp> = {},
): OrchestrationQueuedFollowUp {
  return {
    id: FollowUpQueueItemId.make("server-fu-1"),
    sortOrder: 0,
    revision: 1,
    promptText: "Queued prompt",
    attachments: [],
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    queuedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    blockedCode: null,
    blockedReason: null,
    ...overrides,
  };
}

function setServerQueueState(input: {
  readonly queuedFollowUps?: readonly OrchestrationQueuedFollowUp[];
  readonly paused?: boolean;
}) {
  useStore.setState({
    environmentStateById: {
      [environmentId]: {
        projectIds: [],
        projectById: {},
        threadIds: [threadId],
        threadIdsByProjectId: {},
        threadShellById: {},
        threadSessionById: {},
        threadTurnStateById: {},
        messageIdsByThreadId: {},
        messageByThreadId: {},
        activityIdsByThreadId: {},
        activityByThreadId: {},
        proposedPlanIdsByThreadId: {},
        proposedPlanByThreadId: {},
        turnDiffIdsByThreadId: {},
        turnDiffSummaryByThreadId: {},
        sidebarThreadSummaryById: {},
        bootstrapComplete: true,
        ...(input.queuedFollowUps
          ? { queuedFollowUpsByThreadId: { [threadId]: input.queuedFollowUps } }
          : {}),
        ...(input.paused ? { followUpQueuePausedByThreadId: { [threadId]: true } } : {}),
      },
    },
  });
}

describe("queued prompt completion suppression", () => {
  it("suppresses completion notifications when an unpaused, unblocked server follow-up is queued, while allowing user-input and paused/blocked/held states", async () => {
    fixture.settings = { notificationsEnabled: true, userInputNotificationsEnabled: true };
    setServerQueueState({ queuedFollowUps: [makeServerFollowUpItem()] });
    mounted = await owner.mount(<DesktopNotificationWatcher />);

    // Runnable server follow-up suppresses completion.
    await publish(() => {
      fixture.threads = [settledThread()];
    });
    expect(fixture.policy).not.toHaveBeenCalled();
    expect(fixture.notify).not.toHaveBeenCalled();

    // User-input still notifies even when a prompt is queued.
    await publish(() => {
      fixture.threads = [{ ...runningThread(), hasPendingUserInput: true }];
    });
    expect(fixture.policy).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(fixture.notify).toHaveBeenCalledOnce());
    expect(fixture.notify).toHaveBeenCalledWith({
      title: runningThread().title,
      body: uiText("Waiting for your input", undefined, undefined, "en"),
      tag: `cafe-code-thread:${environmentId.length}:${environmentId}:${threadId}`,
    });

    // Paused queue does NOT suppress completion.
    setServerQueueState({ queuedFollowUps: [makeServerFollowUpItem()], paused: true });
    await publish(() => {
      fixture.threads = [settledThread()];
    });
    await vi.waitFor(() => expect(fixture.notify).toHaveBeenCalledTimes(2));
    expect(fixture.notify).toHaveBeenLastCalledWith({
      title: runningThread().title,
      body: uiText("Finished running", undefined, undefined, "en"),
      tag: `cafe-code-thread:${environmentId.length}:${environmentId}:${threadId}`,
    });

    // Blocked head item does NOT suppress completion even with an unblocked item behind it.
    await publish(() => {
      fixture.threads = [runningThread(laterTurnId)];
    });
    setServerQueueState({
      queuedFollowUps: [
        makeServerFollowUpItem({
          id: FollowUpQueueItemId.make("server-fu-blocked"),
          sortOrder: 0,
          blockedCode: "provider-unavailable",
          blockedReason: "Disabled",
        }),
        makeServerFollowUpItem({
          id: FollowUpQueueItemId.make("server-fu-behind"),
          sortOrder: 1,
        }),
      ],
    });
    await publish(() => {
      fixture.threads = [settledThread()];
    });
    await vi.waitFor(() => expect(fixture.notify).toHaveBeenCalledTimes(3));

    // Editing the head item holds dispatch, so completion DOES notify.
    await publish(() => {
      fixture.threads = [runningThread()];
    });
    const headItem = makeServerFollowUpItem({ id: FollowUpQueueItemId.make("server-fu-editing") });
    setServerQueueState({ queuedFollowUps: [headItem] });
    useComposerDraftStore
      .getState()
      .beginQueueEdit(scopeThreadRef(environmentId, threadId), headItem.id, {
        queueEditingRevision: headItem.revision,
        prompt: headItem.promptText,
        images: [],
        files: [],
        modelSelection: headItem.modelSelection,
      });
    await publish(() => {
      fixture.threads = [settledThread()];
    });
    await vi.waitFor(() => expect(fixture.notify).toHaveBeenCalledTimes(4));
  });

  it("suppresses completion if a follow-up is queued while the scheduled policy lookup is in flight", async () => {
    const pending = pendingDecision();
    mounted = await owner.mount(<DesktopNotificationWatcher />);
    await publish(() => {
      fixture.threads = [settledThread()];
    });
    expect(fixture.policy).toHaveBeenCalledOnce();

    setServerQueueState({ queuedFollowUps: [makeServerFollowUpItem()] });
    await pending.finish(true);
    expect(fixture.notify).not.toHaveBeenCalled();
  });

  it("suppresses completion for runnable client-side queues and pending dispatches, while honoring manual Stop barriers", async () => {
    type RuntimeControls = {
      setQueues: (
        next: Record<
          string,
          ReadonlyArray<{
            readonly environmentId: string;
            readonly blockedReason: string | null;
            readonly dispatchState?: "pending" | "claimed";
          }>
        >,
      ) => void;
      setPending: (next: Record<string, unknown>) => void;
      setStopBarrier: (stopped: boolean) => void;
    };
    let controls: RuntimeControls | undefined;

    function QueueHarness({ onReady }: { readonly onReady: (next: RuntimeControls) => void }) {
      const runtimeKey = `chat-runtime:${environmentId}:`;
      const [, setQueues] = useChatPaneSharedState<
        Record<
          string,
          ReadonlyArray<{
            readonly environmentId: string;
            readonly blockedReason: string | null;
            readonly dispatchState?: "pending" | "claimed";
          }>
        >
      >(`${runtimeKey}queues`, () => ({}));
      const [, setPending] = useChatPaneSharedState<Record<string, unknown>>(
        `${runtimeKey}pending-queue`,
        () => ({}),
      );
      const stops = useChatPaneResource(`${runtimeKey}stops`, () => ({
        current: {} as Record<string, unknown>,
      }));
      useLayoutEffect(() => {
        onReady({
          setQueues,
          setPending,
          setStopBarrier: (stopped) => {
            if (stopped) {
              stops.current[threadId] = { stoppedAt: "2026-01-01T00:00:00.000Z" };
            } else {
              delete stops.current[threadId];
            }
          },
        });
      }, [onReady, setPending, setQueues, stops]);
      return null;
    }

    mounted = await owner.mount(
      <ChatPaneRuntimeProvider>
        <QueueHarness
          onReady={(next) => {
            controls = next;
          }}
        />
        <DesktopNotificationWatcher />
      </ChatPaneRuntimeProvider>,
    );

    // 1. Runnable client-side queued prompt suppresses completion.
    controls!.setQueues({
      [threadId]: [{ environmentId, blockedReason: null, dispatchState: "pending" }],
    });
    await publish(() => {
      fixture.threads = [settledThread()];
    });
    expect(fixture.notify).not.toHaveBeenCalled();

    // 2. Manual Stop barrier holds client queue -> completion DOES notify.
    await publish(() => {
      fixture.threads = [runningThread(laterTurnId)];
    });
    controls!.setStopBarrier(true);
    await publish(() => {
      fixture.threads = [settledThread()];
    });
    await vi.waitFor(() => expect(fixture.notify).toHaveBeenCalledOnce());

    // 3. In-flight pending-queue dispatch suppresses completion even before turn.started arrives.
    await publish(() => {
      fixture.threads = [runningThread()];
    });
    controls!.setStopBarrier(false);
    controls!.setQueues({});
    controls!.setPending({ [threadId]: { itemId: "pending-1" } });
    await publish(() => {
      fixture.threads = [settledThread()];
    });
    expect(fixture.notify).toHaveBeenCalledOnce();
  });
});

function setEnvThreadShellState(input: {
  readonly envId: EnvironmentId;
  readonly id?: ThreadId;
  readonly archivedAt?: string | null;
  readonly bootstrapComplete: boolean;
}) {
  const targetThreadId = input.id;
  useStore.setState((prev) => ({
    environmentStateById: {
      ...prev.environmentStateById,
      [input.envId]: {
        projectIds: [],
        projectById: {},
        threadIds: targetThreadId ? [targetThreadId] : [],
        threadIdsByProjectId: {},
        threadShellById: targetThreadId
          ? {
              [targetThreadId]: {
                id: targetThreadId,
                environmentId: input.envId,
                codexThreadId: null,
                projectId: null,
                title: "Remote notification chat",
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.4",
                },
                runtimeMode: "full-access",
                interactionMode: "default",
                error: null,
                createdAt: "2026-01-01T00:00:00.000Z",
                archivedAt: input.archivedAt ?? null,
                branch: null,
                worktreePath: null,
              },
            }
          : {},
        threadSessionById: {},
        threadTurnStateById: {},
        messageIdsByThreadId: {},
        messageByThreadId: {},
        activityIdsByThreadId: {},
        activityByThreadId: {},
        proposedPlanIdsByThreadId: {},
        proposedPlanByThreadId: {},
        turnDiffIdsByThreadId: {},
        turnDiffSummaryByThreadId: {},
        sidebarThreadSummaryById: {},
        bootstrapComplete: input.bootstrapComplete,
      },
    },
  }));
}

describe("desktop and web notification click routing", () => {
  it("routes clicks for threads belonging to non-selected environments and dismisses blocking overlays", async () => {
    const remoteEnvId = EnvironmentId.make("remote-notification-env");
    const remoteThreadId = ThreadId.make("remote-thread-42");
    setEnvThreadShellState({
      envId: remoteEnvId,
      id: remoteThreadId,
      bootstrapComplete: true,
    });
    useTaskAtriumStore.getState().setOpen(true);
    useCommandPaletteStore.getState().openAddProject();

    mounted = await owner.mount(<DesktopNotificationWatcher />);
    const remoteTag = desktopThreadNotificationTag(scopeThreadRef(remoteEnvId, remoteThreadId));
    for (const onClick of fixture.clicks) onClick(remoteTag);

    expect(useTaskAtriumStore.getState().open).toBe(false);
    expect(useCommandPaletteStore.getState().open).toBe(false);
    expect(useCommandPaletteStore.getState().openIntent).toBeNull();
    expect(fixture.router.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: remoteEnvId, threadId: remoteThreadId },
    });
  });

  it("never arms an ambush redirect from unavailable, archived, or foreign notification tags", async () => {
    const archivedThreadId = ThreadId.make("archived-thread");
    const missingThreadId = ThreadId.make("deleted-thread");
    setEnvThreadShellState({
      envId: environmentId,
      id: archivedThreadId,
      archivedAt: "2026-01-02T00:00:00.000Z",
      bootstrapComplete: true,
    });

    mounted = await owner.mount(<DesktopNotificationWatcher />);
    const archivedTag = desktopThreadNotificationTag(
      scopeThreadRef(environmentId, archivedThreadId),
    );
    const missingTag = desktopThreadNotificationTag(scopeThreadRef(environmentId, missingThreadId));

    for (const onClick of fixture.clicks) {
      onClick("foreign-tag");
      onClick(archivedTag);
      onClick(missingTag);
    }
    expect(fixture.router.navigate).not.toHaveBeenCalled();

    // Even if a thread list update later exposes those IDs (for example when
    // sending or restoring elsewhere), the stale failed click must stay inert.
    await publish(() => {
      fixture.threads = [
        runningThread(),
        { ...settledThread(), id: archivedThreadId },
        { ...settledThread(), id: missingThreadId },
      ];
    });
    expect(fixture.router.navigate).not.toHaveBeenCalled();
  });

  it("clears a cold-start buffered tap if the user navigates elsewhere before bootstrap completes", async () => {
    const remoteEnvId = EnvironmentId.make("cold-remote-env");
    const remoteThreadId = ThreadId.make("cold-remote-thread");
    useSavedEnvironmentRegistryStore.getState().upsert({
      environmentId: remoteEnvId,
      label: "Cold Remote",
      wsBaseUrl: "wss://cold.example",
      httpBaseUrl: "https://cold.example",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastConnectedAt: null,
    });
    setEnvThreadShellState({ envId: remoteEnvId, bootstrapComplete: false });
    fixture.routeTarget = {
      kind: "server",
      threadRef: { environmentId, threadId },
    };

    mounted = await owner.mount(<DesktopNotificationWatcher />);
    const coldTag = desktopThreadNotificationTag(scopeThreadRef(remoteEnvId, remoteThreadId));
    for (const onClick of fixture.clicks) onClick(coldTag);
    expect(fixture.router.navigate).not.toHaveBeenCalled();

    // User manually switches to another chat before remote bootstrap finishes.
    await publish(() => {
      fixture.routeTarget = {
        kind: "server",
        threadRef: { environmentId, threadId: ThreadId.make("user-chosen-chat") },
      };
    });

    // Remote bootstrap completes with the thread, but the user already moved on.
    await owner.run(() =>
      act(async () => {
        setEnvThreadShellState({
          envId: remoteEnvId,
          id: remoteThreadId,
          bootstrapComplete: true,
        });
      }),
    );
    expect(fixture.router.navigate).not.toHaveBeenCalled();

    // Positive cold-start path without manual navigation beforehand still routes once.
    const secondRemoteId = ThreadId.make("cold-remote-thread-2");
    setEnvThreadShellState({ envId: remoteEnvId, bootstrapComplete: false });
    const secondColdTag = desktopThreadNotificationTag(scopeThreadRef(remoteEnvId, secondRemoteId));
    for (const onClick of fixture.clicks) onClick(secondColdTag);
    expect(fixture.router.navigate).not.toHaveBeenCalled();

    await owner.run(() =>
      act(async () => {
        setEnvThreadShellState({
          envId: remoteEnvId,
          id: secondRemoteId,
          bootstrapComplete: true,
        });
      }),
    );
    expect(fixture.router.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: remoteEnvId, threadId: secondRemoteId },
    });
  });

  it("keeps a single native notification-click subscription across thread updates", async () => {
    mounted = await owner.mount(<DesktopNotificationWatcher />);
    expect(fixture.notificationListener).toHaveBeenCalledOnce();
    expect(fixture.clicks.size).toBe(1);

    for (let index = 0; index < 3; index += 1) {
      await publish(() => {
        fixture.threads = [{ ...runningThread(), title: `Updated while sending ${index}` }];
      });
    }

    expect(fixture.notificationListener).toHaveBeenCalledOnce();
    expect(fixture.clicks.size).toBe(1);
  });

  it("focuses the window and routes when clicking a live browser Notification", async () => {
    vi.stubGlobal("desktopBridge", undefined);

    const createdNotifications: Array<{
      readonly title: string;
      readonly close: ReturnType<typeof vi.fn>;
      onclick: (() => void) | null;
    }> = [];
    class FakeBrowserNotification {
      static permission: NotificationPermission = "granted";
      readonly title: string;
      readonly close = vi.fn();
      onclick: (() => void) | null = null;
      constructor(title: string) {
        this.title = title;
        createdNotifications.push(this);
      }
    }
    vi.stubGlobal("Notification", FakeBrowserNotification);
    const focusSpy = vi.spyOn(window, "focus").mockImplementation(() => {});

    let emitStreamEvent: ((event: ServerNotificationStreamEvent) => void) | undefined;
    fixture.readApi.mockReturnValue({
      notifications: {
        subscribe: (listener: (event: ServerNotificationStreamEvent) => void) => {
          emitStreamEvent = listener;
          return () => {};
        },
      },
      scheduledFollowups: { notification: fixture.policy },
    });

    const primaryDescriptor = {
      environmentId,
      label: "Primary",
      platform: { os: "darwin" as const, arch: "arm64" as const },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true, clientPresence: true },
    };
    updatePrimaryEnvironmentDescriptor(primaryDescriptor);
    setServerConfigSnapshot({
      environment: primaryDescriptor,
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "t3_session",
      },
      cwd: "/repo/project",
      keybindingsConfigPath: "/repo/project/keybindings.json",
      systemPromptPath: "/repo/project/SYSTEM.md",
      keybindings: [],
      issues: [],
      providers: [],
      availableEditors: [],
      observability: {
        logsDirectoryPath: "/repo/project/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
      },
      settings: DEFAULT_SERVER_SETTINGS,
      clientSettings: DEFAULT_CLIENT_SETTINGS,
    });

    mounted = await owner.mount(
      <AppAtomRegistryProvider>
        <DesktopNotificationWatcher />
      </AppAtomRegistryProvider>,
    );
    expect(emitStreamEvent).toBeDefined();

    const clickedThread = settledThread();
    const tag = desktopThreadNotificationTag(scopeThreadRef(environmentId, clickedThread.id));
    await publish(() => {
      fixture.threads = [clickedThread];
    });
    emitStreamEvent!({
      type: "notify",
      notification: {
        id: "notif-browser-click-1",
        threadId: clickedThread.id,
        kind: "completion",
        tag,
        title: clickedThread.title,
        body: "Finished running",
        createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      },
    });

    expect(createdNotifications).toHaveLength(1);
    const shown = createdNotifications[0]!;
    expect(shown.onclick).toBeTypeOf("function");

    shown.onclick!();
    expect(focusSpy).toHaveBeenCalledOnce();
    expect(shown.close).toHaveBeenCalledOnce();
    expect(fixture.router.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: clickedThread.id },
    });
  });
});
