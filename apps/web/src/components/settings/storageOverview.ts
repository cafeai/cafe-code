import type { DesktopBridge, StorageOverview } from "@cafecode/contracts";
import { uiFormatNumber, type UiLocale } from "@cafecode/shared/i18n";

// Match decimal capacities reported by desktop disk utilities. Never round a
// nonzero tiny file down to zero or treat a missing measurement as empty.
export function storageSize(bytes: number, locale: UiLocale) {
  const units = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"];
  let size = bytes;
  let index = 0;
  while (size >= 1000 && index < units.length - 1) {
    size /= 1000;
    index++;
  }
  return uiFormatNumber(
    size,
    { style: "unit", unit: units[index]!, maximumFractionDigits: 2 },
    locale,
  );
}

export type StorageBridge = Pick<DesktopBridge, "getStorageOverview" | "applyStorageAction">;
export type StorageScan = StorageOverview["scan"];

// A Strict Mode remount and the launch advisory can coincide with opening
// Settings. Share the in-flight quick read only. Nothing from a completed
// review (especially its native identifiers) belongs in a cross-page cache.
const activeReads = new WeakMap<StorageBridge, Promise<StorageOverview | null>>();

export function readQuickStorage(bridge: StorageBridge): Promise<StorageOverview | null> {
  const pending = activeReads.get(bridge);
  if (pending) return pending;
  const request = Promise.resolve()
    .then(() => bridge.getStorageOverview?.({ scan: "quick" }) ?? null)
    .finally(() => activeReads.delete(bridge));
  activeReads.set(bridge, request);
  return request;
}

const GIB = 1024 ** 3;
const DAY = 86_400_000;
type HistoryStorage = Pick<Storage, "getItem" | "setItem">;

// A maximum of eight daily samples, including today's first measurement.
// Persist only UTC timestamps and byte counts, isolated by native profile.
// Storage is untrusted and optional. A corrupt or unavailable baseline can
// never authorize an action, disable a scan or prevent a free-space warning.
function observeGrowth(storage: HistoryStorage, key: string, now: number, bytes: number): number {
  const prior = storage.getItem(key);
  const samples: { at: number; bytes: number }[] = [];
  if (prior && prior.length <= 320) {
    for (const pair of prior.split(",")) {
      if (!/^\d{1,16}:\d{1,16}$/.test(pair)) continue;
      const [at = 0, size = 0] = pair.split(":").map(Number);
      if (!Number.isSafeInteger(size) || at < now - 7 * DAY || at > now) continue;
      const last = samples.at(-1);
      if (last && Math.floor(last.at / DAY) >= Math.floor(at / DAY)) continue;
      samples.push({ at, bytes: size });
    }
  }
  const latest = samples.at(-1);
  if (!latest || Math.floor(latest.at / DAY) !== Math.floor(now / DAY)) {
    samples.push({ at: now, bytes });
    storage.setItem(key, samples.map((sample) => sample.at + ":" + sample.bytes).join(","));
  }
  return Math.max(0, bytes - (samples[0]?.bytes ?? bytes));
}

export function storageHealth(overview: StorageOverview, history?: HistoryStorage) {
  const { profile, scannedAt, freeBytes, volumeBytes } = overview;
  // Use a relative margin on smaller disks, with a floor for DB writes and
  // a ceiling so a multi-terabyte drive doesn't warn with ample room left.
  const lowSpace =
    freeBytes !== null &&
    freeBytes < Math.min(10 * GIB, Math.max(2 * GIB, (volumeBytes ?? 0) * 0.1));
  const workspaceBytes =
    overview.scan === "quick"
      ? null
      : overview.workspaces.reduce((sum, workspace) => sum + workspace.bytes, 0);
  const workspacePartial = overview.partial || overview.workspaces.some((item) => item.partial);
  const prefix = "cafe-code:storage:v1:" + profile + ":";
  let databaseGrowth = 0;
  let workspaceGrowth = 0;
  try {
    const store = history ?? window.localStorage;
    // Exclude the transient WAL. Only compare complete file inventories.
    databaseGrowth = observeGrowth(store, prefix + "database", scannedAt, overview.databaseBytes);
    if (workspaceBytes !== null && !workspacePartial) {
      workspaceGrowth = observeGrowth(store, prefix + "workspaces", scannedAt, workspaceBytes);
    }
  } catch {
    // Disk-full and private-mode failures are expected on this screen.
  }
  return {
    lowSpace,
    workspaceBytes,
    workspacePartial,
    databaseGrowth: databaseGrowth >= 2 * GIB ? databaseGrowth : null,
    workspaceGrowth: workspaceGrowth >= 2 * GIB ? workspaceGrowth : null,
    overBudget: overview.logBytes !== null && overview.logBytes > overview.logBudgetBytes,
  };
}

export type StorageHealth = ReturnType<typeof storageHealth>;
