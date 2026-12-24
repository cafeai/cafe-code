// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GlobalMcpServerName } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/unstable/http";
import { describe, expect, it, type TestContext } from "vitest";
import {
  GlobalMcpOAuthCoordinator,
  ensureFreshOAuthAccessToken,
  probeRemoteMcpUrl,
  testGlobalMcpServer,
} from "./globalMcpOAuth.ts";
import { globalMcpOAuthCallbackRouteLayer } from "./globalMcpOAuthHttp.ts";
import { GlobalMcpService, type GlobalMcpServiceShape } from "./GlobalMcpService.ts";
import { GlobalMcpStore } from "./globalMcpStore.ts";

interface MockOAuthServerOptions {
  readonly rotateRefreshToken?: boolean;
  readonly omitRefreshTokenOnRefresh?: boolean;
  readonly omitExpiresInOnRefresh?: boolean;
  readonly initialExpiresIn?: number;
}

interface MockOAuthMcpFixture {
  readonly baseUrl: string;
  readonly mcpUrl: string;
  readonly issuer: string;
  readonly stats: {
    registerCalls: number;
    authCodeExchanges: number;
    refreshCalls: number;
    mcpCalls: number;
  };
  readonly issueAuthorizationCode: (authorizationUrl: string) => {
    readonly code: string;
    readonly state: string;
    readonly redirectUri: string;
  };
  readonly rotateAccessTokenOnServer: () => void;
  readonly getCurrentAccessToken: () => string;
}

function sha256Base64Url(input: string): string {
  return createHash("sha256").update(input).digest("base64url");
}

function makeTempStore(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "cafe-global-mcp-oauth-"));
  context.onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return new GlobalMcpStore({
    stateDir: join(root, "userdata"),
    secretsDir: join(root, "secrets"),
  });
}

async function startMockOAuthMcpServer(
  context: TestContext,
  options: MockOAuthServerOptions = {},
): Promise<MockOAuthMcpFixture> {
  const rotateRefreshToken = options.rotateRefreshToken ?? true;
  const omitRefreshTokenOnRefresh = options.omitRefreshTokenOnRefresh ?? false;
  const omitExpiresInOnRefresh = options.omitExpiresInOnRefresh ?? false;
  const initialExpiresIn = options.initialExpiresIn ?? 3600;

  let currentAccessToken = "at_initial_valid";
  let currentRefreshToken = "rt_1";
  let tokenVersion = 1;
  const registeredClients = new Map<string, { readonly redirectUris: ReadonlyArray<string> }>();
  const issuedCodes = new Map<
    string,
    {
      readonly clientId: string;
      readonly redirectUri: string;
      readonly codeChallenge: string;
      readonly resource?: string;
    }
  >();

  const stats = {
    registerCalls: 0,
    authCodeExchanges: 0,
    refreshCalls: 0,
    mcpCalls: 0,
  };

  let baseUrl = "";
  let closed = false;
  const activeResponses = new Set<http.ServerResponse>();

  const ownedSockets = new WeakSet<object>();
  const server = http.createServer((req, res) => {
    activeResponses.add(res);
    res.once("close", () => activeResponses.delete(res));
    req.on("error", () => undefined);
    res.on("error", () => undefined);
    if (req.socket && !ownedSockets.has(req.socket)) {
      ownedSockets.add(req.socket);
      req.socket.on("error", () => undefined);
    }

    void (async () => {
      const chunks: Array<Buffer> = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");

      if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            resource: `${baseUrl}/mcp`,
            authorization_servers: [baseUrl],
            scopes_supported: ["read", "write"],
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: baseUrl,
            authorization_endpoint: `${baseUrl}/authorize`,
            token_endpoint: `${baseUrl}/token`,
            registration_endpoint: `${baseUrl}/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            token_endpoint_auth_methods_supported: ["none"],
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/register") {
        stats.registerCalls += 1;
        const body = JSON.parse(rawBody || "{}") as { redirect_uris?: ReadonlyArray<string> };
        const clientId = `dcr_client_${stats.registerCalls}`;
        registeredClients.set(clientId, { redirectUris: body.redirect_uris ?? [] });
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            client_id: clientId,
            redirect_uris: body.redirect_uris ?? [],
            token_endpoint_auth_method: "none",
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/token") {
        const params = new URLSearchParams(rawBody);
        const grantType = params.get("grant_type");
        const clientId = params.get("client_id") ?? "";
        if (!registeredClients.has(clientId)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client" }));
          return;
        }
        if (grantType === "authorization_code") {
          stats.authCodeExchanges += 1;
          const code = params.get("code") ?? "";
          const verifier = params.get("code_verifier") ?? "";
          const redirectUri = params.get("redirect_uri") ?? "";
          const record = issuedCodes.get(code);
          issuedCodes.delete(code);
          if (
            !record ||
            record.clientId !== clientId ||
            record.redirectUri !== redirectUri ||
            sha256Base64Url(verifier) !== record.codeChallenge
          ) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_grant" }));
            return;
          }
          tokenVersion += 1;
          currentAccessToken = `at_v${tokenVersion}`;
          currentRefreshToken = `rt_v${tokenVersion}`;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: currentAccessToken,
              token_type: "Bearer",
              expires_in: initialExpiresIn,
              refresh_token: currentRefreshToken,
              scope: "read write",
            }),
          );
          return;
        }
        if (grantType === "refresh_token") {
          stats.refreshCalls += 1;
          const providedRefresh = params.get("refresh_token") ?? "";
          if (providedRefresh !== currentRefreshToken) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_grant" }));
            return;
          }
          tokenVersion += 1;
          currentAccessToken = `at_v${tokenVersion}`;
          if (rotateRefreshToken) {
            currentRefreshToken = `rt_v${tokenVersion}`;
          }
          const payload: Record<string, unknown> = {
            access_token: currentAccessToken,
            token_type: "Bearer",
            scope: "read write",
          };
          if (!omitExpiresInOnRefresh) {
            payload.expires_in = 3600;
          }
          if (!omitRefreshTokenOnRefresh) {
            payload.refresh_token = currentRefreshToken;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
          return;
        }
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unsupported_grant_type" }));
        return;
      }

      if (url.pathname === "/mcp") {
        stats.mcpCalls += 1;
        if (req.headers.authorization !== `Bearer ${currentAccessToken}`) {
          res.writeHead(401, {
            "content-type": "application/json",
            "www-authenticate": `Bearer realm="OAuth", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp", scope="read write"`,
          });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        if (req.method === "DELETE") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.method === "GET") {
          res.writeHead(405);
          res.end();
          return;
        }
        const rpc = JSON.parse(rawBody || "{}") as { id?: unknown; method?: string };
        if (rpc.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (rpc.method === "initialize") {
          res.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": "mock-session-1",
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "mock-linear", version: "1.0.0" },
              },
            }),
          );
          return;
        }
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  {
                    name: "list_issues",
                    description: "List Linear issues",
                    inputSchema: { type: "object" },
                  },
                  {
                    name: "create_issue",
                    description: "Create a Linear issue",
                    inputSchema: { type: "object" },
                  },
                ],
              },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }));
        return;
      }

      res.writeHead(404);
      res.end();
    })();
  });

  const closeServer = async () => {
    if (closed) return;
    closed = true;
    for (const active of activeResponses) {
      if (!active.destroyed) active.destroy();
    }
    activeResponses.clear();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
  };

  // Register retirement cleanup before async listen.
  const onAbort = () => {
    void closeServer();
  };
  context.signal.addEventListener("abort", onAbort, { once: true });
  context.onTestFinished(async () => {
    context.signal.removeEventListener("abort", onAbort);
    await closeServer();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => {
      server.off("error", reject);
      resolve();
    });
    server.listen(0, "127.0.0.1");
  });

  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    issuer: baseUrl,
    stats,
    issueAuthorizationCode: (authorizationUrl) => {
      const parsed = new URL(authorizationUrl);
      const clientId = parsed.searchParams.get("client_id") ?? "";
      const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
      const codeChallenge = parsed.searchParams.get("code_challenge") ?? "";
      const state = parsed.searchParams.get("state") ?? "";
      const resource = parsed.searchParams.get("resource") ?? undefined;
      expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
      const code = `auth_code_${issuedCodes.size + 1}_${state.slice(0, 8)}`;
      issuedCodes.set(code, {
        clientId,
        redirectUri,
        codeChallenge,
        ...(resource ? { resource } : {}),
      });
      return { code, state, redirectUri };
    },
    rotateAccessTokenOnServer: () => {
      tokenVersion += 1;
      currentAccessToken = `at_server_rotated_${tokenVersion}`;
    },
    getCurrentAccessToken: () => currentAccessToken,
  };
}

describe("GlobalMcpOAuthCoordinator & testGlobalMcpServer", () => {
  it("completes full RFC 9728 + DCR + PKCE OAuth sign-in, validates CSRF/iss, and discovers tools", async (context) => {
    const store = makeTempStore(context);
    const mock = await startMockOAuthMcpServer(context);
    const coordinator = new GlobalMcpOAuthCoordinator(store);

    const saved = await store.save({
      name: GlobalMcpServerName.make("linear"),
      enabled: true,
      transport: "http",
      url: mock.mcpUrl,
      authMode: "oauth",
      headers: [],
    });

    // Unauthenticated test reports needs_auth + oauthDetected.
    const beforeAuth = await testGlobalMcpServer({ store, id: saved.id });
    expect(beforeAuth.status).toBe("needs_auth");
    expect(beforeAuth.oauthDetected).toBe(true);

    // Start OAuth (discovers PRM + AS metadata + registers dynamic client + builds PKCE URL).
    const started = await coordinator.startOAuth({
      id: saved.id,
      defaultOrigin: "http://127.0.0.1:3773",
    });
    expect(started.callbackUrl).toBe("http://127.0.0.1:3773/api/mcp/oauth/callback");
    expect(mock.stats.registerCalls).toBe(1);
    expect(coordinator.pendingServerIds().has(saved.id)).toBe(true);

    const issued = mock.issueAuthorizationCode(started.authorizationUrl);

    // Wrong RFC 9207 issuer is rejected and consumes the single-use state nonce.
    await expect(
      coordinator.handleCallback({
        state: issued.state,
        code: issued.code,
        iss: "https://evil.issuer.example",
      }),
    ).rejects.toMatchObject({ code: "oauth_failed" });

    // Replaying the same state nonce fails.
    await expect(
      coordinator.handleCallback({
        state: issued.state,
        code: issued.code,
        iss: mock.issuer,
      }),
    ).rejects.toMatchObject({ code: "oauth_failed" });

    // Second startOAuth reuses existing DCR registration for the same redirect_uri & issuer.
    const started2 = await coordinator.startOAuth({
      id: saved.id,
      defaultOrigin: "http://127.0.0.1:3773",
    });
    expect(mock.stats.registerCalls).toBe(1);
    const issued2 = mock.issueAuthorizationCode(started2.authorizationUrl);

    const callbackResult = await coordinator.handleCallback({
      state: issued2.state,
      code: issued2.code,
      iss: mock.issuer,
    });
    expect(callbackResult.serverName).toBe("linear");
    expect(callbackResult.summary.transport === "http" && callbackResult.summary.oauthStatus).toBe(
      "connected",
    );

    // Testing now connects and discovers Linear tools.
    const connected = await testGlobalMcpServer({ store, id: saved.id });
    expect(connected.status).toBe("connected");
    expect(connected.tools.map((t) => t.name)).toEqual(["list_issues", "create_issue"]);

    // If the server invalidates the access token, testGlobalMcpServer refreshes once on 401 and succeeds.
    mock.rotateAccessTokenOnServer();
    const after401 = await testGlobalMcpServer({ store, id: saved.id });
    expect(after401.status).toBe("connected");
    expect(mock.stats.refreshCalls).toBe(1);
  });

  it("supports manual callback completion (full URL and raw code) and enforces server match", async (context) => {
    const store = makeTempStore(context);
    const mock = await startMockOAuthMcpServer(context);
    const coordinator = new GlobalMcpOAuthCoordinator(store);

    const serverA = await store.save({
      name: GlobalMcpServerName.make("linear_a"),
      enabled: true,
      transport: "http",
      url: mock.mcpUrl,
      authMode: "oauth",
      headers: [],
    });
    const serverB = await store.save({
      name: GlobalMcpServerName.make("linear_b"),
      enabled: true,
      transport: "http",
      url: mock.mcpUrl,
      authMode: "oauth",
      headers: [],
    });

    const flowA = await coordinator.startOAuth({
      id: serverA.id,
      defaultOrigin: "http://127.0.0.1:3773",
    });
    const issuedA = mock.issueAuthorizationCode(flowA.authorizationUrl);
    const fullCallback = `${issuedA.redirectUri}?code=${encodeURIComponent(issuedA.code)}&state=${encodeURIComponent(issuedA.state)}&iss=${encodeURIComponent(mock.issuer)}`;

    // Passing serverA's callback URL to serverB is rejected.
    await expect(
      coordinator.completeFromManualInput({ id: serverB.id, callbackInput: fullCallback }),
    ).rejects.toMatchObject({ code: "oauth_failed" });

    // Completing serverA with full URL succeeds (serverB check did not consume state).
    const completedA = await coordinator.completeFromManualInput({
      id: serverA.id,
      callbackInput: fullCallback,
    });
    expect(completedA.transport === "http" && completedA.oauthStatus).toBe("connected");

    // Raw code fallback works for serverB.
    const flowB = await coordinator.startOAuth({
      id: serverB.id,
      defaultOrigin: "http://127.0.0.1:3773",
    });
    const issuedB = mock.issueAuthorizationCode(flowB.authorizationUrl);
    const completedB = await coordinator.completeFromManualInput({
      id: serverB.id,
      callbackInput: issuedB.code,
    });
    expect(completedB.transport === "http" && completedB.oauthStatus).toBe("connected");
  });

  it("deduplicates concurrent rotating refresh-token refreshes across parallel callers", async (context) => {
    const store = makeTempStore(context);
    const mock = await startMockOAuthMcpServer(context, { rotateRefreshToken: true });
    const coordinator = new GlobalMcpOAuthCoordinator(store);

    const saved = await store.save({
      name: GlobalMcpServerName.make("linear"),
      enabled: true,
      transport: "http",
      url: mock.mcpUrl,
      authMode: "oauth",
      headers: [],
    });
    const flow = await coordinator.startOAuth({
      id: saved.id,
      defaultOrigin: "http://127.0.0.1:3773",
    });
    const issued = mock.issueAuthorizationCode(flow.authorizationUrl);
    await coordinator.handleCallback({ state: issued.state, code: issued.code, iss: mock.issuer });
    const staleToken = mock.getCurrentAccessToken();

    // Two concurrent forced refreshes (e.g., main backend + provider daemon) must only hit /token once.
    const [first, second] = await Promise.all([
      ensureFreshOAuthAccessToken({
        store,
        serverId: saved.id,
        forceRefresh: true,
        failedAccessToken: staleToken,
      }),
      ensureFreshOAuthAccessToken({
        store,
        serverId: saved.id,
        forceRefresh: true,
        failedAccessToken: staleToken,
      }),
    ]);

    expect(mock.stats.refreshCalls).toBe(1);
    expect(first.accessToken).toBe(mock.getCurrentAccessToken());
    expect(second.accessToken).toBe(first.accessToken);
  });

  it("preserves existing refresh token and clears stale expiresAt when AS omits both on refresh", async (context) => {
    const store = makeTempStore(context);
    const mock = await startMockOAuthMcpServer(context, {
      rotateRefreshToken: false,
      omitRefreshTokenOnRefresh: true,
      omitExpiresInOnRefresh: true,
      initialExpiresIn: 10, // Within 60s skew -> immediately due for refresh
    });
    const coordinator = new GlobalMcpOAuthCoordinator(store);

    const saved = await store.save({
      name: GlobalMcpServerName.make("linear"),
      enabled: true,
      transport: "http",
      url: mock.mcpUrl,
      authMode: "oauth",
      headers: [],
    });
    const flow = await coordinator.startOAuth({
      id: saved.id,
      defaultOrigin: "http://127.0.0.1:3773",
    });
    const issued = mock.issueAuthorizationCode(flow.authorizationUrl);
    await coordinator.handleCallback({ state: issued.state, code: issued.code, iss: mock.issuer });

    // First ensureFresh refreshes because initialExpiresIn=10s is within 60s skew.
    const refreshed = await ensureFreshOAuthAccessToken({ store, serverId: saved.id });
    expect(refreshed.refreshed).toBe(true);
    expect(mock.stats.refreshCalls).toBe(1);

    // Stale expiresAt must have been cleared, so the next call takes the fast path without refreshing!
    const fast = await ensureFreshOAuthAccessToken({ store, serverId: saved.id });
    expect(fast.refreshed).toBe(false);
    expect(mock.stats.refreshCalls).toBe(1);

    // And the preserved refresh token still works on a subsequent forced refresh.
    const forced = await ensureFreshOAuthAccessToken({
      store,
      serverId: saved.id,
      forceRefresh: true,
      failedAccessToken: fast.accessToken,
    });
    expect(forced.refreshed).toBe(true);
    expect(mock.stats.refreshCalls).toBe(2);
  });

  it("tests a real local stdio MCP child process and injects encrypted env vars", async (context) => {
    const store = makeTempStore(context);
    const stdioScript = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "stdio-test", version: "1.0.0" },
            },
          }) + "\\n");
        } else if (msg.method === "tools/list") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              tools: [{ name: "echo_" + (process.env.CAFE_TEST_SECRET || "missing"), description: "Echo tool", inputSchema: { type: "object" } }],
            },
          }) + "\\n");
        }
      });
    `;

    const saved = await store.save({
      name: GlobalMcpServerName.make("local_stdio"),
      enabled: true,
      transport: "stdio",
      command: process.execPath,
      args: ["-e", stdioScript],
      env: [{ name: "CAFE_TEST_SECRET", value: "ok42", sensitive: true }],
    });

    const result = await testGlobalMcpServer({ store, id: saved.id });
    expect(result.status).toBe("connected");
    expect(result.tools).toEqual([{ name: "echo_ok42", description: "Echo tool" }]);
  });

  it("detects OAuth requirement when testing a remote server configured with authMode=none", async (context) => {
    const store = makeTempStore(context);
    const mock = await startMockOAuthMcpServer(context);
    const saved = await store.save({
      name: GlobalMcpServerName.make("linear_no_auth"),
      enabled: true,
      transport: "http",
      url: mock.mcpUrl,
      authMode: "none",
      headers: [],
    });

    const result = await testGlobalMcpServer({ store, id: saved.id });
    expect(result.status).toBe("needs_auth");
    expect(result.oauthDetected).toBe(true);
  });

  it("serves sanitized HTML with strict CSP/no-store headers on /api/mcp/oauth/callback", async () => {
    const mockService: GlobalMcpServiceShape = {
      list: () => Effect.die("unused"),
      save: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
      setEnabled: () => Effect.die("unused"),
      test: () => Effect.die("unused"),
      probe: () => Effect.die("unused"),
      startOAuth: () => Effect.die("unused"),
      completeOAuth: () => Effect.die("unused"),
      disconnectOAuth: () => Effect.die("unused"),
      handleHttpOAuthCallback: (input) =>
        Effect.succeed({ serverName: `<script>${input.state}</script>` }),
    };

    const { handler, dispose } = HttpRouter.toWebHandler(
      globalMcpOAuthCallbackRouteLayer.pipe(
        Layer.provide(Layer.succeed(GlobalMcpService, mockService)),
      ),
    );
    try {
      const missingState = await handler(new Request("http://127.0.0.1/api/mcp/oauth/callback"));
      expect(missingState.status).toBe(400);
      expect(missingState.headers.get("cache-control")).toBe("no-store");
      expect(missingState.headers.get("content-security-policy")).toContain("default-src 'none'");

      const ok = await handler(
        new Request("http://127.0.0.1/api/mcp/oauth/callback?state=abc123&code=xyz"),
      );
      expect(ok.status).toBe(200);
      const html = await ok.text();
      expect(html).not.toContain("<script>abc123</script>");
      expect(html).toContain("&lt;script&gt;abc123&lt;/script&gt;");
    } finally {
      await dispose();
    }
  });

  it("auto-detects OAuth 2.1, static API key headers, and open remote MCP servers via probeRemoteMcpUrl", async (context) => {
    const oauthMock = await startMockOAuthMcpServer(context);
    const oauthProbe = await probeRemoteMcpUrl({ url: oauthMock.mcpUrl });
    expect(oauthProbe).toEqual({
      reachable: true,
      authMode: "oauth",
      oauthDetected: true,
      oauthDynamicRegistrationSupported: true,
      suggestedName: null,
    });

    // Open MCP server (200 OK with serverInfo.name) and static-key server (401 without OAuth).
    const ownedSockets = new WeakSet<object>();
    const openServer = http.createServer((req, res) => {
      if (req.socket && !ownedSockets.has(req.socket)) {
        ownedSockets.add(req.socket);
        req.socket.on("error", () => undefined);
      }
      if (req.url === "/open") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              serverInfo: { name: "Open Docs MCP", version: "1.0.0" },
            },
          }),
        );
        return;
      }
      if (req.url === "/apikey") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "missing api key" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const closeOpenServer = async () => {
      openServer.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        if (!openServer.listening) {
          resolve();
          return;
        }
        openServer.close(() => resolve());
      });
    };
    const onAbort = () => {
      void closeOpenServer();
    };
    context.signal.addEventListener("abort", onAbort, { once: true });
    context.onTestFinished(async () => {
      context.signal.removeEventListener("abort", onAbort);
      await closeOpenServer();
    });
    await new Promise<void>((resolve, reject) => {
      openServer.once("error", reject);
      openServer.once("listening", () => {
        openServer.off("error", reject);
        resolve();
      });
      openServer.listen(0, "127.0.0.1");
    });
    const baseUrl = `http://127.0.0.1:${(openServer.address() as AddressInfo).port}`;

    const openProbe = await probeRemoteMcpUrl({ url: `${baseUrl}/open` });
    expect(openProbe).toEqual({
      reachable: true,
      authMode: "none",
      oauthDetected: false,
      suggestedName: "open-docs-mcp",
    });

    const apiKeyProbe = await probeRemoteMcpUrl({ url: `${baseUrl}/apikey` });
    expect(apiKeyProbe).toEqual({
      reachable: true,
      authMode: "headers",
      oauthDetected: false,
      suggestedName: null,
    });
  });

  it("preserves refresh tokens across transient refresh errors and wipes tokens/client only on permanent OAuth rejections", async (context) => {
    const store = makeTempStore(context);
    const mock = await startMockOAuthMcpServer(context, { rotateRefreshToken: true });
    const coordinator = new GlobalMcpOAuthCoordinator(store);

    const saved = await store.save({
      name: GlobalMcpServerName.make("linear"),
      enabled: true,
      transport: "http",
      url: mock.mcpUrl,
      authMode: "oauth",
      headers: [],
    });
    const flow = await coordinator.startOAuth({
      id: saved.id,
      defaultOrigin: "http://127.0.0.1:3773",
    });
    const issued = mock.issueAuthorizationCode(flow.authorizationUrl);
    await coordinator.handleCallback({ state: issued.state, code: issued.code, iss: mock.issuer });
    const initialToken = mock.getCurrentAccessToken();

    // 1) Transient timeout / network failure during refresh must throw connection_failed
    //    AND keep the refresh_token intact so the next request recovers automatically.
    await expect(
      ensureFreshOAuthAccessToken({
        store,
        serverId: saved.id,
        forceRefresh: true,
        failedAccessToken: initialToken,
        fetchFn: async () => {
          throw new Error("Request timed out.");
        },
      }),
    ).rejects.toMatchObject({ code: "connection_failed" });

    const afterTransient = await store.getResolved(saved.id);
    expect(afterTransient?.transport).toBe("http");
    if (afterTransient?.transport === "http") {
      expect(afterTransient.oauth?.tokens?.refresh_token).toBeTruthy();
      expect(afterTransient.oauth?.clientInformation).toBeDefined();
    }

    // Next attempt against healthy server succeeds using the preserved refresh_token!
    const recovered = await ensureFreshOAuthAccessToken({
      store,
      serverId: saved.id,
      forceRefresh: true,
      failedAccessToken: initialToken,
    });
    expect(recovered.refreshed).toBe(true);
    expect(recovered.accessToken).toBe(mock.getCurrentAccessToken());

    // 2) Permanent invalid_client clears BOTH tokens AND stale DCR clientInformation.
    await expect(
      ensureFreshOAuthAccessToken({
        store,
        serverId: saved.id,
        forceRefresh: true,
        failedAccessToken: recovered.accessToken,
        fetchFn: async () =>
          new Response(JSON.stringify({ error: "invalid_client" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          }),
      }),
    ).rejects.toMatchObject({ code: "oauth_failed" });

    const afterInvalidClient = await store.getResolved(saved.id);
    if (afterInvalidClient?.transport === "http") {
      expect(afterInvalidClient.oauth?.tokens).toBeUndefined();
      expect(afterInvalidClient.oauth?.clientInformation).toBeUndefined();
    }
  });

  it("detects OAuth on 200-OK initialize servers with RFC 9728 metadata, sends client_secret, and requests offline access for Google", async (context) => {
    const store = makeTempStore(context);
    const seenTokenAuthHeaders: Array<string | undefined> = [];
    let refreshCounter = 0;

    // Mock Google-style MCP endpoint: initialize returns 200 OK with StatelessServer/ESF,
    // RFC 9728 metadata advertises an AS with no registration_endpoint that requires
    // client_secret_basic/client_secret_post on token exchange and refresh.
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            resource: `${origin}/mcp`,
            authorization_servers: [`${origin}/`],
            bearer_methods_supported: ["header"],
            scopes_supported: ["https://www.googleapis.com/auth/colaboratory"],
          }),
        );
        return;
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: origin,
            authorization_endpoint: `${origin}/o/oauth2/v2/auth`,
            token_endpoint: `${origin}/token`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
          }),
        );
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const chunks: Array<Buffer> = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        const authHeader = req.headers.authorization;
        seenTokenAuthHeaders.push(authHeader);
        const expectedBasic = `Basic ${Buffer.from("colab-client:GOCSPX-colab-secret").toString("base64")}`;
        const validPost =
          body.get("client_id") === "colab-client" &&
          body.get("client_secret") === "GOCSPX-colab-secret";
        if (authHeader !== expectedBasic && !validPost) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: "invalid_request",
              error_description: "client_secret is missing.",
            }),
          );
          return;
        }
        refreshCounter += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: `goog_at_${refreshCounter}`,
            refresh_token: "goog_rt_1",
            token_type: "Bearer",
            expires_in: 3600,
          }),
        );
        return;
      }
      if (url.pathname === "/mcp" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: "StatelessServer", version: "ESF" },
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const closeServer = async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
    };
    context.onTestFinished(closeServer);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.once("listening", () => {
        server.off("error", reject);
        resolve();
      });
      server.listen(0, "127.0.0.1");
    });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const mcpUrl = `${origin}/mcp`;

    // 1) Probe detects OAuth + no dynamic client registration despite 200 OK initialize,
    //    and ignores the generic StatelessServer/ESF serverInfo name.
    const probed = await probeRemoteMcpUrl({ url: mcpUrl });
    expect(probed).toEqual({
      reachable: true,
      authMode: "oauth",
      oauthDetected: true,
      oauthDynamicRegistrationSupported: false,
      suggestedName: null,
    });

    // 2) OAuth exchange + refresh both authenticate using the configured client_secret.
    const saved = await store.save({
      name: GlobalMcpServerName.make("colab"),
      enabled: true,
      transport: "http",
      url: mcpUrl,
      authMode: "oauth",
      headers: [],
      oauthClientId: "colab-client",
      oauthClientSecret: "GOCSPX-colab-secret",
    });
    const coordinator = new GlobalMcpOAuthCoordinator(store);
    const flow = await coordinator.startOAuth({
      id: saved.id,
      defaultOrigin: "http://127.0.0.1:3773",
    });
    expect(new URL(flow.authorizationUrl).searchParams.get("scope")).toBe(
      "https://www.googleapis.com/auth/colaboratory",
    );

    await coordinator.handleCallback({
      state: flow.state,
      code: "auth_code_1",
      iss: origin,
    });
    const refreshed = await ensureFreshOAuthAccessToken({
      store,
      serverId: saved.id,
      forceRefresh: true,
      failedAccessToken: "goog_at_1",
    });
    expect(refreshed.accessToken).toBe("goog_at_2");
    expect(seenTokenAuthHeaders).toHaveLength(2);

    // 3) Authorization URL targeting accounts.google.com adds access_type=offline & prompt=consent.
    const googleSaved = await store.save({
      name: GlobalMcpServerName.make("colab_google"),
      enabled: true,
      transport: "http",
      url: "https://colaboratory.googleapis.com/mcp",
      authMode: "oauth",
      headers: [],
      oauthClientId: "colab-client.apps.googleusercontent.com",
      oauthClientSecret: "GOCSPX-colab-secret",
    });
    const googleFlow = await coordinator.startOAuth({
      id: googleSaved.id,
      defaultOrigin: "http://127.0.0.1:3773",
      fetchFn: async (inputUrl) => {
        const href = String(inputUrl);
        if (href.endsWith("/.well-known/oauth-protected-resource/mcp")) {
          return new Response(
            JSON.stringify({
              resource: "https://colaboratory.googleapis.com/mcp",
              authorization_servers: ["https://accounts.google.com/"],
              scopes_supported: ["https://www.googleapis.com/auth/colaboratory"],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (href.endsWith("/.well-known/oauth-authorization-server")) {
          return new Response(
            JSON.stringify({
              issuer: "https://accounts.google.com",
              authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
              token_endpoint: "https://oauth2.googleapis.com/token",
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
              token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const parsedGoogleAuthUrl = new URL(googleFlow.authorizationUrl);
    expect(parsedGoogleAuthUrl.origin).toBe("https://accounts.google.com");
    expect(parsedGoogleAuthUrl.searchParams.get("access_type")).toBe("offline");
    expect(parsedGoogleAuthUrl.searchParams.get("prompt")).toBe("consent");
    expect(parsedGoogleAuthUrl.searchParams.get("scope")).toBe(
      "https://www.googleapis.com/auth/colaboratory",
    );
  });
});
