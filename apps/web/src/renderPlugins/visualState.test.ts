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

  it("clears a result on dispatch, excludes an ordinary stop and waits for live work", () => {
    expect(visualState(requested, settled)).toBe("completed");
    expect(visualState(requested, { ...settled, settled: false })).toBeUndefined();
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
