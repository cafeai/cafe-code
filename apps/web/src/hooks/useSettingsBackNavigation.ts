import { EnvironmentId } from "@cafecode/contracts";
import {
  useCanGoBack,
  useNavigate,
  useRouter,
  type HistoryLocation,
  type RouterHistory,
} from "@tanstack/react-router";
import { useCallback, useLayoutEffect, useRef } from "react";
import { readWorkspaceEnvironmentId, useWorkspaceEnvironmentId } from "../environments/workspace";

const SETTINGS_RETURN_STORAGE_KEY = "cafe-code:settings-return-history:v1";
const MAX_TRACKED_HISTORY_ENTRIES = 128;
const MAX_HISTORY_KEY_LENGTH = 64;
const MAX_ENVIRONMENT_ID_LENGTH = 256;

type TrackedHistoryKind = "chat" | "settings" | "other";

interface TrackedHistoryEntry {
  readonly kind: TrackedHistoryKind;
  readonly key: string | null;
  readonly environmentId: EnvironmentId | null;
}

interface SettingsEntryRecord {
  enteredIndex: number;
  enteredEnvironmentId: EnvironmentId | null;
}

export interface SettingsReturnTracker {
  readonly entriesByIndex: Map<number, TrackedHistoryEntry>;
  firstObservedIndex: number | null;
  settingsEntry: SettingsEntryRecord | null;
  persistToSessionStorage: boolean;
  readonly unsubscribe: () => void;
}

type HistoryObservationAction = "PUSH" | "REPLACE" | "BACK" | "FORWARD" | "GO" | "INIT";

const noop = () => {};
const trackersByHistory = new WeakMap<object, SettingsReturnTracker>();

export function isSettingsPathname(pathname: string): boolean {
  return pathname === "/settings" || pathname.startsWith("/settings/");
}

function classifyPathname(pathname: string): TrackedHistoryKind {
  if (isSettingsPathname(pathname)) {
    return "settings";
  }
  if (pathname === "/pair") {
    return "other";
  }
  return "chat";
}

function parseRouteEnvironmentId(pathname: string): EnvironmentId | null {
  const segments = pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length !== 2) {
    return null;
  }
  const [first] = segments;
  if (!first || first === "settings" || first === "draft" || first === "pair") {
    return null;
  }
  try {
    return EnvironmentId.make(decodeURIComponent(first));
  } catch {
    return EnvironmentId.make(first);
  }
}

function readHistoryIndex(state: unknown): number | undefined {
  if (typeof state !== "object" || state === null) {
    return undefined;
  }
  const value = (state as { readonly __TSR_index?: unknown }).__TSR_index;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function readHistoryKey(state: unknown): string | null {
  if (typeof state !== "object" || state === null) {
    return null;
  }
  const record = state as { readonly __TSR_key?: unknown; readonly key?: unknown };
  const candidate = typeof record.__TSR_key === "string" ? record.__TSR_key : record.key;
  if (
    typeof candidate === "string" &&
    candidate.length > 0 &&
    candidate.length <= MAX_HISTORY_KEY_LENGTH
  ) {
    return candidate;
  }
  return null;
}

function readSessionStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function parsePersistedState(raw: string): {
  readonly firstObservedIndex: number;
  readonly entries: Map<number, TrackedHistoryEntry>;
  readonly settingsEntry: SettingsEntryRecord | null;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) {
    return null;
  }
  const firstObservedIndex = record.firstObservedIndex;
  if (
    typeof firstObservedIndex !== "number" ||
    !Number.isSafeInteger(firstObservedIndex) ||
    firstObservedIndex < 0
  ) {
    return null;
  }
  if (!Array.isArray(record.entries) || record.entries.length > MAX_TRACKED_HISTORY_ENTRIES) {
    return null;
  }
  const entries = new Map<number, TrackedHistoryEntry>();
  for (const item of record.entries) {
    if (!Array.isArray(item) || item.length !== 4) {
      return null;
    }
    const [index, kind, key, environmentId] = item as unknown[];
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) {
      return null;
    }
    if (kind !== "chat" && kind !== "settings" && kind !== "other") {
      return null;
    }
    if (
      key !== null &&
      (typeof key !== "string" || key.length === 0 || key.length > MAX_HISTORY_KEY_LENGTH)
    ) {
      return null;
    }
    if (
      environmentId !== null &&
      (typeof environmentId !== "string" ||
        environmentId.length === 0 ||
        environmentId.length > MAX_ENVIRONMENT_ID_LENGTH)
    ) {
      return null;
    }
    entries.set(index, {
      kind,
      key,
      environmentId: environmentId !== null ? EnvironmentId.make(environmentId) : null,
    });
  }

  let settingsEntry: SettingsEntryRecord | null = null;
  if (record.settingsEntry !== null) {
    if (typeof record.settingsEntry !== "object" || record.settingsEntry === null) {
      return null;
    }
    const entryRecord = record.settingsEntry as Record<string, unknown>;
    const enteredIndex = entryRecord.enteredIndex;
    const enteredEnvironmentId = entryRecord.enteredEnvironmentId;
    if (
      typeof enteredIndex !== "number" ||
      !Number.isSafeInteger(enteredIndex) ||
      enteredIndex < 0
    ) {
      return null;
    }
    if (
      enteredEnvironmentId !== null &&
      (typeof enteredEnvironmentId !== "string" ||
        enteredEnvironmentId.length === 0 ||
        enteredEnvironmentId.length > MAX_ENVIRONMENT_ID_LENGTH)
    ) {
      return null;
    }
    settingsEntry = {
      enteredIndex,
      enteredEnvironmentId:
        enteredEnvironmentId !== null ? EnvironmentId.make(enteredEnvironmentId) : null,
    };
  }

  return { firstObservedIndex, entries, settingsEntry };
}

function hydrateTrackerFromSessionStorage(
  tracker: SettingsReturnTracker,
  initialLocation: Pick<HistoryLocation, "pathname" | "state">,
): void {
  const storage = readSessionStorage();
  if (!storage) {
    return;
  }
  const currentIndex = readHistoryIndex(initialLocation.state);
  const currentKey = readHistoryKey(initialLocation.state);
  if (currentIndex === undefined || currentKey === null) {
    return;
  }
  let raw: string | null = null;
  try {
    raw = storage.getItem(SETTINGS_RETURN_STORAGE_KEY);
  } catch {
    return;
  }
  if (!raw) {
    return;
  }
  const saved = parsePersistedState(raw);
  if (!saved) {
    return;
  }
  const matchingEntry = saved.entries.get(currentIndex);
  if (!matchingEntry || matchingEntry.key !== currentKey) {
    return;
  }
  for (const [index, entry] of saved.entries) {
    tracker.entriesByIndex.set(index, entry);
  }
  tracker.firstObservedIndex = Math.min(saved.firstObservedIndex, currentIndex);
  if (
    isSettingsPathname(initialLocation.pathname) &&
    saved.settingsEntry !== null &&
    saved.settingsEntry.enteredIndex <= currentIndex
  ) {
    tracker.settingsEntry = {
      enteredIndex: saved.settingsEntry.enteredIndex,
      enteredEnvironmentId: saved.settingsEntry.enteredEnvironmentId,
    };
  }
}

function persistTrackerToSessionStorage(tracker: SettingsReturnTracker): void {
  if (!tracker.persistToSessionStorage || tracker.firstObservedIndex === null) {
    return;
  }
  const storage = readSessionStorage();
  if (!storage) {
    return;
  }
  const payload = {
    version: 1,
    firstObservedIndex: tracker.firstObservedIndex,
    entries: [...tracker.entriesByIndex.entries()]
      .toSorted(([left], [right]) => left - right)
      .slice(-MAX_TRACKED_HISTORY_ENTRIES)
      .map(([index, entry]) => [index, entry.kind, entry.key, entry.environmentId] as const),
    settingsEntry: tracker.settingsEntry
      ? {
          enteredIndex: tracker.settingsEntry.enteredIndex,
          enteredEnvironmentId: tracker.settingsEntry.enteredEnvironmentId,
        }
      : null,
  };
  try {
    storage.setItem(SETTINGS_RETURN_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Storage quota/privacy blocks must never break navigation.
  }
}

function pruneTrackedEntries(entriesByIndex: Map<number, TrackedHistoryEntry>): void {
  if (entriesByIndex.size <= MAX_TRACKED_HISTORY_ENTRIES) {
    return;
  }
  const sortedIndices = [...entriesByIndex.keys()].toSorted((left, right) => left - right);
  const overflow = sortedIndices.length - MAX_TRACKED_HISTORY_ENTRIES;
  for (let i = 0; i < overflow; i += 1) {
    const index = sortedIndices[i];
    if (index !== undefined) {
      entriesByIndex.delete(index);
    }
  }
}

function recordLocation(
  tracker: SettingsReturnTracker,
  location: Pick<HistoryLocation, "pathname" | "state">,
  actionType: HistoryObservationAction,
): void {
  const index = readHistoryIndex(location.state);
  const key = readHistoryKey(location.state);
  const kind = classifyPathname(location.pathname);

  if (index !== undefined) {
    if (actionType === "PUSH") {
      for (const existingIndex of tracker.entriesByIndex.keys()) {
        if (existingIndex >= index) {
          tracker.entriesByIndex.delete(existingIndex);
        }
      }
    }

    tracker.firstObservedIndex =
      tracker.firstObservedIndex === null ? index : Math.min(tracker.firstObservedIndex, index);

    tracker.entriesByIndex.set(index, {
      kind,
      key,
      environmentId: kind === "chat" ? parseRouteEnvironmentId(location.pathname) : null,
    });
    pruneTrackedEntries(tracker.entriesByIndex);

    if (kind === "settings") {
      if (tracker.settingsEntry === null) {
        tracker.settingsEntry = {
          enteredIndex: index,
          enteredEnvironmentId: readWorkspaceEnvironmentId(),
        };
      } else if (index < tracker.settingsEntry.enteredIndex) {
        tracker.settingsEntry.enteredIndex = index;
      }
    } else {
      tracker.settingsEntry = null;
    }
  } else if (kind !== "settings") {
    tracker.settingsEntry = null;
  }

  persistTrackerToSessionStorage(tracker);
}

export function installSettingsReturnTracker(
  history: RouterHistory,
  options?: { readonly persistToSessionStorage?: boolean },
): SettingsReturnTracker {
  const existing = trackersByHistory.get(history);
  if (existing) {
    if (options?.persistToSessionStorage && !existing.persistToSessionStorage) {
      existing.persistToSessionStorage = true;
      persistTrackerToSessionStorage(existing);
    }
    return existing;
  }

  let unsubscribe: () => void = noop;
  const tracker: SettingsReturnTracker = {
    entriesByIndex: new Map(),
    firstObservedIndex: null,
    settingsEntry: null,
    persistToSessionStorage: options?.persistToSessionStorage ?? false,
    get unsubscribe() {
      return unsubscribe;
    },
  };

  trackersByHistory.set(history, tracker);

  if (tracker.persistToSessionStorage) {
    hydrateTrackerFromSessionStorage(tracker, history.location);
  }
  recordLocation(tracker, history.location, "INIT");

  unsubscribe = history.subscribe(({ location, action }) => {
    recordLocation(tracker, location, action.type);
  });

  return tracker;
}

export function ensureSettingsReturnTracker(history: RouterHistory): SettingsReturnTracker {
  return installSettingsReturnTracker(history);
}

function adoptPendingSettingsEnvironmentId(
  tracker: SettingsReturnTracker,
  environmentId: EnvironmentId | null,
): void {
  if (
    tracker.settingsEntry !== null &&
    tracker.settingsEntry.enteredEnvironmentId === null &&
    environmentId !== null
  ) {
    tracker.settingsEntry.enteredEnvironmentId = environmentId;
    persistTrackerToSessionStorage(tracker);
  }
}

export function resolveSettingsBackSteps(
  tracker: SettingsReturnTracker,
  currentLocation: Pick<HistoryLocation, "pathname" | "state">,
  currentEnvironmentId: EnvironmentId | null,
): number | null {
  const currentIndex = readHistoryIndex(currentLocation.state);
  if (currentIndex === undefined || currentIndex <= 0) {
    return null;
  }

  // Switching servers in Settings must not return to the previous server's chat.
  if (
    tracker.settingsEntry !== null &&
    tracker.settingsEntry.enteredEnvironmentId !== null &&
    tracker.settingsEntry.enteredEnvironmentId !== currentEnvironmentId
  ) {
    return null;
  }

  for (let index = currentIndex - 1; index >= 0; index -= 1) {
    const entry = tracker.entriesByIndex.get(index);
    if (entry) {
      if (entry.kind === "settings") {
        continue;
      }
      if (entry.kind === "chat") {
        // Never jump back to another server's chat route (e.g. after returning
        // to Settings via browser Back while viewing a different server).
        if (
          entry.environmentId !== null &&
          currentEnvironmentId !== null &&
          entry.environmentId !== currentEnvironmentId
        ) {
          return null;
        }
        return currentIndex - index;
      }
      return null;
    }

    // If the tracker attached mid-history while already inside Settings
    // (for example, a history seeded with `[chat, settings]`), the slot right
    // before `firstObservedIndex` is the unobserved entry that opened Settings.
    if (
      tracker.firstObservedIndex !== null &&
      tracker.firstObservedIndex > 0 &&
      index === tracker.firstObservedIndex - 1 &&
      tracker.settingsEntry !== null &&
      tracker.settingsEntry.enteredIndex === tracker.firstObservedIndex
    ) {
      return currentIndex - index;
    }

    return null;
  }

  return null;
}

/**
 * Leaves Settings in one step, jumping past any nested Settings subpages back
 * to the chat route that opened Settings. Switching servers in Settings falls
 * back to the selected server's Desk ("/") instead of another server's chat.
 */
export function useSettingsBackNavigation() {
  const environmentId = useWorkspaceEnvironmentId();
  const enteredEnvironmentId = useRef(environmentId);
  const canGoBack = useCanGoBack();
  const navigate = useNavigate();
  const router = useRouter({ warn: false }) as { readonly history?: RouterHistory } | undefined;
  const history = router?.history;

  useLayoutEffect(() => {
    if (!history) {
      return;
    }
    const tracker = ensureSettingsReturnTracker(history);
    adoptPendingSettingsEnvironmentId(tracker, environmentId);
  }, [environmentId, history]);

  return useCallback(() => {
    if (!history) {
      if (canGoBack && enteredEnvironmentId.current === environmentId) {
        window.history.back();
      } else {
        void navigate({ to: "/" });
      }
      return;
    }

    const tracker = ensureSettingsReturnTracker(history);
    const stepsBack = resolveSettingsBackSteps(tracker, history.location, environmentId);
    if (stepsBack !== null) {
      history.flush();
      if (stepsBack === 1) {
        history.back();
      } else {
        history.go(-stepsBack);
      }
      return;
    }

    void navigate({ to: "/" });
  }, [canGoBack, environmentId, history, navigate]);
}
