import { describe, expect, it } from "vitest";

import {
  computeModelCost,
  indexModelPricingDays,
  resolveModelRate,
  rollUpCost,
  type ModelRate,
} from "./modelPricing.ts";

const RATE: ModelRate = { input: 10, cachedInput: 1, cacheWrite: 12, output: 50 };

describe("Gemini standard API pricing", () => {
  const usage = {
    provider: "gemini",
    model: "gemini-4-carbon",
    inputTokens: 1_000_000,
    cachedInputTokens: 800_000,
    cacheWriteInputTokens: 0,
    outputTokens: 100_000,
  };

  it.each([
    ["gemini-4-neon", "2026-11-29", 3, 0.15, 15],
    ["gemini-4-hydrogen-xhigh", "2026-11-29", 1.5, 0.075, 7.5],
    ["gemini-helium", "2026-12-18", 1.5, 0.075, 7.5],
    ["gemini-helium-xhigh", "2026-12-19", 1.5, 0.075, 7.5],
    ["gemini-4-carbon", "2026-11-30", 2, 0.1, 10],
    ["gemini-4-carbon-high", "2026-12-01", 4, 0.2, 20],
    ["gemini-4-argon", "2026-11-30", 2, 0.1, 10],
    ["gemini-4-argon", "2026-12-01", 4, 0.2, 20],
    ["gemini-3.8-flash", "2026-12-31", 0.75, 0.075, 3.75],
    ["gemini-3.8-flash", "2027-01-01", 1.5, 0.15, 7.5],
  ] as const)(
    "prices %s on %s using its recorded cache mix",
    (model, day, input, cachedInput, output) => {
      expect(resolveModelRate(model, undefined, day)).toEqual({
        input,
        cachedInput,
        output,
        cacheWrite: null,
      });
      const result = rollUpCost([{ ...usage, model, day }]);
      expect(result.cost).toBeCloseTo(0.2 * input + 0.8 * cachedInput + 0.1 * output);
      expect(result.cacheSavings).toBeCloseTo(0.8 * (input - cachedInput));
      expect(result.pricedTokens).toBe(1_100_000);
      expect(result.unpricedTokens).toBe(0);
    },
  );

  it("keeps Antigravity-hosted models separate from direct provider rates and savings", () => {
    const hosted = { ...usage, model: "claude-opus-5-5" };
    expect(rollUpCost([hosted])).toMatchObject({
      unpricedTokens: 1_100_000,
      pricedTokens: 0,
      cost: 0,
      cacheSavings: 0,
    });
    expect(rollUpCost([{ ...hosted, provider: "claudeAgent" }]).pricedTokens).toBe(1_100_000);
    expect(rollUpCost([hosted], { "claude-opus": RATE }).pricedTokens).toBe(1_100_000);
    expect(
      rollUpCost([{ ...hosted, reportedCost: { microusd: "1000000", tokens: 1_100_000 } }]),
    ).toMatchObject({
      reportedCost: 1,
      pricedTokens: 1_100_000,
      unpricedTokens: 0,
    });
  });

  it("keeps distinct products, orchestrators and unknown thinking variants unpriced", () => {
    for (const id of [
      "gemini-3.8-flash-tts",
      "gemini-3.8-flash-lite",
      "gemini-pro-orchestrator",
      "gemini-4-neon-orchestrator",
      "gemini-4-argon-xhigh",
      "gemini-4-neon-fast",
    ]) {
      expect(resolveModelRate(id, undefined, "2026-11-29")).toBeUndefined();
    }
    expect(resolveModelRate(" GEMINI-4-NEON-XHIGH ")).toEqual(resolveModelRate("gemini-4-neon"));
  });

  it("matches each price change to the same provider and model and leaves undated volume unpriced", () => {
    const first = { ...usage, day: "2026-11-30" };
    const second = { ...usage, day: "2026-12-01" };
    const total = {
      ...usage,
      inputTokens: 3_000_000,
      cachedInputTokens: 2_400_000,
      outputTokens: 300_000,
    };
    const history = indexModelPricingDays([
      first,
      second,
      { ...first, provider: "other" },
      { ...first, model: "gemini-4-argon" },
    ]);
    const result = rollUpCost([total], undefined, history);
    expect(result.cost).toBeCloseTo(1.48 + 2.96);
    expect(result.cacheSavings).toBeCloseTo(1.52 + 3.04);
    expect(result.pricedTokens).toBe(2_200_000);
    expect(result.unpricedTokens).toBe(1_100_000);
    expect(rollUpCost([total]).unpricedTokens).toBe(3_300_000);
    expect(rollUpCost([{ ...total, day: "2026-11-31" }], undefined, history).unpricedTokens).toBe(
      3_300_000,
    );
    // A consistent token total alone cannot reconcile a conflicting cached/fresh split.
    expect(
      rollUpCost([{ ...total, cachedInputTokens: 500_000 }], undefined, history).unpricedTokens,
    ).toBe(3_300_000);
    expect(rollUpCost([total], { gemini: RATE }, history)).toMatchObject({
      cost: 23.4,
      pricedTokens: 3_300_000,
      unpricedTokens: 0,
    });
    expect(
      rollUpCost(
        [{ ...total, reportedCost: { microusd: "500000", tokens: 1_000_000 } }],
        undefined,
        history,
      ),
    ).toMatchObject({ cost: 0.5, reportedCost: 0.5, unpricedTokens: 2_300_000 });
  });

  it("keeps unmeasured cache storage separate from per-token writes", () => {
    const row = {
      ...usage,
      model: "gemini-3.8-flash",
      day: "2026-12-31",
      cacheWriteInputTokens: 100_000,
    };
    const result = rollUpCost([row]);
    expect(result.cost).toBeCloseTo(0.075 + 0.06 + 0.375);
    expect(result.cacheSavings).toBeCloseTo(0.8 * (0.75 - 0.075));
    expect(result.pricedTokens).toBe(1_000_000);
    expect(result.unpricedTokens).toBe(100_000);
    expect(rollUpCost([row], { gemini: RATE })).toMatchObject({
      cost: 8,
      pricedTokens: 1_100_000,
      unpricedTokens: 0,
    });
  });
});

describe("Claude cache-write duration pricing", () => {
  const entry = {
    provider: "claudeAgent",
    model: "claude-opus-5-5",
    inputTokens: 1_000_000,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 1_000_000,
    cacheWrite5mInputTokens: 200_000,
    cacheWrite1hInputTokens: 300_000,
    outputTokens: 0,
  };

  it.each([
    ["claude-opus-5-6", 4, 5, 8],
    ["claude-sonnet-5-6", 2, 2.5, 4],
    ["claude-opus-5-5", 4, 5, 8],
    ["claude-fable-5-2", 8, 10, 16],
  ] as const)(
    "prices only verified %s one-hour writes at the one-hour rate",
    (model, inputRate, fiveMinuteRate, oneHourRate) => {
      const result = rollUpCost([{ ...entry, model }]);
      expect(result.cost).toBeCloseTo(0.7 * fiveMinuteRate + 0.3 * oneHourRate);
      expect(result.cacheSavings).toBeCloseTo(inputRate - result.cost);
      expect(result.unknownCacheWriteTokens).toBe(500_000);
      expect(result.pricedTokens).toBe(1_000_000);
    },
  );

  it("keeps older custom write overrides authoritative for both durations", () => {
    const result = rollUpCost([entry], { "claude-opus": RATE });
    expect(result.cost).toBe(12);
    expect(result.cacheSavings).toBe(-2);
    expect(result.unknownCacheWriteTokens).toBe(500_000);
  });

  it("does not apply Claude TTL rates to other providers or native reported costs", () => {
    expect(rollUpCost([{ ...entry, provider: "codex" }]).cost).toBe(5);
    const reported = rollUpCost([
      { ...entry, reportedCost: { microusd: "123456", tokens: 1_000_000 } },
    ]);
    expect(reported.cost).toBe(0.123456);
    expect(reported.cacheSavings).toBe(0);
    expect(reported.unknownCacheWriteTokens).toBeUndefined();
  });

  it("treats absent or malformed duration detail as unknown", () => {
    for (const detail of [
      { cacheWrite5mInputTokens: undefined, cacheWrite1hInputTokens: undefined },
      { cacheWrite5mInputTokens: 900_000, cacheWrite1hInputTokens: 300_000 },
      { cacheWrite5mInputTokens: 1, cacheWrite1hInputTokens: -1 },
      { cacheWrite5mInputTokens: 1, cacheWrite1hInputTokens: 0.5 },
    ]) {
      const result = rollUpCost([{ ...entry, ...detail }]);
      expect(result.cost).toBe(5);
      expect(result.unknownCacheWriteTokens).toBe(1_000_000);
    }
  });
});

describe("native reported costs", () => {
  const counts = {
    inputTokens: 100,
    cachedInputTokens: 80,
    cacheWriteInputTokens: 0,
    outputTokens: 20,
  };
  it.each(["axiom", "opencode"])(
    "uses %s native cost and measured token share instead of estimates or overrides",
    (provider) => {
      expect(
        rollUpCost(
          [
            {
              provider,
              model: "gpt-6-sol",
              ...counts,
              reportedCost: { microusd: "123456", tokens: 100 },
            },
          ],
          { gpt: RATE },
        ),
      ).toEqual({
        cost: 0.123456,
        reportedCost: 0.123456,
        pricedTokens: 100,
        unpricedTokens: 20,
        cacheSavings: 0,
      });
    },
  );
  it.each(["axiom", "opencode"])(
    "keeps an unreported %s model unpriced even when an upstream model name matches",
    (provider) => {
      expect(rollUpCost([{ provider, model: "gpt-6-sol", ...counts }]).unpricedTokens).toBe(120);
    },
  );
  it("recognizes a measured zero charge and refuses to round enormous or invalid receipts", () => {
    expect(
      rollUpCost([{ model: "native", ...counts, reportedCost: { microusd: "0", tokens: 120 } }]),
    ).toMatchObject({ cost: 0, reportedCost: 0, pricedTokens: 120, unpricedTokens: 0 });
    for (const microusd of ["9007199254740993", "-1", "1.2", "1e6"])
      expect(
        rollUpCost([{ model: "native", ...counts, reportedCost: { microusd, tokens: 120 } }]),
      ).toMatchObject({ cost: 0, unpricedTokens: 120 });
  });
});

describe("resolveModelRate", () => {
  it("does not interpret inherited object properties as pricing overrides", () => {
    expect(resolveModelRate("constructor", {})).toBeUndefined();
    expect(resolveModelRate("toString", {})).toBeUndefined();
    expect(resolveModelRate("constructor", { constructor: RATE })).toBe(RATE);
  });

  it("matches a bundled family by prefix so dated releases inherit it", () => {
    const dated = resolveModelRate("claude-opus-4-5-20260101");
    expect(dated).toBeDefined();
    expect(dated).toEqual(resolveModelRate("claude-opus-4-5"));
    expect(dated).not.toEqual(resolveModelRate("claude-opus-4"));
  });

  it("prefers the longest matching prefix over a shorter sibling", () => {
    const haiku = resolveModelRate("claude-haiku-4-5");
    const generic = resolveModelRate("claude-something-else");
    expect(haiku?.output).toBeLessThan(generic!.output);
  });

  it("uses the distinct published rates for Fable 5.2, Fable 5.1 and Fable 5", () => {
    expect(resolveModelRate("claude-fable-5-2")).toEqual({
      input: 8,
      cachedInput: 0.2,
      cacheWrite: 10,
      output: 40,
    });
    expect(resolveModelRate("claude-fable-5-1")).toEqual({
      input: 10,
      cachedInput: 0.25,
      cacheWrite: 12.5,
      output: 50,
    });
    expect(resolveModelRate("claude-fable-5")).toEqual({
      input: 10,
      cachedInput: 1,
      cacheWrite: 12.5,
      output: 50,
    });
  });

  it("is case and whitespace insensitive", () => {
    expect(resolveModelRate("  CLAUDE-Opus-4  ")).toEqual(resolveModelRate("claude-opus-4"));
  });

  it("returns undefined for an unknown model rather than guessing", () => {
    expect(resolveModelRate("totally-unknown-model")).toBeUndefined();
  });

  it("lets a user override beat the bundled table", () => {
    const overrides = { "claude-opus-4": RATE };
    expect(resolveModelRate("claude-opus-4-5", overrides)).toEqual(RATE);
  });

  it("lets a Fable family override beat the more-specific bundled rates", () => {
    for (const model of ["claude-fable-5-1", "claude-fable-5-2"])
      expect(resolveModelRate(model, { "claude-fable": RATE })).toEqual(RATE);
  });

  it("uses Astra's published rates instead of the generic GPT fallback", () => {
    const expected: ModelRate = { input: 10, cachedInput: 1, cacheWrite: 12.5, output: 50 };
    expect(resolveModelRate("gpt-6-astra")).toEqual(expected);
    expect(resolveModelRate("  GPT-6-ASTRA  ")).toEqual(expected);
    expect(resolveModelRate("gpt-6-astra-20260905")).toEqual(expected);
  });

  it.each([
    ["grok-4.6", { input: 2, cachedInput: 0.5, cacheWrite: null, output: 6 }],
    ["grok-4.5", { input: 2, cachedInput: 0.3, cacheWrite: null, output: 6 }],
    ["gpt-6.3-astra", { input: 8, cachedInput: 0.4, cacheWrite: 10, output: 40 }],
    ["gpt-6.2-astra", { input: 8, cachedInput: 0.4, cacheWrite: 10, output: 40 }],
    ["gpt-6.2-sol", { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 }],
    ["gpt-6.1-sol", { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 }],
    ["gpt-6.1-terra", { input: 1, cachedInput: 0.05, cacheWrite: 1.25, output: 5 }],
    ["gpt-6-sol", { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 10 }],
    ["gpt-6-luna", { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 }],
    ["gpt-5.6-sol", { input: 4, cachedInput: 0.4, cacheWrite: 5, output: 20 }],
    ["gpt-5.6-cyber", { input: 12.5, cachedInput: 1.25, cacheWrite: 15.625, output: 75 }],
    ["gpt-daybreak-blue-latest", { input: 4, cachedInput: 0.4, cacheWrite: 5, output: 20 }],
    ["gpt-daybreak-red-latest", { input: 12.5, cachedInput: 1.25, cacheWrite: 15.625, output: 75 }],
    ["gpt-5.6-terra", { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 12 }],
    ["gpt-5.6-luna", { input: 0.2, cachedInput: 0.02, cacheWrite: 0.25, output: 1.2 }],
    ["claude-opus-5-6", { input: 4, cachedInput: 0.2, cacheWrite: 5, output: 20 }],
    ["claude-opus-5-5", { input: 4, cachedInput: 0.2, cacheWrite: 5, output: 20 }],
    ["claude-opus-5", { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 25 }],
    ["claude-opus-4-8", { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 25 }],
    ["claude-opus-4-7", { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 25 }],
    ["claude-opus-4-6", { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 25 }],
    ["claude-opus-4-5", { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 25 }],
    ["claude-sonnet-5", { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 10 }],
    ["claude-sonnet-5-5", { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 }],
    ["claude-sonnet-5-6", { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 }],
    ["claude-haiku-5-5", { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 }],
    ["claude-haiku-4-5", { input: 1, cachedInput: 0.1, cacheWrite: 1.25, output: 5 }],
  ] as const)("uses the published standard rates for %s and preserves overrides", (model, rate) => {
    expect(resolveModelRate(model)).toEqual(rate);
    expect(resolveModelRate(`${model}-20260923`)).toEqual(rate);
    expect(resolveModelRate(`  ${model.toUpperCase()}  `)).toEqual(rate);
    expect(resolveModelRate(model, { [model]: RATE })).toEqual(RATE);
    expect(resolveModelRate(model, { [model.split("-")[0]!]: RATE })).toEqual(RATE);
  });

  it("preserves exact and family pricing overrides for Astra", () => {
    const custom: ModelRate = { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 8 };
    expect(resolveModelRate("gpt-6-astra", { "gpt-6-astra": custom })).toEqual(custom);
    expect(resolveModelRate("gpt-6-astra", { gpt: custom })).toEqual(custom);
  });

  it("keeps alias pricing distinct from underlying-model override identities", () => {
    const underlyingOverrides = { "gpt-5.6-sol": RATE, "gpt-5.6-cyber": RATE };
    expect(resolveModelRate("gpt-daybreak-blue-latest", underlyingOverrides)).toEqual({
      input: 4,
      cachedInput: 0.4,
      cacheWrite: 5,
      output: 20,
    });
    expect(resolveModelRate("gpt-daybreak-red-latest", underlyingOverrides)).toEqual({
      input: 12.5,
      cachedInput: 1.25,
      cacheWrite: 15.625,
      output: 75,
    });
    // Existing exact/prefix overrides still apply to the actual recorded id;
    // looking up a bundled alias must not turn it into another model request.
    expect(resolveModelRate("gpt-daybreak-blue-latest", { "gpt-daybreak-blue": RATE })).toBe(RATE);
    expect(resolveModelRate("gpt-daybreak-red-latest", { "gpt-daybreak-red": RATE })).toBe(RATE);
  });

  it("does not broaden the known aliases into a generic Daybreak price", () => {
    const legacyGptFallback = { input: 1.25, cachedInput: 0.125, cacheWrite: 1.25, output: 10 };
    for (const model of [
      "gpt-daybreak-green-latest",
      "gpt-daybreak-blue-preview",
      "gpt-daybreak-red-preview",
    ])
      expect(resolveModelRate(model)).toEqual(legacyGptFallback);
  });

  it("keeps the Sonnet 5.5 cache reduction separate from older Sonnet 5", () => {
    expect(resolveModelRate("claude-sonnet-5-5-20261007")?.cachedInput).toBe(0.1);
    expect(resolveModelRate("claude-sonnet-5-20260701")?.cachedInput).toBe(0.2);
    expect(resolveModelRate("claude-sonnet-4-6")?.cachedInput).toBe(0.3);
  });

  it("prices a model the bundled table has never heard of", () => {
    expect(resolveModelRate("acme-1", { "acme-1": RATE })).toEqual(RATE);
  });
});

describe("computeModelCost", () => {
  it("does not infer Haiku 5.5 long-context billing from cumulative token totals", () => {
    const standard = resolveModelRate("claude-haiku-5-5")!;
    // These aggregate counters could represent many <=100K prompts. The
    // ledger cannot recover their individual sizes, so crossing 100K in a
    // rollup must not switch either input or output to the long-prompt rate.
    const counts = {
      inputTokens: 1_000_000,
      cachedInputTokens: 600_000,
      cacheWriteInputTokens: 300_000,
      outputTokens: 100_000,
    };
    expect(computeModelCost(counts, standard)).toBeCloseTo(0.1035, 8);
    expect(rollUpCost([{ model: "claude-haiku-5-5", ...counts }]).cost).toBeCloseTo(0.1035, 8);
    const override: ModelRate = { input: 0.5, cachedInput: 0.05, cacheWrite: 0.625, output: 2.5 };
    expect(
      rollUpCost([{ model: "claude-haiku-5-5", ...counts }], { "claude-haiku-5-5": override }).cost,
    ).toBeCloseTo(0.5175, 8);
  });

  it("charges cache reads and writes at their own rates, not the input rate", () => {
    // 1M input of which 600k cached and 300k written, leaving 100k fresh.
    const cost = computeModelCost(
      {
        inputTokens: 1_000_000,
        cachedInputTokens: 600_000,
        cacheWriteInputTokens: 300_000,
        outputTokens: 100_000,
      },
      RATE,
    );
    // 0.1*10 + 0.6*1 + 0.3*12 + 0.1*50 = 1 + 0.6 + 3.6 + 5
    expect(cost).toBeCloseTo(10.2, 6);
  });

  it("never charges negative when cache counters exceed the input total", () => {
    const cost = computeModelCost(
      {
        inputTokens: 100,
        cachedInputTokens: 900,
        cacheWriteInputTokens: 900,
        outputTokens: 0,
      },
      RATE,
    );
    expect(cost).toBeGreaterThanOrEqual(0);
  });

  it("costs nothing for a row with no tokens", () => {
    expect(
      computeModelCost(
        { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0 },
        RATE,
      ),
    ).toBe(0);
  });
});

describe("rollUpCost", () => {
  const priced = {
    model: "claude-opus-4",
    inputTokens: 1_000_000,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
  };
  const unpriced = { ...priced, model: "mystery-model" };

  it("counts unpriced volume separately instead of treating it as free", () => {
    const rollup = rollUpCost([priced, unpriced]);
    expect(rollup.pricedTokens).toBe(1_000_000);
    expect(rollup.unpricedTokens).toBe(1_000_000);
    expect(rollup.cost).toBeGreaterThan(0);
  });

  it("reports cache savings as the difference from paying full input rate", () => {
    const rollup = rollUpCost(
      [
        {
          model: "acme-1",
          inputTokens: 1_000_000,
          cachedInputTokens: 1_000_000,
          cacheWriteInputTokens: 0,
          outputTokens: 0,
        },
      ],
      { "acme-1": RATE },
    );
    // 1M cached at 1 instead of 10 saves 9.
    expect(rollup.cacheSavings).toBeCloseTo(9, 6);
    expect(rollup.cost).toBeCloseTo(1, 6);
  });

  it("reports a cache-write premium until reads recover that cost", () => {
    const warmup = {
      model: "claude-opus-5-5",
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 1_000_000,
      outputTokens: 0,
    };
    const first = rollUpCost([warmup]);
    expect(first.cost).toBe(5);
    expect(first.cacheSavings).toBe(-1);
    const withRead = rollUpCost([
      warmup,
      { ...warmup, cachedInputTokens: 1_000_000, cacheWriteInputTokens: 0 },
    ]);
    expect(withRead.cost).toBeCloseTo(5.2);
    expect(withRead.cacheSavings).toBeCloseTo(2.8);
    expect(withRead.cost + withRead.cacheSavings).toBe(8);
  });

  it.each([
    ["gpt-6-astra", 10.35, 4.65],
    ["gpt-6.3-astra", 8.04, 3.96],
    ["gpt-6.2-astra", 8.04, 3.96],
    ["gpt-6.2-sol", 2.01, 0.99],
  ] as const)(
    "estimates %s cache composition at standard rates even for large lifetime totals",
    (model, cost, savings) => {
      // This row aggregates multiple requests. A lifetime total above 272k is
      // not evidence that any individual request qualified for long-context
      // pricing, so it must retain the published standard-rate estimate.
      const rollup = rollUpCost([
        {
          model,
          inputTokens: 1_000_000,
          cachedInputTokens: 600_000,
          cacheWriteInputTokens: 300_000,
          outputTokens: 100_000,
        },
      ]);
      // 100k fresh + 600k reads + 300k writes + 100k output.
      expect(rollup.cost).toBeCloseTo(cost, 6);
      expect(rollup.cacheSavings).toBeCloseTo(savings, 6);
      expect(rollup.pricedTokens).toBe(1_100_000);
      expect(rollup.unpricedTokens).toBe(0);
    },
  );

  it("keeps Sol 6.1 cache pricing distinct from Sol 6 without inferring request tiers", () => {
    // Aggregate counters cannot establish a long-context request or Fast tier.
    // Only the new model's published standard cache-read rate changes here.
    const counts = {
      inputTokens: 1_000_000,
      cachedInputTokens: 600_000,
      cacheWriteInputTokens: 300_000,
      outputTokens: 100_000,
    };
    const current = rollUpCost([{ ...counts, model: "gpt-6.1-sol" }]);
    const previous = rollUpCost([{ ...counts, model: "gpt-6-sol" }]);
    // 100k fresh + 600k reads + 300k writes + 100k output.
    expect(current.cost).toBeCloseTo(0.2 + 0.06 + 0.75 + 1, 6);
    expect(current.cacheSavings).toBeCloseTo(1.14 - 0.15, 6);
    expect(current.pricedTokens).toBe(1_100_000);
    expect(current.unpricedTokens).toBe(0);
    expect(previous.cost - current.cost).toBeCloseTo(0.06, 6);
    expect(current.cacheSavings - previous.cacheSavings).toBeCloseTo(0.06, 6);
  });

  it("estimates Terra 6.1 usage at its own standard rate without inferring request tiers", () => {
    // A lifetime aggregate cannot identify an individual long-context request,
    // priority service tier or 12-hour cache write.
    const counts = {
      inputTokens: 1_000_000,
      cachedInputTokens: 600_000,
      cacheWriteInputTokens: 300_000,
      outputTokens: 100_000,
    };
    const current = rollUpCost([{ ...counts, model: "gpt-6.1-terra" }]);
    const previous = rollUpCost([{ ...counts, model: "gpt-5.6-terra" }]);
    // 100k fresh + 600k reads + 300k writes + 100k output.
    expect(current.cost).toBeCloseTo(0.1 + 0.03 + 0.375 + 0.5, 6);
    expect(current.cacheSavings).toBeCloseTo(0.57 - 0.075, 6);
    expect(current.pricedTokens).toBe(1_100_000);
    expect(current.unpricedTokens).toBe(0);
    expect(previous.cost - current.cost).toBeCloseTo(1.265, 6);
  });
});
