export const RELAY_ACTIVE_SESSION_KEY = "cafe-relay-active";
const LABELS_STORAGE_KEY = "cafe-relay-target-labels-v1";
const LAST_PATH_STORAGE_KEY = "cafe-relay-last-path-v1";
const ENTRY_MODE_SESSION_KEY = "cafe-relay-entry-mode";
const MAX_ENTRIES = 32;
const TARGET_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SEGMENT_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export type RelayEntryMode = "choose" | "pair";

function readBoundedRecord(key: string): Record<string, string> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const next: Record<string, string> = {};
    for (const [entryKey, value] of Object.entries(parsed)) {
      if (TARGET_ID_PATTERN.test(entryKey) && typeof value === "string") {
        next[entryKey] = value;
      }
      if (Object.keys(next).length >= MAX_ENTRIES) break;
    }
    return next;
  } catch {
    return {};
  }
}

function writeBoundedRecord(key: string, record: Record<string, string>): void {
  if (typeof localStorage === "undefined") return;
  try {
    const entries = Object.entries(record).slice(-MAX_ENTRIES);
    if (entries.length === 0) {
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(key, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Best-effort presentation metadata only.
  }
}

export function readActiveRelayIdFromSession(): string | null {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const value = sessionStorage.getItem(RELAY_ACTIVE_SESSION_KEY);
    return value && TARGET_ID_PATTERN.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function sanitizeRelayTargetLabel(raw: string): string | null {
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 128);
  return cleaned.length > 0 ? cleaned : null;
}

export function readRelayTargetLabel(id: string): string | null {
  if (!TARGET_ID_PATTERN.test(id)) return null;
  const stored = readBoundedRecord(LABELS_STORAGE_KEY)[id];
  return stored ? sanitizeRelayTargetLabel(stored) : null;
}

export function formatRelayTargetLabel(id: string): string {
  return readRelayTargetLabel(id) ?? id.slice(0, 12);
}

export function saveRelayTargetLabel(id: string, label: string): void {
  if (!TARGET_ID_PATTERN.test(id)) return;
  const sanitized = sanitizeRelayTargetLabel(label);
  if (!sanitized) return;
  const record = readBoundedRecord(LABELS_STORAGE_KEY);
  delete record[id];
  record[id] = sanitized;
  writeBoundedRecord(LABELS_STORAGE_KEY, record);
}

export function removeRelayTargetLabel(id: string): void {
  if (!TARGET_ID_PATTERN.test(id)) return;
  const record = readBoundedRecord(LABELS_STORAGE_KEY);
  if (!(id in record)) return;
  delete record[id];
  writeBoundedRecord(LABELS_STORAGE_KEY, record);
}

export function parseSafeThreadPathname(
  pathname: string,
): { readonly environmentId: string; readonly threadId: string } | null {
  if (!pathname.startsWith("/") || pathname.length > 260) return null;
  if (pathname.includes("?") || pathname.includes("#") || pathname.includes("..")) return null;
  const parts = pathname.slice(1).split("/");
  if (parts.length !== 2) return null;
  const [environmentId, threadId] = parts;
  if (
    !environmentId ||
    !threadId ||
    environmentId === "relay" ||
    environmentId === "settings" ||
    environmentId === "pair" ||
    !SEGMENT_PATTERN.test(environmentId) ||
    !SEGMENT_PATTERN.test(threadId)
  ) {
    return null;
  }
  return { environmentId, threadId };
}

export function readRelayTargetLastPath(id: string, expectedEnvironmentId?: string): string | null {
  if (!TARGET_ID_PATTERN.test(id)) return null;
  const stored = readBoundedRecord(LAST_PATH_STORAGE_KEY)[id];
  if (!stored) return null;
  const parsed = parseSafeThreadPathname(stored);
  if (!parsed) return null;
  if (expectedEnvironmentId !== undefined && parsed.environmentId !== expectedEnvironmentId) {
    return null;
  }
  return stored;
}

export function saveRelayTargetLastPath(id: string, pathname: string): void {
  if (!TARGET_ID_PATTERN.test(id)) return;
  const parsed = parseSafeThreadPathname(pathname);
  if (!parsed) return;
  const record = readBoundedRecord(LAST_PATH_STORAGE_KEY);
  delete record[id];
  record[id] = pathname;
  writeBoundedRecord(LAST_PATH_STORAGE_KEY, record);
}

export function removeRelayTargetLastPath(id: string): void {
  if (!TARGET_ID_PATTERN.test(id)) return;
  const record = readBoundedRecord(LAST_PATH_STORAGE_KEY);
  if (!(id in record)) return;
  delete record[id];
  writeBoundedRecord(LAST_PATH_STORAGE_KEY, record);
}

export function setRelayEntryMode(mode: RelayEntryMode): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.setItem(ENTRY_MODE_SESSION_KEY, mode);
  } catch {
    // Ignore storage unavailability.
  }
}

export function takeRelayEntryMode(): RelayEntryMode | null {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const value = sessionStorage.getItem(ENTRY_MODE_SESSION_KEY);
    if (value !== null) {
      sessionStorage.removeItem(ENTRY_MODE_SESSION_KEY);
    }
    return value === "choose" || value === "pair" ? value : null;
  } catch {
    return null;
  }
}
