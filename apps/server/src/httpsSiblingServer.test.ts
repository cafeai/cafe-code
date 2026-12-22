// @effect-diagnostics nodeBuiltinImport:off
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Http from "node:http";
import * as Https from "node:https";

import * as Effect from "effect/Effect";
import * as Data from "effect/Data";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { isHttpsProxyRequest, trustedProxyHost } from "./httpTransport.ts";
import { HttpServer } from "effect/unstable/http";

import { deriveServerPaths, ServerConfig, type ServerConfigShape } from "./config.ts";
import { resolveHttpsProxyTarget, startHttpsSiblingServer } from "./httpsSiblingServer.ts";
import { readHttpsTrustCertificate } from "./httpsCertificate.ts";
import { ServerSettingsService } from "./serverSettings.ts";

// Typed internal failure preserves existing Error name, fixed text and optional cause.
class HttpsSiblingFixtureError extends Data.TaggedError("HttpsSiblingFixtureError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super({ message, ...options });
    this.name = "Error";
  }
}

const EVENT_TIMEOUT_MS = 2_000;

interface TestBackend {
  readonly server: Http.Server;
  readonly webSocketServer: NodeSocket.NodeWS.WebSocketServer;
  readonly port: number;
  readonly upgradeHeaders: Http.IncomingHttpHeaders[];
}

const closeHttpServer = (server: Http.Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

const makeTestBackend = Effect.acquireRelease(
  Effect.tryPromise({
    try: () =>
      new Promise<TestBackend>((resolve, reject) => {
        const upgradeHeaders: Http.IncomingHttpHeaders[] = [];
        const webSocketServer = new NodeSocket.NodeWS.WebSocketServer({
          noServer: true,
          perMessageDeflate: {
            clientNoContextTakeover: true,
            serverNoContextTakeover: true,
            concurrencyLimit: 10,
            threshold: 1_024,
          },
        });
        webSocketServer.on("connection", (socket) => {
          socket.on("message", (message, isBinary) => socket.send(message, { binary: isBinary }));
        });

        const authenticated = (request: Http.IncomingMessage) =>
          isHttpsProxyRequest({
            headers: request.headers as Record<string, string>,
            remoteAddress: Option.fromUndefinedOr(request.socket.remoteAddress),
          });
        const server = Http.createServer((request, response) => {
          if (!authenticated(request)) {
            response.writeHead(403).end();
            return;
          }
          response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
          response.end("backend-ok");
        });
        server.on("upgrade", (request, socket, head) => {
          if (!authenticated(request)) {
            socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
            return;
          }
          upgradeHeaders.push(request.headers);
          webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
            webSocketServer.emit("connection", webSocket, request);
          });
        });

        const onError = (cause: Error) => {
          server.off("listening", onListening);
          reject(cause);
        };
        const onListening = () => {
          server.off("error", onError);
          const address = server.address();
          if (typeof address !== "object" || address === null) {
            reject(new HttpsSiblingFixtureError("Test backend did not bind a TCP address"));
            return;
          }
          resolve({ server, webSocketServer, port: address.port, upgradeHeaders });
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen({ host: "127.0.0.1", port: 0 });
      }),
    catch: (cause) => new HttpsSiblingFixtureError("Failed to start test backend", { cause }),
  }),
  ({ server, webSocketServer }) =>
    Effect.promise(async () => {
      for (const client of webSocketServer.clients) {
        client.terminate();
      }
      server.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve) => webSocketServer.close(() => resolve())),
        closeHttpServer(server),
      ]);
    }),
);

const makeHttpsTestConfig = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-https-proxy-test-" });
  const derivedPaths = yield* deriveServerPaths(baseDir, undefined);

  return {
    logLevel: "Error",
    traceMinLevel: "Info",
    traceTimingEnabled: true,
    traceBatchWindowMs: 200,
    traceMaxBytes: 10 * 1024 * 1024,
    traceMaxFiles: 10,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpExportIntervalMs: 10_000,
    otlpServiceName: "cafe-code-server",
    mode: "web",
    port: 0,
    httpsEnabled: true,
    httpsPort: 0,
    host: "127.0.0.1",
    cwd: process.cwd(),
    baseDir,
    ...derivedPaths,
    staticDir: undefined,
    devUrl: undefined,
    noBrowser: true,
    startupPresentation: "browser",
    desktopBootstrapToken: undefined,
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    providerDaemon: undefined,
    providerSupervisor: undefined,
  } satisfies ServerConfigShape;
});

const makeHttpServerService = (port: number) =>
  HttpServer.make({
    address: {
      _tag: "TcpAddress",
      hostname: "127.0.0.1",
      port,
    },
    serve: () => Effect.void,
  });

const listenPort = (server: Https.Server): number => {
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new HttpsSiblingFixtureError("HTTPS sibling did not bind a TCP address");
  }
  return address.port;
};

const openWebSocket = (url: string, certificate: string) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new Promise<NodeSocket.NodeWS.WebSocket>((resolve, reject) => {
          const socket = new NodeSocket.NodeWS.WebSocket(url, {
            ca: certificate,
            headers: { cookie: "cafe_session=test-session" },
            perMessageDeflate: true,
          });
          // Native callback deadline keeps exact socket/process lifetime, cancellation and ref/unref behavior.
          // @effect-diagnostics-next-line globalTimers:off
          const timeout = setTimeout(() => {
            socket.terminate();
            reject(new HttpsSiblingFixtureError("Timed out opening WSS connection"));
          }, EVENT_TIMEOUT_MS);
          const cleanup = () => {
            clearTimeout(timeout);
            socket.off("open", onOpen);
            socket.off("error", onError);
            socket.off("close", onClose);
          };
          const onOpen = () => {
            cleanup();
            resolve(socket);
          };
          const onError = (cause: Error) => {
            cleanup();
            socket.terminate();
            reject(cause);
          };
          const onClose = () => {
            cleanup();
            reject(new HttpsSiblingFixtureError("WSS connection closed before opening"));
          };
          socket.once("open", onOpen);
          socket.once("error", onError);
          socket.once("close", onClose);
        }),
      catch: (cause) => new HttpsSiblingFixtureError("Failed to open WSS connection", { cause }),
    }),
    (socket) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            if (socket.readyState === NodeSocket.NodeWS.WebSocket.CLOSED) {
              resolve();
              return;
            }
            // Native callback deadline keeps exact socket/process lifetime, cancellation and ref/unref behavior.
            // @effect-diagnostics-next-line globalTimers:off
            const timeout = setTimeout(() => {
              socket.terminate();
              resolve();
            }, EVENT_TIMEOUT_MS);
            socket.once("close", () => {
              clearTimeout(timeout);
              resolve();
            });
            socket.close();
          }),
      ),
  );

const sendAndWaitForMessage = (socket: NodeSocket.NodeWS.WebSocket, payload: string) =>
  Effect.tryPromise({
    try: () =>
      new Promise<string>((resolve, reject) => {
        // Native callback deadline keeps exact socket/process lifetime, cancellation and ref/unref behavior.
        // @effect-diagnostics-next-line globalTimers:off
        const timeout = setTimeout(() => {
          cleanup();
          reject(new HttpsSiblingFixtureError("Timed out waiting for WSS message"));
        }, EVENT_TIMEOUT_MS);
        const cleanup = () => {
          clearTimeout(timeout);
          socket.off("message", onMessage);
          socket.off("error", onError);
          socket.off("close", onClose);
        };
        const onMessage = (message: NodeSocket.NodeWS.RawData) => {
          cleanup();
          resolve(message.toString());
        };
        const onError = (cause: Error) => {
          cleanup();
          reject(cause);
        };
        const onClose = () => {
          cleanup();
          reject(new HttpsSiblingFixtureError("WSS connection closed before receiving a message"));
        };
        socket.once("message", onMessage);
        socket.once("error", onError);
        socket.once("close", onClose);
        socket.send(payload, (cause) => {
          if (cause) {
            cleanup();
            reject(cause);
          }
        });
      }),
    catch: (cause) =>
      new HttpsSiblingFixtureError("Failed while waiting for WSS message", { cause }),
  });

const reserveClosedPort = Effect.tryPromise({
  try: () =>
    new Promise<number>((resolve, reject) => {
      const server = Http.createServer();
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port: 0 }, () => {
        const address = server.address();
        if (typeof address !== "object" || address === null) {
          reject(new HttpsSiblingFixtureError("Port reservation did not bind a TCP address"));
          return;
        }
        const port = address.port;
        server.close((error) => {
          if (error) reject(error);
          else resolve(port);
        });
      });
    }),
  catch: (cause) => new HttpsSiblingFixtureError("Failed to reserve a closed test port", { cause }),
});

it.layer(NodeServices.layer)("HTTPS sibling WebSocket proxy", (it) => {
  it("uses the observed bound address instead of resolving the configured hostname again", () => {
    assert.equal(
      resolveHttpsProxyTarget(
        { _tag: "TcpAddress", hostname: "192.0.2.20", port: 1234 },
        "mutable.example",
      ),
      "192.0.2.20",
    );
    assert.equal(
      resolveHttpsProxyTarget(
        { _tag: "TcpAddress", hostname: "::", port: 1234 },
        "mutable.example",
      ),
      "127.0.0.1",
    );
    assert.equal(
      resolveHttpsProxyTarget(
        { _tag: "TcpAddress", hostname: "::1", port: 1234 },
        "mutable.example",
      ),
      "::1",
    );
  });
  it.effect("proxies a compressed WSS connection with auth and proxy headers intact", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const backend = yield* makeTestBackend;
        const config = yield* makeHttpsTestConfig;
        const sibling = yield* startHttpsSiblingServer.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ServerConfig, config),
              Layer.succeed(HttpServer.HttpServer, makeHttpServerService(backend.port)),
              ServerSettingsService.layerTest({ httpsCertificateNames: ["*.cafe.example"] }),
            ),
          ),
        );
        assert.isNotNull(sibling);
        if (sibling === null) return;

        const certificate = yield* readHttpsTrustCertificate(config);
        const payload = `wss-payload-${"0123456789abcdef".repeat(512)}`;
        const siblingPort = listenPort(sibling);
        const socket = yield* openWebSocket(
          `wss://127.0.0.1:${siblingPort}/ws?transport=test`,
          certificate,
        );

        assert.include(socket.extensions, "permessage-deflate");
        const echoed = yield* sendAndWaitForMessage(socket, payload);
        assert.equal(echoed, payload);

        const headers = backend.upgradeHeaders[0];
        assert.isDefined(headers);
        assert.equal(headers?.host, `127.0.0.1:${backend.port}`);
        assert.equal(headers?.["x-cafe-code-proxy-host"], `127.0.0.1:${siblingPort}`);
        assert.equal(
          trustedProxyHost({
            headers: headers as Record<string, string | undefined>,
            remoteAddress: Option.some("127.0.0.1"),
          }),
          `127.0.0.1:${siblingPort}`,
        );
        assert.isUndefined(
          trustedProxyHost({
            headers: { "x-cafe-code-proxy-host": `127.0.0.1:${siblingPort}` },
            remoteAddress: Option.some("127.0.0.1"),
          }),
        );
        assert.equal(headers?.["x-forwarded-proto"], "https");
        assert.equal(headers?.["x-cafe-code-https-proxy"], "1");
        assert.equal(headers?.cookie, "cafe_session=test-session");
      }),
    ),
  );

  it.effect("closes a WSS handshake promptly when the local backend is unavailable", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const closedPort = yield* reserveClosedPort;
        const config = yield* makeHttpsTestConfig;
        const sibling = yield* startHttpsSiblingServer.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ServerConfig, config),
              Layer.succeed(HttpServer.HttpServer, makeHttpServerService(closedPort)),
              ServerSettingsService.layerTest(),
            ),
          ),
        );
        assert.isNotNull(sibling);
        if (sibling === null) return;

        const certificate = yield* readHttpsTrustCertificate(config);
        const failure = yield* Effect.flip(
          Effect.scoped(openWebSocket(`wss://127.0.0.1:${listenPort(sibling)}/ws`, certificate)),
        );
        assert.instanceOf(failure, Error);
      }),
    ),
  );
});

interface CustomHttpBackend {
  readonly server: Http.Server;
  readonly port: number;
  readonly activeSockets: Set<Http.IncomingMessage["socket"]>;
}

const makeCustomHttpBackend = (
  handler: (request: Http.IncomingMessage, response: Http.ServerResponse) => void,
) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new Promise<CustomHttpBackend>((resolve, reject) => {
          const activeSockets = new Set<Http.IncomingMessage["socket"]>();
          const server = Http.createServer((request, response) => {
            request.on("error", () => undefined);
            response.on("error", () => undefined);
            handler(request, response);
          });
          server.on("connection", (socket) => {
            activeSockets.add(socket);
            socket.on("error", () => undefined);
            socket.once("close", () => {
              activeSockets.delete(socket);
            });
          });
          const onError = (cause: Error) => {
            server.off("listening", onListening);
            reject(cause);
          };
          const onListening = () => {
            server.off("error", onError);
            const address = server.address();
            if (typeof address !== "object" || address === null) {
              reject(new HttpsSiblingFixtureError("Custom backend did not bind a TCP address"));
              return;
            }
            resolve({ server, port: address.port, activeSockets });
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen({ host: "127.0.0.1", port: 0 });
        }),
      catch: (cause) =>
        new HttpsSiblingFixtureError("Failed to start custom HTTP backend", { cause }),
    }),
    ({ server, activeSockets }) =>
      Effect.promise(async () => {
        for (const socket of activeSockets) {
          if (!socket.destroyed) socket.destroy();
        }
        activeSockets.clear();
        server.closeAllConnections();
        await closeHttpServer(server);
      }),
  );

const makeScopedHttpsAgent = (ca: string, keepAlive = true) =>
  Effect.acquireRelease(
    Effect.sync(() => new Https.Agent({ ca, keepAlive })),
    (agent) => Effect.sync(() => agent.destroy()),
  );

const awaitEventWithTimeout = (promise: Promise<void>, label: string) =>
  Effect.tryPromise({
    try: () =>
      new Promise<void>((resolve, reject) => {
        // Native callback deadline keeps exact test socket lifetime and cancellation.
        // @effect-diagnostics-next-line globalTimers:off
        const timer = setTimeout(() => {
          reject(new HttpsSiblingFixtureError(`Timed out waiting for ${label}`));
        }, EVENT_TIMEOUT_MS);
        promise.then(
          () => {
            clearTimeout(timer);
            resolve();
          },
          (error) => {
            clearTimeout(timer);
            reject(error);
          },
        );
      }),
    catch: (cause) =>
      cause instanceof HttpsSiblingFixtureError
        ? cause
        : new HttpsSiblingFixtureError(`Failed waiting for ${label}`, { cause }),
  });

const performHttpsRequest = (input: {
  readonly port: number;
  readonly path: string;
  readonly method?: string;
  readonly headers?: Http.OutgoingHttpHeaders;
  readonly body?: string;
  readonly agent: Https.Agent;
}) =>
  Effect.tryPromise({
    try: () =>
      new Promise<{
        readonly statusCode: number | undefined;
        readonly headers: Http.IncomingHttpHeaders;
        readonly body: string;
        readonly complete: boolean;
      }>((resolve, reject) => {
        const req = Https.request(
          {
            hostname: "127.0.0.1",
            port: input.port,
            path: input.path,
            method: input.method ?? "GET",
            headers: input.headers,
            agent: input.agent,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk) =>
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
            );
            res.on("error", reject);
            res.on("end", () => {
              resolve({
                statusCode: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
                complete: res.complete,
              });
            });
          },
        );
        req.on("error", reject);
        if (input.body !== undefined) {
          req.write(input.body);
        }
        req.end();
      }),
    catch: (cause) => new HttpsSiblingFixtureError("HTTPS request failed", { cause }),
  });

it.layer(NodeServices.layer)("HTTPS sibling HTTP proxy lifecycle", (it) => {
  it.effect(
    "aborts upstream upload and releases upload slot promptly when the HTTPS client disconnects",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let activeUploads = 0;
          let resolveFirstChunk!: () => void;
          const firstChunkSeen = new Promise<void>((resolve) => {
            resolveFirstChunk = resolve;
          });
          let resolveUploadClosed!: () => void;
          const uploadClosed = new Promise<void>((resolve) => {
            resolveUploadClosed = resolve;
          });

          const backend = yield* makeCustomHttpBackend((request, response) => {
            activeUploads += 1;
            let released = false;
            const release = () => {
              if (released) return;
              released = true;
              activeUploads -= 1;
              resolveUploadClosed();
            };
            request.once("data", () => {
              resolveFirstChunk();
            });
            request.once("aborted", release);
            request.once("close", () => {
              if (!request.complete) release();
            });
            response.once("close", () => {
              if (!response.writableFinished) release();
            });
          });

          const config = yield* makeHttpsTestConfig;
          const sibling = yield* startHttpsSiblingServer.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(ServerConfig, config),
                Layer.succeed(HttpServer.HttpServer, makeHttpServerService(backend.port)),
                ServerSettingsService.layerTest(),
              ),
            ),
          );
          assert.isNotNull(sibling);
          if (sibling === null) return;

          const certificate = yield* readHttpsTrustCertificate(config);
          const agent = yield* makeScopedHttpsAgent(certificate, false);
          const siblingPort = listenPort(sibling);

          const uploadReq = Https.request({
            hostname: "127.0.0.1",
            port: siblingPort,
            path: "/api/upload",
            method: "POST",
            headers: {
              "content-length": "1048576",
              "content-type": "application/octet-stream",
            },
            agent,
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => uploadReq.destroy()));
          uploadReq.on("error", () => undefined);
          uploadReq.write(Buffer.alloc(1_024, 0x61));

          yield* awaitEventWithTimeout(firstChunkSeen, "backend upload first chunk");
          assert.equal(activeUploads, 1);

          uploadReq.destroy();

          yield* awaitEventWithTimeout(uploadClosed, "upstream upload cancellation");
          assert.equal(activeUploads, 0);
        }),
      ),
  );

  it.effect(
    "cancels upstream request before response headers and closes upstream socket on aborted streaming download",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let resolveBeforeHeadersArrived!: () => void;
          const beforeHeadersArrived = new Promise<void>((resolve) => {
            resolveBeforeHeadersArrived = resolve;
          });
          let resolveBeforeHeadersClosed!: () => void;
          const beforeHeadersClosed = new Promise<void>((resolve) => {
            resolveBeforeHeadersClosed = resolve;
          });
          let activeStreamResponses = 0;
          let resolveStreamClosed!: () => void;
          const streamClosed = new Promise<void>((resolve) => {
            resolveStreamClosed = resolve;
          });

          const backend = yield* makeCustomHttpBackend((request, response) => {
            if (request.url === "/slow-headers") {
              resolveBeforeHeadersArrived();
              response.once("close", () => {
                if (!response.writableFinished) {
                  resolveBeforeHeadersClosed();
                }
              });
              return;
            }
            if (request.url === "/large-stream") {
              activeStreamResponses += 1;
              response.writeHead(200, {
                "content-type": "application/octet-stream",
                "content-length": String(10 * 1024 * 1024),
              });
              response.write(Buffer.alloc(16 * 1024, 0x78));
              response.once("close", () => {
                activeStreamResponses -= 1;
                resolveStreamClosed();
              });
              return;
            }
            response.writeHead(404).end();
          });

          const config = yield* makeHttpsTestConfig;
          const sibling = yield* startHttpsSiblingServer.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(ServerConfig, config),
                Layer.succeed(HttpServer.HttpServer, makeHttpServerService(backend.port)),
                ServerSettingsService.layerTest(),
              ),
            ),
          );
          assert.isNotNull(sibling);
          if (sibling === null) return;

          const certificate = yield* readHttpsTrustCertificate(config);
          const agent = yield* makeScopedHttpsAgent(certificate, false);
          const siblingPort = listenPort(sibling);

          // 1. Client disconnects before backend sends headers.
          const slowReq = Https.request({
            hostname: "127.0.0.1",
            port: siblingPort,
            path: "/slow-headers",
            method: "GET",
            agent,
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => slowReq.destroy()));
          slowReq.on("error", () => undefined);
          slowReq.end();
          yield* awaitEventWithTimeout(beforeHeadersArrived, "slow-headers backend arrival");
          slowReq.destroy();
          yield* awaitEventWithTimeout(beforeHeadersClosed, "slow-headers upstream cancellation");

          // 2. Client disconnects mid-download after receiving first chunk.
          let resolveClientFirstChunk!: () => void;
          const clientFirstChunk = new Promise<void>((resolve) => {
            resolveClientFirstChunk = resolve;
          });
          const streamReq = Https.request(
            {
              hostname: "127.0.0.1",
              port: siblingPort,
              path: "/large-stream",
              method: "GET",
              agent,
            },
            (res) => {
              res.on("error", () => undefined);
              res.once("data", () => {
                resolveClientFirstChunk();
                res.destroy();
                streamReq.destroy();
              });
            },
          );
          yield* Effect.addFinalizer(() => Effect.sync(() => streamReq.destroy()));
          streamReq.on("error", () => undefined);
          streamReq.end();

          yield* awaitEventWithTimeout(clientFirstChunk, "client download first chunk");
          yield* awaitEventWithTimeout(streamClosed, "upstream stream cancellation");
          assert.equal(activeStreamResponses, 0);
        }),
      ),
  );

  it.effect(
    "destroys response without appending 502 text on mid-response backend reset while returning 502 before headers",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const releaseGates = new Map<string, () => void>();
          const backend = yield* makeCustomHttpBackend((request, response) => {
            if (request.url === "/reset-mid-body") {
              response.writeHead(200, {
                "content-type": "text/plain; charset=utf-8",
              });
              response.write("partial-prefix-");
              releaseGates.set("/reset-mid-body", () => {
                response.socket?.resetAndDestroy();
              });
              return;
            }
            if (request.url === "/truncate-mid-body") {
              response.writeHead(200, {
                "content-type": "text/plain; charset=utf-8",
                "content-length": "4096",
              });
              response.write("partial-len-");
              releaseGates.set("/truncate-mid-body", () => {
                response.socket?.destroy();
              });
              return;
            }
            response.writeHead(404).end();
          });

          const config = yield* makeHttpsTestConfig;
          const sibling = yield* startHttpsSiblingServer.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(ServerConfig, config),
                Layer.succeed(HttpServer.HttpServer, makeHttpServerService(backend.port)),
                ServerSettingsService.layerTest(),
              ),
            ),
          );
          assert.isNotNull(sibling);
          if (sibling === null) return;

          const certificate = yield* readHttpsTrustCertificate(config);
          const agent = yield* makeScopedHttpsAgent(certificate, false);
          const siblingPort = listenPort(sibling);

          const probeMidFailure = (requestPath: string) =>
            Effect.tryPromise({
              try: () =>
                new Promise<{
                  readonly statusCode: number | undefined;
                  readonly body: string;
                  readonly endedCleanly: boolean;
                  readonly erroredOrAborted: boolean;
                }>((resolve, reject) => {
                  let statusCode: number | undefined;
                  let endedCleanly = false;
                  let erroredOrAborted = false;
                  const chunks: Buffer[] = [];
                  let done = false;
                  // Native callback deadline keeps exact test socket lifetime and cancellation.
                  // @effect-diagnostics-next-line globalTimers:off
                  const timer = setTimeout(() => {
                    if (done) return;
                    done = true;
                    req.destroy();
                    reject(
                      new HttpsSiblingFixtureError(
                        `Timed out waiting for mid-response failure on ${requestPath}`,
                      ),
                    );
                  }, EVENT_TIMEOUT_MS);
                  const finish = () => {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    resolve({
                      statusCode,
                      body: Buffer.concat(chunks).toString("utf8"),
                      endedCleanly,
                      erroredOrAborted,
                    });
                  };
                  const req = Https.request(
                    {
                      hostname: "127.0.0.1",
                      port: siblingPort,
                      path: requestPath,
                      method: "GET",
                      agent,
                    },
                    (res) => {
                      statusCode = res.statusCode;
                      let released = false;
                      res.on("data", (chunk) => {
                        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                        if (!released) {
                          released = true;
                          releaseGates.get(requestPath)?.();
                        }
                      });
                      res.on("aborted", () => {
                        erroredOrAborted = true;
                      });
                      res.on("error", () => {
                        erroredOrAborted = true;
                        finish();
                      });
                      res.on("end", () => {
                        endedCleanly = res.complete;
                        finish();
                      });
                      res.on("close", finish);
                    },
                  );
                  req.on("error", () => {
                    erroredOrAborted = true;
                    finish();
                  });
                  req.end();
                }),
              catch: (cause) =>
                cause instanceof HttpsSiblingFixtureError
                  ? cause
                  : new HttpsSiblingFixtureError("Failed mid-response reset probe", { cause }),
            });

          const midResetResult = yield* probeMidFailure("/reset-mid-body");
          assert.equal(midResetResult.statusCode, 200);
          assert.equal(midResetResult.body, "partial-prefix-");
          assert.notInclude(
            midResetResult.body,
            "Cafe Code HTTPS proxy could not reach the local backend.",
          );
          assert.equal(midResetResult.endedCleanly, false);
          assert.equal(midResetResult.erroredOrAborted, true);

          const midTruncateResult = yield* probeMidFailure("/truncate-mid-body");
          assert.equal(midTruncateResult.statusCode, 200);
          assert.equal(midTruncateResult.body, "partial-len-");
          assert.notInclude(
            midTruncateResult.body,
            "Cafe Code HTTPS proxy could not reach the local backend.",
          );
          assert.equal(midTruncateResult.endedCleanly, false);
          assert.equal(midTruncateResult.erroredOrAborted, true);

          // Before headers, an unreachable backend still returns 502 with proxy error text.
          const closedPort = yield* reserveClosedPort;
          const unreachableConfig = yield* makeHttpsTestConfig;
          const unreachableSibling = yield* startHttpsSiblingServer.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(ServerConfig, unreachableConfig),
                Layer.succeed(HttpServer.HttpServer, makeHttpServerService(closedPort)),
                ServerSettingsService.layerTest(),
              ),
            ),
          );
          assert.isNotNull(unreachableSibling);
          if (unreachableSibling === null) return;
          const unreachableCert = yield* readHttpsTrustCertificate(unreachableConfig);
          const unreachableAgent = yield* makeScopedHttpsAgent(unreachableCert, false);
          const badGateway = yield* performHttpsRequest({
            port: listenPort(unreachableSibling),
            path: "/unreachable",
            agent: unreachableAgent,
          });
          assert.equal(badGateway.statusCode, 502);
          assert.include(
            badGateway.body,
            "Cafe Code HTTPS proxy could not reach the local backend.",
          );
        }),
      ),
  );

  it.effect(
    "preserves headers, provenance, normal HTTPS keepalive reuse, and early backend refusals",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let requestCount = 0;
          const observedProvenance: boolean[] = [];

          const backend = yield* makeCustomHttpBackend((request, response) => {
            requestCount += 1;
            observedProvenance.push(
              isHttpsProxyRequest({
                headers: request.headers as Record<string, string>,
                remoteAddress: Option.fromUndefinedOr(request.socket.remoteAddress),
              }),
            );
            if (request.url === "/early-refusal") {
              response.writeHead(413, {
                "content-type": "text/plain; charset=utf-8",
                connection: "close",
              });
              response.end("payload-too-large");
              return;
            }
            const chunks: Buffer[] = [];
            request.on("data", (chunk) =>
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
            );
            request.on("end", () => {
              response.writeHead(200, {
                "content-type": "text/plain; charset=utf-8",
                "x-custom-echo": String(request.headers["x-client-header"] ?? ""),
              });
              response.end(
                `count=${requestCount};body=${Buffer.concat(chunks).toString("utf8")};proxyHost=${String(request.headers["x-cafe-code-proxy-host"] ?? "")}`,
              );
            });
          });

          const config = yield* makeHttpsTestConfig;
          const sibling = yield* startHttpsSiblingServer.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(ServerConfig, config),
                Layer.succeed(HttpServer.HttpServer, makeHttpServerService(backend.port)),
                ServerSettingsService.layerTest(),
              ),
            ),
          );
          assert.isNotNull(sibling);
          if (sibling === null) return;

          const certificate = yield* readHttpsTrustCertificate(config);
          const keepAliveAgent = yield* makeScopedHttpsAgent(certificate, true);
          const siblingPort = listenPort(sibling);

          const first = yield* performHttpsRequest({
            port: siblingPort,
            path: "/echo",
            method: "POST",
            headers: {
              "x-client-header": "hello-1",
              "content-type": "text/plain",
            },
            body: "first-body",
            agent: keepAliveAgent,
          });
          assert.equal(first.statusCode, 200);
          assert.equal(first.complete, true);
          assert.equal(first.headers["x-custom-echo"], "hello-1");
          assert.equal(first.body, `count=1;body=first-body;proxyHost=127.0.0.1:${siblingPort}`);

          const second = yield* performHttpsRequest({
            port: siblingPort,
            path: "/echo",
            method: "POST",
            headers: {
              "x-client-header": "hello-2",
              "content-type": "text/plain",
            },
            body: "second-body",
            agent: keepAliveAgent,
          });
          assert.equal(second.statusCode, 200);
          assert.equal(second.complete, true);
          assert.equal(second.headers["x-custom-echo"], "hello-2");
          assert.equal(second.body, `count=2;body=second-body;proxyHost=127.0.0.1:${siblingPort}`);

          const refused = yield* performHttpsRequest({
            port: siblingPort,
            path: "/early-refusal",
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            body: "x".repeat(64 * 1024),
            agent: keepAliveAgent,
          });
          assert.equal(refused.statusCode, 413);
          assert.equal(refused.body, "payload-too-large");
          assert.deepEqual(observedProvenance, [true, true, true]);
        }),
      ),
  );
});
