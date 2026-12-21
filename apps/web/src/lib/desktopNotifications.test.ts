import { EnvironmentId, ThreadId } from "@cafecode/contracts";
import { afterEach, expect, it, vi } from "vitest";
import {
  desktopThreadNotificationTag,
  hasNativeNotificationBridge,
  openDesktopNotificationSettings,
  parseDesktopThreadNotificationTag,
  requestDesktopNotificationPermission,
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

it("parses valid length-prefixed thread notification tags and rejects malformed or legacy tags", () => {
  const refs = [
    {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread-1"),
    },
    {
      environmentId: EnvironmentId.make("env:with:colons-and-dashes"),
      threadId: ThreadId.make("thread:with:colons-and-dashes"),
    },
  ] as const;
  for (const ref of refs) {
    const tag = desktopThreadNotificationTag(ref);
    expect(parseDesktopThreadNotificationTag(tag)).toEqual(ref);
  }

  for (const invalid of [
    "",
    "foreign-tag",
    "cafe-code-thread-legacy-id",
    "cafe-code-thread:",
    "cafe-code-thread:0::thread-1",
    "cafe-code-thread:01:a:thread-1",
    "cafe-code-thread:-2:ab:thread-1",
    "cafe-code-thread:99999999999999999999:ab:thread-1",
    "cafe-code-thread:4:env:thread-1",
    "cafe-code-thread:3:env:",
    "cafe-code-thread:3:   :thread-1",
    "cafe-code-thread:3:env:   ",
  ]) {
    expect(parseDesktopThreadNotificationTag(invalid)).toBeNull();
  }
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
