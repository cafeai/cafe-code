import {
  classifyDesktopNotificationIssue,
  type DesktopNotificationMacDetails,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { it as effectIt } from "@effect/vitest";
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

import * as DesktopIpc from "../DesktopIpc.ts";
import {
  GET_NOTIFICATION_DIAGNOSTICS_CHANNEL,
  NOTIFICATION_CLICK_CHANNEL,
  OPEN_NOTIFICATION_SETTINGS_CHANNEL,
  REQUEST_NOTIFICATION_PERMISSION_CHANNEL,
  SHOW_NOTIFICATION_CHANNEL,
} from "../channels.ts";

const native = vi.hoisted(() => ({
  supported: vi.fn(),
  create: vi.fn(),
  owner: vi.fn(),
  openExternal: vi.fn(),
}));
vi.mock("electron", () => ({
  Notification: Object.assign(
    function Notification(options: unknown) {
      return native.create(options);
    },
    { isSupported: native.supported },
  ),
  BrowserWindow: { fromWebContents: native.owner },
  shell: { openExternal: native.openExternal },
}));

import { installDesktopNotificationHandlers, makeDesktopNotifications } from "./notifications.ts";

const input = { title: "Opaque chat 日本語", body: "Finished running", tag: "test-owned-chat" };
type FakeNotification = EventEmitter & {
  show: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
};
let notifications: FakeNotification[];
beforeEach(() => {
  vi.resetAllMocks();
  notifications = [];
  native.supported.mockReturnValue(true);
  native.create.mockImplementation(() => {
    const notification = new EventEmitter() as FakeNotification;
    notification.show = vi.fn(() => notification.emit("show"));
    notification.close = vi.fn(() => notification.emit("close"));
    notifications.push(notification);
    return notification;
  });
});

async function withIpc(
  task: (fixture: {
    invoke: (raw?: unknown, event?: DesktopIpc.DesktopIpcInvokeEvent) => Promise<unknown>;
    contents: EventEmitter & {
      mainFrame: DesktopIpc.DesktopIpcWebFrame;
      isDestroyed: () => boolean;
    };
    frame: DesktopIpc.DesktopIpcWebFrame & { send: ReturnType<typeof vi.fn> };
    owner: {
      show: ReturnType<typeof vi.fn>;
      focus: ReturnType<typeof vi.fn>;
      restore: ReturnType<typeof vi.fn>;
    };
  }) => Promise<void>,
  role: "main" | "dictation" = "main",
) {
  const frame = {
    url: "http://127.0.0.1:5733/",
    detached: false,
    frameToken: "owned-document",
    processId: 7,
    routingId: 11,
    send: vi.fn(),
  } as DesktopIpc.DesktopIpcWebFrame & { send: ReturnType<typeof vi.fn> };
  Object.assign(frame, { top: frame });
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
  });
  const owner = {
    webContents: contents,
    isDestroyed: () => false,
    isMinimized: () => true,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  };
  native.owner.mockImplementation((sender) => (sender === contents ? owner : null));
  const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
  const ipc = DesktopIpc.make({
    handle: (channel, listener) => {
      handlers.set(channel, listener);
    },
    removeHandler: (channel) => {
      handlers.delete(channel);
    },
    on: () => {},
    removeAllListeners: () => {},
  });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* ipc.trustWebContents(contents, { url: new URL(frame.url), role });
        yield* installDesktopNotificationHandlers.pipe(
          Effect.provideService(DesktopIpc.DesktopIpc, ipc),
        );
        expect(handlers.has(SHOW_NOTIFICATION_CHANNEL)).toBe(true);
        expect(handlers.has(GET_NOTIFICATION_DIAGNOSTICS_CHANNEL)).toBe(true);
        expect(handlers.has(REQUEST_NOTIFICATION_PERMISSION_CHANNEL)).toBe(true);
        expect(handlers.has(OPEN_NOTIFICATION_SETTINGS_CHANNEL)).toBe(true);
        yield* Effect.promise(() =>
          task({
            invoke: (raw = input, event = { sender: contents, senderFrame: contents.mainFrame }) =>
              Promise.resolve(handlers.get(SHOW_NOTIFICATION_CHANNEL)!(event, raw)),
            contents,
            frame,
            owner,
          }),
        );
      }),
    ),
  );
  for (const notification of notifications) expect(notification.eventNames()).toEqual([]);
}

describe("trusted native desktop notifications", () => {
  effectIt.effect("expires pending scheduling and fences the original late native callbacks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const admitted = Promise.withResolvers<void>();
        native.create.mockImplementationOnce(() => {
          const notification = new EventEmitter() as FakeNotification;
          notification.show = vi.fn(() => admitted.resolve());
          notification.close = vi.fn();
          notifications.push(notification);
          return notification;
        });
        const frame = {
          url: "http://127.0.0.1:5733/",
          detached: false,
          frameToken: "timeout-document",
          processId: 7,
          routingId: 11,
          send: vi.fn(),
        };
        const sender = Object.assign(new EventEmitter(), {
          mainFrame: frame,
          isDestroyed: () => false,
        });
        const focus = vi.fn();
        native.owner.mockReturnValue({
          isDestroyed: () => false,
          isMinimized: () => false,
          show: vi.fn(),
          focus,
        });
        const controller = yield* Effect.acquireRelease(
          Effect.sync(makeDesktopNotifications),
          (value) => Effect.sync(value.dispose),
        );
        const fiber = yield* Effect.forkChild(
          controller.show(input, { sender, senderFrame: frame }),
        );
        yield* Effect.promise(() => admitted.promise);
        const lateShow = notifications[0]!.listeners("show")[0]!;
        const lateClick = notifications[0]!.listeners("click")[0]!;
        yield* TestClock.adjust("10 seconds");
        expect(yield* Fiber.join(fiber)).toBe("failed");
        lateShow();
        lateClick();
        expect(notifications[0]!.close).toHaveBeenCalledOnce();
        expect(notifications[0]!.eventNames()).toEqual([]);
        expect(focus).not.toHaveBeenCalled();
        expect(frame.send).not.toHaveBeenCalled();
      }),
    ),
  );
  it("sends natively and restores only its exact owner on a one-shot click", async () => {
    await withIpc(async ({ invoke, frame, owner }) => {
      await expect(invoke()).resolves.toBe("sent");
      expect(native.create).toHaveBeenCalledExactlyOnceWith({
        title: input.title,
        body: input.body,
      });
      expect(owner.focus).not.toHaveBeenCalled();
      // Ordinary SPA navigation retains this document's notification ownership.
      Object.assign(frame, { url: "http://127.0.0.1:5733/another-chat" });
      notifications[0]!.emit("click");
      notifications[0]!.emit("click");
      expect(owner.restore).toHaveBeenCalledOnce();
      expect(owner.show).toHaveBeenCalledOnce();
      expect(owner.focus).toHaveBeenCalledOnce();
      expect(frame.send).toHaveBeenCalledExactlyOnceWith(NOTIFICATION_CLICK_CHANNEL, input.tag);
    });
  });

  it.each(["navigation", "renderer-exit", "destroyed", "replaced-frame"] as const)(
    "revokes late clicks after %s without focusing a replacement",
    async (replacement) => {
      await withIpc(async ({ invoke, contents, frame, owner }) => {
        await invoke();
        const staleClick = notifications[0]!.listeners("click")[0]!;
        if (replacement === "navigation")
          contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
        if (replacement === "renderer-exit") contents.emit("render-process-gone");
        if (replacement === "destroyed") contents.emit("destroyed");
        if (replacement === "replaced-frame")
          contents.mainFrame = { ...frame, frameToken: "replacement" };
        staleClick();
        expect(owner.focus).not.toHaveBeenCalled();
        expect(frame.send).not.toHaveBeenCalled();
        expect(notifications[0]!.close).toHaveBeenCalledOnce();
      });
    },
  );

  it("replaces only same-owner tags and bounds retained native objects", async () => {
    await withIpc(async ({ invoke }) => {
      await invoke();
      await invoke();
      expect(notifications[0]!.close).toHaveBeenCalledOnce();
      for (let index = 0; index < 65; index++) await invoke({ ...input, tag: `bounded-${index}` });
      expect(
        notifications.filter((notification) => notification.listenerCount("click") > 0),
      ).toHaveLength(64);
    });
    expect(notifications.every((notification) => notification.close.mock.calls.length === 1)).toBe(
      true,
    );
  });

  it("maps native failures to finite feedback without coercing opaque errors", async () => {
    const opaque = {
      toString: vi.fn(() => {
        throw new Error("must not coerce");
      }),
    };
    native.create.mockImplementationOnce(() => {
      throw opaque;
    });
    await withIpc(async ({ invoke }) => {
      await expect(invoke()).resolves.toBe("failed");
      native.create.mockImplementationOnce(() => {
        const notification = new EventEmitter() as FakeNotification;
        notification.show = vi.fn(() => notification.emit("failed", {}, opaque));
        notification.close = vi.fn();
        notifications.push(notification);
        return notification;
      });
      await expect(invoke()).resolves.toBe("failed");
      native.supported.mockReturnValue(false);
      await expect(invoke()).resolves.toBe("unsupported");
      expect(native.create).toHaveBeenCalledTimes(2);
    });
    expect(opaque.toString).not.toHaveBeenCalled();
  });

  it("retires a pending native scheduling request before late delivery", async () => {
    const admitted = Promise.withResolvers<void>();
    native.create.mockImplementationOnce(() => {
      const notification = new EventEmitter() as FakeNotification;
      notification.show = vi.fn(() => admitted.resolve());
      notification.close = vi.fn();
      notifications.push(notification);
      return notification;
    });
    await withIpc(async ({ invoke, contents, owner }) => {
      const pending = invoke();
      await admitted.promise;
      const lateShow = notifications[0]!.listeners("show")[0]!;
      const lateClick = notifications[0]!.listeners("click")[0]!;
      contents.emit("render-process-gone");
      await expect(pending).rejects.toThrow(DesktopIpc.DesktopIpcSenderValidationError);
      lateShow();
      lateClick();
      expect(owner.focus).not.toHaveBeenCalled();
      expect(notifications[0]!.close).toHaveBeenCalledOnce();
    });
  });

  it("refuses untrusted frames and invalid payloads before native creation", async () => {
    await withIpc(async ({ invoke, contents, frame }) => {
      await expect(
        invoke(input, { sender: contents, senderFrame: { ...frame, top: frame } }),
      ).rejects.toThrow();
      await expect(invoke(input, { sender: {}, senderFrame: frame })).rejects.toThrow();
      await expect(invoke({ ...input, body: "x".repeat(1025) })).resolves.toBe("failed");
      await expect(invoke({ ...input, tag: "" })).resolves.toBe("failed");
      expect(native.create).not.toHaveBeenCalled();
    });
    await withIpc(async ({ invoke }) => {
      await expect(invoke()).rejects.toThrow();
      expect(native.create).not.toHaveBeenCalled();
    }, "dictation");
  });

  it("classifies every macOS notification issue state with deterministic priority", () => {
    const baseMac: DesktopNotificationMacDetails = {
      centerAvailable: true,
      codeSignature: "valid-signed",
      authorizationStatus: "authorized",
      alertStyle: "banner",
      alertSetting: "enabled",
      notificationCenterSetting: "enabled",
      lockScreenSetting: "enabled",
      soundSetting: "enabled",
      scheduledDeliverySetting: "disabled",
      deliveredCount: 0,
    };

    expect(
      classifyDesktopNotificationIssue({ platform: "darwin", supported: false, macOS: baseMac }),
    ).toBe("unsupported");
    expect(
      classifyDesktopNotificationIssue({ platform: "win32", supported: true, macOS: null }),
    ).toBe("ok");
    expect(
      classifyDesktopNotificationIssue({ platform: "darwin", supported: true, macOS: null }),
    ).toBe("helper-unavailable");
    expect(
      classifyDesktopNotificationIssue({
        platform: "darwin",
        supported: true,
        macOS: { ...baseMac, centerAvailable: false, codeSignature: "valid-adhoc" },
      }),
    ).toBe("bundle-unavailable");
    expect(
      classifyDesktopNotificationIssue({
        platform: "darwin",
        supported: true,
        macOS: { ...baseMac, centerAvailable: false, codeSignature: "unsigned" },
      }),
    ).toBe("code-signature-invalid");
    expect(
      classifyDesktopNotificationIssue({
        platform: "darwin",
        supported: true,
        macOS: { ...baseMac, codeSignature: "invalid", authorizationStatus: "denied" },
      }),
    ).toBe("code-signature-invalid");
    expect(
      classifyDesktopNotificationIssue({
        platform: "darwin",
        supported: true,
        macOS: { ...baseMac, authorizationStatus: "denied" },
      }),
    ).toBe("permission-denied");
    expect(
      classifyDesktopNotificationIssue({
        platform: "darwin",
        supported: true,
        macOS: { ...baseMac, authorizationStatus: "not-determined" },
      }),
    ).toBe("permission-not-determined");
    expect(
      classifyDesktopNotificationIssue({
        platform: "darwin",
        supported: true,
        macOS: { ...baseMac, authorizationStatus: "provisional" },
      }),
    ).toBe("provisional-only");
    expect(
      classifyDesktopNotificationIssue({
        platform: "darwin",
        supported: true,
        macOS: { ...baseMac, alertStyle: "none" },
      }),
    ).toBe("alerts-disabled");
    expect(
      classifyDesktopNotificationIssue({
        platform: "darwin",
        supported: true,
        macOS: { ...baseMac, alertSetting: "disabled" },
      }),
    ).toBe("alerts-disabled");
    expect(
      classifyDesktopNotificationIssue({
        platform: "darwin",
        supported: true,
        macOS: { ...baseMac, scheduledDeliverySetting: "enabled" },
      }),
    ).toBe("scheduled-summary");
    expect(
      classifyDesktopNotificationIssue({
        platform: "darwin",
        supported: true,
        macOS: { ...baseMac, authorizationStatus: "unknown" },
      }),
    ).toBe("helper-unavailable");
    expect(
      classifyDesktopNotificationIssue({ platform: "darwin", supported: true, macOS: baseMac }),
    ).toBe("ok");
  });

  effectIt.effect(
    "diagnoses macOS notification state, requests permission, opens System Settings safely, and fails closed on errors/timeouts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const rawDiag = {
            centerAvailable: true,
            codeSignature: "valid-adhoc" as const,
            authorizationStatus: "denied" as const,
            alertStyle: "banner" as const,
            alertSetting: "enabled" as const,
            notificationCenterSetting: "enabled" as const,
            lockScreenSetting: "enabled" as const,
            soundSetting: "enabled" as const,
            scheduledDeliverySetting: "not-supported" as const,
            deliveredCount: 2,
            appDisplayName: "Cafe Code (Debug)",
            bundleIdentifier: "com.cafeai.cafecode.debug.runtime.abcdef0123456789abcdef01",
          };
          const getDiagnosticsMock = vi.fn(async () => rawDiag);
          const requestAuthMock = vi.fn(async () => ({
            granted: true,
            status: "granted" as const,
          }));
          const openExternal = vi.fn(async () => {});
          const controller = makeDesktopNotifications({
            platform: "darwin",
            loadMacAddon: () => ({
              getDiagnostics: getDiagnosticsMock,
              requestAuthorization: requestAuthMock,
            }),
            openExternal,
          });

          const diag = yield* controller.getDiagnostics();
          expect(diag).toEqual({
            platform: "darwin",
            supported: true,
            canOpenSystemSettings: true,
            issue: "permission-denied",
            appDisplayName: "Cafe Code (Debug)",
            bundleIdentifier: "com.cafeai.cafecode.debug.runtime.abcdef0123456789abcdef01",
            macOS: {
              centerAvailable: true,
              codeSignature: "valid-adhoc",
              authorizationStatus: "denied",
              alertStyle: "banner",
              alertSetting: "enabled",
              notificationCenterSetting: "enabled",
              lockScreenSetting: "enabled",
              soundSetting: "enabled",
              scheduledDeliverySetting: "not-supported",
              deliveredCount: 2,
            },
          });

          expect(yield* controller.requestPermission()).toBe("granted");
          expect(requestAuthMock).toHaveBeenCalledOnce();

          expect(yield* controller.openSystemSettings()).toBe(true);
          expect(openExternal).toHaveBeenCalledExactlyOnceWith(
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.cafeai.cafecode.debug.runtime.abcdef0123456789abcdef01",
          );

          // Rejects malformed bundle IDs and still opens the generic Notifications pane safely.
          getDiagnosticsMock.mockResolvedValueOnce({
            ...rawDiag,
            bundleIdentifier: "bad id with spaces & query=1",
          });
          expect(yield* controller.openSystemSettings()).toBe(true);
          expect(openExternal).toHaveBeenLastCalledWith(
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
          );

          // Timeout / rejection fails closed cleanly.
          getDiagnosticsMock.mockRejectedValueOnce(new Error("opaque native detail"));
          const failedDiag = yield* controller.getDiagnostics();
          expect(failedDiag.issue).toBe("helper-unavailable");
          expect(failedDiag.macOS).toBeNull();

          requestAuthMock.mockRejectedValueOnce(new Error("opaque native detail"));
          expect(yield* controller.requestPermission()).toBe("failed");

          requestAuthMock.mockImplementationOnce(() => new Promise(() => {}));
          const authFiber = yield* Effect.forkChild(controller.requestPermission());
          yield* TestClock.adjust("30 seconds");
          expect(yield* Fiber.join(authFiber)).toBe("failed");

          // Non-macOS platform returns ok/unsupported cleanly.
          const linuxController = makeDesktopNotifications({
            platform: "linux",
            openExternal,
          });
          expect(yield* linuxController.getDiagnostics()).toEqual({
            platform: "linux",
            supported: true,
            canOpenSystemSettings: false,
            issue: "ok",
            appDisplayName: null,
            bundleIdentifier: null,
            macOS: null,
          });
          expect(yield* linuxController.requestPermission()).toBe("unsupported");
          expect(yield* linuxController.openSystemSettings()).toBe(false);
        }),
      ),
  );
});
