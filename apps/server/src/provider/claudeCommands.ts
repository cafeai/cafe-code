import { createHash } from "node:crypto";
import {
  ClaudeSettings,
  type ProviderCommandCatalog,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironment,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";

const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

/** Private commitment carried only between Cafe backend/daemon inventories.
 * Bind the query to admitted settings even during asynchronous registry
 * reconciliation. Default expansion and sorted entries make presentation-only
 * setting edits irrelevant. Never expose this commitment in the picker API. */
export function claudeCommandsConfigurationKey(input: {
  readonly config: unknown;
  readonly environment?: ProviderInstanceEnvironment | undefined;
  readonly enabled: boolean | undefined;
  readonly nativeHomeMode?: ProviderInstanceConfig["nativeHomeMode"] | undefined;
  readonly accountGeneration?: ProviderInstanceConfig["accountGeneration"] | undefined;
  readonly debugStateSharing?: boolean | undefined;
}): string {
  const config = decodeClaudeSettings(input.config);
  const environment = (input.environment ?? [])
    .map(({ name, value }) => [name, value] as const)
    .toSorted(([left], [right]) => left.localeCompare(right));
  return createHash("sha256")
    .update("cafe.claude-command-catalog.configuration.v1\0")
    .update(
      JSON.stringify([
        input.enabled ?? config.enabled,
        Object.entries(config).toSorted(([a], [b]) => a.localeCompare(b)),
        environment,
        // Only accounts with their own native home carry these, so a daemon
        // that outlives an update still matches every other account's key.
        ...(input.nativeHomeMode || input.accountGeneration || input.debugStateSharing
          ? [
              input.nativeHomeMode ?? null,
              input.accountGeneration ?? null,
              input.debugStateSharing === true,
            ]
          : []),
      ]),
    )
    .digest("hex");
}

/** Canonical configuration commitment derived from the saved settings envelope
 * before profile-admission rewrites (such as private-home `homePath`). Both
 * `ClaudeDriver` and `ws.ts` bind against this single definition. */
export function claudeCommandsConfigurationKeyFromEnvelope(entry: ProviderInstanceConfig): string {
  return claudeCommandsConfigurationKey({
    config: entry.config ?? {},
    enabled: entry.enabled,
    ...(entry.environment ? { environment: entry.environment } : {}),
    nativeHomeMode: entry.nativeHomeMode,
    accountGeneration: entry.accountGeneration,
    debugStateSharing: entry.debugStateSharing,
  });
}

/** Resolve the configuration commitment for an enabled Claude settings envelope. */
export function resolveEnabledClaudeCommandsConfigurationKey(
  entry: ProviderInstanceConfig | undefined,
): string | undefined {
  if (!entry || entry.driver !== "claudeAgent") return undefined;
  const config = decodeClaudeSettings(entry.config ?? {});
  const enabled = entry.enabled ?? config.enabled;
  if (!enabled) return undefined;
  return claudeCommandsConfigurationKeyFromEnvelope(entry);
}

export const UNAVAILABLE_COMMAND_CATALOG: ProviderCommandCatalog = {
  status: "unavailable",
  commands: [],
};
const UNSAFE_LABEL = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;
function label(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string" || value.length > limit || UNSAFE_LABEL.test(value)) return;
  return value.trim() || undefined;
}

/** SDK 0.3.288's commands_changed is a complete replacement, including empty
 * lists. Reject oversized or malformed snapshots rather than claiming that a
 * truncated catalog is current. Unknown fields (paths, plugin internals, etc.)
 * never cross this boundary. Unsafe individual tokens are omitted unchanged. */
export function publicClaudeCommands(value: unknown): ProviderCommandCatalog {
  if (!Array.isArray(value) || value.length > 512) return UNAVAILABLE_COMMAND_CATALOG;
  const commands: Array<ProviderCommandCatalog["commands"][number]> = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate))
      return UNAVAILABLE_COMMAND_CATALOG;
    const { name, description, argumentHint } = candidate as Record<string, unknown>;
    if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/.test(name)) continue;
    // Native lookup can be case-sensitive. Never merge names by lowercasing.
    if (seen.has(name)) continue;
    seen.add(name);
    const safeDescription = label(description, 512);
    const safeHint = label(argumentHint, 256);
    commands.push({
      name,
      ...(safeDescription ? { description: safeDescription } : {}),
      ...(safeHint ? { input: { hint: safeHint } } : {}),
    });
  }
  return { status: commands.length ? "available" : "empty", commands };
}
