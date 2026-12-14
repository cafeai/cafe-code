import { describe, expect, it } from "vitest";
import type {
  ProviderSessionQuotaReport,
  ServerProviderAccountRateLimits,
} from "@cafecode/contracts";
import { CLAUDE_QUOTA_STALE_AFTER_MS } from "../lib/claudeSessionQuota";
import { quotaWarningDeadline } from "./quotaWarning";

const observedAt = "2026-12-13T00:00:00.000Z";
const now = Date.parse(observedAt);
const expires = now + CLAUDE_QUOTA_STALE_AFTER_MS;
const reset = now + 60_000;
const account: ServerProviderAccountRateLimits = {
  checkedAt: observedAt,
  rateLimits: { primary: { usedPercent: 90 } },
};
const report: ProviderSessionQuotaReport = {
  source: "claude-cli",
  observedAt,
  meters: [
    {
      kind: "weekly_scoped",
      group: "weekly",
      modelLabel: "Fable",
      usedPercent: 95,
      resetsAt: new Date(reset).toISOString(),
      severity: "unknown",
      isActive: false,
    },
  ],
};
const input = { connected: true, rateLimits: account };

describe("visual quota warning", () => {
  it("uses real allowance percentages and excludes reset-only, credit and spend metadata", () => {
    expect(quotaWarningDeadline(input, now)).toBe(expires);
    const rateLimits = {
      checkedAt: observedAt,
      rateLimits: {
        primary: { usedPercent: 89.99 },
        secondary: { resetsAt: reset / 1000 },
        credits: { hasCredits: true, unlimited: true },
        individualLimit: {
          limit: "unlimited",
          used: "0",
          remainingPercent: 0,
          resetsAt: reset / 1000,
        },
      },
    };
    expect(quotaWarningDeadline({ ...input, rateLimits }, now)).toBeNull();
    expect(quotaWarningDeadline({ connected: true }, now)).toBeNull();
  });

  it("respects bucket replacement, reset seconds, receipt age and transport state", () => {
    const rateLimits = {
      ...account,
      rateLimitsByLimitId: {
        codex: { primary: { usedPercent: 20 } },
        another: { secondary: { usedPercent: 100, resetsAt: reset / 1000 } },
      },
    };
    expect(quotaWarningDeadline({ ...input, rateLimits }, now)).toBe(reset);
    expect(quotaWarningDeadline({ ...input, rateLimits }, reset)).toBeNull();
    expect(quotaWarningDeadline(input, expires)).toBeNull();
    expect(quotaWarningDeadline(input, now - 1)).toBeNull();
    expect(quotaWarningDeadline({ ...input, connected: false }, now)).toBeNull();
    expect(
      quotaWarningDeadline({ ...input, rateLimits: { ...account, stale: true } }, now),
    ).toBeNull();
  });

  it("respects native Antigravity groups and withdraws a historical reading", () => {
    const gemini = {
      connected: true,
      antigravity: true,
      selectedModel: "gemini-4-carbon",
      rateLimits: {
        checkedAt: observedAt,
        rateLimits: { limitId: "gemini-5h", primary: { usedPercent: 30, resetsAt: reset / 1000 } },
        rateLimitsByLimitId: { "3p-weekly": { secondary: { usedPercent: 95 } } },
      },
    };
    expect(quotaWarningDeadline(gemini, now)).toBeNull();
    const opus = { ...gemini, selectedModel: "claude-opus-5-5" };
    expect(quotaWarningDeadline(opus, now)).toBe(reset);
    expect(quotaWarningDeadline(opus, reset)).toBeNull();
    expect(quotaWarningDeadline({ ...gemini, selectedModel: "unknown" }, now)).toBeNull();
  });

  it("matches the selected Claude meter and suppresses unscoped legacy readings", () => {
    const claude = {
      ...input,
      selectedModel: "claude-fable-5-2",
      sessionQuota: { status: "available" as const, report },
    };
    expect(quotaWarningDeadline(claude, now)).toBe(reset);
    expect(quotaWarningDeadline(claude, reset)).toBeNull();
    expect(quotaWarningDeadline({ ...claude, selectedModel: "claude-opus-5-5" }, now)).toBeNull();
    for (const status of ["offline", "loading", "unavailable"] as const)
      expect(quotaWarningDeadline({ ...claude, sessionQuota: { status, report } }, now)).toBeNull();
    expect(
      quotaWarningDeadline(
        { ...claude, sessionQuota: { ...claude.sessionQuota, stale: true } },
        now,
      ),
    ).toBeNull();
  });
});
