import type { ProviderRuntimeBinding } from "./Services/ProviderSessionDirectory.ts";

const GEMINI_HOME_SCOPE_PATTERN = /^[0-9a-f]{64}$/u;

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
 * home/continuation identity than the current instance configuration.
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
  return persisted !== undefined && persisted !== input.desiredContinuationKey;
}
