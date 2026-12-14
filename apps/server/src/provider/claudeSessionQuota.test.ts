import { describe, expect, it } from "vitest";
import { PROVIDER_SESSION_QUOTA_MAX_METERS } from "@cafecode/contracts";
import {
  mapClaudeAccountQuotaReport,
  mapClaudeSessionQuotaReport,
  stripClaudeUsageReport,
} from "./claudeSessionQuota.ts";

const observedAt = "2026-10-09T01:00:00.000Z";
const row = {
  kind: "weekly_scoped",
  group: "weekly",
  percent: 0.5,
  resets_at: "2026-10-09T10:00:00.000000+09:00",
  scope: { model: { display_name: "Future model" }, surface: { display_name: "Code" } },
  severity: "normal",
  is_active: false,
};
const raw = { session: { private_total: "not-a-quota-field" }, rate_limits: { limits: [row] } };
const map = (value: unknown) => mapClaudeSessionQuotaReport(value, observedAt);
const unavailable = { source: "claude-session", observedAt, meters: null };

describe("Claude get_usage allowance projection", () => {
  const legacy = {
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 57, resets_at: "2026-10-16T22:40:00.143878+00:00" },
      seven_day: { utilization: 18.25, resets_at: "2026-10-20T11:00:00Z" },
    },
  };
  it("maps numeric five-hour and seven-day allowances without changing percentage units", () => {
    const report = mapClaudeAccountQuotaReport(legacy, observedAt)!;
    expect(report.source).toBe("claude-cli");
    expect(report.observedAt).toBe(observedAt);
    expect(report.meters?.map((meter) => [meter.kind, meter.usedPercent, meter.resetsAt])).toEqual([
      ["session", 57, "2026-10-16T22:40:00.143Z"],
      ["weekly_all", 18.25, "2026-10-20T11:00:00.000Z"],
    ]);
  });
  it("refines known windows and model quotas only with consistent own percentages", () => {
    const accessor = Object.defineProperty(
      { utilization: 55, resets_at: null },
      "utilization_precise",
      {
        get() {
          throw new Error("unexpected quota getter");
        },
      },
    );
    const report = mapClaudeAccountQuotaReport(
      {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 12, utilization_precise: 12.3, resets_at: null },
          seven_day: accessor,
          seven_day_opus: { utilization: null, utilization_precise: 0, resets_at: null },
          model_scoped: [
            { display_name: "Fable", utilization: 80, utilization_precise: 79.8, resets_at: null },
            { display_name: "Opus", utilization: 99, utilization_precise: 0.99, resets_at: null },
            {
              display_name: "Future",
              utilization: 100,
              utilization_precise: 100.1,
              resets_at: null,
            },
          ],
        },
      },
      observedAt,
    );
    expect(report?.meters?.map((item) => item.usedPercent)).toEqual([12.3, 55, 79.8, 99, 100]);
  });
  it("preserves current model-only allowances in native order without inventing unknown utilization", () => {
    const report = mapClaudeAccountQuotaReport(
      {
        rate_limits_available: true,
        rate_limits: {
          model_scoped: [
            { display_name: "Fable", utilization: 1.5, resets_at: "2026-10-20T11:00:00Z" },
            { display_name: "Opus", utilization: null, resets_at: null },
            { display_name: "Fable", utilization: 75, resets_at: null },
          ],
        },
      },
      observedAt,
    );
    expect(report?.source).toBe("claude-cli");
    expect(
      report?.meters?.map((meter) => [
        meter.kind,
        meter.modelLabel,
        meter.usedPercent,
        meter.resetsAt,
      ]),
    ).toEqual([
      ["weekly_scoped", "Fable", 1.5, "2026-10-20T11:00:00.000Z"],
      ["weekly_scoped", "Fable", 75, null],
    ]);
  });
  it("preserves separately reported legacy windows when additive scoped rows share a label", () => {
    for (const model_scoped of [[], [{ display_name: "Opus", utilization: 12, resets_at: null }]]) {
      const report = mapClaudeAccountQuotaReport(
        {
          ...legacy,
          rate_limits: {
            ...legacy.rate_limits,
            seven_day_opus: { utilization: 99, resets_at: null },
            seven_day_sonnet: { utilization: 88, resets_at: null },
            model_scoped,
          },
        },
        observedAt,
      );
      const expected: Array<[string | null, number]> = [
        [null, 57],
        [null, 18.25],
        ["Opus", 99],
        ["Sonnet", 88],
      ];
      if (model_scoped.length) expected.push(["Opus", 12]);
      expect(report?.meters?.map((meter) => [meter.modelLabel ?? null, meter.usedPercent])).toEqual(
        expected,
      );
    }
  });
  it("rejects malformed or oversized scoped levels without partial fallback or getter reads", () => {
    const scoped = { display_name: "Fable", utilization: 5, resets_at: null };
    let reads = 0;
    const accessor = Object.defineProperty([scoped], "0", {
      get() {
        reads++;
        return scoped;
      },
    });
    for (const model_scoped of [
      null,
      {},
      new Array(1),
      accessor,
      Array.from({ length: PROVIDER_SESSION_QUOTA_MAX_METERS + 1 }, () => scoped),
      [{ ...scoped, display_name: "" }],
      [{ ...scoped, utilization: 101 }],
      [{ ...scoped, resets_at: "not-an-instant" }],
    ]) {
      expect(
        mapClaudeAccountQuotaReport(
          {
            ...legacy,
            rate_limits: { ...legacy.rate_limits, model_scoped },
          },
          observedAt,
        ),
      ).toBeNull();
    }
    expect(reads).toBe(0);
    // Two admitted legacy windows and the scoped level share one output budget.
    // A scoped list can fit its own bound while overflowing the combined report.
    const scopedAtCombinedLimit = Array.from(
      { length: PROVIDER_SESSION_QUOTA_MAX_METERS - 2 },
      () => scoped,
    );
    expect(
      mapClaudeAccountQuotaReport(
        {
          ...legacy,
          rate_limits: { ...legacy.rate_limits, model_scoped: scopedAtCombinedLimit },
        },
        observedAt,
      )?.meters,
    ).toHaveLength(PROVIDER_SESSION_QUOTA_MAX_METERS);
    expect(
      mapClaudeAccountQuotaReport(
        {
          ...legacy,
          rate_limits: { ...legacy.rate_limits, model_scoped: [...scopedAtCombinedLimit, scoped] },
        },
        observedAt,
      ),
    ).toBeNull();
    for (const model_scoped of [[], [{ ...scoped, utilization: null }]])
      expect(
        mapClaudeAccountQuotaReport(
          { rate_limits_available: true, rate_limits: { model_scoped } },
          observedAt,
        ),
      ).toBeNull();
    // Complete native rows, including empty, remain the higher-precedence level.
    expect(
      mapClaudeAccountQuotaReport(
        { ...legacy, rate_limits: { limits: [], model_scoped: accessor } },
        observedAt,
      )?.meters,
    ).toEqual([]);
    expect(reads).toBe(0);
  });
  it("prefers the complete ordered endpoint meters, including empty and future rows", () => {
    for (const limits of [[], [row, { ...row, kind: "future", percent: 99 }]]) {
      const report = mapClaudeAccountQuotaReport(
        {
          ...legacy,
          session: { private: "discard" },
          behaviors: { private: "discard" },
          rate_limits: { ...legacy.rate_limits, limits, extra_usage: null },
        },
        observedAt,
      )!;
      expect(report.meters?.map((meter) => meter.usedPercent)).toEqual(
        limits.map((meter) => meter.percent),
      );
      expect(report.extraUsage).toBeNull();
      expect(JSON.stringify(report)).not.toContain("private");
    }
  });
  it("preserves unavailable, null and malformed values without inventing zero usage", () => {
    for (const value of [
      null,
      {},
      { ...legacy, rate_limits_available: false },
      { ...legacy, rate_limits: null },
      { ...legacy, rate_limits: { five_hour: { utilization: null, resets_at: null } } },
      { ...legacy, rate_limits: { five_hour: { utilization: 101, resets_at: null } } },
      { ...legacy, rate_limits: { ...legacy.rate_limits, limits: [{ ...row, percent: NaN }] } },
      { ...legacy, rate_limits: { ...legacy.rate_limits, limits: {} } },
      Object.create(legacy),
    ])
      expect(mapClaudeAccountQuotaReport(value, observedAt)).toBeNull();
    const report = mapClaudeAccountQuotaReport(
      {
        ...legacy,
        rate_limits: {
          ...legacy.rate_limits,
          five_hour: { utilization: 0, resets_at: null },
        },
      },
      observedAt,
    )!;
    expect(report.meters?.[0]?.usedPercent).toBe(0);
    expect(report.meters?.[0]?.resetsAt).toBeNull();
    let reads = 0;
    const hostile = Object.defineProperty({}, "rate_limits_available", {
      get() {
        reads++;
        return true;
      },
    });
    expect(mapClaudeAccountQuotaReport(hostile, observedAt)).toBeNull();
    expect(reads).toBe(0);
  });
});

describe("Claude passive session quota projection", () => {
  it("preserves all ordered model/surface meters without conflating decimal units or duplicate labels", () => {
    const report = map({
      ...raw,
      rate_limits: {
        limits: [
          { ...row, kind: "session", group: "session", percent: 0, scope: null, is_active: true },
          { ...row, kind: "weekly_all", percent: 100, scope: null },
          row,
          { ...row, severity: "future-inert-severity" },
        ],
      },
    });
    expect(report.meters?.map((meter) => meter.usedPercent)).toEqual([0, 100, 0.5, 0.5]);
    expect(report.meters?.[2]).toEqual({
      kind: "weekly_scoped",
      group: "weekly",
      usedPercent: 0.5,
      resetsAt: observedAt,
      modelLabel: "Future model",
      surfaceLabel: "Code",
      severity: "normal",
      isActive: false,
    });
    expect(report).not.toHaveProperty("session");
  });

  it("distinguishes missing current rows, explicit empty rows, and paid extra usage", () => {
    expect(map({ rate_limits: null })).toEqual(unavailable);
    expect(map({ rate_limits: { limits: null } })).toEqual(unavailable);
    expect(map({ rate_limits: { limits: [] } }).meters).toEqual([]);
    const extra = { is_enabled: false, monthly_limit: 0, used_credits: null, utilization: null };
    expect(map({ rate_limits: { limits: [], extra_usage: extra } }).extraUsage).toEqual({
      enabled: false,
      monthlyLimit: 0,
      usedCredits: null,
      usedPercent: null,
    });
    expect(map({ rate_limits: { limits: null, extra_usage: null } }).extraUsage).toBeNull();
    expect(
      map({
        rate_limits: { limits: [], extra_usage: { ...extra, currency: "JPY", used_credits: 125 } },
      }).extraUsage?.usedCredits,
    ).toBe(125);
  });

  it("drops arbitrary private/future fields without traversing them", () => {
    const secret = "never-persist-private-quota-field";
    const report = map({
      ...raw,
      privateIdentity: secret,
      behaviors: secret,
      rate_limits: { limits: [{ ...row, credentials: secret }], future: secret },
    });
    expect(JSON.stringify(report)).not.toContain(secret);
    const inherited = Object.create({ rate_limits: { limits: [row] } });
    expect(map(inherited)).toEqual(unavailable);
    const getter = Object.defineProperty({}, "rate_limits", {
      get() {
        throw new Error(secret);
      },
    });
    expect(map(getter)).toEqual(unavailable);
  });

  it("rejects an entire malformed level instead of silently removing a meter or retaining a balance", () => {
    const invalidRows = [
      { ...row, percent: NaN },
      { ...row, percent: Infinity },
      { ...row, percent: -1 },
      { ...row, percent: 101 },
      { ...row, percent: "20" },
      { ...row, is_active: "true" },
      { ...row, resets_at: "2026-02-30T00:00:00Z" },
      { ...row, resets_at: "2026-10-09" },
      { ...row, resets_at: "2026-10-09T24:00:00Z" },
      { ...row, scope: { model: { display_name: "bad\u202elabel" } } },
      { ...row, kind: "x".repeat(65) },
    ];
    for (const invalidRow of invalidRows)
      expect(map({ rate_limits: { limits: [row, invalidRow] } })).toEqual(unavailable);
    expect(
      map({
        rate_limits: {
          limits: Array.from({ length: PROVIDER_SESSION_QUOTA_MAX_METERS + 1 }, () => row),
        },
      }),
    ).toEqual(unavailable);
    expect(map({ rate_limits: {} })).toEqual(unavailable);
    expect(
      map({
        rate_limits: {
          limits: [row],
          extra_usage: { is_enabled: true, monthly_limit: 1.5, used_credits: 0, utilization: 0 },
        },
      }),
    ).toEqual(unavailable);
  });

  it("rejects accessor array entries without evaluating them or retaining valid sibling balances", () => {
    let getterReads = 0;
    const rows = [row, row];
    Object.defineProperty(rows, "1", {
      get() {
        getterReads++;
        return row;
      },
    });
    const report = map({ rate_limits: { limits: rows } });
    expect(getterReads).toBe(0);
    expect(report).toEqual(unavailable);
  });

  it("rejects sparse and inherited array entries without treating them as current meters", () => {
    const sparse = [row];
    sparse.length = 2;
    expect(map({ rate_limits: { limits: sparse } })).toEqual(unavailable);

    // The fixture owns this prototype. Never alter the ambient Array prototype.
    const inherited = [row];
    inherited.length = 2;
    Object.setPrototypeOf(inherited, Object.assign(Object.create(Array.prototype), { 1: row }));
    expect(map({ rate_limits: { limits: inherited } })).toEqual(unavailable);

    let getterReads = 0;
    const prototype = Object.create(Array.prototype);
    Object.defineProperty(prototype, "1", {
      get() {
        getterReads++;
        return row;
      },
    });
    Object.setPrototypeOf(inherited, prototype);
    const report = map({ rate_limits: { limits: inherited } });
    expect(getterReads).toBe(0);
    expect(report).toEqual(unavailable);
  });

  it("does not invoke array methods or species while projecting admitted own entries", () => {
    const rows = [row];
    const getterReads = { map: 0, constructor: 0 };
    for (const key of ["map", "constructor"] as const)
      Object.defineProperty(rows, key, {
        get() {
          getterReads[key]++;
          return undefined;
        },
      });
    expect(map({ rate_limits: { limits: rows } })).toEqual(map(raw));
    expect(getterReads).toEqual({ map: 0, constructor: 0 });

    let speciesReads = 0;
    const speciesRows = [row];
    Object.defineProperty(speciesRows, "constructor", {
      value: Object.defineProperty({}, Symbol.species, {
        get() {
          speciesReads++;
          return Array;
        },
      }),
    });
    expect(map({ rate_limits: { limits: speciesRows } })).toEqual(map(raw));
    expect(speciesReads).toBe(0);
  });

  it("preserves exactly the bounded maximum in order and rejects oversize before visiting indices", () => {
    const rows = Array.from({ length: PROVIDER_SESSION_QUOTA_MAX_METERS }, (_, index) => ({
      ...row,
      percent: index % 101,
    }));
    expect(
      map({ rate_limits: { limits: rows } }).meters?.map((meter) => meter.usedPercent),
    ).toEqual(rows.map((entry) => entry.percent));
    let getterReads = 0;
    const oversized: unknown[] = [];
    oversized.length = PROVIDER_SESSION_QUOTA_MAX_METERS + 1;
    Object.defineProperty(oversized, "0", {
      get() {
        getterReads++;
        return row;
      },
    });
    expect(map({ rate_limits: { limits: oversized } })).toEqual(unavailable);
    expect(getterReads).toBe(0);
  });

  it("strips every structured sibling before any downstream logger while preserving ordinary text", () => {
    const message = {
      type: "assistant",
      message: { content: [{ type: "text", text: "ordinary /usage text" }] },
      usage_report: raw,
    };
    const stripped = stripClaudeUsageReport(message);
    expect(stripped.hasReport).toBe(true);
    expect(stripped.report).toBe(raw);
    expect(stripped.message).not.toHaveProperty("usage_report");
    expect(stripped.message.message).toBe(message.message);
    expect(message.usage_report).toBe(raw);
    const getter = Object.defineProperty({ type: "assistant" }, "usage_report", {
      enumerable: true,
      get() {
        throw new Error("must-not-evaluate");
      },
    });
    expect(stripClaudeUsageReport(getter)).toEqual({
      message: { type: "assistant" },
      hasReport: true,
      report: undefined,
    });
    expect(stripClaudeUsageReport({ type: "system", usage_report: raw }).message).toEqual({
      type: "system",
    });
  });

  it("returns ordinary frames unchanged without enumerating or copying their descriptors", () => {
    const inspected: PropertyKey[] = [];
    const message = new Proxy(
      { type: "stream_event", event: { type: "content_block_delta", delta: "token" } },
      {
        getOwnPropertyDescriptor(target, key) {
          inspected.push(key);
          return Object.getOwnPropertyDescriptor(target, key);
        },
        ownKeys() {
          throw new Error("ordinary-frames-must-not-enumerate-descriptors");
        },
      },
    );
    const stripped = stripClaudeUsageReport(message);
    expect(stripped.message).toBe(message);
    expect(stripped.hasReport).toBe(false);
    expect(stripped.report).toBeUndefined();
    expect(inspected).toEqual(["usage_report"]);
  });

  it("never evaluates inherited report accessors and drops the prototype on report-bearing copies", () => {
    const prototype = Object.defineProperty({}, "usage_report", {
      get() {
        throw new Error("inherited-report-must-not-be-evaluated");
      },
    });
    const inherited = Object.assign(Object.create(prototype), { type: "assistant" });
    const absent = stripClaudeUsageReport(inherited);
    expect(absent.message).toBe(inherited);
    expect(absent.hasReport).toBe(false);
    expect(absent.report).toBeUndefined();
    const ownReport = Object.defineProperty(inherited, "usage_report", { value: raw });
    const present = stripClaudeUsageReport(ownReport);
    expect(present.hasReport).toBe(true);
    expect(present.report).toBe(raw);
    expect(present.message).toEqual({ type: "assistant" });
    expect(present.message).not.toHaveProperty("usage_report");
    expect(Object.getPrototypeOf(present.message)).toBe(Object.prototype);
  });
});
