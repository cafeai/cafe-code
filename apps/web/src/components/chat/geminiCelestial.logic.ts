import type { ProviderOptionDescriptor } from "@cafecode/contracts";
import type { AppModelOption } from "../../modelSelection";
import type { CelestialControls } from "./celestialPicker.logic";
import { orderThinkingLevels } from "./thinkingLevelDial.logic";

// These are illustration pigments. The controls blend them into the current
// theme independently of the native account and its actual option values.
export const geminiCelestialPalette = {
  neon: ["#ff397f", "#29cdff"],
  carbon: ["#ffc177", "#7da1ff"],
  argon: ["#b151ff", "#44ffce"],
  hydrogen: ["#3c84ff", "#9ff7ff"],
  helium: ["#ff763e", "#ffdc69"],
  flash: ["#22f0c4", "#a0f75b"],
} as const;
export type GeminiCelestialFamily = keyof typeof geminiCelestialPalette;

// Match only exact supported native IDs. Antigravity may also advertise
// other providers' models. Those and user aliases stay in the full picker.
const artwork = new Map<string, GeminiCelestialFamily>([
  ["gemini-4-neon", "neon"],
  ["gemini-4-carbon", "carbon"],
  ["gemini-4-argon", "argon"],
  ["gemini-4-hydrogen", "hydrogen"],
  ["gemini-helium", "helium"],
  ["gemini-3.8-flash", "flash"],
]);

export function geminiCelestialCatalog(options: readonly AppModelOption[], selected: string) {
  // Walk the already filtered account list in the user's order. The final
  // orbit leads back to the first, but a lone model never links to itself.
  const entries = options.flatMap((model) => {
    const family = !model.isCustom && artwork.get(model.slug);
    return family ? [{ model, family }] : [];
  });
  const index = entries.findIndex(({ model }) => model.slug === selected);
  const current = entries[index];
  if (!current) return null;
  const neighbor = (offset: number) =>
    entries.length > 1
      ? (entries[(index + offset + entries.length) % entries.length] ?? null)
      : null;
  return { provider: "gemini" as const, current, previous: neighbor(-1), next: neighbor(1) };
}

/** No selector is a valid model-only sky. For an incompatible selector use
 * the ordinary traits menu instead of dropping choices or guessing a stop.
 * The rail has room for four labeled touch targets at the smallest width. */
export function geminiCelestialLevels(descriptor: ProviderOptionDescriptor | undefined) {
  if (!descriptor) return [];
  if (
    descriptor.type !== "select" ||
    descriptor.id !== "reasoningEffort" ||
    descriptor.promptInjectedValues?.length ||
    descriptor.options.length > 4 ||
    descriptor.options.some(({ id }) => !id || id === "persistent") ||
    new Set(descriptor.options.map(({ id }) => id)).size !== descriptor.options.length
  )
    return null;
  return orderThinkingLevels(descriptor.options);
}

export type GeminiCelestialPickerState = CelestialControls &
  NonNullable<ReturnType<typeof geminiCelestialCatalog>>;
