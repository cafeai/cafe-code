import { AuthSessionId, NotificationError } from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerSecretStoreLive } from "../auth/Layers/ServerSecretStore.ts";
import { SessionCredentialServiceLive } from "../auth/Layers/SessionCredentialService.ts";
import {
  SessionCredentialError,
  SessionCredentialService,
} from "../auth/Services/SessionCredentialService.ts";
import { ServerConfig } from "../config.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import {
  NativeMobilePushTransport,
  NativePushRegistry,
  NativePushRegistryLive,
} from "./NativePushRegistry.ts";

const makeLiveTestLayer = () => {
  const configLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "cafe-native-push-test-",
  });
  const sessionLayer = SessionCredentialServiceLive.pipe(
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provide(ServerSecretStoreLive),
    Layer.provide(configLayer),
  );
  return NativePushRegistryLive.pipe(
    Layer.provideMerge(sessionLayer),
    Layer.provideMerge(
      Layer.succeed(NativeMobilePushTransport, {
        isConfigured: true,
        sendNotification: () => Effect.void,
        sendDismiss: () => Effect.void,
      }),
    ),
  );
};

it.layer(NodeServices.layer)("NativePushRegistry", (it) => {
  it.effect(
    "excludes and prunes expired sessions without waiting for a clientRemoved event while keeping active sessions",
    () =>
      Effect.gen(function* () {
        const sessions = yield* SessionCredentialService;
        const registry = yield* NativePushRegistry;
        const sql = yield* SqlClient.SqlClient;

        const expiring = yield* sessions.issue({
          ttl: Duration.minutes(5),
          subject: "phone-expiring",
          role: "client",
          method: "browser-session-cookie",
        });
        const longLived = yield* sessions.issue({
          ttl: Duration.hours(2),
          subject: "phone-active",
          role: "client",
          method: "browser-session-cookie",
        });

        yield* registry.register({
          owner: {
            sessionId: expiring.sessionId,
            subject: "phone-expiring",
            method: expiring.method,
            role: expiring.role,
            expiresAt: expiring.expiresAt,
          },
          device: { platform: "fcm", token: "token-expiring" },
        });
        yield* registry.register({
          owner: {
            sessionId: longLived.sessionId,
            subject: "phone-active",
            method: longLived.method,
            role: longLived.role,
            expiresAt: longLived.expiresAt,
          },
          device: { platform: "fcm", token: "token-active" },
        });

        expect(
          (yield* registry.listActiveSubscriptions()).map((sub) => sub.token).toSorted(),
        ).toEqual(["token-active", "token-expiring"]);
        expect(yield* registry.getStatus()).toEqual({
          fcmConfigured: true,
          registeredDeviceCount: 2,
        });

        yield* TestClock.adjust(Duration.minutes(6));

        const remaining = yield* registry.listActiveSubscriptions();
        expect(remaining.map((sub) => sub.token)).toEqual(["token-active"]);
        expect(remaining[0]?.sessionId).toBe(longLived.sessionId);
        expect(yield* registry.getStatus()).toEqual({
          fcmConfigured: true,
          registeredDeviceCount: 1,
        });

        const persistedRows = yield* sql<{ readonly token: string }>`
          SELECT token FROM native_push_subscriptions ORDER BY token ASC
        `;
        expect(persistedRows.map((row) => row.token)).toEqual(["token-active"]);
      }).pipe(Effect.provide(makeLiveTestLayer())),
  );

  it.effect(
    "excludes and prunes externally revoked sessions (e.g. CLI revocation) while keeping active sessions",
    () =>
      Effect.gen(function* () {
        const sessions = yield* SessionCredentialService;
        const registry = yield* NativePushRegistry;
        const sql = yield* SqlClient.SqlClient;

        const revoked = yield* sessions.issue({
          ttl: Duration.hours(2),
          subject: "phone-cli-revoked",
          role: "client",
          method: "browser-session-cookie",
        });
        const kept = yield* sessions.issue({
          ttl: Duration.hours(2),
          subject: "phone-kept",
          role: "client",
          method: "browser-session-cookie",
        });

        yield* registry.register({
          owner: {
            sessionId: revoked.sessionId,
            subject: "phone-cli-revoked",
            method: revoked.method,
            role: revoked.role,
            expiresAt: revoked.expiresAt,
          },
          device: { platform: "fcm", token: "token-cli-revoked" },
        });
        yield* registry.register({
          owner: {
            sessionId: kept.sessionId,
            subject: "phone-kept",
            method: kept.method,
            role: kept.role,
            expiresAt: kept.expiresAt,
          },
          device: { platform: "fcm", token: "token-kept" },
        });

        // Simulate out-of-process CLI revocation directly in SQLite (no streamChanges event).
        const revokedAtIso = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          UPDATE auth_sessions
          SET revoked_at = ${revokedAtIso}
          WHERE session_id = ${revoked.sessionId}
        `;

        const active = yield* registry.listActiveSubscriptions();
        expect(active.map((sub) => sub.token)).toEqual(["token-kept"]);
        expect(yield* registry.getStatus()).toEqual({
          fcmConfigured: true,
          registeredDeviceCount: 1,
        });

        const persistedRows = yield* sql<{ readonly token: string }>`
          SELECT token FROM native_push_subscriptions ORDER BY token ASC
        `;
        expect(persistedRows.map((row) => row.token)).toEqual(["token-kept"]);
      }).pipe(Effect.provide(makeLiveTestLayer())),
  );

  it.effect(
    "periodically reconciles expired and externally revoked sessions via startSessionReconciliation",
    () =>
      Effect.gen(function* () {
        const sessions = yield* SessionCredentialService;
        const registry = yield* NativePushRegistry;
        const sql = yield* SqlClient.SqlClient;

        const shortLived = yield* sessions.issue({
          ttl: Duration.seconds(30),
          subject: "phone-periodic",
          role: "client",
          method: "browser-session-cookie",
        });
        yield* registry.register({
          owner: {
            sessionId: shortLived.sessionId,
            subject: "phone-periodic",
            method: shortLived.method,
            role: shortLived.role,
            expiresAt: shortLived.expiresAt,
          },
          device: { platform: "fcm", token: "token-periodic" },
        });

        yield* registry.startSessionReconciliation();
        yield* TestClock.adjust(Duration.minutes(1));

        const persistedRows = yield* sql<{ readonly token: string }>`
          SELECT token FROM native_push_subscriptions
        `;
        expect(persistedRows).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(makeLiveTestLayer())),
  );

  it.effect(
    "preserves valid registrations when session validation fails transiently and resumes after recovery",
    () =>
      Effect.gen(function* () {
        const sessionId = AuthSessionId.make("sess-transient-valid");
        const now = yield* DateTime.now;
        const expiresAt = DateTime.add(now, { hours: 1 });
        let failListActive = false;

        const transientLayer = NativePushRegistryLive.pipe(
          Layer.provideMerge(SqlitePersistenceMemory),
          Layer.provideMerge(
            Layer.mock(SessionCredentialService)({
              cookieName: "cafe_test",
              httpsCookieName: "cafe_test_https",
              streamChanges: Stream.empty,
              validateActiveSession: () => Effect.void,
              listActive: () =>
                failListActive
                  ? Effect.fail(new SessionCredentialError({ message: "SQLITE_BUSY" }))
                  : Effect.succeed([
                      {
                        sessionId,
                        subject: "phone-transient",
                        role: "client",
                        method: "browser-session-cookie",
                        client: { deviceType: "mobile" },
                        issuedAt: now,
                        expiresAt,
                        lastConnectedAt: null,
                        connected: true,
                        current: false,
                      },
                    ]),
            }),
          ),
          Layer.provideMerge(
            Layer.succeed(NativeMobilePushTransport, {
              isConfigured: true,
              sendNotification: () => Effect.void,
              sendDismiss: () => Effect.void,
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const registry = yield* NativePushRegistry;
          const sql = yield* SqlClient.SqlClient;

          yield* registry.register({
            owner: {
              sessionId,
              subject: "phone-transient",
              method: "browser-session-cookie",
              role: "client",
              expiresAt,
            },
            device: { platform: "fcm", token: "token-transient" },
          });

          yield* registry.startSessionReconciliation();

          // Inject a transient session-lookup failure.
          failListActive = true;

          const listError = yield* Effect.flip(registry.listActiveSubscriptions());
          expect(listError).toBeInstanceOf(NotificationError);
          const statusError = yield* Effect.flip(registry.getStatus());
          expect(statusError).toBeInstanceOf(NotificationError);

          // Even if periodic reconciliation ticks during the outage, the row stays intact.
          yield* TestClock.adjust(Duration.minutes(1));

          const rowsDuringOutage = yield* sql<{ readonly token: string }>`
            SELECT token FROM native_push_subscriptions
          `;
          expect(rowsDuringOutage.map((row) => row.token)).toEqual(["token-transient"]);

          // Recovery restores delivery for the still-valid registration.
          failListActive = false;
          const recovered = yield* registry.listActiveSubscriptions();
          expect(recovered.map((sub) => sub.token)).toEqual(["token-transient"]);
          expect(yield* registry.getStatus()).toEqual({
            fcmConfigured: true,
            registeredDeviceCount: 1,
          });
        }).pipe(Effect.scoped, Effect.provide(transientLayer));
      }),
  );
});
