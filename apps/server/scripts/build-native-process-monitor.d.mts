export function nativeProcessMonitorBinaryName(platform?: NodeJS.Platform): string;
export function defaultNativeProcessMonitorPath(platform?: NodeJS.Platform): string;
export function ensureNativeProcessMonitor(options?: {
  readonly architecture?: string;
  readonly platform?: NodeJS.Platform;
  readonly outputPath?: string;
  readonly force?: boolean;
  readonly optional?: boolean;
}): string | null;
