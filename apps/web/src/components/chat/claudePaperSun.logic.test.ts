import { describe, expect, it } from "vitest";
import { claudePaperSunCatalog, claudePaperSunLevels } from "./claudePaperSun.logic";
import { celestialEffortStop } from "./celestialPicker.logic";

const native = (slug: string, name: string) => ({ slug, name, isCustom: false });
const effort = (...ids: string[]) => ({
  id: "effort",
  type: "select" as const,
  label: "Effort",
  options: ids.map((id) => ({ id, label: id })),
});

describe("Claude Paper Sun", () => {
  it("keeps native revisions distinct and follows the account's visible order, including new families", () => {
    const first = native("claude-opus-preview", "New Opus");
    const second = native("claude-opus-stable", "Opus");
    const future = native("claude-next", "New Family");
    const custom = { ...native("claude-opus-local", "Opus"), isCustom: true };
    const models = [first, custom, second, future];
    const current = claudePaperSunCatalog(models, first.slug);
    expect(current?.current.model).toBe(first);
    expect(current?.previous?.model).toBe(future);
    expect(current?.next?.model).toBe(second);
    expect(claudePaperSunCatalog(models, future.slug)?.next?.model).toBe(first);
    expect(claudePaperSunCatalog(models, custom.slug)).toBeNull();
    expect(claudePaperSunCatalog(models, "Opus")).toBeNull();
    expect(claudePaperSunCatalog([first], first.slug)).toMatchObject({
      previous: null,
      next: null,
    });
  });

  it("orders native effort without adding options or treating a prompt edit as a level", () => {
    expect(claudePaperSunLevels(undefined)).toEqual([]);
    expect(claudePaperSunLevels(effort("high"))).toEqual(effort("high").options);
    expect(
      claudePaperSunLevels({
        ...effort("max", "ultrathink", "low", "medium"),
        promptInjectedValues: ["ultrathink"],
      }),
    ).toEqual(effort("low", "medium", "max").options);
    const future = effort("standard", "deep");
    expect(claudePaperSunLevels(future)).toEqual(future.options);
  });

  it("falls back to the full menu for unsupported or ambiguous selectors", () => {
    for (const descriptor of [
      { ...effort("low"), id: "contextWindow" },
      effort("medium", "medium"),
      effort("low", "persistent"),
      effort("low", "ultrathink"),
      effort("low", "ultracode"),
      effort("none", "low", "medium", "high", "xhigh", "max"),
    ])
      expect(claudePaperSunLevels(descriptor)).toBeNull();
  });

  it("maps a captured gesture to the nearest offered level and clamps outside the track", () => {
    for (const width of [96, 275.5]) {
      const rail = { left: 30, width };
      expect(celestialEffortStop(-10, rail, 5)).toBe(0);
      expect(celestialEffortStop(30 + width * 0.53, rail, 5)).toBe(2);
      expect(celestialEffortStop(30 + width * 0.53, rail, 2)).toBe(1);
      expect(celestialEffortStop(30 + width * 2, rail, 3)).toBe(2);
      expect(celestialEffortStop(40, rail, 1)).toBeNull();
    }
    expect(celestialEffortStop(0, { left: 0, width: 0 }, 5)).toBeNull();
  });
});
