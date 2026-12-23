// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  ProviderInstanceConfig,
  ProviderInstanceConfigMap,
  ProviderInstanceId,
  ServerProviderDataProfile,
} from "@cafecode/contracts";
import {
  CodexSettings,
  ClaudeSettings,
  GeminiSettings,
  GrokSettings,
  MuseSettings,
} from "@cafecode/contracts";
import { supportsPrivateProviderHome } from "@cafecode/shared/serverSettings";
import * as Schema from "effect/Schema";

import { mergeProviderInstanceEnvironment } from "./ProviderInstanceEnvironment.ts";
import { resolveGrokHome } from "./acp/GrokAcpSupport.ts";
import { CAFE_CODE_MANAGED_RUNTIME_ROOT_ENV } from "./managedProviderRuntime.ts";
import {
  isAbsoluteMuseHome,
  isMuseAccountOverride,
  isMuseOverride,
  musePrivateHomeEnvironment,
  prepareMusePrivateHome,
} from "./muse/profile.ts";

/** Immutable startup metadata. The base directory is already profile-resolved. */
export interface ProviderDataProfile {
  readonly dataProfile?: "production" | "debug" | undefined;
  readonly baseDir: string;
}

const LOCAL_HOME_DRIVERS = new Set(["codex", "claudeAgent", "grok"]);
const LEGACY_DRIVERS = ["codex", "claudeAgent", "grok", "opencode"] as const;
const decodeCodexSettings = Schema.decodeUnknownExit(CodexSettings);
const decodeClaudeSettings = Schema.decodeUnknownExit(ClaudeSettings);
const decodeGeminiSettings = Schema.decodeUnknownExit(GeminiSettings);
const decodeGrokSettings = Schema.decodeUnknownExit(GrokSettings);
const decodeMuseSettings = Schema.decodeUnknownExit(MuseSettings);

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * Apply defaults to the raw, not yet decoded settings document. Applying them
 * after the shared codec would lose the distinction between a saved choice and
 * its Production default (including Axiom's automatically inserted envelope).
 * Explicit Debug choices survive subsequent sparse saves and reloads.
 */
export function applyDebugProviderSettingsDefaults(value: unknown): unknown {
  const settings = record(value);
  if (!settings) return value;
  const providers = { ...(record(settings.providers) ?? {}) };
  for (const driver of LEGACY_DRIVERS) {
    const config = record(providers[driver]) ?? {};
    providers[driver] = { ...config, enabled: config.enabled ?? false };
  }
  const instances = { ...(record(settings.providerInstances) ?? {}) };
  if (!("axiom" in instances)) instances.axiom = { driver: "axiom", enabled: false };
  for (const [id, value] of Object.entries(instances)) {
    const entry = record(value);
    if (!entry) continue; // The original codec retains responsibility for errors.
    const config = record(entry.config);
    instances[id] = { ...entry, enabled: entry.enabled ?? config?.enabled ?? false };
  }
  return { ...settings, providers, providerInstances: instances };
}

/**
 * Do not inherit a terminal's provider account selection into a fresh Debug
 * account. Explicit per-instance credentials remain a deliberate supported
 * choice; the ambient values are removed before applying that instance's env.
 * This does not scrub unrelated tool variables or modify the parent process.
 */
const AMBIENT_NATIVE_SELECTION_KEYS = new Set([
  "CODEX_HOME",
  "CODEX_SQLITE_HOME",
  "CODEX_CONFIG",
  "CODEX_AUTH_JSON",
  "CODEX_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_ORG_ID",
  "OPENAI_ORGANIZATION",
  "OPENAI_PROJECT_ID",
  "OPENAI_ACCESS_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "GROK_HOME",
  "GROK_API_KEY",
  "XAI_API_KEY",
]);
const HOME_SELECTION_KEYS = new Set([
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "APPDATA",
  "LOCALAPPDATA",
]);
const NATIVE_PATH_SELECTION_KEYS = new Set([
  "CODEX_HOME",
  "CODEX_SQLITE_HOME",
  "CODEX_CONFIG",
  "CODEX_AUTH_JSON",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "GROK_HOME",
]);
const EXTERNAL_CLAUDE_AUTH_SELECTION_KEYS = new Set([
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_FEDERATION_RULE_ID",
]);
const GEMINI_GOOGLE_SELECTION_KEYS = new Set([
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_REGION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_GEMINI_BASE_URL",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CONFIG",
  "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
]);
const isGeminiAccountSelector = (key: string) =>
  GEMINI_GOOGLE_SELECTION_KEYS.has(key) ||
  /^(?:GEMINI|AGY|ANTIGRAVITY)_(?:[A-Z0-9]+_)*(?:AUTH|TOKEN|STORAGE|PROFILE|HOME|DIR|API_KEY|CREDENTIALS?|PROJECT|LOCATION)(?:_|$)/.test(
    key,
  );
const NATIVE_STATE_ROOT_ENTRIES = [
  "auth.json",
  "config.toml",
  "managed_config.toml",
  "history.jsonl",
  "sessions",
  "archived_sessions",
  "sqlite",
  "state.sqlite",
  "state_5.sqlite",
  "config.json",
  "settings.json",
  ".claude",
  ".claude.json",
] as const;
const CLAUDE_STATE_ENTRIES = [
  ".credentials.json",
  "settings.json",
  "history.jsonl",
  "projects",
] as const;

export type ProviderProfileAdmission =
  | { readonly kind: "refused"; readonly reason: string }
  | {
      readonly kind: "admitted";
      readonly config: unknown;
      readonly processEnvironment: NodeJS.ProcessEnv;
      readonly nativeHome?: string | undefined;
      readonly toolHome?: ServerProviderDataProfile["toolHome"];
    };

/**
 * Older Debug cards could save both "private" and the generic sharing bit.
 * Never let that bit remove --gemini_dir or replace a private Muse home,
 * even for a stale settings update.
 * Existing-home and legacy accounts still need explicit consent in Debug.
 */
export function usesSharedDebugNativeState(entry: ProviderInstanceConfig): boolean {
  return (
    entry.debugStateSharing === true &&
    !((entry.driver === "gemini" || entry.driver === "muse") && entry.nativeHomeMode === "private")
  );
}

/**
 * Authenticated Settings-only presentation. This is intentionally absent from
 * native runtime events, cached provider snapshots and debug journal receipts.
 * No provider/auth probe or filesystem read is needed to describe the intended
 * storage target, including a disabled account that still needs manual login.
 */
export function describeProviderDataProfiles(
  profile: ProviderDataProfile,
  instances: ProviderInstanceConfigMap,
): Record<ProviderInstanceId, ServerProviderDataProfile> | undefined {
  const debug = profile.dataProfile === "debug";
  const entries = Object.entries(instances).filter(
    ([, entry]) => debug || entry.nativeHomeMode === "private",
  );
  if (!debug && entries.length === 0) return undefined;
  return Object.fromEntries(
    entries.map(([id, entry]) => {
      const instanceId = id as ProviderInstanceId;
      if (debug && usesSharedDebugNativeState(entry)) return [id, { scope: "shared" }];
      const decoded =
        entry.driver === "codex"
          ? decodeCodexSettings(entry.config ?? {})
          : entry.driver === "claudeAgent"
            ? decodeClaudeSettings(entry.config ?? {})
            : entry.driver === "grok"
              ? decodeGrokSettings(entry.config ?? {})
              : entry.driver === "gemini"
                ? decodeGeminiSettings(entry.config ?? {})
                : entry.driver === "muse"
                  ? decodeMuseSettings(entry.config ?? {})
                  : undefined;
      if (!decoded || decoded._tag === "Failure") return [id, { scope: "unconfigured" }];
      const config = decoded.value;
      const enabled =
        entry.enabled ?? (typeof config.enabled === "boolean" ? config.enabled : true);
      const proposed = resolveProviderProfileAdmission({
        profile,
        instanceId,
        entry,
        config,
        enabled: true,
        baseEnvironment: {},
      });
      return [
        id,
        proposed.kind === "admitted" && proposed.nativeHome
          ? {
              scope: enabled ? "profile-local" : "unconfigured",
              nativeHome: proposed.nativeHome,
              toolHome: proposed.toolHome,
            }
          : { scope: "unconfigured" },
      ];
    }),
  ) as Record<ProviderInstanceId, ServerProviderDataProfile>;
}

/** Path spelling is host-native; hashing also prevents Windows case collisions. */
export function providerHome(
  profile: ProviderDataProfile,
  driver: string,
  instanceId: ProviderInstanceId,
  accountGeneration?: string,
): string {
  if (!LOCAL_HOME_DRIVERS.has(driver) && !supportsPrivateProviderHome(driver)) {
    throw new Error("Driver has no private native home policy.");
  }
  const identity = createHash("sha256").update(`${driver}\0${instanceId}`);
  // Preserve the exact historical digest for previously configured homes.
  if (accountGeneration !== undefined) identity.update(`\0${accountGeneration}`);
  return NodePath.join(profile.baseDir, "provider-homes", driver, identity.digest("hex"));
}

function readEnvCaseInsensitive(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = environment[name];
  if (typeof direct === "string" && direct.trim().length > 0) {
    return direct;
  }
  const target = name.toUpperCase();
  const key = Object.keys(environment)
    .toSorted()
    .find(
      (entry) =>
        entry.toUpperCase() === target &&
        typeof environment[entry] === "string" &&
        environment[entry]!.trim().length > 0,
    );
  return key === undefined ? undefined : environment[key];
}

function setEnvironmentKeyForPlatform(
  target: NodeJS.ProcessEnv,
  key: string,
  value: string | undefined,
  platform: NodeJS.Platform,
): void {
  if (platform === "win32") {
    const upper = key.toUpperCase();
    for (const existingKey of Object.keys(target)) {
      if (existingKey === key || existingKey.toUpperCase() !== upper) {
        continue;
      }
      // When installing a defined value, remove every case-variant key (including
      // prior tombstones) so Windows process creation sees one canonical entry.
      // When recording an undefined tombstone, clear any defined case-variant
      // value while retaining inherited undefined tombstones for extendEnv callers.
      if (value !== undefined || target[existingKey] !== undefined) {
        delete target[existingKey];
      }
    }
  }
  target[key] = value;
}

/**
 * One admission policy serves ordinary sessions, metadata/history helpers and
 * the separately exposed native login command. A driver cannot obtain account
 * access merely by being present in the built-in registry.
 */
export function resolveProviderProfileAdmission(input: {
  readonly profile?: ProviderDataProfile | undefined;
  readonly instanceId: ProviderInstanceId;
  readonly entry: ProviderInstanceConfig;
  readonly config: unknown;
  readonly enabled: boolean;
  readonly baseEnvironment?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): ProviderProfileAdmission {
  const { profile, entry } = input;
  const muse = entry.driver === "muse";
  if (muse && entry.environment?.some(({ name }) => isMuseAccountOverride(name))) {
    return {
      kind: "refused",
      reason:
        "Remove Meta or Muse environment variables and custom home overrides to use a Muse subscription.",
    };
  }
  const inherited = input.baseEnvironment ?? process.env;
  const baseEnvironment = muse
    ? Object.fromEntries(
        Object.entries(inherited).map(([key, value]) => [
          key,
          isMuseOverride(key) ? undefined : value,
        ]),
      )
    : inherited;
  const platform = input.platform ?? process.platform;
  const isWindows = platform === "win32";
  const debug = profile?.dataProfile === "debug";
  const privateHome = entry.nativeHomeMode === "private";
  if (muse && privateHome && !entry.accountGeneration) {
    return {
      kind: "refused",
      reason: "Save this Muse Code account in Settings to allocate a private profile.",
    };
  }
  if (!debug && !privateHome) {
    return {
      kind: "admitted",
      config: input.config,
      processEnvironment: mergeProviderInstanceEnvironment(
        entry.environment,
        baseEnvironment,
        platform,
      ),
    };
  }
  if (!input.enabled) {
    return {
      kind: "refused",
      reason: debug
        ? "Debug provider is disabled. Configure and enable it explicitly to start it."
        : "Provider is disabled. Enable it to start its private home.",
    };
  }
  if (debug && usesSharedDebugNativeState(entry)) {
    const processEnvironment = mergeProviderInstanceEnvironment(
      entry.environment,
      baseEnvironment,
      platform,
    );
    const sharedEnvironment =
      entry.driver === "claudeAgent" ? { ...processEnvironment } : processEnvironment;
    if (entry.driver === "claudeAgent") {
      setEnvironmentKeyForPlatform(sharedEnvironment, "DISABLE_AUTOUPDATER", "1", platform);
    }
    return {
      kind: "admitted",
      config: input.config,
      // Shared native state is deliberate, but Cafe must not thereby grant a
      // background executable update against that same shared installation.
      processEnvironment: sharedEnvironment,
    };
  }
  const gemini = entry.driver === "gemini";
  if (
    !profile ||
    (privateHome && !debug && !supportsPrivateProviderHome(entry.driver)) ||
    (!LOCAL_HOME_DRIVERS.has(entry.driver) && !((gemini || muse) && privateHome))
  ) {
    return {
      kind: "refused",
      reason: debug
        ? "This driver has no qualified Debug-local native home. Explicitly allow shared native provider state in its settings before enabling it."
        : "This provider has no private native home in the current server environment.",
    };
  }
  const config = record(input.config);
  if (!config) {
    return { kind: "refused", reason: "Private provider settings are invalid." };
  }
  const home = providerHome(profile, entry.driver, input.instanceId, entry.accountGeneration);
  // Antigravity uses --gemini_dir and file-only sign-in in both profiles.
  // Preserve the server user's HOME, XDG and AppData for Git and other tools
  // while still filtering provider selectors and checking the account path.
  const relocateToolHome = !gemini;
  const homeSelectors: Record<string, string> = muse
    ? musePrivateHomeEnvironment(home)
    : relocateToolHome
      ? {
          HOME: home,
          USERPROFILE: home,
          XDG_CONFIG_HOME: NodePath.join(home, "config"),
          XDG_DATA_HOME: NodePath.join(home, "data"),
          XDG_CACHE_HOME: NodePath.join(home, "cache"),
          XDG_STATE_HOME: NodePath.join(home, "state"),
          APPDATA: NodePath.join(home, "AppData", "Roaming"),
          LOCALAPPDATA: NodePath.join(home, "AppData", "Local"),
          CODEX_HOME: home,
          CODEX_SQLITE_HOME: home,
          CLAUDE_CONFIG_DIR: NodePath.join(home, ".claude"),
          GROK_HOME: home,
        }
      : {};
  // Never silently reinterpret a saved external native home as private state.
  // The UI exposes the explicit shared-state consent, with its real limits.
  const resolvedConfiguredHome = (rawHomePath: string): string =>
    entry.driver === "grok"
      ? NodePath.resolve(resolveGrokHome({ homePath: rawHomePath }).effectiveHome)
      : NodePath.resolve(rawHomePath);
  const resolvedEnvHome = (key: string, value: string): string =>
    entry.driver === "grok" && key === "GROK_HOME"
      ? NodePath.resolve(resolveGrokHome({ environment: { GROK_HOME: value } }).effectiveHome)
      : NodePath.resolve(value);
  if (
    (typeof config.homePath === "string" &&
      config.homePath.trim() !== "" &&
      resolvedConfiguredHome(config.homePath) !== home) ||
    (typeof config.shadowHomePath === "string" && config.shadowHomePath.trim() !== "") ||
    (entry.driver === "claudeAgent" &&
      typeof config.launchArgs === "string" &&
      config.launchArgs.trim() !== "") ||
    (entry.environment ?? []).some((variable) => {
      const key = variable.name.toUpperCase();
      if (gemini && isGeminiAccountSelector(key) && variable.value.trim() !== "") return true;
      // Native cloud credential chains have additional OS/global selection
      // mechanisms that this local-home policy does not qualify. Do not label
      // those chains private merely because the Claude config directory moved.
      if (
        entry.driver === "claudeAgent" &&
        EXTERNAL_CLAUDE_AUTH_SELECTION_KEYS.has(key) &&
        variable.value.trim() !== ""
      )
        return true;
      return (
        (HOME_SELECTION_KEYS.has(key) ||
          NATIVE_PATH_SELECTION_KEYS.has(key) ||
          (/^(?:CODEX|OPENAI|ANTHROPIC|CLAUDE|GROK|XAI)_/.test(key) &&
            /_(?:HOME|DIR|FILE|PATH|CONFIG)$/.test(key))) &&
        variable.value.trim() !== "" &&
        (homeSelectors[key] === undefined ||
          resolvedEnvHome(key, variable.value) !== homeSelectors[key])
      );
    })
  ) {
    return {
      kind: "refused",
      reason: gemini
        ? "Clear custom home and authentication overrides to use this private Gemini profile."
        : debug
          ? "External native homes, custom Claude launch arguments and cloud authentication selectors require explicit shared-state consent in Debug. Clear the unsupported overrides to use the private Debug account."
          : "Clear the external home, launch arguments, or authentication selectors to use this private provider home.",
    };
  }
  const environment: NodeJS.ProcessEnv = {};
  // Some native launch helpers intentionally use extendEnv:true. Explicit
  // undefined properties are therefore removal tombstones, not optional
  // omissions: the later overlay must not resurrect a shell account. Keep
  // every known fixed selector plus all observed provider-prefixed keys.
  for (const key of AMBIENT_NATIVE_SELECTION_KEYS) environment[key] = undefined;
  if (relocateToolHome) for (const key of HOME_SELECTION_KEYS) environment[key] = undefined;
  for (const [key, value] of Object.entries(baseEnvironment)) {
    const canonical = key.toUpperCase();
    if (
      AMBIENT_NATIVE_SELECTION_KEYS.has(canonical) ||
      (relocateToolHome && HOME_SELECTION_KEYS.has(canonical)) ||
      (muse && isMuseAccountOverride(canonical)) ||
      (gemini && isGeminiAccountSelector(canonical)) ||
      /^(?:CODEX|OPENAI|ANTHROPIC|CLAUDE|GROK|XAI)_/.test(canonical)
    ) {
      environment[key] = undefined;
    } else {
      environment[key] = value;
    }
  }
  const explicit = mergeProviderInstanceEnvironment(entry.environment, {}, platform);
  for (const [key, value] of Object.entries(explicit)) {
    const canonical = key.toUpperCase();
    if (
      HOME_SELECTION_KEYS.has(canonical) ||
      NATIVE_PATH_SELECTION_KEYS.has(canonical) ||
      (gemini && isGeminiAccountSelector(canonical))
    )
      continue;
    setEnvironmentKeyForPlatform(
      environment,
      AMBIENT_NATIVE_SELECTION_KEYS.has(canonical) ? canonical : key,
      value,
      platform,
    );
  }
  for (const [key, value] of Object.entries(homeSelectors)) {
    setEnvironmentKeyForPlatform(environment, key, value, platform);
  }
  // Sharing read-only executable generations is independent of relocating the
  // account's LOCALAPPDATA. Resolve the installer root from the original
  // environment before that relocation; maintenance is separately refused.
  const hasManagedRuntimeRoot = isWindows
    ? readEnvCaseInsensitive(environment, CAFE_CODE_MANAGED_RUNTIME_ROOT_ENV) !== undefined
    : Boolean(environment[CAFE_CODE_MANAGED_RUNTIME_ROOT_ENV]);
  const baseLocalAppData = isWindows
    ? readEnvCaseInsensitive(baseEnvironment, "LOCALAPPDATA")
    : baseEnvironment.LOCALAPPDATA;
  if (isWindows && !hasManagedRuntimeRoot && baseLocalAppData) {
    setEnvironmentKeyForPlatform(
      environment,
      CAFE_CODE_MANAGED_RUNTIME_ROOT_ENV,
      NodePath.win32.join(baseLocalAppData, "CafeCode", "managed"),
      platform,
    );
  }
  if (entry.driver === "claudeAgent") {
    setEnvironmentKeyForPlatform(environment, "DISABLE_AUTOUPDATER", "1", platform);
  }
  // Do not accept a native secure-storage account selector independent of the
  // home we qualified. Empty omission permits Claude's supported config-dir key.
  setEnvironmentKeyForPlatform(environment, "CLAUDE_SECURESTORAGE_CONFIG_DIR", undefined, platform);
  return {
    kind: "admitted",
    config:
      gemini || muse
        ? config
        : {
            ...config,
            homePath: home,
            ...(entry.driver === "codex" ? { shadowHomePath: "" } : {}),
          },
    processEnvironment: environment,
    nativeHome: home,
    toolHome: relocateToolHome ? "profile-local" : "user",
  };
}

/**
 * Prepare only the fixed, server-minted account directory. Refuse existing
 * symlink/junction components instead of following them into another profile.
 * As elsewhere, this is not a sandbox against another process with the same OS
 * identity changing its own namespace after admission.
 */
export async function prepareProviderHome(
  profile: ProviderDataProfile,
  home: string,
): Promise<void> {
  if (!NodePath.isAbsolute(profile.baseDir) || !NodePath.isAbsolute(home)) {
    throw new Error("Provider home requires an absolute admitted data profile.");
  }
  const relative = NodePath.relative(profile.baseDir, home);
  if (!relative.startsWith(`provider-homes${NodePath.sep}`)) {
    throw new Error("Provider home escaped its data profile.");
  }
  const muse = relative.startsWith(`provider-homes${NodePath.sep}muse${NodePath.sep}`);
  if (muse && !isAbsoluteMuseHome(home)) throw new Error("Private Muse home must be absolute.");
  const components = [profile.baseDir];
  let current = profile.baseDir;
  for (const segment of relative.split(NodePath.sep)) {
    current = NodePath.join(current, segment);
    components.push(current);
  }
  for (const [index, directory] of components.entries()) {
    if (index > 0)
      await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      });
    const state = await lstat(directory);
    if (!state.isDirectory() || state.isSymbolicLink()) {
      throw new Error("Provider home contains an unsafe directory alias.");
    }
    if (
      process.platform !== "win32" &&
      (state.uid !== process.getuid?.() ||
        (state.mode & (index === 0 && profile.dataProfile !== "debug" ? 0o022 : 0o077)) !== 0)
    ) {
      throw new Error("Provider home must be private to the current user.");
    }
  }
  // Private parent directories alone do not prove account isolation when an
  // existing native auth/config/history entry points back to another profile.
  // Inspect only fixed account roots; do not enumerate or read transcripts.
  if (muse) {
    return prepareMusePrivateHome(home);
  }
  const antigravityDir = NodePath.join(home, "antigravity-cli");
  const antigravityToken = NodePath.join(antigravityDir, "antigravity-oauth-token");
  const stateEntries = [
    ...NATIVE_STATE_ROOT_ENTRIES.map((entry) => NodePath.join(home, entry)),
    ...CLAUDE_STATE_ENTRIES.map((entry) => NodePath.join(home, ".claude", entry)),
    NodePath.join(home, "config"),
    antigravityDir,
    antigravityToken,
    ...["settings.json", "conversations", "conversation_summaries.db", "cache"].map((entry) =>
      NodePath.join(antigravityDir, entry),
    ),
  ];
  for (const entry of stateEntries) {
    const state = await lstat(entry).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    });
    if (state?.isSymbolicLink() || (state?.isFile() && state.nlink !== 1)) {
      throw new Error("Private native account state contains an unsafe alias.");
    }
    if (
      entry === antigravityToken &&
      state &&
      (!state.isFile() ||
        (process.platform !== "win32" &&
          (state.uid !== process.getuid?.() || (state.mode & 0o077) !== 0)))
    ) {
      throw new Error("The Antigravity credential file must be private to the current user.");
    }
  }
}
