import { describe, expect, it } from "vitest";
import { presentAxiomToolCall, type AxiomWebTool } from "./axiomToolPresentation.ts";
import type { AcpToolCallState } from "./acp/AcpRuntimeModel.ts";

describe("presentAxiomToolCall", () => {
  it("recognizes both current native colon and legacy middot web tool titles", () => {
    const names = new Map<string, AxiomWebTool>();

    const searchColon = presentAxiomToolCall(
      {
        toolCallId: "t-search-colon",
        kind: "search",
        title: "Searched files",
        status: "pending",
        data: { rawInput: { query: "axiomcli acp" } },
      },
      { update: { title: "Searching the web for `axiomcli acp`: web_search" } },
      names,
    );
    expect(searchColon).toMatchObject({
      title: "Searched the web",
      detail: "axiomcli acp",
      data: { nativeToolName: "web_search" },
    });

    const fetchMiddot = presentAxiomToolCall(
      {
        toolCallId: "t-fetch-middot",
        kind: "fetch",
        title: "Fetched URL",
        status: "pending",
        data: { rawInput: { url: "https://example.com/docs" } },
      },
      { update: { title: "Fetching URL · fetch_url" } },
      names,
    );
    expect(fetchMiddot).toMatchObject({
      title: "Opened web page",
      detail: "https://example.com/docs",
      data: { nativeToolName: "fetch_url" },
    });

    // Follow-up progress/output updates omit the title and keep remembered identity.
    const followUp = presentAxiomToolCall(
      {
        toolCallId: "t-search-colon",
        kind: "search",
        title: "Searched files",
        status: "completed",
        data: { rawInput: { query: "axiomcli acp" } },
      },
      { update: { status: "completed" } },
      names,
    );
    expect(followUp).toMatchObject({
      title: "Searched the web",
      detail: "axiomcli acp",
      data: { nativeToolName: "web_search" },
    });
  });

  it("does not misclassify workspace search_text or unrelated tool kinds", () => {
    const names = new Map<string, AxiomWebTool>();
    const searchText: AcpToolCallState = {
      toolCallId: "t-workspace-search",
      kind: "search",
      title: "Searched files",
      status: "completed",
      data: { rawInput: { pattern: "web_search" } },
    };
    expect(
      presentAxiomToolCall(
        searchText,
        { update: { title: "Searching files for `web_search`: search_text" } },
        names,
      ),
    ).toBe(searchText);

    const execTool: AcpToolCallState = {
      toolCallId: "t-exec",
      kind: "execute",
      title: "Ran command",
      status: "completed",
      data: {},
    };
    expect(
      presentAxiomToolCall(execTool, { update: { title: "Running command: web_search" } }, names),
    ).toBe(execTool);
  });
});
