import { readAndroidBridge, type AndroidHapticKind } from "../environments/android/bridge";

/**
 * Trigger subtle native Android haptic feedback over the WebView bridge when
 * available. Strict no-op on desktop and ordinary web browsers.
 */
export function triggerHaptic(kind: AndroidHapticKind): void {
  const bridge = readAndroidBridge();
  if (!bridge?.haptic) return;
  void bridge.haptic(kind).catch(() => {});
}
