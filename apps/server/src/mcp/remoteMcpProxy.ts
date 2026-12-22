// Provider-runtime loopback reverse proxy for global remote MCP servers.
// Owns native loopback HTTP transport, ephemeral per-session tokens, bounded
// bodies, transparent Streamable HTTP / SSE forwarding, and single-flight OAuth refresh.
// @effect-diagnostics nodeBuiltinImport:off
import { createHash, randomBytes } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import {
  GlobalMcpError,
  type GlobalMcpProviderKind,
  type GlobalMcpServerId,
  type GlobalMcpServerName,
} from "@cafecode/contracts";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ServerConfig } from "../config.ts";
import { ensureFreshOAuthAccessToken } from "./globalMcpOAuth.ts";
import { GlobalMcpStore, type ResolvedGlobalMcpHttpServer } from "./globalMcpStore.ts";

const isGlobalMcpError = Schema.is(GlobalMcpError);
export const GLOBAL_MCP_PROXY_TOKEN_PREFIX = "cafe-global-mcp:";
const GLOBAL_MCP_PROXY_TOKEN_PATTERN = /^cafe-global-mcp:[a-f0-9]{64}$/;
const PROXY_PATH_PREFIX = "/mcp/remote/";
const MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;
const UPSTREAM_HEADER_TIMEOUT_MS = 30_000;
const SSE_RECHECK_INTERVAL_MS = 2_000;

const FORWARDED_REQUEST_HEADERS = [
  "content-type",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
] as const;

const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "cache-control",
  "retry-after",
] as const;

function tokenDigest(token: string): string {
  return createHash("sha256").update("cafe-global-mcp-proxy-v1\0").update(token).digest("hex");
}

const ownedTransportEmitters = new WeakSet<object>();

function ownTransportError(
  emitter: { on(event: "error", listener: () => void): unknown } | null | undefined,
): void {
  if (!emitter || ownedTransportEmitters.has(emitter)) return;
  ownedTransportEmitters.add(emitter);
  emitter.on("error", () => undefined);
}

function attachTransportGuards(req: http.IncomingMessage, res: http.ServerResponse): void {
  ownTransportError(req);
  ownTransportError(res);
  ownTransportError(req.socket);
}

function writeJsonError(res: http.ServerResponse, status: number, message: string): void {
  if (res.destroyed || res.writableEnded) return;
  if (!res.headersSent) {
    res.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
  }
  res.end(JSON.stringify({ error: message }));
}

async function readBoundedBody(
  req: http.IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
): Promise<
  | { readonly ok: true; readonly body: Buffer }
  | { readonly ok: false; readonly status: number; readonly message: string }
> {
  const declared = req.headers["content-length"];
  if (typeof declared === "string" && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    return { ok: false, status: 413, message: "Request body exceeds the maximum allowed size." };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      if (signal.aborted) {
        return { ok: false, status: 499, message: "Request cancelled." };
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > maxBytes) {
        return {
          ok: false,
          status: 413,
          message: "Request body exceeds the maximum allowed size.",
        };
      }
      chunks.push(buffer);
    }
    return { ok: true, body: Buffer.concat(chunks) };
  } catch {
    return { ok: false, status: 400, message: "Request body could not be read." };
  }
}

interface StoredProxyGrant {
  readonly digest: string;
  readonly serverId: GlobalMcpServerId;
  readonly provider: GlobalMcpProviderKind;
  revoked: boolean;
  readonly activeControllers: Set<AbortController>;
}

export interface RemoteMcpProxyGrant {
  readonly url: string;
  readonly token: string;
  readonly revoke: () => void;
}

export interface RemoteMcpProxyRuntime {
  readonly port: number;
  readonly issueGrant: (input: {
    readonly serverId: GlobalMcpServerId;
    readonly provider: GlobalMcpProviderKind;
  }) => RemoteMcpProxyGrant;
  readonly revokeServer: (serverId: GlobalMcpServerId, provider?: GlobalMcpProviderKind) => void;
  readonly close: () => Promise<void>;
}

export interface GlobalMcpSessionStdioBinding {
  readonly updatedAt?: string;
  readonly id: GlobalMcpServerId;
  readonly name: GlobalMcpServerName;
  readonly transport: "stdio";
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly hasSensitiveEnv: boolean;
}

export interface GlobalMcpSessionHttpBinding {
  readonly updatedAt?: string;
  readonly id: GlobalMcpServerId;
  readonly name: GlobalMcpServerName;
  readonly transport: "http";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly hasSensitiveHeaders: boolean;
}

export type GlobalMcpSessionServerBinding =
  | GlobalMcpSessionStdioBinding
  | GlobalMcpSessionHttpBinding;

// Never spread launch records here. Commands, environment values, grant URLs
// and headers are private to the exact adapter that owns the binding.
export function globalMcpSelection(servers: readonly GlobalMcpSessionServerBinding[]) {
  return servers.flatMap(({ id, updatedAt }) => (updatedAt ? [{ id, updatedAt }] : []));
}

export interface GlobalMcpSessionBindings {
  readonly servers: ReadonlyArray<GlobalMcpSessionServerBinding>;
  readonly dispose: Effect.Effect<void>;
}

async function fetchWithHeaderTimeout(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  parentSignal: AbortSignal,
  headerTimeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
  } else {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  // Native timer boundary: bounded upstream connect/response-header deadline.
  // @effect-diagnostics-next-line globalTimers:off
  const timer = setTimeout(
    () => controller.abort(new Error("Upstream timed out.")),
    headerTimeoutMs,
  );
  try {
    const response = await fetchFn(url, {
      ...init,
      redirect: "error",
      signal: controller.signal,
    });
    clearTimeout(timer);
    return response;
  } catch (error) {
    clearTimeout(timer);
    parentSignal.removeEventListener("abort", onParentAbort);
    throw error;
  }
}

export async function startRemoteMcpProxy(input: {
  readonly store: GlobalMcpStore;
  readonly fetchFn?: FetchLike;
  readonly maxRequestBodyBytes?: number;
  readonly sseRecheckIntervalMs?: number;
}): Promise<RemoteMcpProxyRuntime> {
  const fetchFn = input.fetchFn ?? fetch;
  const maxRequestBodyBytes = input.maxRequestBodyBytes ?? MAX_REQUEST_BODY_BYTES;
  const sseRecheckIntervalMs = input.sseRecheckIntervalMs ?? SSE_RECHECK_INTERVAL_MS;
  const grants = new Map<string, StoredProxyGrant>();
  let closed = false;

  const abortGrantControllers = (grant: StoredProxyGrant, reason: string) => {
    for (const controller of grant.activeControllers) {
      controller.abort(new Error(reason));
    }
    grant.activeControllers.clear();
  };

  const revokeServer = (serverId: GlobalMcpServerId, provider?: GlobalMcpProviderKind) => {
    for (const grant of grants.values()) {
      if (grant.serverId !== serverId) continue;
      if (provider !== undefined && grant.provider !== provider) continue;
      abortGrantControllers(grant, "Server disabled or removed.");
    }
  };

  type ActiveHttpServerResolution =
    | { readonly kind: "active"; readonly server: ResolvedGlobalMcpHttpServer }
    | { readonly kind: "proxy_closed" }
    | { readonly kind: "grant_revoked" }
    | { readonly kind: "read_failed" }
    | { readonly kind: "server_unavailable" }
    | { readonly kind: "provider_disabled" };

  const resolveActiveHttpServer = async (
    grant: StoredProxyGrant,
  ): Promise<ActiveHttpServerResolution> => {
    if (closed) return { kind: "proxy_closed" };
    if (grant.revoked) return { kind: "grant_revoked" };
    let resolved;
    try {
      resolved = await input.store.getResolved(grant.serverId);
    } catch {
      return { kind: "read_failed" };
    }
    if (closed) return { kind: "proxy_closed" };
    if (grant.revoked) return { kind: "grant_revoked" };
    if (!resolved || resolved.transport !== "http" || !resolved.enabled) {
      return { kind: "server_unavailable" };
    }
    if (resolved.disabledProviders.includes(grant.provider)) {
      return { kind: "provider_disabled" };
    }
    return { kind: "active", server: resolved };
  };

  const server = http.createServer((req, res) => {
    attachTransportGuards(req, res);
    void (async () => {
      if (closed) {
        writeJsonError(res, 503, "Cafe MCP proxy is shutting down.");
        return;
      }
      const method = (req.method ?? "").toUpperCase();
      if (method !== "POST" && method !== "GET" && method !== "DELETE") {
        writeJsonError(res, 405, "Method not allowed.");
        return;
      }
      const rawUrl = req.url ?? "";
      const pathname = rawUrl.split("?", 1)[0] ?? "";
      if (!pathname.startsWith(PROXY_PATH_PREFIX)) {
        writeJsonError(res, 404, "Not found.");
        return;
      }
      const serverId = pathname.slice(PROXY_PATH_PREFIX.length);
      if (!serverId || serverId.includes("/")) {
        writeJsonError(res, 404, "Not found.");
        return;
      }
      const authHeader = req.headers.authorization;
      if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
        writeJsonError(res, 401, "Missing proxy credential.");
        return;
      }
      const token = authHeader.slice("Bearer ".length).trim();
      if (!GLOBAL_MCP_PROXY_TOKEN_PATTERN.test(token)) {
        writeJsonError(res, 401, "Invalid proxy credential.");
        return;
      }
      const grant = grants.get(tokenDigest(token));
      if (!grant || grant.revoked || grant.serverId !== serverId) {
        writeJsonError(res, 401, "Proxy session is unauthorized.");
        return;
      }

      const resolution = await resolveActiveHttpServer(grant);
      if (resolution.kind !== "active") {
        switch (resolution.kind) {
          case "proxy_closed":
            writeJsonError(res, 503, "Cafe MCP proxy is shutting down.");
            return;
          case "grant_revoked":
            writeJsonError(res, 401, "Proxy session is unauthorized.");
            return;
          case "read_failed":
            writeJsonError(res, 503, "Global MCP configuration could not be loaded.");
            return;
          case "server_unavailable":
            revokeServer(grant.serverId);
            writeJsonError(res, 403, "This global MCP server is disabled or removed.");
            return;
          case "provider_disabled":
            revokeServer(grant.serverId, grant.provider);
            writeJsonError(res, 403, "This global MCP server is disabled or removed.");
            return;
        }
      }
      const activeServer = resolution.server;

      const controller = new AbortController();
      grant.activeControllers.add(controller);
      const onClientClose = () => {
        if (!res.writableEnded) {
          controller.abort(new Error("Client disconnected."));
        }
      };
      req.on("aborted", onClientClose);
      res.on("close", onClientClose);

      let sseRecheckTimer: ReturnType<typeof setInterval> | undefined;
      try {
        let body: Buffer | undefined;
        if (method === "POST") {
          const read = await readBoundedBody(req, maxRequestBodyBytes, controller.signal);
          if (!read.ok) {
            writeJsonError(res, read.status, read.message);
            return;
          }
          body = read.body;
        }

        const buildUpstreamHeaders = async (
          forceRefresh: boolean,
          failedAccessToken?: string,
        ): Promise<{ readonly headers: Record<string, string>; readonly accessToken?: string }> => {
          const headers: Record<string, string> = {};
          for (const key of FORWARDED_REQUEST_HEADERS) {
            const value = req.headers[key];
            if (typeof value === "string" && value.length > 0) {
              headers[key] = value;
            }
          }
          Object.assign(headers, activeServer.headers);
          if (activeServer.authMode === "oauth") {
            for (const key of Object.keys(headers)) {
              if (key.toLowerCase() === "authorization") {
                delete headers[key];
              }
            }
            const tokenResult = await ensureFreshOAuthAccessToken({
              store: input.store,
              serverId: activeServer.id,
              forceRefresh,
              ...(failedAccessToken ? { failedAccessToken } : {}),
              fetchFn,
            });
            headers.Authorization = `Bearer ${tokenResult.accessToken}`;
            return { headers, accessToken: tokenResult.accessToken };
          }
          return { headers };
        };

        let attemptHeaders: {
          readonly headers: Record<string, string>;
          readonly accessToken?: string;
        };
        try {
          attemptHeaders = await buildUpstreamHeaders(false);
        } catch (error) {
          if (isGlobalMcpError(error) && error.code === "connection_failed") {
            writeJsonError(res, 503, error.message);
            return;
          }
          writeJsonError(res, 401, "OAuth sign-in is required for this global MCP server.");
          return;
        }

        const dispatchUpstream = (headers: Record<string, string>) =>
          fetchWithHeaderTimeout(
            fetchFn,
            activeServer.url,
            {
              method,
              headers,
              ...(body !== undefined ? { body: new Uint8Array(body) } : {}),
            },
            controller.signal,
            UPSTREAM_HEADER_TIMEOUT_MS,
          );

        let upstream = await dispatchUpstream(attemptHeaders.headers);
        // Retry once on HTTP 401 for OAuth POST/GET/DELETE after refreshing the
        // access token under the cross-process lock (never retry 5xx/timeouts).
        if (upstream.status === 401 && activeServer.authMode === "oauth") {
          await upstream.body?.cancel().catch(() => undefined);
          try {
            const refreshed = await buildUpstreamHeaders(true, attemptHeaders.accessToken);
            upstream = await dispatchUpstream(refreshed.headers);
          } catch (error) {
            if (isGlobalMcpError(error) && error.code === "connection_failed") {
              writeJsonError(res, 503, error.message);
              return;
            }
            writeJsonError(res, 401, "OAuth authorization expired. Sign in again.");
            return;
          }
        }

        if (controller.signal.aborted || res.destroyed || res.writableEnded) {
          await upstream.body?.cancel().catch(() => undefined);
          return;
        }

        const responseHeaders: Record<string, string> = {};
        for (const key of FORWARDED_RESPONSE_HEADERS) {
          const value = upstream.headers.get(key);
          if (value !== null) responseHeaders[key] = value;
        }
        const isEventStream = (responseHeaders["content-type"] ?? "")
          .toLowerCase()
          .includes("text/event-stream");
        if (isEventStream) {
          responseHeaders["cache-control"] ??= "no-cache";
          responseHeaders.connection = "keep-alive";
        }
        res.writeHead(upstream.status, responseHeaders);

        if (!upstream.body) {
          res.end();
          return;
        }

        if (isEventStream) {
          // Periodically verify an open SSE stream still belongs to an enabled server.
          // Native timer boundary: bounded revocation check for long-lived streams.
          // @effect-diagnostics-next-line globalTimers:off
          sseRecheckTimer = setInterval(() => {
            void resolveActiveHttpServer(grant).then((stillActive) => {
              if (stillActive.kind !== "active") {
                controller.abort(new Error("Server disabled or credentials revoked."));
                return;
              }
              const oauthRevoked =
                stillActive.server.authMode === "oauth" &&
                !stillActive.server.oauth?.tokens?.access_token &&
                !stillActive.server.oauth?.tokens?.refresh_token;
              if (
                stillActive.server.url !== activeServer.url ||
                stillActive.server.authMode !== activeServer.authMode ||
                oauthRevoked
              ) {
                controller.abort(new Error("Server disabled or credentials revoked."));
              }
            });
          }, sseRecheckIntervalMs);
          sseRecheckTimer.unref?.();
        }

        const reader = upstream.body.getReader();
        try {
          while (true) {
            if (controller.signal.aborted || res.destroyed || res.writableEnded) {
              await reader.cancel().catch(() => undefined);
              break;
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0 && !res.destroyed && !res.writableEnded) {
              const ok = res.write(value);
              if (!ok) {
                await new Promise<void>((resolve) => {
                  const finish = () => {
                    res.off("drain", finish);
                    res.off("close", finish);
                    res.off("error", finish);
                    resolve();
                  };
                  res.once("drain", finish);
                  res.once("close", finish);
                  res.once("error", finish);
                });
              }
            }
          }
        } finally {
          reader.releaseLock();
        }
        if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
      } catch {
        if (!res.headersSent) {
          writeJsonError(res, 502, "Could not reach the remote MCP server.");
        } else if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
      } finally {
        if (sseRecheckTimer) clearInterval(sseRecheckTimer);
        req.off("aborted", onClientClose);
        res.off("close", onClientClose);
        grant.activeControllers.delete(controller);
      }
    })();
  });

  server.on("connection", (socket) => {
    ownTransportError(socket);
  });
  server.on("clientError", (_err, socket) => {
    if (!socket.destroyed) socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });

  const address = server.address() as AddressInfo | null;
  if (!address || typeof address.port !== "number" || address.port <= 0) {
    server.close();
    throw new Error("Could not bind loopback remote MCP proxy.");
  }
  const port = address.port;

  const issueGrant: RemoteMcpProxyRuntime["issueGrant"] = (grantInput) => {
    const token = `${GLOBAL_MCP_PROXY_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
    const digest = tokenDigest(token);
    const stored: StoredProxyGrant = {
      digest,
      serverId: grantInput.serverId,
      provider: grantInput.provider,
      revoked: false,
      activeControllers: new Set(),
    };
    grants.set(digest, stored);
    return {
      url: `http://127.0.0.1:${port}${PROXY_PATH_PREFIX}${grantInput.serverId}`,
      token,
      revoke: () => {
        stored.revoked = true;
        grants.delete(digest);
        abortGrantControllers(stored, "Session disposed.");
      },
    };
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    for (const grant of grants.values()) {
      grant.revoked = true;
      for (const controller of grant.activeControllers) {
        controller.abort(new Error("Proxy closed."));
      }
      grant.activeControllers.clear();
    }
    grants.clear();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  return { port, issueGrant, revokeServer, close };
}

interface InstalledGlobalMcpRuntime {
  readonly store: GlobalMcpStore;
  readonly proxy: RemoteMcpProxyRuntime;
}

let activeGlobalMcpRuntime: InstalledGlobalMcpRuntime | undefined;

export function readGlobalMcpProxyRuntime(): InstalledGlobalMcpRuntime | undefined {
  return activeGlobalMcpRuntime;
}

export function installGlobalMcpProxyRuntime(runtime: InstalledGlobalMcpRuntime): () => void {
  activeGlobalMcpRuntime = runtime;
  return () => {
    if (activeGlobalMcpRuntime === runtime) {
      activeGlobalMcpRuntime = undefined;
    }
  };
}

/**
 * Resolve all enabled global MCP servers for a provider opening. Reads fresh
 * from disk + encrypted vault (avoiding daemon fs.watch lag) and mints
 * per-session loopback proxy grants for every remote HTTP server.
 */
export const makeGlobalMcpSessionBindings = (input: {
  readonly provider: GlobalMcpProviderKind;
  readonly runtime?: InstalledGlobalMcpRuntime | undefined;
}): Effect.Effect<GlobalMcpSessionBindings, never, ServerConfig> =>
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const runtime = input.runtime ?? readGlobalMcpProxyRuntime();
    const store =
      runtime?.store ??
      new GlobalMcpStore({ stateDir: config.stateDir, secretsDir: config.secretsDir });
    const enabled = yield* Effect.tryPromise(() =>
      store.listEnabledForProvider(input.provider),
    ).pipe(
      Effect.catch(() =>
        Effect.logWarning("Global MCP configuration could not be loaded for this session.").pipe(
          Effect.as([] as const),
        ),
      ),
    );
    if (enabled.length === 0) {
      return { servers: [], dispose: Effect.void };
    }
    const revokers: Array<() => void> = [];
    const servers: Array<GlobalMcpSessionServerBinding> = [];
    for (const entry of enabled) {
      if (entry.transport === "stdio") {
        servers.push({
          id: entry.id,
          updatedAt: entry.updatedAt,
          name: entry.name,
          transport: "stdio",
          command: entry.command,
          args: entry.args,
          env: entry.env,
          hasSensitiveEnv: entry.hasSensitiveEnv,
        });
        continue;
      }
      if (runtime?.proxy) {
        const grant = runtime.proxy.issueGrant({
          serverId: entry.id,
          provider: input.provider,
        });
        revokers.push(grant.revoke);
        servers.push({
          id: entry.id,
          updatedAt: entry.updatedAt,
          name: entry.name,
          transport: "http",
          url: grant.url,
          headers: { Authorization: `Bearer ${grant.token}` },
          hasSensitiveHeaders: true,
        });
      } else if (entry.authMode !== "oauth") {
        // Fallback when no proxy runtime is mounted (e.g. isolated unit tests).
        servers.push({
          id: entry.id,
          updatedAt: entry.updatedAt,
          name: entry.name,
          transport: "http",
          url: entry.url,
          headers: entry.headers,
          hasSensitiveHeaders: entry.hasSensitiveHeaders,
        });
      }
    }
    const dispose = Effect.sync(() => {
      for (const revoke of revokers) revoke();
    });
    return { servers, dispose };
  }).pipe(Effect.uninterruptible);

export const GlobalMcpProxyRuntimeLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    // Only the process owning provider adapters (standalone server or detached
    // provider daemon) hosts the loopback remote MCP proxy.
    if (config.providerDaemon || config.providerSupervisor) return;
    const store = new GlobalMcpStore({
      stateDir: config.stateDir,
      secretsDir: config.secretsDir,
    });
    const proxy = yield* Effect.tryPromise(() => startRemoteMcpProxy({ store })).pipe(Effect.orDie);
    const runtime: InstalledGlobalMcpRuntime = { store, proxy };
    const uninstall = installGlobalMcpProxyRuntime(runtime);
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        uninstall();
        yield* Effect.promise(() => proxy.close()).pipe(Effect.ignore);
      }),
    );
  }),
);
