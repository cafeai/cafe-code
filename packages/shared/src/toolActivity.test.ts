import { describe, expect, it } from "vitest";

import { deriveToolActivityPresentation, summarizeToolArguments } from "./toolActivity.ts";

describe("toolActivity", () => {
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
});
