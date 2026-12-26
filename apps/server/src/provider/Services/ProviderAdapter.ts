/**
 * ProviderAdapter - Provider-specific runtime adapter contract.
 *
 * Defines the provider-native session/protocol operations that `ProviderService`
 * routes to after resolving the target provider. Implementations should focus
 * on provider behavior only and avoid cross-provider orchestration concerns.
 *
 * @module ProviderAdapter
 */
import type { ProviderMcpNativeInput, ProviderMcpResult } from "@cafecode/contracts";
import type {
  ProviderTaskControlInput,
  SubagentDetailActivity,
  ProviderTaskControlResult,
  ApprovalRequestId,
  ProviderApprovalDecision,
  ProviderDriverKind,
  ProviderUserInputAnswers,
  ProviderUserInputUnanswered,
  ProviderRuntimeEvent,
  ProviderSecurityReadInput,
  ComputerUseOperation,
  ComputerUseResult,
  ProviderSecurityNativeRefreshInput,
  ProviderSecurityResult,
  ProviderSendTurnInput,
  ProviderPrepareFailedRootRecoveryInput,
  ProviderReadFailedRootRecoveryInput,
  ProviderFailedRootRecoveryPreparation,
  ProviderSession,
  ServerProviderDeviceLoginEvent,
  ServerProviderDeviceLoginInput,
  ServerProviderLoginMethod,
  ProviderSessionForkInput,
  ProviderSessionForkResult,
  ProviderSessionStartInput,
  ProviderSteerTurnInput,
  ProviderThreadGoal,
  ProviderThreadGoalClearResult,
  ProviderThreadGoalSetInput,
  SubagentRuntimeId,
  ThreadId,
  ProviderTurnSteerResult,
  ProviderTurnStartResult,
  TurnId,
} from "@cafecode/contracts";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Stream from "effect/Stream";

export type ProviderSessionModelSwitchMode = "in-session" | "restart-resume" | "unsupported";
export type ProviderLiveSteerSupport = "supported" | "unsupported";
export type ProviderThreadGoalSupport = "supported" | "unsupported";
export type ProviderSessionForkSupport = "supported" | "unsupported";

export interface ProviderAdapterCapabilities {
  /** Adapter transport support only; each native callback must also opt in. */
  readonly userInputUnanswered?: boolean;
  /** Supported only after the configured native CLI's version is qualified. */
  readonly subagentConcurrency?: boolean;
  /** Reviewed Codex thread-local nominal-window override; not model capacity. */
  readonly codexContextWindow?: boolean;
  /** This Cafe owner pairs and attests nominal compaction requests on opening. */
  readonly codexContextCompaction?: boolean;
  readonly codexPostTurnCompaction?: boolean;
  /** Cafe exact-process unchanged-policy delivery; never native CLI support. */
  readonly subagentPolicyContinuation?: boolean;
  /** This Cafe owner atomically retires the exact failed root before cold resume. */
  readonly codexFailedRootRestart?: boolean;
  /** Private, separately budgeted zero-paid preparation and one-use paid admission. */
  readonly codexPhasedFailedRootRecovery?: boolean;
  /**
   * Declares how changing a model or its provider-owned traits is applied.
   * `restart-resume` preserves the native conversation while atomically
   * replacing an idle provider process with the newly selected configuration.
   */
  readonly sessionModelSwitch: ProviderSessionModelSwitchMode;
  /**
   * Declares whether the adapter accepts user guidance while a turn is already running.
   */
  readonly liveSteer: ProviderLiveSteerSupport;
  /**
   * Declares whether this provider exposes Codex-style durable thread goals.
   *
   * This remains optional while decoding adapters built before the goal
   * capability existed; absence is always interpreted as unsupported.
   */
  readonly manualCompaction?: "supported" | "unsupported";
  readonly threadGoals?: ProviderThreadGoalSupport;
  /**
   * Declares whether the adapter can branch provider-owned conversation state.
   * Missing is interpreted as unsupported for older/out-of-process adapters.
   */
  readonly sessionFork?: ProviderSessionForkSupport;
  /**
   * Declares whether the adapter supports conversation rollback.
   * Missing is interpreted as unsupported for older/out-of-process adapters.
   */
  readonly conversationRollback?: "supported" | "unsupported";
}

export interface ProviderThreadTurnSnapshot {
  readonly id: TurnId;
  readonly items: ReadonlyArray<unknown>;
}

export interface ProviderThreadSnapshot {
  readonly threadId: ThreadId;
  readonly turns: ReadonlyArray<ProviderThreadTurnSnapshot>;
}

/** Authoritative Cafe checkpoint boundary, independent of native UUID remaps. */
export interface ProviderRewindBoundary {
  readonly firstRemovedTurnId: TurnId;
  readonly retainedTurnCount: number;
  readonly coldSession?: ProviderSession;
}

/** Public transcript material extracted from a provider-owned child thread. */
export interface ProviderSubagentDetailMessage {
  /** Stable Cafe-owned sequence key; never a provider-native item id. */
  readonly key: string;
  readonly role: "user" | "assistant";
  /** Complete public text, or the retained head when `omission` is present. */
  readonly text: string;
  /** Canonical UTC item timestamp; presentation only, never liveness evidence. */
  readonly timestamp?: string | undefined;
  readonly phase?: "commentary" | "final_answer" | undefined;
  readonly omission?:
    | {
        /** Retained public suffix rendered after a typed content-gap marker. */
        readonly tail: string;
        /** Sanitized UTF-8 bytes removed between `text` and `tail`. */
        readonly omittedUtf8Bytes: number;
      }
    | undefined;
}

export interface ProviderSubagentDetailGap {
  /** `null` identifies an omitted prefix; otherwise the retained head anchor. */
  readonly afterMessageKey: string | null;
  readonly omittedMessages: number;
  readonly omittedUtf8Bytes: number;
}

/**
 * Canonical subagent detail returned by an adapter.
 *
 * This intentionally has no escape hatch for provider-native items. Reasoning,
 * commands, tool calls, paths, and raw payloads must be discarded inside the
 * trusted adapter boundary before the value reaches orchestration transports.
 */
export interface ProviderSubagentDetail {
  readonly activities?: ReadonlyArray<SubagentDetailActivity> | undefined;
  readonly activityHistoryIncomplete?: boolean | undefined;
  readonly messages: ReadonlyArray<ProviderSubagentDetailMessage>;
  /** Ordered discontinuities between retained chronological message blocks. */
  readonly gaps: ReadonlyArray<ProviderSubagentDetailGap>;
  readonly truncated: boolean;
  /** Native scan ended before exhausting history; omitted totals are unknown. */
  readonly historyIncomplete?: boolean | undefined;
}

export interface ProviderAdapterShape<TError> {
  /** Account control can live beside the UI snapshot while chats belong to a
   * daemon. The caller supplies that actual owner's read-only session fence. */
  readonly login?: <SessionError>(
    hasOwnedSessions?: Effect.Effect<boolean, SessionError>,
    options?: { readonly loginMethod?: ServerProviderLoginMethod },
  ) => Effect.Effect<"authenticated" | "started", TError>;
  readonly loginDeviceCode?: <SessionError>(
    hasOwnedSessions: Effect.Effect<boolean, SessionError>,
    options?: Omit<ServerProviderDeviceLoginInput, "instanceId" | "supportsAccountCheckProgress">,
  ) => Stream.Stream<ServerProviderDeviceLoginEvent, TError>;
  readonly submitLoginCode?: (input: {
    readonly loginId: string;
    readonly code: string;
  }) => Effect.Effect<void, TError>;
  readonly manageMcp?: (input: ProviderMcpNativeInput) => Effect.Effect<ProviderMcpResult, TError>;
  readonly computerUse?: (input: ComputerUseOperation) => Effect.Effect<ComputerUseResult, TError>;
  readonly readSecurity?: (
    input: ProviderSecurityReadInput,
  ) => Effect.Effect<ProviderSecurityResult, TError>;
  readonly refreshSecurity?: (
    input: ProviderSecurityNativeRefreshInput,
  ) => Effect.Effect<ProviderSecurityResult, TError>;
  readonly controlTask?: (
    input: ProviderTaskControlInput,
  ) => Effect.Effect<ProviderTaskControlResult, TError>;
  /**
   * Provider kind implemented by this adapter.
   */
  readonly provider: ProviderDriverKind;
  readonly capabilities: ProviderAdapterCapabilities;

  /**
   * Start a provider-backed session.
   */
  readonly startSession: (
    input: ProviderSessionStartInput,
  ) => Effect.Effect<ProviderSession, TError>;

  /** Fork a completed provider-native conversation without changing the source. */
  readonly forkSession?: (
    input: ProviderSessionForkInput,
  ) => Effect.Effect<ProviderSessionForkResult, TError>;

  /**
   * Remove a just-created native fork when Cafe cannot commit its matching
   * thread. This is intentionally narrow cleanup, not a general thread-delete
   * surface.
   */
  readonly discardSessionFork?: (fork: ProviderSessionForkResult) => Effect.Effect<void, TError>;

  /**
   * Send a turn to an active provider session.
   */
  readonly sendTurn: (input: ProviderSendTurnInput) => Effect.Effect<
    ProviderTurnStartResult & {
      /** Cafe-local queue admission if Claude woke after the service's idle read.
       * Never sourced from native messages or forwarded across the daemon boundary. */
      readonly claudeBackgroundSteerRuntimeId?: SubagentRuntimeId;
    },
    TError
  >;

  /** Never submits input: only prepares one exact failed-root continuation. */
  readonly prepareFailedRootRecovery?: (
    input: ProviderPrepareFailedRootRecoveryInput,
  ) => Effect.Effect<ProviderFailedRootRecoveryPreparation, TError>;

  /** Exact private reconciliation; absence never creates replacement authority. */
  readonly readFailedRootRecovery?: (
    input: ProviderReadFailedRootRecoveryInput,
  ) => Effect.Effect<ProviderFailedRootRecoveryPreparation, TError>;
  /** Revoke only this exact private preparation, never another current owner. */
  readonly cancelFailedRootRecovery?: (
    input: ProviderReadFailedRootRecoveryInput,
  ) => Effect.Effect<void, TError>;

  /**
   * Steer an active provider turn without starting a new turn.
   *
   * Adapters that declare `liveSteer: "supported"` must cryptographically bind
   * or protocol-bind the steer to the expected active turn id when the upstream
   * provider offers that precondition.
   */
  readonly steerTurn: (
    input: ProviderSteerTurnInput,
  ) => Effect.Effect<ProviderTurnSteerResult, TError>;

  /**
   * Interrupt an active turn.
   */
  readonly interruptTurn: (threadId: ThreadId, turnId?: TurnId) => Effect.Effect<void, TError>;

  /**
   * Respond to an interactive approval request.
   */
  readonly respondToRequest: (
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Effect.Effect<void, TError>;

  /**
   * Respond to a structured user-input request.
   */
  readonly respondToUserInput: (
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    answers: ProviderUserInputAnswers,
    unanswered?: ProviderUserInputUnanswered,
  ) => Effect.Effect<void, TError>;

  /**
   * Disable provider-side auto-resolution for one pending user-input request.
   * Only providers that advertise non-blocking questions need to implement it.
   */
  readonly snoozeUserInput?: (
    threadId: ThreadId,
    requestId: ApprovalRequestId,
  ) => Effect.Effect<void, TError>;

  /** Resolve a private authorization URL only while its exact callback is live. */
  readonly resolveInteractionUrl?: (
    threadId: ThreadId,
    requestId: ApprovalRequestId,
  ) => Effect.Effect<string, TError>;

  /**
   * Stop one provider session.
   */
  readonly stopSession: (threadId: ThreadId) => Effect.Effect<void, TError>;

  /** Native owner admission for conditional idle cleanup. */
  readonly reapIdleSession?: (
    threadId: ThreadId,
    expectedRuntimeId: SubagentRuntimeId,
  ) => Effect.Effect<boolean, TError>;

  /**
   * Read the provider-owned goal for a materialized thread.
   *
   * Goal methods are present only when `threadGoals` is supported. The
   * provider-native thread id must remain encapsulated by the adapter.
   */
  /** Admit native compaction; lifecycle events report completion asynchronously. */
  readonly compactThread?: (threadId: ThreadId) => Effect.Effect<void, TError>;

  readonly getGoal?: (threadId: ThreadId) => Effect.Effect<ProviderThreadGoal | null, TError>;

  /**
   * Create or update a provider-owned goal.
   */
  readonly setGoal?: (
    input: ProviderThreadGoalSetInput,
  ) => Effect.Effect<ProviderThreadGoal, TError>;

  /**
   * Clear a provider-owned goal.
   */
  readonly clearGoal?: (threadId: ThreadId) => Effect.Effect<ProviderThreadGoalClearResult, TError>;

  /**
   * List currently active provider sessions for this adapter.
   */
  readonly listSessions: () => Effect.Effect<ReadonlyArray<ProviderSession>>;

  /**
   * Look up one active provider session by thread id without enumerating peers.
   */
  readonly getSession?: (threadId: ThreadId) => Effect.Effect<Option.Option<ProviderSession>>;

  /**
   * Check whether this adapter owns an active session id.
   */
  readonly hasSession: (threadId: ThreadId) => Effect.Effect<boolean>;

  /**
   * Check whether this adapter retains an unretired session ownership fence
   * (for example after an inconclusive native close) that stop, permanent
   * delete, or account-switch cleanup must retry even though `hasSession`
   * reports the session as unusable.
   */
  readonly hasRetainedSession?: (threadId: ThreadId) => Effect.Effect<boolean>;

  /**
   * Read a provider thread snapshot.
   */
  readonly readThread: (threadId: ThreadId) => Effect.Effect<ProviderThreadSnapshot, TError>;

  /**
   * Read the public user/assistant transcript for one provider-owned child.
   * Only adapters with a securely verifiable child-thread protocol expose it.
   */
  readonly readSubagentDetail?: (
    threadId: ThreadId,
    subagentId: string,
    context?: {
      /**
       * Exact provider-owned root identity persisted for this Cafe thread.
       * Adapters may use it for a transient read-only history connection, but
       * must never treat a failed history lookup as authority to start a fresh
       * provider conversation or replace the durable binding.
       */
      readonly resumeCursor?: unknown | null;
      /** Exact persisted workspace used to scope provider-native history discovery. */
      readonly cwd?: string | null;
      /**
       * Exact provider-owned transcript identity authorized from the durable
       * subagent activity. It is not accepted as authority on its own.
       */
      readonly historyId?: string;
    },
  ) => Effect.Effect<ProviderSubagentDetail, TError>;

  /**
   * Roll back a provider thread by N turns.
   */
  readonly rollbackThread: (
    threadId: ThreadId,
    numTurns: number,
  ) => Effect.Effect<ProviderThreadSnapshot, TError>;

  /**
   * Prepare a closed native-history candidate under a whole-tree retirement
   * fence. The caller durably owns the checkpoint transaction and activates
   * this candidate only after filesystem restoration and cursor commit.
   */
  readonly prepareRollbackThread?: (
    threadId: ThreadId,
    numTurns: number,
    boundary: ProviderRewindBoundary,
  ) => Effect.Effect<ProviderSession, TError>;

  /**
   * Stop all sessions owned by this adapter.
   */
  readonly stopAll: () => Effect.Effect<void, TError>;

  /**
   * Canonical runtime event stream emitted by this adapter.
   */
  readonly streamEvents: Stream.Stream<ProviderRuntimeEvent>;
}
