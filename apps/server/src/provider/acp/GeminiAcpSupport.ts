// Native opaque-object boundary: reject proxies before reflective inspection.
import { types } from "node:util";

import type {
  ModelSelection,
  ProviderOptionChoice,
  SelectProviderOptionDescriptor,
  ServerProviderModel,
} from "@cafecode/contracts";
import { containsCafeSecrets } from "@cafecode/shared/cafeSecrets";
import { redactProviderDiagnosticText } from "@cafecode/shared/providerDiagnostic";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type {
  InitializeResponse,
  PromptCapabilities,
  SessionConfigOption,
} from "effect-acp/schema";
import type { AcpSessionRuntime } from "./AcpSessionRuntime.ts";

type SelectOption = Extract<SessionConfigOption, { readonly type: "select" }>;
type ConfigOptions = ReadonlyArray<SessionConfigOption>;
type SelectionRuntime = Pick<AcpSessionRuntime["Service"], "getConfigOptions" | "setConfigOption">;

const REASONING_OPTION_ID = "reasoningEffort";
const MAX_CONFIG_OPTIONS = 128;
const MAX_CHOICES = 256;
const MAX_TIER_LABEL_LENGTH = 96;
const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}]/u;
const MAX_APPROVAL_DETAIL_LENGTH = 4096;
const COMMAND_FIELDS = ["CommandLine", "command", "commandLine", "command_line"];
const SPLIT_COMMAND_FIELDS = ["executable", "args", "argv", "arguments", "Arguments"];

/**
 * An execute approval needs the original command, not a work-log summary.
 * The shared activity parser trims strings, joins argv and can fall back to
 * a backtick span in the title. None of those transformations are reversible.
 * Read only the known native fields, never metadata, a title or the raw object.
 */
export function geminiExecuteApprovalDetail(rawInput: unknown): string | undefined {
  if (!isPlainRecord(rawInput)) return undefined;
  if (SPLIT_COMMAND_FIELDS.some((key) => Object.hasOwn(rawInput, key))) return undefined;
  let command: string | undefined;
  for (const key of COMMAND_FIELDS) {
    const field = Object.getOwnPropertyDescriptor(rawInput, key);
    if (!field) continue;
    // Reject competing aliases, accessors and argument arrays even if an
    // earlier field looks usable. Only a single complete command is qualified.
    if (command !== undefined || !("value" in field) || typeof field.value !== "string") {
      return undefined;
    }
    command = field.value;
  }
  return geminiApprovalDetail(command);
}

/**
 * Cafe presents ACP permissions itself, outside the CLI's approval dialog.
 * Preserve ordinary command text (including Windows paths), but quote details
 * containing invisible formatting or control characters as a JSON string. Also
 * quote a leading double quote so literal escape sequences stay distinguishable
 * from encoded actions. Never truncate what the user is being asked to approve.
 */
export function geminiApprovalDetail(detail: string | undefined): string | undefined {
  if (!detail || detail.length > MAX_APPROVAL_DETAIL_LENGTH || !detail.trim()) return undefined;
  // Withhold sensitive actions instead of approving an incomplete redacted
  // command. Never resolve a Cafe Secrets reference to inspect its value.
  if (containsCafeSecrets(detail) || redactProviderDiagnosticText(detail) !== detail)
    return undefined;
  if (
    detail === detail.trim() &&
    !/^"|[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\uFFFD]/u.test(detail)
  )
    return detail;
  // JSON already escapes C0 controls and unpaired surrogates. Encode the
  // remaining characters by UTF-16 unit so astral format marks round-trip too.
  const quoted = JSON.stringify(detail).replace(
    /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\uFFFD]/gu,
    (mark) =>
      mark
        .split("")
        .map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
        .join(""),
  );
  return quoted.length <= MAX_APPROVAL_DETAIL_LENGTH ? quoted : undefined;
}

// Only locally sourced selection failures may be rendered in the user’s
// chat. Native JSON-RPC errors use the shared content-free ACP mapping.
export class GeminiAcpSelectionError extends Data.TaggedError("GeminiAcpSelectionError")<{
  readonly issue: string;
}> {}

function validId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 256 &&
    value === value.trim() &&
    !CONTROL_CHARACTERS.test(value)
  );
}

function displayText(value: string | null | undefined): string | undefined {
  const text = value?.trim();
  return text && text.length <= 512 && !CONTROL_CHARACTERS.test(text) ? text : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || types.isProxy(value) || Array.isArray(value))
    return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ownDataProperty(value: unknown, key: string): unknown {
  if (!isPlainRecord(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

/**
 * Antigravity CLI advertises custom system-prompt append support through
 * `agentCapabilities._meta.antigravity.systemPrompt.append === true`.
 * Inspect only own data properties so getters/prototypes cannot forge support.
 */
export function supportsGeminiSystemPromptAppend(initializeResult: InitializeResponse): boolean {
  const meta = initializeResult.agentCapabilities?._meta;
  const antigravity = ownDataProperty(meta, "antigravity");
  const systemPrompt = ownDataProperty(antigravity, "systemPrompt");
  return ownDataProperty(systemPrompt, "append") === true;
}

export function readGeminiAcpTierLabel(
  sessionSetupResult:
    | { readonly _meta?: { readonly [x: string]: unknown } | null }
    | null
    | undefined,
): string | undefined {
  const meta = ownDataProperty(sessionSetupResult, "_meta");
  const antigravity = ownDataProperty(meta, "antigravity");
  const tier = ownDataProperty(antigravity, "tier");
  const rawName = ownDataProperty(tier, "name");
  if (typeof rawName !== "string") return undefined;
  const name = rawName.trim();
  return name.length > 0 && name.length <= MAX_TIER_LABEL_LENGTH && !CONTROL_CHARACTERS.test(name)
    ? name
    : undefined;
}

function findSelector(
  options: ConfigOptions,
  category: "model" | "thought_level",
  canonicalId: "model" | "thinking_level",
): SelectOption | undefined {
  if (options.length > MAX_CONFIG_OPTIONS) return undefined;
  const candidates = options.filter(
    (option): option is SelectOption =>
      option.type === "select" &&
      // Category is optional in ACP. Accept the standard thought_level ID
      // alongside the older thinking_level spelling only when uncategorized.
      (option.category === category ||
        (option.category == null && (option.id === canonicalId || option.id === category))),
  );
  const selected = candidates[0];
  if (
    candidates.length !== 1 ||
    !selected ||
    !validId(selected.id) ||
    options.filter((option) => option.id.trim() === selected.id).length !== 1
  ) {
    return undefined;
  }
  return selected;
}

function selectorChoices(option: SelectOption): ReadonlyArray<ProviderOptionChoice> {
  if (option.options.length > MAX_CHOICES) return [];
  const choices: ProviderOptionChoice[] = [];
  const seen = new Set<string>();
  let count = 0;
  for (const entry of option.options) {
    for (const choice of "value" in entry ? [entry] : entry.options) {
      if (++count > MAX_CHOICES) return [];
      if (!validId(choice.value)) continue;
      if (seen.has(choice.value)) return [];
      seen.add(choice.value);
      const description = displayText(choice.description);
      choices.push({
        id: choice.value,
        label: displayText(choice.name) ?? choice.value,
        ...(description !== undefined ? { description } : {}),
      });
    }
  }
  return choices;
}

function activeValue(option: SelectOption | undefined): string | undefined {
  return option && selectorChoices(option).some((choice) => choice.id === option.currentValue)
    ? option.currentValue
    : undefined;
}

export function readGeminiAcpSelection(options: ConfigOptions): {
  readonly model?: string;
  readonly reasoningEffort?: string;
} {
  const model = activeValue(findSelector(options, "model", "model"));
  if (model === undefined) return {};
  const reasoningEffort = activeValue(findSelector(options, "thought_level", "thinking_level"));
  return { model, ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) };
}

// A settings acknowledgement is only a snapshot. Recheck the active model
// and its negotiated effort on the exact options held for this prompt. A
// model without an effort selector can still use the native default.
export function matchesGeminiAcpSelection(
  options: ConfigOptions,
  expected: { readonly model: string; readonly reasoningEffort?: string | undefined },
): boolean {
  const current = readGeminiAcpSelection(options);
  return (
    current.model === expected.model &&
    (expected.reasoningEffort === undefined || current.reasoningEffort === expected.reasoningEffort)
  );
}

const STANDARD_EFFORTS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
] as const;

// These catalogue previews apply only to models already advertised by ACP
// whose active selectors are not observable. No default is marked:
// the composer submits marked defaults, and native openings choose their own.
// https://antigravity.google/docs/models
// https://aistudio.google.com/docs/thinking#thinking-levels
function documentedEfforts(model: string): ReadonlyArray<ProviderOptionChoice> {
  switch (model) {
    case "gemini-4-neon":
    case "gemini-4-hydrogen":
    // https://antigravity.google/blog/gemini-helium-in-google-antigravity/
    case "gemini-helium":
      return [...STANDARD_EFFORTS, { id: "xhigh", label: "Extra" }];
    case "gemini-4-carbon":
    case "gemini-4-argon":
    case "gemini-3.8-flash":
    // Antigravity exposes these Claude models under their base IDs in ACP.
    // Offer the standard tiers confirmed by its consumer CLI. Any additional
    // tiers or restrictions come from the selected model's own live selector.
    case "claude-opus-5-5":
    case "claude-sonnet-5-5":
      return STANDARD_EFFORTS;
    default:
      return [];
  }
}

export function buildGeminiAcpModels(
  options: ConfigOptions,
  promptCapabilities?: PromptCapabilities | null,
): ReadonlyArray<ServerProviderModel> {
  const model = findSelector(options, "model", "model");
  if (!model) return [];
  const thinking = findSelector(options, "thought_level", "thinking_level");
  const selected = activeValue(model);
  const currentEffort = activeValue(thinking);
  const liveEfforts = thinking ? selectorChoices(thinking) : [];
  return selectorChoices(model).map((choice) => {
    // The negotiated thought selector belongs to only the active model.
    // In particular, an empty native selector must not become a static menu.
    const current = choice.id === selected;
    const efforts = current ? liveEfforts : documentedEfforts(choice.id);
    const descriptor: SelectProviderOptionDescriptor = {
      type: "select",
      id: REASONING_OPTION_ID,
      label: current ? (displayText(thinking?.name) ?? "Thinking") : "Thinking",
      options: efforts,
      ...(current && currentEffort !== undefined ? { currentValue: currentEffort } : {}),
    };
    return {
      slug: choice.id,
      name: choice.label,
      isCustom: false,
      capabilities: {
        inputModalities: promptCapabilities?.image === true ? ["text", "image"] : ["text"],
        optionDescriptors: efforts.length > 0 ? [descriptor] : [],
      },
    };
  });
}

export const applyGeminiAcpSelection = (
  runtime: SelectionRuntime,
  selection?: Pick<ModelSelection, "model" | "options">,
) =>
  Effect.gen(function* () {
    const selections = selection?.options ?? [];
    const effort = selections[0];
    if (
      selections.length > 1 ||
      (effort && (effort.id !== REASONING_OPTION_ID || typeof effort.value !== "string"))
    ) {
      return yield* new GeminiAcpSelectionError({
        issue: "Invalid Antigravity thinking selection.",
      });
    }

    let options = yield* runtime.getConfigOptions;
    const modelOption = findSelector(options, "model", "model");
    const observed = activeValue(modelOption);
    const model = selection?.model ?? observed;
    if (
      !modelOption ||
      model === undefined ||
      !selectorChoices(modelOption).some((choice) => choice.id === model)
    ) {
      return yield* new GeminiAcpSelectionError({
        issue: "The requested model is not advertised by this Antigravity session.",
      });
    }
    if (observed !== model) {
      const acknowledgement = yield* runtime.setConfigOption(modelOption.id, model);
      if (readGeminiAcpSelection(acknowledgement.configOptions).model !== model) {
        return yield* new GeminiAcpSelectionError({
          issue: "Antigravity did not confirm the requested model.",
        });
      }
      options = yield* runtime.getConfigOptions;
      if (readGeminiAcpSelection(options).model !== model) {
        return yield* new GeminiAcpSelectionError({
          issue: "The active Antigravity model changed.",
        });
      }
    }

    // Validate against the new model's negotiated options, even if a catalogue
    // preview offered more choices. Never send a guessed thinking value.
    const thinking = findSelector(options, "thought_level", "thinking_level");
    const thinkingValue = activeValue(thinking);
    if (!effort) {
      return { model, ...(thinkingValue !== undefined ? { reasoningEffort: thinkingValue } : {}) };
    }
    const value = effort.value;
    if (
      !thinking ||
      typeof value !== "string" ||
      !selectorChoices(thinking).some((choice) => choice.id === value)
    ) {
      return yield* new GeminiAcpSelectionError({
        issue: "The requested thinking level is not advertised for the active Antigravity model.",
      });
    }
    if (thinkingValue !== value) {
      const acknowledgement = yield* runtime.setConfigOption(thinking.id, value);
      const confirmed = readGeminiAcpSelection(acknowledgement.configOptions);
      const active = readGeminiAcpSelection(yield* runtime.getConfigOptions);
      if (
        confirmed.model !== model ||
        confirmed.reasoningEffort !== value ||
        active.model !== model ||
        active.reasoningEffort !== value
      ) {
        return yield* new GeminiAcpSelectionError({
          issue: "Antigravity did not confirm the requested thinking level.",
        });
      }
    }
    return { model, reasoningEffort: value };
  });
