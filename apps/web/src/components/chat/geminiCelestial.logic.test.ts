import { describe, expect, it } from "vitest";
import { geminiCelestialCatalog, geminiCelestialLevels } from "./geminiCelestial.logic";

const native = (slug: string) => ({ slug, name: slug, isCustom: false });
const effort = (ids: string[]) => ({
  id: "reasoningEffort",
  type: "select" as const,
  label: "Thinking",
  options: ids.map((id) => ({ id, label: id })),
});

describe("Gemini Twin Suns", () => {
  it("cycles through only visible native models in the selected account's order", () => {
    const models = [
      native("gemini-4-argon"),
      native("claude-sonnet-5-5"),
      { ...native("gemini-4-carbon"), isCustom: true },
      native("gemini-helium"),
      native("gemini-3.8-flash"),
    ];
    const sky = geminiCelestialCatalog(models, "gemini-4-argon");
    expect(sky?.previous?.model).toBe(models[4]);
    expect(sky?.next?.model).toBe(models[3]);
    expect(geminiCelestialCatalog(models, "gemini-3.8-flash")?.next?.model).toBe(models[0]);
    for (const id of ["gemini-4-neon", "gemini-4-carbon", "claude-sonnet-5-5"]) {
      expect(geminiCelestialCatalog(models, id)).toBeNull();
    }
  });

  it("does not infer neighbors or authority from a name or a similar slug", () => {
    const hydrogen = native("gemini-4-hydrogen");
    const spoof = { ...native("other-gemini-4-neon"), name: "Gemini 4 Neon" };
    expect(geminiCelestialCatalog([spoof], spoof.slug)).toBeNull();
    expect(geminiCelestialCatalog([hydrogen, spoof], hydrogen.slug)).toMatchObject({
      current: { family: "hydrogen" },
      previous: null,
      next: null,
    });
  });

  it("does not manufacture a default or an Extra choice when the CLI advertises fewer levels", () => {
    expect(geminiCelestialLevels(undefined)).toEqual([]);
    expect(geminiCelestialLevels(effort(["medium"]))).toEqual(effort(["medium"]).options);
    expect(geminiCelestialLevels(effort(["max", "none"]))).toEqual(effort(["none", "max"]).options);
    const custom = effort(["native.default", "other"]);
    expect(geminiCelestialLevels(custom)).toEqual(custom.options);
  });

  it("defers incompatible selectors to the full menu without silently removing stops", () => {
    const pair = effort(["low", "high"]);
    for (const descriptor of [
      { ...pair, id: "serviceTier" },
      { ...pair, promptInjectedValues: ["high"] },
      effort(["low", "persistent"]),
      effort(["high", "high"]),
      effort(["none", "low", "medium", "high", "xhigh"]),
    ])
      expect(geminiCelestialLevels(descriptor)).toBeNull();
  });
});
