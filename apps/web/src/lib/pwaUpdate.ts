import { appAtomRegistry } from "../rpc/atomRegistry";
import { getWsConnectionStatus, wsConnectionStatusAtom } from "../rpc/wsConnectionState";

export const WEB_BUILD_META_NAME = "cafe-code-web-build";
export const PWA_UPDATE_ATTEMPT_STORAGE_KEY = "cafe-code:pwa-update-attempted:v1";

const MAX_INDEX_HTML_BYTES = 65_536;
const MIN_PASSIVE_CHECK_INTERVAL_MS = 30_000;
const CHECK_TIMEOUT_MS = 10_000;
const BUILD_ID_PATTERN = /^[a-f0-9]{64}$/;
const META_NAME_FIRST_PATTERN =
  /<meta\b[^>]*\bname=["']cafe-code-web-build["'][^>]*\bcontent=["']([a-f0-9]{64})["'][^>]*>/i;
const META_CONTENT_FIRST_PATTERN =
  /<meta\b[^>]*\bcontent=["']([a-f0-9]{64})["'][^>]*\bname=["']cafe-code-web-build["'][^>]*>/i;
const EDITABLE_INPUT_TYPES = new Set([
  "",
  "text",
  "search",
  "url",
  "email",
  "password",
  "tel",
  "number",
]);

export function isValidWebBuildId(value: string | null | undefined): value is string {
  return typeof value === "string" && BUILD_ID_PATTERN.test(value);
}

export function readCurrentWebBuildId(doc: Document = document): string | null {
  const value = doc
    .querySelector(`meta[name="${WEB_BUILD_META_NAME}"]`)
    ?.getAttribute("content")
    ?.trim();
  return isValidWebBuildId(value) ? value : null;
}

export function extractWebBuildIdFromHtml(html: string): string | null {
  const bounded = html.length > MAX_INDEX_HTML_BYTES ? html.slice(0, MAX_INDEX_HTML_BYTES) : html;
  const match = META_NAME_FIRST_PATTERN.exec(bounded) ?? META_CONTENT_FIRST_PATTERN.exec(bounded);
  const candidate = match?.[1];
  return isValidWebBuildId(candidate) ? candidate : null;
}

export function isUserEditingText(doc: Document = document): boolean {
  const active = doc.activeElement;
  if (!active) return false;
  const tagName = active.tagName?.toUpperCase();
  if (tagName === "TEXTAREA") return true;
  if (tagName === "INPUT") {
    const type = ((active as HTMLInputElement).type ?? "").toLowerCase();
    return EDITABLE_INPUT_TYPES.has(type);
  }
  return (active as HTMLElement).isContentEditable === true;
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  }
  const decoder = new TextDecoder("utf-8");
  let bytesRead = 0;
  let result = "";
  try {
    while (bytesRead < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - bytesRead;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      bytesRead += slice.byteLength;
      result += decoder.decode(slice, { stream: true });
    }
    result += decoder.decode();
    return result;
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

function readAttemptedTarget(storage: Storage | null): string | null {
  try {
    return storage?.getItem(PWA_UPDATE_ATTEMPT_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

function writeAttemptedTarget(storage: Storage | null, value: string): void {
  try {
    storage?.setItem(PWA_UPDATE_ATTEMPT_STORAGE_KEY, value);
  } catch {
    // Ignore storage unavailability (private mode / quota).
  }
}

function clearAttemptedTarget(storage: Storage | null): void {
  try {
    storage?.removeItem(PWA_UPDATE_ATTEMPT_STORAGE_KEY);
  } catch {
    // Ignore storage unavailability.
  }
}

export interface PwaAutoUpdaterOptions {
  readonly document?: Document;
  readonly window?: Window;
  readonly fetch?: typeof globalThis.fetch;
  readonly reload?: () => void;
  readonly storage?: Storage | null;
  readonly now?: () => number;
  readonly minCheckIntervalMs?: number;
  readonly checkTimeoutMs?: number;
  readonly updateServiceWorker?: () => Promise<void>;
  readonly subscribeWsStatus?: (
    listener: (status: { readonly phase: string; readonly connectedAt: string | null }) => void,
  ) => () => void;
  readonly getWsStatus?: () => { readonly phase: string; readonly connectedAt: string | null };
}

/**
 * Keeps installed web PWAs and long-lived browser tabs fresh after server
 * rebuilds/restarts.
 *
 * Mobile PWAs often stay suspended in memory across hours or days instead of
 * reloading `index.html`. When the app resumes or its WebSocket reconnects to
 * a freshly built server, this checks the live uncached `index.html` build
 * digest (and pokes `/sw.js` for updates), reloading once when a newer build
 * is served — deferring if the user is actively typing in a text field, and
 * guarding against reload loops via sessionStorage.
 */
export function installPwaAutoUpdater(options: PwaAutoUpdaterOptions = {}): () => void {
  const win = options.window ?? (typeof window === "undefined" ? undefined : window);
  const doc = options.document ?? (typeof document === "undefined" ? undefined : document);
  if (!win || !doc) {
    return () => undefined;
  }

  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const reload = options.reload ?? (() => win.location.reload());
  const storage =
    options.storage !== undefined
      ? options.storage
      : (() => {
          try {
            return win.sessionStorage;
          } catch {
            return null;
          }
        })();
  const now = options.now ?? (() => Date.now());
  const minCheckIntervalMs = options.minCheckIntervalMs ?? MIN_PASSIVE_CHECK_INTERVAL_MS;
  const checkTimeoutMs = options.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
  const updateServiceWorker =
    options.updateServiceWorker ??
    (async () => {
      if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
      const registration = await navigator.serviceWorker.getRegistration("/sw.js");
      await registration?.update();
    });
  const getWsStatus = options.getWsStatus ?? (() => getWsConnectionStatus());
  const subscribeWsStatus =
    options.subscribeWsStatus ??
    ((listener) => appAtomRegistry.subscribe(wsConnectionStatusAtom, listener));

  const currentBuildId = readCurrentWebBuildId(doc);
  if (currentBuildId && readAttemptedTarget(storage) === currentBuildId) {
    clearAttemptedTarget(storage);
  }

  let disposed = false;
  let inFlight = false;
  let recheckRequested = false;
  let lastCheckAt = Number.NEGATIVE_INFINITY;
  let pendingBuildId: string | null = null;
  let activeController: AbortController | null = null;
  let deferredFocusTimer: ReturnType<typeof setTimeout> | null = null;
  let lastConnectedAt: string | null = (() => {
    const initial = getWsStatus();
    return initial.phase === "connected" ? initial.connectedAt : null;
  })();

  const triggerReloadFor = (targetKey: string) => {
    if (disposed) return;
    if (readAttemptedTarget(storage) === targetKey) {
      return;
    }
    pendingBuildId = null;
    writeAttemptedTarget(storage, targetKey);
    reload();
  };

  const applyPendingUpdateIfIdle = (): boolean => {
    if (disposed || !pendingBuildId) return false;
    if (isUserEditingText(doc)) return false;
    triggerReloadFor(pendingBuildId);
    return true;
  };

  const checkForUpdate = (force: boolean) => {
    if (disposed) return;
    if (applyPendingUpdateIfIdle()) return;
    if (inFlight) {
      if (force) recheckRequested = true;
      return;
    }
    const timestamp = now();
    if (!force && timestamp - lastCheckAt < minCheckIntervalMs) return;

    lastCheckAt = timestamp;
    inFlight = true;

    void updateServiceWorker().catch(() => undefined);

    if (!currentBuildId) {
      inFlight = false;
      return;
    }

    const controller = new AbortController();
    activeController = controller;
    const timeoutId = setTimeout(() => controller.abort(), checkTimeoutMs);

    void fetchImpl("/", {
      cache: "no-store",
      credentials: "include",
      headers: { accept: "text/html" },
      signal: controller.signal,
    })
      .then(async (response) => {
        if (disposed || !response.ok) return;
        const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
        if (!contentType.includes("text/html")) return;
        const html = await readBoundedResponseText(response, MAX_INDEX_HTML_BYTES);
        if (disposed) return;
        const serverBuildId = extractWebBuildIdFromHtml(html);
        if (!serverBuildId || serverBuildId === currentBuildId) return;
        if (readAttemptedTarget(storage) === serverBuildId) return;
        if (isUserEditingText(doc)) {
          pendingBuildId = serverBuildId;
          return;
        }
        triggerReloadFor(serverBuildId);
      })
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timeoutId);
        if (activeController === controller) activeController = null;
        inFlight = false;
        if (recheckRequested && !disposed) {
          recheckRequested = false;
          checkForUpdate(true);
        }
      });
  };

  const onVisibilityChange = () => {
    if (doc.visibilityState === "visible") {
      checkForUpdate(false);
    }
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) {
      checkForUpdate(true);
    }
  };
  const onOnline = () => {
    checkForUpdate(false);
  };
  const onFocusOut = () => {
    if (!pendingBuildId || disposed) return;
    if (deferredFocusTimer !== null) clearTimeout(deferredFocusTimer);
    deferredFocusTimer = setTimeout(() => {
      deferredFocusTimer = null;
      applyPendingUpdateIfIdle();
    }, 0);
  };
  const onPreloadError = (event: Event) => {
    if (disposed) return;
    const key = `preload:${currentBuildId ?? "unknown"}`;
    if (readAttemptedTarget(storage) === key) return;
    event.preventDefault();
    triggerReloadFor(key);
  };

  const unsubscribeWs = subscribeWsStatus((status) => {
    if (disposed || status.phase !== "connected" || !status.connectedAt) return;
    const previous = lastConnectedAt;
    lastConnectedAt = status.connectedAt;
    // Trigger an immediate check when the socket reconnects to a (potentially
    // restarted/rebuilt) server rather than on the initial page boot.
    if (previous !== null && previous !== status.connectedAt) {
      checkForUpdate(true);
    }
  });

  doc.addEventListener("visibilitychange", onVisibilityChange);
  doc.addEventListener("focusout", onFocusOut);
  win.addEventListener("pageshow", onPageShow);
  win.addEventListener("online", onOnline);
  win.addEventListener("vite:preloadError", onPreloadError);

  return () => {
    disposed = true;
    activeController?.abort();
    activeController = null;
    if (deferredFocusTimer !== null) {
      clearTimeout(deferredFocusTimer);
      deferredFocusTimer = null;
    }
    unsubscribeWs();
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    doc.removeEventListener("focusout", onFocusOut);
    win.removeEventListener("pageshow", onPageShow);
    win.removeEventListener("online", onOnline);
    win.removeEventListener("vite:preloadError", onPreloadError);
  };
}
