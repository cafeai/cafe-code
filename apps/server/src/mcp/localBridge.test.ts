// Native fixture retains actual host file/socket identity and exact owned cleanup.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawn, type ChildProcess } from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as fs from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer, type Server } from "node:http";
import * as os from "node:os";
// Native fixture retains actual host file/socket identity and exact owned cleanup.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readBridgeConnection, runLocalBridge } from "./localBridge.ts";
import { writeMcpFile } from "./privateFiles.ts";

const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cafe-mcp-bridge-test-")));
  roots.push(root);
  const connectionPath = path.join(root, "connection.json");
  const connection = JSON.stringify({
    url: "http://127.0.0.1:12345/mcp",
    token: "test-private-token-".repeat(4),
  });
  await writeMcpFile(connectionPath, connection, undefined);
  const input = new PassThrough();
  const output = new PassThrough();
  const replies: Array<Record<string, unknown>> = [];
  output.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split("\n")) replies.push(JSON.parse(line));
  });
  const send = (id: number, method = "tools/list") =>
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method })}\n`);
  return { connectionPath, connection, input, output, replies, send };
}

describe("local MCP bridge", () => {
  it("uses a direct loopback peer, refuses redirects, and keeps typed request IDs distinct", async ({
    signal,
    onTestFinished,
  }) => {
    let child: ChildProcess | undefined;
    let childClosed: Promise<number | null> | undefined;
    let proxyRequests = 0;
    const proxy = createServer((_request, response) => {
      proxyRequests++;
      response.writeHead(502).end();
    });
    proxy.on("connect", (_request, socket) => {
      proxyRequests++;
      socket.on("error", () => undefined);
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    let redirectPort: number;
    const backend = createServer((request, response) => {
      if (request.url !== "/mcp" || request.headers.authorization !== `Bearer ${"a".repeat(64)}`) {
        response.writeHead(403).end();
        return;
      }
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        const { id } = JSON.parse(body) as { id: number | string };
        if (id === 8) {
          response.writeHead(302, { Location: `http://127.0.0.1:${redirectPort}/mcp` }).end();
          return;
        }
        response.end(JSON.stringify({ jsonrpc: "2.0", id, result: { id } }));
      });
    });
    const abort = () => {
      child?.kill();
      proxy.closeAllConnections();
      backend.closeAllConnections();
    };
    signal.addEventListener("abort", abort, { once: true });
    let cleanup: Promise<void> | undefined;
    const join = () =>
      (cleanup ??= (async () => {
        signal.removeEventListener("abort", abort);
        abort();
        await Promise.all([
          childClosed,
          ...[proxy, backend].map(
            (server) => new Promise<void>((resolve) => server.close(() => resolve())),
          ),
        ]);
      })());
    onTestFinished(join);
    cleanups.push(join);
    const listen = async (server: Server) => {
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      signal.throwIfAborted();
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback address");
      return address.port;
    };
    const f = await fixture();
    signal.throwIfAborted();
    let port: number;
    [redirectPort, port] = await Promise.all([listen(proxy), listen(backend)]);
    await writeMcpFile(
      f.connectionPath,
      JSON.stringify({ url: `http://127.0.0.1:${port}/mcp`, token: "a".repeat(64) }),
      f.connection,
    );
    signal.throwIfAborted();
    const program = `
      import { PassThrough } from "node:stream";
      import { runLocalBridge } from ${JSON.stringify(new URL("./localBridge.ts", import.meta.url).href)};
      const probe = await fetch(${JSON.stringify(`http://127.0.0.1:${port}/mcp`)}, {
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined);
      await probe?.body?.cancel();
      const input = new PassThrough();
      const output = new PassThrough();
      let received = 0;
      output.on("data", (chunk) => {
        process.stdout.write(chunk);
        if (++received === 3) input.end();
      });
      const running = runLocalBridge({ connectionPath: process.argv[1], input, output });
      for (const id of [7, "7", 8]) {
        input.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" }) + "\\n");
      }
      await running;
    `;
    const proxyUrl = `http://127.0.0.1:${redirectPort}`;
    child = spawn(process.execPath, ["--input-type=module", "--eval", program, f.connectionPath], {
      env: {
        ...process.env,
        NODE_USE_ENV_PROXY: "1",
        HTTP_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        NO_PROXY: "",
        no_proxy: "",
      },
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    childClosed = new Promise((resolve) => child!.once("close", resolve));
    child.on("error", () => undefined);
    let stdout = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    expect(await childClosed).toBe(0);
    const replies = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(replies).toEqual(
      expect.arrayContaining([
        { jsonrpc: "2.0", id: 7, result: { id: 7 } },
        { jsonrpc: "2.0", id: "7", result: { id: "7" } },
        expect.objectContaining({ id: 8, error: expect.any(Object) }),
      ]),
    );
    expect(replies).toHaveLength(3);
    // The synthetic probe reaches the proxy. Bridge requests and redirects do not.
    expect(proxyRequests).toBe(1);
  });

  it("bounds forwarded requests and refuses duplicate in-flight IDs", async () => {
    const f = await fixture();
    const entered = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    const request = vi.fn<typeof fetch>(async (_url, init) => {
      const signal = init!.signal!;
      signals.push(signal);
      if (signals.length === 4) entered.resolve();
      return new Promise((_yes, no) => {
        signal.addEventListener("abort", () => no(new Error("Owned bridge closed.")), {
          once: true,
        });
      });
    });
    const running = runLocalBridge({ ...f, fetch: request });
    const send = (id: number, name: string) =>
      f.input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } })}\n`,
      );
    try {
      for (let id = 1; id <= 3; id++) send(id, "fixture_tool");
      // A repeated ID must be refused even with one request slot free.
      send(1, "fixture_tool");
      send(4, "fixture_tool");
      await entered.promise;
      send(5, "fixture_tool");
      send(6, "fixture_tool");
      await vi.waitFor(() => expect(f.replies).toHaveLength(3));
      expect(f.replies.find((reply) => reply.id === 5)?.error).toBeDefined();
      expect(f.replies.find((reply) => reply.id === 6)?.error).toBeDefined();
      expect(f.replies.find((reply) => reply.id === 1)?.error).toBeDefined();
      expect(request).toHaveBeenCalledTimes(4);
      expect(signals.every((signal) => !signal.aborted)).toBe(true);
    } finally {
      f.input.end();
      await running;
    }
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });
  it("requires the scheduling audience and exact endpoint without admitting owner/desktop credentials", async () => {
    const f = await fixture();
    await expect(readBridgeConnection(f.connectionPath, "cafe-scheduling")).rejects.toThrow();
    for (const audience of [undefined, "cafe-code", "cafe-desktop", "cafe-scheduling"]) {
      await fs.writeFile(
        f.connectionPath,
        JSON.stringify({
          audience,
          url: "http://127.0.0.1:12345/mcp/scheduling",
          token: "a".repeat(64),
        }),
      );
      if (audience === "cafe-scheduling") {
        await expect(
          readBridgeConnection(f.connectionPath, "cafe-scheduling"),
        ).resolves.toHaveProperty("token");
      } else {
        await expect(readBridgeConnection(f.connectionPath, "cafe-scheduling")).rejects.toThrow();
      }
      await expect(readBridgeConnection(f.connectionPath, "cafe-code")).rejects.toThrow();
    }
  });
  it("rejects oversized lines before sending an HTTP request", async () => {
    const f = await fixture();
    const request = vi.fn<typeof fetch>();
    const running = runLocalBridge({ ...f, fetch: request });
    const rejected = expect(running).rejects.toThrow("too large");
    f.input.write(Buffer.alloc(16 * 1024 * 1024 + 1, 120));
    await rejected;
    expect(request).not.toHaveBeenCalled();
  });

  it("parses fragmented UTF-8 and multiple lines without dropping a request", async () => {
    const f = await fixture();
    const requests: Array<{ id: number; method: string }> = [];
    const request = vi.fn<typeof fetch>(async (_url, init) => {
      const value = JSON.parse(String(init?.body));
      requests.push({ id: value.id, method: value.method });
      return Response.json({ jsonrpc: "2.0", id: value.id, result: {} });
    });
    const running = runLocalBridge({ ...f, fetch: request });
    try {
      const lines = Buffer.from(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/日本語" }) +
          "\n" +
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) +
          "\n",
      );
      for (const byte of lines) f.input.write(Buffer.from([byte]));
      await vi.waitFor(() => expect(f.replies).toHaveLength(2));
      // Forwarding reads the current credential asynchronously for each RPC,
      // so concurrent requests may reach HTTP in either order. Preserve the
      // exact decoded payload/id pairing without requiring arrival order.
      expect(requests.toSorted((a, b) => a.id - b.id)).toEqual([
        { id: 1, method: "tools/日本語" },
        { id: 2, method: "tools/list" },
      ]);
      expect(f.replies.map((reply) => reply.id).toSorted()).toEqual([1, 2]);
    } finally {
      f.input.end();
      await running;
    }
  });
  it("forwards native image results and rereads the address and credential for each call", async () => {
    const f = await fixture();
    const requests: Array<{ url: string; authorization: string | null }> = [];
    const request = vi.fn<typeof fetch>(async (url, init) => {
      requests.push({
        url: String(url),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      expect(init?.redirect).toBe("error");
      const { id } = JSON.parse(String(init?.body));
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "image", mimeType: "image/png", data: "fixture-image" }] },
      });
    });
    const running = runLocalBridge({ ...f, fetch: request });
    try {
      f.send(1, "tools/call");
      await vi.waitFor(() => expect(f.replies).toHaveLength(1));
      const next = { url: "http://127.0.0.1:54321/mcp", token: "rotated-private-token-".repeat(4) };
      await writeMcpFile(f.connectionPath, JSON.stringify(next), f.connection);
      f.send(2, "tools/call");
      await vi.waitFor(() => expect(f.replies).toHaveLength(2));
      expect(requests[1]).toEqual({ url: next.url, authorization: `Bearer ${next.token}` });
      expect(f.replies[1]?.result).toEqual({
        content: [{ type: "image", mimeType: "image/png", data: "fixture-image" }],
      });
    } finally {
      f.input.end();
      await running;
    }
  });

  it("does not retry mutations or expose HTTP/file failure details", async () => {
    const f = await fixture();
    const request = vi.fn<typeof fetch>(async () => {
      throw new Error("Authorization: secret /private/path");
    });
    const running = runLocalBridge({ ...f, fetch: request });
    try {
      f.send(1, "tools/call");
      await vi.waitFor(() => expect(f.replies).toHaveLength(1));
      expect(request).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(f.replies)).not.toContain("secret");
      expect(JSON.stringify(f.replies)).not.toContain("/private/path");
      expect(JSON.stringify(f.replies[0])).toContain("may have completed");

      await fs.unlink(f.connectionPath);
      f.send(2, "tools/call");
      await vi.waitFor(() => expect(f.replies).toHaveLength(2));
      expect(request).toHaveBeenCalledTimes(1);
      expect(f.replies[1]).toMatchObject({
        id: 2,
        error: {
          message:
            "Cafe Code MCP is unavailable. This session's connection could not be read. No request was sent. Start a new provider session to reconnect.",
        },
      });
      expect(JSON.stringify(f.replies[1])).not.toContain(f.connectionPath);
    } finally {
      f.input.end();
      await running;
    }
  });

  it("cancels a request without blocking the input reader and aborts notifications at EOF", async () => {
    const f = await fixture();
    const signals: AbortSignal[] = [];
    const request = vi.fn<typeof fetch>(
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = init!.signal!;
          signals.push(signal);
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    const running = runLocalBridge({ ...f, fetch: request });
    f.send(1);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    f.input.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } })}\n`,
    );
    await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true));
    f.input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    f.input.end();
    await running;
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it("rejects non-loopback targets and public credential permissions", async () => {
    const f = await fixture();
    for (const url of [
      "https://example.com/mcp",
      "http://localhost:1234/mcp",
      "http://127.0.0.1:1234/mcp?token=secret",
      "http://127.0.0.1:1234/other",
    ]) {
      await fs.writeFile(f.connectionPath, JSON.stringify({ url, token: "x".repeat(48) }));
      await expect(readBridgeConnection(f.connectionPath)).rejects.toThrow();
    }
    await fs.writeFile(f.connectionPath, f.connection);
    if (process.platform !== "win32") {
      await fs.chmod(f.connectionPath, 0o644);
      await expect(readBridgeConnection(f.connectionPath)).rejects.toThrow("permissions");
    }
  });
});
