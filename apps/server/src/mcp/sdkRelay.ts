// Direct loopback node:http + node:net socket transport prevents Node's env
// proxy (NODE_USE_ENV_PROXY=1 / HTTP_PROXY) from ever intercepting bearer tokens.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { BRIDGE_PATHS, type BridgeTarget } from "./localBridge.ts";

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_IN_FLIGHT = 4;
const DEFAULT_BACKPRESSURE_HIGH_WATER_BYTES = 16 * 1024 * 1024;
const DEFAULT_BACKPRESSURE_HARD_LIMIT_BYTES = 32 * 1024 * 1024;
const DEFAULT_LOOPBACK_IDLE_TIMEOUT_MS = 120_000;

type RequestId = string | number;
type RpcMessage = { jsonrpc: "2.0"; id?: RequestId; method: string; params?: unknown };

export interface McpInProcessHttpTarget {
  readonly target: BridgeTarget;
  readonly url: string;
  readonly getToken: () => string;
}

export interface SdkMcpOutputBackpressure {
  /** Current bytes queued toward the Claude CLI stdin pipe. */
  readonly getQueuedBytes: () => number;
  /** Invoked if the CLI pipe stalls past the hard ceiling and this relay retires. */
  readonly onOverloaded?: () => void;
  readonly highWaterBytes?: number;
  readonly hardLimitBytes?: number;
}

interface SdkMcpTransport {
  start?: () => Promise<void>;
  send: (message: unknown) => Promise<void>;
  close?: () => Promise<void>;
  onmessage?: ((message: unknown) => void) | undefined;
  onclose?: (() => void) | undefined;
  onerror?: ((error: Error) => void) | undefined;
}

export interface SdkMcpRelayHandle {
  readonly config: McpSdkServerConfigWithInstance;
  readonly cancel: (requestId: RequestId) => void;
  readonly close: () => void;
}

interface ValidatedLoopbackTarget {
  readonly url: string;
  readonly port: number;
  readonly path: string;
  readonly token: string;
}

interface LoopbackResponse {
  readonly status: number;
  readonly body: string;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function validateInProcessHttpTarget(
  target: McpInProcessHttpTarget,
): ValidatedLoopbackTarget {
  const token = target.getToken();
  if (typeof token !== "string" || token.length < 32 || !/^[\x21-\x7e]+$/.test(token)) {
    throw new Error("Cafe Code is unavailable. Resume the Cafe chat to reconnect its tools.");
  }
  const url = new URL(target.url);
  const port = Number(url.port);
  // Mirror localBridge.ts: this relay is strictly a local loopback capability,
  // never a general HTTP client. Connections target 127.0.0.1 directly with no
  // DNS resolution, no env proxy routing, and no redirect following.
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.pathname !== BRIDGE_PATHS[target.target] ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.port ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error("Invalid Cafe MCP connection.");
  }
  return { url: url.href, port, path: url.pathname, token };
}

function postDirectLoopback(
  connection: ValidatedLoopbackTarget,
  protocolVersion: string,
  body: string,
  signal: AbortSignal,
  idleTimeoutMs: number,
): Promise<LoopbackResponse> {
  return new Promise<LoopbackResponse>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const bodyBuffer = Buffer.from(body, "utf8");
    let settled = false;
    const finish = (outcome: { ok: true; value: LoopbackResponse } | { ok: false }) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (!req.destroyed) req.setTimeout(0);
      if (outcome.ok) resolve(outcome.value);
      else reject(new Error("loopback_failed"));
    };

    const req = httpRequest({
      host: "127.0.0.1",
      port: connection.port,
      path: connection.path,
      method: "POST",
      agent: false,
      createConnection: () =>
        createConnection({ host: "127.0.0.1", port: connection.port, family: 4 }),
      headers: {
        Host: `127.0.0.1:${connection.port}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${connection.token}`,
        "MCP-Protocol-Version": protocolVersion,
        "Content-Length": String(bodyBuffer.byteLength),
        Connection: "close",
      },
    });

    req.setTimeout(idleTimeoutMs, () => {
      req.destroy();
      finish({ ok: false });
    });

    const onAbort = () => {
      req.destroy();
      finish({ ok: false });
    };
    signal.addEventListener("abort", onAbort, { once: true });

    let gotResponse = false;
    req.on("error", () => finish({ ok: false }));
    req.on("close", () => {
      if (!gotResponse && !settled) finish({ ok: false });
    });
    req.on("response", (res) => {
      gotResponse = true;
      res.on("error", () => {
        req.destroy();
        finish({ ok: false });
      });
      const status = res.statusCode ?? 0;
      // Reject redirects (3xx) just like fetch(..., { redirect: "error" }).
      if (status >= 300 && status <= 399) {
        res.destroy();
        req.destroy();
        finish({ ok: false });
        return;
      }
      if (status < 200 || status >= 300) {
        res.destroy();
        req.destroy();
        finish({ ok: true, value: { status, body: "" } });
        return;
      }
      const declaredLength = res.headers["content-length"];
      if (
        typeof declaredLength === "string" &&
        /^\d+$/.test(declaredLength) &&
        Number(declaredLength) > MAX_MESSAGE_BYTES
      ) {
        res.destroy();
        req.destroy();
        finish({ ok: false });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.byteLength;
        if (size > MAX_MESSAGE_BYTES) {
          res.destroy();
          req.destroy();
          finish({ ok: false });
          return;
        }
        chunks.push(buf);
      });
      res.on("aborted", () => finish({ ok: false }));
      res.on("close", () => {
        if (!settled) finish({ ok: false });
      });
      res.on("end", () => {
        if (!res.complete) {
          finish({ ok: false });
          return;
        }
        try {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
          finish({ ok: true, value: { status, body: text } });
        } catch {
          finish({ ok: false });
        }
      });
    });

    req.end(bodyBuffer);
  });
}

async function readBoundedFetchResponse(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_MESSAGE_BYTES) throw new Error("Cafe MCP response is too large.");
      chunks.push(value);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function applyAlwaysLoadMeta(result: Record<string, unknown>): Record<string, unknown> {
  const inner = asObject(result.result);
  if (!inner || !Array.isArray(inner.tools)) return result;
  const tools = new Array<unknown>(inner.tools.length);
  for (let i = 0; i < inner.tools.length; i += 1) {
    const entry = inner.tools[i];
    const tool = asObject(entry);
    if (!tool) {
      tools[i] = entry;
      continue;
    }
    const existingMeta = asObject(tool._meta);
    tools[i] = Object.assign({}, tool, {
      _meta: existingMeta
        ? Object.assign({ "anthropic/alwaysLoad": true }, existingMeta)
        : { "anthropic/alwaysLoad": true },
    });
  }
  return {
    ...result,
    result: {
      ...inner,
      tools,
    },
  };
}

/**
 * In-process Claude Agent SDK MCP relay backed directly by Cafe's loopback
 * stateless Streamable HTTP endpoints over raw 127.0.0.1 sockets (never via
 * environment HTTP proxies). Eliminates child processes and private temp files
 * for Claude sessions while preserving every localBridge.ts bound: loopback
 * target validation, redirect rejection, dynamic per-request token lookup,
 * 16 MiB framing ceiling, 4 in-flight cap, SDK stringified-ID collision
 * refusal, CLI stdin backpressure & hard-limit retirement, cancellation
 * propagation, no mutation retries, and fixed sanitized errors.
 */
export function makeSdkMcpRelay(options: {
  readonly name: string;
  readonly http: McpInProcessHttpTarget;
  readonly alwaysLoad?: boolean;
  readonly outputBackpressure?: SdkMcpOutputBackpressure;
  /** Idle socket timeout for direct loopback HTTP requests (defaults to 120s). */
  readonly idleTimeoutMs?: number;
  /** Invoked when a request with an id settles or is rejected so outer cancel maps can prune it. */
  readonly onRequestSettled?: (
    requestId: RequestId,
    options?: { readonly latestOnly?: boolean },
  ) => void;
  /** Test-only override; production always uses direct loopback node:http. */
  readonly fetch?: typeof fetch;
}): SdkMcpRelayHandle {
  // Key by String(id) because Claude Agent SDK keys pendingMcpResponses by
  // `${serverName}:${id}`, so concurrent `1` and `"1"` would otherwise collide.
  const pending = new Map<
    string,
    { readonly id: RequestId; readonly controller: AbortController; superseded: boolean }
  >();
  const controllers = new Set<AbortController>();
  const idleTimeoutMs = Math.max(1, options.idleTimeoutMs ?? DEFAULT_LOOPBACK_IDLE_TIMEOUT_MS);
  const highWaterBytes =
    options.outputBackpressure?.highWaterBytes ?? DEFAULT_BACKPRESSURE_HIGH_WATER_BYTES;
  const hardLimitBytes = Math.max(
    highWaterBytes,
    options.outputBackpressure?.hardLimitBytes ?? DEFAULT_BACKPRESSURE_HARD_LIMIT_BYTES,
  );
  let protocolVersion = "2025-03-26";
  let closed = false;
  let overloadedTriggered = false;
  let activeTransport: SdkMcpTransport | undefined;
  // Track bytes handed to transport.send() whose SDK microtasks have not yet
  // flushed into child.stdin.writableLength, avoiding double-counting once
  // writableLength rises above the batch baseline.
  let pendingDispatchBytes = 0;
  let batchBaselineQueued = 0;
  const pendingFlushTimers = new Set<ReturnType<typeof setImmediate>>();

  const getQueuedBytes = (): number => {
    try {
      const value = options.outputBackpressure?.getQueuedBytes() ?? 0;
      return Number.isFinite(value) && value > 0 ? value : 0;
    } catch {
      return 0;
    }
  };

  const getEffectiveQueuedBytes = (): number => {
    const currentQueued = getQueuedBytes();
    if (pendingDispatchBytes <= 0) return currentQueued;
    const observedGrowth = Math.max(0, currentQueued - batchBaselineQueued);
    const unflushed = Math.max(0, pendingDispatchBytes - observedGrowth);
    return currentQueued + unflushed;
  };

  const abortAll = () => {
    closed = true;
    for (const timer of pendingFlushTimers) clearImmediate(timer);
    pendingFlushTimers.clear();
    pendingDispatchBytes = 0;
    batchBaselineQueued = 0;
    for (const controller of controllers) controller.abort();
    controllers.clear();
    pending.clear();
  };

  const cancelRequest = (requestId: RequestId) => {
    const entry = pending.get(String(requestId));
    if (entry && entry.id === requestId) entry.controller.abort();
  };

  const retireOnOverload = () => {
    abortAll();
    activeTransport = undefined;
    if (!overloadedTriggered) {
      overloadedTriggered = true;
      try {
        options.outputBackpressure?.onOverloaded?.();
      } catch {
        /* Overload notification is best-effort after local retirement. */
      }
    }
  };

  const checkOutputOverload = (additionalBytes = 0): boolean => {
    if (!options.outputBackpressure) return false;
    const queued = getEffectiveQueuedBytes();
    if (queued >= hardLimitBytes || queued + additionalBytes > hardLimitBytes) {
      retireOnOverload();
      return true;
    }
    return false;
  };

  const sendSafe = async (
    transport: SdkMcpTransport,
    payload: unknown,
    optionsSend?: { readonly suppressWhenPressured?: boolean; readonly estimatedBytes?: number },
  ) => {
    if (closed || activeTransport !== transport) return;
    if (options.outputBackpressure) {
      const queued = getEffectiveQueuedBytes();
      if (optionsSend?.suppressWhenPressured && queued >= highWaterBytes) {
        if (queued >= hardLimitBytes) retireOnOverload();
        return;
      }
      let bytes = optionsSend?.estimatedBytes;
      if (bytes === undefined) {
        try {
          bytes = Buffer.byteLength(JSON.stringify(payload), "utf8") + 256;
        } catch {
          bytes = MAX_MESSAGE_BYTES;
        }
      }
      if (checkOutputOverload(bytes)) return;
      if (pendingDispatchBytes === 0) {
        batchBaselineQueued = getQueuedBytes();
      }
      pendingDispatchBytes += bytes;
      const charged = bytes;
      const timer = setImmediate(() => {
        pendingFlushTimers.delete(timer);
        pendingDispatchBytes = Math.max(0, pendingDispatchBytes - charged);
        if (pendingDispatchBytes === 0) batchBaselineQueued = 0;
      });
      timer.unref?.();
      pendingFlushTimers.add(timer);
    }
    try {
      await transport.send(payload);
    } catch {
      // Closed transport or retired query: abort any remaining requests.
      abortAll();
    }
  };

  const fail = (
    transport: SdkMcpTransport,
    id: RequestId | null,
    message: string,
    suppressWhenPressured = false,
  ) =>
    sendSafe(
      transport,
      { jsonrpc: "2.0", id, error: { code: -32000, message } },
      { suppressWhenPressured },
    );

  const forward = async (
    transport: SdkMcpTransport,
    message: RpcMessage,
    body: string,
    controller: AbortController,
    pendingEntry:
      | { readonly id: RequestId; readonly controller: AbortController; superseded: boolean }
      | undefined,
  ): Promise<void> => {
    let requestStarted = false;
    try {
      const connection = validateInProcessHttpTarget(options.http);
      requestStarted = true;
      let status: number;
      let text: string;
      if (options.fetch) {
        const response = await options.fetch(connection.url, {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${connection.token}`,
            "MCP-Protocol-Version": protocolVersion,
          },
          body,
          signal: controller.signal,
        });
        status = response.status;
        if (!response.ok) {
          await response.body?.cancel();
          text = "";
        } else {
          text = await readBoundedFetchResponse(response);
        }
      } else {
        const response = await postDirectLoopback(
          connection,
          protocolVersion,
          body,
          controller.signal,
          idleTimeoutMs,
        );
        status = response.status;
        text = response.body;
      }
      if (status < 200 || status >= 300) {
        if (message.id !== undefined && !pendingEntry?.superseded) {
          await fail(
            transport,
            message.id,
            status === 403
              ? "Cafe Code MCP is off or this connection is not authorized."
              : "Cafe Code MCP is unavailable. Check Settings → Cafe tools in the desktop app.",
          );
        }
        return;
      }
      if (message.id === undefined) return;
      const parsed = asObject(JSON.parse(text));
      if (parsed?.jsonrpc !== "2.0" || parsed.id !== message.id) throw new Error();
      const negotiated = asObject(parsed.result)?.protocolVersion;
      if (
        message.method === "initialize" &&
        typeof negotiated === "string" &&
        negotiated.length > 0 &&
        negotiated.length <= 64 &&
        /^[\x21-\x7e]+$/.test(negotiated)
      ) {
        protocolVersion = negotiated;
      }
      if (pendingEntry?.superseded) return;
      const outgoing =
        options.alwaysLoad && message.method === "tools/list"
          ? applyAlwaysLoadMeta(parsed)
          : parsed;
      await sendSafe(transport, outgoing);
    } catch {
      if (message.id !== undefined && !pendingEntry?.superseded) {
        await fail(
          transport,
          message.id,
          controller.signal.aborted
            ? "Cafe MCP request was cancelled; already-started work may still finish."
            : requestStarted && message.method === "tools/call"
              ? "The Cafe MCP connection was lost. The tool may have completed; check its result before repeating the action."
              : "Cafe Code MCP is unavailable. Open the desktop app and check Settings → Cafe tools.",
        );
      }
    } finally {
      controllers.delete(controller);
      if (message.id !== undefined) {
        const key = String(message.id);
        if (pending.get(key)?.controller === controller) pending.delete(key);
        options.onRequestSettled?.(message.id);
      }
    }
  };

  const handleMessage = (transport: SdkMcpTransport, raw: unknown) => {
    if (closed || activeTransport !== transport) return;
    if (checkOutputOverload()) return;
    const value = asObject(raw);
    if (
      value?.jsonrpc !== "2.0" ||
      typeof value.method !== "string" ||
      (value.id !== undefined &&
        typeof value.id !== "string" &&
        !(typeof value.id === "number" && Number.isFinite(value.id)))
    ) {
      void fail(transport, null, "Invalid MCP request.", true);
      return;
    }
    const message = value as RpcMessage;
    if (message.method === "notifications/cancelled") {
      const requestId = asObject(message.params)?.requestId;
      if (typeof requestId === "string" || typeof requestId === "number") {
        cancelRequest(requestId);
      }
      return;
    }
    const key = message.id !== undefined ? String(message.id) : undefined;
    const duplicateEntry = key !== undefined ? pending.get(key) : undefined;
    if (duplicateEntry !== undefined) {
      // The pinned SDK overwrote pendingMcpResponses for this stringified key
      // before invoking onmessage; suppress the superseded original's late
      // reply so sendMcpServerMessageToCli cannot turn it into a stray request.
      duplicateEntry.superseded = true;
      if (message.id !== undefined) {
        void fail(transport, message.id, "Cafe MCP is busy. Wait for the pending requests.", false);
        options.onRequestSettled?.(message.id, { latestOnly: true });
      }
      return;
    }
    if (
      (options.outputBackpressure !== undefined && getEffectiveQueuedBytes() >= highWaterBytes) ||
      controllers.size >= MAX_IN_FLIGHT
    ) {
      if (message.id !== undefined) {
        // Settle the SDK's pendingMcpResponses entry cleanly; sendSafe still
        // retires the query if accumulated output exceeds hardLimitBytes.
        void fail(transport, message.id, "Cafe MCP is busy. Wait for the pending requests.", false);
        options.onRequestSettled?.(message.id, { latestOnly: true });
      }
      return;
    }
    let body: string;
    try {
      body = JSON.stringify(message);
    } catch {
      if (message.id !== undefined) {
        void fail(transport, message.id, "Invalid MCP request.", false);
        options.onRequestSettled?.(message.id, { latestOnly: true });
      }
      return;
    }
    if (Buffer.byteLength(body, "utf8") > MAX_MESSAGE_BYTES) {
      if (message.id !== undefined) {
        void fail(transport, message.id, "Cafe MCP input is too large.", false);
        options.onRequestSettled?.(message.id, { latestOnly: true });
      }
      return;
    }
    const controller = new AbortController();
    controllers.add(controller);
    let pendingEntry:
      | { readonly id: RequestId; readonly controller: AbortController; superseded: boolean }
      | undefined;
    if (key !== undefined && message.id !== undefined) {
      pendingEntry = { id: message.id, controller, superseded: false };
      pending.set(key, pendingEntry);
    }
    void forward(transport, message, body, controller, pendingEntry);
  };

  // Claude Agent SDK's connectSdkMcpServer() interacts with `instance` strictly
  // via `instance.connect(transport)` (sdk.mjs). Keeping this relay protocol-only
  // lets Cafe's HTTP endpoints remain the single MCP server implementation.
  const relayInstance = {
    connect: async (transport: SdkMcpTransport): Promise<void> => {
      if (closed) throw new Error("Cafe MCP relay is closed.");
      activeTransport = transport;
      transport.onmessage = (message: unknown) => handleMessage(transport, message);
      transport.onclose = () => {
        if (activeTransport === transport) activeTransport = undefined;
        abortAll();
      };
      transport.onerror = () => {
        if (activeTransport === transport) activeTransport = undefined;
        abortAll();
      };
      try {
        await transport.start?.();
      } catch (error) {
        if (activeTransport === transport) activeTransport = undefined;
        abortAll();
        throw error;
      }
    },
    close: async (): Promise<void> => {
      abortAll();
      activeTransport = undefined;
    },
  };

  return {
    config: {
      type: "sdk",
      name: options.name,
      instance: relayInstance as unknown as McpSdkServerConfigWithInstance["instance"],
    },
    cancel: cancelRequest,
    close: () => {
      abortAll();
      activeTransport = undefined;
    },
  };
}
