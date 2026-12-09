import { afterEach, describe, expect, it, vi } from "vitest";
import {
  handleAndroidBackPress,
  installAndroidBackHandler,
  registerAndroidBackHandler,
} from "./backHandler";

describe("Android back handler", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("invokes registered overlay handlers LIFO and skips false responses", () => {
    const calls: string[] = [];
    cleanups.push(
      registerAndroidBackHandler(() => {
        calls.push("first");
        return true;
      }),
    );
    cleanups.push(
      registerAndroidBackHandler(() => {
        calls.push("second");
        return false;
      }),
    );
    expect(handleAndroidBackPress()).toBe(true);
    expect(calls).toEqual(["second", "first"]);
  });

  it("goes back in SPA history when __TSR_index > 0", () => {
    const back = vi.fn();
    vi.stubGlobal("window", {
      history: { state: { __TSR_index: 2 }, back },
      location: { pathname: "/env/thread-1" },
    });
    expect(handleAndroidBackPress()).toBe(true);
    expect(back).toHaveBeenCalledOnce();
  });

  it("navigates from settings to root when __TSR_index is 0", () => {
    const navigate = vi.fn();
    vi.stubGlobal("window", {
      history: { state: { __TSR_index: 0 }, back: vi.fn() },
      location: { pathname: "/settings/notifications" },
    });
    expect(handleAndroidBackPress({ navigate })).toBe(true);
    expect(navigate).toHaveBeenCalledWith({ to: "/" });
  });

  it("returns false at root chat so Android moves the task to background", () => {
    vi.stubGlobal("window", {
      history: { state: { __TSR_index: 0 }, back: vi.fn() },
      location: { pathname: "/env/thread-1" },
    });
    expect(handleAndroidBackPress()).toBe(false);
  });

  it("installs and uninstalls window.__cafeAndroidHandleBack", () => {
    const win: Record<string, unknown> = {
      history: { state: { __TSR_index: 0 }, back: vi.fn() },
      location: { pathname: "/" },
    };
    vi.stubGlobal("window", win);
    const uninstall = installAndroidBackHandler();
    expect(typeof win.__cafeAndroidHandleBack).toBe("function");
    expect((win.__cafeAndroidHandleBack as () => boolean)()).toBe(false);
    uninstall();
    expect(win.__cafeAndroidHandleBack).toBeUndefined();
  });
});
