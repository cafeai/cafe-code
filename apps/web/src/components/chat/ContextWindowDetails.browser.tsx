import "../../index.css";

import type { ServerProviderAccountRateLimits } from "@cafecode/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";

import type { ContextWindowSnapshot } from "../../lib/contextWindow";
import { ContextWindowMeter } from "./ContextWindowMeter";

const rateLimits: ServerProviderAccountRateLimits = {
  checkedAt: "2026-09-24T00:00:00.000Z",
  rateLimits: {
    limitId: "codex",
    primary: { usedPercent: 98, windowDurationMins: 300, resetsAt: 1_780_000_000 },
  },
  rateLimitResetCredits: { availableCount: 0 },
};

describe("ContextWindowDetails reset availability", () => {
  const originalViewport = { width: window.innerWidth, height: window.innerHeight };
  let mounted: Awaited<ReturnType<typeof render>> | undefined;
  afterEach(async () => {
    await mounted?.unmount();
    mounted = undefined;
    await page.viewport(originalViewport.width, originalViewport.height);
  });

  it("opens a full-width bottom sheet with usage bars on mobile viewports", async () => {
    await page.viewport(384, 823);
    const usage: ContextWindowSnapshot = {
      usedTokens: 135_000,
      maxTokens: 1_000_000,
      remainingTokens: 865_000,
      usedPercentage: 13.5,
      remainingPercentage: 86.5,
      updatedAt: "2026-10-12T00:00:00.000Z",
      compactsAutomatically: false,
      generationRate: null,
    };
    mounted = await render(<ContextWindowMeter usage={usage} accountRateLimits={rateLimits} />);

    const trigger = page.getByRole("button", { name: "Context window 14% used", exact: true });
    await expect.element(trigger).toBeVisible();
    await trigger.click();

    await vi.waitFor(
      () => {
        expect(document.querySelector("[data-context-window-sheet='true']")).not.toBeNull();
      },
      { timeout: 4_000, interval: 16 },
    );

    const sheet = document.querySelector<HTMLElement>("[data-context-window-sheet='true']")!;
    await Promise.all(sheet.getAnimations().map((animation) => animation.finished));
    await expect
      .element(sheet.querySelector<HTMLElement>("[data-session-rail-usage-bar='context']")!)
      .toBeVisible();
    await expect
      .element(sheet.querySelector<HTMLElement>("[data-session-rail-usage-bar='primary-window']")!)
      .toBeVisible();

    const sheetRect = sheet.getBoundingClientRect();
    expect(sheetRect.left).toBeGreaterThanOrEqual(0);
    expect(sheetRect.right).toBeLessThanOrEqual(window.innerWidth + 1);
    expect(sheetRect.width).toBeGreaterThanOrEqual(window.innerWidth - 2);
    expect(sheet.scrollWidth).toBeLessThanOrEqual(sheet.clientWidth + 1);
  });
});
