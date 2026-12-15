import { describe, expect, it } from "vitest";
import { advanceTyping, shouldAnimateAppend, TYPING_BURST_MS } from "./assistantTyping";

describe("assistant typing policy", () => {
  it("animates only bursts that extend already visible text", () => {
    const body = "text".repeat(250);
    expect(shouldAnimateAppend("", body)).toBe(false);
    expect(shouldAnimateAppend("a", "abc")).toBe(false);
    expect(shouldAnimateAppend("a", body)).toBe(false);
    expect(shouldAnimateAppend("a", "a" + body)).toBe(true);
  });

  it("makes partial progress and catches up at the original deadline even after retargeting", () => {
    const first = "a".repeat(1_001);
    const shown = advanceTyping(first, 1, 32, TYPING_BURST_MS);
    expect(shown.length).toBeGreaterThan(1);
    expect(shown.length).toBeLessThan(first.length);
    const next = first + "b".repeat(5_000);
    expect(advanceTyping(next, shown.length, TYPING_BURST_MS - 32, TYPING_BURST_MS - 32)).toBe(
      next,
    );
    expect(advanceTyping(next, shown.length, 2_000, TYPING_BURST_MS)).toBe(next);
    expect(advanceTyping("a💜x", 1, 1, 3)).toBe("a💜");
  });
});
