// @effect-diagnostics nodeBuiltinImport:off
import { mkdtempSync, rmSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { GlobalMcpServerName } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it, type TestContext } from "vitest";
import { ServerConfig } from "../config.ts";
import { GlobalMcpStore } from "./globalMcpStore.ts";
import {
  globalMcpSelection,
  makeGlobalMcpSessionBindings,
  startRemoteMcpProxy,
} from "./remoteMcpProxy.ts";

function makeTempDirs(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "cafe-global-mcp-proxy-"));
  context.onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const stateDir = join(root, "userdata");
  const secretsDir = join(root, "secrets");
  return { root, stateDir, secretsDir, store: new GlobalMcpStore({ stateDir, secretsDir }) };
}

async function startUpstreamServer(
  context: TestContext,
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ readonly baseUrl: string }> {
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
    handler(req, res);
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
  return { baseUrl: `http://127.0.0.1:${address.port}` };
}

async function startOwnedProxy(
  context: TestContext,
  input: Parameters<typeof startRemoteMcpProxy>[0],
) {
  let closed = false;
  const proxy = await startRemoteMcpProxy(input);
  const closeProxy = async () => {
    if (closed) return;
    closed = true;
    await proxy.close();
  };
  const onAbort = () => {
    void closeProxy();
  };
  context.signal.addEventListener("abort", onAbort, { once: true });
  context.onTestFinished(async () => {
    context.signal.removeEventListener("abort", onAbort);
    await closeProxy();
  });
  return proxy;
}

describe("startRemoteMcpProxy", () => {
  it("enforces ephemeral bearer token and serverId binding, forwards POST/DELETE, and strips loopback auth", async (context) => {
    const { store } = makeTempDirs(context);
    const observed: Array<{
      readonly method: string;
      readonly auth?: string | undefined;
      readonly custom?: string | undefined;
      readonly sessionId?: string | undefined;
      readonly body: string;
    }> = [];

    const upstream = await startUpstreamServer(context, (req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      req.on("end", () => {
        observed.push({
          method: req.method ?? "",
          auth: req.headers.authorization,
          custom: typeof req.headers["x-team"] === "string" ? req.headers["x-team"] : undefined,
          sessionId:
            typeof req.headers["mcp-session-id"] === "string"
              ? req.headers["mcp-session-id"]
              : undefined,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "upstream-sess-1",
        });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    const serverA = await store.save({
      name: GlobalMcpServerName.make("alpha"),
      enabled: true,
      transport: "http",
      url: `${upstream.baseUrl}/mcp`,
      authMode: "headers",
      headers: [
        { name: "X-Team", value: "platform", sensitive: false },
        { name: "Authorization", value: "Bearer upstream-secret-key", sensitive: true },
      ],
    });
    const serverB = await store.save({
      name: GlobalMcpServerName.make("beta"),
      enabled: true,
      transport: "http",
      url: `${upstream.baseUrl}/mcp`,
      authMode: "none",
      headers: [],
    });

    const proxy = await startOwnedProxy(context, { store });
    const grantA = proxy.issueGrant({ serverId: serverA.id, provider: "claudeAgent" });

    // Missing / wrong token / wrong serverId are rejected with 401.
    expect((await fetch(grantA.url, { method: "POST", body: "{}" })).status).toBe(401);
    expect(
      (
        await fetch(grantA.url, {
          method: "POST",
          headers: { Authorization: "Bearer wrong-token" },
          body: "{}",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`http://127.0.0.1:${proxy.port}/mcp/remote/${serverB.id}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${grantA.token}` },
          body: "{}",
        })
      ).status,
    ).toBe(401);

    // Valid POST forwards MCP headers + injects upstream Authorization without leaking proxy token.
    const postRes = await fetch(grantA.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${grantA.token}`,
        "Content-Type": "application/json",
        "Mcp-Session-Id": "client-sess-9",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(postRes.status).toBe(200);
    expect(postRes.headers.get("mcp-session-id")).toBe("upstream-sess-1");
    expect(observed[0]).toEqual({
      method: "POST",
      auth: "Bearer upstream-secret-key",
      custom: "platform",
      sessionId: "client-sess-9",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });

    // DELETE forwards cleanly.
    const delRes = await fetch(grantA.url, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${grantA.token}` },
    });
    expect(delRes.status).toBe(200);
    expect(observed[1]?.method).toBe("DELETE");

    // Revoking the grant immediately blocks future requests.
    grantA.revoke();
    const afterRevoke = await fetch(grantA.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${grantA.token}` },
      body: "{}",
    });
    expect(afterRevoke.status).toBe(401);
  });

  it("retries once on OAuth 401 after refreshing, overrides static auth header, and never retries 500", async (context) => {
    const { store } = makeTempDirs(context);
    let currentAccessToken = "at_fresh_2";
    let refreshHits = 0;
    let mcpHits = 0;
    let return500 = false;

    const upstream = await startUpstreamServer(context, (req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      req.on("end", () => {
        if (req.url === "/token") {
          refreshHits += 1;
          currentAccessToken = `at_refreshed_${refreshHits}`;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: currentAccessToken,
              token_type: "Bearer",
              expires_in: 3600,
              refresh_token: `rt_${refreshHits + 1}`,
            }),
          );
          return;
        }
        mcpHits += 1;
        if (return500) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "boom" }));
          return;
        }
        if (req.headers.authorization !== `Bearer ${currentAccessToken}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "expired" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, auth: req.headers.authorization }));
      });
    });

    const saved = await store.save({
      name: GlobalMcpServerName.make("oauth_linear"),
      enabled: true,
      transport: "http",
      url: `${upstream.baseUrl}/mcp`,
      authMode: "oauth",
      headers: [{ name: "authorization", value: "Bearer stale-manual-header", sensitive: true }],
    });
    await store.withOAuthLock(saved.id, async ({ updateOAuth }) => {
      await updateOAuth({
        clientInformation: { client_id: "cid_1" },
        discoveryState: {
          authorizationServerUrl: upstream.baseUrl,
          authorizationServerMetadata: {
            issuer: upstream.baseUrl,
            authorization_endpoint: `${upstream.baseUrl}/authorize`,
            token_endpoint: `${upstream.baseUrl}/token`,
            response_types_supported: ["code"],
          },
        },
        tokens: {
          access_token: "at_old_1",
          token_type: "Bearer",
          refresh_token: "rt_1",
        },
        expiresAt: "2099-01-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
    });

    const proxy = await startOwnedProxy(context, { store });
    const grant = proxy.issueGrant({ serverId: saved.id, provider: "codex" });

    // Upstream rejects at_old_1 with 401 -> proxy refreshes once -> retries with at_refreshed_1 -> 200.
    const res = await fetch(grant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${grant.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, auth: "Bearer at_refreshed_1" });
    expect(refreshHits).toBe(1);
    expect(mcpHits).toBe(2);

    // 500 must NOT retry.
    return500 = true;
    const before500Hits = mcpHits;
    const errRes = await fetch(grant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${grant.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(errRes.status).toBe(500);
    expect(mcpHits).toBe(before500Hits + 1);
  });

  it("refuses upstream redirects and enforces request body size limits", async (context) => {
    const { store } = makeTempDirs(context);
    const upstream = await startUpstreamServer(context, (_req, res) => {
      res.writeHead(302, { location: "https://evil.example/steal" });
      res.end();
    });

    const saved = await store.save({
      name: GlobalMcpServerName.make("redirecting"),
      enabled: true,
      transport: "http",
      url: `${upstream.baseUrl}/mcp`,
      authMode: "headers",
      headers: [{ name: "Authorization", value: "Bearer top-secret", sensitive: true }],
    });

    const proxy = await startOwnedProxy(context, { store, maxRequestBodyBytes: 64 });
    const grant = proxy.issueGrant({ serverId: saved.id, provider: "gemini" });

    // Oversized body fails closed with 413 without contacting upstream.
    const bigRes = await fetch(grant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${grant.token}`, "Content-Type": "application/json" },
      body: "x".repeat(128),
    });
    expect(bigRes.status).toBe(413);

    // Redirect fails closed with 502 instead of following redirect with Authorization header.
    const redirectRes = await fetch(grant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${grant.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(redirectRes.status).toBe(502);
  });

  it("streams SSE responses and aborts active streams when disabled or OAuth is disconnected", async (context) => {
    const { store } = makeTempDirs(context);
    const upstream = await startUpstreamServer(context, (_req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write("data: hello\n\n");
    });

    const saved = await store.save({
      name: GlobalMcpServerName.make("sse_oauth"),
      enabled: true,
      transport: "http",
      url: `${upstream.baseUrl}/mcp`,
      authMode: "oauth",
      headers: [],
    });
    await store.withOAuthLock(saved.id, async ({ updateOAuth }) => {
      await updateOAuth({
        tokens: { access_token: "at_live", token_type: "Bearer", refresh_token: "rt_live" },
        expiresAt: "2099-01-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
    });

    const proxy = await startOwnedProxy(context, { store, sseRecheckIntervalMs: 40 });
    const grant = proxy.issueGrant({ serverId: saved.id, provider: "claudeAgent" });

    const sseRes = await fetch(grant.url, {
      method: "GET",
      headers: { Authorization: `Bearer ${grant.token}`, Accept: "text/event-stream" },
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toContain("data: hello");

    // Simulate main backend disconnecting OAuth in another process -> SSE stream must terminate!
    await store.clearOAuth(saved.id);
    const drained = await reader.read().catch(() => ({ done: true, value: undefined }));
    expect(drained.done).toBe(true);

    // Disabling server returns 403 immediately on new requests.
    await store.setEnabled(saved.id, false);
    const disabledRes = await fetch(grant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${grant.token}` },
      body: "{}",
    });
    expect(disabledRes.status).toBe(403);
  });

  it("builds per-provider session bindings from fresh disk state and revokes grants on dispose", async (context) => {
    const { stateDir, secretsDir, store } = makeTempDirs(context);
    const upstream = await startUpstreamServer(context, (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const proxy = await startOwnedProxy(context, { store });

    await store.save({
      name: GlobalMcpServerName.make("local_cli"),
      enabled: true,
      transport: "stdio",
      command: "node",
      args: ["tool.js"],
      env: [{ name: "TOKEN", value: "sec", sensitive: true }],
    });
    await store.save({
      name: GlobalMcpServerName.make("remote_api"),
      enabled: true,
      disabledProviders: ["gemini"],
      transport: "http",
      url: `${upstream.baseUrl}/mcp`,
      authMode: "headers",
      headers: [{ name: "Authorization", value: "Bearer upstream", sensitive: true }],
    });

    const configLayer = ServerConfig.layerTest(stateDir, {
      prefix: "cafe-global-mcp-bindings-",
    }).pipe(Layer.provide(NodeServices.layer));
    const bindings = await Effect.runPromise(
      makeGlobalMcpSessionBindings({
        provider: "claudeAgent",
        runtime: { store, proxy },
      }).pipe(Effect.provide(configLayer)),
    );
    expect(bindings.servers.map((entry) => entry.name)).toEqual(["local_cli", "remote_api"]);
    // The UI can distinguish a later edit without receiving the proxy
    // token, local arguments or any launch environment.
    const configured = await store.listEnabledForProvider("claudeAgent");
    expect(globalMcpSelection(bindings.servers)).toStrictEqual(
      configured.map(({ id, updatedAt }) => ({ id, updatedAt })),
    );
    const remoteBinding = bindings.servers[1]!;
    expect(remoteBinding.transport).toBe("http");
    if (remoteBinding.transport === "http") {
      expect(remoteBinding.url).toContain(`http://127.0.0.1:${proxy.port}/mcp/remote/`);
      const liveRes = await fetch(remoteBinding.url, {
        method: "POST",
        headers: remoteBinding.headers,
        body: "{}",
      });
      expect(liveRes.status).toBe(200);

      await Effect.runPromise(bindings.dispose);
      const afterDispose = await fetch(remoteBinding.url, {
        method: "POST",
        headers: remoteBinding.headers,
        body: "{}",
      });
      expect(afterDispose.status).toBe(401);
    }

    // Gemini only gets local_cli because remote_api is disabled for gemini.
    const geminiBindings = await Effect.runPromise(
      makeGlobalMcpSessionBindings({
        provider: "gemini",
        runtime: { store, proxy },
      }).pipe(Effect.provide(configLayer)),
    );
    expect(geminiBindings.servers.map((entry) => entry.name)).toEqual(["local_cli"]);
    await Effect.runPromise(geminiBindings.dispose);
  });

  it("returns 503 (not 401) on transient OAuth refresh failure and recovers on the next request", async (context) => {
    const { store } = makeTempDirs(context);
    let failTokenEndpoint = true;
    let currentAccessToken = "at_expired";

    const upstream = await startUpstreamServer(context, (req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      req.on("end", () => {
        if (req.url === "/token") {
          if (failTokenEndpoint) {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "temporarily_unavailable" }));
            return;
          }
          currentAccessToken = "at_recovered";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: currentAccessToken,
              token_type: "Bearer",
              expires_in: 3600,
              refresh_token: "rt_recovered",
            }),
          );
          return;
        }
        if (req.headers.authorization !== `Bearer ${currentAccessToken}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    const saved = await store.save({
      name: GlobalMcpServerName.make("transient_oauth"),
      enabled: true,
      transport: "http",
      url: `${upstream.baseUrl}/mcp`,
      authMode: "oauth",
      headers: [],
    });
    await store.withOAuthLock(saved.id, async ({ updateOAuth }) => {
      await updateOAuth({
        clientInformation: { client_id: "cid_transient" },
        discoveryState: {
          authorizationServerUrl: upstream.baseUrl,
          authorizationServerMetadata: {
            issuer: upstream.baseUrl,
            authorization_endpoint: `${upstream.baseUrl}/authorize`,
            token_endpoint: `${upstream.baseUrl}/token`,
            response_types_supported: ["code"],
          },
        },
        tokens: {
          access_token: "at_expired",
          token_type: "Bearer",
          refresh_token: "rt_still_good",
        },
        // Already expired -> forces proactive refresh
        expiresAt: "2020-01-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
    });

    const proxy = await startOwnedProxy(context, { store });
    const grant = proxy.issueGrant({ serverId: saved.id, provider: "gemini" });

    // Transient 503 at /token -> proxy returns 503 (NOT 401) and keeps rt_still_good.
    const duringOutage = await fetch(grant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${grant.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(duringOutage.status).toBe(503);

    // Once /token recovers, the very next request refreshes cleanly and succeeds with 200!
    failTokenEndpoint = false;
    const afterRecovery = await fetch(grant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${grant.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(afterRecovery.status).toBe(200);
    expect(await afterRecovery.json()).toEqual({ ok: true });
  });

  it("revokes only the disabled provider on provider-scoped disablement without aborting other providers", async (context) => {
    const { store } = makeTempDirs(context);
    const pendingPosts = new Map<
      string,
      {
        readonly finish: () => void;
        readonly aborted: Promise<boolean>;
      }
    >();
    const sseResponses = new Map<string, http.ServerResponse>();
    let codexPostArrived!: () => void;
    const codexPostStarted = new Promise<void>((resolve) => {
      codexPostArrived = resolve;
    });

    const upstream = await startUpstreamServer(context, (req, res) => {
      const tag =
        typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : "";
      if (req.method === "GET") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write(`data: ready-${tag}\n\n`);
        sseResponses.set(tag, res);
        req.on("close", () => {
          sseResponses.delete(tag);
        });
        return;
      }
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      req.on("end", () => {
        let resolveAborted!: (wasAborted: boolean) => void;
        const aborted = new Promise<boolean>((resolve) => {
          resolveAborted = resolve;
        });
        let finished = false;
        res.once("close", () => {
          if (!finished) resolveAborted(true);
        });
        pendingPosts.set(tag, {
          finish: () => {
            finished = true;
            resolveAborted(false);
            if (!res.destroyed && !res.writableEnded) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: true, tag }));
            }
          },
          aborted,
        });
        if (tag === "codex-post") {
          codexPostArrived();
        }
      });
    });

    const saved = await store.save({
      name: GlobalMcpServerName.make("shared_remote"),
      enabled: true,
      transport: "http",
      url: `${upstream.baseUrl}/mcp`,
      authMode: "none",
      headers: [],
    });

    const proxy = await startOwnedProxy(context, { store, sseRecheckIntervalMs: 60_000 });
    const codexGrant = proxy.issueGrant({ serverId: saved.id, provider: "codex" });
    const claudeGrant = proxy.issueGrant({ serverId: saved.id, provider: "claudeAgent" });
    const geminiGrant = proxy.issueGrant({ serverId: saved.id, provider: "gemini" });

    // Open SSE streams for both codex and claudeAgent.
    const codexSseRes = await fetch(codexGrant.url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${codexGrant.token}`,
        Accept: "text/event-stream",
        "Mcp-Session-Id": "codex-sse",
      },
    });
    expect(codexSseRes.status).toBe(200);
    const codexReader = codexSseRes.body!.getReader();
    expect(new TextDecoder().decode((await codexReader.read()).value)).toContain("ready-codex-sse");

    const claudeSseRes = await fetch(claudeGrant.url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${claudeGrant.token}`,
        Accept: "text/event-stream",
        "Mcp-Session-Id": "claude-sse",
      },
    });
    expect(claudeSseRes.status).toBe(200);
    const claudeReader = claudeSseRes.body!.getReader();
    expect(new TextDecoder().decode((await claudeReader.read()).value)).toContain(
      "ready-claude-sse",
    );

    // Start an in-flight POST for codex.
    const codexPostPromise = fetch(codexGrant.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${codexGrant.token}`,
        "Content-Type": "application/json",
        "Mcp-Session-Id": "codex-post",
      },
      body: "{}",
    });
    await codexPostStarted;

    // Disable only claudeAgent while keeping the server enabled for codex and gemini.
    await store.save({
      id: saved.id,
      name: GlobalMcpServerName.make("shared_remote"),
      enabled: true,
      disabledProviders: ["claudeAgent"],
      transport: "http",
      url: `${upstream.baseUrl}/mcp`,
      authMode: "none",
      headers: [],
    });

    // A request from the disabled provider returns 403 and aborts claudeAgent's own SSE stream...
    const claudeRejected = await fetch(claudeGrant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${claudeGrant.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(claudeRejected.status).toBe(403);
    const claudeEnded = await claudeReader.read().catch(() => ({ done: true, value: undefined }));
    expect(claudeEnded.done).toBe(true);

    // ...without aborting codex's active POST or SSE stream.
    pendingPosts.get("codex-post")?.finish();
    const codexPostRes = await codexPostPromise;
    expect(codexPostRes.status).toBe(200);
    expect(await codexPostRes.json()).toEqual({ ok: true, tag: "codex-post" });
    expect(await pendingPosts.get("codex-post")?.aborted).toBe(false);

    sseResponses.get("codex-sse")?.write("data: still-alive\n\n");
    const codexNext = await codexReader.read();
    expect(codexNext.done).toBe(false);
    expect(new TextDecoder().decode(codexNext.value)).toContain("still-alive");

    // Retiring gemini's grant returns 401 for gemini without disturbing codex.
    geminiGrant.revoke();
    const geminiRevoked = await fetch(geminiGrant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${geminiGrant.token}` },
      body: "{}",
    });
    expect(geminiRevoked.status).toBe(401);

    sseResponses.get("codex-sse")?.write("data: after-gemini-revoke\n\n");
    const codexAfterRevoke = await codexReader.read();
    expect(codexAfterRevoke.done).toBe(false);
    expect(new TextDecoder().decode(codexAfterRevoke.value)).toContain("after-gemini-revoke");

    // Whole-server disablement DOES revoke all remaining providers' active streams.
    await store.setEnabled(saved.id, false);
    const codexDisabled = await fetch(codexGrant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${codexGrant.token}` },
      body: "{}",
    });
    expect(codexDisabled.status).toBe(403);
    const codexClosed = await codexReader.read().catch(() => ({ done: true, value: undefined }));
    expect(codexClosed.done).toBe(true);
  });

  it("fails closed on config read errors without aborting other providers' active requests", async (context) => {
    const { store } = makeTempDirs(context);
    let releaseCodex!: () => void;
    let codexArrived!: () => void;
    const codexStarted = new Promise<void>((resolve) => {
      codexArrived = resolve;
    });
    const codexGate = new Promise<void>((resolve) => {
      releaseCodex = resolve;
    });
    let upstreamHits = 0;

    const upstream = await startUpstreamServer(context, (_req, res) => {
      upstreamHits += 1;
      codexArrived();
      void codexGate.then(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        }
      });
    });

    const saved = await store.save({
      name: GlobalMcpServerName.make("read_failure_remote"),
      enabled: true,
      transport: "http",
      url: `${upstream.baseUrl}/mcp`,
      authMode: "none",
      headers: [],
    });

    const originalGetResolved = store.getResolved.bind(store);
    let failReads = false;
    store.getResolved = async (id) => {
      if (failReads) {
        throw new Error("Simulated storage read failure");
      }
      return originalGetResolved(id);
    };

    const proxy = await startOwnedProxy(context, { store });
    const codexGrant = proxy.issueGrant({ serverId: saved.id, provider: "codex" });
    const claudeGrant = proxy.issueGrant({ serverId: saved.id, provider: "claudeAgent" });

    const codexPostPromise = fetch(codexGrant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${codexGrant.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    await codexStarted;

    // Simulate transient store read failure on claudeAgent's request.
    failReads = true;
    const failedReadRes = await fetch(claudeGrant.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${claudeGrant.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(failedReadRes.status).toBe(503);
    expect(upstreamHits).toBe(1);

    // Codex's in-flight request must NOT have been aborted and finishes cleanly.
    failReads = false;
    releaseCodex();
    const codexRes = await codexPostPromise;
    expect(codexRes.status).toBe(200);
    expect(await codexRes.json()).toEqual({ ok: true });
  });
});
