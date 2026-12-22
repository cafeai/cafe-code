// @effect-diagnostics nodeBuiltinImport:off
import * as Http from "node:http";
import * as Https from "node:https";
import * as Net from "node:net";
import type { IncomingHttpHeaders } from "node:http";
import type { Duplex } from "node:stream";

import { ServerSettingsError } from "@cafecode/contracts";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import { HttpServer } from "effect/unstable/http";

import { httpsProxyAuthority } from "./httpTransport.ts";
import { ServerConfig, type ServerConfigShape } from "./config.ts";
import { ensureHttpsCertificateMaterial, type HttpsCertificateError } from "./httpsCertificate.ts";
import { ServerSettingsService } from "./serverSettings.ts";
import { formatHostForUrl, isWildcardHost, resolveListeningPort } from "./startupAccess.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export class HttpsSiblingServerError extends Data.TaggedError("HttpsSiblingServerError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {
  override get message() {
    return `Failed to ${this.operation} HTTPS sibling server.`;
  }
}

const normalizeHostForConnect = (host: string): string => host.replace(/^\[(.*)\]$/, "$1");

const resolveProxyTargetHost = (host: string | undefined): string =>
  host && !isWildcardHost(host) ? normalizeHostForConnect(host) : "127.0.0.1";

export const resolveHttpsProxyTarget = (address: HttpServer.Address, fallback?: string): string =>
  resolveProxyTargetHost(address._tag === "TcpAddress" ? address.hostname : fallback);

const hostHeaderValue = (host: string, port: number): string => {
  const formattedHost = formatHostForUrl(host);
  return `${formattedHost}:${port}`;
};

const proxyHeaders = (input: {
  readonly headers: IncomingHttpHeaders;
  readonly targetHost: string;
  readonly targetPort: number;
  readonly client: string;
}): IncomingHttpHeaders => ({
  ...httpsProxyAuthority.headers(input.headers, input.client),
  host: hostHeaderValue(input.targetHost, input.targetPort),
});

const writeHeaderLine = (socket: Net.Socket, name: string, value: string | readonly string[]) => {
  if (Array.isArray(value)) {
    for (const item of value) {
      socket.write(`${name}: ${item}\r\n`);
    }
    return;
  }
  socket.write(`${name}: ${value}\r\n`);
};

interface DestroyableErrorEmitter {
  readonly destroyed?: boolean;
  destroy(): unknown;
  on(event: "error", listener: () => void): unknown;
}

const ownedTransports = new WeakSet<object>();

const ownTransport = (transport: DestroyableErrorEmitter | null | undefined) => {
  if (!transport || ownedTransports.has(transport)) return;
  ownedTransports.add(transport);
  transport.on("error", () => {
    if (!transport.destroyed) {
      transport.destroy();
    }
  });
};

const ownServerSocket = (socket: Net.Socket) => {
  ownTransport(socket);
};

const onClientError = (_error: Error, socket: Duplex) => {
  if (!socket.destroyed) {
    socket.destroy();
  }
};

const proxyHttpRequest = (input: {
  readonly request: Http.IncomingMessage;
  readonly response: Http.ServerResponse;
  readonly targetHost: string;
  readonly targetPort: number;
}) => {
  ownTransport(input.request);
  ownTransport(input.response);
  ownTransport(input.request.socket);

  if (input.request.destroyed || input.response.destroyed || input.response.writableEnded) {
    return;
  }

  let activeProxyResponse: Http.IncomingMessage | undefined;
  let upstreamCleanedUp = false;

  const cleanupUpstream = () => {
    if (upstreamCleanedUp) return;
    upstreamCleanedUp = true;
    input.request.unpipe(proxyRequest);
    if (activeProxyResponse) {
      activeProxyResponse.unpipe(input.response);
      if (!activeProxyResponse.destroyed) {
        activeProxyResponse.destroy();
      }
    }
    if (!proxyRequest.destroyed) {
      proxyRequest.destroy();
    }
  };

  const failFromUpstream = () => {
    const headersAlreadySent = input.response.headersSent;
    cleanupUpstream();
    if (input.response.destroyed || input.response.writableEnded) {
      return;
    }
    if (!headersAlreadySent) {
      input.response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      input.response.end("Cafe Code HTTPS proxy could not reach the local backend.");
      return;
    }
    // Headers were already forwarded; abort the response rather than appending
    // proxy error text onto a truncated body.
    input.response.destroy();
  };

  const cancelFromClient = () => {
    if (input.response.writableFinished) {
      return;
    }
    cleanupUpstream();
    if (!input.response.destroyed) {
      input.response.destroy();
    }
  };

  const proxyRequest = Http.request(
    {
      hostname: input.targetHost,
      port: input.targetPort,
      path: input.request.url ?? "/",
      method: input.request.method,
      headers: proxyHeaders({
        headers: input.request.headers,
        client: input.request.socket.remoteAddress ?? "",
        targetHost: input.targetHost,
        targetPort: input.targetPort,
      }),
    },
    (proxyResponse) => {
      ownTransport(proxyResponse);
      if (upstreamCleanedUp || input.response.destroyed || input.response.writableEnded) {
        if (!proxyResponse.destroyed) {
          proxyResponse.destroy();
        }
        return;
      }
      activeProxyResponse = proxyResponse;
      proxyResponse.on("error", failFromUpstream);
      proxyResponse.on("aborted", failFromUpstream);
      proxyResponse.on("close", () => {
        if (!proxyResponse.complete) {
          failFromUpstream();
        }
      });
      input.response.writeHead(
        proxyResponse.statusCode ?? 502,
        proxyResponse.statusMessage,
        proxyResponse.headers,
      );
      proxyResponse.pipe(input.response);
    },
  );

  proxyRequest.on("error", () => {
    if (activeProxyResponse) {
      input.request.unpipe(proxyRequest);
      if (!activeProxyResponse.complete && activeProxyResponse.destroyed) {
        failFromUpstream();
      }
      return;
    }
    failFromUpstream();
  });

  input.request.on("aborted", cancelFromClient);
  input.request.on("error", cancelFromClient);
  input.request.on("close", () => {
    if (!input.request.complete) {
      cancelFromClient();
    }
  });
  input.response.on("error", cancelFromClient);
  input.response.on("close", cancelFromClient);

  input.request.pipe(proxyRequest);
};

const proxyWebSocketUpgrade = (input: {
  readonly request: Http.IncomingMessage;
  readonly socket: Duplex;
  readonly head: Buffer;
  readonly targetHost: string;
  readonly targetPort: number;
}) => {
  ownTransport(input.request);
  ownTransport(input.socket);
  const closeBoth = () => {
    if (!input.socket.destroyed) input.socket.destroy();
    if (!targetSocket.destroyed) targetSocket.destroy();
  };

  const targetSocket = Net.connect(
    {
      host: input.targetHost,
      port: input.targetPort,
    },
    () => {
      if (input.socket.destroyed || targetSocket.destroyed) {
        closeBoth();
        return;
      }
      targetSocket.write(
        `${input.request.method ?? "GET"} ${input.request.url ?? "/"} HTTP/${
          input.request.httpVersion
        }\r\n`,
      );
      const headers = proxyHeaders({
        headers: input.request.headers,
        client: input.request.socket.remoteAddress ?? "",
        targetHost: input.targetHost,
        targetPort: input.targetPort,
      });
      for (const [name, value] of Object.entries(headers)) {
        if (value === undefined) continue;
        writeHeaderLine(targetSocket, name, value);
      }
      targetSocket.write("\r\n");
      if (input.head.length > 0) {
        targetSocket.write(input.head);
      }
      input.socket.pipe(targetSocket);
      targetSocket.pipe(input.socket);
    },
  );

  targetSocket.on("error", closeBoth);
  input.socket.on("error", closeBoth);
  input.socket.on("close", closeBoth);
  targetSocket.on("close", closeBoth);
};

const listenHttpsServer = (server: Https.Server, config: ServerConfigShape, httpsPort: number) =>
  Effect.tryPromise({
    try: () =>
      new Promise<void>((resolve, reject) => {
        const onError = (error: unknown) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen({
          port: httpsPort,
          ...(config.host ? { host: config.host } : {}),
        });
      }),
    catch: (cause) => new HttpsSiblingServerError({ operation: "listen", cause }),
  });

const closeHttpsServer = (server: Https.Server) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      }),
  );

const acquireHttpsSiblingServer: Effect.Effect<
  Https.Server | null,
  HttpsSiblingServerError | HttpsCertificateError | ServerSettingsError,
  Scope.Scope | ServerConfig | HttpServer.HttpServer | ServerSettingsService
> = Effect.gen(function* () {
  const config = yield* ServerConfig;
  if (!config.httpsEnabled || config.httpsPort === undefined) {
    return null;
  }

  const httpServer = yield* HttpServer.HttpServer;
  const targetPort = resolveListeningPort(httpServer.address, config.port);
  // Use the observed bound address. A configured DNS name may resolve to a
  // different address later; neither credentials nor proxy authority may follow it.
  const targetHost = resolveHttpsProxyTarget(httpServer.address, config.host);
  httpsProxyAuthority.admitPeer(targetHost);
  const settings = yield* ServerSettingsService;
  const { httpsCertificateNames } = yield* settings.getSettings;
  const certificate = yield* ensureHttpsCertificateMaterial(config, httpsCertificateNames);

  const server = Https.createServer(
    {
      cert: certificate.cert,
      key: certificate.key,
    },
    (request, response) =>
      proxyHttpRequest({
        request,
        response,
        targetHost,
        targetPort,
      }),
  );
  server.on("connection", ownServerSocket);
  server.on("secureConnection", ownServerSocket);
  server.on("clientError", onClientError);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      server.off("connection", ownServerSocket);
      server.off("secureConnection", ownServerSocket);
      server.off("clientError", onClientError);
    }),
  );
  server.on("upgrade", (request, socket, head) =>
    proxyWebSocketUpgrade({
      request,
      socket,
      head,
      targetHost,
      targetPort,
    }),
  );

  yield* listenHttpsServer(server, config, config.httpsPort);
  const bridge = certificate.legacyBridge;
  if (bridge) {
    yield* Effect.gen(function* () {
      // A bridge can survive several months. Bound each sleep to the native
      // timer range, then swap the chain for new handshakes at legacy expiry.
      while (true) {
        const remaining = bridge.expiresAt - (yield* Clock.currentTimeMillis);
        if (remaining <= 0) break;
        yield* Effect.sleep(Math.min(remaining, DAY_MS));
      }
      yield* Effect.try({
        try: () => server.setSecureContext({ cert: bridge.replacementChain, key: certificate.key }),
        catch: () =>
          new HttpsSiblingServerError({ operation: "retire the legacy chain", cause: null }),
      }).pipe(
        Effect.catch(() => Effect.logError("Could not retire the legacy HTTPS certificate chain.")),
      );
    }).pipe(Effect.forkScoped({ uninterruptible: false }));
  }

  const address = server.address();
  const boundPort =
    typeof address === "object" && address !== null && "port" in address
      ? address.port
      : config.httpsPort;
  const host = config.host && !isWildcardHost(config.host) ? config.host : "127.0.0.1";
  yield* Effect.logInfo("HTTPS listener ready", {
    origin: `https://${formatHostForUrl(host)}:${boundPort}`,
    proxiedHttpPort: targetPort,
  });
  return server;
});

export const startHttpsSiblingServer: Effect.Effect<
  Https.Server | null,
  HttpsSiblingServerError | HttpsCertificateError | ServerSettingsError,
  Scope.Scope | ServerConfig | HttpServer.HttpServer | ServerSettingsService
> = Effect.acquireRelease(acquireHttpsSiblingServer, (server) =>
  server === null ? Effect.void : closeHttpsServer(server).pipe(Effect.ignore),
);
