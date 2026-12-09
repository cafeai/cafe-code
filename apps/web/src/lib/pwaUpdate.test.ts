import { describe, expect, it, vi } from "vitest";
import { injectWebBuildMeta } from "../../buildVersionPlugin";
import {
  extractWebBuildIdFromHtml,
  installPwaAutoUpdater,
  isUserEditingText,
  isValidWebBuildId,
  PWA_UPDATE_ATTEMPT_STORAGE_KEY,
  WEB_BUILD_META_NAME,
} from "./pwaUpdate";

const BUILD_A = "a".repeat(64);
const BUILD_B = "b".repeat(64);

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function makeFakeEnv(options: {
  readonly buildId?: string | null;
  readonly activeElement?: unknown;
  readonly visibilityState?: DocumentVisibilityState;
}) {
  const docTarget = new EventTarget();
  const winTarget = new EventTarget();
  const state = {
    visibilityState: options.visibilityState ?? ("visible" as DocumentVisibilityState),
    activeElement: options.activeElement ?? null,
  };
  Object.defineProperties(docTarget, {
    visibilityState: {
      get: () => state.visibilityState,
      configurable: true,
    },
    activeElement: {
      get: () => state.activeElement,
      configurable: true,
    },
    querySelector: {
      value: (selector: string) => {
        if (selector === `meta[name="${WEB_BUILD_META_NAME}"]` && options.buildId) {
          return { getAttribute: (name: string) => (name === "content" ? options.buildId : null) };
        }
        return null;
      },
      configurable: true,
    },
  });
  const doc = docTarget as unknown as Document;

  const win = winTarget as unknown as Window;
  return { doc, win, state };
}

function htmlResponse(
  buildId: string | null,
  status = 200,
  contentType = "text/html; charset=utf-8",
) {
  const body = buildId
    ? `<!doctype html><html><head><meta name="${WEB_BUILD_META_NAME}" content="${buildId}" /></head><body></body></html>`
    : "<!doctype html><html><head></head><body></body></html>";
  return new Response(body, { status, headers: { "content-type": contentType } });
}

describe("pwaUpdate", () => {
  it("injects and extracts exact 64-hex build metadata in both attribute orders", () => {
    const html = injectWebBuildMeta(
      "<html><head><title>Cafe</title></head><body></body></html>",
      BUILD_A,
    );
    expect(extractWebBuildIdFromHtml(html)).toBe(BUILD_A);
    expect(
      extractWebBuildIdFromHtml(`<meta content='${BUILD_B}' name="${WEB_BUILD_META_NAME}">`),
    ).toBe(BUILD_B);
    expect(
      extractWebBuildIdFromHtml(`<meta name="${WEB_BUILD_META_NAME}" content="not-hex">`),
    ).toBeNull();
    expect(isValidWebBuildId(BUILD_A)).toBe(true);
    expect(isValidWebBuildId("short")).toBe(false);
  });

  it("detects actively focused text inputs and contenteditable elements", () => {
    expect(
      isUserEditingText({ activeElement: { tagName: "TEXTAREA" } } as unknown as Document),
    ).toBe(true);
    expect(
      isUserEditingText({
        activeElement: { tagName: "INPUT", type: "text" },
      } as unknown as Document),
    ).toBe(true);
    expect(
      isUserEditingText({
        activeElement: { tagName: "INPUT", type: "checkbox" },
      } as unknown as Document),
    ).toBe(false);
    expect(
      isUserEditingText({
        activeElement: { tagName: "DIV", isContentEditable: true },
      } as unknown as Document),
    ).toBe(true);
    expect(isUserEditingText({ activeElement: null } as unknown as Document)).toBe(false);
  });

  it("reloads on visibility resume when the server serves a newer build and guards against reload loops", async () => {
    const { doc, win } = makeFakeEnv({ buildId: BUILD_A });
    const storage = makeMemoryStorage();
    const reload = vi.fn();
    const updateServiceWorker = vi.fn(async () => undefined);
    const fetchMock = vi.fn(async () => htmlResponse(BUILD_B));
    let clock = 100_000;

    const cleanup = installPwaAutoUpdater({
      document: doc,
      window: win,
      storage,
      reload,
      updateServiceWorker,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      now: () => clock,
      getWsStatus: () => ({ phase: "connected", connectedAt: "2026-12-08T20:00:00.000Z" }),
      subscribeWsStatus: () => () => undefined,
    });

    try {
      doc.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
      expect(updateServiceWorker).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        "/",
        expect.objectContaining({ cache: "no-store", credentials: "include" }),
      );
      expect(storage.getItem(PWA_UPDATE_ATTEMPT_STORAGE_KEY)).toBe(BUILD_B);

      // Even after the throttle window passes, the exact same build must not loop.
      clock += 60_000;
      doc.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });

  it("checks immediately on WebSocket reconnect after initial boot and ignores non-HTML/error responses", async () => {
    const { doc, win } = makeFakeEnv({ buildId: BUILD_A });
    const storage = makeMemoryStorage();
    const reload = vi.fn();
    let wsListener:
      | ((status: { readonly phase: string; readonly connectedAt: string | null }) => void)
      | undefined;
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
      .mockResolvedValueOnce(htmlResponse(BUILD_B));

    const cleanup = installPwaAutoUpdater({
      document: doc,
      window: win,
      storage,
      reload,
      updateServiceWorker: async () => undefined,
      fetch: fetchMock,
      getWsStatus: () => ({ phase: "idle", connectedAt: null }),
      subscribeWsStatus: (listener) => {
        wsListener = listener;
        return () => {
          wsListener = undefined;
        };
      },
    });

    try {
      // First connection does not trigger an update check.
      wsListener?.({ phase: "connected", connectedAt: "2026-12-08T20:00:00.000Z" });
      expect(fetchMock).not.toHaveBeenCalled();

      // Reconnect after server outage with 502 HTML response does not reload.
      wsListener?.({ phase: "connected", connectedAt: "2026-12-08T20:01:00.000Z" });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(reload).not.toHaveBeenCalled();

      // Next reconnect sees the new build digest and reloads immediately.
      wsListener?.({ phase: "connected", connectedAt: "2026-12-08T20:02:00.000Z" });
      await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    } finally {
      cleanup();
    }
  });

  it("defers reload while the user is actively typing and reloads once editing finishes", async () => {
    const { doc, win, state } = makeFakeEnv({
      buildId: BUILD_A,
      activeElement: { tagName: "TEXTAREA" },
    });
    const storage = makeMemoryStorage();
    const reload = vi.fn();
    const fetchMock = vi.fn(async () => htmlResponse(BUILD_B));

    const cleanup = installPwaAutoUpdater({
      document: doc,
      window: win,
      storage,
      reload,
      updateServiceWorker: async () => undefined,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      getWsStatus: () => ({ phase: "connected", connectedAt: "2026-12-08T20:00:00.000Z" }),
      subscribeWsStatus: () => () => undefined,
    });

    try {
      doc.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      // Allow the response stream to settle while still focused on the textarea.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reload).not.toHaveBeenCalled();

      state.activeElement = null;
      doc.dispatchEvent(new Event("focusout"));
      await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    } finally {
      cleanup();
    }
  });

  it("reloads once on vite:preloadError when an old PWA hits a retired chunk hash", () => {
    const { doc, win } = makeFakeEnv({ buildId: BUILD_A });
    const storage = makeMemoryStorage();
    const reload = vi.fn();

    const cleanup = installPwaAutoUpdater({
      document: doc,
      window: win,
      storage,
      reload,
      updateServiceWorker: async () => undefined,
      fetch: vi.fn() as unknown as typeof globalThis.fetch,
      getWsStatus: () => ({ phase: "connected", connectedAt: "2026-12-08T20:00:00.000Z" }),
      subscribeWsStatus: () => () => undefined,
    });

    try {
      const firstEvent = new Event("vite:preloadError", { cancelable: true });
      win.dispatchEvent(firstEvent);
      expect(firstEvent.defaultPrevented).toBe(true);
      expect(reload).toHaveBeenCalledTimes(1);

      const secondEvent = new Event("vite:preloadError", { cancelable: true });
      win.dispatchEvent(secondEvent);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });
});
