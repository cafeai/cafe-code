import type { ProviderOptionDescriptor } from "@cafecode/contracts";
import type { AppModelOption } from "../../modelSelection";
import { nativeModelCarousel, type CelestialControls } from "./celestialPicker.logic";
import type { PaperSunFamily } from "./ClaudePaperSunArt";
import { orderThinkingLevels } from "./thinkingLevelDial.logic";

// Model IDs and display names always come from the live, visible account
// list. This lookup chooses artwork only, including for future revisions.
// Unknown native models get the neutral landscape and keep their exact ID.
function landscape(slug: string): PaperSunFamily | "other" {
  const family = slug.replace(/^claude-/, "").split("-", 1)[0];
  switch (family) {
    case "opus":
    case "sonnet":
    case "haiku":
    case "fable":
      return family;
    default:
      return "other";
  }
}

export function claudePaperSunCatalog(options: readonly AppModelOption[], selected: string) {
  const carousel = nativeModelCarousel(options, selected);
  if (!carousel) return null;
  return {
    provider: "claudeAgent" as const,
    ...carousel,
    current: { ...carousel.current, family: landscape(carousel.current.model.slug) },
  };
}

/** Prompt macros and orchestration switches must never become effort stops.
 * Let the normal menu handle incompatible descriptors without losing options. */
export function claudePaperSunLevels(descriptor: ProviderOptionDescriptor | undefined) {
  if (!descriptor) return [];
  if (descriptor.id !== "effort" || descriptor.type !== "select") return null;
  const levels = descriptor.options.filter(
    (option) => !descriptor.promptInjectedValues?.includes(option.id),
  );
  if (
    levels.length > 5 ||
    levels.some(
      (level) => !level.id || ["ultrathink", "ultracode", "persistent"].includes(level.id),
    ) ||
    new Set(levels.map((level) => level.id)).size !== levels.length
  )
    return null;
  return orderThinkingLevels(levels);
}

export type ClaudePaperSunState = CelestialControls &
  NonNullable<ReturnType<typeof claudePaperSunCatalog>>;
