import type { HookCallback, HookCallbackMatcher, HookEvent } from "@anthropic-ai/claude-agent-sdk";
import {
  cafeSecretReference,
  hasCafeSecretReference,
  redactCafeSecretText,
} from "@cafecode/shared/cafeSecrets";
import type { ThreadSecretsStore } from "./store.ts";
import { secretRunnerInstructions, secretRunnerReminder } from "./instructions.ts";

const MAX_NODES = 100_000;
const MAX_DEPTH = 64;
const MAX_TEXT_UNITS = 2_097_152;
const MAX_IMAGE_BASE64_UNITS = 33_554_432;
const RASTER_IMAGE_MIME_PATTERN =
  /^image\/(?:png|jpeg|jpg|gif|webp|bmp|avif|tiff|x-icon|vnd\.microsoft\.icon)$/i;
const RASTER_IMAGE_DATA_URL_PATTERN =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|avif|tiff|x-icon|vnd\.microsoft\.icon);base64,/i;

function ownStringProperty(target: object, key: string): string | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  return descriptor && "value" in descriptor && typeof descriptor.value === "string"
    ? descriptor.value
    : undefined;
}

function ownBooleanProperty(target: object, key: string): boolean | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  return descriptor && "value" in descriptor && typeof descriptor.value === "boolean"
    ? descriptor.value
    : undefined;
}

function isRasterImageMime(value: string | undefined): boolean {
  return value !== undefined && RASTER_IMAGE_MIME_PATTERN.test(value.trim());
}

function isImageBase64Value(
  parent: object | undefined,
  key: string | undefined,
  value: string,
): boolean {
  if (RASTER_IMAGE_DATA_URL_PATTERN.test(value)) return true;
  if (!parent || Array.isArray(parent) || key === undefined) return false;
  if (key === "base64") {
    return (
      isRasterImageMime(ownStringProperty(parent, "type")) ||
      isRasterImageMime(ownStringProperty(parent, "mediaType")) ||
      isRasterImageMime(ownStringProperty(parent, "mimeType")) ||
      isRasterImageMime(ownStringProperty(parent, "media_type"))
    );
  }
  if (key === "data") {
    const parentType = ownStringProperty(parent, "type");
    if (parentType === "base64" || parentType === "image") {
      return (
        isRasterImageMime(ownStringProperty(parent, "media_type")) ||
        isRasterImageMime(ownStringProperty(parent, "mediaType")) ||
        isRasterImageMime(ownStringProperty(parent, "mimeType"))
      );
    }
  }
  if (key === "stdout" && ownBooleanProperty(parent, "isImage") === true) {
    return true;
  }
  return false;
}

function redactImageBase64Text(
  text: string,
  entries: ReadonlyArray<readonly [string, string]>,
  maxLength: number,
): string {
  let matched = false;
  for (const [, value] of entries) {
    if (value.length > 0 && text.includes(value)) {
      matched = true;
      break;
    }
  }
  if (!matched) return text;
  // Scan and redact the full image payload without applying the 1 MiB text
  // truncation limit, while still failing closed if redaction exceeds the
  // finite image budget.
  const references = [...text.matchAll(/\[CAFE_SECRET_[a-f0-9]{32}\]/g)];
  let result = "";
  const append = (part: string): void => {
    if (result.length + part.length > maxLength) {
      throw new Error("Cafe Secrets tool data exceeded its safe bound.");
    }
    result += part;
  };
  let offset = 0;
  while (offset < text.length) {
    let found: { index: number; id: string; value: string } | undefined;
    for (const [id, value] of entries) {
      if (value.length === 0) continue;
      let index = text.indexOf(value, offset);
      while (index >= 0) {
        const reference = references.find(
          (ref) => index < ref.index! + ref[0].length && index + value.length > ref.index!,
        );
        if (!reference) break;
        index = text.indexOf(value, reference.index! + reference[0].length);
      }
      if (
        index >= 0 &&
        (!found ||
          index < found.index ||
          (index === found.index && value.length > found.value.length))
      ) {
        found = { index, id, value };
      }
    }
    if (!found) {
      append(text.slice(offset));
      return result;
    }
    append(text.slice(offset, found.index));
    append(cafeSecretReference(found.id));
    offset = found.index + found.value.length;
  }
  return result;
}

export interface MapSecretStringContext {
  readonly isImageBase64: boolean;
  readonly remainingBudget: number;
}

/** JSON-only transformation preserves each native output schema. No stringify
 * substitution, prototype setters, getters or recursive secret expansion. */
export function mapSecretStrings(
  value: unknown,
  transform: (text: string, context: MapSecretStringContext) => string,
): unknown {
  let nodes = 0;
  let textUnits = 0;
  let imageBase64Units = 0;
  const visit = (
    input: unknown,
    depth: number,
    parent: object | undefined,
    key: string | undefined,
  ): unknown => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH)
      throw new Error("Cafe Secrets tool data exceeded its safe bound.");
    if (typeof input === "string") {
      const isImageBase64 = isImageBase64Value(parent, key, input);
      const limit = isImageBase64 ? MAX_IMAGE_BASE64_UNITS : MAX_TEXT_UNITS;
      const used = isImageBase64 ? imageBase64Units : textUnits;
      if (used + input.length > limit)
        throw new Error("Cafe Secrets tool data exceeded its safe bound.");
      const result = transform(input, { isImageBase64, remainingBudget: limit - used });
      const charged = Math.max(input.length, result.length);
      if (used + charged > limit)
        throw new Error("Cafe Secrets tool data exceeded its safe bound.");
      if (isImageBase64) {
        imageBase64Units += charged;
      } else {
        textUnits += charged;
      }
      return result;
    }
    if (
      input === null ||
      typeof input === "boolean" ||
      typeof input === "number" ||
      input === undefined
    )
      return input;
    if (typeof input !== "object") throw new Error("Cafe Secrets tool data is unavailable.");
    const prototype = Object.getPrototypeOf(input);
    if (!Array.isArray(input) && prototype !== Object.prototype && prototype !== null)
      throw new Error("Cafe Secrets tool data is unavailable.");
    const output: Record<string, unknown> | unknown[] = Array.isArray(input) ? [] : {};
    const descriptors = Object.getOwnPropertyDescriptors(input);
    for (const [entryKey, descriptor] of Object.entries(descriptors)) {
      if (Array.isArray(input) && entryKey === "length") continue;
      if (!("value" in descriptor)) throw new Error("Cafe Secrets tool data is unavailable.");
      Object.defineProperty(output, entryKey, {
        value: visit(descriptor.value, depth + 1, input, entryKey),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return output;
  };
  return visit(value, 0, undefined, undefined);
}

export function supportsClaudeSecretHooks(version: string | null | undefined): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version?.trim() ?? "");
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major! > 2 || (major === 2 && (minor! > 1 || (minor === 1 && patch! >= 321)));
}

export function makeClaudeSecretHooks(input: {
  readonly store: ThreadSecretsStore;
  readonly threadId: string;
  readonly nativeVersion: string | null | undefined;
  readonly runnerInvocation: string;
  readonly resuming?: boolean;
  readonly isCurrent: () => boolean;
  /** An unrepresentable result must close its exact query before it can be
   * submitted to a model, rather than return a replacement of an invalid shape. */
  readonly retire: () => Promise<void>;
}) {
  let retired = false;
  const seen = new Map<string, string>();
  const outputReplacement = supportsClaudeSecretHooks(input.nativeVersion);
  const current = () => !retired && input.isCurrent();
  // Fresh queries already have the helper in systemPrompt.append. A resume
  // can retain a retired invocation and SessionStart alone doesn't prove that
  // its context reached the model. Keep one independent first-submit refresh
  // across history changes, even on clients that omit SessionStart on resume.
  let promptRefresh: "full" | "reminder" | undefined = input.resuming ? "full" : undefined;
  const context: HookCallback = async (event, _id, options) => {
    if (
      (event.hook_event_name !== "SessionStart" && event.hook_event_name !== "UserPromptSubmit") ||
      !current() ||
      options.signal.aborted
    )
      return {};
    let guidance: "full" | "reminder";
    if (event.hook_event_name === "SessionStart") {
      if (event.source === "startup") return {};
      guidance = "full";
      promptRefresh = "reminder";
    } else {
      if (!promptRefresh && !hasCafeSecretReference(ownStringProperty(event, "prompt") ?? ""))
        return {};
      guidance = promptRefresh ?? "reminder";
      promptRefresh = undefined;
    }
    return {
      hookSpecificOutput: {
        hookEventName: event.hook_event_name,
        additionalContext:
          guidance === "full"
            ? secretRunnerInstructions(input.runnerInvocation)
            : secretRunnerReminder(input.runnerInvocation),
      },
    };
  };
  const remember = (values: ReadonlyMap<string, string>) => {
    for (const [id, value] of values) {
      if (!seen.has(value) && seen.size >= 128)
        throw new Error(
          "Cafe Secrets rotation limit reached for this query. Use the secret runner.",
        );
      seen.set(value, id);
    }
  };
  const redact = (value: unknown) => {
    if (seen.size === 0) return value;
    const entries = [...seen].map(([value, id]) => [id, value] as const);
    const minimum = Math.min(...entries.map(([, text]) => text.length));
    return mapSecretStrings(value, (text, { isImageBase64, remainingBudget }) => {
      if (text.length < minimum) return text;
      return isImageBase64
        ? redactImageBase64Text(text, entries, remainingBudget)
        : redactCafeSecretText(text, entries);
    });
  };
  const pre: HookCallback = async (event, _id, options) => {
    if (event.hook_event_name !== "PreToolUse") return {};
    let references = false;
    try {
      if (!current() || options.signal.aborted)
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: "This Cafe Secrets query has retired.",
          },
        };
      mapSecretStrings(event.tool_input, (text) => {
        references ||= hasCafeSecretReference(text);
        return text;
      });
      const command =
        event.tool_input && typeof event.tool_input === "object"
          ? Object.getOwnPropertyDescriptor(event.tool_input, "command")?.value
          : undefined;
      const runnerCall =
        (event.tool_name === "Bash" || event.tool_name === "PowerShell") &&
        typeof command === "string" &&
        command.startsWith(`${input.runnerInvocation} `);
      if (
        (event.tool_name === "Bash" || event.tool_name === "PowerShell") &&
        typeof command === "string" &&
        command.includes("bin.mjs") &&
        /\s--cafe-secret-exec\s/.test(command) &&
        !runnerCall
      )
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: `That Cafe Secrets runner is no longer current. Use this exact chat's helper: ${input.runnerInvocation} '<JSON request>'`,
          },
        };
      if (runnerCall && !outputReplacement) return {};
      if (!outputReplacement)
        return references
          ? {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: `Use this exact chat's Cafe Secrets helper: ${input.runnerInvocation} '<JSON request>'`,
              },
            }
          : {};
      const values = await input.store.snapshot(input.threadId);
      if (!current() || options.signal.aborted) throw new Error();
      remember(values);
      if (runnerCall) return {};
      if (!references) return {};
      // Delegation and other control tools pass opaque references as data.
      // Their native identities and permission/control semantics stay intact.
      if (
        !/^(Bash|PowerShell|Read|Write|Edit|Glob|Grep)$/.test(event.tool_name) &&
        !event.tool_name.startsWith("mcp__")
      )
        return {};
      // Keep the native tool's recorded arguments opaque as well as its model
      // output. The runner is the value-expansion boundary for both providers;
      // the hook never converts a reference into a native permission grant.
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `Use this exact chat's Cafe Secrets helper: ${input.runnerInvocation} '<JSON request>'. Use env/stdin, write_file, or read_file as appropriate.`,
        },
      };
    } catch {
      if (!references && current() && !options.signal.aborted) return {};
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason:
            "Cafe Secrets could not prepare this tool call. Use the chat's secret runner or restore the missing reference.",
        },
      };
    }
  };
  const post: HookCallback = async (event) => {
    if (event.hook_event_name !== "PostToolUse" || !outputReplacement || seen.size === 0) return {};
    if (
      !/^(Bash|PowerShell|Read|Write|Edit|Glob|Grep)$/.test(event.tool_name) &&
      !event.tool_name.startsWith("mcp__")
    )
      return {};
    try {
      return {
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          updatedToolOutput: redact(event.tool_response),
        },
      };
    } catch {
      retired = true;
      try {
        await input.retire();
      } catch {
        /* Keep native close errors opaque. The exact owner remains retired. */
      }
      throw new Error(
        "Cafe Secrets retired its query because a tool result could not be redacted safely.",
      );
    }
  };
  return {
    hooks: {
      SessionStart: [{ hooks: [context] }],
      UserPromptSubmit: [{ hooks: [context] }],
      PreToolUse: [{ hooks: [pre] }],
      PostToolUse: [{ hooks: [post] }],
    } satisfies Partial<Record<HookEvent, HookCallbackMatcher[]>>,
    retire: () => {
      retired = true;
    },
    hasValues: () => seen.size > 0,
    redact,
  };
}
