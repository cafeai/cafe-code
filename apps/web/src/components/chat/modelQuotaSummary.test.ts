import {
  ProviderDriverKind,
  type ProviderSessionQuotaMeter,
  type ProviderSessionQuotaReport,
} from "@cafecode/contracts";
import { describe, expect, it } from "vitest";
import { modelQuotaSummary } from "./modelQuotaSummary";

const checkedAt = "2026-10-12T01:00:00.000Z";
const now = Date.parse(checkedAt);
const options = { now, connected: true, locale: "en-US", timeZone: "UTC" };
const account = { enabled: true, auth: { status: "authenticated" as const } };
const reset = now / 1000 + 3600;

describe("model picker allowance", () => {
  it("pairs the lowest current window with its own reset and preserves stale readings", () => {
    const provider = {
      ...account,
      driver: ProviderDriverKind.make("codex"),
      accountRateLimits: {
        checkedAt,
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: reset + 3600 },
          secondary: { usedPercent: 95, windowDurationMins: 10080, resetsAt: reset },
        },
        // A label or normal-model alias does not route a distinct allowance.
        rateLimitsByLimitId: { extra: { normalModelSlug: "sol", primary: { usedPercent: 100 } } },
      },
    };
    const summary = modelQuotaSummary(provider, "sol", undefined, options);
    expect(summary).toMatchObject({ label: "7d", value: "5% left", stale: false });
    expect(summary?.reset).toContain("2:00");
    expect(summary?.asOf).toContain("1:00");
    expect(
      modelQuotaSummary(provider, "sol", undefined, { ...options, connected: false }),
    ).toMatchObject({ value: "5% left", stale: true });
    expect(
      modelQuotaSummary(provider, "sol", undefined, { ...options, now: now + 3600000 })?.asOf,
    ).toContain("out of date");
    expect(
      modelQuotaSummary(
        { ...provider, auth: { status: "unauthenticated" } },
        "sol",
        undefined,
        options,
      ),
    ).toBeNull();
  });

  it("requires the enabled, signed-in Muse account and its actual usage windows", () => {
    const provider = {
      ...account,
      driver: ProviderDriverKind.make("muse"),
      accountRateLimits: {
        checkedAt,
        rateLimits: {
          limitId: "muse",
          primary: { usedPercent: 61, windowDurationMins: 300, resetsAt: reset },
          secondary: { usedPercent: 31, windowDurationMins: 10080, resetsAt: reset + 3600 },
        },
      },
    };
    const model = "muse-ember-1.1";
    const read = (snapshot: Parameters<typeof modelQuotaSummary>[0]) =>
      modelQuotaSummary(snapshot, model, undefined, options);
    expect(read(provider)).toMatchObject({ label: "5h", value: "39% left", stale: false });
    expect(read({ ...provider, enabled: false })).toBeNull();
    expect(read({ ...provider, auth: { status: "unknown" } })).toBeNull();
    expect(
      read({
        ...provider,
        accountRateLimits: { checkedAt, rateLimits: { planType: "Studio tier" } },
      }),
    ).toBeNull();
  });

  it("selects Gemini and third-party buckets independently and omits unknown utilization", () => {
    const provider = {
      ...account,
      driver: ProviderDriverKind.make("gemini"),
      accountRateLimits: {
        checkedAt,
        rateLimits: { limitId: "gemini-5h" },
        rateLimitsByLimitId: {
          "gemini-5h": { primary: { usedPercent: 10 }, secondary: { resetsAt: reset } },
          "3p-5h": { primary: { usedPercent: 100 } },
        },
      },
    };
    expect(modelQuotaSummary(provider, "gemini-4-neon", undefined, options)?.remainingPercent).toBe(
      90,
    );
    expect(modelQuotaSummary(provider, "claude-opus", undefined, options)?.remainingPercent).toBe(
      0,
    );
    expect(modelQuotaSummary(provider, "unknown", undefined, options)).toBeNull();
  });

  it("applies the native Claude model scope without borrowing other chats or expired windows", () => {
    const provider = { ...account, driver: ProviderDriverKind.make("claudeAgent") };
    const meter = { group: "weekly", severity: "normal", isActive: true, resetsAt: null };
    const meters: ProviderSessionQuotaMeter[] = [
      { ...meter, kind: "weekly_all", usedPercent: 80 },
      { ...meter, kind: "weekly_scoped", modelLabel: "Fable", usedPercent: 60 },
      { ...meter, kind: "session", group: "session", usedPercent: 100, resetsAt: checkedAt },
    ];
    const report: ProviderSessionQuotaReport = {
      source: "claude-cli",
      observedAt: checkedAt,
      meters,
    };
    const state = { status: "available" as const, report };
    expect(modelQuotaSummary(provider, "claude-fable-5-2", state, options)?.remainingPercent).toBe(
      40,
    );
    expect(modelQuotaSummary(provider, "claude-opus", state, options)?.remainingPercent).toBe(20);
    expect(
      modelQuotaSummary(
        provider,
        "claude-opus",
        { ...state, report: { ...report, source: "claude-session" } },
        options,
      ),
    ).toBeNull();
    expect(
      modelQuotaSummary(provider, "claude-opus", { ...state, stale: true }, options)?.stale,
    ).toBe(true);
  });
});
