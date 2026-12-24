import { describe, expect, it } from "vitest";
import {
  looksSensitiveKey,
  parseGlobalMcpJsonSnippet,
  parseSmartGlobalMcpInput,
} from "./globalMcpJsonImport";

describe("globalMcpJsonImport", () => {
  it("previews remote and local install commands without running the installer as a server", () => {
    expect(
      parseSmartGlobalMcpInput(
        'claude mcp add --transport http issues https://mcp.linear.app/mcp --header "Authorization: Bearer example"',
      ),
    ).toMatchObject({
      kind: "json",
      drafts: [
        {
          name: "issues",
          transport: "http",
          authMode: "headers",
          headers: [{ name: "Authorization", sensitive: true }],
        },
      ],
    });
    expect(
      parseSmartGlobalMcpInput("codex mcp add docs --url https://mcp.notion.com/mcp"),
    ).toMatchObject({
      kind: "json",
      drafts: [{ name: "docs", transport: "http", authMode: "oauth" }],
    });
    expect(
      parseSmartGlobalMcpInput(
        'codex mcp add files --env LOG_LEVEL=debug -- node "folder name/server.js" --url nested',
      ),
    ).toMatchObject({
      kind: "json",
      drafts: [
        {
          name: "files",
          transport: "stdio",
          command: "node",
          args: ["folder name/server.js", "--url", "nested"],
          env: [{ name: "LOG_LEVEL", value: "debug" }],
        },
      ],
    });
    for (const malformed of [
      "claude mcp remove files",
      "codex mcp add docs --url http://example.org",
      "claude mcp add --scope project local -- node main.js",
      'codex mcp add files -- node "open',
      "claude mcp add files --",
      '{"mcpServers":{"a":{"command":"one"},"A":{"command":"two"}}}',
    ]) {
      expect(parseSmartGlobalMcpInput(malformed).kind).toBe("invalid");
    }
  });
  it("retains Windows paths and empty arguments in pasted setups", () => {
    expect(
      parseSmartGlobalMcpInput(
        'codex mcp add files -- "C:\\Program Files\\Tools\\node.exe" "C:\\Tools\\server.js" ""',
      ),
    ).toMatchObject({
      kind: "json",
      drafts: [
        {
          name: "files",
          transport: "stdio",
          command: "C:\\Program Files\\Tools\\node.exe",
          args: ["C:\\Tools\\server.js", ""],
        },
      ],
    });
  });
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

  it("parses nested oauth clientId, clientSecret, and scopes from pasted JSON", () => {
    const parsed = parseGlobalMcpJsonSnippet(
      JSON.stringify({
        mcpServers: {
          colab: {
            serverUrl: "https://colaboratory.googleapis.com/mcp",
            oauth: {
              clientId: "cid.apps.googleusercontent.com",
              clientSecret: "GOCSPX-secret",
              scopes: ["https://www.googleapis.com/auth/colaboratory"],
            },
          },
        },
      }),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.drafts[0]).toMatchObject({
        name: "colab",
        transport: "http",
        url: "https://colaboratory.googleapis.com/mcp",
        authMode: "oauth",
        oauthClientId: "cid.apps.googleusercontent.com",
        oauthClientSecret: "GOCSPX-secret",
        oauthScope: "https://www.googleapis.com/auth/colaboratory",
      });
    }
  });
});
