import {
  AuthSessionId,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  EventId,
  FollowUpQueueItemId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ExecutionEnvironmentDescriptor,
  type OrchestrationThreadShell,
  type ProviderRuntimeEvent,
  type ServerNotificationStreamEvent,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";

import { SessionCredentialService } from "../auth/Services/SessionCredentialService.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { FollowUpQueueReactorLive } from "../orchestration/Layers/FollowUpQueueReactor.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import {
  FollowUpQueueReactor,
  type FollowUpQueueReactorShape,
} from "../orchestration/Services/FollowUpQueueReactor.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolverLive } from "../project/Layers/RepositoryIdentityResolver.ts";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import { ProviderInstanceRegistry } from "../provider/Services/ProviderInstanceRegistry.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ScheduledFollowups } from "../scheduledFollowups/service.ts";
import {
  CLIENT_PRESENCE_STALE_MS,
  ClientPresenceRegistry,
  ClientPresenceRegistryLive,
} from "./ClientPresenceRegistry.ts";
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

function makeHarness(
  threads: ReadonlyArray<{ readonly id: ThreadId; readonly title: string }>,
  options?: {
    readonly providerEvents?: Stream.Stream<ProviderRuntimeEvent>;
    readonly followUpQueueReactor?: FollowUpQueueReactorShape;
    readonly desktopInactivityDelayMs?: number;
  },
) {
  const webPushSent: Array<{ readonly threadId: ThreadId; readonly kind: string }> = [];
  // The mobile stream and Web Push run independently from the test fiber.
  // Signal only after the mock has recorded the actual transport call.
  const firstWebPush = Deferred.makeUnsafe<void>();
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
      streamEvents: options?.providerEvents ?? Stream.empty,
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
          Deferred.doneUnsafe(firstWebPush, Effect.void);
        }),
      startSessionReconciliation: () => Effect.void,
      start: () => Effect.void,
    }),
    Layer.succeed(NativeMobilePushTransport, {
      isConfigured: false,
      sendNotification: () => Effect.void,
      sendDismiss: () => Effect.void,
    }),
    ...(options?.followUpQueueReactor
      ? [Layer.succeed(FollowUpQueueReactor, options.followUpQueueReactor)]
      : []),
  );

  const notifLayer = Layer.effect(
    NotificationCoordinator,
    makeNotificationCoordinator({
      desktopInactivityDelayMs: options?.desktopInactivityDelayMs ?? 15 * 60 * 1_000,
    }),
  ).pipe(
    Layer.provideMerge(NativePushRegistryLive),
    Layer.provideMerge(ClientPresenceRegistryLive),
    Layer.provideMerge(ThreadReadStateLive),
    Layer.provideMerge(baseLayer),
  );

  return { layer: notifLayer, webPushSent, awaitFirstWebPush: Deferred.await(firstWebPush) };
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

function seedFollowUpRow(input: {
  readonly threadId: ThreadId;
  readonly itemId: string;
  readonly sortOrder?: number;
  readonly blockedCode?: string | null;
}) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_thread_follow_ups (
        thread_id, item_id, sort_order, revision, prompt_text, attachments_json,
        model_selection_json, runtime_mode, interaction_mode, queued_at, updated_at,
        blocked_code, blocked_reason
      ) VALUES (
        ${input.threadId}, ${input.itemId}, ${input.sortOrder ?? 0}, 1, 'Queued prompt', '[]',
        '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', 'default',
        '2026-01-01T10:00:00.000Z', '2026-01-01T10:00:00.000Z',
        ${input.blockedCode ?? null}, ${input.blockedCode ? "Blocked" : null}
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

  it("suppresses completion notifications for runnable queued follow-ups while honoring paused, blocked, edit-held, and input/approval states", async () => {
    const t1 = ThreadId.make("thread-queue-1");
    const t2 = ThreadId.make("thread-queue-2");
    const heldItemId = FollowUpQueueItemId.make("fu-held");
    let activeEditHold = false;

    const { layer, webPushSent } = makeHarness(
      [
        { id: t1, title: "Chat One" },
        { id: t2, title: "Chat Two" },
      ],
      {
        followUpQueueReactor: {
          start: () => Effect.void,
          drain: Effect.void,
          requestEvaluation: () => Effect.void,
          setEditHold: () => Effect.void,
          releaseConnectionEditHolds: () => Effect.void,
          clearThreadEditHolds: () => Effect.void,
          hasActiveEditHold: (threadId, itemId) =>
            Effect.succeed(activeEditHold && threadId === t1 && itemId === heldItemId),
        },
      },
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const presence = yield* ClientPresenceRegistry;
          const coordinator = yield* NotificationCoordinator;

          yield* TestClock.setTime(Date.parse("2026-01-01T10:20:00.000Z"));
          yield* seedThreadRow(t1, "Chat One", "2026-01-01T09:50:00.000Z");
          yield* seedThreadRow(t2, "Chat Two", "2026-01-01T09:50:00.000Z");
          yield* coordinator.start();
          yield* Effect.yieldNow;

          const desktopSession = AuthSessionId.make("sess-desktop");
          const mobileSession = AuthSessionId.make("sess-mobile");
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
          yield* Queue.take(desktopEvents);
          yield* Queue.take(mobileEvents);

          // 1. Runnable queued follow-up on t1 suppresses t1 completion across all channels,
          //    does NOT suppress t2 completion, and does NOT suppress t1 user-input/approval.
          yield* seedFollowUpRow({ threadId: t1, itemId: heldItemId, sortOrder: 0 });
          yield* coordinator.notifyEvent({
            threadId: t1,
            kind: "completion",
            turnId: TurnId.make("turn-1"),
          });
          yield* Effect.yieldNow;
          expect(yield* Queue.clear(desktopEvents)).toEqual([]);
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);
          expect(webPushSent).toEqual([]);
          const ledgerAfterSuppress = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS "count" FROM pending_notifications WHERE thread_id = ${t1}
          `;
          expect(ledgerAfterSuppress[0]?.count).toBe(0);

          yield* coordinator.notifyEvent({
            threadId: t2,
            kind: "completion",
            turnId: TurnId.make("turn-t2"),
          });
          const t2Completion = yield* Queue.take(desktopEvents);
          expect(t2Completion.type === "notify" && t2Completion.notification.threadId).toBe(t2);
          yield* Queue.clear(mobileEvents);

          yield* coordinator.notifyEvent({ threadId: t1, kind: "user-input" });
          const t1Input = yield* Queue.take(desktopEvents);
          expect(t1Input.type === "notify" && t1Input.notification.kind).toBe("user-input");
          yield* Queue.clear(mobileEvents);

          yield* coordinator.notifyEvent({ threadId: t1, kind: "approval" });
          const t1Approval = yield* Queue.take(desktopEvents);
          expect(t1Approval.type === "notify" && t1Approval.notification.kind).toBe("approval");
          yield* Queue.clear(mobileEvents);

          // 2. Active edit hold on head item means queue will wait -> DO notify completion.
          activeEditHold = true;
          yield* coordinator.notifyEvent({
            threadId: t1,
            kind: "completion",
            turnId: TurnId.make("turn-2"),
          });
          const heldCompletion = yield* Queue.take(desktopEvents);
          expect(heldCompletion.type === "notify" && heldCompletion.notification.kind).toBe(
            "completion",
          );
          yield* Queue.clear(mobileEvents);
          activeEditHold = false;

          // 3. Paused queue -> DO notify completion.
          yield* sql`
            INSERT INTO projection_thread_follow_up_state (thread_id, paused, updated_at)
            VALUES (${t1}, 1, '2026-01-01T10:21:00.000Z')
          `;
          yield* coordinator.notifyEvent({
            threadId: t1,
            kind: "completion",
            turnId: TurnId.make("turn-3"),
          });
          const pausedCompletion = yield* Queue.take(desktopEvents);
          expect(pausedCompletion.type === "notify" && pausedCompletion.notification.kind).toBe(
            "completion",
          );
          yield* Queue.clear(mobileEvents);

          // 4. Unpaused, but head item is blocked (even with an unblocked item behind it) -> DO notify.
          yield* sql`UPDATE projection_thread_follow_up_state SET paused = 0 WHERE thread_id = ${t1}`;
          yield* sql`
            UPDATE projection_thread_follow_ups
            SET blocked_code = 'provider-unavailable', blocked_reason = 'Blocked'
            WHERE thread_id = ${t1} AND item_id = ${heldItemId}
          `;
          yield* seedFollowUpRow({ threadId: t1, itemId: "fu-behind", sortOrder: 1 });
          yield* coordinator.notifyEvent({
            threadId: t1,
            kind: "completion",
            turnId: TurnId.make("turn-4"),
          });
          const blockedHeadCompletion = yield* Queue.take(desktopEvents);
          expect(
            blockedHeadCompletion.type === "notify" && blockedHeadCompletion.notification.kind,
          ).toBe("completion");

          yield* Fiber.interrupt(desktopFiber);
          yield* Fiber.interrupt(mobileFiber);
        }),
      ).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
    );
  });

  it("handles queue-pop race via projection_turns/sessions, cleans up on turn.started, and skips stale catch-up rows", async () => {
    const t1 = ThreadId.make("thread-race-1");
    const t2 = ThreadId.make("thread-race-2");
    const control = ThreadId.make("thread-race-control");
    const providerPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());

    const { layer, webPushSent, awaitFirstWebPush } = makeHarness(
      [
        { id: t1, title: "Race Chat" },
        { id: t2, title: "Catch-Up Chat" },
        { id: control, title: "Unread Chat" },
      ],
      {
        providerEvents: Stream.fromPubSub(providerPubSub),
      },
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const presence = yield* ClientPresenceRegistry;
          const coordinator = yield* NotificationCoordinator;

          yield* TestClock.setTime(Date.parse("2026-01-01T10:00:00.000Z"));
          yield* seedThreadRow(t1, "Race Chat", "2026-01-01T09:50:00.000Z");
          yield* seedThreadRow(t2, "Catch-Up Chat", "2026-01-01T09:50:00.000Z");
          yield* seedThreadRow(control, "Unread Chat", "2026-01-01T09:50:00.000Z");
          yield* coordinator.start();
          yield* Effect.yieldNow;

          const desktopSession = AuthSessionId.make("sess-desktop");
          const mobileSession = AuthSessionId.make("sess-mobile");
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
            connectionId: "conn-desktop",
            sessionId: desktopSession,
            presence: {
              clientKind: "desktop",
              focused: false,
              userActive: false,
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
          yield* Queue.take(desktopEvents);
          yield* Queue.take(mobileEvents);

          // A. Negative guard: if completedTurnId is NOT in projection_turns yet and an unpromoted
          //    turn_id IS NULL pending row exists (from the completing turn itself), do NOT falsely suppress.
          const unrecordedTurn = TurnId.make("turn-unrecorded");
          yield* sql`
            INSERT INTO projection_turns (
              thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json
            ) VALUES (
              ${t1}, NULL, 'msg-unrecorded', 'pending', '2026-01-01T10:00:01.000Z', '[]'
            )
          `;
          yield* coordinator.notifyEvent({
            threadId: t1,
            kind: "completion",
            turnId: unrecordedTurn,
          });
          const unrecordedNotif = yield* Queue.take(desktopEvents);
          expect(unrecordedNotif.type).toBe("notify");

          // turn.started dismisses the unresolved completion row on t1.
          yield* PubSub.publish(providerPubSub, {
            eventId: EventId.make("evt-turn-start-1"),
            provider: ProviderDriverKind.make("codex"),
            threadId: t1,
            turnId: TurnId.make("turn-next-after-unrecorded"),
            createdAt: IsoDateTime.make("2026-01-01T10:00:02.000Z"),
            type: "turn.started",
          } as ProviderRuntimeEvent);
          const dismissOnStart = yield* Queue.take(desktopEvents);
          expect(dismissOnStart.type).toBe("dismiss");
          if (dismissOnStart.type === "dismiss") {
            expect(dismissOnStart.threadId).toBe(t1);
            expect(dismissOnStart.reason).toBe("resolved");
          }
          expect(yield* Queue.take(mobileEvents)).toMatchObject({
            type: "dismiss",
            threadId: t1,
            reason: "resolved",
          });

          // turn.started when NO completion notification is pending must NOT emit a spurious dismiss.
          yield* PubSub.publish(providerPubSub, {
            eventId: EventId.make("evt-turn-start-noop"),
            provider: ProviderDriverKind.make("codex"),
            threadId: t1,
            turnId: TurnId.make("turn-noop"),
            createdAt: IsoDateTime.make("2026-01-01T10:00:03.000Z"),
            type: "turn.started",
          } as ProviderRuntimeEvent);
          yield* Effect.yieldNow;
          expect(yield* Queue.clear(desktopEvents)).toEqual([]);

          // B. Race case: FollowUpQueueReactor already popped the queue and inserted a newer pending
          //    turn after completedTurn -> suppress completion notification!
          yield* sql`DELETE FROM projection_turns WHERE thread_id = ${t1}`;
          const completedTurn = TurnId.make("turn-completed-race");
          yield* sql`
            INSERT INTO projection_turns (
              thread_id, turn_id, state, requested_at, completed_at, checkpoint_files_json
            ) VALUES (
              ${t1}, ${completedTurn}, 'completed', '2026-01-01T10:01:00.000Z', '2026-01-01T10:01:05.000Z', '[]'
            )
          `;
          yield* sql`
            INSERT INTO projection_turns (
              thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json
            ) VALUES (
              ${t1}, NULL, 'msg-follow-up-dispatched', 'pending', '2026-01-01T10:01:06.000Z', '[]'
            )
          `;
          yield* coordinator.notifyEvent({
            threadId: t1,
            kind: "completion",
            turnId: completedTurn,
          });
          yield* Effect.yieldNow;
          expect(yield* Queue.clear(desktopEvents)).toEqual([]);

          // C. Catch-up flush skips stale pending completion row when a runnable follow-up or active
          //    turn appears during the 15-minute window, and marks it resolved in SQLite.
          yield* coordinator.notifyEvent({
            threadId: t2,
            kind: "completion",
            turnId: TurnId.make("turn-catchup"),
          });
          const t2Initial = yield* Queue.take(desktopEvents);
          expect(t2Initial).toMatchObject({ type: "notify", notification: { threadId: t2 } });

          yield* sql`
            INSERT INTO projection_thread_follow_ups (
              thread_id, item_id, sort_order, revision, prompt_text, attachments_json,
              model_selection_json, runtime_mode, interaction_mode, queued_at, updated_at,
              blocked_code, blocked_reason
            ) VALUES (
              ${t2}, 'fu-catchup', 0, 1, 'Queued during window', '[]',
              '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', 'default',
              '2026-01-01T10:05:00.000Z', '2026-01-01T10:05:00.000Z', NULL, NULL
            )
          `;
          // Advancing the clock wakes the timer but does not join its SQLite work.
          // The same flush resolves stale rows before delivering any eligible ones.
          // A second, still-unread completion proves that the flush actually ran.
          yield* coordinator.notifyEvent({
            threadId: control,
            kind: "completion",
            turnId: TurnId.make("turn-unread"),
          });
          expect(yield* Queue.take(desktopEvents)).toMatchObject({
            type: "notify",
            notification: { threadId: control },
          });
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);
          expect(webPushSent).toEqual([]);
          yield* TestClock.adjust("16 minutes");
          expect(yield* Queue.take(mobileEvents)).toMatchObject({
            type: "notify",
            notification: { threadId: control, isCatchUp: true },
          });
          yield* awaitFirstWebPush;
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);
          expect(webPushSent).toEqual([{ threadId: control, kind: "completion" }]);
          const staleCatchUp = yield* sql<{
            readonly resolved: number;
            readonly phoneNotifiedAt: string | null;
          }>`
            SELECT resolved_at IS NOT NULL AS "resolved", phone_notified_at AS "phoneNotifiedAt"
            FROM pending_notifications
            WHERE thread_id = ${t2}
          `;
          expect(staleCatchUp).toEqual([{ resolved: 1, phoneNotifiedAt: null }]);

          yield* Fiber.interrupt(desktopFiber);
          yield* Fiber.interrupt(mobileFiber);
        }),
      ).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
    );
  });

  it("end-to-end with FollowUpQueueReactor suppresses Turn 1 completion and notifies after queued Turn 2 finishes", async () => {
    const INSTANCE_ID = ProviderInstanceId.make("codex");
    const projectId = ProjectId.make("project-e2e-notif");
    const threadId = ThreadId.make("thread-e2e-notif");
    const providerPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());

    const baseInfra = OrchestrationProjectionSnapshotQueryLive.pipe(
      Layer.provideMerge(
        OrchestrationEngineLive.pipe(
          Layer.provide(OrchestrationProjectionSnapshotQueryLive),
          Layer.provide(OrchestrationProjectionPipelineLive),
        ),
      ),
      Layer.provideMerge(OrchestrationProjectionPipelineLive),
      Layer.provideMerge(OrchestrationEventStoreLive),
      Layer.provideMerge(OrchestrationCommandReceiptRepositoryLive),
      Layer.provideMerge(RepositoryIdentityResolverLive),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-notif-e2e-test-" })),
      Layer.provideMerge(NodeServices.layer),
    );

    const providerDeps = Layer.mergeAll(
      baseInfra,
      Layer.mock(ProviderService)({
        streamEvents: Stream.fromPubSub(providerPubSub),
        listSessions: () => Effect.succeed([]),
      }),
      Layer.mock(ProviderInstanceRegistry)({
        getInstance: (instanceId) =>
          Effect.succeed(
            instanceId === INSTANCE_ID
              ? ({
                  instanceId: INSTANCE_ID,
                  driverKind: ProviderDriverKind.make("codex"),
                  enabled: true,
                } as unknown as ProviderInstance)
              : undefined,
          ),
      }),
      Layer.succeed(ServerEnvironment, {
        getEnvironmentId: Effect.succeed(ENV_ID),
        getDescriptor: Effect.succeed(TEST_DESCRIPTOR),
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
        notifyThreadDirect: () => Effect.void,
        startSessionReconciliation: () => Effect.void,
        start: () => Effect.void,
      }),
      Layer.succeed(NativeMobilePushTransport, {
        isConfigured: false,
        sendNotification: () => Effect.void,
        sendDismiss: () => Effect.void,
      }),
    );

    const e2eLayer = Layer.effect(
      NotificationCoordinator,
      makeNotificationCoordinator({ desktopInactivityDelayMs: 15 * 60 * 1_000 }),
    ).pipe(
      Layer.provideMerge(FollowUpQueueReactorLive),
      Layer.provideMerge(NativePushRegistryLive),
      Layer.provideMerge(ClientPresenceRegistryLive),
      Layer.provideMerge(ThreadReadStateLive),
      Layer.provideMerge(providerDeps),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* OrchestrationEngineService;
          const reactor = yield* FollowUpQueueReactor;
          const coordinator = yield* NotificationCoordinator;
          const presence = yield* ClientPresenceRegistry;
          const snapshotQuery = yield* ProjectionSnapshotQuery;

          yield* reactor.start();
          yield* coordinator.start();
          yield* Effect.yieldNow;

          yield* presence.reportPresence({
            connectionId: "conn-desktop",
            sessionId: AuthSessionId.make("sess-desktop"),
            presence: {
              clientKind: "desktop",
              focused: false,
              userActive: false,
              visibleThreadIds: [],
            },
          });

          const desktopEvents = yield* Queue.unbounded<ServerNotificationStreamEvent>();
          const desktopFiber = yield* coordinator
            .subscribeClient({ connectionId: "conn-desktop", fallbackKind: "desktop" })
            .pipe(
              Stream.runForEach((ev) => Queue.offer(desktopEvents, ev)),
              Effect.forkScoped,
            );
          yield* Effect.yieldNow;
          yield* Queue.take(desktopEvents);

          yield* engine.dispatch({
            type: "project.create",
            commandId: CommandId.make("cmd-e2e-proj"),
            projectId,
            title: "E2E Project",
            workspaceRoot: "/tmp/e2e-notif",
            createdAt: "2026-01-01T10:00:00.000Z",
          });
          yield* engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-e2e-thread"),
            threadId,
            projectId,
            title: "E2E Chat",
            modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
            createdAt: "2026-01-01T10:00:00.000Z",
          });

          const turn1 = TurnId.make("turn-e2e-1");
          yield* engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make("cmd-e2e-start-1"),
            threadId,
            message: {
              messageId: MessageId.make("msg-e2e-1"),
              role: "user",
              text: "First prompt",
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            createdAt: "2026-01-01T10:00:01.000Z",
          });
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-e2e-sess-1"),
            threadId,
            session: {
              threadId,
              status: "running",
              providerName: "codex",
              providerInstanceId: INSTANCE_ID,
              runtimeMode: "full-access",
              activeTurnId: turn1,
              lastError: null,
              updatedAt: "2026-01-01T10:00:01.000Z",
            },
            createdAt: "2026-01-01T10:00:01.000Z",
          });

          const fu1 = FollowUpQueueItemId.make("fu-e2e-1");
          yield* engine.dispatch({
            type: "thread.follow-up.enqueue",
            commandId: CommandId.make("cmd-e2e-enq-1"),
            threadId,
            itemId: fu1,
            promptText: "Queued follow-up",
            attachments: [],
            modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            createdAt: "2026-01-01T10:00:02.000Z",
          });

          // Complete turn 1 and emit turn.completed while FollowUpQueueReactor wakes & dispatches fu1.
          yield* engine.dispatch({
            type: "thread.turn.diff.complete",
            commandId: CommandId.make("cmd-e2e-diff-1"),
            threadId,
            turnId: turn1,
            checkpointTurnCount: 1,
            checkpointRef: "refs/cafe/checkpoints/turn-e2e-1" as never,
            status: "ready",
            files: [],
            completedAt: "2026-01-01T10:00:03.000Z",
            createdAt: "2026-01-01T10:00:03.000Z",
          });
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-e2e-ready-1"),
            threadId,
            session: {
              threadId,
              status: "ready",
              providerName: "codex",
              providerInstanceId: INSTANCE_ID,
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: "2026-01-01T10:00:03.000Z",
            },
            createdAt: "2026-01-01T10:00:03.000Z",
          });
          yield* PubSub.publish(providerPubSub, {
            eventId: EventId.make("evt-e2e-completed-1"),
            provider: ProviderDriverKind.make("codex"),
            threadId,
            turnId: turn1,
            createdAt: IsoDateTime.make("2026-01-01T10:00:03.000Z"),
            type: "turn.completed",
            payload: { state: "completed" },
          } as ProviderRuntimeEvent);

          // Wait until FollowUpQueueReactor dispatches fu1 cleanly.
          for (let attempt = 0; attempt < 40; attempt++) {
            yield* Effect.yieldNow;
            yield* reactor.drain;
            const snap = yield* snapshotQuery.getSnapshot();
            const thread = snap.threads.find((entry) => entry.id === threadId);
            if (thread?.messages.some((m) => m.id === MessageId.make(fu1))) {
              break;
            }
            yield* Effect.sleep("10 millis");
          }
          expect(yield* Queue.clear(desktopEvents)).toEqual([]);

          // Now run and complete turn 2 (queue empty) -> completion notification MUST fire!
          const turn2 = TurnId.make("turn-e2e-2");
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-e2e-sess-2"),
            threadId,
            session: {
              threadId,
              status: "running",
              providerName: "codex",
              providerInstanceId: INSTANCE_ID,
              runtimeMode: "full-access",
              activeTurnId: turn2,
              lastError: null,
              updatedAt: "2026-01-01T10:00:04.000Z",
            },
            pendingMessageId: MessageId.make(fu1),
            createdAt: "2026-01-01T10:00:04.000Z",
          });
          yield* engine.dispatch({
            type: "thread.turn.diff.complete",
            commandId: CommandId.make("cmd-e2e-diff-2"),
            threadId,
            turnId: turn2,
            checkpointTurnCount: 2,
            checkpointRef: "refs/cafe/checkpoints/turn-e2e-2" as never,
            status: "ready",
            files: [],
            completedAt: "2026-01-01T10:00:05.000Z",
            createdAt: "2026-01-01T10:00:05.000Z",
          });
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-e2e-ready-2"),
            threadId,
            session: {
              threadId,
              status: "ready",
              providerName: "codex",
              providerInstanceId: INSTANCE_ID,
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: "2026-01-01T10:00:05.000Z",
            },
            createdAt: "2026-01-01T10:00:05.000Z",
          });
          yield* PubSub.publish(providerPubSub, {
            eventId: EventId.make("evt-e2e-completed-2"),
            provider: ProviderDriverKind.make("codex"),
            threadId,
            turnId: turn2,
            createdAt: IsoDateTime.make("2026-01-01T10:00:05.000Z"),
            type: "turn.completed",
            payload: { state: "completed" },
          } as ProviderRuntimeEvent);

          const finalNotification = yield* Queue.take(desktopEvents);
          expect(finalNotification.type).toBe("notify");
          if (finalNotification.type === "notify") {
            expect(finalNotification.notification.threadId).toBe(threadId);
            expect(finalNotification.notification.kind).toBe("completion");
          }

          yield* Fiber.interrupt(desktopFiber);
        }),
      ).pipe(Effect.provide(e2eLayer)),
    );
  });

  it("wakes phone catch-up after Desktop stays active past the initial delay and later blurs, disconnects, or goes stale without duplicates", async () => {
    const t1 = ThreadId.make("thread-catchup-read");
    const t2 = ThreadId.make("thread-catchup-unread");
    const { layer, webPushSent } = makeHarness([
      { id: t1, title: "Read On Desktop" },
      { id: t2, title: "Left Unread" },
    ]);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const presence = yield* ClientPresenceRegistry;
          const readState = yield* ThreadReadStateService;
          const coordinator = yield* NotificationCoordinator;

          yield* TestClock.setTime(Date.parse("2026-01-01T10:00:00.000Z"));
          yield* seedThreadRow(t1, "Read On Desktop", "2026-01-01T09:50:00.000Z");
          yield* seedThreadRow(t2, "Left Unread", "2026-01-01T09:50:00.000Z");
          yield* coordinator.start();
          yield* Effect.yieldNow;

          const desktopSession = AuthSessionId.make("sess-desktop");
          const mobileSession = AuthSessionId.make("sess-mobile");

          const reportDesktop = (connectionId: string, active: boolean) =>
            presence.reportPresence({
              connectionId,
              sessionId: desktopSession,
              presence: {
                clientKind: "desktop",
                focused: active,
                userActive: active,
                visibleThreadIds: [],
              },
            });

          yield* reportDesktop("conn-desktop-1", true);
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

          const mobileEvents = yield* Queue.unbounded<ServerNotificationStreamEvent>();
          const mobileFiber = yield* coordinator
            .subscribeClient({ connectionId: "conn-mobile", fallbackKind: "mobile" })
            .pipe(
              Stream.runForEach((ev) => Queue.offer(mobileEvents, ev)),
              Effect.forkScoped,
            );
          yield* Effect.yieldNow;
          expect((yield* Queue.take(mobileEvents)).type).toBe("snapshot");

          // Both notifications arrive while Desktop is active (not viewing either thread).
          yield* coordinator.notifyEvent({ threadId: t1, kind: "completion" });
          yield* coordinator.notifyEvent({ threadId: t2, kind: "completion" });

          // Keep Desktop continuously active for 20 minutes (past the initial 15m timer),
          // reading t1 at minute 10 so only t2 remains unread.
          for (let minute = 1; minute <= 20; minute++) {
            yield* TestClock.adjust("1 minute");
            yield* reportDesktop("conn-desktop-1", true);
            if (minute === 10) {
              yield* readState.markThreadRead({
                threadId: t1,
                readAt: IsoDateTime.make("2026-01-01T10:10:00.000Z"),
              });
              const readDismiss = yield* Queue.take(mobileEvents);
              expect(readDismiss.type === "dismiss" && readDismiss.threadId === t1).toBe(true);
            }
          }
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);
          expect(webPushSent).toEqual([]);

          // 1. Explicit active -> inactive (blur/idle) at 10:20 must wake catch-up at 10:35 for t2 only.
          yield* reportDesktop("conn-desktop-1", false);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("14 minutes");
          yield* Effect.yieldNow;
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);
          expect(webPushSent).toEqual([]);

          yield* TestClock.adjust("1 minute");
          const catchUpAfterBlur = yield* Queue.take(mobileEvents);
          expect(catchUpAfterBlur.type).toBe("notify");
          if (catchUpAfterBlur.type === "notify") {
            expect(catchUpAfterBlur.notification.threadId).toBe(t2);
            expect(catchUpAfterBlur.notification.isCatchUp).toBe(true);
          }
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);
          expect(webPushSent).toEqual([{ threadId: t2, kind: "completion" }]);

          // No duplicate alert after additional idle time.
          yield* TestClock.adjust("20 minutes");
          yield* Effect.yieldNow;
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);
          expect(webPushSent).toHaveLength(1);

          // 2. Desktop resumes (clearing phone banner & resetting phone_notified_at = NULL),
          //    stays active past another 15m window, then disconnects while t2 is still unread.
          yield* reportDesktop("conn-desktop-1", true);
          const desktopActiveDismiss1 = yield* Queue.take(mobileEvents);
          expect(
            desktopActiveDismiss1.type === "dismiss" &&
              desktopActiveDismiss1.reason === "desktop-active",
          ).toBe(true);

          for (let minute = 1; minute <= 16; minute++) {
            yield* TestClock.adjust("1 minute");
            yield* reportDesktop("conn-desktop-1", true);
          }
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);

          yield* presence.disconnect("conn-desktop-1");
          yield* Effect.yieldNow;
          yield* TestClock.adjust("14 minutes");
          yield* Effect.yieldNow;
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);

          yield* TestClock.adjust("1 minute");
          const catchUpAfterDisconnect = yield* Queue.take(mobileEvents);
          expect(
            catchUpAfterDisconnect.type === "notify" &&
              catchUpAfterDisconnect.notification.threadId === t2 &&
              catchUpAfterDisconnect.notification.isCatchUp === true,
          ).toBe(true);
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);
          expect(webPushSent).toHaveLength(2);

          // 3. Desktop resumes, flaps briefly, then stops heartbeating silently (no blur/disconnect).
          //    Catch-up must wait 15m from the latest active instant and fire once upon staleness.
          yield* reportDesktop("conn-desktop-2", true);
          const desktopActiveDismiss2 = yield* Queue.take(mobileEvents);
          expect(
            desktopActiveDismiss2.type === "dismiss" &&
              desktopActiveDismiss2.reason === "desktop-active",
          ).toBe(true);

          yield* TestClock.adjust("2 minutes");
          yield* presence.disconnect("conn-desktop-2");
          yield* Effect.yieldNow;
          yield* TestClock.adjust("2 minutes");
          yield* reportDesktop("conn-desktop-3", true);
          yield* Effect.yieldNow;

          // Silence from conn-desktop-3: 14m after conn-desktop-3's last active heartbeat is still early
          // (even though 16m have elapsed since conn-desktop-2 disconnected).
          yield* TestClock.adjust("14 minutes");
          yield* Effect.yieldNow;
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);

          yield* TestClock.adjust("1 minute");
          const catchUpAfterStale = yield* Queue.take(mobileEvents);
          expect(
            catchUpAfterStale.type === "notify" &&
              catchUpAfterStale.notification.threadId === t2 &&
              catchUpAfterStale.notification.isCatchUp === true,
          ).toBe(true);
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);
          expect(webPushSent).toHaveLength(3);

          yield* TestClock.adjust("20 minutes");
          yield* Effect.yieldNow;
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);
          expect(webPushSent).toHaveLength(3);

          yield* Fiber.interrupt(mobileFiber);
        }),
      ).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
    );
  });

  it("interrupts an in-flight catch-up flush when Desktop resumes and re-arms catch-up once Desktop becomes inactive again", async () => {
    const t1 = ThreadId.make("thread-cancel-race");
    const heldItemId = FollowUpQueueItemId.make("fu-cancel-race");
    const flushEntered = Effect.runSync(Deferred.make<void>());
    const releaseFlush = Effect.runSync(Deferred.make<void>());
    let holdCheckCount = 0;
    let flushWasInterrupted = false;

    const { layer, webPushSent } = makeHarness([{ id: t1, title: "In-Flight Race Chat" }], {
      followUpQueueReactor: {
        start: () => Effect.void,
        drain: Effect.void,
        requestEvaluation: () => Effect.void,
        setEditHold: () => Effect.void,
        releaseConnectionEditHolds: () => Effect.void,
        clearThreadEditHolds: () => Effect.void,
        hasActiveEditHold: (threadId, itemId) =>
          Effect.gen(function* () {
            if (threadId !== t1 || itemId !== heldItemId) return false;
            holdCheckCount += 1;
            if (holdCheckCount === 2) {
              // Pause inside flushPhoneCatchUp before it claims phone_notified_at or dispatches.
              yield* Deferred.succeed(flushEntered, undefined);
              return yield* Deferred.await(releaseFlush).pipe(
                Effect.as(true),
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    flushWasInterrupted = true;
                  }),
                ),
              );
            }
            return true;
          }),
      },
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const presence = yield* ClientPresenceRegistry;
          const coordinator = yield* NotificationCoordinator;

          yield* TestClock.setTime(Date.parse("2026-01-01T10:00:00.000Z"));
          yield* seedThreadRow(t1, "In-Flight Race Chat", "2026-01-01T09:50:00.000Z");
          yield* seedFollowUpRow({ threadId: t1, itemId: heldItemId, sortOrder: 0 });
          yield* coordinator.start();
          yield* Effect.yieldNow;

          const desktopSession = AuthSessionId.make("sess-desktop");
          const mobileSession = AuthSessionId.make("sess-mobile");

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
            connectionId: "conn-desktop",
            sessionId: desktopSession,
            presence: {
              clientKind: "desktop",
              focused: false,
              userActive: false,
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

          const mobileEvents = yield* Queue.unbounded<ServerNotificationStreamEvent>();
          const mobileFiber = yield* coordinator
            .subscribeClient({ connectionId: "conn-mobile", fallbackKind: "mobile" })
            .pipe(
              Stream.runForEach((ev) => Queue.offer(mobileEvents, ev)),
              Effect.forkScoped,
            );
          yield* Effect.yieldNow;
          expect((yield* Queue.take(mobileEvents)).type).toBe("snapshot");

          // Call 1 to hasActiveEditHold (true -> completion is recorded and catch-up scheduled).
          yield* coordinator.notifyEvent({
            threadId: t1,
            kind: "completion",
            turnId: TurnId.make("turn-race-cancel"),
          });

          // Trigger catch-up at 10:15 and wait until flushPhoneCatchUp suspends mid-flight.
          yield* TestClock.adjust("15 minutes");
          yield* Deferred.await(flushEntered);

          // Desktop resumes while flushPhoneCatchUp is in flight -> must interrupt the flush.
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
          yield* Effect.yieldNow;
          yield* Deferred.succeed(releaseFlush, undefined);
          yield* Effect.yieldNow;

          expect(flushWasInterrupted).toBe(true);
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);
          expect(webPushSent).toEqual([]);

          const rowsAfterCancel = yield* sql<{
            readonly resolvedAt: string | null;
            readonly phoneNotifiedAt: string | null;
          }>`
            SELECT resolved_at AS "resolvedAt", phone_notified_at AS "phoneNotifiedAt"
            FROM pending_notifications
            WHERE thread_id = ${t1}
          `;
          expect(rowsAfterCancel).toEqual([{ resolvedAt: null, phoneNotifiedAt: null }]);

          // Once Desktop later becomes inactive again, the still-unread item catches up cleanly once.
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
          yield* Effect.yieldNow;
          yield* TestClock.adjust("15 minutes");
          const delayedCatchUp = yield* Queue.take(mobileEvents);
          expect(
            delayedCatchUp.type === "notify" &&
              delayedCatchUp.notification.threadId === t1 &&
              delayedCatchUp.notification.isCatchUp === true,
          ).toBe(true);
          expect(webPushSent).toEqual([{ threadId: t1, kind: "completion" }]);

          yield* Fiber.interrupt(mobileFiber);
        }),
      ).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
    );
  });

  it("tracks multiple Desktop connections and honors short inactivity delays vs staleness bounds", async () => {
    const t1 = ThreadId.make("thread-multi-desktop");
    const t2 = ThreadId.make("thread-short-stale");
    const shortDelayMs = 5_000;
    const { layer, webPushSent } = makeHarness(
      [
        { id: t1, title: "Multi Desktop Chat" },
        { id: t2, title: "Stale Fallback Chat" },
      ],
      { desktopInactivityDelayMs: shortDelayMs },
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const presence = yield* ClientPresenceRegistry;
          const coordinator = yield* NotificationCoordinator;

          yield* TestClock.setTime(Date.parse("2026-01-01T10:00:00.000Z"));
          yield* seedThreadRow(t1, "Multi Desktop Chat", "2026-01-01T09:50:00.000Z");
          yield* seedThreadRow(t2, "Stale Fallback Chat", "2026-01-01T09:50:00.000Z");
          yield* coordinator.start();
          yield* Effect.yieldNow;

          const desktopSession = AuthSessionId.make("sess-desktop");
          const mobileSession = AuthSessionId.make("sess-mobile");

          yield* presence.reportPresence({
            connectionId: "conn-desktop-a",
            sessionId: desktopSession,
            presence: {
              clientKind: "desktop",
              focused: true,
              userActive: true,
              visibleThreadIds: [],
            },
          });
          yield* presence.reportPresence({
            connectionId: "conn-desktop-b",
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

          const mobileEvents = yield* Queue.unbounded<ServerNotificationStreamEvent>();
          const mobileFiber = yield* coordinator
            .subscribeClient({ connectionId: "conn-mobile", fallbackKind: "mobile" })
            .pipe(
              Stream.runForEach((ev) => Queue.offer(mobileEvents, ev)),
              Effect.forkScoped,
            );
          yield* Effect.yieldNow;
          expect((yield* Queue.take(mobileEvents)).type).toBe("snapshot");

          yield* coordinator.notifyEvent({ threadId: t1, kind: "completion" });

          // Blurring only one of two active Desktop connections must NOT trigger catch-up.
          yield* presence.reportPresence({
            connectionId: "conn-desktop-a",
            sessionId: desktopSession,
            presence: {
              clientKind: "desktop",
              focused: false,
              userActive: false,
              visibleThreadIds: [],
            },
          });
          yield* TestClock.adjust("10 seconds");
          yield* Effect.yieldNow;
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);

          // Disconnecting the last active Desktop connection must re-anchor the timer to shortDelayMs (5s),
          // NOT wait for the 90s staleness deadline.
          yield* presence.disconnect("conn-desktop-b");
          yield* Effect.yieldNow;
          yield* TestClock.adjust("4 seconds");
          yield* Effect.yieldNow;
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);

          yield* TestClock.adjust("1 second");
          const multiDesktopCatchUp = yield* Queue.take(mobileEvents);
          expect(
            multiDesktopCatchUp.type === "notify" &&
              multiDesktopCatchUp.notification.threadId === t1 &&
              multiDesktopCatchUp.notification.isCatchUp === true,
          ).toBe(true);
          expect(webPushSent).toEqual([{ threadId: t1, kind: "completion" }]);

          // When a Desktop connection stays silent instead of disconnecting, catch-up waits until
          // presence actually crosses CLIENT_PRESENCE_STALE_MS (not 1ms earlier).
          yield* presence.reportPresence({
            connectionId: "conn-desktop-c",
            sessionId: desktopSession,
            presence: {
              clientKind: "desktop",
              focused: true,
              userActive: true,
              visibleThreadIds: [],
            },
          });
          const resumeDismiss = yield* Queue.take(mobileEvents);
          expect(
            resumeDismiss.type === "dismiss" && resumeDismiss.reason === "desktop-active",
          ).toBe(true);
          yield* coordinator.notifyEvent({ threadId: t2, kind: "completion" });

          yield* TestClock.adjust(`${CLIENT_PRESENCE_STALE_MS} millis`);
          yield* Effect.yieldNow;
          expect(yield* Queue.clear(mobileEvents)).toEqual([]);

          yield* TestClock.adjust("1 millis");
          const staleNotifs = yield* Queue.takeN(mobileEvents, 2);
          expect(
            staleNotifs
              .map((event) => (event.type === "notify" ? event.notification.threadId : event.type))
              .toSorted(),
          ).toEqual([t1, t2].toSorted());

          yield* Fiber.interrupt(mobileFiber);
        }),
      ).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
    );
  });
});
