export function nativeWebRtcHelperBinaryName(platform?: NodeJS.Platform): string;
export function defaultNativeWebRtcHelperPath(platform?: NodeJS.Platform): string;
export function ensureNativeWebRtcHelper(options?: {
  readonly architecture?: string;
  readonly platform?: NodeJS.Platform;
  readonly outputPath?: string;
  readonly force?: boolean;
  readonly optional?: boolean;
}): string | null;
