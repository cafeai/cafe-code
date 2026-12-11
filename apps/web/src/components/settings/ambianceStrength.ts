import {
  DEFAULT_AMBIANCE_INTENSITY,
  MAX_AMBIANCE_INTENSITY,
  MAX_AMBIANCE_OPACITY,
  MIN_AMBIANCE_INTENSITY,
  MIN_AMBIANCE_OPACITY,
} from "@cafecode/contracts/settings";

/**
 * Settings → Appearance → Effects shows one "Strength" slider instead of the
 * separate intensity (how busy the effect is) and opacity (how strongly it
 * reads) settings, which both stay in the contract.
 *
 * Strength is the intensity itself. Below the default intensity the layer also
 * fades, reaching 30% opacity at zero strength, so "subtle" is genuinely
 * subtle; from the default upwards opacity stays full and only density grows.
 * The default strength therefore maps exactly onto the default settings
 * (intensity 0.55, opacity 1).
 */
const ZERO_STRENGTH_OPACITY = 0.3;

function roundToStep(value: number): number {
  return Math.round(value * 20) / 20;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Slider position (0–1) for the saved settings. */
export function ambianceStrengthFromSettings(intensity: number): number {
  return clamp(roundToStep(intensity), MIN_AMBIANCE_INTENSITY, MAX_AMBIANCE_INTENSITY);
}

/** Settings patch for a slider position (0–1). */
export function ambianceSettingsFromStrength(strength: number): {
  readonly ambianceIntensity: number;
  readonly ambianceOpacity: number;
} {
  const intensity = clamp(roundToStep(strength), MIN_AMBIANCE_INTENSITY, MAX_AMBIANCE_INTENSITY);
  const opacity =
    intensity >= DEFAULT_AMBIANCE_INTENSITY
      ? MAX_AMBIANCE_OPACITY
      : ZERO_STRENGTH_OPACITY +
        (intensity / DEFAULT_AMBIANCE_INTENSITY) * (MAX_AMBIANCE_OPACITY - ZERO_STRENGTH_OPACITY);
  return {
    ambianceIntensity: intensity,
    ambianceOpacity: clamp(roundToStep(opacity), MIN_AMBIANCE_OPACITY, MAX_AMBIANCE_OPACITY),
  };
}
