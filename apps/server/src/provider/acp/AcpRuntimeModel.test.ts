import { describe, expect, it } from "vitest";

import { EventId, ProviderDriverKind, ThreadId, TurnId } from "@cafecode/contracts";
import type * as EffectAcpSchema from "effect-acp/schema";

import { makeAcpToolCallEvent } from "./AcpCoreRuntimeEvents.ts";
import {
  canonicalItemTypeFromAcpToolCall,
  extractModelConfigId,
  mergeToolCallState,
  parsePermissionRequest,
  parseSessionUpdateEvent,
  sessionUpdateIsReplay,
  syntheticLoadSessionResponseFromInitialize,
} from "./AcpRuntimeModel.ts";

describe("AcpRuntimeModel", () => {
  it("extracts the model config id from typed ACP config options", () => {
    const modelConfigId = extractModelConfigId({
      sessionId: "session-1",
      configOptions: [
        {
          id: "approval",
          name: "Approval Mode",
          category: "permission",
          type: "select",
          currentValue: "ask",
          options: [{ value: "ask", name: "Ask" }],
        },
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "default",
          options: [{ value: "default", name: "Auto" }],
        },
      ],
    } satisfies EffectAcpSchema.NewSessionResponse);

    expect(modelConfigId).toBe("model");
  });

  it("detects Grok session replay updates from _meta.isReplay", () => {
    expect(
      sessionUpdateIsReplay({
        _meta: { isReplay: true },
        sessionId: "session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "replayed" },
        },
      } satisfies EffectAcpSchema.SessionNotification),
    ).toBe(true);
    expect(
      sessionUpdateIsReplay({
        sessionId: "session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "live" },
        },
      } satisfies EffectAcpSchema.SessionNotification),
    ).toBe(false);
  });

  it("builds a synthetic load response from initialize model state", () => {
    const response = syntheticLoadSessionResponseFromInitialize({
      protocolVersion: 1,
      _meta: {
        modelState: {
          currentModelId: "grok-build",
          availableModels: [{ modelId: "grok-build", name: "Grok Build" }],
        },
      },
    } satisfies EffectAcpSchema.InitializeResponse);

    expect(response.models?.currentModelId).toBe("grok-build");
    expect(response._meta).toMatchObject({ cafeCodeSessionLoadReady: "replay_idle" });
  });

  it("accepts initialize model descriptions with null", () => {
    const response = syntheticLoadSessionResponseFromInitialize({
      protocolVersion: 1,
      _meta: {
        modelState: {
          currentModelId: "grok-build",
          availableModels: [{ modelId: "grok-build", name: "Grok Build", description: null }],
        },
      },
    } satisfies EffectAcpSchema.InitializeResponse);

    expect(response.models?.availableModels[0]?.description).toBeNull();
  });

  it("ignores malformed initialize model state in synthetic load responses", () => {
    const response = syntheticLoadSessionResponseFromInitialize({
      protocolVersion: 1,
      _meta: {
        modelState: {
          currentModelId: "grok-build",
          availableModels: [null],
        },
        modeState: {
          currentModeId: "code",
          availableModes: [{ id: "code", name: 12 }],
        },
      },
    } as EffectAcpSchema.InitializeResponse);

    expect(response.models).toBeUndefined();
    expect(response.modes).toBeUndefined();
    expect(response._meta).toMatchObject({ cafeCodeSessionLoadReady: "replay_idle" });
  });

  it("builds a synthetic load response with initialize mode state", () => {
    const response = syntheticLoadSessionResponseFromInitialize({
      protocolVersion: 1,
      _meta: {
        modeState: {
          currentModeId: "code",
          availableModes: [
            { id: "ask", name: "Ask" },
            { id: "code", name: "Code" },
          ],
        },
      },
    } satisfies EffectAcpSchema.InitializeResponse);

    expect(response.modes?.currentModeId).toBe("code");
    expect(response.modes?.availableModes).toHaveLength(2);
  });

  it("projects typed ACP tool call updates into runtime events", () => {
    const created = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tool-1",
        title: "Terminal",
        kind: "execute",
        status: "pending",
        rawInput: {
          executable: "yarn",
          args: ["run", "typecheck"],
        },
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Running checks",
            },
          },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(created.events).toEqual([
      {
        _tag: "ToolCallUpdated",
        toolCall: {
          toolCallId: "tool-1",
          kind: "execute",
          title: "Ran command",
          status: "pending",
          command: "yarn run typecheck",
          detail: "yarn run typecheck",
          data: {
            toolCallId: "tool-1",
            kind: "execute",
            command: "yarn run typecheck",
            rawInput: {
              executable: "yarn",
              args: ["run", "typecheck"],
            },
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: "Running checks",
                },
              },
            ],
          },
        },
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-1",
            title: "Terminal",
            kind: "execute",
            status: "pending",
            rawInput: {
              executable: "yarn",
              args: ["run", "typecheck"],
            },
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: "Running checks",
                },
              },
            ],
          },
        },
      },
    ]);

    const updated = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        status: "completed",
        rawOutput: { exitCode: 0 },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(updated.events).toHaveLength(1);
    expect(updated.events[0]?._tag).toBe("ToolCallUpdated");
    const createdEvent = created.events[0];
    const updatedEvent = updated.events[0];
    if (createdEvent?._tag === "ToolCallUpdated" && updatedEvent?._tag === "ToolCallUpdated") {
      expect(mergeToolCallState(createdEvent.toolCall, updatedEvent.toolCall)).toMatchObject({
        toolCallId: "tool-1",
        status: "completed",
        title: "Ran command",
        detail: "yarn run typecheck",
        command: "yarn run typecheck",
      });
    }
  });

  it("projects output-side search queries and nested custom-tool arguments", () => {
    const searchStarted = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "search-1",
        title: "Web search:",
        kind: "search",
        status: "pending",
        rawInput: { backend: true, variant: "web_search" },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const searchCompleted = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "search-1",
        status: "completed",
        rawOutput: {
          action: {
            type: "search",
            query: "current Grok ACP release",
            sources: [],
          },
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(searchStarted.events).toHaveLength(1);
    expect(searchCompleted.events).toHaveLength(1);
    const startedEvent = searchStarted.events[0];
    const completedEvent = searchCompleted.events[0];
    if (startedEvent?._tag === "ToolCallUpdated" && completedEvent?._tag === "ToolCallUpdated") {
      expect(mergeToolCallState(startedEvent.toolCall, completedEvent.toolCall)).toMatchObject({
        title: "Searched the web",
        detail: "current Grok ACP release",
      });
    }

    const sparseWebStarted = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "search-web-sparse",
        title: "search_web",
        kind: "search",
        status: "in_progress",
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const sparseWebCompleted = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "search-web-sparse",
        kind: "search",
        status: "completed",
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const sparseStartEvent = sparseWebStarted.events[0];
    const sparseDoneEvent = sparseWebCompleted.events[0];
    if (
      sparseStartEvent?._tag === "ToolCallUpdated" &&
      sparseDoneEvent?._tag === "ToolCallUpdated"
    ) {
      expect(sparseStartEvent.toolCall.title).toBe("Searched the web");
      expect(sparseDoneEvent.toolCall.title).toBe("Searched files");
      expect(mergeToolCallState(sparseStartEvent.toolCall, sparseDoneEvent.toolCall)).toMatchObject(
        {
          title: "Searched the web",
          status: "completed",
        },
      );
    }

    const localGrep = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "search-files-1",
        title: "grep_search",
        kind: "search",
        status: "completed",
        rawInput: {
          Query: "web_search",
          SearchPath: "/workspace/src",
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    expect(localGrep.events[0]).toMatchObject({
      _tag: "ToolCallUpdated",
      toolCall: {
        title: "Searched files",
        detail: "web_search",
      },
    });

    const customTool = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "mcp-1",
        title: "cafe-code__list_threads",
        kind: "other",
        status: "completed",
        rawInput: {
          variant: "mcp",
          tool_name: "cafe-code__list_threads",
          tool_input: { state: "active" },
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(customTool.events).toHaveLength(1);
    expect(customTool.events[0]).toMatchObject({
      _tag: "ToolCallUpdated",
      toolCall: {
        title: "cafe-code__list_threads",
        detail: '{"state":"active"}',
      },
    });
  });

  it("trims padded current mode updates before emitting a mode change", () => {
    const result = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: " code ",
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(result.events).toEqual([
      {
        _tag: "ModeChanged",
        modeId: "code",
      },
    ]);
  });

  it("projects typed ACP plan and content updates", () => {
    const planResult = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "plan",
        entries: [
          { content: " Inspect state ", priority: "high", status: "completed" },
          { content: "", priority: "medium", status: "in_progress" },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(planResult.events).toEqual([
      {
        _tag: "PlanUpdated",
        payload: {
          plan: [
            { step: "Inspect state", status: "completed" },
            { step: "Step 2", status: "inProgress" },
          ],
        },
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "plan",
            entries: [
              { content: " Inspect state ", priority: "high", status: "completed" },
              { content: "", priority: "medium", status: "in_progress" },
            ],
          },
        },
      },
    ]);

    const contentResult = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "hello from acp",
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(contentResult.events).toEqual([
      {
        _tag: "ContentDelta",
        streamKind: "assistant_text",
        text: "hello from acp",
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "hello from acp",
            },
          },
        },
      },
    ]);

    const thoughtResult = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_thought_chunk",
        messageId: "thought-1",
        content: {
          type: "text",
          text: "checking the repository",
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(thoughtResult.events).toEqual([
      {
        _tag: "ContentDelta",
        streamKind: "reasoning_text",
        itemId: "thought-1",
        text: "checking the repository",
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "agent_thought_chunk",
            messageId: "thought-1",
            content: {
              type: "text",
              text: "checking the repository",
            },
          },
        },
      },
    ]);
  });

  it("keeps permission request parsing compatible with loose extension payloads", () => {
    const request = parsePermissionRequest({
      sessionId: "session-1",
      options: [
        {
          optionId: "allow-once",
          name: "Allow once",
          kind: "allow_once",
        },
      ],
      toolCall: {
        toolCallId: "tool-1",
        title: "`cat package.json`",
        kind: "execute",
        status: "pending",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Not in allowlist",
            },
          },
        ],
      },
    });

    expect(request).toMatchObject({
      kind: "execute",
      detail: "cat package.json",
      toolCall: {
        toolCallId: "tool-1",
        kind: "execute",
        status: "pending",
        command: "cat package.json",
      },
    });
  });

  it("extracts Antigravity PascalCase CommandLine commands from permission and tool payloads", () => {
    const request = parsePermissionRequest({
      sessionId: "session-1",
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
      toolCall: {
        toolCallId: "call_1",
        title: "git status",
        kind: "execute",
        status: "pending",
        rawInput: {
          CommandLine: "git status",
          WaitMsBeforeAsync: 5000,
          toolSummary: "Check git status",
        },
      },
    });

    expect(request).toMatchObject({
      kind: "execute",
      detail: "git status",
      toolCall: {
        toolCallId: "call_1",
        kind: "execute",
        status: "pending",
        command: "git status",
        detail: "git status",
      },
    });
  });

  it("normalizes cancelled, canceled, and error ACP tool statuses to terminal failed", () => {
    for (const status of ["cancelled", "canceled", "error"]) {
      const parsed = parseSessionUpdateEvent({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: `tool-${status}`,
          status: status as unknown as EffectAcpSchema.ToolCallStatus,
        },
      } satisfies EffectAcpSchema.SessionNotification);

      expect(parsed.events).toHaveLength(1);
      expect(parsed.events[0]).toMatchObject({
        _tag: "ToolCallUpdated",
        toolCall: {
          toolCallId: `tool-${status}`,
          status: "failed",
        },
      });
    }
  });

  it("appends trailing diff content when requested without altering default replacement", () => {
    const previousParsed = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "edit-1",
        title: "Editing app.ts: replace_text",
        kind: "edit",
        status: "completed",
        rawInput: { path: "app.ts" },
        content: [{ type: "content", content: { type: "text", text: "updated app.ts" } }],
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const trailingParsed = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-1",
        content: [{ type: "diff", path: "/repo/app.ts", oldText: "before\n", newText: "after\n" }],
        locations: [{ path: "/repo/app.ts" }],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    const prevEvent = previousParsed.events[0];
    const nextEvent = trailingParsed.events[0];
    expect(prevEvent?._tag).toBe("ToolCallUpdated");
    expect(nextEvent?._tag).toBe("ToolCallUpdated");
    if (prevEvent?._tag !== "ToolCallUpdated" || nextEvent?._tag !== "ToolCallUpdated") return;

    const replaced = mergeToolCallState(prevEvent.toolCall, nextEvent.toolCall);
    expect(replaced.data.content).toEqual([
      { type: "diff", path: "/repo/app.ts", oldText: "before\n", newText: "after\n" },
    ]);

    const appended = mergeToolCallState(prevEvent.toolCall, nextEvent.toolCall, {
      appendContent: true,
    });
    expect(appended).toMatchObject({
      toolCallId: "edit-1",
      kind: "edit",
      status: "completed",
      data: {
        rawInput: { path: "app.ts" },
        locations: [{ path: "/repo/app.ts" }],
        content: [
          { type: "content", content: { type: "text", text: "updated app.ts" } },
          { type: "diff", path: "/repo/app.ts", oldText: "before\n", newText: "after\n" },
        ],
      },
    });
  });

  it("classifies Antigravity execute-kind call_mcp_tool calls as mcp_tool_call across lifecycle merges", () => {
    const started = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_mcp_1",
        title: "Run `call_mcp_tool`",
        kind: "execute",
        status: "in_progress",
        rawInput: {
          ServerName: "colaboratory",
          ToolName: "create_runtime",
          Arguments: { runtime: { accelerator: "L4" } },
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    const startEvent = started.events[0];
    expect(startEvent?._tag).toBe("ToolCallUpdated");
    if (startEvent?._tag !== "ToolCallUpdated") return;

    expect(startEvent.toolCall).toMatchObject({
      toolCallId: "call_mcp_1",
      kind: "execute",
      title: "MCP tool call",
      status: "inProgress",
      detail: 'colaboratory.create_runtime: {"runtime":{"accelerator":"L4"}}',
    });
    expect(startEvent.toolCall.command).toBeUndefined();
    expect(canonicalItemTypeFromAcpToolCall(startEvent.toolCall)).toBe("mcp_tool_call");

    const runtimeEvent = makeAcpToolCallEvent({
      stamp: { eventId: EventId.make("evt-1"), createdAt: "2026-12-24T17:00:00.000Z" },
      provider: ProviderDriverKind.make("gemini"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      toolCall: startEvent.toolCall,
      rawPayload: startEvent.rawPayload,
      started: true,
    });
    expect(runtimeEvent).toMatchObject({
      type: "item.started",
      payload: {
        itemType: "mcp_tool_call",
        title: "MCP tool call",
        detail: 'colaboratory.create_runtime: {"runtime":{"accelerator":"L4"}}',
      },
    });

    // Sparse completion repeating kind:"execute" (with omitted or empty rawInput)
    // must keep MCP classification and detail instead of regressing to "Ran command".
    for (const sparseRawInput of [undefined, {}]) {
      const completed = parseSessionUpdateEvent({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call_mcp_1",
          kind: "execute",
          status: "failed",
          ...(sparseRawInput !== undefined ? { rawInput: sparseRawInput } : {}),
          rawOutput: 'calling "tools/call": Bad Gateway',
        },
      } satisfies EffectAcpSchema.SessionNotification);
      const completeEvent = completed.events[0];
      expect(completeEvent?._tag).toBe("ToolCallUpdated");
      if (completeEvent?._tag !== "ToolCallUpdated") return;

      const merged = mergeToolCallState(startEvent.toolCall, completeEvent.toolCall);
      expect(merged).toMatchObject({
        toolCallId: "call_mcp_1",
        kind: "execute",
        title: "MCP tool call",
        status: "failed",
        detail: 'colaboratory.create_runtime: {"runtime":{"accelerator":"L4"}}',
      });
      expect(merged.command).toBeUndefined();
      expect(canonicalItemTypeFromAcpToolCall(merged)).toBe("mcp_tool_call");
    }

    // Late-arriving MCP rawInput on tool_call_update upgrades an earlier sparse execute start.
    const sparseStart = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_mcp_2",
        title: "Terminal",
        kind: "execute",
        status: "in_progress",
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const detailedDone = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_mcp_2",
        kind: "execute",
        status: "completed",
        rawInput: {
          ServerName: "colaboratory",
          ToolName: "list_runtimes",
          Arguments: {},
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const sparseStartEvent = sparseStart.events[0];
    const detailedDoneEvent = detailedDone.events[0];
    if (
      sparseStartEvent?._tag !== "ToolCallUpdated" ||
      detailedDoneEvent?._tag !== "ToolCallUpdated"
    ) {
      return;
    }
    const upgraded = mergeToolCallState(sparseStartEvent.toolCall, detailedDoneEvent.toolCall);
    expect(upgraded).toMatchObject({
      title: "MCP tool call",
      detail: "colaboratory.list_runtimes",
      status: "completed",
    });
    expect(canonicalItemTypeFromAcpToolCall(upgraded)).toBe("mcp_tool_call");

    // Permission requests for execute-kind MCP calls still keep command undefined
    // so GeminiAdapter's fail-closed approval gate is not weakened.
    const permission = parsePermissionRequest({
      sessionId: "session-1",
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
      toolCall: {
        toolCallId: "call_mcp_perm",
        title: "Run `call_mcp_tool`",
        kind: "execute",
        status: "pending",
        rawInput: {
          ServerName: "colaboratory",
          ToolName: "create_runtime",
          Arguments: {},
        },
      },
    });
    expect(permission.kind).toBe("execute");
    expect(permission.toolCall?.command).toBeUndefined();
  });
});
