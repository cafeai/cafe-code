// OAuth 2.1 (PKCE + RFC 9728 + DCR + refresh) and bounded connection tester
// for Cafe Code's global MCP server registry.
// @effect-diagnostics nodeBuiltinImport:off
import { randomBytes } from "node:crypto";
import {
  GLOBAL_MCP_MAX_DISCOVERED_TOOLS,
  GlobalMcpError,
  GlobalMcpServerName,
  isReservedGlobalMcpServerName,
  isValidGlobalMcpRemoteUrl,
  type GlobalMcpDiscoveredTool,
  type GlobalMcpProbeResult,
  type GlobalMcpServerId,
  type GlobalMcpServerSummary,
  type GlobalMcpStartOAuthResult,
  type GlobalMcpTestResult,
} from "@cafecode/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  refreshAuthorization,
  registerClient,
  selectResourceURL,
  startAuthorization,
  UnauthorizedError,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type {
  GlobalMcpStore,
  ResolvedGlobalMcpHttpServer,
  StoredOAuthState,
} from "./globalMcpStore.ts";

const isGlobalMcpError = Schema.is(GlobalMcpError);
const isGlobalMcpServerName = Schema.is(GlobalMcpServerName);

function nowMillis(): number {
  return DateTime.toEpochMillis(DateTime.nowUnsafe());
}

function nowIso(): string {
  return DateTime.formatIso(DateTime.nowUnsafe());
}

function isoFromEpochMillis(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

export const GLOBAL_MCP_OAUTH_CALLBACK_PATH = "/api/mcp/oauth/callback";
const MAX_PENDING_OAUTH_ATTEMPTS = 16;
const PENDING_OAUTH_TTL_MS = 10 * 60 * 1_000;
const OAUTH_EXPIRY_SKEW_MS = 60_000;
const OAUTH_HTTP_TIMEOUT_MS = 15_000;
const PROBE_URL_TIMEOUT_MS = 5_000;
const PROBE_MAX_RESPONSE_BYTES = 64 * 1024;
const TEST_CONNECT_TIMEOUT_MS = 15_000;

interface PendingOAuthAttempt {
  readonly state: string;
  readonly serverId: GlobalMcpServerId;
  readonly serverName: string;
  readonly serverUrl: string;
  readonly redirectUrl: string;
  readonly codeVerifier: string;
  readonly clientInformation: OAuthClientInformationMixed;
  readonly discoveryState: OAuthDiscoveryState;
  readonly resource?: string | undefined;
  readonly createdAtMs: number;
}

function makeBoundedFetch(
  baseFetch: FetchLike = fetch,
  timeoutMs = OAUTH_HTTP_TIMEOUT_MS,
): FetchLike {
  return async (input, init) => {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(init?.signal?.reason);
    if (init?.signal) {
      if (init.signal.aborted) {
        controller.abort(init.signal.reason);
      } else {
        init.signal.addEventListener("abort", onParentAbort, { once: true });
      }
    }
    // Native timer boundary: bounded upstream OAuth/probe HTTP timeout.
    // @effect-diagnostics-next-line globalTimers:off
    const timer = setTimeout(() => controller.abort(new Error("Request timed out.")), timeoutMs);
    try {
      return await baseFetch(input, {
        ...init,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      init?.signal?.removeEventListener("abort", onParentAbort);
    }
  };
}

function computeExpiresAt(tokens: OAuthTokens, nowMs = nowMillis()): string | undefined {
  if (
    typeof tokens.expires_in !== "number" ||
    !Number.isFinite(tokens.expires_in) ||
    tokens.expires_in <= 0
  ) {
    return undefined;
  }
  return isoFromEpochMillis(nowMs + Math.floor(tokens.expires_in * 1000));
}

function tokenNeedsRefresh(oauth: StoredOAuthState | undefined, nowMs = nowMillis()): boolean {
  if (!oauth?.tokens?.access_token) return true;
  if (!oauth.expiresAt) return false;
  const expiresMs = Date.parse(oauth.expiresAt);
  if (!Number.isFinite(expiresMs)) return false;
  return expiresMs <= nowMs + OAUTH_EXPIRY_SKEW_MS;
}

function extractSavedIssuer(
  clientInfo: OAuthClientInformationMixed | undefined,
): string | undefined {
  if (!clientInfo || typeof clientInfo !== "object") return undefined;
  const record = clientInfo as Record<string, unknown>;
  return typeof record.issuer === "string" ? record.issuer : undefined;
}

interface ClassifiedOAuthFailure {
  readonly kind: "permanent_grant" | "permanent_client" | "transient";
  readonly errorCode: string | null;
  readonly errorName: string;
  readonly message: string;
}

function readOAuthErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("errorCode" in error)) return null;
  const code = (error as { errorCode?: unknown }).errorCode;
  return typeof code === "string" && code.length > 0 ? code : null;
}

function readErrorName(error: unknown): string {
  if (typeof error !== "object" || error === null || !("constructor" in error)) return "Error";
  const name = (error.constructor as { name?: unknown }).name;
  return typeof name === "string" && name.length > 0 ? name : "Error";
}

function classifyOAuthRefreshFailure(error: unknown): ClassifiedOAuthFailure {
  const errorName = readErrorName(error);
  const errorCode = readOAuthErrorCode(error);

  if (errorCode === "invalid_grant" || errorName === "InvalidGrantError") {
    return {
      kind: "permanent_grant",
      errorCode: errorCode ?? "invalid_grant",
      errorName,
      message: "The authorization session expired or was revoked. Sign in again.",
    };
  }
  if (
    errorCode === "invalid_client" ||
    errorCode === "unauthorized_client" ||
    errorName === "InvalidClientError" ||
    errorName === "UnauthorizedClientError"
  ) {
    return {
      kind: "permanent_client",
      errorCode: errorCode ?? "invalid_client",
      errorName,
      message: "The OAuth client registration was rejected. Sign in again.",
    };
  }
  if (errorCode === "access_denied" || errorName === "AccessDeniedError") {
    return {
      kind: "permanent_grant",
      errorCode: errorCode ?? "access_denied",
      errorName,
      message: "Access was denied by the OAuth server. Sign in again.",
    };
  }
  return {
    kind: "transient",
    errorCode,
    errorName,
    message: "Temporary error refreshing OAuth tokens. Will retry automatically.",
  };
}

function sanitizedOAuthFailure(error: unknown, fallback: string): string {
  if (isGlobalMcpError(error)) return error.message;
  const errorCode = readOAuthErrorCode(error);
  const name = readErrorName(error);
  if (errorCode === "invalid_grant" || name === "InvalidGrantError") {
    return "The authorization session expired or was revoked. Sign in again.";
  }
  if (
    errorCode === "invalid_client" ||
    errorCode === "unauthorized_client" ||
    name === "InvalidClientError" ||
    name === "UnauthorizedClientError"
  ) {
    return "The OAuth client registration was rejected. Sign in again.";
  }
  if (errorCode === "access_denied" || name === "AccessDeniedError") {
    return "Access was denied during authorization.";
  }
  if (errorCode === "invalid_scope" || name === "InvalidScopeError") {
    return "The requested OAuth scopes were rejected by the server.";
  }
  return fallback;
}

function resolveConfiguredClientInformation(
  server: ResolvedGlobalMcpHttpServer,
): OAuthClientInformationMixed | undefined {
  if (!server.oauthClientId) return undefined;
  return {
    client_id: server.oauthClientId,
    ...(server.oauthClientSecret ? { client_secret: server.oauthClientSecret } : {}),
  };
}

function minimalResourceProvider(server: ResolvedGlobalMcpHttpServer): OAuthClientProvider {
  return {
    get redirectUrl() {
      return undefined;
    },
    get clientMetadata() {
      return {
        client_name: "Cafe Code",
        redirect_uris: [],
      };
    },
    clientInformation: () =>
      resolveConfiguredClientInformation(server) ?? server.oauth?.clientInformation,
    tokens: () => server.oauth?.tokens,
    saveTokens: () => undefined,
    redirectToAuthorization: () => undefined,
    saveCodeVerifier: () => undefined,
    codeVerifier: () => "",
  };
}

async function resolveResourceIndicator(
  server: ResolvedGlobalMcpHttpServer,
  discovery: OAuthDiscoveryState,
): Promise<string | undefined> {
  const selected = await selectResourceURL(
    server.url,
    minimalResourceProvider(server),
    discovery.resourceMetadata,
  );
  if (!selected) return undefined;
  return discovery.resourceMetadata?.resource ?? selected.href;
}

export async function ensureFreshOAuthAccessToken(input: {
  readonly store: GlobalMcpStore;
  readonly serverId: GlobalMcpServerId;
  readonly forceRefresh?: boolean;
  readonly failedAccessToken?: string;
  readonly fetchFn?: FetchLike;
}): Promise<{ readonly accessToken: string; readonly refreshed: boolean }> {
  const initial = await input.store.getResolved(input.serverId);
  if (!initial || initial.transport !== "http") {
    throw new GlobalMcpError({
      code: "not_found",
      message: "The selected remote MCP server no longer exists.",
    });
  }
  if (initial.authMode !== "oauth") {
    throw new GlobalMcpError({
      code: "invalid_input",
      message: "This MCP server is not configured for OAuth authentication.",
    });
  }

  if (
    !input.forceRefresh &&
    initial.oauth?.tokens?.access_token &&
    !tokenNeedsRefresh(initial.oauth)
  ) {
    return { accessToken: initial.oauth.tokens.access_token, refreshed: false };
  }

  return input.store.withOAuthLock(input.serverId, async ({ server, updateOAuth }) => {
    const currentOAuth = server.oauth;
    const currentAccessToken = currentOAuth?.tokens?.access_token;
    // Re-check inside the cross-process lock: another process (backend vs
    // provider daemon) may already have rotated the refresh token.
    if (
      currentAccessToken &&
      currentAccessToken !== input.failedAccessToken &&
      !tokenNeedsRefresh(currentOAuth)
    ) {
      return { accessToken: currentAccessToken, refreshed: true };
    }

    const refreshToken = currentOAuth?.tokens?.refresh_token;
    if (!refreshToken) {
      throw new GlobalMcpError({
        code: "oauth_failed",
        message: "Sign in to this MCP server before using it.",
      });
    }

    const clientInformation =
      resolveConfiguredClientInformation(server) ?? currentOAuth?.clientInformation;
    if (!clientInformation) {
      throw new GlobalMcpError({
        code: "oauth_failed",
        message: "OAuth client registration is missing. Sign in again.",
      });
    }

    const boundedFetch = makeBoundedFetch(input.fetchFn);
    const refreshStartedMs = nowMillis();
    try {
      const discovery: OAuthDiscoveryState =
        currentOAuth?.discoveryState ??
        (await discoverOAuthServerInfo(server.url, { fetchFn: boundedFetch }));
      const resource = await resolveResourceIndicator(server, discovery);
      const nextTokens = await refreshAuthorization(discovery.authorizationServerUrl, {
        ...(discovery.authorizationServerMetadata
          ? { metadata: discovery.authorizationServerMetadata }
          : {}),
        clientInformation,
        refreshToken,
        ...(resource ? { resource } : {}),
        fetchFn: boundedFetch,
      });
      const mergedTokens: OAuthTokens = {
        ...nextTokens,
        ...(nextTokens.refresh_token ? {} : { refresh_token: refreshToken }),
      };
      const expiresAt = computeExpiresAt(mergedTokens);
      await updateOAuth({
        ...currentOAuth,
        clientInformation,
        discoveryState: discovery,
        tokens: mergedTokens,
        expiresAt,
        lastError: undefined,
        updatedAt: nowIso(),
      });
      return { accessToken: mergedTokens.access_token, refreshed: true };
    } catch (error) {
      const classified = classifyOAuthRefreshFailure(error);
      const durationMs = Math.max(0, nowMillis() - refreshStartedMs);
      Effect.runSync(
        Effect.logWarning("global-mcp.oauth.refresh-failed", {
          serverId: server.id,
          kind: classified.kind,
          errorCode: classified.errorCode,
          errorName: classified.errorName,
          durationMs,
        }),
      );
      if (classified.kind === "transient") {
        // Preserve stored tokens (especially rotating refresh_token) across
        // transient network/timeout/5xx glitches so the next request recovers
        // automatically instead of forcing a fresh browser sign-in.
        await updateOAuth({
          ...currentOAuth,
          lastError: classified.message,
          updatedAt: nowIso(),
        }).catch(() => undefined);
        throw new GlobalMcpError({ code: "connection_failed", message: classified.message });
      }
      await updateOAuth({
        ...currentOAuth,
        ...(classified.kind === "permanent_client" ? { clientInformation: undefined } : {}),
        tokens: undefined,
        expiresAt: undefined,
        lastError: classified.message,
        updatedAt: nowIso(),
      }).catch(() => undefined);
      throw new GlobalMcpError({ code: "oauth_failed", message: classified.message });
    }
  });
}

async function probeWwwAuthenticate(
  server: ResolvedGlobalMcpHttpServer,
  boundedFetch: FetchLike,
): Promise<{
  readonly resourceMetadataUrl?: URL;
  readonly scope?: string;
  readonly status?: number;
}> {
  try {
    const response = await boundedFetch(server.url, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...server.headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "cafe-code", version: "1.0.0" },
        },
      }),
    });
    const parsed = extractWWWAuthenticateParams(response);
    await response.body?.cancel().catch(() => undefined);
    return {
      ...(parsed.resourceMetadataUrl ? { resourceMetadataUrl: parsed.resourceMetadataUrl } : {}),
      ...(parsed.scope ? { scope: parsed.scope } : {}),
      status: response.status,
    };
  } catch {
    return {};
  }
}

export class GlobalMcpOAuthCoordinator {
  private readonly store: GlobalMcpStore;
  private readonly pending = new Map<string, PendingOAuthAttempt>();

  constructor(store: GlobalMcpStore) {
    this.store = store;
  }

  private pruneExpired(nowMs = nowMillis()): void {
    for (const [state, attempt] of this.pending) {
      if (nowMs - attempt.createdAtMs > PENDING_OAUTH_TTL_MS) {
        this.pending.delete(state);
      }
    }
  }

  pendingServerIds(): ReadonlySet<string> {
    this.pruneExpired();
    return new Set([...this.pending.values()].map((attempt) => attempt.serverId));
  }

  clearPendingForServer(serverId: GlobalMcpServerId): void {
    for (const [state, attempt] of this.pending) {
      if (attempt.serverId === serverId) {
        this.pending.delete(state);
      }
    }
  }

  async startOAuth(input: {
    readonly id: GlobalMcpServerId;
    readonly defaultOrigin: string;
    readonly callbackOrigin?: string | undefined;
    readonly fetchFn?: FetchLike;
  }): Promise<GlobalMcpStartOAuthResult> {
    this.pruneExpired();
    const origin = (input.callbackOrigin ?? input.defaultOrigin).replace(/\/+$/, "");
    const redirectUrl = new URL(GLOBAL_MCP_OAUTH_CALLBACK_PATH, `${origin}/`).href;
    const boundedFetch = makeBoundedFetch(input.fetchFn);

    return this.store.withOAuthLock(input.id, async ({ server, updateOAuth }) => {
      if (server.authMode !== "oauth") {
        throw new GlobalMcpError({
          code: "invalid_input",
          message: "Switch this server's authentication mode to OAuth before signing in.",
        });
      }

      const wwwAuth = await probeWwwAuthenticate(server, boundedFetch);
      let discovery: OAuthDiscoveryState;
      try {
        const discovered = await discoverOAuthServerInfo(server.url, {
          ...(wwwAuth.resourceMetadataUrl
            ? { resourceMetadataUrl: wwwAuth.resourceMetadataUrl }
            : {}),
          fetchFn: boundedFetch,
        });
        discovery = {
          ...discovered,
          ...(wwwAuth.resourceMetadataUrl
            ? { resourceMetadataUrl: wwwAuth.resourceMetadataUrl.href }
            : {}),
        };
      } catch (error) {
        throw new GlobalMcpError({
          code: "oauth_failed",
          message: sanitizedOAuthFailure(
            error,
            "Could not discover OAuth metadata for this MCP server.",
          ),
        });
      }

      const scope =
        server.oauthScope ??
        wwwAuth.scope ??
        discovery.resourceMetadata?.scopes_supported?.join(" ") ??
        undefined;

      const discoveredIssuer =
        discovery.authorizationServerMetadata?.issuer ?? discovery.authorizationServerUrl;

      let clientInformation: OAuthClientInformationMixed;
      const configuredClient = resolveConfiguredClientInformation(server);
      if (configuredClient) {
        clientInformation = configuredClient;
      } else if (
        server.oauth?.clientInformation &&
        server.oauth.redirectUrl === redirectUrl &&
        (extractSavedIssuer(server.oauth.clientInformation) === undefined ||
          extractSavedIssuer(server.oauth.clientInformation) === discoveredIssuer)
      ) {
        clientInformation = server.oauth.clientInformation;
      } else {
        try {
          const registered = await registerClient(discovery.authorizationServerUrl, {
            ...(discovery.authorizationServerMetadata
              ? { metadata: discovery.authorizationServerMetadata }
              : {}),
            clientMetadata: {
              client_name: "Cafe Code",
              redirect_uris: [redirectUrl],
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
              token_endpoint_auth_method: "none",
            },
            ...(scope ? { scope } : {}),
            fetchFn: boundedFetch,
          });
          clientInformation = {
            ...registered,
            ...(discoveredIssuer ? { issuer: discoveredIssuer } : {}),
          } as OAuthClientInformationMixed;
        } catch (error) {
          throw new GlobalMcpError({
            code: "oauth_failed",
            message: sanitizedOAuthFailure(
              error,
              "Dynamic OAuth client registration failed. Configure a client ID if required by this server.",
            ),
          });
        }
      }

      const resource = await resolveResourceIndicator(server, discovery);
      const state = randomBytes(32).toString("hex");
      let authorizationUrl: URL;
      let codeVerifier: string;
      try {
        const started = await startAuthorization(discovery.authorizationServerUrl, {
          ...(discovery.authorizationServerMetadata
            ? { metadata: discovery.authorizationServerMetadata }
            : {}),
          clientInformation,
          redirectUrl,
          ...(scope ? { scope } : {}),
          state,
          ...(resource ? { resource } : {}),
        });
        authorizationUrl = started.authorizationUrl;
        codeVerifier = started.codeVerifier;
        if (authorizationUrl.origin === "https://accounts.google.com") {
          // Google OAuth only returns a refresh_token when access_type=offline is
          // requested, and prompt=consent ensures a refresh_token is issued even
          // when re-authorizing an already consented client.
          if (!authorizationUrl.searchParams.has("access_type")) {
            authorizationUrl.searchParams.set("access_type", "offline");
          }
          if (!authorizationUrl.searchParams.has("prompt")) {
            authorizationUrl.searchParams.set("prompt", "consent");
          }
        }
      } catch (error) {
        throw new GlobalMcpError({
          code: "oauth_failed",
          message: sanitizedOAuthFailure(error, "Could not start the OAuth authorization flow."),
        });
      }

      if (!isValidGlobalMcpRemoteUrl(authorizationUrl.href)) {
        throw new GlobalMcpError({
          code: "oauth_failed",
          message: "The server returned an unsupported OAuth authorization URL.",
        });
      }

      await updateOAuth({
        ...server.oauth,
        clientInformation,
        redirectUrl,
        discoveryState: discovery,
        lastError: undefined,
        updatedAt: nowIso(),
      });

      this.clearPendingForServer(server.id);
      if (this.pending.size >= MAX_PENDING_OAUTH_ATTEMPTS) {
        const oldestKey = this.pending.keys().next().value;
        if (oldestKey !== undefined) this.pending.delete(oldestKey);
      }
      this.pending.set(state, {
        state,
        serverId: server.id,
        serverName: server.name,
        serverUrl: server.url,
        redirectUrl,
        codeVerifier,
        clientInformation,
        discoveryState: discovery,
        ...(resource ? { resource } : {}),
        createdAtMs: nowMillis(),
      });

      return {
        authorizationUrl: authorizationUrl.href,
        callbackUrl: redirectUrl,
        state,
      };
    });
  }

  async handleCallback(input: {
    readonly state: string;
    readonly code?: string | undefined;
    readonly iss?: string | undefined;
    readonly error?: string | undefined;
    readonly expectedServerId?: GlobalMcpServerId | undefined;
    readonly fetchFn?: FetchLike;
  }): Promise<{ readonly serverName: string; readonly summary: GlobalMcpServerSummary }> {
    this.pruneExpired();
    const attempt = this.pending.get(input.state);
    if (!attempt) {
      throw new GlobalMcpError({
        code: "oauth_failed",
        message:
          "This OAuth sign-in request expired or was already completed. Start sign-in again.",
      });
    }
    if (input.expectedServerId && attempt.serverId !== input.expectedServerId) {
      throw new GlobalMcpError({
        code: "oauth_failed",
        message: "The callback does not match the selected MCP server.",
      });
    }
    // Consume the single-use state nonce before performing token exchange.
    this.pending.delete(input.state);

    if (input.error) {
      const message =
        input.error === "access_denied"
          ? "Authorization was declined."
          : "Authorization did not complete.";
      await this.store
        .withOAuthLock(attempt.serverId, async ({ server, updateOAuth }) => {
          await updateOAuth({
            ...server.oauth,
            lastError: message,
            updatedAt: nowIso(),
          });
        })
        .catch(() => undefined);
      throw new GlobalMcpError({ code: "oauth_failed", message });
    }

    const code = input.code?.trim();
    if (!code) {
      throw new GlobalMcpError({
        code: "oauth_failed",
        message: "The OAuth callback did not include an authorization code.",
      });
    }

    const expectedIssuer = attempt.discoveryState.authorizationServerMetadata?.issuer;
    if (input.iss !== undefined && expectedIssuer !== undefined && input.iss !== expectedIssuer) {
      throw new GlobalMcpError({
        code: "oauth_failed",
        message: "The OAuth callback issuer did not match the configured authorization server.",
      });
    }

    const boundedFetch = makeBoundedFetch(input.fetchFn);
    await this.store.withOAuthLock(attempt.serverId, async ({ server, updateOAuth }) => {
      if (server.url !== attempt.serverUrl || server.authMode !== "oauth") {
        throw new GlobalMcpError({
          code: "oauth_failed",
          message: "The MCP server configuration changed during sign-in. Start sign-in again.",
        });
      }
      try {
        const tokens = await exchangeAuthorization(attempt.discoveryState.authorizationServerUrl, {
          ...(attempt.discoveryState.authorizationServerMetadata
            ? { metadata: attempt.discoveryState.authorizationServerMetadata }
            : {}),
          clientInformation: attempt.clientInformation,
          authorizationCode: code,
          codeVerifier: attempt.codeVerifier,
          redirectUri: attempt.redirectUrl,
          ...(attempt.resource ? { resource: attempt.resource } : {}),
          fetchFn: boundedFetch,
        });
        const expiresAt = computeExpiresAt(tokens);
        await updateOAuth({
          clientInformation: attempt.clientInformation,
          redirectUrl: attempt.redirectUrl,
          discoveryState: attempt.discoveryState,
          tokens,
          ...(expiresAt ? { expiresAt } : {}),
          lastError: undefined,
          updatedAt: nowIso(),
        });
      } catch (error) {
        const message = sanitizedOAuthFailure(error, "Could not complete OAuth token exchange.");
        await updateOAuth({
          ...server.oauth,
          lastError: message,
          updatedAt: nowIso(),
        }).catch(() => undefined);
        throw new GlobalMcpError({ code: "oauth_failed", message });
      }
    });

    const summary = await this.store.getSummary(attempt.serverId, this.pendingServerIds());
    if (!summary) {
      throw new GlobalMcpError({
        code: "not_found",
        message: "The MCP server was removed during sign-in.",
      });
    }
    return { serverName: attempt.serverName, summary };
  }

  async completeFromManualInput(input: {
    readonly id: GlobalMcpServerId;
    readonly callbackInput: string;
    readonly fetchFn?: FetchLike;
  }): Promise<GlobalMcpServerSummary> {
    this.pruneExpired();
    const trimmed = input.callbackInput.trim();
    let code: string | undefined;
    let state: string | undefined;
    let iss: string | undefined;
    let oauthError: string | undefined;

    if (/^https?:\/\//i.test(trimmed)) {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new GlobalMcpError({
          code: "invalid_input",
          message: "Paste the full redirect URL or authorization code from your browser.",
        });
      }
      code = parsed.searchParams.get("code") ?? undefined;
      state = parsed.searchParams.get("state") ?? undefined;
      iss = parsed.searchParams.get("iss") ?? undefined;
      oauthError = parsed.searchParams.get("error") ?? undefined;
    } else if (trimmed.includes("code=") && trimmed.includes("state=")) {
      const params = new URLSearchParams(trimmed.replace(/^\?/, ""));
      code = params.get("code") ?? undefined;
      state = params.get("state") ?? undefined;
      iss = params.get("iss") ?? undefined;
      oauthError = params.get("error") ?? undefined;
    } else {
      // Raw authorization code fallback when exactly one pending attempt exists for this server.
      const matching = [...this.pending.values()].filter((entry) => entry.serverId === input.id);
      if (matching.length !== 1) {
        throw new GlobalMcpError({
          code: "oauth_failed",
          message: "No active sign-in attempt was found for this server. Start sign-in again.",
        });
      }
      code = trimmed;
      state = matching[0]!.state;
    }

    if (!state) {
      throw new GlobalMcpError({
        code: "invalid_input",
        message: "The pasted callback is missing its state parameter. Paste the full redirect URL.",
      });
    }

    const result = await this.handleCallback({
      state,
      ...(code !== undefined ? { code } : {}),
      ...(iss !== undefined ? { iss } : {}),
      ...(oauthError !== undefined ? { error: oauthError } : {}),
      expectedServerId: input.id,
      ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    });
    return result.summary;
  }
}

function mapDiscoveredTools(
  rawTools: ReadonlyArray<{ readonly name: string; readonly description?: string | undefined }>,
): { readonly tools: ReadonlyArray<GlobalMcpDiscoveredTool>; readonly toolsTruncated: boolean } {
  const truncated = rawTools.length > GLOBAL_MCP_MAX_DISCOVERED_TOOLS;
  const tools = rawTools.slice(0, GLOBAL_MCP_MAX_DISCOVERED_TOOLS).map((tool) => ({
    name: tool.name.slice(0, 256),
    description: (tool.description ?? "")
      .replace(/[\u0000-\u001f\u007f]+/gu, " ")
      .trim()
      .slice(0, 1024),
  }));
  return { tools, toolsTruncated: truncated };
}

function sanitizeProbedServerName(raw: unknown): GlobalMcpServerName | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 64);
  if (!cleaned || !isGlobalMcpServerName(cleaned) || isReservedGlobalMcpServerName(cleaned)) {
    return null;
  }
  return GlobalMcpServerName.make(cleaned);
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= maxBytes) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } catch {
    // Best-effort read of bounded initialize payload.
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function extractInitializeServerName(text: string): GlobalMcpServerName | null {
  const candidates: Array<string> = [text.trim()];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      candidates.push(line.slice("data:".length).trim());
    }
  }
  for (const candidate of candidates) {
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(candidate) as {
        result?: { serverInfo?: { name?: unknown; version?: unknown } };
      };
      // Google's ESF proxy reports a generic StatelessServer/ESF identity; fall
      // back to deriving the display name from the server hostname instead.
      if (
        parsed.result?.serverInfo?.name === "StatelessServer" &&
        parsed.result?.serverInfo?.version === "ESF"
      ) {
        continue;
      }
      const name = sanitizeProbedServerName(parsed.result?.serverInfo?.name);
      if (name) return name;
    } catch {
      // Try next candidate line.
    }
  }
  return null;
}

/**
 * Lightweight bounded probe used by the Add MCP modal to auto-detect whether a
 * remote Streamable HTTP MCP URL works without auth, supports OAuth 2.1, or
 * requires static API key / header credentials.
 */
export async function probeRemoteMcpUrl(input: {
  readonly url: string;
  readonly fetchFn?: FetchLike;
}): Promise<GlobalMcpProbeResult> {
  const boundedFetch = makeBoundedFetch(input.fetchFn, PROBE_URL_TIMEOUT_MS);
  const tryDiscoverOAuth = async (options?: {
    readonly resourceMetadataUrl?: URL;
    readonly requireResourceMetadata?: boolean;
  }): Promise<{ readonly detected: boolean; readonly dynamicRegistrationSupported?: boolean }> => {
    try {
      const info = await discoverOAuthServerInfo(input.url, {
        ...(options?.resourceMetadataUrl
          ? { resourceMetadataUrl: options.resourceMetadataUrl }
          : {}),
        fetchFn: boundedFetch,
      });
      if (options?.requireResourceMetadata && !info.resourceMetadata) {
        return { detected: false };
      }
      const detected = Boolean(
        info.authorizationServerMetadata?.authorization_endpoint &&
        info.authorizationServerMetadata?.token_endpoint,
      );
      if (!detected) return { detected: false };
      return {
        detected: true,
        dynamicRegistrationSupported: Boolean(
          info.authorizationServerMetadata?.registration_endpoint,
        ),
      };
    } catch {
      return { detected: false };
    }
  };

  try {
    const response = await boundedFetch(input.url, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "cafe-code-probe", version: "1.0.0" },
        },
      }),
    });

    if (response.ok) {
      const bodyText = await readBoundedText(response, PROBE_MAX_RESPONSE_BYTES);
      const suggestedName = extractInitializeServerName(bodyText);
      // Some remote MCP servers (e.g. Google-hosted endpoints) allow unauthenticated
      // `initialize` and `tools/list` while gating `tools/call` behind OAuth 2.1.
      // Check RFC 9728 protected-resource metadata before assuming no auth is needed.
      const oauthInfo = await tryDiscoverOAuth({ requireResourceMetadata: true });
      if (oauthInfo.detected) {
        return {
          reachable: true,
          authMode: "oauth",
          oauthDetected: true,
          ...(oauthInfo.dynamicRegistrationSupported !== undefined
            ? { oauthDynamicRegistrationSupported: oauthInfo.dynamicRegistrationSupported }
            : {}),
          suggestedName,
        };
      }
      return {
        reachable: true,
        authMode: "none",
        oauthDetected: false,
        suggestedName,
      };
    }

    const wwwAuth = extractWWWAuthenticateParams(response);
    await response.body?.cancel().catch(() => undefined);

    if (response.status === 401 || response.status === 403) {
      const oauthInfo = await tryDiscoverOAuth(
        wwwAuth.resourceMetadataUrl
          ? { resourceMetadataUrl: wwwAuth.resourceMetadataUrl }
          : undefined,
      );
      const oauthDetected = wwwAuth.resourceMetadataUrl !== undefined || oauthInfo.detected;
      return {
        reachable: true,
        authMode: oauthDetected ? "oauth" : "headers",
        oauthDetected,
        ...(oauthInfo.dynamicRegistrationSupported !== undefined
          ? { oauthDynamicRegistrationSupported: oauthInfo.dynamicRegistrationSupported }
          : {}),
        suggestedName: null,
      };
    }

    const oauthInfo = await tryDiscoverOAuth(
      wwwAuth.resourceMetadataUrl
        ? { resourceMetadataUrl: wwwAuth.resourceMetadataUrl }
        : undefined,
    );
    if (oauthInfo.detected) {
      return {
        reachable: true,
        authMode: "oauth",
        oauthDetected: true,
        ...(oauthInfo.dynamicRegistrationSupported !== undefined
          ? { oauthDynamicRegistrationSupported: oauthInfo.dynamicRegistrationSupported }
          : {}),
        suggestedName: null,
      };
    }
    return {
      reachable: false,
      authMode: "oauth",
      oauthDetected: false,
      suggestedName: null,
    };
  } catch {
    return {
      reachable: false,
      authMode: "oauth",
      oauthDetected: false,
      suggestedName: null,
    };
  }
}

export async function testGlobalMcpServer(input: {
  readonly store: GlobalMcpStore;
  readonly id: GlobalMcpServerId;
  readonly pendingIds?: ReadonlySet<string>;
  readonly fetchFn?: FetchLike;
}): Promise<GlobalMcpTestResult> {
  const server = await input.store.getResolved(input.id);
  if (!server) {
    throw new GlobalMcpError({
      code: "not_found",
      message: "The selected MCP server no longer exists.",
    });
  }

  const refreshSummary = async (): Promise<GlobalMcpServerSummary> => {
    const summary = await input.store.getSummary(input.id, input.pendingIds);
    if (!summary) {
      throw new GlobalMcpError({
        code: "not_found",
        message: "The selected MCP server no longer exists.",
      });
    }
    return summary;
  };

  if (server.transport === "stdio") {
    const client = new Client({ name: "cafe-code-probe", version: "1.0.0" });
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    Object.assign(env, server.env);
    const transport = new StdioClientTransport({
      command: server.command,
      args: [...server.args],
      env,
      stderr: "pipe",
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const listed = await Promise.race([
        (async () => {
          await client.connect(transport);
          return await client.listTools();
        })(),
        new Promise<never>((_, reject) => {
          // Native timer boundary: bounded stdio MCP connection test timeout.
          // @effect-diagnostics-next-line globalTimers:off
          timer = setTimeout(
            () => reject(new Error("Connection timed out after 15 seconds.")),
            TEST_CONNECT_TIMEOUT_MS,
          );
        }),
      ]);
      const { tools, toolsTruncated } = mapDiscoveredTools(listed.tools);
      return {
        status: "connected",
        tools,
        toolsTruncated,
        oauthDetected: false,
        error: null,
        server: await refreshSummary(),
      };
    } catch {
      return {
        status: "failed",
        tools: [],
        toolsTruncated: false,
        oauthDetected: false,
        error: "Could not start or initialize this local MCP server.",
        server: await refreshSummary(),
      };
    } finally {
      if (timer) clearTimeout(timer);
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
    }
  }

  const boundedFetch = makeBoundedFetch(input.fetchFn, TEST_CONNECT_TIMEOUT_MS);
  const headers: Record<string, string> = { ...server.headers };

  if (server.authMode === "oauth") {
    if (!server.oauth?.tokens?.access_token && !server.oauth?.tokens?.refresh_token) {
      return {
        status: "needs_auth",
        tools: [],
        toolsTruncated: false,
        oauthDetected: true,
        error: "Sign in to connect this OAuth MCP server.",
        server: await refreshSummary(),
      };
    }
    try {
      const { accessToken } = await ensureFreshOAuthAccessToken({
        store: input.store,
        serverId: server.id,
        fetchFn: boundedFetch,
      });
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === "authorization") delete headers[key];
      }
      headers.Authorization = `Bearer ${accessToken}`;
    } catch (error) {
      const transient = isGlobalMcpError(error) && error.code === "connection_failed";
      return {
        status: transient ? "failed" : "needs_auth",
        tools: [],
        toolsTruncated: false,
        oauthDetected: !transient,
        error: isGlobalMcpError(error)
          ? error.message
          : "Sign in again to reconnect this OAuth MCP server.",
        server: await refreshSummary(),
      };
    }
  }

  const tryHttpConnect = async (requestHeaders: Record<string, string>) => {
    const client = new Client({ name: "cafe-code-probe", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: requestHeaders },
      redirectPolicy: "same-origin",
      fetch: boundedFetch,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          await client.connect(transport as Parameters<Client["connect"]>[0]);
          return await client.listTools();
        })(),
        new Promise<never>((_, reject) => {
          // Native timer boundary: bounded remote MCP connection test timeout.
          // @effect-diagnostics-next-line globalTimers:off
          timer = setTimeout(
            () => reject(new Error("Connection timed out after 15 seconds.")),
            TEST_CONNECT_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
    }
  };

  try {
    const listed = await tryHttpConnect(headers);
    const { tools, toolsTruncated } = mapDiscoveredTools(listed.tools);
    return {
      status: "connected",
      tools,
      toolsTruncated,
      oauthDetected: false,
      error: null,
      server: await refreshSummary(),
    };
  } catch (error) {
    const is401 =
      error instanceof UnauthorizedError ||
      (error instanceof StreamableHTTPError && error.code === 401);
    if (is401 && server.authMode === "oauth") {
      try {
        const failedToken = headers.Authorization?.replace(/^Bearer\s+/i, "");
        const refreshed = await ensureFreshOAuthAccessToken({
          store: input.store,
          serverId: server.id,
          forceRefresh: true,
          ...(failedToken ? { failedAccessToken: failedToken } : {}),
          fetchFn: boundedFetch,
        });
        const retryListed = await tryHttpConnect({
          ...headers,
          Authorization: `Bearer ${refreshed.accessToken}`,
        });
        const { tools, toolsTruncated } = mapDiscoveredTools(retryListed.tools);
        return {
          status: "connected",
          tools,
          toolsTruncated,
          oauthDetected: false,
          error: null,
          server: await refreshSummary(),
        };
      } catch (refreshError) {
        const transient =
          isGlobalMcpError(refreshError) && refreshError.code === "connection_failed";
        return {
          status: transient ? "failed" : "needs_auth",
          tools: [],
          toolsTruncated: false,
          oauthDetected: !transient,
          error: isGlobalMcpError(refreshError)
            ? refreshError.message
            : "Authorization expired. Sign in again.",
          server: await refreshSummary(),
        };
      }
    }
    if (is401) {
      const wwwAuth = await probeWwwAuthenticate(server, boundedFetch);
      const oauthDetected = wwwAuth.resourceMetadataUrl !== undefined || server.authMode === "none";
      return {
        status: "needs_auth",
        tools: [],
        toolsTruncated: false,
        oauthDetected,
        error: oauthDetected
          ? "This server requires authentication. Switch to OAuth and sign in, or add an Authorization header."
          : "The server rejected the configured credentials (HTTP 401).",
        server: await refreshSummary(),
      };
    }
    return {
      status: "failed",
      tools: [],
      toolsTruncated: false,
      oauthDetected: false,
      error: "Could not connect to this remote MCP server.",
      server: await refreshSummary(),
    };
  }
}
