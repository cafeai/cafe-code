import {
  AuthSessionId,
  NotificationError,
  type NativePushPlatform,
  type NativePushRegisterInput,
  type NativePushStatusResult,
  type NativePushUnregisterInput,
  type ServerNotificationPayload,
} from "@cafecode/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { nextUUIDv4 } from "@cafecode/shared/nodeUuid";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import type { AuthenticatedSession } from "../auth/Services/ServerAuth.ts";
import { SessionCredentialService } from "../auth/Services/SessionCredentialService.ts";
import { withSessionAdmission } from "../auth/sessionAdmission.ts";
import { withWriteTransaction } from "../persistence/sqliteTransaction.ts";

export interface StoredNativePushSubscription {
  readonly id: string;
  readonly sessionId: AuthSessionId;
  readonly platform: NativePushPlatform;
  readonly token: string;
  readonly notifyOnCompletion: boolean;
  readonly notifyOnUserInput: boolean;
  readonly uiLocale: "en" | "ja" | "ko";
}

/**
 * Pluggable transport seam for Phase 4 native mobile push (FCM / APNs).
 *
 * When Firebase Admin credentials (`CAFE_FCM_SERVICE_ACCOUNT_PATH`) are not
 * configured yet, the default transport cleanly reports `configured: false` and
 * no-ops without failing notification dispatch. Plugging in an FCM sender once
 * Firebase credentials exist requires implementing only this interface.
 */
export interface NativeMobilePushTransportShape {
  readonly isConfigured: boolean;
  readonly sendNotification: (input: {
    readonly subscriptions: ReadonlyArray<StoredNativePushSubscription>;
    readonly notification: ServerNotificationPayload;
  }) => Effect.Effect<void>;
  readonly sendDismiss: (input: {
    readonly subscriptions: ReadonlyArray<StoredNativePushSubscription>;
    readonly tags: ReadonlyArray<string>;
    readonly reason: "read" | "resolved" | "desktop-active";
  }) => Effect.Effect<void>;
}

export class NativeMobilePushTransport extends Context.Service<
  NativeMobilePushTransport,
  NativeMobilePushTransportShape
>()("cafecode/notifications/NativeMobilePushTransport") {}

export const NativeMobilePushTransportUnconfiguredLive = Layer.succeed(
  NativeMobilePushTransport,
  NativeMobilePushTransport.of({
    isConfigured: false,
    sendNotification: () => Effect.void,
    sendDismiss: () => Effect.void,
  }),
);

export interface NativePushRegistryShape {
  readonly register: (input: {
    readonly owner: AuthenticatedSession;
    readonly device: NativePushRegisterInput;
  }) => Effect.Effect<void, NotificationError>;
  readonly unregister: (input: {
    readonly owner: AuthenticatedSession;
    readonly device: NativePushUnregisterInput;
  }) => Effect.Effect<void, NotificationError>;
  readonly getStatus: () => Effect.Effect<NativePushStatusResult, NotificationError>;
  readonly listActiveSubscriptions: () => Effect.Effect<
    ReadonlyArray<StoredNativePushSubscription>,
    NotificationError
  >;
  readonly startSessionReconciliation: () => Effect.Effect<void, never, Scope.Scope>;
}

export class NativePushRegistry extends Context.Service<
  NativePushRegistry,
  NativePushRegistryShape
>()("cafecode/notifications/NativePushRegistry") {}

const MAX_NATIVE_PUSH_SUBSCRIPTIONS = 256;
const isNotificationError = Schema.is(NotificationError);

export const makeNativePushRegistry = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sessions = yield* SessionCredentialService;
  const transport = yield* NativeMobilePushTransport;

  const register: NativePushRegistryShape["register"] = Effect.fn(
    "notifications.nativePush.register",
  )(function* ({ owner, device }) {
    yield* withSessionAdmission(
      Effect.gen(function* () {
        yield* sessions.validateActiveSession(owner).pipe(
          Effect.mapError(
            () =>
              new NotificationError({
                message: "Push registration requires an active session.",
              }),
          ),
        );
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const id = yield* nextUUIDv4;
        const notifyOnCompletion = device.notifyOnCompletion === false ? 0 : 1;
        const notifyOnUserInput = device.notifyOnUserInput === false ? 0 : 1;
        const uiLocale = device.uiLocale ?? "en";

        yield* withWriteTransaction(
          sql,
          Effect.gen(function* () {
            const existing = yield* sql<{ readonly sessionId: string }>`
            SELECT session_id AS "sessionId"
            FROM native_push_subscriptions
            WHERE token = ${device.token}
            LIMIT 1
          `;
            if (existing.length === 0) {
              const countRows = yield* sql<{ readonly total: number }>`
              SELECT COUNT(*) AS "total" FROM native_push_subscriptions
            `;
              if ((countRows[0]?.total ?? 0) >= MAX_NATIVE_PUSH_SUBSCRIPTIONS) {
                return yield* new NotificationError({
                  message: "Native push subscription limit reached.",
                });
              }
              yield* sql`
              INSERT INTO native_push_subscriptions (
                id, session_id, platform, token,
                notify_on_completion, notify_on_user_input, ui_locale,
                created_at, updated_at
              ) VALUES (
                ${id}, ${owner.sessionId}, ${device.platform}, ${device.token},
                ${notifyOnCompletion}, ${notifyOnUserInput}, ${uiLocale},
                ${nowIso}, ${nowIso}
              )
            `;
              return;
            }

            // Rebind an existing device token to the new authenticated session on
            // the same physical phone (e.g., after re-pairing or cookie rotation).
            yield* sql`
            UPDATE native_push_subscriptions
            SET
              session_id = ${owner.sessionId},
              platform = ${device.platform},
              notify_on_completion = ${notifyOnCompletion},
              notify_on_user_input = ${notifyOnUserInput},
              ui_locale = ${uiLocale},
              updated_at = ${nowIso}
            WHERE token = ${device.token}
          `;
          }),
        );
      }),
    ).pipe(
      Effect.mapError((cause) =>
        isNotificationError(cause)
          ? cause
          : new NotificationError({
              message: "Failed to register native push device.",
              cause,
            }),
      ),
    );
  });

  const unregister: NativePushRegistryShape["unregister"] = Effect.fn(
    "notifications.nativePush.unregister",
  )(function* ({ owner, device }) {
    yield* sql`
      DELETE FROM native_push_subscriptions
      WHERE token = ${device.token}
        AND session_id = ${owner.sessionId}
    `.pipe(
      Effect.asVoid,
      Effect.mapError(
        (cause) =>
          new NotificationError({
            message: "Failed to unregister native push device.",
            cause,
          }),
      ),
    );
  });

  const loadRawSubscriptions = () =>
    sql<{
      readonly id: string;
      readonly sessionId: string;
      readonly platform: string;
      readonly token: string;
      readonly notifyOnCompletion: number;
      readonly notifyOnUserInput: number;
      readonly uiLocale: string;
    }>`
      SELECT
        id,
        session_id AS "sessionId",
        platform,
        token,
        notify_on_completion AS "notifyOnCompletion",
        notify_on_user_input AS "notifyOnUserInput",
        ui_locale AS "uiLocale"
      FROM native_push_subscriptions
      ORDER BY created_at ASC
    `.pipe(
      Effect.map((rows) =>
        rows.map((row): StoredNativePushSubscription => ({
          id: row.id,
          sessionId: AuthSessionId.make(row.sessionId),
          platform: row.platform === "apns" ? "apns" : "fcm",
          token: row.token,
          notifyOnCompletion: row.notifyOnCompletion !== 0,
          notifyOnUserInput: row.notifyOnUserInput !== 0,
          uiLocale: row.uiLocale === "ja" || row.uiLocale === "ko" ? row.uiLocale : "en",
        })),
      ),
    );

  const pruneRevokedSession = (sessionId: string) =>
    sql`
      DELETE FROM native_push_subscriptions
      WHERE session_id = ${sessionId}
    `.pipe(
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const resolveActiveSubscriptions = (errorMessage: string) =>
    withSessionAdmission(
      Effect.gen(function* () {
        // Read subscriptions before listing active sessions so a concurrent
        // registration for a brand-new session cannot be misclassified as stale.
        const subscriptions = yield* loadRawSubscriptions();
        if (subscriptions.length === 0) {
          return [] as ReadonlyArray<StoredNativePushSubscription>;
        }
        // Fail closed before pruning if session lookup errors transiently so
        // valid registrations are never destructively discarded.
        const activeSessions = yield* sessions.listActive();
        const nowMs = yield* Clock.currentTimeMillis;
        const activeSessionIds = new Set<AuthSessionId>();
        for (const session of activeSessions) {
          if (session.expiresAt.epochMilliseconds > nowMs) {
            activeSessionIds.add(session.sessionId);
          }
        }

        const activeSubscriptions: StoredNativePushSubscription[] = [];
        const staleSessionIds = new Set<AuthSessionId>();
        for (const subscription of subscriptions) {
          if (activeSessionIds.has(subscription.sessionId)) {
            activeSubscriptions.push(subscription);
          } else {
            staleSessionIds.add(subscription.sessionId);
          }
        }

        if (staleSessionIds.size > 0) {
          yield* Effect.forEach(staleSessionIds, (sessionId) => pruneRevokedSession(sessionId), {
            discard: true,
          });
        }

        return activeSubscriptions;
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new NotificationError({
            message: errorMessage,
            cause,
          }),
      ),
    );

  const listActiveSubscriptions: NativePushRegistryShape["listActiveSubscriptions"] = () =>
    resolveActiveSubscriptions("Failed to list native push subscriptions.");

  const getStatus: NativePushRegistryShape["getStatus"] = () =>
    resolveActiveSubscriptions("Failed to query native push status.").pipe(
      Effect.map((subscriptions) => ({
        fcmConfigured: transport.isConfigured,
        registeredDeviceCount: subscriptions.length,
      })),
    );

  const reconcileSubscriptions = resolveActiveSubscriptions(
    "Failed to reconcile native push subscriptions.",
  ).pipe(
    Effect.asVoid,
    Effect.catch(() => Effect.logWarning("Native push session reconciliation failed")),
  );

  const startSessionReconciliation: NativePushRegistryShape["startSessionReconciliation"] =
    Effect.fn("notifications.nativePush.startSessionReconciliation")(function* () {
      yield* reconcileSubscriptions;
      yield* Effect.forkScoped(
        Stream.runForEach(sessions.streamChanges, (change) =>
          change.type === "clientRemoved" ? pruneRevokedSession(change.sessionId) : Effect.void,
        ),
      );
      yield* Effect.forkScoped(
        Effect.forever(Effect.sleep("1 minute").pipe(Effect.andThen(reconcileSubscriptions))),
      );
    });

  return NativePushRegistry.of({
    register,
    unregister,
    getStatus,
    listActiveSubscriptions,
    startSessionReconciliation,
  });
});

export const NativePushRegistryLive = Layer.effect(NativePushRegistry, makeNativePushRegistry);
