// @effect-diagnostics nodeBuiltinImport:off
import * as Http from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { describe, expect, it } from "vitest";
import { readHttpBody, readHttpJson } from "./httpBody.ts";

async function fixture(task: (port: number) => Promise<void>) {
  const nodeServer = Http.createServer();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* HttpServer.HttpServer;
        yield* server.serve(
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const bytes = yield* readHttpBody(request, 1024, 150);
            return HttpServerResponse.text(String(bytes.length));
          }).pipe(
            // Deliberately omit Connection: close. Reader retirement must not
            // depend on a route preserving the shared error-response helper.
            Effect.catchTag("HttpBodyError", (error) =>
              Effect.succeed(HttpServerResponse.text("Refused", { status: error.status })),
            ),
          ),
        );
        if (server.address._tag !== "TcpAddress") throw new Error("Expected TCP fixture");
        // Retire only this fixture's sockets after its assertions, before the
        // normal server finalizer waits for HTTP keep-alive retirement.
        yield* Effect.addFinalizer(() => Effect.sync(() => nodeServer.closeAllConnections()));
        yield* Effect.promise(() =>
          task(server.address._tag === "TcpAddress" ? server.address.port : 0),
        );
      }),
    ).pipe(
      Effect.provide(
        NodeHttpServer.layer(() => nodeServer, { host: "127.0.0.1", port: 0 }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
}

describe("native bounded body admission", () => {
  it("closes a rejected declared-size request without waiting for its remaining bytes", async () => {
    await fixture(async (port) => {
      let connection: string | undefined;
      let status: number | undefined;
      await new Promise<void>((resolve, reject) => {
        const request = Http.request(
          {
            host: "127.0.0.1",
            port,
            method: "POST",
            headers: { "content-length": "1025", connection: "keep-alive" },
          },
          (response) => {
            status = response.statusCode;
            connection = response.headers.connection;
            response.resume();
          },
        );
        request.on("error", reject);
        request.once("close", resolve);
        // Never send the advertised remainder or end the request. The server
        // must send its response and retire this exact socket independently.
        request.write("x");
      });
      expect(status).toBe(413);
      expect(connection).toBe("close");
      expect(
        (await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: "ok" })).status,
      ).toBe(200);
    });
  });

  it("admits the boundary and rejects declared/chunked overflow and slow delivery", async () => {
    await fixture(async (port) => {
      const send = (chunks: readonly Buffer[], delay = 0) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const request = Http.request(
            { host: "127.0.0.1", port, path: "/", method: "POST" },
            (response) => {
              let body = "";
              response.on("data", (chunk) => {
                body += chunk;
              });
              response.on("end", () => resolve({ status: response.statusCode!, body }));
            },
          );
          request.on("error", reject);
          for (const chunk of chunks) request.write(chunk);
          if (delay) {
            // Native callback deadline keeps exact socket/process lifetime, cancellation and ref/unref behavior.
            // @effect-diagnostics-next-line globalTimers:off
            const timer = setTimeout(() => request.end(), delay);
            request.on("close", () => clearTimeout(timer));
          } else request.end();
        });
      expect(await send([Buffer.alloc(1024)])).toEqual({ status: 200, body: "1024" });
      expect((await send([Buffer.alloc(1024), Buffer.alloc(1)])).status).toBe(413);
      expect(
        (await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: "x".repeat(1025) }))
          .status,
      ).toBe(413);
      expect((await send([Buffer.alloc(1)], 350)).status).toBe(408);
      expect((await send([Buffer.alloc(1)])).status).toBe(200);
    });
  });
  it("retires an early-disconnected request without poisoning later admission", async () => {
    await fixture(async (port) => {
      await new Promise<void>((resolve) => {
        const request = Http.request({ host: "127.0.0.1", port, method: "POST" });
        request.on("error", () => {});
        request.on("close", resolve);
        request.write("partial");
        request.destroy();
      });
      expect(
        (await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: "ok" })).status,
      ).toBe(200);
    });
  });

  it("enforces application/json Content-Type on readHttpJson while permitting charset parameters", async () => {
    const nodeServer = Http.createServer();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* HttpServer.HttpServer;
          yield* server.serve(
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              const body = yield* readHttpJson(request, 1024);
              return HttpServerResponse.jsonUnsafe(body);
            }).pipe(
              Effect.catchTag("HttpBodyError", (error) =>
                Effect.succeed(HttpServerResponse.text("Refused", { status: error.status })),
              ),
            ),
          );
          if (server.address._tag !== "TcpAddress") throw new Error("Expected TCP fixture");
          yield* Effect.addFinalizer(() => Effect.sync(() => nodeServer.closeAllConnections()));
          const port = server.address.port;
          yield* Effect.promise(async () => {
            expect(
              (
                await fetch(`http://127.0.0.1:${port}/`, {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    origin: `http://127.0.0.1:${port}`,
                  },
                  body: JSON.stringify({ ok: true }),
                })
              ).status,
            ).toBe(200);
            expect(
              (
                await fetch(`http://127.0.0.1:${port}/`, {
                  method: "POST",
                  headers: { "content-type": "Application/JSON; charset=utf-8" },
                  body: JSON.stringify({ ok: true }),
                })
              ).status,
            ).toBe(200);
            expect(
              (
                await fetch(`http://127.0.0.1:${port}/`, {
                  method: "POST",
                  headers: { "content-type": "text/plain; charset=utf-8" },
                  body: JSON.stringify({ ok: true }),
                })
              ).status,
            ).toBe(400);
            // Browser simple POST with Origin and no Content-Type must be refused.
            expect(
              (
                await fetch(`http://127.0.0.1:${port}/`, {
                  method: "POST",
                  headers: { origin: `http://127.0.0.1:${port}` },
                  body: JSON.stringify({ ok: true }),
                })
              ).status,
            ).toBe(400);
            // Non-browser caller without Origin and without Content-Type remains admitted.
            const noHeadersStatus = await new Promise<number>((resolve, reject) => {
              const req = Http.request(
                { host: "127.0.0.1", port, path: "/", method: "POST" },
                (res) => {
                  res.resume();
                  resolve(res.statusCode ?? 0);
                },
              );
              req.on("error", reject);
              req.end(JSON.stringify({ ok: true }));
            });
            expect(noHeadersStatus).toBe(200);
          });
        }),
      ).pipe(
        Effect.provide(
          NodeHttpServer.layer(() => nodeServer, { host: "127.0.0.1", port: 0 }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
    );
  });
});
