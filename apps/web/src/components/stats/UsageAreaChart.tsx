import { useUiLocale } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { useId, useMemo, useState, type CSSProperties } from "react";

import { cn } from "../../lib/utils";
import { usageChartCalendar, usageSegmentControls, type UsageChartCoordinate } from "./usageChart";
import { utcDayIndexToUsageDay } from "./usageRange";

/**
 * Stacked area chart for daily usage.
 *
 * Hand-drawn SVG rather than a charting dependency: the app ships no chart
 * library, and this needs exactly one mark type, a gradient fill and a hover
 * readout. Every colour comes from the caller so the chart inherits the
 * ambiance accent rather than introducing a palette of its own.
 *
 * Stack on one calendar and shared total scale. All edges use the same
 * bounded interpolation so adjacent bands cannot cross between samples.
 */

export interface UsageChartSeries {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  /** One value per point, same length and order as `dayKeys`. */
  readonly values: readonly number[];
}

export interface UsageAreaChartProps {
  /** Sorted, unique YYYY-MM-DD keys in the server calendar. */
  readonly dayKeys: readonly string[];
  readonly series: readonly UsageChartSeries[];
  /** A compressed gap has no source row, unlike a day of unpriced activity. */
  readonly format: (value: number, row: number | undefined) => string;
  readonly className?: string;
  readonly height?: number;
  /** CSS display height can follow the caller's container width while the
   * stable SVG coordinate height keeps data and pointer indexes unchanged. */
  readonly displayHeight?: CSSProperties["height"];
}

const PADDING = { top: 14, right: 8, bottom: 20, left: 8 };

/** Render the same bounded interpolation forwards and backwards for each fill. */
function smoothPath(points: readonly UsageChartCoordinate[], start: "M" | "L"): string {
  const first = points[0];
  if (!first) return "";
  let path = `${start} ${first[0]} ${first[1]}`;
  for (let i = 1; i < points.length; i++) {
    const next = points[i]!;
    const [a, b] = usageSegmentControls(points[i - 1]!, next);
    path += ` C ${a[0]} ${a[1]}, ${b[0]} ${b[1]}, ${next[0]} ${next[1]}`;
  }
  return path;
}

export function UsageAreaChart({
  dayKeys,
  series,
  format,
  className,
  height = 190,
  displayHeight = height,
}: UsageAreaChartProps) {
  const uiLocale = useUiLocale();

  const gradientId = useId();
  const [hoveredDay, setHoveredDay] = useState<number | null>(null);
  const width = 1000; // viewBox units; the SVG scales to its container.
  const plotHeight = height - PADDING.top - PADDING.bottom;

  // Keep path construction off the pointer-move path. A long-lived account
  // can have thousands of real days even after compressing calendar gaps.
  const chart = useMemo(() => {
    const calendar = usageChartCalendar(dayKeys, PADDING.left, width - PADDING.right);
    if (!calendar) return null;
    const totals = dayKeys.map(() => 0);
    let peak = 0;
    const stacked = series.map((entry) => {
      for (let i = 0; i < totals.length; i++) {
        const value = totals[i]! + Math.max(0, entry.values[i] ?? 0);
        totals[i] = value;
        peak = Math.max(peak, value);
      }
      return { entry, upper: [...totals] };
    });

    const y = (value: number) =>
      PADDING.top + plotHeight - (peak <= 0 ? 0 : (value / peak) * plotHeight);
    const single = calendar.first === calendar.last;
    let lower = calendar.points.map(({ day }) => [calendar.x(day), y(0)] as const);
    const bands = stacked.map(({ entry, upper }) => {
      const edge = calendar.points.map(
        ({ day, row }) => [calendar.x(day), y(row === null ? 0 : upper[row]!)] as const,
      );
      // A single recorded day has no horizontal span. Draw its stack as
      // one narrow column at the center, including a dot for a zero total.
      const outline = smoothPath(edge, "M");
      const back = smoothPath(lower.toReversed(), "L");
      lower = edge;
      return {
        entry,
        stroke: single ? `${outline} ${back}` : outline,
        area: single ? null : `${outline} ${back} Z`,
      };
    });
    return { calendar, bands, totals, single };
  }, [dayKeys, series, plotHeight]);

  if (!chart) {
    // The chart always sits inside a card, so its empty state is borderless.
    return (
      <div
        className={cn("flex items-center justify-center text-xs text-muted-foreground", className)}
        style={{ height: displayHeight }}
      >
        {uiText("No usage in this period", undefined, undefined, uiLocale)}
      </div>
    );
  }

  // Store a full day across refreshes so appending today's row or changing
  // ranges cannot silently attach a previous hover to a different date.
  const { calendar, bands, totals, single } = chart;
  const { first, last, x } = calendar;
  const hover =
    hoveredDay !== null && hoveredDay >= first && hoveredDay <= last ? hoveredDay : null;
  const row = hover === null ? undefined : calendar.rows.get(hover);
  const hoveredTotal = row === undefined ? 0 : totals[row]!;

  return (
    <div className={cn("relative", className)}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        className="block w-full"
        style={{ height: displayHeight }}
        role="img"
        aria-label={uiText(
          "Daily usage: {value0}",
          {
            value0: series.map((entry) => entry.label).join(", "),
          },
          undefined,
          uiLocale,
        )}
        onPointerLeave={() => setHoveredDay(null)}
        onPointerMove={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          if (rect.width === 0) return;
          const ratio = (event.clientX - rect.left) / rect.width;
          setHoveredDay(calendar.dayAtX(ratio * width));
        }}
      >
        <defs>
          {series.map((entry, index) => (
            <linearGradient
              key={entry.key}
              id={`${gradientId}-${index}`}
              x1="0"
              y1="0"
              x2="0"
              y2="1"
            >
              {/* Colours are applied as CSS so callers can pass theme custom
                  properties such as `var(--primary)`. */}
              <stop offset="0%" style={{ stopColor: entry.color, stopOpacity: 0.55 }} />
              <stop offset="100%" style={{ stopColor: entry.color, stopOpacity: 0.06 }} />
            </linearGradient>
          ))}
        </defs>

        {/* Faint baseline and midline; a full grid would compete with the fill. */}
        {[0, 0.5, 1].map((fraction) => (
          <line
            key={fraction}
            x1={PADDING.left}
            x2={width - PADDING.right}
            y1={PADDING.top + plotHeight * fraction}
            y2={PADDING.top + plotHeight * fraction}
            stroke="currentColor"
            strokeWidth={1}
            className="text-border-subtle"
            vectorEffect="non-scaling-stroke"
          />
        ))}

        {bands.map((band, index) => (
          <g key={band.entry.key}>
            {band.area !== null ? (
              <path d={band.area} fill={`url(#${gradientId}-${index})`} />
            ) : null}
            <path
              d={band.stroke}
              fill="none"
              style={{ stroke: band.entry.color }}
              strokeWidth={single ? 6 : 1.5}
              vectorEffect="non-scaling-stroke"
              strokeLinecap="round"
            />
          </g>
        ))}

        {hover !== null ? (
          <line
            x1={x(hover)}
            x2={x(hover)}
            y1={PADDING.top}
            y2={PADDING.top + plotHeight}
            stroke="currentColor"
            strokeWidth={1}
            className="text-border-strong"
            vectorEffect="non-scaling-stroke"
          />
        ) : null}
      </svg>

      {/* Axis ends only. Dense day labels are unreadable at this width. */}
      <div
        className={cn(
          "flex px-1 font-mono text-2xs text-subtle-foreground",
          single ? "justify-center" : "justify-between",
        )}
      >
        <span>{utcDayIndexToUsageDay(first)}</span>
        {single ? null : <span>{utcDayIndexToUsageDay(last)}</span>}
      </div>

      {hover !== null ? (
        <div
          className="pointer-events-none absolute top-1 rounded-md border bg-popover px-2 py-1 text-2xs text-popover-foreground shadow-md/5"
          style={
            {
              left: `${(x(hover) / width) * 100}%`,
              transform: `translateX(${x(hover) > width / 2 ? "-105%" : "5%"})`,
            } as CSSProperties
          }
        >
          <div className="font-medium text-foreground">{utcDayIndexToUsageDay(hover)}</div>
          <div className="mt-0.5 tabular-nums text-muted-foreground">
            {format(hoveredTotal, row)}
          </div>
        </div>
      ) : null}
    </div>
  );
}
