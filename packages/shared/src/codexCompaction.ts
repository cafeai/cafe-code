import { validCodexContextWindowOverride } from "@cafecode/contracts";

// Cafe intentionally does not inject a default threshold or accounting scope.
// Codex app-server resolves both from its current model metadata and config,
// matching the official CUI. This label is used only by renderer diagnostics.
export const CODEX_AUTO_COMPACT_POLICY_SOURCE = "codex-app-server";

// The preset is an explicit nominal request. Neither a model slug nor the
// current usage meter can establish that the user chose Persistent or that
// Codex will use this exact threshold.
const PERSISTENT_COMPACTION_PRESET = 272_000;

function ownValue(input: unknown, key: string): unknown {
  if (typeof input !== "object" || input === null) return undefined;
  const field = Object.getOwnPropertyDescriptor(input, key);
  return field && Object.hasOwn(field, "value") ? field.value : undefined;
}

/**
 * The registry hydrates the built-in slot from providers.codex only when
 * there is no explicit account there. Resolve the same owner everywhere or
 * the next send can repeatedly reopen a correctly configured idle process.
 * An explicit entry (including a disabled one) always shadows the mirror.
 */
export function selectedCodexCompactionConfig(settings: unknown, instanceId: string): unknown {
  try {
    const instances = ownValue(settings, "providerInstances");
    if (!instances || typeof instances !== "object" || Array.isArray(instances)) return undefined;
    if (Object.hasOwn(instances, instanceId)) {
      const account = ownValue(instances, instanceId);
      return ownValue(account, "driver") === "codex" && ownValue(account, "enabled") !== false
        ? ownValue(account, "config")
        : undefined;
    }
    if (instanceId !== "codex") return undefined;
    const legacy = ownValue(ownValue(settings, "providers"), "codex");
    return ownValue(legacy, "enabled") === false ? undefined : legacy;
  } catch {
    return undefined;
  }
}

/** Capture immutable opt-in evidence on the exact selected account. */
export function compactPersistentEarlier(config: unknown): boolean {
  try {
    return !Array.isArray(config) && ownValue(config, "compactPersistentEarlier") === true;
  } catch {
    return false;
  }
}

/**
 * Resolve only the optional preset. A separate manual limit wins at each
 * caller. Preserve native inheritance and smaller paired windows. Diagnostic
 * snapshots can contain malformed data, so read only own data properties
 * and follow the same first matching option as native turn dispatch.
 */
export function persistentCompactionLimit(
  enabled: boolean,
  context: number | null | undefined,
  options: unknown,
): number | undefined {
  if (
    !enabled ||
    typeof context !== "number" ||
    !validCodexContextWindowOverride(context) ||
    context <= PERSISTENT_COMPACTION_PRESET
  )
    return undefined;
  try {
    if (!Array.isArray(options)) return undefined;
    const length = ownValue(options, "length");
    // Bound work on sparse diagnostic arrays. An unrecognizable selection
    // leaves the existing chat and account policy alone.
    if (typeof length !== "number" || !Number.isSafeInteger(length) || length > 256)
      return undefined;
    for (let index = 0; index < length; index++) {
      const option = ownValue(options, String(index));
      if (ownValue(option, "id") === "reasoningEffort") {
        return ownValue(option, "value") === "persistent"
          ? PERSISTENT_COMPACTION_PRESET
          : undefined;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}
