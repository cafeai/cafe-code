import { describe, expect, it } from "vitest";
import { createFluidFixture } from "./visualizationFluid.fixture";

/** Uses only the existing provider-owned reduced-motion project. No raw CDP
 * device changes, matchMedia replacements or input-policy workarounds exist. */
describe("visualization reduced-motion behavior", () => {
  it("keeps a visible decoration static without an idle frame loop", async () => {
    expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
    const value = await createFluidFixture({ visible: true });
    try {
      expect(value.canvas().dataset.cafeFluidState).toBe("static");
      expect(value.recorder.pending()).toBe(0);
      value.dispose();
      expect(value.recorder.pending()).toBe(0);
      expect(value.recorder.summary().textures).toBe(0);
    } finally {
      value.dispose();
    }
  });
});
