import { ProviderDriverKind, type UsageStatsGetResult } from "@cafecode/contracts";
import { indexModelPricingDays, rollUpCost } from "@cafecode/shared/modelPricing";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { dailyUsageCost } from "./dailyUsageCost";

vi.mock("~/environments/workspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/environments/workspace")>()),
  useWorkspaceEnvironmentId: () => null,
  useWorkspaceContextEnvironmentId: () => null,
  readWorkspaceEnvironmentId: () => null,
}));

import { useUsageCostSummary } from "./useUsageCostSummary";

function DisabledSummaryProbe() {
  const summary = useUsageCostSummary(false);
  return createElement("output", {
    "data-loaded": String(summary.loaded),
    "data-cost": String(summary.cost),
    "data-output": String(summary.outputTokens),
  });
}

describe("useUsageCostSummary", () => {
  it("uses the same Gemini price changes for the headline rollup and the daily chart", () => {
    const model = { provider: ProviderDriverKind.make("gemini"), model: "gemini-4-carbon" };
    const today = {
      day: "2026-12-01",
      generatingMs: 1_000,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 100_000,
      reasoningOutputTokens: 0,
      userMessages: 1,
    };
    const yesterday = { ...today, day: "2026-11-30" };
    const usage = {
      totals: { ...today, outputTokens: 200_000 },
      today,
      activeSessionCount: 0,
      collectionEnabled: true,
      asOfMs: Date.now(),
      days: [yesterday, today],
      tokenBreakdown: [
        {
          ...model,
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 200_000,
          reasoningOutputTokens: 0,
        },
      ],
      tokenBreakdownDays: [
        { ...model, ...yesterday },
        { ...model, ...today },
      ],
    } as unknown as UsageStatsGetResult;

    const rollup = rollUpCost(
      usage.tokenBreakdown,
      undefined,
      indexModelPricingDays(usage.tokenBreakdownDays),
    );
    const daily = dailyUsageCost(usage, undefined);
    const rangeCost = daily.reduce((total, day) => total + day.cost, 0);

    expect(rollup.cost).toBe(3);
    expect(rangeCost).toBe(3);
    expect(rollup.unpricedTokens).toBe(0);
    expect(daily.some((day) => day.unpricedTokens > 0)).toBe(false);
  });

  it("renders an unloaded empty summary when disabled", () => {
    const html = renderToStaticMarkup(createElement(DisabledSummaryProbe));
    expect(html).toContain('data-loaded="false"');
    expect(html).toContain('data-cost="0"');
    expect(html).toContain('data-output="0"');
  });
});
