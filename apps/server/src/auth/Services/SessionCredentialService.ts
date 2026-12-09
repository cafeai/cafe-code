import type * as AuthContracts from "@cafecode/contracts/auth";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Stream from "effect/Stream";
import type { ManagementLaunchContext } from "../managementLaunchContext.ts";

export type SessionRole = "owner" | "client";

export interface IssuedSession {
  readonly sessionId: AuthContracts.AuthSessionId;
  readonly token: string;
  readonly method: AuthContracts.ServerAuthSessionMethod;
  readonly client: AuthContracts.AuthClientMetadata;
  readonly expiresAt: DateTime.DateTime;
  readonly role: SessionRole;
}

export interface VerifiedSession {
  readonly sessionId: AuthContracts.AuthSessionId;
  readonly token: string;
  readonly method: AuthContracts.ServerAuthSessionMethod;
  readonly client: AuthContracts.AuthClientMetadata;
  readonly expiresAt?: DateTime.DateTime;
  readonly subject: string;
  readonly role: SessionRole;
  readonly renewable?: true;
  /** Signed internal provider launch intent; absent on ordinary/manual grants. */
  readonly managementLaunchContext?: ManagementLaunchContext;
}

export type SessionCredentialChange =
  | {
      readonly type: "clientUpserted";
      readonly clientSession: AuthContracts.AuthClientSession;
    }
  | {
      readonly type: "clientRemoved";
      readonly sessionId: AuthContracts.AuthSessionId;
    };

export class SessionCredentialError extends Data.TaggedError("SessionCredentialError")<{
  readonly message: string;
  readonly reason?: "protected-session";
  readonly cause?: unknown;
}> {}

export interface SessionCredentialServiceShape {
  readonly cookieName: string;
  readonly httpsCookieName: string | undefined;
  readonly issue: (input?: {
    readonly ttl?: Duration.Duration;
    readonly subject?: string;
    readonly method?: AuthContracts.ServerAuthSessionMethod;
    readonly role?: SessionRole;
    readonly client?: AuthContracts.AuthClientMetadata;
    readonly renewable?: boolean;
    // Deliberately absent from the public CLI/AuthControlPlane issuance input.
    readonly managementLaunchContext?: ManagementLaunchContext;
  }) => Effect.Effect<IssuedSession, SessionCredentialError>;
  readonly verify: (token: string) => Effect.Effect<VerifiedSession, SessionCredentialError>;
  readonly renew: (
    session: VerifiedSession,
  ) => Effect.Effect<IssuedSession | null, SessionCredentialError>;
  readonly issueWebSocketToken: (
    sessionId: AuthContracts.AuthSessionId,
    input?: {
      readonly ttl?: Duration.Duration;
      readonly sessionExpiresAt?: DateTime.DateTime;
    },
  ) => Effect.Effect<
    {
      readonly token: string;
      readonly expiresAt: DateTime.DateTime;
    },
    SessionCredentialError
  >;
  readonly verifyWebSocketToken: (
    token: string,
  ) => Effect.Effect<VerifiedSession, SessionCredentialError>;
  /**
   * Revalidate an already authenticated connection against its exact persisted
   * session. Upgrade credentials can expire separately, so sensitive reads use
   * the parent identity rather than replaying a short-lived WebSocket token.
   */
  readonly validateActiveSession: (
    identity: Pick<VerifiedSession, "sessionId" | "subject" | "method" | "role" | "expiresAt">,
  ) => Effect.Effect<void, SessionCredentialError>;
  readonly listActive: () => Effect.Effect<
    ReadonlyArray<AuthContracts.AuthClientSession>,
    SessionCredentialError
  >;
  readonly streamChanges: Stream.Stream<SessionCredentialChange>;
  readonly revoke: (
    sessionId: AuthContracts.AuthSessionId,
  ) => Effect.Effect<boolean, SessionCredentialError>;
  readonly revokeAllExcept: (
    sessionId: AuthContracts.AuthSessionId,
  ) => Effect.Effect<number, SessionCredentialError>;
  readonly updateRole: (
    sessionId: AuthContracts.AuthSessionId,
    role: SessionRole,
  ) => Effect.Effect<Option.Option<AuthContracts.AuthClientSession>, SessionCredentialError>;
  readonly markConnected: (sessionId: AuthContracts.AuthSessionId) => Effect.Effect<void, never>;
  readonly markDisconnected: (sessionId: AuthContracts.AuthSessionId) => Effect.Effect<void, never>;
}

export class SessionCredentialService extends Context.Service<
  SessionCredentialService,
  SessionCredentialServiceShape
>()("cafecode/auth/Services/SessionCredentialService") {}
