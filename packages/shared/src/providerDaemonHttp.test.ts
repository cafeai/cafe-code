// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
import * as http from "node:http";

import type { ProviderDaemonClientConfig } from "@cafecode/contracts";
import { describe, expect, it, type TestContext } from "vitest";

import {
  ProviderDaemonHttpStatusError,
  requestProviderDaemonJson,
  streamProviderDaemonNdjson,
} from "./providerDaemonHttp.ts";
import {
  resetProviderPipelineDiagnosticsForTest,
  snapshotProviderPipelineDiagnostics,
} from "./providerPipelineDiagnostics.ts";

async function serve(
  context: TestContext,
  handler: (request: http.IncomingMessage, response: http.ServerResponse) => void,
): Promise<{ readonly endpoint: ProviderDaemonClientConfig }> {
  const { signal } = context;
  const server = http.createServer((request, response) => {
    response.on("error", () => response.destroy());
    if (signal.aborted) response.destroy();
    else handler(request, response);
  });
  const listening = Promise.withResolvers<void>();
  let cleanup: Promise<void> | undefined;
  const retire = () => {
    cleanup ??= listening.promise.then(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
      () => undefined,
    );
    return cleanup;
  };
  signal.addEventListener("abort", retire, { once: true });
  context.onTestFinished(async () => {
    signal.removeEventListener("abort", retire);
    await retire();
    resetProviderPipelineDiagnosticsForTest();
  });
  server.once("error", listening.reject);
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  signal.throwIfAborted();
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("test HTTP server did not bind a TCP port");
  return {
    endpoint: {
      httpBaseUrl: `http://127.0.0.1:${address.port}`,
      token: "provider-daemon-test-token-000000000000000000000000",
    },
  };
}

async function holdFirstLine(context: TestContext) {
  const first = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<http.ServerResponse>();
  const closed = Promise.withResolvers<void>();
  const seen: string[] = [];
  const unblock = () => release.resolve();
  context.signal.addEventListener("abort", unblock, { once: true });
  let stream: Promise<void> | undefined;
  context.onTestFinished(async () => {
    context.signal.removeEventListener("abort", unblock);
    unblock();
    await stream?.catch(() => undefined);
  });
  const { endpoint } = await serve(context, (_request, response) => {
    response.once("close", closed.resolve);
    ready.resolve(response);
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    response.write("first\nsecond\n");
  });
  context.signal.throwIfAborted();
  stream = streamProviderDaemonNdjson(endpoint, "/events", {
    maxLineBytes: 32,
    maxPendingBytes: 40,
    onLine: async (line) => {
      seen.push(line);
      if (seen.length === 1) {
        first.resolve();
        await release.promise;
      }
    },
  });
  const [response] = await Promise.all([ready.promise, first.promise]);
  expect(snapshotProviderPipelineDiagnostics().backendBridge.pendingBytes).toBe(
    Buffer.byteLength("second\n"),
  );
  return { release, closed: closed.promise, seen, response, stream };
}

describe("requestProviderDaemonJson", () => {
  it("uses a fresh socket for each short-lived JSON control request", async (context) => {
    const sockets: http.IncomingMessage["socket"][] = [];
    const fixture = await serve(context, (request, response) => {
      sockets.push(request.socket);
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"ok":true}');
    });

    await requestProviderDaemonJson(fixture.endpoint, "/rpc");
    await requestProviderDaemonJson(fixture.endpoint, "/rpc");

    expect(sockets).toHaveLength(2);
    expect(sockets[0]).not.toBe(sockets[1]);
  });

  it("rejects an oversized response before buffering it without bound", async (context) => {
    const fixture = await serve(context, (_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ value: "x".repeat(128) }));
    });

    await expect(
      requestProviderDaemonJson(fixture.endpoint, "/rpc", { maxResponseBytes: 64 }),
    ).rejects.toThrow("exceeds 64 bytes");
  });

  it("keeps split UTF-8 response bytes intact below the cap", async (context) => {
    const encoded = Buffer.from('{"text":"🙂"}', "utf8");
    const emojiStart = encoded.indexOf(Buffer.from("🙂", "utf8"));
    const fixture = await serve(context, (_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write(encoded.subarray(0, emojiStart + 2));
      response.end(encoded.subarray(emojiStart + 2));
    });

    const result = await requestProviderDaemonJson(fixture.endpoint, "/rpc", {
      maxResponseBytes: encoded.byteLength,
    });
    expect(result.body).toBe('{"text":"🙂"}');
  });

  it.for([Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5])(
    "rejects an invalid response cap before opening a connection: %s",
    async (maxResponseBytes, context) => {
      const fixture = await serve(context, (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"ok":true}');
      });

      await expect(
        requestProviderDaemonJson(fixture.endpoint, "/rpc", { maxResponseBytes }),
      ).rejects.toThrow("maxResponseBytes must be a positive finite safe integer");
    },
  );
});

describe("streamProviderDaemonNdjson", () => {
  it.for([401, 403, 500])(
    "preserves HTTP %s without exposing or decoding its body",
    async (status, context) => {
      const secret = "synthetic-response-secret-never-in-errors";
      const fixture = await serve(context, (_request, response) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: secret }));
      });
      let openCount = 0;
      let lineCount = 0;
      const error = await streamProviderDaemonNdjson(fixture.endpoint, "/events", {
        onOpen: () => {
          openCount += 1;
        },
        onLine: () => {
          lineCount += 1;
        },
      }).catch((cause: unknown) => cause);

      expect(error).toBeInstanceOf(ProviderDaemonHttpStatusError);
      expect(error).toMatchObject({ statusCode: status });
      expect(String(error)).not.toContain(secret);
      expect(JSON.stringify(error)).not.toContain(fixture.endpoint.token);
      expect(openCount).toBe(0);
      expect(lineCount).toBe(0);
    },
  );

  it("announces a successful handshake even when the event stream is empty", async (context) => {
    const fixture = await serve(context, (_request, response) => {
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.end();
    });
    let openCount = 0;
    await streamProviderDaemonNdjson(fixture.endpoint, "/events", {
      onOpen: () => {
        openCount += 1;
      },
      onLine: () => {
        throw new Error("empty stream must not decode a record");
      },
    });
    expect(openCount).toBe(1);
  });

  it.for([
    { maxLineBytes: Number.NaN },
    { maxLineBytes: Number.POSITIVE_INFINITY },
    { maxPendingBytes: Number.NaN },
    { maxPendingBytes: Number.POSITIVE_INFINITY },
  ])("rejects invalid finite-buffer configuration: %j", async (invalidLimits, context) => {
    const fixture = await serve(context, (_request, response) => {
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.end('{"cursor":1}\n');
    });

    await expect(
      streamProviderDaemonNdjson(fixture.endpoint, "/events", {
        ...invalidLimits,
        onLine: () => {},
      }),
    ).rejects.toThrow("must be a positive finite safe integer");
  });

  it("serializes async record handling and preserves order", async (context) => {
    const fixture = await serve(context, (_request, response) => {
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.end('{"cursor":1}\n{"cursor":2}\n{"cursor":3}\n');
    });
    const seen: number[] = [];
    let activeHandlers = 0;
    let maxActiveHandlers = 0;

    await streamProviderDaemonNdjson(fixture.endpoint, "/events", {
      onLine: async (line) => {
        activeHandlers += 1;
        maxActiveHandlers = Math.max(maxActiveHandlers, activeHandlers);
        const cursor = Number.parseInt(line.match(/\d+/u)?.[0] ?? "0", 10);
        await new Promise((resolve) => setTimeout(resolve, 5));
        seen.push(cursor);
        activeHandlers -= 1;
      },
    });

    expect(seen).toEqual([1, 2, 3]);
    expect(maxActiveHandlers).toBe(1);
  });

  it("decodes UTF-8 safely when a character is split across chunks", async (context) => {
    const encoded = Buffer.from('{"text":"🙂"}\n', "utf8");
    const emojiStart = encoded.indexOf(Buffer.from("🙂", "utf8"));
    const fixture = await serve(context, (_request, response) => {
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.write(encoded.subarray(0, emojiStart + 2));
      response.end(encoded.subarray(emojiStart + 2));
    });
    const seen: string[] = [];

    await streamProviderDaemonNdjson(fixture.endpoint, "/events", {
      onLine: (line) => {
        seen.push(line);
      },
    });

    expect(seen).toEqual(['{"text":"🙂"}']);
  });

  it("rejects a line before unbounded pending data can accumulate", async (context) => {
    const fixture = await serve(context, (_request, response) => {
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.end(`${"x".repeat(65)}\n`);
    });

    await expect(
      streamProviderDaemonNdjson(fixture.endpoint, "/events", {
        maxLineBytes: 64,
        maxPendingBytes: 128,
        onLine: () => {},
      }),
    ).rejects.toThrow("exceeds 64 bytes");
  });

  it("yields to unrelated scheduler work during a complete-line burst", async (context) => {
    const fixture = await serve(context, (_request, response) => {
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.end(
        Array.from({ length: 96 }, (_, index) => `{"cursor":${index + 1}}`).join("\n") + "\n",
      );
    });
    let schedulerProgress = false;
    let observedProgressBySecondBudget = false;
    setImmediate(() => {
      schedulerProgress = true;
    });

    await streamProviderDaemonNdjson(fixture.endpoint, "/events", {
      onLine: (line) => {
        if (line.includes('"cursor":33')) observedProgressBySecondBudget = schedulerProgress;
      },
    });

    expect(observedProgressBySecondBudget).toBe(true);
  });

  it.for(["resolve", "reject"])(
    "ignores queued lines when a held callback settles after abort (%s)",
    async (late, context) => {
      const { release, seen, response, stream } = await holdFirstLine(context);
      response.destroy();
      await expect(stream).rejects.toThrow();
      expect(snapshotProviderPipelineDiagnostics().backendBridge.pendingBytes).toBe(0);
      if (late === "reject") release.reject(new Error("late callback failure"));
      else release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(seen).toEqual(["first"]);
      expect(snapshotProviderPipelineDiagnostics().backendBridge).toMatchObject({
        pendingBytes: 0,
        decodedRecordCount: 0,
        decodeFailureCount: 0,
      });
    },
  );

  it("stops delivery and closes the transport on overflow during a held callback", async (context) => {
    const { release, closed, seen, response, stream } = await holdFirstLine(context);
    response.write("x".repeat(41));
    await expect(stream).rejects.toThrow("exceeds 40 bytes");
    await closed;
    release.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(seen).toEqual(["first"]);
    expect(snapshotProviderPipelineDiagnostics().backendBridge.pendingBytes).toBe(0);
  });

  it("rejects once and closes the transport when a held callback fails", async (context) => {
    const { release, closed, seen, stream } = await holdFirstLine(context);
    release.reject(new Error("callback failed"));
    await expect(stream).rejects.toThrow("callback failed");
    await closed;
    expect(seen).toEqual(["first"]);
    expect(snapshotProviderPipelineDiagnostics().backendBridge).toMatchObject({
      pendingBytes: 0,
      decodeFailureCount: 1,
    });
  });

  it("delivers queued lines and the final unterminated line in order", async (context) => {
    const { release, seen, response, stream } = await holdFirstLine(context);
    const finished = Promise.withResolvers<void>();
    response.end("third", finished.resolve);
    await finished.promise;
    release.resolve();
    await stream;
    expect(seen).toEqual(["first", "second", "third"]);
    expect(snapshotProviderPipelineDiagnostics().backendBridge).toMatchObject({
      pendingBytes: 0,
      decodedRecordCount: 3,
    });
  });
});
