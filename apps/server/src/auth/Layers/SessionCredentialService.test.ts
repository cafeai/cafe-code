import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Schema from "effect/Schema";
import { expect, it } from "@effect/vitest";
import { AuthSessionId } from "@cafecode/contracts/auth";
import { ProviderInstanceId, ThreadId } from "@cafecode/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import type { ServerConfigShape } from "../../config.ts";
import { ServerConfig } from "../../config.ts";
import { SqlitePersistenceTest } from "../../persistence/Sqlite.test.fixture.ts";
import { SessionCredentialService } from "../Services/SessionCredentialService.ts";
import { ServerSecretStore } from "../Services/ServerSecretStore.ts";
import { AuthSessionRepositoryLive } from "../../persistence/Layers/AuthSessions.ts";
import type { ManagementLaunchContext } from "../managementLaunchContext.ts";
import { base64UrlDecodeUtf8, base64UrlEncode, signPayload } from "../utils.ts";
import { ServerSecretStoreLive } from "./ServerSecretStore.ts";
import {
  makeSessionCredentialService,
  SessionCredentialServiceLive,
} from "./SessionCredentialService.ts";

// Preserve deliberately malformed/historical fixture values and exact native JSON bytes;
// this codec does not replace production admission or grant received-data authority.
const encodeFixtureJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeFixtureClaims = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const managementLaunchContext: ManagementLaunchContext = {
  threadId: ThreadId.make("signed-management-chat"),
  providerInstanceId: ProviderInstanceId.make("claude-work"),
  launchNonce: "989be62b-0759-49c7-89a8-116a737560fe",
};

const makeServerConfigLayer = (
  overrides?: Partial<
    Pick<
      ServerConfigShape,
      "desktopBootstrapToken" | "httpsEnabled" | "httpsPort" | "mode" | "port" | "dataProfile"
    >
  >,
) =>
  Layer.effect(
    ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      return {
        ...config,
        ...overrides,
      } satisfies ServerConfigShape;
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-session-test-" })));

const makeSessionCredentialLayer = (
  overrides?: Partial<
    Pick<
      ServerConfigShape,
      "desktopBootstrapToken" | "httpsEnabled" | "httpsPort" | "mode" | "port" | "dataProfile"
    >
  >,
) =>
  SessionCredentialServiceLive.pipe(
    // Expose this same isolated in-memory database to the identity-change and
    // unreadable-row fixtures below; never connect to a profile database.
    Layer.provideMerge(SqlitePersistenceTest),
    Layer.provide(ServerSecretStoreLive),
    Layer.provide(makeServerConfigLayer(overrides)),
  );

it.layer(NodeServices.layer)("SessionCredentialServiceLive", (it) => {
  for (const mode of ["web", "desktop"] as const) {
    it.effect(`uses explicit Debug HTTP and HTTPS cookie names in ${mode} mode`, () =>
      Effect.gen(function* () {
        const sessions = yield* SessionCredentialService;

        expect(sessions.cookieName).toBe("t3_debug_session_13773");
        expect(sessions.httpsCookieName).toBe("t3_debug_session_https_13774");
        const issued = yield* sessions.issue({ subject: "debug-browser", role: "client" });
        const verified = yield* sessions.verify(issued.token);
        expect(verified.sessionId).toBe(issued.sessionId);
        expect(verified.role).toBe("client");
      }).pipe(
        Effect.provide(
          makeSessionCredentialLayer({
            dataProfile: "debug",
            mode,
            port: 13773,
            httpsEnabled: true,
            httpsPort: 13774,
          }),
        ),
      ),
    );
  }

  it.effect("uses a distinct cookie name for the HTTPS sibling listener", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;

      expect(sessions.cookieName).toBe("t3_session");
      expect(sessions.httpsCookieName).toBe("t3_session_https_9443");
    }).pipe(
      Effect.provide(
        makeSessionCredentialLayer({
          httpsEnabled: true,
          httpsPort: 9443,
        }),
      ),
    ),
  );

  it.effect("issues and verifies signed browser session tokens", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const issued = yield* sessions.issue({
        subject: "desktop-bootstrap",
        role: "owner",
        client: {
          label: "Desktop app",
          deviceType: "desktop",
          os: "macOS",
          browser: "Electron",
          ipAddress: "127.0.0.1",
        },
      });
      const verified = yield* sessions.verify(issued.token);

      expect(verified.method).toBe("browser-session-cookie");
      expect(verified.subject).toBe("desktop-bootstrap");
      expect(verified.role).toBe("owner");
      expect(verified.client.label).toBe("Desktop app");
      expect(verified.client.browser).toBe("Electron");
      expect(verified.expiresAt?.toString()).toBe(issued.expiresAt.toString());
    }).pipe(Effect.provide(makeSessionCredentialLayer())),
  );
  it.effect("rejects malformed session tokens", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const error = yield* Effect.flip(sessions.verify("not-a-session-token"));

      expect(error._tag).toBe("SessionCredentialError");
      expect(error.message).toContain("Malformed session token");
    }).pipe(Effect.provide(makeSessionCredentialLayer())),
  );
  it.effect("verifies signed management launch intent across independent service instances", () =>
    Effect.gen(function* () {
      // Both instances use only this test's shared in-memory repository and
      // private signing store, matching daemon/backend separation without a
      // process-local SID-to-thread map or access to a user's data profile.
      const issuer = yield* makeSessionCredentialService;
      const verifier = yield* makeSessionCredentialService;
      const issued = yield* issuer.issue({
        subject: "provider:cafe-management:fixture",
        role: "owner",
        method: "bearer-session-token",
        managementLaunchContext,
      });
      expect((yield* verifier.verify(issued.token)).managementLaunchContext).toEqual(
        managementLaunchContext,
      );
      const manual = yield* issuer.issue({
        // CLI subjects are arbitrary labels, never authority to invent a launch.
        subject: "provider:cafe-management:fixture",
        role: "owner",
        method: "bearer-session-token",
      });
      expect((yield* verifier.verify(manual.token)).managementLaunchContext).toBeUndefined();

      const [payload, signature] = issued.token.split(".");
      const claims = decodeFixtureClaims(base64UrlDecodeUtf8(payload!));
      const changedPayload = base64UrlEncode(
        encodeFixtureJson({
          ...claims,
          managementLaunchContext: { ...managementLaunchContext, threadId: "other-chat" },
        }),
      );
      expect(
        (yield* Effect.flip(verifier.verify(`${changedPayload}.${signature}`))).message,
      ).toContain("signature");

      // A valid signature cannot make malformed new metadata acceptable.
      // These are deliberately adversarial raw claims, not a production seam.
      const secrets = yield* ServerSecretStore;
      const secret = yield* secrets.getOrCreateRandom("server-signing-key", 32);
      for (const invalid of [
        { ...managementLaunchContext, threadId: "x".repeat(513) },
        { ...managementLaunchContext, providerInstanceId: "x".repeat(513) },
        { ...managementLaunchContext, providerInstanceId: "invalid instance" },
        { ...managementLaunchContext, threadId: " leading" },
        { ...managementLaunchContext, launchNonce: "not-a-uuid" },
        { ...managementLaunchContext, unknown: "not-admitted" },
      ]) {
        const malformedPayload = base64UrlEncode(
          encodeFixtureJson({ ...claims, managementLaunchContext: invalid }),
        );
        const invalidToken = `${malformedPayload}.${signPayload(malformedPayload, secret)}`;
        expect((yield* Effect.exit(verifier.verify(invalidToken)))._tag).toBe("Failure");
      }
      expect(yield* verifier.revoke(issued.sessionId)).toBe(true);
      expect((yield* Effect.exit(issuer.verify(issued.token)))._tag).toBe("Failure");
      expect((yield* verifier.verify(manual.token)).managementLaunchContext).toBeUndefined();
    }).pipe(
      Effect.provide(
        Layer.merge(AuthSessionRepositoryLive, ServerSecretStoreLive).pipe(
          Layer.provideMerge(SqlitePersistenceTest),
          Layer.provideMerge(makeServerConfigLayer()),
        ),
      ),
    ),
  );
  it.effect("refuses malformed or non-owner-bearer launch context before issuing a session", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      for (const invalid of [
        { ...managementLaunchContext, threadId: "" },
        { ...managementLaunchContext, threadId: "trailing " },
        { ...managementLaunchContext, threadId: "line\nbreak" },
        { ...managementLaunchContext, providerInstanceId: "bidi\u202eowner" },
        { ...managementLaunchContext, launchNonce: "" },
      ]) {
        // The public JSON boundary is intentionally malformed; keep its exact
        // bytes instead of weakening the typed internal issuance interface.
        const raw = invalid as ManagementLaunchContext;
        expect(
          (yield* Effect.exit(
            sessions.issue({
              role: "owner",
              method: "bearer-session-token",
              managementLaunchContext: raw,
            }),
          ))._tag,
        ).toBe("Failure");
      }
      for (const policy of [
        { role: "client", method: "bearer-session-token" },
        { role: "owner", method: "browser-session-cookie" },
      ] as const) {
        expect(
          (yield* Effect.exit(sessions.issue({ ...policy, managementLaunchContext })))._tag,
        ).toBe("Failure");
      }
      expect(yield* sessions.listActive()).toHaveLength(0);
    }).pipe(Effect.provide(makeSessionCredentialLayer())),
  );
  it.effect("verifies session tokens against the Effect clock", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const issued = yield* sessions.issue({
        method: "bearer-session-token",
        subject: "test-clock",
      });
      const verified = yield* sessions.verify(issued.token);

      expect(verified.method).toBe("bearer-session-token");
      expect(verified.subject).toBe("test-clock");
      expect(verified.role).toBe("client");
    }).pipe(Effect.provide(Layer.merge(makeSessionCredentialLayer(), TestClock.layer()))),
  );

  it.effect("rejects websocket tokens once the parent session has expired", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const issued = yield* sessions.issue({
        method: "bearer-session-token",
        subject: "short-lived",
        ttl: Duration.seconds(1),
      });
      const websocket = yield* sessions.issueWebSocketToken(issued.sessionId);

      yield* TestClock.adjust(Duration.seconds(2));

      const error = yield* Effect.flip(sessions.verifyWebSocketToken(websocket.token));
      expect(error.message).toContain("expired");
    }).pipe(Effect.provide(Layer.merge(makeSessionCredentialLayer(), TestClock.layer()))),
  );

  it.effect("renews once for concurrent requests and retains exact device revocation", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const first = yield* sessions.issue({ method: "bearer-session-token", renewable: true });
      const predecessor = yield* sessions.verify(first.token);
      expect(yield* sessions.renew(predecessor)).toBeNull();
      yield* TestClock.adjust(Duration.days(25));
      const [one, two] = yield* Effect.all(
        [sessions.renew(predecessor), sessions.renew(predecessor)],
        { concurrency: 2 },
      );
      expect(one?.token).not.toBe(first.token);
      expect(one?.token).toBe(two?.token);
      expect(one?.expiresAt.epochMilliseconds).toBe(
        DateTime.add(first.expiresAt, { days: 25 }).epochMilliseconds,
      );
      const successor = yield* sessions.verify(one!.token);
      expect(successor.sessionId).toBe(predecessor.sessionId);
      expect(successor.role).toBe(predecessor.role);
      expect((yield* sessions.listActive()).map((session) => session.sessionId)).toEqual([
        first.sessionId,
      ]);
      expect(yield* sessions.revoke(first.sessionId)).toBe(true);
      expect(yield* sessions.renew(predecessor)).toBeNull();
      expect((yield* Effect.exit(sessions.verify(one!.token)))._tag).toBe("Failure");
    }).pipe(Effect.provide(Layer.merge(makeSessionCredentialLayer(), TestClock.layer()))),
  );

  it.effect("keeps predecessor bearers and socket authority bounded by their own expiry", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const first = yield* sessions.issue({
        method: "bearer-session-token",
        renewable: true,
        ttl: Duration.minutes(1),
      });
      const ticket = yield* sessions.issueWebSocketToken(first.sessionId, {
        sessionExpiresAt: first.expiresAt,
      });
      const socket = yield* sessions.verifyWebSocketToken(ticket.token);
      const predecessor = yield* sessions.verify(first.token);
      const renewed = yield* sessions.renew(predecessor);
      expect(renewed).not.toBeNull();
      yield* sessions.validateActiveSession(socket);
      yield* TestClock.adjust(Duration.minutes(1));
      expect(yield* sessions.renew(predecessor)).toBeNull();
      expect((yield* Effect.exit(sessions.verify(first.token)))._tag).toBe("Failure");
      expect((yield* Effect.exit(sessions.verifyWebSocketToken(ticket.token)))._tag).toBe(
        "Failure",
      );
      expect((yield* Effect.exit(sessions.validateActiveSession(socket)))._tag).toBe("Failure");
      yield* sessions.verify(renewed!.token);
    }).pipe(Effect.provide(Layer.merge(makeSessionCredentialLayer(), TestClock.layer()))),
  );

  it.effect("validates only the exact still-active persisted upgrade identity", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const issued = yield* sessions.issue({ subject: "diagnostic-owner", role: "owner" });
      const captured = yield* sessions.verify(issued.token);
      expect(yield* sessions.validateActiveSession(captured)).toBeUndefined();

      const { expiresAt: _expiry, ...withoutExpiry } = captured;
      for (const changed of [
        { ...captured, sessionId: AuthSessionId.make(crypto.randomUUID()) },
        { ...captured, subject: "foreign-diagnostic-owner" },
        { ...captured, method: "bearer-session-token" as const },
        { ...captured, role: "client" as const },
        withoutExpiry,
        { ...captured, expiresAt: DateTime.add(issued.expiresAt, { milliseconds: 1 }) },
      ]) {
        const error = yield* Effect.flip(sessions.validateActiveSession(changed));
        expect(error._tag).toBe("SessionCredentialError");
        expect(error.message).toBe("The authenticated session is no longer active.");
        expect(error.cause).toBeUndefined();
        expect(encodeFixtureJson(error)).not.toContain(issued.token);
      }
      // Rejected alternative claims cannot change the real session or revoke
      // its valid identity; the original captured owner remains admitted.
      expect(yield* sessions.validateActiveSession(captured)).toBeUndefined();
    }).pipe(Effect.provide(makeSessionCredentialLayer())),
  );

  it.effect("refuses a revoked owner even when its upgrade identity is retained", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const issued = yield* sessions.issue({ subject: "revoked-diagnostic-owner", role: "owner" });
      const captured = yield* sessions.verify(issued.token);
      yield* sessions.validateActiveSession(captured);
      expect(yield* sessions.revoke(issued.sessionId)).toBe(true);
      const error = yield* Effect.flip(sessions.validateActiveSession(captured));
      expect(error.message).toBe("The authenticated session is no longer active.");
      expect(error.cause).toBeUndefined();
    }).pipe(Effect.provide(makeSessionCredentialLayer())),
  );

  it.effect("refuses the captured owner at its exact persisted expiry boundary", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const issued = yield* sessions.issue({
        subject: "expired-diagnostic-owner",
        role: "owner",
        ttl: Duration.seconds(1),
      });
      const captured = yield* sessions.verify(issued.token);
      yield* sessions.validateActiveSession(captured);
      // The production fence uses <=, so equality must already be expired.
      // Advancing the isolated clock does not wait or alter a native clock.
      yield* TestClock.adjust(Duration.seconds(1));
      const error = yield* Effect.flip(sessions.validateActiveSession(captured));
      expect(error.message).toBe("The authenticated session is no longer active.");
      expect(error.cause).toBeUndefined();
    }).pipe(Effect.provide(Layer.merge(makeSessionCredentialLayer(), TestClock.layer()))),
  );

  it.effect("keeps active parent-session admission independent of the expired upgrade token", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const parent = yield* sessions.issue({
        subject: "diagnostic-parent-owner",
        role: "owner",
        ttl: Duration.hours(1),
      });
      const upgrade = yield* sessions.issueWebSocketToken(parent.sessionId, {
        ttl: Duration.seconds(1),
      });
      const captured = yield* sessions.verifyWebSocketToken(upgrade.token);
      expect(captured.expiresAt?.epochMilliseconds).toBe(parent.expiresAt.epochMilliseconds);
      yield* TestClock.adjust(Duration.seconds(2));
      const expiredUpgrade = yield* Effect.flip(sessions.verifyWebSocketToken(upgrade.token));
      expect(expiredUpgrade.message).toContain("expired");
      // Upgrade credentials are checked when admitting the connection. Subsequent private reads
      // must validate its still-active exact parent, not replay that credential.
      expect(yield* sessions.validateActiveSession(captured)).toBeUndefined();
    }).pipe(Effect.provide(Layer.merge(makeSessionCredentialLayer(), TestClock.layer()))),
  );

  it.effect("rejects persisted identity replacement and hides unreadable row or SQL causes", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const sql = yield* SqlClient.SqlClient;
      const issued = yield* sessions.issue({ subject: "original-diagnostic-owner", role: "owner" });
      const captured = yield* sessions.verify(issued.token);
      yield* sessions.validateActiveSession(captured);
      const expectRefusal = Effect.gen(function* () {
        const error = yield* Effect.flip(sessions.validateActiveSession(captured));
        expect(error._tag).toBe("SessionCredentialError");
        expect(error.message).toBe("The authenticated session is no longer active.");
        expect(error.cause).toBeUndefined();
        expect(encodeFixtureJson(error)).not.toMatch(
          /synthetic-private-row-sentinel|original-diagnostic-owner|auth_sessions|no such table/u,
        );
      });

      // Mutate only the freshly minted fixture row to prove admission observes
      // current durable evidence rather than caching the earlier upgrade.
      yield* sql`UPDATE auth_sessions SET subject = 'synthetic-private-row-sentinel'
        WHERE session_id = ${issued.sessionId}`;
      yield* expectRefusal;
      yield* sql`UPDATE auth_sessions SET subject = ${captured.subject}, role = 'client'
        WHERE session_id = ${issued.sessionId}`;
      yield* expectRefusal;
      yield* sql`UPDATE auth_sessions SET role = 'owner', method = 'bearer-session-token'
        WHERE session_id = ${issued.sessionId}`;
      yield* expectRefusal;
      yield* sql`UPDATE auth_sessions SET method = ${captured.method}, expires_at = ${DateTime.formatIso(DateTime.add(issued.expiresAt, { milliseconds: 1 }))}
        WHERE session_id = ${issued.sessionId}`;
      yield* expectRefusal;
      yield* sql`UPDATE auth_sessions SET expires_at = ${DateTime.formatIso(issued.expiresAt)}, role = 'synthetic-private-row-sentinel'
        WHERE session_id = ${issued.sessionId}`;
      // The invalid role exercises the real repository's schema/decode error,
      // whose detailed cause can contain the received private stored value.
      yield* expectRefusal;
      yield* sql`UPDATE auth_sessions SET role = 'owner' WHERE session_id = ${issued.sessionId}`;
      yield* sessions.validateActiveSession(captured);
      // This table exists solely in the test-owned memory database. Removing
      // it forces an actual driver failure, with no user data or OS changes.
      yield* sql`DROP TABLE auth_sessions`;
      yield* expectRefusal;
    }).pipe(Effect.provide(makeSessionCredentialLayer())),
  );

  it.effect("lists active sessions, tracks connectivity, and revokes other sessions", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const owner = yield* sessions.issue({
        subject: "desktop-bootstrap",
        role: "owner",
        client: {
          label: "Desktop app",
          deviceType: "desktop",
          os: "macOS",
          browser: "Electron",
        },
      });
      const client = yield* sessions.issue({
        subject: "one-time-token",
        role: "client",
        client: {
          label: "Julius iPhone",
          deviceType: "mobile",
          os: "iOS",
          browser: "Safari",
          ipAddress: "192.168.1.88",
        },
      });

      yield* sessions.markConnected(client.sessionId);
      const beforeRevoke = yield* sessions.listActive();
      const revokedCount = yield* sessions.revokeAllExcept(owner.sessionId);
      const afterRevoke = yield* sessions.listActive();
      const revokedClient = yield* Effect.flip(sessions.verify(client.token));

      expect(beforeRevoke).toHaveLength(2);
      expect(beforeRevoke.find((entry) => entry.sessionId === client.sessionId)?.connected).toBe(
        true,
      );
      expect(beforeRevoke.find((entry) => entry.sessionId === client.sessionId)?.client.label).toBe(
        "Julius iPhone",
      );
      expect(
        beforeRevoke.find((entry) => entry.sessionId === owner.sessionId)?.client.deviceType,
      ).toBe("desktop");
      expect(revokedCount).toBe(1);
      expect(afterRevoke).toHaveLength(1);
      expect(afterRevoke[0]?.sessionId).toBe(owner.sessionId);
      expect(revokedClient.message).toContain("revoked");
    }).pipe(Effect.provide(makeSessionCredentialLayer())),
  );

  it.effect("persists lastConnectedAt on first connect and updates it after reconnect", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const issued = yield* sessions.issue({
        subject: "reconnect-test",
        method: "bearer-session-token",
      });

      const beforeConnect = yield* sessions.listActive();
      expect(beforeConnect[0]?.lastConnectedAt).toBeNull();

      yield* TestClock.adjust(Duration.seconds(1));
      yield* sessions.markConnected(issued.sessionId);
      const firstConnect = yield* sessions.listActive();
      const firstConnectedAt = firstConnect[0]?.lastConnectedAt;

      expect(firstConnect[0]?.connected).toBe(true);
      expect(firstConnectedAt).not.toBeNull();

      yield* TestClock.adjust(Duration.seconds(1));
      yield* sessions.markConnected(issued.sessionId);
      const stillConnected = yield* sessions.listActive();

      expect(stillConnected[0]?.lastConnectedAt?.toString()).toBe(firstConnectedAt?.toString());

      yield* sessions.markDisconnected(issued.sessionId);
      yield* sessions.markDisconnected(issued.sessionId);
      const afterDisconnect = yield* sessions.listActive();

      expect(afterDisconnect[0]?.connected).toBe(false);
      expect(afterDisconnect[0]?.lastConnectedAt?.toString()).toBe(firstConnectedAt?.toString());

      yield* TestClock.adjust(Duration.seconds(1));
      yield* sessions.markConnected(issued.sessionId);
      const afterReconnect = yield* sessions.listActive();

      expect(afterReconnect[0]?.connected).toBe(true);
      expect(afterReconnect[0]?.lastConnectedAt).not.toBeNull();
      expect(afterReconnect[0]?.lastConnectedAt?.toString()).not.toBe(firstConnectedAt?.toString());
    }).pipe(Effect.provide(Layer.merge(makeSessionCredentialLayer(), TestClock.layer()))),
  );

  it.effect(
    "updates roles atomically for live verify/renew while rejecting stale sockets and protected/inactive sessions",
    () =>
      Effect.gen(function* () {
        const sessions = yield* SessionCredentialService;
        const changes = yield* Queue.unbounded<{
          readonly type: string;
          readonly role?: string;
        }>();
        const changeFiber = yield* sessions.streamChanges.pipe(
          Stream.runForEach((change) =>
            Queue.offer(changes, {
              type: change.type,
              ...(change.type === "clientUpserted" ? { role: change.clientSession.role } : {}),
            }),
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const client = yield* sessions.issue({
          subject: "one-time-token",
          method: "bearer-session-token",
          role: "client",
          renewable: true,
          client: { label: "Remote phone", deviceType: "mobile" },
        });
        expect((yield* Queue.take(changes)).type).toBe("clientUpserted");
        const staleClient = yield* sessions.verify(client.token);

        const promoted = yield* sessions.updateRole(client.sessionId, "owner");
        expect(Option.isSome(promoted)).toBe(true);
        if (Option.isSome(promoted)) {
          expect(promoted.value.role).toBe("owner");
        }
        expect(yield* Queue.take(changes)).toEqual({ type: "clientUpserted", role: "owner" });

        // Existing token now verifies as owner while the pre-promotion snapshot fails validation.
        const verifiedOwner = yield* sessions.verify(client.token);
        expect(verifiedOwner.role).toBe("owner");
        expect((yield* Effect.flip(sessions.validateActiveSession(staleClient))).message).toBe(
          "The authenticated session is no longer active.",
        );
        yield* sessions.validateActiveSession(verifiedOwner);

        // Idempotent same-role update must not emit a duplicate change event.
        const noop = yield* sessions.updateRole(client.sessionId, "owner");
        expect(Option.isSome(noop)).toBe(true);
        expect(yield* Queue.size(changes)).toBe(0);

        // Renewed token carries the updated owner role.
        yield* TestClock.adjust(Duration.days(25));
        const renewed = yield* sessions.renew(verifiedOwner);
        expect(renewed).not.toBeNull();
        expect(renewed?.role).toBe("owner");
        expect((yield* sessions.verify(renewed!.token)).role).toBe("owner");
        expect(yield* Queue.take(changes)).toEqual({ type: "clientUpserted", role: "owner" });

        // Demoting back to client invalidates the promoted owner snapshot.
        const demoted = yield* sessions.updateRole(client.sessionId, "client");
        expect(Option.isSome(demoted)).toBe(true);
        if (Option.isSome(demoted)) {
          expect(demoted.value.role).toBe("client");
        }
        expect(yield* Queue.take(changes)).toEqual({ type: "clientUpserted", role: "client" });
        expect((yield* sessions.verify(renewed!.token)).role).toBe("client");
        expect((yield* Effect.flip(sessions.validateActiveSession(verifiedOwner))).message).toBe(
          "The authenticated session is no longer active.",
        );

        // Protected internal subjects cannot change roles.
        for (const subject of ["cafe-mcp-local-bridge", "provider:grok:test"]) {
          const protectedSession = yield* sessions.issue({
            subject,
            method: "bearer-session-token",
            role: "owner",
          });
          yield* Queue.take(changes);
          const error = yield* Effect.flip(
            sessions.updateRole(protectedSession.sessionId, "client"),
          );
          expect(error.reason).toBe("protected-session");
        }

        // Revoked, expired, and unknown sessions return None.
        expect(yield* sessions.revoke(client.sessionId)).toBe(true);
        expect(Option.isNone(yield* sessions.updateRole(client.sessionId, "owner"))).toBe(true);

        const expiring = yield* sessions.issue({
          subject: "one-time-token",
          role: "client",
          ttl: Duration.seconds(5),
        });
        yield* TestClock.adjust(Duration.seconds(5));
        expect(Option.isNone(yield* sessions.updateRole(expiring.sessionId, "owner"))).toBe(true);
        expect(
          Option.isNone(
            yield* sessions.updateRole(AuthSessionId.make(crypto.randomUUID()), "owner"),
          ),
        ).toBe(true);

        yield* Fiber.interrupt(changeFiber);
      }).pipe(Effect.provide(Layer.merge(makeSessionCredentialLayer(), TestClock.layer()))),
  );
});
