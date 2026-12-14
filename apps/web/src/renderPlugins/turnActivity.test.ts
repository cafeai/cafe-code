import { EventId, TurnId, type OrchestrationThreadActivity } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";
import { deriveWorkLogEntries } from "../session-logic";
import { deriveTurnActivity } from "./turnActivity";

const turnId = TurnId.make("current");
const runtimeId = "00000000-0000-4000-8000-000000000001";
const quiet = { reasoning: false, tool: false };

function event(kind: string, sequence: number, payload: unknown): OrchestrationThreadActivity {
  return {
    id: EventId.make("event-" + sequence),
    createdAt: "2026-12-01T00:00:00.000Z",
    turnId,
    sequence,
    tone: "info",
    kind,
    summary: "Working",
    payload,
  };
}

const summary = {
  provider: "gemini",
  itemId: "block",
  summaryVersion: 1,
  streamKind: "reasoning_summary_text",
  detail: "Provider summary",
  status: "inProgress",
  truncated: false,
};
const command = {
  itemId: "command",
  itemType: "command_execution",
  nativeWorkRuntimeId: runtimeId,
};

function signals(activities: OrchestrationThreadActivity[], running = true) {
  return deriveTurnActivity({
    turnId,
    runtimeId,
    running,
    activities,
    // Exercise the real summary admission and lifecycle fold. Retain foreign
    // turns in this fixture to verify the helper's own turn boundary as well.
    workLogEntries: deriveWorkLogEntries(activities, undefined),
  });
}

describe("theme turn activity", () => {
  it("publishes independent flags only while the matching turn is active", () => {
    const active = [event("reasoning.summary", 1, summary), event("tool.started", 2, command)];
    expect(signals(active)).toEqual({ reasoning: true, tool: true });
    expect(signals(active, false)).toEqual(quiet);
    const old = TurnId.make("old");
    expect(
      signals([
        { ...event("reasoning.summary", 1, summary), turnId: old },
        { ...event("tool.started", 2, command), turnId: old },
      ]),
    ).toEqual(quiet);
  });

  it("ignores unadmitted reasoning and cannot revive a closed summary from a replay", () => {
    expect(
      signals([
        event("reasoning.summary", 1, { ...summary, summaryVersion: 2 }),
        event("task.progress", 2, summary),
      ]),
    ).toEqual(quiet);
    for (const status of ["completed", "failed"]) {
      expect(
        signals([
          event("reasoning.summary", 1, summary),
          event("reasoning.summary", 2, { ...summary, status }),
          event("reasoning.summary", 3, summary),
        ]),
      ).toEqual(quiet);
    }
  });

  it("tracks concurrent tools through out-of-order completion and runtime replacement", () => {
    const first = event("tool.started", 1, command);
    const done = event("tool.completed", 3, command);
    const other = { itemId: "other", itemType: "mcp_tool_call" };
    const second = event("tool.updated", 2, other);
    expect(signals([done, first])).toEqual(quiet);
    expect(signals([done, second, first]).tool).toBe(true);
    expect(signals([done, second, first, event("tool.completed", 4, other)])).toEqual(quiet);
    const retired = { ...command, nativeWorkRuntimeId: "00000000-0000-4000-8000-000000000002" };
    expect(signals([event("tool.started", 1, retired)])).toEqual(quiet);
    expect(signals([first, event("tool.completed", 2, retired)]).tool).toBe(true);
  });

  it("isolates child tool events even if they reuse a foreground item ID", () => {
    const root = { ...command, taskOwner: { type: "root" } };
    const child = { ...command, taskOwner: { type: "child", id: "worker" } };
    expect(signals([event("tool.started", 1, child)])).toEqual(quiet);
    expect(signals([event("tool.started", 1, root), event("tool.completed", 2, child)]).tool).toBe(
      true,
    );
  });

  it("keeps rests, detached work, invalid and terminal updates out of the tool state", () => {
    for (const patch of [
      { taskOwner: { type: "unknown" } },
      { itemType: "sleep" },
      { itemType: "context_compaction" },
      { itemType: "unknown" },
      { itemId: "" },
      { status: "declined" },
      { geminiDetachedToolVersion: 1 },
    ]) {
      expect(signals([event("tool.updated", 1, { ...command, ...patch })])).toEqual(quiet);
    }
  });
});
