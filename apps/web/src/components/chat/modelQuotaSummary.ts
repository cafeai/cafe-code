import type { ServerProvider } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import {
  deriveCodexRateLimitBuckets,
  deriveProviderRateLimitWindow,
} from "@cafecode/shared/threadResourceUsage";
import {
  CLAUDE_QUOTA_STALE_AFTER_MS,
  formatClaudeSessionQuota,
} from "../../lib/claudeSessionQuota";
import {
  formatCreditValue,
  formatPercentage,
  formatShortDuration,
  shouldSurfaceProviderAccountRateLimits,
} from "../../lib/codexRateLimits";
import { formatQuotaObservedTime, formatQuotaResetTime } from "../../lib/quotaResetTime";
import type { ProviderQuotaState } from "./useProviderQuota";

interface Allowance {
  readonly label: string;
  readonly value: string;
  readonly remainingPercent: number | null;
  readonly reset: string | null;
  readonly stale: boolean;
}

function moreLimiting(current: Allowance | null, next: Allowance): Allowance {
  // A passed reset is historical, even when the provider still reports zero.
  // Prefer a current window, then the lowest measured percentage left. Never
  // compare a cash balance with a percentage or assume a refill.
  if (!current || current.remainingPercent === null) return next;
  if (current.stale !== next.stale) return current.stale ? next : current;
  return next.remainingPercent !== null && next.remainingPercent < current.remainingPercent
    ? next
    : current;
}

/** One account or explicitly matched group. A provider label, a model's
 * normalModelSlug alias, and equal balances are not quota identities. */
function matchesWindow(
  driver: ServerProvider["driver"],
  id: string,
  model: string,
  exactBucket: boolean,
) {
  if (driver === "gemini") {
    if (model.startsWith("gemini-")) return id === "gemini-5h" || id === "gemini-weekly";
    if (model.startsWith("claude-") || model.startsWith("gpt-"))
      return id === "3p-5h" || id === "3p-weekly";
    return false;
  }
  if (driver === "codex") return exactBucket ? id === model : id === "codex";
  return true;
}

/** Only format observations for the highlighted account. This intentionally
 * does not choose a model, authorize a request, or refresh a provider. */
export function modelQuotaSummary(
  provider: Pick<ServerProvider, "enabled" | "driver" | "auth" | "accountRateLimits">,
  model: string,
  session: ProviderQuotaState | undefined,
  options: { connected: boolean; now: number; locale?: string; timeZone?: string },
) {
  if (!provider.enabled || !shouldSurfaceProviderAccountRateLimits(provider)) return null;
  const { now, connected } = options;
  const claude = provider.driver === "claudeAgent";
  const limits = provider.accountRateLimits;
  const report = session?.report;
  const received = Date.parse((claude ? report?.observedAt : limits?.checkedAt) ?? "");
  const historical =
    !connected ||
    !Number.isFinite(received) ||
    received > now ||
    now - received >= CLAUDE_QUOTA_STALE_AFTER_MS;
  // The displayed account can remain highlighted past a reset or across a
  // local date change. Tell the view exactly when to reevaluate this reading.
  const midnight = new Date(now);
  let nextUpdate = midnight.setHours(24, 0, 0, 0);
  const considerUpdate = (deadline: number) => {
    if (deadline > now && deadline < nextUpdate) nextUpdate = deadline;
  };
  considerUpdate(received + CLAUDE_QUOTA_STALE_AFTER_MS);
  let selected: Allowance | null = null;
  if (claude) {
    // The picker has no native chat binding. Reject passive reports even
    // when an older server offers one for a different chat on this account.
    if (!report || report.source !== "claude-cli") return null;
    const account = formatClaudeSessionQuota(report, {
      ...options,
      selectedModel: model,
      stale: historical || session?.stale === true,
    });
    for (const meter of report.meters ?? []) {
      if (meter.resetsAt) considerUpdate(Date.parse(meter.resetsAt));
    }
    for (const meter of account.meters ?? []) selected = moreLimiting(selected, meter);
  } else if (limits) {
    const buckets = deriveCodexRateLimitBuckets(limits);
    const exact = buckets.some(({ id }) => id === model);
    for (const { id, snapshot } of buckets) {
      if (!matchesWindow(provider.driver, id, model, exact)) continue;
      for (const key of ["primary", "secondary"] as const) {
        const window = deriveProviderRateLimitWindow(snapshot[key]);
        if (!window || window.remainingPercent === null) continue;
        const resetAt = window.resetsAt === null ? null : window.resetsAt * 1000;
        if (resetAt !== null) considerUpdate(resetAt);
        const expired = resetAt !== null && resetAt <= now;
        const reset = resetAt === null ? null : formatQuotaResetTime(resetAt, options);
        selected = moreLimiting(selected, {
          label:
            formatShortDuration(window.windowDurationMins) ??
            (key === "primary" ? uiText("Primary") : uiText("Secondary")),
          value: uiText("{percent} left", { percent: formatPercentage(window.remainingPercent) }),
          remainingPercent: window.remainingPercent,
          reset: reset
            ? uiText("{expired, select, yes {Reset passed} other {Resets}}: {time}", {
                expired: expired ? "yes" : "no",
                time: reset,
              })
            : null,
          stale: historical || limits.stale === true || expired,
        });
      }
      if (!selected && snapshot.credits) {
        selected = {
          label: uiText("Credits"),
          value: formatCreditValue(snapshot.credits, true),
          remainingPercent: null,
          reset: null,
          stale: historical || limits.stale === true,
        };
      }
    }
  }
  if (!selected) return null;
  const time = formatQuotaObservedTime(received, options);
  const asOf = !time
    ? uiText("As of unknown time")
    : selected.stale
      ? uiText("As of {time} (out of date)", { time })
      : uiText("As of {time}", { time });
  return { ...selected, asOf, nextUpdate };
}
