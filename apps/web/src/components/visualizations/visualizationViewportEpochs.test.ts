import { describe, expect, it } from "vitest";
import { createVisualizationPane } from "./visualizationViewportEpochs";

describe("visualization pane identity", () => {
  it("mints frozen distinct pane identities even for the same chat", () => {
    const first = createVisualizationPane(),
      second = createVisualizationPane();
    expect(first).not.toBe(second);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.keys(first)).toEqual([]);
  });
});
