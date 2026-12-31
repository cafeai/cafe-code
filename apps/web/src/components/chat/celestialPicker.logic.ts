import type { ProviderOptionDescriptor } from "@cafecode/contracts";
import { getProviderOptionCurrentValue } from "@cafecode/shared/model";
import type { AppModelOption } from "../../modelSelection";
import type { ThinkingLevel } from "./thinkingLevelDial.logic";

const families = ["luna", "terra", "sol", "astra"] as const;
export type CelestialFamily = (typeof families)[number];
export type CelestialModel = {
  readonly model: AppModelOption;
  readonly family: CelestialFamily;
};

/** Artwork is a presentation hint only. Never synthesize a model id or
 * borrow another account's options based on the name of a planet. */
function identify(model: AppModelOption): CelestialModel | null {
  if (model.isCustom || !/^gpt-\d+(?:\.\d+)?-[a-z]+$/.test(model.slug)) return null;
  const family = families.find((name) => model.slug.endsWith(`-${name}`));
  return family ? { model, family } : null;
}

export function celestialCatalog(options: readonly AppModelOption[], selected: string) {
  // Respect the user's visibility and ordering within a family. Keep the
  // exact active revision even if another revision is pinned ahead of it.
  const models = new Map<CelestialFamily, CelestialModel>();
  let current: CelestialModel | null = null;
  for (const option of options) {
    const entry = identify(option);
    if (!entry) continue;
    if (option.slug === selected) current = entry;
    if (!models.has(entry.family) || option.slug === selected) models.set(entry.family, entry);
  }
  if (!current) return null;
  const ordered = families.flatMap((family) => models.get(family) ?? []);
  const index = ordered.indexOf(current);
  return {
    provider: "codex" as const,
    current,
    previous: ordered[index - 1] ?? null,
    next: ordered[index + 1] ?? null,
  };
}

export interface CelestialControls {
  readonly ownerKey: string;
  readonly levels: readonly ThinkingLevel[];
  readonly value: string | null;
  readonly defaultLevel: string | undefined;
  readonly persistent: ThinkingLevel | undefined;
  readonly fast: { readonly enabled: boolean; readonly toggle: () => void } | null;
  readonly onChange: (id: string) => void;
}

/** Paid tiers are exact request values. Only show a binary switch when
 * Standard and Fast are both offered and the current intent is one of them.
 * Other tiers and unresolved preferences stay in the ordinary traits menu. */
export function celestialFastControl(
  descriptors: readonly ProviderOptionDescriptor[],
  change: (id: string, value: string | boolean) => void,
): CelestialControls["fast"] {
  const tier = descriptors.find((row) => row.id === "serviceTier");
  if (tier) {
    if (tier.type !== "select") return null;
    const value = getProviderOptionCurrentValue(tier);
    if (
      (value !== "default" && value !== "priority") ||
      !tier.options.some((option) => option.id === "default") ||
      !tier.options.some((option) => option.id === "priority")
    )
      return null;
    return {
      enabled: value === "priority",
      toggle: () => change(tier.id, value === "priority" ? "default" : "priority"),
    };
  }
  const legacy = descriptors.find((row) => row.id === "fastMode");
  if (legacy?.type !== "boolean") return null;
  const enabled = legacy.currentValue === true;
  return { enabled, toggle: () => change(legacy.id, !enabled) };
}

export type CelestialPickerState = CelestialControls &
  NonNullable<ReturnType<typeof celestialCatalog>>;
