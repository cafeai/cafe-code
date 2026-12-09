import {
  AuthSessionId,
  type AuthClientMetadata,
  type AuthClientSession,
} from "@cafecode/contracts/auth";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";

import { withSessionAdmission } from "../sessionAdmission.ts";
import { ManagementLaunchContext } from "../managementLaunchContext.ts";
import { ServerConfig } from "../../config.ts";
import { AuthSessionRepositoryLive } from "../../persistence/Layers/AuthSessions.ts";
import { AuthSessionRepository } from "../../persistence/Services/AuthSessions.ts";
import { ServerSecretStore } from "../Services/ServerSecretStore.ts";
import { installProviderMcpCredentialIssuer } from "../ProviderMcpCredentialBroker.ts";
import {
  SessionCredentialError,
  SessionCredentialService,
  type IssuedSession,
  type SessionCredentialChange,
  type SessionCredentialServiceShape,
  type VerifiedSession,
} from "../Services/SessionCredentialService.ts";
import {
  base64UrlDecodeUtf8,
  base64UrlEncode,
  resolveHttpsSessionCookieName,
  resolveSessionCookieName,
  signPayload,
  timingSafeEqualBase64Url,
} from "../utils.ts";

const SIGNING_SECRET_NAME = "server-signing-key";
const DEFAULT_SESSION_TTL = Duration.days(30);
const SESSION_RENEWAL_WINDOW_MS = Duration.toMillis(Duration.days(7));
const DEFAULT_WEBSOCKET_TOKEN_TTL = Duration.minutes(5);

const SessionClaims = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("session"),
  sid: AuthSessionId,
  sub: Schema.String,
  role: Schema.Literals(["owner", "client"]),
  method: Schema.Literals(["browser-session-cookie", "bearer-session-token"]),
  iat: Schema.Number,
  exp: Schema.Number,
  managementLaunchContext: Schema.optional(ManagementLaunchContext),
});
type SessionClaims = typeof SessionClaims.Type;

const WebSocketClaims = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("websocket"),
  sid: AuthSessionId,
  iat: Schema.Number,
  exp: Schema.Number,
  sessionExp: Schema.optionalKey(Schema.Number),
});
type WebSocketClaims = typeof WebSocketClaims.Type;

const decodeSessionClaims = Schema.decodeUnknownEffect(Schema.fromJsonString(SessionClaims));
const decodeWebSocketClaims = Schema.decodeUnknownEffect(Schema.fromJsonString(WebSocketClaims));
const decodeManagementLaunchContext = Schema.decodeUnknownEffect(ManagementLaunchContext);

function createDefaultClientMetadata(): AuthClientMetadata {
  return {
    deviceType: "unknown",
  };
}

function toClientMetadata(record: {
  readonly label: string | null;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  readonly deviceType: AuthClientMetadata["deviceType"];
  readonly os: string | null;
  readonly browser: string | null;
}): AuthClientMetadata {
  return {
    ...(record.label ? { label: record.label } : {}),
    ...(record.ipAddress ? { ipAddress: record.ipAddress } : {}),
    ...(record.userAgent ? { userAgent: record.userAgent } : {}),
    deviceType: record.deviceType,
    ...(record.os ? { os: record.os } : {}),
    ...(record.browser ? { browser: record.browser } : {}),
  };
}

function toAuthClientSession(input: Omit<AuthClientSession, "current">): AuthClientSession {
  return {
    ...input,
    current: false,
  };
}

const toSessionCredentialError = (message: string) => (cause: unknown) =>
  new SessionCredentialError({
    message,
    cause,
  });

export const makeSessionCredentialService = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig;
  const secretStore = yield* ServerSecretStore;
  const authSessions = yield* AuthSessionRepository;
  const signingSecret = yield* secretStore.getOrCreateRandom(SIGNING_SECRET_NAME, 32);
  const connectedSessionsRef = yield* Ref.make(new Map<string, number>());
  const changesPubSub = yield* PubSub.unbounded<SessionCredentialChange>();
  const cookieName = resolveSessionCookieName({
    mode: serverConfig.mode,
    port: serverConfig.port,
    dataProfile: serverConfig.dataProfile,
  });
  const httpsCookieName =
    serverConfig.httpsEnabled && serverConfig.httpsPort !== undefined
      ? resolveHttpsSessionCookieName({
          port: serverConfig.httpsPort,
          dataProfile: serverConfig.dataProfile,
        })
      : undefined;

  const emitUpsert = (clientSession: AuthClientSession) =>
    PubSub.publish(changesPubSub, {
      type: "clientUpserted",
      clientSession,
    }).pipe(Effect.asVoid);

  const emitRemoved = (sessionId: AuthSessionId) =>
    PubSub.publish(changesPubSub, {
      type: "clientRemoved",
      sessionId,
    }).pipe(Effect.asVoid);

  const loadActiveSession = (sessionId: AuthSessionId) =>
    Effect.gen(function* () {
      const row = yield* authSessions.getById({ sessionId });
      if (Option.isNone(row) || row.value.revokedAt !== null) {
        return Option.none<AuthClientSession>();
      }

      const connectedSessions = yield* Ref.get(connectedSessionsRef);
      return Option.some(
        toAuthClientSession({
          sessionId: row.value.sessionId,
          subject: row.value.subject,
          role: row.value.role,
          method: row.value.method,
          client: toClientMetadata(row.value.client),
          issuedAt: row.value.issuedAt,
          expiresAt: row.value.expiresAt,
          lastConnectedAt: row.value.lastConnectedAt,
          connected: connectedSessions.has(row.value.sessionId),
        }),
      );
    });

  const markConnected: SessionCredentialServiceShape["markConnected"] = (sessionId) =>
    Ref.modify(connectedSessionsRef, (current) => {
      const next = new Map(current);
      const wasDisconnected = !next.has(sessionId);
      next.set(sessionId, (next.get(sessionId) ?? 0) + 1);
      return [wasDisconnected, next] as const;
    }).pipe(
      Effect.flatMap((wasDisconnected) =>
        wasDisconnected
          ? DateTime.now.pipe(
              Effect.flatMap((lastConnectedAt) =>
                authSessions.setLastConnectedAt({
                  sessionId,
                  lastConnectedAt,
                }),
              ),
            )
          : Effect.void,
      ),
      Effect.flatMap(() => loadActiveSession(sessionId)),
      Effect.flatMap((session) =>
        Option.isSome(session) ? emitUpsert(session.value) : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logError("Failed to publish connected-session auth update.").pipe(
          Effect.annotateLogs({
            sessionId,
            cause,
          }),
        ),
      ),
    );

  const markDisconnected: SessionCredentialServiceShape["markDisconnected"] = (sessionId) =>
    Ref.update(connectedSessionsRef, (current) => {
      const next = new Map(current);
      const remaining = (next.get(sessionId) ?? 0) - 1;
      if (remaining > 0) {
        next.set(sessionId, remaining);
      } else {
        next.delete(sessionId);
      }
      return next;
    }).pipe(
      Effect.flatMap(() => loadActiveSession(sessionId)),
      Effect.flatMap((session) =>
        Option.isSome(session) ? emitUpsert(session.value) : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logError("Failed to publish disconnected-session auth update.").pipe(
          Effect.annotateLogs({
            sessionId,
            cause,
          }),
        ),
      ),
    );

  const encodeClaims = Schema.encodeEffect(Schema.fromJsonString(SessionClaims));
  const signSession = (claims: SessionClaims) =>
    encodeClaims(claims).pipe(
      Effect.map((payload) => {
        const encoded = base64UrlEncode(payload);
        return `${encoded}.${signPayload(encoded, signingSecret)}`;
      }),
      Effect.mapError(
        (cause) => new SessionCredentialError({ message: "Failed to encode claims", cause }),
      ),
    );
  const issue: SessionCredentialServiceShape["issue"] = (input) =>
    Effect.gen(function* () {
      // Only internally issued owner bearers can carry a launch default.
      // Browser cookies and public CLI issuance must not manufacture it from a
      // client label, subject, current selection, or remembered account.
      const managementLaunchContext = input?.managementLaunchContext;
      if (
        managementLaunchContext !== undefined &&
        (input?.role !== "owner" || input?.method !== "bearer-session-token")
      ) {
        return yield* new SessionCredentialError({
          message: "Management launch context requires an owner bearer session.",
        });
      }
      const boundedLaunchContext =
        managementLaunchContext === undefined
          ? undefined
          : yield* decodeManagementLaunchContext(managementLaunchContext).pipe(
              Effect.mapError(
                () => new SessionCredentialError({ message: "Invalid management launch context." }),
              ),
            );
      const sessionId = AuthSessionId.make(crypto.randomUUID());
      const issuedAt = yield* DateTime.now;
      const expiresAt = DateTime.add(issuedAt, {
        milliseconds: Duration.toMillis(input?.ttl ?? DEFAULT_SESSION_TTL),
      });
      const claims: SessionClaims = {
        v: 1,
        kind: "session",
        sid: sessionId,
        sub: input?.subject ?? "browser",
        role: input?.role ?? "client",
        method: input?.method ?? "browser-session-cookie",
        iat: issuedAt.epochMilliseconds,
        exp: expiresAt.epochMilliseconds,
        ...(boundedLaunchContext ? { managementLaunchContext: boundedLaunchContext } : {}),
      };

      const token = yield* signSession(claims);
      const client = input?.client ?? createDefaultClientMetadata();
      yield* authSessions.create({
        sessionId,
        subject: claims.sub,
        role: claims.role,
        method: claims.method,
        renewable:
          input?.renewable === true &&
          claims.method === "bearer-session-token" &&
          managementLaunchContext === undefined,
        client: {
          label: client.label ?? null,
          ipAddress: client.ipAddress ?? null,
          userAgent: client.userAgent ?? null,
          deviceType: client.deviceType,
          os: client.os ?? null,
          browser: client.browser ?? null,
        },
        issuedAt,
        expiresAt,
      });
      yield* emitUpsert(
        toAuthClientSession({
          sessionId,
          subject: claims.sub,
          role: claims.role,
          method: claims.method,
          client,
          issuedAt,
          expiresAt,
          lastConnectedAt: null,
          connected: false,
        }),
      );

      return {
        sessionId,
        token,
        method: claims.method,
        client,
        expiresAt: expiresAt,
        role: claims.role,
      } satisfies IssuedSession;
    }).pipe(Effect.mapError(toSessionCredentialError("Failed to issue session credential.")));

  const verify: SessionCredentialServiceShape["verify"] = (token) =>
    Effect.gen(function* () {
      const [encodedPayload, signature] = token.split(".");
      if (!encodedPayload || !signature) {
        return yield* new SessionCredentialError({
          message: "Malformed session token.",
        });
      }

      const expectedSignature = signPayload(encodedPayload, signingSecret);
      if (!timingSafeEqualBase64Url(signature, expectedSignature)) {
        return yield* new SessionCredentialError({
          message: "Invalid session token signature.",
        });
      }

      const claims = yield* decodeSessionClaims(base64UrlDecodeUtf8(encodedPayload)).pipe(
        Effect.mapError(
          (cause) =>
            new SessionCredentialError({
              message: "Invalid session token payload.",
              cause,
            }),
        ),
      );
      if (
        claims.managementLaunchContext !== undefined &&
        (claims.role !== "owner" || claims.method !== "bearer-session-token")
      ) {
        return yield* new SessionCredentialError({
          message: "Invalid management launch credential.",
        });
      }

      const now = yield* Clock.currentTimeMillis;
      if (claims.exp <= now) {
        return yield* new SessionCredentialError({
          message: "Session token expired.",
        });
      }

      const row = yield* authSessions.getById({ sessionId: claims.sid });
      if (Option.isNone(row)) {
        return yield* new SessionCredentialError({
          message: "Unknown session token.",
        });
      }
      if (row.value.revokedAt !== null) {
        return yield* new SessionCredentialError({
          message: "Session token revoked.",
        });
      }
      if (row.value.expiresAt.epochMilliseconds < claims.exp) {
        return yield* new SessionCredentialError({
          message: "Session credential exceeds the persisted expiry.",
        });
      }
      if (claims.managementLaunchContext !== undefined && row.value.role !== "owner") {
        return yield* new SessionCredentialError({
          message: "Invalid management launch credential.",
        });
      }

      const expiresAt = DateTime.make(claims.exp);
      if (Option.isNone(expiresAt)) {
        return yield* new SessionCredentialError({
          message: "Invalid `exp` claim",
        });
      }

      return {
        sessionId: claims.sid,
        token,
        method: claims.method,
        client: toClientMetadata(row.value.client),
        expiresAt: expiresAt.value,
        subject: claims.sub,
        role: row.value.role,
        ...(row.value.renewable && !claims.managementLaunchContext
          ? { renewable: true as const }
          : {}),
        ...(claims.managementLaunchContext
          ? { managementLaunchContext: claims.managementLaunchContext }
          : {}),
      } satisfies VerifiedSession;
    }).pipe(
      Effect.mapError((cause) =>
        cause instanceof SessionCredentialError
          ? cause
          : new SessionCredentialError({
              message: "Failed to verify session credential.",
              cause,
            }),
      ),
    );

  const renew: SessionCredentialServiceShape["renew"] = (session) =>
    Effect.gen(function* () {
      if (
        !session.renewable ||
        session.method !== "bearer-session-token" ||
        session.managementLaunchContext ||
        !session.expiresAt
      ) {
        return null;
      }
      const now = yield* DateTime.now;
      const remaining = session.expiresAt.epochMilliseconds - now.epochMilliseconds;
      if (remaining <= 0 || remaining > SESSION_RENEWAL_WINDOW_MS) return null;

      const updated = yield* authSessions.renew({
        sessionId: session.sessionId,
        credentialExpiresAt: DateTime.toUtc(session.expiresAt),
        renewedExpiresAt: DateTime.add(now, {
          milliseconds: Duration.toMillis(DEFAULT_SESSION_TTL),
        }),
        now,
      });
      if (Option.isNone(updated)) return null;

      const { issuedAt, expiresAt, role } = updated.value;
      const token = yield* signSession({
        v: 1,
        kind: "session",
        sid: session.sessionId,
        sub: session.subject,
        role,
        method: session.method,
        iat: issuedAt.epochMilliseconds,
        exp: expiresAt.epochMilliseconds,
      });
      const active = yield* loadActiveSession(session.sessionId);
      if (Option.isNone(active)) return null;
      yield* emitUpsert(active.value);
      return { ...session, role, token, expiresAt } satisfies IssuedSession;
    }).pipe(
      Effect.mapError(toSessionCredentialError("Failed to renew session credential.")),
      withSessionAdmission,
    );

  const encodeWsClaims = Schema.encodeEffect(Schema.fromJsonString(WebSocketClaims));
  const issueWebSocketToken: SessionCredentialServiceShape["issueWebSocketToken"] = (
    sessionId,
    input,
  ) =>
    Effect.gen(function* () {
      const issuedAt = yield* DateTime.now;
      const expiresAt = DateTime.add(issuedAt, {
        milliseconds: Duration.toMillis(input?.ttl ?? DEFAULT_WEBSOCKET_TOKEN_TTL),
      });
      const claims: WebSocketClaims = {
        v: 1,
        kind: "websocket",
        sid: sessionId,
        iat: issuedAt.epochMilliseconds,
        exp: expiresAt.epochMilliseconds,
        ...(input?.sessionExpiresAt
          ? { sessionExp: input.sessionExpiresAt.epochMilliseconds }
          : {}),
      };
      const encodedPayload = yield* encodeWsClaims(claims).pipe(
        Effect.map(base64UrlEncode),
        Effect.mapError(
          (cause) => new SessionCredentialError({ message: "Failed to encode claims", cause }),
        ),
      );
      const signature = signPayload(encodedPayload, signingSecret);
      return {
        token: `${encodedPayload}.${signature}`,
        expiresAt,
      };
    }).pipe(Effect.mapError(toSessionCredentialError("Failed to issue websocket token.")));

  const verifyWebSocketToken: SessionCredentialServiceShape["verifyWebSocketToken"] = (token) =>
    Effect.gen(function* () {
      const [encodedPayload, signature] = token.split(".");
      if (!encodedPayload || !signature) {
        return yield* new SessionCredentialError({
          message: "Malformed websocket token.",
        });
      }

      const expectedSignature = signPayload(encodedPayload, signingSecret);
      if (!timingSafeEqualBase64Url(signature, expectedSignature)) {
        return yield* new SessionCredentialError({
          message: "Invalid websocket token signature.",
        });
      }

      const claims = yield* decodeWebSocketClaims(base64UrlDecodeUtf8(encodedPayload)).pipe(
        Effect.mapError(
          (cause) =>
            new SessionCredentialError({
              message: "Invalid websocket token payload.",
              cause,
            }),
        ),
      );

      const now = yield* Clock.currentTimeMillis;
      if (claims.exp <= now) {
        return yield* new SessionCredentialError({
          message: "Websocket token expired.",
        });
      }

      const row = yield* authSessions.getById({ sessionId: claims.sid });
      if (Option.isNone(row)) {
        return yield* new SessionCredentialError({
          message: "Unknown websocket session.",
        });
      }
      const sessionExpiresAt = Math.min(
        row.value.expiresAt.epochMilliseconds,
        claims.sessionExp ??
          (row.value.renewable ? claims.exp : row.value.expiresAt.epochMilliseconds),
      );
      if (sessionExpiresAt <= now) {
        return yield* new SessionCredentialError({
          message: "Websocket session expired.",
        });
      }
      if (row.value.revokedAt !== null) {
        return yield* new SessionCredentialError({
          message: "Websocket session revoked.",
        });
      }

      return {
        sessionId: row.value.sessionId,
        token,
        method: row.value.method,
        client: toClientMetadata(row.value.client),
        expiresAt: DateTime.makeUnsafe(sessionExpiresAt),
        subject: row.value.subject,
        role: row.value.role,
      } satisfies VerifiedSession;
    }).pipe(
      Effect.mapError((cause) =>
        cause instanceof SessionCredentialError
          ? cause
          : new SessionCredentialError({
              message: "Failed to verify websocket token.",
              cause,
            }),
      ),
    );

  const validateActiveSession: SessionCredentialServiceShape["validateActiveSession"] = (
    identity,
  ) =>
    Effect.gen(function* () {
      // The upgrade snapshot is not continuing authority: a retained socket
      // must not outlive revocation, expiry, or replacement of its parent row.
      // Check the clock after the read so database latency cannot admit a row
      // that has already expired. No cached list or connection counter is proof.
      const row = yield* authSessions.getById({ sessionId: identity.sessionId });
      const now = yield* Clock.currentTimeMillis;
      if (
        Option.isNone(row) ||
        row.value.sessionId !== identity.sessionId ||
        row.value.revokedAt !== null ||
        row.value.expiresAt.epochMilliseconds <= now ||
        row.value.subject !== identity.subject ||
        row.value.method !== identity.method ||
        row.value.role !== identity.role ||
        identity.expiresAt === undefined ||
        identity.expiresAt.epochMilliseconds <= now ||
        row.value.expiresAt.epochMilliseconds < identity.expiresAt.epochMilliseconds ||
        (!row.value.renewable &&
          row.value.expiresAt.epochMilliseconds !== identity.expiresAt.epochMilliseconds)
      ) {
        return yield* new SessionCredentialError({
          message: "The authenticated session is no longer active.",
        });
      }
    }).pipe(
      // SQL failures can contain private stored values. This admission method
      // deliberately exposes neither the row nor an underlying error cause.
      Effect.mapError(
        () =>
          new SessionCredentialError({
            message: "The authenticated session is no longer active.",
          }),
      ),
    );

  const listActive: SessionCredentialServiceShape["listActive"] = () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const connectedSessions = yield* Ref.get(connectedSessionsRef);
      const rows = yield* authSessions.listActive({ now });

      return rows.map((row) =>
        toAuthClientSession({
          sessionId: row.sessionId,
          subject: row.subject,
          role: row.role,
          method: row.method,
          client: toClientMetadata(row.client),
          issuedAt: row.issuedAt,
          expiresAt: row.expiresAt,
          lastConnectedAt: row.lastConnectedAt,
          connected: connectedSessions.has(row.sessionId),
        }),
      );
    }).pipe(Effect.mapError(toSessionCredentialError("Failed to list active sessions.")));

  const revoke: SessionCredentialServiceShape["revoke"] = (sessionId) =>
    Effect.gen(function* () {
      const revokedAt = yield* DateTime.now;
      const revoked = yield* authSessions.revoke({
        sessionId,
        revokedAt,
      });
      if (revoked) {
        yield* Ref.update(connectedSessionsRef, (current) => {
          const next = new Map(current);
          next.delete(sessionId);
          return next;
        });
        yield* emitRemoved(sessionId);
      }
      return revoked;
    }).pipe(
      Effect.mapError(toSessionCredentialError("Failed to revoke session.")),
      Effect.uninterruptible,
      withSessionAdmission,
    );

  const revokeAllExcept: SessionCredentialServiceShape["revokeAllExcept"] = (sessionId) =>
    Effect.gen(function* () {
      const revokedAt = yield* DateTime.now;
      const revokedSessionIds = yield* authSessions.revokeAllExcept({
        currentSessionId: sessionId,
        revokedAt,
      });
      if (revokedSessionIds.length > 0) {
        yield* Ref.update(connectedSessionsRef, (current) => {
          const next = new Map(current);
          for (const revokedSessionId of revokedSessionIds) {
            next.delete(revokedSessionId);
          }
          return next;
        });
        yield* Effect.forEach(
          revokedSessionIds,
          (revokedSessionId) => emitRemoved(revokedSessionId),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
      }
      return revokedSessionIds.length;
    }).pipe(
      Effect.mapError(toSessionCredentialError("Failed to revoke other sessions.")),
      Effect.uninterruptible,
      withSessionAdmission,
    );

  const updateRole: SessionCredentialServiceShape["updateRole"] = (sessionId, role) =>
    Effect.gen(function* () {
      const before = yield* authSessions.getById({ sessionId });
      const now = yield* DateTime.now;
      if (
        Option.isNone(before) ||
        before.value.revokedAt !== null ||
        before.value.expiresAt.epochMilliseconds <= now.epochMilliseconds
      ) {
        return Option.none<AuthClientSession>();
      }
      if (
        before.value.subject === "cafe-mcp-local-bridge" ||
        before.value.subject.startsWith("provider:")
      ) {
        return yield* new SessionCredentialError({
          message: "Protected internal session roles cannot be changed.",
          reason: "protected-session",
        });
      }
      if (before.value.role === role) {
        return yield* loadActiveSession(sessionId);
      }
      const updated = yield* authSessions.updateRole({
        sessionId,
        role,
        now,
      });
      if (!updated) {
        return Option.none<AuthClientSession>();
      }
      const active = yield* loadActiveSession(sessionId);
      if (Option.isSome(active)) {
        yield* emitUpsert(active.value);
      }
      return active;
    }).pipe(
      Effect.mapError((cause) =>
        cause instanceof SessionCredentialError
          ? cause
          : toSessionCredentialError("Failed to update session role.")(cause),
      ),
      Effect.uninterruptible,
      withSessionAdmission,
    );

  const service: SessionCredentialServiceShape = {
    cookieName,
    httpsCookieName,
    issue,
    verify,
    renew,
    issueWebSocketToken,
    verifyWebSocketToken,
    validateActiveSession,
    listActive,
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
    revoke,
    revokeAllExcept,
    updateRole,
    markConnected,
    markDisconnected,
  } satisfies SessionCredentialServiceShape;
  const uninstallProviderIssuer = installProviderMcpCredentialIssuer(service);
  yield* Effect.addFinalizer(() => Effect.sync(uninstallProviderIssuer));
  return service;
});

export const SessionCredentialServiceLive = Layer.effect(
  SessionCredentialService,
  makeSessionCredentialService,
).pipe(Layer.provideMerge(AuthSessionRepositoryLive));
