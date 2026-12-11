import type { DesktopNotificationInput, DesktopNotificationResult } from "@cafecode/contracts";
import { parseInvitationUrl, type RelayInvitation } from "@cafecode/relay/invitation";
import { RELAY_LIMITS } from "@cafecode/relay/limits";
import { utf8 } from "@cafecode/relay/bytes";
import { RelayError } from "@cafecode/relay/errors";
import { epochNow } from "@cafecode/relay/lifetime";

export type AndroidHapticKind = "tick" | "confirm" | "reject" | "longPress" | "gestureThreshold";

export type AndroidNativeEvent =
  | { readonly type: "resume" }
  | { readonly type: "network-available" }
  | { readonly type: "invitation"; readonly url: string }
  | { readonly type: "notification-click"; readonly tag: string }
  | { readonly type: "push-token"; readonly token: string };

export interface CafeAndroidBridge {
  readonly platform: "android";
  listRelayTargetIds(): Promise<readonly string[]>;
  loadRelayTargetRaw(id: string): Promise<string | null>;
  saveRelayTargetRaw(id: string, payloadJson: string): Promise<void>;
  removeRelayTargetRaw(id: string): Promise<void>;
  getActiveRelayTargetId(): Promise<string | null>;
  setActiveRelayTargetId(id: string | null): Promise<void>;
  scanQrCode(): Promise<string | null>;
  consumePendingInvitationUrl(): Promise<string | null>;
  readClipboardText(): Promise<string | null>;
  showNotification(input: DesktopNotificationInput): Promise<DesktopNotificationResult>;
  cancelNotification?(tag: string): Promise<void>;
  reconcileActiveNotifications?(activeTags: readonly string[]): Promise<void>;
  consumePendingNotificationTag(): Promise<string | null>;
  getNativePushToken?(): Promise<string | null>;
  onNativeEvent(listener: (event: AndroidNativeEvent) => void): () => void;
  openExternal(url: string): Promise<void>;
  setSystemBarAppearance?(input: {
    readonly backgroundColor: string;
    readonly isDark: boolean;
  }): Promise<void>;
  haptic?(kind: AndroidHapticKind): Promise<void>;
}

export type AndroidInvitationFailureReason =
  | "empty"
  | "not-url"
  | "not-https"
  | "not-relay-link"
  | "truncated"
  | "expired"
  | "invalid";

export type AndroidInvitationParseResult =
  | { readonly ok: true; readonly invitation: RelayInvitation }
  | {
      readonly ok: false;
      readonly reason: AndroidInvitationFailureReason;
      readonly length: number;
    };

const RELAY_FRAGMENT_PREFIX = "#cafe-relay=";

function looksLikeTruncatedRelayFragment(hash: string): boolean {
  if (!hash.startsWith(RELAY_FRAGMENT_PREFIX)) return false;
  const token = hash.slice(RELAY_FRAGMENT_PREFIX.length);
  if (!token || !/^[A-Za-z0-9_-]*$/.test(token)) return false;
  try {
    const normalized = token.replace(/-/g, "+").replace(/_/g, "/");
    const usableLength = normalized.length - (normalized.length % 4);
    if (usableLength < 4) return false;
    const prefix = atob(normalized.slice(0, usableLength));
    if (!prefix.startsWith("{")) return false;
    const padding = "=".repeat((4 - (normalized.length % 4)) % 4);
    const decoded = atob(normalized + padding);
    if (!decoded.endsWith("}")) return true;
    try {
      JSON.parse(decoded);
      return false;
    } catch {
      return true;
    }
  } catch {
    return false;
  }
}

export function readAndroidBridge(): CafeAndroidBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const bridge = window.cafeAndroidBridge;
  return bridge && bridge.platform === "android" ? bridge : undefined;
}

export function diagnoseAndroidRelayInvitation(
  raw: string,
  now = epochNow(),
): AndroidInvitationParseResult {
  const trimmed = raw.trim();
  const length = trimmed.length;
  if (!trimmed) {
    return { ok: false, reason: "empty", length: 0 };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "not-url", length };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "not-https", length };
  }
  if (url.pathname !== "/relay/pair" || !url.hash.startsWith(RELAY_FRAGMENT_PREFIX)) {
    return { ok: false, reason: "not-relay-link", length };
  }
  if (utf8.encode(trimmed).byteLength > RELAY_LIMITS.invitationUrlBytes) {
    return { ok: false, reason: "invalid", length };
  }
  try {
    const invitation = parseInvitationUrl(trimmed, new Set([url.origin]), now);
    return { ok: true, invitation };
  } catch (error) {
    if (error instanceof RelayError && error.code === "EXPIRED") {
      return { ok: false, reason: "expired", length };
    }
    if (length === 1000 || looksLikeTruncatedRelayFragment(url.hash)) {
      return { ok: false, reason: "truncated", length };
    }
    return { ok: false, reason: "invalid", length };
  }
}

export function parseAndroidRelayInvitation(raw: string, now = epochNow()): RelayInvitation {
  const result = diagnoseAndroidRelayInvitation(raw, now);
  if (result.ok) {
    return result.invitation;
  }
  throw new RelayError(result.reason === "expired" ? "EXPIRED" : "PROTOCOL_ERROR");
}
