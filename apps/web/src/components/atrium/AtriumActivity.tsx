import type { UsageStatsGetResult } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { memo, useId, useMemo, useRef, useState } from "react";
import { useUiLocale, useUiPresentation } from "~/i18n";
import { formatGeneratingTime, formatFullTokenCount } from "../settings/usageStatsPresentation";
import { selectUsageRange, type UsageRangeKey } from "../stats/usageRange";

const presentation = { formatGeneratingTime, formatFullTokenCount };
const colors = ["var(--primary)", "light-dark(#7551c5,#ba9aff)", "light-dark(#008977,#5ee1c9)"];
const x = (i: number, n: number) => 24 + (i * 752) / Math.max(1, n - 1);

/** Three translucent profiles share one day cursor. Each height is relative
 * to its own peak, never a sum of unlike units. Straight segments avoid
 * inventing peaks or negative troughs between discrete observations. */
export const AtriumActivity = memo(function AtriumActivity({
  usage,
  range,
}: {
  usage: UsageStatsGetResult;
  range: UsageRangeKey;
}) {
  const locale = useUiLocale();
  const format = useUiPresentation(presentation);
  const id = useId();
  const cursor = useRef<HTMLInputElement>(null);
  const [day, setDay] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const series = useMemo(() => {
    // The all-time ledger may be sparse or contain years of data. Keep the
    // explorer bounded and its calendar dense; the dashboard below remains all-time.
    // Skip lifetime model and price ledger scans for this aggregate-only view.
    const days =
      range === "all"
        ? selectUsageRange(
            {
              ...usage,
              tokenBreakdownDays: undefined,
              modelGeneratingTime: undefined,
              days: usage.days.slice(-90),
            },
            "90",
          ).days
        : usage.days;
    const profiles = (["userMessages", "generatingMs", "outputTokens"] as const).map(
      (field, index) => {
        const values = days.map((row) => row[field]);
        const max = Math.max(...values, 0);
        const base = 85 + index * 52;
        const heights = values.map((value) => base - (68 * value) / Math.max(max, 1));
        const line = heights
          .map((height, i) => `${i === 0 ? "M" : "L"}${x(i, days.length)} ${height}`)
          .join(" ");
        return { base, heights, line };
      },
    );
    return { days, profiles };
  }, [usage, range]);
  const { days, profiles } = series;
  // A quiet window still has meaningful totals. Even a flat 90-day chart
  // can accompany a nonzero lifetime total from older or unitemized activity.
  if (days.length === 0) return null;
  const focus = days.findIndex((row) => row.day === day);
  const index = focus === -1 ? days.length - 1 : focus;
  const selected = days[index]!;
  const labels = [
    uiText("Messages sent", undefined, undefined, locale),
    uiText("Time generating", undefined, undefined, locale),
    uiText("Output tokens", undefined, undefined, locale),
  ];
  const formatValues = (row: UsageStatsGetResult["totals"]) => [
    format.formatFullTokenCount(row.userMessages),
    format.formatGeneratingTime(row.generatingMs),
    format.formatFullTokenCount(row.outputTokens),
  ];
  // UsageDashboard already applied the selected server-calendar range, including
  // today's live observation exactly once. Only the chart cursor is day-specific.
  const totals = formatValues(usage.totals);
  const daily = formatValues(selected);
  const period =
    range === "all"
      ? uiText("All time", undefined, undefined, locale)
      : uiText("Last {days} days", { days: Number(range) }, undefined, locale);
  const title =
    range === "all"
      ? uiText("Activity · last 90 days", undefined, undefined, locale)
      : uiText("Daily activity", undefined, undefined, locale);
  return (
    <figure
      className="@container/atlas relative isolate overflow-hidden rounded-2xl border border-border-subtle bg-background/65 text-foreground"
      data-atrium-activity=""
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10"
        style={{
          background:
            "radial-gradient(ellipse at 74% 12%, color-mix(in oklch, var(--primary) 12%, transparent), transparent 65%), radial-gradient(ellipse at 35% 118%, color-mix(in oklch, #9972fb 12%, transparent), transparent 58%)",
        }}
      />
      <div className="grid min-w-0 gap-2 p-4 @min-[40rem]/atlas:grid-cols-[minmax(10rem,0.35fr)_minmax(0,1fr)] @min-[40rem]/atlas:gap-6 @min-[40rem]/atlas:p-5">
        <figcaption className="flex min-w-0 flex-col justify-center gap-3">
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 @min-[40rem]/atlas:items-start @min-[40rem]/atlas:flex-col">
            <span className="label-overline">
              {uiText("Activity totals", undefined, undefined, locale)}
            </span>
            <span className="text-sm font-semibold tracking-tight tabular-nums @min-[40rem]/atlas:text-lg">
              {period}
            </span>
          </div>
          <dl className="grid grid-cols-3 gap-2 @min-[40rem]/atlas:grid-cols-1">
            {labels.map((label, i) => (
              <div key={label} className="min-w-0">
                <dt className="flex gap-1.5 text-2xs text-muted-foreground">
                  <span
                    className="mt-1 size-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: colors[i] }}
                  />
                  {label}
                </dt>
                <dd className="mt-0.5 text-sm font-medium tracking-tight tabular-nums [overflow-wrap:anywhere] @min-[40rem]/atlas:pl-3">
                  {totals[i]}
                </dd>
              </div>
            ))}
          </dl>
        </figcaption>
        <div className="flex min-w-0 flex-col justify-center gap-1">
          <div className="relative rounded-lg focus-within:ring-2 focus-within:ring-primary/70">
            <svg
              viewBox="0 0 800 204"
              aria-hidden="true"
              preserveAspectRatio="none"
              className="block h-[clamp(9rem,20cqw,15rem)] w-full overflow-visible"
            >
              <defs>
                {colors.map((color, i) => (
                  <linearGradient key={color} id={id + "fill" + i} x1="0" x2="0" y1="0" y2="1">
                    <stop offset="0%" style={{ stopColor: color, stopOpacity: 0.48 }} />
                    <stop offset="100%" style={{ stopColor: color, stopOpacity: 0.035 }} />
                  </linearGradient>
                ))}
              </defs>
              {Array.from({ length: 9 }, (_, i) => (
                <path
                  key={i}
                  d={`M${24 + i * 94} 6 v183`}
                  stroke="currentColor"
                  strokeOpacity=".09"
                  strokeDasharray="2 5"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {profiles.map(({ base, line, heights }, i) => (
                <g key={base}>
                  <path
                    d={`M24 ${base} H776`}
                    stroke="currentColor"
                    strokeOpacity=".12"
                    vectorEffect="non-scaling-stroke"
                  />
                  <path d={line + " L776 " + base + " H24 Z"} fill={`url(#${id}fill${i})`} />
                  {[0.25, 0.5, 0.75].map((scale) => (
                    <path
                      key={scale}
                      d={line}
                      transform={`translate(0 ${base * (1 - scale)}) scale(1 ${scale})`}
                      stroke={colors[i]}
                      strokeOpacity=".23"
                      fill="none"
                      strokeWidth=".65"
                      vectorEffect="non-scaling-stroke"
                    />
                  ))}
                  <path
                    d={line}
                    stroke={colors[i]}
                    fill="none"
                    strokeLinejoin="round"
                    strokeWidth="1.7"
                    vectorEffect="non-scaling-stroke"
                  />
                  <path
                    d={`M${x(index, days.length)} ${heights[index]} v0.01`}
                    strokeLinecap="round"
                    strokeWidth="7"
                    stroke={colors[i]}
                    vectorEffect="non-scaling-stroke"
                  />
                </g>
              ))}
              {inspecting && (
                <path
                  d={`M${x(index, days.length)} 6 V194`}
                  stroke="currentColor"
                  strokeOpacity=".4"
                  vectorEffect="non-scaling-stroke"
                />
              )}
            </svg>
            {/* Keep the daily readout away from the cursor without moving the
                axes. The slider announces the same values to screen readers. */}
            {inspecting && (
              <div
                aria-hidden="true"
                className={`pointer-events-none absolute top-1/2 max-w-full -translate-y-1/2 rounded-lg border border-border-subtle bg-popover/95 px-3 py-2 text-2xs text-popover-foreground shadow-md tabular-nums ${index < days.length / 2 ? "right-0" : "left-0"}`}
              >
                <time className="font-semibold" dateTime={selected.day}>
                  {selected.day}
                </time>
                {labels.map((label, i) => (
                  <div key={label} className="mt-1 flex items-center gap-1.5">
                    <span
                      className="size-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: colors[i] }}
                    />
                    <span className="text-muted-foreground">{label}</span>
                    <span className="ml-auto pl-2 font-medium">{daily[i]}</span>
                  </div>
                ))}
              </div>
            )}
            {/* A real slider provides focus, touch and keyboard scrubbing. Select by
                server day so midnight cannot silently move a pinned inspection. */}
            <input
              ref={cursor}
              type="range"
              min={0}
              max={days.length - 1}
              value={index}
              aria-label={title}
              aria-valuetext={[
                selected.day,
                ...labels.map((label, i) => label + " " + daily[i]),
              ].join(", ")}
              onFocus={() => setInspecting(true)}
              onBlur={() => setInspecting(false)}
              onPointerDown={() => setInspecting(true)}
              onPointerLeave={(e) => {
                if (e.pointerType === "mouse") setInspecting(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape" && inspecting) {
                  e.stopPropagation();
                  setInspecting(false);
                }
              }}
              onChange={(e) => {
                setInspecting(true);
                setDay(days[e.currentTarget.valueAsNumber]?.day ?? null);
              }}
              onPointerMove={(e) => {
                if (e.pointerType !== "mouse") return;
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width <= 0) return;
                const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                setInspecting(true);
                setDay(days[Math.round(ratio * (days.length - 1))]!.day);
              }}
              className="absolute inset-y-0 left-[3%] h-full w-[94%] cursor-crosshair opacity-0"
            />
          </div>
          <div className="flex items-center justify-between gap-2 text-2xs tabular-nums text-muted-foreground">
            <span>{days[0]!.day}</span>
            <button
              className="focus-ring rounded px-1 hover:text-foreground"
              type="button"
              onClick={() => {
                setDay(null);
                cursor.current?.focus({ preventScroll: true });
              }}
            >
              {uiText("Today", undefined, undefined, locale)}
            </button>
          </div>
          <p className="text-center text-2xs text-muted-foreground">
            {range === "all"
              ? uiText(
                  "The chart shows the last 90 days. Each line is scaled to its own peak.",
                  undefined,
                  undefined,
                  locale,
                )
              : uiText("Each line is scaled to its own peak.", undefined, undefined, locale)}
          </p>
        </div>
      </div>
    </figure>
  );
});
