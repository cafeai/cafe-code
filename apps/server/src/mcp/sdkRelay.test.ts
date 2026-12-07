// Native HTTP fixture exercises real loopback requests, proxy bypass, and SDK query control wiring.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawn } from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { describe, expect, it, vi } from "vitest";
import { attachClaudeMcpControlCancelObserver } from "../provider/claudeQueryProcess.ts";
import { makeSdkMcpRelay, validateInProcessHttpTarget } from "./sdkRelay.ts";

interface MockTransport {
  sent: Array<Record<string, unknown>>;
  closed: boolean;
  start: () => Promise<void>;
  send: (message: unknown) => Promise<void>;
  close: () => Promise<void>;
  onmessage?: ((message: unknown) => void) | undefined;
  onclose?: (() => void) | undefined;
  onerror?: ((error: Error) => void) | undefined;
}

function makeMockTransport(): MockTransport {
  const transport: MockTransport = {
    sent: [],
    closed: false,
    start: async () => undefined,
    send: async (message: unknown) => {
      if (transport.closed) throw new Error("Transport is closed");
      transport.sent.push(message as Record<string, unknown>);
    },
    close: async () => {
      if (transport.closed) return;
      transport.closed = true;
      transport.onclose?.();
    },
  };
  return transport;
}

describe("in-process Claude SDK MCP relay", () => {
  it("validates strict loopback URLs, exact target paths, and token shape", () => {
    const validToken = "a".repeat(64);
    expect(
      validateInProcessHttpTarget({
        target: "cafe-code",
        url: "http://127.0.0.1:41234/mcp",
        getToken: () => validToken,
      }),
    ).toEqual({
      url: "http://127.0.0.1:41234/mcp",
      port: 41234,
      path: "/mcp",
      token: validToken,
    });

    for (const bad of [
      { target: "cafe-code" as const, url: "https://127.0.0.1:41234/mcp", token: validToken },
      { target: "cafe-code" as const, url: "http://localhost:41234/mcp", token: validToken },
      {
        target: "cafe-code" as const,
        url: "http://127.0.0.1:41234/mcp?token=secret",
        token: validToken,
      },
      {
        target: "cafe-code" as const,
        url: "http://127.0.0.1:41234/mcp/scheduling",
        token: validToken,
      },
      { target: "cafe-scheduling" as const, url: "http://127.0.0.1:41234/mcp", token: validToken },
      {
        target: "cafe-visualizations" as const,
        url: "http://127.0.0.1:41234/mcp/scheduling",
        token: validToken,
      },
      { target: "cafe-code" as const, url: "http://127.0.0.1:41234/mcp", token: "short" },
      {
        target: "cafe-code" as const,
        url: "http://127.0.0.1:41234/mcp",
        token: `${validToken}\r\nX-Injected: 1`,
      },
    ]) {
      expect(() =>
        validateInProcessHttpTarget({
          target: bad.target,
          url: bad.url,
          getToken: () => bad.token,
        }),
      ).toThrow();
    }
  });

  it("stamps anthropic/alwaysLoad on tools/list while preserving existing _meta and live rotated tokens", async () => {
    let currentToken = "initial-private-token-".repeat(3);
    const seenHeaders: Array<{ auth: string | null; version: string | null }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      seenHeaders.push({
        auth: headers.get("authorization"),
        version: headers.get("mcp-protocol-version"),
      });
      expect(init?.redirect).toBe("error");
      const req = JSON.parse(String(init?.body)) as { id: number; method: string };
      if (req.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          tools: [
            { name: "publish_visualization", _meta: { ui: { resourceUri: "ui://viz/1" } } },
            { name: "list_projects" },
          ],
        },
      });
    });

    const relay = makeSdkMcpRelay({
      name: "cafe-visualizations-fixture",
      http: {
        target: "cafe-visualizations",
        url: "http://127.0.0.1:22222/mcp/visualizations",
        getToken: () => currentToken,
      },
      alwaysLoad: true,
      fetch: fetchMock,
    });
    const transport = makeMockTransport();
    await (
      relay.config.instance as unknown as { connect: (t: MockTransport) => Promise<void> }
    ).connect(transport);

    transport.onmessage?.({ jsonrpc: "2.0", id: 1, method: "initialize" });
    await vi.waitFor(() => expect(transport.sent).toHaveLength(1));

    currentToken = "rotated-private-token-".repeat(3);
    transport.onmessage?.({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await vi.waitFor(() => expect(transport.sent).toHaveLength(2));

    expect(seenHeaders).toEqual([
      { auth: `Bearer ${"initial-private-token-".repeat(3)}`, version: "2025-03-26" },
      { auth: `Bearer ${"rotated-private-token-".repeat(3)}`, version: "2025-11-25" },
    ]);
    expect(transport.sent[1]).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {
        tools: [
          {
            name: "publish_visualization",
            _meta: { "anthropic/alwaysLoad": true, ui: { resourceUri: "ui://viz/1" } },
          },
          {
            name: "list_projects",
            _meta: { "anthropic/alwaysLoad": true },
          },
        ],
      },
    });
    relay.close();
  });

  it("bounds in-flight requests, refuses duplicate IDs, propagates cancellations, and aborts on close", async () => {
    const signals: AbortSignal[] = [];
    const enteredFour = Promise.withResolvers<void>();
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const signal = init!.signal!;
      signals.push(signal);
      if (signals.length === 4) enteredFour.resolve();
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });

    const relay = makeSdkMcpRelay({
      name: "cafe-code-fixture",
      http: {
        target: "cafe-code",
        url: "http://127.0.0.1:22222/mcp",
        getToken: () => "b".repeat(64),
      },
      fetch: fetchMock,
    });
    const transport = makeMockTransport();
    await (
      relay.config.instance as unknown as { connect: (t: MockTransport) => Promise<void> }
    ).connect(transport);

    transport.onmessage?.({ jsonrpc: "2.0", id: 1, method: "tools/call" });
    transport.onmessage?.({ jsonrpc: "2.0", id: 2, method: "tools/call" });
    transport.onmessage?.({ jsonrpc: "2.0", id: 3, method: "tools/call" });
    // Duplicate ID (and SDK stringified-key collision between 1 and "1") must be
    // rejected even with a free slot.
    transport.onmessage?.({ jsonrpc: "2.0", id: 1, method: "tools/call" });
    transport.onmessage?.({ jsonrpc: "2.0", id: "1", method: "tools/call" });
    transport.onmessage?.({ jsonrpc: "2.0", id: 4, method: "tools/call" });
    await enteredFour.promise;
    // 5th concurrent request exceeds MAX_IN_FLIGHT.
    transport.onmessage?.({ jsonrpc: "2.0", id: 5, method: "tools/call" });

    await vi.waitFor(() => expect(transport.sent).toHaveLength(3));
    expect(transport.sent.map((entry) => entry.id)).toEqual([1, "1", 5]);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Cancel request 2 without disturbing the others.
    transport.onmessage?.({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 2 },
    });
    await vi.waitFor(() => expect(signals[1]?.aborted).toBe(true));
    await vi.waitFor(() => expect(transport.sent).toHaveLength(4));
    expect(transport.sent[3]?.id).toBe(2);
    expect(signals[0]?.aborted).toBe(false);

    // Closing the transport aborts all remaining in-flight fetches.
    await transport.close();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it("bypasses NODE_USE_ENV_PROXY / HTTP_PROXY via direct 127.0.0.1 sockets and rejects redirects/abrupt drops", async ({
    signal,
    onTestFinished,
  }) => {
    const token = randomBytes(32).toString("hex");
    let proxyHits = 0;
    let directHits = 0;
    let mode: "ok" | "redirect" | "drop" | "oversized" = "ok";
    const proxyServer = createServer((_req, res) => {
      proxyHits += 1;
      res.writeHead(502, { Connection: "close" }).end("proxy-should-never-be-called");
    });
    proxyServer.on("connect", (_req, socket) => {
      proxyHits += 1;
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    const mcpServer = createServer((req, res) => {
      directHits += 1;
      if (req.url !== "/mcp" || req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end();
        return;
      }
      if (mode === "redirect") {
        res.writeHead(302, { Location: "http://127.0.0.1:1/steal" }).end();
        return;
      }
      if (mode === "drop") {
        res.writeHead(200, { "Content-Length": "100" });
        res.write('{"jsonrpc":"2.0"');
        req.socket.destroy();
        return;
      }
      if (mode === "oversized") {
        res.writeHead(200, { "Content-Length": String(16 * 1024 * 1024 + 1) }).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number };
        const reply = JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { direct: true } });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(reply, "utf8"),
        });
        res.end(reply);
      });
    });

    const cleanup = async () => {
      proxyServer.closeAllConnections();
      mcpServer.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve) => proxyServer.close(() => resolve())),
        new Promise<void>((resolve) => mcpServer.close(() => resolve())),
      ]);
    };
    const onAbort = () => {
      proxyServer.closeAllConnections();
      mcpServer.closeAllConnections();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    onTestFinished(async () => {
      signal.removeEventListener("abort", onAbort);
      await cleanup();
    });

    await Promise.all([
      new Promise<void>((resolve, reject) => {
        proxyServer.once("error", reject);
        proxyServer.listen(0, "127.0.0.1", resolve);
      }),
      new Promise<void>((resolve, reject) => {
        mcpServer.once("error", reject);
        mcpServer.listen(0, "127.0.0.1", resolve);
      }),
    ]);
    const proxyAddr = proxyServer.address();
    const mcpAddr = mcpServer.address();
    if (!proxyAddr || typeof proxyAddr === "string" || !mcpAddr || typeof mcpAddr === "string") {
      throw new Error("Missing loopback listener port.");
    }

    // Exercise a real Node child with NODE_USE_ENV_PROXY=1 + HTTP_PROXY set to prove
    // global fetch hits the proxy while makeSdkMcpRelay connects directly to 127.0.0.1.
    const relayModulePath = fileURLToPath(new URL("./sdkRelay.ts", import.meta.url));
    const script = `
      import { makeSdkMcpRelay } from ${JSON.stringify(relayModulePath)};
      let fetchRoutedToProxy = false;
      try {
        const fetchRes = await fetch(${JSON.stringify(`http://127.0.0.1:${mcpAddr.port}/mcp`)}, { method: "POST" });
        fetchRoutedToProxy = fetchRes.status === 502;
      } catch {
        fetchRoutedToProxy = true;
      }
      if (!fetchRoutedToProxy) throw new Error("Expected global fetch to route through trap proxy");
      const relay = makeSdkMcpRelay({
        name: "cafe-code-proxy-test",
        http: {
          target: "cafe-code",
          url: ${JSON.stringify(`http://127.0.0.1:${mcpAddr.port}/mcp`)},
          getToken: () => ${JSON.stringify(token)},
        },
      });
      const reply = await new Promise((resolve, reject) => {
        const transport = {
          send: async (msg) => resolve(msg),
          start: async () => undefined,
          close: async () => undefined,
        };
        relay.config.instance.connect(transport).then(() => {
          transport.onmessage({ jsonrpc: "2.0", id: 11, method: "tools/list" });
        }, reject);
      });
      relay.close();
      process.stdout.write(JSON.stringify(reply));
    `;
    const childResult = await new Promise<{
      readonly status: number | null;
      readonly stdout: string;
      readonly stderr: string;
    }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        env: {
          ...process.env,
          NODE_USE_ENV_PROXY: "1",
          HTTP_PROXY: `http://127.0.0.1:${proxyAddr.port}`,
          http_proxy: `http://127.0.0.1:${proxyAddr.port}`,
          NO_PROXY: "",
          no_proxy: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        killSignal: "SIGKILL",
        shell: false,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.once("error", reject);
      child.once("close", (status) => {
        resolve({ status, stdout, stderr });
      });
    });
    expect(childResult.status, childResult.stderr).toBe(0);
    expect(JSON.parse(childResult.stdout)).toEqual({
      jsonrpc: "2.0",
      id: 11,
      result: { direct: true },
    });
    // Only global fetch hit the trap proxy; the relay bypassed it and hit mcpServer directly.
    expect(proxyHits).toBe(1);
    expect(directHits).toBe(1);

    // Verify direct loopback refuses redirects, premature socket drops, and >16 MiB Content-Length.
    const relay = makeSdkMcpRelay({
      name: "cafe-code-direct-negatives",
      http: {
        target: "cafe-code",
        url: `http://127.0.0.1:${mcpAddr.port}/mcp`,
        getToken: () => token,
      },
    });
    const transport = makeMockTransport();
    await (
      relay.config.instance as unknown as { connect: (t: MockTransport) => Promise<void> }
    ).connect(transport);

    mode = "redirect";
    transport.onmessage?.({ jsonrpc: "2.0", id: 21, method: "tools/call" });
    await vi.waitFor(() => expect(transport.sent).toHaveLength(1));
    expect(transport.sent[0]).toMatchObject({ id: 21, error: { code: -32000 } });

    mode = "drop";
    transport.onmessage?.({ jsonrpc: "2.0", id: 22, method: "tools/call" });
    await vi.waitFor(() => expect(transport.sent).toHaveLength(2));
    expect(transport.sent[1]).toMatchObject({ id: 22, error: { code: -32000 } });

    mode = "oversized";
    transport.onmessage?.({ jsonrpc: "2.0", id: 23, method: "tools/list" });
    await vi.waitFor(() => expect(transport.sent).toHaveLength(3));
    expect(transport.sent[2]).toMatchObject({ id: 23, error: { code: -32000 } });
    relay.close();
  });

  it("enforces output backpressure high-water refusal, synchronous burst accounting, and hard-limit retirement", async () => {
    let queuedBytes = 0;
    let overloadedCount = 0;
    const abortedSignals: AbortSignal[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const req = JSON.parse(String(init?.body)) as { id: number; method: string };
      if (req.method === "tools/hang") {
        const signal = init!.signal!;
        abortedSignals.push(signal);
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { data: "x".repeat(900) },
      });
    });

    const relay = makeSdkMcpRelay({
      name: "cafe-code-backpressure",
      http: {
        target: "cafe-code",
        url: "http://127.0.0.1:22222/mcp",
        getToken: () => "d".repeat(64),
      },
      outputBackpressure: {
        getQueuedBytes: () => queuedBytes,
        onOverloaded: () => {
          overloadedCount += 1;
        },
        highWaterBytes: 1_500,
        hardLimitBytes: 2_600,
      },
      fetch: fetchMock,
    });
    const transport = makeMockTransport();
    await (
      relay.config.instance as unknown as { connect: (t: MockTransport) => Promise<void> }
    ).connect(transport);

    // Start one hanging in-flight request while under high-water.
    transport.onmessage?.({ jsonrpc: "2.0", id: 1, method: "tools/hang" });
    await vi.waitFor(() => expect(abortedSignals).toHaveLength(1));

    // Above high-water (but below hard limit): invalid requests (id: null) are
    // suppressed so unsolicited control_requests cannot spam a stalled CLI pipe,
    // while keyed requests get a tiny busy error without starting HTTP work.
    queuedBytes = 1_600;
    transport.onmessage?.({ jsonrpc: "2.0" });
    transport.onmessage?.({ jsonrpc: "2.0", id: 2, method: "tools/call" });
    await vi.waitFor(() => expect(transport.sent).toHaveLength(1));
    expect(transport.sent[0]).toMatchObject({
      id: 2,
      error: { message: expect.stringContaining("busy") },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(overloadedCount).toBe(0);

    // Wait for pendingDispatchBytes to flush, then verify synchronous burst
    // accounting retires before microtasks flush when replies exceed hardLimitBytes.
    await new Promise<void>((resolve) => setImmediate(resolve));
    queuedBytes = 0;
    // Two ~1200-byte replies + envelope in the same tick exceed 2_600 hardLimitBytes.
    transport.onmessage?.({ jsonrpc: "2.0", id: 3, method: "tools/call" });
    transport.onmessage?.({ jsonrpc: "2.0", id: 4, method: "tools/call" });
    transport.onmessage?.({ jsonrpc: "2.0", id: 5, method: "tools/call" });

    await vi.waitFor(() => expect(overloadedCount).toBe(1));
    expect(abortedSignals[0]?.aborted).toBe(true);
    relay.close();
  });

  it("sanitizes transport errors, never retries mutations, and fails closed after token disposal", async () => {
    let active = true;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new Error("Authorization: secret-bearer /private/path");
    });
    const relay = makeSdkMcpRelay({
      name: "cafe-code-fixture",
      http: {
        target: "cafe-code",
        url: "http://127.0.0.1:22222/mcp",
        getToken: () => {
          if (!active) throw new Error("disposed");
          return "c".repeat(64);
        },
      },
      fetch: fetchMock,
    });
    const transport = makeMockTransport();
    await (
      relay.config.instance as unknown as { connect: (t: MockTransport) => Promise<void> }
    ).connect(transport);

    transport.onmessage?.({ jsonrpc: "2.0", id: 1, method: "tools/call" });
    await vi.waitFor(() => expect(transport.sent).toHaveLength(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(transport.sent[0])).not.toContain("secret-bearer");
    expect(JSON.stringify(transport.sent[0])).not.toContain("/private/path");
    expect(JSON.stringify(transport.sent[0])).toContain("connection was lost");

    active = false;
    transport.onmessage?.({ jsonrpc: "2.0", id: 2, method: "tools/call" });
    await vi.waitFor(() => expect(transport.sent).toHaveLength(2));
    // Disposed token is refused before reaching HTTP.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(transport.sent[1])).toContain("Cafe Code MCP is unavailable");
    relay.close();
  });

  it("works end-to-end with the actual Claude Agent SDK query(), manifest capture, and mcp_message control routing", async ({
    signal,
    onTestFinished,
  }) => {
    const token = randomBytes(32).toString("hex");
    let toolCalls = 0;
    const server = createServer((request, response) => {
      void (async () => {
        if (request.url !== "/mcp" || request.headers.authorization !== `Bearer ${token}`) {
          response.writeHead(401).end();
          return;
        }
        const mcp = new McpServer({ name: "cafe-sdk-relay-fixture", version: "1" });
        mcp.registerTool(
          "probe_tool",
          { description: "Return fixture text and image", inputSchema: {} },
          async () => {
            toolCalls += 1;
            return {
              content: [
                { type: "text", text: "sdk-relay-ok" },
                {
                  type: "image",
                  mimeType: "image/png",
                  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
                },
              ],
            };
          },
        );
        const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
        response.on("close", () => {
          void mcp.close();
          void transport.close();
        });
        await mcp.connect(transport as Parameters<McpServer["connect"]>[0]);
        await transport.handleRequest(request, response);
      })().catch(() => response.destroy());
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback address");

    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      killed: false,
      exitCode: null as number | null,
      kill: (_sig: NodeJS.Signals) => {
        retire();
        return true;
      },
    });
    let runtime: ReturnType<typeof query> | undefined;
    let retired = false;
    let launchArgs: string[] | undefined;
    let capturedInitialize: Record<string, unknown> | undefined;
    const mcpControlResponse = Promise.withResolvers<Record<string, unknown>>();
    let pending = "";

    const relay = makeSdkMcpRelay({
      name: "cafe-code-0123456789abcdef",
      http: {
        target: "cafe-code",
        url: `http://127.0.0.1:${address.port}/mcp`,
        getToken: () => token,
      },
      alwaysLoad: true,
    });

    const retire = () => {
      if (retired) return;
      retired = true;
      child.killed = true;
      child.exitCode = 0;
      child.stdout.end();
      child.stdin.end();
      child.emit("exit", 0, null);
      relay.close();
      runtime?.close();
    };
    signal.addEventListener("abort", retire, { once: true });
    onTestFinished(async () => {
      retire();
      signal.removeEventListener("abort", retire);
      child.stdin.destroy();
      child.stdout.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      if (retired) return;
      pending += chunk;
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (
          msg.type === "control_request" &&
          (msg.request as Record<string, unknown> | undefined)?.subtype === "initialize"
        ) {
          capturedInitialize = msg.request as Record<string, unknown>;
          child.stdout.write(
            `${JSON.stringify({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: msg.request_id,
                response: { commands: [], agents: [], models: [] },
              },
            })}\n`,
          );
          // Simulate Claude Code calling tools/call back over the control pipe.
          child.stdout.write(
            `${JSON.stringify({
              type: "control_request",
              request_id: "cli-mcp-call-1",
              request: {
                subtype: "mcp_message",
                server_name: "cafe-code-0123456789abcdef",
                message: {
                  jsonrpc: "2.0",
                  id: 42,
                  method: "tools/call",
                  params: { name: "probe_tool", arguments: {} },
                },
              },
            })}\n`,
          );
        } else if (
          msg.type === "control_response" &&
          (msg.response as Record<string, unknown> | undefined)?.request_id === "cli-mcp-call-1"
        ) {
          mcpControlResponse.resolve(msg.response as Record<string, unknown>);
        }
      }
    });

    const prompt: AsyncIterable<SDKUserMessage> = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise(() => undefined),
      }),
    };
    runtime = query({
      prompt,
      options: {
        settingSources: [],
        env: {},
        pathToClaudeCodeExecutable: "inert-fixture-command",
        mcpServers: {
          [relay.config.name]: relay.config,
        },
        spawnClaudeCodeProcess: ({ args }) => {
          launchArgs = [...args];
          return child;
        },
      },
    });

    await runtime.initializationResult();
    expect(launchArgs).toBeDefined();
    expect(launchArgs).not.toContain("--mcp-config");
    expect(launchArgs?.join(" ")).not.toContain(token);
    expect(capturedInitialize?.sdkMcpServers).toEqual(["cafe-code-0123456789abcdef"]);

    const manifests = capturedInitialize?.sdkMcpServerManifests as
      | Record<string, { toolsListResult?: { tools?: Array<{ name: string; _meta?: unknown }> } }>
      | undefined;
    expect(manifests?.["cafe-code-0123456789abcdef"]?.toolsListResult?.tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "probe_tool",
          _meta: { "anthropic/alwaysLoad": true },
        }),
      ]),
    );

    const callResponse = await mcpControlResponse.promise;
    expect(callResponse.subtype).toBe("success");
    const mcpReply = (
      callResponse.response as { mcp_response?: { id?: unknown; result?: { content?: unknown[] } } }
    )?.mcp_response;
    expect(mcpReply?.id).toBe(42);
    expect(mcpReply?.result?.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "text", text: "sdk-relay-ok" }),
        expect.objectContaining({ type: "image", mimeType: "image/png" }),
      ]),
    );
    expect(toolCalls).toBe(1);
  });

  it("propagates both inner MCP notifications/cancelled and outer SDK control_cancel_request through query()", async ({
    signal,
    onTestFinished,
  }) => {
    const token = randomBytes(32).toString("hex");
    let currentRequestClosed = Promise.withResolvers<void>();
    let currentRequestEntered = Promise.withResolvers<void>();
    let hangNext = true;
    const server = createServer((req, res) => {
      if (req.url !== "/mcp" || req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: number | string;
          method?: string;
        };
        if (msg.method === "initialize") {
          const body = JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } },
          });
          res.writeHead(200, { "Content-Type": "application/json" }).end(body);
          return;
        }
        if (msg.method === "tools/list") {
          const body = JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: [{ name: "slow_tool", inputSchema: { type: "object" } }] },
          });
          res.writeHead(200, { "Content-Type": "application/json" }).end(body);
          return;
        }
        if (msg.method === "tools/call" && hangNext) {
          currentRequestEntered.resolve();
          req.on("close", () => currentRequestClosed.resolve());
          return;
        }
        const body = JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "after-cancel-ok" }] },
        });
        res.writeHead(200, { "Content-Type": "application/json" }).end(body);
      });
    });

    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      killed: false,
      exitCode: null as number | null,
      kill: (_sig: NodeJS.Signals) => {
        retire();
        return true;
      },
    });
    let runtime: ReturnType<typeof query> | undefined;
    let relay: ReturnType<typeof makeSdkMcpRelay> | undefined;
    let detachCancelObserver: (() => void) | undefined;
    let retired = false;
    const retire = () => {
      if (retired) return;
      retired = true;
      detachCancelObserver?.();
      child.killed = true;
      child.exitCode = 0;
      child.stdout.end();
      child.stdin.end();
      child.emit("exit", 0, null);
      relay?.close();
      runtime?.close();
    };
    signal.addEventListener("abort", retire, { once: true });
    onTestFinished(async () => {
      retire();
      signal.removeEventListener("abort", retire);
      child.stdin.destroy();
      child.stdout.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback address");

    const serverName = "cafe-code-cancel-fixture";
    relay = makeSdkMcpRelay({
      name: serverName,
      http: {
        target: "cafe-code",
        url: `http://127.0.0.1:${address.port}/mcp`,
        getToken: () => token,
      },
      alwaysLoad: true,
    });

    const responses = new Map<string, Record<string, unknown>>();
    let pending = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk: string) => {
      if (retired) return;
      pending += chunk;
      let nl: number;
      while ((nl = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (
          msg.type === "control_request" &&
          (msg.request as Record<string, unknown> | undefined)?.subtype === "initialize"
        ) {
          child.stdout.write(
            `${JSON.stringify({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: msg.request_id,
                response: { commands: [], agents: [], models: [] },
              },
            })}\n`,
          );
        } else if (msg.type === "control_response") {
          const resp = msg.response as Record<string, unknown> | undefined;
          if (typeof resp?.request_id === "string") {
            responses.set(resp.request_id, resp);
          }
        }
      }
    });

    const prompt: AsyncIterable<SDKUserMessage> = {
      [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => undefined) }),
    };
    runtime = query({
      prompt,
      options: {
        settingSources: [],
        env: {},
        pathToClaudeCodeExecutable: "inert-fixture-command",
        mcpServers: { [relay.config.name]: relay.config },
        spawnClaudeCodeProcess: () => {
          detachCancelObserver = attachClaudeMcpControlCancelObserver(
            child.stdout,
            (targetServer, messageId) => {
              if (targetServer === serverName) relay?.cancel(messageId);
            },
          );
          return child;
        },
      },
    });
    await runtime.initializationResult();

    // 1. Inner MCP notifications/cancelled cancels an active tools/call through query().
    child.stdout.write(
      `${JSON.stringify({
        type: "control_request",
        request_id: "ctrl-inner-1",
        request: {
          subtype: "mcp_message",
          server_name: serverName,
          message: { jsonrpc: "2.0", id: 101, method: "tools/call", params: { name: "slow_tool" } },
        },
      })}\n`,
    );
    await currentRequestEntered.promise;
    child.stdout.write(
      `${JSON.stringify({
        type: "control_request",
        request_id: "ctrl-inner-cancel",
        request: {
          subtype: "mcp_message",
          server_name: serverName,
          message: {
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: 101 },
          },
        },
      })}\n`,
    );
    await currentRequestClosed.promise;
    await vi.waitFor(() => expect(responses.has("ctrl-inner-1")).toBe(true));

    // 2. Outer SDK control_cancel_request alone cancels an active tools/call and frees the slot.
    currentRequestEntered = Promise.withResolvers<void>();
    currentRequestClosed = Promise.withResolvers<void>();
    child.stdout.write(
      `${JSON.stringify({
        type: "control_request",
        request_id: "ctrl-outer-2",
        request: {
          subtype: "mcp_message",
          server_name: serverName,
          message: { jsonrpc: "2.0", id: 102, method: "tools/call", params: { name: "slow_tool" } },
        },
      })}\n`,
    );
    await currentRequestEntered.promise;
    child.stdout.write(
      `${JSON.stringify({
        type: "control_cancel_request",
        request_id: "ctrl-outer-2",
      })}\n`,
    );
    await currentRequestClosed.promise;
    await vi.waitFor(() => expect(responses.has("ctrl-outer-2")).toBe(true));

    // 3. Subsequent tool call succeeds cleanly on the same relay.
    hangNext = false;
    child.stdout.write(
      `${JSON.stringify({
        type: "control_request",
        request_id: "ctrl-after-3",
        request: {
          subtype: "mcp_message",
          server_name: serverName,
          message: { jsonrpc: "2.0", id: 103, method: "tools/call", params: { name: "slow_tool" } },
        },
      })}\n`,
    );
    await vi.waitFor(() => expect(responses.has("ctrl-after-3")).toBe(true));
    const afterReply = (
      responses.get("ctrl-after-3")?.response as {
        mcp_response?: { id?: unknown; result?: { content?: unknown[] } };
      }
    )?.mcp_response;
    expect(afterReply?.id).toBe(103);
    expect(afterReply?.result?.content).toEqual([{ type: "text", text: "after-cancel-ok" }]);
  });

  it("times out hung direct loopback HTTP sockets and frees the in-flight slot", async ({
    signal,
    onTestFinished,
  }) => {
    const token = randomBytes(32).toString("hex");
    let hangFirst = true;
    const server = createServer((req, res) => {
      if (req.url !== "/mcp" || req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number };
        if (hangFirst) {
          hangFirst = false;
          // Intentionally never write headers/body to simulate a stalled backend socket.
          return;
        }
        const reply = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { recovered: true } });
        res.writeHead(200, { "Content-Type": "application/json" }).end(reply);
      });
    });

    const closeServer = () => {
      server.closeAllConnections();
    };
    signal.addEventListener("abort", closeServer, { once: true });
    onTestFinished(async () => {
      signal.removeEventListener("abort", closeServer);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing loopback port.");

    const settledIds: Array<{ id: string | number; latestOnly?: boolean }> = [];
    const relay = makeSdkMcpRelay({
      name: "cafe-code-timeout-fixture",
      http: {
        target: "cafe-code",
        url: `http://127.0.0.1:${addr.port}/mcp`,
        getToken: () => token,
      },
      idleTimeoutMs: 120,
      onRequestSettled: (id, opts) => {
        settledIds.push({ id, ...(opts?.latestOnly ? { latestOnly: true } : {}) });
      },
    });
    const transport = makeMockTransport();
    await (
      relay.config.instance as unknown as { connect: (t: MockTransport) => Promise<void> }
    ).connect(transport);

    transport.onmessage?.({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} });
    await vi.waitFor(() => expect(transport.sent).toHaveLength(1), { timeout: 3_000 });
    expect(transport.sent[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32000 },
    });

    transport.onmessage?.({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {} });
    await vi.waitFor(() => expect(transport.sent).toHaveLength(2), { timeout: 3_000 });
    expect(transport.sent[1]).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { recovered: true },
    });
    expect(settledIds).toEqual([{ id: 1 }, { id: 2 }]);
    relay.close();
  });

  it("suppresses the late reply of an in-flight request superseded by a duplicate ID so no stray frame is sent", async () => {
    const firstResponse = Promise.withResolvers<Response>();
    const fetchMock = vi.fn<typeof fetch>(() => firstResponse.promise);
    const settledIds: Array<{ id: string | number; latestOnly?: boolean }> = [];
    const relay = makeSdkMcpRelay({
      name: "cafe-code-dup-suppress",
      http: {
        target: "cafe-code",
        url: "http://127.0.0.1:22222/mcp",
        getToken: () => "c".repeat(64),
      },
      fetch: fetchMock,
      onRequestSettled: (id, opts) => {
        settledIds.push({ id, ...(opts?.latestOnly ? { latestOnly: true } : {}) });
      },
    });
    const transport = makeMockTransport();
    await (
      relay.config.instance as unknown as { connect: (t: MockTransport) => Promise<void> }
    ).connect(transport);

    transport.onmessage?.({ jsonrpc: "2.0", id: 7, method: "tools/call" });
    transport.onmessage?.({ jsonrpc: "2.0", id: "7", method: "tools/call" });
    await vi.waitFor(() => expect(transport.sent).toHaveLength(1));
    expect(transport.sent[0]).toMatchObject({
      jsonrpc: "2.0",
      id: "7",
      error: { code: -32000 },
    });

    // Now finish the original request 7; its late reply must NOT be emitted after overwrite.
    firstResponse.resolve(Response.json({ jsonrpc: "2.0", id: 7, result: { late: true } }));
    await vi.waitFor(() => expect(settledIds).toEqual([{ id: "7", latestOnly: true }, { id: 7 }]));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(transport.sent).toHaveLength(1);
    relay.close();
  });
});
