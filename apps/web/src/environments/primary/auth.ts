import { fetchAppResource } from "../relay/active";
import { uiText } from "@cafecode/shared/i18n";
import type {
  AuthAdminPasswordStatus,
  AuthBootstrapInput,
  AuthBootstrapResult,
  AuthClientMetadata,
  AuthCreatePairingCredentialInput,
  AuthPasswordBootstrapInput,
  AuthPairingCredentialResult,
  AuthRevokeClientSessionInput,
  AuthRevokePairingLinkInput,
  AuthSessionId,
  AuthSessionRole,
  AuthSessionState,
  AuthSetAdminPasswordInput,
  AuthUpdateClientSessionRoleInput,
} from "@cafecode/contracts";

import {
  getPairingTokenFromUrl,
  stripPairingTokenFromUrl as stripPairingTokenUrl,
} from "../../pairingUrl";

import { resolvePrimaryEnvironmentHttpUrl } from "./target";
import * as Data from "effect/Data";
import * as Predicate from "effect/Predicate";

export class BootstrapHttpError extends Data.TaggedError("BootstrapHttpError")<{
  readonly message: string;
  readonly status: number;
  readonly reason?: "two-factor-required" | "two-factor-invalid" | "two-factor-locked" | undefined;
}> {}
const isBootstrapHttpError = (u: unknown): u is BootstrapHttpError =>
  Predicate.isTagged(u, "BootstrapHttpError");

export type ServerSecondFactorChallengeReason =
  | "two-factor-required"
  | "two-factor-invalid"
  | "two-factor-locked";

export function getServerSecondFactorChallengeReason(
  error: unknown,
): ServerSecondFactorChallengeReason | null {
  if (!(error instanceof BootstrapHttpError)) return null;
  if (
    error.status === 401 &&
    (error.reason === "two-factor-required" || error.reason === "two-factor-invalid")
  ) {
    return error.reason;
  }
  if (error.status === 429 && error.reason === "two-factor-locked") {
    return error.reason;
  }
  return null;
}

export function isServerSecondFactorChallenge(error: unknown): boolean {
  return getServerSecondFactorChallengeReason(error) !== null;
}

function secondFactorResponseReason(response: Response): BootstrapHttpError["reason"] {
  const reason = response.headers.get("x-cafe-auth-reason");
  return reason === "two-factor-required" ||
    reason === "two-factor-invalid" ||
    reason === "two-factor-locked"
    ? reason
    : undefined;
}

export interface ServerPairingLinkRecord {
  readonly id: string;
  readonly credential: string;
  readonly role: "owner" | "client";
  readonly subject: string;
  readonly label?: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface ServerClientSessionRecord {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly role: "owner" | "client";
  readonly method: "browser-session-cookie" | "bearer-session-token";
  readonly client: AuthClientMetadata;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly lastConnectedAt: string | null;
  readonly connected: boolean;
  readonly current: boolean;
}

type ServerAuthGateState =
  | { status: "authenticated" }
  | {
      status: "requires-auth";
      auth: AuthSessionState["auth"];
      errorMessage?: string;
    };

let bootstrapPromise: Promise<ServerAuthGateState> | null = null;
let resolvedAuthenticatedGateState: ServerAuthGateState | null = null;
let primarySessionRole: "owner" | "client" | null = null;
let authGateGeneration = 0;
const primarySessionRoleListeners = new Set<() => void>();
const AUTH_SESSION_ESTABLISH_TIMEOUT_MS = 2_000;
const AUTH_SESSION_ESTABLISH_STEP_MS = 100;

function invalidateCachedServerAuthGateState(): void {
  authGateGeneration += 1;
  resolvedAuthenticatedGateState = null;
  bootstrapPromise = null;
  setPrimarySessionRole(null);
}

function invalidateOnUnauthorized(response: Response, startedGeneration: number): void {
  if (response.status === 401 && startedGeneration === authGateGeneration) {
    invalidateCachedServerAuthGateState();
  }
}

function setPrimarySessionRole(role: "owner" | "client" | null): void {
  if (primarySessionRole === role) {
    return;
  }
  primarySessionRole = role;
  for (const listener of primarySessionRoleListeners) {
    listener();
  }
}

export function getPrimarySessionRole(): "owner" | "client" | null {
  return primarySessionRole;
}

export function subscribePrimarySessionRole(listener: () => void): () => void {
  primarySessionRoleListeners.add(listener);
  return () => {
    primarySessionRoleListeners.delete(listener);
  };
}

export function peekPairingTokenFromUrl(): string | null {
  return getPairingTokenFromUrl(new URL(window.location.href));
}

export function stripPairingTokenFromUrl() {
  const url = new URL(window.location.href);
  const next = stripPairingTokenUrl(url);
  if (next.toString() === url.toString()) {
    return;
  }
  window.history.replaceState({}, document.title, next.toString());
}

export function takePairingTokenFromUrl(): string | null {
  const token = peekPairingTokenFromUrl();
  if (!token) {
    return null;
  }
  stripPairingTokenFromUrl();
  return token;
}

function getDesktopBootstrapCredential(): string | null {
  const bootstrap = window.desktopBridge?.getLocalEnvironmentBootstrap();
  return typeof bootstrap?.bootstrapToken === "string" && bootstrap.bootstrapToken.length > 0
    ? bootstrap.bootstrapToken
    : null;
}

async function fetchSessionStateInternal(options: {
  readonly invalidateAuthGateOnUnauthenticated: boolean;
}): Promise<AuthSessionState> {
  const startedGeneration = authGateGeneration;
  return retryTransientBootstrap(async () => {
    const response = await fetchAppResource(resolvePrimaryEnvironmentHttpUrl("/api/auth/session"), {
      credentials: "include",
    });
    if (!response.ok) {
      if (options.invalidateAuthGateOnUnauthenticated) {
        invalidateOnUnauthorized(response, startedGeneration);
      }
      throw new BootstrapHttpError({
        message: uiText("Failed to load server auth session state ({status}).", {
          status: response.status,
        }),
        status: response.status,
      });
    }
    const session = (await response.json()) as AuthSessionState;
    if (startedGeneration === authGateGeneration) {
      if (session.authenticated) {
        setPrimarySessionRole(session.role ?? null);
      } else if (options.invalidateAuthGateOnUnauthenticated) {
        invalidateCachedServerAuthGateState();
      } else {
        setPrimarySessionRole(null);
      }
    }
    return session;
  });
}

export async function fetchSessionState(): Promise<AuthSessionState> {
  return fetchSessionStateInternal({ invalidateAuthGateOnUnauthenticated: true });
}

async function readErrorMessage(response: Response, fallbackMessage: string): Promise<string> {
  const text = await response.text();
  return text || fallbackMessage;
}

async function readJsonErrorMessage(response: Response, fallbackMessage: string): Promise<string> {
  const parsedMessage = parseBootstrapErrorMessage(await response.text());
  return parsedMessage || fallbackMessage;
}

const INVALID_BOOTSTRAP_CREDENTIAL_MESSAGES = new Set([
  "Invalid bootstrap credential.",
  "Unknown bootstrap credential.",
]);

function parseBootstrapErrorMessage(message: string): string {
  const trimmed = message.trim();
  if (trimmed.length === 0) {
    return "";
  }

  try {
    const parsed = JSON.parse(trimmed) as {
      error?: unknown;
    };
    if (typeof parsed.error === "string" && parsed.error.trim().length > 0) {
      return parsed.error.trim();
    }
  } catch {
    // Not JSON; fall back to plain text.
  }

  return trimmed;
}

function toFriendlySecondFactorErrorMessage(
  status: number,
  parsedMessage: string,
  reason?: BootstrapHttpError["reason"],
): string | null {
  if (
    status === 429 &&
    (reason === "two-factor-locked" ||
      parsedMessage === "Authenticator codes are locked. Use a recovery code.")
  ) {
    return uiText("Authenticator codes are locked. Use an unused recovery code.");
  }
  if (
    status === 401 &&
    (reason === "two-factor-required" ||
      parsedMessage === "Enter an authenticator code or recovery code.")
  ) {
    return uiText("Enter an authenticator code or recovery code.");
  }
  if (
    status === 401 &&
    (reason === "two-factor-invalid" ||
      parsedMessage === "Invalid or already used authentication code.")
  ) {
    return uiText("Check your authenticator code or use an unused recovery code.");
  }
  return null;
}

function toFriendlyBootstrapErrorMessage(
  status: number,
  message: string,
  reason?: BootstrapHttpError["reason"],
): string {
  const parsedMessage = parseBootstrapErrorMessage(message);
  const secondFactorMessage = toFriendlySecondFactorErrorMessage(status, parsedMessage, reason);
  if (secondFactorMessage) return secondFactorMessage;
  if (status === 401 && INVALID_BOOTSTRAP_CREDENTIAL_MESSAGES.has(parsedMessage)) {
    return uiText("Invalid pairing token. Check the token and try again.");
  }

  return parsedMessage;
}

async function exchangeBootstrapCredential(
  credential: string,
  secondFactor?: string,
): Promise<AuthBootstrapResult> {
  return retryTransientBootstrap(async () => {
    const payload: AuthBootstrapInput = { credential, ...(secondFactor ? { secondFactor } : {}) };
    const response = await fetchAppResource(
      resolvePrimaryEnvironmentHttpUrl("/api/auth/bootstrap"),
      {
        body: JSON.stringify(payload),
        credentials: "include",
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      },
    );

    if (!response.ok) {
      const reason = secondFactorResponseReason(response);
      const message = toFriendlyBootstrapErrorMessage(
        response.status,
        await response.text(),
        reason,
      );
      throw new BootstrapHttpError({
        message:
          message ||
          uiText("Failed to bootstrap auth session ({status}).", { status: response.status }),
        status: response.status,
        reason,
      });
    }

    return (await response.json()) as AuthBootstrapResult;
  });
}

function toFriendlyPasswordBootstrapErrorMessage(
  status: number,
  message: string,
  reason?: BootstrapHttpError["reason"],
): string {
  const parsedMessage = parseBootstrapErrorMessage(message);
  const secondFactorMessage = toFriendlySecondFactorErrorMessage(status, parsedMessage, reason);
  if (secondFactorMessage) return secondFactorMessage;
  if (status === 401) {
    return uiText("Invalid password. Check the password and try again.");
  }

  return parsedMessage;
}

async function exchangePasswordCredential(
  input: AuthPasswordBootstrapInput,
): Promise<AuthBootstrapResult> {
  return retryTransientBootstrap(async () => {
    const response = await fetchAppResource(
      resolvePrimaryEnvironmentHttpUrl("/api/auth/bootstrap/password"),
      {
        body: JSON.stringify(input),
        credentials: "include",
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      },
    );

    if (!response.ok) {
      const reason = secondFactorResponseReason(response);
      const message = toFriendlyPasswordBootstrapErrorMessage(
        response.status,
        await response.text(),
        reason,
      );
      throw new BootstrapHttpError({
        message:
          message ||
          uiText("Failed to bootstrap password auth session ({status}).", {
            status: response.status,
          }),
        status: response.status,
        reason,
      });
    }

    return (await response.json()) as AuthBootstrapResult;
  });
}

async function waitForAuthenticatedSessionAfterBootstrap(): Promise<AuthSessionState> {
  const startedAt = Date.now();

  while (true) {
    const session = await fetchSessionStateInternal({
      invalidateAuthGateOnUnauthenticated: false,
    });
    if (session.authenticated) {
      return session;
    }

    if (Date.now() - startedAt >= AUTH_SESSION_ESTABLISH_TIMEOUT_MS) {
      throw new Error(uiText("Timed out waiting for authenticated session after bootstrap."));
    }

    await waitForBootstrapRetry(AUTH_SESSION_ESTABLISH_STEP_MS);
  }
}

const TRANSIENT_BOOTSTRAP_STATUS_CODES = new Set([502, 503, 504]);
const BOOTSTRAP_RETRY_TIMEOUT_MS = 15_000;
const BOOTSTRAP_RETRY_STEP_MS = 500;

export async function retryTransientBootstrap<T>(operation: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  while (true) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransientBootstrapError(error)) {
        throw error;
      }

      if (Date.now() - startedAt >= BOOTSTRAP_RETRY_TIMEOUT_MS) {
        throw error;
      }

      await waitForBootstrapRetry(BOOTSTRAP_RETRY_STEP_MS);
    }
  }
}

function waitForBootstrapRetry(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

function isTransientBootstrapError(error: unknown): boolean {
  if (isBootstrapHttpError(error)) {
    return TRANSIENT_BOOTSTRAP_STATUS_CODES.has(error.status);
  }

  if (error instanceof TypeError) {
    return true;
  }

  return error instanceof DOMException && error.name === "AbortError";
}

async function bootstrapServerAuth(): Promise<ServerAuthGateState> {
  const bootstrapCredential = getDesktopBootstrapCredential();
  const currentSession = await fetchSessionStateInternal({
    invalidateAuthGateOnUnauthenticated: false,
  });
  if (currentSession.authenticated) {
    return { status: "authenticated" };
  }

  if (!bootstrapCredential) {
    return {
      status: "requires-auth",
      auth: currentSession.auth,
    };
  }

  try {
    await exchangeBootstrapCredential(bootstrapCredential);
    await waitForAuthenticatedSessionAfterBootstrap();
    return { status: "authenticated" };
  } catch (error) {
    return {
      status: "requires-auth",
      auth: currentSession.auth,
      errorMessage: error instanceof Error ? error.message : uiText("Authentication failed."),
    };
  }
}

export async function submitServerAuthCredential(
  credential: string,
  secondFactor?: string,
): Promise<void> {
  const trimmedCredential = credential.trim();
  if (!trimmedCredential) {
    throw new Error(uiText("Enter a pairing token to continue."));
  }

  authGateGeneration += 1;
  resolvedAuthenticatedGateState = null;
  bootstrapPromise = null;
  await exchangeBootstrapCredential(trimmedCredential, secondFactor);
  authGateGeneration += 1;
  resolvedAuthenticatedGateState = null;
  bootstrapPromise = null;
  stripPairingTokenFromUrl();
}

export async function submitServerPasswordCredential(input: {
  readonly username?: string;
  readonly password: string;
  readonly secondFactor?: string;
}): Promise<void> {
  const password = input.password.trim();
  const username = input.username?.trim();
  if (!password) {
    throw new Error(uiText("Enter the admin password to continue."));
  }

  authGateGeneration += 1;
  resolvedAuthenticatedGateState = null;
  bootstrapPromise = null;
  await exchangePasswordCredential({
    ...(username ? { username } : {}),
    password,
    ...(input.secondFactor ? { secondFactor: input.secondFactor } : {}),
  });
  await waitForAuthenticatedSessionAfterBootstrap();
  authGateGeneration += 1;
  bootstrapPromise = null;
  resolvedAuthenticatedGateState = { status: "authenticated" };
}

export async function createServerPairingCredential(
  label?: string,
  options?: { readonly role?: AuthSessionRole },
): Promise<AuthPairingCredentialResult> {
  const trimmedLabel = label?.trim();
  const payload: AuthCreatePairingCredentialInput = {
    ...(trimmedLabel ? { label: trimmedLabel } : {}),
    ...(options?.role === "owner" ? { role: "owner" } : {}),
  };
  const startedGeneration = authGateGeneration;
  const response = await fetchAppResource(
    resolvePrimaryEnvironmentHttpUrl("/api/auth/pairing-token"),
    {
      body: JSON.stringify(payload),
      credentials: "include",
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    },
  );

  if (!response.ok) {
    invalidateOnUnauthorized(response, startedGeneration);
    throw new Error(
      await readErrorMessage(
        response,
        uiText("Failed to create pairing credential ({status}).", { status: response.status }),
      ),
    );
  }

  return (await response.json()) as AuthPairingCredentialResult;
}

export async function fetchServerAdminPasswordStatus(): Promise<AuthAdminPasswordStatus> {
  const startedGeneration = authGateGeneration;
  const response = await fetchAppResource(
    resolvePrimaryEnvironmentHttpUrl("/api/auth/admin-password"),
    {
      credentials: "include",
    },
  );

  if (!response.ok) {
    invalidateOnUnauthorized(response, startedGeneration);
    throw new Error(
      await readJsonErrorMessage(
        response,
        uiText("Failed to load admin password status ({status}).", { status: response.status }),
      ),
    );
  }

  return (await response.json()) as AuthAdminPasswordStatus;
}

export async function setServerAdminPassword(password: string): Promise<AuthAdminPasswordStatus> {
  const trimmedPassword = password.trim();
  if (!trimmedPassword) {
    throw new Error(uiText("Enter an admin password."));
  }

  const payload: AuthSetAdminPasswordInput = { password: trimmedPassword };
  const startedGeneration = authGateGeneration;
  const response = await fetchAppResource(
    resolvePrimaryEnvironmentHttpUrl("/api/auth/admin-password"),
    {
      body: JSON.stringify(payload),
      credentials: "include",
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    },
  );

  if (!response.ok) {
    invalidateOnUnauthorized(response, startedGeneration);
    throw new Error(
      await readJsonErrorMessage(
        response,
        uiText("Failed to update admin password ({status}).", { status: response.status }),
      ),
    );
  }

  return (await response.json()) as AuthAdminPasswordStatus;
}

export async function clearServerAdminPassword(): Promise<AuthAdminPasswordStatus> {
  const startedGeneration = authGateGeneration;
  const response = await fetchAppResource(
    resolvePrimaryEnvironmentHttpUrl("/api/auth/admin-password/clear"),
    {
      credentials: "include",
      method: "POST",
    },
  );

  if (!response.ok) {
    invalidateOnUnauthorized(response, startedGeneration);
    throw new Error(
      await readJsonErrorMessage(
        response,
        uiText("Failed to disable admin password ({status}).", { status: response.status }),
      ),
    );
  }

  return (await response.json()) as AuthAdminPasswordStatus;
}

export async function listServerPairingLinks(): Promise<ReadonlyArray<ServerPairingLinkRecord>> {
  const startedGeneration = authGateGeneration;
  const response = await fetchAppResource(
    resolvePrimaryEnvironmentHttpUrl("/api/auth/pairing-links"),
    {
      credentials: "include",
    },
  );

  if (!response.ok) {
    invalidateOnUnauthorized(response, startedGeneration);
    throw new Error(
      await readErrorMessage(
        response,
        uiText("Failed to load pairing links ({status}).", { status: response.status }),
      ),
    );
  }

  return (await response.json()) as ReadonlyArray<ServerPairingLinkRecord>;
}

export async function revokeServerPairingLink(id: string): Promise<void> {
  const payload: AuthRevokePairingLinkInput = { id };
  const startedGeneration = authGateGeneration;
  const response = await fetchAppResource(
    resolvePrimaryEnvironmentHttpUrl("/api/auth/pairing-links/revoke"),
    {
      body: JSON.stringify(payload),
      credentials: "include",
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    },
  );

  if (!response.ok) {
    invalidateOnUnauthorized(response, startedGeneration);
    throw new Error(
      await readErrorMessage(
        response,
        uiText("Failed to revoke pairing link ({status}).", { status: response.status }),
      ),
    );
  }
}

export async function listServerClientSessions(): Promise<
  ReadonlyArray<ServerClientSessionRecord>
> {
  const startedGeneration = authGateGeneration;
  const response = await fetchAppResource(resolvePrimaryEnvironmentHttpUrl("/api/auth/clients"), {
    credentials: "include",
  });

  if (!response.ok) {
    invalidateOnUnauthorized(response, startedGeneration);
    throw new Error(
      await readErrorMessage(
        response,
        uiText("Failed to load paired clients ({status}).", { status: response.status }),
      ),
    );
  }

  return (await response.json()) as ReadonlyArray<ServerClientSessionRecord>;
}

export async function revokeServerClientSession(sessionId: AuthSessionId): Promise<void> {
  const payload: AuthRevokeClientSessionInput = { sessionId };
  const startedGeneration = authGateGeneration;
  const response = await fetchAppResource(
    resolvePrimaryEnvironmentHttpUrl("/api/auth/clients/revoke"),
    {
      body: JSON.stringify(payload),
      credentials: "include",
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    },
  );

  if (!response.ok) {
    invalidateOnUnauthorized(response, startedGeneration);
    throw new Error(
      await readErrorMessage(
        response,
        uiText("Failed to revoke client session ({status}).", { status: response.status }),
      ),
    );
  }
}

export async function revokeOtherServerClientSessions(): Promise<number> {
  const startedGeneration = authGateGeneration;
  const response = await fetchAppResource(
    resolvePrimaryEnvironmentHttpUrl("/api/auth/clients/revoke-others"),
    {
      credentials: "include",
      method: "POST",
    },
  );

  if (!response.ok) {
    invalidateOnUnauthorized(response, startedGeneration);
    throw new Error(
      await readErrorMessage(
        response,
        uiText("Failed to revoke other client sessions ({status}).", { status: response.status }),
      ),
    );
  }

  const result = (await response.json()) as { revokedCount?: number };
  return result.revokedCount ?? 0;
}

export interface UpdateServerClientSessionRoleResult {
  readonly updated: boolean;
  readonly clientSession?: ServerClientSessionRecord;
}

export async function updateServerClientSessionRole(
  sessionId: AuthSessionId,
  role: AuthSessionRole,
): Promise<UpdateServerClientSessionRoleResult> {
  const payload: AuthUpdateClientSessionRoleInput = { sessionId, role };
  const startedGeneration = authGateGeneration;
  const response = await fetchAppResource(
    resolvePrimaryEnvironmentHttpUrl("/api/auth/clients/role"),
    {
      body: JSON.stringify(payload),
      credentials: "include",
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    },
  );

  if (!response.ok) {
    invalidateOnUnauthorized(response, startedGeneration);
    throw new Error(
      await readJsonErrorMessage(
        response,
        uiText("Failed to update device role ({status}).", { status: response.status }),
      ),
    );
  }

  return (await response.json()) as UpdateServerClientSessionRoleResult;
}

/** Revalidate a cached authenticated gate when entering `/pair` so a revoked
 * or expired session reaches pairing without a full page reload, while offline
 * or transient errors preserve the cached authenticated state. */
export async function revalidateServerAuthGateForPairing(): Promise<ServerAuthGateState> {
  if (resolvedAuthenticatedGateState?.status !== "authenticated") {
    return resolveInitialServerAuthGateState();
  }

  const startedGeneration = authGateGeneration;
  try {
    const response = await fetchAppResource(resolvePrimaryEnvironmentHttpUrl("/api/auth/session"), {
      credentials: "include",
    });
    if (response.status === 401) {
      invalidateOnUnauthorized(response, startedGeneration);
      return resolveInitialServerAuthGateState();
    }
    if (!response.ok) {
      return resolvedAuthenticatedGateState ?? { status: "authenticated" };
    }
    const session = (await response.json()) as AuthSessionState;
    if (startedGeneration !== authGateGeneration) {
      return resolvedAuthenticatedGateState ?? (await resolveInitialServerAuthGateState());
    }
    if (session.authenticated) {
      setPrimarySessionRole(session.role ?? null);
      return { status: "authenticated" };
    }
    invalidateCachedServerAuthGateState();
    return {
      status: "requires-auth",
      auth: session.auth,
    };
  } catch {
    return resolvedAuthenticatedGateState ?? { status: "authenticated" };
  }
}

export async function resolveInitialServerAuthGateState(): Promise<ServerAuthGateState> {
  if (resolvedAuthenticatedGateState?.status === "authenticated") {
    return resolvedAuthenticatedGateState;
  }

  if (bootstrapPromise) {
    return bootstrapPromise;
  }

  const startedGeneration = authGateGeneration;
  const nextPromise = bootstrapServerAuth();
  bootstrapPromise = nextPromise;
  return nextPromise
    .then((result) => {
      if (result.status === "authenticated" && startedGeneration === authGateGeneration) {
        resolvedAuthenticatedGateState = result;
      }
      return result;
    })
    .finally(() => {
      if (bootstrapPromise === nextPromise) {
        bootstrapPromise = null;
      }
    });
}

export function __resetServerAuthBootstrapForTests() {
  authGateGeneration += 1;
  bootstrapPromise = null;
  resolvedAuthenticatedGateState = null;
  setPrimarySessionRole(null);
}
