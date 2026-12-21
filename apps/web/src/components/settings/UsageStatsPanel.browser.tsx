vi.mock("../../environments/workspace", () => ({
  useWorkspaceEnvironmentId: () => null,
  useIsSavedRemoteEnvironment: () => false,
  readWorkspaceEnvironmentId: () => null,
}));
import "../../index.css";

import {
  ProviderDriverKind,
  type UsageStatsDay,
  type UsageStatsGetResult,
  type UsageStatsTokenBreakdownEntry,
  type UsageStatsTotals,
} from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";

import { resetUsageStatsDetailResourceForTests } from "../stats/usageStatsDetailResource";
import { UsageCostContent } from "./UsageCostSection";
import { UsageDashboard, UsageStatsPanel } from "./UsageStatsPanel";

/** Independent time observations deliberately do not follow token-row values. */
function createModelTimeUsageDetail(): UsageStatsGetResult {
  const codex = ProviderDriverKind.make("codex");
  const claude = ProviderDriverKind.make("claudeAgent");
  return {
    ...createRangeUsageDetail(),
    modelGeneratingTime: {
      startedAt: "2026-04-23T00:00:00.000Z",
      totals: [
        { provider: codex, model: "gpt-5.6-codex", generatingMs: 40 * 3_600_000 },
        { provider: claude, model: "claude-opus-5", generatingMs: 180_000 },
        { provider: codex, model: "gpt-4.1", generatingMs: 60_000 },
        { provider: codex, model: "waiting-only", generatingMs: 20 * 3_600_000 },
      ],
      days: [
        { day: "2026-04-23", provider: codex, model: "gpt-4.1", generatingMs: 60_000 },
        { day: "2026-06-22", provider: claude, model: "claude-opus-5", generatingMs: 0 },
        { day: "2026-07-15", provider: codex, model: "gpt-5.6-codex", generatingMs: 3_601_000 },
        { day: "2026-07-21", provider: codex, model: "gpt-5.6-codex", generatingMs: 5_400_000 },
        {
          day: "2026-07-20",
          provider: codex,
          model: "waiting-only",
          generatingMs: 16 * 3_600_000 + 123_000,
        },
      ],
    },
  };
}

const usageHarness = vi.hoisted(() => {
  let detail: unknown;
  let snapshot: unknown;
  const snapshotListeners = new Set<(event: unknown) => void>();
  const connectionListeners = new Set<(event: { reconnected: boolean }) => void>();
  const updateSettings = vi.fn();
  const getUsageStats = vi.fn(async () => detail);
  const subscribeConnectionOpened = vi.fn((listener: (event: { reconnected: boolean }) => void) => {
    connectionListeners.add(listener);
    return () => connectionListeners.delete(listener);
  });
  const subscribeUsageStats = vi.fn((nextListener: (event: unknown) => void) => {
    snapshotListeners.add(nextListener);
    nextListener(snapshot);
    return () => snapshotListeners.delete(nextListener);
  });

  const registryListeners = new Set<() => void>();
  const makeConnection = () => ({
    environmentId: "primary-fixture",
    client: { server: { getUsageStats, subscribeUsageStats }, subscribeConnectionOpened },
  });
  let current: ReturnType<typeof makeConnection> | null = makeConnection();
  return {
    updateSettings,
    getUsageStats,
    subscribeConnectionOpened,
    subscribeUsageStats,
    snapshotListeners,
    registryListeners,
    current: () => current,
    replace(next: UsageStatsGetResult | null) {
      current = next ? makeConnection() : null;
      detail = snapshot = next;
      for (const listener of registryListeners) listener();
    },
    reset(nextDetail: unknown, nextSnapshot: unknown) {
      current = makeConnection();
      detail = nextDetail;
      snapshot = nextSnapshot;
      updateSettings.mockReset();
      getUsageStats.mockClear();
      subscribeConnectionOpened.mockClear();
      subscribeUsageStats.mockClear();
      snapshotListeners.clear();
      connectionListeners.clear();
    },
    emitSnapshot(nextSnapshot: unknown) {
      snapshot = nextSnapshot;
      for (const listener of snapshotListeners) listener(snapshot);
    },
    refreshDetail(nextDetail: unknown) {
      detail = nextDetail;
      for (const listener of connectionListeners) listener({ reconnected: true });
    },
  };
});

vi.mock("../../environments/runtime", () => ({
  readEnvironmentConnection: (id: string) =>
    id === "primary-fixture" ? usageHarness.current() : null,
  subscribeEnvironmentConnections(listener: () => void) {
    usageHarness.registryListeners.add(listener);
    return () => usageHarness.registryListeners.delete(listener);
  },
  getPrimaryEnvironmentConnection: () => {
    const current = usageHarness.current();
    if (!current) throw new Error("Offline");
    return current;
  },
}));

vi.mock("../../hooks/useSettings", () => ({
  useSettings: (
    selector?: (settings: {
      usageStatsEnabled: boolean;
      modelPricingOverrides: undefined;
    }) => unknown,
  ) => {
    const settings = { usageStatsEnabled: true, modelPricingOverrides: undefined };
    return selector ? selector(settings) : settings;
  },
  useUpdateSettings: () => ({ updateSettings: usageHarness.updateSettings }),
}));

const totals = {
  generatingMs: 3_661_000,
  inputTokens: 2_750_000,
  cachedInputTokens: 1_250_000,
  cacheWriteInputTokens: 250_000,
  outputTokens: 250_000,
  reasoningOutputTokens: 50_000,
  userMessages: 42,
};

const snapshot = {
  totals,
  today: {
    day: "2026-07-21",
    generatingMs: 61_000,
    inputTokens: 325_000,
    cachedInputTokens: 125_000,
    cacheWriteInputTokens: 25_000,
    outputTokens: 25_000,
    reasoningOutputTokens: 5_000,
    userMessages: 4,
  },
  activeSessionCount: 0,
  collectionEnabled: true,
  asOfMs: Date.now(),
};

function createUsageDetail(): UsageStatsGetResult {
  // This fixture represents one recorded day. Its ledger and daily model
  // rows must carry the same counts as the aggregate so the default 30-day
  // view does not accidentally exercise the old lifetime-only behavior.
  const today = { ...snapshot.today, ...totals };
  const tokenBreakdown = [
    {
      provider: "codex",
      model: "gpt-5.6-codex",
      inputTokens: 1_500_000,
      cachedInputTokens: 750_000,
      cacheWriteInputTokens: 100_000,
      outputTokens: 100_000,
      reasoningOutputTokens: 20_000,
    },
    {
      provider: "codex",
      model: "gpt-5.6-codex-mini",
      inputTokens: 500_000,
      cachedInputTokens: 250_000,
      cacheWriteInputTokens: 50_000,
      outputTokens: 25_000,
      reasoningOutputTokens: 5_000,
    },
    {
      provider: "claudeAgent",
      model: "claude-opus-5",
      inputTokens: 750_000,
      cachedInputTokens: 250_000,
      cacheWriteInputTokens: 100_000,
      outputTokens: 75_000,
      reasoningOutputTokens: 25_000,
    },
  ];
  return {
    ...snapshot,
    today,
    days: [today],
    tokenBreakdown,
    tokenBreakdownDays: tokenBreakdown.map((entry) => ({ ...entry, day: today.day })),
  } as unknown as UsageStatsGetResult;
}

const emptyTotals: UsageStatsTotals = {
  generatingMs: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
  userMessages: 0,
};

function sumTotals(rows: ReadonlyArray<UsageStatsTotals>): UsageStatsTotals {
  return rows.reduce(
    (sum, row) => ({
      generatingMs: sum.generatingMs + row.generatingMs,
      inputTokens: sum.inputTokens + row.inputTokens,
      cachedInputTokens: sum.cachedInputTokens + row.cachedInputTokens,
      cacheWriteInputTokens: sum.cacheWriteInputTokens + row.cacheWriteInputTokens,
      outputTokens: sum.outputTokens + row.outputTokens,
      reasoningOutputTokens: sum.reasoningOutputTokens + row.reasoningOutputTokens,
      userMessages: sum.userMessages + row.userMessages,
    }),
    emptyTotals,
  );
}

/**
 * Boundary days have distinct providers and cache/output proportions. The
 * absent calendar days are intentional: a range is a calendar interval,
 * never the last N stored rows. July 20 also has real unattributed traffic,
 * while the lifetime-only Grok row predates the daily attribution ledger.
 */
function createRangeUsageDetail(): UsageStatsGetResult {
  const attributedDays = [
    {
      day: "2026-04-22",
      provider: "codex",
      model: "gpt-4o",
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 100_000,
      reasoningOutputTokens: 70_000,
      generatingMs: 420_000,
      userMessages: 7,
    },
    {
      day: "2026-04-23",
      provider: "codex",
      model: "gpt-4.1",
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 100_000,
      reasoningOutputTokens: 60_000,
      generatingMs: 360_000,
      userMessages: 6,
    },
    {
      day: "2026-06-21",
      provider: "opencode",
      model: "unknown-local-model",
      inputTokens: 1_000_000,
      cachedInputTokens: 250_000,
      cacheWriteInputTokens: 0,
      outputTokens: 100_000,
      reasoningOutputTokens: 50_000,
      generatingMs: 300_000,
      userMessages: 5,
    },
    {
      day: "2026-06-22",
      provider: "claudeAgent",
      model: "claude-opus-5",
      inputTokens: 1_000_000,
      cachedInputTokens: 500_000,
      cacheWriteInputTokens: 100_000,
      outputTokens: 100_000,
      reasoningOutputTokens: 40_000,
      generatingMs: 240_000,
      userMessages: 4,
    },
    {
      day: "2026-07-14",
      provider: "claudeAgent",
      model: "claude-opus-5",
      inputTokens: 2_000_000,
      cachedInputTokens: 1_000_000,
      cacheWriteInputTokens: 0,
      outputTokens: 200_000,
      reasoningOutputTokens: 30_000,
      generatingMs: 180_000,
      userMessages: 3,
    },
    {
      day: "2026-07-15",
      provider: "codex",
      model: "gpt-5.6-codex",
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 100_000,
      reasoningOutputTokens: 20_000,
      generatingMs: 120_000,
      userMessages: 2,
    },
    {
      day: "2026-07-21",
      provider: "codex",
      model: "gpt-5.6-codex",
      inputTokens: 1_000_000,
      cachedInputTokens: 500_000,
      cacheWriteInputTokens: 100_000,
      outputTokens: 100_000,
      reasoningOutputTokens: 10_000,
      generatingMs: 60_000,
      userMessages: 1,
    },
  ];
  const days: UsageStatsDay[] = attributedDays.map(
    ({ provider: _provider, model: _model, ...day }) => day,
  );
  days.splice(6, 0, {
    ...emptyTotals,
    day: "2026-07-20",
    inputTokens: 500_000,
    outputTokens: 50_000,
    reasoningOutputTokens: 5_000,
    generatingMs: 30_000,
    userMessages: 1,
  });
  const tokenBreakdownDays = attributedDays.map(
    ({ generatingMs: _time, userMessages: _messages, ...entry }) => ({
      ...entry,
      provider: ProviderDriverKind.make(entry.provider),
    }),
  );
  const lifetimeOnly = {
    ...emptyTotals,
    inputTokens: 750_000,
    outputTokens: 75_000,
    reasoningOutputTokens: 7_500,
    generatingMs: 450_000,
    userMessages: 8,
  };
  const lifetimeByModel = new Map<string, UsageStatsTokenBreakdownEntry>();
  for (const { day: _day, ...entry } of tokenBreakdownDays) {
    const key = `${entry.provider}:${entry.model}`;
    const previous = lifetimeByModel.get(key);
    lifetimeByModel.set(
      key,
      previous
        ? {
            ...entry,
            inputTokens: previous.inputTokens + entry.inputTokens,
            cachedInputTokens: previous.cachedInputTokens + entry.cachedInputTokens,
            cacheWriteInputTokens: previous.cacheWriteInputTokens + entry.cacheWriteInputTokens,
            outputTokens: previous.outputTokens + entry.outputTokens,
            reasoningOutputTokens: previous.reasoningOutputTokens + entry.reasoningOutputTokens,
          }
        : entry,
    );
  }
  const tokenBreakdown = [...lifetimeByModel.values()];
  tokenBreakdown.push({
    provider: ProviderDriverKind.make("grok"),
    model: "grok-legacy-model",
    inputTokens: 500_000,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 50_000,
    reasoningOutputTokens: 5_000,
  });
  return {
    ...snapshot,
    totals: sumTotals([...days, lifetimeOnly]),
    today: days.at(-1)!,
    days,
    tokenBreakdown,
    tokenBreakdownDays,
  };
}

function requiredElement(selector: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector);
  expect(element).not.toBeNull();
  return element!;
}

function displayedRawCount(id: string): number {
  const text = requiredElement(`[data-usage-token-full="composition-${id}"]`).textContent ?? "";
  const numeric = text.match(/[\d,]+/)?.[0];
  expect(numeric).toBeDefined();
  return Number(numeric!.replaceAll(",", ""));
}

/** The page-owned "Time generating" card and its chats-sent line. */
function overviewValue(label: "Time generating" | "Chats sent"): string | null {
  if (label === "Chats sent") {
    const text = document.querySelector('[data-usage-overview="chats"]')?.textContent ?? "";
    return text.match(/^[\d,]+/)?.[0] ?? null;
  }
  return document.querySelector('[data-usage-overview="time"]')?.textContent ?? null;
}

/**
 * Generated (output) tokens are shown once, in the token mix beneath the
 * chart; the processed total is the Tokens card above it.
 */
function generatedTokens(): string {
  return displayedRawCount("output").toLocaleString("en-US");
}

function costQualityValue(label: string): string | null {
  const term = Array.from(document.querySelectorAll("dt")).find(
    (entry) => entry.textContent === label,
  );
  expect(term).toBeDefined();
  return term!.nextElementSibling?.textContent ?? null;
}

function providerCostRows() {
  return Array.from(
    document.querySelectorAll<HTMLElement>("[data-usage-provider-cost-value]"),
    (cost) => {
      const heading = cost.parentElement!;
      return {
        provider: heading.firstElementChild!.lastElementChild!.textContent,
        cost: cost.textContent,
        tokens: heading.parentElement!.querySelector("[data-usage-token-full='provider']")!
          .textContent,
      };
    },
  ).toSorted((left, right) => (left.provider ?? "").localeCompare(right.provider ?? ""));
}

function modelCostRows() {
  return Array.from(
    document.querySelectorAll<HTMLElement>("[data-usage-model-cost-value]"),
    (cost) => {
      const row = cost.closest("tr")!;
      return {
        model: row.querySelector("[data-usage-model-label]")!.textContent,
        cost: cost.textContent,
        tokens: row.querySelector("[data-usage-token-full='model']")!.textContent,
      };
    },
  ).toSorted((left, right) => (left.model ?? "").localeCompare(right.model ?? ""));
}

function requiredModelTime(model: string, provider?: string): HTMLElement {
  const row = requiredModelRow(model, provider);
  const time = row.querySelector<HTMLElement>("[data-usage-model-generating-time]");
  expect(time).not.toBeNull();
  return time!;
}

function requiredModelRow(model: string, provider?: string): HTMLElement {
  const row = Array.from(document.querySelectorAll<HTMLElement>("[data-usage-model]")).find(
    (element) =>
      element.dataset.usageModel === model &&
      (provider === undefined || element.dataset.usageProvider === provider),
  );
  expect(row).toBeDefined();
  return row!;
}

function activeActivityCellCount(): number {
  const heatmap = requiredElement('[role="img"][aria-label^="Daily generating time"]');
  return Array.from(heatmap.querySelectorAll<HTMLElement>("div[style]")).filter((cell) =>
    cell.style.backgroundColor.includes("--color-primary"),
  ).length;
}

function unattributedTokens(): string | null {
  return (
    document.querySelector("[data-usage-unattributed-row] [data-usage-token-full='unattributed']")
      ?.textContent ?? null
  );
}

async function hoverActivityCell(day: string): Promise<HTMLElement> {
  // The Activity calendar can be below the fold or still resizing after fresh
  // detail replaces its bounds. A synthetic event bypasses layout stability
  // and leaves the native pointer elsewhere, so a later resize/scroll can
  // correctly retire that stale tooltip anchor. Move the real pointer to the
  // exact actionable cell, as the dedicated ActivityHeatmap fixtures do.
  await page
    .elementLocator(requiredElement(`[data-activity-day="${day}"][data-activity-in-range="true"]`))
    .hover();
  await vi.waitFor(() =>
    expect(requiredElement('[role="tooltip"]').getAttribute("data-activity-tooltip-day")).toBe(day),
  );
  return requiredElement('[role="tooltip"]');
}

const rangeExpectations = {
  "7 days": {
    cost: "$3.94",
    processed: 2_750_000,
    cached: 500_000,
    uncached: 1_900_000,
    output: 250_000,
    reasoning: "35,000 reasoning tokens",
    cachePercent: "20.0% of input",
    cacheSavings: "$0.56",
    priced: "80.0%",
    unpriced: "20.0%",
    chats: "4",
    time: "3m 30s",
    activityDays: 8,
    unattributed: "550,000",
    providers: [{ provider: "Codex", cost: "$3.94", tokens: "2,200,000 tokens" }],
    models: [{ model: "gpt-5.6-codex", cost: "$3.94", tokens: "2,200,000" }],
  },
  "30 days": {
    cost: "$19.81",
    processed: 6_050_000,
    cached: 2_000_000,
    uncached: 3_300_000,
    output: 550_000,
    reasoning: "105,000 reasoning tokens",
    cachePercent: "36.4% of input",
    cacheSavings: "$7.19",
    priced: "90.9%",
    unpriced: "9.1%",
    chats: "11",
    time: "10m 30s",
    activityDays: 8,
    unattributed: "550,000",
    providers: [
      { provider: "Claude", cost: "$15.88", tokens: "3,300,000 tokens" },
      { provider: "Codex", cost: "$3.94", tokens: "2,200,000 tokens" },
    ],
    models: [
      { model: "claude-opus-5", cost: "$15.88", tokens: "3,300,000" },
      { model: "gpt-5.6-codex", cost: "$3.94", tokens: "2,200,000" },
    ],
  },
  "90 days": {
    cost: "$22.61",
    processed: 8_250_000,
    cached: 2_250_000,
    uncached: 5_050_000,
    output: 750_000,
    reasoning: "215,000 reasoning tokens",
    cachePercent: "30.0% of input",
    cacheSavings: "$7.19",
    priced: "80.0%",
    unpriced: "20.0%",
    chats: "22",
    time: "21m 30s",
    activityDays: 8,
    unattributed: "550,000",
    providers: [
      { provider: "Claude", cost: "$15.88", tokens: "3,300,000 tokens" },
      { provider: "Codex", cost: "$6.74", tokens: "3,300,000 tokens" },
      { provider: "OpenCode", cost: "Unpriced", tokens: "1,100,000 tokens" },
    ],
    models: [
      { model: "claude-opus-5", cost: "$15.88", tokens: "3,300,000" },
      { model: "gpt-4.1", cost: "$2.80", tokens: "1,100,000" },
      { model: "gpt-5.6-codex", cost: "$3.94", tokens: "2,200,000" },
      { model: "unknown-local-model", cost: "Unpriced", tokens: "1,100,000" },
    ],
  },
  All: {
    cost: "$28.36",
    processed: 10_175_000,
    cached: 2_250_000,
    uncached: 6_800_000,
    output: 925_000,
    reasoning: "292,500 reasoning tokens",
    cachePercent: "24.3% of input",
    cacheSavings: "$7.19",
    priced: "81.1%",
    unpriced: "18.9%",
    chats: "37",
    time: "36m 00s",
    activityDays: 8,
    unattributed: "825,000",
    providers: [
      { provider: "Claude", cost: "$15.88", tokens: "3,300,000 tokens" },
      { provider: "Codex", cost: "$10.24", tokens: "4,400,000 tokens" },
      { provider: "Grok", cost: "$2.25", tokens: "550,000 tokens" },
      { provider: "OpenCode", cost: "Unpriced", tokens: "1,100,000 tokens" },
    ],
    models: [
      { model: "claude-opus-5", cost: "$15.88", tokens: "3,300,000" },
      { model: "gpt-4.1", cost: "$2.80", tokens: "1,100,000" },
      { model: "gpt-4o", cost: "$3.50", tokens: "1,100,000" },
      { model: "gpt-5.6-codex", cost: "$3.94", tokens: "2,200,000" },
      { model: "grok-legacy-model", cost: "$2.25", tokens: "550,000" },
      { model: "unknown-local-model", cost: "Unpriced", tokens: "1,100,000" },
    ],
  },
} as const;

function expectCostRange(
  label: keyof typeof rangeExpectations,
  chart: "cost" | "tokens" | "unpriced" = "cost",
): void {
  const expected = rangeExpectations[label];
  expect(requiredElement("[data-usage-cost-hero-value]").textContent).toBe(expected.cost);
  for (const id of ["processed", "cached", "uncached", "output"] as const) {
    expect(displayedRawCount(id)).toBe(expected[id]);
  }
  if (chart === "tokens") {
    expect(document.querySelector("[data-usage-daily-cost]")).toBeNull();
    expect(requiredElement("[data-usage-token-full='range']").textContent).toBe(
      `${expected.processed.toLocaleString("en-US")} tokens in range`,
    );
  } else {
    expect(document.querySelector("[data-usage-token-figure='range']")).toBeNull();
    // The lifetime Grok charge ($2.25) has no daily attribution. Every
    // period also contains a day of usage with no known rate.
    const daily = label === "All" ? "$26.11" : expected.cost;
    expect(requiredElement("[data-usage-daily-cost]").textContent).toBe(
      chart === "unpriced" ? "Unpriced" : daily,
    );
  }
  expect(requiredElement("[data-usage-token-full='reasoning']").textContent).toBe(
    expected.reasoning,
  );
  expect(requiredElement("[data-usage-cached-share]").textContent).toContain(expected.cachePercent);
  expect(requiredElement("[data-usage-composition-value='cache-savings']").textContent).toBe(
    expected.cacheSavings,
  );
  // Net cache savings is shown once, in its composition tile.
  expect(document.querySelector("[data-usage-cost-quality-cache-savings]")).toBeNull();
  expect(unattributedTokens()).toBe(expected.unattributed);
  expect(costQualityValue("Priced")).toBe(expected.priced);
  expect(costQualityValue("Unpriced")).toBe(expected.unpriced);
  expect(providerCostRows()).toEqual(expected.providers);
  expect(modelCostRows()).toEqual(expected.models);
}

function expectPanelRange(
  label: keyof typeof rangeExpectations,
  chart: "cost" | "unpriced" = "cost",
): void {
  const expected = rangeExpectations[label];
  expectCostRange(label, chart);
  expect(generatedTokens()).toBe(expected.output.toLocaleString("en-US"));
  expect(overviewValue("Chats sent")).toBe(expected.chats);
  expect(overviewValue("Time generating")).toBe(expected.time);
  expect(activeActivityCellCount()).toBe(expected.activityDays);
}

function settleLayoutCountersImmediately(): void {
  const matchMedia = window.matchMedia.bind(window);
  // Geometry cases exercise the supported reduced-motion path so unrelated
  // odometer timing cannot change measured text widths. Other media queries
  // and the existing intermediate-counter animation test remain unaffected.
  vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    const media = matchMedia(query);
    if (query === "(prefers-reduced-motion: reduce)") {
      Object.defineProperty(media, "matches", { value: true });
    }
    return media;
  });
}

describe("UsageStatsPanel", () => {
  let mounted:
    | (Awaited<ReturnType<typeof render>> & {
        cleanup?: () => Promise<void>;
        unmount?: () => Promise<void>;
      })
    | null = null;
  let originalViewport = { height: window.innerHeight, width: window.innerWidth };
  let originalRootFontSize = "";
  let originalRootFontPriority = "";
  let detailPollCallbacks = new Map<number, () => void>();

  beforeEach(() => {
    originalViewport = { height: window.innerHeight, width: window.innerWidth };
    originalRootFontSize = document.documentElement.style.getPropertyValue("font-size");
    originalRootFontPriority = document.documentElement.style.getPropertyPriority("font-size");
    resetUsageStatsDetailResourceForTests();
    usageHarness.reset(createUsageDetail(), snapshot);
    detailPollCallbacks = new Map();
    let nextPollId = -1;
    const setInterval = window.setInterval.bind(window);
    const clearInterval = window.clearInterval.bind(window);
    // Own only the detail resource's five-second polling boundary. A full CI
    // browser run can take longer than five seconds to inspect all calendar
    // ranges; that legitimate refresh must not be mistaken for a range-triggered
    // request. The RAF odometer, tooltip timers, browser layout, and
    // reconnect-triggered requests remain real.
    vi.spyOn(window, "setInterval").mockImplementation((handler, delay, ...args) => {
      if (delay !== 5_000) {
        return setInterval(handler, delay, ...args) as unknown as ReturnType<
          typeof window.setInterval
        >;
      }
      if (typeof handler !== "function") throw new Error("Expected a usage polling callback");
      // Browser-owned timer handles are positive; these private negative ids
      // cannot alias the real timers delegated above or escape this fixture.
      const id = nextPollId--;
      detailPollCallbacks.set(id, () => handler(...args));
      return id as unknown as ReturnType<typeof window.setInterval>;
    });
    vi.spyOn(window, "clearInterval").mockImplementation((id) => {
      if (typeof id === "number" && detailPollCallbacks.delete(id)) return;
      clearInterval(id);
    });
  });

  afterEach(async () => {
    const teardown = mounted?.cleanup ?? mounted?.unmount;
    await teardown?.call(mounted).catch(() => {});
    mounted = null;
    document.body.innerHTML = "";
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalRootFontSize) {
      document.documentElement.style.setProperty(
        "font-size",
        originalRootFontSize,
        originalRootFontPriority,
      );
    } else {
      document.documentElement.style.removeProperty("font-size");
    }
    if (
      window.innerWidth !== originalViewport.width ||
      window.innerHeight !== originalViewport.height
    ) {
      await page.viewport(originalViewport.width, originalViewport.height);
    }
    // The real resource still owns subscription cleanup. Holding its polling
    // clock must not hide a leaked subscription or interval after unmount.
    expect(detailPollCallbacks.size).toBe(0);
    expect(usageHarness.registryListeners.size).toBe(0);
    expect(usageHarness.snapshotListeners.size).toBe(0);
  });

  it("keeps Atrium's selected totals visible while inspecting individual days", async () => {
    // The fixture spans each date boundary and includes lifetime usage that
    // cannot be recovered by summing the chart's most recent ninety days.
    mounted = await render(<UsageDashboard atrium initial={createRangeUsageDetail()} />);
    const expectTotals = (label: keyof typeof rangeExpectations) => {
      const expected = rangeExpectations[label];
      const caption = requiredElement("[data-atrium-activity] figcaption");
      expect(Array.from(caption.querySelectorAll("dd"), (item) => item.textContent)).toEqual([
        expected.chats,
        expected.time,
        expected.output.toLocaleString("en-US"),
      ]);
    };
    expectTotals("30 days");
    for (const label of ["7 days", "30 days", "90 days", "All"] as const) {
      await page.getByRole("button", { name: label, exact: true }).click();
      expectTotals(label);
    }

    const chart = requiredElement("[data-atrium-activity]");
    const cursor = chart.querySelector<HTMLInputElement>('input[type="range"]')!;
    expect(cursor.max).toBe("89");
    cursor.focus();
    await userEvent.keyboard("{ArrowLeft}");
    await vi.waitFor(() => expect(cursor.getAttribute("aria-valuetext")).toContain("2026-07-20"));
    expect(chart.querySelector("time")?.dateTime).toBe("2026-07-20");
    expect(chart.textContent).toContain("50,000");
    expectTotals("All");
    await page.elementLocator(chart).getByRole("button", { name: "Today" }).click();
    await vi.waitFor(() => expect(cursor.getAttribute("aria-valuetext")).toContain("2026-07-21"));
    expectTotals("All");
  });

  it("filters usage and cost figures immediately while retaining the full Activity calendar", async () => {
    await page.viewport(1400, 1000);
    const usage = createRangeUsageDetail();
    usageHarness.reset(usage, usage);
    mounted = await render(<UsageStatsPanel />);

    // Initial loading may animate from zero; the range-change assertions below
    // keep normal motion and still require immediate accounting transitions.
    await vi.waitFor(() => expectPanelRange("30 days"), { timeout: 5_000 });
    const ranges = document.querySelectorAll('[role="group"][aria-label="Usage date range"]');
    expect(ranges).toHaveLength(1);
    expect(page.getByRole("button", { name: "30 days", exact: true }).element().ariaPressed).toBe(
      "true",
    );
    expect(
      ranges[0]!.compareDocumentPosition(requiredElement("[data-usage-cost-layout]")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    const heatmap = requiredElement('[role="img"][aria-label^="Daily generating time"]');
    expect(heatmap.getAttribute("aria-label")).toContain("from 2026-04-22 through 2026-07-21");
    const activityColors = usage.days.map(({ day }) => ({
      day,
      cell: requiredElement(`[data-activity-day="${day}"][data-activity-in-range="true"]`),
      color: requiredElement(`[data-activity-day="${day}"]`).style.backgroundColor,
    }));

    for (const label of ["7 days", "90 days", "All", "30 days"] as const) {
      await page.getByRole("button", { name: label, exact: true }).click();
      // These assertions intentionally run immediately with ordinary motion.
      // A range switch changes accounting scope, so a tween through the old
      // range's figures would temporarily disagree with the model rows.
      expectPanelRange(label);
      expect(page.getByRole("button", { name: label, exact: true }).element().ariaPressed).toBe(
        "true",
      );
      expect(heatmap.getAttribute("aria-label")).toContain("from 2026-04-22 through 2026-07-21");
      // A range change affects accounting cards only. April 22 is outside the
      // ninety-day window, and its retained color also pins the lifetime peak used
      // by every Activity cell instead of recoloring each shorter selection.
      for (const { day, cell, color } of activityColors) {
        const current = requiredElement(
          `[data-activity-day="${day}"][data-activity-in-range="true"]`,
        );
        expect(current).toBe(cell);
        expect(current.style.backgroundColor).toBe(color);
      }
    }
    expect(usageHarness.getUsageStats).toHaveBeenCalledTimes(1);
  });

  it("uses live snapshots for generating status and detailed refreshes for matching counters and models", async () => {
    settleLayoutCountersImmediately();
    const usage = createRangeUsageDetail();
    usageHarness.reset(usage, usage);
    mounted = await render(<UsageStatsPanel />);
    await vi.waitFor(() => expectPanelRange("30 days"), { timeout: 5_000 });

    usageHarness.emitSnapshot({
      ...usage,
      totals: { ...usage.totals, outputTokens: 5_000_000, userMessages: 500 },
      today: { ...usage.today, outputTokens: 4_000_000, userMessages: 400 },
      activeSessionCount: 1,
      asOfMs: Date.now(),
    });
    await expect.element(page.getByText("Generating", { exact: true })).toBeVisible();
    expect(generatedTokens()).toBe("550,000");
    expect(overviewValue("Chats sent")).toBe("11");
    expectCostRange("30 days");

    const freshToday = {
      ...usage.today,
      inputTokens: usage.today.inputTokens + 1_000,
      outputTokens: usage.today.outputTokens + 100,
      userMessages: usage.today.userMessages + 1,
    };
    const freshUsage: UsageStatsGetResult = {
      ...usage,
      totals: {
        ...usage.totals,
        inputTokens: usage.totals.inputTokens + 1_000,
        outputTokens: usage.totals.outputTokens + 100,
        userMessages: usage.totals.userMessages + 1,
      },
      today: freshToday,
      days: usage.days.map((day) => (day.day === freshToday.day ? freshToday : day)),
      tokenBreakdown: usage.tokenBreakdown.map((entry) =>
        entry.model === "gpt-5.6-codex"
          ? {
              ...entry,
              inputTokens: entry.inputTokens + 1_000,
              outputTokens: entry.outputTokens + 100,
            }
          : entry,
      ),
      tokenBreakdownDays: usage.tokenBreakdownDays?.map((entry) =>
        entry.day === freshToday.day
          ? {
              ...entry,
              inputTokens: entry.inputTokens + 1_000,
              outputTokens: entry.outputTokens + 100,
            }
          : entry,
      ),
      asOfMs: Date.now(),
    };
    usageHarness.refreshDetail(freshUsage);
    await vi.waitFor(() => expect(usageHarness.getUsageStats).toHaveBeenCalledTimes(2));
    await vi.waitFor(
      () => {
        expect(generatedTokens()).toBe("550,100");
        expect(overviewValue("Chats sent")).toBe("12");
        expect(displayedRawCount("processed")).toBe(6_051_100);
        expect(displayedRawCount("output")).toBe(550_100);
        expect(modelCostRows().find((entry) => entry.model === "gpt-5.6-codex")?.tokens).toBe(
          "2,201,100",
        );
        expect(unattributedTokens()).toBe("550,000");
      },
      { timeout: 3_000 },
    );
  });

  it("marks disconnected totals stale and binds live activity to the replacement ledger", async () => {
    const base = { ...createRangeUsageDetail(), asOfMs: Date.parse("2026-07-21T12:00:00Z") };
    usageHarness.reset(base, base);
    mounted = await render(<UsageStatsPanel />);
    await vi.waitFor(() => expect(usageHarness.snapshotListeners.size).toBe(1));
    const old = [...usageHarness.snapshotListeners][0]!;
    const active = {
      ...base,
      today: { ...base.today, generatingMs: base.today.generatingMs + 10_000 },
      activeSessionCount: 2,
      asOfMs: base.asOfMs + 10_000,
    };
    usageHarness.emitSnapshot(active);
    await vi.waitFor(() => expect(overviewValue("Time generating")).toBe("10m 40s"));
    usageHarness.replace(null);
    await expect.element(page.getByText(/As of .*\(out of date\)/)).toBeVisible();
    await vi.waitFor(() => expect(usageHarness.snapshotListeners.size).toBe(0));
    expect(document.body.textContent).not.toContain("chats generating");
    expectCostRange("30 days");

    // Re-pair without remounting Settings. The new server can have a lower
    // clock and activity count even on the same day as the retired client.
    usageHarness.replace({ ...base, asOfMs: base.asOfMs - 1000 });
    await vi.waitFor(() => expect(usageHarness.snapshotListeners.size).toBe(1));
    expect(usageHarness.subscribeUsageStats).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).not.toContain("out of date");
    expect(overviewValue("Time generating")).toBe("10m 30s");
    old({ ...active, asOfMs: base.asOfMs + 90_000 });
    usageHarness.emitSnapshot({ ...base, activeSessionCount: 3 });
    await expect.element(page.getByText("3 chats generating", { exact: true })).toBeVisible();
    expect(overviewValue("Time generating")).toBe("10m 30s");
  });

  it("uses reported time for delayed live updates and retains today's Activity across ranges", async () => {
    const baseMs = Date.parse("2026-07-21T12:00:00Z");
    // A delayed active snapshot arrives 35 seconds behind the browser clock.
    // Extrapolating two sessions over that gap would double today's 70 seconds.
    vi.setSystemTime(baseMs + 45_000);
    const usage = { ...createRangeUsageDetail(), asOfMs: baseMs };
    usageHarness.reset(usage, usage);
    mounted = await render(<UsageStatsPanel />);
    await vi.waitFor(() => expectPanelRange("30 days"));

    const active = {
      ...usage,
      totals: { ...usage.totals, generatingMs: usage.totals.generatingMs + 10_000 },
      today: { ...usage.today, generatingMs: usage.today.generatingMs + 10_000 },
      activeSessionCount: 2,
      asOfMs: baseMs + 10_000,
    };
    usageHarness.emitSnapshot(active);
    await expect.element(page.getByText("2 chats generating", { exact: true })).toBeVisible();
    expect((await hoverActivityCell("2026-07-21")).textContent).toContain("1m 10s generating");
    expect(overviewValue("Time generating")).toBe("10m 40s");

    // The next server observation already includes both sessions' elapsed time.
    usageHarness.emitSnapshot({
      ...active,
      totals: { ...active.totals, generatingMs: active.totals.generatingMs + 2_000 },
      today: { ...active.today, generatingMs: active.today.generatingMs + 2_000 },
      asOfMs: baseMs + 11_000,
    });
    await vi.waitFor(() => expect(overviewValue("Time generating")).toBe("10m 42s"));
    expect((await hoverActivityCell("2026-07-21")).textContent).toContain("1m 12s generating");
    expectCostRange("30 days");

    // Keep both display floors on a lower observation, and ignore an older
    // stream event that would re-enable activity.
    usageHarness.emitSnapshot({
      ...usage,
      totals: { ...usage.totals, generatingMs: usage.totals.generatingMs + 1_000 },
      today: { ...usage.today, generatingMs: usage.today.generatingMs + 1_000 },
      activeSessionCount: 0,
      asOfMs: baseMs + 12_000,
    });
    await expect
      .element(page.getByText("2 chats generating", { exact: true }))
      .not.toBeInTheDocument();
    expect(overviewValue("Time generating")).toBe("10m 42s");
    expect((await hoverActivityCell("2026-07-21")).textContent).toContain("1m 12s generating");
    usageHarness.emitSnapshot({
      ...usage,
      today: { ...usage.today, generatingMs: usage.today.generatingMs + 30_000 },
      activeSessionCount: 3,
      asOfMs: baseMs + 9_000,
    });
    await page.getByRole("button", { name: "7 days", exact: true }).click();
    expect(overviewValue("Time generating")).toBe("3m 31s");
    expect(generatedTokens()).toBe("250,000");
    expectCostRange("7 days");
    expect(document.body.textContent).not.toContain("chats generating");
    expect((await hoverActivityCell("2026-07-21")).textContent).toContain("1m 12s generating");
  });

  it("freezes the old server day at midnight until a newer detailed response replaces its calendar", async () => {
    const baseMs = Date.parse("2026-07-21T23:59:58Z");
    const usage = { ...createRangeUsageDetail(), activeSessionCount: 1, asOfMs: baseMs };
    usageHarness.reset(usage, usage);
    mounted = await render(<UsageStatsPanel />);
    await vi.waitFor(() => expect(overviewValue("Time generating")).toBe("10m 30s"));
    await page.getByRole("button", { name: "7 days", exact: true }).click();
    expect(overviewValue("Time generating")).toBe("3m 30s");
    usageHarness.emitSnapshot({
      ...usage,
      totals: { ...usage.totals, generatingMs: usage.totals.generatingMs + 1_000 },
      today: { ...usage.today, generatingMs: usage.today.generatingMs + 1_000 },
      asOfMs: baseMs + 1_000,
    });
    await vi.waitFor(() => expect(overviewValue("Time generating")).toBe("3m 31s"));

    usageHarness.emitSnapshot({
      ...usage,
      today: { ...emptyTotals, day: "2026-07-22", generatingMs: 1_000 },
      activeSessionCount: 2,
      asOfMs: baseMs + 2_000,
    });
    await expect.element(page.getByText("2 chats generating", { exact: true })).toBeVisible();
    expect(overviewValue("Time generating")).toBe("3m 31s");
    expectCostRange("7 days");
    expect(generatedTokens()).toBe("250,000");
    expect(
      document.querySelector('[data-activity-day="2026-07-22"][data-activity-in-range="true"]'),
    ).toBeNull();
    expect((await hoverActivityCell("2026-07-21")).textContent).toContain("1m 1s generating");

    const newToday: UsageStatsDay = {
      ...emptyTotals,
      day: "2026-07-22",
      generatingMs: 2_000,
      inputTokens: 100,
      outputTokens: 10,
      reasoningOutputTokens: 1,
      userMessages: 1,
    };
    const newAttribution = {
      day: newToday.day,
      provider: ProviderDriverKind.make("codex"),
      model: "gpt-5.6-codex",
      inputTokens: 100,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 10,
      reasoningOutputTokens: 1,
    };
    const freshUsage: UsageStatsGetResult = {
      ...usage,
      totals: sumTotals([usage.totals, newToday]),
      today: newToday,
      days: [...usage.days, newToday],
      tokenBreakdown: usage.tokenBreakdown.map((entry) =>
        entry.model === newAttribution.model
          ? {
              ...entry,
              inputTokens: entry.inputTokens + newAttribution.inputTokens,
              outputTokens: entry.outputTokens + newAttribution.outputTokens,
              reasoningOutputTokens:
                entry.reasoningOutputTokens + newAttribution.reasoningOutputTokens,
            }
          : entry,
      ),
      tokenBreakdownDays: [...(usage.tokenBreakdownDays ?? []), newAttribution],
      activeSessionCount: 0,
      // This completed detail is newer than the active midnight stream event.
      asOfMs: baseMs + 12_000,
    };
    usageHarness.refreshDetail(freshUsage);
    await vi.waitFor(() => {
      expect(overviewValue("Time generating")).toBe("1m 32s");
      expect(generatedTokens()).toBe("150,010");
      expect(overviewValue("Chats sent")).toBe("3");
      expect(displayedRawCount("processed")).toBe(1_650_110);
      expect(displayedRawCount("output")).toBe(150_010);
    });
    expect(document.body.textContent).not.toContain("chats generating");
    expect(
      requiredElement('[role="img"][aria-label^="Daily generating time"]').getAttribute(
        "aria-label",
      ),
    ).toContain("from 2026-04-22 through 2026-07-22");
    expect(activeActivityCellCount()).toBe(9);
    expect((await hoverActivityCell("2026-07-15")).textContent).toContain("2m generating");
    expect((await hoverActivityCell("2026-04-22")).textContent).toContain("7m generating");
    expect((await hoverActivityCell("2026-07-22")).textContent).toContain("2s generating");
  });

  it("states a failed first load once instead of showing empty cost and activity", async () => {
    usageHarness.getUsageStats.mockImplementationOnce(async () => {
      throw new Error("Usage request failed");
    });
    mounted = await render(<UsageStatsPanel />);

    await expect
      .element(
        page.getByText("Usage is unavailable right now. Reconnect to the server and try again."),
      )
      .toBeVisible();
    expect(document.querySelector("[data-usage-cost-layout]")).toBeNull();
    expect(document.querySelector("[data-usage-cost-skeleton]")).toBeNull();
    expect(document.body.textContent).not.toContain("Activity");
    await expect
      .element(page.getByRole("switch", { name: "Collect usage statistics" }))
      .toBeVisible();
  });

  it("snaps a lower reporting range instead of relabeling animated lifetime values", async () => {
    const usage = createModelTimeUsageDetail();
    mounted = await render(<UsageCostContent usage={usage} range="all" />);
    expect(displayedRawCount("processed")).toBe(rangeExpectations.All.processed);
    expect(requiredModelTime("gpt-5.6-codex", "codex").textContent).toBe("1d 16h 00m 00s");

    const animationFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation(() => 73_311);
    await mounted.rerender(<UsageCostContent usage={usage} range="7" />);

    expect(displayedRawCount("processed")).toBe(rangeExpectations["7 days"].processed);
    expect(displayedRawCount("cached")).toBe(rangeExpectations["7 days"].cached);
    expect(requiredModelTime("gpt-5.6-codex", "codex").textContent).toBe("2h 30m 01s");
    expect(modelCostRows().find((row) => row.model === "gpt-5.6-codex")).toEqual(
      rangeExpectations["7 days"].models[0],
    );
    expect(modelCostRows().find((row) => row.model === "waiting-only")).toEqual({
      model: "waiting-only",
      cost: "—",
      tokens: "0",
    });
    expect(costQualityValue("Priced")).toBe(rangeExpectations["7 days"].priced);
    expect(animationFrame).not.toHaveBeenCalled();
  });
});
