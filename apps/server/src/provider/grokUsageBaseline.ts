/**
 * Grok resumes keep the previous child's cumulative totals as an offset.
 * Only these five accounting categories cross the start-event boundary.
 * Neither the native cursor nor the last call's context occupancy belongs in
 * a usage baseline. Validate the opaque metadata on both sides of the event.
 */
export function grokUsageProperty(record: unknown, key: string): unknown {
  try {
    if (record === null || typeof record !== "object" || Array.isArray(record)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    // An unreadable descriptor is missing evidence. Never invoke an accessor.
    return undefined;
  }
}

export function readGrokUsageBaseline(raw: unknown) {
  const read = (key: string) => {
    const value = grokUsageProperty(raw, key);
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
      ? value
      : undefined;
  };
  const inputTokens = read("inputTokens");
  const outputTokens = read("outputTokens");
  const cachedInputTokens = read("cachedInputTokens");
  const cacheWriteInputTokens = read("cacheWriteInputTokens");
  const reasoningOutputTokens = read("reasoningOutputTokens");
  if (
    inputTokens === undefined ||
    outputTokens === undefined ||
    cachedInputTokens === undefined ||
    cacheWriteInputTokens === undefined ||
    reasoningOutputTokens === undefined ||
    cachedInputTokens > inputTokens ||
    cacheWriteInputTokens > inputTokens ||
    reasoningOutputTokens > outputTokens
  )
    return undefined;
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    reasoningOutputTokens,
  };
}
