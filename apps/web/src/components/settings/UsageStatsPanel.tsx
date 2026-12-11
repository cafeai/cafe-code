import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { UiMessage } from "~/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import type { UsageStatsSnapshot } from "@cafecode/contracts";

import { getPrimaryEnvironmentConnection, readEnvironmentConnection } from "~/environments/runtime";
import { useWorkspaceEnvironmentId } from "~/environments/workspace";
import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { ActivityHeatmap } from "../stats/ActivityHeatmap";
import { useUsageStatsDetail } from "../stats/usageStatsDetailResource";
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
) {
  const displayedTimeFloor = useRef({ scope: "", value: 0 });
  const displayedTodayFloor = useRef({ day: "", value: 0 });

  if (snapshot === null) {
    return null;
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
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const environmentId = useWorkspaceEnvironmentId();
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const detail = useUsageStatsDetail(true);
  const initial = detail.data;
  const [range, setRange] = useState<UsageRangeKey>("30");
  const selected = useMemo(
    () => (initial === null ? null : uiPresentation.selectUsageRange(initial, range)),
    [initial, range, uiPresentation],
  );
  const activityBounds = useMemo(
    () => (initial === null ? undefined : uiPresentation.getUsageRangeBounds(initial, "all")),
    [initial, uiPresentation],
  );
  const [snapshot, setSnapshot] = useState<UsageStatsSnapshot | null>(null);
  const loadError = detail.phase === "error" && initial === null;

  useEffect(() => {
    let cancelled = false;
    setSnapshot(null);
    const connection = environmentId
      ? readEnvironmentConnection(environmentId)
      : getPrimaryEnvironmentConnection();
    if (!connection) return;
    const unsubscribe = connection.client.server.subscribeUsageStats((event) => {
      if (!cancelled) {
        setSnapshot((current) =>
          current === null || event.asOfMs >= current.asOfMs ? event : current,
        );
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [environmentId]);

  const totals = useLiveTotals(selected, snapshot, range);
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
            "{count, plural, one {# chat sent} other {# chats sent}}",
            { count: totals.userMessages },
            undefined,
            uiLocale,
          )}
        </span>
      }
    />
  ) : null;

  return (
    // Usage is a dashboard, so it uses the wide page width. Its own container
    // tracks the space left by the sidebar and the user's interface scale.
    <SettingsPageContainer
      width="wide"
      title={uiText("Usage", undefined, undefined, uiLocale)}
      className="@container/usage-page min-w-0"
      actions={
        // Nothing to filter until a response arrives.
        loadError ? null : (
          <div className="flex flex-wrap items-center justify-end gap-3">
            {generatingIndicator}
            <UsageRangeSelector value={range} onChange={setRange} />
          </div>
        )
      }
    >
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
        <UsageCostContent usage={initial} range={range} layout="settings" timeCard={timeCard} />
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

      <SettingsSection>
        <SettingsRow
          searchId="usage.collect"
          title={
            <span className="inline-flex items-center gap-1.5">
              <UiMessage
                message={"Collect usage statistics<slot1></slot1>"}
                slots={{
                  slot1: (
                    <InfoTip
                      label={uiText("About usage statistics", undefined, undefined, uiLocale)}
                    >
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
    </SettingsPageContainer>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = { formatGeneratingTime, getUsageRangeBounds, selectUsageRange };
