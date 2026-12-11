import type { ProviderInstanceConfig } from "@cafecode/contracts";

import { validSubagentLimit } from "../../subagentConcurrency";

/**
 * One "Subagents at once" field for an account, merging two stored settings
 * that used to be edited separately:
 *
 *   - `defaultMaxConcurrentSubagents`: the live, lifecycle-neutral account
 *     default. Chats inherit it at their next safe idle turn; saving it never
 *     reloads the account (docs/decisions/live-account-subagent-default.md).
 *   - `config.maxConcurrentSubagents`: the legacy runtime setting. It is part
 *     of the account's runtime identity, so changing it reloads the account
 *     and can end its sessions.
 *
 * Resolution matches the send-time order in `subagentConcurrency.ts`: the
 * account default wins, then the legacy value, then the provider decides
 * ("Auto"). Reading never writes; only an explicit edit migrates a legacy
 * value into the account default, removing it in the same update so the two
 * can no longer disagree.
 */

const LEGACY_SUBAGENT_LIMIT_KEY = "maxConcurrentSubagents";

export type AccountSubagentLimitSource = "account" | "legacy" | "auto";

export interface AccountSubagentLimitField {
  /** The number the field shows; `undefined` means Auto (provider decides). */
  readonly value: number | undefined;
  readonly source: AccountSubagentLimitSource;
  /**
   * The legacy runtime key is stored (valid or not). Editing the field
   * removes it, which reloads the account, so the UI warns only then.
   */
  readonly legacyPresent: boolean;
}

function configRecord(config: unknown): Readonly<Record<string, unknown>> | undefined {
  return config !== null && typeof config === "object" && !Array.isArray(config)
    ? (config as Record<string, unknown>)
    : undefined;
}

function hasLegacySubagentLimit(config: unknown): boolean {
  const record = configRecord(config);
  return (
    record !== undefined &&
    Object.hasOwn(record, LEGACY_SUBAGENT_LIMIT_KEY) &&
    record[LEGACY_SUBAGENT_LIMIT_KEY] !== undefined
  );
}

export function resolveAccountSubagentLimitField(
  instance: Pick<ProviderInstanceConfig, "config" | "defaultMaxConcurrentSubagents">,
): AccountSubagentLimitField {
  const legacyPresent = hasLegacySubagentLimit(instance.config);
  if (validSubagentLimit(instance.defaultMaxConcurrentSubagents)) {
    return { value: instance.defaultMaxConcurrentSubagents, source: "account", legacyPresent };
  }
  const legacy = configRecord(instance.config)?.[LEGACY_SUBAGENT_LIMIT_KEY];
  if (validSubagentLimit(legacy)) {
    return { value: legacy, source: "legacy", legacyPresent };
  }
  return { value: undefined, source: "auto", legacyPresent };
}

/**
 * The next account envelope after choosing `limit` (`undefined` = Auto).
 * Everything else in the envelope, including unrelated runtime config, is
 * preserved. Throws for an out-of-range number so callers cannot save one.
 */
export function buildAccountSubagentLimitUpdate(
  instance: ProviderInstanceConfig,
  limit: number | undefined,
): ProviderInstanceConfig {
  if (limit !== undefined && !validSubagentLimit(limit)) {
    throw new RangeError("Subagent limit must be a whole number from 1 to 64.");
  }
  const { defaultMaxConcurrentSubagents: _previous, ...rest } = instance;
  const next: ProviderInstanceConfig = {
    ...rest,
    ...(limit !== undefined ? { defaultMaxConcurrentSubagents: limit } : {}),
  };
  if (!hasLegacySubagentLimit(instance.config)) return next;
  const { [LEGACY_SUBAGENT_LIMIT_KEY]: _legacy, ...config } = configRecord(instance.config)!;
  return { ...next, config };
}

/** Stepper arithmetic: below 1 is Auto, and stepping up from Auto starts at 1. */
export function stepAccountSubagentLimit(
  current: number | undefined,
  direction: -1 | 1,
): number | undefined {
  if (current === undefined) return direction === 1 ? 1 : undefined;
  const next = current + direction;
  if (next < 1) return undefined;
  return Math.min(64, next);
}
