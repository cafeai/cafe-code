import type { VisualSignal } from "@cafecode/shared/renderPlugins";
import { describe, expect, it } from "vitest";
import { visualState } from "./visualState";

const requested = new Set<VisualSignal>([
  "approval",
  "question",
  "reasoning",
  "tool",
  "completed",
  "error",
  "quotaWarning",
]);
const settled = {
  connecting: false,
  responding: false,
  compacting: false,
  resting: false,
  steering: false,
  subagents: false,
  approval: false,
  question: false,
  reasoning: false,
  tool: false,
  quotaWarning: false,
  turnState: "completed",
  settled: true,
  busy: false,
  backgroundWork: false,
  hasError: false,
} as const;

describe("pane visual signals", () => {
  it("lets themes opt in to Focus alongside live activity without affecting existing themes", () => {
    const input = { ...settled, focusMode: true, approval: true };
    expect(
      visualState(new Set(["approval", "focus-mode"]), input)
        ?.split(" ")
        .toSorted(),
    ).toEqual(["approval", "focus-mode"]);
    expect(visualState(requested, input)).toBe("approval");
    expect(visualState(new Set(["focus-mode"]), settled)).toBeUndefined();
  });
  it("retains concurrent signals, publishing only those requested by enabled plugins", () => {
    const active = {
      ...settled,
      turnState: "running",
      settled: false,
      busy: true,
      approval: true,
      question: true,
      reasoning: true,
      tool: true,
      quotaWarning: true,
    } as const;
    expect(visualState(requested, active)).toBe("approval question reasoning tool quotaWarning");
    expect(visualState(new Set(["tool"]), active)).toBe("tool");
    expect(visualState(new Set(), active)).toBeUndefined();
    expect(visualState(requested, { ...settled, question: true })).toBe("question");
    expect(visualState(requested, { ...settled, approval: true })).toBe("approval");
    expect(visualState(requested, { ...settled, quotaWarning: true })).toBe(
      "completed quotaWarning",
    );
  });

  it("separates a stopped reply from an error, reconnect and continuing child work", () => {
    const flags = new Set<VisualSignal>([
      "connecting",
      "subagents",
      "background",
      "completed",
      "stopped",
      "error",
    ]);
    const interrupted = { ...settled, turnState: "interrupted" } as const;
    expect(visualState(flags, interrupted)).toBe("stopped");
    expect(visualState(flags, { ...interrupted, hasError: true })).toBe("error");
    expect(visualState(flags, { ...interrupted, settled: false })).toBeUndefined();
    expect(visualState(flags, { ...interrupted, busy: true, connecting: true })).toBe("connecting");
    expect(visualState(flags, { ...settled, subagents: true })).toBe("subagents");
    expect(visualState(flags, { ...settled, backgroundWork: true })).toBe("background");
    expect(visualState(flags, { ...settled, subagents: true, backgroundWork: true })).toBe(
      "subagents background",
    );
  });

  it("does not let lingering text streams mask provider pauses or steering", () => {
    const flags = new Set<VisualSignal>(["steering", "responding", "compacting", "resting"]);
    const active = {
      ...settled,
      busy: true,
      turnState: "running",
      settled: false,
      responding: true,
      steering: true,
    } as const;
    expect(visualState(flags, active)).toBe("steering responding");
    expect(visualState(flags, { ...active, compacting: true })).toBe("steering compacting");
    expect(visualState(flags, { ...active, resting: true })).toBe("steering resting");
  });

  it("clears a result on dispatch, excludes an ordinary stop and waits for live work", () => {
    expect(visualState(requested, settled)).toBe("completed");
    expect(visualState(requested, { ...settled, settled: false })).toBeUndefined();
    expect(visualState(requested, { ...settled, compacting: true })).toBeUndefined();
    expect(visualState(requested, { ...settled, connecting: true })).toBeUndefined();
    expect(visualState(requested, { ...settled, backgroundWork: true })).toBeUndefined();
    expect(visualState(requested, { ...settled, turnState: "interrupted" })).toBeUndefined();
    expect(visualState(requested, { ...settled, turnState: undefined })).toBeUndefined();
    expect(visualState(requested, { ...settled, hasError: true })).toBe("error");
    expect(visualState(requested, { ...settled, turnState: "error" })).toBe("error");
    for (const turnState of ["error", "completed"] as const) {
      expect(visualState(requested, { ...settled, busy: true, turnState })).toBeUndefined();
    }
  });
});
