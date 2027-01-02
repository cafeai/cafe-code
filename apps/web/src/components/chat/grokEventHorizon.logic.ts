import type { ProviderOptionDescriptor } from "@cafecode/contracts";
import type { AppModelOption } from "../../modelSelection";
import {
  celestialReasoningLevels,
  nativeModelCarousel,
  type CelestialControls,
} from "./celestialPicker.logic";

/** Grok Build's account catalog owns availability, including beta access.
 * Pick artwork by the exact slug without deriving a model from a plan name. */
export function grokEventHorizonCatalog(options: readonly AppModelOption[], selected: string) {
  const carousel = nativeModelCarousel(options, selected);
  return carousel ? { provider: "grok" as const, ...carousel } : null;
}

/** The rail allows five touch targets. A model with no advertised effort
 * can still be browsed. Preserve every other selector in the normal menu. */
export function grokEventHorizonLevels(descriptors: readonly ProviderOptionDescriptor[]) {
  if (descriptors.length > 1) return null;
  return celestialReasoningLevels(descriptors[0], 5);
}

export type GrokEventHorizonState = CelestialControls &
  NonNullable<ReturnType<typeof grokEventHorizonCatalog>>;
