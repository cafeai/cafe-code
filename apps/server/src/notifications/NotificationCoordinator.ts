import {
  IsoDateTime,
  ThreadId,
  TurnId,
  type ClientPresenceKind,
  type NotificationDismissReason,
  type NotificationKind,
  type ServerNotificationPayload,
  type ServerNotificationStreamEvent,
} from "@cafecode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import { nextUUIDv4 } from "@cafecode/shared/nodeUuid";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { FollowUpQueueReactor } from "../orchestration/Services/FollowUpQueueReactor.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  hasActiveWorkOrImmediateFollowUp,
  hasImmediateFollowUpForCompletion,
} from "../persistence/threadFollowUpQueue.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ScheduledFollowups } from "../scheduledFollowups/service.ts";
import { ClientPresenceRegistry, type DesktopActivitySnapshot } from "./ClientPresenceRegistry.ts";
import { NativeMobilePushTransport, NativePushRegistry } from "./NativePushRegistry.ts";
import { ThreadReadStateService } from "./ThreadReadState.ts";
import { WebPushNotifications } from "./WebPushNotifications.ts";
import { serverThreadNotificationTag } from "./notificationTag.ts";

export { serverThreadNotificationTag };

/** Wait 15 minutes after Desktop becomes inactive/unfocused before notifying phones. */
export const DEFAULT_DESKTOP_INACTIVITY_DELAY_MS = 15 * 60 * 1_000;

interface CoordinatorStreamBroadcast {
  readonly audience: "desktop" | "mobile" | "all";
  readonly event: ServerNotificationStreamEvent;
}

export interface NotificationTriggerInput {
  readonly threadId: ThreadId;
  readonly kind: NotificationKind;
  readonly turnId?: TurnId | null;
  readonly title?: string;
  readonly body?: string;
}

export interface NotificationCoordinatorShape {
  /** Subscribe a WebSocket connection to live notifications + dismiss + reconnect snapshot. */
  readonly subscribeClient: (input: {
    readonly connectionId: string;
    readonly fallbackKind?: ClientPresenceKind;
  }) => Stream.Stream<ServerNotificationStreamEvent>;
  /** Process a thread notification event (turn completed, user-input, approval). */
  readonly notifyEvent: (input: NotificationTriggerInput) => Effect.Effect<void>;
  /** Dismiss pending notifications for a thread across all connected devices. */
  readonly dismissThread: (
    threadId: ThreadId,
    reason: NotificationDismissReason,
    kinds?: ReadonlyArray<NotificationKind>,
  ) => Effect.Effect<void>;
  /** Start provider, read-state, and desktop-resume background subscriptions. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class NotificationCoordinator extends Context.Service<
  NotificationCoordinator,
  NotificationCoordinatorShape
>()("cafecode/notifications/NotificationCoordinator") {}

function defaultBodyForKind(kind: NotificationKind): string {
  switch (kind) {
    case "user-input":
      return "Waiting for your input";
    case "approval":
      return "Waiting for your approval";
    case "completion":
      return "Finished running";
  }
}

interface ScheduledCatchUp {
  readonly token: number;
  readonly targetAtMs: number;
  readonly phase: "sleeping" | "flushing";
  readonly fiber: Fiber.Fiber<void, never>;
}

interface CatchUpTimerState {
  readonly nextToken: number;
  readonly current: ScheduledCatchUp | null;
  readonly retired: boolean;
}

function computeNextCatchUpTargetAtMs(
  snapshot: DesktopActivitySnapshot,
  delayMs: number,
  nowMs: number,
): number {
  if (snapshot.isAnyDesktopActive) {
    // While Desktop is active, phones cannot be notified until Desktop both
    // goes stale (`activeUntilMs + 1`) and has been inactive for `delayMs`
    // since its recorded last active instant.
    const staleAtMs = (snapshot.activeUntilMs ?? nowMs) + 1;
    const inactiveDeadlineAtMs =
      snapshot.lastDesktopActiveAtMs > 0
        ? snapshot.lastDesktopActiveAtMs + delayMs
        : nowMs + delayMs;
    return Math.max(nowMs + 1, staleAtMs, inactiveDeadlineAtMs);
  }
  if (snapshot.inactiveMs >= delayMs) {
    return nowMs;
  }
  return Math.max(nowMs + 1, snapshot.lastDesktopActiveAtMs + delayMs);
}

export interface NotificationCoordinatorConfig {
  readonly desktopInactivityDelayMs?: number;
}

export const makeNotificationCoordinator = (config: NotificationCoordinatorConfig = {}) =>
  Effect.gen(function* () {
    const delayMs = Math.max(
      1,
      Math.trunc(config.desktopInactivityDelayMs ?? DEFAULT_DESKTOP_INACTIVITY_DELAY_MS),
    );
    const sql = yield* SqlClient.SqlClient;
    const serverEnvironment = yield* ServerEnvironment;
    const snapshotQuery = yield* ProjectionSnapshotQuery;
    const providerService = yield* ProviderService;
    const scheduledFollowups = yield* ScheduledFollowups;
    const presence = yield* ClientPresenceRegistry;
    const readState = yield* ThreadReadStateService;
    const webPush = yield* WebPushNotifications;
    const nativePushRegistry = yield* NativePushRegistry;
    const nativePushTransport = yield* NativeMobilePushTransport;
    const followUpQueueReactor = yield* Effect.serviceOption(FollowUpQueueReactor);
    const hasActiveEditHold = Option.isSome(followUpQueueReactor)
      ? followUpQueueReactor.value.hasActiveEditHold
      : undefined;

    const broadcastPubSub = yield* PubSub.unbounded<CoordinatorStreamBroadcast>();
    const catchUpStateRef = yield* Ref.make<CatchUpTimerState>({
      nextToken: 0,
      current: null,
      retired: false,
    });
    const timerControlLock = yield* Semaphore.make(1);
    const runtimeScopeRef = yield* Ref.make<Scope.Scope | null>(null);

    const isCurrentCatchUpToken = (token: number) =>
      Ref.get(catchUpStateRef).pipe(
        Effect.map((state) => !state.retired && state.current?.token === token),
      );

    const hasPendingUnnotifiedNotifications = sql<{ readonly present: number }>`
      SELECT 1 AS "present"
      FROM pending_notifications
      WHERE resolved_at IS NULL
        AND phone_notified_at IS NULL
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.catch(() => Effect.succeed(false)),
    );

    const rollbackPhoneNotified = (ids: ReadonlyArray<string>, phoneNotifiedAt: IsoDateTime) =>
      Effect.forEach(
        ids,
        (id) =>
          sql`
            UPDATE pending_notifications
            SET phone_notified_at = NULL
            WHERE id = ${id}
              AND resolved_at IS NULL
              AND phone_notified_at = ${phoneNotifiedAt}
          `.pipe(
            Effect.asVoid,
            Effect.catch(() => Effect.void),
          ),
        { discard: true },
      );

    const cancelCatchUpTimerUnlocked = (retire = false) =>
      Effect.gen(function* () {
        const existing = yield* Ref.modify(
          catchUpStateRef,
          (state) =>
            [
              state.current,
              {
                nextToken: state.nextToken + 1,
                current: null,
                retired: retire || state.retired,
              },
            ] as const,
        );
        if (existing !== null) {
          yield* Fiber.interrupt(existing.fiber);
        }
      });

    const dispatchToPhones = (notification: ServerNotificationPayload) =>
      Effect.gen(function* () {
        yield* PubSub.publish(broadcastPubSub, {
          audience: "mobile",
          event: { type: "notify", notification },
        });
        // Best-effort Web Push (visible notification only, respecting userVisibleOnly: true).
        yield* webPush.notifyThreadDirect(
          notification.threadId,
          notification.kind === "completion" ? "completion" : "user-input",
        );
        // Phase 4 native mobile push seam (FCM / APNs once configured).
        if (nativePushTransport.isConfigured) {
          const subscriptions = yield* nativePushRegistry
            .listActiveSubscriptions()
            .pipe(Effect.catch(() => Effect.succeed([])));
          if (subscriptions.length > 0) {
            yield* nativePushTransport.sendNotification({ subscriptions, notification });
          }
        }
      });

    const flushPhoneCatchUp = (token: number): Effect.Effect<number | null> =>
      Effect.gen(function* () {
        if (!(yield* isCurrentCatchUpToken(token))) {
          return null;
        }
        const initialSnapshot = yield* presence.getDesktopActivitySnapshot;
        if (initialSnapshot.isAnyDesktopActive || initialSnapshot.inactiveMs < delayMs) {
          // Keep catch-up armed only while unresolved un-notified work still exists.
          if (!(yield* hasPendingUnnotifiedNotifications)) {
            return null;
          }
          if (!(yield* isCurrentCatchUpToken(token))) {
            return null;
          }
          const latestNowMs = yield* Clock.currentTimeMillis;
          const latestSnapshot = yield* presence.getDesktopActivitySnapshot;
          if (latestSnapshot.isAnyDesktopActive || latestSnapshot.inactiveMs < delayMs) {
            return computeNextCatchUpTargetAtMs(latestSnapshot, delayMs, latestNowMs);
          }
        }

        const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        const pendingRows = yield* sql<{
          readonly id: string;
          readonly threadId: string;
          readonly kind: string;
          readonly tag: string;
          readonly title: string;
          readonly body: string;
          readonly createdAt: string;
          readonly lastReadAt: string | null;
          readonly deletedAt: string | null;
          readonly archivedAt: string | null;
        }>`
          SELECT
            pn.id,
            pn.thread_id AS "threadId",
            pn.kind,
            pn.tag,
            pn.title,
            pn.body,
            pn.created_at AS "createdAt",
            rs.last_read_at AS "lastReadAt",
            t.deleted_at AS "deletedAt",
            t.archived_at AS "archivedAt"
          FROM pending_notifications AS pn
          LEFT JOIN projection_thread_read_state AS rs ON rs.thread_id = pn.thread_id
          LEFT JOIN projection_threads AS t ON t.thread_id = pn.thread_id
          WHERE pn.resolved_at IS NULL
            AND pn.phone_notified_at IS NULL
          ORDER BY pn.created_at ASC
        `.pipe(Effect.catch(() => Effect.succeed([] as const)));

        if (pendingRows.length === 0) return null;

        // Coalesce per thread to the latest still-unread/still-unresolved item,
        // and resolve rows that were already read/archived/deleted during the
        // 15-minute window so they are never sent as stale catch-up pushes.
        const resolvedIds: string[] = [];
        const candidates: Array<{
          readonly id: string;
          readonly payload: ServerNotificationPayload;
        }> = [];

        for (const row of pendingRows) {
          if (!(yield* isCurrentCatchUpToken(token))) {
            return null;
          }
          const isDeletedOrArchived = row.deletedAt !== null || row.archivedAt !== null;
          const alreadyRead =
            row.kind === "completion" && row.lastReadAt !== null && row.lastReadAt >= row.createdAt;
          if (isDeletedOrArchived || alreadyRead) {
            resolvedIds.push(row.id);
            continue;
          }
          const supersededByQueuedOrActiveWork =
            row.kind === "completion" &&
            (yield* hasActiveWorkOrImmediateFollowUp({
              sql,
              threadId: ThreadId.make(row.threadId),
              hasActiveEditHold,
            }));
          if (supersededByQueuedOrActiveWork) {
            resolvedIds.push(row.id);
            continue;
          }
          const kind: NotificationKind =
            row.kind === "user-input"
              ? "user-input"
              : row.kind === "approval"
                ? "approval"
                : "completion";
          candidates.push({
            id: row.id,
            payload: {
              id: row.id,
              threadId: ThreadId.make(row.threadId),
              kind,
              tag: row.tag,
              title: row.title,
              body: row.body,
              createdAt: IsoDateTime.make(row.createdAt),
              isCatchUp: true,
            },
          });
        }

        if (resolvedIds.length > 0) {
          for (const id of resolvedIds) {
            yield* sql`
              UPDATE pending_notifications
              SET resolved_at = ${nowIso}
              WHERE id = ${id} AND resolved_at IS NULL
            `.pipe(
              Effect.asVoid,
              Effect.catch(() => Effect.void),
            );
          }
        }

        if (candidates.length === 0) {
          return null;
        }

        if (!(yield* isCurrentCatchUpToken(token))) {
          return null;
        }
        const preClaimNowMs = yield* Clock.currentTimeMillis;
        const preClaimSnapshot = yield* presence.getDesktopActivitySnapshot;
        if (preClaimSnapshot.isAnyDesktopActive || preClaimSnapshot.inactiveMs < delayMs) {
          return computeNextCatchUpTargetAtMs(preClaimSnapshot, delayMs, preClaimNowMs);
        }

        // Atomically claim rows that are still unresolved and un-notified so a
        // concurrent read/resolve or immediate dispatch cannot emit stale or
        // duplicate alerts.
        const claimedIdsByThread = new Map<string, string[]>();
        const latestByThread = new Map<string, ServerNotificationPayload>();
        const allClaimedIds: string[] = [];

        for (const candidate of candidates) {
          const claimed = yield* sql<{ readonly id: string }>`
            UPDATE pending_notifications
            SET phone_notified_at = ${nowIso}
            WHERE id = ${candidate.id}
              AND resolved_at IS NULL
              AND phone_notified_at IS NULL
            RETURNING id
          `.pipe(Effect.catch(() => Effect.succeed([] as const)));
          if (claimed.length === 0) {
            continue;
          }
          allClaimedIds.push(candidate.id);
          const existingIds = claimedIdsByThread.get(candidate.payload.threadId);
          if (existingIds) {
            existingIds.push(candidate.id);
          } else {
            claimedIdsByThread.set(candidate.payload.threadId, [candidate.id]);
          }
          latestByThread.set(candidate.payload.threadId, candidate.payload);
        }

        if (latestByThread.size === 0) {
          return null;
        }

        if (!(yield* isCurrentCatchUpToken(token))) {
          yield* rollbackPhoneNotified(allClaimedIds, nowIso);
          return null;
        }
        const preDispatchNowMs = yield* Clock.currentTimeMillis;
        const preDispatchSnapshot = yield* presence.getDesktopActivitySnapshot;
        if (preDispatchSnapshot.isAnyDesktopActive || preDispatchSnapshot.inactiveMs < delayMs) {
          yield* rollbackPhoneNotified(allClaimedIds, nowIso);
          return computeNextCatchUpTargetAtMs(preDispatchSnapshot, delayMs, preDispatchNowMs);
        }

        const entries = [...latestByThread.entries()];
        for (const [index, entry] of entries.entries()) {
          if (!(yield* isCurrentCatchUpToken(token))) {
            const remainingIds = entries
              .slice(index)
              .flatMap(([threadId]) => claimedIdsByThread.get(threadId) ?? []);
            yield* rollbackPhoneNotified(remainingIds, nowIso);
            return null;
          }
          const loopNowMs = yield* Clock.currentTimeMillis;
          const loopSnapshot = yield* presence.getDesktopActivitySnapshot;
          if (loopSnapshot.isAnyDesktopActive || loopSnapshot.inactiveMs < delayMs) {
            const remainingIds = entries
              .slice(index)
              .flatMap(([threadId]) => claimedIdsByThread.get(threadId) ?? []);
            yield* rollbackPhoneNotified(remainingIds, nowIso);
            return computeNextCatchUpTargetAtMs(loopSnapshot, delayMs, loopNowMs);
          }
          yield* dispatchToPhones(entry[1]);
        }
        return null;
      });

    const runTimer = (token: number, initialTargetAtMs: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        let targetAtMs = initialTargetAtMs;
        while (true) {
          const nowMs = yield* Clock.currentTimeMillis;
          const remainingMs = targetAtMs - nowMs;
          if (remainingMs > 0) {
            yield* Effect.sleep(Duration.millis(Math.ceil(remainingMs)));
          }

          const enteredFlush = yield* Ref.modify(catchUpStateRef, (state) => {
            if (state.retired || state.current?.token !== token) {
              return [false, state] as const;
            }
            return [
              true,
              {
                ...state,
                current: { ...state.current, phase: "flushing" as const },
              },
            ] as const;
          });
          if (!enteredFlush) {
            return;
          }

          const nextTargetAtMs = yield* flushPhoneCatchUp(token);
          if (nextTargetAtMs === null) {
            return;
          }

          const resumedSleep = yield* Ref.modify(catchUpStateRef, (state) => {
            if (state.retired || state.current?.token !== token) {
              return [false, state] as const;
            }
            return [
              true,
              {
                ...state,
                current: {
                  ...state.current,
                  targetAtMs: nextTargetAtMs,
                  phase: "sleeping" as const,
                },
              },
            ] as const;
          });
          if (!resumedSleep) {
            return;
          }
          targetAtMs = nextTargetAtMs;
        }
      });

    const scheduleCatchUpUnlocked = (targetAtMs: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        const state = yield* Ref.get(catchUpStateRef);
        if (state.retired) {
          return;
        }
        if (
          state.current !== null &&
          state.current.phase === "sleeping" &&
          state.current.targetAtMs === targetAtMs
        ) {
          return;
        }
        if (state.current !== null) {
          yield* cancelCatchUpTimerUnlocked(false);
        }
        const afterCancel = yield* Ref.get(catchUpStateRef);
        if (afterCancel.retired) {
          return;
        }
        const token = afterCancel.nextToken + 1;
        const scope = yield* Ref.get(runtimeScopeRef);
        const ready = yield* Deferred.make<void>();
        const timerEffect = Deferred.await(ready).pipe(
          Effect.andThen(runTimer(token, targetAtMs)),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void,
          ),
          Effect.ensuring(
            Ref.update(catchUpStateRef, (currentState) =>
              currentState.current?.token === token
                ? { ...currentState, current: null }
                : currentState,
            ),
          ),
        );
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const interruptibleTimer = Effect.interruptible(timerEffect);
            const fiber =
              scope !== null
                ? yield* Effect.forkIn(interruptibleTimer, scope)
                : yield* Effect.forkDetach(interruptibleTimer);
            yield* Ref.set(catchUpStateRef, {
              nextToken: token,
              current: { token, targetAtMs, phase: "sleeping", fiber },
              retired: false,
            });
            yield* Deferred.succeed(ready, undefined);
          }),
        );
      });

    const reconcileCatchUpScheduleUnlocked: Effect.Effect<void> = Effect.gen(function* () {
      const state = yield* Ref.get(catchUpStateRef);
      if (state.retired) {
        return;
      }
      const hasPending = yield* hasPendingUnnotifiedNotifications;
      if (!hasPending) {
        if (state.current?.phase === "sleeping") {
          yield* cancelCatchUpTimerUnlocked(false);
        }
        return;
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const snapshot = yield* presence.getDesktopActivitySnapshot;
      const targetAtMs = computeNextCatchUpTargetAtMs(snapshot, delayMs, nowMs);
      yield* scheduleCatchUpUnlocked(targetAtMs);
    });

    const dismissThread: NotificationCoordinatorShape["dismissThread"] = (
      threadId,
      reason,
      kinds,
    ) =>
      Effect.gen(function* () {
        const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        const unresolvedRows = yield* sql<{
          readonly id: string;
          readonly kind: string;
          readonly tag: string;
        }>`
          SELECT id, kind, tag
          FROM pending_notifications
          WHERE thread_id = ${threadId}
            AND resolved_at IS NULL
        `.pipe(Effect.catch(() => Effect.succeed([] as const)));

        const matching =
          kinds && kinds.length > 0
            ? unresolvedRows.filter((row) => kinds.includes(row.kind as NotificationKind))
            : unresolvedRows;

        for (const row of matching) {
          yield* sql`
            UPDATE pending_notifications
            SET resolved_at = ${nowIso}
            WHERE id = ${row.id} AND resolved_at IS NULL
          `.pipe(
            Effect.asVoid,
            Effect.catch(() => Effect.void),
          );
        }

        const descriptor = yield* serverEnvironment.getDescriptor;
        const defaultTag = serverThreadNotificationTag(descriptor.environmentId, threadId);
        const tags = [...new Set([defaultTag, ...matching.map((row) => row.tag)])];

        // Broadcast dismiss to ALL devices (desktop, mobile, web) so reading or
        // resolving on any device clears banners everywhere.
        yield* PubSub.publish(broadcastPubSub, {
          audience: "all",
          event: {
            type: "dismiss",
            tags,
            threadId,
            reason,
          },
        });

        yield* timerControlLock.withPermits(1)(
          Effect.gen(function* () {
            const state = yield* Ref.get(catchUpStateRef);
            if (state.current?.phase === "sleeping") {
              const stillPending = yield* hasPendingUnnotifiedNotifications;
              if (!stillPending) {
                yield* cancelCatchUpTimerUnlocked(false);
              }
            }
          }),
        );

        if (nativePushTransport.isConfigured) {
          const subscriptions = yield* nativePushRegistry
            .listActiveSubscriptions()
            .pipe(Effect.catch(() => Effect.succeed([])));
          if (subscriptions.length > 0) {
            yield* nativePushTransport.sendDismiss({ subscriptions, tags, reason });
          }
        }
      });

    const handleDesktopResumed = Effect.gen(function* () {
      const dismissTags = yield* timerControlLock.withPermits(1)(
        Effect.gen(function* () {
          // Cancel any pending or in-flight phone catch-up flush immediately.
          yield* cancelCatchUpTimerUnlocked(false);

          // Clear all notifications that were already dispatched to phones!
          const phoneRows = yield* sql<{
            readonly id: string;
            readonly tag: string;
          }>`
            SELECT id, tag
            FROM pending_notifications
            WHERE resolved_at IS NULL
              AND phone_notified_at IS NOT NULL
          `.pipe(Effect.catch(() => Effect.succeed([] as const)));

          let tags: string[] = [];
          if (phoneRows.length > 0) {
            tags = [...new Set(phoneRows.map((row) => row.tag))];
            yield* sql`
              UPDATE pending_notifications
              SET phone_notified_at = NULL
              WHERE resolved_at IS NULL
                AND phone_notified_at IS NOT NULL
            `.pipe(
              Effect.asVoid,
              Effect.catch(() => Effect.void),
            );

            // Dismiss on mobile devices ONLY (Desktop still keeps unread indicator
            // and its own banners until the user actually reads the thread).
            yield* PubSub.publish(broadcastPubSub, {
              audience: "mobile",
              event: {
                type: "dismiss",
                tags,
                reason: "desktop-active",
              },
            });
          }

          // Re-arm bounded catch-up tracking if unresolved un-notified items
          // remain (including those just cleared from phones) so later Desktop
          // inactivity or silent staleness cannot strand them.
          yield* reconcileCatchUpScheduleUnlocked;
          return tags;
        }),
      );

      if (dismissTags.length > 0 && nativePushTransport.isConfigured) {
        const subscriptions = yield* nativePushRegistry
          .listActiveSubscriptions()
          .pipe(Effect.catch(() => Effect.succeed([])));
        if (subscriptions.length > 0) {
          yield* nativePushTransport.sendDismiss({
            subscriptions,
            tags: dismissTags,
            reason: "desktop-active",
          });
        }
      }
    });

    const handleDesktopBecameInactive = timerControlLock.withPermits(1)(
      reconcileCatchUpScheduleUnlocked,
    );

    const notifyEvent: NotificationCoordinatorShape["notifyEvent"] = Effect.fn(
      "notifications.notifyEvent",
    )(function* (input) {
      // If ANY device is actively focused on this exact thread right now,
      // suppress the notification completely.
      if (yield* presence.isThreadActivelyViewed(input.threadId)) {
        return;
      }

      const schedulePolicy = yield* scheduledFollowups
        .notification(input.threadId, input.turnId ?? null)
        .pipe(Effect.catch(() => Effect.succeed({ notify: true })));
      if (!schedulePolicy.notify) {
        return;
      }

      const shellOption = yield* snapshotQuery
        .getThreadShellById(input.threadId)
        .pipe(Effect.catch(() => Effect.succeedNone));
      if (Option.isNone(shellOption)) {
        return;
      }
      if (shellOption.value.origin?.classification === "agent") {
        return;
      }
      if (
        input.kind === "completion" &&
        (yield* hasImmediateFollowUpForCompletion({
          sql,
          threadId: input.threadId,
          completedTurnId: input.turnId ?? null,
          hasActiveEditHold,
        }))
      ) {
        return;
      }

      const descriptor = yield* serverEnvironment.getDescriptor;
      const tag = serverThreadNotificationTag(descriptor.environmentId, input.threadId);
      const privateThread =
        shellOption.value.modelSelection.instanceId === "axiom" ||
        (yield* sql`SELECT 1 FROM astrea_content_owners WHERE thread_id=${input.threadId}`.pipe(
          Effect.match({ onFailure: () => true, onSuccess: (rows) => rows.length > 0 }),
        ));
      const title = privateThread ? "AstreaAI" : (input.title ?? shellOption.value.title);
      const body = privateThread
        ? defaultBodyForKind(input.kind)
        : (input.body ?? defaultBodyForKind(input.kind));

      const dispatchPlan = yield* timerControlLock.withPermits(1)(
        Effect.gen(function* () {
          const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          const id = yield* nextUUIDv4;
          const snapshot = yield* presence.getDesktopActivitySnapshot;
          const shouldNotifyPhonesNow =
            !snapshot.isAnyDesktopActive && snapshot.inactiveMs >= delayMs;

          const phoneNotifiedAt = shouldNotifyPhonesNow ? nowIso : null;

          yield* sql`
            INSERT INTO pending_notifications (
              id, thread_id, kind, tag, title, body, created_at, resolved_at, phone_notified_at
            ) VALUES (
              ${id}, ${input.threadId}, ${input.kind}, ${tag}, ${title}, ${body},
              ${nowIso}, NULL, ${phoneNotifiedAt}
            )
          `.pipe(
            Effect.asVoid,
            Effect.catch(() => Effect.void),
          );

          const claimedPhoneIds: string[] = [];
          if (shouldNotifyPhonesNow) {
            claimedPhoneIds.push(id);
            const supersededRows = yield* sql<{ readonly id: string }>`
              UPDATE pending_notifications
              SET phone_notified_at = ${nowIso}
              WHERE thread_id = ${input.threadId}
                AND id <> ${id}
                AND resolved_at IS NULL
                AND phone_notified_at IS NULL
              RETURNING id
            `.pipe(Effect.catch(() => Effect.succeed([] as const)));
            for (const row of supersededRows) {
              claimedPhoneIds.push(row.id);
            }
          }

          const notification: ServerNotificationPayload = {
            id,
            threadId: input.threadId,
            kind: input.kind,
            tag,
            title,
            body,
            createdAt: nowIso,
          };

          // Always push immediately to Desktop clients (per-connection filtering
          // ensures a Desktop viewing this thread still does not get a banner).
          yield* PubSub.publish(broadcastPubSub, {
            audience: "desktop",
            event: { type: "notify", notification },
          });

          if (!shouldNotifyPhonesNow) {
            yield* reconcileCatchUpScheduleUnlocked;
          }

          return {
            shouldNotifyPhonesNow,
            notification,
            nowIso,
            claimedPhoneIds,
          };
        }),
      );

      if (dispatchPlan.shouldNotifyPhonesNow) {
        const latestSnapshot = yield* presence.getDesktopActivitySnapshot;
        if (latestSnapshot.isAnyDesktopActive || latestSnapshot.inactiveMs < delayMs) {
          yield* timerControlLock.withPermits(1)(
            Effect.gen(function* () {
              yield* rollbackPhoneNotified(dispatchPlan.claimedPhoneIds, dispatchPlan.nowIso);
              yield* reconcileCatchUpScheduleUnlocked;
            }),
          );
        } else {
          yield* dispatchToPhones(dispatchPlan.notification);
        }
      }
    });

    const subscribeClient: NotificationCoordinatorShape["subscribeClient"] = ({
      connectionId,
      fallbackKind = "web",
    }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe to broadcastPubSub BEFORE reading the snapshot so live
          // notifications or dismissals published concurrently with the SQL
          // query are never lost between snapshot and stream handoff.
          const subscription = yield* PubSub.subscribe(broadcastPubSub);
          const kind = (yield* presence.getConnectionKind(connectionId)) ?? fallbackKind;
          const lastDesktopActiveAtMs = yield* presence.getLastDesktopActiveAtMs;
          const activeRows =
            kind === "mobile"
              ? yield* sql<{ readonly tag: string }>`
                  SELECT DISTINCT tag
                  FROM pending_notifications
                  WHERE resolved_at IS NULL
                    AND phone_notified_at IS NOT NULL
                `.pipe(Effect.catch(() => Effect.succeed([] as const)))
              : yield* sql<{ readonly tag: string }>`
                  SELECT DISTINCT tag
                  FROM pending_notifications
                  WHERE resolved_at IS NULL
                `.pipe(Effect.catch(() => Effect.succeed([] as const)));

          const initialSnapshot: ServerNotificationStreamEvent = {
            type: "snapshot",
            activeTags: activeRows.map((row) => row.tag),
            lastDesktopActiveAtMs: Math.max(0, Math.trunc(lastDesktopActiveAtMs)),
          };

          const live = Stream.fromSubscription(subscription).pipe(
            Stream.filterEffect((msg) =>
              Effect.gen(function* () {
                const currentKind =
                  (yield* presence.getConnectionKind(connectionId)) ?? fallbackKind;
                const audienceMatches =
                  msg.audience === "all" ||
                  (msg.audience === "desktop" && currentKind !== "mobile") ||
                  (msg.audience === "mobile" && currentKind === "mobile");
                if (!audienceMatches) return false;
                if (msg.event.type === "notify") {
                  const viewingHere = yield* presence.isThreadActivelyViewedByConnection(
                    connectionId,
                    msg.event.notification.threadId,
                  );
                  if (viewingHere) return false;
                }
                return true;
              }),
            ),
            Stream.map((msg) => msg.event),
          );

          return Stream.concat(Stream.succeed(initialSnapshot), live);
        }),
      );

    const start: NotificationCoordinatorShape["start"] = () =>
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        yield* timerControlLock.withPermits(1)(
          Effect.gen(function* () {
            yield* Ref.set(runtimeScopeRef, scope);
            yield* Ref.update(catchUpStateRef, (state) => ({ ...state, retired: false }));
          }),
        );
        yield* Effect.addFinalizer(() =>
          timerControlLock.withPermits(1)(
            cancelCatchUpTimerUnlocked(true).pipe(Effect.andThen(Ref.set(runtimeScopeRef, null))),
          ),
        );

        // Start native push session reconciliation.
        yield* nativePushRegistry.startSessionReconciliation();

        // 1. Read-state changes -> dismiss notifications across all devices.
        yield* Effect.forkScoped(
          Stream.runForEach(readState.streamChanges, (change) =>
            dismissThread(change.threadId, "read"),
          ),
        );

        // 2. Desktop active/inactive transitions -> cancel catch-up & clear phones
        //    on resume, and re-arm catch-up for still-unread work on inactivity.
        yield* Effect.forkScoped(
          Stream.runForEach(presence.streamDesktopTransitions, (transition) =>
            transition.type === "resumed" ? handleDesktopResumed : handleDesktopBecameInactive,
          ),
        );

        // 3. Provider runtime events -> trigger notifications & resolve approvals/inputs.
        const recentInputEvents = new Set<string>();
        yield* Effect.forkScoped(
          Stream.runForEach(providerService.streamEvents, (event) => {
            const threadId = ThreadId.make(String(event.threadId));
            if (event.type === "turn.started") {
              return sql<{ readonly present: number }>`
                SELECT 1 AS "present"
                FROM pending_notifications
                WHERE thread_id = ${threadId}
                  AND kind = 'completion'
                  AND resolved_at IS NULL
                LIMIT 1
              `.pipe(
                Effect.catch(() => Effect.succeed([] as const)),
                Effect.flatMap((rows) =>
                  rows.length > 0
                    ? dismissThread(threadId, "resolved", ["completion"])
                    : Effect.void,
                ),
              );
            }
            if (event.type === "turn.completed") {
              return notifyEvent({
                threadId,
                kind: "completion",
                turnId: event.turnId ? TurnId.make(String(event.turnId)) : null,
              });
            }
            if (event.type === "user-input.requested") {
              if (recentInputEvents.has(event.eventId)) return Effect.void;
              recentInputEvents.add(event.eventId);
              if (recentInputEvents.size > 512) {
                const oldest = recentInputEvents.values().next().value;
                if (oldest !== undefined) recentInputEvents.delete(oldest);
              }
              return notifyEvent({
                threadId,
                kind: "user-input",
                turnId: event.turnId ? TurnId.make(String(event.turnId)) : null,
              });
            }
            if (event.type === "request.opened") {
              return notifyEvent({
                threadId,
                kind: "approval",
                turnId: event.turnId ? TurnId.make(String(event.turnId)) : null,
              });
            }
            if (event.type === "user-input.resolved") {
              return dismissThread(threadId, "resolved", ["user-input"]);
            }
            if (event.type === "request.resolved") {
              return dismissThread(threadId, "resolved", ["approval"]);
            }
            return Effect.void;
          }),
        );

        // 4. On startup, if there are pending un-notified items from before a
        //    restart, schedule catch-up for the remaining Desktop inactivity window.
        yield* timerControlLock.withPermits(1)(reconcileCatchUpScheduleUnlocked);
      });

    return NotificationCoordinator.of({
      subscribeClient,
      notifyEvent,
      dismissThread,
      start,
    });
  });

export const NotificationCoordinatorLive = Layer.effect(
  NotificationCoordinator,
  makeNotificationCoordinator(),
);
