import {
  classifyDesktopNotificationIssue,
  DesktopNotificationDiagnostics,
  DesktopNotificationInput,
  DesktopNotificationPermissionResult,
  DesktopNotificationResult,
  type DesktopNotificationPlatform,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import { DesktopEnvironment } from "../../app/DesktopEnvironment.ts";
import * as IpcChannels from "../channels.ts";
import { DesktopIpc, makeIpcMethod, type DesktopIpcInvokeEvent } from "../DesktopIpc.ts";
import {
  loadMacNotificationAddon,
  normalizeMacNotificationAddonDiagnostics,
  type MacNotificationAddon,
} from "./macNotificationAddon.ts";

const MAX_NOTIFICATIONS = 64;
const MAC_BUNDLE_ID_PATTERN = /^[A-Za-z0-9.-]{1,256}$/u;
const MAC_NOTIFICATION_SETTINGS_URI =
  "x-apple.systempreferences:com.apple.Notifications-Settings.extension";

function toDiagnosticPlatform(platform: NodeJS.Platform): DesktopNotificationPlatform {
  if (platform === "darwin" || platform === "win32" || platform === "linux") {
    return platform;
  }
  return "other";
}

function buildMacNotificationSettingsUri(bundleIdentifier: string | null): string {
  if (bundleIdentifier && MAC_BUNDLE_ID_PATTERN.test(bundleIdentifier)) {
    return `${MAC_NOTIFICATION_SETTINGS_URI}?id=${bundleIdentifier}`;
  }
  return MAC_NOTIFICATION_SETTINGS_URI;
}

function readElectronNotificationSupported(): boolean {
  try {
    return Electron.Notification.isSupported();
  } catch {
    return false;
  }
}

export interface DesktopNotificationsOptions {
  readonly platform?: NodeJS.Platform;
  readonly macAddonCandidates?: readonly string[];
  readonly loadMacAddon?: () => MacNotificationAddon | null;
  readonly openExternal?: (url: string) => Promise<void>;
}

/** Scoped to desktop IPC, with each native object owned by its exact document. */
export function makeDesktopNotifications(options: DesktopNotificationsOptions = {}) {
  const hostPlatform = options.platform ?? process.platform;
  const diagnosticPlatform = toDiagnosticPlatform(hostPlatform);
  const canOpenSystemSettings = diagnosticPlatform === "darwin";
  const resolveMacAddon =
    options.loadMacAddon ??
    (() => loadMacNotificationAddon(options.macAddonCandidates ?? [], hostPlatform));
  const openExternal = options.openExternal ?? ((url: string) => Electron.shell.openExternal(url));

  const active = new Set<{
    sender: object;
    tag: string;
    retire: () => void;
  }>();
  const owners = new Map<
    Electron.WebContents,
    { retirements: Set<() => void>; release: () => void }
  >();
  let disposed = false;

  const ownDocument = (sender: Electron.WebContents, retire: () => void) => {
    let owner = owners.get(sender);
    if (!owner) {
      const retirements = new Set<() => void>();
      const onRetire = () => {
        for (const release of retirements) release();
      };
      const onNavigation = (
        details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
      ) => {
        if (details.isMainFrame && !details.isSameDocument) onRetire();
      };
      owner = {
        retirements,
        release: () => {
          sender.removeListener("did-start-navigation", onNavigation);
          sender.removeListener("render-process-gone", onRetire);
          sender.removeListener("destroyed", onRetire);
          owners.delete(sender);
        },
      };
      owners.set(sender, owner);
      sender.on("did-start-navigation", onNavigation);
      sender.on("render-process-gone", onRetire);
      sender.on("destroyed", onRetire);
    }
    const documentOwner = owner;
    documentOwner.retirements.add(retire);
    return () => {
      documentOwner.retirements.delete(retire);
      if (documentOwner.retirements.size === 0) documentOwner.release();
    };
  };

  const show = (input: DesktopNotificationInput, event: DesktopIpcInvokeEvent) =>
    Effect.callback<DesktopNotificationResult>((resume) => {
      let notification: Electron.Notification | undefined;
      let cleanup: (() => void) | undefined;
      let retired = false;
      let settled = false;
      const finish = (result: DesktopNotificationResult) => {
        if (settled) return;
        settled = true;
        resume(Effect.succeed(result));
      };
      const retire = (result: DesktopNotificationResult = "cancelled", close = true) => {
        if (retired) return;
        retired = true;
        active.delete(record);
        cleanup?.();
        finish(result);
        // Native event errors are opaque; never coerce or forward their text.
        try {
          if (close) notification?.close();
        } catch {
          // Ownership is already revoked even if the OS refuses dismissal.
        }
      };
      const record = { sender: event.sender!, tag: input.tag, retire: () => retire() };
      try {
        const sender = event.sender as Electron.WebContents | undefined;
        const frame = event.senderFrame as Electron.WebFrameMain | undefined;
        const owner = sender ? Electron.BrowserWindow.fromWebContents(sender) : null;
        if (
          disposed ||
          !sender ||
          !frame ||
          !owner ||
          owner.isDestroyed() ||
          sender.isDestroyed()
        ) {
          finish("cancelled");
          return;
        }
        if (!Electron.Notification.isSupported()) {
          finish("unsupported");
          return;
        }
        if (
          !frame.frameToken ||
          !Number.isInteger(frame.processId) ||
          !Number.isInteger(frame.routingId)
        ) {
          finish("cancelled");
          return;
        }
        const identity = [frame.frameToken, frame.processId, frame.routingId];
        const isCurrent = () => {
          try {
            return (
              !retired &&
              !owner.isDestroyed() &&
              !sender.isDestroyed() &&
              sender.mainFrame === frame &&
              frame.detached === false &&
              [frame.frameToken, frame.processId, frame.routingId].every(
                (value, index) => value === identity[index],
              )
            );
          } catch {
            // Native frame access can fail during renderer teardown. Failure
            // revokes this notification instead of escaping an event callback.
            return false;
          }
        };
        if (!isCurrent()) {
          finish("cancelled");
          return;
        }
        // Replace only this document's same-tag notification. Keep native
        // objects reachable for click events, but never retain an unbounded set.
        for (const previous of active) {
          if (previous.sender === sender && previous.tag === input.tag) previous.retire();
        }
        if (active.size >= MAX_NOTIFICATIONS) active.values().next().value?.retire();

        // Electron 43.8.4's NotificationPresenterMac requests native alert,
        // sound and badge authorization when first created. Its `show` callback
        // is OS scheduling acceptance, not proof of a visible banner:
        // https://github.com/electron/electron/blob/v43.8.4/shell/browser/notifications/mac/cocoa_notification.mm
        notification = new Electron.Notification({ title: input.title, body: input.body });
        const onShow = () => {
          if (isCurrent()) finish("sent");
          else retire();
        };
        const onFailed = () => retire("failed");
        const onClose = () => retire("cancelled", false);
        const releaseDocument = ownDocument(sender, () => retire());
        const onClick = () => {
          try {
            if (!isCurrent()) return;
            if (owner.isMinimized()) owner.restore();
            owner.show();
            owner.focus();
            // Send to the held native frame, never whichever document/window is
            // focused by the time the user clicks a Notification Center entry.
            if (isCurrent()) frame.send(IpcChannels.NOTIFICATION_CLICK_CHANNEL, input.tag);
          } catch {
            // A closing native window grants no replacement routing authority.
          } finally {
            retire();
          }
        };
        cleanup = () => {
          notification?.removeListener("show", onShow);
          notification?.removeListener("failed", onFailed);
          notification?.removeListener("close", onClose);
          notification?.removeListener("click", onClick);
          releaseDocument();
        };
        notification.on("show", onShow);
        notification.on("failed", onFailed);
        notification.on("close", onClose);
        notification.on("click", onClick);
        active.add(record);
        notification.show();
      } catch {
        retire("failed");
      }
      // Interruption, including the finite OS scheduling deadline, retires only
      // this request. A late native show/click can never revive it.
      return Effect.sync(() => retire());
    }).pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.succeed("failed" as const),
      }),
    );

  const fallbackDiagnostics = (supported: boolean): DesktopNotificationDiagnostics => ({
    platform: diagnosticPlatform,
    supported,
    canOpenSystemSettings,
    issue: classifyDesktopNotificationIssue({
      platform: diagnosticPlatform,
      supported,
      macOS: null,
    }),
    appDisplayName: null,
    bundleIdentifier: null,
    macOS: null,
  });

  const getDiagnostics = (): Effect.Effect<DesktopNotificationDiagnostics> =>
    Effect.gen(function* () {
      const supported = readElectronNotificationSupported();
      if (disposed || diagnosticPlatform !== "darwin") {
        return fallbackDiagnostics(supported);
      }
      const addon = resolveMacAddon();
      if (!addon) {
        return fallbackDiagnostics(supported);
      }
      const raw = yield* Effect.tryPromise({
        try: () => addon.getDiagnostics(),
        catch: () => null,
      }).pipe(
        Effect.timeoutOrElse({
          duration: "5 seconds",
          orElse: () => Effect.succeed(null),
        }),
        Effect.catch(() => Effect.succeed(null)),
      );
      if (raw === null) {
        return fallbackDiagnostics(supported);
      }
      const normalized = normalizeMacNotificationAddonDiagnostics(raw);
      return {
        platform: diagnosticPlatform,
        supported,
        canOpenSystemSettings: true,
        issue: classifyDesktopNotificationIssue({
          platform: diagnosticPlatform,
          supported,
          macOS: normalized.macOS,
        }),
        appDisplayName: normalized.appDisplayName,
        bundleIdentifier: normalized.bundleIdentifier,
        macOS: normalized.macOS,
      } satisfies DesktopNotificationDiagnostics;
    });

  const requestPermission = (): Effect.Effect<DesktopNotificationPermissionResult> =>
    Effect.gen(function* () {
      const supported = readElectronNotificationSupported();
      if (!supported || disposed || diagnosticPlatform !== "darwin") {
        return "unsupported" as const;
      }
      const addon = resolveMacAddon();
      if (!addon) {
        return "failed" as const;
      }
      const raw = yield* Effect.tryPromise({
        try: () => addon.requestAuthorization(),
        catch: () => null,
      }).pipe(
        Effect.timeoutOrElse({
          duration: "30 seconds",
          orElse: () => Effect.succeed(null),
        }),
        Effect.catch(() => Effect.succeed(null)),
      );
      if (raw === null || typeof raw !== "object") {
        return "failed" as const;
      }
      if (raw.status === "granted" && raw.granted === true) {
        return "granted" as const;
      }
      if (raw.status === "denied") {
        return "denied" as const;
      }
      return "failed" as const;
    });

  const openSystemSettings = (): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (disposed || diagnosticPlatform !== "darwin") {
        return false;
      }
      const addon = resolveMacAddon();
      let bundleIdentifier: string | null = null;
      if (addon) {
        const raw = yield* Effect.tryPromise({
          try: () => addon.getDiagnostics(),
          catch: () => null,
        }).pipe(
          Effect.timeoutOrElse({
            duration: "2 seconds",
            orElse: () => Effect.succeed(null),
          }),
          Effect.catch(() => Effect.succeed(null)),
        );
        if (raw !== null) {
          bundleIdentifier = normalizeMacNotificationAddonDiagnostics(raw).bundleIdentifier;
        }
      }
      const uri = buildMacNotificationSettingsUri(bundleIdentifier);
      return yield* Effect.tryPromise({
        try: async () => {
          await openExternal(uri);
          return true;
        },
        catch: () => false,
      }).pipe(Effect.catch(() => Effect.succeed(false)));
    });

  const dismiss = (tag: string): Effect.Effect<void> =>
    Effect.sync(() => {
      if (disposed || tag.length === 0) return;
      for (const record of active) {
        if (record.tag === tag) {
          record.retire();
        }
      }
    });

  return {
    show,
    dismiss,
    getDiagnostics,
    requestPermission,
    openSystemSettings,
    dispose: () => {
      disposed = true;
      for (const record of active) record.retire();
    },
  };
}

export const installDesktopNotificationHandlers = Effect.gen(function* () {
  const ipc = yield* DesktopIpc;
  const environmentOption = yield* Effect.serviceOption(DesktopEnvironment);
  const macAddonCandidates = Option.match(environmentOption, {
    onNone: () => [] as readonly string[],
    onSome: (environment) => [
      ...environment.resolveResourcePathCandidates("mac-notifications.node"),
      ...(!environment.isPackaged
        ? [
            environment.path.join(
              environment.rootDir,
              "apps/desktop/native/build",
              environment.processArch,
              "mac-notifications.node",
            ),
          ]
        : []),
    ],
  });
  const notifications = yield* Effect.acquireRelease(
    Effect.sync(() => makeDesktopNotifications({ macAddonCandidates })),
    (controller) => Effect.sync(controller.dispose),
  );

  const showMethod = makeIpcMethod({
    channel: IpcChannels.SHOW_NOTIFICATION_CHANNEL,
    payload: DesktopNotificationInput,
    result: DesktopNotificationResult,
    handler: notifications.show,
  });
  yield* ipc.handle({
    ...showMethod,
    // Schema/native failures must not expose titles, bodies or raw native errors.
    handler: (raw, event) =>
      showMethod.handler(raw, event).pipe(Effect.catch(() => Effect.succeed("failed"))),
  });

  const dismissMethod = makeIpcMethod({
    channel: IpcChannels.DISMISS_NOTIFICATION_CHANNEL,
    payload: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
    result: Schema.Void,
    handler: (tag) => notifications.dismiss(tag),
  });
  yield* ipc.handle({
    ...dismissMethod,
    handler: (raw, event) =>
      dismissMethod.handler(raw, event).pipe(Effect.catch(() => Effect.void)),
  });

  const getDiagnosticsMethod = makeIpcMethod({
    channel: IpcChannels.GET_NOTIFICATION_DIAGNOSTICS_CHANNEL,
    payload: Schema.Void,
    result: DesktopNotificationDiagnostics,
    handler: () => notifications.getDiagnostics(),
  });
  yield* ipc.handle({
    ...getDiagnosticsMethod,
    handler: (raw, event) =>
      getDiagnosticsMethod.handler(raw, event).pipe(
        Effect.catch(() =>
          Effect.succeed({
            platform: toDiagnosticPlatform(process.platform),
            supported: false,
            canOpenSystemSettings: process.platform === "darwin",
            issue: "helper-unavailable",
            appDisplayName: null,
            bundleIdentifier: null,
            macOS: null,
          } satisfies DesktopNotificationDiagnostics),
        ),
      ),
  });

  const requestPermissionMethod = makeIpcMethod({
    channel: IpcChannels.REQUEST_NOTIFICATION_PERMISSION_CHANNEL,
    payload: Schema.Void,
    result: DesktopNotificationPermissionResult,
    handler: () => notifications.requestPermission(),
  });
  yield* ipc.handle({
    ...requestPermissionMethod,
    handler: (raw, event) =>
      requestPermissionMethod
        .handler(raw, event)
        .pipe(Effect.catch(() => Effect.succeed("failed"))),
  });

  const openSettingsMethod = makeIpcMethod({
    channel: IpcChannels.OPEN_NOTIFICATION_SETTINGS_CHANNEL,
    payload: Schema.Void,
    result: Schema.Boolean,
    handler: () => notifications.openSystemSettings(),
  });
  yield* ipc.handle({
    ...openSettingsMethod,
    handler: (raw, event) =>
      openSettingsMethod.handler(raw, event).pipe(Effect.catch(() => Effect.succeed(false))),
  });
});
