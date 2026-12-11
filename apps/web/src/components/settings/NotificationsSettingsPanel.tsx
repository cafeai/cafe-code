import type {
  DesktopNotificationDiagnostics,
  DesktopNotificationResult,
} from "@cafecode/contracts";
import { useUiLocale } from "~/i18n";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";
import { useCallback, useEffect, useRef, useState } from "react";

import { isElectron } from "../../env";
import { readAndroidBridge } from "../../environments/android/bridge";
import { useClientSettingsHydrated, useSettings, useUpdateSettings } from "../../hooks/useSettings";
import {
  disableWebPushNotifications,
  enableWebPushNotifications,
  getWebPushSupport,
} from "../../lib/webPushNotifications";
import { Switch } from "../ui/switch";
import { Button } from "../ui/button";
import {
  getDesktopNotificationDiagnostics,
  openDesktopNotificationSettings,
  requestDesktopNotificationPermission,
  sendDesktopNotification,
  useDesktopNotificationResult,
} from "../../lib/desktopNotifications";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

type NotificationSettingKey = "notificationsEnabled" | "userInputNotificationsEnabled";

const BLOCKING_MAC_ISSUES = new Set<DesktopNotificationDiagnostics["issue"]>([
  "unsupported",
  "bundle-unavailable",
  "code-signature-invalid",
  "permission-denied",
]);

function isDestructiveDiagnosticIssue(issue: DesktopNotificationDiagnostics["issue"]): boolean {
  return (
    issue === "permission-denied" ||
    issue === "code-signature-invalid" ||
    issue === "bundle-unavailable" ||
    issue === "unsupported"
  );
}

function formatMacNotificationDiagnosticStatus(options: {
  readonly diagnostics: DesktopNotificationDiagnostics;
  readonly desktopResult: DesktopNotificationResult | null;
  readonly deliveredBefore: number | null;
  readonly uiLocale: UiLocale;
}): { readonly text: string; readonly tone: "destructive" | "warning" | "default" } {
  const { diagnostics, desktopResult, deliveredBefore, uiLocale } = options;
  const appName = diagnostics.appDisplayName ?? "Cafe Code";
  const macOS = diagnostics.macOS;

  switch (diagnostics.issue) {
    case "permission-denied":
      return {
        text: uiText(
          "Notifications are turned off for {appName} in macOS System Settings.",
          { appName },
          undefined,
          uiLocale,
        ),
        tone: "destructive",
      };
    case "permission-not-determined":
      return {
        text: uiText(
          "macOS hasn't granted notification permission to {appName} yet. Click Send test notification to prompt macOS, or allow it in System Settings.",
          { appName },
          undefined,
          uiLocale,
        ),
        tone: "warning",
      };
    case "provisional-only":
      return {
        text: uiText(
          "{appName} is set to Deliver Quietly in macOS System Settings, so banners won't appear on screen.",
          { appName },
          undefined,
          uiLocale,
        ),
        tone: "warning",
      };
    case "alerts-disabled":
      return {
        text: uiText(
          "Notifications are allowed for {appName}, but the alert style is set to None in macOS System Settings. Switch it to Banners or Alerts.",
          { appName },
          undefined,
          uiLocale,
        ),
        tone: "warning",
      };
    case "scheduled-summary":
      return {
        text: uiText(
          "Notifications for {appName} are held for Scheduled Summary in macOS System Settings instead of showing immediately.",
          { appName },
          undefined,
          uiLocale,
        ),
        tone: "warning",
      };
    case "code-signature-invalid":
      return {
        text: uiText(
          "This {appName} build does not have a valid macOS code signature, so macOS may block notifications.",
          { appName },
          undefined,
          uiLocale,
        ),
        tone: "destructive",
      };
    case "bundle-unavailable":
      return {
        text: uiText(
          "macOS Notification Center is unavailable because this build is not running from a valid macOS app bundle.",
          undefined,
          undefined,
          uiLocale,
        ),
        tone: "destructive",
      };
    case "unsupported":
      return {
        text: uiText(
          "This desktop build cannot send notifications.",
          undefined,
          undefined,
          uiLocale,
        ),
        tone: "destructive",
      };
    case "helper-unavailable":
      if (desktopResult === "failed") {
        return {
          text: uiText(
            "Could not send a notification. Allow Cafe Code in system notification settings, then try again. macOS requires a signed app.",
            undefined,
            undefined,
            uiLocale,
          ),
          tone: "destructive",
        };
      }
      return {
        text: uiText(
          "Could not inspect macOS notification settings automatically. Check System Settings → Notifications for {appName}.",
          { appName },
          undefined,
          uiLocale,
        ),
        tone: "default",
      };
    case "ok": {
      if (desktopResult === "failed") {
        return {
          text: uiText(
            "Could not send a notification. Allow Cafe Code in system notification settings, then try again. macOS requires a signed app.",
            undefined,
            undefined,
            uiLocale,
          ),
          tone: "destructive",
        };
      }
      if (desktopResult === "unsupported") {
        return {
          text: uiText(
            "This desktop build cannot send notifications.",
            undefined,
            undefined,
            uiLocale,
          ),
          tone: "destructive",
        };
      }
      if (desktopResult === "sent") {
        const deliveredToCenter =
          macOS?.notificationCenterSetting === "enabled" &&
          macOS.deliveredCount !== null &&
          (deliveredBefore !== null
            ? macOS.deliveredCount > deliveredBefore
            : macOS.deliveredCount > 0);
        return {
          text: deliveredToCenter
            ? uiText(
                "macOS delivered the test notification to Notification Center for {appName}. If no banner appeared, Focus, Do Not Disturb, or screen sharing is suppressing banners.",
                { appName },
                undefined,
                uiLocale,
              )
            : uiText(
                "macOS accepted the test notification for {appName}. If no banner appeared, check Focus, Do Not Disturb, or screen sharing notification settings.",
                { appName },
                undefined,
                uiLocale,
              ),
          tone: "default",
        };
      }
      if (macOS?.alertStyle === "banner" || macOS?.alertStyle === "alert") {
        const style =
          macOS.alertStyle === "alert"
            ? uiText("Alerts", undefined, undefined, uiLocale)
            : uiText("Banners", undefined, undefined, uiLocale);
        return {
          text:
            macOS.soundSetting === "disabled"
              ? uiText(
                  "macOS allows {style} notifications for {appName} (sound is muted).",
                  { style, appName },
                  undefined,
                  uiLocale,
                )
              : uiText(
                  "macOS allows {style} notifications for {appName}.",
                  { style, appName },
                  undefined,
                  uiLocale,
                ),
          tone: "default",
        };
      }
      return {
        text: uiText("macOS allows notifications for {appName}.", { appName }, undefined, uiLocale),
        tone: "default",
      };
    }
  }
}

/**
 * Per-device notification preferences. The settings live in client settings
 * (localStorage / desktop client store), so each device opts in separately:
 * the desktop app fires native OS notifications from the renderer, while
 * browsers register a Web Push subscription so notifications arrive even
 * when the tab is frozen or closed.
 */
export function NotificationsSettingsPanel() {
  const uiLocale = useUiLocale();

  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const settingsHydrated = useClientSettingsHydrated();
  const [isApplying, setIsApplying] = useState(false);
  const mounted = useRef(true);
  const applying = useRef(false);
  const diagnosticsRequest = useRef(0);
  const desktopResult = useDesktopNotificationResult();
  const [panelTestResult, setPanelTestResult] = useState<DesktopNotificationResult | null>(null);
  const [diagnosticsState, setDiagnosticsState] = useState<DesktopNotificationDiagnostics | null>(
    null,
  );
  const [lastTestDeliveredBefore, setLastTestDeliveredBefore] = useState<number | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [toggleError, setToggleError] = useState<{
    readonly key: NotificationSettingKey;
    readonly message: string;
  } | null>(null);

  const isAndroidNative = !isElectron && Boolean(readAndroidBridge()?.showNotification);
  const usesNativeNotifications = isElectron || isAndroidNative;
  const hasDesktopDiagnostics = Boolean(
    isElectron && window.desktopBridge?.getNotificationDiagnostics,
  );
  const diagnostics = hasDesktopDiagnostics ? diagnosticsState : null;
  const canOpenSystemSettings = Boolean(
    diagnostics?.canOpenSystemSettings && window.desktopBridge?.openNotificationSettings,
  );
  const webPushSupport = getWebPushSupport();
  const toggleDisabled = isApplying || (!usesNativeNotifications && !webPushSupport.supported);

  const refreshDiagnostics = useCallback(async () => {
    if (!hasDesktopDiagnostics) return null;
    const request = ++diagnosticsRequest.current;
    const next = await getDesktopNotificationDiagnostics();
    if (!mounted.current || request !== diagnosticsRequest.current) return null;
    setDiagnosticsState(next);
    return next;
  }, [hasDesktopDiagnostics]);

  useEffect(() => {
    if (!hasDesktopDiagnostics) {
      return;
    }
    void refreshDiagnostics();
    const handleRefresh = () => {
      if (document.visibilityState === "hidden") return;
      void refreshDiagnostics();
    };
    window.addEventListener("focus", handleRefresh);
    document.addEventListener("visibilitychange", handleRefresh);
    return () => {
      window.removeEventListener("focus", handleRefresh);
      document.removeEventListener("visibilitychange", handleRefresh);
    };
  }, [hasDesktopDiagnostics, refreshDiagnostics]);

  // The persisted setting is authoritative for this device. Once it has
  // hydrated, if it reads off but a push subscription is still live — e.g. one
  // orphaned before the preferences persisted correctly — tear it down so
  // pushes actually stop instead of arriving while the toggle reads off. Gated
  // on hydration so we never unsubscribe during the pre-hydration window (when
  // the setting transiently defaults to off); a no-op when nothing is subscribed.
  useEffect(() => {
    if (
      usesNativeNotifications ||
      !webPushSupport.supported ||
      !settingsHydrated ||
      isApplying ||
      settings.notificationsEnabled ||
      settings.userInputNotificationsEnabled
    ) {
      return;
    }
    void disableWebPushNotifications().catch(() => {});
  }, [
    settingsHydrated,
    isApplying,
    settings.notificationsEnabled,
    settings.userInputNotificationsEnabled,
    usesNativeNotifications,
    webPushSupport.supported,
  ]);

  const testDesktopNotification = () =>
    sendDesktopNotification({
      title: uiText("Cafe Code", undefined, undefined, uiLocale),
      body: uiText("Test notification from Cafe Code.", undefined, undefined, uiLocale),
      tag: "cafe-code-notification-test",
    });

  const handleToggle = async (key: NotificationSettingKey, nextEnabled: boolean) => {
    setToggleError(null);
    const preferences = {
      notificationsEnabled: settings.notificationsEnabled,
      userInputNotificationsEnabled: settings.userInputNotificationsEnabled,
      [key]: nextEnabled,
    };
    if (applying.current) return;
    applying.current = true;
    setIsApplying(true);
    try {
      if (usesNativeNotifications) {
        if (nextEnabled) {
          if (isElectron && diagnostics && BLOCKING_MAC_ISSUES.has(diagnostics.issue)) {
            return;
          }
          let baselineDelivered = diagnostics?.macOS?.deliveredCount ?? null;
          if (
            isElectron &&
            diagnostics?.issue === "permission-not-determined" &&
            window.desktopBridge?.requestNotificationPermission
          ) {
            const permission = await requestDesktopNotificationPermission();
            const refreshed = await refreshDiagnostics();
            if (refreshed) {
              baselineDelivered = refreshed.macOS?.deliveredCount ?? null;
            }
            if (
              permission !== "granted" ||
              (refreshed && BLOCKING_MAC_ISSUES.has(refreshed.issue))
            ) {
              return;
            }
          }
          setLastTestDeliveredBefore(baselineDelivered);
          // Explicit opt-in creates the native presenter and its OS permission
          // request. Never claim a saved preference proves OS authorization.
          const sentResult = await testDesktopNotification();
          if (mounted.current) setPanelTestResult(sentResult);
          const after = hasDesktopDiagnostics ? await refreshDiagnostics() : null;
          if (sentResult !== "sent") return;
          if (after && BLOCKING_MAC_ISSUES.has(after.issue)) return;
        }
      } else if (preferences.notificationsEnabled || preferences.userInputNotificationsEnabled) {
        await enableWebPushNotifications({
          notifyOnCompletion: preferences.notificationsEnabled,
          notifyOnUserInput: preferences.userInputNotificationsEnabled,
        });
      } else {
        await disableWebPushNotifications();
      }
      if (mounted.current) updateSettings({ [key]: nextEnabled });
    } catch (error) {
      setToggleError({
        key,
        message:
          error instanceof Error
            ? error.message
            : uiText("Could not update notifications.", undefined, undefined, uiLocale),
      });
    } finally {
      applying.current = false;
      if (mounted.current) setIsApplying(false);
    }
  };

  const handleTestNotification = async () => {
    if (applying.current) return;
    applying.current = true;
    setIsApplying(true);
    try {
      let baselineDelivered = diagnostics?.macOS?.deliveredCount ?? null;
      if (
        isElectron &&
        diagnostics?.issue === "permission-not-determined" &&
        window.desktopBridge?.requestNotificationPermission
      ) {
        const permission = await requestDesktopNotificationPermission();
        const refreshed = hasDesktopDiagnostics ? await refreshDiagnostics() : null;
        if (refreshed) {
          baselineDelivered = refreshed.macOS?.deliveredCount ?? null;
        }
        if (permission !== "granted" || (refreshed && BLOCKING_MAC_ISSUES.has(refreshed.issue))) {
          return;
        }
      }
      setLastTestDeliveredBefore(baselineDelivered);
      const sentResult = await testDesktopNotification();
      if (mounted.current) setPanelTestResult(sentResult);
      if (hasDesktopDiagnostics) {
        await refreshDiagnostics();
      }
    } finally {
      applying.current = false;
      if (mounted.current) setIsApplying(false);
    }
  };

  const unsupportedReason =
    !usesNativeNotifications && !webPushSupport.supported
      ? webPushSupport.reason === "insecure-context"
        ? uiText("Needs an HTTPS connection to the server.", undefined, undefined, uiLocale)
        : webPushSupport.reason === "relay-viewer"
          ? uiText(
              "Browser push notifications are unavailable inside Cafe Relay. Use the Android app or connect directly over HTTPS.",
              undefined,
              undefined,
              uiLocale,
            )
          : uiText(
              "This browser can't show push notifications. On iOS, add Cafe to your home screen first.",
              undefined,
              undefined,
              uiLocale,
            )
      : null;
  const unsupportedBrowserToggle = !usesNativeNotifications && !webPushSupport.supported;

  const macDiagnosticStatus =
    diagnostics && diagnostics.platform === "darwin"
      ? formatMacNotificationDiagnosticStatus({
          diagnostics,
          desktopResult: panelTestResult,
          deliveredBefore: lastTestDeliveredBefore,
          uiLocale,
        })
      : null;

  const testRowStatus = macDiagnosticStatus ? (
    <span
      role="status"
      className={
        macDiagnosticStatus.tone === "destructive" ||
        isDestructiveDiagnosticIssue(diagnostics!.issue)
          ? "text-destructive-foreground"
          : macDiagnosticStatus.tone === "warning"
            ? "text-warning-foreground"
            : undefined
      }
    >
      {macDiagnosticStatus.text}
      {diagnostics?.macOS?.codeSignature === "valid-adhoc" && diagnostics.bundleIdentifier ? (
        <span className="mt-1 block font-mono text-[11px] text-muted-foreground">
          {uiText(
            "Bundle ID: {bundleId}",
            { bundleId: diagnostics.bundleIdentifier },
            undefined,
            uiLocale,
          )}
        </span>
      ) : null}
    </span>
  ) : desktopResult && desktopResult !== "cancelled" ? (
    <span role="status">
      {desktopResult === "sent"
        ? uiText(
            "Notification sent. If no banner appears, check notification settings and Focus or Do Not Disturb.",
            undefined,
            undefined,
            uiLocale,
          )
        : desktopResult === "unsupported"
          ? isAndroidNative
            ? uiText(
                "This Android build cannot send notifications.",
                undefined,
                undefined,
                uiLocale,
              )
            : uiText(
                "This desktop build cannot send notifications.",
                undefined,
                undefined,
                uiLocale,
              )
          : isAndroidNative
            ? uiText(
                "Could not send a notification. Allow notifications for Cafe Code in Android settings, then try again.",
                undefined,
                undefined,
                uiLocale,
              )
            : uiText(
                "Could not send a notification. Allow Cafe Code in system notification settings, then try again. macOS requires a signed app.",
                undefined,
                undefined,
                uiLocale,
              )}
    </span>
  ) : null;

  return (
    <SettingsPageContainer title={uiText("Notifications", undefined, undefined, uiLocale)}>
      <SettingsSection>
        <SettingsRow
          searchId="notifications.chatCompletion"
          title={uiText("Chat completion notifications", undefined, undefined, uiLocale)}
          description={
            isAndroidNative
              ? uiText(
                  "Notify when a chat finishes while Cafe Code is connected. This device only.",
                  undefined,
                  undefined,
                  uiLocale,
                )
              : uiText(
                  "Notify when a chat finishes, even in the background. This device only.",
                  undefined,
                  undefined,
                  uiLocale,
                )
          }
          status={
            toggleError?.key === "notificationsEnabled" ? (
              <span className="text-destructive-foreground">{toggleError.message}</span>
            ) : (
              unsupportedReason
            )
          }
          control={
            <Switch
              checked={unsupportedBrowserToggle ? false : settings.notificationsEnabled}
              disabled={toggleDisabled}
              onCheckedChange={(checked) => {
                void handleToggle("notificationsEnabled", Boolean(checked));
              }}
              aria-label={uiText(
                "Enable chat completion notifications",
                undefined,
                undefined,
                uiLocale,
              )}
            />
          }
        />
        {usesNativeNotifications ? (
          <SettingsRow
            title={uiText("Test notifications", undefined, undefined, uiLocale)}
            description={
              isAndroidNative
                ? uiText(
                    "Allow notifications when Android asks. You can also manage them in Android app notification settings.",
                    undefined,
                    undefined,
                    uiLocale,
                  )
                : diagnostics?.platform === "darwin"
                  ? uiText(
                      "Allow notifications when macOS asks. Check System Settings → Notifications for {appName}.",
                      { appName: diagnostics.appDisplayName ?? "Cafe Code" },
                      undefined,
                      uiLocale,
                    )
                  : uiText(
                      "Allow notifications when your system asks. On macOS, check System Settings → Notifications for Cafe Code.",
                      undefined,
                      undefined,
                      uiLocale,
                    )
            }
            status={testRowStatus}
            control={
              <div className="flex flex-wrap items-center gap-2">
                {canOpenSystemSettings ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void openDesktopNotificationSettings()}
                  >
                    {uiText("Open System Settings", undefined, undefined, uiLocale)}
                  </Button>
                ) : null}
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isApplying}
                  onClick={() => void handleTestNotification()}
                >
                  {uiText("Send test notification", undefined, undefined, uiLocale)}
                </Button>
              </div>
            }
          />
        ) : null}
        <SettingsRow
          searchId="notifications.userInput"
          title={uiText("User input notifications", undefined, undefined, uiLocale)}
          description={
            isAndroidNative
              ? uiText(
                  "Notify when a chat asks for your input while Cafe Code is connected. This device only.",
                  undefined,
                  undefined,
                  uiLocale,
                )
              : uiText(
                  "Notify when a chat asks for your input, even in the background. This device only.",
                  undefined,
                  undefined,
                  uiLocale,
                )
          }
          status={
            toggleError?.key === "userInputNotificationsEnabled" ? (
              <span className="text-destructive-foreground">{toggleError.message}</span>
            ) : (
              unsupportedReason
            )
          }
          control={
            <Switch
              checked={unsupportedBrowserToggle ? false : settings.userInputNotificationsEnabled}
              disabled={toggleDisabled}
              onCheckedChange={(checked) => {
                void handleToggle("userInputNotificationsEnabled", Boolean(checked));
              }}
              aria-label={uiText("Enable user input notifications", undefined, undefined, uiLocale)}
            />
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
