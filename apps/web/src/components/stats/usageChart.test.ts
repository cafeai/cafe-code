import { describe, expect, it } from "vitest";
import { usageChartCalendar, usageSegmentControls } from "./usageChart";
import { utcDayIndexToUsageDay } from "./usageRange";

describe("daily usage chart", () => {
  it("uses elapsed calendar days and preserves sparse source rows across years", () => {
    // A repeated calendar date spans a leap year. Equal spacing by row would
    // put January 2 in July and silently show its cost in the quiet period.
    const days = ["2024-01-01", "2024-01-02", "2025-01-01"];
    const calendar = usageChartCalendar(days, 20, 980)!;
    const { first, last, x, dayAtX, rows } = calendar;
    expect(last - first).toBe(366);
    expect((x(first + 1) - x(first)) / (x(last) - x(first))).toBeCloseTo(1 / 366, 8);
    expect(dayAtX(0)).toBe(first);
    expect(dayAtX(1000)).toBe(last);
    expect(utcDayIndexToUsageDay(dayAtX(500))).toBe("2024-07-02");
    expect(rows.has(dayAtX(500))).toBe(false);
    expect(rows.get(dayAtX(x(first + 1)))).toBe(1);
    expect(rows.get(dayAtX(x(last)))).toBe(2);
    expect(calendar.points.map(({ day, row }) => [utcDayIndexToUsageDay(day), row])).toEqual([
      ["2024-01-01", 0],
      ["2024-01-02", 1],
      ["2024-01-03", null],
      ["2024-12-31", null],
      ["2025-01-01", 2],
    ]);
  });

  it("inserts only the necessary zeroes even across a multi-millennium gap", () => {
    const calendar = usageChartCalendar(["0001-01-01", "0001-01-03", "9999-12-31"], 0, 1)!;
    expect(calendar.points.map((point) => point.row)).toEqual([0, null, 1, null, null, 2]);
    expect(calendar.rows.size).toBe(3);
  });

  it("centers one recorded day and reads it from either end of the plot", () => {
    expect(usageChartCalendar([], 0, 1)).toBeNull();
    const calendar = usageChartCalendar(["2026-07-21"], 0, 1)!;
    expect(calendar.x(calendar.first)).toBe(0.5);
    expect(calendar.dayAtX(0)).toBe(calendar.first);
    expect(calendar.dayAtX(1)).toBe(calendar.first);
    expect(calendar.rows.get(calendar.first)).toBe(0);
  });

  it("does not invent a peak, a negative day, or a negative stacked band between observations", () => {
    // Evaluate the actual cubic controls independently. The neighboring
    // extrema used to pull both flat intervals outside [0, 100]. Edges
    // traversed backwards to close a fill must trace the same values.
    function at(a: number, b: number, t: number) {
      const [[, c1], [, c2]] = usageSegmentControls([0, a], [1, b]);
      const u = 1 - t;
      return u ** 3 * a + 3 * u ** 2 * t * c1 + 3 * u * t ** 2 * c2 + t ** 3 * b;
    }
    for (const t of [0, 0.125, 0.5, 0.875, 1]) {
      expect(at(0, 0, t)).toBe(0);
      expect(at(100, 100, t)).toBe(100);
      const bottom = at(80, 0, t);
      const top = at(80, 20, t);
      expect(top).toBeCloseTo(at(20, 80, 1 - t));
      expect(top - bottom).toBeGreaterThanOrEqual(0);
      expect(top - bottom).toBeLessThanOrEqual(20);
    }
  });
});
