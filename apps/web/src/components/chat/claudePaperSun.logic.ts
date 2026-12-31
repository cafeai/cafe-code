import type { ProviderOptionDescriptor } from "@cafecode/contracts";
import type { AppModelOption } from "../../modelSelection";
import type { CelestialControls } from "./celestialPicker.logic";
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
  // Multiple revisions can have different Fast and effort support. Preserve
  // each one and its position in the user's list, even for the same family.
  const rows = options.filter((row) => !row.isCustom);
  const index = rows.findIndex((row) => row.slug === selected);
  const model = rows[index];
  if (!model) return null;
  const neighbor = (offset: number) => {
    const row = rows[(index + offset + rows.length) % rows.length];
    return rows.length > 1 && row ? { model: row } : null;
  };
  return {
    provider: "claudeAgent" as const,
    current: { model, family: landscape(model.slug) },
    previous: neighbor(-1),
    next: neighbor(1),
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

/** The track and the picture share the same physical stop centers, even
 * when the composer is scaled, zoomed, or nested inside a mobile sheet. */
export function paperSunStop(
  clientX: number,
  rail: Pick<DOMRect, "left" | "width">,
  count: number,
) {
  if (rail.width <= 0 || count < 2) return null;
  const fraction = Math.min(1, Math.max(0, (clientX - rail.left) / rail.width));
  return Math.round(fraction * (count - 1));
}

export type ClaudePaperSunState = CelestialControls &
  NonNullable<ReturnType<typeof claudePaperSunCatalog>>;
