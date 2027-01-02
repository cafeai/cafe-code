import { describe, expect, it } from "vitest";
import { grokEventHorizonCatalog, grokEventHorizonLevels } from "./grokEventHorizon.logic";

const model = (slug: string, name: string) => ({ slug, name, isCustom: false });
const effort = (...ids: string[]) => ({
  id: "reasoningEffort",
  label: "Reasoning",
  type: "select" as const,
  options: ids.map((id) => ({ id, label: id })),
});

describe("Grok Event Horizon", () => {
  it("follows the account's native order and retains exact IDs, including new models", () => {
    const beta = model("grok-5-beta", "Grok 5 Beta");
    const current = model("grok-4.7", "Grok 4.7");
    const future = model("future-revision", "Grok 5 Beta");
    const alias = { ...model("my-alias", "Grok 5 Beta"), isCustom: true };
    const models = [future, beta, alias, current];
    const scene = grokEventHorizonCatalog(models, beta.slug);
    expect(scene?.current.model).toBe(beta);
    expect(scene?.previous?.model).toBe(future);
    expect(scene?.next?.model).toBe(current);
    expect(grokEventHorizonCatalog(models, current.slug)?.next?.model).toBe(future);
    expect(grokEventHorizonCatalog(models, alias.slug)).toBeNull();
    expect(grokEventHorizonCatalog(models, beta.name)).toBeNull();
    expect(grokEventHorizonCatalog([current], beta.slug)).toBeNull();
    expect(grokEventHorizonCatalog([current], current.slug)).toMatchObject({
      provider: "grok",
      previous: null,
      next: null,
    });
  });

  it("orders the CLI's exact effort levels without manufacturing a stop for another family", () => {
    expect(grokEventHorizonLevels([effort("max", "high", "medium", "low")])).toEqual(
      effort("low", "medium", "high", "max").options,
    );
    expect(grokEventHorizonLevels([effort("xhigh", "medium")])).toEqual(
      effort("medium", "xhigh").options,
    );
    const future = effort("balanced", "quick");
    expect(grokEventHorizonLevels([future])).toEqual(future.options);
    expect(grokEventHorizonLevels([])).toEqual([]);
  });

  it("uses the full picker for incompatible, duplicate or prompt-changing options", () => {
    const pair = effort("low", "high");
    const other = { ...pair, id: "serviceTier" };
    for (const descriptors of [
      [pair, other],
      [other],
      [{ ...pair, promptInjectedValues: ["high"] }],
      [effort("medium", "medium")],
      [effort("low", "persistent")],
      [effort("none", "low", "medium", "high", "xhigh", "max")],
    ])
      expect(grokEventHorizonLevels(descriptors)).toBeNull();
  });
});
