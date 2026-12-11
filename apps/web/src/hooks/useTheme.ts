import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { CafeAndroidBridge } from "../environments/android/bridge";
import { readAndroidBridge } from "../environments/android/bridge";
import { useWorkspaceEnvironmentId } from "../environments/workspace";
import { usePrimaryEnvironmentId } from "../environments/primary";

type Theme = "light" | "dark" | "system";
type ThemeSnapshot = {
  theme: Theme;
  systemDark: boolean;
};

const STORAGE_KEY = "cafe-code:theme";
const LEGACY_STORAGE_KEY = "cafecode:theme";
const MEDIA_QUERY = "(prefers-color-scheme: dark)";
const DEFAULT_THEME_SNAPSHOT: ThemeSnapshot = {
  theme: "dark",
  systemDark: false,
};
const THEME_COLOR_META_NAME = "theme-color";
const DYNAMIC_THEME_COLOR_SELECTOR = `meta[name="${THEME_COLOR_META_NAME}"][data-dynamic-theme-color="true"]`;

let listeners: Array<() => void> = [];
const snapshots = new Map<string, ThemeSnapshot>();
let lastDesktopTheme: Theme | null = null;
let lastAndroidBarState: {
  readonly bridge: CafeAndroidBridge;
  readonly backgroundColor: string;
  readonly isDark: boolean;
} | null = null;
let colorResolutionContext: CanvasRenderingContext2D | null | undefined;

function emitChange() {
  for (const listener of listeners) listener();
}

function hasThemeStorage() {
  return typeof window !== "undefined" && typeof localStorage !== "undefined";
}

function getSystemDark() {
  return typeof window !== "undefined" && window.matchMedia(MEDIA_QUERY).matches;
}

function getStored(storageKey = STORAGE_KEY): Theme {
  if (!hasThemeStorage()) return DEFAULT_THEME_SNAPSHOT.theme;
  const raw = localStorage.getItem(storageKey);
  if (raw === "light" || raw === "dark" || raw === "system") return raw;
  if (storageKey !== STORAGE_KEY) return DEFAULT_THEME_SNAPSHOT.theme;
  const legacyRaw = localStorage.getItem(LEGACY_STORAGE_KEY);
  if (legacyRaw === "light" || legacyRaw === "dark" || legacyRaw === "system") {
    localStorage.setItem(STORAGE_KEY, legacyRaw);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
    return legacyRaw;
  }
  return DEFAULT_THEME_SNAPSHOT.theme;
}

function ensureThemeColorMetaTag(): HTMLMetaElement {
  let element = document.querySelector<HTMLMetaElement>(DYNAMIC_THEME_COLOR_SELECTOR);
  if (element) {
    return element;
  }

  element = document.createElement("meta");
  element.name = THEME_COLOR_META_NAME;
  element.setAttribute("data-dynamic-theme-color", "true");
  document.head.append(element);
  return element;
}

function normalizeThemeColor(value: string | null | undefined): string | null {
  const normalizedValue = value?.trim().toLowerCase();
  if (
    !normalizedValue ||
    normalizedValue === "transparent" ||
    normalizedValue === "rgba(0, 0, 0, 0)" ||
    normalizedValue === "rgba(0 0 0 / 0)"
  ) {
    return null;
  }

  return value?.trim() ?? null;
}

function resolveBrowserChromeSurface(): HTMLElement {
  return (
    document.querySelector<HTMLElement>("main[data-slot='sidebar-inset']") ??
    document.querySelector<HTMLElement>("[data-slot='sidebar-inner']") ??
    document.body
  );
}

function toHexByte(channel: number): string {
  return Math.max(0, Math.min(255, Math.round(channel)))
    .toString(16)
    .padStart(2, "0");
}

function resolveCssColorToHex(value: string): string | null {
  const trimmed = value.trim();
  const hexMatch = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (hexMatch?.[1]) {
    return `#${hexMatch[1].toLowerCase()}`;
  }
  const rgbMatch =
    /^rgba?\(\s*([+-]?\d*\.?\d+)\s*[,\s]\s*([+-]?\d*\.?\d+)\s*[,\s]\s*([+-]?\d*\.?\d+)(?:\s*[,/]\s*([+-]?\d*\.?\d+%?))?\s*\)$/i.exec(
      trimmed,
    );
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
    }
  }
  if (colorResolutionContext === undefined && typeof document !== "undefined") {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      colorResolutionContext = canvas.getContext("2d", { willReadFrequently: true });
    } catch {
      colorResolutionContext = null;
    }
  }
  const ctx = colorResolutionContext;
  if (!ctx) return null;
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillStyle = "rgba(0, 0, 0, 0)";
  ctx.fillStyle = trimmed;
  ctx.fillRect(0, 0, 1, 1);
  const pixel = ctx.getImageData(0, 0, 1, 1).data;
  if ((pixel[3] ?? 0) === 0) return null;
  return `#${toHexByte(pixel[0] ?? 0)}${toHexByte(pixel[1] ?? 0)}${toHexByte(pixel[2] ?? 0)}`;
}

function syncAndroidSystemBarAppearance(backgroundColor: string) {
  const bridge = readAndroidBridge();
  if (typeof bridge?.setSystemBarAppearance !== "function") return;
  const hexColor = resolveCssColorToHex(backgroundColor);
  if (!hexColor) return;
  const isDark = document.documentElement.classList.contains("dark");
  if (
    lastAndroidBarState &&
    lastAndroidBarState.bridge === bridge &&
    lastAndroidBarState.backgroundColor === hexColor &&
    lastAndroidBarState.isDark === isDark
  ) {
    return;
  }
  lastAndroidBarState = { bridge, backgroundColor: hexColor, isDark };
  void bridge.setSystemBarAppearance({ backgroundColor: hexColor, isDark }).catch(() => {
    if (
      lastAndroidBarState?.bridge === bridge &&
      lastAndroidBarState.backgroundColor === hexColor &&
      lastAndroidBarState.isDark === isDark
    ) {
      lastAndroidBarState = null;
    }
  });
}

export function syncBrowserChromeTheme() {
  if (typeof document === "undefined" || typeof getComputedStyle === "undefined") return;
  const surface = resolveBrowserChromeSurface();
  if (surface === document.body) {
    document.body.style.removeProperty("background-color");
  }
  const surfaceColor = normalizeThemeColor(getComputedStyle(surface).backgroundColor);
  let fallbackColor: string | null = null;
  if (!surfaceColor) {
    document.body.style.removeProperty("background-color");
    fallbackColor = normalizeThemeColor(getComputedStyle(document.body).backgroundColor);
  }
  const backgroundColor = surfaceColor ?? fallbackColor;
  if (!backgroundColor) return;

  document.documentElement.style.backgroundColor = backgroundColor;
  document.body.style.backgroundColor = backgroundColor;
  ensureThemeColorMetaTag().setAttribute("content", backgroundColor);
  syncAndroidSystemBarAppearance(backgroundColor);
}

const THEME_TRANSITION_CLASS = "theme-transition";
const THEME_TRANSITION_MS = 260;
let themeTransitionTimer: ReturnType<typeof setTimeout> | null = null;

function prefersReducedMotion() {
  return (
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function applyThemeClass(theme: Theme) {
  const isDark = theme === "dark" || (theme === "system" && getSystemDark());
  document.documentElement.classList.toggle("dark", isDark);
  syncBrowserChromeTheme();
  syncDesktopTheme(theme);
}

function applyTheme(theme: Theme, animate = false) {
  if (typeof document === "undefined" || typeof window === "undefined") return;

  const root = document.documentElement;

  if (!animate || prefersReducedMotion()) {
    applyThemeClass(theme);
    return;
  }

  // Enable a brief, global color transition so light/dark swaps fade rather
  // than snap. The `.theme-transition` class (see index.css) transitions
  // color-bearing properties; we remove it once the fade settles so it never
  // affects normal interactions.
  if (themeTransitionTimer !== null) {
    clearTimeout(themeTransitionTimer);
  }
  root.classList.add(THEME_TRANSITION_CLASS);
  // Force a style flush so the transition is part of the before-change style;
  // without it the class add and color change coalesce and the fade is skipped.
  // oxlint-disable-next-line no-unused-expressions
  root.offsetWidth;
  applyThemeClass(theme);
  themeTransitionTimer = setTimeout(() => {
    root.classList.remove(THEME_TRANSITION_CLASS);
    themeTransitionTimer = null;
    syncBrowserChromeTheme();
  }, THEME_TRANSITION_MS);
}

function syncDesktopTheme(theme: Theme) {
  if (typeof window === "undefined") return;
  const bridge = window.desktopBridge;
  // Auxiliary renderers, including global dictation, deliberately receive a
  // smaller preload bridge. Theme initialization also runs during module
  // evaluation, so assuming every desktop bridge owns native theme control
  // would stop the renderer before it can send its readiness handshake.
  if (typeof bridge?.setTheme !== "function" || lastDesktopTheme === theme) {
    return;
  }

  lastDesktopTheme = theme;
  void bridge.setTheme(theme).catch(() => {
    if (lastDesktopTheme === theme) {
      lastDesktopTheme = null;
    }
  });
}

// Apply immediately on module load to prevent flash
if (typeof document !== "undefined" && hasThemeStorage()) {
  applyTheme(getStored());
}

function getSnapshot(storageKey: string): ThemeSnapshot {
  if (!hasThemeStorage()) return DEFAULT_THEME_SNAPSHOT;
  const theme = getStored(storageKey);
  const systemDark = theme === "system" ? getSystemDark() : false;

  const lastSnapshot = snapshots.get(storageKey);
  if (lastSnapshot && lastSnapshot.theme === theme && lastSnapshot.systemDark === systemDark) {
    return lastSnapshot;
  }

  const snapshot = { theme, systemDark };
  snapshots.set(storageKey, snapshot);
  return snapshot;
}

function getServerSnapshot() {
  return DEFAULT_THEME_SNAPSHOT;
}

function subscribe(listener: () => void, storageKey: string): () => void {
  if (typeof window === "undefined") return () => {};
  listeners.push(listener);

  // Listen for system preference changes
  const mq = window.matchMedia(MEDIA_QUERY);
  const handleChange = () => {
    if (getStored(storageKey) === "system") applyTheme("system", true);
    emitChange();
  };
  mq.addEventListener("change", handleChange);

  // Listen for storage changes from other tabs
  const handleStorage = (e: StorageEvent) => {
    if (e.key === storageKey || (storageKey === STORAGE_KEY && e.key === LEGACY_STORAGE_KEY)) {
      applyTheme(getStored(storageKey), true);
      emitChange();
    }
  };
  window.addEventListener("storage", handleStorage);

  return () => {
    listeners = listeners.filter((l) => l !== listener);
    mq.removeEventListener("change", handleChange);
    window.removeEventListener("storage", handleStorage);
  };
}

export function useTheme() {
  const environmentId = useWorkspaceEnvironmentId();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  // Keep the existing local preference and migration unchanged. A saved
  // server gets its own renderer theme on this device, like its other views.
  const storageKey =
    environmentId && environmentId !== primaryEnvironmentId
      ? `${STORAGE_KEY}:server:${encodeURIComponent(environmentId)}`
      : STORAGE_KEY;
  const subscribeTheme = useCallback(
    (listener: () => void) => subscribe(listener, storageKey),
    [storageKey],
  );
  const readTheme = useCallback(() => getSnapshot(storageKey), [storageKey]);
  const snapshot = useSyncExternalStore(subscribeTheme, readTheme, getServerSnapshot);
  const theme = snapshot.theme;

  const resolvedTheme: "light" | "dark" =
    theme === "system" ? (snapshot.systemDark ? "dark" : "light") : theme;

  const setTheme = useCallback(
    (next: Theme) => {
      if (!hasThemeStorage()) return;
      localStorage.setItem(storageKey, next);
      if (storageKey === STORAGE_KEY) localStorage.removeItem(LEGACY_STORAGE_KEY);
      applyTheme(next, true);
      emitChange();
    },
    [storageKey],
  );

  // Keep DOM in sync on mount/change
  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  return { theme, setTheme, resolvedTheme } as const;
}

/**
 * Read-only subscription to this device's primary (local) resolved theme,
 * unaffected by which remote workspace is currently viewed and without
 * mutating the active document's dark class.
 */
export function usePrimaryResolvedTheme(): "light" | "dark" {
  const subscribePrimary = useCallback(
    (listener: () => void) => subscribe(listener, STORAGE_KEY),
    [],
  );
  const readPrimary = useCallback(() => getSnapshot(STORAGE_KEY), []);
  const snapshot = useSyncExternalStore(subscribePrimary, readPrimary, getServerSnapshot);
  return snapshot.theme === "system" ? (snapshot.systemDark ? "dark" : "light") : snapshot.theme;
}
