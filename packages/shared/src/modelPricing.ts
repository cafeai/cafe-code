/**
 * Model pricing and cost computation for the Usage page.
 *
 * Two sources, in order: a rate the user entered in Settings, then the bundled
 * table below. A model matched by neither is **unpriced** — its tokens are
 * still counted, but its cost is not guessed. The Usage page reports the
 * unpriced share so a number that only covers part of the spend can never be
 * mistaken for the whole of it.
 *
 * Rates are standard USD per million tokens, matching provider list prices.
 * They move: the bundled table is a convenience so the page works out of the
 * box, not a source of truth, and a user override always wins.
 * The ledger aggregates requests by model and loses individual prompt sizes
 * and service tiers. Long-context and speed-tier adjustments cannot be
 * reconstructed from those totals; consumers must label this as a standard-
 * rate estimate. In particular, never apply a per-request context threshold
 * to a model's cumulative input count.
 *
 * Cost is computed from four separate counters because cache reads and cache
 * writes are priced very differently from fresh input — on a long-running
 * agent session cached reads dominate token volume, so folding them into one
 * input rate would overstate spend by roughly an order of magnitude.
 */

import * as DateTime from "effect/DateTime";

export interface ModelRate {
  /** USD per million fresh (uncached) input tokens. */
  readonly input: number;
  /** USD per million cached input tokens read back. */
  readonly cachedInput: number;
  /** USD per million cache-write tokens, or null when no per-token rate is published. */
  readonly cacheWrite: number | null;
  /** USD per million output tokens, reasoning included. */
  readonly output: number;
}

export interface TokenCountsForCost {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteInputTokens: number;
  /** Verified disjoint subsets; missing fields do not describe the remaining writes. */
  readonly cacheWrite5mInputTokens?: number | undefined;
  readonly cacheWrite1hInputTokens?: number | undefined;
  readonly outputTokens: number;
}

/**
 * Bundled rates, keyed by a normalized model id. Entries are matched by exact
 * id first, then by longest matching prefix, so dated releases
 * (`claude-opus-4-5-20260101`) inherit their family's rate without an entry
 * each. Keep prefixes specific enough that a cheaper sibling cannot absorb an
 * expensive model's traffic.
 */
const BUNDLED_RATES: ReadonlyArray<readonly [prefix: string, rate: ModelRate]> = [
  // Anthropic standard global rates, with TTL multipliers verified 2026-10-27:
  // https://platform.claude.com/docs/en/about-claude/pricing
  // These are 5-minute cache-write rates. Verified one-hour writes use the
  // documented 2x base input rate; unclassified writes use this fallback rate.
  // Fast mode and regional processing remain outside this estimate.
  // Verified 2026-12-21: https://platform.claude.com/docs/en/models/opus-5-6/overview.
  // Without its own row, the claude-opus-5 prefix would absorb Opus 5.6 at
  // Opus 5's higher rates.
  ["claude-opus-5-6", { input: 4, cachedInput: 0.2, cacheWrite: 5, output: 20 }],
  ["claude-opus-5-5", { input: 4, cachedInput: 0.2, cacheWrite: 5, output: 20 }],
  ["claude-opus-5", { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 25 }],
  ["claude-opus-4-8", { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 25 }],
  ["claude-opus-4-7", { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 25 }],
  ["claude-opus-4-6", { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 25 }],
  ["claude-opus-4-5", { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 25 }],
  ["claude-opus-4", { input: 15, cachedInput: 1.5, cacheWrite: 18.75, output: 75 }],
  ["claude-opus", { input: 15, cachedInput: 1.5, cacheWrite: 18.75, output: 75 }],
  // Verified 2026-10-11: https://www.anthropic.com/claude-haiku-5-5.
  // The October 7 cache-read reduction applies to Sonnet 5.5 only. Its longer
  // prefix must not change historical Sonnet 5's separate standard rate.
  ["claude-sonnet-5-5", { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 }],
  // Verified 2026-12-21: https://platform.claude.com/docs/en/models/sonnet-5-6/overview.
  // Sonnet 5.6 keeps Sonnet 5.5's reduced cache reads, not Sonnet 5's prefix rate.
  ["claude-sonnet-5-6", { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 }],
  ["claude-sonnet-5", { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 10 }],
  ["claude-sonnet", { input: 3, cachedInput: 0.3, cacheWrite: 3.75, output: 15 }],
  // Haiku 5.5's standard baseline covers prompts up to 100K tokens. Individual
  // longer prompts use 5x rates, but aggregate ledger input is not a request
  // size: applying that threshold here would misprice many small requests.
  // Keep this explicitly a standard-rate estimate, not a reconstructed bill;
  // user overrides remain authoritative, and cache writes use the 5m rate.
  ["claude-haiku-5-5", { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 }],
  ["claude-haiku-4-5", { input: 1, cachedInput: 0.1, cacheWrite: 1.25, output: 5 }],
  ["claude-haiku", { input: 0.8, cachedInput: 0.08, cacheWrite: 1, output: 4 }],
  // Verified 2026-11-10: https://platform.claude.com/docs/en/models/fable-5-2/overview.
  // Fable 5.2 has its own lower baseline; the existing verified Claude TTL
  // calculation charges its one-hour cache writes at 2x input ($16/M).
  // Keep historical 5/5.1 rates and user-entered overrides independent.
  ["claude-fable-5-2", { input: 8, cachedInput: 0.2, cacheWrite: 10, output: 40 }],
  // Fable 5.1 cuts cache reads from 0.1x to 0.025x of base input, so keep its
  // longer prefix separate from the Fable 5 family fallback.
  ["claude-fable-5-1", { input: 10, cachedInput: 0.25, cacheWrite: 12.5, output: 50 }],
  ["claude-fable", { input: 10, cachedInput: 1, cacheWrite: 12.5, output: 50 }],
  ["claude", { input: 3, cachedInput: 0.3, cacheWrite: 3.75, output: 15 }],
  // OpenAI
  // Astra 6.3 uses the standard short-context, 30-minute cache-write rates.
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra
  ["gpt-6.3-astra", { input: 8, cachedInput: 0.4, cacheWrite: 10, output: 40 }],
  // Verified 2026-11-18 against the separate official model pages:
  // https://developers.openai.com/api/docs/models/gpt-6.2-astra
  // https://developers.openai.com/api/docs/models/gpt-6.2-sol
  // These standard short-context rates use 30-minute cache writes. Keep
  // historical model families unchanged; aggregate totals cannot identify
  // individual long-context requests, speed tiers or 12-hour cache writes.
  ["gpt-6.2-astra", { input: 8, cachedInput: 0.4, cacheWrite: 10, output: 40 }],
  ["gpt-6.2-sol", { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 }],
  // Verified 2026-09-05: https://developers.openai.com/api/docs/models/gpt-6-astra
  // Astra has its own rates; it must not inherit the legacy generic GPT rate.
  // Requests above 272k input use 2x input/cache and 1.5x output rates, and
  // Fast uses 2x applicable rates. Those request-level dimensions are absent
  // from the usage ledger, so this entry is explicitly the standard baseline.
  ["gpt-6-astra", { input: 10, cachedInput: 1, cacheWrite: 12.5, output: 50 }],
  // Verified 2026-09-30: https://developers.openai.com/api/docs/models/gpt-6.1-sol
  // Sol 6.1 cache reads are 5% of fresh input, rather than Sol 6's 10%.
  // Keep its exact family separate from older Sol and the generic GPT fallback;
  // service-tier and per-request long-context premiums remain excluded above.
  ["gpt-6.1-sol", { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 }],
  // Verified 2026-10-27: https://developers.openai.com/api/docs/models/gpt-6.1-terra
  // This is the standard short-context rate with 30-minute cache writes.
  // Individual long-context requests, service tiers and 12-hour cache writes
  // cannot be reconstructed from aggregate usage and are not included here.
  ["gpt-6.1-terra", { input: 1, cachedInput: 0.05, cacheWrite: 1.25, output: 5 }],
  // Released 2026-09-22; https://developers.openai.com/api/docs/pricing.
  // Keep distinct prefixes so new Sol/Luna usage cannot inherit GPT-5 rates.
  ["gpt-6-sol", { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 10 }],
  ["gpt-6-luna", { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 }],
  // Verified 2026-09-23 against each model's official API page. GPT-5.6
  // remains selectable during rollout.
  // Sol's promotional pricing is promised through at least 2026-11-21.
  ["gpt-5.6-sol", { input: 4, cachedInput: 0.4, cacheWrite: 5, output: 20 }],

  // Verified 2026-10-23: standard short-context rates use the 30m cache-write
  // column, not the distinct 12h price. The API's deprecated Daybreak aliases
  // currently map Blue to 5.6 Sol and Red to 5.6 Cyber; these pricing rows do
  // not infer native availability/entitlement or change request routing.
  // Keep only the known alias prefixes, not a generic Daybreak price. Alias
  // targets can change, so re-audit their published mapping on provider updates.
  // https://developers.openai.com/api/docs/pricing
  // https://developers.openai.com/api/docs/models/gpt-daybreak-blue-latest
  // https://developers.openai.com/api/docs/models/gpt-daybreak-red-latest
  ["gpt-5.6-cyber", { input: 12.5, cachedInput: 1.25, cacheWrite: 15.625, output: 75 }],

  ["gpt-daybreak-blue-latest", { input: 4, cachedInput: 0.4, cacheWrite: 5, output: 20 }],
  ["gpt-daybreak-red-latest", { input: 12.5, cachedInput: 1.25, cacheWrite: 15.625, output: 75 }],
  ["gpt-5.6-terra", { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 12 }],
  ["gpt-5.6-luna", { input: 0.2, cachedInput: 0.02, cacheWrite: 0.25, output: 1.2 }],
  ["gpt-5", { input: 1.25, cachedInput: 0.125, cacheWrite: 1.25, output: 10 }],
  ["gpt-4.1", { input: 2, cachedInput: 0.5, cacheWrite: 2, output: 8 }],
  ["gpt-4o", { input: 2.5, cachedInput: 1.25, cacheWrite: 2.5, output: 10 }],
  ["o3", { input: 2, cachedInput: 0.5, cacheWrite: 2, output: 8 }],
  ["gpt", { input: 1.25, cachedInput: 0.125, cacheWrite: 1.25, output: 10 }],
  // Grok Build's concrete model IDs use different cache-read discounts.
  // Standard API prices as of 2026-12-20. The ledger has no per-call 200k
  // boundary or separate cache-write price. Leave the legacy alias alone.
  // https://docs.grok.com/developers/models/grok-4.6
  // https://docs.grok.com/developers/models/grok-4.5
  ["grok-4.6", { input: 2, cachedInput: 0.5, cacheWrite: null, output: 6 }],
  ["grok-4.5", { input: 2, cachedInput: 0.3, cacheWrite: null, output: 6 }],
  ["grok", { input: 3, cachedInput: 0.75, cacheWrite: 3, output: 15 }],
];

interface ModelRateSchedule {
  readonly initial: ModelRate;
  readonly change?: { readonly day: string; readonly rate: ModelRate };
}

// Standard Gemini API rates verified 2026-11-29 at https://aistudio.google.com/docs/pricing.
// Implicit cache reads have a token price. Explicit cache storage is measured in token-hours.
const carbonAndArgon: ModelRateSchedule = {
  initial: { input: 2, cachedInput: 0.1, cacheWrite: null, output: 10 },
  change: { day: "2026-12-01", rate: { input: 4, cachedInput: 0.2, cacheWrite: null, output: 20 } },
};
const GEMINI_RATES = new Map<string, ModelRateSchedule>([
  ["gemini-4-neon", { initial: { input: 3, cachedInput: 0.15, cacheWrite: null, output: 15 } }],
  [
    "gemini-4-hydrogen",
    { initial: { input: 1.5, cachedInput: 0.075, cacheWrite: null, output: 7.5 } },
  ],
  // Standard text rates verified 2026-12-20 at https://aistudio.google.com/docs/pricing#gemini-helium.
  ["gemini-helium", { initial: { input: 1.5, cachedInput: 0.075, cacheWrite: null, output: 7.5 } }],
  ["gemini-4-carbon", carbonAndArgon],
  ["gemini-4-argon", carbonAndArgon],
  [
    "gemini-3.8-flash",
    {
      initial: { input: 0.75, cachedInput: 0.075, cacheWrite: null, output: 3.75 },
      change: {
        day: "2027-01-01",
        rate: { input: 1.5, cachedInput: 0.15, cacheWrite: null, output: 7.5 },
      },
    },
  ],
]);

function geminiSchedule(id: string): ModelRateSchedule | undefined {
  if (!id.startsWith("gemini-")) return undefined;
  // Antigravity also spells its documented thinking levels as model suffixes.
  // Strip Extra only for models that actually offer it in Antigravity.
  if (
    id === "gemini-4-neon-xhigh" ||
    id === "gemini-4-hydrogen-xhigh" ||
    id === "gemini-helium-xhigh"
  ) {
    return GEMINI_RATES.get(id.slice(0, -"-xhigh".length));
  }
  return GEMINI_RATES.get(id.replace(/-(low|medium|high)$/, ""));
}

export function normalizeModelId(model: string): string {
  return model.trim().toLowerCase();
}

/**
 * Resolve a rate for `model`, preferring a user override. Returns undefined
 * when nothing matches or a published price change requires a recorded day.
 */
export function resolveModelRate(
  model: string,
  overrides?: Readonly<Record<string, ModelRate>>,
  day?: string,
): ModelRate | undefined {
  return resolveModelRateSelection(model, overrides, day)?.rate;
}

/** Preserve whether the matched rate is a user override: it applies to all writes. */
function resolveModelRateSelection(
  model: string,
  overrides?: Readonly<Record<string, ModelRate>>,
  day?: string,
): { rate: ModelRate; overridden: boolean } | undefined {
  const id = normalizeModelId(model);
  if (id.length === 0) return undefined;

  if (overrides) {
    // Model names are provider-controlled; inherited object properties are
    // never user-entered pricing overrides.
    const exact = Object.hasOwn(overrides, id) ? overrides[id] : undefined;
    if (exact) return { rate: exact, overridden: true };
    // Overrides match by prefix too, so one entry can cover a whole family.
    let best: { length: number; rate: ModelRate } | undefined;
    for (const [key, rate] of Object.entries(overrides)) {
      const normalized = normalizeModelId(key);
      if (normalized.length > 0 && id.startsWith(normalized)) {
        if (!best || normalized.length > best.length) {
          best = { length: normalized.length, rate };
        }
      }
    }
    if (best) return { rate: best.rate, overridden: true };
  }

  const schedule = geminiSchedule(id);
  if (schedule) {
    if (!schedule.change) return { rate: schedule.initial, overridden: false };
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
    const utc = Date.parse(day);
    if (!Number.isFinite(utc) || DateTime.formatIsoDateUtc(DateTime.makeUnsafe(utc)) !== day)
      return undefined;
    return {
      rate: day < schedule.change.day ? schedule.initial : schedule.change.rate,
      overridden: false,
    };
  }

  let match: { length: number; rate: ModelRate } | undefined;
  for (const [prefix, rate] of BUNDLED_RATES) {
    if (id.startsWith(prefix) && (!match || prefix.length > match.length)) {
      match = { length: prefix.length, rate };
    }
  }
  return match ? { rate: match.rate, overridden: false } : undefined;
}

const PER_MILLION = 1_000_000;

/**
 * Subtotal in USD for one model's priced counters. rollUpCost tracks their coverage.
 *
 * `cachedInputTokens` and `cacheWriteInputTokens` are subsets of
 * `inputTokens`, so fresh input is the remainder. Clamping at zero keeps a
 * provider that reports a cache figure larger than its own input total (or a
 * day recorded before the token-detail migration) from producing a negative
 * charge.
 */
export function computeModelCost(
  counts: TokenCountsForCost,
  rate: ModelRate,
  cacheWrite1hRate?: number,
): number {
  const cached = Math.max(0, counts.cachedInputTokens);
  const written = Math.max(0, counts.cacheWriteInputTokens);
  const fresh = Math.max(0, counts.inputTokens - cached - written);
  return (
    (fresh * rate.input +
      cached * rate.cachedInput +
      cacheWriteCost(counts, rate, cacheWrite1hRate) +
      Math.max(0, counts.outputTokens) * rate.output) /
    PER_MILLION
  );
}

/** Refuse malformed detail rather than moving an unknown token into a known TTL. */
function knownCacheWrites(counts: TokenCountsForCost): { oneHour: number; unknown: number } {
  const total = counts.cacheWriteInputTokens;
  const fiveMinutes = counts.cacheWrite5mInputTokens ?? 0;
  const oneHour = counts.cacheWrite1hInputTokens ?? 0;
  if (
    !Number.isSafeInteger(total) ||
    total < 0 ||
    !Number.isSafeInteger(fiveMinutes) ||
    fiveMinutes < 0 ||
    !Number.isSafeInteger(oneHour) ||
    oneHour < 0 ||
    fiveMinutes > total ||
    oneHour > total - fiveMinutes
  )
    return { oneHour: 0, unknown: Math.max(0, total) };
  return { oneHour, unknown: total - fiveMinutes - oneHour };
}

function cacheWriteCost(counts: TokenCountsForCost, rate: ModelRate, oneHourRate?: number): number {
  if (rate.cacheWrite === null) return 0;
  const written = Math.max(0, counts.cacheWriteInputTokens);
  const { oneHour } = knownCacheWrites(counts);
  return (written - oneHour) * rate.cacheWrite + oneHour * (oneHourRate ?? rate.cacheWrite);
}

export interface CostRollup {
  /** Total USD across every priced model. */
  readonly cost: number;
  /** Tokens belonging to models we could price. */
  readonly pricedTokens: number;
  /** Tokens belonging to models we could not price. */
  readonly unpricedTokens: number;
  /**
   * What a run would have cost with no cache at all, minus what it did cost.
   * Cache-write premiums are deducted from read discounts. This can be
   * negative while a cache is being populated, before later reads pay back
   * the write premium. Meaningful only for rows carrying cache counters.
   */
  readonly cacheSavings: number;
  /** Native settled costs included in `cost`; absent for estimate-only ledgers. */
  readonly reportedCost?: number;
  /** Claude writes without a proven TTL, estimated at the ordinary write rate. */
  readonly unknownCacheWriteTokens?: number;
}

const EMPTY_ROLLUP: CostRollup = {
  cost: 0,
  pricedTokens: 0,
  unpricedTokens: 0,
  cacheSavings: 0,
};

export interface CostableEntry extends TokenCountsForCost {
  readonly model: string;
  readonly provider?: string | undefined;
  readonly day?: string | undefined;
  readonly reportedCost?: { readonly microusd: string; readonly tokens: number } | undefined;
}

type DatedEntry = CostableEntry & { readonly day: string };

// A model's lifetime counters can predate daily attribution. Only changing
// rates need the split. Match the exact recorded provider and model on both sides.
function pricingHistoryKey(entry: CostableEntry): string {
  return JSON.stringify([entry.provider, entry.model]);
}

export function indexModelPricingDays(days: readonly DatedEntry[] | undefined) {
  const index = new Map<string, DatedEntry[]>();
  for (const row of days ?? []) {
    if (!geminiSchedule(normalizeModelId(row.model))?.change) continue;
    const key = pricingHistoryKey(row);
    const rows = index.get(key);
    if (rows) rows.push(row);
    else index.set(key, [row]);
  }
  return index;
}

/** A dated subset must fit within each disjoint lifetime counter before it can explain any cost. */
function daysFitTotal(entry: CostableEntry, days: readonly DatedEntry[]): boolean {
  let fresh = entry.inputTokens - entry.cachedInputTokens - entry.cacheWriteInputTokens;
  let cached = entry.cachedInputTokens;
  let written = entry.cacheWriteInputTokens;
  let output = entry.outputTokens;
  for (const row of days) {
    const dailyFresh = row.inputTokens - row.cachedInputTokens - row.cacheWriteInputTokens;
    if (dailyFresh < 0) return false;
    fresh -= dailyFresh;
    cached -= row.cachedInputTokens;
    written -= row.cacheWriteInputTokens;
    output -= row.outputTokens;
  }
  return fresh >= 0 && cached >= 0 && written >= 0 && output >= 0;
}

/** Sum cost across entries, tracking how much of the volume we could price. */
export function rollUpCost(
  entries: readonly CostableEntry[],
  overrides?: Readonly<Record<string, ModelRate>>,
  history?: ReadonlyMap<string, readonly DatedEntry[]>,
): CostRollup {
  if (entries.length === 0) return EMPTY_ROLLUP;

  let cost = 0;
  let pricedTokens = 0;
  let unpricedTokens = 0;
  let cacheSavings = 0;
  let reportedCost: number | undefined;
  let unknownCacheWriteTokens = 0;

  for (const entry of entries) {
    // inputTokens already contains the cache subsets.
    const tokens = Math.max(0, entry.inputTokens) + Math.max(0, entry.outputTokens);
    if (entry.reportedCost !== undefined) {
      const receipt = entry.reportedCost;
      // Persistence/RPC retain exact decimals. Only bounded presentation
      // values become doubles; malformed or enormous amounts remain unpriced.
      if (
        /^(0|[1-9][0-9]{0,99})$/.test(receipt.microusd) &&
        Number.isSafeInteger(receipt.tokens) &&
        receipt.tokens >= 0 &&
        receipt.tokens <= tokens &&
        BigInt(receipt.microusd) <= BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        const amount = Number(receipt.microusd) / PER_MILLION;
        reportedCost = (reportedCost ?? 0) + amount;
        cost += amount;
        pricedTokens += receipt.tokens;
        unpricedTokens += tokens - receipt.tokens;
      } else unpricedTokens += tokens;
      continue;
    }
    // A similarly named upstream model does not prove an aggregator's billing rate.
    // Await native settlement instead of pricing it with another provider's table.
    if (entry.provider === "axiom" || entry.provider === "opencode") {
      unpricedTokens += tokens;
      continue;
    }
    const selection = resolveModelRateSelection(entry.model, overrides, entry.day);
    // Antigravity can route Claude and other third-party models. Their
    // names do not establish direct API cache semantics or prices. Retain
    // recorded token volume and honor user rates and native receipts.
    if (
      entry.provider === "gemini" &&
      selection &&
      !selection.overridden &&
      !geminiSchedule(normalizeModelId(entry.model))
    ) {
      unpricedTokens += tokens;
      continue;
    }
    if (selection === undefined) {
      const days = entry.day === undefined ? history?.get(pricingHistoryKey(entry)) : undefined;
      if (days && daysFitTotal(entry, days)) {
        const dated = rollUpCost(days, overrides);
        cost += dated.cost;
        cacheSavings += dated.cacheSavings;
        pricedTokens += dated.pricedTokens;
        unpricedTokens += tokens - dated.pricedTokens;
        if (dated.reportedCost !== undefined)
          reportedCost = (reportedCost ?? 0) + dated.reportedCost;
      } else unpricedTokens += tokens;
      continue;
    }
    const rate = selection.rate;
    // Only a Claude-owned row with a bundled Claude rate can use the
    // provider's published 1h multiplier. A custom rate governs all writes.
    const isClaude = entry.provider === "claudeAgent";
    const oneHourRate =
      isClaude && !selection.overridden && normalizeModelId(entry.model).startsWith("claude")
        ? 2 * rate.input
        : undefined;
    if (isClaude) unknownCacheWriteTokens += knownCacheWrites(entry).unknown;
    const written = Math.max(0, entry.cacheWriteInputTokens);
    const unpricedWrites =
      rate.cacheWrite === null ? Math.min(written, Math.max(0, entry.inputTokens)) : 0;
    pricedTokens += tokens - unpricedWrites;
    unpricedTokens += unpricedWrites;
    const actual = computeModelCost(entry, rate, oneHourRate);
    cost += actual;

    // Compare the same processed input with caching disabled: cache reads
    // save the difference from fresh input, while writes pay a premium over
    // fresh input. Preserve negative values so a write-heavy session cannot
    // look like it has already realized the later cache-read saving.
    const cached = Math.max(0, entry.cachedInputTokens);
    cacheSavings +=
      (cached * (rate.input - rate.cachedInput) +
        (rate.cacheWrite === null ? 0 : written * rate.input) -
        cacheWriteCost(entry, rate, oneHourRate)) /
      PER_MILLION;
  }

  return {
    cost,
    pricedTokens,
    unpricedTokens,
    cacheSavings,
    ...(reportedCost !== undefined ? { reportedCost } : {}),
    ...(unknownCacheWriteTokens > 0 ? { unknownCacheWriteTokens } : {}),
  };
}
