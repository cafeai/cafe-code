import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { UiMessage } from "~/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import type { UsageStatsSnapshot, UsageStatsGetResult } from "@cafecode/contracts";

import { formatQuotaObservedTime } from "~/lib/quotaResetTime";
import { useWorkspaceEnvironmentId } from "~/environments/workspace";
import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { AtriumActivity } from "../atrium/AtriumActivity";
import { ActivityHeatmap } from "../stats/ActivityHeatmap";
import { type UsageLiveSource, useUsageStatsDetail } from "../stats/usageStatsDetailResource";
import { getUsageRangeBounds, selectUsageRange, type UsageRangeKey } from "../stats/usageRange";
import { UsageRangeSelector } from "../stats/UsageRangeSelector";
import { InfoTip } from "../ui/info-tip";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { UsageCostContent, UsageKpiCard } from "./UsageCostSection";
import { formatGeneratingTime } from "./usageStatsPresentation";

/** Combine a selected range with the latest server observation of today's time. */
function useLiveTotals(
  snapshot: UsageStatsSnapshot | null,
  live: UsageStatsSnapshot | null,
  range: UsageRangeKey,
  source: UsageLiveSource | null,
) {
  const displayedSource = useRef(source);
  const displayedTimeFloor = useRef({ scope: "", value: 0 });
  const displayedTodayFloor = useRef({ day: "", value: 0 });

  if (snapshot === null) {
    return null;
  }
  // Time is monotonic only within one ledger. A re-paired server may
  // legitimately start below the previous reading for the same calendar day.
  if (displayedSource.current !== source) {
    displayedSource.current = source;
    displayedTimeFloor.current = { scope: "", value: 0 };
    displayedTodayFloor.current = { day: "", value: 0 };
  }
  // Counts and attribution must come from one detailed response. The fast
  // stream has no model/day ledger, so using its token counts would mix newer
  // aggregate totals with older costs. A newer live event can update today's
  // generating time and active status independently of those counts.
  const activity = live !== null && live.asOfMs > snapshot.asOfMs ? live : snapshot;
  const scope = `${range}:${snapshot.today.day}`;
  if (displayedTimeFloor.current.scope !== scope) {
    // A previous period's monotonic floor must never prevent a shorter range
    // (or the new calendar day) from displaying its smaller true total.
    displayedTimeFloor.current = { scope, value: 0 };
  }
  // Activity is lifetime history, not part of the reporting-period selector.
  // Its current-day projection must therefore keep an independent floor when
  // the user switches ranges, while still resetting at the server's midnight.
  if (displayedTodayFloor.current.day !== snapshot.today.day) {
    displayedTodayFloor.current = { day: snapshot.today.day, value: 0 };
  }
  // The server already includes time from active turns in each observation.
  // Add only the change to the current day already included in the range.
  // At midnight the new day's activity waits for the detailed calendar anchor.
  const observedMs =
    activity.today.day === snapshot.today.day
      ? Math.max(0, activity.today.generatingMs - snapshot.today.generatingMs)
      : 0;
  const todayGeneratingMs = Math.max(
    displayedTodayFloor.current.value,
    snapshot.today.generatingMs + observedMs,
  );
  displayedTodayFloor.current.value = todayGeneratingMs;
  const generatingMs = Math.max(
    displayedTimeFloor.current.value,
    snapshot.totals.generatingMs + observedMs,
  );
  displayedTimeFloor.current.value = generatingMs;
  return {
    userMessages: snapshot.totals.userMessages,
    generatingMs,
    todayGeneratingMs,
    activeSessionCount: activity.activeSessionCount,
    collectionEnabled: activity.collectionEnabled,
  };
}

/** Matches the dashboard's other KPI values (UsageCostSection KPI_VALUE_CLASS). */
const TIME_VALUE_CLASS =
  "max-w-full break-words text-xl font-semibold leading-tight tracking-tight tabular-nums text-foreground [overflow-wrap:anywhere] @min-[40rem]/usage-cost:text-2xl";

export function UsageStatsPanel() {
  const detail = useUsageStatsDetail(true);
  const environmentId = useWorkspaceEnvironmentId();
  return (
    <UsageDashboard
      key={environmentId}
      initial={detail.data}
      source={detail.source}
      stale={detail.phase === "stale"}
      loadError={detail.phase === "error" && detail.data === null}
    />
  );
}

function CollectionPreference() {
  const uiLocale = useUiLocale();
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsSection>
      <SettingsRow
        searchId="usage.collect"
        title={
          <span className="inline-flex items-center gap-1.5">
            <UiMessage
              message={"Collect usage statistics<slot1></slot1>"}
              slots={{
                slot1: (
                  <InfoTip label={uiText("About usage statistics", undefined, undefined, uiLocale)}>
                    {uiText(
                      "Tracks tokens, chats and generating time across Cafe Code. Turning it off pauses the counters without clearing them.",
                      undefined,
                      undefined,
                      uiLocale,
                    )}
                  </InfoTip>
                ),
              }}
            />
          </span>
        }
        description={uiText("Stays on this computer.", undefined, undefined, uiLocale)}
        control={
          <Switch
            checked={settings.usageStatsEnabled}
            onCheckedChange={(checked) => {
              updateSettings({ usageStatsEnabled: Boolean(checked) });
            }}
            aria-label={uiText("Collect usage statistics", undefined, undefined, uiLocale)}
          />
        }
      />
    </SettingsSection>
  );
}

/** Both surfaces consume the same range, attribution, cost, model-time
 * coverage and lifetime calendar. Only Settings owns collection preferences.
 * Atrium already holds a five-second detail subscription for its header. */
export function UsageDashboard({
  initial,
  source = null,
  stale = false,
  loadError = false,
  atrium = false,
}: {
  initial: UsageStatsGetResult | null;
  source?: UsageLiveSource | null;
  stale?: boolean;
  loadError?: boolean;
  atrium?: boolean;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const [range, setRange] = useState<UsageRangeKey>("30");
  const selected = useMemo(
    () => (initial === null ? null : uiPresentation.selectUsageRange(initial, range)),
    [initial, range, uiPresentation],
  );
  const activityBounds = useMemo(
    () => (initial === null ? undefined : uiPresentation.getUsageRangeBounds(initial, "all")),
    [initial, uiPresentation],
  );
  const [snapshot, setSnapshot] = useState<{
    source: UsageLiveSource;
    event: UsageStatsSnapshot;
  } | null>(null);

  useEffect(() => {
    // The detail resource rebinds the stream on a connection replacement.
    // Never combine a fresh ledger with an old observation, even for one render.
    // Atrium uses the same identity for its time floors, without the 10 Hz stream.
    if (atrium) return;
    setSnapshot(null);
    if (!source) return;
    let cancelled = false;
    const unsubscribe = source((event) => {
      if (!cancelled) {
        setSnapshot((current) =>
          current?.source === source && current.event.asOfMs > event.asOfMs
            ? current
            : { source, event },
        );
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [source, atrium]);

  const live = snapshot && snapshot.source === source ? snapshot.event : null;
  const totals = useLiveTotals(selected, live, range, source);
  const observedTime =
    stale && initial ? formatQuotaObservedTime(initial.asOfMs, { locale: uiLocale }) : null;
  const generating = (totals?.activeSessionCount ?? 0) > 0 && (totals?.collectionEnabled ?? false);
  // One delayed flag for the Activity placeholder: nothing appears for fast
  // loads, and once shown the skeleton stays briefly so it never flashes. The
  // dashboard above owns its own matching placeholder.
  const showSkeleton = useDelayedFlag(initial === null && !loadError);

  const generatingIndicator = generating ? (
    <span className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
      <span className="relative flex size-2">
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-status-running/60 motion-reduce:hidden" />
        <span className="relative inline-flex size-2 rounded-full bg-status-running" />
      </span>
      {totals && totals.activeSessionCount > 1
        ? uiText(
            "{value0} chats generating",
            { value0: totals.activeSessionCount },
            undefined,
            uiLocale,
          )
        : uiText("Generating", undefined, undefined, uiLocale)}
    </span>
  ) : null;

  // Time combines the detailed response with the live stream (useLiveTotals),
  // so the page owns this card and hands it to the shared dashboard.
  const timeCard = totals ? (
    <UsageKpiCard
      label={uiText("Time generating", undefined, undefined, uiLocale)}
      value={
        <div className={TIME_VALUE_CLASS} data-usage-overview="time">
          {uiPresentation.formatGeneratingTime(totals.generatingMs)}
        </div>
      }
      sub={
        <span data-usage-overview="chats">
          {uiText(
            "{count, plural, one {# message sent} other {# messages sent}}",
            { count: totals.userMessages },
            undefined,
            uiLocale,
          )}
        </span>
      }
    />
  ) : null;

  const actions = loadError ? null : (
    <div className="flex flex-wrap items-center justify-end gap-3">
      {stale ? (
        <span className="text-2xs text-muted-foreground" role="status">
          {observedTime
            ? uiText("As of {time} (out of date)", { time: observedTime }, undefined, uiLocale)
            : uiText("As of unknown time", undefined, undefined, uiLocale)}
        </span>
      ) : (
        generatingIndicator
      )}
      <UsageRangeSelector value={range} onChange={setRange} />
    </div>
  );
  const report = (
    <>
      {loadError ? (
        // Without a first response there is nothing to chart; this is the one
        // place that says so.
        <SettingsSection>
          <p className="px-4 py-8 text-center text-xs text-muted-foreground">
            {uiText(
              "Usage is unavailable right now. Reconnect to the server and try again.",
              undefined,
              undefined,
              uiLocale,
            )}
          </p>
        </SettingsSection>
      ) : (
        <UsageCostContent
          usage={selected}
          alreadySelected
          range={range}
          layout="settings"
          timeCard={timeCard}
        />
      )}

      {/* Activity is lifetime history: it ignores the date range above and
          stays fully visible on this page. */}
      {loadError ? null : (
        <SettingsSection
          searchId="usage.activity"
          title={uiText("Activity", undefined, undefined, uiLocale)}
        >
          <div className="px-4 py-4 sm:px-5">
            {initial && !showSkeleton ? (
              <ActivityHeatmap
                days={initial.days}
                bounds={activityBounds}
                layout="responsive"
                today={
                  totals ? { ...initial.today, generatingMs: totals.todayGeneratingMs } : undefined
                }
              />
            ) : (
              <Skeleton
                aria-hidden="true"
                className={cn("h-36 w-full", !showSkeleton && "invisible")}
              />
            )}
          </div>
        </SettingsSection>
      )}
    </>
  );
  if (atrium) {
    return (
      <div className="@container/usage-page min-w-0 space-y-5 p-3 sm:p-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-semibold tracking-tight">
            {uiText("Usage · all chats", undefined, undefined, uiLocale)}
          </h2>
          {actions}
        </header>
        {selected && <AtriumActivity key={range} usage={selected} range={range} />}
        {report}
      </div>
    );
  }
  return (
    <SettingsPageContainer
      width="wide"
      title={uiText("Usage", undefined, undefined, uiLocale)}
      className="@container/usage-page min-w-0"
      actions={actions}
    >
      {report}
      <CollectionPreference />
    </SettingsPageContainer>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = { formatGeneratingTime, getUsageRangeBounds, selectUsageRange };
