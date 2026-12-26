import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import { ServerAuthDescriptor } from "./auth.ts";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  KeybindingCommand,
  KeybindingValue,
  KeybindingWhen,
  ResolvedKeybindingsConfig,
} from "./keybindings.ts";
import { EditorId, TerminalAvailability } from "./editor.ts";
import { ModelCapabilities } from "./model.ts";
import { BehaviorDriver } from "./behaviorDriver.ts";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderAccountGeneration,
} from "./providerInstance.ts";
import { ClientSettingsSchema, ProviderCliRuntimeSource, ServerSettings } from "./settings.ts";
import { ProviderPipelineDiagnostics } from "./providerPipelineDiagnostics.ts";
import { WorkspaceStateSnapshot } from "./workspaceState.ts";

const KeybindingsMalformedConfigIssue = Schema.Struct({
  kind: Schema.Literal("keybindings.malformed-config"),
  message: TrimmedNonEmptyString,
});

const KeybindingsInvalidEntryIssue = Schema.Struct({
  kind: Schema.Literal("keybindings.invalid-entry"),
  message: TrimmedNonEmptyString,
  index: Schema.Number,
});

export const ServerConfigIssue = Schema.Union([
  KeybindingsMalformedConfigIssue,
  KeybindingsInvalidEntryIssue,
]);
export type ServerConfigIssue = typeof ServerConfigIssue.Type;

const ServerConfigIssues = Schema.Array(ServerConfigIssue);

export const ServerProviderState = Schema.Literals(["ready", "warning", "error", "disabled"]);
export type ServerProviderState = typeof ServerProviderState.Type;

export const ServerProviderAuthStatus = Schema.Literals([
  "authenticated",
  "unauthenticated",
  "unknown",
]);
export type ServerProviderAuthStatus = typeof ServerProviderAuthStatus.Type;

// The native result supplies a finite estimate of the stored login refresh
// chain's end. It is current-runtime advisory metadata, never auth evidence.
const CredentialExpiryInstant = Schema.String.check(
  Schema.isMaxLength(24),
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  Schema.makeFilter((value) => {
    const milliseconds = Date.parse(value);
    return (
      Number.isFinite(milliseconds) &&
      DateTime.formatIso(DateTime.makeUnsafe(milliseconds)) === value
    );
  }),
);

export const ServerProviderCredentialExpiry = Schema.Struct({
  expiresAt: CredentialExpiryInstant,
  observedAt: CredentialExpiryInstant,
  source: Schema.Literal("native-result"),
});
export type ServerProviderCredentialExpiry = typeof ServerProviderCredentialExpiry.Type;

export const ServerProviderAuth = Schema.Struct({
  status: ServerProviderAuthStatus,
  type: Schema.optional(TrimmedNonEmptyString),
  label: Schema.optional(TrimmedNonEmptyString),
  email: Schema.optional(TrimmedNonEmptyString),
  credentialExpiry: Schema.optional(ServerProviderCredentialExpiry),
});
export type ServerProviderAuth = typeof ServerProviderAuth.Type;

export const ServerProviderAuthActions = Schema.Struct({
  login: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  deviceCodeLogin: Schema.optionalKey(Schema.Boolean),
  verificationRequired: Schema.optionalKey(Schema.Boolean),
});
export type ServerProviderAuthActions = typeof ServerProviderAuthActions.Type;

// Qualification reports only finite, Cafe-owned outcomes. An unsandboxed
// health check can establish authentication but cannot establish protection
// for sessions that request a sandbox. Never transport the provider's raw
// failure text or host paths as the diagnostic reason.
export const ServerProviderSandbox = Schema.Struct({
  status: Schema.Literals(["available", "unavailable", "not-checked"]),
  reason: Schema.optionalKey(Schema.Literals(["container-socket-symlink", "sandbox-unavailable"])),
});
export type ServerProviderSandbox = typeof ServerProviderSandbox.Type;

export const ServerProviderAccountRateLimitWindow = Schema.Struct({
  // A sparse report can advance account.checkedAt without reading this window.
  // Older cached windows without a timestamp have unknown freshness.
  observedAt: Schema.optionalKey(IsoDateTime),
  // Optional: some providers (e.g. Claude) report a window's reset time without
  // a usage figure. A window with only `resetsAt` is valid — consumers render
  // the reset and surface usage as "unknown" rather than fabricating a percentage.
  usedPercent: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  windowDurationMins: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  resetsAt: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
});
export type ServerProviderAccountRateLimitWindow = typeof ServerProviderAccountRateLimitWindow.Type;

export const ServerProviderAccountCredits = Schema.Struct({
  hasCredits: Schema.Boolean,
  unlimited: Schema.Boolean,
  balance: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
});
export type ServerProviderAccountCredits = typeof ServerProviderAccountCredits.Type;

export const ServerProviderAccountSpendControlLimit = Schema.Struct({
  limit: TrimmedNonEmptyString,
  remainingPercent: Schema.Number,
  resetsAt: NonNegativeInt,
  // Older snapshots omit the unit. Keep the exact provider amounts as strings.
  unit: Schema.optionalKey(Schema.Literals(["credit", "usd"])),
  used: TrimmedNonEmptyString,
});
export type ServerProviderAccountSpendControlLimit =
  typeof ServerProviderAccountSpendControlLimit.Type;

export const ServerProviderAccountRateLimitSnapshot = Schema.Struct({
  limitId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  limitName: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  // Codex 0.159 quota aliases identify the normal model whose display metadata
  // describes the bucket. This is presentation metadata, never a model switch
  // or an authorization to borrow usage/credits from another bucket.
  normalModelSlug: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  planType: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  rateLimitReachedType: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  spendControlReached: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  individualLimit: Schema.optionalKey(Schema.NullOr(ServerProviderAccountSpendControlLimit)),
  primary: Schema.optionalKey(Schema.NullOr(ServerProviderAccountRateLimitWindow)),
  secondary: Schema.optionalKey(Schema.NullOr(ServerProviderAccountRateLimitWindow)),
  credits: Schema.optionalKey(Schema.NullOr(ServerProviderAccountCredits)),
});
export type ServerProviderAccountRateLimitSnapshot =
  typeof ServerProviderAccountRateLimitSnapshot.Type;

export const ServerProviderAccountRateLimitResetCreditStatus = Schema.Literals([
  "available",
  "redeeming",
  "redeemed",
  "unknown",
]);
export type ServerProviderAccountRateLimitResetCreditStatus =
  typeof ServerProviderAccountRateLimitResetCreditStatus.Type;

export const ServerProviderAccountRateLimitResetType = Schema.Literals([
  "codexRateLimits",
  "unknown",
]);
export type ServerProviderAccountRateLimitResetType =
  typeof ServerProviderAccountRateLimitResetType.Type;

export const ServerProviderAccountRateLimitResetCredit = Schema.Struct({
  id: TrimmedNonEmptyString,
  resetType: ServerProviderAccountRateLimitResetType,
  status: ServerProviderAccountRateLimitResetCreditStatus,
  grantedAt: NonNegativeInt,
  expiresAt: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  title: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  description: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
});
export type ServerProviderAccountRateLimitResetCredit =
  typeof ServerProviderAccountRateLimitResetCredit.Type;

export const ServerProviderAccountRateLimitResetCredits = Schema.Struct({
  availableCount: NonNegativeInt,
  credits: Schema.optionalKey(
    Schema.NullOr(Schema.Array(ServerProviderAccountRateLimitResetCredit)),
  ),
});
export type ServerProviderAccountRateLimitResetCredits =
  typeof ServerProviderAccountRateLimitResetCredits.Type;

export const ServerProviderAccountRateLimits = Schema.Struct({
  rateLimits: ServerProviderAccountRateLimitSnapshot,
  rateLimitsByLimitId: Schema.optionalKey(
    Schema.NullOr(Schema.Record(TrimmedNonEmptyString, ServerProviderAccountRateLimitSnapshot)),
  ),
  rateLimitResetCredits: Schema.optionalKey(
    Schema.NullOr(ServerProviderAccountRateLimitResetCredits),
  ),
  checkedAt: IsoDateTime,
  // An explicit last reading after an inconclusive refresh; checkedAt stays
  // the original receipt time. This flag never grants reset or billing authority.
  stale: Schema.optionalKey(Schema.Literal(true)),
});
export type ServerProviderAccountRateLimits = typeof ServerProviderAccountRateLimits.Type;

export const ServerProviderModel = Schema.Struct({
  slug: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  shortName: Schema.optional(TrimmedNonEmptyString),
  subProvider: Schema.optional(TrimmedNonEmptyString),
  isCustom: Schema.Boolean,
  isDefault: Schema.optional(Schema.Boolean),
  capabilities: Schema.NullOr(ModelCapabilities),
});
export type ServerProviderModel = typeof ServerProviderModel.Type;

export const ServerProviderSlashCommandInput = Schema.Struct({
  hint: TrimmedNonEmptyString,
});
export type ServerProviderSlashCommandInput = typeof ServerProviderSlashCommandInput.Type;

export const ServerProviderSlashCommand = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  input: Schema.optional(ServerProviderSlashCommandInput),
});
export type ServerProviderSlashCommand = typeof ServerProviderSlashCommand.Type;

export const ServerProviderSkill = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  // Legacy provider snapshots can retain paths. On-demand Codex discovery
  // deliberately omits them: native $name lookup owns skill file resolution.
  path: Schema.optional(TrimmedNonEmptyString),
  pluginId: Schema.optional(TrimmedNonEmptyString),
  scope: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.Boolean,
  displayName: Schema.optional(TrimmedNonEmptyString),
  shortDescription: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderSkill = typeof ServerProviderSkill.Type;

/**
 * Availability of a configured provider instance from the runtime's POV.
 *
 *  - `available` — the build ships this driver and an instance is wired
 *    up. Default for legacy snapshots produced from the closed
 *    `ServerSettings.providers` map.
 *  - `unavailable` — the user's `ServerSettings.providerInstances` (or a
 *    persisted thread / session binding) references a driver this build
 *    doesn't ship. Common after rolling back from a fork or PR branch
 *    that introduced a new driver. The snapshot is preserved so the UI
 *    can render "missing driver" affordances and so the data round-trips
 *    when the user moves back to the fork.
 *
 * Snapshots with `availability: "unavailable"` MUST set
 * `installed: false` and `enabled: false`; the runtime refuses turn
 * starts against them with a structured error.
 */
export const ServerProviderAvailability = Schema.Literals(["available", "unavailable"]);
export type ServerProviderAvailability = typeof ServerProviderAvailability.Type;

export const ServerProviderLiveSteerSupport = Schema.Literals(["supported", "unsupported"]);
export type ServerProviderLiveSteerSupport = typeof ServerProviderLiveSteerSupport.Type;

export const ServerProviderThreadGoalSupport = Schema.Literals(["supported", "unsupported"]);
export type ServerProviderThreadGoalSupport = typeof ServerProviderThreadGoalSupport.Type;

export const ServerProviderRuntimeCapabilities = Schema.Struct({
  // Older emitters cannot promise a per-chat override; absence is unsupported.
  subagentConcurrency: Schema.optional(Schema.Boolean),
  /** Advisory backend fence availability; actual daemon admission rechecks it. */
  subagentPolicyContinuation: Schema.optional(Schema.Boolean),
  // Fleet presentation is advisory; final authenticated native-owner
  // capability admission still controls explicit context requests.
  codexContextWindow: Schema.optional(Schema.Boolean),
  // This backend knows paired request provenance; native-owner RPC remains
  // authoritative. Absence on an older build is unsupported, never inferred.
  codexContextCompaction: Schema.optional(Schema.Boolean),
  // Deliberately independent of support for the nominal token limit.
  codexPostTurnCompaction: Schema.optional(Schema.Boolean),
  /** Explicit priority is qualified against the configured native CLI. */
  deliveryPriority: Schema.optional(Schema.Boolean),
  taskControls: Schema.optional(Schema.Boolean),
  // Qualified against the configured native CLI's instruction-delivery
  // capability (e.g., Gemini ACP _meta.antigravity.systemPrompt.append).
  // Absence on an older build or unprobed Gemini instance is unconfirmed.
  cafeSecrets: Schema.optional(Schema.Boolean),
  liveSteer: ServerProviderLiveSteerSupport.pipe(
    Schema.withDecodingDefault(Effect.succeed("unsupported" as const)),
  ),
  threadGoals: ServerProviderThreadGoalSupport.pipe(
    Schema.withDecodingDefault(Effect.succeed("unsupported" as const)),
  ),
});
export type ServerProviderRuntimeCapabilities = typeof ServerProviderRuntimeCapabilities.Type;

export const ServerProviderContinuation = Schema.Struct({
  groupKey: TrimmedNonEmptyString,
});
export type ServerProviderContinuation = typeof ServerProviderContinuation.Type;

export const ServerProviderVersionAdvisoryStatus = Schema.Literals([
  "unknown",
  "current",
  "behind_latest",
]);
export type ServerProviderVersionAdvisoryStatus = typeof ServerProviderVersionAdvisoryStatus.Type;

export const ServerProviderVersionAdvisory = Schema.Struct({
  status: ServerProviderVersionAdvisoryStatus,
  currentVersion: Schema.NullOr(TrimmedNonEmptyString),
  latestVersion: Schema.NullOr(TrimmedNonEmptyString),
  updateCommand: Schema.NullOr(TrimmedNonEmptyString),
  canUpdate: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  checkedAt: Schema.NullOr(IsoDateTime),
  message: Schema.NullOr(TrimmedNonEmptyString),
});
export type ServerProviderVersionAdvisory = typeof ServerProviderVersionAdvisory.Type;

export const ServerProviderUpdateStatus = Schema.Literals([
  "idle",
  "queued",
  "running",
  "succeeded",
  "failed",
  "unchanged",
]);
export type ServerProviderUpdateStatus = typeof ServerProviderUpdateStatus.Type;

// Operational metadata only. Raw command output remains a separately bounded,
// authenticated details field; never add command lines, paths or error prose here.
export const ServerProviderUpdateDiagnostics = Schema.Struct({
  phase: Schema.Literals(["preflight", "command", "verification", "lifecycle"]),
  category: Schema.Literals([
    "preflight_failed",
    "command_failed",
    "command_timed_out",
    "runtime_check_failed",
    "version_unverified",
    "unexpected_failure",
    "interrupted",
  ]),
  // Native Windows statuses may use a signed or unsigned32-bit representation.
  exitCode: Schema.NullOr(
    Schema.Int.check(Schema.isBetween({ minimum: -2147483648, maximum: 4294967295 })),
  ),
  timedOut: Schema.Boolean,
  // These flags describe only the returned retained capture. Timeout currently
  // discards partial streams, so false flags cannot attest original completeness.
  stdoutTruncated: Schema.Boolean,
  stderrTruncated: Schema.Boolean,
  outputTruncated: Schema.Boolean,
});
export type ServerProviderUpdateDiagnostics = typeof ServerProviderUpdateDiagnostics.Type;

export const ServerProviderUpdateState = Schema.Struct({
  status: ServerProviderUpdateStatus,
  startedAt: Schema.NullOr(IsoDateTime),
  finishedAt: Schema.NullOr(IsoDateTime),
  message: Schema.NullOr(TrimmedNonEmptyString),
  output: Schema.NullOr(Schema.String.check(Schema.isMaxLength(10_000))),
  diagnostics: Schema.optionalKey(ServerProviderUpdateDiagnostics),
});
export type ServerProviderUpdateState = typeof ServerProviderUpdateState.Type;

export const ServerProviderInstallCapabilities = Schema.Struct({
  canInstall: Schema.Boolean,
  strategy: Schema.Literals(["managed", "manual"]),
});
export type ServerProviderInstallCapabilities = typeof ServerProviderInstallCapabilities.Type;

export const ServerProviderInstallStatus = Schema.Literals([
  "idle",
  "queued",
  "running",
  "succeeded",
  "failed",
]);
export type ServerProviderInstallStatus = typeof ServerProviderInstallStatus.Type;

export const ServerProviderInstallPhase = Schema.Literals([
  "preflight",
  "downloading",
  "verifying",
  "extracting",
  "probing",
  "activating",
  "lifecycle",
]);
export type ServerProviderInstallPhase = typeof ServerProviderInstallPhase.Type;

// Content-free operational metadata for managed provider installation.
// Never attach raw paths, URLs, environment fragments or native process output.
export const ServerProviderInstallDiagnostics = Schema.Struct({
  phase: ServerProviderInstallPhase,
  category: Schema.Literals([
    "unsupported_provider",
    "unsupported_platform",
    "registry_unavailable",
    "invalid_manifest",
    "native_package_unavailable",
    "download_failed",
    "integrity_failed",
    "extraction_failed",
    "probe_failed",
    "activation_failed",
    "unexpected_failure",
    "interrupted",
  ]),
});
export type ServerProviderInstallDiagnostics = typeof ServerProviderInstallDiagnostics.Type;

export const ServerProviderInstallState = Schema.Struct({
  status: ServerProviderInstallStatus,
  phase: Schema.optionalKey(ServerProviderInstallPhase),
  targetVersion: Schema.optionalKey(TrimmedNonEmptyString),
  startedAt: Schema.NullOr(IsoDateTime),
  finishedAt: Schema.NullOr(IsoDateTime),
  message: Schema.NullOr(TrimmedNonEmptyString),
  diagnostics: Schema.optionalKey(ServerProviderInstallDiagnostics),
});
export type ServerProviderInstallState = typeof ServerProviderInstallState.Type;

/**
 * A deliberately small, redacted account of the provider-status probe loop.
 *
 * This structure is safe to include in normal provider snapshots and debug
 * summaries: it records only timing, scheduling, and classified outcomes. It
 * must never grow raw stdout/stderr, command lines, filesystem paths, account
 * identifiers, or credential material.
 */
export const ServerProviderProbeOutcome = Schema.Literals([
  "pending",
  "ready",
  "warning",
  "error",
  "disabled",
  "inconclusive",
]);
export type ServerProviderProbeOutcome = typeof ServerProviderProbeOutcome.Type;

export const ServerProviderProbeDiagnostics = Schema.Struct({
  attemptCount: NonNegativeInt,
  consecutiveInconclusiveCount: NonNegativeInt,
  lastOutcome: ServerProviderProbeOutcome,
  lastStartedAt: Schema.NullOr(IsoDateTime),
  lastFinishedAt: Schema.NullOr(IsoDateTime),
  lastDurationMs: Schema.NullOr(NonNegativeInt),
  periodicIntervalMs: Schema.NullOr(NonNegativeInt),
  periodicPhaseOffsetMs: Schema.NullOr(NonNegativeInt),
  nextScheduledAt: Schema.NullOr(IsoDateTime),
});
export type ServerProviderProbeDiagnostics = typeof ServerProviderProbeDiagnostics.Type;

export const ServerProviderProbePhaseName = Schema.Literals([
  "prepare-runtime-home",
  "version",
  "login-status",
  "account-usage",
]);
export type ServerProviderProbePhaseName = typeof ServerProviderProbePhaseName.Type;

export const ServerProviderProbePhaseOutcome = Schema.Literals([
  "success",
  "error",
  "timeout",
  "skipped",
]);
export type ServerProviderProbePhaseOutcome = typeof ServerProviderProbePhaseOutcome.Type;

/**
 * Payload-free timing for one allowlisted provider-probe phase. Provider
 * commands, output, paths, account data, and error messages must never be
 * added here because ordinary provider snapshots reach renderer diagnostics.
 */
export const ServerProviderProbePhaseDiagnostics = Schema.Struct({
  phase: ServerProviderProbePhaseName,
  outcome: ServerProviderProbePhaseOutcome,
  durationMs: NonNegativeInt,
});
export type ServerProviderProbePhaseDiagnostics = typeof ServerProviderProbePhaseDiagnostics.Type;

const ServerProviderProbePhaseDiagnosticsList = Schema.Array(
  ServerProviderProbePhaseDiagnostics,
).check(Schema.isMaxLength(8));

export const ServerProvider = Schema.Struct({
  // Only an admitted native runtime may accept private draft and history operations.
  contentStorage: Schema.optional(Schema.Literal("astrea-native")),
  contentScope: Schema.optional(Schema.String),
  // Routing key for the configured instance this snapshot represents. This
  // is the only stable identity consumers may use for provider routing.
  instanceId: ProviderInstanceId,
  // Open driver kind slug that selects the implementation handling this
  // instance. It is metadata/capability context, not a routing key.
  driver: ProviderDriverKind,
  // Public presentation only. Executable paths and arguments are confined to
  // the owner's plugin review and never enter provider snapshots.
  pluginDriver: Schema.optionalKey(
    Schema.Struct({
      pluginId: BehaviorDriver.fields.id,
      name: BehaviorDriver.fields.name,
      protocol: BehaviorDriver.fields.protocol,
      digest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
    }),
  ),
  displayName: Schema.optional(TrimmedNonEmptyString),
  accentColor: Schema.optional(TrimmedNonEmptyString),
  badgeLabel: Schema.optional(TrimmedNonEmptyString),
  continuation: Schema.optional(ServerProviderContinuation),
  // Correlates status with settings across delete and re-add. Never used for routing.
  accountGeneration: Schema.optionalKey(ProviderAccountGeneration),
  showInteractionModeToggle: Schema.optional(Schema.Boolean),
  enabled: Schema.Boolean,
  installed: Schema.Boolean,
  version: Schema.NullOr(TrimmedNonEmptyString),
  status: ServerProviderState,
  auth: ServerProviderAuth,
  authActions: Schema.optionalKey(ServerProviderAuthActions),
  sandbox: Schema.optionalKey(ServerProviderSandbox),
  checkedAt: IsoDateTime,
  message: Schema.optional(TrimmedNonEmptyString),
  // Optional for back-compat: every legacy producer omits this field and
  // an absent value is interpreted as `"available"` by consumers (see
  // `isProviderAvailable`). New `ProviderInstanceRegistry` outputs set it
  // explicitly so the UI can render unavailable shadows from
  // `ServerSettings.providerInstances`.
  availability: Schema.optional(ServerProviderAvailability),
  // Human-readable reason populated when `availability === "unavailable"`.
  // Surfaces in the UI alongside the missing-driver affordance.
  unavailableReason: Schema.optional(TrimmedNonEmptyString),
  models: Schema.Array(ServerProviderModel),
  // Optional finite producer provenance, not account entitlement or an
  // ordering/ownership token. Legacy omission is unknown: neither cached
  // rows nor model slugs may manufacture successful native discovery.
  codexModelCatalogSource: Schema.optionalKey(Schema.Literals(["fallback", "native"])),
  slashCommands: Schema.Array(ServerProviderSlashCommand).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  skills: Schema.Array(ServerProviderSkill).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  accountRateLimits: Schema.optionalKey(ServerProviderAccountRateLimits),
  runtimeCapabilities: Schema.optionalKey(ServerProviderRuntimeCapabilities),
  probeDiagnostics: Schema.optionalKey(ServerProviderProbeDiagnostics),
  probePhases: Schema.optionalKey(ServerProviderProbePhaseDiagnosticsList),
  versionAdvisory: Schema.optionalKey(ServerProviderVersionAdvisory),
  updateState: Schema.optionalKey(ServerProviderUpdateState),
  runtimeSource: Schema.optionalKey(ProviderCliRuntimeSource),
  installCapabilities: Schema.optionalKey(ServerProviderInstallCapabilities),
  installState: Schema.optionalKey(ServerProviderInstallState),
});
export type ServerProvider = typeof ServerProvider.Type;

export const ServerProviders = Schema.Array(ServerProvider);
export type ServerProviders = typeof ServerProviders.Type;

/**
 * Treat the optional `availability` as "available" when absent. This is
 * the rule legacy producers (which omit the field) and new producers
 * (which set it explicitly) agree on so consumers never have to thread
 * `?? "available"` defaults through their code paths.
 */
export const isProviderAvailable = (snapshot: ServerProvider): boolean =>
  snapshot.availability !== "unavailable";

export const ServerObservability = Schema.Struct({
  logsDirectoryPath: TrimmedNonEmptyString,
  localTracingEnabled: Schema.Boolean,
  otlpTracesUrl: Schema.optional(TrimmedNonEmptyString),
  otlpTracesEnabled: Schema.Boolean,
  otlpMetricsUrl: Schema.optional(TrimmedNonEmptyString),
  otlpMetricsEnabled: Schema.Boolean,
});
export type ServerObservability = typeof ServerObservability.Type;

export const ServerTraceDiagnosticsErrorKind = Schema.Literals([
  "trace-file-not-found",
  "trace-file-read-failed",
]);
export type ServerTraceDiagnosticsErrorKind = typeof ServerTraceDiagnosticsErrorKind.Type;

export const ServerTraceDiagnosticsSpanSummary = Schema.Struct({
  name: TrimmedNonEmptyString,
  count: NonNegativeInt,
  failureCount: NonNegativeInt,
  totalDurationMs: Schema.Number,
  averageDurationMs: Schema.Number,
  maxDurationMs: Schema.Number,
});
export type ServerTraceDiagnosticsSpanSummary = typeof ServerTraceDiagnosticsSpanSummary.Type;

export const ServerTraceDiagnosticsFailureSummary = Schema.Struct({
  name: TrimmedNonEmptyString,
  cause: TrimmedNonEmptyString,
  count: NonNegativeInt,
  lastSeenAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsFailureSummary = typeof ServerTraceDiagnosticsFailureSummary.Type;

export const ServerTraceDiagnosticsRecentFailure = Schema.Struct({
  name: TrimmedNonEmptyString,
  cause: TrimmedNonEmptyString,
  durationMs: Schema.Number,
  endedAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsRecentFailure = typeof ServerTraceDiagnosticsRecentFailure.Type;

export const ServerTraceDiagnosticsSpanOccurrence = Schema.Struct({
  name: TrimmedNonEmptyString,
  durationMs: Schema.Number,
  endedAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsSpanOccurrence = typeof ServerTraceDiagnosticsSpanOccurrence.Type;

export const ServerTraceDiagnosticsLogEvent = Schema.Struct({
  spanName: TrimmedNonEmptyString,
  level: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
  seenAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsLogEvent = typeof ServerTraceDiagnosticsLogEvent.Type;

export const ServerTraceDiagnosticsResult = Schema.Struct({
  traceFilePath: TrimmedNonEmptyString,
  scannedFilePaths: Schema.Array(TrimmedNonEmptyString),
  readAt: Schema.DateTimeUtc,
  recordCount: NonNegativeInt,
  parseErrorCount: NonNegativeInt,
  firstSpanAt: Schema.Option(Schema.DateTimeUtc),
  lastSpanAt: Schema.Option(Schema.DateTimeUtc),
  failureCount: NonNegativeInt,
  interruptionCount: NonNegativeInt,
  slowSpanThresholdMs: NonNegativeInt,
  slowSpanCount: NonNegativeInt,
  logLevelCounts: Schema.Record(TrimmedNonEmptyString, NonNegativeInt),
  topSpansByCount: Schema.Array(ServerTraceDiagnosticsSpanSummary),
  slowestSpans: Schema.Array(ServerTraceDiagnosticsSpanOccurrence),
  commonFailures: Schema.Array(ServerTraceDiagnosticsFailureSummary),
  latestFailures: Schema.Array(ServerTraceDiagnosticsRecentFailure),
  latestWarningAndErrorLogs: Schema.Array(ServerTraceDiagnosticsLogEvent),
  partialFailure: Schema.Option(Schema.Boolean),
  error: Schema.Option(
    Schema.Struct({
      kind: ServerTraceDiagnosticsErrorKind,
      message: TrimmedNonEmptyString,
    }),
  ),
});
export type ServerTraceDiagnosticsResult = typeof ServerTraceDiagnosticsResult.Type;

export const ServerProcessSignal = Schema.Literals(["SIGINT", "SIGKILL"]);
export type ServerProcessSignal = typeof ServerProcessSignal.Type;

export const ServerProcessDiagnosticsEntry = Schema.Struct({
  pid: PositiveInt,
  ppid: NonNegativeInt,
  pgid: Schema.Option(Schema.Int),
  status: TrimmedNonEmptyString,
  cpuPercent: Schema.Number,
  rssBytes: NonNegativeInt,
  elapsed: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  depth: NonNegativeInt,
  childPids: Schema.Array(PositiveInt),
});
export type ServerProcessDiagnosticsEntry = typeof ServerProcessDiagnosticsEntry.Type;

export const ServerProcessDiagnosticsResult = Schema.Struct({
  serverPid: PositiveInt,
  readAt: Schema.DateTimeUtc,
  processCount: NonNegativeInt,
  totalRssBytes: NonNegativeInt,
  totalCpuPercent: Schema.Number,
  processes: Schema.Array(ServerProcessDiagnosticsEntry),
  error: Schema.Option(
    Schema.Struct({
      message: TrimmedNonEmptyString,
    }),
  ),
});
export type ServerProcessDiagnosticsResult = typeof ServerProcessDiagnosticsResult.Type;

export const ServerProcessResourceHistoryInput = Schema.Struct({
  windowMs: NonNegativeInt,
  bucketMs: NonNegativeInt,
});
export type ServerProcessResourceHistoryInput = typeof ServerProcessResourceHistoryInput.Type;

export const ServerProcessResourceHistoryBucket = Schema.Struct({
  startedAt: Schema.DateTimeUtc,
  endedAt: Schema.DateTimeUtc,
  avgCpuPercent: Schema.Number,
  maxCpuPercent: Schema.Number,
  maxRssBytes: NonNegativeInt,
  maxProcessCount: NonNegativeInt,
});
export type ServerProcessResourceHistoryBucket = typeof ServerProcessResourceHistoryBucket.Type;

export const ServerProcessResourceHistorySummary = Schema.Struct({
  processKey: TrimmedNonEmptyString,
  pid: PositiveInt,
  ppid: NonNegativeInt,
  command: TrimmedNonEmptyString,
  depth: NonNegativeInt,
  isServerRoot: Schema.Boolean,
  firstSeenAt: Schema.DateTimeUtc,
  lastSeenAt: Schema.DateTimeUtc,
  currentCpuPercent: Schema.Number,
  avgCpuPercent: Schema.Number,
  maxCpuPercent: Schema.Number,
  cpuSecondsApprox: Schema.Number,
  currentRssBytes: NonNegativeInt,
  maxRssBytes: NonNegativeInt,
  sampleCount: NonNegativeInt,
});
export type ServerProcessResourceHistorySummary = typeof ServerProcessResourceHistorySummary.Type;

export const ServerProcessResourceHistoryResult = Schema.Struct({
  readAt: Schema.DateTimeUtc,
  windowMs: NonNegativeInt,
  bucketMs: NonNegativeInt,
  sampleIntervalMs: NonNegativeInt,
  retainedSampleCount: NonNegativeInt,
  totalCpuSecondsApprox: Schema.Number,
  buckets: Schema.Array(ServerProcessResourceHistoryBucket),
  topProcesses: Schema.Array(ServerProcessResourceHistorySummary),
  error: Schema.Option(
    Schema.Struct({
      message: TrimmedNonEmptyString,
    }),
  ),
});
export type ServerProcessResourceHistoryResult = typeof ServerProcessResourceHistoryResult.Type;

export const ServerRuntimeLayerDiagnosticsInput = Schema.Struct({
  windowMs: Schema.optionalKey(NonNegativeInt),
  bucketMs: Schema.optionalKey(NonNegativeInt),
});
export type ServerRuntimeLayerDiagnosticsInput = typeof ServerRuntimeLayerDiagnosticsInput.Type;

export const ServerRuntimeLayerStatus = Schema.Literals([
  "online",
  "offline",
  "degraded",
  "unknown",
  "not-configured",
]);
export type ServerRuntimeLayerStatus = typeof ServerRuntimeLayerStatus.Type;

export const ServerRuntimeLayerRole = Schema.Literals([
  "desktop",
  "backend",
  "orchestrator",
  "provider-daemon",
  "provider-supervisor",
  "provider-runtime",
  "provider-cli",
  "source-control",
  "unknown-child",
]);
export type ServerRuntimeLayerRole = typeof ServerRuntimeLayerRole.Type;

export const ServerRuntimeLayerOwnerKind = Schema.Literals([
  "desktop-shell",
  "backend-root",
  "backend-descendant",
  "daemon-marker",
  "daemon-descendant",
  "supervisor-marker",
  "supervisor-descendant",
  "provider-reported",
  "source-control",
  "unknown",
]);
export type ServerRuntimeLayerOwnerKind = typeof ServerRuntimeLayerOwnerKind.Type;

export const ServerRuntimeLayerSummary = Schema.Struct({
  role: ServerRuntimeLayerRole,
  status: ServerRuntimeLayerStatus,
  pid: Schema.NullOr(PositiveInt),
  rssBytes: NonNegativeInt,
  cpuPercent: Schema.Number,
  uptimeLabel: Schema.NullOr(TrimmedNonEmptyString),
  lastEventAt: Schema.NullOr(IsoDateTime),
  notes: Schema.Array(TrimmedNonEmptyString),
});
export type ServerRuntimeLayerSummary = typeof ServerRuntimeLayerSummary.Type;

export const ServerRuntimeLayerProcess = Schema.Struct({
  role: ServerRuntimeLayerRole,
  ownerKind: ServerRuntimeLayerOwnerKind,
  pid: Schema.NullOr(PositiveInt),
  ppid: Schema.NullOr(NonNegativeInt),
  status: TrimmedNonEmptyString,
  cpuPercent: Schema.Number,
  rssBytes: NonNegativeInt,
  elapsed: Schema.NullOr(TrimmedNonEmptyString),
  commandLabel: TrimmedNonEmptyString,
  sanitizedCommand: TrimmedNonEmptyString,
  depth: NonNegativeInt,
  childPids: Schema.Array(PositiveInt),
  attribution: TrimmedNonEmptyString,
  lastSeenAt: Schema.NullOr(IsoDateTime),
  notes: Schema.Array(TrimmedNonEmptyString),
});
export type ServerRuntimeLayerProcess = typeof ServerRuntimeLayerProcess.Type;

export const ServerRuntimeLayerResourceBucket = Schema.Struct({
  role: ServerRuntimeLayerRole,
  startedAt: IsoDateTime,
  endedAt: IsoDateTime,
  maxRssBytes: NonNegativeInt,
  maxCpuPercent: Schema.Number,
  sampleCount: NonNegativeInt,
});
export type ServerRuntimeLayerResourceBucket = typeof ServerRuntimeLayerResourceBucket.Type;

export const ServerRuntimeLayerResourceSummary = Schema.Struct({
  processKey: TrimmedNonEmptyString,
  role: ServerRuntimeLayerRole,
  pid: Schema.NullOr(PositiveInt),
  currentRssBytes: NonNegativeInt,
  maxRssBytes: NonNegativeInt,
  currentCpuPercent: Schema.Number,
  avgCpuPercent: Schema.Number,
  maxCpuPercent: Schema.Number,
  sampleCount: NonNegativeInt,
  lastSeenAt: Schema.NullOr(IsoDateTime),
});
export type ServerRuntimeLayerResourceSummary = typeof ServerRuntimeLayerResourceSummary.Type;

export const ServerOrchestratorRecentEventTypeCount = Schema.Struct({
  eventType: TrimmedNonEmptyString,
  actorKind: Schema.NullOr(TrimmedNonEmptyString),
  count: NonNegativeInt,
  lastSeenAt: IsoDateTime,
});
export type ServerOrchestratorRecentEventTypeCount =
  typeof ServerOrchestratorRecentEventTypeCount.Type;

export const ServerOrchestratorProjectorCursor = Schema.Struct({
  projector: TrimmedNonEmptyString,
  cursor: NonNegativeInt,
  lag: NonNegativeInt,
  updatedAt: IsoDateTime,
  status: ServerRuntimeLayerStatus,
});
export type ServerOrchestratorProjectorCursor = typeof ServerOrchestratorProjectorCursor.Type;

export const ServerProviderRuntimeIngestionDiagnostics = Schema.Struct({
  cursor: NonNegativeInt,
  daemonEventCursor: NonNegativeInt,
  lag: NonNegativeInt,
  updatedAt: Schema.NullOr(IsoDateTime),
  lastDaemonEventAt: Schema.NullOr(IsoDateTime),
  status: ServerRuntimeLayerStatus,
});
export type ServerProviderRuntimeIngestionDiagnostics =
  typeof ServerProviderRuntimeIngestionDiagnostics.Type;

export const ServerOrchestratorStaleStateFlag = Schema.Struct({
  kind: TrimmedNonEmptyString,
  count: NonNegativeInt,
  severity: Schema.Literals(["info", "warning", "danger"]),
  message: TrimmedNonEmptyString,
});
export type ServerOrchestratorStaleStateFlag = typeof ServerOrchestratorStaleStateFlag.Type;

export const ServerOrchestratorDiagnostics = Schema.Struct({
  latestEventSequence: NonNegativeInt,
  projectionSequence: NonNegativeInt,
  projectionLag: NonNegativeInt,
  commandQueueDepth: NonNegativeInt,
  acceptedCommandCount: NonNegativeInt,
  rejectedCommandCount: NonNegativeInt,
  failedCommandCount: NonNegativeInt,
  projectCount: NonNegativeInt,
  threadCount: NonNegativeInt,
  pendingTurnCount: NonNegativeInt,
  runningTurnCount: NonNegativeInt,
  activeTurnCount: NonNegativeInt,
  recentEventTypeCounts: Schema.Array(ServerOrchestratorRecentEventTypeCount),
  projectorCursors: Schema.Array(ServerOrchestratorProjectorCursor),
  providerRuntimeIngestion: ServerProviderRuntimeIngestionDiagnostics,
  staleStateFlags: Schema.Array(ServerOrchestratorStaleStateFlag),
});
export type ServerOrchestratorDiagnostics = typeof ServerOrchestratorDiagnostics.Type;

export const ServerProviderDaemonRecentCommandSummary = Schema.Struct({
  status: Schema.Literals(["running", "completed", "failed", "unknown"]),
  method: TrimmedNonEmptyString,
  durationMs: Schema.NullOr(Schema.Number),
  updatedAt: IsoDateTime,
  error: Schema.NullOr(TrimmedNonEmptyString),
});
export type ServerProviderDaemonRecentCommandSummary =
  typeof ServerProviderDaemonRecentCommandSummary.Type;

export const ServerProviderDaemonRuntimeEventSummary = Schema.Struct({
  eventType: TrimmedNonEmptyString,
  count: NonNegativeInt,
  lastSeenAt: Schema.NullOr(IsoDateTime),
});
export type ServerProviderDaemonRuntimeEventSummary =
  typeof ServerProviderDaemonRuntimeEventSummary.Type;

export const ServerProviderDaemonDiagnostics = Schema.Struct({
  available: Schema.Boolean,
  reachable: Schema.Boolean,
  status: ServerRuntimeLayerStatus,
  pid: Schema.NullOr(PositiveInt),
  ppid: Schema.NullOr(NonNegativeInt),
  mode: Schema.NullOr(TrimmedNonEmptyString),
  transport: Schema.NullOr(TrimmedNonEmptyString),
  healthLatencyMs: Schema.NullOr(Schema.Number),
  startedAt: Schema.NullOr(IsoDateTime),
  activeSessionCount: NonNegativeInt,
  activeStreamCount: NonNegativeInt,
  retainedEventCount: NonNegativeInt,
  eventCursor: NonNegativeInt,
  leaseCount: NonNegativeInt,
  commandCount: NonNegativeInt,
  runningCommandCount: NonNegativeInt,
  completedCommandCount: NonNegativeInt,
  failedCommandCount: NonNegativeInt,
  totalRpcCount: NonNegativeInt,
  failedRpcCount: NonNegativeInt,
  maxRpcDurationMs: Schema.Number,
  meanRpcDurationMs: Schema.NullOr(Schema.Number),
  sqliteBusyTimeoutMs: Schema.NullOr(NonNegativeInt),
  recentCommands: Schema.Array(ServerProviderDaemonRecentCommandSummary),
  runtimeEventSummaries: Schema.Array(ServerProviderDaemonRuntimeEventSummary),
  error: Schema.NullOr(TrimmedNonEmptyString),
});
export type ServerProviderDaemonDiagnostics = typeof ServerProviderDaemonDiagnostics.Type;

export const ServerProviderSupervisorDiagnostics = Schema.Struct({
  configured: Schema.Boolean,
  reachable: Schema.Boolean,
  status: ServerRuntimeLayerStatus,
  pid: Schema.NullOr(PositiveInt),
  ppid: Schema.NullOr(NonNegativeInt),
  transport: Schema.NullOr(TrimmedNonEmptyString),
  healthLatencyMs: Schema.NullOr(Schema.Number),
  activeSessionCount: NonNegativeInt,
  activeStreamCount: NonNegativeInt,
  retainedEventCount: NonNegativeInt,
  commandCount: NonNegativeInt,
  runningCommandCount: NonNegativeInt,
  completedCommandCount: NonNegativeInt,
  failedCommandCount: NonNegativeInt,
  sessionCounts: Schema.Record(TrimmedNonEmptyString, NonNegativeInt),
  error: Schema.NullOr(TrimmedNonEmptyString),
});
export type ServerProviderSupervisorDiagnostics = typeof ServerProviderSupervisorDiagnostics.Type;

export const ServerRuntimeLayerResources = Schema.Struct({
  sampleIntervalMs: NonNegativeInt,
  retainedSampleCount: NonNegativeInt,
  buckets: Schema.Array(ServerRuntimeLayerResourceBucket),
  processes: Schema.Array(ServerRuntimeLayerResourceSummary),
});
export type ServerRuntimeLayerResources = typeof ServerRuntimeLayerResources.Type;

export const ServerRuntimeLayerDiagnosticsError = Schema.Struct({
  source: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
});
export type ServerRuntimeLayerDiagnosticsError = typeof ServerRuntimeLayerDiagnosticsError.Type;

export const ServerRuntimeLayerDiagnosticsResult = Schema.Struct({
  readAt: IsoDateTime,
  platform: TrimmedNonEmptyString,
  windowMs: NonNegativeInt,
  bucketMs: NonNegativeInt,
  collectionSource: TrimmedNonEmptyString,
  partialFailure: Schema.Boolean,
  runtimeLayers: Schema.Array(ServerRuntimeLayerSummary),
  orchestrator: ServerOrchestratorDiagnostics,
  subprocesses: Schema.Array(ServerRuntimeLayerProcess),
  providerDaemon: ServerProviderDaemonDiagnostics,
  providerSupervisor: ServerProviderSupervisorDiagnostics,
  providerPipeline: Schema.optionalKey(ProviderPipelineDiagnostics),
  resources: ServerRuntimeLayerResources,
  errors: Schema.Array(ServerRuntimeLayerDiagnosticsError),
});
export type ServerRuntimeLayerDiagnosticsResult = typeof ServerRuntimeLayerDiagnosticsResult.Type;

export const ServerSignalProcessInput = Schema.Struct({
  pid: PositiveInt,
  signal: ServerProcessSignal,
});
export type ServerSignalProcessInput = typeof ServerSignalProcessInput.Type;

export const ServerSignalProcessResult = Schema.Struct({
  pid: PositiveInt,
  signal: ServerProcessSignal,
  signaled: Schema.Boolean,
  message: Schema.Option(TrimmedNonEmptyString),
});
export type ServerSignalProcessResult = typeof ServerSignalProcessResult.Type;

/** Owner-facing startup policy, not proof of a live native owner or login. */
export const ServerProviderDataProfile = Schema.Struct({
  scope: Schema.Literals(["profile-local", "shared", "unconfigured"]),
  // The native account directory and shell defaults can differ. Older
  // servers omit this policy, so clients must not infer it from nativeHome.
  toolHome: Schema.optionalKey(Schema.Literals(["user", "profile-local"])),
  // A proposed private home is useful for deliberate manual sign-in even when
  // its disabled provider has not created the directory. Never include tokens.
  nativeHome: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ServerProviderDataProfile = typeof ServerProviderDataProfile.Type;

export const ServerConfig = Schema.Struct({
  sourceRevision: Schema.optionalKey(Schema.String),
  dataProfile: Schema.optional(Schema.Literals(["production", "debug"])),
  dataDirectoryPath: Schema.optional(TrimmedNonEmptyString),
  providerDataProfiles: Schema.optional(
    Schema.Record(ProviderInstanceId, ServerProviderDataProfile),
  ),
  environment: ExecutionEnvironmentDescriptor,
  auth: ServerAuthDescriptor,
  cwd: TrimmedNonEmptyString,
  keybindingsConfigPath: TrimmedNonEmptyString,
  systemPromptPath: TrimmedNonEmptyString,
  keybindings: ResolvedKeybindingsConfig,
  issues: ServerConfigIssues,
  providers: ServerProviders,
  providerInstallCapabilities: Schema.optionalKey(
    Schema.Record(ProviderDriverKind, ServerProviderInstallCapabilities),
  ),
  availableEditors: Schema.Array(EditorId),
  terminal: Schema.optionalKey(TerminalAvailability),
  observability: ServerObservability,
  settings: ServerSettings,
  clientSettings: ClientSettingsSchema,
  /** Exact connection-scoped capability matching `privateVisualizationRead`. */
  visualizationsReadable: Schema.optionalKey(Schema.Boolean),
  // Old servers have no catalog stream. Negotiate before subscribing.
  behaviorPlugins: Schema.optionalKey(Schema.Literal(1)),
  behaviorRuntime: Schema.optionalKey(Schema.Literal(1)),
  /** Normalized SQLite-backed workspace state (present when `capabilities.workspaceState` is true). */
  workspaceState: Schema.optionalKey(WorkspaceStateSnapshot),
});
export type ServerConfig = typeof ServerConfig.Type;

export const MAX_SYSTEM_PROMPT_BYTES = 256 * 1024;

export const ServerOpenSystemPromptFileResult = Schema.Struct({
  path: TrimmedNonEmptyString,
});
export type ServerOpenSystemPromptFileResult = typeof ServerOpenSystemPromptFileResult.Type;

export const ServerGetSystemPromptResult = Schema.Struct({
  content: Schema.String.check(Schema.isMaxLength(MAX_SYSTEM_PROMPT_BYTES)),
  exists: Schema.Boolean,
});
export type ServerGetSystemPromptResult = typeof ServerGetSystemPromptResult.Type;

export const ServerSetSystemPromptInput = Schema.Struct({
  content: Schema.String.check(Schema.isMaxLength(MAX_SYSTEM_PROMPT_BYTES)),
});
export type ServerSetSystemPromptInput = typeof ServerSetSystemPromptInput.Type;

export class ServerSystemPromptFileError extends Schema.TaggedErrorClass<ServerSystemPromptFileError>()(
  "ServerSystemPromptFileError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const ServerUpsertKeybindingReplaceTarget = Schema.Struct({
  key: KeybindingValue,
  command: KeybindingCommand,
  when: Schema.optional(KeybindingWhen),
});

export const ServerUpsertKeybindingInput = Schema.Struct({
  key: KeybindingValue,
  command: KeybindingCommand,
  when: Schema.optional(KeybindingWhen),
  replace: Schema.optional(ServerUpsertKeybindingReplaceTarget),
});
export type ServerUpsertKeybindingInput = typeof ServerUpsertKeybindingInput.Type;

export const ServerRemoveKeybindingInput = Schema.Union([
  ServerUpsertKeybindingReplaceTarget,
  Schema.Struct({ command: KeybindingCommand, resetToDefault: Schema.Literal(true) }),
]);
export type ServerRemoveKeybindingInput = typeof ServerRemoveKeybindingInput.Type;

export const ServerUpsertKeybindingResult = Schema.Struct({
  keybindings: ResolvedKeybindingsConfig,
  issues: ServerConfigIssues,
});
export type ServerUpsertKeybindingResult = typeof ServerUpsertKeybindingResult.Type;

export const ServerRemoveKeybindingResult = ServerUpsertKeybindingResult;
export type ServerRemoveKeybindingResult = typeof ServerRemoveKeybindingResult.Type;

export const ServerConfigUpdatedPayload = Schema.Struct({
  issues: ServerConfigIssues,
  providers: ServerProviders,
  settings: Schema.optional(ServerSettings),
  clientSettings: Schema.optional(ClientSettingsSchema),
});
export type ServerConfigUpdatedPayload = typeof ServerConfigUpdatedPayload.Type;

export const ServerConfigKeybindingsUpdatedPayload = Schema.Struct({
  keybindings: ResolvedKeybindingsConfig,
  issues: ServerConfigIssues,
});
export type ServerConfigKeybindingsUpdatedPayload =
  typeof ServerConfigKeybindingsUpdatedPayload.Type;

export const ServerConfigProviderStatusesPayload = Schema.Struct({
  providers: ServerProviders,
});
export type ServerConfigProviderStatusesPayload = typeof ServerConfigProviderStatusesPayload.Type;

export const ServerConfigSettingsUpdatedPayload = Schema.Struct({
  settings: ServerSettings,
  // Derived from these exact settings by the authenticated selected server.
  // Legacy omission means unknown and retires any previous setup metadata.
  providerDataProfiles: Schema.optional(
    Schema.Record(ProviderInstanceId, ServerProviderDataProfile),
  ),
});
export type ServerConfigSettingsUpdatedPayload = typeof ServerConfigSettingsUpdatedPayload.Type;

export const ServerConfigClientSettingsUpdatedPayload = Schema.Struct({
  clientSettings: ClientSettingsSchema,
});
export type ServerConfigClientSettingsUpdatedPayload =
  typeof ServerConfigClientSettingsUpdatedPayload.Type;

export const ServerConfigWorkspaceStateUpdatedPayload = Schema.Struct({
  workspaceState: WorkspaceStateSnapshot,
});
export type ServerConfigWorkspaceStateUpdatedPayload =
  typeof ServerConfigWorkspaceStateUpdatedPayload.Type;

export const ServerConfigStreamSnapshotEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("snapshot"),
  config: ServerConfig,
});
export type ServerConfigStreamSnapshotEvent = typeof ServerConfigStreamSnapshotEvent.Type;

export const ServerConfigStreamKeybindingsUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("keybindingsUpdated"),
  payload: ServerConfigKeybindingsUpdatedPayload,
});
export type ServerConfigStreamKeybindingsUpdatedEvent =
  typeof ServerConfigStreamKeybindingsUpdatedEvent.Type;

export const ServerConfigStreamProviderStatusesEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("providerStatuses"),
  payload: ServerConfigProviderStatusesPayload,
});
export type ServerConfigStreamProviderStatusesEvent =
  typeof ServerConfigStreamProviderStatusesEvent.Type;

export const ServerConfigStreamSettingsUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("settingsUpdated"),
  payload: ServerConfigSettingsUpdatedPayload,
});
export type ServerConfigStreamSettingsUpdatedEvent =
  typeof ServerConfigStreamSettingsUpdatedEvent.Type;

export const ServerConfigStreamClientSettingsUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("clientSettingsUpdated"),
  payload: ServerConfigClientSettingsUpdatedPayload,
});
export type ServerConfigStreamClientSettingsUpdatedEvent =
  typeof ServerConfigStreamClientSettingsUpdatedEvent.Type;

export const ServerConfigStreamWorkspaceStateUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("workspaceStateUpdated"),
  payload: ServerConfigWorkspaceStateUpdatedPayload,
});
export type ServerConfigStreamWorkspaceStateUpdatedEvent =
  typeof ServerConfigStreamWorkspaceStateUpdatedEvent.Type;

export const ServerConfigStreamEvent = Schema.Union([
  ServerConfigStreamSnapshotEvent,
  ServerConfigStreamKeybindingsUpdatedEvent,
  ServerConfigStreamProviderStatusesEvent,
  ServerConfigStreamSettingsUpdatedEvent,
  ServerConfigStreamClientSettingsUpdatedEvent,
  ServerConfigStreamWorkspaceStateUpdatedEvent,
]);
export type ServerConfigStreamEvent = typeof ServerConfigStreamEvent.Type;

export const ServerLifecycleReadyPayload = Schema.Struct({
  at: IsoDateTime,
  environment: ExecutionEnvironmentDescriptor,
});
export type ServerLifecycleReadyPayload = typeof ServerLifecycleReadyPayload.Type;

export const ServerLifecycleWelcomePayload = Schema.Struct({
  environment: ExecutionEnvironmentDescriptor,
  cwd: TrimmedNonEmptyString,
  projectName: TrimmedNonEmptyString,
  bootstrapProjectId: Schema.optional(ProjectId),
  bootstrapThreadId: Schema.optional(ThreadId),
});
export type ServerLifecycleWelcomePayload = typeof ServerLifecycleWelcomePayload.Type;

export const ServerLifecycleStreamWelcomeEvent = Schema.Struct({
  version: Schema.Literal(1),
  sequence: NonNegativeInt,
  type: Schema.Literal("welcome"),
  payload: ServerLifecycleWelcomePayload,
});
export type ServerLifecycleStreamWelcomeEvent = typeof ServerLifecycleStreamWelcomeEvent.Type;

export const ServerLifecycleStreamReadyEvent = Schema.Struct({
  version: Schema.Literal(1),
  sequence: NonNegativeInt,
  type: Schema.Literal("ready"),
  payload: ServerLifecycleReadyPayload,
});
export type ServerLifecycleStreamReadyEvent = typeof ServerLifecycleStreamReadyEvent.Type;

export const ServerLifecycleStreamEvent = Schema.Union([
  ServerLifecycleStreamWelcomeEvent,
  ServerLifecycleStreamReadyEvent,
]);
export type ServerLifecycleStreamEvent = typeof ServerLifecycleStreamEvent.Type;

export const ServerProviderUpdatedPayload = Schema.Struct({
  providers: ServerProviders,
});
export type ServerProviderUpdatedPayload = typeof ServerProviderUpdatedPayload.Type;

export const ServerProviderUpdateInput = Schema.Struct({
  provider: ProviderDriverKind,
  instanceId: Schema.optionalKey(ProviderInstanceId),
});
export type ServerProviderUpdateInput = typeof ServerProviderUpdateInput.Type;

export const ServerProviderInstallInput = Schema.Struct({
  provider: ProviderDriverKind,
  instanceId: Schema.optionalKey(ProviderInstanceId),
});
export type ServerProviderInstallInput = typeof ServerProviderInstallInput.Type;

export const ServerProviderLoginMethod = Schema.Literals(["claudeai", "console", "sso"]);
export type ServerProviderLoginMethod = typeof ServerProviderLoginMethod.Type;

export const ServerProviderLoginInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  // Older clients cannot decode intermediate account checks. They still
  // receive the same final success or error as a progress-aware client.
  supportsAccountCheckProgress: Schema.optionalKey(Schema.Boolean),
  forceLogin: Schema.optionalKey(Schema.Boolean),
  loginMethod: Schema.optionalKey(ServerProviderLoginMethod),
});
export type ServerProviderLoginInput = typeof ServerProviderLoginInput.Type;

// Account changes are one-shot actions on the requester's private stream.
// Never forward them to a browser launcher or the daemon's command ledger.
export const ServerProviderDeviceLoginInput = Schema.Struct({
  ...ServerProviderLoginInput.fields,
  museAction: Schema.optionalKey(Schema.Literals(["login", "sign-out"])),
  accountGeneration: Schema.optionalKey(ProviderAccountGeneration),
  confirmSharedMuseAccount: Schema.optionalKey(Schema.Literal(true)),
});
export type ServerProviderDeviceLoginInput = typeof ServerProviderDeviceLoginInput.Type;

export const ServerProviderLoginCodeInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  loginId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  code: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
});
export type ServerProviderLoginCodeInput = typeof ServerProviderLoginCodeInput.Type;

const DeviceLoginVerificationUrl = Schema.Union([
  Schema.Literal("https://auth.openai.com/codex/device"),
  Schema.String.check(
    Schema.isMaxLength(4096),
    Schema.isPattern(/^https:\/\/(?:accounts|auth)\.x\.ai\/oauth2\/device(?:\?[^\s#]*)?$/u),
  ),
]);

// Muse 1.5.1 pre-fills the user code. Match the complete native URL literally
// so a second code, a redirect or an alternate origin cannot reach the browser.
export const MuseDeviceLoginInstructions = Schema.Struct({
  type: Schema.Literal("device-code"),
  verificationUrl: Schema.String,
  userCode: Schema.String.check(Schema.isPattern(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u)),
}).check(
  Schema.makeFilter(
    ({ verificationUrl, userCode }) =>
      verificationUrl === `https://auth.meta.com/oauth/device/?code=${userCode}`,
  ),
);

// Ephemeral, requester-only instructions. Never include these in provider
// snapshots, persisted settings or a replaying subscription.
export const ServerProviderDeviceLoginEvent = Schema.Union([
  MuseDeviceLoginInstructions,
  Schema.Struct({
    type: Schema.Literal("device-code"),
    verificationUrl: DeviceLoginVerificationUrl,
    userCode: Schema.String.check(Schema.isPattern(/^[A-Z0-9]{2,16}-[A-Z0-9]{2,16}$/u)),
  }),
  Schema.Struct({
    type: Schema.Literal("oauth-code"),
    loginId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    authorizationUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    type: Schema.Literal("verification-required"),
    verificationUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
  }),
  Schema.Struct({ type: Schema.Literal("checking-account") }),
  Schema.Struct({ type: Schema.Literal("authenticated") }),
  Schema.Struct({ type: Schema.Literal("signed-out") }),
]);
export type ServerProviderDeviceLoginEvent = typeof ServerProviderDeviceLoginEvent.Type;

export const ServerProviderLoginResult = Schema.Struct({
  instanceId: ProviderInstanceId,
  provider: ProviderDriverKind,
  command: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
  outcome: Schema.optional(Schema.Literals(["authenticated", "started"])),
});
export type ServerProviderLoginResult = typeof ServerProviderLoginResult.Type;

export const ServerProviderRuntimeRestartInput = Schema.Struct({
  instanceId: ProviderInstanceId,
});
export type ServerProviderRuntimeRestartInput = typeof ServerProviderRuntimeRestartInput.Type;

export const ServerProviderRuntimeRestartResult = Schema.Struct({
  providers: ServerProviders,
  instanceId: ProviderInstanceId,
  provider: ProviderDriverKind,
  stoppedSessionCount: NonNegativeInt,
});
export type ServerProviderRuntimeRestartResult = typeof ServerProviderRuntimeRestartResult.Type;

export class ServerProviderRuntimeRestartError extends Schema.TaggedErrorClass<ServerProviderRuntimeRestartError>()(
  "ServerProviderRuntimeRestartError",
  {
    instanceId: ProviderInstanceId,
    reason: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider runtime restart failed for ${this.instanceId}: ${this.reason}`;
  }
}

export class ServerProviderUpdateError extends Schema.TaggedErrorClass<ServerProviderUpdateError>()(
  "ServerProviderUpdateError",
  {
    provider: ProviderDriverKind,
    reason: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider update failed for ${this.provider}: ${this.reason}`;
  }
}

export class ServerProviderInstallError extends Schema.TaggedErrorClass<ServerProviderInstallError>()(
  "ServerProviderInstallError",
  {
    provider: ProviderDriverKind,
    reason: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider install failed for ${this.provider}: ${this.reason}`;
  }
}

export class ServerProviderLoginError extends Schema.TaggedErrorClass<ServerProviderLoginError>()(
  "ServerProviderLoginError",
  {
    instanceId: ProviderInstanceId,
    reason: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider login failed for ${this.instanceId}: ${this.reason}`;
  }
}
