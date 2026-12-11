// Native dlopen module boundary retains host-native file/path ownership checks.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { lstatSync } from "node:fs";
import type {
  DesktopNotificationMacDetails,
  MacCodeSignatureStatus,
  MacNotificationAlertStyle,
  MacNotificationAuthorizationStatus,
  MacNotificationSettingState,
} from "@cafecode/contracts";

export interface MacNotificationAddonRawDiagnostics {
  readonly centerAvailable: boolean;
  readonly codeSignature: MacCodeSignatureStatus;
  readonly authorizationStatus: MacNotificationAuthorizationStatus;
  readonly alertStyle: MacNotificationAlertStyle;
  readonly alertSetting: MacNotificationSettingState;
  readonly notificationCenterSetting: MacNotificationSettingState;
  readonly lockScreenSetting: MacNotificationSettingState;
  readonly soundSetting: MacNotificationSettingState;
  readonly scheduledDeliverySetting: MacNotificationSettingState;
  readonly deliveredCount: number | null;
  readonly appDisplayName: string | null;
  readonly bundleIdentifier: string | null;
}

export interface MacNotificationAuthRawResult {
  readonly granted: boolean;
  readonly status: "granted" | "denied" | "error";
}

export interface MacNotificationAddon {
  readonly getDiagnostics: () => Promise<MacNotificationAddonRawDiagnostics>;
  readonly requestAuthorization: () => Promise<MacNotificationAuthRawResult>;
}

const CODE_SIGNATURE_VALUES = new Set<MacCodeSignatureStatus>([
  "valid-signed",
  "valid-adhoc",
  "invalid",
  "unsigned",
  "unknown",
]);
const AUTHORIZATION_VALUES = new Set<MacNotificationAuthorizationStatus>([
  "not-determined",
  "denied",
  "authorized",
  "provisional",
  "unknown",
]);
const ALERT_STYLE_VALUES = new Set<MacNotificationAlertStyle>([
  "none",
  "banner",
  "alert",
  "unknown",
]);
const SETTING_STATE_VALUES = new Set<MacNotificationSettingState>([
  "not-supported",
  "disabled",
  "enabled",
  "unknown",
]);

function normalizeEnum<T extends string>(value: unknown, allowed: ReadonlySet<T>, fallback: T): T {
  return typeof value === "string" && allowed.has(value as T) ? (value as T) : fallback;
}

function normalizeBoundedString(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.slice(0, maxLength);
}

export function normalizeMacNotificationAddonDiagnostics(raw: unknown): {
  readonly appDisplayName: string | null;
  readonly bundleIdentifier: string | null;
  readonly macOS: DesktopNotificationMacDetails | null;
} {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { appDisplayName: null, bundleIdentifier: null, macOS: null };
  }
  const record = raw as Record<string, unknown>;
  const deliveredRaw = record.deliveredCount;
  const deliveredCount =
    typeof deliveredRaw === "number" && Number.isInteger(deliveredRaw) && deliveredRaw >= 0
      ? deliveredRaw
      : null;

  return {
    appDisplayName: normalizeBoundedString(record.appDisplayName, 128),
    bundleIdentifier: normalizeBoundedString(record.bundleIdentifier, 256),
    macOS: {
      centerAvailable: record.centerAvailable === true,
      codeSignature: normalizeEnum(record.codeSignature, CODE_SIGNATURE_VALUES, "unknown"),
      authorizationStatus: normalizeEnum(
        record.authorizationStatus,
        AUTHORIZATION_VALUES,
        "unknown",
      ),
      alertStyle: normalizeEnum(record.alertStyle, ALERT_STYLE_VALUES, "unknown"),
      alertSetting: normalizeEnum(record.alertSetting, SETTING_STATE_VALUES, "unknown"),
      notificationCenterSetting: normalizeEnum(
        record.notificationCenterSetting,
        SETTING_STATE_VALUES,
        "unknown",
      ),
      lockScreenSetting: normalizeEnum(record.lockScreenSetting, SETTING_STATE_VALUES, "unknown"),
      soundSetting: normalizeEnum(record.soundSetting, SETTING_STATE_VALUES, "unknown"),
      scheduledDeliverySetting: normalizeEnum(
        record.scheduledDeliverySetting,
        SETTING_STATE_VALUES,
        "unknown",
      ),
      deliveredCount,
    },
  };
}

let cachedPath: string | undefined;
let cachedAddon: MacNotificationAddon | undefined;

function isAdmissibleNativeModuleFile(candidatePath: string): boolean {
  try {
    const info = lstatSync(candidatePath);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) return false;
    if ((info.mode & 0o022) !== 0) return false;
    const currentUid = process.getuid?.();
    if (currentUid !== undefined && info.uid !== currentUid && info.uid !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

export function loadMacNotificationAddon(
  candidatePaths: readonly string[],
  platform: NodeJS.Platform = process.platform,
): MacNotificationAddon | null {
  if (platform !== "darwin") return null;
  if (cachedAddon && cachedPath && isAdmissibleNativeModuleFile(cachedPath)) {
    return cachedAddon;
  }
  for (const candidate of candidatePaths) {
    if (!isAdmissibleNativeModuleFile(candidate)) continue;
    try {
      const moduleRecord: { exports: unknown } = { exports: {} };
      process.dlopen(moduleRecord, candidate);
      const exportsObj = moduleRecord.exports as Record<string, unknown> | null | undefined;
      if (
        exportsObj &&
        typeof exportsObj.getDiagnostics === "function" &&
        typeof exportsObj.requestAuthorization === "function"
      ) {
        const getDiagnosticsFn = exportsObj.getDiagnostics as () => Promise<unknown>;
        const requestAuthFn = exportsObj.requestAuthorization as () => Promise<unknown>;
        const addon: MacNotificationAddon = {
          getDiagnostics: async () => {
            const raw = (await getDiagnosticsFn()) as MacNotificationAddonRawDiagnostics;
            return raw;
          },
          requestAuthorization: async () => {
            const raw = (await requestAuthFn()) as MacNotificationAuthRawResult;
            return raw;
          },
        };
        cachedPath = candidate;
        cachedAddon = addon;
        return addon;
      }
    } catch {
      // Admissibility or ABI loading failure falls back cleanly to helper-unavailable.
    }
  }
  return null;
}
