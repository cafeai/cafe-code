import { usageDayToUtcDayIndex } from "./usageRange";

interface UsageChartPoint {
  readonly day: number;
  /** Missing calendar days have no source row in any of the stacked series. */
  readonly row: number | null;
}

/**
 * Both measures use selectUsageRange's sorted, unique, server-local day keys.
 * "All" can be sparse. Only the two ends of a quiet interval need explicitly
 * drawn zeroes, since the segment between them is flat. This bounds work by
 * the recorded rows even for a ledger spanning thousands of years.
 */
export function usageChartCalendar(days: readonly string[], left: number, right: number) {
  const points: UsageChartPoint[] = [];
  const rows = new Map<number, number>();
  for (const [row, key] of days.entries()) {
    const day = usageDayToUtcDayIndex(key);
    if (day === undefined) continue;
    const previous = points.at(-1)?.day;
    if (previous !== undefined && day > previous + 1) {
      points.push({ day: previous + 1, row: null });
      if (day > previous + 2) points.push({ day: day - 1, row: null });
    }
    points.push({ day, row });
    rows.set(day, row);
  }

  const first = points[0]?.day;
  const last = points.at(-1)?.day;
  if (first === undefined || last === undefined) return null;

  // Use the same inset plot interval for drawing and hit testing. The pointer
  // can land inside a compressed quiet interval, which still has a real date.
  const span = last - first;
  const x = (day: number) => left + (span === 0 ? 0.5 : (day - first) / span) * (right - left);
  const dayAtX = (position: number) => {
    const fraction = Math.min(1, Math.max(0, (position - left) / (right - left)));
    return first + Math.round(fraction * span);
  };
  return { first, last, points, rows, x, dayAtX };
}

export type UsageChartCoordinate = readonly [number, number];

/**
 * A cubic with linear horizontal progress and flat tangents at both ends
 * interpolates every edge with the same smoothstep weight t²(3 − 2t).
 * The weight always lies in [0, 1], so neither a total nor the difference
 * between two stacked edges can overshoot its two recorded endpoint values.
 */
export function usageSegmentControls(
  [x0, y0]: UsageChartCoordinate,
  [x1, y1]: UsageChartCoordinate,
) {
  const third = (x1 - x0) / 3;
  return [
    [x0 + third, y0],
    [x1 - third, y1],
  ] as const;
}
