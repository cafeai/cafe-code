import {
  type AuthAdminPasswordStatus,
  type AuthBootstrapResult,
  type AuthBearerBootstrapResult,
  AuthBootstrapInput,
  AuthPasswordBootstrapInput,
  AuthCreatePairingCredentialInput,
  AuthRevokeClientSessionInput,
  AuthRevokePairingLinkInput,
  AuthSetAdminPasswordInput,
  AuthUpdateClientSessionRoleInput,
  type AuthWebSocketTokenResult,
} from "@cafecode/contracts/auth";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";

import { AuthError, ServerAuth } from "./Services/ServerAuth.ts";
import {
  SessionCredentialService,
  type SessionCredentialServiceShape,
} from "./Services/SessionCredentialService.ts";
import { deriveAuthClientMetadata } from "./utils.ts";
import { isHttpsProxyRequest } from "../httpTransport.ts";
import { readControlJson } from "../httpBody.ts";
import { browserApiCorsHeaders } from "../httpCors.ts";

export const respondToAuthError = (error: AuthError) =>
  Effect.gen(function* () {
    if ((error.status ?? 500) >= 500) {
      yield* Effect.logError("auth route failed", {
        message: error.message,
        cause: error.cause,
      });
    }
    return HttpServerResponse.jsonUnsafe(
      {
        error: error.message,
      },
      {
        status: error.status ?? 500,
        headers: {
          ...browserApiCorsHeaders,
          "cache-control": "no-store",
          "access-control-expose-headers": "Retry-After, X-Cafe-Auth-Reason",
          ...(error.retryAfterSeconds ? { "retry-after": String(error.retryAfterSeconds) } : {}),
          ...(error.reason ? { "x-cafe-auth-reason": error.reason } : {}),
        },
      },
    );
  });

export const authSessionRouteLayer = HttpRouter.add(
  "GET",
  "/api/auth/session",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* ServerAuth;
    const session = yield* serverAuth.getSessionState(request);
    return HttpServerResponse.jsonUnsafe(session, {
      status: 200,
      headers: { ...browserApiCorsHeaders, "cache-control": "no-store" },
    });
  }),
);

const PairingCredentialRequestHeaders = Schema.Struct({
  "content-length": Schema.optionalKey(Schema.String),
  "content-type": Schema.optionalKey(Schema.String),
  "transfer-encoding": Schema.optionalKey(Schema.String),
});

function hasRequestBody(headers: typeof PairingCredentialRequestHeaders.Type) {
  const contentLengthHeader = headers["content-length"];
  if (typeof contentLengthHeader === "string") {
    const contentLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(contentLength)) {
      return contentLength > 0;
    }
  }
  return typeof headers["transfer-encoding"] === "string";
}

const browserSessionCookieOptions = (
  request: HttpServerRequest.HttpServerRequest,
  expiresAt: AuthBootstrapResult["expiresAt"],
) => ({
  expires: DateTime.toDate(expiresAt),
  httpOnly: true,
  path: "/",
  sameSite: "lax" as const,
  ...(isHttpsProxyRequest(request) ? { secure: true } : {}),
});

const browserSessionCookieName = (
  request: HttpServerRequest.HttpServerRequest,
  sessions: Pick<SessionCredentialServiceShape, "cookieName" | "httpsCookieName">,
): string =>
  isHttpsProxyRequest(request) && sessions.httpsCookieName
    ? sessions.httpsCookieName
    : sessions.cookieName;

export const authBootstrapRouteLayer = HttpRouter.add(
  "POST",
  "/api/auth/bootstrap",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* ServerAuth;
    const sessions = yield* SessionCredentialService;
    const payload = yield* readControlJson(AuthBootstrapInput).pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Invalid bootstrap payload.",
            status: 400,
            cause,
          }),
      ),
    );
    const result = yield* serverAuth.exchangeBootstrapCredential(
      payload.credential,
      deriveAuthClientMetadata({ request }),
      payload.secondFactor,
    );

    return yield* HttpServerResponse.jsonUnsafe(result.response, {
      status: 200,
      headers: browserApiCorsHeaders,
    }).pipe(
      HttpServerResponse.setCookie(
        browserSessionCookieName(request, sessions),
        result.sessionToken,
        browserSessionCookieOptions(request, result.response.expiresAt),
      ),
    );
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);

export const authBearerBootstrapRouteLayer = HttpRouter.add(
  "POST",
  "/api/auth/bootstrap/bearer",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* ServerAuth;
    const payload = yield* readControlJson(AuthBootstrapInput).pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Invalid bootstrap payload.",
            status: 400,
            cause,
          }),
      ),
    );
    const result = yield* serverAuth.exchangeBootstrapCredentialForBearerSession(
      payload.credential,
      deriveAuthClientMetadata({ request }),
      payload.secondFactor,
      payload.rememberDevice,
    );
    return HttpServerResponse.jsonUnsafe(result satisfies AuthBearerBootstrapResult, {
      status: 200,
      headers: browserApiCorsHeaders,
    });
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);

const setBrowserSessionCookie = (
  request: HttpServerRequest.HttpServerRequest,
  result: {
    readonly response: AuthBootstrapResult;
    readonly sessionToken: string;
  },
  cookieName: string,
) =>
  HttpServerResponse.jsonUnsafe(result.response, {
    status: 200,
    headers: browserApiCorsHeaders,
  }).pipe(
    HttpServerResponse.setCookie(
      cookieName,
      result.sessionToken,
      browserSessionCookieOptions(request, result.response.expiresAt),
    ),
  );

export const authPasswordBootstrapRouteLayer = HttpRouter.add(
  "POST",
  "/api/auth/bootstrap/password",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* ServerAuth;
    const sessions = yield* SessionCredentialService;
    const payload = yield* readControlJson(AuthPasswordBootstrapInput).pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Invalid password bootstrap payload.",
            status: 400,
            cause,
          }),
      ),
    );
    const result = yield* serverAuth.exchangePasswordCredential(
      payload,
      deriveAuthClientMetadata({ request }),
    );

    return yield* setBrowserSessionCookie(
      request,
      result,
      browserSessionCookieName(request, sessions),
    );
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);

export const authPasswordBearerBootstrapRouteLayer = HttpRouter.add(
  "POST",
  "/api/auth/bootstrap/password/bearer",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* ServerAuth;
    const payload = yield* readControlJson(AuthPasswordBootstrapInput).pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Invalid password bootstrap payload.",
            status: 400,
            cause,
          }),
      ),
    );
    const result = yield* serverAuth.exchangePasswordCredentialForBearerSession(
      payload,
      deriveAuthClientMetadata({ request }),
    );
    return HttpServerResponse.jsonUnsafe(result satisfies AuthBearerBootstrapResult, {
      status: 200,
      headers: browserApiCorsHeaders,
    });
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);

export const authWebSocketTokenRouteLayer = HttpRouter.add(
  "POST",
  "/api/auth/ws-token",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* ServerAuth;
    const session = yield* serverAuth.authenticateHttpRequest(request);
    const result = yield* serverAuth.issueWebSocketToken(session);
    return HttpServerResponse.jsonUnsafe(result satisfies AuthWebSocketTokenResult, {
      status: 200,
      headers: browserApiCorsHeaders,
    });
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);

export const authRenewSavedSessionRouteLayer = HttpRouter.add(
  "POST",
  "/api/auth/session/renew",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* ServerAuth;
    const result = yield* serverAuth.renewSavedSession(request);
    return HttpServerResponse.jsonUnsafe(result, {
      headers: { ...browserApiCorsHeaders, "cache-control": "no-store" },
    });
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);

export const authPairingCredentialRouteLayer = HttpRouter.add(
  "POST",
  "/api/auth/pairing-token",
  Effect.gen(function* () {
    const serverAuth = yield* ServerAuth;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const session = yield* serverAuth.authenticateHttpRequest(request);
    if (session.role !== "owner") {
      return yield* new AuthError({
        message: "Only owner sessions can create pairing credentials.",
        status: 403,
      });
    }
    const headers = yield* HttpServerRequest.schemaHeaders(PairingCredentialRequestHeaders).pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Invalid pairing credential request headers.",
            status: 400,
            cause,
          }),
      ),
    );
    const payload = hasRequestBody(headers)
      ? yield* readControlJson(AuthCreatePairingCredentialInput).pipe(
          Effect.mapError(
            (cause) =>
              new AuthError({
                message: "Invalid pairing credential payload.",
                status: 400,
                cause,
              }),
          ),
        )
      : {};
    const result = yield* serverAuth.issuePairingCredential({
      ...payload,
      subject: "one-time-token",
    });
    return HttpServerResponse.jsonUnsafe(result, { status: 200 });
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);

const authenticateOwnerSession = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* ServerAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request);
  if (session.role !== "owner") {
    return yield* new AuthError({
      message: "Only owner sessions can manage local backend access.",
      status: 403,
    });
  }
  return { serverAuth, session } as const;
});

export const authAdminPasswordStatusRouteLayer = HttpRouter.add(
  "GET",
  "/api/auth/admin-password",
  Effect.gen(function* () {
    const { serverAuth } = yield* authenticateOwnerSession;
    const result = yield* serverAuth.getAdminPasswordStatus();
    return HttpServerResponse.jsonUnsafe(result satisfies AuthAdminPasswordStatus, {
      status: 200,
      headers: browserApiCorsHeaders,
    });
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);

export const authAdminPasswordSetRouteLayer = HttpRouter.add(
  "POST",
  "/api/auth/admin-password",
  Effect.gen(function* () {
    const { serverAuth } = yield* authenticateOwnerSession;
    const payload = yield* readControlJson(AuthSetAdminPasswordInput).pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Invalid admin password payload.",
            status: 400,
            cause,
          }),
      ),
    );
    const result = yield* serverAuth.setAdminPassword(payload);
    return HttpServerResponse.jsonUnsafe(result satisfies AuthAdminPasswordStatus, {
      status: 200,
      headers: browserApiCorsHeaders,
    });
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);

export const authAdminPasswordClearRouteLayer = HttpRouter.add(
  "POST",
  "/api/auth/admin-password/clear",
  Effect.gen(function* () {
    const { serverAuth } = yield* authenticateOwnerSession;
    const result = yield* serverAuth.clearAdminPassword();
    return HttpServerResponse.jsonUnsafe(result satisfies AuthAdminPasswordStatus, {
      status: 200,
      headers: browserApiCorsHeaders,
    });
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);

export const authPairingLinksRouteLayer = HttpRouter.add(
  "GET",
  "/api/auth/pairing-links",
  Effect.gen(function* () {
    const { serverAuth } = yield* authenticateOwnerSession;
    const pairingLinks = yield* serverAuth.listPairingLinks();
    return HttpServerResponse.jsonUnsafe(pairingLinks, { status: 200 });
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);

export const authPairingLinksRevokeRouteLayer = HttpRouter.add(
  "POST",
  "/api/auth/pairing-links/revoke",
  Effect.gen(function* () {
    const { serverAuth } = yield* authenticateOwnerSession;
    const payload = yield* readControlJson(AuthRevokePairingLinkInput).pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Invalid revoke pairing link payload.",
            status: 400,
            cause,
          }),
      ),
    );
    const revoked = yield* serverAuth.revokePairingLink(payload.id);
    return HttpServerResponse.jsonUnsafe({ revoked }, { status: 200 });
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);

export const authClientsRouteLayer = HttpRouter.add(
  "GET",
  "/api/auth/clients",
  Effect.gen(function* () {
    const { serverAuth, session } = yield* authenticateOwnerSession;
    const clients = yield* serverAuth.listClientSessions(session.sessionId);
    return HttpServerResponse.jsonUnsafe(clients, { status: 200 });
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);

export const authClientsRevokeRouteLayer = HttpRouter.add(
  "POST",
  "/api/auth/clients/revoke",
  Effect.gen(function* () {
    const { serverAuth, session } = yield* authenticateOwnerSession;
    const payload = yield* readControlJson(AuthRevokeClientSessionInput).pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Invalid revoke client payload.",
            status: 400,
            cause,
          }),
      ),
    );
    const revoked = yield* serverAuth.revokeClientSession(session.sessionId, payload.sessionId);
    return HttpServerResponse.jsonUnsafe({ revoked }, { status: 200 });
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);

export const authClientsRevokeOthersRouteLayer = HttpRouter.add(
  "POST",
  "/api/auth/clients/revoke-others",
  Effect.gen(function* () {
    const { serverAuth, session } = yield* authenticateOwnerSession;
    const revokedCount = yield* serverAuth.revokeOtherClientSessions(session.sessionId);
    return HttpServerResponse.jsonUnsafe({ revokedCount }, { status: 200 });
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);

export const authClientsRoleRouteLayer = HttpRouter.add(
  "POST",
  "/api/auth/clients/role",
  Effect.gen(function* () {
    const { serverAuth, session } = yield* authenticateOwnerSession;
    const payload = yield* readControlJson(AuthUpdateClientSessionRoleInput).pipe(
      Effect.mapError(
        (cause) =>
          new AuthError({
            message: "Invalid update client role payload.",
            status: 400,
            cause,
          }),
      ),
    );
    const result = yield* serverAuth.updateClientSessionRole(
      session.sessionId,
      payload.sessionId,
      payload.role,
    );
    return HttpServerResponse.jsonUnsafe(result, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  }).pipe(Effect.catchTag("AuthError", (error) => respondToAuthError(error))),
);
