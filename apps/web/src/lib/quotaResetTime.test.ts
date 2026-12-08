import { describe, expect, it } from "vitest";

import { formatQuotaObservedTime, formatQuotaResetTime } from "./quotaResetTime";

const now = Date.parse("2026-11-06T00:00:00Z");
const options = { locale: "en-US", timeZone: "America/Los_Angeles", now };

describe("formatQuotaResetTime", () => {
  it("shows the local date and time without a zone name or the current year", () => {
    const text = formatQuotaResetTime(Date.parse("2026-11-06T09:50:00Z"), options);
    expect(text).toBe("Nov 6, 1:50 AM");
  });

  it("adds the year only when the reset falls in another year", () => {
    const text = formatQuotaResetTime(Date.parse("2027-01-02T20:00:00Z"), options);
    expect(text).toContain("2027");
    expect(text).not.toMatch(/PST|PDT|GMT/u);
  });

  it("returns nothing for an unusable instant", () => {
    expect(formatQuotaResetTime(Number.NaN, options)).toBeNull();
    expect(formatQuotaResetTime(0, options)).toBeNull();
  });
});

describe("formatQuotaObservedTime", () => {
  const observedNow = Date.parse("2026-11-06T12:00:00Z");
  const observedOptions = { locale: "en-US", timeZone: "America/Los_Angeles", now: observedNow };

  it("shows only the local time on the same local calendar day", () => {
    const text = formatQuotaObservedTime(Date.parse("2026-11-06T09:50:00Z"), observedOptions);
    expect(text).toBe("1:50 AM");
  });

  it("shows the local date and time without zone name on another day in the same year", () => {
    const text = formatQuotaObservedTime(Date.parse("2026-11-06T07:50:00Z"), observedOptions);
    expect(text).toBe("Nov 5, 11:50 PM");
    expect(text).not.toMatch(/PST|PDT|GMT/u);
  });

  it("includes the year when observed in a different year", () => {
    const text = formatQuotaObservedTime(Date.parse("2025-12-07T19:30:00Z"), observedOptions);
    expect(text).toContain("2025");
    expect(text).not.toMatch(/PST|PDT|GMT/u);
  });

  it("returns nothing for an unusable instant", () => {
    expect(formatQuotaObservedTime(Number.NaN, observedOptions)).toBeNull();
    expect(formatQuotaObservedTime(0, observedOptions)).toBeNull();
  });
});
