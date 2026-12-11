import {
  AuthSessionId,
  EnvironmentId,
  IsoDateTime,
  ProviderInstanceId,
  ThreadId,
  type ExecutionEnvironmentDescriptor,
  type OrchestrationThreadShell,
  type ServerNotificationStreamEvent,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";

import { SessionCredentialService } from "../auth/Services/SessionCredentialService.ts";
import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ScheduledFollowups } from "../scheduledFollowups/service.ts";
import { ClientPresenceRegistry, ClientPresenceRegistryLive } from "./ClientPresenceRegistry.ts";
import { NativeMobilePushTransport, NativePushRegistryLive } from "./NativePushRegistry.ts";
import {
  makeNotificationCoordinator,
  NotificationCoordinator,
  serverThreadNotificationTag,
} from "./NotificationCoordinator.ts";
import { ThreadReadStateLive, ThreadReadStateService } from "./ThreadReadState.ts";
import { WebPushNotifications } from "./WebPushNotifications.ts";

const ENV_ID = EnvironmentId.make("env-notif-test");

const TEST_DESCRIPTOR: ExecutionEnvironmentDescriptor = {
  environmentId: ENV_ID,
  label: "Test Mac",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
    serverReadState: true,
    clientPresence: true,
  },
};

function makeFakeThreadShell(threadId: ThreadId, title: string): OrchestrationThreadShell {
  return {
    id: threadId,
    projectId: null,
    title,
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    archivedAt: null,
    deletedAt: null,
    session: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
  };
}

function makeHarness(threads: ReadonlyArray<{ readonly id: ThreadId; readonly title: string }>) {
  const webPushSent: Array<{ readonly threadId: ThreadId; readonly kind: string }> = [];
  const shellById = new Map(threads.map((t) => [t.id, makeFakeThreadShell(t.id, t.title)]));

  const baseLayer = Layer.mergeAll(
    SqlitePersistenceMemory,
    Layer.succeed(ServerEnvironment, {
      getEnvironmentId: Effect.succeed(ENV_ID),
      getDescriptor: Effect.succeed(TEST_DESCRIPTOR),
    }),
    Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: (threadId) =>
        Effect.succeed(Option.fromUndefinedOr(shellById.get(threadId))),
    }),
    Layer.mock(ProviderService)({
      streamEvents: Stream.empty,
    }),
    Layer.mock(ScheduledFollowups)({
      notification: () => Effect.succeed({ notify: true }),
    }),
    Layer.mock(SessionCredentialService)({
      cookieName: "cafe_test",
      httpsCookieName: "cafe_test_https",
      streamChanges: Stream.empty,
    }),
    Layer.succeed(WebPushNotifications, {
      getPublicKey: () => Effect.succeed("pub"),
      saveSubscription: () => Effect.void,
      removeSubscription: () => Effect.void,
      updateSubscriptionLocale: () => Effect.void,
      notifyThreadDirect: (threadId, kind) =>
        Effect.sync(() => {
          webPushSent.push({ threadId, kind });
        }),
      startSessionReconciliation: () => Effect.void,
      start: () => Effect.void,
    }),
    Layer.succeed(NativeMobilePushTransport, {
      isConfigured: false,
      sendNotification: () => Effect.void,
      sendDismiss: () => Effect.void,
    }),
  );

  const notifLayer = Layer.effect(
    NotificationCoordinator,
    makeNotificationCoordinator({ desktopInactivityDelayMs: 15 * 60 * 1_000 }),
  ).pipe(
    Layer.provideMerge(NativePushRegistryLive),
    Layer.provideMerge(ClientPresenceRegistryLive),
    Layer.provideMerge(ThreadReadStateLive),
    Layer.provideMerge(baseLayer),
  );

  return { layer: notifLayer, webPushSent };
}

function seedThreadRow(threadId: ThreadId, title: string, createdAt = "2026-01-01T00:00:00.000Z") {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
        branch, worktree_path, latest_turn_id, created_at, updated_at, archived_at, deleted_at
      ) VALUES (
        ${threadId}, NULL, ${title}, '{"provider":"codex","model":"gpt-5.4"}', 'full-access', 'default',
        NULL, NULL, NULL, ${createdAt}, ${createdAt}, NULL, NULL
      )
    `;
  });
}

describe("ThreadReadStateService & NotificationCoordinator (15-minute Desktop inactivity)", () => {
  it("enforces monotonic read cursors, clamps future clock skew, and rejects hard-deleted threads", async () => {
    const t1 = ThreadId.make("thread-read-1");
    const { layer } = makeHarness([{ id: t1, title: "Read test" }]);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const readState = yield* ThreadReadStateService;
          const sql = yield* SqlClient.SqlClient;
          yield* TestClock.setTime(Date.parse("2026-01-01T01:00:00.000Z"));
          yield* seedThreadRow(t1, "Read test");

          // Future client timestamp is clamped to server wall clock.
          const first = yield* readState.markThreadRead({
            threadId: t1,
            readAt: IsoDateTime.make("2026-01-01T05:00:00.000Z"),
          });
          expect(first.lastReadAt).toBe("2026-01-01T01:00:00.000Z");

          // Earlier timestamp must NOT move the read cursor backwards.
          const older = yield* readState.markThreadRead({
            threadId: t1,
            readAt: IsoDateTime.make("2026-01-01T00:30:00.000Z"),
          });
          expect(older.lastReadAt).toBe("2026-01-01T01:00:00.000Z");

          // Advance server time and move read cursor forward.
          yield* TestClock.setTime(Date.parse("2026-01-01T02:00:00.000Z"));
          const advanced = yield* readState.markThreadRead({
            threadId: t1,
            readAt: IsoDateTime.make("2026-01-01T01:45:00.000Z"),
          });
          expect(advanced.lastReadAt).toBe("2026-01-01T01:45:00.000Z");

          // Hard-deleted thread is rejected.
          yield* sql`
            INSERT INTO hard_deleted_threads (thread_id, deleted_at)
            VALUES (${t1}, '2026-01-01T02:00:00.000Z')
          `;
          const exit = yield* Effect.exit(
            readState.markThreadRead({
              threadId: t1,
              readAt: IsoDateTime.make("2026-01-01T02:00:00.000Z"),
            }),
          );
          expect(exit._tag).toBe("Failure");
        }),
      ).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
    );
  });

  it("delivers Desktop immediately, delays phones 15m, catches up unread items, clears on read, and clears phones when Desktop resumes", async () => {
    const t1 = ThreadId.make("thread-1");
    const t2 = ThreadId.make("thread-2");
    const t3 = ThreadId.make("thread-3");
    const { layer, webPushSent } = makeHarness([
      { id: t1, title: "Chat One" },
      { id: t2, title: "Chat Two" },
      { id: t3, title: "Chat Three" },
    ]);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const presence = yield* ClientPresenceRegistry;
          const readState = yield* ThreadReadStateService;
          const coordinator = yield* NotificationCoordinator;

          yield* TestClock.setTime(Date.parse("2026-01-01T10:00:00.000Z"));
          yield* seedThreadRow(t1, "Chat One", "2026-01-01T09:50:00.000Z");
          yield* seedThreadRow(t2, "Chat Two", "2026-01-01T09:50:00.000Z");
          yield* seedThreadRow(t3, "Chat Three", "2026-01-01T09:50:00.000Z");

          yield* coordinator.start();
          yield* Effect.yieldNow;

          const desktopSession = AuthSessionId.make("sess-desktop");
          const mobileSession = AuthSessionId.make("sess-mobile");

          // Register Desktop active at 10:00 viewing nothing, Mobile connected in background.
          yield* presence.reportPresence({
            connectionId: "conn-desktop",
            sessionId: desktopSession,
            presence: {
              clientKind: "desktop",
              focused: true,
              userActive: true,
              visibleThreadIds: [],
            },
          });
          yield* presence.reportPresence({
            connectionId: "conn-mobile",
            sessionId: mobileSession,
            presence: {
              clientKind: "mobile",
              focused: false,
              userActive: false,
              visibleThreadIds: [],
            },
          });

          const desktopEvents = yield* Queue.unbounded<ServerNotificationStreamEvent>();
          const mobileEvents = yield* Queue.unbounded<ServerNotificationStreamEvent>();

          const desktopFiber = yield* coordinator
            .subscribeClient({ connectionId: "conn-desktop", fallbackKind: "desktop" })
            .pipe(
              Stream.runForEach((ev) => Queue.offer(desktopEvents, ev)),
              Effect.forkScoped,
            );
          const mobileFiber = yield* coordinator
            .subscribeClient({ connectionId: "conn-mobile", fallbackKind: "mobile" })
            .pipe(
              Stream.runForEach((ev) => Queue.offer(mobileEvents, ev)),
              Effect.forkScoped,
            );
          yield* Effect.yieldNow;

          // Drain initial snapshots.
          const firstDesktop = yield* Queue.take(desktopEvents);
          const firstMobile = yield* Queue.take(mobileEvents);
          expect(firstDesktop.type).toBe("snapshot");
          expect(firstMobile.type).toBe("snapshot");

          // 1. Active viewing suppresses notification completely.
          yield* presence.reportPresence({
            connectionId: "conn-desktop",
            sessionId: desktopSession,
            presence: {
              clientKind: "desktop",
              focused: true,
              userActive: true,
              visibleThreadIds: [t1],
            },
          });
          yield* coordinator.notifyEvent({ threadId: t1, kind: "completion" });
          yield* Effect.yieldNow;
          expect(yield* Queue.clear(desktopEvents)).toEqual([]);
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);

          // 2. Desktop goes unfocused at 10:00. At 10:05 t1 completes, at 10:08 t2 completes.
          yield* presence.reportPresence({
            connectionId: "conn-desktop",
            sessionId: desktopSession,
            presence: {
              clientKind: "desktop",
              focused: false,
              userActive: false,
              visibleThreadIds: [],
            },
          });

          yield* TestClock.adjust("5 minutes");
          yield* coordinator.notifyEvent({ threadId: t1, kind: "completion" });
          yield* TestClock.adjust("3 minutes");
          yield* coordinator.notifyEvent({ threadId: t2, kind: "completion" });

          // Desktop received BOTH immediately; Mobile received NOTHING yet (only 8m elapsed).
          const desktopNotifs = yield* Queue.takeN(desktopEvents, 2);
          expect(
            desktopNotifs.map((e) => (e.type === "notify" ? e.notification.threadId : e.type)),
          ).toEqual([t1, t2]);
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);
          expect(webPushSent).toEqual([]);

          // 3. User reads t1 at 10:10 -> dismisses t1 on all devices before 15m mark!
          yield* TestClock.adjust("2 minutes");
          yield* readState.markThreadRead({
            threadId: t1,
            readAt: IsoDateTime.make("2026-01-01T10:10:00.000Z"),
          });
          const desktopDismiss1 = yield* Queue.take(desktopEvents);
          expect(desktopDismiss1.type === "dismiss" && desktopDismiss1.threadId === t1).toBe(true);
          const mobileDismiss1 = yield* Queue.take(mobileEvents);
          expect(mobileDismiss1.type === "dismiss" && mobileDismiss1.threadId === t1).toBe(true);

          // 4. Advance past 15 minutes from last Desktop active (10:15+).
          // Catch-up flush fires for t2 ONLY (t1 was already read!).
          yield* TestClock.adjust("6 minutes");
          const mobileCatchUp = yield* Queue.take(mobileEvents);
          expect(mobileCatchUp.type).toBe("notify");
          if (mobileCatchUp.type === "notify") {
            expect(mobileCatchUp.notification.threadId).toBe(t2);
            expect(mobileCatchUp.notification.isCatchUp).toBe(true);
          }
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);
          expect(webPushSent).toEqual([{ threadId: t2, kind: "completion" }]);

          // 5. While Desktop is still inactive (> 15m), t3 completes -> goes to BOTH immediately.
          yield* TestClock.adjust("1 minute");
          yield* coordinator.notifyEvent({ threadId: t3, kind: "user-input" });
          const desktopImmediate = yield* Queue.take(desktopEvents);
          expect(desktopImmediate.type === "notify" && desktopImmediate.notification.threadId).toBe(
            t3,
          );
          const mobileImmediate = yield* Queue.take(mobileEvents);
          expect(mobileImmediate.type === "notify" && mobileImmediate.notification.threadId).toBe(
            t3,
          );

          // 6. Desktop resumes active -> Mobile automatically receives dismiss for t2 and t3!
          yield* presence.reportPresence({
            connectionId: "conn-desktop",
            sessionId: desktopSession,
            presence: {
              clientKind: "desktop",
              focused: true,
              userActive: true,
              visibleThreadIds: [],
            },
          });
          const desktopActiveDismiss = yield* Queue.take(mobileEvents);
          expect(desktopActiveDismiss.type).toBe("dismiss");
          if (desktopActiveDismiss.type === "dismiss") {
            expect(desktopActiveDismiss.reason).toBe("desktop-active");
            expect(desktopActiveDismiss.tags).toContain(serverThreadNotificationTag(ENV_ID, t2));
            expect(desktopActiveDismiss.tags).toContain(serverThreadNotificationTag(ENV_ID, t3));
          }

          // Reconnecting Mobile receives snapshot with NO active phone tags now.
          const reconnectEvents = yield* coordinator
            .subscribeClient({ connectionId: "conn-mobile-2", fallbackKind: "mobile" })
            .pipe(Stream.take(1), Stream.runCollect);
          const snap = reconnectEvents[0];
          expect(snap?.type).toBe("snapshot");
          if (snap?.type === "snapshot") {
            expect(snap.activeTags).toEqual([]);
          }

          yield* Fiber.interrupt(desktopFiber);
          yield* Fiber.interrupt(mobileFiber);
        }),
      ).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
    );
  });
});
