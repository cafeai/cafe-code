import type { ProviderRuntimeBinding } from "./Services/ProviderSessionDirectory.ts";

const GEMINI_HOME_SCOPE_PATTERN = /^[0-9a-f]{64}$/u;
const ACP_ACCOUNT_KEY_PREFIX = "plugin-acp:";

export function pluginAcpAccountKey(driver: string, instanceId: string, generation: string) {
  return `${ACP_ACCOUNT_KEY_PREFIX}${driver}:${instanceId}:${generation}`;
}

/** A reused routing slug cannot authorize a transcript bootstrap into a
 * native plugin or transfer its old history into another account. */
export function pluginAccountReused(payload: unknown, desired: string) {
  const prior = readPersistedBindingContinuationKey(payload);
  return (
    (desired.startsWith(ACP_ACCOUNT_KEY_PREFIX) ||
      Boolean(prior?.startsWith(ACP_ACCOUNT_KEY_PREFIX))) &&
    prior !== desired
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isGeminiDriverContinuationKey(instanceId: string, continuationKey: string): boolean {
  const sharedKey = `gemini:instance:${instanceId}`;
  if (continuationKey === sharedKey) return true;
  const privatePrefix = `${sharedKey}:home:`;
  return (
    continuationKey.startsWith(privatePrefix) &&
    GEMINI_HOME_SCOPE_PATTERN.test(continuationKey.slice(privatePrefix.length))
  );
}

function readLegacyGeminiContinuationKey(
  binding: Pick<
    ProviderRuntimeBinding,
    "threadId" | "provider" | "providerInstanceId" | "resumeCursor"
  >,
  desiredContinuationKey: string,
): string | undefined {
  if (binding.provider !== "gemini" || binding.providerInstanceId === undefined) {
    return undefined;
  }
  const instanceId = binding.providerInstanceId;
  if (!isGeminiDriverContinuationKey(instanceId, desiredContinuationKey)) {
    return undefined;
  }
  if (!isRecord(binding.resumeCursor)) return undefined;
  if (
    binding.resumeCursor.version !== 1 ||
    binding.resumeCursor.instanceId !== instanceId ||
    binding.resumeCursor.threadId !== binding.threadId
  ) {
    return undefined;
  }
  const scope = binding.resumeCursor.nativeHomeScope;
  if (scope === undefined) {
    return `gemini:instance:${instanceId}`;
  }
  if (typeof scope === "string" && GEMINI_HOME_SCOPE_PATTERN.test(scope)) {
    return `gemini:instance:${instanceId}:home:${scope}`;
  }
  return undefined;
}

/**
 * Saved next to every continuation key since Claude keys include a
 * CLAUDE_CONFIG_DIR override. Its absence marks a key from an older version.
 */
export const PROVIDER_CONTINUATION_KEY_REVISION = 2;

/**
 * An older version saved the bare home key for an account with a
 * CLAUDE_CONFIG_DIR override. Its transcript is already in that override, so
 * treating the longer key as another account would drop the native history of
 * every existing chat. The next start saves the full key with its revision.
 */
function isOlderClaudeKeyOfSameAccount(
  binding: Pick<ProviderRuntimeBinding, "provider" | "runtimePayload">,
  persisted: string,
  desiredContinuationKey: string,
): boolean {
  return (
    binding.provider === "claudeAgent" &&
    isRecord(binding.runtimePayload) &&
    binding.runtimePayload.continuationKeyRevision === undefined &&
    persisted.startsWith("claude:home:") &&
    desiredContinuationKey.startsWith(`${persisted}:config:`)
  );
}

/** Read the persisted provider continuation identity stored in `runtimePayload`. */
export function readPersistedBindingContinuationKey(runtimePayload: unknown): string | undefined {
  if (!isRecord(runtimePayload)) return undefined;
  const raw = runtimePayload.continuationKey;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Determine whether a persisted binding belongs to a different native provider
 * home/continuation identity than the current instance configuration. The
 * caller has already matched the binding to that same configured instance.
 */
export function isPersistedBindingContinuationMismatch(input: {
  readonly binding: Pick<
    ProviderRuntimeBinding,
    "threadId" | "provider" | "providerInstanceId" | "resumeCursor" | "runtimePayload"
  >;
  readonly desiredContinuationKey: string;
}): boolean {
  const persisted =
    readPersistedBindingContinuationKey(input.binding.runtimePayload) ??
    readLegacyGeminiContinuationKey(input.binding, input.desiredContinuationKey);
  return (
    persisted !== undefined &&
    persisted !== input.desiredContinuationKey &&
    !isOlderClaudeKeyOfSameAccount(input.binding, persisted, input.desiredContinuationKey)
  );
}
