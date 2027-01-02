import type { ProviderOptionDescriptor } from "@cafecode/contracts";
import { getProviderOptionCurrentValue } from "@cafecode/shared/model";
import type { AppModelOption } from "../../modelSelection";
import { orderThinkingLevels, type ThinkingLevel } from "./thinkingLevelDial.logic";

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

/** Claude and Grok both support every native revision. Use the exact visible
 * account order, including future models. Aliases and missing selections stay
 * in the searchable picker, and a single entry never links back to itself. */
export function nativeModelCarousel(options: readonly AppModelOption[], selected: string) {
  const rows = options.filter((row) => !row.isCustom);
  const index = rows.findIndex((row) => row.slug === selected);
  const model = rows[index];
  if (!model) return null;
  const neighbor = (offset: number) => {
    const row = rows[(index + offset + rows.length) % rows.length];
    return rows.length > 1 && row ? { model: row } : null;
  };
  return { current: { model }, previous: neighbor(-1), next: neighbor(1) };
}

/** A missing selector is valid for a model-only scene. An incompatible
 * selector needs the conventional menu so no model choices disappear. */
export function celestialReasoningLevels(
  descriptor: ProviderOptionDescriptor | undefined,
  maxStops: number,
) {
  if (!descriptor) return [];
  if (
    descriptor.type !== "select" ||
    descriptor.id !== "reasoningEffort" ||
    descriptor.promptInjectedValues?.length ||
    descriptor.options.length > maxStops ||
    descriptor.options.some(({ id }) => !id || id === "persistent") ||
    new Set(descriptor.options.map(({ id }) => id)).size !== descriptor.options.length
  )
    return null;
  return orderThinkingLevels(descriptor.options);
}

/** The track and the picture share the same physical stop centers, even
 * when the composer is scaled, zoomed, or nested inside a mobile sheet. */
export function celestialEffortStop(
  clientX: number,
  rail: Pick<DOMRect, "left" | "width">,
  count: number,
) {
  if (rail.width <= 0 || count < 2) return null;
  const fraction = Math.min(1, Math.max(0, (clientX - rail.left) / rail.width));
  return Math.round(fraction * (count - 1));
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
