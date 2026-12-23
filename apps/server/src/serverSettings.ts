/**
 * ServerSettings - Server-authoritative settings service.
 *
 * Owns persistence, validation, and change notification of settings that affect
 * server-side behavior (binary paths, streaming mode, env mode, custom models,
 * text generation model selection).
 *
 * Follows the same pattern as `keybindings.ts`: JSON file + Cache + PubSub +
 * Semaphore + FileSystem.watch for concurrency and external edit detection.
 *
 * @module ServerSettings
 */
import {
  DEFAULT_GIT_TEXT_GENERATION_MODEL,
  DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  DEFAULT_GIT_TEXT_GENERATION_REASONING_EFFORT,
  DEFAULT_SERVER_SETTINGS,
  CLAUDE_MAX_OUTPUT_TOKENS,
  ClaudeMaxOutputTokens,
  defaultInstanceIdForDriver,
  isProviderDriverKind,
  isRetiredProviderDriverKind,
  type ModelSelection,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
} from "@cafecode/contracts";
import * as Cache from "effect/Cache";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Equal from "effect/Equal";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Scope from "effect/Scope";
import * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import * as Cause from "effect/Cause";
import * as Semaphore from "effect/Semaphore";
import { writeFileStringAtomically } from "./atomicWrite.ts";
import { ServerConfig } from "./config.ts";
import { type DeepPartial, deepMerge } from "@cafecode/shared/Struct";
import { fromJsonStringPretty, fromLenientJson } from "@cafecode/shared/schemaJson";
import {
  applyServerSettingsPatch,
  isSharedMuseAccount,
  supportsPrivateProviderHome,
} from "@cafecode/shared/serverSettings";
import { ServerSecretStoreLive } from "./auth/Layers/ServerSecretStore.ts";
import { ServerSecretStore } from "./auth/Services/ServerSecretStore.ts";
import { applyDebugProviderSettingsDefaults } from "./provider/debugProviderProfile.ts";
import { MUSE_SHARED_LOGIN_CONFLICT } from "./provider/muse/profile.ts";

const encodeServerSettings = Schema.encodeEffect(ServerSettings);
const encodeServerSettingsJson = Schema.encodeUnknownEffect(fromJsonStringPretty(ServerSettings));
const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const isClaudeMaxOutputTokens = Schema.is(ClaudeMaxOutputTokens);

function resolveProviderHomeMode(
  id: string,
  entry: ProviderInstanceConfig,
  previous: ProviderInstanceConfig | undefined,
): ProviderInstanceConfig["nativeHomeMode"] {
  if (entry.nativeHomeMode !== undefined || !supportsPrivateProviderHome(entry.driver)) {
    return entry.nativeHomeMode;
  }
  // A whole-map edit from an older client must preserve the saved selection,
  // including a legacy account with no explicit mode.
  if (previous?.driver === entry.driver) return previous.nativeHomeMode;
  // Neither driver accepts a custom homePath. A leftover field from another
  // driver cannot select the terminal login for a new account.
  if (entry.driver === "gemini" || entry.driver === "muse") return "private";
  const legacySlot =
    (entry.driver === "claudeAgent" || entry.driver === "grok") &&
    id === defaultInstanceIdForDriver(entry.driver);
  const explicitHome =
    typeof entry.config === "object" &&
    entry.config !== null &&
    "homePath" in entry.config &&
    typeof entry.config.homePath === "string" &&
    entry.config.homePath.trim().length > 0;
  return legacySlot || explicitHome ? undefined : "private";
}

function reconcileProviderAccounts(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  if (patch.providerInstances === undefined) return patch;
  const entries = Object.entries(patch.providerInstances).map(([id, proposed]) => {
    // Slugs can be reused after deletion. Only the current server-side entry
    // can retain a home, even if a client echoes an entire deleted envelope.
    const { accountGeneration: _ignored, ...entry } = proposed;
    const instanceId = ProviderInstanceId.make(id);
    const previous = current.providerInstances[instanceId];
    const nativeHomeMode = resolveProviderHomeMode(id, entry, previous);
    // Materializing a permanent built-in card from its defaults is an edit.
    // Gemini and Muse have no such card, even for an ID matching the driver.
    const builtIn =
      (id === defaultInstanceIdForDriver(entry.driver) &&
        Object.hasOwn(DEFAULT_SERVER_SETTINGS.providers, entry.driver)) ||
      DEFAULT_SERVER_SETTINGS.providerInstances[instanceId]?.driver === entry.driver;
    // No pre-generation private Muse homes existed. Repair an incomplete
    // private envelope on save without ever adopting an unversioned login.
    const enteringPrivateHome =
      nativeHomeMode === "private" &&
      (previous?.nativeHomeMode !== "private" ||
        (entry.driver === "muse" && !previous.accountGeneration));
    const leavingPrivateMuseHome =
      entry.driver === "muse" &&
      nativeHomeMode === "existing" &&
      previous?.nativeHomeMode === "private";
    const newAccount = previous?.driver !== entry.driver && !builtIn;
    const accountGeneration =
      newAccount || enteringPrivateHome || leavingPrivateMuseHome
        ? globalThis.crypto.randomUUID()
        : previous?.driver === entry.driver
          ? previous.accountGeneration
          : undefined;
    return [
      id,
      {
        ...entry,
        ...(nativeHomeMode ? { nativeHomeMode } : {}),
        ...(accountGeneration ? { accountGeneration } : {}),
      },
    ] as const;
  });
  return { ...patch, providerInstances: Object.fromEntries(entries) };
}

// Check the reconciled selections under the writer lock. Unrelated edits
// must still work when an older settings file already contains duplicates.
function addsDuplicateMuseLogin(current: ServerSettings, next: ServerSettings): boolean {
  const shared = Object.entries(next.providerInstances).filter(([, entry]) =>
    isSharedMuseAccount(entry),
  );
  return (
    shared.length > 1 &&
    shared.some(([id]) => {
      const previous = current.providerInstances[ProviderInstanceId.make(id)];
      return !previous || !isSharedMuseAccount(previous);
    })
  );
}

/**
 * Keep the open driver-config envelope intact while enforcing the one typed
 * Claude chat budget at settings read/write boundaries. The registry remains
 * responsible for every other driver-owned setting and unknown-driver payload.
 * Reject before secret persistence or settings publication, with a fixed error
 * that cannot echo a malformed value or the surrounding credential-bearing
 * instance config.
 */
const validateClaudeOutputCaps = (
  settings: ServerSettings,
  settingsPath = "<memory>",
): Effect.Effect<ServerSettings, ServerSettingsError> => {
  const legacyCap = settings.providers.claudeAgent.maxOutputTokens;
  const invalidInstanceCap = Object.values(settings.providerInstances).some((instance) => {
    if (
      instance.driver !== "claudeAgent" ||
      instance.config === null ||
      typeof instance.config !== "object"
    ) {
      return false;
    }
    const config = instance.config as Record<string, unknown>;
    return config.maxOutputTokens !== undefined && !isClaudeMaxOutputTokens(config.maxOutputTokens);
  });
  if ((legacyCap !== undefined && !isClaudeMaxOutputTokens(legacyCap)) || invalidInstanceCap) {
    return Effect.fail(
      new ServerSettingsError({
        settingsPath,
        detail: `Claude maximum response tokens must be an integer between 1 and ${CLAUDE_MAX_OUTPUT_TOKENS}.`,
      }),
    );
  }
  return Effect.succeed(settings);
};

const normalizeServerSettings = (
  settings: ServerSettings,
): Effect.Effect<ServerSettings, ServerSettingsError> =>
  validateClaudeOutputCaps(settings).pipe(
    Effect.flatMap((validated) =>
      encodeServerSettings(validated).pipe(
        Effect.flatMap(decodeServerSettings),
        Effect.mapError(
          (cause) =>
            new ServerSettingsError({
              settingsPath: "<memory>",
              detail: `failed to normalize server settings: ${SchemaIssue.makeFormatterDefault()(cause.issue)}`,
              cause,
            }),
        ),
      ),
    ),
  );

function providerEnvironmentSecretName(input: {
  readonly instanceId: string;
  readonly name: string;
}): string {
  return `provider-env-${Buffer.from(input.instanceId, "utf8").toString("base64url")}-${Buffer.from(input.name, "utf8").toString("base64url")}`;
}

const OPENCODE_DRIVER_KIND = ProviderDriverKind.make("opencode");
const OPENCODE_SERVER_PASSWORD_FIELD = "serverPassword";
const OPENCODE_SERVER_PASSWORD_REDACTED_FIELD = "serverPasswordRedacted";

function providerConfigSecretName(input: {
  readonly instanceId: string;
  readonly field: string;
}): string {
  return `provider-config-${Buffer.from(input.instanceId, "utf8").toString("base64url")}-${Buffer.from(input.field, "utf8").toString("base64url")}`;
}

function legacyProviderConfigSecretName(input: {
  readonly driver: string;
  readonly field: string;
}): string {
  return `legacy-provider-config-${Buffer.from(input.driver, "utf8").toString("base64url")}-${Buffer.from(input.field, "utf8").toString("base64url")}`;
}

function asConfigRecord(config: unknown): Record<string, unknown> {
  return config !== null && typeof config === "object"
    ? { ...(config as Record<string, unknown>) }
    : {};
}

function redactOpenCodeConfig(config: unknown): unknown {
  const record = asConfigRecord(config);
  const password = record[OPENCODE_SERVER_PASSWORD_FIELD];
  const alreadyRedacted = record[OPENCODE_SERVER_PASSWORD_REDACTED_FIELD] === true;
  if ((typeof password !== "string" || password.length === 0) && !alreadyRedacted) {
    return config;
  }
  return {
    ...record,
    [OPENCODE_SERVER_PASSWORD_FIELD]: "",
    [OPENCODE_SERVER_PASSWORD_REDACTED_FIELD]: true,
  };
}

function duplicateNames(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): ReadonlySet<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of environment) {
    (seen.has(name) ? duplicates : seen).add(name);
  }
  return duplicates;
}

function redactProviderEnvironmentVariable(
  variable: ProviderInstanceEnvironmentVariable,
): ProviderInstanceEnvironmentVariable {
  const { previousName: _previousName, valueRedacted: _valueRedacted, ...base } = variable;
  if (!base.sensitive) {
    return base;
  }
  return {
    ...base,
    value: "",
    ...(base.value.length > 0 || variable.valueRedacted ? { valueRedacted: true } : {}),
  };
}

export function redactServerSettingsForClient(settings: ServerSettings): ServerSettings {
  const providerInstances = Object.fromEntries(
    Object.entries(settings.providerInstances).map(([instanceId, instance]) => [
      instanceId,
      {
        ...instance,
        ...(instance.environment
          ? { environment: instance.environment.map(redactProviderEnvironmentVariable) }
          : {}),
        ...(instance.driver === OPENCODE_DRIVER_KIND
          ? { config: redactOpenCodeConfig(instance.config) }
          : {}),
      },
    ]),
  );
  return {
    ...settings,
    providers: {
      ...settings.providers,
      opencode: redactOpenCodeConfig(
        settings.providers.opencode,
      ) as ServerSettings["providers"]["opencode"],
    },
    providerInstances,
  };
}

export interface ServerSettingsShape {
  /** Start the settings runtime and attach file watching. */
  readonly start: Effect.Effect<void, ServerSettingsError>;

  /** Await settings runtime readiness. */
  readonly ready: Effect.Effect<void, ServerSettingsError>;

  /** Read the current settings. */
  readonly getSettings: Effect.Effect<ServerSettings, ServerSettingsError>;

  /** Patch settings and persist. Returns the new full settings object. */
  readonly updateSettings: (
    patch: ServerSettingsPatch,
  ) => Effect.Effect<ServerSettings, ServerSettingsError>;

  /** Prepare a patch from the latest materialized settings while holding the
   * same writer as ordinary UI updates. Callers must not perform native work
   * here; this prevents stale read/edit/write snapshots from losing changes. */
  readonly updateSettingsWith: <E, R>(
    prepare: (current: ServerSettings) => Effect.Effect<ServerSettingsPatch, E, R>,
  ) => Effect.Effect<ServerSettings, ServerSettingsError | E, R>;

  /** Stream of settings change events. */
  readonly streamChanges: Stream.Stream<ServerSettings>;
}

export class ServerSettingsService extends Context.Service<
  ServerSettingsService,
  ServerSettingsShape
>()("cafecode/serverSettings/ServerSettingsService") {
  static readonly layerTest = (overrides: DeepPartial<ServerSettings> = {}) =>
    Layer.effect(
      ServerSettingsService,
      Effect.gen(function* () {
        const merged = deepMerge(DEFAULT_SERVER_SETTINGS, overrides);
        const initialSettings = yield* normalizeServerSettings(
          stripRetiredProviderInstances(merged),
        );
        const currentSettingsRef = yield* Ref.make<ServerSettings>(initialSettings);
        const writer = yield* Semaphore.make(1);
        const updateSettingsWith: ServerSettingsShape["updateSettingsWith"] = (prepare) =>
          writer.withPermits(1)(
            Ref.get(currentSettingsRef).pipe(
              Effect.flatMap((currentSettings) =>
                prepare(currentSettings).pipe(
                  Effect.map((patch) => applyServerSettingsPatch(currentSettings, patch)),
                ),
              ),
              Effect.map(stripRetiredProviderInstances),
              Effect.flatMap(normalizeServerSettings),
              Effect.tap((nextSettings) => Ref.set(currentSettingsRef, nextSettings)),
            ),
          );

        return {
          start: Effect.void,
          ready: Effect.void,
          getSettings: Ref.get(currentSettingsRef),
          updateSettings: (patch) => updateSettingsWith(() => Effect.succeed(patch)),
          updateSettingsWith,
          streamChanges: Stream.empty,
        } satisfies ServerSettingsShape;
      }),
    );
}

const ServerSettingsJson = fromLenientJson(ServerSettings);
const decodeServerSettingsJsonExit = Schema.decodeUnknownExit(ServerSettingsJson);
const decodeRawSettingsJsonExit = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown));
const decodeServerSettingsValueExit = Schema.decodeUnknownExit(ServerSettings);

type LegacyProviderSettings = ServerSettings["providers"][keyof ServerSettings["providers"]];

const getLegacyProviderSettings = (
  settings: ServerSettings,
  provider: ProviderDriverKind,
): LegacyProviderSettings | undefined =>
  (settings.providers as Record<string, LegacyProviderSettings | undefined>)[provider];

function stripRetiredProviderInstances(settings: ServerSettings): ServerSettings {
  const providerInstances = Object.fromEntries(
    Object.entries(settings.providerInstances).filter(
      ([, instance]) => !isRetiredProviderDriverKind(instance.driver),
    ),
  ) as ServerSettings["providerInstances"];

  if (Object.keys(providerInstances).length === Object.keys(settings.providerInstances).length) {
    return settings;
  }

  return {
    ...settings,
    providerInstances,
  };
}

/**
 * Ensure the `textGenerationModelSelection` points to an enabled provider.
 * If the selected provider is disabled, fall back to the first enabled
 * provider with its default model.  This is applied at read-time so the
 * persisted preference is preserved for when a provider is re-enabled.
 */
function resolveTextGenerationProvider(settings: ServerSettings): ServerSettings {
  const selection = settings.textGenerationModelSelection;
  const instanceConfig = settings.providerInstances[selection.instanceId];
  if (instanceConfig !== undefined) {
    return (instanceConfig.enabled ?? true) && !isRetiredProviderDriverKind(instanceConfig.driver)
      ? settings
      : fallbackTextGenerationProvider(settings);
  }

  if (
    isProviderDriverKind(selection.instanceId) &&
    !isRetiredProviderDriverKind(selection.instanceId) &&
    getLegacyProviderSettings(settings, selection.instanceId)?.enabled
  ) {
    return settings;
  }

  return fallbackTextGenerationProvider(settings);
}

function fallbackTextGenerationProvider(settings: ServerSettings): ServerSettings {
  const fallbackEntry = Object.entries(settings.providers).find(
    ([provider, config]) => config.enabled && !isRetiredProviderDriverKind(provider),
  );
  const fallback = fallbackEntry ? ProviderDriverKind.make(fallbackEntry[0]) : undefined;
  if (!fallback) {
    return settings;
  }

  return {
    ...settings,
    textGenerationModelSelection: {
      instanceId: ProviderInstanceId.make(fallback),
      model:
        DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER[fallback] ??
        DEFAULT_GIT_TEXT_GENERATION_MODEL,
      // Only Codex's helper effort is configured by this policy. Other drivers
      // retain their native option defaults when replacing an unavailable account.
      ...(fallback === "codex"
        ? {
            options: [
              { id: "reasoningEffort", value: DEFAULT_GIT_TEXT_GENERATION_REASONING_EFFORT },
            ],
          }
        : {}),
    } satisfies ModelSelection,
  };
}

// Values under these keys are compared as a whole — never stripped field-by-field.
const ATOMIC_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  // Default provider envelopes must retain their driver when only a saved
  // enabled flag or binary path differs from the built-in account.
  "providerInstances",
  "textGenerationModelSelection",
]);

function stripDefaultServerSettings(current: unknown, defaults: unknown): unknown | undefined {
  if (Array.isArray(current) || Array.isArray(defaults)) {
    return Equal.equals(current, defaults) ? undefined : current;
  }

  if (
    current !== null &&
    defaults !== null &&
    typeof current === "object" &&
    typeof defaults === "object"
  ) {
    const currentRecord = current as Record<string, unknown>;
    const defaultsRecord = defaults as Record<string, unknown>;
    const next: Record<string, unknown> = {};

    for (const key of Object.keys(currentRecord)) {
      if (ATOMIC_SETTINGS_KEYS.has(key)) {
        if (!Equal.equals(currentRecord[key], defaultsRecord[key])) {
          next[key] = currentRecord[key];
        }
      } else {
        const stripped = stripDefaultServerSettings(currentRecord[key], defaultsRecord[key]);
        if (stripped !== undefined) {
          next[key] = stripped;
        }
      }
    }

    return Object.keys(next).length > 0 ? next : undefined;
  }

  return Object.is(current, defaults) ? undefined : current;
}

const makeServerSettings = Effect.gen(function* () {
  const { settingsPath, dataProfile } = yield* ServerConfig;
  const defaultSettings =
    dataProfile === "debug"
      ? Schema.decodeUnknownSync(ServerSettings)(applyDebugProviderSettingsDefaults({}))
      : DEFAULT_SERVER_SETTINGS;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const secretStore = yield* ServerSecretStore;
  const writeSemaphore = yield* Semaphore.make(1);
  const cacheKey = "settings" as const;
  const changesPubSub = yield* PubSub.unbounded<ServerSettings>();
  const startedRef = yield* Ref.make(false);
  const startedDeferred = yield* Deferred.make<void, ServerSettingsError>();
  const watcherScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(watcherScope, Exit.void));

  const emitChange = (settings: ServerSettings) =>
    PubSub.publish(changesPubSub, settings).pipe(Effect.asVoid);

  const readConfigExists = fs.exists(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          detail: "failed to check settings file existence",
          cause,
        }),
    ),
  );

  const readRawConfig = fs.readFileString(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          detail: "failed to read settings file",
          cause,
        }),
    ),
  );

  const loadSettingsFromDisk = Effect.gen(function* () {
    if (!(yield* readConfigExists)) {
      return defaultSettings;
    }

    const raw = yield* readRawConfig;
    const parsed = dataProfile === "debug" ? decodeRawSettingsJsonExit(raw) : undefined;
    const decoded =
      parsed?._tag === "Success"
        ? decodeServerSettingsValueExit(applyDebugProviderSettingsDefaults(parsed.value))
        : decodeServerSettingsJsonExit(raw);
    if (decoded._tag === "Failure") {
      if (dataProfile === "debug") {
        return yield* new ServerSettingsError({
          settingsPath,
          detail:
            "Existing Debug settings could not be decoded safely. The original file was preserved; repair it explicitly before continuing. No other data profile was selected.",
        });
      }
      yield* Effect.logWarning("failed to parse settings.json, using defaults", {
        path: settingsPath,
        issues: Cause.pretty(decoded.cause),
      });
      return defaultSettings;
    }
    return yield* validateClaudeOutputCaps(
      stripRetiredProviderInstances(decoded.value),
      settingsPath,
    );
  });

  const settingsCache = yield* Cache.make<typeof cacheKey, ServerSettings, ServerSettingsError>({
    capacity: 1,
    lookup: () => loadSettingsFromDisk,
  });

  const getSettingsFromCache = Cache.get(settingsCache, cacheKey);

  const toSettingsError = (detail: string, cause: unknown) =>
    new ServerSettingsError({
      settingsPath,
      detail,
      cause,
    });

  const readSecret = (secretName: string, detail: string) =>
    secretStore.get(secretName).pipe(Effect.mapError((cause) => toSettingsError(detail, cause)));

  const writeSecret = (secretName: string, value: string, detail: string) =>
    secretStore
      .set(secretName, textEncoder.encode(value))
      .pipe(Effect.mapError((cause) => toSettingsError(detail, cause)));

  const removeSecret = (secretName: string, detail: string) =>
    secretStore.remove(secretName).pipe(Effect.mapError((cause) => toSettingsError(detail, cause)));

  const materializeOpenCodeConfig = (
    config: unknown,
    secretName: string,
  ): Effect.Effect<unknown, ServerSettingsError> =>
    Effect.gen(function* () {
      const record = asConfigRecord(config);
      if (record[OPENCODE_SERVER_PASSWORD_REDACTED_FIELD] !== true) {
        return config;
      }
      const secret = yield* readSecret(secretName, "failed to read the OpenCode server password");
      return {
        ...record,
        [OPENCODE_SERVER_PASSWORD_FIELD]: secret ? textDecoder.decode(secret) : "",
        [OPENCODE_SERVER_PASSWORD_REDACTED_FIELD]: secret !== null,
      };
    });

  const materializeOpenCodeServerPasswords = (
    settings: ServerSettings,
  ): Effect.Effect<ServerSettings, ServerSettingsError> =>
    Effect.gen(function* () {
      const providerInstances: Record<string, ProviderInstanceConfig> = {
        ...settings.providerInstances,
      };
      for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
        if (instance.driver !== OPENCODE_DRIVER_KIND) continue;
        providerInstances[instanceId] = {
          ...instance,
          config: yield* materializeOpenCodeConfig(
            instance.config,
            providerConfigSecretName({
              instanceId,
              field: OPENCODE_SERVER_PASSWORD_FIELD,
            }),
          ),
        };
      }

      return {
        ...settings,
        providers: {
          ...settings.providers,
          opencode: (yield* materializeOpenCodeConfig(
            settings.providers.opencode,
            legacyProviderConfigSecretName({
              driver: OPENCODE_DRIVER_KIND,
              field: OPENCODE_SERVER_PASSWORD_FIELD,
            }),
          )) as ServerSettings["providers"]["opencode"],
        },
        providerInstances: providerInstances as ServerSettings["providerInstances"],
      };
    });

  const persistOpenCodeConfig = (
    config: unknown,
    secretName: string,
  ): Effect.Effect<unknown, ServerSettingsError> =>
    Effect.gen(function* () {
      const record = asConfigRecord(config);
      const password = record[OPENCODE_SERVER_PASSWORD_FIELD];
      const passwordValue = typeof password === "string" ? password : "";
      const wasRedacted = record[OPENCODE_SERVER_PASSWORD_REDACTED_FIELD] === true;

      if (passwordValue.length > 0) {
        yield* writeSecret(
          secretName,
          passwordValue,
          "failed to persist the OpenCode server password",
        );
        return {
          ...record,
          [OPENCODE_SERVER_PASSWORD_FIELD]: "",
          [OPENCODE_SERVER_PASSWORD_REDACTED_FIELD]: true,
        };
      }

      if (wasRedacted) {
        const existing = yield* readSecret(
          secretName,
          "failed to read the OpenCode server password",
        );
        return {
          ...record,
          [OPENCODE_SERVER_PASSWORD_FIELD]: "",
          [OPENCODE_SERVER_PASSWORD_REDACTED_FIELD]: existing !== null,
        };
      }

      yield* removeSecret(secretName, "failed to remove the OpenCode server password");
      const {
        [OPENCODE_SERVER_PASSWORD_FIELD]: _password,
        [OPENCODE_SERVER_PASSWORD_REDACTED_FIELD]: _redacted,
        ...rest
      } = record;
      return rest;
    });

  const persistOpenCodeServerPasswords = (
    current: ServerSettings,
    next: ServerSettings,
  ): Effect.Effect<ServerSettings, ServerSettingsError> =>
    Effect.gen(function* () {
      const providerInstances: Record<string, ProviderInstanceConfig> = {
        ...next.providerInstances,
      };
      for (const [instanceId, instance] of Object.entries(next.providerInstances)) {
        if (instance.driver !== OPENCODE_DRIVER_KIND) continue;
        providerInstances[instanceId] = {
          ...instance,
          config: yield* persistOpenCodeConfig(
            instance.config,
            providerConfigSecretName({
              instanceId,
              field: OPENCODE_SERVER_PASSWORD_FIELD,
            }),
          ),
        };
      }

      for (const [instanceId, instance] of Object.entries(current.providerInstances)) {
        if (
          instance.driver !== OPENCODE_DRIVER_KIND ||
          next.providerInstances[ProviderInstanceId.make(instanceId)]?.driver ===
            OPENCODE_DRIVER_KIND
        ) {
          continue;
        }
        yield* removeSecret(
          providerConfigSecretName({
            instanceId,
            field: OPENCODE_SERVER_PASSWORD_FIELD,
          }),
          "failed to remove a stale OpenCode server password",
        );
      }

      return {
        ...next,
        providers: {
          ...next.providers,
          opencode: (yield* persistOpenCodeConfig(
            next.providers.opencode,
            legacyProviderConfigSecretName({
              driver: OPENCODE_DRIVER_KIND,
              field: OPENCODE_SERVER_PASSWORD_FIELD,
            }),
          )) as ServerSettings["providers"]["opencode"],
        },
        providerInstances: providerInstances as ServerSettings["providerInstances"],
      };
    });

  const materializeProviderEnvironmentSecrets = (
    settings: ServerSettings,
  ): Effect.Effect<ServerSettings, ServerSettingsError> =>
    Effect.gen(function* () {
      const providerInstances: Record<string, ProviderInstanceConfig> = {
        ...settings.providerInstances,
      };
      for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
        if (!instance.environment) continue;
        const environment: ProviderInstanceEnvironmentVariable[] = [];
        for (const variable of instance.environment) {
          const { previousName: _previousName, ...cleanVariable } = variable;
          if (!cleanVariable.sensitive || !cleanVariable.valueRedacted) {
            environment.push(cleanVariable);
            continue;
          }
          const secret = yield* secretStore
            .get(providerEnvironmentSecretName({ instanceId, name: cleanVariable.name }))
            .pipe(
              Effect.mapError((cause) =>
                toSettingsError(
                  `failed to read sensitive environment variable ${cleanVariable.name}`,
                  cause,
                ),
              ),
            );
          if (secret && secret.length > 0) {
            environment.push({
              ...cleanVariable,
              value: textDecoder.decode(secret),
              valueRedacted: true,
            });
          } else {
            const { valueRedacted: _omit, ...withoutRedacted } = cleanVariable;
            environment.push({
              ...withoutRedacted,
              value: "",
            });
          }
        }
        providerInstances[instanceId] = {
          ...instance,
          environment,
        } satisfies ProviderInstanceConfig;
      }
      return yield* materializeOpenCodeServerPasswords({
        ...settings,
        providerInstances: providerInstances as ServerSettings["providerInstances"],
      });
    });

  const persistProviderEnvironmentSecrets = (
    current: ServerSettings,
    next: ServerSettings,
  ): Effect.Effect<
    {
      readonly settings: ServerSettings;
      readonly rollback: Effect.Effect<void>;
      readonly cleanupStaleSecrets: Effect.Effect<void, ServerSettingsError>;
    },
    ServerSettingsError
  > =>
    Effect.gen(function* () {
      const providerInstances: Record<string, ProviderInstanceConfig> = {
        ...next.providerInstances,
      };

      const nextSecretKeys = new Set<string>();
      const readCache = new Map<string, Uint8Array | null>();
      const plannedWrites: Array<{
        readonly secretName: string;
        readonly variableName: string;
        readonly value: Uint8Array;
        readonly priorValue: Uint8Array | null;
      }> = [];
      const plannedDeletes: Array<{
        readonly secretName: string;
        readonly variableName: string;
        readonly stale: boolean;
      }> = [];

      const readCachedSecret = (secretName: string, variableName: string) => {
        if (readCache.has(secretName)) {
          return Effect.succeed(readCache.get(secretName) ?? null);
        }
        return secretStore.get(secretName).pipe(
          Effect.mapError((cause) =>
            toSettingsError(`failed to read sensitive environment variable ${variableName}`, cause),
          ),
          Effect.tap((secret) =>
            Effect.sync(() => {
              readCache.set(secretName, secret);
            }),
          ),
        );
      };

      const currentInstancesById = new Map<string, ProviderInstanceConfig>(
        Object.entries(current.providerInstances),
      );

      // Phase 1: validate names and read every source secret and rollback
      // snapshot before writing anything so swaps (A <-> B) and failed writes
      // cannot lose values.
      for (const [instanceId, instance] of Object.entries(next.providerInstances)) {
        if (!instance.environment) continue;
        const currentEnvironment = currentInstancesById.get(instanceId)?.environment ?? [];
        // Refuse only a repeated name this save introduces. Settings saved before
        // this check may already hold one, and every later save would fail on it.
        const savedDuplicates = duplicateNames(currentEnvironment);
        for (const name of duplicateNames(instance.environment)) {
          if (!savedDuplicates.has(name)) {
            return yield* toSettingsError(
              `duplicate environment variable name ${name}`,
              new Error(`duplicate environment variable name ${name}`),
            );
          }
        }

        const currentSensitiveNames = new Set(
          currentEnvironment.filter((entry) => entry.sensitive).map((entry) => entry.name),
        );

        const environment: ProviderInstanceEnvironmentVariable[] = [];
        for (const variable of instance.environment) {
          const { previousName, valueRedacted, ...baseVariable } = variable;
          const targetSecretName = providerEnvironmentSecretName({
            instanceId,
            name: baseVariable.name,
          });
          if (!baseVariable.sensitive) {
            plannedDeletes.push({
              secretName: targetSecretName,
              variableName: baseVariable.name,
              stale: false,
            });
            environment.push(baseVariable);
            continue;
          }

          if (!valueRedacted) {
            if (baseVariable.value.length > 0) {
              nextSecretKeys.add(targetSecretName);
              const priorValue = yield* readCachedSecret(targetSecretName, baseVariable.name);
              plannedWrites.push({
                secretName: targetSecretName,
                variableName: baseVariable.name,
                value: textEncoder.encode(baseVariable.value),
                priorValue,
              });
              environment.push({ ...baseVariable, value: "", valueRedacted: true });
            } else {
              plannedDeletes.push({
                secretName: targetSecretName,
                variableName: baseVariable.name,
                stale: false,
              });
              environment.push({ ...baseVariable, value: "" });
            }
            continue;
          }

          // A repeated or late rename names a source that is already gone. Its
          // value then lives under the new name, so keep that one below.
          if (
            previousName !== undefined &&
            previousName !== baseVariable.name &&
            currentSensitiveNames.has(previousName)
          ) {
            const sourceSecretName = providerEnvironmentSecretName({
              instanceId,
              name: previousName,
            });
            const sourceSecret = yield* readCachedSecret(sourceSecretName, previousName);
            if (sourceSecret && sourceSecret.length > 0) {
              nextSecretKeys.add(targetSecretName);
              const priorValue = yield* readCachedSecret(targetSecretName, baseVariable.name);
              plannedWrites.push({
                secretName: targetSecretName,
                variableName: baseVariable.name,
                value: sourceSecret,
                priorValue,
              });
              environment.push({ ...baseVariable, value: "", valueRedacted: true });
            } else {
              plannedDeletes.push({
                secretName: targetSecretName,
                variableName: baseVariable.name,
                stale: false,
              });
              environment.push({ ...baseVariable, value: "" });
            }
            continue;
          }

          const existingSecret = yield* readCachedSecret(targetSecretName, baseVariable.name);
          if (existingSecret && existingSecret.length > 0) {
            nextSecretKeys.add(targetSecretName);
            environment.push({ ...baseVariable, value: "", valueRedacted: true });
          } else {
            environment.push({ ...baseVariable, value: "" });
          }
        }
        providerInstances[instanceId] = {
          ...instance,
          environment,
        } satisfies ProviderInstanceConfig;
      }

      const deleteKeySet = new Set(plannedDeletes.map((entry) => entry.secretName));
      for (const [instanceId, instance] of Object.entries(current.providerInstances)) {
        for (const variable of instance.environment ?? []) {
          if (!variable.sensitive) continue;
          const secretName = providerEnvironmentSecretName({ instanceId, name: variable.name });
          if (nextSecretKeys.has(secretName) || deleteKeySet.has(secretName)) continue;
          deleteKeySet.add(secretName);
          plannedDeletes.push({
            secretName,
            variableName: variable.name,
            stale: true,
          });
        }
      }

      // Phase 2: write all new/moved secrets before removing any old key.
      const completedWrites: Array<{
        readonly secretName: string;
        readonly priorValue: Uint8Array | null;
      }> = [];

      const rollback = Effect.suspend(() =>
        Effect.forEach(
          completedWrites.toReversed(),
          ({ secretName, priorValue }) =>
            (priorValue !== null
              ? secretStore.set(secretName, priorValue)
              : secretStore.remove(secretName)
            ).pipe(Effect.ignore),
          { discard: true },
        ),
      );

      for (const write of plannedWrites) {
        const writeExit = yield* secretStore.set(write.secretName, write.value).pipe(
          Effect.mapError((cause) =>
            toSettingsError(`failed to persist environment secret ${write.variableName}`, cause),
          ),
          Effect.exit,
        );
        if (writeExit._tag === "Failure") {
          yield* rollback;
          return yield* Effect.failCause(writeExit.cause);
        }
        completedWrites.push({
          secretName: write.secretName,
          priorValue: write.priorValue,
        });
      }

      // Phase 3: remove stale secrets only after settings.json has been persisted.
      const cleanupStaleSecrets = Effect.forEach(
        plannedDeletes,
        (entry) => {
          if (nextSecretKeys.has(entry.secretName)) {
            return Effect.void;
          }
          return secretStore
            .remove(entry.secretName)
            .pipe(
              Effect.mapError((cause) =>
                toSettingsError(
                  entry.stale
                    ? `failed to remove stale environment secret ${entry.variableName}`
                    : `failed to remove environment secret ${entry.variableName}`,
                  cause,
                ),
              ),
            );
        },
        { discard: true },
      );

      return {
        settings: {
          ...next,
          providerInstances: providerInstances as ServerSettings["providerInstances"],
        },
        rollback,
        cleanupStaleSecrets,
      };
    });

  const writeSettingsAtomically = Effect.fnUntraced(
    function* (settings: ServerSettings) {
      const sparseSettingsJson = yield* encodeServerSettingsJson(
        stripDefaultServerSettings(settings, DEFAULT_SERVER_SETTINGS) ?? {},
      );

      return yield* writeFileStringAtomically({
        filePath: settingsPath,
        contents: `${sparseSettingsJson}\n`,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
    },
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          detail: "failed to write settings file",
          cause,
        }),
    ),
  );

  const revalidateAndEmit = writeSemaphore.withPermits(1)(
    Effect.gen(function* () {
      yield* Cache.invalidate(settingsCache, cacheKey);
      const settings = yield* getSettingsFromCache;
      yield* emitChange(settings);
    }),
  );

  const startWatcher = Effect.gen(function* () {
    const settingsDir = pathService.dirname(settingsPath);
    const settingsFile = pathService.basename(settingsPath);
    const settingsPathResolved = pathService.resolve(settingsPath);

    yield* fs.makeDirectory(settingsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            detail: "failed to prepare settings directory",
            cause,
          }),
      ),
    );

    const revalidateAndEmitSafely = revalidateAndEmit.pipe(Effect.ignoreCause({ log: true }));

    // Debounce watch events so the file is fully written before we read it.
    // Editors emit multiple events per save (truncate, write, rename) and
    // `fs.watch` can fire before the content has been flushed to disk.
    const debouncedSettingsEvents = fs.watch(settingsDir).pipe(
      Stream.filter((event) => {
        return (
          event.path === settingsFile ||
          event.path === settingsPath ||
          pathService.resolve(settingsDir, event.path) === settingsPathResolved
        );
      }),
      Stream.debounce(Duration.millis(100)),
    );

    yield* Stream.runForEach(debouncedSettingsEvents, () => revalidateAndEmitSafely).pipe(
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(watcherScope),
      Effect.asVoid,
    );
  });

  const start = Effect.gen(function* () {
    const shouldStart = yield* Ref.modify(startedRef, (started) => [!started, true]);
    if (!shouldStart) {
      return yield* Deferred.await(startedDeferred);
    }

    const startup = Effect.gen(function* () {
      yield* Cache.invalidate(settingsCache, cacheKey);
      const loaded = yield* getSettingsFromCache;
      const secured = yield* persistOpenCodeServerPasswords(loaded, loaded).pipe(
        Effect.flatMap(normalizeServerSettings),
      );
      if (!Equal.equals(loaded, secured)) {
        yield* writeSettingsAtomically(secured);
        yield* Cache.set(settingsCache, cacheKey, secured);
      }
      yield* startWatcher;
    });

    const startupExit = yield* Effect.exit(startup);
    if (startupExit._tag === "Failure") {
      yield* Deferred.failCause(startedDeferred, startupExit.cause).pipe(Effect.orDie);
      return yield* Effect.failCause(startupExit.cause);
    }

    yield* Deferred.succeed(startedDeferred, undefined).pipe(Effect.orDie);
  });

  const writePreparedSettings = <E, R>(
    prepare: (current: ServerSettings) => Effect.Effect<ServerSettingsPatch, E, R>,
    materialize: boolean,
  ) =>
    writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* getSettingsFromCache;
        const materializedCurrent = materialize
          ? yield* materializeProviderEnvironmentSecrets(current)
          : current;
        const patch = yield* prepare(resolveTextGenerationProvider(materializedCurrent));
        // The shared patch helper intentionally seeds Production's default
        // Axiom entry when a whole instance map is replaced. Debug must seed
        // its own disabled defaults instead, including API clients which do
        // not echo every built-in card in their replacement map.
        const profilePatch =
          dataProfile === "debug" && patch.providerInstances !== undefined
            ? {
                ...patch,
                providerInstances: Schema.decodeUnknownSync(ServerSettings)(
                  applyDebugProviderSettingsDefaults({
                    providerInstances: patch.providerInstances,
                  }),
                ).providerInstances,
              }
            : patch;
        const candidate = yield* validateClaudeOutputCaps(
          stripRetiredProviderInstances(
            applyServerSettingsPatch(current, reconcileProviderAccounts(current, profilePatch)),
          ),
          settingsPath,
        );
        if (profilePatch.providerInstances && addsDuplicateMuseLogin(current, candidate)) {
          return yield* new ServerSettingsError({
            settingsPath,
            detail: MUSE_SHARED_LOGIN_CONFLICT,
          });
        }
        const nextWithProviderSecrets = yield* persistOpenCodeServerPasswords(current, candidate);
        // Moved secrets and the settings naming them must change together, so a
        // disconnecting client cannot stop between the two.
        const next = yield* Effect.gen(function* () {
          const preparedSecrets = yield* persistProviderEnvironmentSecrets(
            current,
            nextWithProviderSecrets,
          );
          const saved = yield* normalizeServerSettings(preparedSecrets.settings).pipe(
            Effect.tap(writeSettingsAtomically),
            Effect.tapError(() => preparedSecrets.rollback),
          );
          yield* Cache.set(settingsCache, cacheKey, saved);
          yield* emitChange(saved);
          yield* preparedSecrets.cleanupStaleSecrets;
          return saved;
        }).pipe(Effect.uninterruptible);
        const materialized = yield* materializeProviderEnvironmentSecrets(next);
        return resolveTextGenerationProvider(materialized);
      }),
    );
  const updateSettingsWith: ServerSettingsShape["updateSettingsWith"] = (prepare) =>
    writePreparedSettings(prepare, true);
  return {
    start,
    ready: Deferred.await(startedDeferred),
    getSettings: getSettingsFromCache.pipe(
      Effect.flatMap(materializeProviderEnvironmentSecrets),
      Effect.map(resolveTextGenerationProvider),
    ),
    updateSettings: (patch) => writePreparedSettings(() => Effect.succeed(patch), false),
    updateSettingsWith,
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub).pipe(
        Stream.mapEffect((settings) =>
          materializeProviderEnvironmentSecrets(settings).pipe(
            Effect.catch((error: ServerSettingsError) =>
              Effect.logWarning("failed to materialize provider environment secrets", {
                detail: error.detail,
              }).pipe(Effect.as(settings)),
            ),
          ),
        ),
        Stream.map(resolveTextGenerationProvider),
      );
    },
  } satisfies ServerSettingsShape;
});

export const ServerSettingsLive = Layer.effect(ServerSettingsService, makeServerSettings).pipe(
  Layer.provide(ServerSecretStoreLive),
);
