import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { describe, expect, it } from "vitest";
import { httpSecurityLayer } from "./httpSecurity.ts";
import { isLocalPeer, makeHttpsProxyAuthority } from "./httpTransport.ts";
import { ServerConfig } from "./config.ts";
import {
  canReadProviderActivityDiagnostic,
  hasObservedPrivateRpcTransport,
} from "./websocket/providerDiagnosticAccess.ts";

describe("external HTTPS policy before route execution", () => {
  it("rejects spoofed provenance and every sensitive route before its handler can read credentials", async () => {
    let calls = 0;
    const routes = Layer.mergeAll(
      HttpRouter.add(
        "*",
        "/*",
        Effect.sync(() => {
          calls++;
          return HttpServerResponse.empty({ status: 204 });
        }),
      ),
      httpSecurityLayer,
    );
    const app = HttpRouter.toWebHandler(routes, { disableLogger: true });
    const context = Context.make(ServerConfig, { httpsEnabled: true, httpsPort: 9443 } as never);
    try {
      for (const path of [
        "/api/auth/bootstrap",
        "/api/client-debug-log",
        "/attachments/private.png",
        "/api/chat-images",
        "/api/chat-videos",
        "/ws",
        "/mcp",
        "/mcp/scheduling",
        "/api/../api/auth/bootstrap",
      ]) {
        const response = await app.handler(
          new Request(`http://cafe.example${path}`, {
            method: path === "/ws" ? "GET" : "POST",
            headers: {
              "x-cafe-code-https-proxy": "1",
              "x-forwarded-proto": "https",
              "x-cafe-code-proxy-authorization": "a".repeat(64),
            },
          }),
          context,
        );
        expect(response.status).toBe(403);
      }
      expect(calls).toBe(0);
      expect((await app.handler(new Request("http://cafe.example/"), context)).status).toBe(204);
      const httpOnly = Context.make(ServerConfig, { httpsEnabled: false } as never);
      expect(
        (
          await app.handler(
            new Request("http://cafe.example/api/auth/bootstrap", { method: "POST" }),
            httpOnly,
          )
        ).status,
      ).toBe(204);
      expect(calls).toBe(2);
    } finally {
      await app.dispose();
    }
  });
});

describe("private HTTPS sibling provenance", () => {
  it("requires the exact process capability and native peer, stripping supplied provenance", () => {
    const authority = makeHttpsProxyAuthority();
    const headers = authority.headers(
      {
        "x-forwarded-for": "forged",
        forwarded: "forged",
        "x-cafe-code-proxy-client": "forged",
        "x-cafe-code-https-proxy": "1",
        authorization: "Bearer preserved",
      },
      "203.0.113.4",
    );
    expect(headers).not.toHaveProperty("x-forwarded-for");
    expect(headers).not.toHaveProperty("forwarded");
    expect(headers.authorization).toBe("Bearer preserved");
    expect(headers["x-cafe-code-proxy-client"]).toBe("203.0.113.4");
    const request = (peer: string, input = headers) =>
      HttpServerRequest.fromWeb(
        new Request("http://localhost/", { headers: input as Record<string, string> }),
      ).modify({ remoteAddress: Option.some(peer) });
    for (const peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1"])
      expect(authority.isAuthenticated(request(peer))).toBe(true);
    expect(authority.isAuthenticated(request("203.0.113.4"))).toBe(false);
    expect(
      authority.isAuthenticated(
        request("127.0.0.1", {
          "x-cafe-code-https-proxy": "1",
          "x-forwarded-proto": "https",
        } as typeof headers),
      ),
    ).toBe(false);
    expect(makeHttpsProxyAuthority().isAuthenticated(request("127.0.0.1"))).toBe(false);
    expect(isLocalPeer("127.bad.host")).toBe(false);
  });
});

describe("private provider activity diagnostic admission", () => {
  it("retains the existing observed-peer loopback policy without granting remote cleartext access", () => {
    for (const address of ["127.0.0.1", "127.42.1.9", "::1", "[::1]", "::ffff:127.0.0.1"]) {
      expect(
        canReadProviderActivityDiagnostic("owner", hasObservedPrivateRpcTransport(address)),
      ).toBe(true);
      expect(
        canReadProviderActivityDiagnostic("client", hasObservedPrivateRpcTransport(address)),
      ).toBe(false);
    }
    for (const address of [
      "192.168.86.35",
      "10.0.0.24",
      "::ffff:192.168.86.35",
      "example.local",
      "",
      "   ",
      "[]",
      "[ ]",
      "127.attacker.example",
      "127.0.0.999",
      "::ffff:127.attacker.example",
      undefined,
    ]) {
      expect(
        canReadProviderActivityDiagnostic("owner", hasObservedPrivateRpcTransport(address)),
      ).toBe(false);
    }
    expect(canReadProviderActivityDiagnostic("owner", false)).toBe(false);
  });
});
