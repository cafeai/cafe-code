import type {
  AuthAdminPasswordStatus,
  AuthBearerBootstrapResult,
  AuthBootstrapResult,
  AuthClientMetadata,
  AuthClientSession,
  AuthCreatePairingCredentialInput,
  AuthPasswordBootstrapInput,
  AuthPairingLink,
  AuthPairingCredentialResult,
  AuthSetAdminPasswordInput,
  AuthSessionId,
  AuthSessionState,
  AuthUpdateClientSessionRoleResult,
  ServerAuthDescriptor,
  ServerAuthSessionMethod,
  AuthWebSocketTokenResult,
} from "@cafecode/contracts/auth";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import type { SessionRole } from "./SessionCredentialService.ts";
import type { ManagementLaunchContext } from "../managementLaunchContext.ts";

export interface AuthenticatedSession {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly method: ServerAuthSessionMethod;
  readonly role: SessionRole;
  readonly expiresAt?: DateTime.DateTime;
  readonly renewable?: true;
  readonly managementLaunchContext?: ManagementLaunchContext;
}

export class AuthError extends Data.TaggedError("AuthError")<{
  readonly message: string;
  readonly status?: 400 | 401 | 403 | 429 | 500;
  readonly retryAfterSeconds?: number;
  readonly reason?: "two-factor-locked" | "two-factor-required" | "two-factor-invalid";
  readonly cause?: unknown;
}> {}

export interface ServerAuthShape {
  readonly getDescriptor: () => Effect.Effect<ServerAuthDescriptor>;
  readonly getSessionState: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<AuthSessionState, never>;
  readonly exchangeBootstrapCredential: (
    credential: string,
    requestMetadata: AuthClientMetadata,
    secondFactor?: string,
  ) => Effect.Effect<
    {
      readonly response: AuthBootstrapResult;
      readonly sessionToken: string;
    },
    AuthError
  >;
  readonly exchangeBootstrapCredentialForBearerSession: (
    credential: string,
    requestMetadata: AuthClientMetadata,
    secondFactor?: string,
    rememberDevice?: boolean,
  ) => Effect.Effect<AuthBearerBootstrapResult, AuthError>;
  readonly exchangePasswordCredential: (
    input: AuthPasswordBootstrapInput,
    requestMetadata: AuthClientMetadata,
  ) => Effect.Effect<
    {
      readonly response: AuthBootstrapResult;
      readonly sessionToken: string;
    },
    AuthError
  >;
  readonly exchangePasswordCredentialForBearerSession: (
    input: AuthPasswordBootstrapInput,
    requestMetadata: AuthClientMetadata,
  ) => Effect.Effect<AuthBearerBootstrapResult, AuthError>;
  readonly issuePairingCredential: (
    input?: AuthCreatePairingCredentialInput & {
      readonly role?: SessionRole;
      readonly subject?: string;
    },
  ) => Effect.Effect<AuthPairingCredentialResult, AuthError>;
  readonly listPairingLinks: () => Effect.Effect<ReadonlyArray<AuthPairingLink>, AuthError>;
  readonly revokePairingLink: (id: string) => Effect.Effect<boolean, AuthError>;
  readonly listClientSessions: (
    currentSessionId: AuthSessionId,
  ) => Effect.Effect<ReadonlyArray<AuthClientSession>, AuthError>;
  readonly revokeClientSession: (
    currentSessionId: AuthSessionId,
    targetSessionId: AuthSessionId,
  ) => Effect.Effect<boolean, AuthError>;
  readonly revokeOtherClientSessions: (
    currentSessionId: AuthSessionId,
  ) => Effect.Effect<number, AuthError>;
  readonly updateClientSessionRole: (
    currentSessionId: AuthSessionId,
    targetSessionId: AuthSessionId,
    role: SessionRole,
  ) => Effect.Effect<AuthUpdateClientSessionRoleResult, AuthError>;
  readonly getAdminPasswordStatus: () => Effect.Effect<AuthAdminPasswordStatus, AuthError>;
  readonly setAdminPassword: (
    input: AuthSetAdminPasswordInput,
  ) => Effect.Effect<AuthAdminPasswordStatus, AuthError>;
  readonly clearAdminPassword: () => Effect.Effect<AuthAdminPasswordStatus, AuthError>;
  readonly authenticateHttpRequest: (
    request: HttpServerRequest.HttpServerRequest,
    options?: { readonly bearerOnly?: boolean },
  ) => Effect.Effect<AuthenticatedSession, AuthError>;
  readonly authenticateWebSocketUpgrade: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<AuthenticatedSession, AuthError>;
  readonly issueWebSocketToken: (
    session: AuthenticatedSession,
  ) => Effect.Effect<AuthWebSocketTokenResult, AuthError>;
  readonly renewSavedSession: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<AuthBearerBootstrapResult | null, AuthError>;
  readonly issueStartupPairingUrl: (baseUrl: string) => Effect.Effect<string, AuthError>;
}

export class ServerAuth extends Context.Service<ServerAuth, ServerAuthShape>()(
  "cafecode/auth/Services/ServerAuth",
) {}
