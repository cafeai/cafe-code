// @effect-diagnostics nodeBuiltinImport:off
import * as Crypto from "node:crypto";

import { ProviderRuntimeEvent } from "@cafecode/contracts";
import * as Schema from "effect/Schema";

import {
  PROVIDER_PIPELINE_POLICY,
  type ProviderPipelinePolicy,
  utf8ByteLength,
} from "./providerPipelinePolicy.ts";

const isRuntimeEvent = Schema.is(ProviderRuntimeEvent);
const payloadKeys = new Map<ProviderRuntimeEvent["type"], ReadonlySet<string>>(
  ProviderRuntimeEvent.members.map(
    (member) =>
      [member.fields.type.literal, new Set(Object.keys(member.fields.payload.fields))] as const,
  ),
);

const ELLIPSIS = "…";
const RAW_PAYLOAD_OMITTED_MARKER = "[raw payload omitted]";

const IDENTITY_KEYS = new Set([
  "eventId",
  "threadId",
  "turnId",
  "itemId",
  "requestId",
  "taskId",
  "hookId",
  "toolUseId",
  "providerThreadId",
  "providerTurnId",
  "providerItemId",
  "providerRequestId",
  "realtimeSessionId",
]);
const COMMAND_KEYS = new Set(["command", "cmd", "argv"]);

/**
 * Free-text keys inside nested structured payload objects/arrays (e.g.
 * `turn.plan.updated.plan[i].step`, `user-input.requested.questions[i].question`,
 * `files.persisted.files[i].filename`, `thread.goal.updated.goal.objective`).
 * All other keys inside structured subtrees (enums, IDs, UUIDs, patterns,
 * timestamps, and counters) stay exact so progressive compaction never breaks
 * schema validation or event semantics.
 */
const STRUCTURED_FREE_TEXT_KEYS = new Set([
  "step",
  "header",
  "question",
  "label",
  "description",
  "filename",
  "error",
  "name",
  "title",
  "objective",
]);

interface PayloadRules {
  readonly preservedStrings?: ReadonlySet<string>;
  readonly unknownFields?: ReadonlySet<string>;
  readonly unknownRecordFields?: ReadonlySet<string>;
  readonly sliceableArrayFields?: ReadonlySet<string>;
  readonly freeTextStringArrayFields?: ReadonlySet<string>;
}

const ITEM_LIFECYCLE_RULES: PayloadRules = {
  preservedStrings: new Set(["itemType", "status"]),
  unknownFields: new Set(["data"]),
};

const PAYLOAD_RULES: Partial<Record<ProviderRuntimeEvent["type"], PayloadRules>> = {
  "session.started": {
    unknownFields: new Set(["resume"]),
  },
  "session.configured": {
    unknownRecordFields: new Set(["config"]),
  },
  "session.state.changed": {
    preservedStrings: new Set(["state"]),
    unknownFields: new Set(["detail"]),
  },
  "session.exited": {
    preservedStrings: new Set(["exitKind"]),
  },
  "thread.started": {
    preservedStrings: new Set(["providerThreadId"]),
  },
  "thread.state.changed": {
    preservedStrings: new Set(["state"]),
    unknownFields: new Set(["detail"]),
  },
  "thread.metadata.updated": {
    unknownRecordFields: new Set(["metadata"]),
  },
  "thread.usage-accounting.updated": {
    preservedStrings: new Set(["scopeId", "completeness"]),
  },
  "thread.realtime.started": {
    preservedStrings: new Set(["realtimeSessionId"]),
  },
  "thread.realtime.item-added": {
    unknownFields: new Set(["item"]),
  },
  "thread.realtime.audio.delta": {
    unknownFields: new Set(["audio"]),
  },
  "turn.completed": {
    preservedStrings: new Set(["state", "codexTransientFailure"]),
    unknownFields: new Set(["resumeCursor", "usage"]),
    unknownRecordFields: new Set(["modelUsage"]),
  },
  "turn.steer.muse-receipt": {
    preservedStrings: new Set(["messageId", "outcome"]),
  },
  "turn.steer.gemini-submitted": {
    preservedStrings: new Set(["messageId"]),
  },
  "turn.steer.gemini-settled": {
    preservedStrings: new Set(["messageId", "outcome", "stopReason"]),
  },
  "turn.plan.updated": {
    sliceableArrayFields: new Set(["plan"]),
  },
  "item.started": ITEM_LIFECYCLE_RULES,
  "item.updated": ITEM_LIFECYCLE_RULES,
  "item.completed": ITEM_LIFECYCLE_RULES,
  "content.delta": {
    preservedStrings: new Set(["streamKind"]),
  },
  "request.opened": {
    preservedStrings: new Set(["requestType"]),
    unknownFields: new Set(["args"]),
  },
  "request.resolved": {
    preservedStrings: new Set(["requestType"]),
    unknownFields: new Set(["resolution"]),
  },
  "user-input.resolved": {
    unknownRecordFields: new Set(["answers"]),
  },
  "task.started": {
    preservedStrings: new Set(["taskId", "visibility"]),
  },
  "task.progress": {
    preservedStrings: new Set(["taskId", "visibility"]),
    unknownFields: new Set(["usage"]),
  },
  "task.completed": {
    preservedStrings: new Set(["taskId", "status", "visibility"]),
    unknownFields: new Set(["usage"]),
  },
  "hook.started": {
    preservedStrings: new Set(["hookId"]),
  },
  "hook.progress": {
    preservedStrings: new Set(["hookId"]),
  },
  "hook.completed": {
    preservedStrings: new Set(["hookId", "outcome"]),
  },
  "tool.progress": {
    preservedStrings: new Set(["toolUseId"]),
  },
  "tool.summary": {
    sliceableArrayFields: new Set(["precedingToolUseIds"]),
  },
  "auth.status": {
    sliceableArrayFields: new Set(["output"]),
    freeTextStringArrayFields: new Set(["output"]),
  },
  "account.updated": {
    unknownFields: new Set(["account"]),
  },
  "account.rate-limits.updated": {
    unknownFields: new Set(["rateLimits"]),
  },
  "mcp.status.updated": {
    unknownFields: new Set(["status"]),
  },
  "mcp.oauth.completed": {
    preservedStrings: new Set(["providerThreadId"]),
  },
  "config.warning": {
    unknownFields: new Set(["range"]),
  },
  "files.persisted": {
    sliceableArrayFields: new Set(["files", "failed"]),
  },
  "runtime.warning": {
    unknownFields: new Set(["detail"]),
  },
  "runtime.error": {
    preservedStrings: new Set(["class"]),
    unknownFields: new Set(["detail"]),
  },
};

interface MutableCompactionStats {
  truncatedStrings: number;
  omittedArrayItems: number;
  omittedObjectKeys: number;
  depthOmissions: number;
}

export interface ProviderRuntimeEventCompactionStats extends MutableCompactionStats {
  readonly compacted: boolean;
  readonly originalEncodedBytes: number;
  readonly compactedEncodedBytes: number;
  readonly sha256: string | null;
}

export interface CompactProviderRuntimeEventResult {
  readonly event: ProviderRuntimeEvent;
  readonly stats: ProviderRuntimeEventCompactionStats;
}

type RawCompactionMode = "compact" | "omit-payload" | "omit-raw";
type UnknownContainerKind = "unknown" | "unknown-record";

interface CompactionProfile {
  readonly textPreviewChars: number;
  readonly commandPreviewChars: number;
  readonly maxStringJsonBytes: number | null;
  readonly maxKeyChars: number;
  readonly maxKeyJsonBytes: number | null;
  readonly maxDepth: number;
  readonly maxArrayItems: number;
  readonly maxObjectKeys: number;
  readonly preserveIdentityKeys: boolean;
  readonly omitUnknownPayloadAtDepth1: boolean;
  readonly rawMode: RawCompactionMode;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function stripTrailingHighSurrogate(value: string): string {
  if (value.length === 0) return value;
  return isHighSurrogate(value.charCodeAt(value.length - 1)) ? value.slice(0, -1) : value;
}

function encodedStringJsonBytes(value: string): number {
  return utf8ByteLength(JSON.stringify(value));
}

function previewFits(value: string, maxChars: number, maxJsonBytes: number | null): boolean {
  if (value.length > maxChars) return false;
  if (maxJsonBytes === null) return true;
  // Worst-case JSON encoding is 6 ASCII bytes per UTF-16 code unit (\uXXXX) + 2 quotes.
  if (value.length * 6 + 2 <= maxJsonBytes) return true;
  return encodedStringJsonBytes(value) <= maxJsonBytes;
}

function safePreview(value: string, maxChars: number, maxJsonBytes: number | null = null): string {
  if (previewFits(value, maxChars, maxJsonBytes)) return value;

  const maxPrefixLength = Math.min(Math.max(0, value.length - 1), Math.max(0, maxChars - 1));
  const initialPrefix = stripTrailingHighSurrogate(value.slice(0, maxPrefixLength));
  const initialCandidate = `${initialPrefix}${ELLIPSIS}`;
  if (maxJsonBytes === null || encodedStringJsonBytes(initialCandidate) <= maxJsonBytes) {
    return initialCandidate;
  }

  let lo = 0;
  let hi = maxPrefixLength;
  let best = ELLIPSIS;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = `${stripTrailingHighSurrogate(value.slice(0, mid))}${ELLIPSIS}`;
    if (encodedStringJsonBytes(candidate) <= maxJsonBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function isJsonObjectPropertyValue(value: unknown): boolean {
  return value !== undefined && typeof value !== "function" && typeof value !== "symbol";
}

function defineOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return;
  }
  target[key] = value;
}

function compactFreeTextString(
  value: string,
  key: string | null,
  stats: MutableCompactionStats,
  profile: CompactionProfile,
): string {
  const maxChars =
    key !== null && COMMAND_KEYS.has(key) ? profile.commandPreviewChars : profile.textPreviewChars;
  if (previewFits(value, maxChars, profile.maxStringJsonBytes)) return value;
  stats.truncatedStrings += 1;
  return safePreview(value, maxChars, profile.maxStringJsonBytes);
}

function compactObjectKey(
  entryKey: string,
  output: Record<string, unknown>,
  profile: CompactionProfile,
  stats: MutableCompactionStats,
): string | null {
  const fits = previewFits(entryKey, profile.maxKeyChars, profile.maxKeyJsonBytes);
  if (fits && !Object.hasOwn(output, entryKey)) {
    return entryKey;
  }
  if (!fits) {
    stats.truncatedStrings += 1;
  }
  const base = fits
    ? entryKey
    : safePreview(entryKey, profile.maxKeyChars, profile.maxKeyJsonBytes);
  if (!Object.hasOwn(output, base)) return base;
  for (let suffix = 2; suffix <= 1_024; suffix += 1) {
    const tag = `#${suffix}`;
    const maxBaseChars = profile.maxKeyChars - tag.length;
    const maxBaseJsonBytes =
      profile.maxKeyJsonBytes === null ? null : profile.maxKeyJsonBytes - tag.length;
    if (maxBaseChars < 1 || (maxBaseJsonBytes !== null && maxBaseJsonBytes < 5)) {
      break;
    }
    const prefix = previewFits(entryKey, maxBaseChars, maxBaseJsonBytes)
      ? entryKey
      : safePreview(entryKey, maxBaseChars, maxBaseJsonBytes);
    const candidate = `${prefix}${tag}`;
    if (!Object.hasOwn(output, candidate)) return candidate;
  }
  return null;
}

function compactObjectEntries(
  entries: ReadonlyArray<readonly [string, unknown]>,
  depth: number,
  stats: MutableCompactionStats,
  profile: CompactionProfile,
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  const kept = entries.slice(0, profile.maxObjectKeys);
  let omittedCount = entries.length - kept.length;
  for (const [entryKey, entryValue] of kept) {
    const compactedKey = compactObjectKey(entryKey, output, profile, stats);
    if (compactedKey === null) {
      omittedCount += 1;
      continue;
    }
    defineOwnProperty(
      output,
      compactedKey,
      compactUnknown(entryValue, entryKey, depth + 1, stats, profile, "unknown"),
    );
  }
  if (omittedCount > 0) {
    stats.omittedObjectKeys += omittedCount;
    defineOwnProperty(output, "cafecodeOmittedKeyCount", omittedCount);
  }
  return output;
}

function compactUnknown(
  value: unknown,
  key: string | null,
  depth: number,
  stats: MutableCompactionStats,
  profile: CompactionProfile,
  containerKind: UnknownContainerKind,
): unknown {
  if (value === undefined) return undefined;
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (key !== null && IDENTITY_KEYS.has(key)) {
      if (profile.preserveIdentityKeys) return value;
      const idMaxChars = profile.omitUnknownPayloadAtDepth1
        ? profile.textPreviewChars
        : Math.max(profile.textPreviewChars, 256);
      const idMaxJsonBytes =
        profile.maxStringJsonBytes === null
          ? null
          : profile.omitUnknownPayloadAtDepth1
            ? profile.maxStringJsonBytes
            : Math.max(profile.maxStringJsonBytes, 512);
      if (previewFits(value, idMaxChars, idMaxJsonBytes)) return value;
      stats.truncatedStrings += 1;
      return safePreview(value, idMaxChars, idMaxJsonBytes);
    }
    return compactFreeTextString(value, key, stats, profile);
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return String(value);
  if (containerKind === "unknown" && depth >= profile.maxDepth) {
    stats.depthOmissions += 1;
    return Array.isArray(value)
      ? `[array omitted at depth ${depth}]`
      : `[object omitted at depth ${depth}]`;
  }
  if (Array.isArray(value)) {
    const output = value
      .slice(0, profile.maxArrayItems)
      .map((entry) =>
        isJsonObjectPropertyValue(entry)
          ? compactUnknown(entry, null, depth + 1, stats, profile, "unknown")
          : null,
      );
    if (value.length > profile.maxArrayItems) {
      stats.omittedArrayItems += value.length - profile.maxArrayItems;
      output.push(`[${value.length - profile.maxArrayItems} items omitted]`);
    }
    return output;
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([, entryValue]) =>
    isJsonObjectPropertyValue(entryValue),
  );
  return compactObjectEntries(entries, depth, stats, profile);
}

function compactStructured(
  value: unknown,
  key: string | null,
  stats: MutableCompactionStats,
  profile: CompactionProfile,
): unknown {
  if (
    value === undefined ||
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "string") {
    if (key !== null && STRUCTURED_FREE_TEXT_KEYS.has(key)) {
      return compactFreeTextString(value, key, stats, profile);
    }
    return value;
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value)) {
    return value.map((entry) =>
      isJsonObjectPropertyValue(entry) ? compactStructured(entry, null, stats, profile) : null,
    );
  }
  const output: Record<string, unknown> = {};
  for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>)) {
    if (!isJsonObjectPropertyValue(entryValue)) continue;
    defineOwnProperty(output, entryKey, compactStructured(entryValue, entryKey, stats, profile));
  }
  return output;
}

function compactPayloadField(
  entryKey: string,
  entryValue: unknown,
  rules: PayloadRules,
  stats: MutableCompactionStats,
  profile: CompactionProfile,
): unknown {
  if (rules.unknownFields?.has(entryKey)) {
    if (
      profile.omitUnknownPayloadAtDepth1 &&
      entryValue !== null &&
      typeof entryValue === "object"
    ) {
      stats.depthOmissions += 1;
      return Array.isArray(entryValue)
        ? "[array omitted at depth 1]"
        : "[object omitted at depth 1]";
    }
    return compactUnknown(entryValue, entryKey, 1, stats, profile, "unknown");
  }
  if (rules.unknownRecordFields?.has(entryKey)) {
    if (entryValue !== null && typeof entryValue === "object" && !Array.isArray(entryValue)) {
      return compactUnknown(entryValue, entryKey, 1, stats, profile, "unknown-record");
    }
    return compactUnknown(entryValue, entryKey, 1, stats, profile, "unknown");
  }
  if (typeof entryValue === "string") {
    if (rules.preservedStrings?.has(entryKey)) return entryValue;
    return compactFreeTextString(entryValue, entryKey, stats, profile);
  }
  if (Array.isArray(entryValue) && rules.sliceableArrayFields?.has(entryKey)) {
    const kept = entryValue.slice(0, profile.maxArrayItems);
    if (entryValue.length > kept.length) {
      stats.omittedArrayItems += entryValue.length - kept.length;
    }
    const isFreeTextArray = rules.freeTextStringArrayFields?.has(entryKey) === true;
    return kept.map((entry) => {
      if (!isJsonObjectPropertyValue(entry)) return null;
      if (isFreeTextArray && typeof entry === "string") {
        return compactFreeTextString(entry, null, stats, profile);
      }
      return compactStructured(entry, null, stats, profile);
    });
  }
  return compactStructured(entryValue, entryKey, stats, profile);
}

function compactPayloadRoot(
  eventType: ProviderRuntimeEvent["type"],
  payload: unknown,
  stats: MutableCompactionStats,
  profile: CompactionProfile,
): unknown {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return compactUnknown(payload, null, 0, stats, profile, "unknown");
  }
  const rawEntries = Object.entries(payload as Record<string, unknown>).filter(([, entryValue]) =>
    isJsonObjectPropertyValue(entryValue),
  );
  const rules: PayloadRules = PAYLOAD_RULES[eventType] ?? {};
  const knownKeys = payloadKeys.get(eventType);
  if (knownKeys === undefined) {
    return compactObjectEntries(rawEntries, 0, stats, profile);
  }

  const knownEntries: Array<readonly [string, unknown]> = [];
  const extraEntries: Array<readonly [string, unknown]> = [];
  for (const entry of rawEntries) {
    if (knownKeys.has(entry[0])) {
      knownEntries.push(entry);
    } else {
      extraEntries.push(entry);
    }
  }

  const output: Record<string, unknown> = {};
  for (const [entryKey, entryValue] of knownEntries) {
    defineOwnProperty(
      output,
      entryKey,
      compactPayloadField(entryKey, entryValue, rules, stats, profile),
    );
  }

  const remainingExtraBudget = Math.max(0, profile.maxObjectKeys - knownEntries.length);
  const keptExtras = extraEntries.slice(0, remainingExtraBudget);
  let omittedExtras = extraEntries.length - keptExtras.length;
  for (const [entryKey, entryValue] of keptExtras) {
    const compactedKey = compactObjectKey(entryKey, output, profile, stats);
    if (compactedKey === null) {
      omittedExtras += 1;
      continue;
    }
    defineOwnProperty(
      output,
      compactedKey,
      compactUnknown(entryValue, entryKey, 1, stats, profile, "unknown"),
    );
  }
  if (omittedExtras > 0) {
    stats.omittedObjectKeys += omittedExtras;
    defineOwnProperty(output, "cafecodeOmittedKeyCount", omittedExtras);
  }
  return output;
}

function buildCompactedEvent(
  original: ProviderRuntimeEvent,
  profile: CompactionProfile,
  stats: MutableCompactionStats,
) {
  const payload = compactPayloadRoot(original.type, original.payload, stats, profile);
  const { raw, ...envelope } = original;
  if (!raw || profile.rawMode === "omit-raw") {
    if (raw) stats.omittedObjectKeys += 1;
    return { ...envelope, payload };
  }
  const omitPayload = profile.rawMode === "omit-payload" && raw.payload !== undefined;
  if (omitPayload) stats.depthOmissions += 1;
  return {
    ...envelope,
    payload,
    raw: {
      ...raw,
      payload: omitPayload
        ? RAW_PAYLOAD_OMITTED_MARKER
        : compactUnknown(raw.payload, null, 0, stats, profile, "unknown"),
    },
  };
}

function* buildCompactionProfiles(
  policy: ProviderPipelinePolicy,
  hasRaw: boolean,
): Generator<CompactionProfile> {
  const normal: CompactionProfile = {
    textPreviewChars: policy.canonicalTextPreviewChars,
    commandPreviewChars: policy.canonicalCommandPreviewChars,
    maxStringJsonBytes: null,
    maxKeyChars: policy.canonicalTextPreviewChars,
    maxKeyJsonBytes: null,
    maxDepth: policy.canonicalMaxDepth,
    maxArrayItems: policy.canonicalMaxArrayItems,
    maxObjectKeys: policy.canonicalMaxObjectKeys,
    preserveIdentityKeys: true,
    omitUnknownPayloadAtDepth1: false,
    rawMode: "compact",
  };
  yield normal;

  // Tighten both payloads together. Try preserving the raw envelope before
  // dropping it, then give the canonical payload its original budget again.
  const bounded = (
    chars: number,
    depth: number,
    items: number,
    keys: number,
  ): CompactionProfile => {
    const keyChars = chars >= 1024 ? chars : Math.min(chars, Math.max(16, chars / 2));
    return {
      textPreviewChars: Math.min(normal.textPreviewChars, chars),
      commandPreviewChars: Math.min(normal.commandPreviewChars, chars),
      maxStringJsonBytes: chars === 1024 ? 4096 : Math.max(8, 2 * chars),
      maxKeyChars: Math.min(normal.maxKeyChars, keyChars),
      maxKeyJsonBytes: Math.max(8, keyChars * 2),
      maxDepth: Math.min(normal.maxDepth, depth),
      maxArrayItems: Math.min(normal.maxArrayItems, items),
      maxObjectKeys: Math.min(normal.maxObjectKeys, keys),
      preserveIdentityKeys: false,
      omitUnknownPayloadAtDepth1: items === 0,
      rawMode: hasRaw && chars < 256 ? "omit-payload" : "compact",
    };
  };
  const aggressive = bounded(1024, 6, 16, 32);
  const small = bounded(256, 3, 4, 8);
  const short = bounded(64, 2, 1, 2);
  const minimal = bounded(1, 2, 0, 0);
  yield aggressive;
  yield bounded(512, 4, 8, 16);
  yield small;
  if (hasRaw) yield { ...small, rawMode: "omit-payload" };
  yield bounded(128, 2, 2, 4);
  yield short;
  yield bounded(32, 2, 0, 1);
  yield bounded(16, 2, 0, 0);
  yield minimal;

  if (hasRaw) {
    for (const profile of [normal, aggressive, small, short, bounded(32, 2, 0, 0), minimal]) {
      yield { ...profile, rawMode: "omit-raw" };
    }
  }
}

function withCompactionMetadata(
  event: ReturnType<typeof buildCompactedEvent>,
  originalEncodedBytes: number,
  sha256: string,
  stats: MutableCompactionStats,
) {
  return {
    ...event,
    compaction: {
      version: 1 as const,
      originalEncodedBytes,
      compactedEncodedBytes: 0,
      sha256,
      truncatedStrings: stats.truncatedStrings,
      omittedArrayItems: stats.omittedArrayItems,
      omittedObjectKeys: stats.omittedObjectKeys,
      depthOmissions: stats.depthOmissions,
    },
  };
}

function finalizeCompactedEvent(
  event: ReturnType<typeof buildCompactedEvent>,
  originalEncodedBytes: number,
  sha256: string,
  stats: MutableCompactionStats,
  maxBytes: number,
): { readonly event: ProviderRuntimeEvent; readonly compactedBytes: number } | null {
  const compacted = withCompactionMetadata(event, originalEncodedBytes, sha256, stats);
  let compactedBytes = utf8ByteLength(JSON.stringify(compacted));
  if (compactedBytes > maxBytes) return null;

  // The byte count is part of the encoded event, so changing it can change its
  // own decimal width. Converge on the exact serialized value instead of
  // reporting the pre-metadata estimate.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    compacted.compaction.compactedEncodedBytes = compactedBytes;
    const nextBytes = utf8ByteLength(JSON.stringify(compacted));
    if (nextBytes === compactedBytes) {
      const candidate: unknown = compacted;
      return compactedBytes <= maxBytes && isRuntimeEvent(candidate)
        ? { event: candidate, compactedBytes }
        : null;
    }
    compactedBytes = nextBytes;
    if (compactedBytes > maxBytes) return null;
  }
  return null;
}

export function compactProviderRuntimeEvent(
  original: ProviderRuntimeEvent,
  policy: ProviderPipelinePolicy = PROVIDER_PIPELINE_POLICY,
): CompactProviderRuntimeEventResult {
  const originalJson = JSON.stringify(original);
  const originalEncodedBytes = utf8ByteLength(originalJson);
  if (originalEncodedBytes <= policy.canonicalEventMaxBytes) {
    return {
      event: original,
      stats: {
        compacted: false,
        originalEncodedBytes,
        compactedEncodedBytes: originalEncodedBytes,
        sha256: null,
        truncatedStrings: 0,
        omittedArrayItems: 0,
        omittedObjectKeys: 0,
        depthOmissions: 0,
      },
    };
  }

  const sha256 = Crypto.createHash("sha256").update(originalJson, "utf8").digest("hex");
  const profiles = buildCompactionProfiles(policy, original.raw !== undefined);

  for (const profile of profiles) {
    const stats: MutableCompactionStats = {
      truncatedStrings: 0,
      omittedArrayItems: 0,
      omittedObjectKeys: 0,
      depthOmissions: 0,
    };
    const candidate = buildCompactedEvent(original, profile, stats);
    const finalized = finalizeCompactedEvent(
      candidate,
      originalEncodedBytes,
      sha256,
      stats,
      policy.canonicalEventMaxBytes,
    );
    if (finalized !== null) {
      return {
        event: finalized.event,
        stats: {
          compacted: true,
          originalEncodedBytes,
          compactedEncodedBytes: finalized.compactedBytes,
          sha256,
          ...stats,
        },
      };
    }
  }

  throw new RangeError(
    `provider runtime event cannot be compacted below ${policy.canonicalEventMaxBytes} bytes`,
  );
}
