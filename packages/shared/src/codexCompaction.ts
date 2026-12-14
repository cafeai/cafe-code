import { normalizeModelSlug } from "./model.ts";
import {
  ProviderDriverKind,
  validCodexContextWindowOverride,
  validCodexPostTurnPercent,
} from "@cafecode/contracts";

// The native engine owns ordinary compaction and the usable-window calculation.
// Codex app-server resolves both from its current model metadata and config,
// matching the official CUI. This label is used only by renderer diagnostics.
export const CODEX_AUTO_COMPACT_POLICY_SOURCE = "codex-app-server";

// Nominal baseline from the 0.177.4 Astra 6.3 model catalog. This number
// only qualifies an extended request. Never use it as the denominator for
// usage or to replace the model's own in-turn safety limit.
export const CODEX_ASTRA_DEFAULT_WINDOW = 272_000;
export const DEFAULT_CODEX_POST_TURN_PERCENT = 50;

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

/**
 * Resolve the optional native *post-reply* trigger using the actual selected
 * model and effort. Unknown models/windows and ordinary turns inherit Codex.
 * Preserve existing manual token thresholds unless a chat explicitly asks
 * for an additional trigger. Zero is an explicit opt-out, including when the
 * parent has a custom percentage. Never read accessors in diagnostic data.
 */
export function persistentPostTurnThreshold(input: {
  readonly model: unknown;
  readonly context: number | null | undefined;
  readonly options: unknown;
  readonly accountPercent?: number | null | undefined;
  readonly chatPercent?: number | null | undefined;
  readonly manualLimit?: number | null | undefined;
}): number | undefined {
  const { model, context, options, accountPercent, chatPercent, manualLimit } = input;
  if (
    typeof model !== "string" ||
    normalizeModelSlug(model, ProviderDriverKind.make("codex")) !== "gpt-6.3-astra" ||
    typeof context !== "number" ||
    !validCodexContextWindowOverride(context) ||
    context <= CODEX_ASTRA_DEFAULT_WINDOW ||
    (manualLimit != null && chatPercent == null)
  )
    return undefined;

  const selected = chatPercent ?? accountPercent ?? DEFAULT_CODEX_POST_TURN_PERCENT;
  if (!validCodexPostTurnPercent(selected) || selected === 0) return undefined;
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
        return ownValue(option, "value") === "persistent" ? selected : undefined;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}
