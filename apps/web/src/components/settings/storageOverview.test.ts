import type { StorageOverview } from "@cafecode/contracts";
import { expect, it, vi } from "vitest";
import { readQuickStorage, storageHealth } from "./storageOverview";

const day = 86_400_000;
const gib = 1024 ** 3;
const overview: StorageOverview = {
  profile: "debug",
  scannedAt: 1_700_000_000_000,
  scan: "quick",
  databaseBytes: gib,
  walBytes: 10,
  attachmentBytes: null,
  logBytes: null,
  logBudgetBytes: gib,
  freeBytes: 3 * gib,
  volumeBytes: 50 * gib,
  workspaces: [],
  candidates: [],
  partial: false,
  maintenance: [],
  reviewId: "sensitive-id",
};

function history() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

it("coalesces concurrent startup probes and never caches a completed review", async () => {
  const bridge = { getStorageOverview: vi.fn(async () => overview) };
  await Promise.all([readQuickStorage(bridge), readQuickStorage(bridge)]);
  expect(bridge.getStorageOverview.mock.calls).toHaveLength(1);
  await readQuickStorage(bridge);
  expect(bridge.getStorageOverview.mock.calls).toHaveLength(2);
});

it("warns on real pressure even with blocked storage and leaves unknown measurements unknown", () => {
  const blocked = {
    ...history(),
    getItem: () => {
      throw new Error("unavailable");
    },
  };
  expect(storageHealth(overview, blocked)).toMatchObject({
    lowSpace: true,
    databaseGrowth: null,
    workspaceBytes: null,
    overBudget: false,
  });
  expect(storageHealth({ ...overview, freeBytes: null, logBytes: 2 * gib }, blocked)).toMatchObject(
    { lowSpace: false, overBudget: true },
  );
});

it("isolates profile baselines, excludes WAL spikes and ages out old comparisons", () => {
  const store = history();
  storageHealth(overview, store);
  const next = { ...overview, scannedAt: overview.scannedAt + day };
  expect(storageHealth({ ...next, walBytes: 5 * gib }, store).databaseGrowth).toBeNull();
  const grown = { ...next, databaseBytes: 5 * gib };
  expect(storageHealth({ ...grown, profile: "production" }, store).databaseGrowth).toBeNull();
  expect(storageHealth(grown, store).databaseGrowth).toBe(4 * gib);
  expect(
    storageHealth({ ...grown, scannedAt: next.scannedAt + 8 * day }, store).databaseGrowth,
  ).toBeNull();
});

it("compares complete workspaces only and stores bounded numeric samples without paths or IDs", () => {
  const store = history();
  const workspace = {
    id: "folder",
    title: "Example chat",
    status: "archived" as const,
    bytes: 3 * gib,
    files: 10,
    partial: false,
  };
  const scan = { ...overview, scan: "files" as const, workspaces: [workspace] };
  storageHealth({ ...scan, partial: true }, store);
  const next = { ...scan, workspaces: [{ ...workspace, bytes: 8 * gib }] };
  expect(storageHealth(next, store).workspaceGrowth).toBeNull();
  expect(
    storageHealth({ ...next, workspaces: [{ ...workspace, bytes: 12 * gib }] }, store)
      .workspaceGrowth,
  ).toBe(4 * gib);
  for (let i = 1; i <= 30; i++) {
    storageHealth({ ...next, scannedAt: next.scannedAt + i * day }, store);
  }
  expect(store.data.size).toBe(2);
  for (const [key, value] of store.data) {
    expect(key).toMatch(/^cafe-code:storage:v1:debug:(database|workspaces)$/);
    expect(value).toMatch(/^\d+:\d+(,\d+:\d+){0,7}$/);
  }
});
