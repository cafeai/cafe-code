export function defaultNativeMcpBridgePath(): string;

export function ensureNativeMcpBridge(options?: {
  readonly architecture?: string;
  readonly outputPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly force?: boolean;
  readonly optional?: boolean;
}): string | null;
