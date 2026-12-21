import { describe, expect, it } from "vitest";
import { stepCountUp } from "./countUpValue";

describe("stepCountUp", () => {
  it.each([
    [0, 1_000, 1],
    [1_000, 0, 1],
    [10.01, 10.02, 0.01],
  ])("approaches %s -> %s without overshooting and settles", (from, target, quantum) => {
    let current = from;
    for (let index = 0; index < 20; index++) {
      const next = stepCountUp(current, target, 1_000, quantum, 220);
      expect(next.value).toBeGreaterThanOrEqual(Math.min(current, target));
      expect(next.value).toBeLessThanOrEqual(Math.max(current, target));
      current = next.value;
    }
    expect(current).toBe(target);
  });

  it("does not move away from the target when elapsedMs is negative", () => {
    expect(stepCountUp(0, 100, -1, 1, 220).value).toBe(0);
  });

  it("settles sub-quantum differences to the exact target", () => {
    expect(stepCountUp(1, 1.001, 16, 0.01, 220)).toEqual({ value: 1.001, done: true });
  });
});
