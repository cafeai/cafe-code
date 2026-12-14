import type { ServerProviderAccountRateLimits } from "@cafecode/contracts";
import {
  deriveCodexRateLimitBuckets,
  deriveProviderRateLimitWindow,
} from "@cafecode/shared/threadResourceUsage";
import { useMemo, useSyncExternalStore } from "react";

import type { ProviderQuotaState } from "../components/chat/useProviderQuota";
import { CLAUDE_QUOTA_STALE_AFTER_MS, formatClaudeSessionQuota } from "../lib/claudeSessionQuota";

interface QuotaInput {
  readonly connected: boolean;
  readonly rateLimits?: ServerProviderAccountRateLimits | null | undefined;
  readonly sessionQuota?: ProviderQuotaState | undefined;
  readonly selectedModel?: string | null | undefined;
  readonly antigravity?: boolean;
}

// A theme gets one bit about displayed allowance windows. Do not interpret
// context utilization, reset credits, optional spend limits or billing prose.
function low(remaining: number | null) {
  return remaining !== null && remaining >= 0 && remaining <= 10;
}

// Antigravity groups the native and third-party models independently. The
// account view shows both groups. Never alert the current chat about the
// other group's allowance or infer the group from a localized display name.
function matchesAntigravityGroup(id: string, model: string | null | undefined) {
  if (model?.startsWith("gemini-")) return id === "gemini-5h" || id === "gemini-weekly";
  if (model?.startsWith("claude-") || model?.startsWith("gpt-"))
    return id === "3p-5h" || id === "3p-weekly";
  return false;
}

/** Null means no current warning. Otherwise return the next time we must
 * re-evaluate it, never an estimate of how much quota a reset will restore. */
export function quotaWarningDeadline(input: QuotaInput, now: number): number | null {
  const { connected, rateLimits, sessionQuota, selectedModel, antigravity } = input;
  if (!connected) return null;
  // A scoped Claude report supersedes any unbound account snapshot, even
  // while loading or unavailable. Preserve exactly the quota UI's selection
  // of general vs model-specific weekly rows and per-row expiry checks.
  if (sessionQuota) {
    const { report } = sessionQuota;
    if (sessionQuota.status !== "available" || sessionQuota.stale || !report?.meters) return null;
    if (!report.meters.some((meter) => low(100 - meter.usedPercent))) return null;
    const { meters } = formatClaudeSessionQuota(report, { selectedModel, now });
    if (!meters?.some((meter) => !meter.stale && low(meter.remainingPercent))) return null;
    let next = Date.parse(report.observedAt) + CLAUDE_QUOTA_STALE_AFTER_MS;
    for (const meter of report.meters) {
      if (meter.resetsAt === null) continue;
      const reset = Date.parse(meter.resetsAt);
      if (reset > now) next = Math.min(next, reset);
    }
    return next;
  }

  if (!rateLimits || rateLimits.stale) return null;
  const received = Date.parse(rateLimits.checkedAt);
  const expires = received + CLAUDE_QUOTA_STALE_AFTER_MS;
  if (!Number.isFinite(received) || now < received || now >= expires) return null;

  let next = expires;
  let warning = false;
  for (const { id, snapshot } of deriveCodexRateLimitBuckets(rateLimits)) {
    for (const value of [snapshot.primary, snapshot.secondary]) {
      const window = deriveProviderRateLimitWindow(value);
      if (!window) continue;
      if (window.resetsAt !== null) {
        const reset = window.resetsAt * 1000;
        // Antigravity marks the entire last reading historical once any of
        // its reset times passes. Other providers have independent windows.
        if (reset <= now) {
          if (antigravity) return null;
          continue;
        }
        next = Math.min(next, reset);
      }
      if (
        low(window.remainingPercent) &&
        (!antigravity || matchesAntigravityGroup(id, selectedModel))
      )
        warning = true;
    }
  }
  return warning ? next : null;
}

// Read the clock as an external store. The deadline can move to a second
// window after a reset even if the warning itself stays true. Each visible
// warning owns at most one timer, and replacing the scope retires that timer.
function warningClock(input: QuotaInput) {
  const snapshot = () => quotaWarningDeadline(input, Date.now()) !== null;
  function subscribe(notify: () => void) {
    let timer: number | undefined;
    function schedule() {
      const now = Date.now();
      const deadline = quotaWarningDeadline(input, now);
      if (deadline === null) return;
      timer = window.setTimeout(
        () => {
          schedule();
          notify();
        },
        Math.max(1, deadline - now),
      );
    }
    schedule();
    return () => window.clearTimeout(timer);
  }
  return { subscribe, snapshot };
}

const noWarning = () => false;

/** Use the visible surface's observations without starting a provider read. */
export function useQuotaWarning({
  connected,
  rateLimits,
  sessionQuota,
  selectedModel,
  antigravity = false,
}: QuotaInput): boolean {
  const clock = useMemo(
    () => warningClock({ connected, rateLimits, sessionQuota, selectedModel, antigravity }),
    [connected, rateLimits, sessionQuota, selectedModel, antigravity],
  );
  return useSyncExternalStore(clock.subscribe, clock.snapshot, noWarning);
}
