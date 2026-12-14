import { uiText } from "@cafecode/shared/i18n";

import { formatQuotaResetTime } from "./quotaResetTime";
import type {
  ServerProvider,
  ServerProviderAccountRateLimitSnapshot,
  ServerProviderAccountRateLimits,
} from "@cafecode/contracts";
import {
  deriveAvailableRateLimitResetCount,
  deriveCodexRateLimitBuckets,
  deriveProviderRateLimitWindow,
  type ProviderRateLimitWindowUsage,
} from "@cafecode/shared/threadResourceUsage";

type QuotaProvider = Pick<ServerProvider, "auth" | "driver"> &
  Partial<Pick<ServerProvider, "enabled" | "accountRateLimits">>;

export function shouldSurfaceProviderAccountRateLimits(provider: QuotaProvider | null | undefined) {
  if (provider?.driver === "gemini") return shouldShowAntigravityQuotaStatus(provider);
  return (
    provider?.auth.status === "authenticated" &&
    (provider.driver === "axiom" ||
      provider.driver === "codex" ||
      provider.driver === "claudeAgent" ||
      provider.driver === "grok")
  );
}

export function shouldShowAntigravityQuotaStatus(provider: QuotaProvider | null | undefined) {
  return (
    provider?.driver === "gemini" &&
    provider.enabled === true &&
    (provider.auth.status === "authenticated" ||
      (provider.auth.status === "unknown" && provider.accountRateLimits?.stale === true))
  );
}

export interface CodexRateLimitSummaryLine {
  readonly kind?: "credits";
  readonly label: string;
  readonly value: string;
  readonly text: string;
}

export interface CodexRateLimitWindowSummary extends CodexRateLimitSummaryLine {
  readonly remainingPercent: number;
}

export interface CodexRateLimitSummary {
  readonly primary: CodexRateLimitWindowSummary | null;
  readonly secondary: CodexRateLimitWindowSummary | null;
  readonly primaryReset: string | null;
  readonly secondaryReset: string | null;
  readonly details: readonly CodexRateLimitSummaryLine[];
}

export interface CodexRateLimitBucket {
  readonly id: string;
  readonly label: string;
  readonly snapshot: ServerProviderAccountRateLimitSnapshot;
}

export interface CodexRateLimitBucketSummary extends CodexRateLimitSummary {
  readonly id: string;
  readonly label: string;
}

export interface CodexRateLimitPresentation {
  readonly buckets: readonly CodexRateLimitBucketSummary[];
  readonly resetAvailability: string | null;
  readonly lastReading?: {
    readonly observedAt: string;
    readonly stale: boolean;
    readonly resetTimes: readonly number[];
  };
}

interface FormatOptions {
  readonly locale?: string;
  readonly timeZone?: string;
  readonly compactDetails?: boolean;
  readonly trackQuotaAge?: boolean | undefined;
}

function clampPercentage(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function formatPercentage(value: number): string {
  const rounded = Math.round(clampPercentage(value) * 10) / 10;
  return uiText("{percent}%", {
    percent: Number.isInteger(rounded) ? rounded : rounded.toFixed(1),
  });
}

function formatWindowDuration(minutes: number | null | undefined): string | null {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) {
    return null;
  }

  let remainingMinutes = Math.round(minutes);
  if (remainingMinutes <= 0) {
    return null;
  }

  const parts: Array<string> = [];
  const appendPart = (value: number, unit: "day" | "hour" | "minute") => {
    if (value > 0) {
      parts.push(
        uiText(
          "{unit, select, day {{value, plural, one {# day} other {# days}}} hour {{value, plural, one {# hour} other {# hours}}} other {{value, plural, one {# minute} other {# minutes}}}}",
          { value, unit },
        ),
      );
    }
  };

  const days = Math.floor(remainingMinutes / 1_440);
  remainingMinutes %= 1_440;
  const hours = Math.floor(remainingMinutes / 60);
  const remaining = remainingMinutes % 60;

  appendPart(days, "day");
  appendPart(hours, "hour");
  appendPart(remaining, "minute");

  return parts.join(", ");
}

export function formatShortDuration(minutes: number | null | undefined): string | null {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) {
    return null;
  }
  const rounded = Math.round(minutes);
  if (rounded <= 0) return null;
  const days = Math.floor(rounded / 1_440);
  const hours = Math.floor((rounded % 1_440) / 60);
  const remainder = rounded % 60;
  return [
    days ? uiText("{days}d", { days }) : null,
    hours ? uiText("{hours}h", { hours }) : null,
    remainder ? uiText("{minutes}m", { minutes: remainder }) : null,
  ]
    .filter(Boolean)
    .join(" ");
}

function formatResetTime(epochSeconds: number, options: FormatOptions): string | null {
  // Local date and time without a zone name; see formatQuotaResetTime.
  return formatQuotaResetTime(epochSeconds * 1_000, options);
}

function formatWindowLine(input: {
  readonly label: string;
  readonly durationLabel: string | null;
  readonly window: ProviderRateLimitWindowUsage | null;
}): CodexRateLimitWindowSummary | null {
  // Only render a usage line when we actually have a usage figure. A window with just a
  // reset time (Claude omits utilization unless you're near the limit) is surfaced through
  // its reset line (primaryReset / secondaryReset) instead — no usage line. An absent window
  // is omitted entirely.
  const remainingPercent = input.window?.remainingPercent;
  if (remainingPercent === null || remainingPercent === undefined) {
    return null;
  }
  const label = input.durationLabel
    ? uiText("{label} ({duration})", { label: input.label, duration: input.durationLabel })
    : input.label;
  const value = uiText("{percent} left", { percent: formatPercentage(remainingPercent) });
  return {
    label,
    value,
    text: uiText("{label}: {value}", { label, value }),
    remainingPercent,
  };
}

/** The app-server contract defines the map as the multi-bucket view and the
 * legacy snapshot as a backward-compatible single-bucket view:
 * https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt
 * Match bucket identities, never balances or model names: distinct quotas can
 * report identical usage. The map is authoritative for a represented bucket. */
export function selectCodexRateLimitBuckets(
  rateLimits: ServerProviderAccountRateLimits | null | undefined,
): readonly CodexRateLimitBucket[] {
  return deriveCodexRateLimitBuckets(rateLimits).map((bucket) => ({
    ...bucket,
    label: bucket.label ?? uiText("Account usage"),
  }));
}

export function selectCodexRateLimitSnapshot(
  rateLimits: ServerProviderAccountRateLimits | null | undefined,
): ServerProviderAccountRateLimitSnapshot | null {
  return selectCodexRateLimitBuckets(rateLimits)[0]?.snapshot ?? null;
}

export function formatCodexRateLimitResetAvailability(
  rateLimits: ServerProviderAccountRateLimits | null | undefined,
  compact = false,
): string | null {
  const availableCount = selectCodexAvailableResetCount(rateLimits);
  return availableCount === null
    ? null
    : compact
      ? uiText("Resets: {count}", { count: availableCount })
      : uiText("Usage limit resets available: {count}", { count: availableCount });
}

export function selectCodexAvailableResetCount(
  rateLimits: ServerProviderAccountRateLimits | null | undefined,
): number | null {
  return deriveAvailableRateLimitResetCount(rateLimits);
}

/** Round display-only decimal metadata without converting it to a Number.
 * Arbitrarily large integers and tiny fractions must retain their exact value
 * until rounding to hundredths. Increment the unsigned magnitude at a half,
 * then restore a negative sign only for nonzero output (half away from zero).
 * A nondecimal provider string remains opaque metadata, not a numeric amount. */
function formatCreditBalance(balance: string): string | null {
  const decimal = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))$/u.exec(balance);
  if (!decimal) return null;
  const integer = (decimal[2] ?? "0").replace(/^0+(?=\d)/u, "");
  const fraction = decimal[3] ?? decimal[4] ?? "";
  const hundredths = [...`${integer}${fraction.slice(0, 2).padEnd(2, "0")}`];
  if (fraction.length > 2 && fraction[2]! >= "5") {
    let index = hundredths.length - 1;
    while (index >= 0 && hundredths[index] === "9") {
      hundredths[index] = "0";
      index -= 1;
    }
    if (index < 0) hundredths.unshift("1");
    else hundredths[index] = String.fromCharCode(hundredths[index]!.charCodeAt(0) + 1);
  }
  const digits = hundredths.join("");
  const whole = digits.slice(0, -2);
  const remainder = digits.slice(-2).replace(/0+$/u, "");
  const sign = decimal[1] === "-" && (whole !== "0" || remainder !== "") ? "-" : "";
  // Group only the rounded integer, without floating-point conversion. Chunk
  // once in linear time even for unusually long provider-supplied decimals.
  const groups: string[] = [];
  for (let end = whole.length; end > 0; end -= 3) {
    groups.push(whole.slice(Math.max(0, end - 3), end));
  }
  return `${sign}${groups.toReversed().join(",")}${remainder ? `.${remainder}` : ""}`;
}

function formatUsdCreditBalance(
  balance: string,
): { readonly display: string; readonly zero: boolean } | null {
  if (balance === "<$0.01") {
    return { display: "<$0.01", zero: false };
  }
  const usd = /^([+-]?)\$(0|[1-9]\d*)(?:\.(\d{2}))?$/u.exec(balance);
  if (!usd) return null;
  const whole = usd[2]!;
  const cents = usd[3];
  const zero = whole === "0" && (cents === undefined || cents === "00");
  const sign = usd[1] === "-" && !zero ? "-" : "";
  const groups: string[] = [];
  for (let end = whole.length; end > 0; end -= 3) {
    groups.push(whole.slice(Math.max(0, end - 3), end));
  }
  return {
    display: `${sign}$${groups.toReversed().join(",")}${cents !== undefined ? `.${cents}` : ""}`,
    zero,
  };
}

export function formatCreditValue(
  credits: NonNullable<ServerProviderAccountRateLimitSnapshot["credits"]>,
  compact = false,
): string {
  const balance = credits.balance?.trim();
  const usd = balance ? formatUsdCreditBalance(balance) : null;
  const rounded = !usd && balance ? formatCreditBalance(balance) : null;
  const displayBalance = usd?.display ?? rounded ?? balance;
  if (credits.unlimited)
    return displayBalance
      ? uiText("Unlimited (balance: {balance})", { balance: displayBalance })
      : uiText("Unlimited");
  if (!balance)
    return credits.hasCredits
      ? uiText("Available (balance not reported)")
      : uiText("None available");

  // Amounts are provider decimal strings, not floating-point numbers or
  // currency (except explicit USD credit balances like "$13.07"). Availability
  // uses the original unrounded value, never its display projection: a tiny
  // nonzero amount that rounds to zero must not override hasCredits=false. A
  // genuinely reported decimal zero is safe to describe as zero available; all
  // other amounts require the provider flag.
  const zero = usd ? usd.zero : /^[+-]?(?:0+(?:\.0*)?|\.0+)$/u.test(balance);
  if ((credits.hasCredits && (usd !== null || rounded !== null)) || zero)
    return compact
      ? (displayBalance ?? balance)
      : uiText("{balance} available", { balance: displayBalance });
  return uiText(
    "{available, select, yes {Available} other {None available}} (balance: {balance})",
    { available: credits.hasCredits ? "yes" : "no", balance: displayBalance },
  );
}

function formatSpendAmount(
  amount: string,
  unit: NonNullable<ServerProviderAccountRateLimitSnapshot["individualLimit"]>["unit"],
): string {
  if (unit !== "usd") return amount;
  // Keep the reported decimal precision, including values beyond floating-point
  // precision. Leave a nondecimal provider label exactly as reported.
  const usd = /^([+-]?)(\d+(?:\.\d+)?)$/u.exec(amount);
  return usd ? `${usd[1]}$${usd[2]}` : amount;
}

function formatSnapshot(
  snapshot: ServerProviderAccountRateLimitSnapshot,
  options: FormatOptions,
): CodexRateLimitSummary | null {
  const primaryWindow = deriveProviderRateLimitWindow(snapshot.primary);
  const secondaryWindow = deriveProviderRateLimitWindow(snapshot.secondary);
  const primary = formatWindowLine({
    label: uiText("Primary window"),
    durationLabel: formatWindowDuration(primaryWindow?.windowDurationMins),
    window: primaryWindow,
  });
  const secondary = formatWindowLine({
    label: uiText("Secondary window"),
    durationLabel: formatWindowDuration(secondaryWindow?.windowDurationMins),
    window: secondaryWindow,
  });
  const primaryResetAt = primaryWindow?.resetsAt ?? null;
  const primaryResetTime = primaryResetAt ? formatResetTime(primaryResetAt, options) : null;
  const primaryResetLabel =
    formatShortDuration(primaryWindow?.windowDurationMins) ?? uiText("Primary");
  const primaryReset = primaryResetTime
    ? uiText("{window} reset: {time}", { window: primaryResetLabel, time: primaryResetTime })
    : null;

  const secondaryResetAt = secondaryWindow?.resetsAt ?? null;
  const secondaryResetTime = secondaryResetAt ? formatResetTime(secondaryResetAt, options) : null;
  const secondaryResetLabel =
    formatShortDuration(secondaryWindow?.windowDurationMins) ?? uiText("Secondary");
  const secondaryReset = secondaryResetTime
    ? uiText("{window} reset: {time}", { window: secondaryResetLabel, time: secondaryResetTime })
    : null;
  const details: CodexRateLimitSummaryLine[] = [];
  const append = (label: string, value: string, kind?: "credits") =>
    details.push({
      ...(kind ? { kind } : {}),
      label,
      value,
      text: uiText("{label}: {value}", { label, value }),
    });
  const credits = snapshot.credits;
  if (credits) {
    append(uiText("Credits"), formatCreditValue(credits, options.compactDetails), "credits");
  }
  const individual = snapshot.individualLimit;
  if (individual) {
    // Codex reports 100% for uncapped budgets for wire compatibility. Only a
    // finite cap has a meaningful remaining percentage.
    const unlimited = individual.limit === "unlimited";
    const remaining =
      !unlimited && Number.isFinite(individual.remainingPercent)
        ? uiText(" ({percent} left)", { percent: formatPercentage(individual.remainingPercent) })
        : "";
    const reset = formatResetTime(individual.resetsAt, options);
    append(
      uiText("Individual spend limit"),
      uiText(
        "{used} used of {limit}{remaining}{resetKnown, select, yes {, resets {reset}} other {}}",
        {
          used: formatSpendAmount(individual.used, individual.unit),
          limit: unlimited
            ? uiText("Unlimited")
            : formatSpendAmount(individual.limit, individual.unit),
          remaining,
          resetKnown: reset ? "yes" : "no",
          reset: reset ?? "",
        },
      ),
    );
  }
  // Only a reached spend control is worth a row; "not reached" is the normal
  // state and restates nothing the usage windows don't already show.
  if (snapshot.spendControlReached === true) {
    append(uiText("Spend control"), uiText("Limit reached"));
  }
  const reason = snapshot.rateLimitReachedType?.trim();
  if (reason) {
    // These values come from Codex's generated RateLimitReachedType. Preserve
    // future identifiers as inert text instead of guessing their billing cause.
    const reasons = new Map([
      ["rate_limit_reached", uiText("Usage limit reached")],
      ["workspace_owner_credits_depleted", uiText("Workspace owner credits depleted")],
      ["workspace_member_credits_depleted", uiText("Workspace member credits depleted")],
      ["workspace_owner_usage_limit_reached", uiText("Workspace owner usage limit reached")],
      ["workspace_member_usage_limit_reached", uiText("Workspace member usage limit reached")],
    ]);
    append(uiText("Limit reached"), reasons.get(reason) ?? reason);
  }

  if (!primary && !secondary && !primaryReset && !secondaryReset && details.length === 0) {
    return null;
  }

  return {
    primary,
    secondary,
    primaryReset,
    secondaryReset,
    details,
  };
}

export function formatCodexRateLimitBuckets(
  rateLimits: ServerProviderAccountRateLimits | null | undefined,
  options: FormatOptions = {},
): readonly CodexRateLimitBucketSummary[] {
  return selectCodexRateLimitBuckets(rateLimits).flatMap(({ id, label, snapshot }) => {
    const summary = formatSnapshot(snapshot, options);
    return summary ? [{ id, label, ...summary }] : [];
  });
}

export function formatCodexRateLimitSummary(
  rateLimits: ServerProviderAccountRateLimits | null | undefined,
  options: FormatOptions = {},
): CodexRateLimitSummary | null {
  return formatCodexRateLimitBuckets(rateLimits, options)[0] ?? null;
}

export function formatCodexRateLimitPresentation(
  rateLimits: ServerProviderAccountRateLimits | null | undefined,
  options: FormatOptions = {},
): CodexRateLimitPresentation | null {
  const buckets = formatCodexRateLimitBuckets(rateLimits, options);
  const resetAvailability = formatCodexRateLimitResetAvailability(
    rateLimits,
    options.compactDetails,
  );
  if (buckets.length === 0 && !resetAvailability) return null;
  if (!options.trackQuotaAge || !rateLimits) return { buckets, resetAvailability };
  const resetTimes = selectCodexRateLimitBuckets(rateLimits).flatMap(({ snapshot }) =>
    [snapshot.primary?.resetsAt, snapshot.secondary?.resetsAt].flatMap((reset) =>
      typeof reset === "number" ? [reset * 1_000] : [],
    ),
  );
  return {
    buckets,
    resetAvailability,
    lastReading: {
      observedAt: rateLimits.checkedAt,
      stale: rateLimits.stale === true,
      resetTimes,
    },
  };
}

export function formatCodexRateLimitInlineText(
  rateLimits: ServerProviderAccountRateLimits | null | undefined,
  options: FormatOptions = {},
): string | null {
  const buckets = formatCodexRateLimitBuckets(rateLimits, options);
  const parts = buckets.map((summary) => {
    const text = [
      summary.primary?.text,
      summary.secondary?.text,
      summary.primaryReset,
      summary.secondaryReset,
      ...summary.details.map((line) => line.text),
    ]
      .filter((part): part is string => Boolean(part))
      .join(" · ");
    return buckets.length > 1 || summary.id !== "codex"
      ? uiText("{label}: {value}", { label: summary.label, value: text })
      : text;
  });
  return parts.length > 0 ? parts.join(" · ") : null;
}
