import { ComputerUseOperation, ComputerUseResult } from "./mcp.ts";
import { ProviderMcpNativeInput, ProviderMcpResult } from "./providerMcp.ts";
import { ServerProviderLoginInput, ServerProviderLoginResult } from "./server.ts";
import {
  ProviderSecurityReadInput,
  ProviderSecurityNativeRefreshInput,
  ProviderSecurityResult,
} from "./providerSecurity.ts";
import { ProviderCompactThreadInput } from "./providerCompaction.ts";
import { ProviderTaskControlInput, ProviderTaskControlResult } from "./providerTaskControls.ts";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import {
  ProviderRespondToInteractionInput,
  ProviderResolveInteractionUrlInput,
} from "./providerInteraction.ts";

import {
  IsoDateTime,
  NonNegativeInt,
  PortSchema,
  ThreadId,
  TurnId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  OrchestrationThreadTurnSubagentDetailBodyFields,
  ThreadTurnSubagentId,
  orchestrationThreadTurnSubagentDetailBodyIssues,
} from "./orchestration.ts";
import {
  ProviderConversationRewindIdentity,
  ProviderPrepareConversationRollbackInput,
  ProviderFinishConversationRollbackInput,
  ProviderInterruptTurnInput,
  ProviderRespondToRequestInput,
  ProviderRespondToUserInputInput,
  ProviderSessionForkDiscardInput,
  ProviderSessionForkInput,
  ProviderSessionForkResult,
  ProviderSnoozeUserInputInput,
  ProviderSendTurnInput,
  ProviderPrepareFailedRootRecoveryInput,
  ProviderReadFailedRootRecoveryInput,
  ProviderFailedRootRecoveryPreparation,
  ProviderSession,
  ProviderSessionStartInput,
  ProviderSteerTurnInput,
  ProviderStopSessionInput,
  ProviderReapIdleCodexSessionInput,
  ProviderReapIdleSessionInput,
  ProviderTurnSteerResult,
  ProviderTurnStartResult,
} from "./provider.ts";
import {
  ProviderThreadGoal,
  ProviderThreadGoalClearInput,
  ProviderThreadGoalClearResult,
  ProviderThreadGoalGetInput,
  ProviderThreadGoalSetInput,
} from "./providerGoal.ts";
import { ProviderRuntimeEvent } from "./providerRuntime.ts";
import { ProviderPipelineDiagnostics } from "./providerPipelineDiagnostics.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ProviderSupervisorHealthSummary } from "./providerSupervisor.ts";

export const PROVIDER_DAEMON_HEALTH_PATH = "/api/provider-daemon/health";
export const PROVIDER_DAEMON_LIVENESS_PATH = "/api/provider-daemon/liveness";
export const PROVIDER_DAEMON_STARTUP_READINESS_PATH = "/api/provider-daemon/startup-readiness";
export const PROVIDER_DAEMON_RPC_PATH = "/api/provider-daemon/rpc";
export const PROVIDER_DAEMON_EVENTS_PATH = "/api/provider-daemon/events";
export const PROVIDER_DAEMON_LEASES_PATH = "/api/provider-daemon/leases";
export const PROVIDER_DAEMON_RETIRE_PATH = "/api/provider-daemon/retire";
export const PROVIDER_DAEMON_DRAIN_PATH = "/api/provider-daemon/drain";

/**
 * Private bootstrap-owner cooperative retirement, deliberately absent from the
 * lease capability enum. Every field identifies the daemon that is answering,
 * rather than the replacement build. The nonce correlates one native reply;
 * authentication remains the existing private bootstrap credential.
 */
// The private retirement identity is emitted by DateTime.formatIso. Unlike
// legacy display/health timestamps, it must be a finite canonical UTC instant.
// A pattern alone accepts impossible calendar dates which Date.parse normalizes;
// the exact round trip rejects those without changing the shared legacy schema.
const ProviderDaemonRetirementStartedAt = Schema.String.check(
  Schema.isMinLength(24),
  Schema.isMaxLength(24),
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  Schema.makeFilter((value) => {
    // Keep the native parser bounded even for callers collecting every issue.
    if (value.length !== 24) return false;
    const milliseconds = Date.parse(value);
    return (
      Number.isFinite(milliseconds) &&
      DateTime.formatIso(DateTime.makeUnsafe(milliseconds)) === value
    );
  }),
);

const ProviderDaemonRetirementFields = {
  protocolVersion: Schema.Literal(1),
  pid: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4_294_967_295 })),
  startedAt: ProviderDaemonRetirementStartedAt,
  runtimeBuildId: Schema.String.check(Schema.isMaxLength(64), Schema.isPattern(/^[a-f0-9]{64}$/)),
  dataProfile: Schema.Literals(["production", "debug"]),
  dataProfileId: Schema.String.check(Schema.isMaxLength(64), Schema.isPattern(/^[a-f0-9]{64}$/)),
  nonce: Schema.String.check(Schema.isMaxLength(64), Schema.isPattern(/^[a-f0-9]{64}$/)),
};
export const ProviderDaemonRetirementRequest = Schema.Struct(
  ProviderDaemonRetirementFields,
).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ProviderDaemonRetirementRequest = typeof ProviderDaemonRetirementRequest.Type;
export const ProviderDaemonRetirementResponse = Schema.Struct({
  accepted: Schema.Literal(true),
  ...ProviderDaemonRetirementFields,
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ProviderDaemonRetirementResponse = typeof ProviderDaemonRetirementResponse.Type;

export const ProviderDaemonId = Schema.String.check(
  Schema.isMinLength(16),
  Schema.isMaxLength(16),
  Schema.isPattern(/^[a-f0-9]{16}$/),
);
export type ProviderDaemonId = typeof ProviderDaemonId.Type;

export const ProviderDaemonDrainRequest = Schema.Struct({
  ...ProviderDaemonRetirementFields,
  daemonId: ProviderDaemonId,
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ProviderDaemonDrainRequest = typeof ProviderDaemonDrainRequest.Type;
export const ProviderDaemonDrainResponse = Schema.Struct({
  accepted: Schema.Literal(true),
  ...ProviderDaemonRetirementFields,
  daemonId: ProviderDaemonId,
  alreadyDraining: Schema.optional(Schema.Boolean),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ProviderDaemonDrainResponse = typeof ProviderDaemonDrainResponse.Type;

const ProviderDaemonToken = Schema.String.check(Schema.isMinLength(32));
const ProviderDaemonCommandId = Schema.String.check(Schema.isMinLength(16));
const ProviderDaemonLeaseId = Schema.String.check(Schema.isMinLength(16));

/**
 * Windows recycles PIDs. FILETIME must remain a canonical decimal string:
 * converting the unsigned 64-bit native value to Number loses identity bits.
 * These are ownership correlation fields, not authentication credentials.
 */
export const WindowsProcessIdentity = Schema.Struct({
  pid: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4_294_967_295 })),
  creationTime100ns: Schema.String.check(
    Schema.isPattern(/^[1-9][0-9]{0,19}$/),
    Schema.makeFilter((value) => value.length < 20 || value <= "18446744073709551615"),
  ),
});
export type WindowsProcessIdentity = typeof WindowsProcessIdentity.Type;

export const WindowsOwnershipId = Schema.String.check(Schema.isUUID());
export const WindowsOwnershipState = Schema.Literals(["prepared", "committed"]);

export const ProviderDaemonTransport = Schema.Literals(["tcp", "ipc"]);
export type ProviderDaemonTransport = typeof ProviderDaemonTransport.Type;

export const ProviderRuntimeProcessMode = Schema.Literals([
  "provider-daemon",
  "provider-supervisor",
]);
export type ProviderRuntimeProcessMode = typeof ProviderRuntimeProcessMode.Type;

export const ProviderDaemonCapability = Schema.Literals(["health", "events", "rpc", "lease"]);
export type ProviderDaemonCapability = typeof ProviderDaemonCapability.Type;

/** These two refusals prove only that an attempted configuration replacement
 * was not admitted. They never authorize replacement, a paid-input replay or
 * generic recovery. Keep this finite semantic witness separate from the outer
 * exception class and diagnostic prose across the authenticated daemon wire. */
export const ProviderDaemonSessionReconfigurationRefusal = Schema.Literals([
  "subagent-concurrency-active",
  "codex-context-window-active",
]);
export type ProviderDaemonSessionReconfigurationRefusal =
  typeof ProviderDaemonSessionReconfigurationRefusal.Type;

/** A Cafe-authored failed-root retirement refusal proves that this exact cold
 * continuation did not cross its retirement or paid-input boundary. It is not
 * a generic retry flag: authenticated request/owner admission must be repeated
 * before another attempt, and legacy omission leaves the outcome unknown. */
export const ProviderDaemonFailedRootRetirementRefusal = Schema.Literals([
  "invalid-request",
  "owner-changed",
  "native-context-unavailable",
  "history-unavailable",
  "compaction-pending",
  "root-start-pending",
  "closed",
  "root-proof-changed",
  "notifications-pending",
]);
export type ProviderDaemonFailedRootRetirementRefusal =
  typeof ProviderDaemonFailedRootRetirementRefusal.Type;

export const ProviderDaemonCommandDiagnostic = Schema.Struct({
  commandId: Schema.String,
  method: Schema.String,
  status: Schema.optional(Schema.Literals(["running", "completed", "failed"])),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  durationMs: Schema.optional(Schema.Number),
  requestSummary: Schema.optional(Schema.Unknown),
  responseSummary: Schema.optional(Schema.Unknown),
  errorTag: Schema.optional(Schema.String),
  sessionReconfigurationRefusal: Schema.optional(ProviderDaemonSessionReconfigurationRefusal),
  failedRootRetirementRefusal: Schema.optional(ProviderDaemonFailedRootRetirementRefusal),
  errorMessage: Schema.optional(Schema.String),
});
export type ProviderDaemonCommandDiagnostic = typeof ProviderDaemonCommandDiagnostic.Type;

export const ProviderDaemonPersistenceHealth = Schema.Struct({
  sqliteBusyTimeoutMs: NonNegativeInt,
});
export type ProviderDaemonPersistenceHealth = typeof ProviderDaemonPersistenceHealth.Type;

export const ProviderDaemonClientConfig = Schema.Struct({
  daemonId: Schema.optional(ProviderDaemonId),
  httpBaseUrl: Schema.String,
  transport: Schema.optional(ProviderDaemonTransport),
  socketPath: Schema.optional(Schema.String),
  token: ProviderDaemonToken,
  leaseId: Schema.optional(ProviderDaemonLeaseId),
});
export type ProviderDaemonClientConfig = typeof ProviderDaemonClientConfig.Type;

export const ProviderDaemonBootstrap = Schema.Struct({
  // A fresh desktop-owned attempt may expose this private progress pipe. Other
  // roles/launches must never infer descriptor ownership from ambient state.
  startupProgressFd: Schema.optional(Schema.Literal(4)),
  mode: ProviderRuntimeProcessMode,
  daemonId: Schema.optional(ProviderDaemonId),
  drainingDaemonIds: Schema.optional(Schema.Array(ProviderDaemonId).check(Schema.isMaxLength(16))),
  transport: Schema.optional(ProviderDaemonTransport),
  port: Schema.optional(PortSchema),
  host: Schema.optional(Schema.String),
  socketPath: Schema.optional(Schema.String),
  cafeCodeHome: Schema.String,
  dataProfile: Schema.optional(Schema.Literals(["production", "debug"])),
  configuredCafeCodeHome: Schema.optional(Schema.String),
  // Main backend loopback port used by provider-owned Cafe MCP clients. The
  // provider daemon's own transport is not the Cafe application listener.
  cafeMcpPort: Schema.optional(PortSchema),
  token: ProviderDaemonToken,
  runtimeBuildId: Schema.optional(Schema.String),
  // Delivered only in the private bootstrap stream; the authenticated child
  // echoes this generation together with its own cached native identity.
  windowsOwnershipId: Schema.optional(WindowsOwnershipId),
  otlpTracesUrl: Schema.optional(Schema.String),
  otlpMetricsUrl: Schema.optional(Schema.String),
});
export type ProviderDaemonBootstrap = typeof ProviderDaemonBootstrap.Type;

export const ProviderDaemonMarker = Schema.Struct({
  version: Schema.Literals([1, 2]),
  mode: Schema.optional(ProviderRuntimeProcessMode),
  daemonId: Schema.optional(ProviderDaemonId),
  draining: Schema.optional(Schema.Boolean),
  // Missing is legacy unknown, not evidence of the reader's current profile.
  dataProfile: Schema.optional(Schema.Literals(["production", "debug"])),
  dataProfileId: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  protocolVersion: Schema.optional(NonNegativeInt),
  pid: NonNegativeInt,
  ppid: Schema.optional(NonNegativeInt),
  transport: Schema.optional(ProviderDaemonTransport),
  port: Schema.optional(PortSchema),
  host: Schema.optional(Schema.String),
  httpBaseUrl: Schema.String,
  socketPath: Schema.optional(Schema.String),
  credentialPath: Schema.optional(Schema.String),
  // Whether the credential file is encrypted with Electron safeStorage. When
  // absent, readers must assume `true`: markers written before this field
  // existed always stored an encrypted credential. `false` means the token is
  // stored as plaintext (protected only by the file's 0600 mode) because OS
  // keyring encryption was unavailable at spawn time.
  credentialEncrypted: Schema.optional(Schema.Boolean),
  token: Schema.optional(ProviderDaemonToken),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  appVersion: Schema.String,
  runtimeBuildId: Schema.optional(Schema.String),
  cafeMcpPort: Schema.optional(PortSchema),
  // Optional for legacy marker decoding and omitted by all POSIX writers.
  windowsProcessIdentity: Schema.optional(WindowsProcessIdentity),
  windowsOwnershipId: Schema.optional(WindowsOwnershipId),
  windowsOwnershipState: Schema.optional(WindowsOwnershipState),
});
export type ProviderDaemonMarker = typeof ProviderDaemonMarker.Type;

export const ProviderDaemonUpstreamSupervisorHealth = Schema.Struct({
  configured: Schema.Boolean,
  reachable: Schema.Boolean,
  endpointTransport: Schema.optional(ProviderDaemonTransport),
  pid: Schema.optional(NonNegativeInt),
  ppid: Schema.optional(NonNegativeInt),
  mode: Schema.optional(ProviderRuntimeProcessMode),
  protocolVersion: Schema.optional(NonNegativeInt),
  version: Schema.optional(Schema.String),
  runtimeBuildId: Schema.optional(Schema.String),
  windowsProcessIdentity: Schema.optional(WindowsProcessIdentity),
  windowsOwnershipId: Schema.optional(WindowsOwnershipId),
  startedAt: Schema.optional(IsoDateTime),
  activeSessionCount: Schema.optional(NonNegativeInt),
  configuredInstanceCount: Schema.optional(NonNegativeInt),
  eventCursor: Schema.optional(NonNegativeInt),
  activeStreamCount: Schema.optional(NonNegativeInt),
  retainedEventCount: Schema.optional(NonNegativeInt),
  oldestEventCursor: Schema.optional(Schema.NullOr(NonNegativeInt)),
  newestEventCursor: Schema.optional(Schema.NullOr(NonNegativeInt)),
  leaseCount: Schema.optional(NonNegativeInt),
  commandCount: Schema.optional(NonNegativeInt),
  completedCommandCount: Schema.optional(NonNegativeInt),
  failedCommandCount: Schema.optional(NonNegativeInt),
  runningCommandCount: Schema.optional(NonNegativeInt),
  recentCompletedCommands: Schema.optional(Schema.Array(ProviderDaemonCommandDiagnostic)),
  recentRunningCommands: Schema.optional(Schema.Array(ProviderDaemonCommandDiagnostic)),
  recentFailedCommands: Schema.optional(Schema.Array(ProviderDaemonCommandDiagnostic)),
  persistence: Schema.optional(ProviderDaemonPersistenceHealth),
  healthLatencyMs: Schema.optional(Schema.Number),
  lastError: Schema.optional(Schema.String),
});
export type ProviderDaemonUpstreamSupervisorHealth =
  typeof ProviderDaemonUpstreamSupervisorHealth.Type;

export const ProviderDaemonErrorCauseDiagnostic = Schema.Struct({
  tag: Schema.String,
  message: Schema.String,
  name: Schema.optional(Schema.String),
  stack: Schema.optional(Schema.String),
  sqlReasonTag: Schema.optional(Schema.String),
  sqlOperation: Schema.optional(Schema.String),
  sqliteCode: Schema.optional(Schema.String),
  sqliteErrno: Schema.optional(Schema.Number),
});
export type ProviderDaemonErrorCauseDiagnostic = typeof ProviderDaemonErrorCauseDiagnostic.Type;

export const ProviderDaemonErrorDiagnostics = Schema.Struct({
  tag: Schema.String,
  message: Schema.String,
  name: Schema.optional(Schema.String),
  stack: Schema.optional(Schema.String),
  causeChain: Schema.Array(ProviderDaemonErrorCauseDiagnostic),
});
export type ProviderDaemonErrorDiagnostics = typeof ProviderDaemonErrorDiagnostics.Type;

export const ProviderDaemonRecentRpcFailure = Schema.Struct({
  failedAt: IsoDateTime,
  method: Schema.optional(Schema.String),
  commandId: Schema.optional(Schema.String),
  durationMs: Schema.optional(Schema.Number),
  tag: Schema.String,
  message: Schema.String,
  sessionReconfigurationRefusal: Schema.optional(ProviderDaemonSessionReconfigurationRefusal),
  failedRootRetirementRefusal: Schema.optional(ProviderDaemonFailedRootRetirementRefusal),
  diagnostics: Schema.optional(ProviderDaemonErrorDiagnostics),
});
export type ProviderDaemonRecentRpcFailure = typeof ProviderDaemonRecentRpcFailure.Type;

export const ProviderDaemonProcessDiagnostic = Schema.Struct({
  capturedAt: IsoDateTime,
  kind: Schema.Literals(["uncaughtException", "unhandledRejection", "warning", "manual"]),
  origin: Schema.optional(Schema.String),
  diagnostics: ProviderDaemonErrorDiagnostics,
});
export type ProviderDaemonProcessDiagnostic = typeof ProviderDaemonProcessDiagnostic.Type;

export const ProviderDaemonProcessDiagnosticsSnapshot = Schema.Struct({
  totalCount: NonNegativeInt,
  recentLimit: NonNegativeInt,
  recent: Schema.Array(ProviderDaemonProcessDiagnostic),
});
export type ProviderDaemonProcessDiagnosticsSnapshot =
  typeof ProviderDaemonProcessDiagnosticsSnapshot.Type;

export const ProviderDaemonRpcMetrics = Schema.Struct({
  totalRpcCount: NonNegativeInt,
  mutatingRpcCount: NonNegativeInt,
  failedRpcCount: NonNegativeInt,
  totalRpcDurationMs: Schema.Number,
  maxRpcDurationMs: Schema.Number,
  meanRpcDurationMs: Schema.optional(Schema.Number),
  lastRpcMethod: Schema.optional(Schema.String),
  lastRpcAt: Schema.optional(IsoDateTime),
  lastRpcDurationMs: Schema.optional(Schema.Number),
  recentFailures: Schema.optional(Schema.Array(ProviderDaemonRecentRpcFailure)),
});
export type ProviderDaemonRpcMetrics = typeof ProviderDaemonRpcMetrics.Type;

export const ProviderDaemonRuntimeEventMethodCount = Schema.Struct({
  key: Schema.String,
  count: NonNegativeInt,
});
export type ProviderDaemonRuntimeEventMethodCount =
  typeof ProviderDaemonRuntimeEventMethodCount.Type;

export const ProviderDaemonRecentRuntimeEvent = Schema.Struct({
  cursor: NonNegativeInt,
  emittedAt: IsoDateTime,
  eventId: Schema.String,
  type: Schema.String,
  threadId: Schema.optional(ThreadId),
  turnId: Schema.optional(Schema.String),
  itemId: Schema.optional(Schema.String),
  rawMethod: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.Unknown),
});
export type ProviderDaemonRecentRuntimeEvent = typeof ProviderDaemonRecentRuntimeEvent.Type;

export const ProviderDaemonTurnTimingDiagnostic = Schema.Struct({
  threadId: ThreadId,
  turnId: Schema.String,
  acceptedAt: Schema.optional(IsoDateTime),
  turnStartedAt: Schema.optional(IsoDateTime),
  firstAssistantItemStartedAt: Schema.optional(IsoDateTime),
  firstAssistantDeltaAt: Schema.optional(IsoDateTime),
  lastAssistantDeltaAt: Schema.optional(IsoDateTime),
  assistantCompletedAt: Schema.optional(IsoDateTime),
  turnCompletedAt: Schema.optional(IsoDateTime),
  lastEventAt: Schema.optional(IsoDateTime),
  acceptedToTurnStartedMs: Schema.optional(Schema.Number),
  acceptedToFirstAssistantDeltaMs: Schema.optional(Schema.Number),
  acceptedToTurnCompletedMs: Schema.optional(Schema.Number),
  turnStartedToFirstAssistantDeltaMs: Schema.optional(Schema.Number),
  firstAssistantDeltaTextBytes: Schema.optional(NonNegativeInt),
  assistantDeltaCount: NonNegativeInt,
  assistantDeltaTextBytes: NonNegativeInt,
  largestAssistantDeltaTextBytes: NonNegativeInt,
  maxAssistantDeltaGapMs: Schema.optional(Schema.Number),
  transportRetryCount: NonNegativeInt,
  responseStreamDisconnectedCount: NonNegativeInt,
  runtimeWarningCount: NonNegativeInt,
  runtimeErrorCount: NonNegativeInt,
  httpFallbackAt: Schema.optional(IsoDateTime),
  model: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.String),
  inputByteLength: Schema.optional(NonNegativeInt),
});
export type ProviderDaemonTurnTimingDiagnostic = typeof ProviderDaemonTurnTimingDiagnostic.Type;

export const ProviderDaemonRuntimeEventDiagnostics = Schema.Struct({
  recentWindowSize: NonNegativeInt,
  recentEventCount: NonNegativeInt,
  snapshotBackfillEventCount: NonNegativeInt,
  assistantTextDeltaCount: NonNegativeInt,
  assistantMessageCompletedCount: NonNegativeInt,
  turnStartedCount: NonNegativeInt,
  turnCompletedCount: NonNegativeInt,
  runtimeWarningCount: NonNegativeInt,
  runtimeErrorCount: NonNegativeInt,
  lastEventAt: Schema.optional(IsoDateTime),
  lastEventType: Schema.optional(Schema.String),
  lastRawMethod: Schema.optional(Schema.String),
  lastThreadId: Schema.optional(ThreadId),
  lastTurnId: Schema.optional(Schema.String),
  lastSnapshotBackfillAt: Schema.optional(IsoDateTime),
  recentMethodCounts: Schema.Array(ProviderDaemonRuntimeEventMethodCount),
  recentSnapshotBackfillEvents: Schema.Array(ProviderDaemonRecentRuntimeEvent),
  recentRuntimeDiagnosticEvents: Schema.Array(ProviderDaemonRecentRuntimeEvent),
  recentTurnTimings: Schema.Array(ProviderDaemonTurnTimingDiagnostic),
});
export type ProviderDaemonRuntimeEventDiagnostics =
  typeof ProviderDaemonRuntimeEventDiagnostics.Type;

export const ProviderDaemonSupervisorProcess = Schema.Struct({
  status: Schema.Literals(["spawned", "adopted"]),
  pid: NonNegativeInt,
  httpBaseUrl: Schema.String,
  transport: ProviderDaemonTransport,
  socketPath: Schema.optional(Schema.String),
  leaseId: Schema.optional(ProviderDaemonLeaseId),
  markerPath: Schema.String,
  appVersion: Schema.String,
  protocolVersion: NonNegativeInt,
  runtimeBuildId: Schema.optional(Schema.String),
  windowsProcessIdentity: Schema.optional(WindowsProcessIdentity),
  windowsOwnershipId: Schema.optional(WindowsOwnershipId),
  adoptedExistingProcess: Schema.Boolean,
  durationMs: Schema.Number,
});
export type ProviderDaemonSupervisorProcess = typeof ProviderDaemonSupervisorProcess.Type;

/** Content-free status observations owned by this runtime, never admission authority. */
export const ProviderDaemonQualificationSummary = Schema.Struct({
  versionKnownCount: NonNegativeInt,
  versionUnknownCount: NonNegativeInt,
  pendingCount: NonNegativeInt,
});
export type ProviderDaemonQualificationSummary = typeof ProviderDaemonQualificationSummary.Type;

export const ProviderDaemonHealth = Schema.Struct({
  // Optional Debug advisory. Legacy runtimes have no observed revision.
  sourceRevision: Schema.optionalKey(Schema.String),
  ok: Schema.Literal(true),
  mode: ProviderRuntimeProcessMode,
  daemonId: Schema.optional(ProviderDaemonId),
  draining: Schema.optional(Schema.Boolean),
  dataProfile: Schema.optional(Schema.Literals(["production", "debug"])),
  dataProfileId: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  protocolVersion: Schema.optional(NonNegativeInt),
  pid: NonNegativeInt,
  ppid: NonNegativeInt,
  version: Schema.String,
  runtimeBuildId: Schema.optional(Schema.String),
  // Omission on legacy/directly hosted servers is unknown, never a Stop grant.
  retirementProtocol: Schema.optional(Schema.Literal(1)),
  drainProtocol: Schema.optional(Schema.Literal(1)),
  windowsProcessIdentity: Schema.optional(WindowsProcessIdentity),
  windowsOwnershipId: Schema.optional(WindowsOwnershipId),
  startedAt: IsoDateTime,
  activeSessionCount: NonNegativeInt,
  configuredInstanceCount: NonNegativeInt,
  providerQualification: Schema.optional(ProviderDaemonQualificationSummary),
  eventCursor: NonNegativeInt,
  transport: Schema.optional(ProviderDaemonTransport),
  activeStreamCount: Schema.optional(NonNegativeInt),
  retainedEventCount: Schema.optional(NonNegativeInt),
  oldestEventCursor: Schema.optional(Schema.NullOr(NonNegativeInt)),
  newestEventCursor: Schema.optional(Schema.NullOr(NonNegativeInt)),
  leaseCount: Schema.optional(NonNegativeInt),
  commandCount: Schema.optional(NonNegativeInt),
  completedCommandCount: Schema.optional(NonNegativeInt),
  failedCommandCount: Schema.optional(NonNegativeInt),
  runningCommandCount: Schema.optional(NonNegativeInt),
  recentCompletedCommands: Schema.optional(Schema.Array(ProviderDaemonCommandDiagnostic)),
  recentRunningCommands: Schema.optional(Schema.Array(ProviderDaemonCommandDiagnostic)),
  recentFailedCommands: Schema.optional(Schema.Array(ProviderDaemonCommandDiagnostic)),
  supervisor: Schema.optional(ProviderSupervisorHealthSummary),
  upstreamSupervisor: Schema.optional(ProviderDaemonUpstreamSupervisorHealth),
  supervisorProcess: Schema.optional(ProviderDaemonSupervisorProcess),
  rpc: Schema.optional(ProviderDaemonRpcMetrics),
  persistence: Schema.optional(ProviderDaemonPersistenceHealth),
  runtimeEvents: Schema.optional(ProviderDaemonRuntimeEventDiagnostics),
  processDiagnostics: Schema.optional(ProviderDaemonProcessDiagnosticsSnapshot),
  pipelineDiagnostics: Schema.optional(ProviderPipelineDiagnostics),
});
export type ProviderDaemonHealth = typeof ProviderDaemonHealth.Type;

/**
 * Database-free process identity returned to the desktop watchdog.
 *
 * Keep this contract intentionally small. The watchdog must be able to prove
 * that the authenticated daemon event loop and expected process generation are
 * alive without asking SQLite, provider adapters, or diagnostic projections to
 * respond. Rich operational state belongs to `ProviderDaemonHealth` instead.
 */
export const ProviderDaemonLiveness = Schema.Struct({
  // Optional Debug advisory. Legacy runtimes have no observed revision.
  sourceRevision: Schema.optionalKey(Schema.String),
  ok: Schema.Literal(true),
  mode: ProviderRuntimeProcessMode,
  daemonId: Schema.optional(ProviderDaemonId),
  draining: Schema.optional(Schema.Boolean),
  dataProfile: Schema.optional(Schema.Literals(["production", "debug"])),
  dataProfileId: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  protocolVersion: Schema.optional(NonNegativeInt),
  pid: NonNegativeInt,
  ppid: NonNegativeInt,
  version: Schema.String,
  runtimeBuildId: Schema.optional(Schema.String),
  windowsProcessIdentity: Schema.optional(WindowsProcessIdentity),
  windowsOwnershipId: Schema.optional(WindowsOwnershipId),
  startedAt: IsoDateTime,
  transport: Schema.optional(ProviderDaemonTransport),
});
export type ProviderDaemonLiveness = typeof ProviderDaemonLiveness.Type;

/**
 * Fresh owned-child startup admission, distinct from rich operational health.
 * This authenticated receipt attests only the answering identity and its
 * current durable event-writer readiness. It carries no invented inventory or
 * history counts, and cannot authorize adoption, retirement or paid-input replay.
 */
export const ProviderDaemonStartupReadiness = Schema.Struct({
  readinessProtocol: Schema.Literal(1),
  ok: Schema.Literal(true),
  journalState: Schema.Literal("ready"),
  mode: ProviderRuntimeProcessMode,
  daemonId: Schema.optional(ProviderDaemonId),
  dataProfile: Schema.optional(Schema.Literals(["production", "debug"])),
  dataProfileId: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  protocolVersion: Schema.optional(NonNegativeInt),
  pid: NonNegativeInt,
  ppid: NonNegativeInt,
  version: Schema.String,
  runtimeBuildId: Schema.optional(Schema.String),
  windowsProcessIdentity: Schema.optional(WindowsProcessIdentity),
  windowsOwnershipId: Schema.optional(WindowsOwnershipId),
  startedAt: IsoDateTime,
  transport: Schema.optional(ProviderDaemonTransport),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ProviderDaemonStartupReadiness = typeof ProviderDaemonStartupReadiness.Type;

export const ProviderDaemonLeaseRequest = Schema.Struct({
  clientKind: Schema.Literals(["desktop-main", "provider-daemon", "debug", "test"]),
  capabilities: Schema.Array(ProviderDaemonCapability),
});
export type ProviderDaemonLeaseRequest = typeof ProviderDaemonLeaseRequest.Type;

export const ProviderDaemonLeaseResponse = Schema.Struct({
  leaseId: ProviderDaemonLeaseId,
  token: ProviderDaemonToken,
  capabilities: Schema.Array(ProviderDaemonCapability),
  issuedAt: IsoDateTime,
});
export type ProviderDaemonLeaseResponse = typeof ProviderDaemonLeaseResponse.Type;

export const ProviderDaemonAdapterCapabilities = Schema.Struct({
  // Preserve the native adapter's qualified capability across the daemon
  // boundary. Legacy owners omit this field; absence remains unsupported and
  // must never be upgraded from a model name or a cached renderer snapshot.
  subagentConcurrency: Schema.optional(Schema.Boolean),
  // Exact authenticated owner qualification for Codex's chat-local native
  // context override. Missing on older owners means unsupported, not inherited.
  codexContextWindow: Schema.optional(Schema.Boolean),
  // Separate from numeric-context support: older Cafe owners did not pair or
  // attest the compaction request. Preserve missing/false across authentication.
  codexContextCompaction: Schema.optional(Schema.Boolean),
  // Deliberately independent of support for the nominal token limit.
  codexPostTurnCompaction: Schema.optional(Schema.Boolean),
  // Cafe's exact existing-process/no-recovery fence, not native CLI support.
  // Older owners omit it and cannot admit this continuation exception.
  subagentPolicyContinuation: Schema.optional(Schema.Boolean),
  // Missing on legacy owners must fail closed: silently dropping a restart
  // guard could otherwise reuse the unhealthy session or stop newer work.
  codexFailedRootRestart: Schema.optional(Schema.Boolean),
  // Only this exact authenticated daemon can admit private phased recovery.
  codexPhasedFailedRootRecovery: Schema.optional(Schema.Boolean),
  sessionModelSwitch: Schema.Literals(["in-session", "restart-resume", "unsupported"]),
  liveSteer: Schema.Literals(["supported", "unsupported"]),
  // Optional on the wire so a newly built desktop can still interrogate an
  // adopted daemon from before goal capability negotiation existed. Missing
  // always means unsupported.
  manualCompaction: Schema.optional(Schema.Literals(["supported", "unsupported"])),
  threadGoals: Schema.optional(Schema.Literals(["supported", "unsupported"])),
  // Optional for compatibility with daemons built before provider-native
  // thread/session branching was exposed through Cafe.
  sessionFork: Schema.optional(Schema.Literals(["supported", "unsupported"])),
  conversationRollback: Schema.optional(Schema.Literals(["supported", "unsupported"])),
});
export type ProviderDaemonAdapterCapabilities = typeof ProviderDaemonAdapterCapabilities.Type;

export const ProviderDaemonContinuationIdentity = Schema.Struct({
  driverKind: ProviderDriverKind,
  continuationKey: Schema.String,
});
export type ProviderDaemonContinuationIdentity = typeof ProviderDaemonContinuationIdentity.Type;

export const ProviderDaemonInstanceRoutingInfo = Schema.Struct({
  instanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
  displayName: Schema.optional(Schema.String),
  accentColor: Schema.optional(Schema.String),
  enabled: Schema.Boolean,
  continuationIdentity: ProviderDaemonContinuationIdentity,
});
export type ProviderDaemonInstanceRoutingInfo = typeof ProviderDaemonInstanceRoutingInfo.Type;

export const ProviderDaemonEventRecord = Schema.Struct({
  cursor: NonNegativeInt,
  emittedAt: IsoDateTime,
  event: ProviderRuntimeEvent,
});
export type ProviderDaemonEventRecord = typeof ProviderDaemonEventRecord.Type;

export const ProviderDaemonStartupFailureCategory = Schema.Literals([
  "temp-storage-full",
  "management-tools-attach",
  "codex-context-unverified",
  "standalone-workspace-timeout",
  "glide-attach",
  "glide-activate",
  "glide-capacity",
  "image-attachment-too-large",
  "image-attachments-total-too-large",
  "image-attachment-unsupported-format",
  "image-attachments-unsupported",
  "attachments-exceed-limit",
]);
export type ProviderDaemonStartupFailureCategory = typeof ProviderDaemonStartupFailureCategory.Type;

export const ProviderDaemonRpcError = Schema.Struct({
  tag: Schema.String,
  message: Schema.String,
  sessionReconfigurationRefusal: Schema.optional(ProviderDaemonSessionReconfigurationRefusal),
  failedRootRetirementRefusal: Schema.optional(ProviderDaemonFailedRootRetirementRefusal),
  startupFailureCategory: Schema.optional(ProviderDaemonStartupFailureCategory),
  diagnostics: Schema.optional(ProviderDaemonErrorDiagnostics),
});
export type ProviderDaemonRpcError = typeof ProviderDaemonRpcError.Type;

export const ProviderDaemonRuntimeRestartResult = Schema.Struct({
  instanceId: ProviderInstanceId,
  provider: ProviderDriverKind,
  stoppedSessionCount: NonNegativeInt,
});
export type ProviderDaemonRuntimeRestartResult = typeof ProviderDaemonRuntimeRestartResult.Type;

export const ProviderDaemonRpcEnvelope = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    value: Schema.Unknown,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    error: ProviderDaemonRpcError,
  }),
]);
export type ProviderDaemonRpcEnvelope = typeof ProviderDaemonRpcEnvelope.Type;

const GetCapabilitiesPayload = Schema.Struct({
  instanceId: ProviderInstanceId,
});

const GetInstanceInfoPayload = Schema.Struct({
  instanceId: ProviderInstanceId,
});

const RestartProviderRuntimePayload = Schema.Struct({
  instanceId: ProviderInstanceId,
});

const RollbackConversationPayload = Schema.Struct({
  threadId: ThreadId,
  numTurns: NonNegativeInt,
});

const ReadSubagentDetailPayload = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  subagentId: ThreadTurnSubagentId,
  historyId: Schema.optional(ThreadTurnSubagentId),
});

export const ProviderDaemonSubagentDetail = Schema.Struct({
  provider: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  ...OrchestrationThreadTurnSubagentDetailBodyFields,
}).check(Schema.makeFilter(orchestrationThreadTurnSubagentDetailBodyIssues));
export type ProviderDaemonSubagentDetail = typeof ProviderDaemonSubagentDetail.Type;

export const ProviderDaemonRpcRequest = Schema.Union([
  Schema.Struct({
    method: Schema.Literal("startSession"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderSessionStartInput,
  }),
  Schema.Struct({
    method: Schema.Literal("sendTurn"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderSendTurnInput,
  }),
  Schema.Struct({
    method: Schema.Literal("prepareFailedRootRecovery"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderPrepareFailedRootRecoveryInput,
  }),
  Schema.Struct({
    method: Schema.Literal("readFailedRootRecovery"),
    payload: ProviderReadFailedRootRecoveryInput,
  }),
  Schema.Struct({
    method: Schema.Literal("cancelFailedRootRecovery"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderReadFailedRootRecoveryInput,
  }),
  Schema.Struct({
    method: Schema.Literal("forkSession"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderSessionForkInput,
  }),
  Schema.Struct({
    method: Schema.Literal("discardSessionFork"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderSessionForkDiscardInput,
  }),
  Schema.Struct({
    method: Schema.Literal("steerTurn"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderSteerTurnInput,
  }),
  Schema.Struct({
    method: Schema.Literal("loginProvider"),
    payload: ServerProviderLoginInput,
  }),
  Schema.Struct({ method: Schema.Literal("manageMcp"), payload: ProviderMcpNativeInput }),
  // No ledger or automatic replay for a user-requested REPL reset.
  Schema.Struct({ method: Schema.Literal("computerUse"), payload: ComputerUseOperation }),
  Schema.Struct({
    method: Schema.Literal("readSecurity"),
    payload: ProviderSecurityReadInput,
  }),
  Schema.Struct({
    method: Schema.Literal("refreshSecurity"),
    payload: ProviderSecurityNativeRefreshInput,
  }),
  Schema.Struct({
    method: Schema.Literal("controlTask"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderTaskControlInput,
  }),
  Schema.Struct({
    method: Schema.Literal("interruptTurn"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderInterruptTurnInput,
  }),
  Schema.Struct({
    method: Schema.Literal("respondToRequest"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderRespondToRequestInput,
  }),
  Schema.Struct({
    method: Schema.Literal("respondToUserInput"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderRespondToUserInputInput,
  }),
  Schema.Struct({
    method: Schema.Literal("snoozeUserInput"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderSnoozeUserInputInput,
  }),
  // Deliberately no commandId: these private callbacks must never be journaled.
  Schema.Struct({
    method: Schema.Literal("respondToInteraction"),
    payload: ProviderRespondToInteractionInput,
  }),
  Schema.Struct({
    method: Schema.Literal("resolveInteractionUrl"),
    payload: ProviderResolveInteractionUrlInput,
  }),
  Schema.Struct({
    method: Schema.Literal("stopSession"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderStopSessionInput,
  }),
  // An older daemon must reject this operation, never decode it as Stop and
  // discard the idle/generation guards as unknown extension fields.
  Schema.Struct({
    method: Schema.Literal("reapIdleCodexSession"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderReapIdleCodexSessionInput,
  }),
  Schema.Struct({
    method: Schema.Literal("reapIdleMuseSession"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderReapIdleSessionInput,
  }),
  Schema.Struct({
    method: Schema.Literal("reapIdleGeminiSession"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderReapIdleSessionInput,
  }),
  Schema.Struct({
    method: Schema.Literal("reapIdleClaudeSession"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderReapIdleSessionInput,
  }),
  Schema.Struct({
    method: Schema.Literal("quiesceThreadForHardDelete"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderStopSessionInput,
  }),
  Schema.Struct({
    method: Schema.Literal("restartProviderRuntime"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: RestartProviderRuntimePayload,
  }),
  Schema.Struct({
    method: Schema.Literal("listSessions"),
    payload: Schema.Struct({}),
  }),
  Schema.Struct({
    method: Schema.Literal("listAllLiveSessions"),
    payload: Schema.Struct({}),
  }),
  Schema.Struct({
    method: Schema.Literal("getSession"),
    payload: Schema.Struct({
      threadId: ThreadId,
    }),
  }),
  Schema.Struct({
    method: Schema.Literal("getCapabilities"),
    payload: GetCapabilitiesPayload,
  }),
  Schema.Struct({
    method: Schema.Literal("getInstanceInfo"),
    payload: GetInstanceInfoPayload,
  }),
  Schema.Struct({
    method: Schema.Literal("compactThread"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderCompactThreadInput,
  }),
  Schema.Struct({
    method: Schema.Literal("getGoal"),
    payload: ProviderThreadGoalGetInput,
  }),
  Schema.Struct({
    method: Schema.Literal("setGoal"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderThreadGoalSetInput,
  }),
  Schema.Struct({
    method: Schema.Literal("clearGoal"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderThreadGoalClearInput,
  }),
  Schema.Struct({
    method: Schema.Literal("rollbackConversation"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: RollbackConversationPayload,
  }),
  Schema.Struct({
    method: Schema.Literal("prepareConversationRollback"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderPrepareConversationRollbackInput,
  }),
  Schema.Struct({
    method: Schema.Literal("commitConversationRollback"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderConversationRewindIdentity,
  }),
  Schema.Struct({
    method: Schema.Literal("finishConversationRollback"),
    commandId: Schema.optional(ProviderDaemonCommandId),
    payload: ProviderFinishConversationRollbackInput,
  }),
  Schema.Struct({
    method: Schema.Literal("readSubagentDetail"),
    payload: ReadSubagentDetailPayload,
  }),
]);
export type ProviderDaemonRpcRequest = typeof ProviderDaemonRpcRequest.Type;

export const ProviderDaemonRpcResultByMethod = {
  startSession: ProviderSession,
  forkSession: ProviderSessionForkResult,
  discardSessionFork: Schema.Void,
  sendTurn: ProviderTurnStartResult,
  prepareFailedRootRecovery: ProviderFailedRootRecoveryPreparation,
  readFailedRootRecovery: ProviderFailedRootRecoveryPreparation,
  cancelFailedRootRecovery: Schema.Void,
  steerTurn: ProviderTurnSteerResult,
  loginProvider: ServerProviderLoginResult,
  manageMcp: ProviderMcpResult,
  computerUse: ComputerUseResult,
  readSecurity: ProviderSecurityResult,
  refreshSecurity: ProviderSecurityResult,
  controlTask: ProviderTaskControlResult,
  interruptTurn: Schema.Void,
  respondToRequest: Schema.Void,
  respondToUserInput: Schema.Void,
  snoozeUserInput: Schema.Void,
  respondToInteraction: Schema.Void,
  resolveInteractionUrl: Schema.String.check(Schema.isMaxLength(8192)),
  stopSession: Schema.Void,
  reapIdleCodexSession: Schema.Boolean,
  reapIdleMuseSession: Schema.Boolean,
  reapIdleGeminiSession: Schema.Boolean,
  reapIdleClaudeSession: Schema.Boolean,
  quiesceThreadForHardDelete: Schema.Void,
  restartProviderRuntime: ProviderDaemonRuntimeRestartResult,
  listSessions: Schema.Array(ProviderSession),
  listAllLiveSessions: Schema.Array(ProviderSession),
  getSession: Schema.NullOr(ProviderSession),
  getCapabilities: ProviderDaemonAdapterCapabilities,
  getInstanceInfo: ProviderDaemonInstanceRoutingInfo,
  compactThread: Schema.Void,
  getGoal: Schema.NullOr(ProviderThreadGoal),
  setGoal: ProviderThreadGoal,
  clearGoal: ProviderThreadGoalClearResult,
  rollbackConversation: Schema.Void,
  prepareConversationRollback: Schema.Void,
  commitConversationRollback: Schema.Void,
  finishConversationRollback: Schema.Void,
  readSubagentDetail: ProviderDaemonSubagentDetail,
} as const;
