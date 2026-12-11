import { useUiLocale } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import type { CodexRateLimitPresentation } from "../lib/codexRateLimits";
import { formatQuotaObservedTime } from "../lib/quotaResetTime";
import { cn } from "../lib/utils";
import { scrollViewportOnEndKey } from "../lib/viewportKeyboardScroll";
import { CLAUDE_QUOTA_STALE_AFTER_MS, formatClaudeSessionQuota } from "../lib/claudeSessionQuota";
import { useWorkspaceEnvironmentId } from "../environments/workspace";
import { useUiStateStore } from "../uiStateStore";
import type { ProviderQuotaState } from "./chat/useProviderQuota";
import { useGeminiQuotaRefresh, type GeminiQuotaTarget } from "./chat/useGeminiQuotaRefresh";
import type { ClaudeSessionQuotaPresentation } from "../lib/claudeSessionQuota";

type ClaudeQuotaMeter = NonNullable<ClaudeSessionQuotaPresentation["meters"]>[number];
const QUOTA_VERY_STALE_AFTER_MS = 30 * 60_000;
const EMPTY_COLLAPSED_QUOTA_BUCKET_IDS: readonly string[] = [];

function ClaudeQuotaMeterRow({
  meter,
  layout,
}: {
  readonly meter: ClaudeQuotaMeter;
  readonly layout: "compact" | "popover" | "panel" | "settings";
}) {
  const uiLocale = useUiLocale();
  return (
    <section
      aria-label={uiText("{value0} quota", { value0: meter.label }, undefined, uiLocale)}
      className={cn(
        "min-w-0",
        layout === "settings" ? "flex flex-wrap items-baseline gap-x-4 gap-y-1" : "space-y-1",
      )}
      data-claude-quota-meter={meter.id}
    >
      <div
        className={cn(
          "min-w-0 gap-x-3 gap-y-1",
          layout === "settings"
            ? "flex max-w-full flex-wrap items-baseline"
            : "grid grid-cols-[minmax(0,1fr)_auto]",
        )}
      >
        <span>{meter.label}</span>
        <span className="font-medium text-foreground tabular-nums">{meter.value}</span>
      </div>
      {layout === "panel" ? (
        <UsageMeterBar percent={meter.remainingPercent} testId={`claude-${meter.id}`} />
      ) : null}
      {meter.reset ? (
        <p className="min-w-0 max-w-full text-subtle-foreground">{meter.reset}</p>
      ) : null}
    </section>
  );
}

export function UsageMeterBar(props: { readonly percent: number; readonly testId: string }) {
  const normalized = Math.max(0, Math.min(100, props.percent));
  return (
    <div
      aria-hidden="true"
      className="h-1.5 overflow-hidden rounded-full bg-muted/70"
      data-session-rail-usage-bar={props.testId}
    >
      <div
        className="h-full rounded-full bg-primary transition-[width] duration-500 ease-out motion-reduce:transition-none"
        style={{ width: `${normalized}%` }}
      />
    </div>
  );
}

/** One read-only rendering path for settings, composer details and the docked
 * rail. Provider strings remain React text, never markup, links or commands.
 * Additional buckets scroll within every surface; the reset count stays at
 * the bottom outside that scroll region so account-wide availability is clear. */
export function ProviderAccountQuotaDetails(props: {
  readonly presentation?: CodexRateLimitPresentation | null;
  readonly showAntigravityQuotaStatus?: boolean | undefined;
  readonly sessionQuota?: ProviderQuotaState | undefined;
  readonly geminiQuotaTarget?: GeminiQuotaTarget | undefined;
  readonly selectedModel?: string | null | undefined;
  readonly layout?: "compact" | "popover" | "panel" | "settings";
  readonly action?: ReactNode;
}) {
  const uiLocale = useUiLocale();
  const workspaceEnvironmentId = useWorkspaceEnvironmentId();
  const containerRef = useRef<HTMLDivElement>(null);
  useGeminiQuotaRefresh(containerRef, props.geminiQuotaTarget);
  const collapsedQuotaBucketIds = useUiStateStore(
    (state) => state.collapsedQuotaBucketIds ?? EMPTY_COLLAPSED_QUOTA_BUCKET_IDS,
  );
  const setQuotaBucketCollapsed = useUiStateStore((state) => state.setQuotaBucketCollapsed);
  const quotaBucketScopePrefix = props.geminiQuotaTarget
    ? `${props.geminiQuotaTarget.environmentId}:${props.geminiQuotaTarget.instanceId}`
    : workspaceEnvironmentId;

  const presentation = props.presentation;
  const layout = props.layout ?? "compact";
  const report = props.sessionQuota?.report;
  // Scoped Claude status suppresses the legacy unbound event windows.
  const legacy = props.sessionQuota ? null : presentation;
  const now = Date.now();
  const observedAt = report?.observedAt ?? legacy?.lastReading?.observedAt;
  const received = observedAt === undefined ? NaN : Date.parse(observedAt);
  const observedTime = Number.isFinite(received)
    ? formatQuotaObservedTime(received, { locale: uiLocale, now })
    : null;
  const isVeryStale = Number.isFinite(received) && now - received >= QUOTA_VERY_STALE_AFTER_MS;
  const resetTimes = report
    ? (report.meters ?? []).flatMap((meter) => (meter.resetsAt ? [Date.parse(meter.resetsAt)] : []))
    : (legacy?.lastReading?.resetTimes ?? []);
  const stale =
    props.sessionQuota?.stale === true ||
    legacy?.lastReading?.stale === true ||
    (observedAt !== undefined && !Number.isFinite(received)) ||
    now < received ||
    now - received >= CLAUDE_QUOTA_STALE_AFTER_MS ||
    legacy?.lastReading?.resetTimes.some((reset) => reset <= now) === true;
  const nextMidnight = (() => {
    if (observedAt === undefined || !stale || !Number.isFinite(received)) return NaN;
    const midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0);
    return midnight.getTime();
  })();
  const nextDeadline = Math.min(
    ...[
      received + CLAUDE_QUOTA_STALE_AFTER_MS,
      received + QUOTA_VERY_STALE_AFTER_MS,
      nextMidnight,
      ...resetTimes,
    ].filter((deadline) => Number.isFinite(deadline) && deadline > now),
  );
  const [clock, setClock] = useState(0);
  useEffect(() => {
    if (!Number.isFinite(nextDeadline)) return;
    // A display-only deadline, never provider polling. Each reset/receipt age
    // boundary updates all rows together without guessing replenished usage.
    const timer = setTimeout(
      () => setClock((value) => value + 1),
      Math.max(1, Math.min(2_147_483_647, nextDeadline - Date.now() + 1)),
    );
    return () => clearTimeout(timer);
  }, [nextDeadline, clock]);
  const session = report
    ? formatClaudeSessionQuota(report, {
        now,
        selectedModel: props.selectedModel,
        stale: props.sessionQuota?.stale === true,
      })
    : null;
  const inlineCredits =
    (layout === "panel" || layout === "popover") &&
    legacy?.resetAvailability &&
    legacy.buckets.length === 1
      ? legacy.buckets[0]?.details.find((line) => line.kind === "credits")
      : undefined;
  return (
    <div
      ref={containerRef}
      className={cn(
        "flex min-h-0 min-w-0 flex-col gap-1.5 text-xs leading-snug text-muted-foreground [overflow-wrap:anywhere]",
        layout === "popover" && "max-w-[min(28rem,calc(100vw-2rem))]",
      )}
      data-account-quota
      data-account-quota-layout={layout}
    >
      {props.action ? (
        // An ineligible reset action renders no button. Display contents avoids
        // leaving an empty heading row (and flex gap) in that case.
        <div className="contents [&>button]:self-end">{props.action}</div>
      ) : null}
      {observedAt !== undefined && stale ? (
        <p
          data-account-quota-observed={observedAt}
          data-account-quota-stale={isVeryStale ? "very-stale" : "stale"}
        >
          {observedTime === null
            ? uiText("As of unknown time", undefined, undefined, uiLocale)
            : isVeryStale
              ? uiText("As of {time} (out of date)", { time: observedTime }, undefined, uiLocale)
              : uiText("As of {time}", { time: observedTime }, undefined, uiLocale)}
        </p>
      ) : null}
      {props.sessionQuota ? (
        <section
          className="flex min-h-0 min-w-0 flex-col gap-1.5"
          aria-label={uiText("Account usage", undefined, undefined, uiLocale)}
          data-claude-session-quota
        >
          {session ? (
            <>
              <div
                className="focus-ring min-h-0 min-w-0 max-h-[40vh] space-y-2.5 overflow-y-auto rounded-sm"
                data-account-quota-scroll
                tabIndex={0}
                onKeyDown={scrollViewportOnEndKey}
                role="region"
                aria-label={uiText(
                  "Claude reported quota meters and extra usage",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              >
                {session.meters === null ? (
                  <p>
                    {uiText(
                      "Quota meters unavailable in this report.",
                      undefined,
                      undefined,
                      uiLocale,
                    )}
                  </p>
                ) : session.meters.length === 0 ? (
                  <p>
                    {uiText("Claude reported no quota meters.", undefined, undefined, uiLocale)}
                  </p>
                ) : (
                  session.meters.map((meter) => (
                    <ClaudeQuotaMeterRow key={meter.id} meter={meter} layout={layout} />
                  ))
                )}
                {session.extraUsageSummary ? (
                  <dl className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-t border-border/40 pt-2 text-2xs">
                    <dt className="text-subtle-foreground">
                      {uiText("Extra usage", undefined, undefined, uiLocale)}
                    </dt>
                    <dd className="ml-auto text-right tabular-nums">{session.extraUsageSummary}</dd>
                  </dl>
                ) : null}
              </div>
            </>
          ) : (
            <p>
              {props.sessionQuota.status === "loading"
                ? uiText("Loading session report…", undefined, undefined, uiLocale)
                : uiText("Claude limits are unavailable.", undefined, undefined, uiLocale)}
            </p>
          )}
        </section>
      ) : null}
      {!props.sessionQuota && !legacy && props.showAntigravityQuotaStatus ? (
        <p>{uiText("Antigravity quota is unavailable.", undefined, undefined, uiLocale)}</p>
      ) : null}
      {legacy?.buckets.length ? (
        <div
          className="min-h-0 min-w-0 max-h-[40vh] space-y-2.5 overflow-y-auto"
          data-account-quota-scroll
        >
          {(() => {
            const isCollapsible = legacy.buckets.length > 1;
            return legacy.buckets.map((bucket) => {
              const scopedBucketId = quotaBucketScopePrefix
                ? `${quotaBucketScopePrefix}:${bucket.id}`
                : bucket.id;
              const isCollapsed =
                isCollapsible &&
                (collapsedQuotaBucketIds.includes(scopedBucketId) ||
                  collapsedQuotaBucketIds.includes(bucket.id));
              return (
                <section
                  key={bucket.id}
                  aria-label={uiText(
                    "{value0} quota",
                    { value0: bucket.label },
                    undefined,
                    uiLocale,
                  )}
                  data-account-quota-bucket={bucket.id}
                  data-account-quota-bucket-collapsed={isCollapsed ? "true" : "false"}
                  className={cn(
                    "min-w-0 space-y-2",
                    isCollapsible &&
                      "not-first:border-t not-first:border-border-subtle not-first:pt-2.5",
                  )}
                >
                  {isCollapsible ? (
                    <button
                      type="button"
                      className="focus-ring flex w-full min-w-0 items-center gap-1 rounded-sm text-left font-medium text-foreground hover:text-foreground/85"
                      aria-expanded={!isCollapsed}
                      data-account-quota-bucket-toggle={bucket.id}
                      onClick={() => {
                        if (isCollapsed && collapsedQuotaBucketIds.includes(bucket.id)) {
                          setQuotaBucketCollapsed?.(bucket.id, false);
                        }
                        setQuotaBucketCollapsed?.(scopedBucketId, !isCollapsed);
                      }}
                    >
                      {isCollapsed ? (
                        <ChevronRightIcon
                          aria-hidden="true"
                          className="size-3 shrink-0 text-muted-foreground"
                        />
                      ) : (
                        <ChevronDownIcon
                          aria-hidden="true"
                          className="size-3 shrink-0 text-muted-foreground"
                        />
                      )}
                      <span className="min-w-0 [overflow-wrap:anywhere]">{bucket.label}</span>
                    </button>
                  ) : bucket.id !== "codex" || bucket.label !== "codex" ? (
                    <div className="font-medium text-foreground">{bucket.label}</div>
                  ) : null}
                  {!isCollapsed ? (
                    <>
                      {(["primary", "secondary"] as const).map((kind) => {
                        const window = bucket[kind];
                        const reset =
                          kind === "primary" ? bucket.primaryReset : bucket.secondaryReset;
                        if (!window && !reset) return null;
                        return (
                          <div
                            key={kind}
                            className={cn(
                              "min-w-0",
                              // These are one window's related facts, not columns
                              // distributed across the whole card. Size them to their
                              // content and wrap when they no longer fit, so wider
                              // settings pages do not detach usage from its label.
                              layout === "settings"
                                ? "flex flex-wrap items-baseline gap-x-4 gap-y-1"
                                : "space-y-1",
                            )}
                            data-account-quota-window={kind}
                            data-session-rail-rate-limit={layout === "panel" ? kind : undefined}
                          >
                            {window ? (
                              layout === "panel" ? (
                                <>
                                  {/* Same shape as the Claude rows: name and what is
                                      left on one line, then the bar, then the reset. */}
                                  <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3">
                                    <span className="text-muted-foreground">{window.label}</span>
                                    <span className="text-right font-medium text-foreground tabular-nums">
                                      {window.value}
                                    </span>
                                  </div>
                                  <UsageMeterBar
                                    percent={window.remainingPercent}
                                    testId={`${kind}-window`}
                                  />
                                </>
                              ) : (
                                <div
                                  className={
                                    layout === "settings"
                                      ? "flex min-w-0 max-w-full flex-wrap items-baseline gap-x-3 gap-y-1"
                                      : "grid grid-cols-[minmax(0,1fr)_auto] gap-x-3"
                                  }
                                >
                                  <span>{window.label}</span>
                                  <span
                                    className={cn(
                                      "text-right font-medium text-foreground",
                                      layout === "settings" && "shrink-0 whitespace-nowrap",
                                    )}
                                  >
                                    {window.value}
                                  </span>
                                </div>
                              )
                            ) : null}
                            {reset ? (
                              <p
                                className={
                                  layout === "settings"
                                    ? cn("min-w-0 max-w-full", !window && "w-full")
                                    : "text-subtle-foreground"
                                }
                              >
                                {reset}
                              </p>
                            ) : null}
                          </div>
                        );
                      })}
                      {layout === "settings" && bucket.details.length > 0 ? (
                        // Keep provider details together, without making every credit or
                        // spend-status field consume a full row on a wide desktop.
                        <div
                          className="flex min-w-0 flex-wrap gap-x-5 gap-y-1"
                          data-account-quota-metadata
                        >
                          {bucket.details.map((line) => (
                            <p key={line.label} className="min-w-0 max-w-full">
                              {line.text}
                            </p>
                          ))}
                        </div>
                      ) : (
                        bucket.details
                          .filter((line) => line !== inlineCredits)
                          .map((line) => <p key={line.label}>{line.text}</p>)
                      )}
                    </>
                  ) : null}
                </section>
              );
            });
          })()}
        </div>
      ) : null}
      {inlineCredits ? (
        <div
          className="flex min-w-0 shrink-0 flex-wrap items-baseline gap-x-3 gap-y-1"
          data-account-quota-summary
        >
          <p className="min-w-0 max-w-full">{inlineCredits.text}</p>
          <p className="min-w-0 max-w-full">{legacy?.resetAvailability}</p>
        </div>
      ) : legacy?.resetAvailability ? (
        <p className="shrink-0">{legacy.resetAvailability}</p>
      ) : null}
    </div>
  );
}
