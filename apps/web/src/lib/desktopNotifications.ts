import { scopeThreadRef } from "@cafecode/client-runtime";
import {
  EnvironmentId,
  ThreadId,
  type DesktopNotificationDiagnostics,
  type DesktopNotificationInput,
  type DesktopNotificationPermissionResult,
  type DesktopNotificationResult,
  type ScopedThreadRef,
} from "@cafecode/contracts";
import { useSyncExternalStore } from "react";
import { readAndroidBridge } from "../environments/android/bridge";

let latestResult: DesktopNotificationResult | null = null;
let latestRequest = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function hasNativeNotificationBridge(): boolean {
  return Boolean(window.desktopBridge?.showNotification || readAndroidBridge()?.showNotification);
}

const THREAD_NOTIFICATION_TAG_PREFIX = "cafe-code-thread:";
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/u;

export function desktopThreadNotificationTag(ref: ScopedThreadRef): string {
  // Length-prefix the environment so delimiter-bearing IDs from independent
  // saved servers cannot collide and route a click to another chat.
  return `${THREAD_NOTIFICATION_TAG_PREFIX}${ref.environmentId.length}:${ref.environmentId}:${ref.threadId}`;
}

export function parseDesktopThreadNotificationTag(tag: string): ScopedThreadRef | null {
  if (!tag.startsWith(THREAD_NOTIFICATION_TAG_PREFIX)) {
    return null;
  }
  const rest = tag.slice(THREAD_NOTIFICATION_TAG_PREFIX.length);
  const lengthColon = rest.indexOf(":");
  if (lengthColon <= 0) {
    return null;
  }
  const lengthToken = rest.slice(0, lengthColon);
  if (!POSITIVE_INT_PATTERN.test(lengthToken)) {
    return null;
  }
  const envLength = Number(lengthToken);
  if (!Number.isSafeInteger(envLength) || envLength <= 0) {
    return null;
  }
  const afterLength = rest.slice(lengthColon + 1);
  if (afterLength.length <= envLength + 1 || afterLength[envLength] !== ":") {
    return null;
  }
  const rawEnvironmentId = afterLength.slice(0, envLength);
  const rawThreadId = afterLength.slice(envLength + 1);
  if (
    rawEnvironmentId.length !== envLength ||
    rawEnvironmentId.trim().length === 0 ||
    rawThreadId.trim().length === 0
  ) {
    return null;
  }
  return scopeThreadRef(EnvironmentId.make(rawEnvironmentId), ThreadId.make(rawThreadId));
}

/** Finite feedback only: native/IPC errors and notification text stay opaque. */
export async function sendDesktopNotification(
  input: DesktopNotificationInput,
): Promise<DesktopNotificationResult> {
  const request = ++latestRequest;
  let result: DesktopNotificationResult;
  try {
    const show = window.desktopBridge?.showNotification ?? readAndroidBridge()?.showNotification;
    const response = show ? await show(input) : "unsupported";
    result =
      response === "sent" || response === "unsupported" || response === "cancelled"
        ? response
        : "failed";
  } catch {
    result = "failed";
  }
  if (request === latestRequest) {
    latestResult = result;
    for (const listener of listeners) listener();
  }
  return result;
}

export async function getDesktopNotificationDiagnostics(): Promise<DesktopNotificationDiagnostics | null> {
  try {
    const inspect = window.desktopBridge?.getNotificationDiagnostics;
    if (!inspect) return null;
    const result = await inspect();
    if (result === null || typeof result !== "object" || Array.isArray(result)) {
      return null;
    }
    return result;
  } catch {
    return null;
  }
}

export async function requestDesktopNotificationPermission(): Promise<DesktopNotificationPermissionResult> {
  try {
    const requestPermission = window.desktopBridge?.requestNotificationPermission;
    if (!requestPermission) return "unsupported";
    const result = await requestPermission();
    return result === "granted" || result === "denied" || result === "unsupported"
      ? result
      : "failed";
  } catch {
    return "failed";
  }
}

export async function openDesktopNotificationSettings(): Promise<boolean> {
  try {
    const openSettings = window.desktopBridge?.openNotificationSettings;
    if (!openSettings) return false;
    return Boolean(await openSettings());
  } catch {
    return false;
  }
}

export function useDesktopNotificationResult() {
  return useSyncExternalStore(subscribe, () => latestResult);
}
