/**
 * Provider-instance contracts.
 *
 * Splits the historical "provider kind" concept into two:
 *
 *   - `ProviderDriverKind` is the implementation kind selector (e.g. codex,
 *     claudeAgent, a fork's `ollama`, …). It picks which driver package
 *     handles the protocol, the probe, the adapter, and text generation.
 *
 *   - `ProviderInstanceId` is the routing key (a user-defined slug).
 *     Threads, sessions, runtime events, and persisted bindings reference
 *     instance ids — never driver kinds — so a user can configure multiple
 *     instances of the same driver (e.g. `codex_personal` + `codex_work`),
 *     each with independent driver-specific configuration.
 *
 * Forward/backward compatibility invariant
 * ----------------------------------------
 * `ProviderDriverKind` is intentionally an **open** branded slug, not a closed
 * literal union. The server hosts forks, ships in PRs that add drivers, and
 * users frequently roll between branches and forks. Any of those paths can
 * leave `ServerSettings`, persisted thread state, or session bindings
 * referencing a driver that the currently-running build does not know about.
 *
 * The rule: parsing any of those payloads must always succeed, and the
 * runtime is responsible for marking the unknown driver/instance as
 * "unavailable" rather than crashing. The set of built-in drivers the core
 * product registers in a given build is not part of the contract layer.
 * Driver availability is discovered through the runtime registry.
 *
 * Driver-specific configuration is similarly opaque at the contracts layer:
 * drivers live in (or will be extracted to) their own packages and own their
 * config schemas. The contracts package only knows the envelope.
 *
 * @module providerInstance
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { MaxConcurrentSubagents } from "./subagentLimits.ts";
import { CodexContextWindowOverride, CodexPostTurnPercent } from "./codexContextWindow.ts";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

const PROVIDER_SLUG_MAX_CHARS = 64;
/**
 * Slug pattern shared by driver kinds and instance ids — letters, digits,
 * dashes, underscores. The first character must be a letter so slugs remain
 * JS-identifier friendly when used as object keys, log fields, or telemetry
 * attributes. Mixed case is permitted so historical driver kinds (e.g.
 * `claudeAgent`) can be used verbatim during the migration and so external
 * fork authors retain reasonable freedom.
 */
const PROVIDER_SLUG_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const ENVIRONMENT_VARIABLE_NAME_MAX_CHARS = 128;
const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const slugSchema = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PROVIDER_SLUG_MAX_CHARS),
  Schema.isPattern(PROVIDER_SLUG_PATTERN),
);

/**
 * `ProviderDriverKind` — open branded slug naming a driver implementation.
 *
 * Constraints (validated at the schema layer):
 *   - starts with a letter
 *   - only letters, digits, `-`, `_` after the first char
 *   - 1..64 characters
 *
 * Notably **not** validated: that the driver is one we know how to load.
 * That check belongs to the runtime registry, which downgrades unknown
 * drivers gracefully (see module docs).
 */
export const ProviderDriverKind = slugSchema.pipe(Schema.brand("ProviderDriverKind"));
export type ProviderDriverKind = typeof ProviderDriverKind.Type;

const isProviderDriverKindValue = Schema.is(ProviderDriverKind);
export const isProviderDriverKind = (value: unknown): value is ProviderDriverKind =>
  isProviderDriverKindValue(value);

const RETIRED_PROVIDER_DRIVER_KIND_VALUES = new Set(["cursor"]);

/**
 * First-party drivers that this build intentionally no longer ships.
 *
 * `ProviderDriverKind` stays open so old settings and persisted threads can
 * still decode, but runtime/UI code should drop these retired built-ins instead
 * of surfacing them as user-configurable or unavailable provider cards.
 */
export const isRetiredProviderDriverKind = (value: unknown): value is ProviderDriverKind =>
  typeof value === "string" &&
  isProviderDriverKindValue(value) &&
  RETIRED_PROVIDER_DRIVER_KIND_VALUES.has(value);

/**
 * `ProviderInstanceId` — user-defined routing key for a configured provider
 * instance. Same slug rules as `ProviderDriverKind`; branded separately so the
 * type system cannot confuse the two.
 */
export const ProviderInstanceId = slugSchema.pipe(Schema.brand("ProviderInstanceId"));
export type ProviderInstanceId = typeof ProviderInstanceId.Type;

export const ProviderInstanceEnvironmentVariableName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(ENVIRONMENT_VARIABLE_NAME_MAX_CHARS),
  Schema.isPattern(ENVIRONMENT_VARIABLE_NAME_PATTERN),
);
export type ProviderInstanceEnvironmentVariableName =
  typeof ProviderInstanceEnvironmentVariableName.Type;

export const ProviderInstanceEnvironmentVariable = Schema.Struct({
  name: ProviderInstanceEnvironmentVariableName,
  value: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  sensitive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  valueRedacted: Schema.optionalKey(Schema.Boolean),
  // One-shot rename source for a saved sensitive variable; consumed on persist and never stored.
  previousName: Schema.optionalKey(ProviderInstanceEnvironmentVariableName),
});
export type ProviderInstanceEnvironmentVariable = typeof ProviderInstanceEnvironmentVariable.Type;

export const ProviderInstanceEnvironment = Schema.Array(ProviderInstanceEnvironmentVariable);
export type ProviderInstanceEnvironment = typeof ProviderInstanceEnvironment.Type;

/**
 * A single explicit option default for an instance (e.g. reasoning effort,
 * fast mode). Structurally identical to `ProviderOptionSelection` in
 * `model.ts` — duplicated here because `model.ts` imports this module, so
 * importing it back would create a cycle. Only the canonical array shape is
 * accepted: this field is new, so there is no legacy object form to tolerate.
 */
export const ProviderInstanceDefaultOption = Schema.Struct({
  id: TrimmedNonEmptyString,
  value: Schema.Union([TrimmedNonEmptyString, Schema.Boolean]),
});
export type ProviderInstanceDefaultOption = typeof ProviderInstanceDefaultOption.Type;

export const ProviderAccountGeneration = Schema.String.check(Schema.isUUID(4));

// Only accounts deliberately created for a plugin may be routed into its
// executable. A historical fork configuration with the same slug is inert.
export const PluginProviderAccount = Schema.Struct({
  pluginId: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/u)),
  protocol: Schema.Literal("acp"),
});
export type PluginProviderAccount = typeof PluginProviderAccount.Type;
export const isPluginProviderAccount = Schema.is(PluginProviderAccount);

/**
 * Envelope shape for a provider instance configuration in `ServerSettings`.
 *
 * `driver` is intentionally accepted as any well-formed slug (see module
 * docs). The driver-specific config payload is left as `Schema.Unknown`;
 * each driver registers its own decoder with the runtime registry, and
 * envelopes for unknown drivers are preserved verbatim so they round-trip
 * across version changes without data loss.
 *
 * `defaultModel` / `defaultModelOptions` are the user's explicit new-chat
 * defaults for this instance. Absent means "no explicit default" — the
 * composer falls back to its usual resolution (sticky selection, project
 * default, then the provider catalog default).
 */
export const ProviderInstanceConfig = Schema.Struct({
  driver: ProviderDriverKind,
  displayName: Schema.optional(TrimmedNonEmptyString),
  accentColor: Schema.optional(TrimmedNonEmptyString),
  environment: Schema.optionalKey(ProviderInstanceEnvironment),
  enabled: Schema.optionalKey(Schema.Boolean),
  // An omitted mode retains the account selection saved by older versions.
  nativeHomeMode: Schema.optionalKey(Schema.Literals(["private", "existing"])),
  // Server-assigned on account creation. Older accounts keep their original
  // directory and cache identity until removed.
  accountGeneration: Schema.optionalKey(ProviderAccountGeneration),
  // Debug never assumes that an arbitrary native provider supports relocating
  // auth/history. This opt-in is a deliberate sharing choice, not isolation
  // proof; it is ignored for Production's existing account behavior.
  debugStateSharing: Schema.optionalKey(Schema.Boolean),
  config: Schema.optionalKey(Schema.Unknown),
  defaultModel: Schema.optionalKey(TrimmedNonEmptyString),
  defaultModelOptions: Schema.optionalKey(Schema.Array(ProviderInstanceDefaultOption)),
  // Live fallback for chats without a driver-specific override. Saving this
  // remains lifecycle-neutral; materialization waits for a safe idle turn.
  defaultMaxConcurrentSubagents: Schema.optionalKey(MaxConcurrentSubagents),
  // Lifecycle-neutral live Codex account fallback. Never copied into chat
  // intent or runtime config; the exact selected account is resolved per send.
  defaultCodexContextWindowOverride: Schema.optionalKey(CodexContextWindowOverride),
  // Selection preference resolved on the next eligible turn, without
  // changing the identity or lifecycle of a running provider instance.
  defaultCodexPostTurnPercent: Schema.optionalKey(CodexPostTurnPercent),
});
export type ProviderInstanceConfig = typeof ProviderInstanceConfig.Type;

/**
 * Map shape for `ServerSettings.providerInstances`. Keyed by
 * `ProviderInstanceId`, values are envelopes the registry feeds to drivers.
 */
export const ProviderInstanceConfigMap = Schema.Record(ProviderInstanceId, ProviderInstanceConfig);
export type ProviderInstanceConfigMap = typeof ProviderInstanceConfigMap.Type;

/**
 * Construct the canonical `ProviderInstanceId` used as a back-compat default
 * for a built-in driver. The legacy single-instance-per-driver world used
 * the driver kind itself as the instance id; preserving that mapping keeps
 * existing persisted threads, bindings, and cache files routable across the
 * migration without rewriting their stored selection payloads.
 */
export const defaultInstanceIdForDriver = (driver: ProviderDriverKind): ProviderInstanceId =>
  ProviderInstanceId.make(driver);
