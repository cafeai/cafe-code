import { describe, expect, it } from "vitest";

import {
  deriveToolActivityPresentation,
  extractAcpMcpToolCall,
  readCodexWebActivity,
  summarizeToolArguments,
  toolActivityPreviewLine,
} from "./toolActivity.ts";

const shortLine = (input: Parameters<typeof toolActivityPreviewLine>[0]) =>
  toolActivityPreviewLine(input, 40);

const codexWebItem = (action: unknown, query = "first ...") => ({
  type: "webSearch",
  query,
  action,
  get results(): never {
    throw new Error("results must stay private");
  },
});

describe("toolActivity", () => {
  it("takes native web previews only from the bounded request fields", () => {
    const queries = ["first", "sk-private-example-value-1234567890", "third\nline", "fourth"];
    expect(readCodexWebActivity(codexWebItem({ type: "search", queries }))).toEqual({
      action: "search",
      detail: "first · [redacted] · third line",
    });
    expect(readCodexWebActivity(codexWebItem(null))).toEqual({
      action: "browse",
      detail: "first ...",
    });
    expect(readCodexWebActivity(codexWebItem({ type: "search", query: "single" }))?.detail).toBe(
      "single",
    );
    expect(
      readCodexWebActivity(
        codexWebItem({ type: "findInPage", pattern: "\u202e" + "x".repeat(50_000) }),
      )?.detail,
    ).toBe("x".repeat(399) + "…");
    expect(readCodexWebActivity({ type: "other", action: { type: "search" } })).toBeUndefined();
  });

  it("shows page locations without credentials, parameters, fragments or internal references", () => {
    const address = "https://alice:password@example.org/page?key=private#secret";
    expect(readCodexWebActivity(codexWebItem({ type: "openPage", url: address }, address))).toEqual(
      {
        action: "openPage",
        detail: "https://example.org/page",
      },
    );
    for (const url of ["turn0search1", "file:///private", "https://[invalid"]) {
      expect(
        readCodexWebActivity(codexWebItem({ type: "openPage", url }, url))?.detail,
      ).toBeUndefined();
    }
  });

  it("normalizes command tools to a stable ran-command label", () => {
    expect(
      deriveToolActivityPresentation({
        itemType: "command_execution",
        title: "Terminal",
        detail: "Terminal",
        data: {
          command: "yarn lint",
        },
        fallbackSummary: "Terminal",
      }),
    ).toEqual({
      summary: "Ran command",
      detail: "yarn lint",
    });
  });

  it("uses structured file paths for read-file tools when available", () => {
    expect(
      deriveToolActivityPresentation({
        itemType: "dynamic_tool_call",
        title: "Read File",
        detail: "Read File",
        data: {
          kind: "read",
          locations: [{ path: "/tmp/app.ts" }],
        },
        fallbackSummary: "Read File",
      }),
    ).toEqual({
      summary: "Read file",
      detail: "/tmp/app.ts",
    });
  });

  it("drops duplicated generic read-file detail when no path is available", () => {
    expect(
      deriveToolActivityPresentation({
        itemType: "dynamic_tool_call",
        title: "Read File",
        detail: "Read File",
        data: {
          kind: "read",
          rawInput: {},
        },
        fallbackSummary: "Read File",
      }),
    ).toEqual({
      summary: "Read file",
    });
  });

  it("uses completed Grok web-search output when the input omits the query", () => {
    expect(
      deriveToolActivityPresentation({
        itemType: "web_search",
        title: "Web search:",
        detail: "Web search:",
        data: {
          kind: "search",
          rawInput: { backend: true, variant: "web_search" },
          rawOutput: {
            action: {
              type: "search",
              query: "current ACP release",
              sources: [],
            },
          },
        },
        fallbackSummary: "Web search:",
      }),
    ).toEqual({
      summary: "Searched the web",
      detail: "current ACP release",
    });
  });

  it("shows nested custom-tool arguments after dropping duplicate title detail", () => {
    expect(
      deriveToolActivityPresentation({
        itemType: "dynamic_tool_call",
        title: "cafe-code__list_threads",
        detail: "cafe-code__list_threads",
        data: {
          kind: "other",
          rawInput: {
            variant: "mcp",
            tool_name: "cafe-code__list_threads",
            tool_input: { state: "active" },
          },
        },
        fallbackSummary: "cafe-code__list_threads",
      }),
    ).toEqual({
      summary: "cafe-code__list_threads",
      detail: '{"state":"active"}',
    });
  });

  it("bounds tool arguments and redacts common credential fields", () => {
    expect(summarizeToolArguments(null)).toBeUndefined();
    expect(
      summarizeToolArguments({
        query: "active pull requests",
        apiKey: "sk-example-secret-value-1234567890",
        headers: { Authorization: "Bearer example-secret-value-1234567890" },
      }),
    ).toBe('{"query":"active pull requests","apiKey":"[redacted]","headers":"[redacted]"}');
    expect(summarizeToolArguments({ query: "x".repeat(500) })?.length).toBe(400);
  });

  it("names saved work in one line without its shell, line breaks or credentials", () => {
    expect(shortLine({ description: "Check the tree", command: "git status" })).toBe(
      "Check the tree",
    );
    expect(shortLine({ command: `/bin/zsh -lc "git status\n  --short"`, detail: "output" })).toBe(
      "git status --short",
    );
    expect(shortLine({ command: null, detail: "yarn test <exited with exit code 1>" })).toBe(
      "yarn test",
    );
    expect(shortLine({ command: 'curl -H "Authorization: Bearer abc123"' })).toBe(
      'curl -H "Authorization: Bearer [redacte…',
    );
    expect(shortLine({ description: null, command: null, detail: " \n " })).toBeUndefined();
  });

  it("removes a long command's shell before shortening it and never splits a character", () => {
    expect(toolActivityPreviewLine({ command: `bash -c "${"x".repeat(300)}"` }, 20)).toBe(
      `${"x".repeat(19)}…`,
    );
    expect(toolActivityPreviewLine({ command: `${"x".repeat(18)}🫖 tail` }, 20)).toBe(
      `${"x".repeat(18)}…`,
    );
    expect(toolActivityPreviewLine({ command: "x".repeat(20) }, 20)).toBe("x".repeat(20));
  });

  it("extracts Antigravity PascalCase CommandLine and Path fields", () => {
    expect(
      deriveToolActivityPresentation({
        itemType: "command_execution",
        title: "git status",
        data: {
          kind: "execute",
          rawInput: { CommandLine: "git status", WaitMsBeforeAsync: 5000 },
        },
      }),
    ).toEqual({
      summary: "Ran command",
      detail: "git status",
    });

    expect(
      deriveToolActivityPresentation({
        itemType: "file_change",
        title: "File app.ts",
        data: {
          kind: "edit",
          rawInput: { Path: "/tmp/app.ts", Content: "export {};" },
        },
      }),
    ).toEqual({
      summary: "Changed files",
      detail: "/tmp/app.ts",
    });
  });

  it("classifies web searches and web fetches separately from local file searches", () => {
    expect(
      deriveToolActivityPresentation({
        itemType: "web_search",
        title: "Search the web",
        detail: "Search the web",
        data: {
          kind: "search",
          rawInput: { query: "顔文字 煽り simeji" },
        },
        fallbackSummary: "Search the web",
      }),
    ).toEqual({
      summary: "Searched the web",
      detail: "顔文字 煽り simeji",
    });

    expect(
      deriveToolActivityPresentation({
        itemType: "web_search",
        title: "Search",
        detail: "Search",
        data: {
          kind: "search",
          rawInput: { query: "effect rpc websocket", domain: "effect.website" },
        },
        fallbackSummary: "Search",
      }),
    ).toEqual({
      summary: "Searched the web",
      detail: "effect rpc websocket",
    });

    expect(
      deriveToolActivityPresentation({
        itemType: "web_search",
        title: "Open URL",
        detail: "Open URL",
        data: {
          kind: "fetch",
          rawInput: { Url: "https://example.com/docs" },
        },
        fallbackSummary: "Open URL",
      }),
    ).toEqual({
      summary: "Opened web page",
      detail: "https://example.com/docs",
    });

    expect(
      deriveToolActivityPresentation({
        itemType: "web_search",
        title: "grep_search",
        detail: "grep_search",
        data: {
          kind: "search",
          rawInput: { Query: "web_search", SearchPath: "/workspace/src" },
        },
        fallbackSummary: "grep_search",
      }),
    ).toEqual({
      summary: "Searched files",
      detail: "web_search",
    });

    expect(
      deriveToolActivityPresentation({
        itemType: "web_search",
        title: "find_by_name",
        detail: "find_by_name",
        data: {
          kind: "search",
          rawInput: { Pattern: "*toolActivity*", SearchDirectory: "/workspace" },
        },
        fallbackSummary: "find_by_name",
      }),
    ).toEqual({
      summary: "Searched files",
      detail: "*toolActivity*",
    });

    expect(
      deriveToolActivityPresentation({
        itemType: "web_search",
        title: "Search fixture · search_text",
        detail: "Search fixture · search_text",
        data: {
          kind: "search",
          rawInput: { pattern: "web_search", path: "/workspace/packages" },
          rawOutput: { totalFiles: 4 },
        },
        fallbackSummary: "Search fixture · search_text",
      }),
    ).toEqual({
      summary: "Searched files",
      detail: "web_search",
    });
  });

  it("presents Antigravity/ACP call_mcp_tool calls as MCP tool calls instead of blank commands", () => {
    expect(
      deriveToolActivityPresentation({
        itemType: "command_execution",
        title: "Run `call_mcp_tool`",
        data: {
          kind: "execute",
          rawInput: {
            ServerName: "colaboratory",
            ToolName: "create_runtime",
            Arguments: {
              runtime: { accelerator: "L4" },
              apiKey: "sk-example-secret-value-1234567890",
            },
          },
        },
      }),
    ).toEqual({
      summary: "MCP tool call",
      detail: 'colaboratory.create_runtime: {"runtime":{"accelerator":"L4"},"apiKey":"[redacted]"}',
    });

    expect(
      deriveToolActivityPresentation({
        itemType: "mcp_tool_call",
        title: "call_mcp_tool",
        data: {
          kind: "execute",
          rawInput: {
            ServerName: "colaboratory",
            ToolName: "list_runtimes",
            Arguments: {},
          },
        },
      }),
    ).toEqual({
      summary: "MCP tool call",
      detail: "colaboratory.list_runtimes",
    });

    // Real shell commands must not be reclassified even if MCP keys appear alongside them.
    expect(
      deriveToolActivityPresentation({
        itemType: "command_execution",
        title: "Run command",
        data: {
          kind: "execute",
          rawInput: {
            CommandLine: "colab usage",
            ServerName: "colaboratory",
            ToolName: "list_runtimes",
          },
        },
      }),
    ).toEqual({
      summary: "Ran command",
      detail: "colab usage",
    });

    expect(
      extractAcpMcpToolCall({
        get rawInput(): never {
          throw new Error("must not read getters");
        },
      }),
    ).toBeUndefined();
  });
});
