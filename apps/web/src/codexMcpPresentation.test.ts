import { describe, expect, it } from "vitest";
import {
  codexMcpHistoryTitle,
  finalizeCodexMcpAction,
  readCodexMcpInvocation,
} from "./codexMcpPresentation";

function codexAppsPayload(
  tool: string,
  args?: unknown,
  extra?: {
    readonly appContext?: Record<string, unknown>;
    readonly item?: Record<string, unknown>;
    readonly status?: string;
  },
) {
  return {
    itemType: "mcp_tool_call",
    ...(extra?.status ? { status: extra.status } : {}),
    data: {
      item: {
        server: "codex_apps",
        tool,
        ...(args !== undefined ? { arguments: args } : {}),
        ...(extra?.appContext ? { appContext: extra.appContext } : {}),
        ...extra?.item,
      },
    },
  };
}

describe("Codex MCP history presentation", () => {
  it("presents Video Understanding video_view across modalities and timestamp ranges without sediment pointers", () => {
    const appContext = {
      connectorId: "connector_openai_video_tool",
      appName: "Video Understanding",
      actionName: "video_view",
    };

    const watch = readCodexMcpInvocation(
      codexAppsPayload(
        "video_understanding.video_view",
        {
          source_ref: "sediment://file_0000000036d482a78e690d713e5a0427",
          start: 0,
          end: 40,
          modalities: ["frames", "audio"],
          fps: 0.12,
          resolution: 192,
        },
        { appContext },
      ),
    )!;
    expect(watch).toEqual({
      kind: "video_view",
      action: "video_watch",
      icon: "video",
      preview: "0:00–0:40",
      failed: false,
    });
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(watch, "completed"))).toBe("Watched video");

    const audio = readCodexMcpInvocation(
      codexAppsPayload(
        "video_understanding.video_view",
        {
          source_ref: "sediment://file_0000000036d482a78e690d713e5a0427",
          start: 24,
          end: 48,
          modalities: ["audio"],
        },
        { appContext },
      ),
    )!;
    expect(audio).toEqual({
      kind: "video_view",
      action: "video_audio",
      icon: "audio",
      preview: "0:24–0:48",
      failed: false,
    });
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(audio, "running"))).toBe(
      "Listening to video audio",
    );
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(audio, "completed"))).toBe(
      "Listened to video audio",
    );
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(audio, "failed"))).toBe(
      "Could not listen to video audio",
    );

    const frames = readCodexMcpInvocation(
      codexAppsPayload("video_understanding.video_view", {
        source_ref: "sediment://file_0000000036d482a78e690d713e5a0427",
        start: 120,
        end: 130.95,
        modalities: ["frames"],
      }),
    )!;
    expect(frames).toEqual({
      kind: "video_view",
      action: "video_frames",
      icon: "video",
      preview: "2:00–2:10.95",
      failed: false,
    });
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(frames, "completed"))).toBe(
      "Viewed video frames",
    );

    // Empty modalities requests metadata only per OpenAI's video-understanding skill.
    const metadataOnly = readCodexMcpInvocation(
      codexAppsPayload("video_understanding.video_view", {
        source_ref: "sediment://file_0000000036d482a78e690d713e5a0427",
        modalities: [],
      }),
    )!;
    expect(metadataOnly).toEqual({
      kind: "video_view",
      action: "video_metadata",
      icon: "video",
      failed: false,
    });

    // Supports hour-scale timestamps and one-sided bounds.
    const longRange = readCodexMcpInvocation(
      codexAppsPayload("video_understanding.video_view", {
        start: 3661.5,
        end: 3720,
        modalities: ["frames", "audio"],
      }),
    )!;
    expect(longRange.preview).toBe("1:01:01.5–1:02:00");
    expect(
      readCodexMcpInvocation(
        codexAppsPayload("video_understanding.video_view", { start: 15, modalities: ["frames"] }),
      )?.preview,
    ).toBe("0:15–…");
    expect(
      readCodexMcpInvocation(
        codexAppsPayload("video_understanding.video_view", { end: 30, modalities: ["frames"] }),
      )?.preview,
    ).toBe("…–0:30");

    // Omitted arguments on terminal updates preserve prior action when folded.
    expect(readCodexMcpInvocation(codexAppsPayload("video_understanding.video_view"))).toEqual({
      kind: "video_view",
      icon: "video",
      argsOmitted: true,
      failed: false,
    });
  });

  it("presents Video Understanding metadata, discovery, fallback, and encoded invocations", () => {
    const metadata = readCodexMcpInvocation(
      codexAppsPayload("video_understanding.get_metadata", {
        path: "/workspace/reference/clip.mp4",
      }),
    )!;
    expect(metadata).toEqual({
      kind: "video_metadata",
      action: "video_metadata",
      icon: "video",
      previewPath: "/workspace/reference/clip.mp4",
      failed: false,
    });
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(metadata, "completed"))).toBe(
      "Read video metadata",
    );

    const info = readCodexMcpInvocation(codexAppsPayload("video_understanding.video_tool_info"))!;
    expect(info.action).toBe("video_info");
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(info, "completed"))).toBe(
      "Checked video tool info",
    );

    const mock = readCodexMcpInvocation(
      codexAppsPayload("video_understanding.video_tool_mock_media", {}),
    )!;
    expect(mock.action).toBe("video_inspect");
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(mock, "completed"))).toBe("Inspected video");

    const encoded = readCodexMcpInvocation({
      itemType: "dynamic_tool_call",
      data: {
        toolName: "mcp__codex_apps__video_understanding_video_view",
        input: JSON.stringify({ start: 5, end: 10, modalities: ["audio"] }),
      },
    })!;
    expect(encoded).toEqual({
      kind: "video_view",
      action: "video_audio",
      icon: "audio",
      preview: "0:05–0:10",
      failed: false,
    });
  });

  it("presents Computer Use (cua_repl), Browser (node_repl / connector_openai_browser), Memory, and Pages", () => {
    const cua = readCodexMcpInvocation({
      itemType: "mcp_tool_call",
      data: {
        item: {
          server: "cua_repl",
          tool: "js",
          arguments: { title: "Inspect toolbar", code: "await cua.screenshot()" },
        },
      },
    })!;
    expect(cua).toEqual({
      kind: "computer_use",
      action: "computer_use",
      icon: "computer",
      preview: "Inspect toolbar",
      failed: false,
    });
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(cua, "completed"))).toBe("Used computer");

    const cuaReset = readCodexMcpInvocation({
      itemType: "mcp_tool_call",
      data: { item: { server: "cua_repl", tool: "js_reset", arguments: {} } },
    })!;
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(cuaReset, "completed"))).toBe(
      "Reset computer session",
    );

    const browser = readCodexMcpInvocation(
      codexAppsPayload(
        "browser.js",
        { title: "Check login page", code: "await page.click('#go')" },
        { appContext: { connectorId: "connector_openai_browser", appName: "Browser" } },
      ),
    )!;
    expect(browser).toEqual({
      kind: "browser_use",
      action: "browser_use",
      icon: "globe",
      preview: "Check login page",
      failed: false,
    });
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(browser, "running"))).toBe("Using browser");

    const nodeReplRun = readCodexMcpInvocation({
      itemType: "mcp_tool_call",
      data: {
        item: {
          server: "node_repl",
          tool: "js",
          arguments: { title: "Check Sky runtime", code: "await import('@oai/sky')" },
        },
      },
    })!;
    expect(nodeReplRun).toEqual({
      kind: "js_run",
      action: "js_run",
      icon: "code",
      preview: "Check Sky runtime",
      failed: false,
    });
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(nodeReplRun, "completed"))).toBe(
      "Ran JavaScript",
    );

    const nodeReplEnd = readCodexMcpInvocation({
      itemType: "mcp_tool_call",
      data: { item: { server: "node_repl", tool: "turn_ended", arguments: {} } },
    })!;
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(nodeReplEnd, "completed"))).toBe(
      "Finished JavaScript session",
    );

    const nodeReplSetup = readCodexMcpInvocation({
      itemType: "mcp_tool_call",
      data: { item: { server: "node_repl", tool: "js_add_node_module_dir", arguments: {} } },
    })!;
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(nodeReplSetup, "completed"))).toBe(
      "Configured JavaScript session",
    );

    const memory = readCodexMcpInvocation(
      codexAppsPayload(
        "codex_dream_memory.get_mec",
        {},
        {
          appContext: { connectorId: "connector_openai_codex_dream_memory" },
        },
      ),
    )!;
    expect(memory).toEqual({
      kind: "memory",
      action: "memory",
      icon: "memory",
      failed: false,
    });
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(memory, "completed"))).toBe(
      "Loaded Codex memory",
    );

    const pageEdit = readCodexMcpInvocation(
      codexAppsPayload(
        "chatgpt_space.edit_page",
        { page_id: "pg_123", title: "Release checklist", operations: [{ op: "replace" }] },
        {
          appContext: {
            connectorId: "connector_openai_pages",
            appName: "Pages",
            actionName: "edit_page",
          },
        },
      ),
    )!;
    expect(pageEdit).toEqual({
      kind: "page:page_edit",
      action: "page_edit",
      icon: "page",
      preview: "Release checklist",
      failed: false,
    });
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(pageEdit, "completed"))).toBe(
      "Updated page",
    );
  });

  it("presents Codex built-in MCP resource discovery and read tools without false positives", () => {
    const listAll = readCodexMcpInvocation({
      itemType: "mcp_tool_call",
      data: {
        item: {
          server: "codex",
          tool: "list_mcp_resources",
          arguments: {},
        },
      },
    })!;
    expect(listAll).toEqual({
      kind: "mcp_list_resources",
      action: "mcp_list_resources",
      icon: "app",
      failed: false,
    });
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(listAll, "completed"))).toBe(
      "Listed MCP resources",
    );

    const listTemplates = readCodexMcpInvocation({
      itemType: "mcp_tool_call",
      data: {
        item: {
          server: "Linear",
          tool: "list_mcp_resource_templates",
          arguments: { server: "Linear", cursor: "opaque-cursor" },
        },
      },
    })!;
    expect(listTemplates).toEqual({
      kind: "mcp_list_resource_templates",
      action: "mcp_list_resource_templates",
      icon: "app",
      preview: "Linear",
      failed: false,
    });
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(listTemplates, "running"))).toBe(
      "Listing MCP resource templates",
    );

    const readResource = readCodexMcpInvocation({
      itemType: "mcp_tool_call",
      data: {
        item: {
          server: "docs",
          tool: "read_mcp_resource",
          arguments: { server: "docs", uri: "docs://guide/auth" },
        },
      },
    })!;
    expect(readResource).toEqual({
      kind: "mcp_read_resource",
      action: "mcp_read_resource",
      icon: "page",
      preview: "docs://guide/auth",
      failed: false,
    });
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(readResource, "completed"))).toBe(
      "Read MCP resource",
    );

    // Unrelated third-party server tool whose arguments do not match Codex's
    // built-in resource tool shape stays untouched.
    expect(
      readCodexMcpInvocation({
        itemType: "mcp_tool_call",
        data: {
          item: {
            server: "custom",
            tool: "read_mcp_resource",
            arguments: { id: "123" },
          },
        },
      }),
    ).toBeNull();
  });

  it("uses item.appContext safely for generic connectors while keeping provider strings as data", () => {
    const docs = readCodexMcpInvocation({
      itemType: "mcp_tool_call",
      data: {
        item: {
          server: "openaiDeveloperDocs",
          tool: "search_openai_docs",
          appContext: {
            connectorId: "developer-docs",
            appName: "Developer docs",
            actionName: "Search documentation",
          },
          arguments: {
            query: "sk-private-token-1234567890123456 Responses API",
          },
        },
      },
    })!;
    expect(docs.action).toBe("connector");
    expect(docs.appName).toBe("Developer docs");
    expect(docs.actionLabel).toBe("Search documentation");
    expect(docs.preview).toContain("[redacted]");
    expect(docs.preview).not.toContain("sk-private-token");
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(docs, "completed"))).toBe(
      "Developer docs · Search documentation",
    );

    // Snake-case action names expand cleanly; ICU braces stay literal parameter values.
    const github = readCodexMcpInvocation(
      codexAppsPayload(
        "github.create_pull_request",
        { title: "Fix parser", source_ref: "sediment://ignored" },
        {
          appContext: {
            connectorId: "connector_76869538009648d5b282a4bb21c3d157",
            appName: "{GitHub}",
            actionName: "create_pull_request",
          },
        },
      ),
    )!;
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(github, "running"))).toBe(
      "Running {GitHub} · Create pull request",
    );
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(github, "failed"))).toBe(
      "{GitHub} · Create pull request failed",
    );
    expect(github.preview).toBe("Fix parser");

    // App name without actionName uses the simpler template.
    const appOnly = readCodexMcpInvocation(
      codexAppsPayload(
        "slack.post",
        { source_ref: "sediment://file_123" },
        {
          appContext: { connectorId: "asdk_slack", appName: "Slack" },
        },
      ),
    )!;
    expect(appOnly.preview).toBeUndefined();
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(appOnly, "completed"))).toBe("Used Slack");

    // Single-word lowercase action slugs capitalize cleanly too.
    const singleWord = readCodexMcpInvocation(
      codexAppsPayload(
        "github.fetch",
        { url: "https://api.github.com/repos/example/repo" },
        {
          appContext: {
            connectorId: "connector_76869538009648d5b282a4bb21c3d157",
            appName: "GitHub",
            actionName: "fetch",
          },
        },
      ),
    )!;
    expect(codexMcpHistoryTitle(finalizeCodexMcpAction(singleWord, "completed"))).toBe(
      "GitHub · Fetch",
    );
  });

  it("detects codex_apps nested proxy errors without treating ordinary result prose as failure", () => {
    expect(
      readCodexMcpInvocation(
        codexAppsPayload(
          "video_understanding.video_view",
          { start: 0, end: 10 },
          {
            item: {
              result: {
                content: [],
                structuredContent: {
                  isError: true,
                  content: [{ type: "text", text: "upload expired" }],
                },
              },
            },
          },
        ),
      )?.failed,
    ).toBe(true);

    expect(
      readCodexMcpInvocation(
        codexAppsPayload(
          "video_understanding.video_view",
          { start: 0, end: 10 },
          {
            item: {
              result: {
                content: [],
                structuredContent: {
                  error: "tool failed",
                  error_code: "execution_error",
                  error_data: {
                    type: "mcp_tool_execution_error",
                    result: { isError: true },
                  },
                },
              },
            },
          },
        ),
      )?.failed,
    ).toBe(true);

    expect(
      readCodexMcpInvocation(
        codexAppsPayload(
          "video_understanding.video_view",
          { start: 0, end: 10 },
          {
            item: {
              result: {
                content: [{ type: "text", text: "failed to detect speech" }],
              },
            },
          },
        ),
      )?.failed,
    ).toBe(false);
  });

  it("leaves search_service, Cafe servers, unrelated tools, and accessors untouched", () => {
    expect(
      readCodexMcpInvocation(
        codexAppsPayload(
          "search_service.web_run",
          { system2_search_query: [{ q: "ORAM" }] },
          {
            appContext: {
              connectorId: "connector_openai_search_service",
              appName: "Web Search",
              actionName: "web_run",
            },
          },
        ),
      ),
    ).toBeNull();

    expect(
      readCodexMcpInvocation({
        itemType: "mcp_tool_call",
        data: {
          item: {
            server: "cafe-code-0123456789abcdef",
            tool: "list_threads",
            appContext: { connectorId: "spoof", appName: "Spoof" },
          },
        },
      }),
    ).toBeNull();

    expect(
      readCodexMcpInvocation({
        itemType: "mcp_tool_call",
        title: "codex_apps.video_understanding.video_view",
        detail: '{"start":0,"end":40}',
      }),
    ).toBeUndefined();

    const getterArgs = {
      get start(): never {
        throw new Error("must not invoke getter");
      },
      get modalities(): never {
        throw new Error("must not invoke getter");
      },
    };
    expect(
      readCodexMcpInvocation(codexAppsPayload("video_understanding.video_view", getterArgs)),
    ).toEqual({
      kind: "video_view",
      action: "video_watch",
      icon: "video",
      failed: false,
    });
  });
});
