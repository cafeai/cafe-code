import { describe, expect, it } from "vitest";
import {
  looksSensitiveKey,
  parseGlobalMcpJsonSnippet,
  parseSmartGlobalMcpInput,
} from "./globalMcpJsonImport";

describe("globalMcpJsonImport", () => {
  it("classifies sensitive env and header keys accurately", () => {
    expect(looksSensitiveKey("Authorization")).toBe(true);
    expect(looksSensitiveKey("LINEAR_API_KEY")).toBe(true);
    expect(looksSensitiveKey("GITHUB_TOKEN")).toBe(true);
    expect(looksSensitiveKey("CLIENT_SECRET")).toBe(true);
    expect(looksSensitiveKey("X-Workspace")).toBe(false);
    expect(looksSensitiveKey("LOG_LEVEL")).toBe(false);
  });

  it("parses Claude Desktop mcpServers JSON with remote OAuth default and local stdio", () => {
    const result = parseGlobalMcpJsonSnippet(
      JSON.stringify({
        mcpServers: {
          linear: {
            url: "https://mcp.linear.app/mcp",
          },
          github: {
            url: "https://api.githubcopilot.com/mcp/",
            headers: {
              Authorization: "Bearer gh_secret_123",
              "X-Toolsets": "issues",
            },
          },
          filesystem: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
            env: {
              API_TOKEN: "tok_123",
              LOG_LEVEL: "debug",
            },
          },
        },
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.drafts).toEqual([
      {
        name: "linear",
        transport: "http",
        command: "",
        args: [],
        env: [],
        url: "https://mcp.linear.app/mcp",
        authMode: "oauth",
        headers: [],
      },
      {
        name: "github",
        transport: "http",
        command: "",
        args: [],
        env: [],
        url: "https://api.githubcopilot.com/mcp/",
        authMode: "headers",
        headers: [
          { name: "Authorization", value: "Bearer gh_secret_123", sensitive: true },
          { name: "X-Toolsets", value: "issues", sensitive: false },
        ],
      },
      {
        name: "filesystem",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        env: [
          { name: "API_TOKEN", value: "tok_123", sensitive: true },
          { name: "LOG_LEVEL", value: "debug", sensitive: false },
        ],
        url: "",
        authMode: "oauth",
        headers: [],
      },
    ]);
  });

  it("parses OpenCode mcp JSON array commands and single-server URL snippets", () => {
    const opencode = parseGlobalMcpJsonSnippet(
      JSON.stringify({
        mcp: {
          local_docs: {
            type: "local",
            command: ["npx", "-y", "docs-mcp"],
            environment: { DOCS_API_KEY: "sec" },
          },
        },
      }),
    );
    expect(opencode.ok).toBe(true);
    if (opencode.ok) {
      expect(opencode.drafts[0]).toMatchObject({
        name: "local_docs",
        transport: "stdio",
        command: "npx",
        args: ["-y", "docs-mcp"],
        env: [{ name: "DOCS_API_KEY", value: "sec", sensitive: true }],
      });
    }

    const singleUrl = parseGlobalMcpJsonSnippet(
      JSON.stringify({ url: "https://mcp.linear.app/mcp" }),
    );
    expect(singleUrl.ok).toBe(true);
    if (singleUrl.ok) {
      expect(singleUrl.drafts[0]).toMatchObject({
        name: "linear",
        transport: "http",
        url: "https://mcp.linear.app/mcp",
        authMode: "oauth",
      });
    }
  });

  it("rejects malformed JSON and non-loopback plaintext HTTP URLs", () => {
    expect(parseGlobalMcpJsonSnippet("{broken")).toEqual({
      ok: false,
      error: "Invalid JSON syntax.",
    });
    const insecure = parseGlobalMcpJsonSnippet(
      JSON.stringify({ mcpServers: { bad: { url: "http://mcp.example.com/mcp" } } }),
    );
    expect(insecure.ok).toBe(false);
  });

  it("auto-detects remote URLs, local stdio commands with inline env/quotes, and JSON from a single input", () => {
    expect(parseSmartGlobalMcpInput("https://mcp.example.com/mcp")).toEqual({
      kind: "http",
      url: "https://mcp.example.com/mcp",
      suggestedName: "example",
    });

    expect(parseSmartGlobalMcpInput("http://example.com/mcp")).toMatchObject({
      kind: "invalid",
    });

    expect(
      parseSmartGlobalMcpInput('npx -y @modelcontextprotocol/server-filesystem "/Users/my docs"'),
    ).toEqual({
      kind: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/Users/my docs"],
      env: [],
      suggestedName: "filesystem",
    });

    expect(
      parseSmartGlobalMcpInput("GITHUB_TOKEN=ghp_secret uvx mcp-server-git --repository ."),
    ).toEqual({
      kind: "stdio",
      command: "uvx",
      args: ["mcp-server-git", "--repository", "."],
      env: [{ name: "GITHUB_TOKEN", value: "ghp_secret", sensitive: true }],
      suggestedName: "git",
    });

    const json = parseSmartGlobalMcpInput(
      JSON.stringify({ mcpServers: { docs: { url: "https://mcp.docs.example/mcp" } } }),
    );
    expect(json.kind).toBe("json");
    if (json.kind === "json") {
      expect(json.drafts).toHaveLength(1);
      expect(json.drafts[0]?.name).toBe("docs");
    }
  });
});
