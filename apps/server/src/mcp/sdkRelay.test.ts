// Native HTTP fixture exercises real loopback requests and SDK query control wiring.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { describe, expect, it, vi } from "vitest";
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
    ).toEqual({ url: "http://127.0.0.1:41234/mcp", token: validToken });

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
    // Duplicate ID must be rejected even with a free slot.
    transport.onmessage?.({ jsonrpc: "2.0", id: 1, method: "tools/call" });
    transport.onmessage?.({ jsonrpc: "2.0", id: 4, method: "tools/call" });
    await enteredFour.promise;
    // 5th concurrent request exceeds MAX_IN_FLIGHT.
    transport.onmessage?.({ jsonrpc: "2.0", id: 5, method: "tools/call" });

    await vi.waitFor(() => expect(transport.sent).toHaveLength(2));
    expect(transport.sent.map((entry) => entry.id)).toEqual([1, 5]);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Cancel request 2 without disturbing the others.
    transport.onmessage?.({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 2 },
    });
    await vi.waitFor(() => expect(signals[1]?.aborted).toBe(true));
    await vi.waitFor(() => expect(transport.sent).toHaveLength(3));
    expect(transport.sent[2]?.id).toBe(2);
    expect(signals[0]?.aborted).toBe(false);

    // Closing the transport aborts all remaining in-flight fetches.
    await transport.close();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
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
});
