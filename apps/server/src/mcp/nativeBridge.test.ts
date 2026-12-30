// Native bridge integration tests execute the compiled Rust binary against real loopback sockets.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as fs from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  createConnection as createNetConnection,
  createServer as createNetServer,
  type Socket,
} from "node:net";
import * as os from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  isVerifiedNativeMcpBridgeBinary,
  prepareNativeMcpBridgeLaunch,
  resolveNativeMcpBridgeBinary,
} from "./nativeBridge.ts";
import { makeSessionMcpConnectionFile } from "./sessionFiles.ts";
import { writeMcpFile } from "./privateFiles.ts";

const isPosix = process.platform === "linux" || process.platform === "darwin";
const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
let suiteRoot: string | undefined;
let compiledBinary: string | undefined;

beforeAll(async () => {
  if (!isPosix) return;
  const override = process.env.CAFE_NATIVE_BRIDGE_TEST_BIN;
  if (override) {
    compiledBinary = override;
    return;
  }
  suiteRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cafe-native-bin-")));
  const outputPath = path.join(suiteRoot, "cafe-mcp-bridge");
  const script = fileURLToPath(
    new URL("../../scripts/build-native-mcp-bridge.mjs", import.meta.url),
  );
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [script, "--output", outputPath, "--force", "--required"],
      { stdio: "inherit" },
    );
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`Native bridge compile exited with ${code}`)),
    );
  });
  compiledBinary = outputPath;
});

afterAll(async () => {
  if (suiteRoot) {
    await fs.rm(suiteRoot, { recursive: true, force: true }).catch(() => undefined);
    suiteRoot = undefined;
  }
});

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined);
  }
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function validRpcResponse(id: number): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true } });
}

function chunkedHttpBody(body: string): string {
  return `${Buffer.byteLength(body, "utf8").toString(16)}\r\n${body}\r\n0\r\n\r\n`;
}

function ensureCompiledBinary(): string {
  if (!compiledBinary) throw new Error("Expected compiled native cafe-mcp-bridge binary.");
  return compiledBinary;
}

async function makeTempDir(): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cafe-native-bridge-")));
  roots.push(dir);
  return dir;
}

async function startLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing loopback port.");
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);
  return { port: addr.port, close };
}

function spawnBridge(
  binary: string,
  target: string,
  connectionPath: string,
): {
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  replies: Array<Record<string, unknown>>;
  stderrChunks: string[];
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  sendRaw: (text: string) => void;
  sendRpc: (msg: Record<string, unknown>) => void;
} {
  const child = spawn(binary, [target, connectionPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {},
  });
  const replies: Array<Record<string, unknown>> = [];
  const stderrChunks: string[] = [];
  let stdoutBuf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBuf += chunk;
    let nl: number;
    while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
      const line = stdoutBuf.slice(0, nl);
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line.trim()) replies.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => stderrChunks.push(chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      child.kill("SIGKILL");
      await exited;
    }
  });
  return {
    child,
    replies,
    stderrChunks,
    exited,
    sendRaw: (text) => {
      child.stdin.write(text);
    },
    sendRpc: (msg) => {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    },
  };
}

describe.skipIf(!isPosix)("native Rust loopback MCP bridge", () => {
  it.each([
    { audience: "cafe-code" as const, endpoint: "/mcp" },
    { audience: "cafe-scheduling" as const, endpoint: "/mcp/scheduling" },
    { audience: "cafe-visualizations" as const, endpoint: "/mcp/visualizations" },
  ])(
    "completes full MCP initialize, tools/list, and text+image tools/call for $audience (including chunked HTTP)",
    async ({ audience, endpoint }) => {
      const binary = ensureCompiledBinary();
      const token = randomBytes(32).toString("hex");
      let calls = 0;
      const server = await startLoopbackServer((request, response) => {
        void (async () => {
          if (request.url !== endpoint || request.headers.authorization !== `Bearer ${token}`) {
            response.writeHead(401).end();
            return;
          }
          const mcp = new McpServer({ name: "native-bridge-fixture", version: "1" });
          mcp.registerTool(
            "probe",
            { description: "Return fixture text and PNG", inputSchema: {} },
            async () => {
              calls += 1;
              return {
                content: [
                  { type: "text", text: `native-ok-${audience}` },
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

      // Run the compiled bridge against the same private layout that a
      // long-lived provider gets, using an isolated test profile.
      const stateDir = await makeTempDir();
      const connFile = await makeSessionMcpConnectionFile({
        stateDir,
        port: server.port,
        token,
        audience,
      });
      cleanups.push(connFile.remove);
      expect(path.dirname(path.dirname(connFile.connectionPath))).toBe(
        path.join(stateDir, "mcp-sessions"),
      );

      // Connection-only mode must not write bridge.mjs into the private directory.
      const entries = await fs.readdir(path.dirname(connFile.connectionPath));
      expect(entries).toEqual(["connection.json"]);

      const client = new Client({ name: "native-bridge-test", version: "1" });
      const transport = new StdioClientTransport({
        command: binary,
        args: [audience, connFile.connectionPath],
        env: {},
        stderr: "pipe",
      });
      cleanups.push(() => client.close());
      await client.connect(transport);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["probe"]);
      const result = await client.callTool({ name: "probe", arguments: {} });
      expect(result.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "text", text: `native-ok-${audience}` }),
          expect.objectContaining({ type: "image", mimeType: "image/png" }),
        ]),
      );
      expect(calls).toBe(1);
    },
  );

  it("handles Transfer-Encoding: chunked responses, protocolVersion negotiation, fragmented UTF-8, and live token+port rotation", async () => {
    const binary = ensureCompiledBinary();
    const dir = await makeTempDir();
    const token1 = "first-private-token-".repeat(3);
    const token2 = "rotated-private-token-".repeat(3);
    const seen1: Array<{ auth: string | undefined; version: string | undefined; method: string }> =
      [];
    const seen2: Array<{ auth: string | undefined; version: string | undefined; method: string }> =
      [];

    const server1 = await startLoopbackServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id: string | number;
          method: string;
        };
        seen1.push({
          auth: req.headers.authorization,
          version: req.headers["mcp-protocol-version"] as string | undefined,
          method: msg.method,
        });
        // Force HTTP/1.1 Transfer-Encoding: chunked by omitting Content-Length and flushing in pieces.
        res.writeHead(200, { "Content-Type": "application/json" });
        const payload = JSON.stringify(
          msg.method === "initialize"
            ? { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25" } }
            : { jsonrpc: "2.0", id: msg.id, result: { echoed: msg.method } },
        );
        const mid = Math.floor(payload.length / 2);
        res.write(payload.slice(0, mid));
        res.end(payload.slice(mid));
      });
    });

    const server2 = await startLoopbackServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id: string | number;
          method: string;
        };
        seen2.push({
          auth: req.headers.authorization,
          version: req.headers["mcp-protocol-version"] as string | undefined,
          method: msg.method,
        });
        const body = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { rotated: true } });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body, "utf8"),
        });
        res.end(body);
      });
    });

    const connectionPath = path.join(dir, "connection.json");
    const firstConn = JSON.stringify({
      url: `http://127.0.0.1:${server1.port}/mcp`,
      token: token1,
    });
    await writeMcpFile(connectionPath, firstConn, undefined);

    const bridge = spawnBridge(binary, "cafe-code", connectionPath);
    bridge.sendRpc({ jsonrpc: "2.0", id: 1, method: "initialize" });
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(1));

    // Send fragmented byte-by-byte UTF-8 with two requests.
    const multi = Buffer.from(
      `${JSON.stringify({ jsonrpc: "2.0", id: "日本語-id", method: "tools/日本語" })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
      "utf8",
    );
    for (const byte of multi) bridge.child.stdin.write(Buffer.from([byte]));
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(3));

    expect(seen1.find((entry) => entry.method === "initialize")?.version).toBe("2025-03-26");
    expect(seen1.find((entry) => entry.method === "tools/日本語")?.version).toBe("2025-11-25");
    expect(seen1.every((entry) => entry.auth === `Bearer ${token1}`)).toBe(true);

    // Rotate both port and token live in connection.json.
    const secondConn = JSON.stringify({
      url: `http://127.0.0.1:${server2.port}/mcp`,
      token: token2,
    });
    await writeMcpFile(connectionPath, secondConn, firstConn);

    bridge.sendRpc({ jsonrpc: "2.0", id: 3, method: "tools/call" });
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(4));
    expect(seen2).toEqual([
      { auth: `Bearer ${token2}`, version: "2025-11-25", method: "tools/call" },
    ]);
    expect(bridge.replies[3]).toEqual({ jsonrpc: "2.0", id: 3, result: { rotated: true } });

    bridge.child.stdin.end();
    expect((await bridge.exited).code).toBe(0);
  });

  it("bounds 4 in-flight requests, refuses duplicate IDs, cancels exact request, and aborts all on EOF", async () => {
    const binary = ensureCompiledBinary();
    const dir = await makeTempDir();
    const openReqs: Array<{ id: string | number | undefined; closed: boolean }> = [];
    const fourOpened = Promise.withResolvers<void>();

    const server = await startLoopbackServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: string | number;
        };
        const record = { id: msg.id, closed: false };
        openReqs.push(record);
        res.on("close", () => {
          record.closed = true;
        });
        if (openReqs.length === 4) fourOpened.resolve();
        // Deliberately leave response open until client cancels or EOFs.
      });
    });

    const connectionPath = path.join(dir, "connection.json");
    await writeMcpFile(
      connectionPath,
      JSON.stringify({ url: `http://127.0.0.1:${server.port}/mcp`, token: "t".repeat(48) }),
      undefined,
    );

    const bridge = spawnBridge(binary, "cafe-code", connectionPath);
    bridge.sendRpc({ jsonrpc: "2.0", id: 1, method: "tools/call" });
    bridge.sendRpc({ jsonrpc: "2.0", id: "1", method: "tools/call" }); // distinct from numeric 1
    bridge.sendRpc({ jsonrpc: "2.0", id: 2, method: "tools/call" });
    // Duplicate numeric 1 must be refused even with 1 slot still free.
    bridge.sendRpc({ jsonrpc: "2.0", id: 1, method: "tools/call" });
    bridge.sendRpc({ jsonrpc: "2.0", id: 3, method: "tools/call" });
    await fourOpened.promise;
    // Exceeds MAX_IN_FLIGHT = 4.
    bridge.sendRpc({ jsonrpc: "2.0", id: 4, method: "tools/call" });

    await vi.waitFor(() => expect(bridge.replies).toHaveLength(2));
    expect(bridge.replies.map((r) => r.id)).toEqual([1, 4]);
    expect(openReqs).toHaveLength(4);
    expect(openReqs.every((r) => !r.closed)).toBe(true);

    // Cancel request 2 specifically.
    bridge.sendRpc({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 2 },
    });
    await vi.waitFor(() => expect(openReqs.find((r) => r.id === 2)?.closed).toBe(true));
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(3));
    expect(bridge.replies[2]?.id).toBe(2);
    expect(openReqs.find((r) => r.id === 1)?.closed).toBe(false);

    // Also open an in-flight notification (no id) in the freed slot, then close stdin.
    bridge.sendRpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    await vi.waitFor(() => expect(openReqs).toHaveLength(5));

    bridge.child.stdin.end();
    expect((await bridge.exited).code).toBe(0);
    await vi.waitFor(() => expect(openReqs.every((r) => r.closed)).toBe(true));
  });

  it("refuses unsafe connection files, wrong audiences, redirects, and 403/500 without retrying mutations or leaking secrets", async () => {
    const binary = ensureCompiledBinary();
    const dir = await makeTempDir();
    let httpHits = 0;
    let mode: "redirect" | "403" | "500" | "drop" = "redirect";
    const server = await startLoopbackServer((_req, res) => {
      httpHits += 1;
      if (mode === "redirect") {
        res.writeHead(302, { Location: "http://127.0.0.1:1/steal" }).end();
      } else if (mode === "403") {
        res.writeHead(403).end("secret-body-must-not-leak");
      } else if (mode === "500") {
        res.writeHead(500).end("secret-500-body");
      } else {
        res.destroy();
      }
    });

    const connectionPath = path.join(dir, "connection.json");
    const secretToken = "super-secret-bearer-token-".repeat(2);
    const bridge = spawnBridge(binary, "cafe-visualizations", connectionPath);

    // 1. Wrong audience, wrong path, non-loopback URL, query string, 0644 permissions, symlink — all refused BEFORE HTTP.
    const badConfigs = [
      {
        audience: "cafe-scheduling",
        url: `http://127.0.0.1:${server.port}/mcp/visualizations`,
        token: secretToken,
      },
      {
        audience: "cafe-visualizations",
        url: `http://127.0.0.1:${server.port}/mcp/scheduling`,
        token: secretToken,
      },
      {
        audience: "cafe-visualizations",
        url: `http://localhost:${server.port}/mcp/visualizations`,
        token: secretToken,
      },
      {
        audience: "cafe-visualizations",
        url: `https://127.0.0.1:${server.port}/mcp/visualizations`,
        token: secretToken,
      },
      {
        audience: "cafe-visualizations",
        url: `http://127.0.0.1:${server.port}/mcp/visualizations?x=1`,
        token: secretToken,
      },
      {
        audience: "cafe-visualizations",
        url: `http://127.0.0.1:${server.port}/mcp/visualizations\u0000?bad=1`,
        token: secretToken,
      },
      {
        audience: "cafe-visualizations\u0000-other",
        url: `http://127.0.0.1:${server.port}/mcp/visualizations`,
        token: secretToken,
      },
    ];
    let nextId = 1;
    for (const cfg of badConfigs) {
      await fs.writeFile(connectionPath, JSON.stringify(cfg), { mode: 0o600 });
      bridge.sendRpc({ jsonrpc: "2.0", id: nextId++, method: "tools/list" });
      await vi.waitFor(() => expect(bridge.replies).toHaveLength(nextId - 1));
    }
    // 0644 permissions refused before HTTP.
    await fs.writeFile(
      connectionPath,
      JSON.stringify({
        audience: "cafe-visualizations",
        url: `http://127.0.0.1:${server.port}/mcp/visualizations`,
        token: secretToken,
      }),
      { mode: 0o644 },
    );
    await fs.chmod(connectionPath, 0o644);
    bridge.sendRpc({ jsonrpc: "2.0", id: nextId++, method: "tools/list" });
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(nextId - 1));

    // Symlink refused before HTTP.
    const realTarget = path.join(dir, "real.json");
    await fs.writeFile(
      realTarget,
      JSON.stringify({
        audience: "cafe-visualizations",
        url: `http://127.0.0.1:${server.port}/mcp/visualizations`,
        token: secretToken,
      }),
      { mode: 0o600 },
    );
    await fs.unlink(connectionPath);
    await fs.symlink(realTarget, connectionPath);
    bridge.sendRpc({ jsonrpc: "2.0", id: nextId++, method: "tools/list" });
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(nextId - 1));
    expect(httpHits).toBe(0);

    // A vanished file prevents dispatch, unlike the dropped HTTP response below.
    await fs.unlink(connectionPath);
    bridge.sendRpc({ jsonrpc: "2.0", id: nextId++, method: "tools/call" });
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(nextId - 1));
    expect(bridge.replies.at(-1)).toMatchObject({
      error: {
        message:
          "Cafe Code MCP is unavailable. This session's connection could not be read. No request was sent. Start a new provider session to reconnect.",
      },
    });
    expect(httpHits).toBe(0);

    // Now install a valid private connection file and verify HTTP error handling (no retries, no leaks).
    await writeMcpFile(
      connectionPath,
      JSON.stringify({
        audience: "cafe-visualizations",
        url: `http://127.0.0.1:${server.port}/mcp/visualizations`,
        token: secretToken,
      }),
      undefined,
    );

    mode = "redirect";
    bridge.sendRpc({ jsonrpc: "2.0", id: nextId++, method: "tools/call" });
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(nextId - 1));
    expect(httpHits).toBe(1);
    expect(JSON.stringify(bridge.replies.at(-1))).toContain("connection was lost");

    mode = "403";
    bridge.sendRpc({ jsonrpc: "2.0", id: nextId++, method: "tools/call" });
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(nextId - 1));
    expect(httpHits).toBe(2);
    expect(JSON.stringify(bridge.replies.at(-1))).toContain("not authorized");

    mode = "500";
    bridge.sendRpc({ jsonrpc: "2.0", id: nextId++, method: "tools/call" });
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(nextId - 1));
    expect(httpHits).toBe(3);

    mode = "drop";
    bridge.sendRpc({ jsonrpc: "2.0", id: nextId++, method: "tools/call" });
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(nextId - 1));
    expect(httpHits).toBe(4);
    expect(JSON.stringify(bridge.replies.at(-1))).toContain("connection was lost");

    const serialized = JSON.stringify(bridge.replies);
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain("secret-body");
    expect(serialized).not.toContain(connectionPath);

    bridge.child.stdin.end();
    expect((await bridge.exited).code).toBe(0);
  });

  it("surfaces early HTTP 403 refusals on large tools/call payloads instead of misclassifying them as lost connections", async () => {
    const binary = ensureCompiledBinary();
    const dir = await makeTempDir();
    const token = randomBytes(32).toString("hex");
    let httpHits = 0;
    const server = await startLoopbackServer((req, res) => {
      httpHits += 1;
      // Send the complete refusal before consuming any of the 2 MiB upload.
      // Ending a Connection: close response here can reset a socket with
      // unread input, erasing the status before the client can observe it.
      // Keep the read side paused so this still requires concurrent response
      // handling. A zero-length body makes the flushed headers a complete 403.
      // The bridge closes after reading them, and fixture cleanup also closes
      // any connection left open on failure. The separate drop case above
      // still requires the unknown outcome when no status reaches the client.
      req.pause();
      res.writeHead(403, { Connection: "close", "Content-Length": 0 });
      res.flushHeaders();
    });

    const connectionPath = path.join(dir, "connection.json");
    await writeMcpFile(
      connectionPath,
      JSON.stringify({ url: `http://127.0.0.1:${server.port}/mcp`, token }),
      undefined,
    );

    const bridge = spawnBridge(binary, "cafe-code", connectionPath);
    bridge.sendRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "large", arguments: { payload: "x".repeat(2 * 1024 * 1024) } },
    });
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(1));
    expect(httpHits).toBe(1);
    expect(bridge.replies[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: -32000,
        message: "Cafe Code MCP is off or this connection is not authorized.",
      },
    });

    bridge.child.stdin.end();
    expect((await bridge.exited).code).toBe(0);
  });

  it("rejects oversized stdin lines (> 16 MiB) before sending any HTTP request", async () => {
    const binary = ensureCompiledBinary();
    const dir = await makeTempDir();
    let httpHits = 0;
    const server = await startLoopbackServer((_req, res) => {
      httpHits += 1;
      res.writeHead(200).end();
    });
    const connectionPath = path.join(dir, "connection.json");
    await writeMcpFile(
      connectionPath,
      JSON.stringify({ url: `http://127.0.0.1:${server.port}/mcp`, token: "o".repeat(48) }),
      undefined,
    );
    const bridge = spawnBridge(binary, "cafe-code", connectionPath);
    bridge.child.stdin.on("error", () => undefined);
    bridge.child.stdin.write(Buffer.alloc(16 * 1024 * 1024 + 1, 120));
    const exit = await bridge.exited;
    expect(exit.code).toBe(1);
    expect(httpHits).toBe(0);
    expect(bridge.stderrChunks.join("")).toContain("Cafe MCP bridge stopped.");
  });

  it("verifies binary ownership and permissions before admitting native bridge paths", async () => {
    const binary = ensureCompiledBinary();
    expect(isVerifiedNativeMcpBridgeBinary(binary)).toBe(true);
    expect(
      resolveNativeMcpBridgeBinary({
        moduleUrl: pathToFileURL(path.join(path.dirname(binary), "bin.mjs")).href,
      }),
    ).toBe(binary);
    expect(
      isVerifiedNativeMcpBridgeBinary(
        `${binary.replace("cafe-mcp-bridge", "app.asar/cafe-mcp-bridge")}`,
      ),
    ).toBe(false);

    const dir = await makeTempDir();
    const link = path.join(dir, "bridge-link");
    await fs.symlink(binary, link);
    expect(isVerifiedNativeMcpBridgeBinary(link)).toBe(false);

    const copy = path.join(dir, "bridge-copy");
    await fs.copyFile(binary, copy);
    await fs.chmod(copy, 0o777);
    expect(isVerifiedNativeMcpBridgeBinary(copy)).toBe(false);
    await fs.chmod(copy, 0o600);
    expect(isVerifiedNativeMcpBridgeBinary(copy)).toBe(false);
    await fs.chmod(copy, 0o2755);
    expect(isVerifiedNativeMcpBridgeBinary(copy)).toBe(false);
    await fs.chmod(copy, 0o755);
    expect(isVerifiedNativeMcpBridgeBinary(copy)).toBe(true);

    // A non-launchable 0755 executable (wrong arch/format or unexpected output) must fail the probe.
    const invalidElf = path.join(dir, "invalid-elf");
    await fs.writeFile(invalidElf, "\x7fELFnot-valid-executable");
    await fs.chmod(invalidElf, 0o755);
    expect(isVerifiedNativeMcpBridgeBinary(invalidElf)).toBe(false);

    const wrongTool = path.join(dir, "wrong-tool");
    await fs.writeFile(wrongTool, "#!/bin/sh\nprintf 'other-tool\\n'\n");
    await fs.chmod(wrongTool, 0o755);
    expect(isVerifiedNativeMcpBridgeBinary(wrongTool)).toBe(false);

    // A hung candidate that ignores SIGTERM must be killed promptly via SIGKILL.
    const hangTool = path.join(dir, "hang-tool");
    await fs.writeFile(hangTool, "#!/bin/sh\ntrap '' TERM\nwhile :; do :; done\n");
    await fs.chmod(hangTool, 0o755);
    const hangStart = performance.now();
    expect(isVerifiedNativeMcpBridgeBinary(hangTool, { probeTimeoutMs: 250 })).toBe(false);
    expect(performance.now() - hangStart).toBeLessThan(3_000);

    // When a sibling source-debug receipt exists, verify exact bytes+sha256 before probing
    // and refuse stray executables omitted by portable receipts.
    const receiptDir = path.join(dir, "receipt-dir");
    await fs.mkdir(receiptDir, { recursive: true });
    const receiptBridge = path.join(receiptDir, "cafe-mcp-bridge");
    await fs.copyFile(binary, receiptBridge);
    await fs.chmod(receiptBridge, 0o755);
    const bridgeBytes = await fs.readFile(receiptBridge);
    const bridgeSha = createHash("sha256").update(bridgeBytes).digest("hex");
    const receiptPath = path.join(receiptDir, "bin.mjs.debug-profile.json");
    await fs.writeFile(
      receiptPath,
      JSON.stringify({
        version: 1,
        capability: "debug-profile-v1",
        role: "server",
        entry: "bin.mjs",
        files: [
          { file: "bin.mjs", bytes: 1, sha256: "0".repeat(64) },
          { file: "cafe-mcp-bridge", bytes: bridgeBytes.byteLength, sha256: bridgeSha },
        ],
      }),
    );
    expect(isVerifiedNativeMcpBridgeBinary(receiptBridge)).toBe(true);

    for (const invalidBytes of ["1.5", "1e400"]) {
      await fs.writeFile(
        receiptPath,
        `{"version":1,"role":"server","entry":"bin.mjs","files":[{"file":"cafe-mcp-bridge","bytes":${invalidBytes},"sha256":"${bridgeSha}"}]}`,
      );
      expect(isVerifiedNativeMcpBridgeBinary(receiptBridge)).toBe(false);
    }
    // Restore the valid receipt so this negative case checks the digest.
    await fs.writeFile(
      receiptPath,
      JSON.stringify({
        version: 1,
        role: "server",
        entry: "bin.mjs",
        files: [{ file: "cafe-mcp-bridge", bytes: bridgeBytes.byteLength, sha256: bridgeSha }],
      }),
    );

    // Tampered candidate (even one that passes --probe) must fail receipt verification.
    const probeMarker = path.join(receiptDir, "probe-ran");
    await fs.writeFile(
      receiptBridge,
      `#!/bin/sh\n: > ${JSON.stringify(probeMarker)}\nprintf 'cafe-mcp-bridge-v1\\n'\n`,
    );
    await fs.chmod(receiptBridge, 0o755);
    expect(isVerifiedNativeMcpBridgeBinary(receiptBridge)).toBe(false);
    await expect(fs.access(probeMarker)).rejects.toThrow();

    // Portable receipt that deliberately omits cafe-mcp-bridge must reject any stray binary.
    await fs.copyFile(binary, receiptBridge);
    await fs.chmod(receiptBridge, 0o755);
    await fs.writeFile(
      receiptPath,
      JSON.stringify({
        version: 1,
        capability: "debug-profile-v1",
        role: "server",
        entry: "bin.mjs",
        files: [{ file: "bin.mjs", bytes: 1, sha256: "0".repeat(64) }],
      }),
    );
    expect(isVerifiedNativeMcpBridgeBinary(receiptBridge)).toBe(false);
  });

  it("copies the native bridge into the private session dir on Linux AppImage and cleans up both files", async () => {
    const binary = ensureCompiledBinary();
    const token = randomBytes(32).toString("hex");
    const server = await startLoopbackServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.headers.authorization !== `Bearer ${token}`) {
          res.writeHead(401).end();
          return;
        }
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number };
        const body = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { durable: true } });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body, "utf8"),
        });
        res.end(body);
      });
    });

    const stateDir = await makeTempDir();
    const prepared = await prepareNativeMcpBridgeLaunch({
      stateDir,
      nativeBridgeBinary: binary,
      audience: "cafe-code",
      port: server.port,
      token,
      isAppImage: true,
    });
    expect(prepared).toBeDefined();
    cleanups.push(prepared!.files.remove);

    const sessionDir = path.dirname(prepared!.files.connectionPath);
    expect(path.dirname(sessionDir)).toBe(path.join(stateDir, "mcp-sessions"));
    expect(prepared!.launch.command).toBe(path.join(sessionDir, "cafe-mcp-bridge"));
    expect(prepared!.launch.command).not.toBe(binary);
    expect((await fs.readdir(sessionDir)).toSorted()).toEqual([
      "cafe-mcp-bridge",
      "connection.json",
    ]);

    const bridge = spawnBridge(
      prepared!.launch.command,
      prepared!.launch.args[0]!,
      prepared!.launch.args[1]!,
    );
    bridge.sendRpc({ jsonrpc: "2.0", id: 7, method: "tools/list" });
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(1));
    expect(bridge.replies[0]).toEqual({ jsonrpc: "2.0", id: 7, result: { durable: true } });
    bridge.child.stdin.end();
    expect((await bridge.exited).code).toBe(0);

    await prepared!.files.remove();
    await expect(fs.access(sessionDir)).rejects.toThrow();
  });

  it("handles RFC 8259 JSON edge cases (unpaired surrogate, long params key) and rejects leading-zero ports", async () => {
    const binary = ensureCompiledBinary();
    const dir = await makeTempDir();
    const token = randomBytes(32).toString("hex");
    let httpHits = 0;
    const longKey = "k".repeat(512);
    const server = await startLoopbackServer((req, res) => {
      httpHits += 1;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = `{"jsonrpc":"2.0","id":1,"result":{"raw":"\\uD800\\u0041","${longKey}":true}}`;
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body, "utf8"),
        });
        res.end(body);
      });
    });

    const connectionPath = path.join(dir, "connection.json");
    await writeMcpFile(
      connectionPath,
      JSON.stringify({ url: `http://127.0.0.1:0${server.port}/mcp`, token }),
      undefined,
    );
    const bridge = spawnBridge(binary, "cafe-code", connectionPath);
    bridge.sendRpc({ jsonrpc: "2.0", id: 99, method: "tools/list" });
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(1));
    expect(httpHits).toBe(0);
    expect(bridge.replies[0]).toMatchObject({ id: 99, error: { code: -32000 } });

    await writeMcpFile(
      connectionPath,
      JSON.stringify({ url: `http://127.0.0.1:${server.port}/mcp`, token }),
      await fs.readFile(connectionPath, "utf8"),
    );
    bridge.sendRaw(
      `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"${longKey}":"ok","raw":"\\uD800\\u0041"}}\n`,
    );
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(2));
    expect(httpHits).toBe(1);
    expect(bridge.replies[1]).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { raw: "\uD800A", [longKey]: true },
    });

    bridge.child.stdin.end();
    expect((await bridge.exited).code).toBe(0);
  });

  it("rejects malformed HTTP headers and framing even when bodies are valid JSON-RPC", async () => {
    const binary = ensureCompiledBinary();
    const dir = await makeTempDir();
    const token = randomBytes(32).toString("hex");
    const makeSplitHeaderResponse = (
      id: number,
      chunked: boolean,
    ): { head: string; tail: string } => {
      const body = validRpcResponse(id);
      const wireBody = chunked ? chunkedHttpBody(body) : body;
      const prefix = chunked
        ? "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nX-Pad: "
        : `HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body, "utf8")}\r\nX-Pad: `;
      const targetHeaderEnd = 65_536 - Buffer.byteLength(wireBody, "utf8");
      const padLen = targetHeaderEnd - Buffer.byteLength(prefix, "utf8") - 4;
      const fullWithoutExtra = `${prefix}${"a".repeat(padLen)}\r\n\r\n${wireBody}`;
      if (Buffer.byteLength(fullWithoutExtra, "utf8") !== 65_536) {
        throw new Error("Expected exact 64 KiB split boundary");
      }
      // First chunk buffers 50_000 bytes in hdr_buf; second chunk has 15_536 + 5 bytes,
      // forcing slot_handle_readable into its split rem1/rem2 branch where rem1 finishes
      // the valid JSON-RPC body and rem2 carries smuggled trailing bytes.
      return {
        head: fullWithoutExtra.slice(0, 50_000),
        tail: `${fullWithoutExtra.slice(50_000)}EXTRA`,
      };
    };

    const b1 = validRpcResponse(1);
    const b2 = validRpcResponse(2);
    const b3 = validRpcResponse(3);
    const b4 = validRpcResponse(4);
    const b5 = validRpcResponse(5);
    const b6 = validRpcResponse(6);
    const b7 = validRpcResponse(7);
    const b8 = validRpcResponse(8);
    const b9 = validRpcResponse(9);
    const splitCl = makeSplitHeaderResponse(10, false);
    const splitChunked = makeSplitHeaderResponse(11, true);
    const makeHeaderResponse = (id: number, header: string) => {
      const body = validRpcResponse(id);
      return {
        head: `${header}\r\nContent-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`,
      };
    };

    type RawCase = { readonly head: string; readonly tail?: string };
    const rawCases: RawCase[] = [
      // 1. Conflicting Content-Length + Transfer-Encoding: chunked
      {
        head: `HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(b1, "utf8")}\r\nTransfer-Encoding: chunked\r\n\r\n${chunkedHttpBody(b1)}`,
      },
      // 2. Unsupported Transfer-Encoding: gzip
      { head: `HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n\r\n${b2}` },
      // 3. Duplicate Transfer-Encoding: chunked
      {
        head: `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n${chunkedHttpBody(b3)}`,
      },
      // 4. Malformed chunk-size CRLF (CR followed by X instead of LF)
      {
        head: `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${Buffer.byteLength(b4, "utf8").toString(16)};ext\rX\n${b4}\r\n0\r\n\r\n`,
      },
      // 5. Bare LF inside chunk trailer line
      {
        head: `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${Buffer.byteLength(b5, "utf8").toString(16)}\r\n${b5}\r\n0\r\nX-Trailer: a\nb\r\n\r\n`,
      },
      // 6. Oversized chunk extension (> 64 KiB)
      {
        head: `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${Buffer.byteLength(b6, "utf8").toString(16)};${"a".repeat(70_000)}\r\n${b6}\r\n0\r\n\r\n`,
      },
      // 7. Oversized chunk trailers (> 64 KiB)
      {
        head: `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${Buffer.byteLength(b7, "utf8").toString(16)}\r\n${b7}\r\n0\r\nX-Junk: ${"b".repeat(70_000)}\r\n\r\n`,
      },
      // 8. Trailing bytes after chunked terminator 0\r\n\r\n
      { head: `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${chunkedHttpBody(b8)}EXTRA` },
      // 9. Content-Length: 0 with trailing bytes in the same read
      { head: `HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n${b9}` },
      // 10. Split-read crossing MAX_HEADER_BYTES with Content-Length + extra rem2 bytes
      splitCl,
      // 11. Split-read crossing MAX_HEADER_BYTES with chunked body + extra rem2 bytes
      splitChunked,
    ];
    for (const header of [
      "HTTP/1.1 200 OK\r\nX-Note: left\nright",
      "HTTP/1.1 200 OK\r\nX-Note: left\rright",
      "HTTP/1.1 200 OK\r\nX-Note: left\x7fright",
      "HTTP/1.1 200 OK\r\nX/Note: value",
      "HTTP/1.1 200 O\nK",
    ]) {
      rawCases.push(makeHeaderResponse(rawCases.length + 1, header));
    }
    const validId = rawCases.length + 1;
    rawCases.push(
      makeHeaderResponse(
        validId,
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Note~: \tcafé\t\r\nConnection: close",
      ),
    );
    let index = 0;
    const unexpectedSocketErrors: string[] = [];
    const closedSockets: Promise<void>[] = [];
    let responsesStarted = 0;
    const rawServer = createNetServer((socket) => {
      const testCase = rawCases[index++] ?? { head: "" };
      const malformed = index < validId;
      let responding = false;
      // A rejected frame can close the peer while its remaining bytes are
      // still in the kernel's write queue. Own that socket through close,
      // including errors delivered after end(). A reset before a response
      // or on the valid control must still fail this test.
      socket.on("error", (error: NodeJS.ErrnoException) => {
        if (malformed && responding && (error.code === "ECONNRESET" || error.code === "EPIPE"))
          return;
        unexpectedSocketErrors.push(error.code ?? "unknown");
      });
      closedSockets.push(new Promise<void>((resolve) => socket.once("close", () => resolve())));
      socket.once("data", () => {
        responsesStarted++;
        responding = true;
        const tail = testCase.tail;
        if (tail !== undefined) {
          socket.write(testCase.head, () => {
            // Native TCP boundary: separate the 50 KiB header prefix and trailing split-read frame across recv() calls.
            // @effect-diagnostics-next-line globalTimers:off
            setTimeout(() => {
              if (!socket.destroyed) socket.end(tail);
            }, 25);
          });
        } else {
          socket.end(testCase.head);
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      rawServer.once("error", reject);
      rawServer.listen(0, "127.0.0.1", resolve);
    });
    // Join the same close from the normal and failure paths so the
    // assertions below include late socket failures from every case.
    let closing: Promise<void> | undefined;
    const closeRawServer = () =>
      (closing ??= new Promise<void>((resolve) => rawServer.close(() => resolve())));
    cleanups.push(closeRawServer);
    const addr = rawServer.address();
    if (!addr || typeof addr === "string") throw new Error("Missing raw TCP port.");

    const connectionPath = path.join(dir, "connection.json");
    await writeMcpFile(
      connectionPath,
      JSON.stringify({ url: `http://127.0.0.1:${addr.port}/mcp`, token }),
      undefined,
    );
    const bridge = spawnBridge(binary, "cafe-code", connectionPath);
    for (let id = 1; id < validId; id += 1) {
      bridge.sendRpc({ jsonrpc: "2.0", id, method: "tools/list" });
      await vi.waitFor(() => expect(bridge.replies).toHaveLength(id));
      expect(bridge.replies.at(-1)).toMatchObject({ id, error: { code: -32000 } });
    }
    bridge.sendRpc({ jsonrpc: "2.0", id: validId, method: "tools/list" });
    await vi.waitFor(() => expect(bridge.replies).toHaveLength(validId));
    expect(bridge.replies.at(-1)).toEqual({ jsonrpc: "2.0", id: validId, result: { ok: true } });

    bridge.child.stdin.end();
    expect((await bridge.exited).code).toBe(0);
    await closeRawServer();
    await Promise.all(closedSockets);
    expect(responsesStarted).toBe(validId);
    expect(unexpectedSocketErrors).toEqual([]);
  });

  it("detects stdin POLLHUP while stdout is backpressured and closes live HTTP sockets promptly", async () => {
    const binary = ensureCompiledBinary();
    const dir = await makeTempDir();
    const token = randomBytes(32).toString("hex");
    const requestEntered = Promise.withResolvers<void>();
    const requestClosed = Promise.withResolvers<void>();
    const server = await startLoopbackServer((req, _res) => {
      requestEntered.resolve();
      req.on("close", () => requestClosed.resolve());
    });

    const connectionPath = path.join(dir, "connection.json");
    await writeMcpFile(
      connectionPath,
      JSON.stringify({ url: `http://127.0.0.1:${server.port}/mcp`, token }),
      undefined,
    );
    const child = spawn(binary, ["cafe-code", connectionPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {},
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once("close", (code, signal) => resolve({ code, signal }));
      },
    );
    cleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.end();
        child.kill("SIGKILL");
        await exited;
      }
    });

    // Keep stdout completely paused and undrained while saturating the 16 MiB
    // backpressure watermark AFTER opening a hanging loopback HTTP request.
    child.stdout.pause();
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" })}\n`);
    await requestEntered.promise;

    // 197,000 invalid lines drain cleanly below the 16 MiB watermark, then
    // 3,000 more lines (6 KiB, fitting in one stdin pipe write) push wq past
    // the 16 MiB high-water mark even after the OS stdout pipe buffer fills.
    await new Promise<void>((resolve, reject) => {
      child.stdin.write("x\n".repeat(197_000), (err) => (err ? reject(err) : resolve()));
    });
    await new Promise<void>((resolve, reject) => {
      child.stdin.write("x\n".repeat(3_000), (err) => (err ? reject(err) : resolve()));
    });
    // Native child pipe boundary: yield briefly after the final 6 KiB burst so the bridge reaches backpressure.
    // @effect-diagnostics-next-line globalTimers:off
    await new Promise<void>((resolve) => setTimeout(resolve, 50));

    // Close stdin while stdout remains open and paused: poll(POLLHUP) must wake
    // immediately and close the live HTTP socket instead of waiting forever.
    child.stdin.end();
    await vi.waitFor(() => requestClosed.promise, { timeout: 5_000 });
    expect((await exited).code).toBe(0);
  });

  it("detects Unix-socket stdin half-close under stdout backpressure and closes live HTTP sockets", async () => {
    const binary = ensureCompiledBinary();
    const dir = await makeTempDir();
    const token = randomBytes(32).toString("hex");
    const requestEntered = Promise.withResolvers<void>();
    const requestClosed = Promise.withResolvers<void>();
    const server = await startLoopbackServer((req, _res) => {
      requestEntered.resolve();
      req.on("close", () => requestClosed.resolve());
    });

    const connectionPath = path.join(dir, "connection.json");
    await writeMcpFile(
      connectionPath,
      JSON.stringify({ url: `http://127.0.0.1:${server.port}/mcp`, token }),
      undefined,
    );

    // Build a real AF_UNIX SOCK_STREAM pair with allowHalfOpen so end() sends
    // shutdown(SHUT_WR) while keeping the read side open.
    const sockPath = path.join(dir, "stdin.sock");
    const accepted = Promise.withResolvers<Socket>();
    const unixServer = createNetServer({ allowHalfOpen: true }, (socket) => {
      accepted.resolve(socket);
    });
    await new Promise<void>((resolve, reject) => {
      unixServer.once("error", reject);
      unixServer.listen(sockPath, resolve);
    });
    const childEnd = createNetConnection(sockPath);
    await new Promise<void>((resolve, reject) => {
      childEnd.once("error", reject);
      childEnd.once("connect", resolve);
    });
    const parentEnd = await accepted.promise;

    const child = spawn(binary, ["cafe-code", connectionPath], {
      stdio: [childEnd, "pipe", "pipe"],
      env: {},
    });
    // Release the parent's duplicate of childEnd now that the child owns fd 0.
    childEnd.destroy();
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once("close", (code, signal) => resolve({ code, signal }));
      },
    );
    cleanups.push(async () => {
      parentEnd.destroy();
      await new Promise<void>((resolve) => unixServer.close(() => resolve()));
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exited;
      }
    });

    child.stdout.pause();
    parentEnd.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" })}\n`);
    await requestEntered.promise;

    // Saturate stdout past the 16 MiB backpressure high-water mark.
    await new Promise<void>((resolve, reject) => {
      parentEnd.write("x\n".repeat(197_000), (err) => (err ? reject(err) : resolve()));
    });
    await new Promise<void>((resolve, reject) => {
      parentEnd.write("x\n".repeat(3_000), (err) => (err ? reject(err) : resolve()));
    });
    // Native child socket boundary: yield briefly so the bridge enters output backpressure.
    // @effect-diagnostics-next-line globalTimers:off
    await new Promise<void>((resolve) => setTimeout(resolve, 50));

    // Leave stdout undrained and verify the stdin half-close alone retires HTTP.
    parentEnd.end();
    await vi.waitFor(() => requestClosed.promise, { timeout: 5_000 });
    expect((await exited).code).toBe(0);
  });

  it("applies stdout backpressure on pipelined stdin bursts exceeding MAX_STDOUT_QUEUE_BYTES without crashing", async () => {
    const binary = ensureCompiledBinary();
    const dir = await makeTempDir();
    const token = randomBytes(32).toString("hex");
    const server = await startLoopbackServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number };
        const body = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body, "utf8"),
        });
        res.end(body);
      });
    });

    const connectionPath = path.join(dir, "connection.json");
    await writeMcpFile(
      connectionPath,
      JSON.stringify({ url: `http://127.0.0.1:${server.port}/mcp`, token }),
      undefined,
    );
    // 500,000 invalid lines produce ~36 MiB of stdout replies (> 33 MiB hard
    // queue cap), so the bridge must pause stdin reads at the 16 MiB watermark
    // while stdout is stalled and resume cleanly once stdout drains.
    const burstCount = 500_000;
    const child = spawn(binary, ["cafe-code", connectionPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {},
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once("close", (code, signal) => resolve({ code, signal }));
      },
    );
    cleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.end();
        child.kill("SIGKILL");
        await exited;
      }
    });

    let lineCount = 0;
    let lastLine = "";
    let carry = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      carry += chunk;
      let idx = 0;
      let nl: number;
      while ((nl = carry.indexOf("\n", idx)) >= 0) {
        lastLine = carry.slice(idx, nl);
        lineCount += 1;
        idx = nl + 1;
      }
      carry = carry.slice(idx);
    });
    child.stdout.pause();

    // Queue the 1 MiB burst + trailing valid request while stdout is paused.
    child.stdin.write("x\n".repeat(burstCount));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 42, method: "tools/list" })}\n`);
    // Yield briefly so the bridge fills up to the 16 MiB watermark, then resume.
    await new Promise<void>((resolve) => setImmediate(resolve));
    child.stdout.resume();

    await vi.waitFor(() => expect(lineCount).toBe(burstCount + 1), {
      timeout: 15_000,
    });
    expect(JSON.parse(lastLine)).toEqual({ jsonrpc: "2.0", id: 42, result: { ok: true } });
    child.stdin.end();
    expect((await exited).code).toBe(0);
  });
});
