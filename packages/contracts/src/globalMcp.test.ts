import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  GlobalMcpEnvEntries,
  GlobalMcpHeaderEntries,
  GlobalMcpRemoteUrl,
  GlobalMcpSaveInput,
  GlobalMcpServerName,
  isReservedGlobalMcpServerName,
  isValidGlobalMcpRemoteUrl,
} from "./globalMcp.ts";

const isServerName = Schema.is(GlobalMcpServerName);
const isRemoteUrl = Schema.is(GlobalMcpRemoteUrl);
const isHeaderEntries = Schema.is(GlobalMcpHeaderEntries);
const isEnvEntries = Schema.is(GlobalMcpEnvEntries);
const decodeSaveInput = Schema.decodeUnknownSync(GlobalMcpSaveInput);

describe("globalMcp contracts", () => {
  it("validates server names and blocks reserved Cafe built-in names", () => {
    expect(isServerName("linear")).toBe(true);
    expect(isServerName("GitHub_MCP-1")).toBe(true);
    expect(isServerName("")).toBe(false);
    expect(isServerName("-starts-with-dash")).toBe(false);
    expect(isServerName("has space")).toBe(false);
    expect(isServerName("has.dot")).toBe(false);
    expect(isServerName("a".repeat(65))).toBe(false);

    for (const reserved of [
      "cafe-code",
      "cafe_code",
      "CAFE-CODE-extra",
      "cafe-scheduling",
      "cafe_scheduling_1",
      "cafe-viz",
      "cafe-visualizations",
      "cafe-native",
      "cua_repl",
      "cua-repl",
    ]) {
      expect(isReservedGlobalMcpServerName(reserved)).toBe(true);
      expect(isServerName(reserved)).toBe(false);
    }

    expect(isReservedGlobalMcpServerName("cafe-custom")).toBe(false);
    expect(isServerName("cafe-custom")).toBe(true);
  });

  it("allows https and loopback http remote URLs while rejecting unsafe URLs", () => {
    for (const valid of [
      "https://mcp.linear.app/mcp",
      "https://example.com:8443/v1/mcp?region=us",
      "http://localhost:3000/mcp",
      "http://127.0.0.1:8080/mcp",
      "http://[::1]:8080/mcp",
    ]) {
      expect(isValidGlobalMcpRemoteUrl(valid)).toBe(true);
      expect(isRemoteUrl(valid)).toBe(true);
    }

    for (const invalid of [
      "http://mcp.linear.app/mcp",
      "http://192.168.1.10:3000/mcp",
      "https://user:pass@mcp.linear.app/mcp",
      "https://mcp.linear.app/mcp#fragment",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "https://mcp.linear.app/mcp\r\nX-Injected: 1",
    ]) {
      expect(isValidGlobalMcpRemoteUrl(invalid)).toBe(false);
      expect(isRemoteUrl(invalid)).toBe(false);
    }
  });

  it("rejects hop-by-hop headers, CRLF injection, and duplicate header or env keys", () => {
    expect(
      isHeaderEntries([
        { name: "Authorization", value: "Bearer tok", sensitive: true },
        { name: "X-Workspace", value: "eng", sensitive: false },
      ]),
    ).toBe(true);

    expect(isHeaderEntries([{ name: "Host", value: "evil.example", sensitive: false }])).toBe(
      false,
    );
    expect(
      isHeaderEntries([{ name: "Transfer-Encoding", value: "chunked", sensitive: false }]),
    ).toBe(false);
    expect(isHeaderEntries([{ name: "X-Test", value: "ok\r\nEvil: 1", sensitive: false }])).toBe(
      false,
    );
    expect(
      isHeaderEntries([
        { name: "Authorization", value: "a", sensitive: true },
        { name: "authorization", value: "b", sensitive: true },
      ]),
    ).toBe(false);

    expect(
      isEnvEntries([
        { name: "API_TOKEN", value: "secret", sensitive: true },
        { name: "LOG_LEVEL", value: "info", sensitive: false },
      ]),
    ).toBe(true);
    expect(
      isEnvEntries([
        { name: "API_TOKEN", value: "a", sensitive: true },
        { name: "API_TOKEN", value: "b", sensitive: true },
      ]),
    ).toBe(false);
    expect(isEnvEntries([{ name: "BAD\0KEY", value: "x", sensitive: false }])).toBe(false);
    expect(isEnvEntries([{ name: "OK_KEY", value: "bad\0val", sensitive: false }])).toBe(false);
  });

  it("decodes stdio and http GlobalMcpSaveInput payloads", () => {
    const httpSaved = decodeSaveInput({
      name: "linear",
      enabled: true,
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      authMode: "oauth",
      headers: [],
      oauthClientId: "client-123.apps.googleusercontent.com",
      oauthClientSecret: "GOCSPX-secret-value",
      oauthScope: "read write",
    });
    expect(httpSaved.transport).toBe("http");

    const httpClearedSecret = decodeSaveInput({
      name: "linear",
      enabled: true,
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      authMode: "oauth",
      headers: [],
      oauthClientId: "client-123.apps.googleusercontent.com",
      oauthClientSecret: null,
    });
    expect(httpClearedSecret.transport).toBe("http");

    const stdioSaved = decodeSaveInput({
      name: "filesystem",
      enabled: true,
      disabledProviders: ["grok"],
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      env: [{ name: "API_KEY", value: "top-secret", sensitive: true }],
    });
    expect(stdioSaved.transport).toBe("stdio");
  });
});
