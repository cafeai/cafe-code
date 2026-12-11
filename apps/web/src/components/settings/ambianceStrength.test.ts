import {
  DEFAULT_AMBIANCE_INTENSITY,
  DEFAULT_AMBIANCE_OPACITY,
  MIN_AMBIANCE_OPACITY,
} from "@cafecode/contracts/settings";
import { describe, expect, it } from "vitest";

import { ambianceSettingsFromStrength, ambianceStrengthFromSettings } from "./ambianceStrength";

describe("ambiance strength", () => {
  it("maps the default strength exactly onto the default settings", () => {
    expect(ambianceSettingsFromStrength(DEFAULT_AMBIANCE_INTENSITY)).toEqual({
      ambianceIntensity: DEFAULT_AMBIANCE_INTENSITY,
      ambianceOpacity: DEFAULT_AMBIANCE_OPACITY,
    });
    expect(ambianceStrengthFromSettings(DEFAULT_AMBIANCE_INTENSITY)).toBe(
      DEFAULT_AMBIANCE_INTENSITY,
    );
  });

  it("fades the layer below the default and only adds density above it", () => {
    const subtle = ambianceSettingsFromStrength(0);
    expect(subtle.ambianceIntensity).toBe(0);
    expect(subtle.ambianceOpacity).toBeGreaterThanOrEqual(MIN_AMBIANCE_OPACITY);
    expect(subtle.ambianceOpacity).toBeLessThan(DEFAULT_AMBIANCE_OPACITY);

    const bold = ambianceSettingsFromStrength(1);
    expect(bold).toEqual({ ambianceIntensity: 1, ambianceOpacity: 1 });

    let previousOpacity = 0;
    for (let step = 0; step <= 20; step += 1) {
      const { ambianceIntensity, ambianceOpacity } = ambianceSettingsFromStrength(step / 20);
      expect(ambianceIntensity).toBeCloseTo(step / 20, 10);
      expect(ambianceOpacity).toBeGreaterThanOrEqual(previousOpacity);
      previousOpacity = ambianceOpacity;
    }
  });

  it("clamps and rounds out-of-range positions to valid settings", () => {
    expect(ambianceSettingsFromStrength(-1).ambianceIntensity).toBe(0);
    expect(ambianceSettingsFromStrength(2)).toEqual({ ambianceIntensity: 1, ambianceOpacity: 1 });
    expect(ambianceStrengthFromSettings(0.333)).toBe(0.35);
  });
});
