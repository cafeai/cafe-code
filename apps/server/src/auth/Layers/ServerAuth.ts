import {
  type AuthBearerBootstrapResult,
  type AuthClientMetadata,
  type AuthClientSession,
  type AuthBootstrapResult,
  type AuthPasswordBootstrapInput,
  type AuthPairingCredentialResult,
  type AuthSessionState,
  type AuthUpdateClientSessionRoleResult,
  type AuthWebSocketTokenResult,
  type ServerAuthDescriptor,
} from "@cafecode/contracts/auth";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";

import { isHttpsProxyRequest, trustedProxyHost } from "../../httpTransport.ts";
import { buildServerPairingUrl } from "../../authPairingUrl.ts";
import { AuthControlPlane, AuthControlPlaneError } from "../Services/AuthControlPlane.ts";
import { AdminPasswordService } from "../Services/AdminPasswordService.ts";
import { ServerAuthPolicyLive } from "./ServerAuthPolicy.ts";
import { BootstrapCredentialService } from "../Services/BootstrapCredentialService.ts";
import { BootstrapCredentialError } from "../Services/BootstrapCredentialService.ts";
import { ServerAuthPolicy } from "../Services/ServerAuthPolicy.ts";
import {
  ServerAuth,
  type AuthenticatedSession,
  AuthError,
  type ServerAuthShape,
} from "../Services/ServerAuth.ts";
import {
  SessionCredentialError,
  SessionCredentialService,
} from "../Services/SessionCredentialService.ts";
import { AuthControlPlaneLive, AuthCoreLive } from "./AuthControlPlane.ts";
import { TwoFactorService } from "../Services/TwoFactorService.ts";
import { RelayRequestContext, validateRelayRequestSession } from "../../relay/requestContext.ts";

type BootstrapExchangeResult = {
  readonly response: AuthBootstrapResult;
  readonly sessionToken: string;
};

const AUTHORIZATION_PREFIX = "Bearer ";
const WEBSOCKET_TOKEN_QUERY_PARAM = "wsToken";
const PASSWORD_FAILURE_WINDOW_MS = 5 * 60 * 1000;
const PASSWORD_FAILURE_LIMIT = 5;
const MAX_IN_FLIGHT_PASSWORD_VERIFICATIONS_PER_CLIENT = 1;
const MAX_GLOBAL_IN_FLIGHT_PASSWORD_VERIFICATIONS = 4;
const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

interface PasswordThrottleEntry {
  readonly count: number;
  readonly resetAt: number;
  readonly inFlight: number;
}

interface PasswordThrottleState {
  readonly globalInFlight: number;
  readonly clients: ReadonlyMap<string, PasswordThrottleEntry>;
}

interface PasswordAttemptReservation {
  readonly key: string;
  readonly resetAt: number;
}

function parseExactHttpOrigin(rawOrigin: string): string | null {
  const trimmed = rawOrigin.trim();
  if (!/^https?:\/\/[^/?#]+$/iu.test(trimmed)) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.pathname !== "/" ||
      url.search.length > 0 ||
      url.hash.length > 0
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function validateCookieRequestOrigin(
  request: HttpServerRequest.HttpServerRequest,
  viaHttpsProxy: boolean,
  failureMessage: string,
): Effect.Effect<void, AuthError> {
  const secFetchSite = request.headers["sec-fetch-site"]?.trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    return Effect.fail(new AuthError({ message: failureMessage, status: 403 }));
  }

  const rawOrigin = request.headers["origin"];
  if (rawOrigin === undefined) {
    return Effect.void;
  }

  const origin = parseExactHttpOrigin(rawOrigin);
  const rawHost = viaHttpsProxy
    ? (trustedProxyHost(request) ?? request.headers["host"])
    : request.headers["host"];
  const expectedOrigin =
    typeof rawHost === "string" && rawHost.trim().length > 0
      ? parseExactHttpOrigin(`${viaHttpsProxy ? "https:" : "http:"}//${rawHost.trim()}`)
      : null;

  if (!origin || !expectedOrigin || origin !== expectedOrigin) {
    return Effect.fail(new AuthError({ message: failureMessage, status: 403 }));
  }

  return Effect.void;
}

function passwordThrottleKey(metadata: AuthClientMetadata): string {
  return metadata.ipAddress ?? metadata.userAgent ?? "unknown-client";
}

export function toBootstrapExchangeAuthError(cause: BootstrapCredentialError): AuthError {
  if (cause.status === 500) {
    return new AuthError({
      message: "Failed to validate bootstrap credential.",
      status: 500,
      cause,
    });
  }

  return new AuthError({
    message: "Invalid bootstrap credential.",
    status: 401,
    cause,
  });
}

function parseBearerToken(request: HttpServerRequest.HttpServerRequest): string | null {
  const header = request.headers["authorization"];
  if (typeof header !== "string" || !header.startsWith(AUTHORIZATION_PREFIX)) {
    return null;
  }
  const token = header.slice(AUTHORIZATION_PREFIX.length).trim();
  return token.length > 0 ? token : null;
}

export const makeServerAuth = Effect.gen(function* () {
  const policy = yield* ServerAuthPolicy;
  const bootstrapCredentials = yield* BootstrapCredentialService;
  const adminPassword = yield* AdminPasswordService;
  const authControlPlane = yield* AuthControlPlane;
  const sessions = yield* SessionCredentialService;
  const twoFactor = yield* TwoFactorService;
  const baseDescriptor = yield* policy.getDescriptor();
  const passwordThrottleRef = yield* Ref.make<PasswordThrottleState>({
    globalInFlight: 0,
    clients: new Map(),
  });

  const getDescriptor = (): Effect.Effect<ServerAuthDescriptor> =>
    adminPassword.isConfigured.pipe(
      Effect.map((passwordConfigured) => {
        if (!passwordConfigured || baseDescriptor.bootstrapMethods.includes("password")) {
          return baseDescriptor;
        }

        return {
          ...baseDescriptor,
          bootstrapMethods: [...baseDescriptor.bootstrapMethods, "password"],
        } satisfies ServerAuthDescriptor;
      }),
      Effect.catch(() => Effect.succeed(baseDescriptor)),
      Effect.flatMap((descriptor) =>
        twoFactor.status.pipe(
          Effect.map(({ enabled }) => ({ ...descriptor, twoFactorRequired: enabled })),
          // An unreadable store must not advertise that 2FA is disabled.
          Effect.catch(() => Effect.succeed({ ...descriptor, twoFactorRequired: true })),
        ),
      ),
    );

  const issuePasswordSession = (
    method: "browser-session-cookie" | "bearer-session-token",
    requestMetadata: AuthPasswordBootstrapInput,
    clientMetadata: Parameters<ServerAuthShape["exchangePasswordCredential"]>[1],
  ) =>
    sessions.issue({
      method,
      subject: requestMetadata.username
        ? `admin-password:${requestMetadata.username}`
        : "admin-password",
      role: "owner",
      renewable: method === "bearer-session-token" && requestMetadata.rememberDevice === true,
      client: {
        ...clientMetadata,
        ...(requestMetadata.username ? { label: requestMetadata.username } : {}),
      },
    });

  const acquirePasswordAttempt = (
    metadata: Parameters<ServerAuthShape["exchangePasswordCredential"]>[1],
  ): Effect.Effect<PasswordAttemptReservation, AuthError> =>
    Effect.gen(function* () {
      const key = passwordThrottleKey(metadata);
      const now = yield* Clock.currentTimeMillis;
      const reservation = yield* Ref.modify(passwordThrottleRef, (state) => {
        const existing = state.clients.get(key);
        const existingInFlight = existing?.inFlight ?? 0;
        const activeWindow = existing !== undefined && existing.resetAt > now;
        const activeCount = activeWindow ? existing.count : 0;
        if (
          activeCount >= PASSWORD_FAILURE_LIMIT ||
          existingInFlight >= MAX_IN_FLIGHT_PASSWORD_VERIFICATIONS_PER_CLIENT ||
          state.globalInFlight >= MAX_GLOBAL_IN_FLIGHT_PASSWORD_VERIFICATIONS
        ) {
          return [null, state] as const;
        }

        const resetAt = activeWindow ? existing.resetAt : now + PASSWORD_FAILURE_WINDOW_MS;
        const nextClients = new Map<string, PasswordThrottleEntry>();
        for (const [entryKey, entry] of state.clients) {
          if (entryKey === key || entry.inFlight > 0 || entry.resetAt > now) {
            nextClients.set(entryKey, entry);
          }
        }
        nextClients.set(key, {
          count: activeCount + 1,
          resetAt,
          inFlight: existingInFlight + 1,
        });
        return [
          { key, resetAt } satisfies PasswordAttemptReservation,
          {
            globalInFlight: state.globalInFlight + 1,
            clients: nextClients,
          },
        ] as const;
      });
      if (reservation === null) {
        return yield* new AuthError({
          message: "Too many password attempts. Try again later.",
          status: 401,
        });
      }
      return reservation;
    });

  const releasePasswordAttempt = (
    reservation: PasswordAttemptReservation,
    options: { readonly refundAttempt: boolean },
  ) =>
    Ref.update(passwordThrottleRef, (state) => {
      const nextGlobalInFlight = Math.max(0, state.globalInFlight - 1);
      const existing = state.clients.get(reservation.key);
      if (existing === undefined) {
        return {
          globalInFlight: nextGlobalInFlight,
          clients: state.clients,
        };
      }
      const nextInFlight = Math.max(0, existing.inFlight - 1);
      const nextCount =
        options.refundAttempt && existing.resetAt === reservation.resetAt
          ? Math.max(0, existing.count - 1)
          : existing.count;
      const nextClients = new Map(state.clients);
      if (nextCount === 0 && nextInFlight === 0) {
        nextClients.delete(reservation.key);
      } else {
        nextClients.set(reservation.key, {
          count: nextCount,
          resetAt: existing.resetAt,
          inFlight: nextInFlight,
        });
      }
      return {
        globalInFlight: nextGlobalInFlight,
        clients: nextClients,
      };
    });

  const clearPasswordFailures = (
    metadata: Parameters<ServerAuthShape["exchangePasswordCredential"]>[1],
  ) =>
    Ref.update(passwordThrottleRef, (state) => {
      const key = passwordThrottleKey(metadata);
      const existing = state.clients.get(key);
      if (existing === undefined) {
        return state;
      }
      const nextClients = new Map(state.clients);
      if (existing.inFlight === 0) {
        nextClients.delete(key);
      } else {
        nextClients.set(key, {
          count: existing.inFlight,
          resetAt: existing.resetAt,
          inFlight: existing.inFlight,
        });
      }
      return {
        ...state,
        clients: nextClients,
      };
    });

  // Reserve the client's attempt budget and concurrency slot atomically before
  // scrypt starts. Interrupted or 500 verifications always release the concurrency
  // slot while keeping the attempt counted so neither becomes a free guess.
  const verifyPasswordCredential = (
    input: AuthPasswordBootstrapInput,
    requestMetadata: Parameters<ServerAuthShape["exchangePasswordCredential"]>[1],
  ) =>
    Effect.gen(function* () {
      const verified = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const reservation = yield* acquirePasswordAttempt(requestMetadata);
          return yield* restore(
            adminPassword.verifyPassword(input.password).pipe(
              Effect.mapError(
                (cause) =>
                  new AuthError({
                    message: "Failed to validate password credential.",
                    status: cause.status === 500 ? 500 : 401,
                    cause,
                  }),
              ),
            ),
          ).pipe(
            Effect.onExit((exit) =>
              releasePasswordAttempt(reservation, {
                refundAttempt: Exit.isSuccess(exit) && exit.value === true,
              }),
            ),
          );
        }),
      );
      if (!verified) {
        return yield* new AuthError({
          message: "Invalid password credential.",
          status: 401,
        });
      }

      yield* twoFactor.verify(input.secondFactor);
      yield* clearPasswordFailures(requestMetadata);
    });

  const authenticateToken = (token: string): Effect.Effect<AuthenticatedSession, AuthError> =>
    sessions.verify(token).pipe(
      Effect.tapError((cause: SessionCredentialError) =>
        Effect.logWarning("Rejected authenticated session credential.").pipe(
          Effect.annotateLogs({
            reason: cause.message,
          }),
        ),
      ),
      Effect.map((session) => ({
        sessionId: session.sessionId,
        subject: session.subject,
        method: session.method,
        role: session.role,
        ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
        ...(session.renewable ? { renewable: true as const } : {}),
        ...(session.managementLaunchContext
          ? { managementLaunchContext: session.managementLaunchContext }
          : {}),
      })),
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Unauthorized request.",
            status: 401,
            cause,
          }),
      ),
    );

  const authenticateRequestWithPolicy = (
    request: HttpServerRequest.HttpServerRequest,
    options: { readonly bearerOnly?: boolean } | undefined,
    policyOptions: {
      readonly enforceCookieOrigin: boolean;
      readonly originFailureMessage: string;
    },
  ): Effect.Effect<AuthenticatedSession, AuthError> =>
    Effect.gen(function* () {
      const viaHttpsProxy = isHttpsProxyRequest(request);
      const cookieToken =
        viaHttpsProxy && sessions.httpsCookieName
          ? request.cookies[sessions.httpsCookieName]
          : request.cookies[sessions.cookieName];
      const bearerToken = parseBearerToken(request);
      // Management MCP authenticates the actual supplied bearer. A valid browser
      // cookie must neither rescue an invalid bearer nor substitute its identity.
      // Every ordinary HTTP/WebSocket caller retains cookie-first behavior.
      const isCookieAuthenticated = !options?.bearerOnly && cookieToken !== undefined;
      const credential = options?.bearerOnly ? bearerToken : (cookieToken ?? bearerToken);
      if (!credential) {
        return yield* new AuthError({
          message: "Authentication required.",
          status: 401,
        });
      }
      if (isCookieAuthenticated && policyOptions.enforceCookieOrigin) {
        const relay = yield* Effect.serviceOption(RelayRequestContext);
        if (Option.isNone(relay)) {
          yield* validateCookieRequestOrigin(
            request,
            viaHttpsProxy,
            policyOptions.originFailureMessage,
          );
        }
      }
      return yield* authenticateToken(credential).pipe(Effect.flatMap(validateRelayRequestSession));
    });

  const authenticateRequest: ServerAuthShape["authenticateHttpRequest"] = (request, options) =>
    authenticateRequestWithPolicy(request, options, {
      enforceCookieOrigin: !SAFE_HTTP_METHODS.has((request.method ?? "GET").toUpperCase()),
      originFailureMessage: "Cross-origin cookie request rejected.",
    });

  const getSessionState: ServerAuthShape["getSessionState"] = (request) =>
    getDescriptor().pipe(
      Effect.flatMap((descriptor) =>
        authenticateRequest(request).pipe(
          Effect.map(
            (session) =>
              ({
                authenticated: true,
                auth: descriptor,
                role: session.role,
                sessionMethod: session.method,
                ...(session.expiresAt ? { expiresAt: DateTime.toUtc(session.expiresAt) } : {}),
                ...(session.renewable ? { renewable: true } : {}),
              }) satisfies AuthSessionState,
          ),
          Effect.catchTag("AuthError", () =>
            Effect.succeed({
              authenticated: false,
              auth: descriptor,
            } satisfies AuthSessionState),
          ),
        ),
      ),
    );

  // Check the first factor without consuming it. An absent/incorrect OTP must
  // not burn a one-time pairing link. The original atomic consume still fences
  // revocation, expiry and competing use before issuing any real session.
  const verifyAndConsumeBootstrap = (credential: string, secondFactor?: string) =>
    Effect.gen(function* () {
      const grant = yield* bootstrapCredentials
        .inspect(credential)
        .pipe(Effect.mapError(toBootstrapExchangeAuthError));
      // Only the exact short-lived native capability is exempt, never an IP,
      // forwarded header, subject label or client-selected auth method.
      if (grant.method !== "desktop-bootstrap") yield* twoFactor.verify(secondFactor);
      return yield* bootstrapCredentials
        .consume(credential)
        .pipe(Effect.mapError(toBootstrapExchangeAuthError));
    });

  const exchangeBootstrapCredential: ServerAuthShape["exchangeBootstrapCredential"] = (
    credential,
    requestMetadata,
    secondFactor,
  ) =>
    verifyAndConsumeBootstrap(credential, secondFactor).pipe(
      Effect.flatMap((grant) =>
        sessions
          .issue({
            method: "browser-session-cookie",
            subject: grant.subject,
            role: grant.role,
            client: {
              ...requestMetadata,
              ...(grant.label ? { label: grant.label } : {}),
            },
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new AuthError({
                  message: "Failed to issue authenticated session.",
                  cause,
                }),
            ),
          ),
      ),
      Effect.map(
        (session) =>
          ({
            response: {
              authenticated: true,
              role: session.role,
              sessionMethod: session.method,
              expiresAt: DateTime.toUtc(session.expiresAt),
            } satisfies AuthBootstrapResult,
            sessionToken: session.token,
          }) satisfies BootstrapExchangeResult,
      ),
    );

  const exchangeBootstrapCredentialForBearerSession: ServerAuthShape["exchangeBootstrapCredentialForBearerSession"] =
    (credential, requestMetadata, secondFactor, rememberDevice) =>
      verifyAndConsumeBootstrap(credential, secondFactor).pipe(
        Effect.flatMap((grant) =>
          sessions
            .issue({
              method: "bearer-session-token",
              renewable: rememberDevice === true && grant.method === "one-time-token",
              subject: grant.subject,
              role: grant.role,
              client: {
                ...requestMetadata,
                ...(grant.label ? { label: grant.label } : {}),
              },
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new AuthError({
                    message: "Failed to issue authenticated session.",
                    cause,
                  }),
              ),
            ),
        ),
        Effect.map(
          (session) =>
            ({
              authenticated: true,
              role: session.role,
              sessionMethod: "bearer-session-token",
              expiresAt: DateTime.toUtc(session.expiresAt),
              sessionToken: session.token,
            }) satisfies AuthBearerBootstrapResult,
        ),
      );

  const exchangePasswordCredential: ServerAuthShape["exchangePasswordCredential"] = (
    input,
    requestMetadata,
  ) =>
    Effect.gen(function* () {
      yield* verifyPasswordCredential(input, requestMetadata);
      const session = yield* issuePasswordSession(
        "browser-session-cookie",
        input,
        requestMetadata,
      ).pipe(
        Effect.mapError(
          (cause) =>
            new AuthError({
              message: "Failed to issue authenticated session.",
              status: 500,
              cause,
            }),
        ),
      );

      return {
        response: {
          authenticated: true,
          role: session.role,
          sessionMethod: session.method,
          expiresAt: DateTime.toUtc(session.expiresAt),
        } satisfies AuthBootstrapResult,
        sessionToken: session.token,
      };
    });

  const exchangePasswordCredentialForBearerSession: ServerAuthShape["exchangePasswordCredentialForBearerSession"] =
    (input, requestMetadata) =>
      Effect.gen(function* () {
        yield* verifyPasswordCredential(input, requestMetadata);
        const session = yield* issuePasswordSession(
          "bearer-session-token",
          input,
          requestMetadata,
        ).pipe(
          Effect.mapError(
            (cause) =>
              new AuthError({
                message: "Failed to issue authenticated session.",
                status: 500,
                cause,
              }),
          ),
        );

        return {
          authenticated: true,
          role: session.role,
          sessionMethod: "bearer-session-token",
          expiresAt: DateTime.toUtc(session.expiresAt),
          sessionToken: session.token,
        } satisfies AuthBearerBootstrapResult;
      });

  const issuePairingCredential: ServerAuthShape["issuePairingCredential"] = (input) =>
    authControlPlane
      .createPairingLink({
        role: input?.role ?? "client",
        subject: input?.subject ?? (input?.role === "owner" ? "owner-bootstrap" : "one-time-token"),
        ...(input?.label ? { label: input.label } : {}),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new AuthError({
              message: "Failed to issue pairing credential.",
              cause,
            }),
        ),
        Effect.map(
          (issued) =>
            ({
              id: issued.id,
              credential: issued.credential,
              ...(issued.label ? { label: issued.label } : {}),
              expiresAt: issued.expiresAt,
            }) satisfies AuthPairingCredentialResult,
        ),
      );

  const listPairingLinks: ServerAuthShape["listPairingLinks"] = () =>
    authControlPlane
      .listPairingLinks({
        excludeSubjects: ["owner-bootstrap"],
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new AuthError({
              message: "Failed to load pairing links.",
              cause,
            }),
        ),
      );

  const revokePairingLink: ServerAuthShape["revokePairingLink"] = (id) =>
    authControlPlane.revokePairingLink(id).pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Failed to revoke pairing link.",
            cause,
          }),
      ),
    );

  const listClientSessions: ServerAuthShape["listClientSessions"] = (currentSessionId) =>
    authControlPlane.listSessions().pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Failed to load paired clients.",
            cause,
          }),
      ),
      Effect.map((clientSessions) =>
        clientSessions.map((clientSession): AuthClientSession => ({
          ...clientSession,
          current: clientSession.sessionId === currentSessionId,
        })),
      ),
    );

  const revokeClientSession: ServerAuthShape["revokeClientSession"] = (
    currentSessionId,
    targetSessionId,
  ) =>
    Effect.gen(function* () {
      if (currentSessionId === targetSessionId) {
        return yield* new AuthError({
          message: "Use revoke other clients to keep the current owner session active.",
          status: 403,
        });
      }
      return yield* authControlPlane.revokeSession(targetSessionId).pipe(
        Effect.mapError(
          (cause) =>
            new AuthError({
              message: "Failed to revoke client session.",
              cause,
            }),
        ),
      );
    });

  const revokeOtherClientSessions: ServerAuthShape["revokeOtherClientSessions"] = (
    currentSessionId,
  ) =>
    authControlPlane.revokeOtherSessionsExcept(currentSessionId).pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Failed to revoke other client sessions.",
            cause,
          }),
      ),
    );

  const updateClientSessionRole: ServerAuthShape["updateClientSessionRole"] = (
    currentSessionId,
    targetSessionId,
    role,
  ) =>
    Effect.gen(function* () {
      if (currentSessionId === targetSessionId) {
        return yield* new AuthError({
          message: "You cannot change the role of the current session.",
          status: 403,
        });
      }
      const updated = yield* authControlPlane.updateSessionRole(targetSessionId, role).pipe(
        Effect.mapError((cause) => {
          if (
            cause instanceof AuthControlPlaneError &&
            cause.cause instanceof SessionCredentialError &&
            cause.cause.reason === "protected-session"
          ) {
            return new AuthError({
              message: "Protected internal session roles cannot be changed.",
              status: 403,
              cause,
            });
          }
          return new AuthError({
            message: "Failed to update client session role.",
            cause,
          });
        }),
      );
      if (Option.isNone(updated)) {
        return { updated: false } satisfies AuthUpdateClientSessionRoleResult;
      }
      return {
        updated: true,
        clientSession: {
          ...updated.value,
          current: false,
        },
      } satisfies AuthUpdateClientSessionRoleResult;
    });

  const getAdminPasswordStatus: ServerAuthShape["getAdminPasswordStatus"] = () =>
    adminPassword.isConfigured.pipe(
      Effect.map((configured) => ({ configured })),
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Failed to inspect admin password configuration.",
            status: cause.status ?? 500,
            cause,
          }),
      ),
    );

  const setAdminPassword: ServerAuthShape["setAdminPassword"] = (input) =>
    adminPassword.setPassword(input.password).pipe(
      Effect.as({ configured: true }),
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: cause.message,
            status: cause.status ?? 500,
            cause,
          }),
      ),
    );

  const clearAdminPassword: ServerAuthShape["clearAdminPassword"] = () =>
    adminPassword.clearPassword.pipe(
      Effect.as({ configured: false }),
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Failed to clear admin password.",
            status: cause.status ?? 500,
            cause,
          }),
      ),
    );

  const issueStartupPairingUrl: ServerAuthShape["issueStartupPairingUrl"] = (baseUrl) =>
    issuePairingCredential({ role: "owner" }).pipe(
      Effect.map((issued) => buildServerPairingUrl(baseUrl, issued.credential)),
    );

  const issueWebSocketToken: ServerAuthShape["issueWebSocketToken"] = (session) =>
    sessions
      .issueWebSocketToken(
        session.sessionId,
        session.expiresAt ? { sessionExpiresAt: session.expiresAt } : undefined,
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new AuthError({
              message: "Failed to issue websocket token.",
              cause,
            }),
        ),
        Effect.map(
          (issued) =>
            ({
              token: issued.token,
              expiresAt: DateTime.toUtc(issued.expiresAt),
            }) satisfies AuthWebSocketTokenResult,
        ),
      );

  const renewSavedSession: ServerAuthShape["renewSavedSession"] = Effect.fnUntraced(
    function* (request) {
      const token = parseBearerToken(request);
      if (!token) {
        return yield* new AuthError({ message: "Authentication required.", status: 401 });
      }
      const session = yield* sessions
        .verify(token)
        .pipe(
          Effect.mapError(() => new AuthError({ message: "Unauthorized request.", status: 401 })),
        );
      yield* validateRelayRequestSession(session);
      const renewed = yield* sessions
        .renew(session)
        .pipe(
          Effect.mapError(() => new AuthError({ message: "Could not renew the saved sign-in." })),
        );
      return renewed
        ? ({
            authenticated: true,
            role: renewed.role,
            sessionMethod: "bearer-session-token",
            expiresAt: DateTime.toUtc(renewed.expiresAt),
            sessionToken: renewed.token,
          } satisfies AuthBearerBootstrapResult)
        : null;
    },
  );

  const authenticateWebSocketUpgrade: ServerAuthShape["authenticateWebSocketUpgrade"] = (request) =>
    Effect.gen(function* () {
      const requestUrl = HttpServerRequest.toURL(request);
      if (Option.isSome(requestUrl)) {
        const websocketToken = requestUrl.value.searchParams.get(WEBSOCKET_TOKEN_QUERY_PARAM);
        if (websocketToken && websocketToken.trim().length > 0) {
          return yield* sessions.verifyWebSocketToken(websocketToken).pipe(
            Effect.map((session) => ({
              sessionId: session.sessionId,
              subject: session.subject,
              method: session.method,
              role: session.role,
              ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
            })),
            Effect.mapError(
              (cause) =>
                new AuthError({
                  message: "Unauthorized request.",
                  status: 401,
                  cause,
                }),
            ),
          );
        }
      }

      return yield* authenticateRequestWithPolicy(request, undefined, {
        enforceCookieOrigin: true,
        originFailureMessage: "Cross-origin WebSocket upgrade rejected.",
      });
    }).pipe(Effect.flatMap(validateRelayRequestSession));

  return {
    getDescriptor,
    getSessionState,
    exchangeBootstrapCredential,
    exchangeBootstrapCredentialForBearerSession,
    exchangePasswordCredential,
    exchangePasswordCredentialForBearerSession,
    issuePairingCredential,
    listPairingLinks,
    revokePairingLink,
    listClientSessions,
    revokeClientSession,
    revokeOtherClientSessions,
    updateClientSessionRole,
    getAdminPasswordStatus,
    setAdminPassword,
    clearAdminPassword,
    authenticateHttpRequest: authenticateRequest,
    authenticateWebSocketUpgrade,
    issueWebSocketToken,
    renewSavedSession,
    issueStartupPairingUrl,
  } satisfies ServerAuthShape;
});

export const ServerAuthLive = Layer.effect(ServerAuth, makeServerAuth).pipe(
  Layer.provideMerge(AuthControlPlaneLive),
  Layer.provideMerge(AuthCoreLive),
  Layer.provideMerge(ServerAuthPolicyLive),
);
