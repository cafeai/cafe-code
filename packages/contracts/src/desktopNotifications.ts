import * as Schema from "effect/Schema";

/** Write-only notification data; no URLs, native actions or executable callbacks. */
export const DesktopNotificationInput = Schema.Struct({
  title: Schema.String.check(Schema.isMaxLength(256)),
  body: Schema.String.check(Schema.isMaxLength(1024)),
  tag: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
});
export type DesktopNotificationInput = typeof DesktopNotificationInput.Type;

// Electron's macOS `show` event means the OS accepted the request. Focus and
// notification settings can still suppress its banner; it is not sight proof.
export const DesktopNotificationResult = Schema.Literals([
  "sent",
  "failed",
  "unsupported",
  "cancelled",
]);
export type DesktopNotificationResult = typeof DesktopNotificationResult.Type;

export const MacNotificationAuthorizationStatus = Schema.Literals([
  "not-determined",
  "denied",
  "authorized",
  "provisional",
  "unknown",
]);
export type MacNotificationAuthorizationStatus = typeof MacNotificationAuthorizationStatus.Type;

export const MacNotificationSettingState = Schema.Literals([
  "not-supported",
  "disabled",
  "enabled",
  "unknown",
]);
export type MacNotificationSettingState = typeof MacNotificationSettingState.Type;

export const MacNotificationAlertStyle = Schema.Literals(["none", "banner", "alert", "unknown"]);
export type MacNotificationAlertStyle = typeof MacNotificationAlertStyle.Type;

export const MacCodeSignatureStatus = Schema.Literals([
  "valid-signed",
  "valid-adhoc",
  "invalid",
  "unsigned",
  "unknown",
]);
export type MacCodeSignatureStatus = typeof MacCodeSignatureStatus.Type;

export const DesktopNotificationDiagnosticIssue = Schema.Literals([
  "unsupported",
  "helper-unavailable",
  "bundle-unavailable",
  "code-signature-invalid",
  "permission-denied",
  "permission-not-determined",
  "provisional-only",
  "alerts-disabled",
  "scheduled-summary",
  "ok",
]);
export type DesktopNotificationDiagnosticIssue = typeof DesktopNotificationDiagnosticIssue.Type;

export const DesktopNotificationMacDetails = Schema.Struct({
  centerAvailable: Schema.Boolean,
  codeSignature: MacCodeSignatureStatus,
  authorizationStatus: MacNotificationAuthorizationStatus,
  alertStyle: MacNotificationAlertStyle,
  alertSetting: MacNotificationSettingState,
  notificationCenterSetting: MacNotificationSettingState,
  lockScreenSetting: MacNotificationSettingState,
  soundSetting: MacNotificationSettingState,
  scheduledDeliverySetting: MacNotificationSettingState,
  deliveredCount: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type DesktopNotificationMacDetails = typeof DesktopNotificationMacDetails.Type;

export const DesktopNotificationPlatform = Schema.Literals(["darwin", "win32", "linux", "other"]);
export type DesktopNotificationPlatform = typeof DesktopNotificationPlatform.Type;

export const DesktopNotificationDiagnostics = Schema.Struct({
  platform: DesktopNotificationPlatform,
  supported: Schema.Boolean,
  canOpenSystemSettings: Schema.Boolean,
  issue: DesktopNotificationDiagnosticIssue,
  appDisplayName: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
  bundleIdentifier: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
  macOS: Schema.NullOr(DesktopNotificationMacDetails),
});
export type DesktopNotificationDiagnostics = typeof DesktopNotificationDiagnostics.Type;

export const DesktopNotificationPermissionResult = Schema.Literals([
  "granted",
  "denied",
  "unsupported",
  "failed",
]);
export type DesktopNotificationPermissionResult = typeof DesktopNotificationPermissionResult.Type;

export function classifyDesktopNotificationIssue(input: {
  readonly platform: DesktopNotificationPlatform;
  readonly supported: boolean;
  readonly macOS: DesktopNotificationMacDetails | null;
}): DesktopNotificationDiagnosticIssue {
  if (!input.supported) {
    return "unsupported";
  }
  if (input.platform !== "darwin") {
    return "ok";
  }
  const macOS = input.macOS;
  if (macOS === null) {
    return "helper-unavailable";
  }
  if (!macOS.centerAvailable) {
    if (macOS.codeSignature === "unsigned" || macOS.codeSignature === "invalid") {
      return "code-signature-invalid";
    }
    return "bundle-unavailable";
  }
  if (macOS.codeSignature === "unsigned" || macOS.codeSignature === "invalid") {
    return "code-signature-invalid";
  }
  if (macOS.authorizationStatus === "denied") {
    return "permission-denied";
  }
  if (macOS.authorizationStatus === "not-determined") {
    return "permission-not-determined";
  }
  if (macOS.authorizationStatus === "provisional") {
    return "provisional-only";
  }
  if (macOS.authorizationStatus === "authorized") {
    if (macOS.alertStyle === "none" || macOS.alertSetting === "disabled") {
      return "alerts-disabled";
    }
    if (macOS.scheduledDeliverySetting === "enabled") {
      return "scheduled-summary";
    }
    return "ok";
  }
  return "helper-unavailable";
}
