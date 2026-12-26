import * as Equal from "effect/Equal";
import { ProviderCompactThreadInput } from "@cafecode/contracts";
import { sameForkWorkspace } from "../sameForkWorkspace.ts";
/**
 * ProviderServiceLive - Cross-provider orchestration layer.
 *
 * Routes validated transport/API calls to provider adapters through
 * `ProviderAdapterRegistry` and `ProviderSessionDirectory`, and exposes a
 * unified provider event stream for subscribers.
 *
 * It does not implement provider protocol details (adapter concern).
 *
 * @module ProviderServiceLive
 */
import {
  EventId,
  MessageId,
  ModelSelection,
  MaxConcurrentSubagents,
  CodexContextWindowOverride,
  NonNegativeInt,
  ThreadId,
  ProviderInterruptTurnInput,
  ProviderRespondToRequestInput,
  ProviderRespondToUserInputInput,
  ProviderRespondToInteractionInput,
  ProviderResolveInteractionUrlInput,
  ProviderSessionForkDiscardInput,
  ProviderSessionForkInput,
  ProviderSessionForkResult,
  ProviderSnoozeUserInputInput,
  ProviderSendTurnInput,
  ProviderPrepareFailedRootRecoveryInput,
  ProviderReadFailedRootRecoveryInput,
  ProviderInteractionMode,
  ProviderSessionStartInput,
  ProviderPrepareConversationRollbackInput,
  ProviderConversationRewindIdentity,
  ProviderFinishConversationRollbackInput,
  ProviderThreadGoalClearInput,
  ProviderThreadGoalGetInput,
  ProviderThreadGoalSetInput,
  PROVIDER_THREAD_GOAL_MAX_OBJECTIVE_CODE_POINTS,
  ServerProviderRuntimeRestartInput,
  ProviderSteerTurnInput,
  ProviderTaskControlInput,
  ProviderStopSessionInput,
  ProviderReapIdleCodexSessionInput,
  ProviderReapIdleSessionInput,
  TurnId,
  type ProviderSessionRuntimeStatus,
  type ProviderInstanceId,
  ProviderDriverKind,
  OrchestrationThreadTurnSubagentDetailBody,
  ThreadTurnSubagentId,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderPolicyContinuationSession,
} from "@cafecode/contracts";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { modelAcceptsImages, UNSUPPORTED_MODEL_IMAGES_MESSAGE } from "@cafecode/shared/model";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  increment,
  providerMetricAttributes,
  providerRuntimeEventsTotal,
  providerSessionsTotal,
  providerTurnDuration,
  providerTurnsTotal,
  providerTurnMetricAttributes,
  withMetrics,
} from "../../observability/Metrics.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterValidationError,
  ProviderAdapterRewindOutcomeUnknownError,
  ProviderSessionDirectoryPersistenceError,
  isProviderRewindOutcomeUnknown,
  type ProviderAdapterError,
  ProviderValidationError,
  makeProviderSubagentDetailReadError,
} from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import { ProviderAdapterRegistry } from "../Services/ProviderAdapterRegistry.ts";
import { ProviderRegistry } from "../Services/ProviderRegistry.ts";
import { ProviderService, type ProviderServiceShape } from "../Services/ProviderService.ts";
import {
  makeProviderRuntimeOwnerPayload,
  PROVIDER_RUNTIME_OWNER_HEARTBEAT_INTERVAL_MS,
  PROVIDER_RUNTIME_OWNERSHIP_LOST_REASON,
  type ProviderRuntimeOwnerEvidence,
} from "../providerRuntimeOwnerEvidence.ts";
import { getCodexRootTurnCompletion } from "../codexRootTurnCompletion.ts";
import { matchesScheduledSteer } from "../../scheduledFollowups/steering.ts";
import { projectProviderEventForOperationalLog } from "../providerUserInputLogProjection.ts";
import { matchesSubagentPolicySession } from "../subagentPolicyContinuation.ts";
import {
  isPersistedBindingContinuationMismatch,
  pluginAccountReused,
  PROVIDER_CONTINUATION_KEY_REVISION,
} from "../providerContinuation.ts";
import { normalizeClaudeSubagentHistoryRoot } from "../claudeSubagentHistoryRoot.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBinding,
} from "../Services/ProviderSessionDirectory.ts";
import { type EventNdjsonLogger } from "./EventNdjsonLogger.ts";
import { ProviderEventLoggers } from "./ProviderEventLoggers.ts";
import {
  isPendingConversationRewind,
  type ConversationRewindError,
} from "../../persistence/Services/ConversationRewinds.ts";

const encodeProviderJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const isModelSelection = Schema.is(ModelSelection);
const isProviderInteractionMode = Schema.is(ProviderInteractionMode);
const isTurnId = Schema.is(TurnId);
const isProviderAdapterProcessError = Schema.is(ProviderAdapterProcessError);
const isProviderAdapterValidationError = Schema.is(ProviderAdapterValidationError);
const rewindPersistenceError = (cause: unknown) =>
  new ProviderSessionDirectoryPersistenceError({
    operation: "ProviderService.conversationRewind",
    detail: "Conversation rewind recovery state could not be read.",
    cause,
  });
const rewindRefused = () =>
  new ProviderValidationError({
    operation: "ProviderService.conversationRewind",
    issue:
      "The checkpoint or provider generation changed, or safe conversation rewind is unavailable. No successful revert was published.",
  });
const rewindUnknown = () => new ProviderAdapterRewindOutcomeUnknownError({});
const decodePrivateInteractionResponse = Schema.decodeUnknownEffect(
  ProviderRespondToInteractionInput,
);
const privateInteractionFailure = () =>
  new ProviderValidationError({
    operation: "ProviderService.interaction",
    issue: "Interaction is unavailable or its response is invalid.",
  });
function canonicalInteractionResponse(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalInteractionResponse);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonicalInteractionResponse(item)]),
    );
  return value;
}
// Codex historically rejected missing native threads with "no rollout found".
// As of rust-v0.149.1, thread-store can instead reject the same stale cursor
// while resolving its persisted JSONL path. Both errors prove that this known
// resume cursor is unusable; they do not justify retrying unrelated process
// failures. The caller additionally requires a persisted cursor and retries
// exactly once without it, preserving a bounded and fail-closed recovery path.
const CODEX_REJECTED_RESUME_CURSOR_PATTERN =
  /\b(?:no rollout found for thread id|failed to resolve rollout path)\b/i;
const CLAUDE_REJECTED_RESUME_CURSOR_PATTERN =
  /\b(?:no conversation found with session id|no message found with message\.uuid|invalid resume|resume session .*not found|conversation .*not found)\b/i;
const CLAUDE_PROCESS_EXITED_PATTERN = /\bClaude Code process exited with code\b/i;
const CODEX_OVERSIZED_RESUME_RESPONSE_ERROR_TAG = "CodexAppServerIncomingMessageTooLargeError";
const MAX_NESTED_ERROR_TAG_DEPTH = 8;

/**
 * Hook for tests that want to override the canonical event logger pulled
 * from `ProviderEventLoggers`. Production wiring leaves this undefined and
 * reads the logger off the tag.
 */
export interface ProviderServiceLiveOptions {
  readonly canonicalEventLogger?: EventNdjsonLogger;
}

const ProviderRollbackConversationInput = Schema.Struct({
  threadId: ThreadId,
  numTurns: NonNegativeInt,
});

const ProviderReadThreadInput = Schema.Struct({
  threadId: ThreadId,
});

const ProviderReadSubagentDetailInput = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  subagentId: ThreadTurnSubagentId,
  historyId: Schema.optional(ThreadTurnSubagentId),
});

const ProviderRuntimeRestartInput = ServerProviderRuntimeRestartInput;
const ProviderForkSessionInput = ProviderSessionForkInput;
const ProviderDiscardSessionForkInput = ProviderSessionForkDiscardInput;
const PROVIDER_ADAPTER_EVENT_STREAM_RESTART_DELAY = Duration.millis(500);
// Inventory is process-local for supported adapters. Bound unexpected adapter
// stalls so one instance cannot park the owner repair loop indefinitely.
const PROVIDER_ORPHAN_INVENTORY_TIMEOUT = Duration.seconds(5);
const PROVIDER_SUBAGENT_HISTORY_CURSOR_MAX_UTF8_BYTES = 64 * 1024;
const PROVIDER_SUBAGENT_HISTORY_CWD_MAX_CODE_UNITS = 32 * 1024;
const THREAD_LIFECYCLE_LOCK_STRIPE_COUNT = 256;

/**
 * Freeze a finite JSON-only copy before the provider root scope is retained
 * beyond the mutable live session. This prevents adapter-owned prototypes,
 * accessors, or an adversarially large cursor from entering the durable
 * history-binding table.
 */
function freezeSubagentHistoryResumeCursor(value: unknown | null | undefined): unknown | null {
  if (value === null || value === undefined) return null;
  try {
    const encoded = JSON.stringify(value);
    if (
      encoded === undefined ||
      new TextEncoder().encode(encoded).byteLength > PROVIDER_SUBAGENT_HISTORY_CURSOR_MAX_UTF8_BYTES
    ) {
      return null;
    }
    return JSON.parse(encoded) as unknown;
  } catch {
    return null;
  }
}

function boundedSubagentHistoryCwd(value: string | undefined): string | null {
  return value !== undefined &&
    value.length <= PROVIDER_SUBAGENT_HISTORY_CWD_MAX_CODE_UNITS &&
    !value.includes("\0")
    ? value
    : null;
}

function toValidationError(
  operation: string,
  issue: string,
  cause?: unknown,
): ProviderValidationError {
  return new ProviderValidationError({
    operation,
    issue,
    ...(cause !== undefined ? { cause } : {}),
  });
}

const decodeInputOrValidationError = <S extends Schema.Top>(input: {
  readonly operation: string;
  readonly schema: S;
  readonly payload: unknown;
}) => {
  const decodeProviderRequestInput = Schema.decodeUnknownEffect(input.schema);
  return decodeProviderRequestInput(input.payload).pipe(
    Effect.mapError(
      (schemaError) =>
        new ProviderValidationError({
          operation: input.operation,
          issue: SchemaIssue.makeFormatterDefault()(schemaError.issue),
          cause: schemaError,
        }),
    ),
  );
};

const decodePrivateInputOrValidationError = <S extends Schema.Top>(input: {
  readonly operation: string;
  readonly schema: S;
  readonly payload: unknown;
}) =>
  Effect.suspend(() => Schema.decodeUnknownEffect(input.schema)(input.payload)).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(
            Cause.map(
              cause,
              () =>
                new ProviderValidationError({
                  operation: input.operation,
                  issue: "The private Codex recovery request is invalid.",
                }),
            ),
          )
        : Effect.fail(
            new ProviderValidationError({
              operation: input.operation,
              // Schema issue formatters retain offending private values and
              // accessor defects can retain arbitrary caller data. Neither may
              // cross this local private boundary as a message or nested cause.
              issue: "The private Codex recovery request is invalid.",
            }),
          ),
    ),
  );

const hasPrivatePreparedSend = (input: unknown): boolean => {
  try {
    return input !== null && typeof input === "object" && "preparedFailedRootRecovery" in input;
  } catch {
    // A proxy which prevents field inspection is rejected through the opaque
    // private decoder; it must not escape into the ordinary schema formatter.
    return true;
  }
};

const decodeProviderSubagentDetailBody = Schema.decodeUnknownEffect(
  OrchestrationThreadTurnSubagentDetailBody,
);

/**
 * Decode provider-owned detail through the public schema and then construct a
 * fresh field-by-field value. The second step is intentional even though
 * Effect Schema currently reconstructs structs: it keeps this security
 * boundary independent of decoder implementation details and ensures custom
 * prototypes, accessors, extra private fields, and `toJSON` hooks cannot cross
 * into daemon or renderer serialization.
 */
const makePublicProviderSubagentDetailBody = (input: unknown) =>
  decodeProviderSubagentDetailBody(input).pipe(
    Effect.mapError(() => makeProviderSubagentDetailReadError("provider-response-invalid")),
    Effect.catchDefect(() =>
      Effect.fail(makeProviderSubagentDetailReadError("provider-response-invalid")),
    ),
    Effect.map((detail) => ({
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
      ...(detail.historyIncomplete !== undefined
        ? { historyIncomplete: detail.historyIncomplete }
        : {}),
    })),
  );

function toRuntimeStatus(session: ProviderSession): "starting" | "running" | "stopped" | "error" {
  switch (session.status) {
    case "connecting":
      return "starting";
    case "error":
      return "error";
    case "closed":
      return "stopped";
    case "ready":
    case "running":
    default:
      return "running";
  }
}

function errorMessageChain(error: unknown): string {
  if (error instanceof Error) {
    const cause = "cause" in error ? (error as { readonly cause?: unknown }).cause : undefined;
    return cause === undefined ? error.message : `${error.message}\n${errorMessageChain(cause)}`;
  }
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    const message = typeof record.message === "string" ? record.message : String(error);
    return record.cause === undefined ? message : `${message}\n${errorMessageChain(record.cause)}`;
  }
  return String(error);
}

/**
 * Inspect only the finite tagged-error chain Cafe itself constructs.
 *
 * Provider error text is not an authority boundary: it may be localized or
 * attacker-controlled. The Codex protocol reader raises a dedicated tagged
 * error before retaining an oversized line, and the adapter wraps that error
 * without changing its `cause`. A depth and cycle bound keep this structural
 * classification safe even if a future adapter supplies a malformed cause.
 */
function hasNestedErrorTag(error: unknown, expectedTag: string): boolean {
  const visited = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < MAX_NESTED_ERROR_TAG_DEPTH; depth += 1) {
    if (typeof current !== "object" || current === null || visited.has(current)) {
      return false;
    }
    visited.add(current);
    const record = current as Readonly<Record<string, unknown>>;
    if (record._tag === expectedTag) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

function isRejectedResumeCursorError(input: {
  readonly provider: ProviderDriverKind;
  readonly error: unknown;
}): boolean {
  if (!isProviderAdapterProcessError(input.error)) {
    return false;
  }

  const message = errorMessageChain(input.error);
  if (input.provider === ProviderDriverKind.make("codex")) {
    return (
      hasNestedErrorTag(input.error, CODEX_OVERSIZED_RESUME_RESPONSE_ERROR_TAG) ||
      CODEX_REJECTED_RESUME_CURSOR_PATTERN.test(message)
    );
  }

  if (input.provider === ProviderDriverKind.make("claudeAgent")) {
    // Claude Code sometimes reports a stale resume cursor as a specific
    // "No conversation/message found" SDK error, and sometimes only as an
    // early process exit. This recovery is gated by the caller's known
    // resume-cursor attempt, so a model/auth error is retried only once and
    // still surfaces if the fresh start also fails.
    return (
      CLAUDE_REJECTED_RESUME_CURSOR_PATTERN.test(message) ||
      CLAUDE_PROCESS_EXITED_PATTERN.test(message)
    );
  }

  return false;
}

function rejectedResumeCursorRecoveryReason(provider: ProviderDriverKind): string {
  return provider === ProviderDriverKind.make("codex")
    ? "Persisted Codex resume state could not be loaded safely; starting a fresh session."
    : "Provider rejected the persisted Claude resume session; starting a fresh session.";
}

function toRuntimePayloadFromSession(
  session: ProviderSession,
  runtimeOwner: Omit<ProviderRuntimeOwnerEvidence, "runtimeOwnerHeartbeatAt">,
  runtimeOwnerHeartbeatAt: string,
  extra?: {
    readonly modelSelection?: unknown;
    readonly continuationKey?: string | undefined;
    readonly lastRuntimeEvent?: string;
    readonly lastRuntimeEventAt?: string;
  },
): Record<string, unknown> {
  return {
    cwd: session.cwd ?? null,
    additionalDirectories: session.additionalDirectories ?? [],
    model: session.model ?? null,
    activeTurnId: session.activeTurnId ?? null,
    // These providers bind their mode to the process. Keep the actual mode
    // across an exact-owner resume, including the distinction between Gemini
    // Default and a process launched with its native bypass flag.
    ...(session.provider === "gemini" || session.provider === "grok"
      ? { interactionMode: session.interactionMode ?? null }
      : {}),
    // Explicit null clears old evidence if a legacy/unqualified adapter is
    // materialized. Directory payload upserts otherwise merge partial fields.
    subagentRuntimeId: session.subagentRuntimeId ?? null,
    lastError: session.provider === "axiom" ? null : (session.lastError ?? null),
    // Null is a materialized inherited policy, not a missing field. Retain it
    // explicitly so a later reset cannot resurrect a former numeric override
    // through the directory's partial runtime-payload merge.
    ...(session.maxConcurrentSubagents !== undefined
      ? { maxConcurrentSubagents: session.maxConcurrentSubagents }
      : {}),
    ...(session.codexContextWindowOverride !== undefined
      ? { codexContextWindowOverride: session.codexContextWindowOverride }
      : {}),
    // Store only actual adapter evidence. A missing legacy field must not be
    // manufactured from persisted context intent during recovery/hydration.
    ...(session.provider === "codex" &&
    typeof session.subagentRuntimeId === "string" &&
    session.subagentRuntimeId.length > 0 &&
    session.codexAutoCompactTokenLimit !== undefined
      ? { codexAutoCompactTokenLimit: session.codexAutoCompactTokenLimit }
      : {}),
    ...(extra?.modelSelection !== undefined ? { modelSelection: extra.modelSelection } : {}),
    ...(extra?.continuationKey !== undefined
      ? {
          continuationKey: extra.continuationKey,
          continuationKeyRevision: PROVIDER_CONTINUATION_KEY_REVISION,
        }
      : {}),
    ...(extra?.lastRuntimeEvent !== undefined ? { lastRuntimeEvent: extra.lastRuntimeEvent } : {}),
    ...(extra?.lastRuntimeEventAt !== undefined
      ? { lastRuntimeEventAt: extra.lastRuntimeEventAt }
      : {}),
    ...makeProviderRuntimeOwnerPayload(runtimeOwner, runtimeOwnerHeartbeatAt),
  };
}

function readPersistedModelSelection(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): ModelSelection | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return undefined;
  }
  const raw = "modelSelection" in runtimePayload ? runtimePayload.modelSelection : undefined;
  return isModelSelection(raw) ? raw : undefined;
}

function readPersistedMaxConcurrentSubagents(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): number | null | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return undefined;
  }
  const raw =
    "maxConcurrentSubagents" in runtimePayload ? runtimePayload.maxConcurrentSubagents : undefined;
  return raw === null || Schema.is(MaxConcurrentSubagents)(raw) ? raw : undefined;
}

/** Exact-owner saved configuration; never infer a legacy number from usage. */
function readPersistedCodexContextWindowOverride(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): number | null | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload))
    return undefined;
  const raw =
    "codexContextWindowOverride" in runtimePayload
      ? runtimePayload.codexContextWindowOverride
      : undefined;
  return raw === null || Schema.is(CodexContextWindowOverride)(raw) ? raw : undefined;
}

function readPersistedCwd(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): string | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return undefined;
  }
  const rawCwd = "cwd" in runtimePayload ? runtimePayload.cwd : undefined;
  if (typeof rawCwd !== "string") return undefined;
  const trimmed = rawCwd.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readPersistedAdditionalDirectories(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): ReadonlyArray<string> | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return undefined;
  }
  const rawDirectories =
    "additionalDirectories" in runtimePayload ? runtimePayload.additionalDirectories : undefined;
  if (!Array.isArray(rawDirectories)) {
    return undefined;
  }
  const directories = rawDirectories.filter(
    (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
  );
  return directories.length > 0 ? directories : [];
}

function readPersistedForkMessageIds(payload: unknown): ReadonlyArray<MessageId> {
  const value =
    typeof payload === "object" && payload !== null
      ? Reflect.get(payload, "forkRetainedMessageIds")
      : undefined;
  if (
    !Array.isArray(value) ||
    value.length > 2000 ||
    new Set(value).size !== value.length ||
    value.some((id) => typeof id !== "string" || id.length === 0 || id.length > 1024)
  )
    return [];
  return value.map((id: string) => MessageId.make(id));
}

function readPersistedString(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
  key: string,
): string | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return undefined;
  }
  const record = runtimePayload as Record<string, unknown>;
  const raw = key in record ? record[key] : undefined;
  return typeof raw === "string" && raw.trim().length > 0 ? raw : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function runtimeStatusFromEvent(
  event: ProviderRuntimeEvent,
): ProviderSessionRuntimeStatus | undefined {
  const payload: Record<string, unknown> = isRecord(event.payload) ? event.payload : {};
  const state = typeof payload.state === "string" ? payload.state : undefined;

  switch (event.type) {
    case "session.state.changed":
      if (state === "starting") return "starting";
      if (state === "error") return "error";
      return "running";
    case "session.started":
    case "thread.started":
    case "turn.started":
      return "running";
    case "turn.completed":
      return state === "failed" ? "error" : "running";
    case "turn.aborted":
      return "running";
    case "session.exited":
      return "stopped";
    case "runtime.error":
      return "error";
    default:
      return undefined;
  }
}

function runtimeActiveTurnIdFromEvent(event: ProviderRuntimeEvent): TurnId | null | undefined {
  switch (event.type) {
    case "turn.started":
      return event.turnId ?? null;
    case "turn.completed":
    case "turn.aborted":
    case "session.exited":
      return null;
    case "runtime.error":
      return event.turnId ?? null;
    default:
      return undefined;
  }
}

function runtimeLastErrorFromEvent(event: ProviderRuntimeEvent): string | null | undefined {
  const payload: Record<string, unknown> = isRecord(event.payload) ? event.payload : {};
  switch (event.type) {
    case "session.state.changed":
      if (payload.state !== "error") return undefined;
      return typeof payload.reason === "string" && payload.reason.trim().length > 0
        ? payload.reason
        : "Provider session error";
    case "turn.completed":
      if (payload.state !== "failed") return null;
      return typeof payload.errorMessage === "string" && payload.errorMessage.trim().length > 0
        ? payload.errorMessage
        : "Turn failed";
    case "turn.aborted":
      return typeof payload.reason === "string" && payload.reason.trim().length > 0
        ? payload.reason
        : "Turn aborted";
    case "runtime.error":
      return typeof payload.message === "string" && payload.message.trim().length > 0
        ? payload.message
        : "Provider runtime error";
    case "session.exited":
      return null;
    default:
      return undefined;
  }
}

const dieOnMissingBindingInstanceId = (
  operation: string,
  payload: {
    readonly providerInstanceId?: ProviderInstanceId | undefined;
    readonly provider?: ProviderDriverKind | undefined;
  },
): ProviderInstanceId => {
  if (payload.providerInstanceId !== undefined) {
    return payload.providerInstanceId;
  }
  throw new Error(
    payload.provider
      ? `${operation}: provider instance id is required for provider '${payload.provider}'.`
      : `${operation}: provider instance id is required.`,
  );
};

const correlateRuntimeEventWithInstance = (
  source: {
    readonly instanceId: ProviderInstanceId;
    readonly provider: ProviderDriverKind;
  },
  event: ProviderRuntimeEvent,
): ProviderRuntimeEvent => {
  if (event.provider !== source.provider) {
    throw new Error(
      `ProviderService.streamEvents: provider instance '${source.instanceId}' is backed by driver '${source.provider}' but emitted driver '${event.provider}'.`,
    );
  }
  if (event.providerInstanceId !== undefined && event.providerInstanceId !== source.instanceId) {
    throw new Error(
      `ProviderService.streamEvents: provider instance '${source.instanceId}' emitted event for instance '${event.providerInstanceId}'.`,
    );
  }
  return { ...event, providerInstanceId: source.instanceId };
};

const makeProviderService = Effect.fn("makeProviderService")(function* (
  options?: ProviderServiceLiveOptions,
) {
  const eventLoggers = yield* ProviderEventLoggers;
  // Options-provided logger wins (test overrides); otherwise we take whatever
  // the `ProviderEventLoggers` tag exposes — `undefined` means "no canonical
  // log writer is attached", which downstream code already handles as a
  // no-op.
  const canonicalEventLogger = options?.canonicalEventLogger ?? eventLoggers.canonical;

  const registry = yield* ProviderAdapterRegistry;
  // Status ownership is optional for legacy/test services. When present, its
  // read-only generation barrier qualifies capabilities without starting a
  // probe, changing a session, or adopting cached backend version evidence.
  const statusRegistry = yield* Effect.serviceOption(ProviderRegistry);
  const directory = yield* ProviderSessionDirectory;
  const readRewind = (threadId: ThreadId) =>
    directory.rewinds
      ? directory.rewinds.read(threadId).pipe(Effect.mapError(rewindPersistenceError))
      : Effect.succeed(null);
  const assertNoRewind = (threadId: ThreadId, operation: string) =>
    Effect.gen(function* () {
      if (isPendingConversationRewind(yield* readRewind(threadId))) {
        return yield* new ProviderValidationError({
          operation,
          issue:
            "This conversation has a reserved checkpoint rewind. Its recovery must be resolved before starting more provider work.",
        });
      }
    });
  const runtimeEventPubSub = yield* PubSub.unbounded<ProviderRuntimeEvent>();
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const runtimeOwnerStartedAt = yield* nowIso;
  const runtimeOwner = {
    runtimeOwnerId: randomUUID(),
    runtimeOwnerPid: process.pid,
    runtimeOwnerStartedAt,
  } satisfies Omit<ProviderRuntimeOwnerEvidence, "runtimeOwnerHeartbeatAt">;
  // The detached provider daemon and one or more web/backend processes can
  // share the same provider_session_runtime table. Persisting this process
  // incarnation lets startup reconciliation distinguish a live remote owner
  // from an old `running` row left by a crashed process.
  const runtimeOwnerHeartbeatWrittenAt = new Map<ThreadId, number>();
  const runtimeOwnerHeartbeatSemaphore = yield* Semaphore.make(1);
  // Provider fork APIs allocate a fresh native identity and do not accept
  // Cafe's idempotency key. Serialize the short, user-initiated mutation so
  // two transports cannot both observe an empty target binding and create two
  // native branches before one wins the durable upsert.
  const sessionForkMutationSemaphore = yield* Semaphore.make(1);

  // Hard deletion is a permanent lifecycle boundary, not merely another
  // session status. A per-thread semaphore serializes short provider mutation
  // acknowledgements and canonical event persistence with that boundary. Once
  // retired, the thread id remains fenced for this process incarnation; Cafe
  // thread ids are immutable and are never validly reused after hard delete.
  // The durable database foreign key on provider history roots is the second,
  // cross-process fence if a stale daemon record is replayed after restart.
  const hardDeleteRetiredThreadIds = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
  // Restart tears down an entire adapter, including threads created after its
  // initial inventory. Only rewind preparation needs this additional fence:
  // ordinary starts retain their existing runtime-restart semantics. A count
  // keeps overlapping explicit restarts from releasing each other's fence.
  const runtimeRestartsInProgress = new Map<ProviderInstanceId, number>();
  // Fixed stripes bound memory even if a compromised provider emits events
  // carrying many adversarial thread ids. Hash collisions only serialize two
  // short control-plane operations; they cannot weaken the delete fence.
  const threadLifecycleSemaphores = yield* Effect.forEach(
    Array.from({ length: THREAD_LIFECYCLE_LOCK_STRIPE_COUNT }),
    () => Semaphore.make(1),
  );

  const threadLifecycleSemaphoreIndex = (threadId: ThreadId): number => {
    // FNV-1a via Math.imul keeps the index deterministic without retaining the
    // provider-controlled id in another process-lifetime map.
    let hash = 0x811c9dc5;
    const value = String(threadId);
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0) % THREAD_LIFECYCLE_LOCK_STRIPE_COUNT;
  };

  const withThreadLifecycleLocks = <A, E, R>(
    threadIds: ReadonlyArray<ThreadId>,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => {
    // Forks and instance restarts span multiple immutable Cafe thread
    // identities. Acquire the fixed lock stripes in one deterministic order
    // so overlapping operations cannot deadlock. Two distinct ids can hash
    // to the same stripe; de-duplicating indexes is therefore required rather
    // than an optimization, because a semaphore permit is not re-entrant.
    const stripeIndexes = Array.from(
      new Set(threadIds.map(threadLifecycleSemaphoreIndex)),
    ).toSorted((left, right) => left - right);
    return stripeIndexes.reduceRight<Effect.Effect<A, E, R>>((guarded, stripeIndex) => {
      const semaphore = threadLifecycleSemaphores[stripeIndex];
      // Every index was produced modulo the fixed non-zero stripe count, so a
      // missing entry is a construction defect rather than provider input.
      return semaphore === undefined
        ? Effect.die("Missing provider lifecycle lock stripe")
        : semaphore.withPermit(guarded);
    }, effect);
  };

  const withThreadLifecycleLock = <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => withThreadLifecycleLocks([threadId], effect);

  const publishRuntimeEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> =>
    Effect.succeed(event).pipe(
      Effect.tap((canonicalEvent) =>
        canonicalEventLogger && canonicalEvent.provider !== "axiom"
          ? canonicalEventLogger
              .write(projectProviderEventForOperationalLog(canonicalEvent), canonicalEvent.threadId)
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("provider.runtime.canonical-log-write-failed", {
                    provider: canonicalEvent.provider,
                    providerInstanceId: canonicalEvent.providerInstanceId,
                    threadId: canonicalEvent.threadId,
                    turnId: canonicalEvent.turnId,
                    eventId: canonicalEvent.eventId,
                    eventType: canonicalEvent.type,
                    cause: Cause.pretty(cause),
                  }),
                ),
              )
          : Effect.void,
      ),
      Effect.flatMap((canonicalEvent) => PubSub.publish(runtimeEventPubSub, canonicalEvent)),
      Effect.asVoid,
    );

  const emitRejectedResumeCursorRecoveryWarning = (input: {
    readonly provider: ProviderDriverKind;
    readonly providerInstanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
    readonly operation: string;
  }) =>
    nowIso.pipe(
      Effect.flatMap((createdAt) =>
        publishRuntimeEvent({
          type: "runtime.warning",
          eventId: EventId.make(randomUUID()),
          provider: input.provider,
          providerInstanceId: input.providerInstanceId,
          threadId: input.threadId,
          createdAt,
          payload: {
            message: "Provider resume state was stale; starting a fresh session.",
            detail: {
              operation: input.operation,
              recovery: "fresh-session-after-rejected-resume-cursor",
              reason: rejectedResumeCursorRecoveryReason(input.provider),
              willRetry: true,
            },
          },
          providerRefs: {},
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("provider.session.resume-cursor-recovery-warning-failed", {
          threadId: input.threadId,
          provider: input.provider,
          providerInstanceId: input.providerInstanceId,
          operation: input.operation,
          cause: Cause.pretty(cause),
        }),
      ),
    );

  const requireBindingInstanceId = (
    operation: string,
    payload: {
      readonly providerInstanceId?: ProviderInstanceId | undefined;
      readonly provider?: ProviderDriverKind | undefined;
    },
  ): Effect.Effect<ProviderInstanceId, ProviderValidationError> =>
    payload.providerInstanceId !== undefined
      ? Effect.succeed(payload.providerInstanceId)
      : Effect.fail(
          toValidationError(
            operation,
            payload.provider
              ? `Provider instance id is required for provider '${payload.provider}'.`
              : "Provider instance id is required.",
          ),
        );

  const upsertSessionBinding = (
    session: ProviderSession,
    threadId: ThreadId,
    extra?: {
      readonly modelSelection?: unknown;
      readonly continuationKey?: string | undefined;
      readonly lastRuntimeEvent?: string;
      readonly lastRuntimeEventAt?: string;
      readonly resumeCursor?: unknown | null;
    },
  ) =>
    Effect.gen(function* () {
      const providerInstanceId = yield* requireBindingInstanceId(
        "ProviderService.upsertSessionBinding",
        session,
      );
      const runtimeOwnerHeartbeatAt = yield* nowIso;
      yield* directory.upsert({
        threadId,
        provider: session.provider,
        providerInstanceId,
        // This is a complete admitted adapter observation, unlike partial
        // generation-stamped runtime events. The private negative-evidence
        // marker can retire absent proof but never creates configuration.
        nativeSessionObservation: true,
        runtimeMode: session.runtimeMode,
        status: toRuntimeStatus(session),
        ...(extra && "resumeCursor" in extra
          ? { resumeCursor: extra.resumeCursor }
          : session.resumeCursor !== undefined
            ? { resumeCursor: session.resumeCursor }
            : {}),
        runtimePayload: toRuntimePayloadFromSession(
          session,
          runtimeOwner,
          runtimeOwnerHeartbeatAt,
          extra,
        ),
      });
      runtimeOwnerHeartbeatWrittenAt.set(session.threadId, Date.parse(runtimeOwnerHeartbeatAt));
    });

  const upsertRunningTurnBinding = (input: {
    readonly threadId: ThreadId;
    readonly provider: ProviderDriverKind;
    readonly providerInstanceId: ProviderInstanceId;
    readonly turnId: TurnId;
    readonly resumeCursor?: unknown;
    readonly modelSelection?: unknown;
    readonly lastRuntimeEvent: "provider.sendTurn" | "provider.steerTurn";
  }) =>
    Effect.gen(function* () {
      const runtimeOwnerHeartbeatAt = yield* nowIso;
      yield* directory.upsert({
        threadId: input.threadId,
        provider: input.provider,
        providerInstanceId: input.providerInstanceId,
        status: "running",
        ...(input.resumeCursor !== undefined ? { resumeCursor: input.resumeCursor } : {}),
        runtimePayload: {
          ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
          activeTurnId: input.turnId,
          lastRuntimeEvent: input.lastRuntimeEvent,
          lastRuntimeEventAt: runtimeOwnerHeartbeatAt,
          ...makeProviderRuntimeOwnerPayload(runtimeOwner, runtimeOwnerHeartbeatAt),
        },
      });
      runtimeOwnerHeartbeatWrittenAt.set(input.threadId, Date.parse(runtimeOwnerHeartbeatAt));
    });

  const processRuntimeEvent = (
    source: {
      readonly instanceId: ProviderInstanceId;
      readonly provider: ProviderDriverKind;
    },
    event: ProviderRuntimeEvent,
  ): Effect.Effect<void, ConversationRewindError> =>
    Effect.sync(() => correlateRuntimeEventWithInstance(source, event)).pipe(
      Effect.flatMap((canonicalEvent) =>
        withThreadLifecycleLock(
          canonicalEvent.threadId,
          Effect.gen(function* () {
            const retiredThreadIds = yield* Ref.get(hardDeleteRetiredThreadIds);
            if (retiredThreadIds.has(canonicalEvent.threadId)) {
              return;
            }

            // An old query may have published into a daemon journal before it
            // was retired. Its events cannot update a new cursor or resurrect
            // deleted conversation content, including after process restart.
            if (directory.rewinds && !(yield* directory.rewinds.acceptsEvent(canonicalEvent)))
              return;

            yield* persistSubagentHistoryBindingEvent(canonicalEvent);
            yield* persistRuntimeLifecycleEvent(canonicalEvent);
            yield* increment(providerRuntimeEventsTotal, {
              provider: canonicalEvent.provider,
              eventType: canonicalEvent.type,
            });
            yield* publishRuntimeEvent(canonicalEvent);
          }),
        ),
      ),
    );

  const processRuntimeEventSafely = (
    source: {
      readonly instanceId: ProviderInstanceId;
      readonly provider: ProviderDriverKind;
    },
    event: ProviderRuntimeEvent,
  ): Effect.Effect<void> =>
    processRuntimeEvent(source, event).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logWarning("provider.runtime.event-fanout-failed", {
          sourceInstanceId: source.instanceId,
          sourceProvider: source.provider,
          provider: event.provider,
          providerInstanceId: event.providerInstanceId,
          threadId: event.threadId,
          turnId: event.turnId,
          eventId: event.eventId,
          eventType: event.type,
          cause: Cause.pretty(cause),
        });
      }),
    );

  const persistRuntimeLifecycleEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> => {
    const status = runtimeStatusFromEvent(event);
    const providerInstanceId = event.providerInstanceId;
    if (status === undefined || providerInstanceId === undefined) {
      return Effect.void;
    }
    // Preserve the narrowing across the deferred generator below. Runtime
    // events are immutable, but TypeScript cannot carry an optional-property
    // guard through a closure without this exact local capture.

    const activeTurnId = runtimeActiveTurnIdFromEvent(event);
    const lastError = event.provider === "axiom" ? null : runtimeLastErrorFromEvent(event);
    const resumeCursor =
      event.payload && typeof event.payload === "object" && "resumeCursor" in event.payload
        ? (event.payload as { readonly resumeCursor?: unknown }).resumeCursor
        : undefined;
    return Effect.gen(function* () {
      const previous = Option.getOrUndefined(yield* directory.getBinding(event.threadId));
      const recordedRuntimeId = isRecord(previous?.runtimePayload)
        ? previous.runtimePayload.subagentRuntimeId
        : undefined;
      if (typeof recordedRuntimeId === "string" && event.subagentRuntimeId !== recordedRuntimeId) {
        // A late old-context terminal/start remains valid history but cannot
        // overwrite a replacement's durable lifecycle. Replacement admission
        // is owned by the adapter's current-session snapshot, not event age.
        const adapter = yield* registry.getByInstance(providerInstanceId);
        const currentSessions = yield* adapter.listSessions();
        if (
          !currentSessions.some(
            (session) =>
              session.threadId === event.threadId &&
              session.subagentRuntimeId !== undefined &&
              session.subagentRuntimeId === event.subagentRuntimeId,
          )
        )
          return;
      }
      if (
        previous?.status === "stopped" &&
        status !== "stopped" &&
        (event.type === "turn.completed" || event.type === "turn.aborted")
      ) {
        const adapter = yield* registry.getByInstance(providerInstanceId);
        if (!(yield* adapter.hasSession(event.threadId))) {
          return;
        }
      }
      const runtimeOwnerHeartbeatAt = yield* nowIso;
      yield* directory.upsert({
        threadId: event.threadId,
        provider: event.provider,
        providerInstanceId,
        status,
        ...(resumeCursor !== undefined ? { resumeCursor } : {}),
        runtimePayload: {
          ...(activeTurnId !== undefined ? { activeTurnId } : {}),
          ...(lastError !== undefined ? { lastError } : {}),
          lastRuntimeEvent: event.type,
          lastRuntimeEventAt: event.createdAt,
          ...(event.subagentRuntimeId !== undefined
            ? { subagentRuntimeId: event.subagentRuntimeId }
            : {}),
          ...makeProviderRuntimeOwnerPayload(runtimeOwner, runtimeOwnerHeartbeatAt),
        },
      });
      if (status === "running" && activeTurnId !== null && activeTurnId !== undefined) {
        runtimeOwnerHeartbeatWrittenAt.set(event.threadId, Date.parse(runtimeOwnerHeartbeatAt));
      } else {
        runtimeOwnerHeartbeatWrittenAt.delete(event.threadId);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider.runtime.lifecycle-persist-failed", {
          threadId: event.threadId,
          provider: event.provider,
          providerInstanceId,
          eventType: event.type,
          cause,
        }),
      ),
    );
  };

  const persistSubagentHistoryBindingEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> => {
    const subagent =
      event.type === "task.started" ||
      event.type === "task.progress" ||
      event.type === "task.completed"
        ? event.payload.subagent
        : undefined;
    const providerInstanceId = event.providerInstanceId;
    if (
      subagent === undefined ||
      subagent.source === "gemini-subagent-record" ||
      event.turnId === undefined ||
      providerInstanceId === undefined
    ) {
      return Effect.void;
    }
    const turnId = event.turnId;

    return Effect.gen(function* () {
      const bindingOption = yield* directory.getBinding(event.threadId);
      const binding = Option.getOrUndefined(bindingOption);
      // Late events from a retired adapter must never overwrite or borrow the
      // new provider's root history scope. Correlation proves the emitting
      // instance; this exact comparison proves the still-current root binding.
      if (
        binding === undefined ||
        binding.provider !== event.provider ||
        binding.providerInstanceId !== providerInstanceId
      ) {
        return;
      }

      const cwd = boundedSubagentHistoryCwd(readPersistedCwd(binding.runtimePayload));
      let resumeCursor: unknown | null;
      if (event.provider === "claudeAgent") {
        if (cwd === null) return;
        const runtimeId = isRecord(binding.runtimePayload)
          ? binding.runtimePayload.subagentRuntimeId
          : undefined;
        // Fresh Claude queries expose their durable transcript root at init,
        // before a resumable checkpoint exists. Only the exact still-current
        // account/query snapshot can supply that private identity; neither a
        // null saved cursor nor an old child event may borrow a newer query.
        if (typeof runtimeId !== "string" || runtimeId !== event.subagentRuntimeId) return;
        const eventHistoryRoot = normalizeClaudeSubagentHistoryRoot({
          resume:
            event.type === "task.started" ||
            event.type === "task.progress" ||
            event.type === "task.completed"
              ? event.claudeSubagentHistorySessionId
              : undefined,
        });
        if (eventHistoryRoot === undefined) return;
        const adapter = yield* registry.getByInstance(providerInstanceId);
        const liveSessions = yield* adapter
          .listSessions()
          .pipe(Effect.timeout(PROVIDER_ORPHAN_INVENTORY_TIMEOUT));
        if ((yield* registry.getByInstance(providerInstanceId)) !== adapter) return;
        const liveSession = liveSessions.find(
          (session) =>
            session.threadId === event.threadId &&
            session.provider === event.provider &&
            session.providerInstanceId === providerInstanceId &&
            session.subagentRuntimeId === runtimeId &&
            session.cwd === cwd &&
            session.status !== "closed",
        );
        const historyRoot = normalizeClaudeSubagentHistoryRoot(
          liveSession?.subagentHistoryResumeCursor,
        );
        // A single native query can adopt a different conversation. Its runtime
        // UUID alone is therefore insufficient to attribute an earlier child
        // to the latest session UUID: the immutable event stamp must agree.
        if (historyRoot === undefined || historyRoot.resume !== eventHistoryRoot.resume) return;
        resumeCursor = historyRoot;
      } else {
        resumeCursor = freezeSubagentHistoryResumeCursor(binding.resumeCursor);
      }
      const persistedAt = yield* nowIso;
      yield* directory.upsertSubagentHistoryBinding({
        threadId: event.threadId,
        turnId,
        subagentId: subagent.threadId,
        historyId: subagent.historyId ?? null,
        providerName: event.provider,
        providerInstanceId,
        resumeCursor,
        cwd,
        createdAt: persistedAt,
        updatedAt: persistedAt,
      });
    }).pipe(
      // Detail routing is supplemental history metadata. A storage failure
      // must not drop the lifecycle event itself, but it is logged without the
      // provider-native child/history ids or private resume/cwd values.
      Effect.catchCause(() =>
        Effect.logWarning("provider.subagent.history-binding-persist-failed", {
          threadId: event.threadId,
          turnId: event.turnId,
          provider: event.provider,
          providerInstanceId,
          eventType: event.type,
        }),
      ),
    );
  };

  const persistTurnSubagentHistoryRoot = (input: {
    readonly binding: ProviderRuntimeBinding;
    readonly provider: ProviderDriverKind;
    readonly providerInstanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly resumeCursor?: unknown;
  }): Effect.Effect<void> =>
    Effect.gen(function* () {
      // Claude's ordinary send receipt is not native-history authority: a new
      // query may still have no UUID, and resumed checkpoints contain mutable
      // turn counters. Its exact child lifecycle captures a stable native root
      // through the generation-fenced inventory path above instead. Do not
      // precreate an incomplete immutable root that later init cannot repair.
      if (input.provider === "claudeAgent") return;
      const persistedAt = yield* nowIso;
      const cwd = boundedSubagentHistoryCwd(readPersistedCwd(input.binding.runtimePayload));
      yield* directory.upsertSubagentHistoryBinding({
        threadId: input.threadId,
        turnId: input.turnId,
        // The empty child id is an internal write-only signal telling the
        // normalized repository to retain the immutable per-turn provider
        // root before an exact child lifecycle event arrives. Detail reads
        // never select this value and never fall back from an exact child.
        subagentId: "",
        historyId: null,
        providerName: input.provider,
        providerInstanceId: input.providerInstanceId,
        resumeCursor: freezeSubagentHistoryResumeCursor(
          input.resumeCursor !== undefined ? input.resumeCursor : input.binding.resumeCursor,
        ),
        cwd,
        createdAt: persistedAt,
        updatedAt: persistedAt,
      });
    }).pipe(
      // The provider turn may already be running when its acknowledgement
      // arrives. Failing the public send boundary here would invite a duplicate
      // retry, so degrade only the supplemental history surface and redact the
      // private binding/error values from logs.
      Effect.catchCause(() =>
        Effect.logWarning("provider.subagent.turn-history-binding-persist-failed", {
          threadId: input.threadId,
          turnId: input.turnId,
          provider: input.provider,
          providerInstanceId: input.providerInstanceId,
        }),
      ),
    );

  // `subscribedAdapters` is our source-of-truth for "which instance adapters
  // are currently wired into the runtime event bus". It both tracks the set
  // of live subscriptions (so `reconcileInstanceSubscriptions` can diff and
  // fork only the *new* or *rebuilt* ones) and serves as the dynamic adapter
  // list consumed by `stopStaleSessionsForThread`, `listSessions`, and
  // `runStopAll` — replacing the pre-Slice-D startup snapshot so hot-added
  // instances become visible to those call sites as soon as settings edits
  // land.
  const subscribedAdapters = yield* Ref.make(
    new Map<ProviderInstanceId, ProviderAdapterShape<ProviderAdapterError>>(),
  );

  const getAdapterEntries = Ref.get(subscribedAdapters).pipe(
    Effect.map((map) => Array.from(map.entries())),
  );

  const matchesThisRuntimeOwner = (binding: ProviderRuntimeBinding): boolean => {
    const payload = binding.runtimePayload;
    return (
      isRecord(payload) &&
      payload.runtimeOwnerId === runtimeOwner.runtimeOwnerId &&
      payload.runtimeOwnerPid === runtimeOwner.runtimeOwnerPid &&
      payload.runtimeOwnerStartedAt === runtimeOwner.runtimeOwnerStartedAt
    );
  };

  const isOwnedActiveBinding = (binding: ProviderRuntimeBinding): boolean =>
    (binding.status === "starting" || binding.status === "running") &&
    matchesThisRuntimeOwner(binding);

  const isSameBindingGeneration = (
    before: ProviderRuntimeBinding,
    current: ProviderRuntimeBinding,
  ): boolean => {
    const previousPayload = before.runtimePayload;
    const currentPayload = current.runtimePayload;
    return (
      isOwnedActiveBinding(current) &&
      before.provider === current.provider &&
      before.providerInstanceId === current.providerInstanceId &&
      before.status === current.status &&
      isRecord(previousPayload) &&
      isRecord(currentPayload) &&
      previousPayload.activeTurnId === currentPayload.activeTurnId &&
      previousPayload.lastRuntimeEvent === currentPayload.lastRuntimeEvent &&
      previousPayload.lastRuntimeEventAt === currentPayload.lastRuntimeEventAt &&
      previousPayload.runtimeOwnerHeartbeatAt === currentPayload.runtimeOwnerHeartbeatAt
    );
  };

  /**
   * Closing a configured instance also closes its event source. Its final
   * session-exited notification can therefore disappear before this service
   * sees it, even though this process and its persisted owner lease survive.
   * Only this exact process incarnation may repair those abandoned bindings;
   * another daemon's stale heartbeat is never authority to stop its work.
   *
   * The periodic call repairs missed registry notifications as well. All
   * observations are bounded, and an inventory failure remains inconclusive.
   * No provider is restarted and no user input is replayed at this boundary.
   */
  const reconcileOwnedSessionBindings = (instanceIds?: ReadonlySet<ProviderInstanceId>) =>
    Effect.gen(function* () {
      const bindings = yield* directory.listActiveBindings
        ? directory.listActiveBindings()
        : directory.listBindings();
      const candidatesByInstance = new Map<ProviderInstanceId, ProviderRuntimeBinding[]>();
      for (const binding of bindings) {
        const instanceId = binding.providerInstanceId;
        if (
          instanceId === undefined ||
          !isOwnedActiveBinding(binding) ||
          (instanceIds !== undefined && !instanceIds.has(instanceId))
        ) {
          continue;
        }
        const candidates = candidatesByInstance.get(instanceId) ?? [];
        candidates.push(binding);
        candidatesByInstance.set(instanceId, candidates);
      }

      for (const [instanceId, candidates] of candidatesByInstance) {
        yield* Effect.gen(function* () {
          const currentIds = yield* registry
            .listInstances()
            .pipe(Effect.timeout(PROVIDER_ORPHAN_INVENTORY_TIMEOUT));
          // Only a successful registry read can prove removal. A failed
          // getByInstance or adapter inventory must never become an empty set.
          const adapter = currentIds.includes(instanceId)
            ? yield* registry
                .getByInstance(instanceId)
                .pipe(Effect.timeout(PROVIDER_ORPHAN_INVENTORY_TIMEOUT))
            : undefined;
          const sessions =
            adapter === undefined
              ? []
              : yield* adapter
                  .listSessions()
                  .pipe(Effect.timeout(PROVIDER_ORPHAN_INVENTORY_TIMEOUT));
          const presentThreadIds = new Set(sessions.map((session) => session.threadId));
          for (const candidate of candidates) {
            if (presentThreadIds.has(candidate.threadId)) continue;
            yield* withThreadLifecycleLock(
              candidate.threadId,
              Effect.gen(function* () {
                if ((yield* Ref.get(hardDeleteRetiredThreadIds)).has(candidate.threadId)) return;
                const current = Option.getOrUndefined(
                  yield* directory.getBinding(candidate.threadId),
                );
                if (current === undefined || !isSameBindingGeneration(candidate, current)) return;

                // Start/Stop/provider-switch mutations use this same permit.
                // Re-read registry identity and session presence after taking
                // it: an inventory collected before a replacement started is
                // insufficient evidence to terminalize that new generation.
                if (adapter === undefined) {
                  if (
                    (yield* registry
                      .listInstances()
                      .pipe(Effect.timeout(PROVIDER_ORPHAN_INVENTORY_TIMEOUT))).includes(instanceId)
                  ) {
                    return;
                  }
                } else {
                  const currentAdapter = yield* registry
                    .getByInstance(instanceId)
                    .pipe(Effect.timeout(PROVIDER_ORPHAN_INVENTORY_TIMEOUT));
                  if (currentAdapter !== adapter) return;
                  if (
                    yield* adapter
                      .hasSession(candidate.threadId)
                      .pipe(Effect.timeout(PROVIDER_ORPHAN_INVENTORY_TIMEOUT))
                  ) {
                    return;
                  }
                }
                // Shared persistence can also change independently of local
                // adapter I/O. Recheck the exact owner/turn/lifecycle evidence
                // after that I/O and preserve every different generation.
                const latest = Option.getOrUndefined(
                  yield* directory.getBinding(candidate.threadId),
                );
                if (latest === undefined || !isSameBindingGeneration(candidate, latest)) return;

                const createdAt = yield* nowIso;
                const activeTurnId = isRecord(latest.runtimePayload)
                  ? latest.runtimePayload.activeTurnId
                  : undefined;
                const event: ProviderRuntimeEvent = {
                  type: "session.exited",
                  eventId: EventId.make(randomUUID()),
                  provider: latest.provider,
                  providerInstanceId: instanceId,
                  threadId: latest.threadId,
                  ...(isRecord(latest.runtimePayload) &&
                  typeof latest.runtimePayload.subagentRuntimeId === "string"
                    ? { subagentRuntimeId: latest.runtimePayload.subagentRuntimeId }
                    : {}),
                  ...(isTurnId(activeTurnId) ? { turnId: activeTurnId } : {}),
                  createdAt,
                  payload: {
                    reason: PROVIDER_RUNTIME_OWNERSHIP_LOST_REASON,
                  },
                };
                // The durable stopped boundary must succeed before publishing
                // terminal truth. Leaving the cursor untouched allows normal
                // subsequent recovery to resume the provider conversation.
                yield* directory.upsert({
                  threadId: latest.threadId,
                  provider: latest.provider,
                  providerInstanceId: instanceId,
                  status: "stopped",
                  runtimePayload: {
                    activeTurnId: null,
                    lastError: null,
                    lastRuntimeEvent: event.type,
                    lastRuntimeEventAt: createdAt,
                  },
                });
                runtimeOwnerHeartbeatWrittenAt.delete(latest.threadId);
                // A ready-but-idle adapter also needs durable cleanup, but it
                // has no interrupted work for orchestration to recover.
                if (latest.status !== "starting" && event.turnId === undefined) return;
                yield* increment(providerRuntimeEventsTotal, {
                  provider: latest.provider,
                  eventType: event.type,
                });
                yield* publishRuntimeEvent(event);
              }),
            );
          }
        }).pipe(
          // Raw adapter failures may contain paths, credentials or provider
          // output. A fixed observation is sufficient; retry next cycle.
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning("provider.runtime.owned-session-reconciliation-inconclusive"),
          ),
        );
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("provider.runtime.owned-session-reconciliation-failed"),
      ),
    );

  const adapterHasRetainedSession = (
    adapter: ProviderAdapterShape<ProviderAdapterError>,
    threadId: ThreadId,
  ): Effect.Effect<boolean> =>
    adapter.hasRetainedSession ? adapter.hasRetainedSession(threadId) : Effect.succeed(false);

  const quiesceThreadForHardDelete: ProviderServiceShape["quiesceThreadForHardDelete"] = Effect.fn(
    "quiesceThreadForHardDelete",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.quiesceThreadForHardDelete",
      schema: ProviderStopSessionInput,
      payload: rawInput,
    });

    yield* withThreadLifecycleLock(
      input.threadId,
      Effect.gen(function* () {
        // Fence first. Adapter Stop is allowed to publish terminal events, and
        // those events intentionally wait behind this permit before observing
        // the fence and becoming no-ops. Therefore returning from this method
        // proves every event persistence operation that started before the
        // fence has drained, while later events cannot recreate deleted state.
        yield* Ref.update(hardDeleteRetiredThreadIds, (current) => {
          if (current.has(input.threadId)) {
            return current;
          }
          const next = new Set(current);
          next.add(input.threadId);
          return next;
        });

        const adapters = yield* getAdapterEntries;
        const stopExits = yield* Effect.forEach(
          adapters,
          ([, adapter]) =>
            Effect.gen(function* () {
              const hasActive = yield* adapter.hasSession(input.threadId);
              const hasRetained =
                !hasActive && (yield* adapterHasRetainedSession(adapter, input.threadId));
              if (
                adapter.capabilities.codexPhasedFailedRootRecovery === true ||
                hasActive ||
                hasRetained
              ) {
                yield* adapter.stopSession(input.threadId);
                if (yield* adapterHasRetainedSession(adapter, input.threadId)) {
                  return yield* new ProviderAdapterProcessError({
                    provider: adapter.provider,
                    threadId: input.threadId,
                    detail: "The existing provider runtime could not be conclusively retired.",
                  });
                }
              }
            }).pipe(Effect.exit),
          // A stale session on one provider must not prevent Cafe from trying
          // to retire the same immutable thread id on every other adapter.
          { concurrency: "unbounded" },
        );
        runtimeOwnerHeartbeatWrittenAt.delete(input.threadId);

        const failedStop = stopExits.find(Exit.isFailure);
        if (failedStop !== undefined && Exit.isFailure(failedStop)) {
          return yield* Effect.failCause(failedStop.cause);
        }
      }),
    );
  });

  const whileThreadAcceptsProviderWork = <A, E, R>(input: {
    readonly operation: string;
    readonly threadId: ThreadId;
    readonly effect: Effect.Effect<A, E, R>;
  }): Effect.Effect<A, E | ProviderValidationError | ProviderSessionDirectoryPersistenceError, R> =>
    withThreadLifecycleLock(
      input.threadId,
      Effect.gen(function* () {
        const retiredThreadIds = yield* Ref.get(hardDeleteRetiredThreadIds);
        if (retiredThreadIds.has(input.threadId)) {
          return yield* Effect.fail(
            toValidationError(
              input.operation,
              `Thread '${input.threadId}' is permanently retired and cannot accept provider work.`,
            ),
          );
        }
        yield* assertNoRewind(input.threadId, input.operation);
        return yield* input.effect;
      }),
    );

  const whileThreadsAcceptProviderWork = <A, E, R>(input: {
    readonly operation: string;
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly effect: Effect.Effect<A, E, R>;
  }): Effect.Effect<A, E | ProviderValidationError | ProviderSessionDirectoryPersistenceError, R> =>
    withThreadLifecycleLocks(
      input.threadIds,
      Effect.gen(function* () {
        const retiredThreadIds = yield* Ref.get(hardDeleteRetiredThreadIds);
        const retiredThreadId = input.threadIds.find((threadId) => retiredThreadIds.has(threadId));
        if (retiredThreadId !== undefined) {
          return yield* Effect.fail(
            toValidationError(
              input.operation,
              `Thread '${retiredThreadId}' is permanently retired and cannot accept provider work.`,
            ),
          );
        }
        for (const threadId of input.threadIds) yield* assertNoRewind(threadId, input.operation);
        return yield* input.effect;
      }),
    );

  const persistUnlessThreadRetired = <E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<void, E, R>,
    options?: { readonly skipIfBusy: true },
  ): Effect.Effect<void, E, R> => {
    const persist = Effect.gen(function* () {
      const retiredThreadIds = yield* Ref.get(hardDeleteRetiredThreadIds);
      if (retiredThreadIds.has(threadId)) return;
      yield* effect;
    });
    if (options?.skipIfBusy !== true) return withThreadLifecycleLock(threadId, persist);

    // A heartbeat may skip a busy stripe until a later observation. Writes
    // still take the exact lifecycle lock and recheck permanent retirement.
    const semaphore = threadLifecycleSemaphores[threadLifecycleSemaphoreIndex(threadId)];
    return semaphore === undefined
      ? Effect.die("Missing provider lifecycle lock stripe")
      : semaphore.withPermitsIfAvailable(1)(persist).pipe(Effect.asVoid);
  };

  const runAdapterEventSubscription = (
    id: ProviderInstanceId,
    adapter: ProviderAdapterShape<ProviderAdapterError>,
  ) =>
    Effect.gen(function* () {
      let restartCount = 0;
      while (true) {
        const result = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          processRuntimeEventSafely(
            {
              instanceId: id,
              provider: adapter.provider,
            },
            event,
          ),
        ).pipe(
          Effect.matchCauseEffect({
            onFailure: (cause) => {
              if (Cause.hasInterruptsOnly(cause)) {
                return Effect.failCause(cause);
              }
              return Effect.succeed({
                kind: "failed" as const,
                cause: Cause.pretty(cause),
              });
            },
            onSuccess: () =>
              Effect.succeed({
                kind: "completed" as const,
              }),
          }),
        );

        const current = yield* Ref.get(subscribedAdapters);
        if (current.get(id) !== adapter) {
          yield* Effect.logDebug("provider.runtime.adapter-event-stream-retired", {
            providerInstanceId: id,
            provider: adapter.provider,
            reason: result.kind,
            restartCount,
          });
          return;
        }

        restartCount += 1;
        yield* Effect.logWarning("provider.runtime.adapter-event-stream-stopped", {
          providerInstanceId: id,
          provider: adapter.provider,
          reason: result.kind,
          restartCount,
          ...(result.kind === "failed" ? { cause: result.cause } : {}),
        });
        yield* Effect.sleep(PROVIDER_ADAPTER_EVENT_STREAM_RESTART_DELAY);
      }
    });

  // Rebuild the map of id → adapter from the registry and fork a new event
  // subscription for every instance that is either brand new or whose adapter
  // identity changed (indicating the underlying `ProviderInstance` was torn
  // down and rebuilt by `ProviderInstanceRegistry.reconcile`). Orphaned
  // fibers for removed/replaced instances exit on their own because their
  // adapter's `streamEvents` source terminates when the old scope closes.
  const reconcileInstanceSubscriptions = Effect.gen(function* () {
    const previous = yield* Ref.get(subscribedAdapters);
    const currentIds = yield* registry.listInstances();
    const next = new Map<ProviderInstanceId, ProviderAdapterShape<ProviderAdapterError>>();
    for (const id of currentIds) {
      const adapterOption = yield* registry
        .getByInstance(id)
        .pipe(Effect.tapError(Effect.logWarning), Effect.option);
      if (Option.isNone(adapterOption)) continue;
      const adapter = adapterOption.value;
      next.set(id, adapter);
      if (previous.get(id) !== adapter) {
        yield* runAdapterEventSubscription(id, adapter).pipe(Effect.forkScoped);
      }
    }
    yield* Ref.set(subscribedAdapters, next);
    const retiredInstanceIds = new Set(
      Array.from(previous).flatMap(([id, adapter]) => (next.get(id) !== adapter ? [id] : [])),
    );
    if (retiredInstanceIds.size > 0) {
      yield* reconcileOwnedSessionBindings(retiredInstanceIds);
    }
  });

  const instanceChanges = yield* registry.subscribeChanges;
  yield* reconcileInstanceSubscriptions;
  yield* Stream.runForEach(
    Stream.fromSubscription(instanceChanges),
    () => reconcileInstanceSubscriptions,
  ).pipe(Effect.forkScoped);

  const recoverSessionForThread = Effect.fn("recoverSessionForThread")(function* (input: {
    readonly binding: ProviderRuntimeBinding;
    readonly operation: string;
  }) {
    const bindingInstanceId = yield* requireBindingInstanceId(input.operation, input.binding);
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "recover-session",
      "provider.kind": input.binding.provider,
      "provider.instance_id": bindingInstanceId,
      "provider.thread_id": input.binding.threadId,
    });
    return yield* Effect.gen(function* () {
      const adapter = yield* registry.getByInstance(bindingInstanceId);
      const instanceInfo = yield* registry.getInstanceInfo(bindingInstanceId);
      const hasResumeCursor =
        input.binding.resumeCursor !== null && input.binding.resumeCursor !== undefined;
      const hasActiveSession = yield* adapter.hasSession(input.binding.threadId);
      if (hasActiveSession) {
        const activeSessions = yield* adapter.listSessions();
        const existing = activeSessions.find(
          (session) => session.threadId === input.binding.threadId,
        );
        if (existing) {
          yield* upsertSessionBinding(
            { ...existing, providerInstanceId: bindingInstanceId },
            input.binding.threadId,
            { continuationKey: instanceInfo.continuationIdentity.continuationKey },
          );
          return { adapter, session: existing } as const;
        }
      }

      // A deliberately empty, completed rewind is the sole no-cursor recovery
      // exception. Bind it to the untouched committed candidate, not merely a
      // historical "finished" row: a later start/restart/settings mutation must
      // never make an unrelated lost cursor look like permission to discard
      // history. Only an explicit new user send consumes this baseline.
      const baselineRewind =
        !hasResumeCursor &&
        input.operation === "ProviderService.sendTurn" &&
        input.binding.provider === "claudeAgent"
          ? yield* readRewind(input.binding.threadId)
          : null;
      const candidate = baselineRewind?.candidate;
      const payload = isRecord(input.binding.runtimePayload) ? input.binding.runtimePayload : null;
      const isUntouchedBaseline =
        baselineRewind?.phase === "finished" &&
        baselineRewind.retainedTurnCount === 0 &&
        candidate !== null &&
        candidate !== undefined &&
        candidate.status === "closed" &&
        candidate.threadId === input.binding.threadId &&
        candidate.provider === input.binding.provider &&
        candidate.providerInstanceId === bindingInstanceId &&
        candidate.runtimeMode === input.binding.runtimeMode &&
        candidate.cwd === readPersistedCwd(input.binding.runtimePayload) &&
        candidate.resumeCursor === undefined &&
        candidate.subagentRuntimeId === undefined &&
        candidate.activeTurnId === undefined &&
        input.binding.status === "stopped" &&
        payload?.lastRuntimeEvent === "provider.conversation.rewind" &&
        payload.subagentRuntimeId == null &&
        payload.activeTurnId == null;
      if (!hasResumeCursor && !isUntouchedBaseline) {
        return yield* toValidationError(
          input.operation,
          `Cannot recover thread '${input.binding.threadId}' because no provider resume state is persisted.`,
        );
      }
      if (
        hasResumeCursor &&
        isPersistedBindingContinuationMismatch({
          binding: input.binding,
          desiredContinuationKey: instanceInfo.continuationIdentity.continuationKey,
        })
      ) {
        return yield* toValidationError(
          input.operation,
          "The persisted provider session belongs to a different native provider home. Send a new message to continue this chat in the current provider home.",
        );
      }

      const persistedCwd = readPersistedCwd(input.binding.runtimePayload);
      const persistedAdditionalDirectories = readPersistedAdditionalDirectories(
        input.binding.runtimePayload,
      );
      const persistedModelSelection = readPersistedModelSelection(input.binding.runtimePayload);
      const persistedMaxConcurrentSubagents = readPersistedMaxConcurrentSubagents(
        input.binding.runtimePayload,
      );
      const persistedProcessMode = readPersistedString(
        input.binding.runtimePayload,
        "interactionMode",
      );
      if (input.binding.provider === "gemini" && !isProviderInteractionMode(persistedProcessMode)) {
        return yield* toValidationError(
          input.operation,
          "Gemini's previous process mode could not be verified. Send a new message to reopen the chat with its current policy.",
        );
      }

      const startInput = {
        threadId: input.binding.threadId,
        provider: input.binding.provider,
        providerInstanceId: bindingInstanceId,
        ...(persistedCwd ? { cwd: persistedCwd } : {}),
        ...(persistedAdditionalDirectories !== undefined
          ? { additionalDirectories: persistedAdditionalDirectories }
          : {}),
        ...(persistedModelSelection ? { modelSelection: persistedModelSelection } : {}),
        ...(persistedMaxConcurrentSubagents !== undefined
          ? { maxConcurrentSubagents: persistedMaxConcurrentSubagents }
          : {}),
        ...(input.binding.provider === "codex" &&
        readPersistedCodexContextWindowOverride(input.binding.runtimePayload) !== undefined
          ? {
              codexContextWindowOverride: readPersistedCodexContextWindowOverride(
                input.binding.runtimePayload,
              ),
            }
          : {}),
        ...(hasResumeCursor ? { resumeCursor: input.binding.resumeCursor } : {}),
        ...((input.binding.provider === "gemini" || input.binding.provider === "grok") &&
        isProviderInteractionMode(persistedProcessMode)
          ? { interactionMode: persistedProcessMode }
          : {}),
        runtimeMode: input.binding.runtimeMode ?? "full-access",
      } satisfies ProviderSessionStartInput;
      const recoveredFromRejectedResumeCursor = yield* Ref.make(false);
      const resumed = yield* adapter.startSession(startInput).pipe(
        Effect.catch((error) => {
          if (
            !hasResumeCursor ||
            !isRejectedResumeCursorError({ provider: input.binding.provider, error })
          ) {
            return Effect.fail(error);
          }

          const { resumeCursor: _staleResumeCursor, ...freshStartInput } = startInput;
          return Ref.set(recoveredFromRejectedResumeCursor, true).pipe(
            Effect.andThen(
              emitRejectedResumeCursorRecoveryWarning({
                provider: input.binding.provider,
                providerInstanceId: bindingInstanceId,
                threadId: input.binding.threadId,
                operation: input.operation,
              }),
            ),
            Effect.andThen(
              Effect.logWarning("provider.session.resume-cursor-rejected", {
                threadId: input.binding.threadId,
                provider: input.binding.provider,
                providerInstanceId: bindingInstanceId,
                operation: input.operation,
                reason: rejectedResumeCursorRecoveryReason(input.binding.provider),
              }),
            ),
            Effect.andThen(adapter.startSession(freshStartInput)),
          );
        }),
      );
      if (resumed.provider !== adapter.provider) {
        return yield* toValidationError(
          input.operation,
          `Adapter/provider mismatch while recovering thread '${input.binding.threadId}'. Expected '${adapter.provider}', received '${resumed.provider}'.`,
        );
      }

      const usedRejectedResumeCursorRecovery = yield* Ref.get(recoveredFromRejectedResumeCursor);
      yield* upsertSessionBinding(
        { ...resumed, providerInstanceId: bindingInstanceId },
        input.binding.threadId,
        {
          continuationKey: instanceInfo.continuationIdentity.continuationKey,
          ...(usedRejectedResumeCursorRecovery && resumed.resumeCursor === undefined
            ? { resumeCursor: null }
            : {}),
        },
      );
      return { adapter, session: resumed } as const;
    }).pipe(
      withMetrics({
        counter: providerSessionsTotal,
        attributes: providerMetricAttributes(input.binding.provider, {
          operation: "recover",
        }),
      }),
    );
  });

  const resolveRoutableSession = Effect.fn("resolveRoutableSession")(function* (input: {
    readonly threadId: ThreadId;
    readonly operation: string;
    readonly allowRecovery: boolean;
    readonly requiredProvider?: ProviderDriverKind;
  }) {
    const bindingOption = yield* directory.getBinding(input.threadId);
    const binding = Option.getOrUndefined(bindingOption);
    if (!binding) {
      return yield* toValidationError(
        input.operation,
        `Cannot route thread '${input.threadId}' because no persisted provider binding exists.`,
      );
    }
    if (input.requiredProvider !== undefined && binding.provider !== input.requiredProvider) {
      return yield* toValidationError(
        input.operation,
        "The persisted thread binding does not use the provider required by this operation.",
      );
    }
    const instanceId = yield* requireBindingInstanceId(input.operation, binding);
    const adapter = yield* registry.getByInstance(instanceId);
    if (adapter.provider !== binding.provider) {
      return yield* toValidationError(
        input.operation,
        "The configured provider instance does not match the persisted thread binding.",
      );
    }

    const hasRequestedSession = yield* adapter.hasSession(input.threadId);
    if (hasRequestedSession) {
      return {
        adapter,
        binding,
        instanceId,
        threadId: input.threadId,
        isActive: true,
      } as const;
    }

    if (!input.allowRecovery) {
      return {
        adapter,
        binding,
        instanceId,
        threadId: input.threadId,
        isActive: false,
      } as const;
    }

    const recovered = yield* recoverSessionForThread({
      binding,
      operation: input.operation,
    });
    return {
      adapter: recovered.adapter,
      binding,
      instanceId,
      threadId: input.threadId,
      isActive: true,
    } as const;
  });

  const stopStaleSessionsForThread = Effect.fn("stopStaleSessionsForThread")(function* (input: {
    readonly threadId: ThreadId;
    readonly currentInstanceId: ProviderInstanceId;
    readonly alreadyRetired?: ReadonlySet<ProviderInstanceId>;
  }) {
    const currentAdapters = yield* getAdapterEntries;
    yield* Effect.forEach(
      currentAdapters,
      ([instanceId, adapter]) =>
        instanceId === input.currentInstanceId || input.alreadyRetired?.has(instanceId) === true
          ? Effect.void
          : Effect.gen(function* () {
              const hasSession = yield* adapter.hasSession(input.threadId);
              const hasRetained =
                !hasSession && (yield* adapterHasRetainedSession(adapter, input.threadId));
              if (
                !hasSession &&
                !hasRetained &&
                adapter.capabilities.codexPhasedFailedRootRecovery !== true
              ) {
                return;
              }

              yield* adapter.stopSession(input.threadId).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("provider.session.stop-stale-failed", {
                    threadId: input.threadId,
                    provider: adapter.provider,
                    cause,
                  }),
                ),
              );
            }),
      { discard: true },
    );
  });

  const retireUnlistedPhasedPreparations = (input: {
    readonly threadId: ThreadId;
    readonly currentInstanceId: ProviderInstanceId;
  }) =>
    Effect.gen(function* () {
      const retired = new Set<ProviderInstanceId>();
      const adapters = yield* getAdapterEntries;
      for (const [instanceId, adapter] of adapters) {
        if (instanceId === input.currentInstanceId) continue;
        if (yield* adapter.hasSession(input.threadId)) continue;
        const hasRetained = yield* adapterHasRetainedSession(adapter, input.threadId);
        if (!hasRetained && adapter.capabilities.codexPhasedFailedRootRecovery !== true) continue;
        // A provider switch must revoke the old private preparation or fenced
        // session before the replacement opens, even in its no-runtime inventory
        // gap. This is exact chat control, not a process scan or an instruction
        // to stop other chats. Failure deliberately prevents a competing
        // replacement constructor.
        yield* adapter.stopSession(input.threadId);
        if (hasRetained && (yield* adapterHasRetainedSession(adapter, input.threadId))) {
          return yield* new ProviderAdapterRequestError({
            provider: adapter.provider,
            method: "session/reconfigure",
            remoteErrorTag: "subagent-concurrency-retirement-uncertain",
            detail: "The existing provider runtime could not be conclusively retired.",
          });
        }
        retired.add(instanceId);
      }
      return retired;
    });

  const startSession: ProviderServiceShape["startSession"] = Effect.fn("startSession")(
    function* (threadId, rawInput) {
      const parsed = yield* decodeInputOrValidationError({
        operation: "ProviderService.startSession",
        schema: ProviderSessionStartInput,
        payload: rawInput,
      });

      const resolvedInstanceId = yield* requireBindingInstanceId(
        "ProviderService.startSession",
        parsed,
      );
      let metricProvider = parsed.provider ?? String(resolvedInstanceId);
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "start-session",
        "provider.instance_id": resolvedInstanceId,
        "provider.thread_id": threadId,
        "provider.runtime_mode": parsed.runtimeMode,
      });
      return yield* Effect.gen(function* () {
        const instanceInfo = yield* registry.getInstanceInfo(resolvedInstanceId);
        const resolvedProvider = instanceInfo.driverKind;
        metricProvider = resolvedProvider;
        if (parsed.provider !== undefined && parsed.provider !== resolvedProvider) {
          return yield* toValidationError(
            "ProviderService.startSession",
            `Provider instance '${resolvedInstanceId}' belongs to driver '${resolvedProvider}', not '${parsed.provider}'.`,
          );
        }
        const input = {
          ...parsed,
          threadId,
          provider: resolvedProvider,
        };
        if (input.interactionMode === "gemini-bypass" && resolvedProvider !== "gemini") {
          return yield* toValidationError(
            "ProviderService.startSession",
            "Gemini Bypass permissions require a Gemini provider.",
          );
        }
        if (input.codexContextWindowOverride !== undefined && resolvedProvider !== "codex") {
          return yield* toValidationError(
            "ProviderService.startSession",
            "Context-window overrides are supported only for Codex.",
          );
        }
        if (!instanceInfo.enabled) {
          return yield* toValidationError(
            "ProviderService.startSession",
            `Provider instance '${resolvedInstanceId}' is disabled in Cafe Code settings.`,
          );
        }
        const persistedBinding = Option.getOrUndefined(yield* directory.getBinding(threadId));
        if (
          persistedBinding?.providerInstanceId === resolvedInstanceId &&
          pluginAccountReused(
            persistedBinding.runtimePayload,
            instanceInfo.continuationIdentity.continuationKey,
          )
        ) {
          return yield* toValidationError(
            "ProviderService.startSession",
            "This chat belongs to a different external provider account. Restore its account or start a new chat.",
          );
        }
        const persistedBindingMatchesContinuation =
          persistedBinding?.providerInstanceId === resolvedInstanceId &&
          !isPersistedBindingContinuationMismatch({
            binding: persistedBinding,
            desiredContinuationKey: instanceInfo.continuationIdentity.continuationKey,
          });
        // Explicit null requests a fresh native session for this instance (e.g.
        // after moving a workspace-bound chat). Only omission may recover the
        // same instance's persisted resume cursor when its native home matches.
        const explicitFreshSession = input.resumeCursor === null;
        const effectiveResumeCursor = explicitFreshSession
          ? undefined
          : (input.resumeCursor ??
            (persistedBindingMatchesContinuation
              ? (persistedBinding.resumeCursor ?? undefined)
              : undefined));
        const effectiveCwd =
          input.cwd ??
          (persistedBinding?.providerInstanceId === resolvedInstanceId
            ? readPersistedCwd(persistedBinding.runtimePayload)
            : undefined);
        const effectiveAdditionalDirectories =
          input.additionalDirectories ??
          (persistedBinding?.providerInstanceId === resolvedInstanceId
            ? readPersistedAdditionalDirectories(persistedBinding.runtimePayload)
            : undefined);
        // Explicit null requests inheritance and must win over an older saved
        // numeric policy. Only omission may recover that exact instance's
        // previously materialized value; sibling accounts are never a source.
        const effectiveMaxConcurrentSubagents =
          input.maxConcurrentSubagents !== undefined
            ? input.maxConcurrentSubagents
            : persistedBinding?.providerInstanceId === resolvedInstanceId
              ? readPersistedMaxConcurrentSubagents(persistedBinding.runtimePayload)
              : undefined;
        // Explicit null defeats the old numeric durable binding. Native sees
        // omission only after guarded retirement; absent control-only callers
        // may recover configuration from this same authenticated account.
        const effectiveContextWindowOverride =
          resolvedProvider === "codex"
            ? input.codexContextWindowOverride !== undefined
              ? input.codexContextWindowOverride
              : persistedBinding?.provider === "codex" &&
                  persistedBinding.providerInstanceId === resolvedInstanceId
                ? readPersistedCodexContextWindowOverride(persistedBinding.runtimePayload)
                : undefined
            : undefined;
        yield* Effect.annotateCurrentSpan({
          "provider.kind": resolvedProvider,
          "provider.resume_cursor.source": explicitFreshSession
            ? "cleared"
            : input.resumeCursor !== undefined
              ? "request"
              : effectiveResumeCursor !== undefined && persistedBindingMatchesContinuation
                ? "persisted"
                : "none",
          "provider.resume_cursor.present": effectiveResumeCursor !== undefined,
          "provider.cwd.source":
            input.cwd !== undefined
              ? "request"
              : effectiveCwd !== undefined &&
                  persistedBinding?.providerInstanceId === resolvedInstanceId
                ? "persisted"
                : "none",
          "provider.cwd.effective": effectiveCwd ?? "",
          "provider.additional_directories.count": effectiveAdditionalDirectories?.length ?? 0,
        });
        const adapter = yield* registry.getByInstance(resolvedInstanceId);
        const { resumeCursor: _requestedResumeCursor, ...inputWithoutResumeCursor } = input;
        const startInput = {
          ...inputWithoutResumeCursor,
          providerInstanceId: resolvedInstanceId,
          ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
          ...(effectiveAdditionalDirectories !== undefined
            ? { additionalDirectories: effectiveAdditionalDirectories }
            : {}),
          ...(effectiveResumeCursor !== undefined ? { resumeCursor: effectiveResumeCursor } : {}),
          ...(effectiveMaxConcurrentSubagents !== undefined
            ? { maxConcurrentSubagents: effectiveMaxConcurrentSubagents }
            : {}),
          ...(effectiveContextWindowOverride !== undefined
            ? { codexContextWindowOverride: effectiveContextWindowOverride }
            : {}),
        } satisfies ProviderSessionStartInput;
        const retiredUnlistedPhased = yield* retireUnlistedPhasedPreparations({
          threadId,
          currentInstanceId: resolvedInstanceId,
        });
        const recoveredFromRejectedResumeCursor = yield* Ref.make(false);
        const session = yield* adapter.startSession(startInput).pipe(
          Effect.catch((error) => {
            if (
              effectiveResumeCursor === undefined ||
              !isRejectedResumeCursorError({ provider: resolvedProvider, error })
            ) {
              return Effect.fail(error);
            }

            const { resumeCursor: _staleResumeCursor, ...freshStartInput } = startInput;
            return Ref.set(recoveredFromRejectedResumeCursor, true).pipe(
              Effect.andThen(
                emitRejectedResumeCursorRecoveryWarning({
                  provider: resolvedProvider,
                  providerInstanceId: resolvedInstanceId,
                  threadId,
                  operation: "ProviderService.startSession",
                }),
              ),
              Effect.andThen(
                Effect.logWarning("provider.session.resume-cursor-rejected", {
                  threadId,
                  provider: resolvedProvider,
                  providerInstanceId: resolvedInstanceId,
                  operation: "ProviderService.startSession",
                  reason: rejectedResumeCursorRecoveryReason(resolvedProvider),
                }),
              ),
              Effect.andThen(adapter.startSession(freshStartInput)),
            );
          }),
        );

        if (session.provider !== adapter.provider) {
          return yield* toValidationError(
            "ProviderService.startSession",
            `Adapter/provider mismatch: requested '${adapter.provider}', received '${session.provider}'.`,
          );
        }
        const sessionWithInstance = {
          ...session,
          providerInstanceId: resolvedInstanceId,
          ...(effectiveAdditionalDirectories !== undefined
            ? { additionalDirectories: effectiveAdditionalDirectories }
            : {}),
        };

        yield* stopStaleSessionsForThread({
          threadId,
          currentInstanceId: resolvedInstanceId,
          alreadyRetired: retiredUnlistedPhased,
        });
        const usedRejectedResumeCursorRecovery = yield* Ref.get(recoveredFromRejectedResumeCursor);
        yield* upsertSessionBinding(sessionWithInstance, threadId, {
          modelSelection: input.modelSelection,
          continuationKey: instanceInfo.continuationIdentity.continuationKey,
          ...((usedRejectedResumeCursorRecovery ||
            explicitFreshSession ||
            (input.resumeCursor === undefined && !persistedBindingMatchesContinuation)) &&
          sessionWithInstance.resumeCursor === undefined
            ? { resumeCursor: null }
            : {}),
        });

        return sessionWithInstance;
      }).pipe(
        withMetrics({
          counter: providerSessionsTotal,
          attributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "start",
            }),
        }),
      );
    },
  );

  const forkSessionUnlocked: ProviderServiceShape["forkSession"] = Effect.fn("forkSession")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.forkSession",
        schema: ProviderForkSessionInput,
        payload: rawInput,
      });
      if (input.sourceThreadId === input.targetThreadId) {
        return yield* toValidationError(
          "ProviderService.forkSession",
          "A provider fork must use a new target thread id.",
        );
      }

      const existingTarget = Option.getOrUndefined(
        yield* directory.getBinding(input.targetThreadId),
      );
      if (existingTarget) {
        if (
          input.expectedCwd !== undefined &&
          !(yield* Effect.promise(() =>
            sameForkWorkspace(input.expectedCwd!, readPersistedCwd(existingTarget.runtimePayload)),
          ))
        ) {
          return yield* toValidationError(
            "ProviderService.forkSession",
            "The prepared fork workspace no longer matches the source context.",
          );
        }
        const forkedFromThreadId = readPersistedString(
          existingTarget.runtimePayload,
          "forkedFromThreadId",
        );
        const forkOperationId = readPersistedString(
          existingTarget.runtimePayload,
          "forkOperationId",
        );
        const providerInstanceId = yield* requireBindingInstanceId(
          "ProviderService.forkSession",
          existingTarget,
        );
        if (
          forkedFromThreadId !== input.sourceThreadId ||
          forkOperationId !== input.operationId ||
          (typeof existingTarget.runtimePayload === "object" &&
          existingTarget.runtimePayload !== null
            ? (Reflect.get(existingTarget.runtimePayload, "forkSourceVersion") ?? null)
            : null) !== (input.sourceVersion ?? null) ||
          encodeProviderJsonString(
            typeof existingTarget.runtimePayload === "object" &&
              existingTarget.runtimePayload !== null
              ? (Reflect.get(existingTarget.runtimePayload, "forkMessageCutoff") ?? null)
              : null,
          ) !== encodeProviderJsonString(input.messageCutoff ?? null) ||
          (input.messageCutoff !== undefined &&
            !readPersistedForkMessageIds(existingTarget.runtimePayload).includes(
              input.messageCutoff.sourceMessageId,
            )) ||
          existingTarget.resumeCursor === null ||
          existingTarget.resumeCursor === undefined
        ) {
          return yield* toValidationError(
            "ProviderService.forkSession",
            `Target thread '${input.targetThreadId}' already has an unrelated provider binding.`,
          );
        }

        // A client can retry after the provider fork succeeded but before the
        // Cafe domain commit/response became visible. The target binding is the
        // durable idempotency record, so never create a second native branch.
        return {
          operationId: input.operationId,
          sourceThreadId: input.sourceThreadId,
          ...(input.messageCutoff ? { messageCutoff: input.messageCutoff } : {}),
          ...(input.messageCutoff
            ? { retainedMessageIds: readPersistedForkMessageIds(existingTarget.runtimePayload) }
            : {}),
          targetThreadId: input.targetThreadId,
          provider: existingTarget.provider,
          providerInstanceId,
          runtimeMode: existingTarget.runtimeMode ?? "full-access",
          ...(readPersistedString(existingTarget.runtimePayload, "interactionMode")
            ? {
                interactionMode: readPersistedString(
                  existingTarget.runtimePayload,
                  "interactionMode",
                ) as NonNullable<ProviderSession["interactionMode"]>,
              }
            : {}),
          ...(readPersistedCwd(existingTarget.runtimePayload)
            ? { cwd: readPersistedCwd(existingTarget.runtimePayload) }
            : {}),
          ...(readPersistedAdditionalDirectories(existingTarget.runtimePayload) !== undefined
            ? {
                additionalDirectories: readPersistedAdditionalDirectories(
                  existingTarget.runtimePayload,
                ),
              }
            : {}),
          ...(readPersistedString(existingTarget.runtimePayload, "model")
            ? { model: readPersistedString(existingTarget.runtimePayload, "model") }
            : {}),
          ...(readPersistedModelSelection(existingTarget.runtimePayload)
            ? { modelSelection: readPersistedModelSelection(existingTarget.runtimePayload) }
            : {}),
          ...(readPersistedMaxConcurrentSubagents(existingTarget.runtimePayload) !== undefined
            ? {
                maxConcurrentSubagents: readPersistedMaxConcurrentSubagents(
                  existingTarget.runtimePayload,
                ),
              }
            : {}),
          ...(existingTarget.provider === "codex" &&
          readPersistedCodexContextWindowOverride(existingTarget.runtimePayload) !== undefined
            ? {
                codexContextWindowOverride: readPersistedCodexContextWindowOverride(
                  existingTarget.runtimePayload,
                ),
              }
            : {}),
          resumeCursor: existingTarget.resumeCursor,
        } satisfies ProviderSessionForkResult;
      }

      const routed = yield* resolveRoutableSession({
        threadId: input.sourceThreadId,
        operation: "ProviderService.forkSession",
        // Reading a selected-message snapshot must not start a native query:
        // resume can wake deferred provider work before admission is known.
        allowRecovery: input.messageCutoff === undefined,
      });
      if (
        (input.messageCutoff !== undefined && routed.adapter.provider !== "claudeAgent") ||
        routed.adapter.capabilities.sessionFork !== "supported" ||
        routed.adapter.forkSession === undefined ||
        routed.adapter.discardSessionFork === undefined
      ) {
        return yield* toValidationError(
          "ProviderService.forkSession",
          `Provider '${routed.adapter.provider}' does not support native session forks.`,
        );
      }

      const liveSession = (yield* routed.adapter.listSessions()).find(
        (session) => session.threadId === input.sourceThreadId,
      );
      if (
        input.expectedCwd !== undefined &&
        !(yield* Effect.promise(() => sameForkWorkspace(input.expectedCwd!, liveSession?.cwd)))
      ) {
        return yield* toValidationError(
          "ProviderService.forkSession",
          "Resume the source in its current workspace before forking.",
        );
      }
      if (
        !liveSession ||
        liveSession.status === "connecting" ||
        liveSession.status === "running" ||
        liveSession.activeTurnId !== undefined
      ) {
        return yield* toValidationError(
          "ProviderService.forkSession",
          `Thread '${input.sourceThreadId}' must be idle before it can be forked.`,
        );
      }

      yield* Effect.annotateCurrentSpan({
        "provider.operation": "fork-session",
        "provider.kind": routed.adapter.provider,
        "provider.instance_id": routed.instanceId,
        "provider.thread_id": input.sourceThreadId,
        "provider.fork.target_thread_id": input.targetThreadId,
      });

      const adapterFork = yield* routed.adapter.forkSession(input);
      if (
        input.expectedCwd !== undefined &&
        !(yield* Effect.promise(() => sameForkWorkspace(input.expectedCwd!, adapterFork.cwd)))
      ) {
        return yield* toValidationError(
          "ProviderService.forkSession",
          "The native fork workspace does not match its prepared source context.",
        );
      }
      if (
        adapterFork.operationId !== input.operationId ||
        adapterFork.sourceThreadId !== input.sourceThreadId ||
        encodeProviderJsonString(adapterFork.messageCutoff ?? null) !==
          encodeProviderJsonString(input.messageCutoff ?? null) ||
        (input.messageCutoff !== undefined &&
          (!adapterFork.retainedMessageIds ||
            !adapterFork.retainedMessageIds.includes(input.messageCutoff.sourceMessageId) ||
            new Set(adapterFork.retainedMessageIds).size !==
              adapterFork.retainedMessageIds.length ||
            adapterFork.retainedMessageIds.some((id) => !input.sourceMessageIds?.includes(id)))) ||
        adapterFork.targetThreadId !== input.targetThreadId ||
        adapterFork.provider !== routed.adapter.provider ||
        adapterFork.resumeCursor === null ||
        adapterFork.resumeCursor === undefined
      ) {
        return yield* toValidationError(
          "ProviderService.forkSession",
          "Provider returned an invalid or mismatched native fork result.",
        );
      }

      const fork = {
        ...adapterFork,
        providerInstanceId: routed.instanceId,
      } satisfies ProviderSessionForkResult;
      const instanceInfo = yield* registry.getInstanceInfo(routed.instanceId);
      const forkedAt = yield* nowIso;
      yield* directory.upsert({
        threadId: fork.targetThreadId,
        provider: fork.provider,
        providerInstanceId: routed.instanceId,
        runtimeMode: fork.runtimeMode,
        status: "stopped",
        resumeCursor: fork.resumeCursor,
        runtimePayload: {
          forkOperationId: fork.operationId,
          forkSourceVersion: input.sourceVersion ?? null,
          forkedFromThreadId: fork.sourceThreadId,
          forkMessageCutoff: fork.messageCutoff ?? null,
          forkRetainedMessageIds: fork.retainedMessageIds ?? null,
          cwd: fork.cwd ?? null,
          additionalDirectories: fork.additionalDirectories ?? null,
          model: fork.model ?? null,
          modelSelection: fork.modelSelection ?? null,
          interactionMode: fork.interactionMode ?? null,
          continuationKey: instanceInfo.continuationIdentity.continuationKey,
          ...(fork.maxConcurrentSubagents !== undefined
            ? { maxConcurrentSubagents: fork.maxConcurrentSubagents }
            : {}),
          ...(fork.codexContextWindowOverride !== undefined
            ? { codexContextWindowOverride: fork.codexContextWindowOverride }
            : {}),
          activeTurnId: null,
          lastError: null,
          lastRuntimeEvent: "provider.session.forked",
          lastRuntimeEventAt: forkedAt,
        },
      });
      return fork;
    },
  );

  const discardSessionForkUnlocked: ProviderServiceShape["discardSessionFork"] = Effect.fn(
    "discardSessionFork",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.discardSessionFork",
      schema: ProviderDiscardSessionForkInput,
      payload: rawInput,
    });
    const binding = Option.getOrUndefined(yield* directory.getBinding(input.fork.targetThreadId));
    if (!binding) {
      return;
    }
    const providerInstanceId = yield* requireBindingInstanceId(
      "ProviderService.discardSessionFork",
      binding,
    );
    if (
      binding.status !== "stopped" ||
      providerInstanceId !== input.fork.providerInstanceId ||
      binding.provider !== input.fork.provider ||
      readPersistedString(binding.runtimePayload, "forkOperationId") !== input.fork.operationId ||
      readPersistedString(binding.runtimePayload, "forkedFromThreadId") !==
        input.fork.sourceThreadId ||
      encodeProviderJsonString(binding.resumeCursor) !==
        encodeProviderJsonString(input.fork.resumeCursor) ||
      readPersistedCwd(binding.runtimePayload) !== input.fork.cwd
    ) {
      return yield* toValidationError(
        "ProviderService.discardSessionFork",
        `Target thread '${input.fork.targetThreadId}' is not the requested provider fork.`,
      );
    }

    const adapter = yield* registry.getByInstance(providerInstanceId);
    if (adapter.discardSessionFork === undefined) {
      return yield* toValidationError(
        "ProviderService.discardSessionFork",
        `Provider '${adapter.provider}' cannot discard native session forks.`,
      );
    }
    yield* adapter.discardSessionFork(input.fork);
    yield* directory.remove(input.fork.targetThreadId);
  });

  const forkSession: ProviderServiceShape["forkSession"] = (input) =>
    sessionForkMutationSemaphore.withPermit(forkSessionUnlocked(input));
  const discardSessionFork: ProviderServiceShape["discardSessionFork"] = (input) =>
    sessionForkMutationSemaphore.withPermit(discardSessionForkUnlocked(input));

  const validateImageModel = (
    instanceId: ProviderInstanceId,
    model: string | undefined,
    operation: string,
  ): Effect.Effect<
    void,
    ProviderValidationError | import("../Errors.ts").ProviderUnsupportedError
  > =>
    Effect.gen(function* () {
      // This required registry method reads the exact instance's cached
      // snapshot. No optional service can silently disable validation in the
      // production graph, and no provider probe/model request is started here.
      const models = yield* registry.getModels(instanceId);
      const entry = models.find((candidate) => candidate.slug === model);
      if (!modelAcceptsImages(entry?.capabilities, model ?? "")) {
        return yield* toValidationError(operation, UNSUPPORTED_MODEL_IMAGES_MESSAGE);
      }
    });

  // Called under the service's thread lifecycle lock, using only fresh native
  // inventory. Neither a durable binding nor a former CLI version may authorize
  // this unchanged-policy exception. The native runtime checks it once more.
  const assertSubagentPolicyContinuation = (input: {
    readonly operation: string;
    readonly threadId: ThreadId;
    readonly instanceId: ProviderInstanceId;
    readonly guaranteed: boolean | undefined;
    readonly isActive: boolean;
    readonly session: ProviderSession | undefined;
    readonly expected: ProviderPolicyContinuationSession;
  }) =>
    input.guaranteed === true &&
    input.isActive &&
    input.threadId === input.expected.threadId &&
    input.instanceId === input.expected.providerInstanceId &&
    matchesSubagentPolicySession(input.session, input.expected)
      ? Effect.void
      : toValidationError(
          input.operation,
          "The existing Codex process or its recorded settings changed. The message was not delivered.",
        );

  const sendTurn: ProviderServiceShape["sendTurn"] = Effect.fn("sendTurn")(function* (rawInput) {
    const parsed = yield* (
      hasPrivatePreparedSend(rawInput)
        ? decodePrivateInputOrValidationError
        : decodeInputOrValidationError
    )({
      operation: "ProviderService.sendTurn",
      schema: ProviderSendTurnInput,
      payload: rawInput,
    });

    const input = {
      ...parsed,
      attachments: parsed.attachments ?? [],
      ...(parsed.expectedFailedRoot !== undefined ? { allowActiveTurnSteerFallback: false } : {}),
    };
    if (input.deliveryPriority !== undefined && input.inputOrigin === "scheduled") {
      return yield* toValidationError(
        "ProviderService.sendTurn",
        "Scheduled messages cannot set a human delivery priority.",
      );
    }
    if (!input.input && input.attachments.length === 0) {
      return yield* toValidationError(
        "ProviderService.sendTurn",
        "Either input text or at least one attachment is required",
      );
    }
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "send-turn",
      "provider.thread_id": input.threadId,
      "provider.interaction_mode": input.interactionMode,
      "provider.attachment_count": input.attachments.length,
    });
    let metricProvider = "unknown";
    let metricModel = input.modelSelection?.model;
    return yield* Effect.gen(function* () {
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.sendTurn",
        // A transient-failure continuation is authorized only for the same
        // still-owned native context. Missing inventory cannot authorize a
        // replacement app-server (which could strand surviving children).
        allowRecovery:
          input.expectedFailedRoot === undefined &&
          input.expectedSubagentPolicySession === undefined,
        ...(input.expectedFailedRoot !== undefined
          ? { requiredProvider: ProviderDriverKind.make("codex") }
          : {}),
      });
      metricProvider = routed.adapter.provider;
      if (input.interactionMode === "gemini-bypass" && routed.adapter.provider !== "gemini") {
        return yield* toValidationError(
          "ProviderService.sendTurn",
          "Gemini Bypass permissions require a Gemini provider.",
        );
      }
      if (input.deliveryPriority !== undefined && routed.adapter.provider !== "claudeAgent") {
        return yield* toValidationError(
          "ProviderService.sendTurn",
          "This provider does not support explicit delivery priority.",
        );
      }
      if (
        input.deliveryPriority !== undefined &&
        input.modelSelection !== undefined &&
        input.modelSelection.instanceId !== routed.instanceId
      ) {
        return yield* toValidationError(
          "ProviderService.sendTurn",
          "The explicit-priority Claude account changed. The message was not delivered.",
        );
      }
      metricModel = input.modelSelection?.model;
      yield* Effect.annotateCurrentSpan({
        "provider.kind": routed.adapter.provider,
        ...(input.modelSelection?.model ? { "provider.model": input.modelSelection.model } : {}),
      });
      const hasImages = input.attachments.some((attachment) => attachment.type === "image");
      if (
        (input.axiomWebEnabled === true ||
          input.axiomMcpRevision !== undefined ||
          input.axiomCommand !== undefined) &&
        routed.adapter.provider !== "axiom"
      )
        return yield* toValidationError(
          "ProviderService.sendTurn",
          "AstreaAI message options belong to the selected AstreaAI provider.",
        );
      if (input.axiomCommand !== undefined && input.inputOrigin === "scheduled")
        return yield* toValidationError(
          "ProviderService.sendTurn",
          "Native AstreaAI commands require explicit user input.",
        );
      const inspectLiveSession =
        input.axiomCommand !== undefined ||
        hasImages ||
        input.expectedSubagentPolicySession !== undefined ||
        routed.adapter.provider === "codex" ||
        (routed.adapter.capabilities.liveSteer === "supported" &&
          input.allowActiveTurnSteerFallback !== false);
      const activeSession = inspectLiveSession
        ? (yield* routed.adapter.listSessions()).find(
            (session) => session.threadId === input.threadId,
          )
        : undefined;
      // An explicitly selected native command is idle-only. Reconciliation
      // must never reinterpret it as ordinary steering text on a live turn.
      if (input.axiomCommand !== undefined && activeSession?.activeTurnId !== undefined)
        return yield* toValidationError(
          "ProviderService.sendTurn",
          "Native AstreaAI commands require an idle conversation.",
        );
      if (input.expectedSubagentPolicySession !== undefined) {
        if (
          input.modelSelection !== undefined &&
          input.modelSelection.instanceId !== routed.instanceId
        )
          return yield* toValidationError(
            "ProviderService.sendTurn",
            "Existing subagent-policy continuation cannot change the owning Codex process.",
          );
        yield* assertSubagentPolicyContinuation({
          operation: "ProviderService.sendTurn",
          threadId: input.threadId,
          instanceId: routed.instanceId,
          guaranteed: routed.adapter.capabilities.subagentPolicyContinuation,
          isActive: routed.isActive,
          session: activeSession,
          expected: input.expectedSubagentPolicySession,
        });
      }
      if (
        input.preparedFailedRootRecovery !== undefined &&
        (input.expectedFailedRoot?.restartSession !== true ||
          input.expectedFailedRoot.providerInstanceId !== routed.instanceId ||
          input.expectedFailedRoot.observedAt === undefined ||
          routed.adapter.provider !== "codex" ||
          !routed.isActive ||
          routed.adapter.capabilities.codexPhasedFailedRootRecovery !== true)
      )
        return yield* toValidationError(
          "ProviderService.sendTurn",
          "The private Codex recovery owner is not supported or no longer current.",
        );
      if (
        input.expectedFailedRoot !== undefined &&
        input.preparedFailedRootRecovery === undefined
      ) {
        const expected = input.expectedFailedRoot;
        const failure = activeSession?.codexRootTurnFailure;
        // This check uses only fresh adapter inventory, never the durable
        // binding. Native admission repeats the complete assertion under its
        // lifecycle permit after this read: Stop and a newer root still win.
        if (
          !routed.isActive ||
          activeSession?.provider !== "codex" ||
          activeSession.providerInstanceId !== routed.instanceId ||
          activeSession.subagentRuntimeId !== expected.subagentRuntimeId ||
          activeSession.status === "closed" ||
          activeSession.activeTurnId !== undefined ||
          failure?.turnId !== expected.turnId ||
          failure.category === undefined ||
          failure.providerThreadId !== expected.providerThreadId ||
          (expected.restartSession === true &&
            (routed.adapter.capabilities.codexFailedRootRestart !== true ||
              expected.providerInstanceId !== routed.instanceId ||
              expected.observedAt === undefined ||
              failure.observedAt !== expected.observedAt)) ||
          input.expectedCompletedRootTurnId !== undefined ||
          input.attachments.length !== 0 ||
          (input.modelSelection !== undefined &&
            input.modelSelection.instanceId !== routed.instanceId)
        ) {
          return yield* toValidationError(
            "ProviderService.sendTurn",
            "The failed Codex root is no longer eligible for this continuation.",
          );
        }
      }
      // Visible subagent work is not a steerable native root. This proof comes
      // from the live adapter inventory, never the durable binding. Pin it
      // through native admission so a later root cannot become the recipient.
      const completedRoot = getCodexRootTurnCompletion(activeSession);
      const requestedGeminiOptions = input.modelSelection?.options ?? [];
      const activeGeminiOptions = activeSession?.modelSelection?.options ?? [];
      const geminiOptionsMatchActiveSession =
        requestedGeminiOptions.length === 0 ||
        (requestedGeminiOptions.length === activeGeminiOptions.length &&
          requestedGeminiOptions.every((requestedOption) =>
            activeGeminiOptions.some(
              (activeOption) =>
                activeOption.id === requestedOption.id &&
                activeOption.value === requestedOption.value,
            ),
          ));
      const admitsGeminiFollowUp =
        routed.adapter.provider !== "gemini" ||
        ((input.interactionMode ?? "default") === (activeSession?.interactionMode ?? "default") &&
          (input.modelSelection === undefined ||
            (input.modelSelection.instanceId === routed.instanceId &&
              input.modelSelection.model === activeSession?.model &&
              geminiOptionsMatchActiveSession)));
      if (
        routed.adapter.capabilities.liveSteer === "supported" &&
        admitsGeminiFollowUp &&
        (routed.adapter.provider !== "muse" ||
          (input.inputOrigin !== "scheduled" &&
            (input.interactionMode ?? "default") === activeSession?.interactionMode &&
            (input.modelSelection === undefined ||
              Equal.equals(input.modelSelection, activeSession.modelSelection)))) &&
        input.allowActiveTurnSteerFallback !== false &&
        input.expectedCompletedRootTurnId === undefined &&
        input.expectedFailedRoot === undefined &&
        completedRoot === undefined
      ) {
        // Projection state can lag the provider runtime during long streams or
        // reconnects. Ask the adapter for its live session before starting a
        // turn, and route additional input through its supported steer/queue
        // path whenever it still owns an active turn. This applies to Codex's
        // native steer RPC and Claude's non-interrupting SDK input queue. The
        // one opt-out is terminal-steer recovery: that durable message is
        // authorized only as a new turn, so its caller deliberately lets the
        // adapter reject a concurrently appearing active turn instead.
        if (activeSession?.status === "running" && activeSession.activeTurnId !== undefined) {
          if (hasImages)
            yield* validateImageModel(
              routed.instanceId,
              activeSession.model ??
                activeSession.modelSelection?.model ??
                readPersistedModelSelection(routed.binding.runtimePayload)?.model,
              "ProviderService.sendTurn",
            );
          const turn = yield* routed.adapter.steerTurn({
            threadId: input.threadId,
            ...(input.axiomCommand !== undefined ? { axiomCommand: input.axiomCommand } : {}),
            ...(input.axiomWebEnabled !== undefined
              ? { axiomWebEnabled: input.axiomWebEnabled }
              : {}),
            ...(input.axiomMcpRevision !== undefined
              ? { axiomMcpRevision: input.axiomMcpRevision }
              : {}),
            ...(input.expectedSubagentPolicySession !== undefined
              ? { expectedSubagentPolicySession: input.expectedSubagentPolicySession }
              : {}),
            ...(input.deliveryPriority !== undefined
              ? {
                  deliveryPriority: input.deliveryPriority,
                  expectedPrioritySession: {
                    providerInstanceId: routed.instanceId,
                    subagentRuntimeId: activeSession.subagentRuntimeId ?? null,
                    activeTurnId: activeSession.activeTurnId,
                  },
                }
              : {}),
            expectedTurnId: activeSession.activeTurnId,
            ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
            ...(input.intentSequence !== undefined ? { intentSequence: input.intentSequence } : {}),
            ...(input.input !== undefined ? { input: input.input } : {}),
            ...(input.attachments.length > 0 ? { attachments: input.attachments } : {}),
          });
          yield* persistTurnSubagentHistoryRoot({
            binding: routed.binding,
            provider: routed.adapter.provider,
            providerInstanceId: routed.instanceId,
            threadId: input.threadId,
            turnId: turn.turnId,
            ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
          });
          yield* upsertRunningTurnBinding({
            threadId: input.threadId,
            provider: routed.adapter.provider,
            providerInstanceId: routed.instanceId,
            turnId: turn.turnId,
            ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
            lastRuntimeEvent: "provider.steerTurn",
          });
          // The live inventory can discover an active turn after the caller
          // prepared a new-turn request. Report the actual delivery boundary
          // rather than making consumers guess from an optional Codex token;
          // Claude queued input deliberately has no such correlation token.
          return { ...turn, deliveryKind: "steer" as const };
        }
      }
      if (hasImages)
        yield* validateImageModel(
          routed.instanceId,
          (input.modelSelection?.instanceId === routed.instanceId
            ? input.modelSelection.model
            : undefined) ??
            activeSession?.model ??
            activeSession?.modelSelection?.model ??
            readPersistedModelSelection(routed.binding.runtimePayload)?.model,
          "ProviderService.sendTurn",
        );
      const { claudeBackgroundSteerRuntimeId, ...turn } = yield* routed.adapter.sendTurn({
        // The private permit commits the literal decoded request. Ordinary
        // normalization must not change an omitted empty attachments field
        // after that commitment was issued.
        ...(input.preparedFailedRootRecovery === undefined ? input : parsed),
        ...(input.expectedCompletedRootTurnId === undefined &&
        input.expectedFailedRoot === undefined &&
        input.allowActiveTurnSteerFallback !== false &&
        completedRoot !== undefined
          ? { expectedCompletedRootTurnId: completedRoot.turnId }
          : {}),
      });
      // The local Claude adapter can see a primary background request during
      // attachment preparation, after the inventory read above. Only the
      // matching runtime can report that it queued this send as a steer.
      const joinedClaudeTurn =
        routed.adapter.provider === "claudeAgent" &&
        claudeBackgroundSteerRuntimeId !== undefined &&
        claudeBackgroundSteerRuntimeId === activeSession?.subagentRuntimeId;
      const recoverySession =
        input.expectedFailedRoot?.restartSession === true ? turn.recoverySession : undefined;
      if (
        input.expectedFailedRoot?.restartSession === true &&
        (recoverySession === undefined ||
          recoverySession.previousSubagentRuntimeId !==
            input.expectedFailedRoot.subagentRuntimeId ||
          recoverySession.subagentRuntimeId === recoverySession.previousSubagentRuntimeId ||
          recoverySession.providerThreadId !== input.expectedFailedRoot.providerThreadId ||
          turn.threadId !== input.threadId ||
          turn.deliveryKind === "steer" ||
          turn.clientCorrelationId !== undefined)
      ) {
        // The immutable orchestration attempt is already consumed. A missing
        // transfer is uncertainty, never permission to retry this external send.
        return yield* toValidationError(
          "ProviderService.sendTurn",
          "The restarted Codex acceptance did not match the exact recovery owner.",
        );
      }
      if (input.expectedFailedRoot === undefined || turn.threadId === input.threadId)
        yield* persistTurnSubagentHistoryRoot({
          binding: routed.binding,
          provider: routed.adapter.provider,
          providerInstanceId: routed.instanceId,
          threadId: input.threadId,
          turnId: turn.turnId,
          ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
        });
      if (input.expectedFailedRoot !== undefined) {
        const expected = input.expectedFailedRoot;
        const acceptingRuntimeId = recoverySession?.subagentRuntimeId ?? expected.subagentRuntimeId;
        // The exported send boundary already holds the thread lifecycle stripe;
        // do not reacquire its non-reentrant permit here. Stop and canonical
        // event persistence use that same stripe. A delayed ACK is acceptance,
        // not proof that its root still runs: native completion may precede it.
        // Read the exact retained adapter without recovery/probes, then recheck
        // both registry identity and durable ownership before any lifecycle write.
        yield* Effect.gen(function* () {
          if (turn.threadId !== input.threadId) return;
          const current = (yield* routed.adapter.listSessions()).find(
            (session) => session.threadId === input.threadId,
          );
          if (
            current?.provider !== "codex" ||
            current.providerInstanceId !== routed.instanceId ||
            current.subagentRuntimeId !== acceptingRuntimeId ||
            (yield* registry.getByInstance(routed.instanceId)) !== routed.adapter
          )
            return;
          const binding = Option.getOrUndefined(yield* directory.getBinding(input.threadId));
          const payload = isRecord(binding?.runtimePayload) ? binding.runtimePayload : undefined;
          if (
            binding?.provider !== "codex" ||
            binding.providerInstanceId !== routed.instanceId ||
            binding.status === "stopped" ||
            payload === undefined ||
            payload.runtimeOwnerId !== runtimeOwner.runtimeOwnerId ||
            payload.runtimeOwnerPid !== runtimeOwner.runtimeOwnerPid ||
            payload.runtimeOwnerStartedAt !== runtimeOwner.runtimeOwnerStartedAt ||
            (payload.subagentRuntimeId != null &&
              payload.subagentRuntimeId !== expected.subagentRuntimeId &&
              payload.subagentRuntimeId !== acceptingRuntimeId) ||
            (payload.activeTurnId != null &&
              payload.activeTurnId !== expected.turnId &&
              payload.activeTurnId !== turn.turnId)
          )
            return;
          const failed = current.codexRootTurnFailure;
          const ownsRunningRoot =
            current.status === "running" &&
            current.activeTurnId === turn.turnId &&
            failed === undefined;
          const ownsFailedRoot =
            current.status === "ready" &&
            current.activeTurnId === undefined &&
            failed?.turnId === turn.turnId &&
            failed.providerThreadId === expected.providerThreadId;
          if (!ownsRunningRoot && !ownsFailedRoot) return;
          // A permanent failure can also arrive before this transient recovery's
          // ACK. It retains context/children but does not grant another retry;
          // the fresh proof's optional category is never fabricated here.
          yield* upsertSessionBinding(current, input.threadId, {
            lastRuntimeEvent: ownsFailedRoot ? "turn.completed" : "provider.sendTurn",
            lastRuntimeEventAt:
              ownsFailedRoot && failed !== undefined ? failed.observedAt : yield* nowIso,
            ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : // This supplemental read/write follows a positive ACK. Never turn its
                // uncertainty into a rejected send that might invite duplicate work,
                // and never log provider-controlled inventory text or private cursors.
                Effect.logWarning("provider.failed-root-ack-binding-reconciliation-inconclusive"),
          ),
        );
      } else {
        // Ordinary sends retain their established ACK persistence semantics.
        yield* upsertRunningTurnBinding({
          threadId: input.threadId,
          provider: routed.adapter.provider,
          providerInstanceId: routed.instanceId,
          turnId: turn.turnId,
          ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
          ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
          lastRuntimeEvent: joinedClaudeTurn ? "provider.steerTurn" : "provider.sendTurn",
        });
      }
      // This service-owned discriminator is additive daemon metadata, not a
      // native provider request setting or independent execution confirmation.
      return { ...turn, deliveryKind: joinedClaudeTurn ? ("steer" as const) : ("start" as const) };
    }).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        timer: providerTurnDuration,
        attributes: () =>
          providerTurnMetricAttributes({
            provider: metricProvider,
            model: metricModel,
            extra: {
              operation: "send",
            },
          }),
      }),
    );
  });

  const steerTurn: ProviderServiceShape["steerTurn"] = Effect.fn("steerTurn")(function* (rawInput) {
    const parsed = yield* decodeInputOrValidationError({
      operation: "ProviderService.steerTurn",
      schema: ProviderSteerTurnInput,
      payload: rawInput,
    });

    const input = {
      ...parsed,
      attachments: parsed.attachments ?? [],
    };
    if (!input.input && input.attachments.length === 0) {
      return yield* toValidationError(
        "ProviderService.steerTurn",
        "Either input text or at least one attachment is required",
      );
    }
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "steer-turn",
      "provider.thread_id": input.threadId,
      "provider.expected_turn_id": input.expectedTurnId,
      "provider.attachment_count": input.attachments.length,
    });

    let metricProvider = "unknown";
    return yield* Effect.gen(function* () {
      if (input.axiomCommand !== undefined)
        return yield* toValidationError(
          "ProviderService.steerTurn",
          "Native AstreaAI commands cannot steer an active turn.",
        );
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.steerTurn",
        // A bound priority targets an existing live query. Recovery would
        // create a different incarnation before discovering the mismatch.
        allowRecovery:
          input.scheduledTarget === undefined &&
          input.inputOrigin !== "scheduled" &&
          input.deliveryPriority === undefined &&
          input.expectedSubagentPolicySession === undefined,
      });
      metricProvider = routed.adapter.provider;
      if (input.scheduledTarget !== undefined || input.inputOrigin === "scheduled") {
        const target = input.scheduledTarget;
        const live = routed.adapter.getSession
          ? Option.getOrUndefined(yield* routed.adapter.getSession(input.threadId))
          : (yield* routed.adapter.listSessions()).find(
              (session) => session.threadId === input.threadId,
            );
        if (
          !target ||
          input.inputOrigin !== "scheduled" ||
          input.deliveryPriority !== undefined ||
          input.expectedPrioritySession !== undefined ||
          input.expectedTurnId !== target.turnId ||
          !routed.isActive ||
          routed.instanceId !== target.providerInstanceId ||
          !matchesScheduledSteer(live, input.threadId, target)
        ) {
          return yield* toValidationError(
            "ProviderService.steerTurn",
            "The scheduled turn is no longer available.",
          );
        }
      }
      if (
        (input.axiomWebEnabled === true || input.axiomMcpRevision !== undefined) &&
        routed.adapter.provider !== "axiom"
      )
        return yield* toValidationError(
          "ProviderService.steerTurn",
          "Web consent belongs to the selected AstreaAI provider.",
        );
      if (input.expectedSubagentPolicySession !== undefined) {
        yield* assertSubagentPolicyContinuation({
          operation: "ProviderService.steerTurn",
          threadId: input.threadId,
          instanceId: routed.instanceId,
          guaranteed: routed.adapter.capabilities.subagentPolicyContinuation,
          isActive: routed.isActive,
          session: (yield* routed.adapter.listSessions()).find(
            (session) => session.threadId === input.threadId,
          ),
          expected: input.expectedSubagentPolicySession,
        });
      }
      if (input.deliveryPriority !== undefined && routed.adapter.provider !== "claudeAgent") {
        return yield* toValidationError(
          "ProviderService.steerTurn",
          "This provider does not support explicit delivery priority.",
        );
      }
      if (input.deliveryPriority !== undefined) {
        // The public service wrapper holds the existing thread lifecycle lock
        // through this live read and adapter mutation. Do not rely on a stale
        // projection or let null legacy runtime evidence act as a wildcard.
        const expected = input.expectedPrioritySession;
        const live = (yield* routed.adapter.listSessions()).find(
          (session) => session.threadId === input.threadId,
        );
        if (
          expected === undefined ||
          routed.instanceId !== expected.providerInstanceId ||
          input.expectedTurnId !== expected.activeTurnId ||
          live?.provider !== "claudeAgent" ||
          live.providerInstanceId !== expected.providerInstanceId ||
          live.status !== "running" ||
          live.activeTurnId !== expected.activeTurnId ||
          (live.subagentRuntimeId ?? null) !== expected.subagentRuntimeId
        ) {
          return yield* toValidationError(
            "ProviderService.steerTurn",
            "The explicit-priority Claude session changed. The message was not delivered.",
          );
        }
      }
      if (routed.adapter.capabilities.liveSteer !== "supported") {
        return yield* toValidationError(
          "ProviderService.steerTurn",
          `Provider '${routed.adapter.provider}' does not support live steering`,
        );
      }
      yield* Effect.annotateCurrentSpan({
        "provider.kind": routed.adapter.provider,
      });
      if (input.attachments.some((attachment) => attachment.type === "image")) {
        const activeSession = (yield* routed.adapter.listSessions()).find(
          (session) => session.threadId === input.threadId,
        );
        yield* validateImageModel(
          routed.instanceId,
          activeSession?.model ??
            activeSession?.modelSelection?.model ??
            readPersistedModelSelection(routed.binding.runtimePayload)?.model,
          "ProviderService.steerTurn",
        );
      }
      const turn = yield* routed.adapter.steerTurn(input);
      yield* persistTurnSubagentHistoryRoot({
        binding: routed.binding,
        provider: routed.adapter.provider,
        providerInstanceId: routed.instanceId,
        threadId: input.threadId,
        turnId: turn.turnId,
        ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
      });
      yield* upsertRunningTurnBinding({
        threadId: input.threadId,
        provider: routed.adapter.provider,
        providerInstanceId: routed.instanceId,
        turnId: turn.turnId,
        ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
        lastRuntimeEvent: "provider.steerTurn",
      });
      return turn;
    }).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        timer: providerTurnDuration,
        attributes: () =>
          providerTurnMetricAttributes({
            provider: metricProvider,
            model: undefined,
            extra: {
              operation: "steer",
            },
          }),
      }),
    );
  });

  const interruptTurn: ProviderServiceShape["interruptTurn"] = Effect.fn("interruptTurn")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.interruptTurn",
        schema: ProviderInterruptTurnInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.interruptTurn",
          allowRecovery: true,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "interrupt-turn",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
          "provider.turn_id": input.turnId,
        });
        yield* routed.adapter.interruptTurn(routed.threadId, input.turnId);
      }).pipe(
        withMetrics({
          counter: providerTurnsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "interrupt",
            }),
        }),
      );
    },
  );

  const respondToRequest: ProviderServiceShape["respondToRequest"] = Effect.fn("respondToRequest")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.respondToRequest",
        schema: ProviderRespondToRequestInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.respondToRequest",
          allowRecovery: true,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "respond-to-request",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
          "provider.request_id": input.requestId,
        });
        yield* routed.adapter.respondToRequest(routed.threadId, input.requestId, input.decision);
      }).pipe(
        withMetrics({
          counter: providerTurnsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "approval-response",
            }),
        }),
      );
    },
  );

  const respondToUserInput: ProviderServiceShape["respondToUserInput"] = Effect.fn(
    "respondToUserInput",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.respondToUserInput",
      schema: ProviderRespondToUserInputInput,
      payload: rawInput,
    });
    let metricProvider = "unknown";
    return yield* Effect.gen(function* () {
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.respondToUserInput",
        allowRecovery: true,
      });
      metricProvider = routed.adapter.provider;
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "respond-to-user-input",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
        "provider.request_id": input.requestId,
      });
      if (input.unanswered !== undefined && !routed.adapter.capabilities.userInputUnanswered) {
        return yield* new ProviderValidationError({
          operation: "ProviderService.respondToUserInput",
          issue: "This provider does not support explicitly unanswered questions.",
        });
      }
      // Omission preserves the legacy positional call as well as the native
      // wire. A renderer flag never grants the adapter's callback authority.
      yield* input.unanswered === undefined
        ? routed.adapter.respondToUserInput(routed.threadId, input.requestId, input.answers)
        : routed.adapter.respondToUserInput(
            routed.threadId,
            input.requestId,
            input.answers,
            input.unanswered,
          );
    }).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        outcomeAttributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "user-input-response",
          }),
      }),
    );
  });

  const snoozeUserInput: ProviderServiceShape["snoozeUserInput"] = Effect.fn("snoozeUserInput")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.snoozeUserInput",
        schema: ProviderSnoozeUserInputInput,
        payload: rawInput,
      });
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.snoozeUserInput",
        allowRecovery: true,
      });
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "snooze-user-input",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
        "provider.request_id": input.requestId,
      });

      // Blocking-only providers have nothing to snooze. Keeping this capability
      // optional avoids inventing a fake acknowledgement in Claude/OpenCode while
      // still routing Codex's explicit non-blocking contract through the daemon.
      if (routed.adapter.snoozeUserInput) {
        yield* routed.adapter.snoozeUserInput(routed.threadId, input.requestId);
      }
    },
  );

  // Private callback answers may be credentials. Keep only process-local,
  // keyed digests after success: a lost ACK may retry the exact response, but
  // neither the command ledger nor error diagnostics may retain its contents.
  const interactionReceiptKey = randomBytes(32);
  const interactionReceipts = new Map<string, string>();
  const interactionResponseLock = yield* Semaphore.make(1);
  const respondToInteraction = (rawInput: ProviderRespondToInteractionInput) =>
    interactionResponseLock.withPermits(1)(
      Effect.gen(function* () {
        const input = yield* decodePrivateInteractionResponse(rawInput).pipe(
          Effect.mapError(privateInteractionFailure),
        );
        // Sorting object keys makes transport serialization order irrelevant.
        const serialized = encodeProviderJsonString(canonicalInteractionResponse(input.response));
        if (Buffer.byteLength(serialized, "utf8") > 64 * 1024)
          return yield* privateInteractionFailure();
        const key = encodeProviderJsonString([input.threadId, input.requestId]);
        const digest = createHmac("sha256", interactionReceiptKey).update(serialized).digest("hex");
        const prior = interactionReceipts.get(key);
        if (prior !== undefined) {
          if (prior !== digest) return yield* privateInteractionFailure();
          return;
        }
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.respondToInteraction",
          allowRecovery: false,
        });
        yield* routed.adapter
          .respondToUserInput(routed.threadId, input.requestId, {
            __cafeInteraction: input.response,
          })
          .pipe(Effect.mapError(privateInteractionFailure));
        interactionReceipts.set(key, digest);
        if (interactionReceipts.size > 1024)
          interactionReceipts.delete(interactionReceipts.keys().next().value!);
        // Resolving these already-live Deferred callbacks does not run a provider
        // prompt. Once released, publish the receipt even if its caller disconnects.
      }).pipe(Effect.uninterruptible),
    );
  const resolveInteractionUrl = (input: ProviderResolveInteractionUrlInput) =>
    Effect.gen(function* () {
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.resolveInteractionUrl",
        allowRecovery: false,
      });
      if (!routed.adapter.resolveInteractionUrl) return yield* privateInteractionFailure();
      return yield* routed.adapter
        .resolveInteractionUrl(routed.threadId, input.requestId)
        .pipe(Effect.mapError(privateInteractionFailure));
    });

  const stopSession: ProviderServiceShape["stopSession"] = Effect.fn("stopSession")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.stopSession",
        schema: ProviderStopSessionInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.stopSession",
          allowRecovery: false,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "stop-session",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
        });
        const hasRetained =
          !routed.isActive && (yield* adapterHasRetainedSession(routed.adapter, routed.threadId));
        if (
          routed.isActive ||
          hasRetained ||
          routed.adapter.capabilities.codexPhasedFailedRootRecovery === true
        ) {
          yield* routed.adapter.stopSession(routed.threadId);
        }
        yield* directory.upsert({
          threadId: input.threadId,
          provider: routed.adapter.provider,
          providerInstanceId: routed.instanceId,
          status: "stopped",
          runtimePayload: {
            activeTurnId: null,
          },
        });
      }).pipe(
        withMetrics({
          counter: providerSessionsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "stop",
            }),
        }),
      );
    },
  );

  const isForeignOwnedActiveBinding = (binding: ProviderRuntimeBinding): boolean => {
    const payload = binding.runtimePayload;
    return (
      binding.status !== "stopped" &&
      isRecord(payload) &&
      typeof payload.runtimeOwnerId === "string" &&
      payload.runtimeOwnerId.length > 0 &&
      !matchesThisRuntimeOwner(binding)
    );
  };

  const reapIdleSession = Effect.fn("reapIdleSession")(function* (
    rawInput: ProviderReapIdleSessionInput,
    provider: "gemini" | "muse" | "claudeAgent" | "codex" | undefined,
    operation: string,
  ) {
    const input = yield* decodeInputOrValidationError({
      operation,
      schema:
        provider === "codex" ? ProviderReapIdleCodexSessionInput : ProviderReapIdleSessionInput,
      payload: rawInput,
    });
    const routed = yield* resolveRoutableSession({
      threadId: input.threadId,
      operation,
      allowRecovery: false,
    });
    if (
      !routed.isActive ||
      (provider !== undefined && routed.adapter.provider !== provider) ||
      routed.instanceId !== input.providerInstanceId ||
      !routed.adapter.reapIdleSession
    )
      return false;

    if (provider === "codex") {
      // A new turn can finish between the backend inventory and this locked
      // daemon command. It is idle again, but its new activity restarts the
      // unload window. A stale daemon must also leave its successor untouched.
      if (!directory.getBindingWithMetadata || !("observedLastSeenAt" in input)) return false;
      const current = Option.getOrUndefined(
        yield* directory.getBindingWithMetadata(input.threadId),
      );
      if (
        !current ||
        current.provider !== provider ||
        current.providerInstanceId !== input.providerInstanceId ||
        current.lastSeenAt !== input.observedLastSeenAt ||
        (current.status !== "running" && current.status !== "error") ||
        !matchesThisRuntimeOwner(current) ||
        !isRecord(current.runtimePayload) ||
        current.runtimePayload.subagentRuntimeId !== input.runtimeId
      )
        return false;
    }

    // Only the exact native owner can admit retirement. The service's thread
    // lifecycle lock excludes a replacement through the directory update.
    if (!(yield* routed.adapter.reapIdleSession(routed.threadId, input.runtimeId))) return false;
    yield* directory.upsert({
      threadId: input.threadId,
      provider: routed.adapter.provider,
      providerInstanceId: routed.instanceId,
      status: "stopped",
      runtimePayload: { activeTurnId: null },
    });
    return true;
  });

  const restartProviderRuntime: ProviderServiceShape["restartProviderRuntime"] = Effect.fn(
    "restartProviderRuntime",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.restartProviderRuntime",
      schema: ProviderRuntimeRestartInput,
      payload: rawInput,
    });
    let metricProvider = "unknown";
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        runtimeRestartsInProgress.set(
          input.instanceId,
          (runtimeRestartsInProgress.get(input.instanceId) ?? 0) + 1,
        );
      }),
      () =>
        Effect.gen(function* () {
          const instanceInfo = yield* registry.getInstanceInfo(input.instanceId);
          const adapter = yield* registry.getByInstance(input.instanceId);
          metricProvider = adapter.provider;
          const restartedAt = yield* nowIso;
          const initialSessions = yield* adapter.listSessions();
          // Closed prepared candidates only exist in the directory. Failure to
          // enumerate it is not permission to miss their durable rewind fence.
          const initialBindings = yield* directory.listBindings();
          const threadIds = new Set([
            ...initialSessions.map((session) => session.threadId),
            ...initialBindings
              .filter(
                (binding) =>
                  dieOnMissingBindingInstanceId(
                    "ProviderService.restartProviderRuntime",
                    binding,
                  ) === input.instanceId,
              )
              .map((binding) => binding.threadId),
          ]);
          return yield* withThreadLifecycleLocks(
            [...threadIds],
            Effect.gen(function* () {
              // Check every known identity before any write or native teardown, then
              // hold all permits through stopAll. A prepare already in flight wins its
              // own permit first and is observed here as pending. The instance fence
              // above prevents a newly created thread from starting a rewind meanwhile.
              for (const threadId of threadIds)
                yield* assertNoRewind(threadId, "ProviderService.restartProviderRuntime");
              // A completed rewind may have changed both cursor and session inventory
              // while restart waited for a permit. Never republish the stale snapshot.
              const activeSessions = (yield* adapter.listSessions()).filter((session) =>
                threadIds.has(session.threadId),
              );
              const bindings = (yield* directory.listBindings()).filter((binding) =>
                threadIds.has(binding.threadId),
              );
              const activeThreadIds = new Set(activeSessions.map((session) => session.threadId));
              const retiredThreadIds = yield* Ref.get(hardDeleteRetiredThreadIds);

              yield* Effect.annotateCurrentSpan({
                "provider.operation": "restart-runtime",
                "provider.kind": adapter.provider,
                "provider.instance_id": input.instanceId,
                "provider.session_count": activeSessions.length,
              });

              // Persist a stopped boundary before asking the adapter to tear down its
              // process tree. This matches shutdown semantics: after the restart,
              // future user input must reopen Codex/Claude/Gemini through `startSession`
              // using durable resume state, rather than steering a runtime Cafe no
              // longer owns.
              yield* Effect.forEach(activeSessions, (session) =>
                retiredThreadIds.has(session.threadId)
                  ? Effect.void
                  : directory.upsert({
                      threadId: session.threadId,
                      provider: adapter.provider,
                      providerInstanceId: input.instanceId,
                      runtimeMode: session.runtimeMode,
                      status: "stopped",
                      ...(session.resumeCursor !== undefined
                        ? { resumeCursor: session.resumeCursor }
                        : {}),
                      runtimePayload: {
                        cwd: session.cwd ?? null,
                        additionalDirectories: session.additionalDirectories ?? [],
                        model: session.model ?? null,
                        activeTurnId: null,
                        ...(session.provider === "gemini" || session.provider === "grok"
                          ? { interactionMode: session.interactionMode ?? null }
                          : {}),
                        ...(session.modelSelection !== undefined
                          ? { modelSelection: session.modelSelection }
                          : {}),
                        lastError:
                          session.provider === "axiom" ? null : (session.lastError ?? null),
                        lastRuntimeEvent: "provider.runtime.restart",
                        lastRuntimeEventAt: restartedAt,
                      },
                    }),
              ).pipe(Effect.asVoid);

              yield* Effect.forEach(bindings, (binding) => {
                const bindingInstanceId = dieOnMissingBindingInstanceId(
                  "ProviderService.restartProviderRuntime",
                  binding,
                );
                if (
                  bindingInstanceId !== input.instanceId ||
                  activeThreadIds.has(binding.threadId) ||
                  retiredThreadIds.has(binding.threadId) ||
                  isForeignOwnedActiveBinding(binding)
                ) {
                  return Effect.void;
                }
                return directory.upsert({
                  threadId: binding.threadId,
                  provider: binding.provider,
                  providerInstanceId: bindingInstanceId,
                  status: "stopped",
                  runtimePayload: {
                    activeTurnId: null,
                    lastRuntimeEvent: "provider.runtime.restart",
                    lastRuntimeEventAt: restartedAt,
                  },
                });
              }).pipe(Effect.asVoid);

              yield* adapter.stopAll();

              return {
                instanceId: input.instanceId,
                provider: instanceInfo.driverKind,
                stoppedSessionCount: activeSessions.length,
              };
            }),
          );
        }),
      () =>
        Effect.sync(() => {
          const remaining = (runtimeRestartsInProgress.get(input.instanceId) ?? 1) - 1;
          if (remaining > 0) runtimeRestartsInProgress.set(input.instanceId, remaining);
          else runtimeRestartsInProgress.delete(input.instanceId);
        }),
    ).pipe(
      withMetrics({
        counter: providerSessionsTotal,
        outcomeAttributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "restart-runtime",
          }),
      }),
    );
  });

  const readAdapterSessions = Effect.gen(function* () {
    const currentAdapters = yield* getAdapterEntries;
    const sessions = yield* Effect.forEach(currentAdapters, ([instanceId, adapter]) =>
      adapter.listSessions().pipe(
        Effect.map((sessions) =>
          sessions.map((session) => ({
            ...session,
            providerInstanceId: instanceId,
          })),
        ),
      ),
    ).pipe(Effect.map((sessionsByProvider) => sessionsByProvider.flatMap((sessions) => sessions)));
    return { sessions, adapters: new Map(currentAdapters) };
  });

  const refreshRuntimeOwnerHeartbeats = (
    sessions: ReadonlyArray<ProviderSession>,
    observedAdapters: ReadonlyMap<ProviderInstanceId, ProviderAdapterShape<ProviderAdapterError>>,
  ) =>
    // Inventory is a prerequisite for every provider's turns. A concurrent
    // heartbeat already owns this pass, so callers can use their observed
    // inventory immediately and let the periodic worker refresh future leases.
    runtimeOwnerHeartbeatSemaphore
      .withPermitsIfAvailable(1)(
        Effect.gen(function* () {
          const observedAtMs = yield* Clock.currentTimeMillis;
          const dueSessions = sessions.filter((session) => {
            if (session.status !== "running" || session.activeTurnId === undefined) {
              return false;
            }
            const lastWrittenAt = runtimeOwnerHeartbeatWrittenAt.get(session.threadId);
            return (
              lastWrittenAt === undefined ||
              observedAtMs - lastWrittenAt >= PROVIDER_RUNTIME_OWNER_HEARTBEAT_INTERVAL_MS
            );
          });

          // Heartbeats update one bounded runtime row per live turn. They never
          // append orchestration events, provider text, or credentials, and they
          // are serialized to avoid creating SQLite write contention under a
          // large set of long-running sessions.
          yield* Effect.forEach(
            dueSessions,
            (session) =>
              persistUnlessThreadRetired(
                session.threadId,
                Effect.gen(function* () {
                  const instanceId = session.providerInstanceId;
                  if (instanceId === undefined) return;
                  const currentAdapter = yield* registry.getByInstance(instanceId);
                  if (currentAdapter !== observedAdapters.get(instanceId)) return;
                  const binding = Option.getOrUndefined(
                    yield* directory.getBinding(session.threadId),
                  );
                  const payload = binding?.runtimePayload;
                  // Inventory can finish after Stop, orphan repair, or a newer
                  // turn start. Never let that delayed heartbeat resurrect the
                  // old turn or borrow a replacement/foreign runtime's lease.
                  if (
                    binding === undefined ||
                    binding.status !== "running" ||
                    binding.provider !== session.provider ||
                    binding.providerInstanceId !== instanceId ||
                    !isRecord(payload) ||
                    payload.activeTurnId !== session.activeTurnId ||
                    // The adapter and daemon can survive a cold native-session
                    // replacement. Their identities cannot authenticate an old
                    // sampled generation, even if native turn IDs collide.
                    (payload.subagentRuntimeId != null &&
                      payload.subagentRuntimeId !== session.subagentRuntimeId) ||
                    (payload.runtimeOwnerId !== undefined &&
                      payload.runtimeOwnerId !== runtimeOwner.runtimeOwnerId) ||
                    (payload.runtimeOwnerPid !== undefined &&
                      payload.runtimeOwnerPid !== runtimeOwner.runtimeOwnerPid) ||
                    (payload.runtimeOwnerStartedAt !== undefined &&
                      payload.runtimeOwnerStartedAt !== runtimeOwner.runtimeOwnerStartedAt)
                  ) {
                    return;
                  }
                  yield* upsertSessionBinding(session, session.threadId);
                }),
                { skipIfBusy: true },
              ).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("provider.runtime.owner-heartbeat-write-failed", {
                    threadId: session.threadId,
                    provider: session.provider,
                    providerInstanceId: session.providerInstanceId,
                    cause: Cause.pretty(cause),
                  }),
                ),
              ),
            { concurrency: 1, discard: true },
          );
        }),
      )
      .pipe(Effect.asVoid);

  const reportedBindingMismatches = new Set<string>();
  const enrichSessionWithBinding = (
    operation: string,
    session: ProviderSession,
    binding: ProviderRuntimeBinding | undefined,
  ): Effect.Effect<Option.Option<ProviderSession>> =>
    Effect.gen(function* () {
      if (!binding) {
        return Option.some(session);
      }

      const bindingInstanceId = dieOnMissingBindingInstanceId(operation, binding);
      if (
        binding.provider !== session.provider ||
        bindingInstanceId !== session.providerInstanceId
      ) {
        // A chat switching providers briefly has both old and new adapter
        // sessions alive before the binding updates, and a failed stop leaves
        // the old session behind afterward. Never fail listing for unrelated
        // chats or enrich a mismatched session with the current binding's cursor.
        // Inventory is read many times a minute; report each stray once.
        const mismatch = [
          session.threadId,
          session.providerInstanceId,
          session.subagentRuntimeId ?? "",
          bindingInstanceId,
        ].join("\0");
        if (!reportedBindingMismatches.has(mismatch)) {
          if (reportedBindingMismatches.size >= 256) reportedBindingMismatches.clear();
          reportedBindingMismatches.add(mismatch);
          yield* Effect.logWarning("provider.session.binding-mismatch", {
            operation,
            threadId: session.threadId,
            sessionProvider: session.provider,
            sessionInstanceId: session.providerInstanceId,
            bindingProvider: binding.provider,
            bindingInstanceId,
          });
        }
        return Option.none();
      }
      const overrides: {
        resumeCursor?: ProviderSession["resumeCursor"];
        runtimeMode?: ProviderSession["runtimeMode"];
        providerInstanceId?: ProviderSession["providerInstanceId"];
      } = {
        providerInstanceId: bindingInstanceId,
      };
      if (session.resumeCursor === undefined && binding.resumeCursor !== undefined) {
        overrides.resumeCursor = binding.resumeCursor;
      }
      if (binding.runtimeMode !== undefined) {
        overrides.runtimeMode = binding.runtimeMode;
      }
      return Option.some(Object.assign({}, session, overrides));
    });

  const readBindingsForThreadIds = (threadIds: ReadonlyArray<ThreadId>) =>
    Effect.gen(function* () {
      if (threadIds.length === 0) {
        return new Map<ThreadId, ProviderRuntimeBinding>();
      }
      if (directory.getBindings) {
        const batched = yield* directory.getBindings(threadIds).pipe(Effect.option);
        if (Option.isSome(batched)) {
          return batched.value;
        }
      }
      const persistedBindings = yield* Effect.forEach(
        threadIds,
        (threadId) =>
          directory
            .getBinding(threadId)
            .pipe(Effect.orElseSucceed(() => Option.none<ProviderRuntimeBinding>())),
        { concurrency: "unbounded" },
      );
      const bindingsByThreadId = new Map<ThreadId, ProviderRuntimeBinding>();
      for (const bindingOption of persistedBindings) {
        const binding = Option.getOrUndefined(bindingOption);
        if (binding) {
          bindingsByThreadId.set(binding.threadId, binding);
        }
      }
      return bindingsByThreadId;
    });

  const listSessions: ProviderServiceShape["listSessions"] = Effect.fn("listSessions")(
    function* () {
      const { sessions: activeSessions, adapters } = yield* readAdapterSessions;
      // Persisted history cannot add an active native session to this inventory. Read
      // only the bindings used below, batched across active threads, so repeated health
      // requests do not enumerate or load every saved thread or issue N+1 SQLite queries.
      // An empty active inventory therefore requires no binding reads at all.
      const uniqueThreadIds = [...new Set(activeSessions.map((session) => session.threadId))];
      const bindingsByThreadId = yield* readBindingsForThreadIds(uniqueThreadIds);

      const sessions: ProviderSession[] = [];
      for (const session of activeSessions) {
        const enriched = yield* enrichSessionWithBinding(
          "ProviderService.listSessions",
          session,
          bindingsByThreadId.get(session.threadId),
        );
        if (Option.isSome(enriched)) {
          sessions.push(enriched.value);
        }
      }
      yield* refreshRuntimeOwnerHeartbeats(sessions, adapters);
      return sessions;
    },
  );

  const listAllLiveSessions: NonNullable<ProviderServiceShape["listAllLiveSessions"]> = Effect.fn(
    "listAllLiveSessions",
  )(function* () {
    const { sessions } = yield* readAdapterSessions;
    return sessions;
  });

  const getSession: NonNullable<ProviderServiceShape["getSession"]> = Effect.fn("getSession")(
    function* (threadId: ThreadId) {
      const currentAdapters = yield* getAdapterEntries;
      const binding = Option.getOrUndefined(
        yield* directory
          .getBinding(threadId)
          .pipe(Effect.orElseSucceed(() => Option.none<ProviderRuntimeBinding>())),
      );
      if (binding) {
        const bindingInstanceId = dieOnMissingBindingInstanceId(
          "ProviderService.getSession",
          binding,
        );
        const ownerEntry = currentAdapters.find(
          ([instanceId, adapter]) =>
            instanceId === bindingInstanceId && adapter.provider === binding.provider,
        );
        if (!ownerEntry) {
          return Option.none<ProviderSession>();
        }
        const [instanceId, adapter] = ownerEntry;
        const candidate = adapter.getSession
          ? Option.getOrUndefined(yield* adapter.getSession(threadId))
          : (yield* adapter.listSessions()).find((session) => session.threadId === threadId);
        if (!candidate) {
          return Option.none<ProviderSession>();
        }
        return yield* enrichSessionWithBinding(
          "ProviderService.getSession",
          {
            ...candidate,
            providerInstanceId: instanceId,
          },
          binding,
        );
      }
      for (const [instanceId, adapter] of currentAdapters) {
        const candidate = adapter.getSession
          ? Option.getOrUndefined(yield* adapter.getSession(threadId))
          : (yield* adapter.listSessions()).find((session) => session.threadId === threadId);
        if (candidate) {
          return Option.some({
            ...candidate,
            providerInstanceId: instanceId,
          });
        }
      }
      return Option.none<ProviderSession>();
    },
  );

  yield* Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(Duration.millis(PROVIDER_RUNTIME_OWNER_HEARTBEAT_INTERVAL_MS));
      yield* Effect.gen(function* () {
        yield* reconcileOwnedSessionBindings();
        const { sessions, adapters } = yield* readAdapterSessions.pipe(
          Effect.timeout(PROVIDER_ORPHAN_INVENTORY_TIMEOUT),
        );
        yield* refreshRuntimeOwnerHeartbeats(sessions, adapters);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider.runtime.owner-heartbeat-cycle-failed", {
            cause: Cause.pretty(cause),
          }),
        ),
      );
    }
  }).pipe(Effect.forkScoped);

  const prepareFailedRootRecovery: NonNullable<ProviderServiceShape["prepareFailedRootRecovery"]> =
    Effect.fn("prepareFailedRootRecovery")(function* (rawInput) {
      const input = yield* decodePrivateInputOrValidationError({
        operation: "ProviderService.prepareFailedRootRecovery",
        schema: ProviderPrepareFailedRootRecoveryInput,
        payload: rawInput,
      });
      const routed = yield* resolveRoutableSession({
        threadId: input.request.threadId,
        operation: "ProviderService.prepareFailedRootRecovery",
        allowRecovery: false,
        requiredProvider: ProviderDriverKind.make("codex"),
      });
      if (
        input.request.expectedFailedRoot?.restartSession !== true ||
        input.request.expectedFailedRoot.providerInstanceId !== routed.instanceId ||
        input.request.expectedFailedRoot.observedAt === undefined ||
        routed.adapter.capabilities.codexPhasedFailedRootRecovery !== true ||
        routed.adapter.prepareFailedRootRecovery === undefined ||
        routed.adapter.readFailedRootRecovery === undefined ||
        routed.adapter.cancelFailedRootRecovery === undefined
      )
        return yield* toValidationError(
          "ProviderService.prepareFailedRootRecovery",
          "The exact provider owner does not support private phased Codex recovery.",
        );
      return yield* routed.adapter.prepareFailedRootRecovery(input);
    });
  const readFailedRootRecovery: NonNullable<ProviderServiceShape["readFailedRootRecovery"]> =
    Effect.fn("readFailedRootRecovery")(function* (rawInput) {
      const input = yield* decodePrivateInputOrValidationError({
        operation: "ProviderService.readFailedRootRecovery",
        schema: ProviderReadFailedRootRecoveryInput,
        payload: rawInput,
      });
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.readFailedRootRecovery",
        allowRecovery: false,
        requiredProvider: ProviderDriverKind.make("codex"),
      });
      if (
        routed.adapter.capabilities.codexPhasedFailedRootRecovery !== true ||
        routed.adapter.readFailedRootRecovery === undefined
      )
        return yield* toValidationError(
          "ProviderService.readFailedRootRecovery",
          "The exact provider owner does not support private phased Codex recovery.",
        );
      return yield* routed.adapter.readFailedRootRecovery(input);
    });
  const cancelFailedRootRecovery: NonNullable<ProviderServiceShape["cancelFailedRootRecovery"]> =
    Effect.fn("cancelFailedRootRecovery")(function* (rawInput) {
      const input = yield* decodePrivateInputOrValidationError({
        operation: "ProviderService.cancelFailedRootRecovery",
        schema: ProviderReadFailedRootRecoveryInput,
        payload: rawInput,
      });
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.cancelFailedRootRecovery",
        allowRecovery: false,
        requiredProvider: ProviderDriverKind.make("codex"),
      });
      if (
        routed.adapter.capabilities.codexPhasedFailedRootRecovery !== true ||
        routed.adapter.cancelFailedRootRecovery === undefined
      )
        return yield* toValidationError(
          "ProviderService.cancelFailedRootRecovery",
          "The exact provider owner does not support private phased Codex recovery.",
        );
      return yield* routed.adapter.cancelFailedRootRecovery(input);
    });

  const getCapabilities: ProviderServiceShape["getCapabilities"] = (instanceId) =>
    Effect.gen(function* () {
      const wait = Option.isSome(statusRegistry)
        ? statusRegistry.value.awaitInstanceInitialRefresh
        : undefined;
      while (true) {
        const qualifiedInstance = wait ? yield* wait(instanceId) : undefined;
        const adapter = yield* registry.getByInstance(instanceId);
        // A replacement can race the completed wait. Never return its old
        // predecessor's capability, or read an unqualified heir's adapter.
        if (wait && qualifiedInstance?.adapter !== adapter) continue;
        return adapter.capabilities;
      }
    });

  const getInstanceInfo: ProviderServiceShape["getInstanceInfo"] = (instanceId) =>
    registry.getInstanceInfo(instanceId);

  const compactThread: NonNullable<ProviderServiceShape["compactThread"]> = Effect.fn(
    "compactThread",
  )(function* (rawInput) {
    const operation = "ProviderService.compactThread";
    const input = yield* decodeInputOrValidationError({
      operation,
      schema: ProviderCompactThreadInput,
      payload: rawInput,
    });
    const routed = yield* resolveRoutableSession({
      threadId: input.threadId,
      operation,
      // Compaction must operate on the materialized conversation, never
      // create or recover a replacement merely to perform this control action.
      allowRecovery: false,
    });
    if (
      routed.instanceId !== input.providerInstanceId ||
      routed.adapter.capabilities.manualCompaction !== "supported" ||
      !routed.adapter.compactThread
    ) {
      return yield* toValidationError(
        operation,
        "This conversation's provider does not support manual compaction.",
      );
    }
    const sessions = yield* routed.adapter.listSessions();
    const session = sessions.find((candidate) => candidate.threadId === input.threadId);
    if (!session || session.status !== "ready" || session.activeTurnId) {
      return yield* toValidationError(
        operation,
        "Wait for the current turn to finish before compacting.",
      );
    }
    yield* routed.adapter.compactThread(input.threadId);
  });

  const requireGoalAdapter = Effect.fn("requireGoalAdapter")(function* (input: {
    readonly threadId: ThreadId;
    readonly operation: string;
  }) {
    const routed = yield* resolveRoutableSession({
      threadId: input.threadId,
      operation: input.operation,
      allowRecovery: true,
    });
    if (
      routed.adapter.capabilities.threadGoals !== "supported" ||
      routed.adapter.getGoal === undefined ||
      routed.adapter.setGoal === undefined ||
      routed.adapter.clearGoal === undefined
    ) {
      return yield* toValidationError(
        input.operation,
        `Provider '${routed.adapter.provider}' does not support durable thread goals`,
      );
    }
    return {
      ...routed,
      getGoal: routed.adapter.getGoal,
      setGoal: routed.adapter.setGoal,
      clearGoal: routed.adapter.clearGoal,
    };
  });

  const getGoal: NonNullable<ProviderServiceShape["getGoal"]> = Effect.fn("getGoal")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.getGoal",
        schema: ProviderThreadGoalGetInput,
        payload: rawInput,
      });
      const routed = yield* requireGoalAdapter({
        threadId: input.threadId,
        operation: "ProviderService.getGoal",
      });
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "get-goal",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
      });
      return yield* routed.getGoal(input.threadId);
    },
  );

  const setGoal: NonNullable<ProviderServiceShape["setGoal"]> = Effect.fn("setGoal")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.setGoal",
        schema: ProviderThreadGoalSetInput,
        payload: rawInput,
      });
      if (
        input.objective !== undefined &&
        input.objective !== null &&
        Array.from(input.objective).length > PROVIDER_THREAD_GOAL_MAX_OBJECTIVE_CODE_POINTS
      ) {
        return yield* toValidationError(
          "ProviderService.setGoal",
          `Goal objective exceeds ${PROVIDER_THREAD_GOAL_MAX_OBJECTIVE_CODE_POINTS} Unicode code points`,
        );
      }
      const routed = yield* requireGoalAdapter({
        threadId: input.threadId,
        operation: "ProviderService.setGoal",
      });
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "set-goal",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
        // Goal objectives are user content and must not enter traces.
        "provider.goal.objective_present": input.objective !== undefined,
        "provider.goal.status": input.status ?? "unchanged",
        "provider.goal.token_budget": input.tokenBudget ?? "unchanged",
      });
      return yield* routed.setGoal(input);
    },
  );

  const clearGoal: NonNullable<ProviderServiceShape["clearGoal"]> = Effect.fn("clearGoal")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.clearGoal",
        schema: ProviderThreadGoalClearInput,
        payload: rawInput,
      });
      const routed = yield* requireGoalAdapter({
        threadId: input.threadId,
        operation: "ProviderService.clearGoal",
      });
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "clear-goal",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
      });
      return yield* routed.clearGoal(input.threadId);
    },
  );

  const readThread: NonNullable<ProviderServiceShape["readThread"]> = Effect.fn("readThread")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.readThread",
        schema: ProviderReadThreadInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.readThread",
          allowRecovery: true,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "read-thread",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
        });
        const snapshot = yield* routed.adapter.readThread(routed.threadId);
        return {
          provider: routed.adapter.provider,
          providerInstanceId: routed.instanceId,
          snapshot,
        };
      }).pipe(
        withMetrics({
          counter: providerTurnsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "read-thread",
            }),
        }),
      );
    },
  );

  const readSubagentDetail: ProviderServiceShape["readSubagentDetail"] = Effect.fn(
    "readSubagentDetail",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.readSubagentDetail",
      schema: ProviderReadSubagentDetailInput,
      payload: rawInput,
    });
    const historyBindingOption = yield* directory.getSubagentHistoryBinding({
      threadId: input.threadId,
      turnId: input.turnId,
      subagentId: input.subagentId,
      historyId: input.historyId ?? null,
    });
    const historyBinding = Option.getOrUndefined(historyBindingOption);
    if (historyBinding === undefined) {
      return yield* toValidationError(
        "ProviderService.readSubagentDetail",
        "No immutable provider history binding exists for the selected subagent.",
      );
    }
    const adapter = yield* registry.getByInstance(historyBinding.providerInstanceId);
    if (adapter.provider !== historyBinding.providerName) {
      return yield* toValidationError(
        "ProviderService.readSubagentDetail",
        "The configured provider instance does not match the persisted subagent history binding.",
      );
    }
    if (adapter.readSubagentDetail === undefined) {
      return yield* toValidationError(
        "ProviderService.readSubagentDetail",
        "The selected provider does not expose verified subagent transcript history.",
      );
    }

    // Do not attach the provider child id or returned text to tracing. Both are
    // provider-owned user data; only stable Cafe identity and finite counts are
    // safe diagnostics for this operation.
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "read-subagent-detail",
      "provider.kind": historyBinding.providerName,
      "provider.thread_id": input.threadId,
    });
    const detail = yield* adapter.readSubagentDetail(input.threadId, input.subagentId, {
      resumeCursor: historyBinding.resumeCursor,
      ...(historyBinding.cwd ? { cwd: historyBinding.cwd } : {}),
      ...(input.historyId ? { historyId: input.historyId } : {}),
    });
    const publicDetail = yield* makePublicProviderSubagentDetailBody(detail);
    return {
      provider: historyBinding.providerName,
      providerInstanceId: historyBinding.providerInstanceId,
      messages: publicDetail.messages,
      gaps: publicDetail.gaps,
      truncated: publicDetail.truncated,
      ...(publicDetail.activities !== undefined ? { activities: publicDetail.activities } : {}),
      ...(publicDetail.activityHistoryIncomplete !== undefined
        ? { activityHistoryIncomplete: publicDetail.activityHistoryIncomplete }
        : {}),
      ...(publicDetail.historyIncomplete !== undefined
        ? { historyIncomplete: publicDetail.historyIncomplete }
        : {}),
    };
  });

  const rollbackConversation: ProviderServiceShape["rollbackConversation"] = Effect.fn(
    "rollbackConversation",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.rollbackConversation",
      schema: ProviderRollbackConversationInput,
      payload: rawInput,
    });
    if (input.numTurns === 0) {
      return;
    }
    let metricProvider = "unknown";
    return yield* Effect.gen(function* () {
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.rollbackConversation",
        allowRecovery: true,
      });
      metricProvider = routed.adapter.provider;
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "rollback-conversation",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
        "provider.rollback_turns": input.numTurns,
      });
      yield* routed.adapter.rollbackThread(routed.threadId, input.numTurns);
    }).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        outcomeAttributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "rollback",
          }),
      }),
    );
  });

  const prepareConversationRollback: NonNullable<
    ProviderServiceShape["prepareConversationRollback"]
  > = (rawInput) =>
    withThreadLifecycleLock(
      rawInput.threadId,
      Effect.gen(function* () {
        const input = yield* decodeInputOrValidationError({
          operation: "ProviderService.prepareConversationRollback",
          schema: ProviderPrepareConversationRollbackInput,
          payload: rawInput,
        });
        const store = directory.rewinds;
        if (!store || (yield* Ref.get(hardDeleteRetiredThreadIds)).has(input.threadId))
          return yield* rewindRefused();
        const previous = yield* readRewind(input.threadId);
        if (isPendingConversationRewind(previous)) {
          if (
            previous?.operationId === input.operationId &&
            previous.firstRemovedTurnId === input.firstRemovedTurnId &&
            previous.numTurns === input.numTurns &&
            previous.retainedTurnCount === input.retainedTurnCount &&
            previous.expectedControlSequence === input.expectedControlSequence &&
            previous.phase === "prepared"
          )
            return;
          return yield* rewindUnknown();
        }
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.prepareConversationRollback",
          allowRecovery: false,
        });
        if (routed.adapter.provider !== "claudeAgent" || !routed.adapter.prepareRollbackThread)
          return yield* rewindRefused();
        if (runtimeRestartsInProgress.has(routed.instanceId)) return yield* rewindRefused();
        const liveSession = (yield* routed.adapter.listSessions()).find(
          (session) => session.threadId === input.threadId,
        );
        const persistedPayload = isRecord(routed.binding.runtimePayload)
          ? routed.binding.runtimePayload
          : null;
        const persistedCwd = readPersistedCwd(routed.binding.runtimePayload);
        const persistedModel = readPersistedString(routed.binding.runtimePayload, "model");
        const persistedModelSelection = readPersistedModelSelection(routed.binding.runtimePayload);
        const isCold = liveSession === undefined;
        let original: ProviderSession | undefined;
        if (liveSession !== undefined) {
          original = liveSession;
          if (original.status !== "ready" || original.activeTurnId || !original.subagentRuntimeId) {
            return yield* rewindRefused();
          }
        } else if (
          routed.binding.status === "stopped" &&
          routed.binding.providerInstanceId === routed.instanceId &&
          persistedPayload?.activeTurnId == null &&
          persistedCwd !== undefined &&
          routed.binding.resumeCursor !== undefined &&
          routed.binding.resumeCursor !== null
        ) {
          const sessionTimestamp = DateTime.formatIso(yield* DateTime.now);
          original = {
            provider: routed.binding.provider,
            providerInstanceId: routed.instanceId,
            threadId: input.threadId,
            status: "closed",
            runtimeMode: routed.binding.runtimeMode ?? "full-access",
            cwd: persistedCwd,
            ...(persistedModel ? { model: persistedModel } : {}),
            ...(persistedModelSelection ? { modelSelection: persistedModelSelection } : {}),
            resumeCursor: routed.binding.resumeCursor,
            createdAt: sessionTimestamp,
            updatedAt: sessionTimestamp,
          };
        }
        if (!original) return yield* rewindRefused();
        // Compare-and-set the exact durable owner/control before touching the
        // query. All ordinary writers and all later provider operations are now
        // fenced until the matching transaction finishes or definitively aborts.
        if (!(yield* store.reserve(input, original).pipe(Effect.mapError(rewindPersistenceError))))
          return yield* rewindRefused();
        const candidate = yield* routed.adapter
          .prepareRollbackThread(input.threadId, input.numTurns, {
            firstRemovedTurnId: input.firstRemovedTurnId,
            retainedTurnCount: input.retainedTurnCount,
            ...(isCold ? { coldSession: original } : {}),
          })
          .pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                if (
                  isProviderRewindOutcomeUnknown(error) ||
                  !isProviderAdapterValidationError(error)
                )
                  return yield* rewindUnknown();
                if (!(yield* store.refuse(input).pipe(Effect.mapError(rewindUnknown))))
                  return yield* rewindUnknown();
                return yield* Effect.fail(error);
              }),
            ),
          );
        if (
          candidate.threadId !== original.threadId ||
          candidate.provider !== original.provider ||
          candidate.providerInstanceId !== original.providerInstanceId ||
          candidate.cwd !== original.cwd ||
          candidate.status !== "closed" ||
          candidate.activeTurnId !== undefined ||
          candidate.subagentRuntimeId !== undefined
        ) {
          return yield* rewindUnknown();
        }
        if (!(yield* store.prepared(input, candidate).pipe(Effect.mapError(rewindUnknown))))
          return yield* rewindUnknown();
      }),
    );

  const commitConversationRollback: NonNullable<
    ProviderServiceShape["commitConversationRollback"]
  > = (rawInput) =>
    withThreadLifecycleLock(
      rawInput.threadId,
      Effect.gen(function* () {
        const input = yield* decodeInputOrValidationError({
          operation: "ProviderService.commitConversationRollback",
          schema: ProviderConversationRewindIdentity,
          payload: rawInput,
        });
        const store = directory.rewinds;
        const state = yield* readRewind(input.threadId);
        if (!store || !state || state.operationId !== input.operationId)
          return yield* rewindRefused();
        if (state.phase === "committed" || state.phase === "finished") return;
        if (state.phase !== "prepared") return yield* rewindUnknown();
        if (!(yield* store.commit(input).pipe(Effect.mapError(rewindUnknown)))) {
          // Another authenticated coordinator may have committed the same
          // operation through a separate SQLite connection. A failed CAS alone
          // is not permission to compensate files against an already-switched
          // native cursor. Re-observe the exact durable operation first.
          const observed = yield* readRewind(input.threadId).pipe(Effect.mapError(rewindUnknown));
          if (!observed || observed.operationId !== input.operationId)
            return yield* rewindUnknown();
          if (observed.phase === "committed" || observed.phase === "finished") return;
          // A still-prepared operation lost its monotonic control-sequence
          // authority and has not changed the durable native cursor. Every
          // other transition is inconclusive and must preserve recovery.
          return yield* observed.phase === "prepared" ? rewindRefused() : rewindUnknown();
        }
      }),
    );

  const finishConversationRollback: NonNullable<
    ProviderServiceShape["finishConversationRollback"]
  > = (rawInput) =>
    withThreadLifecycleLock(
      rawInput.threadId,
      Effect.gen(function* () {
        const input = yield* decodeInputOrValidationError({
          operation: "ProviderService.finishConversationRollback",
          schema: ProviderFinishConversationRollbackInput,
          payload: rawInput,
        });
        const store = directory.rewinds;
        const state = yield* readRewind(input.threadId);
        if (!store || !state || state.operationId !== input.operationId)
          return yield* rewindUnknown();
        if (state.phase === (input.outcome === "committed" ? "finished" : "aborted")) return;
        if (!(yield* store.finish(input).pipe(Effect.mapError(rewindUnknown))))
          return yield* rewindUnknown();
      }),
    );

  const runStopAll = Effect.fn("runStopAll")(function* () {
    const currentAdapters = yield* getAdapterEntries;
    const stopAllTimestamp = yield* nowIso;
    const activeSessions = yield* Effect.forEach(currentAdapters, ([instanceId, adapter]) =>
      adapter.listSessions().pipe(
        Effect.map((sessions) =>
          sessions.map((session) => ({
            ...session,
            providerInstanceId: instanceId,
          })),
        ),
      ),
    ).pipe(Effect.map((sessionsByAdapter) => sessionsByAdapter.flatMap((sessions) => sessions)));

    // Persist the stop boundary before asking adapters to tear down processes.
    // Finalizers can be interrupted by desktop shutdown, process death, or an
    // adapter-specific stop failure. Writing "stopped + no active turn" first
    // prevents the next backend from advertising a live steerable turn for a
    // Codex/Claude process Cafe no longer owns; the durable resume cursor still
    // lets the next user message reopen the provider thread in a fresh runtime.
    yield* Effect.forEach(activeSessions, (session) =>
      persistUnlessThreadRetired(
        session.threadId,
        directory.upsert({
          threadId: session.threadId,
          provider: session.provider,
          providerInstanceId: session.providerInstanceId,
          runtimeMode: session.runtimeMode,
          status: "stopped",
          ...(session.resumeCursor !== undefined ? { resumeCursor: session.resumeCursor } : {}),
          runtimePayload: {
            cwd: session.cwd ?? null,
            additionalDirectories: session.additionalDirectories ?? [],
            model: session.model ?? null,
            activeTurnId: null,
            lastError: session.provider === "axiom" ? null : (session.lastError ?? null),
            lastRuntimeEvent: "provider.stopAll",
            lastRuntimeEventAt: stopAllTimestamp,
          },
        }),
      ),
    ).pipe(Effect.asVoid);
    const activeThreadIds = new Set(activeSessions.map((session) => session.threadId));
    const bindings = yield* directory.listBindings().pipe(Effect.orElseSucceed(() => []));
    yield* Effect.forEach(bindings, (binding) =>
      Effect.gen(function* () {
        if (
          binding.status === "stopped" ||
          (isForeignOwnedActiveBinding(binding) && !activeThreadIds.has(binding.threadId))
        ) {
          return yield* Effect.void;
        }
        const providerInstanceId = dieOnMissingBindingInstanceId(
          "ProviderService.stopAll",
          binding,
        );
        return yield* persistUnlessThreadRetired(
          binding.threadId,
          directory.upsert({
            threadId: binding.threadId,
            provider: binding.provider,
            providerInstanceId,
            status: "stopped",
            runtimePayload: {
              activeTurnId: null,
              lastRuntimeEvent: "provider.stopAll",
              lastRuntimeEventAt: stopAllTimestamp,
            },
          }),
        );
      }),
    ).pipe(Effect.asVoid);
    yield* Effect.forEach(
      currentAdapters,
      ([instanceId, adapter]) =>
        adapter.stopAll().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("provider.session.stop-all-failed", {
              provider: adapter.provider,
              providerInstanceId: instanceId,
              cause,
            }),
          ),
        ),
      { discard: true },
    );
  });

  yield* Effect.addFinalizer(() =>
    runStopAll().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to stop provider service", { cause: Cause.pretty(cause) }),
      ),
    ),
  );

  const controlTask: NonNullable<ProviderServiceShape["controlTask"]> = (rawInput) =>
    whileThreadAcceptsProviderWork({
      operation: "ProviderService.controlTask",
      threadId: rawInput.threadId,
      effect: Effect.gen(function* () {
        const input = yield* decodeInputOrValidationError({
          operation: "ProviderService.controlTask",
          schema: ProviderTaskControlInput,
          payload: rawInput,
        });
        yield* assertNoRewind(input.threadId, "ProviderService.controlTask");
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.controlTask",
          allowRecovery: false,
        });
        if (
          !routed.isActive ||
          routed.instanceId !== input.providerInstanceId ||
          !routed.adapter.controlTask ||
          !directory.taskControls
        ) {
          return yield* toValidationError(
            "ProviderService.controlTask",
            "This task no longer has a controllable live provider session.",
          );
        }
        // Record the immutable action before native I/O. A transport failure is
        // ambiguous: never automatically repeat it, and never invent a terminal
        // task event from an acknowledgement. Native lifecycle edges settle UI.
        return yield* directory.taskControls.run(
          input,
          Effect.suspend(() => routed.adapter.controlTask!(input)).pipe(
            // SDK control promises may outlive a lost process/connection. Bound
            // caller waiting, while the durable receipt makes late/unknown ACKs
            // non-replayable. This is not evidence that the worker was stopped.
            Effect.timeout(15_000),
            Effect.catchCause(() => Effect.succeed({ status: "unknown" as const })),
          ),
        );
      }),
    });

  return {
    loginProvider: (input) =>
      Effect.gen(function* () {
        const adapter = yield* registry.getByInstance(input.instanceId);
        if (!adapter.login)
          return yield* new ProviderAdapterValidationError({
            provider: adapter.provider,
            operation: "loginProvider",
            issue: "Native account login is unavailable for this provider.",
          });
        const outcome = yield* adapter.login();
        return {
          instanceId: input.instanceId,
          provider: adapter.provider,
          command: adapter.provider === "codex" ? "codex login" : "AstreaAI native sign-in",
          outcome,
          message:
            outcome === "authenticated"
              ? "Already signed in. Provider status has been refreshed."
              : "Opened native sign-in in your browser.",
        };
      }),
    manageMcp: (input) =>
      Effect.gen(function* () {
        const adapter = yield* registry.getByInstance(input.instanceId);
        if (!adapter.manageMcp || !(yield* adapter.hasSession(input.threadId)))
          return { state: null };
        return yield* adapter.manageMcp(input);
      }),
    computerUse: (input) =>
      Effect.gen(function* () {
        const adapter = yield* registry.getByInstance(input.instanceId);
        if (adapter.provider !== "codex" || !adapter.computerUse) return { report: null };
        return yield* adapter.computerUse(input);
      }),
    readSecurity: (input) =>
      Effect.gen(function* () {
        const adapter = yield* registry.getByInstance(input.instanceId);
        return adapter.readSecurity ? yield* adapter.readSecurity(input) : { report: null };
      }),
    refreshSecurity: (input) =>
      Effect.gen(function* () {
        const adapter = yield* registry.getByInstance(input.instanceId);
        if (!adapter.refreshSecurity || !(yield* adapter.hasSession(input.threadId)))
          return { report: null };
        return yield* adapter.refreshSecurity(input);
      }),
    controlTask,
    prepareConversationRollback,
    commitConversationRollback,
    finishConversationRollback,
    startSession: (threadId, input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.startSession",
        threadId,
        effect: startSession(threadId, input),
      }),
    forkSession: (input) =>
      whileThreadsAcceptProviderWork({
        operation: "ProviderService.forkSession",
        threadIds: [input.sourceThreadId, input.targetThreadId],
        effect: forkSession(input),
      }),
    discardSessionFork: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.discardSessionFork",
        threadId: input.fork.targetThreadId,
        effect: discardSessionFork(input),
      }),
    compactThread: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.compactThread",
        threadId: input.threadId,
        effect: compactThread(input),
      }),
    sendTurn: (input) =>
      hasPrivatePreparedSend(input)
        ? decodePrivateInputOrValidationError({
            operation: "ProviderService.sendTurn",
            schema: ProviderSendTurnInput,
            payload: input,
          }).pipe(
            Effect.flatMap((parsed) =>
              whileThreadAcceptsProviderWork({
                operation: "ProviderService.sendTurn",
                threadId: parsed.threadId,
                effect: sendTurn(parsed),
              }),
            ),
          )
        : whileThreadAcceptsProviderWork({
            operation: "ProviderService.sendTurn",
            threadId: input.threadId,
            effect: sendTurn(input),
          }),
    prepareFailedRootRecovery: (input) =>
      decodePrivateInputOrValidationError({
        operation: "ProviderService.prepareFailedRootRecovery",
        schema: ProviderPrepareFailedRootRecoveryInput,
        payload: input,
      }).pipe(
        Effect.flatMap((parsed) =>
          whileThreadAcceptsProviderWork({
            operation: "ProviderService.prepareFailedRootRecovery",
            threadId: parsed.request.threadId,
            effect: prepareFailedRootRecovery(parsed),
          }),
        ),
      ),
    readFailedRootRecovery: (input) =>
      decodePrivateInputOrValidationError({
        operation: "ProviderService.readFailedRootRecovery",
        schema: ProviderReadFailedRootRecoveryInput,
        payload: input,
      }).pipe(
        Effect.flatMap((parsed) =>
          whileThreadAcceptsProviderWork({
            operation: "ProviderService.readFailedRootRecovery",
            threadId: parsed.threadId,
            effect: readFailedRootRecovery(parsed),
          }),
        ),
      ),
    cancelFailedRootRecovery: (input) => cancelFailedRootRecovery(input),
    steerTurn: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.steerTurn",
        threadId: input.threadId,
        effect: steerTurn(input),
      }),
    interruptTurn: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.interruptTurn",
        threadId: input.threadId,
        effect: interruptTurn(input),
      }),
    respondToRequest: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.respondToRequest",
        threadId: input.threadId,
        effect: respondToRequest(input),
      }),
    respondToUserInput: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.respondToUserInput",
        threadId: input.threadId,
        effect: respondToUserInput(input),
      }),
    snoozeUserInput: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.snoozeUserInput",
        threadId: input.threadId,
        effect: snoozeUserInput(input),
      }),
    respondToInteraction: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.respondToInteraction",
        threadId: input.threadId,
        effect: respondToInteraction(input),
      }),
    resolveInteractionUrl: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.resolveInteractionUrl",
        threadId: input.threadId,
        effect: resolveInteractionUrl(input),
      }),
    stopSession: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.stopSession",
        threadId: input.threadId,
        effect: stopSession(input),
      }),
    reapIdleCodexSession: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.reapIdleCodexSession",
        threadId: input.threadId,
        effect: reapIdleSession(input, "codex", "ProviderService.reapIdleCodexSession"),
      }),
    reapIdleMuseSession: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.reapIdleMuseSession",
        threadId: input.threadId,
        effect: reapIdleSession(input, "muse", "ProviderService.reapIdleMuseSession"),
      }),
    reapIdleGeminiSession: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.reapIdleGeminiSession",
        threadId: input.threadId,
        effect: reapIdleSession(input, "gemini", "ProviderService.reapIdleGeminiSession"),
      }),
    reapIdleClaudeSession: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.reapIdleClaudeSession",
        threadId: input.threadId,
        effect: reapIdleSession(input, "claudeAgent", "ProviderService.reapIdleClaudeSession"),
      }),
    reapIdleSessionForDrain: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.reapIdleSessionForDrain",
        threadId: input.threadId,
        effect: reapIdleSession(input, undefined, "ProviderService.reapIdleSessionForDrain"),
      }),
    quiesceThreadForHardDelete,
    restartProviderRuntime,
    listSessions,
    listAllLiveSessions,
    getSession,
    getCapabilities,
    getInstanceInfo,
    getGoal: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.getGoal",
        threadId: input.threadId,
        effect: getGoal(input),
      }),
    setGoal: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.setGoal",
        threadId: input.threadId,
        effect: setGoal(input),
      }),
    clearGoal: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.clearGoal",
        threadId: input.threadId,
        effect: clearGoal(input),
      }),
    readThread: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.readThread",
        threadId: input.threadId,
        effect: readThread(input),
      }),
    readSubagentDetail: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.readSubagentDetail",
        threadId: input.threadId,
        effect: readSubagentDetail(input),
      }),
    rollbackConversation: (input) =>
      whileThreadAcceptsProviderWork({
        operation: "ProviderService.rollbackConversation",
        threadId: input.threadId,
        effect: rollbackConversation(input),
      }),
    // Each access creates a fresh PubSub subscription so that multiple
    // consumers (ProviderRuntimeIngestion, CheckpointReactor, etc.) each
    // independently receive all runtime events.
    get streamEvents(): ProviderServiceShape["streamEvents"] {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
  } satisfies ProviderServiceShape;
});

export const ProviderServiceLive = Layer.effect(ProviderService, makeProviderService());

export function makeProviderServiceLive(options?: ProviderServiceLiveOptions) {
  return Layer.effect(ProviderService, makeProviderService(options));
}
