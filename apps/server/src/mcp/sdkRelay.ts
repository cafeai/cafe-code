import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { BRIDGE_PATHS, type BridgeTarget } from "./localBridge.ts";

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_IN_FLIGHT = 4;

type RequestId = string | number;
type RpcMessage = { jsonrpc: "2.0"; id?: RequestId; method: string; params?: unknown };

export interface McpInProcessHttpTarget {
  readonly target: BridgeTarget;
  readonly url: string;
  readonly getToken: () => string;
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
  readonly close: () => void;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function validateInProcessHttpTarget(target: McpInProcessHttpTarget): {
  readonly url: string;
  readonly token: string;
} {
  const token = target.getToken();
  if (typeof token !== "string" || token.length < 32 || /[\r\n\0]/.test(token)) {
    throw new Error("Cafe Code is unavailable. Resume the Cafe chat to reconnect its tools.");
  }
  const url = new URL(target.url);
  // Mirror localBridge.ts: this relay is strictly a local loopback capability,
  // never a general HTTP client. Redirects are also rejected on every fetch.
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.pathname !== BRIDGE_PATHS[target.target] ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.port ||
    Number(url.port) === 0
  ) {
    throw new Error("Invalid Cafe MCP connection.");
  }
  return { url: url.href, token };
}

async function readBoundedResponse(response: Response): Promise<string> {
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
    return Buffer.concat(chunks).toString("utf8");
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
 * stateless Streamable HTTP endpoints. Eliminates child processes and private
 * temp files for Claude sessions while preserving every localBridge.ts bound:
 * loopback-only target validation, redirect rejection, dynamic per-request
 * token lookup (live rotation + synchronous post-dispose refusal), 16 MiB
 * framing ceiling, 4 in-flight cap, duplicate-ID refusal, cancellation
 * propagation, no mutation retries, and fixed sanitized errors.
 */
export function makeSdkMcpRelay(options: {
  readonly name: string;
  readonly http: McpInProcessHttpTarget;
  readonly alwaysLoad?: boolean;
  readonly fetch?: typeof fetch;
}): SdkMcpRelayHandle {
  const fetchRequest = options.fetch ?? fetch;
  const pending = new Map<RequestId, AbortController>();
  const controllers = new Set<AbortController>();
  let protocolVersion = "2025-03-26";
  let closed = false;
  let activeTransport: SdkMcpTransport | undefined;

  const abortAll = () => {
    closed = true;
    for (const controller of controllers) controller.abort();
    controllers.clear();
    pending.clear();
  };

  const sendSafe = async (transport: SdkMcpTransport, payload: unknown) => {
    if (closed || activeTransport !== transport) return;
    try {
      await transport.send(payload);
    } catch {
      // Closed transport or retired query: abort any remaining requests.
      abortAll();
    }
  };

  const fail = (transport: SdkMcpTransport, id: RequestId | null, message: string) =>
    sendSafe(transport, { jsonrpc: "2.0", id, error: { code: -32000, message } });

  const forward = async (
    transport: SdkMcpTransport,
    message: RpcMessage,
    body: string,
    controller: AbortController,
  ): Promise<void> => {
    let requestStarted = false;
    try {
      const connection = validateInProcessHttpTarget(options.http);
      requestStarted = true;
      const response = await fetchRequest(connection.url, {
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
      if (!response.ok) {
        await response.body?.cancel();
        if (message.id !== undefined) {
          await fail(
            transport,
            message.id,
            response.status === 403
              ? "Cafe Code MCP is off or this connection is not authorized."
              : "Cafe Code MCP is unavailable. Check Settings → Cafe tools in the desktop app.",
          );
        }
        return;
      }
      const text = await readBoundedResponse(response);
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
      const outgoing =
        options.alwaysLoad && message.method === "tools/list"
          ? applyAlwaysLoadMeta(parsed)
          : parsed;
      await sendSafe(transport, outgoing);
    } catch {
      if (message.id !== undefined) {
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
      if (message.id !== undefined && pending.get(message.id) === controller) {
        pending.delete(message.id);
      }
    }
  };

  const handleMessage = (transport: SdkMcpTransport, raw: unknown) => {
    if (closed || activeTransport !== transport) return;
    const value = asObject(raw);
    if (
      value?.jsonrpc !== "2.0" ||
      typeof value.method !== "string" ||
      (value.id !== undefined &&
        typeof value.id !== "string" &&
        !(typeof value.id === "number" && Number.isFinite(value.id)))
    ) {
      void fail(transport, null, "Invalid MCP request.");
      return;
    }
    const message = value as RpcMessage;
    if (message.method === "notifications/cancelled") {
      const requestId = asObject(message.params)?.requestId;
      if (typeof requestId === "string" || typeof requestId === "number") {
        pending.get(requestId)?.abort();
      }
      return;
    }
    if (
      controllers.size >= MAX_IN_FLIGHT ||
      (message.id !== undefined && pending.has(message.id))
    ) {
      if (message.id !== undefined) {
        void fail(transport, message.id, "Cafe MCP is busy. Wait for the pending requests.");
      }
      return;
    }
    let body: string;
    try {
      body = JSON.stringify(message);
    } catch {
      if (message.id !== undefined) void fail(transport, message.id, "Invalid MCP request.");
      return;
    }
    if (Buffer.byteLength(body, "utf8") > MAX_MESSAGE_BYTES) {
      if (message.id !== undefined) {
        void fail(transport, message.id, "Cafe MCP input is too large.");
      }
      return;
    }
    const controller = new AbortController();
    controllers.add(controller);
    if (message.id !== undefined) pending.set(message.id, controller);
    void forward(transport, message, body, controller);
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
    close: () => {
      abortAll();
      activeTransport = undefined;
    },
  };
}
