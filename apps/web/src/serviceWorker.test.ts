import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { webAppIconUrl } from "@cafecode/shared/webAppBranding";

type PushEvent = { data: { json: () => unknown }; waitUntil: (work: Promise<void>) => void };
type ClickEvent = Pick<PushEvent, "waitUntil"> & {
  notification: { data: { threadPath: string }; close: () => void };
};
const source = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");

function fixture(focused = false) {
  const listeners = new Map<string, (event: PushEvent) => void>();
  let onClick: (event: ClickEvent) => void;
  const focus = vi.fn();
  const navigate = vi.fn();
  const openWindow = vi.fn();
  const showNotification = vi.fn(async (_title: string, _options: unknown) => {});
  const fetch = vi.fn();
  runInNewContext(source, {
    URL,
    fetch,
    self: {
      addEventListener(name: string, listener: (event: PushEvent | ClickEvent) => void) {
        if (name === "notificationclick") onClick = listener;
        else listeners.set(name, listener);
      },
      registration: { showNotification },
      clients: {
        openWindow,
        matchAll: async () =>
          focused
            ? [{ focused: true, url: "https://cafe.invalid/env/thread", focus, navigate }]
            : [],
      },
    },
  });
  return {
    showNotification,
    fetch,
    focus,
    navigate,
    openWindow,
    click: async (threadPath: string) => {
      let pending: Promise<void> | undefined;
      const close = vi.fn();
      onClick({
        notification: { data: { threadPath }, close },
        waitUntil: (work) => {
          pending = work;
        },
      });
      expect(close).toHaveBeenCalledOnce();
      expect(pending).toBeDefined();
      await pending;
    },
    push: async (payload: unknown) => {
      let pending: Promise<void> | undefined;
      listeners.get("push")!({
        data: { json: () => payload },
        waitUntil: (work) => {
          pending = work;
        },
      });
      expect(pending).toBeDefined();
      await pending;
    },
  };
}

describe("push notification navigation", () => {
  it("marks chat launches in both existing and new windows for a sidebar reveal", async () => {
    const existing = fixture(true);
    await existing.click("/env/thread");
    expect(existing.focus).toHaveBeenCalledOnce();
    expect(existing.navigate).toHaveBeenCalledExactlyOnceWith("/env/thread?fromNotification=1");
    expect(existing.openWindow).not.toHaveBeenCalled();

    const fresh = fixture();
    await fresh.click("/other/chat");
    expect(fresh.openWindow).toHaveBeenCalledExactlyOnceWith("/other/chat?fromNotification=1");
  });

  it("leaves fallback navigation unmarked", async () => {
    const worker = fixture();
    await worker.click("/");
    await worker.click("//foreign.invalid/chat");
    expect(worker.openWindow.mock.calls).toEqual([["/"], ["/"]]);
  });
});

describe("push notification artwork", () => {
  it("uses the exact custom icon and badge selected by the delivering server", async () => {
    const worker = fixture();
    const branding = `custom:sha256-${"a".repeat(64)}.webp` as const;
    const icon = webAppIconUrl(branding, "app-192");
    const badge = webAppIconUrl(branding, "badge-96");
    await worker.push({
      title: "Synthetic thread",
      body: "Finished running",
      tag: "thread",
      threadPath: "/env/thread",
      icon,
      badge,
    });
    expect(worker.showNotification).toHaveBeenCalledExactlyOnceWith("Synthetic thread", {
      body: "Finished running",
      tag: "thread",
      data: { threadPath: "/env/thread" },
      icon,
      badge,
    });
    expect(worker.fetch).not.toHaveBeenCalled();
  });

  it("uses neutral artwork for older payloads and refuses arbitrary image fetches", async () => {
    const worker = fixture();
    for (const payload of [
      {},
      null,
      { icon: "https://foreign.invalid/image.png", badge: "//foreign.invalid/badge.png" },
      { icon: "/api/branding/app-icon/v1/../../secret", badge: "/favicon-32x32.png?token=secret" },
    ]) {
      await worker.push(payload);
      expect(worker.showNotification).toHaveBeenLastCalledWith(
        "Cafe Code",
        expect.objectContaining({
          icon: webAppIconUrl("neutral", "app-192"),
          badge: webAppIconUrl("neutral", "badge-96"),
        }),
      );
    }
    expect(worker.fetch).not.toHaveBeenCalled();
  });

  it("still suppresses a system notification when its thread is focused", async () => {
    const worker = fixture(true);
    await worker.push({
      threadPath: "/env/thread",
      icon: webAppIconUrl("default", "app-192"),
      badge: webAppIconUrl("default", "badge-96"),
    });
    expect(worker.showNotification).not.toHaveBeenCalled();
  });
});
