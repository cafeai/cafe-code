import { ProviderAdapterValidationError } from "../provider/Errors.ts";
import {
  MANAGEMENT_SESSION_DAEMON_PATH,
  ManagementSessionAuthorizationRequest,
  dispatchManagementSessionAuthorization,
} from "../mcp/sessionRuntime.ts";
import {
  SCHEDULING_SESSION_DAEMON_PATH,
  SchedulingSessionAuthorizationRequest,
  dispatchSchedulingSessionAuthorization,
} from "../scheduledFollowups/sessionRuntime.ts";
import {
  VISUALIZATION_SESSION_DAEMON_PATH,
  VisualizationSessionAuthorizationRequest,
  dispatchVisualizationSessionAuthorization,
} from "../visualizations/sessionRuntime.ts";
import {
  MCP_APP_OWNER_PATH,
  McpAppOwnerOperation,
  dispatchMcpAppOwnerOperation,
} from "../mcpApps/owner.ts";
import { runPrivateVisualizationDaemonRequest } from "../visualizations/privateDaemonBody.ts";
import { MCP_APP_JSON_MAX_TRANSPORT_BYTES } from "@cafecode/shared/mcpAppJson";
// @effect-diagnostics nodeBuiltinImport:off
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import { performance } from "node:perf_hooks";
import { types as utilTypes } from "node:util";

import {
  PROVIDER_DAEMON_DRAIN_PATH,
  PROVIDER_DAEMON_EVENTS_PATH,
  PROVIDER_DAEMON_HEALTH_PATH,
  PROVIDER_DAEMON_LEASES_PATH,
  PROVIDER_DAEMON_LIVENESS_PATH,
  PROVIDER_DAEMON_STARTUP_READINESS_PATH,
  PROVIDER_DAEMON_RETIRE_PATH,
  PROVIDER_DAEMON_RPC_PATH,
  ProviderDaemonDrainRequest,
  ProviderDaemonEventRecord,
  ProviderDaemonLeaseRequest,
  ProviderDaemonRetirementRequest,
  ProviderDaemonSubagentDetail,
  type ProviderDaemonId,
  type ProviderDaemonProcessDiagnostic,
  type ProviderDaemonStartupReadiness,
  ProviderDaemonRpcRequest,
  ProviderDaemonSessionReconfigurationRefusal,
  ProviderDaemonFailedRootRetirementRefusal,
  type ProviderDaemonCapability,
  type ProviderDaemonLeaseResponse,
  type ProviderDaemonRecentRpcFailure,
  type ProviderDaemonRpcEnvelope,
  type ProviderDaemonRpcRequest as ProviderDaemonRpcRequestValue,
  type ProviderDaemonSupervisorProcess,
  type ProviderDaemonTransport,
  type ProviderRuntimeEvent as ProviderRuntimeEventValue,
  type ProviderRuntimeProcessMode,
  type ThreadId,
  WindowsProcessIdentity,
  WindowsOwnershipId,
} from "@cafecode/contracts";
import { captureWindowsProcessIdentity } from "@cafecode/shared/windowsProcessOwnership";
import { dataProfileIdentity } from "@cafecode/shared/dataProfileIdentity";
import { SOURCE_REVISION } from "../applicationVersion.ts";
import { ServerConfig } from "../config.ts";
import { PROVIDER_PIPELINE_POLICY, utf8ByteLength } from "@cafecode/shared/providerPipelinePolicy";
import {
  addProviderDaemonStreamDiagnostics,
  setProviderDaemonStreamDiagnostics,
  snapshotProviderPipelineDiagnostics,
  startProviderPipelineEventLoopMonitor,
} from "@cafecode/shared/providerPipelineDiagnostics";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlError from "effect/unstable/sql/SqlError";
import * as Option from "effect/Option";

import {
  isProviderSubagentDetailReadFailureReason,
  makeProviderSubagentDetailReadError,
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderValidationError,
  type ProviderServiceError,
  type ProviderSubagentDetailReadFailureReason,
} from "../provider/Errors.ts";
import { readProviderStartupFailureCategory } from "@cafecode/shared/providerStartupFailure";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../provider/Services/ProviderService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { SQLITE_BUSY_TIMEOUT_MS } from "../persistence/Layers/Sqlite.ts";
import { isSqliteLockTimeoutError } from "../persistence/sqliteLockRetry.ts";
import {
  settleDurableWrite,
  singleDurableWriteError,
  type DurableWriteState,
} from "../persistence/durableWrite.ts";
import { ProviderSupervisorRegistry } from "../providerSupervisor/ProviderSupervisorRegistry.ts";
import {
  makePersistentProviderDaemonEventJournal,
  InvalidProviderDaemonJournalEvent,
  type ProviderDaemonPersistentEventJournal,
} from "./EventJournal.ts";
import { reserveJournalRetirement } from "./JournalRetirement.ts";
import {
  PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR,
  readProviderDaemonRuntimeEventCursor,
} from "./ProviderDaemonRuntimeCursor.ts";
import { makeProviderDaemonCommandLedger } from "./CommandLedger.ts";
import {
  buildProviderDaemonErrorDiagnostics,
  summarizeProviderDaemonError,
} from "./ErrorDiagnostics.ts";
import { ProviderRuntimeInventory } from "./ProviderRuntimeInventory.ts";
import { purgeProviderDaemonThreadPersistence } from "./ProviderDaemonThreadPurge.ts";

class ProviderDaemonProcessIdentityError extends Data.TaggedError(
  "ProviderDaemonProcessIdentityError",
)<{ readonly message: string }> {
  override name = "Error";
}

const decodeManagementSessionAuthorization = Schema.decodeUnknownSync(
  ManagementSessionAuthorizationRequest,
);
const decodeSchedulingSessionAuthorization = Schema.decodeUnknownSync(
  SchedulingSessionAuthorizationRequest,
);
const decodeVisualizationAuthorization = Schema.decodeUnknownSync(
  VisualizationSessionAuthorizationRequest,
);
const decodeMcpAppOwnerOperation = Schema.decodeUnknownSync(McpAppOwnerOperation);
const decodeWindowsOwnershipId = Schema.decodeUnknownSync(WindowsOwnershipId);
const decodeWindowsProcessIdentity = Schema.decodeUnknownSync(WindowsProcessIdentity);
const MAX_RPC_BODY_BYTES = 5 * 1024 * 1024;
const PROVIDER_DAEMON_EVENT_JOURNAL_CAPACITY = 50_000;
const PROVIDER_DAEMON_HEALTH_EVENT_DIAGNOSTICS_WINDOW = 100;
const PROVIDER_DAEMON_HEALTH_SNAPSHOT_BACKFILL_EVENT_LIMIT = 20;
const PROVIDER_DAEMON_HEALTH_RUNTIME_DIAGNOSTIC_EVENT_LIMIT = 20;
const PROVIDER_DAEMON_RECENT_RPC_FAILURE_LIMIT = 20;
const PROVIDER_DAEMON_PROCESS_DIAGNOSTIC_LIMIT = 50;
const PROVIDER_SUPERVISOR_BRIDGE_CURSOR_PERSIST_INTERVAL = 100;

const decodeRpcRequest = Schema.decodeUnknownEffect(ProviderDaemonRpcRequest);
const decodeLeaseRequest = Schema.decodeUnknownEffect(ProviderDaemonLeaseRequest);
const decodeRetirementRequest = Schema.decodeUnknownSync(ProviderDaemonRetirementRequest);
const decodeDrainRequest = Schema.decodeUnknownSync(ProviderDaemonDrainRequest);
const decodeRetirementJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const MAX_RETIREMENT_BODY_BYTES = 2 * 1024;
const decodeProviderDaemonSubagentDetail = Schema.decodeUnknownEffect(ProviderDaemonSubagentDetail);
const encodeEventRecordJson = Schema.encodeSync(Schema.fromJsonString(ProviderDaemonEventRecord));

/**
 * Revalidate and freshly reconstruct every nested public field before a
 * provider-owned detail crosses the daemon boundary. Schema decoding rejects
 * invalid shape/invariants; explicit reconstruction additionally prevents a
 * hostile object prototype or `toJSON` method from influencing JSON output.
 */
const makePublicProviderDaemonSubagentDetail = (input: unknown) =>
  decodeProviderDaemonSubagentDetail(input).pipe(
    Effect.map((detail) => ({
      provider: detail.provider,
      providerInstanceId: detail.providerInstanceId,
      messages: detail.messages.map((message) => ({
        key: message.key,
        role: message.role,
        text: message.text,
        ...(message.timestamp !== undefined ? { timestamp: message.timestamp } : {}),
        ...(message.phase !== undefined ? { phase: message.phase } : {}),
        ...(message.omission === undefined
          ? {}
          : {
              omission: {
                tail: message.omission.tail,
                omittedUtf8Bytes: message.omission.omittedUtf8Bytes,
              },
            }),
      })),
      gaps: detail.gaps.map((gap) => ({
        afterMessageKey: gap.afterMessageKey,
        omittedMessages: gap.omittedMessages,
        omittedUtf8Bytes: gap.omittedUtf8Bytes,
      })),
      truncated: detail.truncated,
      ...(detail.historyIncomplete !== undefined
        ? { historyIncomplete: detail.historyIncomplete }
        : {}),
      ...(detail.activities !== undefined
        ? {
            activities: detail.activities.map((activity) => ({
              key: activity.key,
              kind: activity.kind,
              ...(activity.detail !== undefined ? { detail: activity.detail } : {}),
              ...(activity.timestamp !== undefined ? { timestamp: activity.timestamp } : {}),
            })),
          }
        : {}),
      ...(detail.activityHistoryIncomplete !== undefined
        ? { activityHistoryIncomplete: detail.activityHistoryIncomplete }
        : {}),
    })),
  );

class ProviderDaemonListenError extends Data.TaggedError("ProviderDaemonListenError")<{
  readonly cause: unknown;
}> {}

export interface ProviderDaemonServerOptions {
  readonly mode?: ProviderRuntimeProcessMode;
  readonly daemonId?: ProviderDaemonId;
  readonly transport?: ProviderDaemonTransport;
  readonly host?: string;
  readonly port?: number;
  readonly socketPath?: string;
  readonly token: string;
  readonly version: string;
  readonly runtimeBuildId?: string;
  readonly windowsOwnershipId?: string;
  readonly protocolVersion?: number;
  readonly supervisorProcess?: ProviderDaemonSupervisorProcess;
  readonly drainPollIntervalMs?: number;
  readonly drainIdleSessionGraceMs?: number;
  readonly drainExitGraceMs?: number;
  readonly drainNoClientExitMs?: number;
  /** Optional in-process observability hook used after an event is durably journaled. */
  readonly onRuntimeEventJournaled?: ((event: ProviderRuntimeEventValue) => void) | undefined;
}

export interface ProviderDaemonProcessIdentityDependencies {
  readonly platform?: NodeJS.Platform;
  readonly capture?: typeof captureWindowsProcessIdentity;
}

/**
 * Capture this child's own native identity once, before opening its endpoint.
 * The capability-authenticated response binds that identity to the private
 * bootstrap generation. A parent-side lookup of the child's PID alone cannot
 * provide that proof: the original child may already have exited and the OS
 * may have reused its PID. Never turn a helper failure into guessed identity.
 */
export async function captureProviderDaemonProcessIdentity(
  windowsOwnershipId: string | undefined,
  dependencies: ProviderDaemonProcessIdentityDependencies = {},
): Promise<{
  readonly windowsProcessIdentity?: WindowsProcessIdentity;
  readonly windowsOwnershipId?: string;
}> {
  if ((dependencies.platform ?? process.platform) !== "win32") return {};
  try {
    if (windowsOwnershipId !== undefined) {
      decodeWindowsOwnershipId(windowsOwnershipId);
    }
    const result = await (dependencies.capture ?? captureWindowsProcessIdentity)(process.pid);
    if (result.status === "present") {
      const identity = decodeWindowsProcessIdentity(result.identity);
      if (identity.pid === process.pid) {
        return {
          windowsProcessIdentity: identity,
          ...(windowsOwnershipId === undefined ? {} : { windowsOwnershipId }),
        };
      }
    }
  } catch {
    // Raw helper/decoder errors can contain private process or filesystem
    // material. Startup exposes only this fixed, non-retry-authorizing error.
  }
  if (windowsOwnershipId !== undefined) {
    throw new Error("Windows provider runtime could not verify its own process identity.");
  }
  // An old launcher has no generation to bind. Preserve legacy compatibility;
  // its owner must remain conservative if authenticated migration is impossible.
  return {};
}

export interface ProviderDaemonServerSnapshot {
  readonly mode: ProviderRuntimeProcessMode;
  readonly transport: ProviderDaemonTransport;
  readonly host: string | null;
  readonly port: number | null;
  readonly socketPath: string | null;
  readonly startedAt: string;
  readonly pid: number;
  readonly eventCursor: number;
  readonly retainedEventCount: number;
}

interface ProviderDaemonLease {
  readonly leaseId: string;
  readonly token: string;
  readonly clientKind: string;
  readonly capabilities: ReadonlySet<ProviderDaemonCapability>;
  readonly issuedAt: string;
  readonly bootstrap: boolean;
}

interface ProviderDaemonRpcMetricsState {
  totalRpcCount: number;
  mutatingRpcCount: number;
  failedRpcCount: number;
  totalRpcDurationMs: number;
  maxRpcDurationMs: number;
  lastRpcMethod: string | null;
  lastRpcAt: string | null;
  lastRpcDurationMs: number | null;
  recentFailures: ProviderDaemonRecentRpcFailure[];
}

const initialRpcMetrics = (): ProviderDaemonRpcMetricsState => ({
  totalRpcCount: 0,
  mutatingRpcCount: 0,
  failedRpcCount: 0,
  totalRpcDurationMs: 0,
  maxRpcDurationMs: 0,
  lastRpcMethod: null,
  lastRpcAt: null,
  lastRpcDurationMs: null,
  recentFailures: [],
});

let processDiagnosticListenerInstalled = false;
let processDiagnosticTotalCount = 0;
const recentProcessDiagnostics: ProviderDaemonProcessDiagnostic[] = [];

function nowIsoUnsafe(): string {
  return Effect.runSync(DateTime.now.pipe(Effect.map(DateTime.formatIso)));
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

export function captureProviderDaemonProcessDiagnostic(
  kind: ProviderDaemonProcessDiagnostic["kind"],
  error: unknown,
  origin?: string,
): void {
  processDiagnosticTotalCount += 1;
  recentProcessDiagnostics.push({
    capturedAt: nowIsoUnsafe(),
    kind,
    ...(origin === undefined || origin.length === 0 ? {} : { origin }),
    diagnostics: buildProviderDaemonErrorDiagnostics(error),
  });
  if (recentProcessDiagnostics.length > PROVIDER_DAEMON_PROCESS_DIAGNOSTIC_LIMIT) {
    recentProcessDiagnostics.splice(
      0,
      recentProcessDiagnostics.length - PROVIDER_DAEMON_PROCESS_DIAGNOSTIC_LIMIT,
    );
  }
}

function readProviderDaemonProcessDiagnosticsSnapshot(): {
  readonly totalCount: number;
  readonly recentLimit: number;
  readonly recent: ReadonlyArray<ProviderDaemonProcessDiagnostic>;
} {
  return {
    totalCount: processDiagnosticTotalCount,
    recentLimit: PROVIDER_DAEMON_PROCESS_DIAGNOSTIC_LIMIT,
    recent: recentProcessDiagnostics.slice(),
  };
}

function installProviderDaemonProcessDiagnosticListeners(): void {
  if (processDiagnosticListenerInstalled) {
    return;
  }
  processDiagnosticListenerInstalled = true;
  process.on("uncaughtExceptionMonitor", (error, origin) => {
    captureProviderDaemonProcessDiagnostic("uncaughtException", error, origin);
  });
  process.on("unhandledRejection", (reason) => {
    captureProviderDaemonProcessDiagnostic("unhandledRejection", reason);
  });
  process.on("warning", (warning) => {
    captureProviderDaemonProcessDiagnostic("warning", warning, warning.name);
  });
}

function eventRawMethod(record: ProviderDaemonEventRecord): string | undefined {
  const method = record.event.raw?.method;
  return typeof method === "string" && method.length > 0 ? method : undefined;
}

function eventDiagnosticRecord(record: ProviderDaemonEventRecord): Record<string, unknown> {
  const rawMethod = eventRawMethod(record);
  return {
    cursor: record.cursor,
    emittedAt: record.emittedAt,
    eventId: record.event.eventId,
    type: record.event.type,
    ...(record.event.threadId ? { threadId: record.event.threadId } : {}),
    ...(record.event.turnId ? { turnId: record.event.turnId } : {}),
    ...(record.event.itemId ? { itemId: record.event.itemId } : {}),
    ...(rawMethod ? { rawMethod } : {}),
  };
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function runtimeEventPayload(record: ProviderDaemonEventRecord): Record<string, unknown> {
  return readRecord(record.event.payload) ?? {};
}

function runtimeEventDetail(
  record: ProviderDaemonEventRecord,
): Record<string, unknown> | undefined {
  return readRecord(runtimeEventPayload(record).detail);
}

function runtimeEventUsage(record: ProviderDaemonEventRecord): Record<string, unknown> | undefined {
  return readRecord(runtimeEventPayload(record).usage);
}

function runtimeEventMessage(record: ProviderDaemonEventRecord): string | undefined {
  const payload = runtimeEventPayload(record);
  return (
    readString(payload.message) ?? readString(payload.summary) ?? readString(payload.description)
  );
}

function runtimeEventDiagnosticText(record: ProviderDaemonEventRecord): string {
  const detail = runtimeEventDetail(record);
  const detailError = readRecord(detail?.error);
  return [
    runtimeEventMessage(record),
    readString(detail?.message),
    readString(detail?.additionalDetails),
    readString(detailError?.message),
    readString(detailError?.additionalDetails),
  ]
    .filter((value): value is string => value !== undefined)
    .join("\n");
}

function eventRuntimeDiagnosticRecord(record: ProviderDaemonEventRecord): Record<string, unknown> {
  const base = eventDiagnosticRecord(record);
  const payload = readRecord(record.event.payload);
  const message = typeof payload?.message === "string" ? payload.message : undefined;
  return {
    ...base,
    ...(message ? { message } : {}),
    ...(payload?.detail !== undefined ? { detail: payload.detail } : {}),
  };
}

function isSnapshotBackfillEvent(record: ProviderDaemonEventRecord): boolean {
  return String(record.event.eventId).startsWith("codex-snapshot:");
}

function recordEventTime(record: ProviderDaemonEventRecord): string {
  return record.event.createdAt ?? record.emittedAt;
}

function durationBetweenIso(
  start: string | undefined,
  end: string | undefined,
): number | undefined {
  if (!start || !end) {
    return undefined;
  }
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return undefined;
  }
  return roundMs(Math.max(0, endMs - startMs));
}

function textIncludes(text: string, needle: string): boolean {
  return text.toLowerCase().includes(needle.toLowerCase());
}

function isTransportRetryDiagnostic(record: ProviderDaemonEventRecord): boolean {
  const payload = runtimeEventPayload(record);
  const detail = runtimeEventDetail(record);
  return (
    record.event.type === "runtime.warning" &&
    (readRecord(payload.detail)?.willRetry === true ||
      detail?.willRetry === true ||
      textIncludes(runtimeEventDiagnosticText(record), "reconnecting..."))
  );
}

function isResponseStreamDisconnectedDiagnostic(record: ProviderDaemonEventRecord): boolean {
  const text = runtimeEventDiagnosticText(record);
  return (
    textIncludes(text, "stream disconnected before completion") ||
    (textIncludes(text, "websocket closed") && textIncludes(text, "response.completed"))
  );
}

function isHttpFallbackDiagnostic(record: ProviderDaemonEventRecord): boolean {
  const text = runtimeEventDiagnosticText(record);
  return (
    textIncludes(text, "falling back from websockets to https transport") ||
    textIncludes(text, "falling back to http") ||
    eventRawMethod(record) === "codex.transportPolicy/applied"
  );
}

interface TurnTimingAccumulator {
  threadId: string;
  turnId: string;
  acceptedAt?: string;
  turnStartedAt?: string;
  firstAssistantItemStartedAt?: string;
  firstAssistantDeltaAt?: string;
  assistantCompletedAt?: string;
  turnCompletedAt?: string;
  lastEventAt?: string;
  lastAssistantDeltaAt?: string;
  firstAssistantDeltaTextBytes?: number;
  assistantDeltaCount: number;
  assistantDeltaTextBytes: number;
  largestAssistantDeltaTextBytes: number;
  maxAssistantDeltaGapMs?: number;
  transportRetryCount: number;
  responseStreamDisconnectedCount: number;
  runtimeWarningCount: number;
  runtimeErrorCount: number;
  httpFallbackAt?: string;
  model?: string;
  effort?: string;
  inputByteLength?: number;
}

function buildTurnTimingDiagnostics(
  records: ReadonlyArray<ProviderDaemonEventRecord>,
): ReadonlyArray<Record<string, unknown>> {
  const turns = new Map<string, TurnTimingAccumulator>();

  const getTurn = (record: ProviderDaemonEventRecord): TurnTimingAccumulator | undefined => {
    const threadId = record.event.threadId;
    const turnId = record.event.turnId;
    if (!threadId || !turnId) {
      return undefined;
    }
    const key = `${threadId}\u0000${turnId}`;
    const existing = turns.get(key);
    if (existing) {
      return existing;
    }
    const created: TurnTimingAccumulator = {
      threadId,
      turnId,
      assistantDeltaCount: 0,
      assistantDeltaTextBytes: 0,
      largestAssistantDeltaTextBytes: 0,
      transportRetryCount: 0,
      responseStreamDisconnectedCount: 0,
      runtimeWarningCount: 0,
      runtimeErrorCount: 0,
    };
    turns.set(key, created);
    return created;
  };

  for (const record of records) {
    const turn = getTurn(record);
    if (!turn) {
      continue;
    }

    const eventTime = recordEventTime(record);
    turn.lastEventAt = eventTime;
    const payload = runtimeEventPayload(record);
    const usage = runtimeEventUsage(record);

    if (eventRawMethod(record) === "codex.turnStart/accepted") {
      turn.acceptedAt = turn.acceptedAt ?? eventTime;
      const model = readString(usage?.model);
      const effort = readString(usage?.effort);
      const inputByteLength = readNumber(usage?.promptByteLength);
      if (turn.model === undefined && model !== undefined) turn.model = model;
      if (turn.effort === undefined && effort !== undefined) turn.effort = effort;
      if (turn.inputByteLength === undefined && inputByteLength !== undefined) {
        turn.inputByteLength = inputByteLength;
      }
    }

    if (record.event.type === "turn.started") {
      turn.turnStartedAt = turn.turnStartedAt ?? eventTime;
      const model = readString(payload.model);
      const effort = readString(payload.effort);
      if (turn.model === undefined && model !== undefined) turn.model = model;
      if (turn.effort === undefined && effort !== undefined) turn.effort = effort;
    }

    if (record.event.type === "item.started" && payload.itemType === "assistant_message") {
      turn.firstAssistantItemStartedAt = turn.firstAssistantItemStartedAt ?? eventTime;
    }

    if (record.event.type === "content.delta" && payload.streamKind === "assistant_text") {
      turn.firstAssistantDeltaAt = turn.firstAssistantDeltaAt ?? eventTime;
      const delta = readString(payload.delta) ?? "";
      const deltaBytes = Buffer.byteLength(delta, "utf8");
      const previousAssistantDeltaAt = turn.lastAssistantDeltaAt;
      turn.lastAssistantDeltaAt = eventTime;
      turn.assistantDeltaCount += 1;
      turn.assistantDeltaTextBytes += deltaBytes;
      turn.largestAssistantDeltaTextBytes = Math.max(
        turn.largestAssistantDeltaTextBytes,
        deltaBytes,
      );
      turn.firstAssistantDeltaTextBytes ??= deltaBytes;
      const assistantDeltaGapMs = durationBetweenIso(previousAssistantDeltaAt, eventTime);
      if (assistantDeltaGapMs !== undefined) {
        turn.maxAssistantDeltaGapMs = Math.max(
          turn.maxAssistantDeltaGapMs ?? 0,
          assistantDeltaGapMs,
        );
      }
    }

    if (record.event.type === "item.completed" && payload.itemType === "assistant_message") {
      turn.assistantCompletedAt = turn.assistantCompletedAt ?? eventTime;
    }

    if (record.event.type === "turn.completed") {
      turn.turnCompletedAt = turn.turnCompletedAt ?? eventTime;
    }

    if (record.event.type === "runtime.warning") {
      turn.runtimeWarningCount += 1;
    }

    if (record.event.type === "runtime.error") {
      turn.runtimeErrorCount += 1;
    }

    if (isTransportRetryDiagnostic(record)) {
      turn.transportRetryCount += 1;
    }

    if (isResponseStreamDisconnectedDiagnostic(record)) {
      turn.responseStreamDisconnectedCount += 1;
    }

    if (isHttpFallbackDiagnostic(record)) {
      turn.httpFallbackAt = turn.httpFallbackAt ?? eventTime;
    }
  }

  return Array.from(turns.values())
    .map((turn) => {
      const acceptedToTurnStartedMs = durationBetweenIso(turn.acceptedAt, turn.turnStartedAt);
      const acceptedToFirstAssistantDeltaMs = durationBetweenIso(
        turn.acceptedAt,
        turn.firstAssistantDeltaAt,
      );
      const acceptedToTurnCompletedMs = durationBetweenIso(turn.acceptedAt, turn.turnCompletedAt);
      const turnStartedToFirstAssistantDeltaMs = durationBetweenIso(
        turn.turnStartedAt,
        turn.firstAssistantDeltaAt,
      );
      const diagnostic: Record<string, unknown> = {
        threadId: turn.threadId,
        turnId: turn.turnId,
        transportRetryCount: turn.transportRetryCount,
        responseStreamDisconnectedCount: turn.responseStreamDisconnectedCount,
        runtimeWarningCount: turn.runtimeWarningCount,
        runtimeErrorCount: turn.runtimeErrorCount,
        assistantDeltaCount: turn.assistantDeltaCount,
        assistantDeltaTextBytes: turn.assistantDeltaTextBytes,
        largestAssistantDeltaTextBytes: turn.largestAssistantDeltaTextBytes,
      };
      if (turn.acceptedAt) diagnostic.acceptedAt = turn.acceptedAt;
      if (turn.turnStartedAt) diagnostic.turnStartedAt = turn.turnStartedAt;
      if (turn.firstAssistantItemStartedAt) {
        diagnostic.firstAssistantItemStartedAt = turn.firstAssistantItemStartedAt;
      }
      if (turn.firstAssistantDeltaAt) {
        diagnostic.firstAssistantDeltaAt = turn.firstAssistantDeltaAt;
      }
      if (turn.lastAssistantDeltaAt) {
        diagnostic.lastAssistantDeltaAt = turn.lastAssistantDeltaAt;
      }
      if (turn.firstAssistantDeltaTextBytes !== undefined) {
        diagnostic.firstAssistantDeltaTextBytes = turn.firstAssistantDeltaTextBytes;
      }
      if (turn.maxAssistantDeltaGapMs !== undefined) {
        diagnostic.maxAssistantDeltaGapMs = turn.maxAssistantDeltaGapMs;
      }
      if (turn.assistantCompletedAt) diagnostic.assistantCompletedAt = turn.assistantCompletedAt;
      if (turn.turnCompletedAt) diagnostic.turnCompletedAt = turn.turnCompletedAt;
      if (turn.lastEventAt) diagnostic.lastEventAt = turn.lastEventAt;
      if (acceptedToTurnStartedMs !== undefined) {
        diagnostic.acceptedToTurnStartedMs = acceptedToTurnStartedMs;
      }
      if (acceptedToFirstAssistantDeltaMs !== undefined) {
        diagnostic.acceptedToFirstAssistantDeltaMs = acceptedToFirstAssistantDeltaMs;
      }
      if (acceptedToTurnCompletedMs !== undefined) {
        diagnostic.acceptedToTurnCompletedMs = acceptedToTurnCompletedMs;
      }
      if (turnStartedToFirstAssistantDeltaMs !== undefined) {
        diagnostic.turnStartedToFirstAssistantDeltaMs = turnStartedToFirstAssistantDeltaMs;
      }
      if (turn.httpFallbackAt) diagnostic.httpFallbackAt = turn.httpFallbackAt;
      if (turn.model) diagnostic.model = turn.model;
      if (turn.effort) diagnostic.effort = turn.effort;
      if (turn.inputByteLength !== undefined) diagnostic.inputByteLength = turn.inputByteLength;
      return diagnostic;
    })
    .toSorted((left, right) =>
      String(right.lastEventAt ?? "").localeCompare(String(left.lastEventAt ?? "")),
    )
    .slice(0, 12);
}

function buildRuntimeEventDiagnostics(
  records: ReadonlyArray<ProviderDaemonEventRecord>,
): Record<string, unknown> {
  const recentRecords = records.slice(-PROVIDER_DAEMON_HEALTH_EVENT_DIAGNOSTICS_WINDOW);
  const methodCounts = new Map<string, number>();
  let snapshotBackfillEventCount = 0;
  let assistantTextDeltaCount = 0;
  let assistantMessageCompletedCount = 0;
  let turnStartedCount = 0;
  let turnCompletedCount = 0;
  let runtimeWarningCount = 0;
  let runtimeErrorCount = 0;
  let lastSnapshotBackfillAt: string | undefined;
  const snapshotBackfillEvents: ProviderDaemonEventRecord[] = [];
  const runtimeDiagnosticEvents: ProviderDaemonEventRecord[] = [];

  for (const record of recentRecords) {
    const rawMethod = eventRawMethod(record) ?? "unknown";
    const key = `${record.event.type}:${rawMethod}`;
    methodCounts.set(key, (methodCounts.get(key) ?? 0) + 1);

    if (isSnapshotBackfillEvent(record)) {
      snapshotBackfillEventCount += 1;
      lastSnapshotBackfillAt = record.emittedAt;
      snapshotBackfillEvents.push(record);
    }

    if (
      record.event.type === "content.delta" &&
      record.event.payload.streamKind === "assistant_text"
    ) {
      assistantTextDeltaCount += 1;
    }
    if (
      record.event.type === "item.completed" &&
      record.event.payload.itemType === "assistant_message"
    ) {
      assistantMessageCompletedCount += 1;
    }
    if (record.event.type === "turn.started") {
      turnStartedCount += 1;
    }
    if (record.event.type === "turn.completed") {
      turnCompletedCount += 1;
    }
    if (record.event.type === "runtime.warning") {
      runtimeWarningCount += 1;
      runtimeDiagnosticEvents.push(record);
    }
    if (record.event.type === "runtime.error") {
      runtimeErrorCount += 1;
      runtimeDiagnosticEvents.push(record);
    }
  }

  const lastRecord = recentRecords.at(-1);
  const lastRawMethod = lastRecord ? eventRawMethod(lastRecord) : undefined;
  return {
    recentWindowSize: PROVIDER_DAEMON_HEALTH_EVENT_DIAGNOSTICS_WINDOW,
    recentEventCount: recentRecords.length,
    snapshotBackfillEventCount,
    assistantTextDeltaCount,
    assistantMessageCompletedCount,
    turnStartedCount,
    turnCompletedCount,
    runtimeWarningCount,
    runtimeErrorCount,
    ...(lastRecord
      ? {
          lastEventAt: lastRecord.emittedAt,
          lastEventType: lastRecord.event.type,
          ...(lastRawMethod ? { lastRawMethod } : {}),
          ...(lastRecord.event.threadId ? { lastThreadId: lastRecord.event.threadId } : {}),
          ...(lastRecord.event.turnId ? { lastTurnId: lastRecord.event.turnId } : {}),
        }
      : {}),
    ...(lastSnapshotBackfillAt ? { lastSnapshotBackfillAt } : {}),
    recentMethodCounts: Array.from(methodCounts.entries())
      .toSorted((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .map(([key, count]) => ({ key, count })),
    recentSnapshotBackfillEvents: snapshotBackfillEvents
      .slice(-PROVIDER_DAEMON_HEALTH_SNAPSHOT_BACKFILL_EVENT_LIMIT)
      .map(eventDiagnosticRecord),
    recentRuntimeDiagnosticEvents: runtimeDiagnosticEvents
      .slice(-PROVIDER_DAEMON_HEALTH_RUNTIME_DIAGNOSTIC_EVENT_LIMIT)
      .map(eventRuntimeDiagnosticRecord),
    recentTurnTimings: buildTurnTimingDiagnostics(recentRecords),
  };
}

function constantTimeTokenEquals(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return leftBytes.length === rightBytes.length && crypto.timingSafeEqual(leftBytes, rightBytes);
}

function bearerToken(request: http.IncomingMessage): string | null {
  const authorization = request.headers.authorization;
  if (typeof authorization !== "string") {
    return null;
  }
  const prefix = "Bearer ";
  return authorization.startsWith(prefix) ? authorization.slice(prefix.length) : null;
}

function makeDaemonToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

function makeLeaseId(): string {
  return crypto.randomBytes(16).toString("hex");
}

function isResponseClosed(response: http.ServerResponse): boolean {
  return (
    response.destroyed ||
    response.closed ||
    response.socket === null ||
    response.socket.destroyed ||
    !response.socket.writable
  );
}

function writeJson(response: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = `${JSON.stringify(body)}\n`;
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(payload);
}

function writeText(response: http.ServerResponse, statusCode: number, body: string): void {
  response.writeHead(statusCode, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

function readJsonBody(
  request: http.IncomingMessage,
  maxBytes = MAX_RPC_BODY_BYTES,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let receivedBytes = 0;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      receivedBytes += chunk.byteLength;
      if (receivedBytes > maxBytes) {
        reject(new Error("provider daemon request body is too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("error", reject);
    request.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw.length === 0 ? {} : JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
  });
}

/** Bootstrap-only control bodies have a much smaller independent bound. On
 * overflow, stop retaining bytes and leave the exact request paused until its
 * fixed refusal has finished; destroying it first can erase that response. */
function readRetirementBody(request: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    const refuse = () => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      request.pause();
      reject(undefined);
    };
    request.on("error", refuse);
    request.once("aborted", refuse);
    request.on("data", (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.byteLength;
      if (bytes > MAX_RETIREMENT_BODY_BYTES) {
        refuse();
        return;
      }
      chunks.push(chunk);
    });
    request.once("end", () => {
      if (settled) return;
      try {
        const value = decodeRetirementJson(Buffer.concat(chunks).toString("utf8"));
        settled = true;
        chunks.length = 0;
        resolve(value);
      } catch {
        refuse();
      }
    });
  });
}

function toRpcError(
  error: unknown,
  request?: ProviderDaemonRpcRequestValue,
): Extract<ProviderDaemonRpcEnvelope, { readonly ok: false }> {
  // A Proxy can forge descriptors around a typed error; a revoked Proxy can
  // throw even during generic diagnostic inspection. Keep it opaque before
  // either old or new semantic witnesses, and never retain it as a raw cause.
  if (typeof error === "object" && error !== null && utilTypes.isProxy(error))
    error = new Error("The provider request failed without a trusted error receipt.");
  const record =
    error !== null && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const diagnostics = buildProviderDaemonErrorDiagnostics(error);
  const tag = typeof record._tag === "string" ? record._tag : diagnostics.tag;
  const message = summarizeProviderDaemonError(error);
  // This finite refusal is Cafe-authored native lifecycle admission evidence,
  // not an arbitrary provider error tag. Preserve the outer error class and
  // diagnostics, while carrying only the two codes the reactor can safely use
  // to retain an unchanged, still-owned process. Never infer this from prose,
  // copy native payload fields, invoke an accessor, or promote another adapter.
  // Only the exact local error class may authorize a native retirement witness; Schema decoding must not mint provenance.
  // @effect-diagnostics-next-line instanceOfSchema:off
  const refusalDescriptor =
    error instanceof ProviderAdapterRequestError
      ? Object.getOwnPropertyDescriptor(error, "remoteErrorTag")
      : undefined;
  // Only the exact local error class may authorize a native retirement witness; Schema decoding must not mint provenance.
  // @effect-diagnostics-next-line instanceOfSchema:off
  const providerDescriptor =
    error instanceof ProviderAdapterRequestError
      ? Object.getOwnPropertyDescriptor(error, "provider")
      : undefined;
  // Only the exact local error class may authorize a native retirement witness; Schema decoding must not mint provenance.
  // @effect-diagnostics-next-line instanceOfSchema:off
  const methodDescriptor =
    error instanceof ProviderAdapterRequestError
      ? Object.getOwnPropertyDescriptor(error, "method")
      : undefined;
  // Only this exact Cafe-owned pre-admission refusal may requeue unsent
  // input. A native response or a missing RPC acknowledgement is ambiguous.
  const steerNotAdmitted =
    (request?.method === "steerTurn" || request?.method === "sendTurn") &&
    methodDescriptor?.value === "steerTurn" &&
    ((providerDescriptor?.value === "gemini" &&
      refusalDescriptor?.value === "gemini-follow-up-not-admitted") ||
      (providerDescriptor?.value === "muse" &&
        refusalDescriptor?.value === "muse-follow-up-not-admitted"));
  // Only the exact local error class may authorize a native retirement witness; Schema decoding must not mint provenance.
  // @effect-diagnostics-next-line instanceOfSchema:off
  const refusal =
    error instanceof ProviderAdapterRequestError &&
    providerDescriptor !== undefined &&
    "value" in providerDescriptor &&
    providerDescriptor.value === "codex" &&
    methodDescriptor !== undefined &&
    "value" in methodDescriptor &&
    methodDescriptor.value === "session/reconfigure" &&
    refusalDescriptor !== undefined &&
    "value" in refusalDescriptor &&
    Schema.is(ProviderDaemonSessionReconfigurationRefusal)(refusalDescriptor.value)
      ? refusalDescriptor.value
      : undefined;
  // Only the exact local error class may authorize a native retirement witness; Schema decoding must not mint provenance.
  // @effect-diagnostics-next-line instanceOfSchema:off
  const retirementDescriptor =
    error instanceof ProviderAdapterRequestError
      ? Object.getOwnPropertyDescriptor(error, "failedRootRetirementRefusal")
      : undefined;
  const expected = request?.method === "sendTurn" ? request.payload.expectedFailedRoot : undefined;
  // The native adapter alone may certify that its guarded retirement refused
  // before teardown or paid input. Couple that own-data witness to this decoded
  // cold-send request, not another method, native error class or diagnostic tag.
  // The command ledger binds its receipt to the complete canonical request in
  // both directions; the finite diagnostic copy itself grants no authority.
  // Only the exact local error class may authorize a native retirement witness; Schema decoding must not mint provenance.
  // @effect-diagnostics-next-line instanceOfSchema:off
  const failedRootRetirementRefusal =
    request?.method === "sendTurn" &&
    expected?.restartSession === true &&
    expected.providerInstanceId !== undefined &&
    expected.observedAt !== undefined &&
    error instanceof ProviderAdapterRequestError &&
    providerDescriptor !== undefined &&
    "value" in providerDescriptor &&
    providerDescriptor.value === "codex" &&
    methodDescriptor !== undefined &&
    "value" in methodDescriptor &&
    methodDescriptor.value === "turn/start" &&
    retirementDescriptor !== undefined &&
    "value" in retirementDescriptor &&
    Schema.is(ProviderDaemonFailedRootRetirementRefusal)(retirementDescriptor.value)
      ? retirementDescriptor.value
      : undefined;
  // Only the exact local adapter error classes may emit a closed startup failure category.
  // @effect-diagnostics-next-line instanceOfSchema:off
  const startupFailureDescriptor =
    error instanceof ProviderAdapterProcessError ||
    error instanceof ProviderAdapterRequestError ||
    error instanceof ProviderAdapterValidationError
      ? Object.getOwnPropertyDescriptor(error, "startupFailureCategory")
      : undefined;
  const startupFailureCategory =
    (request?.method === "startSession" || request?.method === "sendTurn") &&
    startupFailureDescriptor !== undefined &&
    "value" in startupFailureDescriptor
      ? readProviderStartupFailureCategory(startupFailureDescriptor.value)
      : undefined;
  return {
    ok: false,
    error: {
      tag: steerNotAdmitted
        ? refusalDescriptor.value
        : tag === "gemini-follow-up-not-admitted" || tag === "muse-follow-up-not-admitted"
          ? "ProviderAdapterRequestError"
          : tag,
      message,
      diagnostics,
      ...(refusal !== undefined ? { sessionReconfigurationRefusal: refusal } : {}),
      ...(failedRootRetirementRefusal === undefined ? {} : { failedRootRetirementRefusal }),
      ...(startupFailureCategory === undefined ? {} : { startupFailureCategory }),
    },
  };
}

/**
 * Fail closed before a child-transcript error reaches daemon diagnostics.
 *
 * This operation talks to a provider API whose failures can echo opaque child
 * ids, local paths, account details, and response bodies. The generic daemon
 * diagnostics intentionally preserve error messages, causes, and stacks for
 * ordinary operations, so child reads must be reduced to a finite reason here
 * even if a service implementation returns an unexpected error shape.
 */
function redactProviderSubagentDetailReadError(error: unknown) {
  const record =
    error !== null && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
  const tag = typeof record?._tag === "string" ? record._tag : undefined;
  let reason: ProviderSubagentDetailReadFailureReason;

  if (
    tag === "ProviderSubagentDetailReadError" &&
    isProviderSubagentDetailReadFailureReason(record?.reason)
  ) {
    reason = record.reason;
  } else {
    switch (tag) {
      case "ProviderValidationError":
      case "ProviderAdapterValidationError":
        reason = "invalid-request";
        break;
      case "ProviderSessionNotFoundError":
      case "ProviderAdapterSessionNotFoundError":
      case "ProviderAdapterSessionClosedError":
        reason = "session-unavailable";
        break;
      case "ProviderUnsupportedError":
      case "ProviderInstanceNotFoundError":
        reason = "provider-unavailable";
        break;
      default:
        reason = "provider-request-failed";
        break;
    }
  }

  // Reconstruct even an already-typed error so a hand-written/mock service
  // cannot smuggle an own stack or extra enumerable fields into diagnostics.
  return makeProviderSubagentDetailReadError(reason);
}

const executeRpcRequest = (
  providerService: ProviderServiceShape,
  request: ProviderDaemonRpcRequestValue,
  purgeThread: (threadId: ThreadId) => Effect.Effect<void, ProviderServiceError>,
): Effect.Effect<unknown, ProviderServiceError> => {
  switch (request.method) {
    case "startSession":
      return providerService.startSession(request.payload.threadId, request.payload);
    case "forkSession":
      return providerService.forkSession(request.payload);
    case "discardSessionFork":
      return providerService.discardSessionFork(request.payload);
    case "sendTurn":
      return providerService.sendTurn(request.payload);
    case "prepareFailedRootRecovery":
      return providerService.prepareFailedRootRecovery
        ? providerService.prepareFailedRootRecovery(request.payload)
        : Effect.fail(
            new ProviderValidationError({
              operation: "prepareFailedRootRecovery",
              issue: "Private recovery is unavailable.",
            }),
          );
    case "readFailedRootRecovery":
      return providerService.readFailedRootRecovery
        ? providerService.readFailedRootRecovery(request.payload)
        : Effect.fail(
            new ProviderValidationError({
              operation: "readFailedRootRecovery",
              issue: "Private recovery is unavailable.",
            }),
          );
    case "cancelFailedRootRecovery":
      return providerService.cancelFailedRootRecovery
        ? providerService.cancelFailedRootRecovery(request.payload)
        : Effect.fail(
            new ProviderValidationError({
              operation: "cancelFailedRootRecovery",
              issue: "Private recovery is unavailable.",
            }),
          );
    case "steerTurn":
      return providerService.steerTurn(request.payload);
    case "loginProvider":
      return providerService.loginProvider
        ? providerService.loginProvider(request.payload)
        : Effect.fail(
            new ProviderAdapterValidationError({
              provider: "axiom",
              operation: "loginProvider",
              issue: "The provider owner does not support native login.",
            }),
          );
    case "computerUse":
      return providerService.computerUse
        ? providerService.computerUse(request.payload)
        : Effect.succeed({ report: null });
    case "manageMcp":
      return providerService.manageMcp
        ? providerService.manageMcp(request.payload)
        : Effect.succeed({ state: null });
    case "readSecurity":
      return providerService.readSecurity
        ? providerService.readSecurity(request.payload)
        : Effect.succeed({ report: null });
    case "refreshSecurity":
      return providerService.refreshSecurity
        ? providerService.refreshSecurity(request.payload)
        : Effect.succeed({ report: null });
    case "controlTask":
      return providerService.controlTask
        ? providerService.controlTask(request.payload)
        : Effect.fail(
            new ProviderValidationError({
              operation: "controlTask",
              issue: "Task controls are unavailable.",
            }),
          );
    case "interruptTurn":
      return providerService.interruptTurn(request.payload);
    case "respondToRequest":
      return providerService.respondToRequest(request.payload);
    case "respondToUserInput":
      return providerService.respondToUserInput(request.payload);
    case "respondToInteraction":
      return providerService.respondToInteraction
        ? providerService.respondToInteraction(request.payload)
        : Effect.fail(
            new ProviderValidationError({
              operation: "respondToInteraction",
              issue: "Private interactions are unavailable.",
            }),
          );
    case "resolveInteractionUrl":
      return providerService.resolveInteractionUrl
        ? providerService.resolveInteractionUrl(request.payload)
        : Effect.fail(
            new ProviderValidationError({
              operation: "resolveInteractionUrl",
              issue: "Private interactions are unavailable.",
            }),
          );
    case "snoozeUserInput":
      return providerService.snoozeUserInput(request.payload);
    case "stopSession":
      return providerService.stopSession(request.payload);
    case "reapIdleCodexSession":
      return providerService.reapIdleCodexSession?.(request.payload) ?? Effect.succeed(false);
    case "reapIdleMuseSession":
      return providerService.reapIdleMuseSession?.(request.payload) ?? Effect.succeed(false);
    case "reapIdleGeminiSession":
      return providerService.reapIdleGeminiSession?.(request.payload) ?? Effect.succeed(false);
    case "reapIdleClaudeSession":
      return providerService.reapIdleClaudeSession?.(request.payload) ?? Effect.succeed(false);
    case "quiesceThreadForHardDelete":
      // Provider quiescence installs the in-memory runtime fence first. Only
      // then may daemon-owned journals be fenced and purged, ensuring a late
      // provider callback cannot recreate prompt/output material.
      return providerService
        .quiesceThreadForHardDelete(request.payload)
        .pipe(Effect.andThen(purgeThread(request.payload.threadId)));
    case "restartProviderRuntime":
      return providerService.restartProviderRuntime(request.payload);
    case "listSessions":
      return providerService.listSessions();
    case "listAllLiveSessions":
      return (providerService.listAllLiveSessions ?? providerService.listSessions)();
    case "getSession":
      return providerService.getSession
        ? providerService.getSession(request.payload.threadId).pipe(Effect.map(Option.getOrNull))
        : providerService
            .listSessions()
            .pipe(
              Effect.map(
                (sessions) =>
                  sessions.find((session) => session.threadId === request.payload.threadId) ?? null,
              ),
            );
    case "getCapabilities":
      return providerService.getCapabilities(request.payload.instanceId);
    case "getInstanceInfo":
      return providerService.getInstanceInfo(request.payload.instanceId);
    case "compactThread":
      return providerService.compactThread
        ? providerService.compactThread(request.payload)
        : Effect.die("Provider service does not expose manual compaction.");
    case "getGoal":
      return providerService.getGoal
        ? providerService.getGoal(request.payload)
        : Effect.die("Provider service does not expose goal operations.");
    case "setGoal":
      return providerService.setGoal
        ? providerService.setGoal(request.payload)
        : Effect.die("Provider service does not expose goal operations.");
    case "clearGoal":
      return providerService.clearGoal
        ? providerService.clearGoal(request.payload)
        : Effect.die("Provider service does not expose goal operations.");
    case "rollbackConversation":
      return providerService.rollbackConversation(request.payload);
    case "prepareConversationRollback":
    case "commitConversationRollback":
    case "finishConversationRollback": {
      // Older runtime owners must refuse before any checkpoint mutation. Never
      // emulate transaction phases with the legacy local-only rollback path.
      if (
        request.method === "prepareConversationRollback" &&
        providerService.prepareConversationRollback
      )
        return providerService.prepareConversationRollback(request.payload);
      if (
        request.method === "commitConversationRollback" &&
        providerService.commitConversationRollback
      )
        return providerService.commitConversationRollback(request.payload);
      if (
        request.method === "finishConversationRollback" &&
        providerService.finishConversationRollback
      )
        return providerService.finishConversationRollback(request.payload);
      return Effect.fail(
        new ProviderValidationError({
          operation: request.method,
          issue: "Transactional conversation rewind is unavailable.",
        }),
      );
    }
    case "readSubagentDetail":
      return providerService
        .readSubagentDetail({
          threadId: request.payload.threadId,
          turnId: request.payload.turnId,
          subagentId: request.payload.subagentId,
          ...(request.payload.historyId ? { historyId: request.payload.historyId } : {}),
        })
        .pipe(
          Effect.flatMap(makePublicProviderDaemonSubagentDetail),
          Effect.mapError(redactProviderSubagentDetailReadError),
          // Defects do not pass through mapError. Collapse them separately while
          // preserving interruption so daemon shutdown remains cooperative.
          Effect.catchDefect(() =>
            Effect.fail(makeProviderSubagentDetailReadError("provider-request-failed")),
          ),
        );
    default:
      request satisfies never;
      return Effect.void;
  }
};

function requestCommandId(request: ProviderDaemonRpcRequestValue): string | undefined {
  return "commandId" in request ? request.commandId : undefined;
}

function parseAfterCursor(raw: string | null): number {
  if (raw === null || raw.trim().length === 0) {
    return 0;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

/** Serialize backpressure at the exact native response write. */
export function writeProviderDaemonStreamLine(
  response: http.ServerResponse,
  line: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      response.off("close", onClose);
      response.off("error", settle);
      if (error == null) resolve();
      else reject(error);
    };
    const onClose = (): void =>
      settle(new Error("provider daemon event response closed before the write completed"));
    if (response.destroyed || response.writableEnded) {
      onClose();
      return;
    }
    response.once("close", onClose);
    response.once("error", settle);
    try {
      // A backpressured HTTP write may flush completely without an observed
      // response-level drain. Join the callback for this exact frame instead,
      // while still fast-pathing writes accepted below the native watermark.
      const accepted = response.write(line, (error) => settle(error));
      if (accepted) settle();
      else addProviderDaemonStreamDiagnostics({ drainWaitCount: 1 });
    } catch (error) {
      settle(error);
    }
  });
}

function yieldProviderStreamTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function handleProviderDaemonEventStream(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  journal: ProviderDaemonPersistentEventJournal,
  afterCursor: number,
  runJournalEffect: <A>(effect: Effect.Effect<A>) => Promise<A>,
  onCleanup: () => void,
  onCursorSynced?: (cursor: number) => void,
): Promise<void> {
  response.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    connection: "keep-alive",
  });

  type QueuedRecord = {
    readonly record: ProviderDaemonEventRecord;
    readonly line: string;
    readonly bytes: number;
  };
  const liveQueue: QueuedRecord[] = [];
  let liveQueueBytes = 0;
  let active = true;
  let cleaned = false;
  let wakeWriter: (() => void) | null = null;
  let unsubscribe: (() => void) | null = null;
  let replayBoundaryCursor: number | null = null;
  let readLiveFromJournal = false;
  let liveHighWaterCursor = 0;

  const publishLiveQueueSize = (): void => {
    setProviderDaemonStreamDiagnostics({
      queuedLiveRecords: liveQueue.length,
      queuedLiveBytes: liveQueueBytes,
    });
  };

  const signalWriter = (): void => {
    wakeWriter?.();
    wakeWriter = null;
  };

  const cleanup = (cause?: unknown): void => {
    if (cleaned) return;
    cleaned = true;
    active = false;
    unsubscribe?.();
    setProviderDaemonStreamDiagnostics({ queuedLiveRecords: 0, queuedLiveBytes: 0 });
    onCleanup();
    signalWriter();
    if (cause !== undefined && !response.destroyed) {
      response.destroy(cause instanceof Error ? cause : new Error(String(cause)));
    } else if (!response.destroyed && !response.writableEnded) {
      response.end();
    }
  };

  const encodeRecord = (record: ProviderDaemonEventRecord): QueuedRecord => {
    const line = `${encodeEventRecordJson(record)}\n`;
    const bytes = utf8ByteLength(line);
    if (bytes > PROVIDER_PIPELINE_POLICY.ndjsonMaxLineBytes) {
      throw new RangeError(
        `provider daemon event record exceeds ${PROVIDER_PIPELINE_POLICY.ndjsonMaxLineBytes} bytes`,
      );
    }
    return { record, line, bytes };
  };

  const enqueueLive = (record: ProviderDaemonEventRecord): void => {
    if (!active) return;
    // Once the durable high-water cursor is known, records at or below it are
    // replay responsibility. The listener was deliberately installed before
    // the snapshot, so it can observe those same records; dropping that proven
    // overlap here prevents a large historical replay from filling the finite
    // live queue with duplicates and forcing a reconnect loop.
    if (replayBoundaryCursor !== null && record.cursor <= replayBoundaryCursor) {
      return;
    }
    liveHighWaterCursor = Math.max(liveHighWaterCursor, record.cursor);
    if (readLiveFromJournal) {
      signalWriter();
      return;
    }
    try {
      const queued = encodeRecord(record);
      if (
        liveQueue.length >= PROVIDER_PIPELINE_POLICY.daemonWriterMaxRecords ||
        liveQueueBytes + queued.bytes > PROVIDER_PIPELINE_POLICY.daemonWriterMaxBytes
      ) {
        // The listener only observes committed records. Keep the already
        // buffered prefix, then read the rest from the journal on this socket.
        // Closing during a burst can repeatedly abort replay before the reader
        // consumes it. The overflowing record and later events need no copies.
        readLiveFromJournal = true;
      } else {
        liveQueue.push(queued);
        liveQueueBytes += queued.bytes;
      }
      publishLiveQueueSize();
      signalWriter();
    } catch (cause) {
      cleanup(cause);
    }
  };

  const writeQueued = async (queued: QueuedRecord): Promise<void> => {
    await writeProviderDaemonStreamLine(response, queued.line);
  };

  const waitForLive = (cursor: number): Promise<void> => {
    if (!active || liveQueue.length > 0 || (readLiveFromJournal && liveHighWaterCursor > cursor))
      return Promise.resolve();
    return new Promise((resolve) => {
      wakeWriter = resolve;
    });
  };

  request.once("aborted", () => cleanup());
  response.once("close", () => cleanup());

  try {
    // Subscribe before capturing the high-water cursor. A record committed
    // during the SQL snapshot is then guaranteed to be represented by replay,
    // the live listener, or both. Boundary acquisition is inside this guarded
    // region so even a database defect closes the response and decrements the
    // route's active-stream count.
    const replaySubscription = await runJournalEffect(
      journal.subscribeWithReplayBoundary(enqueueLive),
    );
    unsubscribe = replaySubscription.unsubscribe;
    if (!active) {
      // `cleanup` may have run while the durable boundary query was still in
      // flight, before the subscription returned its disposer. In that case
      // the normal idempotent cleanup path had nothing it could unsubscribe.
      // Release the late-arriving listener explicitly so repeated early
      // reconnects cannot accumulate dormant callbacks on every publication.
      replaySubscription.unsubscribe();
      unsubscribe = null;
      return;
    }
    replayBoundaryCursor = replaySubscription.replayBoundaryCursor;

    // Listener callbacks can race boundary capture and temporarily enter the
    // queue before `replayBoundaryCursor` is assigned. Remove only records that
    // the durable snapshot proves replay will cover, retaining every newer live
    // record in original cursor order.
    if (liveQueue.length > 0) {
      const newerRecords = liveQueue.filter(
        (queued) => queued.record.cursor > replaySubscription.replayBoundaryCursor,
      );
      liveQueue.splice(0, liveQueue.length, ...newerRecords);
      liveQueueBytes = newerRecords.reduce((total, queued) => total + queued.bytes, 0);
      publishLiveQueueSize();
    }

    let cursor = Math.max(0, Math.trunc(afterCursor));
    let turnRecords = 0;
    let turnBytes = 0;
    let turnStartedAt = performance.now();
    const accountWork = async (bytes: number): Promise<void> => {
      turnRecords += 1;
      turnBytes += bytes;
      if (
        turnRecords >= PROVIDER_PIPELINE_POLICY.workTurnMaxRecords ||
        turnBytes >= PROVIDER_PIPELINE_POLICY.workTurnMaxBytes ||
        performance.now() - turnStartedAt >= PROVIDER_PIPELINE_POLICY.workTurnMaxElapsedMs
      ) {
        await yieldProviderStreamTurn();
        turnRecords = 0;
        turnBytes = 0;
        turnStartedAt = performance.now();
      }
    };

    const replayThrough = async (throughCursor: number): Promise<void> => {
      while (active && cursor < throughCursor) {
        const page = await runJournalEffect(
          journal.replayPageThrough(
            cursor,
            throughCursor,
            PROVIDER_PIPELINE_POLICY.daemonReplayPageRecords,
          ),
        );
        if (page.length === 0) {
          // The owner-scoped range is exhausted, including retained holes.
          // This scan cursor stays on the server. The receiver still advances
          // only from actual records delivered over the wire.
          cursor = throughCursor;
          return;
        }
        addProviderDaemonStreamDiagnostics({ replayPageCount: 1 });
        for (const record of page) {
          if (!active) return;
          if (record.cursor <= cursor) continue;
          const queued = encodeRecord(record);
          addProviderDaemonStreamDiagnostics({ replayRecordCount: 1, replayBytes: queued.bytes });
          await writeQueued(queued);
          cursor = record.cursor;
          await accountWork(queued.bytes);
        }
      }
    };

    // Each pass has a fixed boundary. A busy provider cannot extend an active
    // read or require accumulating every newer frame while that read finishes.
    await replayThrough(replaySubscription.replayBoundaryCursor);
    if (active) {
      onCursorSynced?.(Math.max(cursor, replaySubscription.replayBoundaryCursor));
    }

    for (;;) {
      if (!active) break;
      while (liveQueue.length > 0) {
        const queued = liveQueue.shift();
        if (queued === undefined) break;
        liveQueueBytes = Math.max(0, liveQueueBytes - queued.bytes);
        publishLiveQueueSize();
        if (queued.record.cursor <= cursor) continue;
        await writeQueued(queued);
        cursor = queued.record.cursor;
        onCursorSynced?.(cursor);
        await accountWork(queued.bytes);
      }
      if (active && readLiveFromJournal && liveHighWaterCursor > cursor) {
        await replayThrough(liveHighWaterCursor);
        if (active) {
          onCursorSynced?.(Math.max(cursor, liveHighWaterCursor));
        }
        continue;
      }
      await waitForLive(cursor);
    }
  } catch (cause) {
    cleanup(cause);
  } finally {
    cleanup();
  }
}

const closeHttpServer = (server: http.Server, retireConnections = false): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    server.close(() => resume(Effect.void));
    // Only an acknowledged bootstrap retirement owns this stronger closure.
    // Stop accepting first, then retire this server's exact active HTTP/SSE
    // sockets so an event subscription cannot deadlock its enclosing scope.
    if (retireConnections) server.closeAllConnections();
  });

export const runProviderDaemonServer = (
  options: ProviderDaemonServerOptions,
  identityDependencies: ProviderDaemonProcessIdentityDependencies = {},
) => runProviderDaemonServerInternal(options, identityDependencies);

const runProviderDaemonServerInternal = (
  options: ProviderDaemonServerOptions,
  identityDependencies: ProviderDaemonProcessIdentityDependencies,
  requestRetirement?: (afterClose: Effect.Effect<void>) => void,
): Effect.Effect<
  ProviderDaemonServerSnapshot,
  never,
  | Scope.Scope
  | ProviderService
  | ProviderRuntimeInventory
  | ServerSettingsService
  | ProviderSupervisorRegistry
  | SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    const processIdentity = yield* Effect.tryPromise({
      try: () =>
        captureProviderDaemonProcessIdentity(options.windowsOwnershipId, identityDependencies),
      catch: () =>
        new ProviderDaemonProcessIdentityError({
          message: "Windows provider runtime could not verify its own process identity.",
        }),
    }).pipe(Effect.orDie);
    const config = yield* Effect.serviceOption(ServerConfig);
    // Mint profile proof only from the actual admitted runtime configuration,
    // never caller-provided health options or ambient environment defaults.
    const profileIdentity =
      Option.isSome(config) && config.value.dataProfile !== undefined
        ? {
            dataProfile: config.value.dataProfile,
            dataProfileId: dataProfileIdentity(config.value.dataProfile, config.value.baseDir),
          }
        : {};
    installProviderDaemonProcessDiagnosticListeners();
    startProviderPipelineEventLoopMonitor();

    const providerService = yield* ProviderService;
    const runtimeInventory = yield* ProviderRuntimeInventory;
    const serverSettings = yield* ServerSettingsService;
    const supervisorRegistry = yield* ProviderSupervisorRegistry;
    const sql = yield* SqlClient.SqlClient;
    const startedAt = DateTime.formatIso(yield* DateTime.now);
    const mode = options.mode ?? "provider-daemon";
    const runtimeBuildId = options.runtimeBuildId;
    const transport = options.transport ?? "tcp";
    const host = options.host ?? "127.0.0.1";
    const port = options.port ?? 3774;
    // This hook is private to runForever's real scoped lifecycle. A flag on a
    // directly hosted server or a lease cannot mint native shutdown authority.
    const retirementIdentityAvailable =
      requestRetirement !== undefined &&
      process.platform !== "win32" &&
      mode === "provider-daemon" &&
      profileIdentity.dataProfile !== undefined &&
      profileIdentity.dataProfileId !== undefined &&
      runtimeBuildId !== undefined &&
      runtimeBuildId.length === 64 &&
      /^[a-f0-9]{64}$/.test(runtimeBuildId) &&
      options.supervisorProcess === undefined &&
      (Option.isNone(config) || config.value.providerSupervisor === undefined);
    const drainIdentityAvailable = retirementIdentityAvailable && options.daemonId !== undefined;
    const storageOwnerKey =
      mode === "provider-daemon" && options.daemonId !== undefined
        ? `${mode}:${options.daemonId}`
        : mode;
    let retirementReserved = false;
    let retirementReservation: symbol | null = null;
    let retirementAcknowledged = false;
    let drainingReserved = false;
    let drainAcknowledged = false;
    const pendingDrainReservations = new Set<symbol>();
    let runningRpcCount = 0;
    let drainStartedAtMs: number | undefined;
    let hasSyncedEventStreamSinceDrain = false;
    let highestDeliveredCursorSinceDrain = 0;
    const drainRequested = yield* Deferred.make<void>();
    // Opening a reused owner revokes any earlier maintenance proof before
    // this journal can read or write. Unprofiled owners never earn one.
    const retireJournal = yield* reserveJournalRetirement(
      sql,
      storageOwnerKey,
      drainIdentityAvailable,
    );
    const journal = yield* makePersistentProviderDaemonEventJournal({
      capacity: PROVIDER_DAEMON_EVENT_JOURNAL_CAPACITY,
      ownerKey: storageOwnerKey,
    });
    const commandLedger = yield* makeProviderDaemonCommandLedger({ ownerKey: storageOwnerKey });
    const purgeThread = (threadId: ThreadId): Effect.Effect<void, ProviderServiceError> =>
      journal.startupMaintenance.pipe(
        // Hard delete is an explicit post-readiness operation. Waiting for the
        // bounded journal maintenance prevents a legacy installation with an
        // unpruned multi-million-row journal from turning its on-demand typed
        // hydration into another readiness/startup regression.
        Effect.andThen(purgeProviderDaemonThreadPersistence({ threadId })),
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(
          () =>
            new ProviderValidationError({
              operation: "ProviderDaemonServer.quiesceThreadForHardDelete",
              issue: "provider-daemon-hard-delete-purge-failed",
            }),
        ),
      );
    const leases = new Map<string, ProviderDaemonLease>();
    const rpcMetrics = initialRpcMetrics();
    const shouldPersistSupervisorBridgeCursor =
      mode === "provider-daemon" && options.supervisorProcess !== undefined;
    let lastPersistedSupervisorBridgeCursor = 0;
    let pendingSupervisorBridgeCursor = 0;
    let activeStreamCount = 0;

    if (shouldPersistSupervisorBridgeCursor) {
      const supervisorBridgeCursorRows = (yield* sql`
        SELECT last_applied_sequence AS "lastAppliedSequence"
        FROM projection_state
        WHERE projector = ${PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR}
        LIMIT 1
      `.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider supervisor bridge cursor read failed", {
            projector: PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as([])),
        ),
      )) as unknown as ReadonlyArray<{ readonly lastAppliedSequence: number }>;
      const lastAppliedSequence = supervisorBridgeCursorRows[0]?.lastAppliedSequence;
      if (typeof lastAppliedSequence === "number" && Number.isFinite(lastAppliedSequence)) {
        lastPersistedSupervisorBridgeCursor = Math.max(0, Math.trunc(lastAppliedSequence));
        pendingSupervisorBridgeCursor = lastPersistedSupervisorBridgeCursor;
      }
    }

    const persistSupervisorBridgeCursor = (
      cursor: number,
      options?: { readonly force?: boolean },
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (!shouldPersistSupervisorBridgeCursor) {
          return;
        }

        const normalizedCursor = Number.isFinite(cursor) ? Math.max(0, Math.trunc(cursor)) : 0;
        if (normalizedCursor <= lastPersistedSupervisorBridgeCursor) {
          return;
        }

        pendingSupervisorBridgeCursor = Math.max(pendingSupervisorBridgeCursor, normalizedCursor);
        const shouldPersist =
          options?.force === true ||
          pendingSupervisorBridgeCursor - lastPersistedSupervisorBridgeCursor >=
            PROVIDER_SUPERVISOR_BRIDGE_CURSOR_PERSIST_INTERVAL;
        if (!shouldPersist) {
          return;
        }

        const cursorToPersist = pendingSupervisorBridgeCursor;
        const updatedAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO projection_state (
            projector,
            last_applied_sequence,
            updated_at
          )
          VALUES (
            ${PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR},
            ${cursorToPersist},
            ${updatedAt}
          )
          ON CONFLICT (projector)
          DO UPDATE SET
            last_applied_sequence = excluded.last_applied_sequence,
            updated_at = excluded.updated_at
        `.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              lastPersistedSupervisorBridgeCursor = cursorToPersist;
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("provider supervisor bridge cursor persist failed", {
              projector: PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR,
              cursor: cursorToPersist,
              cause: Cause.pretty(cause),
            }),
          ),
        );
      });
    // Do not force-persist this cursor from a Scope finalizer. During desktop
    // teardown the SQLite service can finalize before server finalizers run,
    // which turns a harmless shutdown into a noisy warning. The normal
    // 100-event persistence interval is smaller than the 1000-event replay
    // overlap, so a clean or abrupt restart still replays enough supervisor
    // events for the daemon journal to fill any tail gap idempotently.

    const appendRecentRpcFailure = (failure: ProviderDaemonRecentRpcFailure): void => {
      rpcMetrics.recentFailures.push(failure);
      if (rpcMetrics.recentFailures.length > PROVIDER_DAEMON_RECENT_RPC_FAILURE_LIMIT) {
        rpcMetrics.recentFailures.splice(
          0,
          rpcMetrics.recentFailures.length - PROVIDER_DAEMON_RECENT_RPC_FAILURE_LIMIT,
        );
      }
    };

    leases.set(options.token, {
      leaseId: "bootstrap",
      token: options.token,
      clientKind: "desktop-bootstrap",
      capabilities: new Set(["health", "events", "rpc", "lease"]),
      issuedAt: startedAt,
      bootstrap: true,
    });

    const settingsFiber = yield* serverSettings.start.pipe(
      Effect.catch((error) =>
        Effect.logWarning("provider daemon settings runtime failed to start", {
          detail: error.detail,
          settingsPath: error.settingsPath,
        }),
      ),
      Effect.forkScoped,
    );

    let journalWriteState: DurableWriteState = "ready";
    let highestPublishedCursor = 0;
    let pendingStreamHandlers = 0;
    // The native response finish event only initiates retirement. The effect
    // below runs after successful scoped shutdown, so the publication lane,
    // maintenance, listening socket and drain monitor have all joined. A
    // disconnected stream may still be awaiting a replay query even after
    // its native close callback has decremented the diagnostic stream count.
    // Withhold the receipt in any such case rather than extending shutdown.
    const afterClose = Effect.suspend(() =>
      retireJournal &&
      retirementAcknowledged &&
      journalWriteState === "ready" &&
      runningRpcCount === 0 &&
      activeStreamCount === 0 &&
      pendingStreamHandlers === 0
        ? retireJournal(highestPublishedCursor)
        : Effect.void,
    );
    const publishRuntimeEventsToJournal = Effect.gen(function* () {
      // The provider daemon journal is the durable handoff between long-lived
      // provider runtime processes and the backend/UI projections. A single bad
      // event, transient SQLite failure, or broken client listener must not kill
      // this bridge: provider adapters can continue producing events for hours,
      // and losing the journal consumer makes turns appear stuck even though the
      // provider completed. Hold valid events in this ordered lane until their
      // write succeeds; never advance to the next event/cursor after a failed
      // INSERT. Poison input and conclusively hard-deleted threads are the only
      // rejected events. Permanent storage failure holds the lane and makes
      // rich health fail visibly, while database-free liveness stays usable.
      while (true) {
        yield* Stream.runForEach(providerService.streamEvents, (event) =>
          settleDurableWrite({
            operation: journal.publish(event),
            name: "provider-journal",
            onState: (state) => {
              journalWriteState = state;
            },
            classify: (cause) =>
              Effect.gen(function* () {
                const error = singleDurableWriteError(cause);
                if (error instanceof InvalidProviderDaemonJournalEvent) return "reject";
                if (isSqliteLockTimeoutError(error)) return "retry";
                // Hard-delete's SQL trigger intentionally rejects late events.
                // Verify the exact typed thread tombstone before discarding one;
                // other constraints or an inconclusive lookup must hold the lane.
                if (SqlError.isSqlError(error) && error.reason._tag === "ConstraintError") {
                  const retired = yield* sql`
                  SELECT 1 FROM hard_deleted_threads WHERE thread_id = ${event.threadId} LIMIT 1
                `.pipe(Effect.option);
                  if (Option.isSome(retired) && retired.value.length > 0) return "reject";
                }
                return "block";
              }),
          }).pipe(
            Effect.tap(() => {
              const supervisorCursor = readProviderDaemonRuntimeEventCursor(event);
              return supervisorCursor === undefined
                ? Effect.void
                : persistSupervisorBridgeCursor(supervisorCursor);
            }),
            Effect.tap((record) =>
              Option.isSome(record)
                ? Effect.sync(() => {
                    highestPublishedCursor = Math.max(highestPublishedCursor, record.value.cursor);
                    options.onRuntimeEventJournaled?.(event);
                  }).pipe(Effect.ignoreCause)
                : Effect.void,
            ),
            Effect.asVoid,
          ),
        ).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.failCause(cause);
            }
            return Effect.logWarning("provider daemon runtime event stream stopped");
          }),
        );
        yield* Effect.sleep(Duration.millis(500));
      }
    });
    yield* publishRuntimeEventsToJournal.pipe(Effect.forkScoped({ startImmediately: true }));
    // An upstream supervisor's unread events may flow only once the journal,
    // this process's durable consumer, is subscribed.
    yield* providerService.startEventDelivery ?? Effect.void;

    const providerRuntimeContext = yield* Effect.context<
      | ProviderService
      | ProviderRuntimeInventory
      | ServerSettingsService
      | ProviderSupervisorRegistry
    >();
    const runProviderEffect = Effect.runPromiseWith(providerRuntimeContext);

    const findLease = (request: http.IncomingMessage): ProviderDaemonLease | null => {
      const token = bearerToken(request);
      if (token === null) {
        return null;
      }
      for (const lease of leases.values()) {
        if (constantTimeTokenEquals(token, lease.token)) {
          return lease;
        }
      }
      return null;
    };

    const hasCapability = (
      request: http.IncomingMessage,
      capability: ProviderDaemonCapability,
    ): boolean => findLease(request)?.capabilities.has(capability) ?? false;

    const drainPollIntervalMs = Math.max(10, options.drainPollIntervalMs ?? 1_000);
    const drainIdleSessionGraceMs = Math.max(0, options.drainIdleSessionGraceMs ?? 2_000);
    const drainExitGraceMs = Math.max(0, options.drainExitGraceMs ?? 3_000);
    const drainNoClientExitMs = Math.max(0, options.drainNoClientExitMs ?? 60_000);
    const sessionIdleSinceMs = new Map<string, number>();

    const drainMonitorLoop = Effect.gen(function* () {
      let drainedQuietSinceMs: number | undefined;
      let lastQuietJournalCursor = -1;
      while (!retirementAcknowledged) {
        if (retirementReserved) {
          yield* Effect.sleep(Duration.millis(drainPollIntervalMs));
          continue;
        }
        const nowMs = performance.now();
        const readAllLiveSessions =
          providerService.listAllLiveSessions ?? providerService.listSessions;
        const sessions = yield* readAllLiveSessions();
        const liveSessionKeys = new Set<string>();
        const reapTargets: Array<{
          readonly threadId: ThreadId;
          readonly providerInstanceId: NonNullable<(typeof sessions)[number]["providerInstanceId"]>;
          readonly runtimeId: NonNullable<(typeof sessions)[number]["subagentRuntimeId"]>;
        }> = [];
        for (const session of sessions) {
          const runtimeId = session.subagentRuntimeId;
          const instanceId = session.providerInstanceId;
          if (runtimeId === undefined || instanceId === undefined) {
            continue;
          }
          const sessionKey = `${session.threadId}:${runtimeId}`;
          liveSessionKeys.add(sessionKey);
          if (session.status !== "running" && session.activeTurnId === undefined) {
            const idleSince = sessionIdleSinceMs.get(sessionKey) ?? nowMs;
            sessionIdleSinceMs.set(sessionKey, idleSince);
            if (nowMs - idleSince >= drainIdleSessionGraceMs) {
              reapTargets.push({
                threadId: session.threadId,
                providerInstanceId: instanceId,
                runtimeId,
              });
            }
          } else {
            sessionIdleSinceMs.delete(sessionKey);
          }
        }
        for (const existingKey of sessionIdleSinceMs.keys()) {
          if (!liveSessionKeys.has(existingKey)) {
            sessionIdleSinceMs.delete(existingKey);
          }
        }
        for (const target of reapTargets) {
          if (retirementReserved) break;
          if (providerService.reapIdleSessionForDrain !== undefined) {
            yield* providerService.reapIdleSessionForDrain(target).pipe(Effect.ignore);
          } else if (
            providerService.reapIdleClaudeSession !== undefined ||
            providerService.reapIdleGeminiSession !== undefined
          ) {
            // Legacy/test fixtures without reapIdleSessionForDrain leave sessions until stopped.
          }
        }
        if (retirementReserved) {
          yield* Effect.sleep(Duration.millis(drainPollIntervalMs));
          continue;
        }

        const remainingSessions = reapTargets.length > 0 ? yield* readAllLiveSessions() : sessions;
        if (
          remainingSessions.length === 0 &&
          runningRpcCount === 0 &&
          journalWriteState === "ready"
        ) {
          const latestJournalCursor = (yield* journal.snapshot).eventCursor;
          const postReapNowMs = performance.now();
          if (
            hasSyncedEventStreamSinceDrain &&
            highestDeliveredCursorSinceDrain >= latestJournalCursor
          ) {
            if (
              drainedQuietSinceMs === undefined ||
              lastQuietJournalCursor !== latestJournalCursor
            ) {
              drainedQuietSinceMs = postReapNowMs;
              lastQuietJournalCursor = latestJournalCursor;
            }
            if (postReapNowMs - drainedQuietSinceMs >= drainExitGraceMs) {
              if (!retirementReserved) {
                retirementReserved = true;
                retirementReservation = null;
                retirementAcknowledged = true;
                yield* Effect.logInfo("provider daemon finished draining and is exiting", {
                  ...(options.daemonId !== undefined ? { daemonId: options.daemonId } : {}),
                  eventCursor: latestJournalCursor,
                });
                requestRetirement?.(afterClose);
              }
              return;
            }
          } else if (postReapNowMs - (drainStartedAtMs ?? postReapNowMs) >= drainNoClientExitMs) {
            if (!retirementReserved) {
              retirementReserved = true;
              retirementReservation = null;
              retirementAcknowledged = true;
              yield* Effect.logInfo(
                "provider daemon finished draining without active stream and is exiting",
                {
                  ...(options.daemonId !== undefined ? { daemonId: options.daemonId } : {}),
                  eventCursor: latestJournalCursor,
                },
              );
              requestRetirement?.(afterClose);
            }
            return;
          }
        } else {
          drainedQuietSinceMs = undefined;
          lastQuietJournalCursor = -1;
        }
        yield* Effect.sleep(Duration.millis(drainPollIntervalMs));
      }
    });

    yield* Deferred.await(drainRequested).pipe(
      Effect.andThen(Fiber.interrupt(settingsFiber).pipe(Effect.ignore)),
      Effect.andThen(drainMonitorLoop),
      Effect.forkScoped,
    );

    const server = http.createServer((request, response) => {
      const method = request.method ?? "GET";
      const url = new URL(request.url ?? "/", `http://${host}:${port}`);
      void (async () => {
        if (url.pathname === PROVIDER_DAEMON_DRAIN_PATH) {
          const refuse = () => {
            if (isResponseClosed(response) || response.headersSent) return;
            response.setHeader("connection", "close");
            response.once("finish", () => request.destroy());
            writeJson(response, 403, { error: "Provider daemon drain refused." });
          };
          if (
            method !== "POST" ||
            findLease(request)?.bootstrap !== true ||
            !drainIdentityAvailable ||
            retirementReserved
          ) {
            refuse();
            return;
          }
          try {
            const input = decodeDrainRequest(await readRetirementBody(request));
            const inventory = await runProviderEffect(runtimeInventory.snapshot);
            if (
              retirementReserved ||
              inventory.upstreamSupervisor !== undefined ||
              input.pid !== process.pid ||
              input.startedAt !== startedAt ||
              input.runtimeBuildId !== runtimeBuildId ||
              input.daemonId !== options.daemonId ||
              input.dataProfile !== profileIdentity.dataProfile ||
              input.dataProfileId !== profileIdentity.dataProfileId
            ) {
              refuse();
              return;
            }
            if (isResponseClosed(response)) {
              return;
            }
            const alreadyDraining = drainingReserved;
            const reservation = Symbol("drain");
            pendingDrainReservations.add(reservation);
            drainingReserved = true;
            if (!alreadyDraining) {
              drainStartedAtMs = performance.now();
            }
            // Exactly one of finish (acknowledged) or close/error (undone)
            // settles this request. If another request saw alreadyDraining and
            // finishes while this one drops, finish still starts the monitor.
            let settled = false;
            const cleanup = () => {
              response.off("finish", onFinish);
              response.off("close", onClose);
              response.off("error", onClose);
            };
            const onFinish = () => {
              if (settled) return;
              settled = true;
              cleanup();
              pendingDrainReservations.delete(reservation);
              drainAcknowledged = true;
              drainingReserved = true;
              if (drainStartedAtMs === undefined) {
                drainStartedAtMs = performance.now();
              }
              request.destroy();
              Deferred.doneUnsafe(drainRequested, Effect.void);
            };
            const onClose = () => {
              if (settled) return;
              settled = true;
              cleanup();
              pendingDrainReservations.delete(reservation);
              if (!drainAcknowledged && pendingDrainReservations.size === 0) {
                drainingReserved = false;
                drainStartedAtMs = undefined;
              }
            };
            response.setHeader("connection", "close");
            response.once("finish", onFinish);
            response.once("close", onClose);
            response.once("error", onClose);
            try {
              writeJson(response, 200, {
                accepted: true,
                ...input,
                ...(alreadyDraining ? { alreadyDraining: true } : {}),
              });
            } catch {
              onClose();
            }
          } catch {
            refuse();
          }
          return;
        }
        if (url.pathname === PROVIDER_DAEMON_RETIRE_PATH) {
          const refuse = () => {
            if (isResponseClosed(response) || response.headersSent) return;
            // Do not echo credentials, input, decoder causes, or identity
            // mismatches. Closing follows the fixed response, never precedes it.
            response.setHeader("connection", "close");
            response.once("finish", () => request.destroy());
            writeJson(response, 403, { error: "Provider daemon retirement refused." });
          };
          // findLease uses constant-time credential comparison. Capabilities
          // held by ordinary desktop/debug/provider leases are insufficient.
          if (
            method !== "POST" ||
            findLease(request)?.bootstrap !== true ||
            !retirementIdentityAvailable ||
            retirementReserved
          ) {
            refuse();
            return;
          }
          try {
            const input = decodeRetirementRequest(await readRetirementBody(request));
            const inventory = await runProviderEffect(runtimeInventory.snapshot);
            if (
              retirementReserved ||
              inventory.upstreamSupervisor !== undefined ||
              input.pid !== process.pid ||
              input.startedAt !== startedAt ||
              input.runtimeBuildId !== runtimeBuildId ||
              input.dataProfile !== profileIdentity.dataProfile ||
              input.dataProfileId !== profileIdentity.dataProfileId
            ) {
              refuse();
              return;
            }
            if (isResponseClosed(response)) {
              return;
            }
            // No await separates final admission from this one-use reserve.
            // The response's native finish event, not handler entry or end(),
            // grants the enclosing lifecycle permission to begin finalization;
            // a disconnect before finish rolls back only this reservation.
            const reservation = Symbol("retire");
            retirementReservation = reservation;
            retirementReserved = true;
            let settled = false;
            const cleanup = () => {
              response.off("finish", onFinish);
              response.off("close", onClose);
              response.off("error", onClose);
            };
            const onFinish = () => {
              if (settled) return;
              settled = true;
              cleanup();
              retirementAcknowledged = true;
              requestRetirement?.(afterClose);
            };
            const onClose = () => {
              if (settled) return;
              settled = true;
              cleanup();
              if (!retirementAcknowledged && retirementReservation === reservation) {
                retirementReservation = null;
                retirementReserved = false;
              }
            };
            response.setHeader("connection", "close");
            response.once("finish", onFinish);
            response.once("close", onClose);
            response.once("error", onClose);
            try {
              writeJson(response, 200, { accepted: true, ...input });
            } catch {
              onClose();
            }
          } catch {
            refuse();
          }
          return;
        }
        if (
          retirementReserved &&
          url.pathname !== PROVIDER_DAEMON_HEALTH_PATH &&
          url.pathname !== PROVIDER_DAEMON_LIVENESS_PATH &&
          url.pathname !== PROVIDER_DAEMON_STARTUP_READINESS_PATH
        ) {
          writeJson(response, 503, { error: "Provider daemon is retiring." });
          return;
        }
        if (url.pathname === MCP_APP_OWNER_PATH && method === "POST") {
          // Private native control traffic never enters RPC ledgers/diagnostics.
          if (!hasCapability(request, "rpc")) {
            writeJson(response, 401, { error: "unauthorized" });
            return;
          }
          await runPrivateVisualizationDaemonRequest(
            request,
            response,
            MCP_APP_JSON_MAX_TRANSPORT_BYTES,
            async (body) => {
              const input = decodeMcpAppOwnerOperation(body);
              if (retirementReserved) throw new Error("Private operation unavailable.");
              const json = await dispatchMcpAppOwnerOperation(input);
              if (Buffer.byteLength(json, "utf8") > 128 * 1024)
                throw new Error("Private response refused.");
              writeJson(response, 200, { json });
            },
            (reason) => {
              // Stop only this refused request after the fixed response is
              // handed to the socket. Slow unread bodies never keep a lane.
              response.setHeader("connection", "close");
              response.once("finish", () => request.destroy());
              writeJson(response, reason === "busy" ? 503 : 403, {
                error: "MCP App operation is unavailable.",
              });
            },
          );
          return;
        }
        if (url.pathname === VISUALIZATION_SESSION_DAEMON_PATH && method === "POST") {
          // This private control route bypasses diagnostic/command journals.
          if (!hasCapability(request, "rpc")) {
            writeJson(response, 401, { error: "unauthorized" });
            return;
          }
          await runPrivateVisualizationDaemonRequest(
            request,
            response,
            1024,
            async (body) => {
              const input = decodeVisualizationAuthorization(body);
              if (retirementReserved) throw new Error("Private operation unavailable.");
              writeJson(
                response,
                200,
                await dispatchVisualizationSessionAuthorization(input.token),
              );
            },
            (reason) => {
              response.setHeader("connection", "close");
              response.once("finish", () => request.destroy());
              writeJson(response, reason === "busy" ? 503 : 403, {
                error: "Visualization session is unavailable.",
              });
            },
          );
          return;
        }
        if (url.pathname === MANAGEMENT_SESSION_DAEMON_PATH && method === "POST") {
          // Capability verification is ephemeral control traffic. It must not
          // enter the command ledger, event journal, or request diagnostics.
          if (!hasCapability(request, "rpc")) {
            writeJson(response, 401, { error: "unauthorized" });
            return;
          }
          try {
            const input = decodeManagementSessionAuthorization(await readJsonBody(request));
            if (retirementReserved) throw new Error("Private operation unavailable.");
            const authority = await dispatchManagementSessionAuthorization(input.token);
            writeJson(response, 200, authority);
          } catch {
            writeJson(response, 403, { error: "Cafe management session is unavailable." });
          }
          return;
        }
        if (url.pathname === SCHEDULING_SESSION_DAEMON_PATH && method === "POST") {
          // Capability verification is ephemeral control traffic. It must not
          // enter the command ledger, event journal, or request diagnostics.
          if (!hasCapability(request, "rpc")) {
            writeJson(response, 401, { error: "unauthorized" });
            return;
          }
          try {
            const input = decodeSchedulingSessionAuthorization(await readJsonBody(request));
            if (retirementReserved) throw new Error("Private operation unavailable.");
            const authority = await dispatchSchedulingSessionAuthorization(input.token);
            writeJson(response, 200, authority);
          } catch {
            writeJson(response, 403, { error: "Scheduling session is unavailable." });
          }
          return;
        }
        if (url.pathname === PROVIDER_DAEMON_LIVENESS_PATH && method === "GET") {
          if (!hasCapability(request, "health")) {
            writeJson(response, 401, { error: "unauthorized" });
            return;
          }

          // This route is the desktop watchdog's process-liveness boundary.
          // Never add adapter, SQLite, journal, supervisor, or projection reads
          // here: a diagnostics query that stalls under long-running provider
          // load must not convince the watchdog that a live daemon died.
          writeJson(response, 200, {
            ok: true,
            mode,
            ...(options.daemonId !== undefined ? { daemonId: options.daemonId } : {}),
            ...(drainIdentityAvailable || drainingReserved ? { draining: drainingReserved } : {}),
            ...profileIdentity,
            protocolVersion: options.protocolVersion,
            pid: process.pid,
            ppid: process.ppid,
            version: options.version,
            ...(profileIdentity.dataProfile === "debug" && SOURCE_REVISION
              ? { sourceRevision: SOURCE_REVISION }
              : {}),
            ...(runtimeBuildId !== undefined ? { runtimeBuildId } : {}),
            startedAt,
            transport,
            ...processIdentity,
          });
          return;
        }

        if (url.pathname === PROVIDER_DAEMON_STARTUP_READINESS_PATH && method === "GET") {
          if (!hasCapability(request, "health")) {
            writeJson(response, 401, { error: "unauthorized" });
            return;
          }
          if (retirementReserved || drainingReserved) {
            writeJson(response, 503, { error: "Provider daemon is retiring." });
            return;
          }
          if (journalWriteState !== "ready") {
            writeJson(response, 503, {
              error: "provider-journal-unavailable",
              state: journalWriteState,
            });
            return;
          }

          // Startup needs this exact authenticated child's captured identity
          // and a usable durable event lane. Rich health remains a separate
          // diagnostic operation: provider/session/history/inventory queries
          // must never make a ready child fail its ordinary startup deadline.
          // No await separates these live state checks from the finite reply.
          writeJson(response, 200, {
            readinessProtocol: 1,
            ok: true,
            journalState: "ready",
            mode,
            ...(options.daemonId !== undefined ? { daemonId: options.daemonId } : {}),
            ...profileIdentity,
            ...(options.protocolVersion === undefined
              ? {}
              : { protocolVersion: options.protocolVersion }),
            pid: process.pid,
            ppid: process.ppid,
            version: options.version,
            ...(runtimeBuildId !== undefined ? { runtimeBuildId } : {}),
            startedAt,
            transport,
            ...processIdentity,
          } satisfies ProviderDaemonStartupReadiness);
          return;
        }

        if (url.pathname === PROVIDER_DAEMON_HEALTH_PATH && method === "GET") {
          if (!hasCapability(request, "health")) {
            writeJson(response, 401, { error: "unauthorized" });
            return;
          }
          if (journalWriteState !== "ready") {
            writeJson(response, 503, {
              error: "provider-journal-unavailable",
              state: journalWriteState,
            });
            return;
          }
          const health = await runProviderEffect(
            Effect.gen(function* () {
              const [sessions, inventorySnapshot] = yield* Effect.all([
                (providerService.listAllLiveSessions ?? providerService.listSessions)(),
                runtimeInventory.snapshot,
              ]);
              const journalSnapshot = yield* journal.snapshot;
              const recentEventRecords = yield* journal.replayAfter(
                Math.max(
                  0,
                  journalSnapshot.eventCursor - PROVIDER_DAEMON_HEALTH_EVENT_DIAGNOSTICS_WINDOW,
                ),
              );
              const commandSnapshot = yield* commandLedger.snapshot;
              const supervisorSnapshot = yield* supervisorRegistry.snapshot;
              return {
                ok: true,
                mode,
                ...(options.daemonId !== undefined ? { daemonId: options.daemonId } : {}),
                ...(drainIdentityAvailable || drainingReserved
                  ? { draining: drainingReserved }
                  : {}),
                ...profileIdentity,
                protocolVersion: options.protocolVersion,
                pid: process.pid,
                ppid: process.ppid,
                version: options.version,
                ...(profileIdentity.dataProfile === "debug" && SOURCE_REVISION
                  ? { sourceRevision: SOURCE_REVISION }
                  : {}),
                ...(runtimeBuildId !== undefined ? { runtimeBuildId } : {}),
                ...(retirementIdentityAvailable &&
                !retirementReserved &&
                inventorySnapshot.upstreamSupervisor === undefined
                  ? { retirementProtocol: 1 }
                  : {}),
                ...(drainIdentityAvailable &&
                !retirementReserved &&
                inventorySnapshot.upstreamSupervisor === undefined
                  ? { drainProtocol: 1 }
                  : {}),
                startedAt,
                ...processIdentity,
                activeSessionCount: sessions.length,
                configuredInstanceCount: inventorySnapshot.configuredInstanceCount,
                ...(inventorySnapshot.providerQualification === undefined
                  ? {}
                  : { providerQualification: inventorySnapshot.providerQualification }),
                eventCursor: journalSnapshot.eventCursor,
                transport,
                activeStreamCount,
                retainedEventCount: journalSnapshot.retainedEventCount,
                oldestEventCursor: journalSnapshot.oldestCursor,
                newestEventCursor: journalSnapshot.newestCursor,
                leaseCount: leases.size,
                commandCount: commandSnapshot.commandCount,
                completedCommandCount: commandSnapshot.completedCommandCount,
                failedCommandCount: commandSnapshot.failedCommandCount,
                runningCommandCount: commandSnapshot.runningCommandCount,
                recentCompletedCommands: commandSnapshot.recentCompletedCommands,
                recentRunningCommands: commandSnapshot.recentRunningCommands,
                recentFailedCommands: commandSnapshot.recentFailedCommands,
                persistence: {
                  sqliteBusyTimeoutMs: SQLITE_BUSY_TIMEOUT_MS,
                },
                rpc: {
                  totalRpcCount: rpcMetrics.totalRpcCount,
                  mutatingRpcCount: rpcMetrics.mutatingRpcCount,
                  failedRpcCount: rpcMetrics.failedRpcCount,
                  totalRpcDurationMs: roundMs(rpcMetrics.totalRpcDurationMs),
                  maxRpcDurationMs: roundMs(rpcMetrics.maxRpcDurationMs),
                  ...(rpcMetrics.totalRpcCount === 0
                    ? {}
                    : {
                        meanRpcDurationMs: roundMs(
                          rpcMetrics.totalRpcDurationMs / rpcMetrics.totalRpcCount,
                        ),
                      }),
                  ...(rpcMetrics.lastRpcMethod === null
                    ? {}
                    : { lastRpcMethod: rpcMetrics.lastRpcMethod }),
                  ...(rpcMetrics.lastRpcAt === null ? {} : { lastRpcAt: rpcMetrics.lastRpcAt }),
                  ...(rpcMetrics.lastRpcDurationMs === null
                    ? {}
                    : { lastRpcDurationMs: roundMs(rpcMetrics.lastRpcDurationMs) }),
                  ...(rpcMetrics.recentFailures.length === 0
                    ? {}
                    : { recentFailures: rpcMetrics.recentFailures.slice(-10) }),
                },
                runtimeEvents: buildRuntimeEventDiagnostics(recentEventRecords),
                supervisor: {
                  sessionCount: supervisorSnapshot.sessionCount,
                  runningSessionCount: supervisorSnapshot.runningSessionCount,
                  transferringSessionCount: supervisorSnapshot.transferringSessionCount,
                  detachedSessionCount: supervisorSnapshot.detachedSessionCount,
                  stoppedSessionCount: supervisorSnapshot.stoppedSessionCount,
                  errorSessionCount: supervisorSnapshot.errorSessionCount,
                  maxRawByteCursor: supervisorSnapshot.maxRawByteCursor,
                  maxParserCursor: supervisorSnapshot.maxParserCursor,
                },
                ...(inventorySnapshot.upstreamSupervisor !== undefined
                  ? { upstreamSupervisor: inventorySnapshot.upstreamSupervisor }
                  : {}),
                ...(options.supervisorProcess !== undefined
                  ? { supervisorProcess: options.supervisorProcess }
                  : {}),
                processDiagnostics: readProviderDaemonProcessDiagnosticsSnapshot(),
                pipelineDiagnostics: snapshotProviderPipelineDiagnostics(),
              } as const;
            }),
          );
          writeJson(response, 200, health);
          return;
        }

        if (url.pathname === PROVIDER_DAEMON_LEASES_PATH && method === "POST") {
          if (!hasCapability(request, "lease")) {
            writeJson(response, 401, { error: "unauthorized" });
            return;
          }
          const rawBody = await readJsonBody(request);
          if (retirementReserved) {
            writeJson(response, 503, { error: "Provider daemon is retiring." });
            return;
          }
          const envelope: ProviderDaemonLeaseResponse | ProviderDaemonRpcEnvelope =
            await runProviderEffect(
              decodeLeaseRequest(rawBody).pipe(
                Effect.flatMap((leaseRequest) =>
                  Effect.gen(function* () {
                    const token = makeDaemonToken();
                    const leaseId = makeLeaseId();
                    const issuedAt = DateTime.formatIso(yield* DateTime.now);
                    if (retirementReserved)
                      return yield* Effect.fail(
                        new ProviderValidationError({
                          operation: "createLease",
                          issue: "Provider daemon is retiring.",
                        }),
                      );
                    leases.set(token, {
                      leaseId,
                      token,
                      clientKind: leaseRequest.clientKind,
                      capabilities: new Set(leaseRequest.capabilities),
                      issuedAt,
                      bootstrap: false,
                    });
                    return {
                      leaseId,
                      token,
                      capabilities: leaseRequest.capabilities,
                      issuedAt,
                    } satisfies ProviderDaemonLeaseResponse;
                  }),
                ),
                Effect.catch((error) => Effect.succeed(toRpcError(error))),
              ),
            );
          writeJson(response, "ok" in envelope && envelope.ok === false ? 400 : 200, envelope);
          return;
        }

        if (url.pathname === PROVIDER_DAEMON_EVENTS_PATH && method === "GET") {
          if (!hasCapability(request, "events")) {
            writeJson(response, 401, { error: "unauthorized" });
            return;
          }
          activeStreamCount += 1;
          pendingStreamHandlers += 1;
          setProviderDaemonStreamDiagnostics({ activeStreamCount });
          void handleProviderDaemonEventStream(
            request,
            response,
            journal,
            parseAfterCursor(url.searchParams.get("after")),
            runProviderEffect,
            () => {
              activeStreamCount = Math.max(0, activeStreamCount - 1);
              setProviderDaemonStreamDiagnostics({ activeStreamCount });
            },
            (syncedCursor) => {
              if (drainingReserved) {
                hasSyncedEventStreamSinceDrain = true;
                highestDeliveredCursorSinceDrain = Math.max(
                  highestDeliveredCursorSinceDrain,
                  syncedCursor,
                );
              }
            },
          ).finally(() => {
            pendingStreamHandlers -= 1;
          });
          return;
        }

        if (url.pathname === PROVIDER_DAEMON_RPC_PATH && method === "POST") {
          if (!hasCapability(request, "rpc")) {
            writeJson(response, 401, { error: "unauthorized" });
            return;
          }
          // Parsing errors can quote raw JSON. At this point no trustworthy
          // method is available, so never reflect a malformed RPC body into
          // diagnostics or response text, even before private-method routing.
          let rawBody: unknown;
          try {
            rawBody = await readJsonBody(request);
          } catch {
            writeJson(response, 400, {
              ok: false,
              error: {
                tag: "ProviderValidationError",
                message: "Provider request is unavailable or invalid.",
              },
            });
            return;
          }
          if (retirementReserved) {
            writeJson(response, 503, { error: "Provider daemon is retiring." });
            return;
          }
          const rpcStartedAtMs = performance.now();
          const privateInteractionRequest =
            rawBody !== null &&
            typeof rawBody === "object" &&
            ((rawBody as { method?: unknown }).method === "manageMcp" ||
              (rawBody as { method?: unknown }).method === "computerUse" ||
              (rawBody as { method?: unknown }).method === "respondToInteraction" ||
              (rawBody as { method?: unknown }).method === "resolveInteractionUrl");
          // Detect private payloads before schema decoding: malformed values
          // and unknown methods must never echo a token or original prompt in
          // validation errors, diagnostics or durable command receipts.
          const privateRecoveryRequest = (() => {
            if (rawBody === null || typeof rawBody !== "object" || Array.isArray(rawBody))
              return false;
            const body = rawBody as Record<string, unknown>;
            if (
              body["method"] === "prepareFailedRootRecovery" ||
              body["method"] === "readFailedRootRecovery" ||
              body["method"] === "cancelFailedRootRecovery"
            )
              return true;
            // Only reserve protocol fields at their actual envelope/payload
            // positions. Declared opaque user options and resume cursors may
            // legitimately contain the same words at arbitrary depth.
            const reserved = [
              "preparedFailedRootRecovery",
              "continuationToken",
              "requestCommitment",
              "preparationSequence",
              "attemptId",
              "permit",
            ];
            const payload = body["payload"];
            return (
              reserved.some((key) => Object.hasOwn(body, key)) ||
              (payload !== null &&
                typeof payload === "object" &&
                !Array.isArray(payload) &&
                reserved.some((key) => Object.hasOwn(payload, key)))
            );
          })();
          const privateRecoveryError: ProviderDaemonRpcEnvelope = {
            ok: false,
            error: {
              tag: "ProviderPrivateRecoveryUnavailable",
              message: "Private recovery is unavailable or uncertain.",
            },
          };
          let rpcMethod: ProviderDaemonRpcRequestValue["method"] | null = null;
          let rpcCommandId: string | undefined;
          let envelope: ProviderDaemonRpcEnvelope;
          try {
            envelope = await runProviderEffect(
              decodeRpcRequest(rawBody).pipe(
                // No decoder error may reflect received input, even if a
                // future private shape is disguised as an ordinary method.
                Effect.map((rpcRequest) => ({ valid: true as const, rpcRequest })),
                Effect.catch(() => Effect.succeed({ valid: false as const })),
                Effect.flatMap((decoded) =>
                  Effect.gen(function* () {
                    if (!decoded.valid)
                      return {
                        ok: false as const,
                        error: {
                          tag: "ProviderValidationError",
                          message: "Provider request is unavailable or invalid.",
                        },
                      };
                    const rpcRequest = decoded.rpcRequest;
                    if (retirementReserved)
                      return {
                        ok: false as const,
                        error: {
                          tag: "ProviderValidationError",
                          message: "Provider daemon is retiring.",
                        },
                      };
                    rpcMethod = rpcRequest.method;
                    rpcCommandId = privateRecoveryRequest
                      ? undefined
                      : requestCommandId(rpcRequest);
                    if (
                      privateRecoveryRequest &&
                      rpcRequest.method !== "prepareFailedRootRecovery" &&
                      rpcRequest.method !== "readFailedRootRecovery" &&
                      rpcRequest.method !== "cancelFailedRootRecovery" &&
                      !(
                        rpcRequest.method === "sendTurn" &&
                        rpcRequest.payload.preparedFailedRootRecovery !== undefined
                      )
                    )
                      return privateRecoveryError;
                    return yield* Effect.acquireUseRelease(
                      Effect.sync(() => {
                        runningRpcCount += 1;
                      }),
                      () =>
                        commandLedger.runOnce(
                          rpcRequest,
                          Effect.gen(function* () {
                            if (retirementReserved) {
                              return yield* Effect.fail(
                                new ProviderValidationError({
                                  operation: "providerDaemonRpc",
                                  issue: "Provider daemon is retiring.",
                                }),
                              );
                            }
                            if (drainingReserved) {
                              if (
                                rpcRequest.method === "forkSession" ||
                                rpcRequest.method === "loginProvider"
                              ) {
                                return yield* Effect.fail(
                                  new ProviderValidationError({
                                    operation: "providerDaemonRpc",
                                    issue:
                                      "Provider daemon is draining; start new sessions on the primary daemon.",
                                  }),
                                );
                              }
                              if (rpcRequest.method === "startSession") {
                                const activeSessions = yield* providerService.listSessions();
                                if (
                                  !activeSessions.some(
                                    (session) => session.threadId === rpcRequest.payload.threadId,
                                  )
                                ) {
                                  return yield* Effect.fail(
                                    new ProviderValidationError({
                                      operation: "providerDaemonRpc",
                                      issue:
                                        "Provider daemon is draining; start new sessions on the primary daemon.",
                                    }),
                                  );
                                }
                              }
                            }
                            return yield* executeRpcRequest(
                              providerService,
                              rpcRequest,
                              purgeThread,
                            );
                          }).pipe(
                            Effect.map((value): ProviderDaemonRpcEnvelope => ({
                              ok: true,
                              value: value === undefined ? null : value,
                            })),
                            Effect.catch((error) =>
                              Effect.succeed(
                                privateRecoveryRequest
                                  ? privateRecoveryError
                                  : toRpcError(error, rpcRequest),
                              ),
                            ),
                          ),
                        ),
                      () =>
                        Effect.sync(() => {
                          runningRpcCount = Math.max(0, runningRpcCount - 1);
                        }),
                    );
                  }),
                ),
                Effect.catch((error) =>
                  Effect.succeed(privateRecoveryRequest ? privateRecoveryError : toRpcError(error)),
                ),
              ),
            );
          } catch (error) {
            envelope = privateRecoveryRequest ? privateRecoveryError : toRpcError(error);
          }
          if (privateRecoveryRequest && !envelope.ok) envelope = privateRecoveryError;
          // Schema decoders and unexpected adapter defects can echo input.
          // Redact before metrics/logs, including failures before method decode.
          if (privateInteractionRequest && !envelope.ok)
            envelope = {
              ok: false,
              error: {
                tag: "ProviderValidationError",
                message: "Private interaction is unavailable or invalid.",
              },
            };
          const rpcDurationMs = roundMs(performance.now() - rpcStartedAtMs);
          const rpcCompletedAt = await runProviderEffect(
            DateTime.now.pipe(Effect.map(DateTime.formatIso)),
          );
          rpcMetrics.totalRpcCount += 1;
          rpcMetrics.totalRpcDurationMs += rpcDurationMs;
          rpcMetrics.maxRpcDurationMs = Math.max(rpcMetrics.maxRpcDurationMs, rpcDurationMs);
          rpcMetrics.lastRpcMethod = rpcMethod;
          rpcMetrics.lastRpcAt = rpcCompletedAt;
          rpcMetrics.lastRpcDurationMs = rpcDurationMs;
          if (rpcMethod !== null && commandLedger.isMutating(rpcMethod)) {
            rpcMetrics.mutatingRpcCount += 1;
          }
          if (!envelope.ok) {
            rpcMetrics.failedRpcCount += 1;
            appendRecentRpcFailure({
              failedAt: rpcCompletedAt,
              ...(rpcMethod === null ? {} : { method: rpcMethod }),
              ...(rpcCommandId === undefined ? {} : { commandId: rpcCommandId }),
              durationMs: rpcDurationMs,
              tag: envelope.error.tag,
              message: envelope.error.message,
              ...(envelope.error.sessionReconfigurationRefusal !== undefined
                ? { sessionReconfigurationRefusal: envelope.error.sessionReconfigurationRefusal }
                : {}),
              ...(envelope.error.failedRootRetirementRefusal !== undefined
                ? { failedRootRetirementRefusal: envelope.error.failedRootRetirementRefusal }
                : {}),
              ...(envelope.error.diagnostics === undefined
                ? {}
                : { diagnostics: envelope.error.diagnostics }),
            });
            await runProviderEffect(
              Effect.logError("provider daemon rpc failed", {
                mode,
                method: rpcMethod,
                commandId: rpcCommandId,
                durationMs: rpcDurationMs,
                error: envelope.error,
              }),
            );
          }
          writeJson(response, envelope.ok ? 200 : 400, envelope);
          return;
        }

        if (url.pathname === PROVIDER_DAEMON_RPC_PATH) {
          response.writeHead(405, {
            allow: "POST",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
          response.end();
          return;
        }

        writeText(response, 404, "not found\n");
      })().catch((error) => {
        const envelope = toRpcError(error);
        void runProviderEffect(
          Effect.logError("provider daemon http request failed", {
            mode,
            method,
            path: url.pathname,
            error: envelope.error,
          }),
        ).catch(() => undefined);
        writeJson(response, 500, envelope);
      });
    });

    yield* Effect.tryPromise({
      try: () =>
        new Promise<void>((resolve, reject) => {
          const onError = (error: Error) => {
            server.off("listening", onListening);
            reject(error);
          };
          const onListening = () => {
            server.off("error", onError);
            resolve();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          if (transport === "ipc" && options.socketPath !== undefined) {
            server.listen(options.socketPath);
          } else {
            server.listen(port, host);
          }
        }),
      catch: (cause) => new ProviderDaemonListenError({ cause }),
    }).pipe(
      Effect.catch((error) =>
        Effect.die(
          error instanceof Error
            ? error
            : new Error(`Provider daemon failed to listen: ${String(error)}`),
        ),
      ),
    );

    yield* Effect.addFinalizer(() =>
      closeHttpServer(server, retirementAcknowledged).pipe(
        Effect.andThen(
          transport === "ipc" && options.socketPath !== undefined
            ? Effect.tryPromise({
                try: () => fs.rm(options.socketPath as string, { force: true }),
                catch: () => undefined,
              }).pipe(Effect.ignore)
            : Effect.void,
        ),
      ),
    );
    const journalSnapshot = yield* journal.snapshot;
    const listeningAddress = server.address();
    const listeningPort =
      transport === "tcp" && typeof listeningAddress === "object" && listeningAddress !== null
        ? listeningAddress.port
        : port;

    return {
      mode,
      transport,
      host: transport === "tcp" ? host : null,
      port: transport === "tcp" ? listeningPort : null,
      socketPath: transport === "ipc" ? (options.socketPath ?? null) : null,
      startedAt,
      pid: process.pid,
      eventCursor: journalSnapshot.eventCursor,
      retainedEventCount: journalSnapshot.retainedEventCount,
    };
  });

export const runProviderDaemonServerForever = (
  options: ProviderDaemonServerOptions,
  identityDependencies: ProviderDaemonProcessIdentityDependencies = {},
): Effect.Effect<
  void,
  never,
  | Scope.Scope
  | ProviderService
  | ProviderRuntimeInventory
  | ServerSettingsService
  | ProviderSupervisorRegistry
  | SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    const retirement = yield* Deferred.make<Effect.Effect<void>>();
    const snapshot = yield* runProviderDaemonServerInternal(
      options,
      identityDependencies,
      (afterClose) => {
        Deferred.doneUnsafe(retirement, Effect.succeed(afterClose));
      },
    );
    yield* Effect.logInfo("provider daemon listening", {
      mode: snapshot.mode,
      transport: snapshot.transport,
      host: snapshot.host,
      port: snapshot.port,
      socketPath: snapshot.socketPath,
      pid: snapshot.pid,
    });
    // A crash, interruption or failed finalizer cannot grant permission to
    // maintain this journal. Only successful scope closure returns the proof.
    return yield* Deferred.await(retirement);
  }).pipe(Effect.scoped, Effect.flatten);
