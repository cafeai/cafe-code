import { describe, expect, it, vi } from "vitest";
import { celestialCatalog, celestialFastControl } from "./celestialPicker.logic";

const model = (slug: string, isCustom = false) => ({ slug, name: slug, isCustom });
const legacy = { id: "fastMode", type: "boolean", label: "Fast", currentValue: false } as const;
const tier = (currentValue: string, ids: string[]) => ({
  id: "serviceTier",
  type: "select" as const,
  label: "Service tier",
  currentValue,
  options: ids.map((id) => ({ id, label: id })),
});

describe("Celestial model choices", () => {
  it("uses only visible native neighbors and keeps the exact active revision", () => {
    const models = [
      model("gpt-6.3-astra"),
      model("gpt-6.2-astra"),
      model("gpt-6.2-sol", true),
      model("gpt-6-luna"),
    ];
    const sky = celestialCatalog(models, "gpt-6.2-astra");
    expect(sky?.current.model.slug).toBe("gpt-6.2-astra");
    expect(sky?.previous?.model.slug).toBe("gpt-6-luna");
    expect(sky?.next).toBeNull();
    expect(celestialCatalog(models, "gpt-6-luna")?.next?.model.slug).toBe("gpt-6.3-astra");
    expect(celestialCatalog(models, "gpt-6.2-sol")).toBeNull();
    expect(celestialCatalog(models, "gpt-6.1-terra")).toBeNull();
    expect(celestialCatalog([model("vendor-astra")], "vendor-astra")).toBeNull();
  });

  it("never treats a missing, unconfirmed or third tier as a binary Fast switch", () => {
    const change = vi.fn();
    for (const descriptor of [
      tier("default", ["default"]),
      tier("priority", ["priority"]),
      tier("flex", ["default", "priority", "flex"]),
      tier("priority", ["default"]),
    ]) {
      expect(celestialFastControl([descriptor, legacy], change)).toBeNull();
    }
    expect(change).not.toHaveBeenCalled();
  });

  it("returns to Standard from Fast and supports the legacy boolean separately", () => {
    const change = vi.fn();
    const fast = celestialFastControl([tier("priority", ["default", "priority"]), legacy], change);
    expect(fast?.enabled).toBe(true);
    fast?.toggle();
    expect(change).toHaveBeenCalledWith("serviceTier", "default");
    celestialFastControl([legacy], change)?.toggle();
    expect(change).toHaveBeenLastCalledWith("fastMode", true);
  });
});
