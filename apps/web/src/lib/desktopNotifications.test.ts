import { EnvironmentId, ThreadId } from "@cafecode/contracts";
import { afterEach, expect, it, vi } from "vitest";
import {
  desktopThreadNotificationTag,
  hasNativeNotificationBridge,
  sendDesktopNotification,
} from "./desktopNotifications";

afterEach(() => vi.unstubAllGlobals());

it("keeps delimiter-bearing environment and chat identities distinct", () => {
  const first = desktopThreadNotificationTag({
    environmentId: EnvironmentId.make("a-b"),
    threadId: ThreadId.make("c"),
  });
  const second = desktopThreadNotificationTag({
    environmentId: EnvironmentId.make("a"),
    threadId: ThreadId.make("b-c"),
  });
  expect(first).not.toBe(second);
});

it("returns finite failure for absent bridges, malformed results and opaque exceptions", async () => {
  const input = { title: "Chat", body: "Finished running", tag: "test-owned" };
  const show = vi.fn();
  vi.stubGlobal("window", { desktopBridge: { showNotification: show } });
  expect(hasNativeNotificationBridge()).toBe(true);
  const opaque = {
    toString: vi.fn(() => {
      throw new Error("must not coerce");
    }),
  };
  show.mockRejectedValueOnce(opaque);
  await expect(sendDesktopNotification(input)).resolves.toBe("failed");
  expect(opaque.toString).not.toHaveBeenCalled();
  show.mockResolvedValueOnce({ message: "opaque native failure" });
  await expect(sendDesktopNotification(input)).resolves.toBe("failed");
  vi.stubGlobal("window", {});
  expect(hasNativeNotificationBridge()).toBe(false);
  await expect(sendDesktopNotification(input)).resolves.toBe("unsupported");
});

it("routes native notifications through window.cafeAndroidBridge when present", async () => {
  const showNotification = vi.fn().mockResolvedValue("sent");
  vi.stubGlobal("window", {
    cafeAndroidBridge: {
      platform: "android",
      showNotification,
    },
  });
  expect(hasNativeNotificationBridge()).toBe(true);
  await expect(
    sendDesktopNotification({ title: "Cafe", body: "Done", tag: "thread-tag" }),
  ).resolves.toBe("sent");
  expect(showNotification).toHaveBeenCalledWith({
    title: "Cafe",
    body: "Done",
    tag: "thread-tag",
  });
});
