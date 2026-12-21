// Direct local socket ownership keeps inherited environment proxies outside the bearer path.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import type { Readable, Writable } from "node:stream";
import { readMcpFile } from "./privateFiles.ts";

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_IN_FLIGHT = 4;
const LOOPBACK_IDLE_TIMEOUT_MS = 120_000;
type LoopbackResponse = { status: number; body: string };

export type BridgeTarget = "cafe-code" | "cafe-scheduling" | "cafe-visualizations";
export const BRIDGE_PATHS: Record<BridgeTarget, string> = {
  "cafe-code": "/mcp",
  "cafe-scheduling": "/mcp/scheduling",
  "cafe-visualizations": "/mcp/visualizations",
};

type RequestId = string | number;
type RpcMessage = { jsonrpc: "2.0"; id?: RequestId; method: string; params?: unknown };

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export async function readBridgeConnection(
  connectionPath: string,
  target: BridgeTarget = "cafe-code",
): Promise<{ url: string; token: string }> {
  const raw = await readMcpFile(connectionPath, { private: true, maxBytes: 16 * 1024 });
  const connection = object(JSON.parse(raw ?? "null"));
  if (
    typeof connection?.url !== "string" ||
    typeof connection.token !== "string" ||
    connection.token.length < 32 ||
    !/^[\x21-\x7e]+$/.test(connection.token)
  ) {
    throw new Error(
      "Cafe Code is unavailable. Resume the Cafe chat to reconnect its management tools.",
    );
  }
  const url = new URL(connection.url);
  // The transport makes a direct request to this validated loopback target.
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.pathname !== BRIDGE_PATHS[target] ||
    (target !== "cafe-code" && connection.audience !== target) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.port ||
    Number(url.port) === 0
  ) {
    throw new Error("Invalid Cafe MCP connection.");
  }
  return { url: url.href, token: connection.token };
}

function postDirectLoopback(
  connection: { url: string; token: string },
  protocolVersion: string,
  body: string,
  signal: AbortSignal,
): Promise<LoopbackResponse> {
  return new Promise<LoopbackResponse>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const bodyBuffer = Buffer.from(body, "utf8");
    const url = new URL(connection.url);
    const port = Number(url.port);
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
      port,
      path: url.pathname,
      method: "POST",
      agent: false,
      createConnection: () => createConnection({ host: "127.0.0.1", port, family: 4 }),
      headers: {
        Host: `127.0.0.1:${port}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${connection.token}`,
        "MCP-Protocol-Version": protocolVersion,
        "Content-Length": String(bodyBuffer.byteLength),
        Connection: "close",
      },
    });

    req.setTimeout(LOOPBACK_IDLE_TIMEOUT_MS, () => {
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

async function readResponse(response: Response): Promise<string> {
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

/**
 * A bounded stdio-to-stateless-HTTP relay, not a second MCP implementation.
 * Cafe's SDK server handles initialize, discovery, tool results (including
 * images), and protocol validation. Requests are never replayed: a lost
 * response does not prove that a mutating tool failed to run.
 */
export async function runLocalBridge(options: {
  readonly connectionPath: string;
  readonly target?: BridgeTarget;
  readonly input: Readable;
  readonly output: Writable;
  readonly fetch?: typeof fetch;
}): Promise<void> {
  const pending = new Map<RequestId, AbortController>();
  const controllers = new Set<AbortController>();
  const tasks = new Set<Promise<void>>();
  let protocolVersion = "2025-03-26";
  let writes = Promise.resolve();
  const send = (message: unknown) => {
    writes = writes.then(
      () =>
        new Promise<void>((resolve, reject) => {
          options.output.write(`${JSON.stringify(message)}\n`, (error) =>
            error ? reject(error) : resolve(),
          );
        }),
    );
    return writes;
  };
  const fail = (id: RequestId | null, message: string) =>
    send({ jsonrpc: "2.0", id, error: { code: -32000, message } });

  const forward = async (message: RpcMessage, controller: AbortController): Promise<void> => {
    let requestStarted = false;
    try {
      const connection = await readBridgeConnection(options.connectionPath, options.target);
      requestStarted = true;
      const body = JSON.stringify(message);
      const { status, body: responseBody } = options.fetch
        ? await options
            .fetch(connection.url, {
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
            })
            .then(async (response) => {
              if (response.ok)
                return { status: response.status, body: await readResponse(response) };
              await response.body?.cancel();
              return { status: response.status, body: "" };
            })
        : await postDirectLoopback(connection, protocolVersion, body, controller.signal);
      if (status < 200 || status >= 300) {
        if (message.id !== undefined)
          await fail(
            message.id,
            status === 403
              ? "Cafe Code MCP is off or this connection is not authorized."
              : "Cafe Code MCP is unavailable. Check the Cafe server connection.",
          );
        return;
      }
      if (message.id === undefined) return;
      const result = object(JSON.parse(responseBody));
      if (result?.jsonrpc !== "2.0" || result.id !== message.id) throw new Error();
      const negotiated = object(result.result)?.protocolVersion;
      if (
        message.method === "initialize" &&
        typeof negotiated === "string" &&
        negotiated.length <= 64 &&
        /^[\x21-\x7e]+$/.test(negotiated)
      ) {
        protocolVersion = negotiated;
      }
      await send(result);
    } catch {
      if (message.id !== undefined)
        await fail(
          message.id,
          controller.signal.aborted
            ? "Cafe MCP request was cancelled; already-started work may still finish."
            : // An unreadable session file fails before HTTP. Once admitted,
              // never imply that it is safe to replay a lost tool response.
              !requestStarted
              ? "Cafe Code MCP is unavailable. This session's connection could not be read. No request was sent. Start a new provider session to reconnect."
              : message.method === "tools/call"
                ? "The Cafe MCP connection was lost. The tool may have completed; check its result before repeating the action."
                : "Cafe Code MCP is unavailable. Check the Cafe server connection.",
        );
    } finally {
      controllers.delete(controller);
      if (message.id !== undefined) pending.delete(message.id);
    }
  };

  // Geometric growth keeps fragmented input linear in its size. Repeatedly
  // concatenating the entire partial line makes large tool arguments quadratic.
  const initialBufferSize = 8192;
  let buffer = Buffer.alloc(initialBufferSize);
  let used = 0;
  const onOutputError = () => {
    for (const controller of controllers) controller.abort();
    options.input.destroy();
  };
  options.output.on("error", onOutputError);
  try {
    for await (const rawChunk of options.input) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(10, offset);
        const end = newline === -1 ? chunk.length : newline;
        const required = used + end - offset;
        if (required > MAX_MESSAGE_BYTES) throw new Error("Cafe MCP input is too large.");
        if (required > buffer.length) {
          const grown = Buffer.alloc(
            Math.min(MAX_MESSAGE_BYTES, Math.max(required, buffer.length * 2)),
          );
          buffer.copy(grown, 0, 0, used);
          buffer = grown;
        }
        chunk.copy(buffer, used, offset, end);
        used = required;
        offset = end + 1;
        if (newline === -1) break;
        const line = buffer.subarray(0, used).toString("utf8");
        used = 0;
        if (buffer.length > initialBufferSize) buffer = Buffer.alloc(initialBufferSize);
        if (!line.trim()) continue;
        let value: Record<string, unknown> | undefined;
        try {
          value = object(JSON.parse(line));
        } catch {
          /* Only a fixed protocol error is emitted. */
        }
        if (
          value?.jsonrpc !== "2.0" ||
          typeof value.method !== "string" ||
          (value.id !== undefined &&
            typeof value.id !== "string" &&
            !(typeof value.id === "number" && Number.isFinite(value.id)))
        ) {
          await fail(null, "Invalid MCP request.");
          continue;
        }
        const message = value as RpcMessage;
        if (message.method === "notifications/cancelled") {
          const requestId = object(message.params)?.requestId;
          if (typeof requestId === "string" || typeof requestId === "number")
            pending.get(requestId)?.abort();
          continue;
        }
        if (tasks.size >= MAX_IN_FLIGHT || (message.id !== undefined && pending.has(message.id))) {
          if (message.id !== undefined)
            await fail(message.id, "Cafe MCP is busy. Wait for the pending requests.");
          continue;
        }
        const controller = new AbortController();
        controllers.add(controller);
        if (message.id !== undefined) pending.set(message.id, controller);
        const task = forward(message, controller);
        tasks.add(task);
        void task
          .finally(() => {
            tasks.delete(task);
          })
          .catch(() => undefined);
      }
    }
  } finally {
    // EOF means the owning provider has gone away, not a detached handoff.
    // Close all outstanding HTTP requests instead of keeping an orphan alive.
    for (const controller of controllers) controller.abort();
    await Promise.allSettled(tasks);
    try {
      await writes;
    } finally {
      options.output.off("error", onOutputError);
    }
  }
}
