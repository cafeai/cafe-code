import {
  DEFAULT_SIDEBAR_STAR_SPEED,
  MAX_SIDEBAR_STAR_SPEED,
  MIN_SIDEBAR_STAR_SPEED,
  type SidebarStarMotion,
} from "@cafecode/contracts/settings";

import { hexToOklch, oklchToHex } from "./lib/oklab";

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/u;

const APP_ACCENT_VARIABLES = ["--primary", "--ring"] as const;
const SIDEBAR_ACCENT_VARIABLE = "--cafe-sidebar-accent";
const SIDEBAR_STAR_DRIFT_DURATION_VARIABLE = "--cafe-sidebar-star-drift-duration";
const SIDEBAR_STAR_DRIFT_STEPS_VARIABLE = "--cafe-sidebar-star-drift-steps";
const SIDEBAR_STAR_FADE_STEPS_VARIABLE = "--cafe-sidebar-star-fade-steps";
export const DEFAULT_SIDEBAR_STAR_DRIFT_DURATION_SECONDS = 60;
// Each rate divides the shared 24 Hz status beat. Target about two samples
// per CSS pixel of the 96px vertical travel; only the shortest cycles reach
// the original 12 Hz cap. At default speed, each 4 Hz step moves just 0.4px.
const SIDEBAR_STAR_DRIFT_STEP_RATES = [4, 6, 8, 12] as const;
const SIDEBAR_STAR_DRIFT_TARGET_STEPS = 192;

export function normalizeAccentColor(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return HEX_COLOR_PATTERN.test(trimmed) ? trimmed : undefined;
}

export type AccentTheme = "light" | "dark";

/** Below this OKLCH chroma an accent reads as grey and is used as chosen. */
const NEUTRAL_ACCENT_CHROMA = 0.03;
/** How much more colourful a chosen accent is drawn (sRGB limits still apply). */
const ACCENT_CHROMA_BOOST = 1.2;
/** Brighter on light pages, deeper on dark ones, so the accent stands out on each. */
const ACCENT_LIGHTNESS_SHIFT: Readonly<Record<AccentTheme, number>> = { light: 0.03, dark: -0.04 };

/**
 * The chosen accent as drawn for buttons, bars and selection: a little more
 * colourful, brighter in light mode and deeper in dark mode. Greys are used
 * exactly as chosen. The saved setting is unchanged; only the drawn colour adapts.
 */
export function themedAccentColor(hex: string, theme: AccentTheme): string {
  const oklch = hexToOklch(hex);
  if (!oklch || oklch.c < NEUTRAL_ACCENT_CHROMA) return hex;
  return oklchToHex({
    l: Math.min(0.85, Math.max(0.3, oklch.l + ACCENT_LIGHTNESS_SHIFT[theme])),
    c: oklch.c * ACCENT_CHROMA_BOOST,
    h: oklch.h,
  });
}

export function applyAppAccentColor(value: string | undefined, theme: AccentTheme): void {
  if (typeof document === "undefined") {
    return;
  }

  const chosenColor = normalizeAccentColor(value);
  const accentColor = chosenColor ? themedAccentColor(chosenColor, theme) : undefined;
  for (const variable of APP_ACCENT_VARIABLES) {
    if (accentColor) {
      document.documentElement.style.setProperty(variable, accentColor);
    } else {
      document.documentElement.style.removeProperty(variable);
    }
  }
}

export function applySidebarAccentColor(value: string | undefined): void {
  if (typeof document === "undefined") {
    return;
  }

  const accentColor = normalizeAccentColor(value);
  if (!accentColor) {
    document.documentElement.style.removeProperty(SIDEBAR_ACCENT_VARIABLE);
    return;
  }

  document.documentElement.style.setProperty(SIDEBAR_ACCENT_VARIABLE, accentColor);
}

export function normalizeSidebarStarSpeed(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) {
    return undefined;
  }
  if (value < MIN_SIDEBAR_STAR_SPEED || value > MAX_SIDEBAR_STAR_SPEED) {
    return undefined;
  }
  return value;
}

export function sidebarStarDriftDurationSeconds(value: number | undefined): number | undefined {
  const speed = normalizeSidebarStarSpeed(value);
  if (speed === undefined) {
    return undefined;
  }
  return DEFAULT_SIDEBAR_STAR_DRIFT_DURATION_SECONDS / speed;
}

/**
 * `html[data-cafe-sidebar-stars]` carries the Sidebar stars setting to the
 * stylesheet, which combines it with the power-source attribute
 * (lib/powerSource.ts) to decide whether the stars drift. Without the
 * attribute the stars drift, as they did before the setting existed.
 */
export const CAFE_SIDEBAR_STARS_ATTRIBUTE = "data-cafe-sidebar-stars";

export function applySidebarStarMotion(value: SidebarStarMotion | undefined): void {
  if (typeof document === "undefined") {
    return;
  }
  if (value === undefined) {
    document.documentElement.removeAttribute(CAFE_SIDEBAR_STARS_ATTRIBUTE);
    return;
  }
  document.documentElement.setAttribute(CAFE_SIDEBAR_STARS_ATTRIBUTE, value);
}

export interface SidebarStarDriftTiming {
  readonly durationSeconds: number;
  readonly driftSteps: number;
  readonly fadeSteps: number;
}

/**
 * Cycle length and step counts for the star animations in index.css.
 *
 * The stars only stay on the shared status beat if every step lasts a whole
 * number of beats, so the cycle is rounded to whole seconds (at most half a
 * second off a cycle of 15 seconds or more). Pick the slowest beat divisor
 * with enough positions to keep movement small. Each end fade still lasts
 * 1/24 of the cycle and steps 24 times a second.
 */
export function sidebarStarDriftTiming(
  value: number | undefined,
): SidebarStarDriftTiming | undefined {
  const exactSeconds = sidebarStarDriftDurationSeconds(value);
  if (exactSeconds === undefined) {
    return undefined;
  }
  const durationSeconds = Math.max(1, Math.round(exactSeconds));
  const driftRate =
    SIDEBAR_STAR_DRIFT_STEP_RATES.find(
      (rate) => rate * durationSeconds >= SIDEBAR_STAR_DRIFT_TARGET_STEPS,
    ) ?? SIDEBAR_STAR_DRIFT_STEP_RATES.at(-1)!;
  return {
    durationSeconds,
    driftSteps: durationSeconds * driftRate,
    fadeSteps: durationSeconds,
  };
}

export function applySidebarStarSpeed(value: number | undefined): void {
  if (typeof document === "undefined") {
    return;
  }

  const style = document.documentElement.style;
  const timing = sidebarStarDriftTiming(value);
  if (timing === undefined || value === DEFAULT_SIDEBAR_STAR_SPEED) {
    // The stylesheet's own values describe the default speed.
    style.removeProperty(SIDEBAR_STAR_DRIFT_DURATION_VARIABLE);
    style.removeProperty(SIDEBAR_STAR_DRIFT_STEPS_VARIABLE);
    style.removeProperty(SIDEBAR_STAR_FADE_STEPS_VARIABLE);
    return;
  }

  style.setProperty(SIDEBAR_STAR_DRIFT_DURATION_VARIABLE, `${timing.durationSeconds}s`);
  style.setProperty(SIDEBAR_STAR_DRIFT_STEPS_VARIABLE, String(timing.driftSteps));
  style.setProperty(SIDEBAR_STAR_FADE_STEPS_VARIABLE, String(timing.fadeSteps));
}
