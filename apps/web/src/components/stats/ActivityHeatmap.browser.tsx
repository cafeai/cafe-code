import "../../index.css";

import type { UsageStatsDay } from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { render as renderComponent } from "vitest-browser-react";
import { page } from "vitest/browser";

import { applyInterfaceScalePercent } from "../../interfaceScale";
import { ActivityHeatmap } from "./ActivityHeatmap";

function activity(day: string, generatingMs = 0): UsageStatsDay {
  return {
    day,
    generatingMs,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    userMessages: 0,
  };
}

function requiredElement(selector: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector);
  expect(element).not.toBeNull();
  return element!;
}

function selectedDays(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-activity-in-range="true"]'));
}

function cell(day: string): HTMLElement {
  return requiredElement(`[data-activity-day="${day}"]`);
}

type HeatmapOperation = "render" | "rerender" | "viewport" | "hover" | "check";
type HeatmapPhase =
  | `${HeatmapOperation}-${"entered" | "settled"}`
  | "scroll-write"
  | "scroll"
  | "resize"
  | "retired";
type HeatmapFixture = ReturnType<typeof createHeatmapFixture>;
let activeFixture: HeatmapFixture | undefined;

/** Keep the exact native targets alive until admitted work settles. In
 * particular, a late render must not overwrite a later test's mounted root. */
function createHeatmapFixture(context: TestContext) {
  const originalViewport = { height: window.innerHeight, width: window.innerWidth };
  const originalRootFontSize = document.documentElement.style.getPropertyValue("font-size");
  const originalRootFontPriority = document.documentElement.style.getPropertyPriority("font-size");
  const pending = new Set<Promise<unknown>>();
  const started = performance.now();
  const records: Array<{
    phase: HeatmapPhase;
    elapsedMs: number;
    pending: number;
    cells: number;
    firstYear: number | null;
    lastYear: number | null;
    scrollLeft: number | null;
    clientWidth: number | null;
    scrollWidth: number | null;
    targetConnected: boolean;
    targetLeft: number | null;
    targetWidth: number | null;
  }> = [];
  let mounted: Awaited<ReturnType<typeof renderComponent>> | null = null;
  let scroller: HTMLElement | null = null;
  let target: HTMLElement | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let retired = false;
  let completion: Promise<void> | undefined;
  const finite = (value: number | undefined) =>
    value !== undefined && Number.isFinite(value) ? Math.max(-1e9, Math.min(1e9, value)) : null;
  const mark = (phase: HeatmapPhase) => {
    if (retired) return;
    // Diagnostics cannot reject an original render, input or assertion. Only
    // validated numeric years leave this synthetic calendar; never date text.
    try {
      const rect = target?.getBoundingClientRect();
      const days = selectedDays();
      const year = (element: HTMLElement | undefined) => {
        const day = element?.dataset.activityDay;
        return day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? Number(day.slice(0, 4)) : null;
      };
      if (records.length === 16) records.shift();
      records.push({
        phase,
        elapsedMs: Math.max(0, finite(performance.now() - started) ?? 0),
        pending: Math.min(pending.size, 1_000),
        cells: Math.min(days.length, 1_000_000),
        firstYear: year(days[0]),
        lastYear: year(days.at(-1)),
        scrollLeft: finite(scroller?.scrollLeft),
        clientWidth: finite(scroller?.clientWidth),
        scrollWidth: finite(scroller?.scrollWidth),
        targetConnected: target?.isConnected ?? false,
        targetLeft: finite(rect?.left),
        targetWidth: finite(rect?.width),
      });
    } catch {
      /* Passive evidence must not change the original operation. */
    }
  };
  const onScroll = () => mark("scroll");
  const assertActive = () => {
    if (retired || context.signal.aborted) throw new Error("Activity heatmap fixture has retired.");
  };
  const observe = async <T,>(
    phase: HeatmapOperation,
    operation: () => PromiseLike<T>,
  ): Promise<T> => {
    assertActive();
    mark(`${phase}-entered`);
    const original = Promise.resolve(operation());
    pending.add(original);
    try {
      const result = await original;
      assertActive();
      mark(`${phase}-settled`);
      return result;
    } finally {
      pending.delete(original);
    }
  };
  const retire = () => {
    if (retired) return;
    mark("retired");
    retired = true;
    context.signal.removeEventListener("abort", retire);
    scroller?.removeEventListener("scroll", onScroll);
    resizeObserver?.disconnect();
  };
  const cleanup = (): Promise<void> => {
    retire();
    // Publish the one completion before cleanup can reenter. A rejected cleanup
    // retains this owner and cannot authorize a replacement fixture.
    return (completion ??= Promise.resolve().then(async () => {
      await Promise.allSettled([...pending]);
      if (mounted) await mounted.unmount();
      mounted = null;
      document.body.innerHTML = "";
      vi.useRealTimers();
      vi.restoreAllMocks();
      if (originalRootFontSize) {
        document.documentElement.style.setProperty(
          "font-size",
          originalRootFontSize,
          originalRootFontPriority,
        );
      } else {
        document.documentElement.style.removeProperty("font-size");
      }
      if (
        window.innerWidth !== originalViewport.width ||
        window.innerHeight !== originalViewport.height
      ) {
        await page.viewport(originalViewport.width, originalViewport.height);
      }
      if (activeFixture === fixture) activeFixture = undefined;
    }));
  };
  const fixture = {
    assertActive,
    observe,
    cleanup,
    async render(...args: Parameters<typeof renderComponent>) {
      return observe("render", async () => {
        // Cleanup joins this exact acquisition even when the test aborts before
        // render fulfills. The original caller still receives its real failure.
        mounted = await renderComponent(...args);
        assertActive();
        try {
          scroller = document.querySelector<HTMLElement>('[data-activity-heatmap-scroll="true"]');
          scroller?.addEventListener("scroll", onScroll, { passive: true });
          if (scroller) {
            resizeObserver = new ResizeObserver(() => mark("resize"));
            resizeObserver.observe(scroller);
          }
        } catch {
          /* Observation is not a rendering prerequisite. */
        }
        return mounted;
      });
    },
    scroll(element: HTMLElement, left: number) {
      assertActive();
      element.scrollLeft = left;
      mark("scroll-write");
    },
    hover(element: HTMLElement) {
      assertActive();
      target = element;
      return observe("hover", () => page.elementLocator(element).hover());
    },
  };
  context.onTestFinished(cleanup);
  context.onTestFailed(() => {
    try {
      console.error("activity-heatmap-fixture-diagnostic", { records });
    } catch {
      /* Diagnostic delivery must preserve the original failure. */
    }
  });
  context.signal.addEventListener("abort", retire, { once: true });
  if (context.signal.aborted) retire();
  return fixture;
}

function currentFixture(): HeatmapFixture {
  if (!activeFixture) throw new Error("Activity heatmap fixture is unavailable.");
  activeFixture.assertActive();
  return activeFixture;
}

async function hoverCell(fixture: HeatmapFixture, day: string): Promise<HTMLElement> {
  // A synthetic pointerover does not move Chromium's real pointer. Scrolling
  // a virtual calendar underneath that pointer can deliver a later trusted
  // pointerover for another day and correctly replace the synthetic tooltip.
  // Let Playwright wait for the target's layout stability and move the native
  // pointer to that exact cell, including historic cells that need scrolling.
  await fixture.hover(cell(day));
  await fixture.observe("check", () =>
    vi.waitFor(() =>
      expect(
        document.querySelector('[role="tooltip"]')?.getAttribute("data-activity-tooltip-day"),
      ).toBe(day),
    ),
  );
  return requiredElement('[role="tooltip"]');
}

describe("ActivityHeatmap selected calendars", () => {
  beforeEach((context) => {
    if (activeFixture) throw new Error("The previous activity heatmap fixture still owns cleanup.");
    activeFixture = createHeatmapFixture(context);
  });

  afterEach(async () => {
    await activeFixture?.cleanup();
  });

  it("hovers the requested day after scrolling moves the calendar under a stationary pointer", async () => {
    const fixture = currentFixture();
    await fixture.render(
      <ActivityHeatmap days={[]} bounds={{ startDay: "2022-01-01", endDay: "2026-07-21" }} />,
    );
    expect((await hoverCell(fixture, "2022-01-01")).textContent).toContain("No generating time");
    const scroller = requiredElement('[data-activity-heatmap-scroll="true"]');
    fixture.scroll(scroller, scroller.scrollWidth);
    await fixture.observe("check", () =>
      vi.waitFor(() =>
        expect(document.querySelector('[data-activity-day="2026-07-21"]')).not.toBeNull(),
      ),
    );
    expect((await hoverCell(fixture, "2026-07-21")).textContent).toContain("Jul 21, 2026");
  });

  it("fills sparse dates with zeroes and replaces today's fetched value exactly once", async () => {
    const fixture = currentFixture();
    await fixture.render(
      <ActivityHeatmap
        days={[
          activity("2026-03-07", 1_000_000),
          activity("2026-03-08", 1_000),
          activity("2026-03-14", 6_000),
          activity("2026-03-15", 1_000_000),
        ]}
        today={activity("2026-03-14", 2_000)}
        bounds={{ startDay: "2026-03-08", endDay: "2026-03-14" }}
      />,
    );

    expect(selectedDays().map((element) => element.dataset.activityDay)).toEqual([
      "2026-03-08",
      "2026-03-09",
      "2026-03-10",
      "2026-03-11",
      "2026-03-12",
      "2026-03-13",
      "2026-03-14",
    ]);
    expect((await hoverCell(fixture, "2026-03-14")).textContent).toContain("2s generating");
    expect((await hoverCell(fixture, "2026-03-10")).textContent).toContain("No generating time");
    expect((await hoverCell(fixture, "2026-03-08")).textContent).toContain("Sun");
  });

  it("retains scroll position for live updates and resets it for a new selected range", async () => {
    const fixture = currentFixture();
    const bounds = { startDay: "2022-01-01", endDay: "2026-07-21" };
    const mounted = await fixture.render(
      <ActivityHeatmap days={[]} bounds={bounds} today={activity("2026-07-21", 1_000)} />,
    );
    const scroller = requiredElement('[data-activity-heatmap-scroll="true"]');
    fixture.scroll(scroller, scroller.scrollWidth);
    await fixture.observe("check", () =>
      vi.waitFor(() =>
        expect(document.querySelector('[data-activity-day="2026-07-21"]')).not.toBeNull(),
      ),
    );
    const previousScrollLeft = scroller.scrollLeft;
    expect((await hoverCell(fixture, "2026-07-21")).textContent).toContain("1s generating");
    await fixture.observe("rerender", () =>
      mounted.rerender(
        <ActivityHeatmap days={[]} bounds={{ ...bounds }} today={activity("2026-07-21", 2_000)} />,
      ),
    );
    expect(scroller.scrollLeft).toBe(previousScrollLeft);
    expect(requiredElement('[role="tooltip"]').textContent).toContain("2s generating");
    await fixture.observe("rerender", () =>
      mounted.rerender(
        <ActivityHeatmap days={[]} bounds={{ startDay: "2026-07-15", endDay: "2026-07-21" }} />,
      ),
    );
    expect(selectedDays()).toHaveLength(7);
    expect(scroller.scrollLeft).toBe(0);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("does not remap or rescan historical activity when only the live value changes", async () => {
    const fixture = currentFixture();
    const days = [activity("0100-01-01", 5_000), activity("2026-07-21", 9_000)];
    const mapDays = vi.spyOn(days, "map");
    const originalIterator = Map.prototype[Symbol.iterator];
    let historyScans = 0;
    vi.spyOn(Map.prototype, Symbol.iterator).mockImplementation(function (
      this: Map<unknown, unknown>,
    ) {
      // Identify this exact synthetic history map. Other React/browser maps
      // must retain their normal iterator and do not contribute to the count.
      if (this.has("0100-01-01") && this.has("2026-07-21")) historyScans += 1;
      return originalIterator.call(this);
    });
    const bounds = { startDay: "0100-01-01", endDay: "2026-07-21" };
    const mounted = await fixture.render(
      <ActivityHeatmap days={days} bounds={bounds} today={activity("2026-07-21", 1_000)} />,
    );
    expect(historyScans).toBeGreaterThan(0);
    const initialScans = historyScans;
    const initialMappings = mapDays.mock.calls.length;
    const scroller = requiredElement('[data-activity-heatmap-scroll="true"]');
    fixture.scroll(scroller, scroller.scrollWidth);
    await fixture.observe("check", () =>
      vi.waitFor(() =>
        expect(document.querySelector('[data-activity-day="2026-07-21"]')).not.toBeNull(),
      ),
    );
    for (const generatingMs of [2_000, 4_000, 10_000]) {
      await fixture.observe("rerender", () =>
        mounted.rerender(
          <ActivityHeatmap
            days={days}
            bounds={{ ...bounds }}
            today={activity("2026-07-21", generatingMs)}
          />,
        ),
      );
    }
    expect(mapDays).toHaveBeenCalledTimes(initialMappings);
    expect(historyScans).toBe(initialScans);
    expect((await hoverCell(fixture, "2026-07-21")).textContent).toContain("10s generating");
  });

  it("retains an exceptionally old valid history with bounded calendar allocation", async () => {
    const fixture = currentFixture();
    await fixture.observe("viewport", () => page.viewport(320, 800));
    applyInterfaceScalePercent(130);
    await fixture.render(
      <section className="min-w-0 p-4" style={{ width: "100%" }}>
        <ActivityHeatmap
          days={[activity("0000-01-01", 1_000), activity("2026-07-21", 3_000)]}
          bounds={{ startDay: "0000-01-01", endDay: "2026-07-21" }}
        />
      </section>,
    );
    const scroller = requiredElement('[data-activity-heatmap-scroll="true"]');
    const calendar = requiredElement('[role="img"]');
    expect(Number(calendar.dataset.activityRangeDayCount)).toBeGreaterThan(700_000);
    expect(selectedDays().length).toBeLessThan(200);
    expect(calendar.children.length).toBeLessThan(30);
    expect((await hoverCell(fixture, "0000-01-01")).textContent).toContain("1s generating");

    fixture.scroll(scroller, scroller.scrollWidth / 2);
    await fixture.observe("check", () =>
      vi.waitFor(() => {
        const firstYear = Number(selectedDays()[0]?.dataset.activityDay?.slice(0, 4));
        expect(firstYear).toBeGreaterThan(1_000);
        expect(firstYear).toBeLessThan(1_030);
      }),
    );
    expect(selectedDays().length).toBeLessThan(200);
    fixture.scroll(scroller, scroller.scrollWidth);
    await fixture.observe("check", () =>
      vi.waitFor(() =>
        expect(document.querySelector('[data-activity-day="2026-07-21"]')).not.toBeNull(),
      ),
    );
    expect((await hoverCell(fixture, "2026-07-21")).textContent).toContain("3s generating");
    expect(selectedDays().length).toBeLessThan(200);
    fixture.scroll(scroller, 0);
    await fixture.observe("check", () =>
      vi.waitFor(() =>
        expect(document.querySelector('[data-activity-day="0000-01-01"]')).not.toBeNull(),
      ),
    );
    expect((await hoverCell(fixture, "0000-01-01")).textContent).toContain("1s generating");
  });

  it("clears stale tooltips on resize without remounting the calendar", async () => {
    const fixture = currentFixture();
    await fixture.observe("viewport", () => page.viewport(900, 800));
    await fixture.render(
      <section
        className="min-w-0 border p-4"
        style={{ width: "calc(100vw - 2rem)", margin: "1rem auto" }}
      >
        <ActivityHeatmap
          layout="responsive"
          days={[activity("2026-10-03", 3_000)]}
          bounds={{ startDay: "2026-07-05", endDay: "2026-10-03" }}
        />
      </section>,
    );
    const calendar = requiredElement('[role="img"]');
    const scroller = requiredElement('[data-activity-heatmap-scroll="true"]');
    expect((await hoverCell(fixture, "2026-10-03")).textContent).toContain("3s generating");
    await fixture.observe("viewport", () => page.viewport(320, 800));
    await fixture.observe("check", () =>
      vi.waitFor(() => {
        // Resizing invalidates captured cell coordinates. A stale tooltip must
        // disappear until the pointer deliberately enters a newly laid-out cell.
        expect(document.querySelector('[role="tooltip"]')).toBeNull();
      }),
    );
    expect((await hoverCell(fixture, "2026-10-03")).textContent).toContain("Oct 3, 2026");
    await fixture.observe("viewport", () => page.viewport(900, 800));
    await fixture.observe("check", () =>
      vi.waitFor(() => {
        expect(document.querySelector('[role="tooltip"]')).toBeNull();
      }),
    );
    expect(requiredElement('[role="img"]')).toBe(calendar);
    expect(requiredElement('[data-activity-heatmap-scroll="true"]')).toBe(scroller);
    expect((await hoverCell(fixture, "2026-10-03")).textContent).toContain("3s generating");
  });
});
