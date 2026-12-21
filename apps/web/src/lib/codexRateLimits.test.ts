import { describe, expect, it } from "vitest";

import { formatCodexRateLimitPresentation } from "./codexRateLimits";

describe("codexRateLimits", () => {
  it("formats primary hours, secondary days, left percentages, and local reset times", () => {
    const summary =
      formatCodexRateLimitPresentation(
        {
          checkedAt: "2026-05-28T00:00:00.000Z",
          rateLimits: {
            limitId: "codex",
            primary: {
              usedPercent: 25,
              windowDurationMins: 300,
              resetsAt: 1_779_580_800,
            },
            secondary: {
              usedPercent: 62.5,
              windowDurationMins: 10_080,
              resetsAt: 1_780_172_059,
            },
          },
        },
        { locale: "en-US", timeZone: "Asia/Tokyo" },
      )?.buckets[0] ?? null;

    expect(summary?.primary?.text).toBe("Primary window (5 hours): 75% left");
    expect(summary?.secondary?.text).toBe("Secondary window (7 days): 37.5% left");
    // Local date and time, without a zone name (the year only outside the current one).
    expect(summary?.primaryReset).toContain("5h reset: May 24");
    expect(summary?.primaryReset).toContain("9:00 AM");
    expect(summary?.primaryReset).not.toMatch(/GMT|JST/u);
    expect(summary?.secondaryReset).toContain("7d reset:");
    expect(summary?.secondaryReset).not.toMatch(/GMT|JST/u);
  });

  it("formats both window durations as exact days, hours, and minutes", () => {
    const summary =
      formatCodexRateLimitPresentation({
        checkedAt: "2026-07-15T00:00:00.000Z",
        rateLimits: {
          limitId: "codex",
          primary: {
            usedPercent: 3,
            windowDurationMins: 10_080,
          },
          secondary: {
            usedPercent: 25,
            windowDurationMins: 1_572,
          },
        },
      })?.buckets[0] ?? null;

    expect(summary?.primary?.text).toBe("Primary window (7 days): 97% left");
    expect(summary?.secondary?.text).toBe(
      "Secondary window (1 day, 2 hours, 12 minutes): 75% left",
    );
  });

  it("falls back to a generic primary reset label when window duration is unknown", () => {
    const summary =
      formatCodexRateLimitPresentation(
        {
          checkedAt: "2026-05-28T00:00:00.000Z",
          rateLimits: {
            limitId: "codex",
            primary: {
              usedPercent: 40,
              resetsAt: 1_779_580_800,
            },
          },
        },
        { locale: "en-US", timeZone: "UTC" },
      )?.buckets[0] ?? null;

    expect(summary?.primaryReset).toContain("Primary reset:");
  });

  it("shows only the reset for a window with no usage figure, and omits absent windows", () => {
    const summary =
      formatCodexRateLimitPresentation(
        {
          checkedAt: "2026-06-23T00:00:00.000Z",
          rateLimits: {
            limitId: "claude",
            // Claude often reports a window with only a reset time (no utilization),
            // and may not report the weekly window at all.
            primary: {
              windowDurationMins: 300,
              resetsAt: 1_782_274_800,
            },
          },
        },
        { locale: "en-US", timeZone: "UTC" },
      )?.buckets[0] ?? null;

    // No usage figure → no usage line; the reset still surfaces.
    expect(summary?.primary).toBeNull();
    expect(summary?.primaryReset).toContain("5h reset:");
    // No weekly window was reported, so it must not appear at all.
    expect(summary?.secondary).toBeNull();
    expect(summary?.secondaryReset).toBeNull();
  });

  it("returns null when there is no rate-limit information at all", () => {
    const summary =
      formatCodexRateLimitPresentation({
        checkedAt: "2026-06-23T00:00:00.000Z",
        rateLimits: { limitId: "claude" },
      })?.buckets[0] ?? null;
    expect(summary).toBeNull();
  });

  it("formats the authoritative available reset count, including zero", () => {
    expect(
      formatCodexRateLimitPresentation({
        checkedAt: "2026-07-27T00:00:00.000Z",
        rateLimits: { limitId: "codex" },
        rateLimitResetCredits: { availableCount: 3, credits: null },
      })?.resetAvailability ?? null,
    ).toBe("Usage limit resets available: 3");

    expect(
      formatCodexRateLimitPresentation({
        checkedAt: "2026-07-27T00:00:00.000Z",
        rateLimits: { limitId: "codex" },
        rateLimitResetCredits: { availableCount: 0 },
      })?.resetAvailability ?? null,
    ).toBe("Usage limit resets available: 0");
  });

  it("keeps every named bucket and deduplicates only the represented legacy identity", () => {
    const input = {
      checkedAt: "2026-09-29T00:00:00.000Z",
      rateLimits: { limitId: "codex", primary: { usedPercent: 99 } },
      rateLimitsByLimitId: {
        research: { limitName: "Research quota", primary: { usedPercent: 25 } },
        codex: { limitId: "codex", primary: { usedPercent: 25 } },
        other: { limitName: "Other quota", primary: { usedPercent: 25 } },
      },
    };
    const buckets = formatCodexRateLimitPresentation(input)?.buckets ?? [];
    expect(buckets.map((bucket) => bucket.id)).toEqual(["codex", "research", "other"]);
    expect(buckets.map((bucket) => bucket.primary?.value)).toEqual([
      "75% left",
      "75% left",
      "75% left",
    ]);
    expect(buckets[1]?.label).toBe("Research quota");
    expect(buckets[1]?.primary?.text).toBe("Primary window: 75% left");
  });

  it("shows named-only bucket data when the backward-compatible view is empty", () => {
    const presentation = formatCodexRateLimitPresentation({
      checkedAt: "2026-09-29T00:00:00.000Z",
      rateLimits: {},
      rateLimitsByLimitId: { unfamiliar: { primary: { usedPercent: 100 } } },
      rateLimitResetCredits: { availableCount: 0 },
    });
    expect(presentation?.buckets).toHaveLength(1);
    expect(presentation?.buckets[0]?.label).toBe("unfamiliar");
    expect(presentation?.buckets[0]?.primary?.value).toBe("0% left");
    expect(presentation?.resetAvailability).toBe("Usage limit resets available: 0");
  });

  it.each([
    { credits: null, expected: null },
    { credits: undefined, expected: null },
    {
      credits: { hasCredits: false, unlimited: true, balance: "9007199254740993.0001" },
      expected: ["Credits: Unlimited (balance: 9,007,199,254,740,993)"],
    },
    {
      credits: { hasCredits: true, unlimited: false, balance: null },
      expected: ["Credits: Available (balance not reported)"],
    },
    {
      credits: { hasCredits: false, unlimited: false, balance: "  " },
      expected: ["Credits: None available"],
    },
    {
      credits: { hasCredits: true, unlimited: false, balance: "$1234.56" },
      expected: ["Credits: $1,234.56 available"],
    },
    {
      credits: { hasCredits: false, unlimited: false, balance: "$9.99" },
      expected: ["Credits: None available (balance: $9.99)"],
    },
    {
      credits: { hasCredits: true, unlimited: false, balance: "999.995" },
      expected: ["Credits: 1,000 available"],
    },
    {
      credits: { hasCredits: true, unlimited: false, balance: "-1.005" },
      expected: ["Credits: -1.01 available"],
    },
    {
      credits: { hasCredits: true, unlimited: false, balance: "-0.000" },
      expected: ["Credits: 0 available"],
    },
    {
      credits: {
        hasCredits: true,
        unlimited: false,
        balance: "999999999999999999999999999999.995",
      },
      expected: ["Credits: 1,000,000,000,000,000,000,000,000,000,000 available"],
    },
    {
      credits: { hasCredits: false, unlimited: false, balance: `0.${"0".repeat(400)}1` },
      expected: ["Credits: None available (balance: 0)"],
    },
    {
      credits: { hasCredits: true, unlimited: true, balance: "<not-a-decimal>" },
      expected: ["Credits: Unlimited (balance: <not-a-decimal>)"],
    },
  ])(
    "preserves credits availability, large-decimal rounding, and input immutability: $credits",
    ({ credits, expected }) => {
      const summary =
        formatCodexRateLimitPresentation({
          checkedAt: "2026-09-29T00:00:00.000Z",
          rateLimits: credits === undefined ? {} : { credits },
        })?.buckets[0] ?? null;
      expect(summary ? summary.details.map((line) => line.text) : null).toEqual(expected);
      expect(summary?.details.some((line) => line.label === "Credit balance") ?? false).toBe(false);
    },
  );

  it("shows individual spend amounts, zero remaining and provider-classified exhaustion", () => {
    const summary =
      formatCodexRateLimitPresentation(
        {
          checkedAt: "2026-09-29T00:00:00.000Z",
          rateLimits: {
            individualLimit: {
              used: "12.50",
              limit: "12.50",
              remainingPercent: 0,
              resetsAt: 1_780_172_059,
            },
            spendControlReached: true,
            rateLimitReachedType: "workspace_member_usage_limit_reached",
          },
        },
        { locale: "en-US", timeZone: "UTC" },
      )?.buckets[0] ?? null;
    expect(summary?.details.map((line) => line.text)).toEqual([
      expect.stringMatching(/^Individual spend limit: 12\.50 used of 12\.50 \(0% left\), resets /),
      "Spend control: Limit reached",
      "Limit reached: Workspace member usage limit reached",
    ]);
  });

  it.each([
    ["100000000000000000.00", "$100000000000000000.00 (100% left)"],
    ["unlimited", "Unlimited"],
  ])("renders known USD spend exactly for a %s cap", (limit, displayedLimit) => {
    const summary =
      formatCodexRateLimitPresentation(
        {
          checkedAt: "2026-09-29T00:00:00.000Z",
          rateLimits: {
            individualLimit: {
              used: "9007199254740993.030",
              limit,
              unit: "usd",
              remainingPercent: 100,
              resetsAt: 1_780_172_059,
            },
          },
        },
        { locale: "en-US", timeZone: "UTC" },
      )?.buckets[0] ?? null;
    expect(summary?.details[0]?.value).toContain(
      `$9007199254740993.030 used of ${displayedLimit}, resets `,
    );
  });

  it("does not interpret an unknown reason or infer exhaustion from absent fields", () => {
    const summary =
      formatCodexRateLimitPresentation({
        checkedAt: "2026-09-29T00:00:00.000Z",
        rateLimits: {
          individualLimit: null,
          spendControlReached: false,
          rateLimitReachedType: "__proto__",
        },
      })?.buckets[0] ?? null;
    // An unreached spend control is the normal state and gets no row.
    expect(summary?.details.map((line) => line.text)).toEqual(["Limit reached: __proto__"]);
  });
});
