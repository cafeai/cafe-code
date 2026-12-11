import { createHash } from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Types from "effect/Types";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import * as CodexClient from "effect-codex-app-server/client";
import { makeCodexCommand } from "effect-codex-app-server/command";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as CodexErrors from "effect-codex-app-server/errors";

import type {
  CodexSettings,
  ServerProvider,
  ServerProviderState,
  ModelCapabilities,
  ServerProviderModel,
  ServerProviderSkill,
  ServerProviderAccountRateLimits,
  ServerProviderAccountRateLimitResetCredit,
  ServerProviderAccountRateLimitSnapshot,
  ServerProviderAccountRateLimitWindow,
  ServerProviderProbePhaseDiagnostics,
} from "@cafecode/contracts";
import { ProviderDriverKind, ServerSettingsError } from "@cafecode/contracts";

import { createModelCapabilities, isCodexDaybreakAlias } from "@cafecode/shared/model";
import { makeCodexDaybreakDescriptor } from "../codexDaybreak.ts";
import {
  AUTH_PROBE_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  buildServerProvider,
  detailFromResult,
  isCommandMissingCause,
  parseGenericCliVersion,
  spawnAndCollect,
  terminateProbeChild,
  type ServerProviderDraft,
} from "../providerSnapshot.ts";
import { expandHomePath } from "../../pathExpansion.ts";
import { codexAppServerRateLimitsToServer } from "../codexRateLimits.ts";
import {
  codexAuthWithSubscriptionPlan,
  formatCodexSubscriptionLabel,
} from "../codexSubscription.ts";
import { APPLICATION_VERSION } from "../../applicationVersion.ts";
import { decodeJwtPayload } from "../codexAuthJson.ts";

const isCodexAppServerSpawnError = Schema.is(CodexErrors.CodexAppServerSpawnError);

const CODEX_PRESENTATION = {
  displayName: "Codex",
} as const;

const MAX_PROVIDER_EMAIL_LENGTH = 320;
const CODEX_ACCOUNT_RATE_LIMIT_TIMEOUT_MS = 3_000;
const CODEX_CHATGPT_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_ORIGINATOR = "cafecode_desktop";
export const CODEX_CLI_LOGIN_STATUS_TIMEOUT_MESSAGE =
  "Codex CLI login status check timed out. Provider sessions may still work.";

// The official @openai/codex 0.156.0 bin/codex.js launcher reports this exact
// failure when neither its optional platform package nor its legacy vendored
// executable exists. Match only the six official package names, never a
// provider-supplied reinstall command. The wrapper's stack trace contains local
// paths and a Node version, neither of which belongs in Codex's status card.
const CODEX_MISSING_NATIVE_DEPENDENCY =
  /\bMissing optional dependency @openai\/codex-(?:darwin|linux|win32)-(?:arm64|x64)\.(?=\s|$)/u;
const CODEX_MISSING_NATIVE_DEPENDENCY_MESSAGE =
  "Codex's installation is incomplete: its native executable is missing. Reinstall Codex with optional dependencies enabled, or choose a working Codex binary in provider settings. Account authentication could not be checked.";

export interface CodexAppServerProviderSnapshot {
  readonly account: CodexSchema.V2GetAccountResponse;
  readonly accountRateLimits?: ServerProviderAccountRateLimits;
  readonly version: string | undefined;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  // A successful probe is not itself catalogue proof: unauthenticated probes
  // return before model/list. Legacy/injected probes may omit this field.
  readonly codexModelCatalogSource?: ServerProvider["codexModelCatalogSource"];
}

const REASONING_EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

function reasoningEffortLabel(reasoningEffort: string): string {
  // Codex rust-v0.143.0 keeps reasoning effort as a non-empty
  // open string advertised by the model. Keep known friendly labels, but never
  // reject or render an undefined label for a newly introduced upstream effort.
  return REASONING_EFFORT_LABELS[reasoningEffort] ?? reasoningEffort;
}

function codexAccountAuthLabel(account: CodexSchema.V2GetAccountResponse["account"]) {
  if (!account) return undefined;
  if (account.type === "apiKey") return "OpenAI API Key";
  if (account.type === "amazonBedrock") return "Amazon Bedrock";
  // This is only the native account/read identity label. It does not create
  // GCP credentials, select a model provider or borrow ChatGPT quota identity.
  if (account.type === "gcp") return "Google Cloud";
  if (account.type !== "chatgpt") return undefined;

  return formatCodexSubscriptionLabel(account.planType);
}

function codexAccountEmail(account: CodexSchema.V2GetAccountResponse["account"]) {
  if (!account || account.type !== "chatgpt") return undefined;
  return account.email;
}

function normalizeProviderEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_PROVIDER_EMAIL_LENGTH ||
    !trimmed.includes("@") ||
    hasUnsafeEmailCharacter(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function hasUnsafeEmailCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (char.trim().length === 0 || code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function readEmailField(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  return normalizeProviderEmail((value as Record<string, unknown>).email);
}

function extractCodexAuthEmail(authJson: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(authJson) as unknown;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;

  const record = parsed as Record<string, unknown>;
  const directEmail = readEmailField(record) ?? readEmailField(record.account);
  if (directEmail) return directEmail;

  const tokens = record.tokens;
  if (!tokens || typeof tokens !== "object") return undefined;
  const idToken = (tokens as Record<string, unknown>).id_token;
  if (typeof idToken !== "string" || idToken.length === 0) return undefined;
  return readEmailField(decodeJwtPayload(idToken));
}

function resolveCodexAuthFilePath(input: {
  readonly path: Path.Path;
  readonly codexSettings: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
}): string | undefined {
  const configuredHome = input.codexSettings.homePath.trim();
  const homePath =
    configuredHome.length > 0
      ? expandHomePath(configuredHome)
      : input.environment.CODEX_HOME?.trim()
        ? expandHomePath(input.environment.CODEX_HOME)
        : input.environment.HOME?.trim()
          ? input.path.join(input.environment.HOME, ".codex")
          : undefined;
  return homePath ? input.path.join(input.path.resolve(homePath), "auth.json") : undefined;
}

const readCodexAuthEmail = Effect.fn("readCodexAuthEmail")(function* (
  codexSettings: CodexSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const authPath = resolveCodexAuthFilePath({ path, codexSettings, environment });
  if (!authPath) return undefined;

  const isSymlink = yield* fileSystem.readLink(authPath).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );
  if (isSymlink) {
    return undefined;
  }

  const authJson = yield* fileSystem.readFileString(authPath).pipe(Effect.option);
  return Option.isSome(authJson) ? extractCodexAuthEmail(authJson.value) : undefined;
});

interface CodexUsageCredentials {
  readonly credentialIdentity: string;
  readonly mayRefresh: boolean;
  readonly accessToken: string;
  readonly accountId?: string;
  readonly isFedrampAccount: boolean;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readSafeHeaderValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 16_384) return undefined;
  for (const char of trimmed) {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) {
      return undefined;
    }
  }
  return trimmed;
}

function readTrimmedMetadata(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 256 ? trimmed : undefined;
}

/** Full usage reads can explicitly report unavailable alias metadata. Keep
 * null distinct from omission, unlike the sparse app-server update mapper. */
function readNullableMetadata(value: unknown): string | null | undefined {
  return value === null ? null : readTrimmedMetadata(value);
}

function readUsageField(record: Record<string, unknown>, snakeCase: string, camelCase: string) {
  // Null is a provider-reported value, not a reason to fall through to a stale
  // spelling of the same field in a mixed-version response.
  return record[snakeCase] !== undefined ? record[snakeCase] : record[camelCase];
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readPositiveInteger(value: unknown): number | undefined {
  const numeric = readFiniteNumber(value);
  return numeric !== undefined && Number.isInteger(numeric) && numeric > 0 ? numeric : undefined;
}

function readNonNegativeInteger(value: unknown): number | undefined {
  const numeric = readFiniteNumber(value);
  return numeric !== undefined && Number.isInteger(numeric) && numeric >= 0 ? numeric : undefined;
}

function windowMinutesFromSeconds(seconds: number | undefined): number | undefined {
  if (seconds === undefined || seconds <= 0) return undefined;
  return Math.ceil(seconds / 60);
}

function readChatGptAuthClaims(idToken: unknown): Record<string, unknown> | undefined {
  if (typeof idToken !== "string" || idToken.length === 0) return undefined;
  return readRecord(decodeJwtPayload(idToken)?.["https://api.openai.com/auth"]);
}

function codexCredentialIdentity(authJson: string): string | undefined {
  try {
    const record = readRecord(JSON.parse(authJson));
    const tokens = readRecord(record?.tokens);
    if (!readSafeHeaderValue(tokens?.access_token) && !readSafeHeaderValue(record?.OPENAI_API_KEY))
      return undefined;
    // Metadata-only rewrites (last_refresh, email, plan, whitespace) cannot
    // turn the same rejected credentials into a new usable sign-in.
    return createHash("sha256")
      .update(
        JSON.stringify([
          record?.auth_mode,
          record?.OPENAI_API_KEY,
          tokens?.access_token,
          tokens?.refresh_token,
          tokens?.account_id,
        ]),
      )
      .digest("hex");
  } catch {
    return undefined;
  }
}

function extractCodexUsageCredentials(
  authJson: string,
  nowMs: number,
): CodexUsageCredentials | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(authJson) as unknown;
  } catch {
    return undefined;
  }

  const record = readRecord(parsed);
  if (!record || record.auth_mode !== "chatgpt") return undefined;

  const tokens = readRecord(record.tokens);
  const accessToken = readSafeHeaderValue(tokens?.access_token);
  const credentialIdentity = codexCredentialIdentity(authJson);
  if (!tokens || !accessToken || !credentialIdentity) return undefined;

  const authClaims = readChatGptAuthClaims(tokens.id_token);
  const accountId =
    readSafeHeaderValue(tokens.account_id) ?? readSafeHeaderValue(authClaims?.chatgpt_account_id);
  const isFedrampAccount = authClaims?.chatgpt_account_is_fedramp === true;
  const expiresAt = decodeJwtPayload(accessToken)?.exp;
  return {
    credentialIdentity,
    // An expired access token with a refresh token is not a revoked login.
    mayRefresh:
      typeof tokens.refresh_token === "string" &&
      tokens.refresh_token.length > 0 &&
      (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt * 1000 <= nowMs),
    accessToken,
    ...(accountId ? { accountId } : {}),
    isFedrampAccount,
  };
}

const readCodexAuthJson = Effect.fn("readCodexAuthJson")(function* (
  codexSettings: CodexSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  // Provider snapshots normally receive the effective shadow CODEX_HOME from
  // `CodexDriver`; avoid reading a user's default ~/.codex during isolated
  // status tests or low-level helper calls that have not opted into a home.
  if (codexSettings.homePath.trim().length === 0 && !environment.CODEX_HOME?.trim()) {
    return undefined;
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const authPath = resolveCodexAuthFilePath({ path, codexSettings, environment });
  if (!authPath) return undefined;

  const isSymlink = yield* fileSystem.readLink(authPath).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );
  if (isSymlink) {
    return undefined;
  }

  const info = yield* fileSystem.stat(authPath).pipe(Effect.option);
  if (Option.isNone(info) || info.value.type !== "File" || info.value.size > 65_536n)
    return undefined;
  const authJson = yield* fileSystem.readFileString(authPath).pipe(Effect.option);
  return Option.isSome(authJson) && Buffer.byteLength(authJson.value, "utf8") <= 65_536
    ? authJson.value
    : undefined;
});

const readCodexUsageCredentials = (settings: CodexSettings, environment: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const json = yield* readCodexAuthJson(settings, environment);
    const nowMs = yield* Clock.currentTimeMillis;
    return json === undefined ? undefined : extractCodexUsageCredentials(json, nowMs);
  });

/** A private, volatile exact credential revision; never publish or persist it. */
export const readCodexCredentialIdentity = (
  settings: CodexSettings,
  environment: NodeJS.ProcessEnv,
) =>
  readCodexAuthJson(settings, environment).pipe(
    Effect.map((json) => (json === undefined ? undefined : codexCredentialIdentity(json))),
  );

/** Private, volatile comparison key only; never publish or persist this digest. */
export const readCodexUsageIdentity = (settings: CodexSettings, environment: NodeJS.ProcessEnv) =>
  readCodexUsageCredentials(settings, environment).pipe(
    Effect.map((credentials) =>
      credentials
        ? createHash("sha256")
            .update(
              JSON.stringify([
                credentials.accountId,
                credentials.isFedrampAccount,
                // A subject alone cannot distinguish this user's workspaces.
                // Preserve normal refresh only when both account and subject
                // are known; incomplete/opaque credentials fail closed on rotation.
                credentials.accountId
                  ? (decodeJwtPayload(credentials.accessToken)?.sub ?? credentials.accessToken)
                  : credentials.accessToken,
              ]),
            )
            .digest("hex")
        : undefined,
    ),
  );

function mapRawRateLimitWindow(value: unknown): ServerProviderAccountRateLimitWindow | null {
  const record = readRecord(value);
  if (!record) return null;

  const usedPercent = readFiniteNumber(record.used_percent ?? record.usedPercent);
  if (usedPercent === undefined) return null;

  const resetAt = readPositiveInteger(record.reset_at ?? record.resetsAt);
  const windowSeconds = readPositiveInteger(
    record.limit_window_seconds ?? record.limitWindowSeconds,
  );
  const windowDurationMins =
    readPositiveInteger(record.window_duration_mins ?? record.windowDurationMins) ??
    windowMinutesFromSeconds(windowSeconds);

  return {
    usedPercent,
    ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
    ...(resetAt !== undefined ? { resetsAt: resetAt } : {}),
  };
}

function mapRawCredits(value: unknown): ServerProviderAccountRateLimitSnapshot["credits"] {
  if (value === null) return null;
  const record = readRecord(value);
  if (!record) return undefined;
  const hasCredits = record.has_credits ?? record.hasCredits;
  const unlimited = record.unlimited;
  if (typeof hasCredits !== "boolean" || typeof unlimited !== "boolean") {
    return undefined;
  }
  const balance = readTrimmedMetadata(record.balance);
  return {
    hasCredits,
    unlimited,
    ...(balance ? { balance } : {}),
  };
}

function mapRawSpendControlLimit(
  value: unknown,
): ServerProviderAccountRateLimitSnapshot["individualLimit"] {
  if (value === null) return null;
  const record = readRecord(value);
  if (!record) return undefined;
  const limit = readTrimmedMetadata(record.limit);
  const remainingPercent = readFiniteNumber(
    readUsageField(record, "remaining_percent", "remainingPercent"),
  );
  // WHAM uses reset_at; app-server snapshots and older Cafe-compatible usage
  // responses use resets_at/resetsAt. An explicit null or invalid native field
  // must not silently fall back to a contradictory legacy reset timestamp.
  const resetsAt = readNonNegativeInteger(
    record.reset_at !== undefined
      ? record.reset_at
      : readUsageField(record, "resets_at", "resetsAt"),
  );
  const used = readTrimmedMetadata(record.used);
  if (
    !limit ||
    remainingPercent === undefined ||
    resetsAt === undefined ||
    !Number.isSafeInteger(resetsAt) ||
    !used
  ) {
    return undefined;
  }
  const unit = record.unit;
  return {
    limit,
    remainingPercent,
    resetsAt,
    // The raw usage endpoint can return new or malformed unit metadata. Only
    // the documented unit values can identify a currency in the renderer.
    ...(unit === "credit" || unit === "usd" ? { unit } : {}),
    used,
  };
}

function mapRawRateLimitReachedType(value: unknown): string | null | undefined {
  if (value === null) return null;
  const direct = readTrimmedMetadata(value);
  if (direct) return direct;
  const record = readRecord(value);
  return readTrimmedMetadata(record?.kind ?? record?.type);
}

function mapRawRateLimitResetCredits(
  value: unknown,
): ServerProviderAccountRateLimits["rateLimitResetCredits"] | undefined {
  if (value === null) return null;
  const record = readRecord(value);
  if (!record) return undefined;
  const availableCount = readNonNegativeInteger(record.available_count ?? record.availableCount);
  if (availableCount === undefined) return undefined;
  const rawCredits = record.credits;
  return {
    availableCount,
    ...(rawCredits === null
      ? { credits: null }
      : Array.isArray(rawCredits)
        ? {
            credits: rawCredits.map(mapRawRateLimitResetCredit).filter(isRateLimitResetCredit),
          }
        : {}),
  };
}

function isRateLimitResetCredit(
  value: ServerProviderAccountRateLimitResetCredit | null,
): value is ServerProviderAccountRateLimitResetCredit {
  return value !== null;
}

function mapRawRateLimitResetCredit(
  value: unknown,
): ServerProviderAccountRateLimitResetCredit | null {
  const record = readRecord(value);
  if (!record) return null;
  const id = readTrimmedMetadata(record.id);
  const grantedAt = readNonNegativeInteger(record.granted_at ?? record.grantedAt);
  if (!id || grantedAt === undefined) return null;
  const resetType = readTrimmedMetadata(record.reset_type ?? record.resetType);
  const status = readTrimmedMetadata(record.status);
  const expiresAt = readNonNegativeInteger(record.expires_at ?? record.expiresAt);
  const title = readTrimmedMetadata(record.title);
  const description = readTrimmedMetadata(record.description);
  return {
    id,
    resetType:
      resetType === "codexRateLimits" || resetType === "codex_rate_limits"
        ? "codexRateLimits"
        : "unknown",
    status:
      status === "available" ||
      status === "redeeming" ||
      status === "redeemed" ||
      status === "unknown"
        ? status
        : "unknown",
    grantedAt,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
  };
}

function mapRawRateLimitSnapshot(input: {
  readonly limitId: string;
  readonly limitName?: string | undefined;
  readonly rateLimit: unknown;
  readonly credits?: unknown;
  readonly normalModelSlug?: unknown;
  readonly planType?: string | undefined;
  readonly rateLimitReachedType?: string | null | undefined;
  readonly spendControl?: unknown;
  readonly spendControlReached?: unknown;
  readonly individualLimit?: unknown;
}): ServerProviderAccountRateLimitSnapshot {
  const rateLimit = readRecord(input.rateLimit);
  const primary = mapRawRateLimitWindow(rateLimit?.primary_window ?? rateLimit?.primary);
  const secondary = mapRawRateLimitWindow(rateLimit?.secondary_window ?? rateLimit?.secondary);
  const credits = mapRawCredits(input.credits);
  const normalModelSlug = readNullableMetadata(input.normalModelSlug);
  // Codex rust-v0.159.0 (687a119f), backend-client/src/client.rs,
  // make_rate_limit_snapshot/map_individual_limit read WHAM's nested
  // spend_control.{reached,individual_limit}, not the flattened app-server
  // spelling. Prefer that authoritative container whenever it is present,
  // including null/malformed values; otherwise retain older flattened usage
  // responses. Every input here belongs to this exact bucket, never its parent.
  const spendControl = readRecord(input.spendControl);
  const rawSpendControlReached =
    input.spendControl === null
      ? null
      : input.spendControl !== undefined
        ? spendControl?.reached
        : input.spendControlReached !== undefined
          ? input.spendControlReached
          : rateLimit && readUsageField(rateLimit, "spend_control_reached", "spendControlReached");
  const spendControlReached =
    rawSpendControlReached === null || typeof rawSpendControlReached === "boolean"
      ? rawSpendControlReached
      : undefined;
  const individualLimit = mapRawSpendControlLimit(
    input.spendControl === null
      ? null
      : input.spendControl !== undefined
        ? spendControl && readUsageField(spendControl, "individual_limit", "individualLimit")
        : input.individualLimit !== undefined
          ? input.individualLimit
          : rateLimit && readUsageField(rateLimit, "individual_limit", "individualLimit"),
  );

  return {
    limitId: input.limitId,
    ...(input.limitName ? { limitName: input.limitName } : {}),
    ...(normalModelSlug !== undefined ? { normalModelSlug } : {}),
    ...(input.planType ? { planType: input.planType } : {}),
    ...(input.rateLimitReachedType !== undefined
      ? { rateLimitReachedType: input.rateLimitReachedType }
      : {}),
    ...(spendControlReached !== undefined ? { spendControlReached } : {}),
    ...(individualLimit !== undefined ? { individualLimit } : {}),
    ...(primary ? { primary } : {}),
    ...(secondary ? { secondary } : {}),
    ...(credits !== undefined ? { credits } : {}),
  };
}

function parseCodexAccountRateLimitsPayload(
  payload: unknown,
  checkedAt: string,
): ServerProviderAccountRateLimits | undefined {
  const record = readRecord(payload);
  if (!record) return undefined;

  const planType = readTrimmedMetadata(record.plan_type ?? record.planType);
  const rateLimitReachedType = mapRawRateLimitReachedType(
    readUsageField(record, "rate_limit_reached_type", "rateLimitReachedType"),
  );
  const rateLimitResetCredits = mapRawRateLimitResetCredits(
    record.rate_limit_reset_credits ?? record.rateLimitResetCredits,
  );
  const primarySnapshot = mapRawRateLimitSnapshot({
    limitId: "codex",
    rateLimit: record.rate_limit ?? record.rateLimit,
    credits: record.credits,
    normalModelSlug: readUsageField(record, "normal_model_slug", "normalModelSlug"),
    spendControl: readUsageField(record, "spend_control", "spendControl"),
    spendControlReached: readUsageField(record, "spend_control_reached", "spendControlReached"),
    individualLimit: readUsageField(record, "individual_limit", "individualLimit"),
    ...(planType ? { planType } : {}),
    ...(rateLimitReachedType !== undefined ? { rateLimitReachedType } : {}),
  });
  const rateLimitsByLimitId: Record<string, ServerProviderAccountRateLimitSnapshot> = {
    codex: primarySnapshot,
  };

  const additionalRateLimits = record.additional_rate_limits ?? record.additionalRateLimits;
  if (Array.isArray(additionalRateLimits)) {
    for (const entry of additionalRateLimits) {
      const additional = readRecord(entry);
      const limitId = readTrimmedMetadata(
        additional?.metered_feature ?? additional?.meteredFeature,
      );
      if (!additional || !limitId) {
        continue;
      }
      const additionalSnapshot = mapRawRateLimitSnapshot({
        limitId,
        limitName: readTrimmedMetadata(additional.limit_name ?? additional.limitName),
        rateLimit: additional.rate_limit ?? additional.rateLimit,
        normalModelSlug: readUsageField(additional, "normal_model_slug", "normalModelSlug"),
        // Additional quotas are independent buckets. Only carry credits and
        // reached reasons explicitly present on this bucket; a main-account
        // balance or exhausted state is not evidence about an alias quota.
        credits: additional.credits,
        rateLimitReachedType: mapRawRateLimitReachedType(
          readUsageField(additional, "rate_limit_reached_type", "rateLimitReachedType"),
        ),
        spendControl: readUsageField(additional, "spend_control", "spendControl"),
        spendControlReached: readUsageField(
          additional,
          "spend_control_reached",
          "spendControlReached",
        ),
        individualLimit: readUsageField(additional, "individual_limit", "individualLimit"),
        ...(planType ? { planType } : {}),
      });
      // Provider-supplied quota names are inert record keys. Define an own
      // property so a literal __proto__ bucket cannot invoke a prototype setter
      // and silently turn its metadata into inherited account fields.
      Object.defineProperty(rateLimitsByLimitId, limitId, {
        value: additionalSnapshot,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  return {
    rateLimits: rateLimitsByLimitId.codex ?? primarySnapshot,
    rateLimitsByLimitId,
    ...(rateLimitResetCredits !== undefined ? { rateLimitResetCredits } : {}),
    checkedAt,
  };
}

async function fetchCodexAccountRateLimits(input: {
  readonly credentials: CodexUsageCredentials;
  readonly checkedAt: string;
}): Promise<ServerProviderAccountRateLimits | "authentication-rejected" | undefined> {
  try {
    // Upstream Codex 0.143.0 fetches ChatGPT-backed account usage from
    // `{chatgpt_base_url}/wham/usage` via BackendClient::get_rate_limits_many
    // and sends Authorization plus ChatGPT-Account-ID when available. Cafe's
    // provider badge path intentionally avoids spawning a hidden app-server, so
    // this lightweight probe mirrors that HTTP request shape without logging or
    // returning any credential-bearing fields.
    const headers: Record<string, string> = {
      authorization: `Bearer ${input.credentials.accessToken}`,
      originator: CODEX_ORIGINATOR,
      "user-agent": `${CODEX_ORIGINATOR}/${APPLICATION_VERSION}`,
    };
    if (input.credentials.accountId) {
      headers["ChatGPT-Account-ID"] = input.credentials.accountId;
    }
    if (input.credentials.isFedrampAccount) {
      headers["X-OpenAI-Fedramp"] = "true";
    }

    const response = await fetch(CODEX_CHATGPT_USAGE_URL, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(CODEX_ACCOUNT_RATE_LIMIT_TIMEOUT_MS),
    });
    if (!response.ok) {
      return response.status === 401 && !input.credentials.mayRefresh
        ? "authentication-rejected"
        : undefined;
    }
    return parseCodexAccountRateLimitsPayload(await response.json(), input.checkedAt);
  } catch {
    return undefined;
  }
}

/**
 * Read only the redacted ChatGPT account-usage snapshot used by Codex.
 *
 * This deliberately performs no Codex CLI or app-server process operation.
 * Callers must continue to use the full provider-status path when they need
 * installation, version, or authentication truth. Credentials stay inside
 * this module and only the schema-bounded usage summary is returned.
 */
export const readCodexAccountRateLimits = Effect.fn("readCodexAccountRateLimits")(function* (
  codexSettings: CodexSettings,
  environment: NodeJS.ProcessEnv,
  checkedAt: string,
  onAuthenticationRejected?: (credentialIdentity: string) => Effect.Effect<void>,
): Effect.fn.Return<
  ServerProviderAccountRateLimits | undefined,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const credentials = yield* readCodexUsageCredentials(codexSettings, environment);
  if (!credentials) {
    return undefined;
  }
  const result = yield* Effect.promise(() =>
    fetchCodexAccountRateLimits({ credentials, checkedAt }),
  );
  if (result === "authentication-rejected") {
    if (
      onAuthenticationRejected &&
      (yield* readCodexCredentialIdentity(codexSettings, environment)) ===
        credentials.credentialIdentity
    )
      yield* onAuthenticationRejected(credentials.credentialIdentity);
    return undefined;
  }
  return result;
});

function mapCodexModelCapabilities(
  model: CodexSchema.V2ModelListResponse__Model,
): ModelCapabilities {
  const reasoningOptions = model.supportedReasoningEfforts.map(({ reasoningEffort }) =>
    reasoningEffort === model.defaultReasoningEffort
      ? {
          id: reasoningEffort,
          label: reasoningEffortLabel(reasoningEffort),
          isDefault: true,
        }
      : {
          id: reasoningEffort,
          label: reasoningEffortLabel(reasoningEffort),
        },
  );
  const defaultReasoning = reasoningOptions.find((option) => option.isDefault)?.id;
  const daybreak = makeCodexDaybreakDescriptor(model.availableAccessPrograms?.cyber);
  // Match ModelPreset::supports_fast_mode in Codex rust-v0.153.3
  // (codex-rs/protocol/src/openai_models.rs). Current catalogues advertise
  // the wire id in serviceTiers; older providers may supply only the
  // deprecated additionalSpeedTiers alias. Either is authoritative evidence.
  // An explicitly empty modern list revokes all paid choices. The deprecated
  // alias is compatibility evidence only when the new field is absent.
  const advertisedTiers =
    model.serviceTiers ??
    ((model.additionalSpeedTiers ?? []).includes("fast")
      ? [{ id: "priority", name: "Fast", description: "Priority service tier" }]
      : []);
  const seenTierIds = new Set<string>(["default"]);
  const tiers = advertisedTiers.slice(0, 32).flatMap((tier) => {
    if (
      !/^[a-z][a-z0-9_-]{0,63}$/.test(tier.id) ||
      seenTierIds.has(tier.id) ||
      tier.name.length === 0 ||
      tier.name.length > 80 ||
      /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(tier.name)
    )
      return [];
    seenTierIds.add(tier.id);
    return [{ id: tier.id, label: tier.name.trim() || tier.id }];
  });
  return createModelCapabilities({
    // Official model/list defaults omitted modalities to text and image for
    // older servers; an explicit text-only response must survive the mapping.
    inputModalities: (
      model.inputModalities ??
      (model.model === "gpt-5.3-codex-spark" ? ["text"] : ["text", "image"])
    ).filter(
      (modality): modality is "text" | "image" => modality === "text" || modality === "image",
    ),
    optionDescriptors: [
      ...(reasoningOptions.length > 0
        ? [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select" as const,
              options: reasoningOptions,
              ...(defaultReasoning ? { currentValue: defaultReasoning } : {}),
            },
          ]
        : []),
      {
        id: "serviceTier",
        label: "Service tier",
        description:
          "Provider-advertised routing. Availability and charges depend on your account.",
        type: "select" as const,
        // Cafe defaults Fast to Off. Serialize Standard explicitly instead of
        // omitting the request and inheriting a native paid-priority setting.
        // Advertised tier order never supplies consent to a paid default.
        currentValue: "default",
        options: [{ id: "default", label: "Standard", isDefault: true }, ...tiers],
      },
      ...(daybreak ? [daybreak] : []),
    ],
  });
}

const toDisplayName = (model: CodexSchema.V2ModelListResponse__Model): string => {
  // Capitalize 'gpt' to 'GPT-' and capitalize any letter following a dash
  return model.displayName
    .replace(/^gpt/i, "GPT") // Handle start with 'gpt' or 'GPT'
    .replace(/-([a-z])/g, (_, c) => "-" + c.toUpperCase());
};

function makeStaticCodexReasoningCapabilities(input: {
  readonly defaultEffort: CodexSchema.V2ModelListResponse__ReasoningEffort;
  readonly supportedEfforts?: ReadonlyArray<CodexSchema.V2ModelListResponse__ReasoningEffort>;
  readonly supportsFastMode?: boolean;
}): ModelCapabilities {
  const supportedEfforts = input.supportedEfforts ?? ["low", "medium", "high", "xhigh"];
  return createModelCapabilities({
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select" as const,
        options: supportedEfforts.map((reasoningEffort) =>
          reasoningEffort === input.defaultEffort
            ? {
                id: reasoningEffort,
                label: reasoningEffortLabel(reasoningEffort),
                isDefault: true,
              }
            : {
                id: reasoningEffort,
                label: reasoningEffortLabel(reasoningEffort),
              },
        ),
        currentValue: input.defaultEffort,
      },
      ...(input.supportsFastMode
        ? [
            {
              id: "fastMode",
              label: "Fast Mode",
              type: "boolean" as const,
              currentValue: false,
            },
          ]
        : []),
    ],
  });
}

const CODEX_STANDARD_REASONING_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
const CODEX_MAX_REASONING_EFFORTS = [...CODEX_STANDARD_REASONING_EFFORTS, "max"] as const;
// Mirrors Codex app-server `model/list` from codex-cli 0.153.4. The live
// app-server response remains authoritative when available; this fallback keeps
// fresh installs usable before the full Codex probe refreshes provider cache.
const CODEX_ULTRA_REASONING_EFFORTS = [...CODEX_MAX_REASONING_EFFORTS, "ultra"] as const;

/**
 * Current native model guides expose these controls without promising one
 * account-independent effort or paid routing default. Keep effort inherited
 * until model/list supplies the selected account's actual metadata. Standard
 * routing remains explicit so adding a catalogue row cannot opt into charges.
 */
function inheritedCodexReasoningCapabilities(): ModelCapabilities {
  return createModelCapabilities({
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select",
        options: CODEX_ULTRA_REASONING_EFFORTS.map((effort) => ({
          id: effort,
          label: reasoningEffortLabel(effort),
        })),
      },
      {
        id: "serviceTier",
        label: "Service tier",
        type: "select",
        currentValue: "default",
        options: [{ id: "default", label: "Standard", isDefault: true }],
      },
    ],
  });
}

// The current native Codex guide lists GPT-6.3 Astra and both GPT-6.2 IDs. Its
// account/client-selected effort is intentionally not taken from API defaults:
// https://learn.chatgpt.com/docs/models
// Fallback presence is discovery metadata, not fresh entitlement. The exact
// account's live model/list still owns visibility and all reported controls.
const ASTRA_63_CODEX_MODEL: ServerProviderModel = {
  slug: "gpt-6.3-astra",
  name: "GPT-6.3-Astra",
  isCustom: false,
  capabilities: {
    ...inheritedCodexReasoningCapabilities(),
    inputModalities: ["text", "image"],
  },
};
const ASTRA_62_CODEX_MODEL: ServerProviderModel = {
  slug: "gpt-6.2-astra",
  name: "GPT-6.2-Astra",
  isCustom: false,
  capabilities: {
    ...inheritedCodexReasoningCapabilities(),
    inputModalities: ["text", "image"],
  },
};
const SOL_62_CODEX_MODEL: ServerProviderModel = {
  slug: "gpt-6.2-sol",
  name: "GPT-6.2-Sol",
  isCustom: false,
  capabilities: {
    ...inheritedCodexReasoningCapabilities(),
    inputModalities: ["text", "image"],
  },
};

// Codex 0.153.4 promotes Astra from hidden to listed in models-manager/models.json.
// Share its bundled controls between cold-start discovery and explicitly added
// custom entries. An authenticated live row still owns visibility and defaults.
const ASTRA_CODEX_MODEL: ServerProviderModel = {
  slug: "gpt-6-astra",
  name: "GPT-6-Astra",
  isCustom: false,
  capabilities: makeStaticCodexReasoningCapabilities({
    defaultEffort: "low",
    supportedEfforts: CODEX_ULTRA_REASONING_EFFORTS,
    supportsFastMode: true,
  }),
};
// Native Codex 0.159.1 advertises Low through Ultra with Low as its default:
// https://github.com/openai/codex/blob/8e68a98ef03cdde76d2e6800791ebdf1b3b95b24/codex-rs/models-manager/models.json
// These are Codex controls, not the separate API model's effort defaults or
// context maximum. Live discovery remains authoritative (including Bedrock's
// narrower controls).
const SOL_61_CODEX_MODEL: ServerProviderModel = {
  slug: "gpt-6.1-sol",
  name: "GPT-6.1-Sol",
  isCustom: false,
  capabilities: {
    ...makeStaticCodexReasoningCapabilities({
      defaultEffort: "low",
      supportedEfforts: CODEX_ULTRA_REASONING_EFFORTS,
      supportsFastMode: true,
    }),
    inputModalities: ["text", "image"],
  },
};
// The current Codex host advertises Terra's Low-through-Ultra controls.
// Its account-specific default and paid tiers are not established by the API
// model page: keep the effort unset and routing Standard until this particular
// provider supplies a live catalogue. Live metadata remains authoritative.
const TERRA_61_CODEX_MODEL: ServerProviderModel = {
  slug: "gpt-6.1-terra",
  name: "GPT-6.1-Terra",
  isCustom: false,
  capabilities: inheritedCodexReasoningCapabilities(),
};
// Codex's published model guide (verified 2026-09-23) lists Sol's CLI efforts
// through Ultra with Medium as default, and Luna through Max only:
// https://learn.chatgpt.com/docs/models
// These fallbacks cover cold starts/custom entries while rollout catalogues
// catch up. Live model/list still owns availability, effort and speed controls.
// Do not infer a Codex context budget from the separate API context maximum.
const SOL_CODEX_MODEL: ServerProviderModel = {
  slug: "gpt-6-sol",
  name: "GPT-6-Sol",
  isCustom: false,
  capabilities: makeStaticCodexReasoningCapabilities({
    defaultEffort: "medium",
    supportedEfforts: CODEX_ULTRA_REASONING_EFFORTS,
    supportsFastMode: true,
  }),
};
const LUNA_CODEX_MODEL: ServerProviderModel = {
  slug: "gpt-6-luna",
  name: "GPT-6-Luna",
  isCustom: false,
  capabilities: makeStaticCodexReasoningCapabilities({
    defaultEffort: "medium",
    supportedEfforts: CODEX_MAX_REASONING_EFFORTS,
    supportsFastMode: true,
  }),
};
const KNOWN_CUSTOM_CODEX_MODELS: ReadonlyMap<string, ServerProviderModel> = new Map([
  [ASTRA_CODEX_MODEL.slug, { ...ASTRA_CODEX_MODEL, isCustom: true }],
  [ASTRA_63_CODEX_MODEL.slug, { ...ASTRA_63_CODEX_MODEL, isCustom: true }],
  [ASTRA_62_CODEX_MODEL.slug, { ...ASTRA_62_CODEX_MODEL, isCustom: true }],
  [SOL_62_CODEX_MODEL.slug, { ...SOL_62_CODEX_MODEL, isCustom: true }],
  [SOL_61_CODEX_MODEL.slug, { ...SOL_61_CODEX_MODEL, isCustom: true }],
  [TERRA_61_CODEX_MODEL.slug, { ...TERRA_61_CODEX_MODEL, isCustom: true }],
  [SOL_CODEX_MODEL.slug, { ...SOL_CODEX_MODEL, isCustom: true }],
  [LUNA_CODEX_MODEL.slug, { ...LUNA_CODEX_MODEL, isCustom: true }],
]);

// Lightweight provider status deliberately avoids `codex app-server`; keep a
// conservative model fallback so a fresh install still has selectable Codex
// models before the full app-server diagnostic path has ever populated cache.
const STATIC_CODEX_MODELS: ReadonlyArray<ServerProviderModel> = [
  { ...SOL_62_CODEX_MODEL, isDefault: true },
  ASTRA_63_CODEX_MODEL,
  ASTRA_62_CODEX_MODEL,
  ASTRA_CODEX_MODEL,
  SOL_61_CODEX_MODEL,
  TERRA_61_CODEX_MODEL,
  SOL_CODEX_MODEL,
  LUNA_CODEX_MODEL,
  {
    slug: "gpt-5.6-sol",
    name: "GPT-5.6-Sol",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "low",
      supportedEfforts: CODEX_ULTRA_REASONING_EFFORTS,
      supportsFastMode: true,
    }),
  },
  {
    slug: "gpt-5.6-terra",
    name: "GPT-5.6-Terra",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "medium",
      supportedEfforts: CODEX_ULTRA_REASONING_EFFORTS,
      supportsFastMode: true,
    }),
  },
  {
    slug: "gpt-5.6-luna",
    name: "GPT-5.6-Luna",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "medium",
      supportedEfforts: CODEX_MAX_REASONING_EFFORTS,
      supportsFastMode: true,
    }),
  },
  {
    slug: "gpt-5.5",
    name: "GPT-5.5",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "medium",
      supportedEfforts: CODEX_STANDARD_REASONING_EFFORTS,
      supportsFastMode: true,
    }),
  },
  {
    slug: "gpt-5.4",
    name: "GPT-5.4",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "medium",
      supportedEfforts: CODEX_STANDARD_REASONING_EFFORTS,
      supportsFastMode: true,
    }),
  },
  {
    slug: "gpt-5.4-mini",
    name: "GPT-5.4-Mini",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "medium",
      supportedEfforts: CODEX_STANDARD_REASONING_EFFORTS,
    }),
  },
  {
    slug: "gpt-5.3-codex-spark",
    name: "GPT-5.3-Codex-Spark",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "high",
      supportedEfforts: CODEX_STANDARD_REASONING_EFFORTS,
    }),
  },
];

// These built-ins were retired specifically from ChatGPT-authenticated Codex
// in the official model guide, most recently GPT-5.5 on October 14, 2026:
// https://learn.chatgpt.com/docs/models
// This is a finite fallback correction, not a native availability denylist or
// a clock-driven saved-setting migration. API/unknown accounts and native
// catalogues retain their existing rows, and explicit custom requests survive.
const RETIRED_CHATGPT_FALLBACK_CODEX_MODELS = new Set([
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.3-codex-spark",
]);
const STATIC_CUSTOM_CODEX_MODELS: ReadonlyMap<string, ServerProviderModel> = new Map(
  STATIC_CODEX_MODELS.map(({ isDefault: _isDefault, ...model }) => [
    model.slug,
    { ...model, isCustom: true },
  ]),
);

function ownCodexProbeField(value: unknown, key: string): unknown {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    // Diagnostic metadata cannot invoke getters or make a hostile/revoked
    // descriptor proxy fail a provider status operation.
    return undefined;
  }
}

function codexModelCatalogSourceFromProbe(
  snapshot: unknown,
): ServerProvider["codexModelCatalogSource"] {
  const source = ownCodexProbeField(snapshot, "codexModelCatalogSource");
  return source === "fallback" || source === "native" ? source : undefined;
}

function parseCodexModelListResponse(
  response: CodexSchema.V2ModelListResponse,
): ReadonlyArray<ServerProviderModel> {
  return response.data.map((model) => ({
    slug: model.model,
    name: toDisplayName(model),
    isCustom: false,
    ...(model.isDefault ? { isDefault: true } : {}),
    capabilities: mapCodexModelCapabilities(model),
  }));
}

function appendCustomCodexModels(
  models: ReadonlyArray<ServerProviderModel>,
  customModels: ReadonlyArray<string>,
  knownCustomModels: ReadonlyMap<string, ServerProviderModel> = KNOWN_CUSTOM_CODEX_MODELS,
): ReadonlyArray<ServerProviderModel> {
  // Filter cached rows as well as live discovery. Stored chat selections stay
  // readable, but neither a stale catalog nor a custom entry reintroduces aliases.
  models = models.filter((model) => !isCodexDaybreakAlias(model.slug));
  if (customModels.length === 0) {
    return models;
  }

  const seen = new Set(models.map((model) => model.slug));
  const fallbackCapabilities = models.find((model) => model.capabilities)?.capabilities ?? null;
  const customEntries: ServerProviderModel[] = [];
  for (const rawModel of customModels) {
    const slug = rawModel.trim();
    if (!slug || seen.has(slug) || isCodexDaybreakAlias(slug)) {
      continue;
    }
    seen.add(slug);
    const knownCustomModel = knownCustomModels.get(slug);
    if (knownCustomModel) {
      customEntries.push(knownCustomModel);
      continue;
    }
    customEntries.push({
      slug,
      name: slug,
      isCustom: true,
      capabilities: fallbackCapabilities
        ? {
            ...fallbackCapabilities,
            // A hand-entered model id cannot borrow another model's paid routing.
            ...(fallbackCapabilities.optionDescriptors
              ? {
                  optionDescriptors: fallbackCapabilities.optionDescriptors.filter(
                    (entry) => entry.id !== "serviceTier" && entry.id !== "cyberAccessProgram",
                  ),
                }
              : {}),
          }
        : null,
    });
  }
  return customEntries.length === 0 ? models : [...models, ...customEntries];
}

function parseCodexSkillsListResponse(
  response: CodexSchema.V2SkillsListResponse,
  cwd: string,
): ReadonlyArray<ServerProviderSkill> {
  const matchingEntry = response.data.find((entry) => entry.cwd === cwd);
  const skills = matchingEntry
    ? matchingEntry.skills
    : response.data.flatMap((entry) => entry.skills);

  return skills.map((skill) => {
    const shortDescription =
      skill.shortDescription ?? skill.interface?.shortDescription ?? undefined;

    const parsedSkill: Types.Mutable<ServerProviderSkill> = {
      name: skill.name,
      path: skill.path,
      enabled: skill.enabled,
    };

    if (skill.description) {
      parsedSkill.description = skill.description;
    }
    if (skill.pluginId?.trim()) {
      // Codex 0.150 makes plugin ownership explicit. Preserve the provider's
      // stable plugin id instead of forcing the renderer to infer ownership
      // from a platform-specific cache path.
      parsedSkill.pluginId = skill.pluginId.trim();
    }
    if (skill.scope) {
      parsedSkill.scope = skill.scope;
    }
    if (skill.interface?.displayName) {
      parsedSkill.displayName = skill.interface.displayName;
    }
    if (shortDescription) {
      parsedSkill.shortDescription = shortDescription;
    }

    return parsedSkill;
  });
}

// Model picker refreshes are fed by provider-owned, opaque cursor pages. Keep
// both network/process work and retained memory finite even if a future or
// compromised provider repeats cursors, ignores its own page size, or exposes
// an unexpectedly large catalogue.
export const CODEX_MODEL_LIST_MAX_PAGES = 32;
export const CODEX_MODEL_LIST_MAX_MODELS = 512;
const CODEX_MODEL_LIST_PAGE_SIZE = 100;
const CODEX_MODEL_LIST_CHILD_TERMINATION_GRACE = Duration.seconds(1);

export const requestAllCodexModelsWithClient = Effect.fn("requestAllCodexModels")(function* (
  client: CodexClient.CodexAppServerClientShape,
) {
  const models: ServerProviderModel[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < CODEX_MODEL_LIST_MAX_PAGES; pageIndex += 1) {
    const remainingCapacity = CODEX_MODEL_LIST_MAX_MODELS - models.length;
    const response: CodexSchema.V2ModelListResponse = yield* client.request("model/list", {
      limit: Math.min(CODEX_MODEL_LIST_PAGE_SIZE, remainingCapacity),
      ...(cursor !== undefined ? { cursor } : {}),
    });
    const pageModels = parseCodexModelListResponse(response);
    if (pageModels.length > remainingCapacity) {
      return yield* Effect.fail(
        CodexErrors.CodexAppServerRequestError.internalError(
          "Codex model catalogue exceeded Cafe's bounded model limit",
        ),
      );
    }
    models.push(...pageModels);

    const nextCursor = response.nextCursor ?? undefined;
    if (nextCursor === undefined || nextCursor.length === 0) {
      // Hidden aliases still count toward the native catalogue bounds.
      return models.filter((model) => !isCodexDaybreakAlias(model.slug));
    }
    if (models.length >= CODEX_MODEL_LIST_MAX_MODELS) {
      return yield* Effect.fail(
        CodexErrors.CodexAppServerRequestError.internalError(
          "Codex model catalogue exceeded Cafe's bounded model limit",
        ),
      );
    }
    if (seenCursors.has(nextCursor)) {
      return yield* Effect.fail(
        CodexErrors.CodexAppServerRequestError.internalError(
          "Codex model catalogue pagination returned a repeated cursor",
        ),
      );
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return yield* Effect.fail(
    CodexErrors.CodexAppServerRequestError.internalError(
      "Codex model catalogue exceeded Cafe's bounded page limit",
    ),
  );
});

export function makeCodexModelListCommand(input: {
  readonly binaryPath: string;
  readonly homePath?: string;
  readonly cwd: string;
  readonly environment?: NodeJS.ProcessEnv;
}): ChildProcess.StandardCommand {
  const resolvedHomePath = input.homePath ? expandHomePath(input.homePath) : undefined;
  return makeCodexCommand(input.binaryPath, ["app-server"], {
    cwd: input.cwd,
    env: {
      ...(input.environment ?? process.env),
      ...(resolvedHomePath ? { CODEX_HOME: resolvedHomePath } : {}),
    },
    // Match disposable CLI probe ownership: isolate the POSIX child tree and
    // leave an unconditional SIGKILL scope-finalizer backstop. The explicit
    // cleanup below still gives the provider one bounded graceful interval.
    killSignal: "SIGKILL",
    detached: process.platform !== "win32",
  });
}

export function finalizeCodexModelListRefresh(
  upstreamModels: ReadonlyArray<ServerProviderModel>,
  customModels: ReadonlyArray<string>,
): ReadonlyArray<ServerProviderModel> | undefined {
  // Custom settings supplement provider truth; they cannot manufacture a
  // successful refresh when the provider returned an empty catalogue.
  return upstreamModels.length === 0
    ? undefined
    : appendCustomCodexModels(upstreamModels, customModels);
}

/**
 * Run one explicitly requested metadata/account operation in a disposable
 * app-server. Model discovery, browser login and earned-reset dialogs share startup,
 * initialization and tree-aware cleanup; the callback selects the narrow RPCs
 * appropriate to that gesture. No thread is started here. The caller owns the
 * scope and timeout so an unresponsive child is interrupted and reaped.
 */
export const withCodexMetadataClient = <A, E, R>(
  input: {
    readonly binaryPath: string;
    readonly homePath?: string;
    readonly cwd: string;
    readonly customModels?: ReadonlyArray<string>;
    readonly environment?: NodeJS.ProcessEnv;
    readonly onTermination?: () => Effect.Effect<void>;
  },
  use: (client: CodexClient.CodexAppServerClientShape) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const command = yield* Effect.try({
      try: () => makeCodexModelListCommand(input),
      catch: (cause) => new CodexErrors.CodexAppServerSpawnError({ cause }),
    });
    return yield* Effect.acquireUseRelease(
      spawner.spawn(command).pipe(
        Effect.mapError(
          (cause) =>
            // Deliberately omit the configured binary/home paths. Picker refresh
            // failures are logged only as a fixed phase marker by the driver.
            new CodexErrors.CodexAppServerSpawnError({ cause }),
        ),
      ),
      (child) =>
        Effect.gen(function* () {
          const clientContext = yield* Layer.build(
            CodexClient.layerChildProcess(child, {
              // The protocol's default decoder diagnostic includes rejected wire
              // JSON even with incoming logging disabled. Metadata may contain
              // private skill paths or account fields; keep this disposable path
              // content-free on success AND malformed responses. Callers retain
              // their fixed phase/outcome diagnostics without provider payloads.
              logger: () => Effect.void,
              ...(input.onTermination ? { onTermination: input.onTermination } : {}),
            }),
          );
          const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
            Effect.provide(clientContext),
          );

          yield* client.request("initialize", buildCodexInitializeParams());
          yield* client.notify("initialized", undefined);
          return yield* use(client);
        }),
      // Effect's process scope sends the configured SIGKILL as a final backstop,
      // but its force-kill timeout does not bound the later exit wait. The
      // acquire/use/release bracket closes the post-spawn interruption gap and
      // explicitly waits for TERM, then KILL, before scope release.
      (child) => terminateProbeChild(child, CODEX_MODEL_LIST_CHILD_TERMINATION_GRACE),
    );
  });

export const readCodexAppServerModels = (
  input: Parameters<typeof makeCodexModelListCommand>[0] & {
    readonly customModels?: ReadonlyArray<string>;
  },
) =>
  withCodexMetadataClient(input, (client) =>
    requestAllCodexModelsWithClient(client).pipe(
      Effect.map((models) => finalizeCodexModelListRefresh(models, input.customModels ?? [])),
    ),
  );

export function buildCodexInitializeParams(options?: {
  readonly requiredHumanApproval?: boolean;
}): CodexSchema.V1InitializeParams {
  return {
    clientInfo: {
      name: "cafecode_desktop",
      title: "Cafe Code Desktop",
      version: APPLICATION_VERSION,
    },
    capabilities: {
      experimentalApi: true,
      // Only the session connection with a human approval handler opts in.
      // Metadata/history clients must not receive replayed approval requests.
      ...(options?.requiredHumanApproval ? { requiredHumanApproval: true } : {}),
    },
  };
}

const probeCodexAppServerProvider = Effect.fn("probeCodexAppServerProvider")(function* (input: {
  readonly binaryPath: string;
  readonly homePath?: string;
  readonly cwd: string;
  readonly customModels?: ReadonlyArray<string>;
  readonly environment?: NodeJS.ProcessEnv;
}) {
  // `~` is not shell-expanded when env vars are set via `child_process.spawn`,
  // so `CODEX_HOME=~/.codex_work` would reach codex verbatim and trip
  // "CODEX_HOME points to '~/.codex_work', but that path does not exist".
  // Expand here for parity with `CodexTextGeneration`/`CodexSessionRuntime`.
  const resolvedHomePath = input.homePath ? expandHomePath(input.homePath) : undefined;
  const clientContext = yield* Layer.build(
    CodexClient.layerCommand({
      command: input.binaryPath,
      args: ["app-server"],
      cwd: input.cwd,
      env: {
        ...(input.environment ?? process.env),
        ...(resolvedHomePath ? { CODEX_HOME: resolvedHomePath } : {}),
      },
    }),
  );
  const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
    Effect.provide(clientContext),
  );

  const initialize = yield* client.request("initialize", {
    clientInfo: {
      name: "cafecode_desktop",
      title: "Cafe Code Desktop",
      version: "0.1.0",
    },
    capabilities: {
      experimentalApi: true,
    },
  });
  yield* client.notify("initialized", undefined);

  // Extract the version string after the first '/' in userAgent, up to the next space or the end
  const versionMatch = initialize.userAgent.match(/\/([^\s]+)/);
  const version = versionMatch ? versionMatch[1] : undefined;

  const accountResponse = yield* client.request("account/read", {});
  if (!accountResponse.account && accountResponse.requiresOpenaiAuth) {
    return {
      account: accountResponse,
      version,
      models: appendCustomCodexModels([], input.customModels ?? []),
      skills: [],
      codexModelCatalogSource: "fallback",
    } satisfies CodexAppServerProviderSnapshot;
  }

  const rateLimitsCheckedAt = DateTime.formatIso(yield* DateTime.now);
  const accountRateLimits = accountResponse.account
    ? yield* client.request("account/rateLimits/read", undefined).pipe(
        Effect.map((response) => codexAppServerRateLimitsToServer(response, rateLimitsCheckedAt)),
        Effect.option,
      )
    : Option.none<ServerProviderAccountRateLimits>();

  const [skillsResponse, models] = yield* Effect.all(
    [
      client.request("skills/list", {
        cwds: [input.cwd],
      }),
      requestAllCodexModelsWithClient(client),
    ],
    { concurrency: "unbounded" },
  );

  return {
    account: accountResponse,
    ...(Option.isSome(accountRateLimits) ? { accountRateLimits: accountRateLimits.value } : {}),
    version,
    models: appendCustomCodexModels(models, input.customModels ?? []),
    skills: parseCodexSkillsListResponse(skillsResponse, input.cwd),
    codexModelCatalogSource: "native",
  } satisfies CodexAppServerProviderSnapshot;
});

const emptyCodexModelsFromSettings = (codexSettings: CodexSettings): ServerProvider["models"] =>
  codexSettings.customModels
    .map((model) => model.trim())
    .filter((model, index, models) => model.length > 0 && models.indexOf(model) === index)
    .map((model) => ({
      slug: model,
      name: model,
      isCustom: true,
      capabilities: null,
    }));

export const fallbackCodexModelsFromSettings = (
  codexSettings: CodexSettings,
  auth?: unknown,
): ServerProvider["models"] => {
  // Only conclusive current authentication qualifies this account-scoped
  // fallback filter. Inherited/accessor fields and legacy unknown status do
  // not lend ChatGPT policy to API accounts or unavailable authentication.
  const chatGptAuthenticated =
    ownCodexProbeField(auth, "status") === "authenticated" &&
    ownCodexProbeField(auth, "type") === "chatgpt";
  const models = chatGptAuthenticated
    ? STATIC_CODEX_MODELS.filter((model) => !RETIRED_CHATGPT_FALLBACK_CODEX_MODELS.has(model.slug))
    : STATIC_CODEX_MODELS;
  // Reintroduce only explicitly configured custom rows, with that exact
  // built-in's original controls rather than borrowing Astra's Low/Ultra set.
  // Live catalogue custom supplementation deliberately keeps its old policy.
  return appendCustomCodexModels(models, codexSettings.customModels, STATIC_CUSTOM_CODEX_MODELS);
};

export function makeCodexHealthProbeCommand(
  codexSettings: CodexSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv = process.env,
): ChildProcess.StandardCommand {
  const resolvedHomePath = codexSettings.homePath ? expandHomePath(codexSettings.homePath) : "";
  return makeCodexCommand(codexSettings.binaryPath, [...args], {
    env: {
      ...environment,
      ...(resolvedHomePath.length > 0 ? { CODEX_HOME: resolvedHomePath } : {}),
    },
    // POSIX probes use their own process group so cleanup reaches descendants;
    // Windows keeps the platform default and uses taskkill. The scoped
    // backstop is SIGKILL because runCodexCommand performs the graceful,
    // bounded SIGTERM -> SIGKILL sequence before scope release.
    killSignal: "SIGKILL",
    detached: process.platform !== "win32",
  });
}

const runCodexCommand = Effect.fn("runCodexCommand")(function* (
  codexSettings: CodexSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const command = yield* Effect.try({
    try: () => makeCodexHealthProbeCommand(codexSettings, args, environment),
    catch: (cause) => new CodexErrors.CodexAppServerSpawnError({ cause }),
  });
  return yield* spawnAndCollect(codexSettings.binaryPath, command, {
    terminationGrace: Duration.seconds(1),
  });
});

function codexAuthProbeStatusFromLoginStatusResult(result: {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
  readonly authEmail?: string | undefined;
}): {
  readonly status: Exclude<ServerProviderState, "disabled">;
  readonly auth: ServerProvider["auth"];
  readonly message?: string;
} {
  const output = `${result.stdout}\n${result.stderr}`.trim();
  const normalized = output.toLowerCase();

  // Keep this parser aligned with upstream Codex CLI `codex login status`.
  // As of codex-cli 0.133.0, `codex-rs/cli/src/login.rs` prints one of:
  // "Logged in using ChatGPT", "Logged in using an API key - ...",
  // "Logged in using access token", or "Not logged in".
  if (result.code === 0) {
    if (normalized.includes("chatgpt")) {
      return {
        status: "ready",
        auth: {
          status: "authenticated",
          type: "chatgpt",
          label: "ChatGPT Subscription",
          ...(result.authEmail ? { email: result.authEmail } : {}),
        },
      };
    }

    if (normalized.includes("api key")) {
      return {
        status: "ready",
        auth: {
          status: "authenticated",
          type: "apiKey",
          label: "OpenAI API Key",
        },
      };
    }

    if (normalized.includes("access token")) {
      return {
        status: "ready",
        auth: {
          status: "authenticated",
          type: "accessToken",
          label: "Codex Access Token",
        },
      };
    }

    return {
      status: "warning",
      auth: { status: "unknown" },
      message: output
        ? `Codex CLI login status returned an unrecognized success response: ${output}`
        : "Codex CLI login status returned an unrecognized success response.",
    };
  }

  if (normalized.includes("not logged in")) {
    return {
      status: "error",
      auth: { status: "unauthenticated" },
      message: "Codex CLI is not authenticated. Run `codex login` and try again.",
    };
  }

  const detail = detailFromResult(result);
  return {
    status: "error",
    auth: { status: "unknown" },
    message: detail
      ? `Codex CLI login status check failed. ${detail}`
      : "Codex CLI login status check failed.",
  };
}

const makePendingCodexProvider = (
  codexSettings: CodexSettings,
): Effect.Effect<ServerProviderDraft> =>
  Effect.gen(function* () {
    const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
    const models = fallbackCodexModelsFromSettings(codexSettings);

    if (!codexSettings.enabled) {
      return buildServerProvider({
        presentation: CODEX_PRESENTATION,
        enabled: false,
        checkedAt,
        models,
        codexModelCatalogSource: "fallback",
        skills: [],
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "Codex is disabled in Cafe Code settings.",
        },
      });
    }

    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      codexModelCatalogSource: "fallback",
      skills: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Codex provider status has not been checked in this session yet.",
      },
    });
  });

function accountProbeStatus(account: CodexAppServerProviderSnapshot["account"]): {
  readonly status: Exclude<ServerProviderState, "disabled">;
  readonly auth: ServerProvider["auth"];
  readonly message?: string;
} {
  const authLabel = codexAccountAuthLabel(account.account);
  const authEmail = codexAccountEmail(account.account);
  const auth = {
    status: account.account ? ("authenticated" as const) : ("unknown" as const),
    ...(account.account?.type ? { type: account.account?.type } : {}),
    ...(authLabel ? { label: authLabel } : {}),
    ...(authEmail ? { email: authEmail } : {}),
  } satisfies ServerProvider["auth"];

  if (account.account) {
    return { status: "ready", auth };
  }

  if (account.requiresOpenaiAuth) {
    return {
      status: "error",
      auth: { status: "unauthenticated" },
      message: "Codex CLI is not authenticated. Run `codex login` and try again.",
    };
  }

  return { status: "ready", auth };
}

export const checkCodexProviderStatus = Effect.fn("checkCodexProviderStatus")(function* (
  codexSettings: CodexSettings,
  probe: (input: {
    readonly binaryPath: string;
    readonly homePath?: string;
    readonly cwd: string;
    readonly customModels: ReadonlyArray<string>;
    readonly environment?: NodeJS.ProcessEnv;
  }) => Effect.Effect<
    CodexAppServerProviderSnapshot,
    CodexErrors.CodexAppServerError,
    ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  > = probeCodexAppServerProvider,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<
  ServerProviderDraft,
  ServerSettingsError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const emptyModels = emptyCodexModelsFromSettings(codexSettings);

  if (!codexSettings.enabled) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: false,
      checkedAt,
      models: emptyModels,
      codexModelCatalogSource: "fallback",
      skills: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Codex is disabled in Cafe Code settings.",
      },
    });
  }

  const probeResult = yield* probe({
    binaryPath: codexSettings.binaryPath,
    homePath: codexSettings.homePath,
    cwd: process.cwd(),
    customModels: codexSettings.customModels,
    environment,
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption(Duration.millis(AUTH_PROBE_TIMEOUT_MS)),
    Effect.result,
  );

  if (Result.isFailure(probeResult)) {
    const error = probeResult.failure;
    const installed = !isCodexAppServerSpawnError(error);
    const missingMessage =
      codexSettings.runtimeSource === "bundled"
        ? "Cafe Code bundled Codex runtime is not installed or not configured."
        : "Codex CLI (`codex`) is not installed or not on PATH.";
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models: emptyModels,
      codexModelCatalogSource: "fallback",
      skills: [],
      probe: {
        installed,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: installed
          ? `Codex app-server provider probe failed: ${error.message}.`
          : missingMessage,
      },
    });
  }

  if (Option.isNone(probeResult.success)) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models: emptyModels,
      codexModelCatalogSource: "fallback",
      skills: [],
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "Timed out while checking Codex app-server provider status.",
      },
    });
  }

  const snapshot = probeResult.success.value;
  const accountStatus = accountProbeStatus(snapshot.account);
  const codexModelCatalogSource = codexModelCatalogSourceFromProbe(snapshot);

  return buildServerProvider({
    presentation: CODEX_PRESENTATION,
    enabled: codexSettings.enabled,
    checkedAt,
    models: snapshot.models,
    ...(codexModelCatalogSource ? { codexModelCatalogSource } : {}),
    skills: snapshot.skills,
    probe: {
      installed: true,
      version: snapshot.version ?? null,
      status: accountStatus.status,
      auth: accountStatus.auth,
      ...(snapshot.accountRateLimits ? { accountRateLimits: snapshot.accountRateLimits } : {}),
      ...(accountStatus.message ? { message: accountStatus.message } : {}),
    },
  });
});

export const checkCodexCliProviderStatus = Effect.fn("checkCodexCliProviderStatus")(function* (
  codexSettings: CodexSettings,
  environment: NodeJS.ProcessEnv = process.env,
  onAuthenticationRejected?: (credentialIdentity: string) => Effect.Effect<void>,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const models = fallbackCodexModelsFromSettings(codexSettings);
  const phases: ServerProviderProbePhaseDiagnostics[] = [];

  if (!codexSettings.enabled) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      codexModelCatalogSource: "fallback",
      skills: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Codex is disabled in Cafe Code settings.",
      },
    });
  }

  const versionStartedAtMs = yield* Clock.currentTimeMillis;
  const versionProbe = yield* runCodexCommand(codexSettings, ["--version"], environment).pipe(
    Effect.timeoutOption(DEFAULT_TIMEOUT_MS),
    Effect.result,
  );
  const versionFinishedAtMs = yield* Clock.currentTimeMillis;
  const versionDurationMs = Math.max(0, Math.floor(versionFinishedAtMs - versionStartedAtMs));

  if (Result.isFailure(versionProbe)) {
    phases.push({ phase: "version", outcome: "error", durationMs: versionDurationMs });
    phases.push({ phase: "login-status", outcome: "skipped", durationMs: 0 });
    phases.push({ phase: "account-usage", outcome: "skipped", durationMs: 0 });
    const error = versionProbe.failure;
    // A refused construction has not established an installed executable or
    // attempted authentication. Keep availability unverified and distinguish
    // it from an actual native ENOENT; filesystem uncertainty is not absence.
    const preparationRefused = isCodexAppServerSpawnError(error);
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models,
      codexModelCatalogSource: "fallback",
      skills: [],
      probe: {
        installed: !preparationRefused && !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        phases,
        message: preparationRefused
          ? "Codex command availability could not be verified. Check the executable selected in provider settings."
          : isCommandMissingCause(error)
            ? "Codex CLI (`codex`) is not installed or not on PATH."
            : "Failed to execute the Codex CLI health check. Check the binary selected in provider settings.",
      },
    });
  }

  if (Option.isNone(versionProbe.success)) {
    phases.push({ phase: "version", outcome: "timeout", durationMs: versionDurationMs });
    phases.push({ phase: "login-status", outcome: "skipped", durationMs: 0 });
    phases.push({ phase: "account-usage", outcome: "skipped", durationMs: 0 });
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models,
      codexModelCatalogSource: "fallback",
      skills: [],
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        phases,
        message: "Codex CLI is installed but failed to run. Timed out while running command.",
      },
    });
  }

  const versionResult = versionProbe.success.value;
  if (versionResult.code !== 0) {
    phases.push({ phase: "version", outcome: "error", durationMs: versionDurationMs });
    phases.push({ phase: "login-status", outcome: "skipped", durationMs: 0 });
    phases.push({ phase: "account-usage", outcome: "skipped", durationMs: 0 });
    const missingNativeDependency =
      CODEX_MISSING_NATIVE_DEPENDENCY.test(versionResult.stderr) ||
      CODEX_MISSING_NATIVE_DEPENDENCY.test(versionResult.stdout);
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models,
      codexModelCatalogSource: "fallback",
      skills: [],
      probe: {
        installed: true,
        // Failed launchers can print Node's version, dependency versions, or
        // private output. Only a successful version probe establishes Codex's
        // version; never turn arbitrary failure text into status metadata.
        version: null,
        status: "error",
        auth: { status: "unknown" },
        phases,
        message: missingNativeDependency
          ? CODEX_MISSING_NATIVE_DEPENDENCY_MESSAGE
          : "Codex CLI is installed but failed to run. Check its installation and the binary selected in provider settings.",
      },
    });
  }
  const parsedVersion = parseGenericCliVersion(`${versionResult.stdout}\n${versionResult.stderr}`);
  phases.push({ phase: "version", outcome: "success", durationMs: versionDurationMs });

  const loginStartedAtMs = yield* Clock.currentTimeMillis;
  const loginStatusProbe = yield* runCodexCommand(
    codexSettings,
    ["login", "status"],
    environment,
  ).pipe(Effect.timeoutOption(DEFAULT_TIMEOUT_MS), Effect.result);
  const loginFinishedAtMs = yield* Clock.currentTimeMillis;
  const loginDurationMs = Math.max(0, Math.floor(loginFinishedAtMs - loginStartedAtMs));

  if (Result.isFailure(loginStatusProbe)) {
    phases.push({ phase: "login-status", outcome: "error", durationMs: loginDurationMs });
    phases.push({ phase: "account-usage", outcome: "skipped", durationMs: 0 });
    const error = loginStatusProbe.failure;
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models,
      codexModelCatalogSource: "fallback",
      skills: [],
      probe: {
        installed: true,
        version: parsedVersion,
        status: "error",
        auth: { status: "unknown" },
        phases,
        message: `Failed to execute Codex CLI login status check: ${error instanceof Error ? error.message : String(error)}.`,
      },
    });
  }

  if (Option.isNone(loginStatusProbe.success)) {
    phases.push({ phase: "login-status", outcome: "timeout", durationMs: loginDurationMs });
    phases.push({ phase: "account-usage", outcome: "skipped", durationMs: 0 });
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models,
      codexModelCatalogSource: "fallback",
      skills: [],
      probe: {
        installed: true,
        version: parsedVersion,
        status: "warning",
        auth: { status: "unknown" },
        phases,
        message: CODEX_CLI_LOGIN_STATUS_TIMEOUT_MESSAGE,
      },
    });
  }
  const loginStatusResult = loginStatusProbe.success.value;
  phases.push({
    phase: "login-status",
    outcome: loginStatusResult.code === 0 ? "success" : "error",
    durationMs: loginDurationMs,
  });

  const authEmail = yield* readCodexAuthEmail(codexSettings, environment);
  const accountStatus = codexAuthProbeStatusFromLoginStatusResult({
    ...loginStatusResult,
    ...(authEmail ? { authEmail } : {}),
  });
  let accountRateLimits: ServerProviderAccountRateLimits | undefined;
  if (accountStatus.auth.status === "authenticated" && accountStatus.auth.type === "chatgpt") {
    const usageStartedAtMs = yield* Clock.currentTimeMillis;
    accountRateLimits = yield* readCodexAccountRateLimits(
      codexSettings,
      environment,
      checkedAt,
      onAuthenticationRejected,
    );
    const usageFinishedAtMs = yield* Clock.currentTimeMillis;
    phases.push({
      phase: "account-usage",
      outcome: accountRateLimits === undefined ? "skipped" : "success",
      durationMs: Math.max(0, Math.floor(usageFinishedAtMs - usageStartedAtMs)),
    });
  } else {
    phases.push({ phase: "account-usage", outcome: "skipped", durationMs: 0 });
  }
  return buildServerProvider({
    presentation: CODEX_PRESENTATION,
    enabled: codexSettings.enabled,
    checkedAt,
    models: fallbackCodexModelsFromSettings(codexSettings, accountStatus.auth),
    codexModelCatalogSource: "fallback",
    skills: [],
    probe: {
      installed: true,
      version: parsedVersion,
      status: accountStatus.status,
      // Reuse the already-fetched, redacted usage metadata. Reading a plan must
      // not add another process, account request, or model call to this probe.
      auth: codexAuthWithSubscriptionPlan(
        accountStatus.auth,
        accountRateLimits?.rateLimits.planType,
      ),
      phases,
      ...(accountRateLimits ? { accountRateLimits } : {}),
      ...(accountStatus.message ? { message: accountStatus.message } : {}),
    },
  });
});

/**
 * A login-status timeout is different from a conclusive authentication
 * failure: Codex sessions may remain usable and the bounded subprocess simply
 * failed to answer in time. Keep this classification colocated with the probe
 * that emits it so the managed provider never has to infer lifecycle meaning
 * from arbitrary provider output.
 */
export const isCodexCliLoginStatusProbeInconclusive = (snapshot: ServerProvider): boolean =>
  snapshot.driver === ProviderDriverKind.make("codex") &&
  snapshot.installed &&
  snapshot.status === "warning" &&
  snapshot.auth.status === "unknown" &&
  snapshot.message === CODEX_CLI_LOGIN_STATUS_TIMEOUT_MESSAGE;

// NOTE: the singleton `CodexProviderLive` Layer has been removed as part of
// the per-instance-driver refactor. `CodexDriver.create()` builds a managed
// snapshot per instance (each with its own `CodexSettings`) and hands the
// resulting `ServerProviderShape` back as `ProviderInstance.snapshot`.
//
// `CodexDriver` uses `makePendingCodexProvider` plus the lightweight
// `checkCodexCliProviderStatus` path for normal startup snapshots. The full
// app-server status probe remains exported for targeted diagnostics and tests
// that need account/model metadata from Codex RPC itself.
export { makePendingCodexProvider };
