/**
 * ProjectionSnapshotQuery - Read-model snapshot query service interface.
 *
 * Exposes the current orchestration projection snapshot for read-only API
 * access.
 *
 * @module ProjectionSnapshotQuery
 */
import type {
  ChatAttachment,
  MessageId,
  OrchestrationCheckpointSummary,
  OrchestrationProject,
  OrchestrationProjectShell,
  OrchestrationReadModel,
  OrchestrationShellSnapshot,
  OrchestrationThread,
  OrchestrationThreadActivity,
  OrchestrationThreadActivityCursor,
  OrchestrationThreadDetailSnapshot,
  OrchestrationThreadTurnActivityPage,
  OrchestrationThreadTurnActivityPageInput,
  OrchestrationThreadActivityDiagnosticInput,
  OrchestrationThreadActivityDiagnosticResult,
  OrchestrationThreadTurnSubagentDetailInput,
  OrchestrationThreadTurnWorkLogPresenceInput,
  OrchestrationThreadTurnWorkLogPresenceResult,
  OrchestrationThreadShell,
  OrchestrationMessage,
  ProjectId,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import type { OrchestrationThreadGroup } from "@cafecode/contracts";
import * as Context from "effect/Context";
import type * as Option from "effect/Option";
import type * as Effect from "effect/Effect";

import type { ProjectionRepositoryError } from "../../persistence/Errors.ts";
import type { ThreadOrganizationRecord } from "../../persistence/threadOrganization.ts";

export interface ProjectionThreadOrganization {
  readonly groups: ReadonlyArray<OrchestrationThreadGroup>;
  readonly threads: ReadonlyMap<string, ThreadOrganizationRecord>;
}

export interface ProjectionSnapshotCounts {
  readonly projectCount: number;
  readonly threadCount: number;
}

export interface ProjectionSnapshotSequence {
  readonly snapshotSequence: number;
}

/** A keyset page inspects only one thread's indexed asynchronous-question
 * lane. Unreadable payloads consume their page position and are reported, so
 * callers cannot mistake omitted history for a complete empty question list. */
export interface ProjectionAsyncQuestionActivitiesPageInput {
  readonly threadId: ThreadId;
  readonly limit?: number;
  readonly before?: OrchestrationThreadActivityCursor;
}

export interface ProjectionAsyncQuestionActivitiesPage {
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly hasMore: boolean;
  readonly nextCursor: OrchestrationThreadActivityCursor | null;
  readonly omittedCount: number;
}

/** Management question reads deliberately exclude transcript, plan and
 * checkpoint hydration while preserving the same pending callback retention
 * and honest omission evidence as the ordinary detail projection. */
export interface ProjectionThreadQuestionContext extends OrchestrationThreadShell {
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly pendingRequestRetentionTruncated: boolean;
}

/** Identity and highest complete checkpoint at the start of a baseline attempt.
 * A standalone thread cannot supply a checkpoint workspace. */
export interface ProjectionThreadCheckpointBaseline {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly currentTurnCount: number;
}

export interface ProjectionThreadCheckpointWorkspace {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId | null;
  readonly workspaceRoot: string | null;
  readonly worktreePath: string | null;
  /** Private, durable provenance boundary; historical summaries stay readable. */
  readonly workspaceFence?: {
    readonly invalidThroughTurnCount: number;
    readonly associationSequence: number;
    readonly changedAt: string;
    readonly retiredTurn?: boolean;
    readonly eligibleTurn?: boolean;
  };
}

export interface ProjectionThreadCheckpointContext extends ProjectionThreadCheckpointWorkspace {
  readonly checkpoints: ReadonlyArray<OrchestrationCheckpointSummary>;
}

/**
 * Optional exact filters for the durable Codex steer-acceptance evidence
 * query. Leaving every field undefined intentionally returns the complete
 * projection history; callers that already know one identity should bind it
 * so SQLite can stop at the narrowest available thread/turn/message scope.
 */
export interface ProjectionCodexSteerAcceptanceEvidenceInput {
  readonly threadId?: ThreadId;
  readonly acceptedTurnId?: TurnId;
  readonly messageId?: MessageId;
  /**
   * Startup recovery already has this authenticated compact-ledger identity.
   * Supplying it selects the accepted activity and its source event by their
   * primary keys instead of joining every acceptance in a long-lived thread.
   */
  readonly exactAcceptedBarrier?: ProjectionAcceptedCodexSteerCandidate;
}

/** Exact compact-ledger identity for one trusted Codex steer acceptance. */
export interface ProjectionAcceptedCodexSteerCandidate {
  readonly _tag: "accepted";
  readonly threadId: ThreadId;
  readonly eventSequence: number;
  readonly intentSequence: number;
  readonly intentCreatedAt: string;
  readonly activityId: string;
  readonly acceptedTurnId: TurnId;
  readonly clientCorrelationId: string | null;
  readonly messageId: MessageId;
  readonly acceptedAt: string;
}

/** Legacy latest-turn stale-message work has no historical acceptance. */
export interface ProjectionLegacyCodexSteerCandidate {
  readonly _tag: "legacy";
  readonly threadId: ThreadId;
}

export type ProjectionPostTerminalCodexSteerCandidate =
  | ProjectionAcceptedCodexSteerCandidate
  | ProjectionLegacyCodexSteerCandidate;

/**
 * Durable facts needed to reconcile an acknowledged Codex steer without
 * hydrating the bounded thread-detail message/activity tails.
 */
export interface ProjectionCodexSteerAcceptanceEvidence {
  readonly threadId: ThreadId;
  readonly acceptedTurnId: TurnId;
  readonly intentSequence: number;
  /** Opaque provider correlation metadata; never prompt or attachment data. */
  readonly clientCorrelationId: string | null;
  readonly messageId: MessageId;
  /** The message may have been retargeted after acceptance. */
  readonly messageTurnId: TurnId | null;
  readonly messageText: string;
  readonly messageAttachments: ReadonlyArray<ChatAttachment>;
  readonly acceptedAt: string;
  readonly turnState: "running" | "completed" | "error" | "interrupted";
  readonly turnCompletedAt: string | null;
  readonly processingObserved: boolean;
  /** A trusted server-authored terminal-recovery delivery receipt exists. */
  readonly recoveryObserved: boolean;
  readonly interruptRequested: boolean;
  readonly sessionStopRequested: boolean;
}

/**
 * Minimal identity for a durable authenticated client/server Codex steer
 * intent that has no later delivery, processing, failure, or superseding
 * intent outcome.
 * Callers can use `sequence` to reload and enqueue the exact persisted event
 * without copying prompt content through startup discovery.
 */
export interface ProjectionUnsettledCodexSteerIntentEvent {
  readonly sequence: number;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  /** The immutable provider turn target persisted with the steer intent. */
  readonly expectedTurnId: TurnId | null;
  readonly createdAt: string;
}

export interface ProjectionUnsettledCodexSteerIntentInput {
  /**
   * Live provider ingestion always knows the owning thread. Supplying it keeps
   * one processing notification from scanning every historical Codex intent
   * in the workspace; startup reconciliation intentionally omits the filter.
   */
  readonly threadId?: ThreadId;
  /**
   * Startup reconciliation must prove whether a durable provider-processing
   * receipt already settled each candidate before replaying provider I/O.
   * Live provider ingestion already holds the exact authenticated runtime
   * correlation and performs its own post-dispatch, generation-bound prune;
   * it may disable this historical read to keep the hot event path bounded.
   * Defaults to true for every caller that does not opt out explicitly.
   */
  readonly reconcileDurableProcessing?: boolean;
}

export interface ProjectionCodexSteerIntentRecoveryBarrierInput {
  readonly sequence: number;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly expectedTurnId: TurnId | null;
}

/**
 * Exact event-store barriers that appeared after one authenticated steer
 * intent. `intentVerified` prevents a caller-supplied tuple from turning an
 * unrelated sequence into replay authority.
 */
export interface ProjectionCodexSteerIntentRecoveryBarriers {
  readonly intentVerified: boolean;
  readonly newerTurnRequested: boolean;
  readonly interruptRequested: boolean;
  readonly sessionStopRequested: boolean;
}

/**
 * ProjectionSnapshotQueryShape - Service API for read-model snapshots.
 */
export interface ProjectionSnapshotQueryShape {
  /** One read transaction binds current root/child attention and the exact
   * durable pending start, without treating accepted input as native work. */
  readonly getThreadWorkStatusById: (threadId: ThreadId) => Effect.Effect<
    Option.Option<{
      readonly thread: OrchestrationThreadShell;
      readonly pendingTurnStart: {
        readonly messageId: MessageId;
        readonly requestedAt: string;
      } | null;
    }>,
    ProjectionRepositoryError
  >;
  /** Management reads select only a bounded message tail, without hydrating
   * plans, checkpoints, attachments or tool activity. Oversize text is omitted
   * explicitly, never returned as an apparently complete truncated message. */
  readonly getThreadMessageTail: (input: {
    readonly threadId: ThreadId;
    readonly limit: number;
  }) => Effect.Effect<
    {
      readonly messages: ReadonlyArray<
        Pick<
          OrchestrationMessage,
          "id" | "role" | "text" | "turnId" | "streaming" | "createdAt" | "updatedAt"
        > & { readonly textOmitted: boolean }
      >;
      readonly hasMore: boolean;
    },
    ProjectionRepositoryError
  >;
  /** Local desktop power intent, using current root/native-child ownership only.
   * No transcripts, provider probes, permission decisions, or renderer selection. */
  readonly hasActiveDesktopWork: () => Effect.Effect<boolean, ProjectionRepositoryError>;
  /**
   * Read the lightweight command snapshot used to bootstrap the in-memory
   * orchestration engine without hydrating message/activity/checkpoint bodies.
   */
  readonly getCommandReadModel: () => Effect.Effect<
    OrchestrationReadModel,
    ProjectionRepositoryError
  >;

  /**
   * Read the latest orchestration projection snapshot.
   *
   * Rehydrates from projection tables and derives snapshot sequence from
   * projector cursor state.
   */
  readonly getSnapshot: () => Effect.Effect<OrchestrationReadModel, ProjectionRepositoryError>;

  /**
   * Read the latest orchestration shell snapshot.
   *
   * Returns only projects and thread shell summaries so clients can bootstrap
   * lightweight navigation state without hydrating every thread body.
   */
  readonly getShellSnapshot: () => Effect.Effect<
    OrchestrationShellSnapshot,
    ProjectionRepositoryError
  >;

  /**
   * Read archived thread shell summaries for the archive page.
   *
   * This query is separate from the main shell snapshot so archived threads
   * are never bootstrapped into normal navigation state.
   */
  readonly getArchivedShellSnapshot: () => Effect.Effect<
    OrchestrationShellSnapshot,
    ProjectionRepositoryError
  >;

  /**
   * Read soft-deleted thread shell summaries for the Recently Deleted page.
   *
   * Deleted threads stay outside normal navigation and archive snapshots.
   */
  readonly getDeletedShellSnapshot: () => Effect.Effect<
    OrchestrationShellSnapshot,
    ProjectionRepositoryError
  >;

  /**
   * Read the latest projection snapshot sequence without hydrating read-model
   * entities.
   */
  readonly getSnapshotSequence: () => Effect.Effect<
    ProjectionSnapshotSequence,
    ProjectionRepositoryError
  >;

  /** Exact source-thread and associated-project event authority for native fork CAS. */
  readonly getThreadForkSourceVersion: (
    threadId: ThreadId,
  ) => Effect.Effect<number, ProjectionRepositoryError>;
  /** Exact indexed admission: a visible-context copy is not yet native history. */
  readonly hasPendingContextBootstrap: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
  /** Capped at 2001; proves a selected fork's bounded candidate list is complete. */
  readonly getThreadForkMessageCount: (
    threadId: ThreadId,
  ) => Effect.Effect<number, ProjectionRepositoryError>;

  /**
   * Read aggregate projection counts without hydrating the full read model.
   */
  readonly getCounts: () => Effect.Effect<ProjectionSnapshotCounts, ProjectionRepositoryError>;

  /**
   * Read the active project for an exact workspace root match.
   */
  readonly getActiveProjectByWorkspaceRoot: (
    workspaceRoot: string,
  ) => Effect.Effect<Option.Option<OrchestrationProject>, ProjectionRepositoryError>;

  /**
   * Read a single active project shell row by id.
   */
  readonly getProjectShellById: (
    projectId: ProjectId,
  ) => Effect.Effect<Option.Option<OrchestrationProjectShell>, ProjectionRepositoryError>;

  /**
   * Read all persisted project rows (including soft-deleted projects) without
   * hydrating threads, messages, activities, or checkpoints.
   * Optional so narrow test doubles need not implement it.
   */
  readonly listProjects?: () => Effect.Effect<
    ReadonlyArray<OrchestrationProject>,
    ProjectionRepositoryError
  >;

  /**
   * Read the earliest active thread for a project.
   */
  readonly getFirstActiveThreadIdByProjectId: (
    projectId: ProjectId,
  ) => Effect.Effect<Option.Option<ThreadId>, ProjectionRepositoryError>;

  /** A baseline needs the highest eligible count, without the checkpoint files
   * or the rest of the transcript. Narrow service doubles can use full detail. */
  readonly getThreadCheckpointBaseline?: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<ProjectionThreadCheckpointBaseline>, ProjectionRepositoryError>;

  /** Re-read the current workspace and its turn fences after resolving the
   * checkpoint directory. Full context provides the same evidence for doubles. */
  readonly getThreadCheckpointWorkspace?: (
    threadId: ThreadId,
    checkpointTurnId?: TurnId,
  ) => Effect.Effect<Option.Option<ProjectionThreadCheckpointWorkspace>, ProjectionRepositoryError>;

  /**
   * Read the checkpoint context needed to resolve a single thread diff.
   */
  readonly getThreadCheckpointContext: (
    threadId: ThreadId,
    checkpointTurnId?: TurnId,
  ) => Effect.Effect<Option.Option<ProjectionThreadCheckpointContext>, ProjectionRepositoryError>;

  /**
   * Read a single active thread shell row by id.
   */
  readonly getThreadShellById: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<OrchestrationThreadShell>, ProjectionRepositoryError>;

  /**
   * Read a single non-deleted thread shell row by id, including archived threads.
   * Optional so narrow test doubles need not implement it.
   */
  readonly getThreadShellByIdIncludingArchived?: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<OrchestrationThreadShell>, ProjectionRepositoryError>;

  /**
   * Read the narrow runtime thread state (thread id, latest turn, and session)
   * needed by provider runtime ingestion without loading liveWork, sidebar
   * organization, or owned-group display metadata.
   * Optional so narrow test doubles fall back to `getThreadShellById`.
   */
  readonly getThreadRuntimeShellById?: (
    threadId: ThreadId,
  ) => Effect.Effect<
    Option.Option<Pick<OrchestrationThreadShell, "id" | "latestTurn" | "session">>,
    ProjectionRepositoryError
  >;

  /**
   * Thread organization read for management discovery: every retained group
   * record (live and soft-deleted) plus per-thread metadata, either for the
   * given threads or all threads. Organisation only, never authority.
   * Optional so narrow test doubles need not implement it.
   */
  readonly getThreadOrganization?: (
    threadIds: ReadonlyArray<ThreadId> | null,
  ) => Effect.Effect<ProjectionThreadOrganization, ProjectionRepositoryError>;

  readonly getThreadQuestionContextById: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<ProjectionThreadQuestionContext>, ProjectionRepositoryError>;

  /**
   * Read only the newest persisted context report. The dedicated partial
   * ordering index avoids hydrating messages or scanning an ordinary tool
   * activity tail when an agent checks its remaining context.
   */
  readonly getThreadContextWindowActivity: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<OrchestrationThreadActivity>, ProjectionRepositoryError>;

  readonly getThreadAsyncQuestionActivitiesPage: (
    input: ProjectionAsyncQuestionActivitiesPageInput,
  ) => Effect.Effect<ProjectionAsyncQuestionActivitiesPage, ProjectionRepositoryError>;

  /** Exact immutable activity lookup remains available after a question leaves
   * every ordinary detail/history window. It never expands to another thread. */
  readonly getThreadAsyncQuestionActivity: (input: {
    readonly threadId: ThreadId;
    readonly activityId: string;
  }) => Effect.Effect<Option.Option<OrchestrationThreadActivity>, ProjectionRepositoryError>;

  /**
   * Find active Codex threads with either a shell-proven legacy latest-turn
   * stale-message shape or trusted, unprocessed acceptance evidence on any
   * historical terminal turn. Manual-interrupt candidates remain included so
   * startup can settle them into the retryable queue instead of silently
   * losing them.
   */
  readonly getPostTerminalStaleSteerCandidateThreadIds: (
    /**
     * Startup already owns a lightweight shell snapshot. Passing its active
     * Codex thread ids avoids rediscovering that bounded set. Other callers
     * may omit the list; the implementation then reads only active Codex ids.
     */
    activeCodexThreadIds?: ReadonlyArray<ThreadId>,
    /**
     * Legacy recovery predates the compact acceptance ledger. Startup derives
     * this small set from `latestUserMessageAt` and the latest terminal turn
     * already present in its shell snapshot, avoiding a per-thread scan of
     * historical messages and activities during backend bootstrap.
     */
    legacyCandidateThreadIds?: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionRepositoryError>;

  /**
   * Return the exact compact identities behind post-terminal recovery. The
   * accepted variant is deliberately richer than the compatibility thread-id
   * view above so startup never has to rediscover an accepted activity by
   * scanning the thread's complete history.
   */
  readonly getPostTerminalStaleSteerCandidates: (
    activeCodexThreadIds?: ReadonlyArray<ThreadId>,
    legacyCandidateThreadIds?: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<
    ReadonlyArray<ProjectionPostTerminalCodexSteerCandidate>,
    ProjectionRepositoryError
  >;

  /**
   * Read the complete trusted Codex steer-acceptance evidence set, optionally
   * narrowed by exact identities. This path is deliberately unbounded by the
   * thread-detail history caps because terminal reconciliation must work after
   * arbitrarily long provider turns and after newer turns become latest.
   */
  readonly getCodexSteerAcceptanceEvidence: (
    input?: ProjectionCodexSteerAcceptanceEvidenceInput,
  ) => Effect.Effect<
    ReadonlyArray<ProjectionCodexSteerAcceptanceEvidence>,
    ProjectionRepositoryError
  >;

  /**
   * Read durable Codex steer intents that crashed before a terminal delivery
   * outcome from the compact append-time ledger. The first read after the
   * ledger migration inspects only a fixed recent tail for each active Codex
   * thread; results contain identifiers only and remain ordered by the
   * original event-store sequence for deterministic startup replay.
   */
  readonly getUnsettledCodexSteerIntentEvents: (
    input?: ProjectionUnsettledCodexSteerIntentInput,
  ) => Effect.Effect<
    ReadonlyArray<ProjectionUnsettledCodexSteerIntentEvent>,
    ProjectionRepositoryError
  >;

  /**
   * Revalidate one exact persisted steer intent immediately before recovery
   * performs provider I/O. Only authenticated client/server event rows count.
   */
  readonly getCodexSteerIntentRecoveryBarriers: (
    input: ProjectionCodexSteerIntentRecoveryBarrierInput,
  ) => Effect.Effect<ProjectionCodexSteerIntentRecoveryBarriers, ProjectionRepositoryError>;

  /**
   * Read a single active thread detail snapshot by id.
   */
  readonly getThreadDetailById: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<OrchestrationThread>, ProjectionRepositoryError>;

  /**
   * Read a single active thread detail snapshot and the projection sequence
   * from the same read transaction.
   *
   * WebSocket subscriptions use this cursor as the replay boundary. Reading
   * detail and sequence separately can stamp an older detail payload with a
   * newer cursor, causing the client to skip exactly the events it needs after
   * a reconnect or renderer stall.
   */
  readonly getThreadDetailSnapshotById: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<OrchestrationThreadDetailSnapshot>, ProjectionRepositoryError>;

  /**
   * Read a bounded page of persisted activity for one turn.
   *
   * With a workRange, offsets count from the newest logical operation in
   * that message interval. Results display oldest first, with failures and
   * total counts from the same SQLite transaction. Legacy offset and cursor
   * readers retain their original raw-event pagination.
   *
   * Thread detail snapshots intentionally carry only the recent activity cap.
   * Historical work-log rows use this query to hydrate older turn activity on
   * demand without expanding the hot subscription payload for every thread.
   */
  readonly getThreadTurnActivityPage: (
    input: OrchestrationThreadTurnActivityPageInput,
  ) => Effect.Effect<OrchestrationThreadTurnActivityPage, ProjectionRepositoryError>;

  /** Private inert diagnostics; transport separately checks owner and secure access. */
  readonly getThreadActivityDiagnostic: (
    input: OrchestrationThreadActivityDiagnosticInput,
  ) => Effect.Effect<OrchestrationThreadActivityDiagnosticResult, ProjectionRepositoryError>;

  /**
   * Test whether bounded historical/current turns contain displayable work-log rows.
   *
   * Ordinary discovery uses indexed existence probes. Explicit workRanges
   * request a smaller ordered batch of counts and lightweight public previews
   * for displayed message intervals. Full payloads stay behind page reads.
   * A singleton `before` tuple narrows current-turn discovery to omitted older
   * activity; it is ordering data, never provider or sibling-turn authority.
   */
  readonly getThreadTurnWorkLogPresence: (
    input: OrchestrationThreadTurnWorkLogPresenceInput,
  ) => Effect.Effect<OrchestrationThreadTurnWorkLogPresenceResult, ProjectionRepositoryError>;

  /**
   * Prove that a provider child id was durably associated with one exact Cafe
   * thread and turn before a provider-native transcript read is attempted.
   */
  readonly hasThreadTurnSubagentActivity: (
    input: OrchestrationThreadTurnSubagentDetailInput,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
}

/**
 * ProjectionSnapshotQuery - Service tag for projection snapshot queries.
 */
export class ProjectionSnapshotQuery extends Context.Service<
  ProjectionSnapshotQuery,
  ProjectionSnapshotQueryShape
>()("cafecode/orchestration/Services/ProjectionSnapshotQuery") {}
