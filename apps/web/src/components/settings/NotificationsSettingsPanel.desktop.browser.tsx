import "../../index.css";
import type { DesktopNotificationDiagnostics } from "@cafecode/contracts";
import { useSyncExternalStore } from "react";
import { page } from "vitest/browser";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ownNotificationFixture } from "../notificationFixture.test.fixture";

const fixture = vi.hoisted(() => ({
  settings: { notificationsEnabled: false, userInputNotificationsEnabled: false },
  listeners: new Set<() => void>(),
  update: vi.fn(),
  enable: vi.fn(),
  disable: vi.fn(),
  show: vi.fn(),
}));
vi.mock("../../env", () => ({ isElectron: true }));
vi.mock("../../hooks/useSettings", () => ({
  useSettings: () =>
    useSyncExternalStore(
      (listener) => {
        fixture.listeners.add(listener);
        return () => fixture.listeners.delete(listener);
      },
      () => fixture.settings,
    ),
  useUpdateSettings: () => ({ updateSettings: fixture.update }),
  useClientSettingsHydrated: () => true,
}));
vi.mock("../../lib/webPushNotifications", () => ({
  enableWebPushNotifications: fixture.enable,
  disableWebPushNotifications: fixture.disable,
  getWebPushSupport: () => ({ supported: false, reason: "insecure-context" }),
}));

import { NotificationsSettingsPanel } from "./NotificationsSettingsPanel";

let owner: ReturnType<typeof ownNotificationFixture>;
beforeEach((context) => {
  owner = ownNotificationFixture(context);
  fixture.settings = { notificationsEnabled: false, userInputNotificationsEnabled: false };
  fixture.listeners.clear();
  fixture.enable.mockReset();
  fixture.disable.mockReset();
  fixture.show.mockReset().mockResolvedValue("sent");
  fixture.update.mockReset().mockImplementation((patch) => {
    fixture.settings = { ...fixture.settings, ...patch };
    for (const listener of fixture.listeners) listener();
  });
  vi.stubGlobal("desktopBridge", { showNotification: fixture.show });
});
afterEach(async () => {
  await owner.cleanup();
  expect(fixture.listeners.size).toBe(0);
  vi.unstubAllGlobals();
});

it("enables each desktop category only after native acceptance, without browser registration", async () => {
  await owner.mount(<NotificationsSettingsPanel />);
  for (const name of ["Enable user input notifications", "Enable chat completion notifications"]) {
    await owner.run(() => page.getByRole("switch", { name }).click());
    await expect.element(page.getByRole("switch", { name })).toBeChecked();
  }
  expect(fixture.settings).toEqual({
    notificationsEnabled: true,
    userInputNotificationsEnabled: true,
  });
  expect(fixture.show).toHaveBeenCalledTimes(2);
  expect(fixture.show).toHaveBeenLastCalledWith({
    title: "Cafe Code",
    body: "Test notification from Cafe Code.",
    tag: "cafe-code-notification-test",
  });
  expect(fixture.enable).not.toHaveBeenCalled();
  expect(fixture.disable).not.toHaveBeenCalled();
});

it("tests native delivery without enabling either notification category", async () => {
  await owner.mount(<NotificationsSettingsPanel />);
  await owner.run(() => page.getByRole("button", { name: "Send test notification" }).click());
  await expect
    .element(
      page.getByText(
        "Notification sent. If no banner appears, check notification settings and Focus or Do Not Disturb.",
      ),
    )
    .toBeVisible();
  expect(fixture.show).toHaveBeenCalledOnce();
  expect(fixture.update).not.toHaveBeenCalled();
});

it.each(["failed", "unsupported", "throw"])(
  "reports %s without persisting a failed opt-in or exposing raw errors",
  async (result) => {
    if (result === "throw")
      fixture.show.mockRejectedValueOnce(new Error("opaque native path/secret"));
    else fixture.show.mockResolvedValueOnce(result);
    await owner.mount(<NotificationsSettingsPanel />);
    await owner.run(() =>
      page.getByRole("switch", { name: "Enable user input notifications" }).click(),
    );
    await expect
      .element(
        page.getByText(
          result === "unsupported"
            ? "This desktop build cannot send notifications."
            : "Could not send a notification. Allow Cafe Code in system notification settings, then try again. macOS requires a signed app.",
        ),
      )
      .toBeVisible();
    await expect
      .element(page.getByRole("switch", { name: "Enable user input notifications" }))
      .not.toBeChecked();
    expect(fixture.update).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("opaque native path/secret");
  },
);

it("keeps opt-out available without invoking native delivery", async () => {
  fixture.settings = { notificationsEnabled: true, userInputNotificationsEnabled: false };
  await owner.mount(<NotificationsSettingsPanel />);
  await owner.run(() =>
    page.getByRole("switch", { name: "Enable chat completion notifications" }).click(),
  );
  await expect
    .element(page.getByRole("switch", { name: "Enable chat completion notifications" }))
    .not.toBeChecked();
  expect(fixture.update).toHaveBeenCalledExactlyOnceWith({ notificationsEnabled: false });
  expect(fixture.show).not.toHaveBeenCalled();
});

it("does not persist a delayed setup result after its settings page unmounts", async () => {
  let resolve!: (result: "sent" | "cancelled") => void;
  const result = new Promise<"sent" | "cancelled">((complete) => {
    resolve = complete;
  });
  owner.onRetire(() => resolve("cancelled"));
  fixture.show.mockReturnValueOnce(result);
  const mounted = await owner.mount(<NotificationsSettingsPanel />);
  await owner.run(() =>
    page.getByRole("switch", { name: "Enable user input notifications" }).click(),
  );
  expect(fixture.show).toHaveBeenCalledOnce();
  expect(fixture.update).not.toHaveBeenCalled();
  await mounted.unmount();
  resolve("sent");
  await result;
  expect(fixture.update).not.toHaveBeenCalled();
});

function makeMacDiagnostics(
  issue: DesktopNotificationDiagnostics["issue"],
  overrides?: Omit<Partial<DesktopNotificationDiagnostics>, "macOS"> & {
    macOS?: Partial<NonNullable<DesktopNotificationDiagnostics["macOS"]>> | null;
  },
): DesktopNotificationDiagnostics {
  const macOSDefaults: NonNullable<DesktopNotificationDiagnostics["macOS"]> = {
    centerAvailable: true,
    codeSignature: issue === "code-signature-invalid" ? "invalid" : "valid-adhoc",
    authorizationStatus:
      issue === "permission-denied"
        ? "denied"
        : issue === "permission-not-determined"
          ? "not-determined"
          : issue === "provisional-only"
            ? "provisional"
            : "authorized",
    alertStyle: issue === "alerts-disabled" ? "none" : "banner",
    alertSetting: issue === "alerts-disabled" ? "disabled" : "enabled",
    notificationCenterSetting: "enabled",
    lockScreenSetting: "enabled",
    soundSetting: "enabled",
    scheduledDeliverySetting: issue === "scheduled-summary" ? "enabled" : "not-supported",
    deliveredCount: 0,
    ...(overrides?.macOS ?? undefined),
  };
  return {
    platform: "darwin",
    supported: true,
    canOpenSystemSettings: true,
    issue,
    appDisplayName: "Cafe Code (Debug)",
    bundleIdentifier: "com.cafeai.cafecode.debug.runtime.test123",
    ...overrides,
    macOS: overrides && "macOS" in overrides && overrides.macOS === null ? null : macOSDefaults,
  };
}

it.each<{
  issue: DesktopNotificationDiagnostics["issue"];
  expectedText: string;
}>([
  {
    issue: "permission-denied",
    expectedText: "Notifications are turned off for Cafe Code (Debug) in macOS System Settings.",
  },
  {
    issue: "permission-not-determined",
    expectedText:
      "macOS hasn't granted notification permission to Cafe Code (Debug) yet. Click Send test notification to prompt macOS, or allow it in System Settings.",
  },
  {
    issue: "provisional-only",
    expectedText:
      "Cafe Code (Debug) is set to Deliver Quietly in macOS System Settings, so banners won't appear on screen.",
  },
  {
    issue: "alerts-disabled",
    expectedText:
      "Notifications are allowed for Cafe Code (Debug), but the alert style is set to None in macOS System Settings. Switch it to Banners or Alerts.",
  },
  {
    issue: "scheduled-summary",
    expectedText:
      "Notifications for Cafe Code (Debug) are held for Scheduled Summary in macOS System Settings instead of showing immediately.",
  },
  {
    issue: "code-signature-invalid",
    expectedText:
      "This Cafe Code (Debug) build does not have a valid macOS code signature, so macOS may block notifications.",
  },
])(
  "automatically diagnoses macOS issue $issue with the running app name and bundle ID",
  async ({ issue, expectedText }) => {
    const getNotificationDiagnostics = vi.fn().mockResolvedValue(makeMacDiagnostics(issue));
    const openNotificationSettings = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("desktopBridge", {
      showNotification: fixture.show,
      getNotificationDiagnostics,
      openNotificationSettings,
    });

    await owner.mount(<NotificationsSettingsPanel />);
    await expect.element(page.getByText(expectedText)).toBeVisible();
    if (issue !== "code-signature-invalid") {
      await expect
        .element(page.getByText("Bundle ID: com.cafeai.cafecode.debug.runtime.test123"))
        .toBeVisible();
    }
    await owner.run(() => page.getByRole("button", { name: "Open System Settings" }).click());
    expect(openNotificationSettings).toHaveBeenCalledOnce();
  },
);

it("refreshes macOS diagnostics on window focus after settings change", async () => {
  const getNotificationDiagnostics = vi
    .fn()
    .mockResolvedValueOnce(makeMacDiagnostics("permission-denied"))
    .mockResolvedValueOnce(makeMacDiagnostics("ok"));
  vi.stubGlobal("desktopBridge", {
    showNotification: fixture.show,
    getNotificationDiagnostics,
    openNotificationSettings: vi.fn().mockResolvedValue(true),
  });

  await owner.mount(<NotificationsSettingsPanel />);
  await expect
    .element(
      page.getByText(
        "Notifications are turned off for Cafe Code (Debug) in macOS System Settings.",
      ),
    )
    .toBeVisible();

  await owner.run(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await expect
    .element(page.getByText("macOS allows Banners notifications for Cafe Code (Debug)."))
    .toBeVisible();
  expect(getNotificationDiagnostics).toHaveBeenCalledTimes(2);
});

it("prompts macOS permission when not determined and refuses toggles when denied", async () => {
  const getNotificationDiagnostics = vi
    .fn()
    .mockResolvedValueOnce(makeMacDiagnostics("permission-not-determined"))
    .mockResolvedValueOnce(makeMacDiagnostics("permission-denied"));
  const requestNotificationPermission = vi.fn().mockResolvedValue("denied");
  vi.stubGlobal("desktopBridge", {
    showNotification: fixture.show,
    getNotificationDiagnostics,
    requestNotificationPermission,
    openNotificationSettings: vi.fn().mockResolvedValue(true),
  });

  await owner.mount(<NotificationsSettingsPanel />);
  await expect
    .element(
      page.getByText(
        "macOS hasn't granted notification permission to Cafe Code (Debug) yet. Click Send test notification to prompt macOS, or allow it in System Settings.",
      ),
    )
    .toBeVisible();

  await owner.run(() => page.getByRole("button", { name: "Send test notification" }).click());
  expect(requestNotificationPermission).toHaveBeenCalledOnce();
  expect(fixture.show).not.toHaveBeenCalled();
  await expect
    .element(
      page.getByText(
        "Notifications are turned off for Cafe Code (Debug) in macOS System Settings.",
      ),
    )
    .toBeVisible();

  await owner.run(() =>
    page.getByRole("switch", { name: "Enable user input notifications" }).click(),
  );
  await expect
    .element(page.getByRole("switch", { name: "Enable user input notifications" }))
    .not.toBeChecked();
  expect(fixture.update).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain("Notification sent");
});

it("prompts macOS permission and sends the test notification when granted", async () => {
  const getNotificationDiagnostics = vi
    .fn()
    .mockResolvedValueOnce(makeMacDiagnostics("permission-not-determined"))
    .mockResolvedValueOnce(makeMacDiagnostics("ok", { macOS: { deliveredCount: 0 } }))
    .mockResolvedValueOnce(makeMacDiagnostics("ok", { macOS: { deliveredCount: 1 } }));
  const requestNotificationPermission = vi.fn().mockResolvedValue("granted");
  vi.stubGlobal("desktopBridge", {
    showNotification: fixture.show,
    getNotificationDiagnostics,
    requestNotificationPermission,
    openNotificationSettings: vi.fn().mockResolvedValue(true),
  });

  await owner.mount(<NotificationsSettingsPanel />);
  await owner.run(() => page.getByRole("button", { name: "Send test notification" }).click());

  expect(requestNotificationPermission).toHaveBeenCalledOnce();
  expect(fixture.show).toHaveBeenCalledOnce();
  await expect
    .element(
      page.getByText(
        "macOS delivered the test notification to Notification Center for Cafe Code (Debug). If no banner appeared, Focus, Do Not Disturb, or screen sharing is suppressing banners.",
      ),
    )
    .toBeVisible();
});

it("does not report Notification Center delivery when existing deliveredCount stays flat", async () => {
  const getNotificationDiagnostics = vi
    .fn()
    .mockResolvedValueOnce(makeMacDiagnostics("ok", { macOS: { deliveredCount: 3 } }))
    .mockResolvedValueOnce(makeMacDiagnostics("ok", { macOS: { deliveredCount: 3 } }));
  vi.stubGlobal("desktopBridge", {
    showNotification: fixture.show,
    getNotificationDiagnostics,
    openNotificationSettings: vi.fn().mockResolvedValue(true),
  });

  await owner.mount(<NotificationsSettingsPanel />);
  await owner.run(() => page.getByRole("button", { name: "Send test notification" }).click());

  expect(fixture.show).toHaveBeenCalledOnce();
  await expect
    .element(
      page.getByText(
        "macOS accepted the test notification for Cafe Code (Debug). If no banner appeared, check Focus, Do Not Disturb, or screen sharing notification settings.",
      ),
    )
    .toBeVisible();
});
