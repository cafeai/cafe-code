import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

export const ProviderOptionChoice = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  isDefault: Schema.optional(Schema.Boolean),
});
export type ProviderOptionChoice = typeof ProviderOptionChoice.Type;

const ProviderOptionDescriptorBase = {
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
} as const;

export const SelectProviderOptionDescriptor = Schema.Struct({
  ...ProviderOptionDescriptorBase,
  type: Schema.Literal("select"),
  options: Schema.Array(ProviderOptionChoice),
  currentValue: Schema.optional(TrimmedNonEmptyString),
  promptInjectedValues: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type SelectProviderOptionDescriptor = typeof SelectProviderOptionDescriptor.Type;

export const BooleanProviderOptionDescriptor = Schema.Struct({
  ...ProviderOptionDescriptorBase,
  type: Schema.Literal("boolean"),
  currentValue: Schema.optional(Schema.Boolean),
});
export type BooleanProviderOptionDescriptor = typeof BooleanProviderOptionDescriptor.Type;

export const ProviderOptionDescriptor = Schema.Union([
  SelectProviderOptionDescriptor,
  BooleanProviderOptionDescriptor,
]);
export type ProviderOptionDescriptor = typeof ProviderOptionDescriptor.Type;

export const ProviderOptionSelectionValue = Schema.Union([TrimmedNonEmptyString, Schema.Boolean]);
export type ProviderOptionSelectionValue = typeof ProviderOptionSelectionValue.Type;

export const ProviderOptionSelection = Schema.Struct({
  id: TrimmedNonEmptyString,
  value: ProviderOptionSelectionValue,
});
export type ProviderOptionSelection = typeof ProviderOptionSelection.Type;

/**
 * Legacy on-disk shape for provider option selections, kept readable by the
 * decoder so we can tolerate stored data written before the v3 array shape.
 *
 * Persisted historically as `{ effort: "max", fastMode: true, ... }` inside
 * `modelSelection.options`. Migration 026 rewrites stored rows to the
 * canonical array shape, but we still see the legacy form in:
 *   - `settings.json` files from older client builds,
 *   - SQLite databases that have not yet run migration 026,
 *   - any future regression that re-introduces the legacy shape.
 */
const LegacyProviderOptionSelectionsObject = Schema.Record(Schema.String, Schema.Unknown);

const ProviderOptionSelectionsFromLegacyObject = LegacyProviderOptionSelectionsObject.pipe(
  Schema.decodeTo(
    Schema.Array(ProviderOptionSelection),
    SchemaTransformation.transformOrFail({
      decode: (record) => Effect.succeed(coerceLegacyOptionsObjectToArray(record)),
      encode: (selections) => Effect.succeed(canonicalSelectionsToLegacyObject(selections)),
    }),
  ),
);

/**
 * Schema for the `options` field of every `ModelSelection` variant.
 *
 * Accepts both:
 *   - the canonical array shape `Array<{ id, value }>` (preferred), and
 *   - the legacy object shape `Record<string, string | boolean | …>` from
 *     pre-migration data.
 *
 * Always normalizes to the canonical array on decode and re-encodes as the
 * canonical array, so any legacy storage gets cleaned up the next time the
 * containing record is written back.
 */
export const ProviderOptionSelections = Schema.Union([
  Schema.Array(ProviderOptionSelection),
  ProviderOptionSelectionsFromLegacyObject,
]);
export type ProviderOptionSelections = typeof ProviderOptionSelections.Type;

function coerceLegacyOptionsObjectToArray(
  record: Record<string, unknown>,
): ReadonlyArray<ProviderOptionSelection> {
  const entries: Array<ProviderOptionSelection> = [];
  for (const [rawKey, rawValue] of Object.entries(record)) {
    const id = typeof rawKey === "string" ? rawKey.trim() : "";
    if (id.length === 0) continue;
    if (typeof rawValue === "string") {
      const trimmed = rawValue.trim();
      if (trimmed.length > 0) entries.push({ id, value: trimmed });
    } else if (typeof rawValue === "boolean") {
      entries.push({ id, value: rawValue });
    }
    // Drop anything else (numbers, null, nested objects/arrays) to match the
    // permissive normalization performed by migration 026.
  }
  return entries;
}

function canonicalSelectionsToLegacyObject(
  selections: ReadonlyArray<ProviderOptionSelection>,
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const { id, value } of selections) {
    out[id] = value;
  }
  return out;
}

export const ModelCapabilities = Schema.Struct({
  fileMimeTypes: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(100))).check(Schema.isMaxLength(128)),
  ),
  optionDescriptors: Schema.optional(Schema.Array(ProviderOptionDescriptor)),
  inputModalities: Schema.optional(Schema.Array(Schema.Literals(["text", "image"]))),
  supportsAutoMode: Schema.optional(Schema.Boolean),
});
export type ModelCapabilities = typeof ModelCapabilities.Type;

const CODEX_DRIVER_KIND = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const GROK_DRIVER_KIND = ProviderDriverKind.make("grok");
const OPENCODE_DRIVER_KIND = ProviderDriverKind.make("opencode");

// Cold-start / missing-selection fallback for Codex when neither user settings
// nor a live provider catalog has supplied a default model. Explicit persisted
// thread/project model slugs are retained.
export const DEFAULT_MODEL = "gpt-6.2-sol";
// Cafe's metadata helpers have their own defaults, independent of a chat's
// model/effort. Automatic titles and temporary worktree branch names use these
// when the corresponding helper preference is absent; explicit model and effort
// choices remain authoritative. Keep Settings reset and CLI fallback aligned.
export const DEFAULT_GIT_TEXT_GENERATION_MODEL = "gpt-6.1-sol";
export const DEFAULT_GIT_TEXT_GENERATION_REASONING_EFFORT = "medium";

export const DEFAULT_MODEL_BY_PROVIDER: Partial<Record<ProviderDriverKind, string>> = {
  [CODEX_DRIVER_KIND]: DEFAULT_MODEL,
  [CLAUDE_DRIVER_KIND]: "claude-sonnet-5",
  [GROK_DRIVER_KIND]: "grok-build",
  [OPENCODE_DRIVER_KIND]: "openai/gpt-5.4",
};

/** Per-provider text generation model defaults. */
export const DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER: Partial<
  Record<ProviderDriverKind, string>
> = {
  [CODEX_DRIVER_KIND]: DEFAULT_GIT_TEXT_GENERATION_MODEL,
  [CLAUDE_DRIVER_KIND]: "claude-haiku-4-5",
  [GROK_DRIVER_KIND]: "grok-build",
  [OPENCODE_DRIVER_KIND]: "openai/gpt-5.4-mini",
};

export const MODEL_SLUG_ALIASES_BY_PROVIDER: Partial<
  Record<ProviderDriverKind, Record<string, string>>
> = {
  [CODEX_DRIVER_KIND]: {
    // Versioned spellings select only the named model. Preserve saved
    // Astra/Sol selections and leave bare versions unassigned.
    "6.3-astra": "gpt-6.3-astra",
    "6.2-astra": "gpt-6.2-astra",
    "6.2-sol": "gpt-6.2-sol",
    "5.6": "gpt-5.6-sol",
    "gpt-5.6": "gpt-5.6-sol",
    "5.6-sol": "gpt-5.6-sol",
    "5.6-terra": "gpt-5.6-terra",
    "5.6-luna": "gpt-5.6-luna",
    "gpt-5-codex": "gpt-5.4",
    "5.4": "gpt-5.4",
    "5.3": "gpt-5.3-codex",
    "gpt-5.3": "gpt-5.3-codex",
    "5.3-spark": "gpt-5.3-codex-spark",
    "gpt-5.3-spark": "gpt-5.3-codex-spark",
  },
  [CLAUDE_DRIVER_KIND]: {
    // Claude Code 2.1.280 promotes its moving Opus alias to 5.5. Explicit
    // Opus 5 selections remain pinned; this is not a stored-thread migration.
    // https://code.claude.com/docs/en/model-config
    default: "claude-opus-5-5",
    opus: "claude-opus-5-5",
    "opus[1m]": "claude-opus-5-5",
    // Claude Code 2.1.354 moves its native Opus/Sonnet aliases to 5.6 on most
    // backends but not all (Enterprise keeps Opus 5.5 by default). Explicit 5.6
    // spellings never advance saved bare aliases; the version gate owns access.
    // https://code.claude.com/docs/en/model-config
    "opus-5.6": "claude-opus-5-6",
    "claude-opus-5.6": "claude-opus-5-6",
    "opus-5-6": "claude-opus-5-6",
    "opus5.6": "claude-opus-5-6",
    opus56: "claude-opus-5-6",
    opus_5_6: "claude-opus-5-6",
    "claude-opus-5-6[1m]": "claude-opus-5-6",
    "opus-5-6[1m]": "claude-opus-5-6",
    "opus-5.5": "claude-opus-5-5",
    "claude-opus-5.5": "claude-opus-5-5",
    "opus-5-5": "claude-opus-5-5",
    "opus5.5": "claude-opus-5-5",
    opus55: "claude-opus-5-5",
    opus_5_5: "claude-opus-5-5",
    "claude-opus-5-5[1m]": "claude-opus-5-5",
    "opus-5-5[1m]": "claude-opus-5-5",
    opus5: "claude-opus-5",
    "opus-5": "claude-opus-5",
    opus_5: "claude-opus-5",
    "claude-opus-5[1m]": "claude-opus-5",
    // Explicit version aliases never advance saved bare Fable selections.
    // Claude Code 2.1.321 qualifies the new row independently of this spelling.
    "fable-5.2": "claude-fable-5-2",
    "claude-fable-5.2": "claude-fable-5-2",
    "fable-5-2": "claude-fable-5-2",
    "fable5.2": "claude-fable-5-2",
    fable52: "claude-fable-5-2",
    fable_5_2: "claude-fable-5-2",
    "claude-fable-5-2[1m]": "claude-fable-5-2",
    "fable-5-2[1m]": "claude-fable-5-2",
    "fable-5.1": "claude-fable-5-1",
    "claude-fable-5.1": "claude-fable-5-1",
    "fable-5-1": "claude-fable-5-1",
    "fable5.1": "claude-fable-5-1",
    fable51: "claude-fable-5-1",
    fable_5_1: "claude-fable-5-1",
    "claude-fable-5-1[1m]": "claude-fable-5-1",
    "fable-5-1[1m]": "claude-fable-5-1",
    fable: "claude-fable-5",
    "fable-5": "claude-fable-5",
    fable5: "claude-fable-5",
    fable_5: "claude-fable-5",
    "claude-fable-5[1m]": "claude-fable-5",
    "fable[1m]": "claude-fable-5",
    "opus-4.8": "claude-opus-4-8",
    "claude-opus-4.8": "claude-opus-4-8",
    "opus-4.7": "claude-opus-4-7",
    "claude-opus-4.7": "claude-opus-4-7",
    "opus-4.6": "claude-opus-4-6",
    "claude-opus-4.6": "claude-opus-4-6",
    "claude-opus-4-6-20251117": "claude-opus-4-6",
    // Preserve Cafe's legacy Sonnet alias meaning for saved selections. Native
    // aliases vary by CLI version and backend, which this driver-wide schema
    // cannot qualify; Sonnet 5.5 therefore requires an explicit selection.
    // https://code.claude.com/docs/en/model-config#version-history
    sonnet: "claude-sonnet-5",
    "sonnet-5.6": "claude-sonnet-5-6",
    "claude-sonnet-5.6": "claude-sonnet-5-6",
    "sonnet-5-6": "claude-sonnet-5-6",
    "sonnet5.6": "claude-sonnet-5-6",
    sonnet56: "claude-sonnet-5-6",
    sonnet_5_6: "claude-sonnet-5-6",
    "claude-sonnet-5-6[1m]": "claude-sonnet-5-6",
    "sonnet-5-6[1m]": "claude-sonnet-5-6",
    "sonnet-5.5": "claude-sonnet-5-5",
    "claude-sonnet-5.5": "claude-sonnet-5-5",
    "sonnet-5-5": "claude-sonnet-5-5",
    "sonnet5.5": "claude-sonnet-5-5",
    sonnet55: "claude-sonnet-5-5",
    sonnet_5_5: "claude-sonnet-5-5",
    "claude-sonnet-5-5[1m]": "claude-sonnet-5-5",
    "sonnet-5-5[1m]": "claude-sonnet-5-5",
    "sonnet-5": "claude-sonnet-5",
    sonnet5: "claude-sonnet-5",
    "claude-sonnet-5[1m]": "claude-sonnet-5",
    "sonnet[1m]": "claude-sonnet-5",
    "sonnet-4.6": "claude-sonnet-4-6",
    "claude-sonnet-4.6": "claude-sonnet-4-6",
    "claude-sonnet-4-6-20251117": "claude-sonnet-4-6",
    haiku: "claude-haiku-4-5",
    // Explicit version aliases never advance the saved bare Haiku selection.
    // The provider's native-version/live-catalogue gates still own eligibility.
    "haiku-5.5": "claude-haiku-5-5",
    "claude-haiku-5.5": "claude-haiku-5-5",
    "haiku-5-5": "claude-haiku-5-5",
    "haiku5.5": "claude-haiku-5-5",
    haiku55: "claude-haiku-5-5",
    haiku_5_5: "claude-haiku-5-5",
    "haiku-4.5": "claude-haiku-4-5",
    "claude-haiku-4.5": "claude-haiku-4-5",
    "claude-haiku-4-5-20251001": "claude-haiku-4-5",
  },
};

// ── Provider display names ────────────────────────────────────────────

const GEMINI_DRIVER_KIND = ProviderDriverKind.make("gemini");
// Persisted driver and instance IDs remain "axiom" across the product rename.
export const ASTREAAI_DISPLAY_NAME = "AstreaAI";

export const PROVIDER_DISPLAY_NAMES: Partial<Record<ProviderDriverKind, string>> = {
  [CODEX_DRIVER_KIND]: "Codex",
  [CLAUDE_DRIVER_KIND]: "Claude",
  [GEMINI_DRIVER_KIND]: "Gemini",
  [ProviderDriverKind.make("muse")]: "Muse Code",
  [GROK_DRIVER_KIND]: "Grok Build",
  [OPENCODE_DRIVER_KIND]: "OpenCode",
  [ProviderDriverKind.make("axiom")]: ASTREAAI_DISPLAY_NAME,
};
