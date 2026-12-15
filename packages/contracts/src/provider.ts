import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  ApprovalRequestId,
  EventId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProviderItemId,
  SubagentRuntimeId,
  ThreadId,
  TurnId,
} from "./baseSchemas.ts";
import {
  ChatAttachment,
  ModelSelection,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderApprovalDecision,
  ProviderApprovalPolicy,
  ProviderInteractionMode,
  ProviderRequestKind,
  ProviderSandboxMode,
  ProviderUserInputAnswers,
  RuntimeMode,
  ScheduledSteerTarget,
  ThreadForkMessageCutoff,
} from "./orchestration.ts";
import { ProviderInstanceId, ProviderDriverKind } from "./providerInstance.ts";
import { MaxConcurrentSubagents } from "./subagentLimits.ts";
import { ProviderUserInputUnanswered, hasDisjointUserInputAnswers } from "./providerUserInput.ts";
import { CodexContextWindowOverride, CodexPostTurnPercent } from "./codexContextWindow.ts";
import { RemovedCodexReviewField } from "./codexReview.ts";
import {
  ProviderDeliveryPriority,
  ProviderPrioritySessionBinding,
} from "./providerTaskControls.ts";
import { ProviderCommandCatalog } from "./providerCommands.ts";
import { ProviderSessionQuotaReport } from "./providerQuota.ts";
import { ProviderTaskOwner } from "./providerTaskOwnership.ts";
import { CodexCompactionObservation } from "./codexCompactionDiagnostics.ts";
import { CodexTransientFailureCategory } from "./providerRuntime.ts";

import { ProviderSecurityReport } from "./providerSecurity.ts";
import { GlobalMcpSessionSelection } from "./globalMcp.ts";
import { AxiomCommand } from "./axiomCommand.ts";

const ProviderSessionStatus = Schema.Literals([
  "connecting",
  "ready",
  "running",
  "error",
  "closed",
]);

export const ProviderSession = Schema.Struct({
  provider: ProviderDriverKind,
  securityReport: Schema.optional(ProviderSecurityReport),
  globalMcpSelection: Schema.optional(GlobalMcpSessionSelection),
  // Volatile metadata from this exact query, never an account-global catalog.
  commandCatalog: Schema.optional(ProviderCommandCatalog),
  // Passive metadata from this exact native query. Never persist or hydrate it
  // as account authority; an absent field is legacy/no report, not zero usage.
  quotaReport: Schema.optional(ProviderSessionQuotaReport),
  commandCatalogConfigurationKey: Schema.optional(
    Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  ),
  // Minted by the actual native context. Omission is legacy unknown, never a
  // claim that saved task progress belongs to the currently connected runtime.
  subagentRuntimeId: Schema.optional(SubagentRuntimeId),
  // Optional during the driver/instance migration. Once every producer
  // populates it (post-slice-4), routing flips to instance-id-only and the
  // legacy `provider` field is removed.
  providerInstanceId: Schema.optional(ProviderInstanceId),
  status: ProviderSessionStatus,
  runtimeMode: RuntimeMode,
  // Provider-owned interaction policy currently materialized in the session.
  // Optional keeps older detached daemon snapshots decodable.
  interactionMode: Schema.optional(ProviderInteractionMode),
  cwd: Schema.optional(TrimmedNonEmptyString),
  additionalDirectories: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  model: Schema.optional(TrimmedNonEmptyString),
  // Provider-owned effective selection, including model traits such as
  // reasoning effort. This lets orchestration compare a requested selection
  // with the process that is actually materialized instead of relying on a
  // renderer draft or an in-memory command cache after backend recovery.
  modelSelection: Schema.optional(ModelSelection),
  // Missing is legacy unknown; null means no explicit process override was
  // materialized. A number records configured policy, not universal enforcement.
  maxConcurrentSubagents: Schema.optional(Schema.NullOr(MaxConcurrentSubagents)),
  // Recorded Cafe native override, never the provider's effective capacity.
  // Absent is legacy unknown; null positively records no Cafe numeric key.
  codexContextWindowOverride: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  // Exact nominal auto-compaction request sent by this native opening, not the
  // provider's resolved threshold. Null positively records omission; a legacy
  // runtime missing this field has unknown pairing even if its context matches.
  codexAutoCompactTokenLimit: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  // Evidence of an acknowledged opening. Null records native inheritance,
  // while an older owner may have provided no evidence at all.
  codexPostTurnCompactThresholdPercent: Schema.optional(
    Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  ),
  threadId: ThreadId,
  resumeCursor: Schema.optional(Schema.Unknown),
  // Server-owned read-only history coordinates, distinct from permission to
  // resume a conversation. Claude can identify persisted child history during
  // an unfinished first turn, before publishing a durable resume checkpoint.
  // Never project this private native identity into renderer session metadata.
  // Older daemons omit it and must not have their live root guessed instead.
  subagentHistoryResumeCursor: Schema.optional(
    Schema.Struct({ resume: Schema.String.check(Schema.isUUID()) }),
  ),
  activeTurnId: Schema.optional(TurnId),
  // Volatile native backpressure (for example, compaction). It can only
  // postpone a reminder, never authorize delivery.
  scheduledSteerBlocked: Schema.optional(Schema.Boolean),
  // Fresh Codex runtime evidence, not a durable or renderer-authored override.
  // Aggregate child work can keep activeTurnId running after its native root
  // has completed. Older daemons omit this proof and retain conservative routing.
  codexRootTurnCompletion: Schema.optional(
    Schema.Struct({
      turnId: TurnId,
      providerThreadId: TrimmedNonEmptyString,
      observedAt: IsoDateTime,
    }),
  ),
  // Fresh owner-only evidence for an exact failed root in a still-open native
  // context. Never persist this as an authorization or infer it from lastError.
  codexRootTurnFailure: Schema.optional(
    Schema.Struct({
      turnId: TurnId,
      providerThreadId: TrimmedNonEmptyString,
      observedAt: IsoDateTime,
      category: Schema.optional(CodexTransientFailureCategory),
    }),
  ),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  lastError: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderSession = typeof ProviderSession.Type;

const ROLLBACK_SUPPORTED_PROVIDERS = new Set<string>(["codex", "claudeAgent", "grok", "opencode"]);

export function providerSupportsConversationRollback(
  provider: ProviderDriverKind | string | null | undefined,
): boolean {
  return typeof provider === "string" && ROLLBACK_SUPPORTED_PROVIDERS.has(provider);
}

/** Internal cross-store rewind transaction identity; never provider-authored. */
export const ProviderConversationRewindIdentity = Schema.Struct({
  threadId: ThreadId,
  operationId: Schema.String.check(Schema.isUUID()),
});
export const ProviderPrepareConversationRollbackInput = Schema.Struct({
  ...ProviderConversationRewindIdentity.fields,
  numTurns: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
  firstRemovedTurnId: TurnId,
  retainedTurnCount: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  expectedControlSequence: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
});
export type ProviderPrepareConversationRollbackInput =
  typeof ProviderPrepareConversationRollbackInput.Type;
export const ProviderFinishConversationRollbackInput = Schema.Struct({
  ...ProviderConversationRewindIdentity.fields,
  outcome: Schema.Literals(["committed", "aborted"]),
  completionCommandId: Schema.optional(Schema.String.check(Schema.isMaxLength(512))),
});
export type ProviderFinishConversationRollbackInput =
  typeof ProviderFinishConversationRollbackInput.Type;
export type ProviderConversationRewindIdentity = typeof ProviderConversationRewindIdentity.Type;

/** Native session labels are bounded metadata, never a second prompt channel. */
export const PROVIDER_SESSION_TITLE_MAX_CHARS = 200;

export const ProviderSessionStartInput = Schema.Struct({
  threadId: ThreadId,
  provider: Schema.optional(ProviderDriverKind),
  // See ProviderSession for the migration story.
  providerInstanceId: Schema.optional(ProviderInstanceId),
  // Optional for older daemon producers and non-title-aware providers. Only
  // fresh native sessions may consume it; resume preserves the provider title.
  title: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(PROVIDER_SESSION_TITLE_MAX_CHARS)),
  ),
  cwd: Schema.optional(TrimmedNonEmptyString),
  additionalDirectories: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  modelSelection: Schema.optional(ModelSelection),
  // Null/omitted delegates to the existing instance/native launch policy.
  maxConcurrentSubagents: Schema.optional(Schema.NullOr(MaxConcurrentSubagents)),
  // Orchestration resolves the chat/account request first. Explicit null
  // clears a previous Cafe runtime fallback; native JSON never receives null.
  codexContextWindowOverride: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  // Resolved by the server for this specific opening only.
  codexPostTurnPercent: Schema.optional(Schema.NullOr(CodexPostTurnPercent)),
  // Internal replacement admission: atomically prove the entire native tree
  // idle before retiring a process for this policy change. Never persist this
  // guard as runtime policy or interpret it as renderer-authored permission.
  requireIdleForSubagentLimitChange: Schema.optional(Schema.Boolean),
  // Parallel internal guard; context changes require the same whole-tree idle proof.
  requireIdleForCodexContextWindowChange: Schema.optional(Schema.Boolean),
  // Omission lets ProviderService recover the same instance's persisted cursor;
  // explicit null requests a fresh native session without reusing persisted state.
  resumeCursor: Schema.optional(Schema.Unknown),
  approvalPolicy: Schema.optional(ProviderApprovalPolicy),
  sandboxMode: Schema.optional(ProviderSandboxMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  runtimeMode: RuntimeMode,
});
export type ProviderSessionStartInput = typeof ProviderSessionStartInput.Type;

/**
 * Create a provider-native branch of one persisted conversation.
 *
 * Cafe thread ids remain the routing identity on both sides of the operation;
 * adapters keep provider-owned thread/session ids inside the returned resume
 * cursor so they never leak into client commands or URLs.
 */
export const ProviderSessionForkInput = Schema.Struct({
  /** Stable idempotency/ownership key supplied by the initiating command. */
  operationId: TrimmedNonEmptyString,
  sourceThreadId: ThreadId,
  /** Exact server-observed source/project event authority; binds retries. */
  sourceVersion: Schema.optional(NonNegativeInt),
  /** Server-resolved source workspace; not supplied by the public fork API. */
  expectedCwd: Schema.optional(TrimmedNonEmptyString),
  messageCutoff: Schema.optional(ThreadForkMessageCutoff),
  /** Authenticated projection candidates; never native IDs or client authority. */
  sourceMessageIds: Schema.optional(Schema.Array(MessageId).check(Schema.isMaxLength(2000))),
  targetThreadId: ThreadId,
  title: TrimmedNonEmptyString,
});
export type ProviderSessionForkInput = typeof ProviderSessionForkInput.Type;

export const ProviderSessionForkResult = Schema.Struct({
  operationId: TrimmedNonEmptyString,
  sourceThreadId: ThreadId,
  messageCutoff: Schema.optional(ThreadForkMessageCutoff),
  retainedMessageIds: Schema.optional(Schema.Array(MessageId).check(Schema.isMaxLength(2000))),
  targetThreadId: ThreadId,
  provider: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  runtimeMode: RuntimeMode,
  interactionMode: Schema.optional(ProviderInteractionMode),
  cwd: Schema.optional(TrimmedNonEmptyString),
  additionalDirectories: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  model: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  maxConcurrentSubagents: Schema.optional(Schema.NullOr(MaxConcurrentSubagents)),
  codexContextWindowOverride: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  resumeCursor: Schema.Unknown,
});
export type ProviderSessionForkResult = typeof ProviderSessionForkResult.Type;

export const ProviderSessionForkDiscardInput = Schema.Struct({
  fork: ProviderSessionForkResult,
});
export type ProviderSessionForkDiscardInput = typeof ProviderSessionForkDiscardInput.Type;

/**
 * Cafe-owned admission for using an unchanged policy in one existing Codex
 * process. This is not native version support, durable resume authority, or
 * permission to apply a limit. Every coordinate must match fresh owner state.
 */
export const ProviderSubagentPolicySession = Schema.Struct({
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
  subagentRuntimeId: SubagentRuntimeId,
  maxConcurrentSubagents: MaxConcurrentSubagents,
});
export type ProviderSubagentPolicySession = typeof ProviderSubagentPolicySession.Type;

/**
 * Proof that a context and compaction pair was already sent to this exact
 * live Codex owner. Numeric capabilities are still required to open another
 * process or change either value.
 */
export const ProviderCodexContextPolicySession = Schema.Struct({
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
  subagentRuntimeId: SubagentRuntimeId,
  codexContextWindowOverride: CodexContextWindowOverride,
  codexAutoCompactTokenLimit: CodexContextWindowOverride,
});
export type ProviderCodexContextPolicySession = typeof ProviderCodexContextPolicySession.Type;

// Reuse the existing guarded field. An older daemon must decode this object
// with the required subagent limit and reject a context-only proof at admission.
export const ProviderPolicyContinuationSession = Schema.Union([
  ProviderCodexContextPolicySession,
  ProviderSubagentPolicySession,
]);
export type ProviderPolicyContinuationSession = typeof ProviderPolicyContinuationSession.Type;

/** Private daemon-only recovery coordinates. Secrets never belong in session
 * projections, debug metadata, durable command bodies or native events. */
export const ProviderFailedRootRecoveryAttemptId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
);
export type ProviderFailedRootRecoveryAttemptId = typeof ProviderFailedRootRecoveryAttemptId.Type;
export const ProviderFailedRootRecoveryCommitment = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{64}(?![\s\S])/u),
);
export type ProviderFailedRootRecoveryCommitment = typeof ProviderFailedRootRecoveryCommitment.Type;
export const ProviderFailedRootRecoverySecret = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{64}(?![\s\S])/u),
);
export type ProviderFailedRootRecoverySecret = typeof ProviderFailedRootRecoverySecret.Type;
export const ProviderFailedRootRecoverySequence = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);
export const ProviderPreparedFailedRootRecovery = Schema.Struct({
  attemptId: ProviderFailedRootRecoveryAttemptId,
  preparationSequence: ProviderFailedRootRecoverySequence,
  requestCommitment: ProviderFailedRootRecoveryCommitment,
  permit: ProviderFailedRootRecoverySecret,
});
export type ProviderPreparedFailedRootRecovery = typeof ProviderPreparedFailedRootRecovery.Type;
export const ProviderFailedRootRecoverySession = Schema.Struct({
  previousSubagentRuntimeId: SubagentRuntimeId,
  subagentRuntimeId: SubagentRuntimeId,
  providerThreadId: TrimmedNonEmptyString,
});
export type ProviderFailedRootRecoverySession = typeof ProviderFailedRootRecoverySession.Type;

export const ProviderSendTurnInput = Schema.Struct({
  threadId: ThreadId,
  axiomCommand: Schema.optional(AxiomCommand),
  /** Explicit Axiom desktop web consent for this message only. */
  axiomWebEnabled: Schema.optional(Schema.Boolean),
  axiomMcpRevision: Schema.optional(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
    ),
  ),
  // Valid only with the owner's additive Cafe continuation-fence guarantee.
  // Missing inventory must refuse, never recover or launch another process.
  expectedSubagentPolicySession: Schema.optional(ProviderPolicyContinuationSession),
  codexReview: RemovedCodexReviewField,
  deliveryPriority: Schema.optional(ProviderDeliveryPriority),
  /** Trusted orchestration provenance; scheduled input must never gain human urgency. */
  inputOrigin: Schema.optional(Schema.Literals(["human", "scheduled"])),
  // Cafe's durable input identity stays internal to the adapter's bounded
  // receipt lease; it is never forwarded as an open-string native policy.
  // Together with the actual committed sequence it can correlate primary
  // native consumption of a normal start or a send reconciled into live steer.
  // Missing legacy metadata remains unknown, never an invented attempt.
  messageId: Schema.optional(MessageId),
  intentSequence: Schema.optional(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
    ),
  ),
  // ProviderService normally reconciles a lagging projection by routing a
  // send into the adapter's active-turn steer path. Terminal-steer recovery is
  // different: its saved message is authorized only as a *new* turn after one
  // exact terminal turn, so a concurrently appearing turn must make the send
  // fail/queue instead of silently becoming the steer target. This field is an
  // authenticated internal transport policy; omission preserves the normal
  // live-steer fallback.
  allowActiveTurnSteerFallback: Schema.optional(Schema.Boolean),
  // Internal final-admission fence for replacing a completed native Codex
  // root while its children are still visible. A newer root must reject this
  // request, never silently receive the saved input as a steer.
  expectedCompletedRootTurnId: Schema.optional(TurnId),
  // Server-only continuation admission. All three coordinates are required;
  // another process resuming the same transcript cannot inherit this proof.
  preparedFailedRootRecovery: Schema.optional(ProviderPreparedFailedRootRecovery),
  expectedFailedRoot: Schema.optional(
    Schema.Struct({
      turnId: TurnId,
      providerThreadId: TrimmedNonEmptyString,
      subagentRuntimeId: SubagentRuntimeId,
      // Internal cold-recovery policy. Legacy callers omit it and retain the
      // existing same-owner continuation boundary. The restart requires the
      // exact immutable failure time as well as its root/process identity.
      restartSession: Schema.optional(Schema.Literal(true)),
      observedAt: Schema.optional(IsoDateTime),
      providerInstanceId: Schema.optional(ProviderInstanceId),
    }),
  ),
  input: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  ),
  attachments: Schema.optional(
    Schema.Array(ChatAttachment).check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS)),
  ),
  modelSelection: Schema.optional(ModelSelection),
  interactionMode: Schema.optional(ProviderInteractionMode),
});
export type ProviderSendTurnInput = typeof ProviderSendTurnInput.Type;

/** Private recovery RPC input; runtime admission rejects a prepared nested request. */
export const ProviderPrepareFailedRootRecoveryInput = Schema.Struct({
  attemptId: ProviderFailedRootRecoveryAttemptId,
  preparationSequence: ProviderFailedRootRecoverySequence,
  request: ProviderSendTurnInput,
  continuationToken: Schema.optional(ProviderFailedRootRecoverySecret),
});
export type ProviderPrepareFailedRootRecoveryInput =
  typeof ProviderPrepareFailedRootRecoveryInput.Type;
export const ProviderReadFailedRootRecoveryInput = Schema.Struct({
  threadId: ThreadId,
  attemptId: ProviderFailedRootRecoveryAttemptId,
  requestCommitment: ProviderFailedRootRecoveryCommitment,
});
export type ProviderReadFailedRootRecoveryInput = typeof ProviderReadFailedRootRecoveryInput.Type;
const failedRootRecoveryCommon = {
  threadId: ThreadId,
  attemptId: ProviderFailedRootRecoveryAttemptId,
  requestCommitment: ProviderFailedRootRecoveryCommitment,
  preparationSequence: ProviderFailedRootRecoverySequence,
};
export const ProviderFailedRootRecoveryPreparation = Schema.Union([
  Schema.Struct({
    ...failedRootRecoveryCommon,
    state: Schema.Literal("preparing"),
    phase: Schema.Literals(["retiring", "opening", "retiring-opening"]),
  }),
  Schema.Struct({
    ...failedRootRecoveryCommon,
    state: Schema.Literal("prepared"),
    phase: Schema.Literal("prepared"),
    providerInstanceId: ProviderInstanceId,
    recoverySession: ProviderFailedRootRecoverySession,
    permit: ProviderFailedRootRecoverySecret,
  }),
  Schema.Struct({
    ...failedRootRecoveryCommon,
    state: Schema.Literal("retryable"),
    phase: Schema.Literal("retired"),
    category: CodexTransientFailureCategory,
    reason: Schema.optional(
      Schema.Literals(["native-transient", "pre-retirement-refusal", "startup-timeout"]),
    ),
    continuationToken: ProviderFailedRootRecoverySecret,
  }),
  Schema.Struct({
    ...failedRootRecoveryCommon,
    state: Schema.Literal("uncertain"),
    phase: Schema.Literals(["retiring", "opening", "retiring-opening"]),
  }),
  Schema.Struct({
    ...failedRootRecoveryCommon,
    state: Schema.Literal("consumed"),
    phase: Schema.Literal("consumed"),
  }),
  Schema.Struct({
    ...failedRootRecoveryCommon,
    state: Schema.Literals(["retired", "unavailable"]),
    phase: Schema.Literal("retired"),
  }),
]);
export type ProviderFailedRootRecoveryPreparation =
  typeof ProviderFailedRootRecoveryPreparation.Type;

export const ProviderSteerTurnInput = Schema.Struct({
  threadId: ThreadId,
  scheduledTarget: Schema.optional(ScheduledSteerTarget),
  inputOrigin: Schema.optional(Schema.Literal("scheduled")),
  // Retained through dispatch so an explicit command is rejected, never
  // downgraded to ordinary steering text by schema stripping.
  axiomCommand: Schema.optional(AxiomCommand),
  axiomWebEnabled: Schema.optional(Schema.Boolean),
  axiomMcpRevision: Schema.optional(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
    ),
  ),
  expectedSubagentPolicySession: Schema.optional(ProviderPolicyContinuationSession),
  deliveryPriority: Schema.optional(ProviderDeliveryPriority),
  expectedPrioritySession: Schema.optional(ProviderPrioritySessionBinding),
  expectedTurnId: TurnId,
  // Cafe's durable user-message identity is correlation metadata only. The
  // Codex adapter derives a bounded opaque token before forwarding it as
  // `clientUserMessageId`, so notification-before-ACK races and multiple
  // steers on one turn can be settled without exposing this open-string id to
  // provider-owned state. It is optional for adapters whose upstream protocol
  // does not expose an equivalent correlation field.
  messageId: Schema.optional(MessageId),
  // The durable Cafe event sequence identifies this particular delivery
  // attempt when a saved MessageId is reused by an explicit retry. It is
  // correlation metadata only: adapters must not forward it as native policy,
  // infer provider consumption from its presence, or use it to authorize IO.
  intentSequence: Schema.optional(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
    ),
  ),
  input: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  ),
  attachments: Schema.optional(
    Schema.Array(ChatAttachment).check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS)),
  ),
});
export type ProviderSteerTurnInput = typeof ProviderSteerTurnInput.Type;

export const ProviderTurnStartResult = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  // Authenticated Cafe-owner evidence of one guarded cold restart. It binds
  // the old failed generation to the new accepting generation without ever
  // making a native conversation identifier into client authority.
  recoverySession: Schema.optional(ProviderFailedRootRecoverySession),
  // Native Codex session routing frozen at this start's admission. Optional
  // for older daemons/providers; standard must be explicit, never guessed.
  resolvedServiceTier: Schema.optional(
    Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]{0,63}$/)),
  ),
  // Exact live ACP selection at Gemini prompt admission. This is turn
  // presentation metadata, never a routing, model or permissions input.
  resolvedGeminiConfiguration: Schema.optional(
    Schema.Struct({
      model: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
      effort: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
    }),
  ),
  // Content-free routing evidence from ProviderService, not from an upstream
  // adapter. A start request can race an already-active session and be
  // accepted through native steering even when no correlation token exists.
  // Optional decoding preserves compatibility with older daemon envelopes.
  deliveryKind: Schema.optional(Schema.Literals(["start", "steer"])),
  // Present only when ProviderService reconciled sendTurn through a provider's
  // native steer path. Keeping it in the shared result envelope lets the
  // orchestration boundary durably correlate that accepted message without
  // confusing the opaque provider token with Cafe's MessageId.
  clientCorrelationId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  resumeCursor: Schema.optional(Schema.Unknown),
});
export type ProviderTurnStartResult = typeof ProviderTurnStartResult.Type;

export const ProviderTurnSteerResult = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  // Provider-specific opaque correlation returned after a successful steer.
  // Consumers may persist and compare this value for exact equality, but must
  // not interpret it as a Cafe MessageId or other user-controlled content.
  // Bound the generic envelope even though Codex's current digest is 78 bytes,
  // leaving room for future provider-native versioned token formats.
  clientCorrelationId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  resumeCursor: Schema.optional(Schema.Unknown),
});
export type ProviderTurnSteerResult = typeof ProviderTurnSteerResult.Type;

export const ProviderInterruptTurnInput = Schema.Struct({
  threadId: ThreadId,
  turnId: Schema.optional(TurnId),
});
export type ProviderInterruptTurnInput = typeof ProviderInterruptTurnInput.Type;

export const ProviderStopSessionInput = Schema.Struct({
  threadId: ThreadId,
});
export type ProviderStopSessionInput = typeof ProviderStopSessionInput.Type;

/** Private maintenance request bound to one routed provider runtime. */
export const ProviderReapIdleSessionInput = Schema.Struct({
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
  runtimeId: SubagentRuntimeId,
});
export type ProviderReapIdleSessionInput = typeof ProviderReapIdleSessionInput.Type;

/**
 * Codex also requires an unchanged inactivity window. Bind the observation
 * to this exact sweep so that a turn which starts and finishes while the
 * request is in flight invalidates an otherwise matching idle generation.
 */
export const ProviderReapIdleCodexSessionInput = Schema.Struct({
  ...ProviderReapIdleSessionInput.fields,
  observedLastSeenAt: IsoDateTime,
});
export type ProviderReapIdleCodexSessionInput = typeof ProviderReapIdleCodexSessionInput.Type;

export const ProviderRespondToRequestInput = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  decision: ProviderApprovalDecision,
});
export type ProviderRespondToRequestInput = typeof ProviderRespondToRequestInput.Type;

export const ProviderRespondToUserInputInput = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  answers: ProviderUserInputAnswers,
  unanswered: Schema.optional(ProviderUserInputUnanswered),
}).check(Schema.makeFilter(hasDisjointUserInputAnswers));
export type ProviderRespondToUserInputInput = typeof ProviderRespondToUserInputInput.Type;

/**
 * Permanently disables automatic resolution for one live structured-input
 * request. The operation is intentionally request-scoped: a broad session flag
 * could let stale renderer intent alter a later provider question.
 */
export const ProviderSnoozeUserInputInput = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
});
export type ProviderSnoozeUserInputInput = typeof ProviderSnoozeUserInputInput.Type;

const ProviderEventKind = Schema.Literals(["session", "notification", "request", "error"]);

export const ProviderEvent = Schema.Struct({
  id: EventId,
  subagentRuntimeId: Schema.optional(SubagentRuntimeId),
  // Source ownership is minted by the admitted route, never native tool data.
  // It remains optional presentation metadata and carries no task authority.
  taskOwner: Schema.optional(ProviderTaskOwner),
  // Only an already-admitted native compaction edge may carry this finite
  // diagnostic witness, outside raw provider data and all paid-input contracts.
  codexCompactionObservation: Schema.optional(CodexCompactionObservation),
  // Reserved owner-authored metadata, outside the untrusted native payload.
  // Used only on an exact terminal root publication after fresh local checks.
  nativeContextAvailable: Schema.optional(Schema.Literal(true)),
  // Reserved owner-authored metadata: the observed streaming interval of the
  // root response whose token usage this event reports. See
  // ResponseGenerationSample; never derived from the untrusted native payload.
  responseGenerationMs: Schema.optional(PositiveInt),
  kind: ProviderEventKind,
  provider: ProviderDriverKind,
  // See ProviderSession for the migration story.
  providerInstanceId: Schema.optional(ProviderInstanceId),
  threadId: ThreadId,
  createdAt: IsoDateTime,
  method: TrimmedNonEmptyString,
  message: Schema.optional(TrimmedNonEmptyString),
  turnId: Schema.optional(TurnId),
  itemId: Schema.optional(ProviderItemId),
  requestId: Schema.optional(ApprovalRequestId),
  requestKind: Schema.optional(ProviderRequestKind),
  textDelta: Schema.optional(Schema.String),
  payload: Schema.optional(Schema.Unknown),
});
export type ProviderEvent = typeof ProviderEvent.Type;
